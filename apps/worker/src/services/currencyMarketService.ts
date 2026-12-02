import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { faDateLong, faTimeShort, nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import type { Env } from '../types';
import { TelegramApi } from '../bot/telegram';
import { channelIdOf, CHANNEL_TAGLINE } from './channelService';

/** Game-only reference prices. They are not external real-world exchange rates. */
export const FX_BASE_RATES: Record<string, number> = {
  usd: 95000, eur: 103000, gbp: 121000, cny: 13500, jpy: 620, rub: 1100,
  cad: 70000, aud: 62000, chf: 108000, try: 2800, sar: 25300, aed: 25900,
  inr: 1140, brl: 17200, krw: 68, zar: 5300,
};
const COUNTRY_KEYS: Record<string, string[]> = {
  usd: ['vip_usa'], eur: ['vip_fra', 'vip_deu', 'med_ita', 'med_esp', 'reg_nld', 'reg_grc'],
  gbp: ['vip_gbr'], cny: ['vip_chn'], jpy: ['med_jpn'], rub: ['vip_rus'], cad: ['reg_can'],
  aud: ['med_aus'], chf: ['reg_che'], try: ['med_tur'], sar: ['med_sau'], aed: [],
  inr: ['vip_ind'], brl: ['med_bra'], krw: ['med_kor'], zar: ['reg_zaf'],
};
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const clip = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const roundRate = (v: number) => Math.round(v * 10000) / 10000;
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 4 });

export interface FxRateSnapshot {
  currency_key: string;
  name_fa: string;
  emoji: string;
  buy_rate: number;
  sell_rate: number;
}
export interface FxRateChange { rate: FxRateSnapshot; buy: number; sell: number }

async function allRates(db: Db): Promise<FxRateSnapshot[]> {
  return (await db.all<FxRateSnapshot>(sql`SELECT currency_key, name_fa, emoji, buy_rate, sell_rate FROM currency_rates ORDER BY currency_key`))
    .map((r) => ({ ...r, buy_rate: Number(r.buy_rate), sell_rate: Number(r.sell_rate) }));
}

/** One compact Telegram post even if all sixteen currencies change. */
function report(changes: FxRateChange[], at: number, id: string): string {
  const lines = ['💱 خبر فوری بازار ارز جهان', '━━━━━━━━━━━━━━━━━━━', ''];
  for (const { rate, buy, sell } of changes) {
    const p = (buy / rate.buy_rate - 1) * 100;
    const direction = p > 0 ? '📈' : p < 0 ? '📉' : '↔️';
    lines.push(`${direction} ${rate.emoji} ${rate.name_fa} (${rate.currency_key.toUpperCase()})`);
    lines.push(`خرید: ${fmt(rate.buy_rate)} ← ${fmt(buy)} $ | فروش: ${fmt(rate.sell_rate)} ← ${fmt(sell)} $`);
    lines.push(`تغییر نرخ خرید: ${p > 0 ? '+' : ''}${p.toFixed(2)}٪`);
  }
  lines.push('', `⏰ ${faDateLong(at)}، ساعت ${faTimeShort(at)} (ایران)`, `شناسه گزارش: ${id}`, '━━━━━━━━━━━━━━━━━━━', '💱 برای مشاهده نرخ‌ها وارد بازار ارز شوید.', CHANNEL_TAGLINE);
  return lines.join('\n');
}

/**
 * Apply all changes, history and one channel-outbox event in a single D1 batch.
 * Each history insert compares both old rates. The final CHECK requires every
 * comparison to have succeeded: a concurrent edit aborts the whole batch, rather
 * than emitting an inaccurate or partial report. A unique slot prevents replay.
 */
