import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ApiError } from '../core/errors';
import type { NationRow } from '../db/queries';
import { uuid } from '../core/ids';
import type { Env } from '../types';
import { changeFxRates, runFxCycle } from './currencyMarketService';

export interface CurrencyRateRow {
  currency_key: string;
  name_fa: string;
  emoji: string;
  buy_rate: number;
  sell_rate: number;
}

export async function listCurrencyRates(db: Db): Promise<CurrencyRateRow[]> {
  const rows = await db.all<CurrencyRateRow>(
    sql`SELECT currency_key, name_fa, emoji, buy_rate, sell_rate FROM currency_rates ORDER BY CASE currency_key
          WHEN 'usd' THEN 1 WHEN 'eur' THEN 2 WHEN 'gbp' THEN 3 WHEN 'cny' THEN 4 WHEN 'jpy' THEN 5 WHEN 'rub' THEN 6 ELSE 99 END`,
  );
  return rows.map((r) => ({ ...r, buy_rate: Number(r.buy_rate), sell_rate: Number(r.sell_rate) }));
}

export async function getCurrencyRate(db: Db, key: string): Promise<CurrencyRateRow | null> {
  const row = await db.first<CurrencyRateRow>(
    sql`SELECT currency_key, name_fa, emoji, buy_rate, sell_rate FROM currency_rates WHERE currency_key = ${key}`,
  );
  if (!row) return null;
  return { ...row, buy_rate: Number(row.buy_rate), sell_rate: Number(row.sell_rate) };
}

export async function getHoldings(db: Db, nationId: number): Promise<Map<string, number>> {
  const rows = await db.all<{ currency_key: string; amount: number }>(
    sql`SELECT currency_key, amount FROM nation_currencies WHERE nation_id = ${nationId}`,
  );
  return new Map(rows.map((r) => [r.currency_key, Number(r.amount)]));
}

function assertQty(raw: unknown): number {
  const qty = Number(raw);
  if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 1_000_000_000) throw ApiError.validation('تعداد باید عدد صحیح معتبر و بزرگ‌تر از صفر باشد.');
  return qty;
}

type FxActor = { userId: number; telegramId: number };
type FxTradeOpts = { draftToken?: string };

/**
 * The ledger row is inserted using the CURRENT rates and balances at the moment
 * the D1 transaction starts. Every subsequent mutation is gated on that row.
 * A bot preview, when supplied, is consumed in the same batch; stale buttons,
 * simultaneous confirmations, insufficient balances and DB failures do not
 * create money or consume a replacement preview.
 */