async function commitRates(
  db: Db,
  changes: FxRateChange[],
  opts: { source: 'auto' | 'admin'; slot: number | null; at: number; actorUserId?: number | null; factors?: unknown },
): Promise<string> {
  const eventId = uuid();
  const stmts = changes.flatMap(({ rate, buy, sell }) => [
    sql`INSERT INTO currency_history (currency_key, old_buy, old_sell, new_buy, new_sell, source, created_at, event_id)
         SELECT currency_key, buy_rate, sell_rate, ${buy}, ${sell}, ${opts.source}, ${opts.at}, ${eventId}
           FROM currency_rates WHERE currency_key = ${rate.currency_key} AND buy_rate = ${rate.buy_rate} AND sell_rate = ${rate.sell_rate}`,
    sql`UPDATE currency_rates SET buy_rate = ${buy}, sell_rate = ${sell}, updated_at = ${opts.at}
         WHERE currency_key = ${rate.currency_key} AND buy_rate = ${rate.buy_rate} AND sell_rate = ${rate.sell_rate}
           AND EXISTS (SELECT 1 FROM currency_history WHERE event_id = ${eventId} AND currency_key = ${rate.currency_key})`,
  ]);
  stmts.push(sql`INSERT INTO currency_market_events
    (event_id, cycle_slot, source, expected_count, stored_count, body, factors_json, status, next_attempt_at, created_at, updated_at)
    VALUES (${eventId}, ${opts.slot}, ${opts.source}, ${changes.length},
      (SELECT COUNT(*) FROM currency_history WHERE event_id = ${eventId}),
      ${changes.length ? report(changes, opts.at, eventId) : ''}, ${opts.factors ? JSON.stringify(opts.factors) : null},
      ${changes.length ? 'pending' : 'empty'}, ${opts.at}, ${opts.at}, ${opts.at})`);
  if (opts.actorUserId) {
    stmts.push(sql`INSERT INTO audit_logs (actor_user_id, action, target_type, after_json, created_at)
      VALUES (${opts.actorUserId}, 'currency.rate_change', 'currency', ${JSON.stringify({ eventId, changes: changes.map(({ rate, buy, sell }) => ({ key: rate.currency_key, oldBuy: rate.buy_rate, oldSell: rate.sell_rate, buy, sell })) })}, ${opts.at})`);
  }
  await db.batch(stmts);
  return eventId;
}

async function afterCommit(db: Db, env: Env | undefined, eventId: string, at: number): Promise<void> {
  if (!env) return;
  try { await deliverFxEvent(db, env, eventId, at); }
  catch (err) { console.error('[fx] اعلان ثبت‌شده در صف باقی ماند:', err instanceof Error ? err.message : err); }
}

/** Adjust one, all, or set a pair; collisions are retried from fresh prices. */
export async function changeFxRates(
  db: Db,
  spec: { kind: 'all'; factor: number } | { kind: 'one'; key: string; factor: number } | { kind: 'set'; key: string; buy: number; sell: number },
  actorUserId: number | null,
  env?: Env,
  now = nowSeconds(),
): Promise<{ updated: number; buyRate?: number; sellRate?: number }> {
  if (spec.kind === 'set') {
    if (!Number.isFinite(spec.buy) || !Number.isFinite(spec.sell) || spec.buy <= 0 || spec.sell <= 0 || spec.sell > spec.buy || spec.buy > 1e12 || spec.sell > 1e12) {
      throw ApiError.validation('نرخ معتبر نیست؛ نرخ فروش باید مثبت و حداکثر برابر نرخ خرید باشد.');
    }
  } else if (!Number.isFinite(spec.factor) || spec.factor <= 0) throw ApiError.validation('درصد تغییر نامعتبر است.');
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await allRates(db);
    const targets = spec.kind === 'all' ? rows : rows.filter((r) => r.currency_key === spec.key);
    if (spec.kind !== 'all' && !targets.length) throw ApiError.validation('این ارز در بازار موجود نیست.');
    const planned = targets.map((rate) => {
      const buy = spec.kind === 'set' ? spec.buy : Math.max(0.0001, roundRate(rate.buy_rate * spec.factor));
      const sell = spec.kind === 'set' ? spec.sell : Math.max(0.0001, roundRate(rate.sell_rate * spec.factor));
      if (buy > MAX_SAFE || sell > MAX_SAFE) throw ApiError.validation('نرخ بیش از حد مجاز است.');
      return { rate, buy, sell };
    });
    const changes = planned.filter((c) => c.buy !== c.rate.buy_rate || c.sell !== c.rate.sell_rate);
    if (!changes.length) return { updated: 0, ...(planned[0] ? { buyRate: planned[0].buy, sellRate: planned[0].sell } : {}) };
    try {
      const id = await commitRates(db, changes, { source: 'admin', slot: null, at: now, actorUserId });
      await afterCommit(db, env, id, now);
      return { updated: changes.length, ...(planned[0] ? { buyRate: planned[0].buy, sellRate: planned[0].sell } : {}) };
    } catch (err) {
      if (!/CHECK constraint failed.*stored_count/i.test(String(err)) || attempt === 2) throw err;
    }
  }
  throw ApiError.conflict('نرخ‌ها هم‌زمان تغییر کردند؛ دوباره تلاش کنید.');
}

interface Factors { pressure: number; economic: number; trade: number; sanctions: number; war: number; circulating: number; }
async function economicFactors(db: Db, now: number): Promise<Map<string, Factors>> {
  // Only persisted game data is used. If a currency has no matching nation,
  // country-specific components are neutral, not invented statistics.
  const [nations, flows, circulation, trades, sanctions] = await Promise.all([
    db.all<{ id: number; catalog_key: string | null; treasury: number; economic_score: number; status: string }>(
      sql`SELECT id, catalog_key, treasury, economic_score, status FROM nations WHERE status NOT IN ('dissolved','banned')`),
    db.all<{ currency: string; net: number }>(sql`SELECT json_extract(meta, '$.currency') AS currency,
        SUM(CASE reference_type WHEN 'currency_buy' THEN CAST(json_extract(meta, '$.qty') AS REAL) ELSE -CAST(json_extract(meta, '$.qty') AS REAL) END) AS net
        FROM transactions WHERE reference_type IN ('currency_buy','currency_sell') AND created_at >= ${now - 1800} AND json_valid(meta)
        GROUP BY json_extract(meta, '$.currency')`),
    db.all<{ currency_key: string; total: number }>(sql`SELECT currency_key, SUM(amount) AS total FROM nation_currencies GROUP BY currency_key`),
    db.all<{ nation_id: number; net: number; volume: number }>(sql`SELECT nation_id,
      SUM(CASE kind WHEN 'export' THEN total WHEN 'import' THEN -total ELSE 0 END) AS net,
      SUM(CASE WHEN kind IN ('export','import') THEN ABS(total) ELSE 0 END) AS volume
      FROM trade_log WHERE created_at >= ${now - 86400} GROUP BY nation_id`),
    db.all<{ to_nation_id: number; count: number }>(sql`SELECT to_nation_id, COUNT(*) AS count FROM nation_sanctions
      WHERE status = 'active' AND starts_at <= ${now} AND ends_at > ${now} GROUP BY to_nation_id`),
  ]);
  const averageTreasury = nations.length ? nations.reduce((s, n) => s + Number(n.treasury), 0) / nations.length : 0;
  const result = new Map<string, Factors>();
  for (const key of Object.keys(FX_BASE_RATES)) {
    const owned = nations.filter((n) => n.catalog_key && (COUNTRY_KEYS[key] ?? []).includes(n.catalog_key));
    const circ = Number(circulation.find((r) => r.currency_key === key)?.total ?? 0);
    const flow = Number(flows.find((r) => r.currency === key)?.net ?? 0);
    const pressure = clip(flow / (20_000 + Math.max(0, circ) * 0.2), -0.012, 0.012);
    const avg = owned.length ? owned.reduce((s, n) => s + Number(n.treasury), 0) / owned.length : 0;
    const economic = owned.length && averageTreasury > 0 ? clip((avg / averageTreasury - 1) * 0.002, -0.004, 0.004) : 0;
    const tradeRows = trades.filter((t) => owned.some((n) => n.id === t.nation_id));
    const net = tradeRows.reduce((s, t) => s + Number(t.net), 0);
    const volume = tradeRows.reduce((s, t) => s + Number(t.volume), 0);
    const trade = volume > 0 ? clip(net / volume * 0.004, -0.004, 0.004) : 0;
    const sanctionCount = sanctions.filter((s) => owned.some((n) => n.id === s.to_nation_id)).reduce((s, r) => s + Number(r.count), 0);
    result.set(key, { pressure, economic, trade, sanctions: -Math.min(0.006, sanctionCount * 0.002), war: owned.some((n) => n.status === 'at_war') ? -0.004 : 0, circulating: circ });
  }
  return result;
}

/** Exactly one real market tick per wall-clock 30-minute slot, including concurrent cron invocations. */
export async function runFxCycle(db: Db, env: Env, now = nowSeconds()): Promise<{ updated: number; skipped: boolean; eventId?: string }> {
  const setting = await db.first<{ value: string }>(sql`SELECT value FROM economy_settings WHERE key = 'fx_auto_enabled'`);
  if (setting) {
    try { if (String(JSON.parse(setting.value)) === '0') return { updated: 0, skipped: true }; } catch { /* malformed setting keeps the default on */ }
  }
  const slot = Math.floor(now / 1800);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await db.first(sql`SELECT event_id FROM currency_market_events WHERE cycle_slot = ${slot}`)) return { updated: 0, skipped: true };
    const [rows, factors] = await Promise.all([allRates(db), economicFactors(db, now)]);
    const planned: FxRateChange[] = [];
    for (const rate of rows) {
      const base = FX_BASE_RATES[rate.currency_key];
      if (!base || rate.buy_rate <= 0 || rate.sell_rate <= 0) continue;
      const f = factors.get(rate.currency_key)!;
      const influence = f.pressure + f.economic + f.trade + f.sanctions + f.war;
      // Balanced signed noise plus modest game-specific pressure. Magnitude is
      // bounded to 1–5%, and reverses near price limits instead of hitting zero.
      const noise = (Math.random() < 0.5 ? -1 : 1) * (0.01 + Math.random() * 0.04);
      const raw = noise + influence;
      let direction = raw < 0 ? -1 : 1;
      const magnitude = clip(Math.abs(raw), 0.0101, 0.0499);
      const mid = (rate.buy_rate + rate.sell_rate) / 2;
      const min = base * 0.25;
      const max = base * 4;
      if (mid * (1 + direction * magnitude) < min) direction = 1;
      if (mid * (1 + direction * magnitude) > max) direction = -1;
      // Legacy manually-set values outside bounds approach them gradually; no
      // automatic tick ever jumps severalfold to force a price back inside.
      if (mid < min) direction = 1;
      if (mid > max) direction = -1;
      const factor = 1 + direction * magnitude;
      const buy = Math.max(0.0001, roundRate(rate.buy_rate * factor));
      const sell = Math.max(0.0001, roundRate(rate.sell_rate * factor));
      if (buy !== rate.buy_rate || sell !== rate.sell_rate) planned.push({ rate, buy, sell });
    }
    try {
      const id = await commitRates(db, planned, { source: 'auto', slot, at: now, factors: Object.fromEntries(factors) });
      await afterCommit(db, env, id, now);
      return { updated: planned.length, skipped: false, eventId: id };
    } catch (err) {
      if (await db.first(sql`SELECT event_id FROM currency_market_events WHERE cycle_slot = ${slot}`)) return { updated: 0, skipped: true };
      if (!/CHECK constraint failed.*stored_count/i.test(String(err)) || attempt === 2) throw err;
    }
  }
  throw ApiError.conflict('نرخ‌های بازار هم‌زمان تغییر کردند.');
}