async function tradeCurrency(db: Db, nation: NationRow, currencyKey: string, qtyRaw: unknown, side: 'buy' | 'sell', actor?: FxActor, opts: FxTradeOpts = {}) {
  const qty = assertQty(qtyRaw);
  const rate = await getCurrencyRate(db, currencyKey);
  if (!rate) throw ApiError.validation('این ارز در بازار موجود نیست.');
  if (!(await fxMarketEnabled(db))) throw ApiError.forbidden('🔴 بازار ارز موقتاً توسط مدیریت غیرفعال شده است.');
  const token = opts.draftToken ?? null;
  if (token !== null && (!actor || !/^[a-z0-9]{16}$/.test(token))) throw ApiError.conflict('پیش‌نمایش معامله نامعتبر است.');
  const now = nowSeconds();
  const key = `fx:${nation.id}:${uuid()}`;
  const id = uuid();
  const isBuy = side === 'buy';
  const ref = isBuy ? 'currency_buy' : 'currency_sell';
  const stmts = [
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
      idempotency_key, reference_type, reason, meta, created_at)
      SELECT ${id}, n.id, ${isBuy ? 'purchase' : 'revenue'},
        CASE WHEN ${isBuy} THEN -ROUND(${qty} * r.buy_rate) ELSE ROUND(${qty} * r.sell_rate) END,
        n.treasury, n.treasury + CASE WHEN ${isBuy} THEN -ROUND(${qty} * r.buy_rate) ELSE ROUND(${qty} * r.sell_rate) END,
        'coin', ${key}, ${ref}, ${`${isBuy ? 'خرید' : 'فروش'} ${qty} واحد ${rate.name_fa}`},
        json_object('currency', r.currency_key, 'qty', ${qty}, 'rate', CASE WHEN ${isBuy} THEN r.buy_rate ELSE r.sell_rate END,
                    'buyRate', r.buy_rate, 'sellRate', r.sell_rate), ${now}
      FROM nations n JOIN currency_rates r ON r.currency_key = ${currencyKey}
      WHERE n.id = ${nation.id} AND n.status NOT IN ('dissolved','banned','frozen')
        AND (${actor?.userId ?? null} IS NULL OR n.owner_user_id = ${actor?.userId ?? null})
        AND NOT EXISTS (SELECT 1 FROM economy_settings WHERE key = 'fx_market_enabled' AND json_valid(value) AND CAST(json_extract(value, '$') AS TEXT) = '0')
        AND ROUND(${qty} * CASE WHEN ${isBuy} THEN r.buy_rate ELSE r.sell_rate END) BETWEEN 1 AND 9007199254740991
        AND (CASE WHEN ${isBuy} THEN n.treasury >= ROUND(${qty} * r.buy_rate)
             ELSE n.treasury + ROUND(${qty} * r.sell_rate) <= 9007199254740991 AND EXISTS (
               SELECT 1 FROM nation_currencies WHERE nation_id = n.id AND currency_key = r.currency_key AND amount >= ${qty}) END)
        AND (${token} IS NULL OR EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor?.userId ?? null} AND f.nation_id = n.id
          AND f.state = 'fxflow' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
          AND json_extract(f.data, '$.step') = 'confirm' AND json_extract(f.data, '$.confirmToken') = ${token}
          AND json_extract(f.data, '$.currency') = ${currencyKey} AND json_extract(f.data, '$.side') = ${side} AND json_extract(f.data, '$.qty') = ${qty}))`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${key}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${key})`,
  ];
  if (isBuy) {
    stmts.push(sql`INSERT INTO nation_currencies (nation_id, currency_key, amount, updated_at)
      SELECT ${nation.id}, ${currencyKey}, ${qty}, ${now} WHERE EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${key})
      ON CONFLICT (nation_id, currency_key) DO UPDATE SET amount = amount + excluded.amount, updated_at = excluded.updated_at`);
  } else {
    stmts.push(sql`UPDATE nation_currencies SET amount = amount - ${qty}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND currency_key = ${currencyKey} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${key})`);
  }
  stmts.push(sql`UPDATE nation_economy SET
      total_spent = total_spent + CASE WHEN ${isBuy} THEN -(SELECT amount FROM transactions WHERE idempotency_key = ${key}) ELSE 0 END,
      total_income = total_income + CASE WHEN ${isBuy} THEN 0 ELSE (SELECT amount FROM transactions WHERE idempotency_key = ${key}) END,
      updated_at = ${now} WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${key})`);
  if (actor) stmts.push(sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, ${isBuy ? 'currency.buy' : 'currency.sell'}, 'nation', ${nation.id}, meta, ${now}
      FROM transactions WHERE idempotency_key = ${key}`);
  if (token && actor) stmts.push(sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id}
      AND state = 'fxflow' AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${token}
      AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${key})`);
  await db.batch(stmts);
  const tx = await db.first<{ amount: number; balance_after: number; meta: string }>(
    sql`SELECT amount, balance_after, meta FROM transactions WHERE idempotency_key = ${key}`,
  );
  if (!tx) {
    if (!(await fxMarketEnabled(db))) throw ApiError.forbidden('🔴 بازار ارز موقتاً توسط مدیریت غیرفعال شده است.');
    if (token && actor) {
      const draft = await db.first(sql`SELECT 1 FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id}
        AND state = 'fxflow' AND (expires_at IS NULL OR expires_at > ${now}) AND json_valid(data)
        AND json_extract(data, '$.confirmToken') = ${token}`);
      if (!draft) throw ApiError.conflict('پیش‌نمایش قدیمی، منقضی یا قبلاً تأیید شده است.');
    }
    throw ApiError.validation('موجودی کافی نیست یا معامله با نرخ فعلی قابل انجام نیست.');
  }
  const meta = JSON.parse(tx.meta) as { buyRate: number; sellRate: number };
  return { qty, total: Math.abs(Number(tx.amount)), treasuryAfter: Number(tx.balance_after), rate: { ...rate, buy_rate: Number(meta.buyRate), sell_rate: Number(meta.sellRate) } };
}

export async function buyCurrency(db: Db, nation: NationRow, currencyKey: string, qtyRaw: unknown, actor?: FxActor, opts: FxTradeOpts = {}) {
  return tradeCurrency(db, nation, currencyKey, qtyRaw, 'buy', actor, opts);
}
export async function sellCurrency(db: Db, nation: NationRow, currencyKey: string, qtyRaw: unknown, actor?: FxActor, opts: FxTradeOpts = {}) {
  return tradeCurrency(db, nation, currencyKey, qtyRaw, 'sell', actor, opts);
}

export async function setCurrencyRate(db: Db, currencyKey: string, buyRaw: unknown, sellRaw: unknown, actorUserId: number | null, env?: Env) {
  const buy = Number(buyRaw); const sell = Number(sellRaw);
  await changeFxRates(db, { kind: 'set', key: currencyKey, buy, sell }, actorUserId, env);
  return { currencyKey, buyRate: buy, sellRate: sell };
}

/* ===================== ⚙️ موتور خودکار نوسان بازار ارز (هر ۳۰ دقیقه) ===================== */

const ECONOMY_KEYS = { auto: 'fx_auto_enabled', market: 'fx_market_enabled', spread: 'fx_spread_pct' } as const;

async function getFxSetting(db: Db, key: string, fallback: string): Promise<string> {
  try {
    const row = await db.first<{ value: string }>(sql`SELECT value FROM economy_settings WHERE key = ${key}`);
    if (!row) return fallback;
    const parsed = JSON.parse(row.value);
    return String(parsed ?? fallback);
  } catch {
    return fallback;
  }
}
async function setFxSetting(db: Db, key: string, value: unknown): Promise<void> {
  const at = nowSeconds();
  await db.run(
    sql`INSERT INTO economy_settings (key, value, value_type, updated_by, updated_at) VALUES (${key}, ${JSON.stringify(value)}, 'json', NULL, ${at})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
}

export async function fxAutoEnabled(db: Db): Promise<boolean> {
  return (await getFxSetting(db, ECONOMY_KEYS.auto, '1')) !== '0';
}
export async function fxMarketEnabled(db: Db): Promise<boolean> {
  return (await getFxSetting(db, ECONOMY_KEYS.market, '1')) !== '0';
}
export async function fxSpreadPct(db: Db): Promise<number> {
  const raw = Number(await getFxSetting(db, ECONOMY_KEYS.spread, '3'));
  return Number.isFinite(raw) && raw >= 0.5 && raw <= 10 ? raw : 3;
}
export async function fxIntervalMinutes(_db: Db): Promise<number> { return 30; }
export async function setFxIntervalMinutes(_db: Db, minutes: number) {
  if (Number(minutes) !== 30) throw ApiError.validation('بازهٔ بازار ارز طبق قوانین بازی ۳۰ دقیقه است.');
  return 30;
}
export async function setFxAutoEnabled(db: Db, enabled: boolean) { await setFxSetting(db, ECONOMY_KEYS.auto, enabled ? '1' : '0'); }
export async function setFxMarketEnabled(db: Db, enabled: boolean) { await setFxSetting(db, ECONOMY_KEYS.market, enabled ? '1' : '0'); }
export async function setFxSpreadPct(db: Db, pct: number) {
  const clean = Math.max(0.5, Math.min(10, Number(pct) || 3));
  await setFxSetting(db, ECONOMY_KEYS.spread, String(clean));
}

/** Admin rate changes are atomic with history and a grouped channel outbox. */
export async function adjustAllRates(db: Db, pct: number, actorUserId: number | null, env?: Env) {
  if (!Number.isFinite(pct)) throw ApiError.validation('درصد تغییر نامعتبر است.');
  return changeFxRates(db, { kind: 'all', factor: 1 + Math.max(-0.2, Math.min(0.2, pct)) }, actorUserId, env);
}
export async function adjustOneRate(db: Db, currencyKey: string, pct: number, actorUserId: number | null, env?: Env) {
  if (!Number.isFinite(pct)) throw ApiError.validation('درصد تغییر نامعتبر است.');
  return changeFxRates(db, { kind: 'one', key: currencyKey, factor: 1 + Math.max(-0.5, Math.min(0.5, pct)) }, actorUserId, env);
}
export async function fluctuateCurrencyRates(db: Db, now = nowSeconds(), env: Env = {} as Env) {
  return runFxCycle(db, env, now);
}

export async function fxStatus(db: Db) {
  const rows = await db.all<any>(
    sql`SELECT currency_key, name_fa, emoji, buy_rate, sell_rate, updated_at FROM currency_rates ORDER BY currency_key`,
  );
  const [auto, market, spread] = await Promise.all([fxAutoEnabled(db), fxMarketEnabled(db), fxSpreadPct(db)]);
  return { rates: rows, auto, market, spread };
}

export async function fxHistory(db: Db, currencyKey: string | null, limit = 30) {
  return db.all<any>(
    currencyKey
      ? sql`SELECT * FROM currency_history WHERE currency_key = ${currencyKey} ORDER BY id DESC LIMIT ${limit}`
      : sql`SELECT * FROM currency_history ORDER BY id DESC LIMIT ${limit}`,
  );
}