export type FxDeliveryStatus = 'pending' | 'delivered' | 'unknown';
/** A claim prevents concurrent sends. Ambiguous network failures are never automatically replayed. */
export async function deliverFxEvent(db: Db, env: Env, eventId: string, now = nowSeconds()): Promise<FxDeliveryStatus> {
  if (!env.BOT_TOKEN || !channelIdOf(env)) return 'pending';
  const claim = uuid();
  const row = await db.first<{ body: string; attempts: number }>(sql`UPDATE currency_market_events
    SET status = 'sending', attempts = attempts + 1, claim_token = ${claim}, claimed_at = ${now}, updated_at = ${now}
    WHERE event_id = ${eventId} AND status = 'pending' AND next_attempt_at <= ${now} RETURNING body, attempts`);
  if (!row) {
    const current = await db.first<{ status: string }>(sql`SELECT status FROM currency_market_events WHERE event_id = ${eventId}`);
    return current?.status === 'delivered' ? 'delivered' : current?.status === 'unknown' ? 'unknown' : 'pending';
  }
  let message: { message_id?: number } | null;
  try {
    message = (await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(channelIdOf(env), row.body, { disablePreview: true, parseMode: 'none' })) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } })?.payload;
    const rejected = payload?.ok === false;
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.attempts) - 1), 6)));
    const status = rejected ? 'pending' : 'unknown';
    await db.run(sql`UPDATE currency_market_events SET status = ${status}, next_attempt_at = ${now + delay},
      last_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}, updated_at = ${nowSeconds()}
      WHERE event_id = ${eventId} AND claim_token = ${claim} AND status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE currency_market_events SET status = 'unknown', last_error = 'missing_message_id', updated_at = ${nowSeconds()}
      WHERE event_id = ${eventId} AND claim_token = ${claim} AND status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE currency_market_events SET status = 'delivered', message_id = ${messageId}, last_error = NULL, updated_at = ${nowSeconds()}
    WHERE event_id = ${eventId} AND claim_token = ${claim} AND status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepFxEvents(db: Db, env: Env, now = nowSeconds()): Promise<number> {
  await db.run(sql`UPDATE currency_market_events SET status = 'unknown', last_error = 'interrupted', updated_at = ${now}
    WHERE status = 'sending' AND claimed_at <= ${now - 300}`);
  if (!env.BOT_TOKEN || !channelIdOf(env)) return 0;
  const rows = await db.all<{ event_id: string }>(sql`SELECT event_id FROM currency_market_events
    WHERE status = 'pending' AND next_attempt_at <= ${now} ORDER BY created_at, event_id LIMIT 25`);
  for (const row of rows) await deliverFxEvent(db, env, row.event_id, now);
  return rows.length;
}

/** Only use after a primary admin has checked the event ID in the channel. */
export async function resolveUnknownFxEvent(db: Db, eventId: string, exists: boolean, now = nowSeconds()): Promise<boolean> {
  const row = await db.first(sql`UPDATE currency_market_events SET status = ${exists ? 'delivered' : 'pending'},
    next_attempt_at = ${now}, claim_token = NULL, claimed_at = NULL,
    last_error = ${exists ? 'verified_by_admin' : null}, updated_at = ${now}
    WHERE event_id = ${eventId} AND status = 'unknown' RETURNING event_id`);
  return Boolean(row);
}
