import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ApiError } from '../core/errors';
import type { NationRow } from '../db/queries';
import { spendTreasury, creditTreasury } from './coinSpend';
import { audit } from './auditService';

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
  if (!Number.isFinite(qty) || qty <= 0) throw ApiError.validation('تعداد وارد شده معتبر نیست.');
  if (qty > 1_000_000_000) throw ApiError.validation('تعداد بیش از حد مجاز است.');
  return Math.floor(qty);
}

export async function buyCurrency(db: Db, nation: NationRow, currencyKey: string, qtyRaw: unknown, actor?: { userId: number; telegramId: number }) {
  if (!(await fxMarketEnabled(db))) throw ApiError.forbidden('🔴 بازار ارز موقتاً توسط مدیریت غیرفعال شده است.');
  const rate = await getCurrencyRate(db, currencyKey);
  if (!rate) throw ApiError.validation('این ارز در بازار موجود نیست.');
  const qty = assertQty(qtyRaw);
  const total = Math.round(qty * rate.buy_rate);
  if (total > nation.treasury) throw ApiError.validation(`موجودی کافی نیست. هزینه این خرید ${total.toLocaleString('en-US')}$ است.`);
  const at = nowSeconds();
  const treasuryAfter = await spendTreasury(db, nation, {
    amount: total,
    referenceType: 'currency_buy',
    reason: `خرید ${qty.toLocaleString('en-US')} واحد ${rate.name_fa}`,
    meta: { currency: currencyKey, qty, rate: rate.buy_rate },
    idempotencyPrefix: 'fx',
  });
  await db.run(
    sql`INSERT INTO nation_currencies (nation_id, currency_key, amount, updated_at)
         VALUES (${nation.id}, ${currencyKey}, ${qty}, ${at})
         ON CONFLICT (nation_id, currency_key) DO UPDATE SET amount = amount + excluded.amount, updated_at = excluded.updated_at`,
  );
  if (actor) await audit(db, { actor, action: 'currency.buy', targetType: 'nation', targetId: nation.id, after: { currencyKey, qty, total } });
  return { qty, total, treasuryAfter, rate };
}

export async function sellCurrency(db: Db, nation: NationRow, currencyKey: string, qtyRaw: unknown, actor?: { userId: number; telegramId: number }) {
  if (!(await fxMarketEnabled(db))) throw ApiError.forbidden('🔴 بازار ارز موقتاً توسط مدیریت غیرفعال شده است.');
  const rate = await getCurrencyRate(db, currencyKey);
  if (!rate) throw ApiError.validation('این ارز در بازار موجود نیست.');
  const qty = assertQty(qtyRaw);
  const holdings = await getHoldings(db, nation.id);
  const have = holdings.get(currencyKey) ?? 0;
  if (have < qty) throw ApiError.validation(`موجودی ${rate.name_fa} شما کافی نیست. شما ${have.toLocaleString('en-US')} واحد دارید.`);
  const total = Math.round(qty * rate.sell_rate);
  const at = nowSeconds();
  await db.batch([
    sql`UPDATE nation_currencies SET amount = MAX(0, amount - ${qty}), updated_at = ${at}
         WHERE nation_id = ${nation.id} AND currency_key = ${currencyKey}`,
  ]);
  const treasuryAfter = await creditTreasury(db, nation, {
    amount: total,
    referenceType: 'currency_sell',
    reason: `فروش ${qty.toLocaleString('en-US')} واحد ${rate.name_fa}`,
    meta: { currency: currencyKey, qty, rate: rate.sell_rate },
    idempotencyPrefix: 'fx',
  });
  if (actor) await audit(db, { actor, action: 'currency.sell', targetType: 'nation', targetId: nation.id, after: { currencyKey, qty, total } });
  return { qty, total, treasuryAfter, rate };
}

/** نرخ‌های خرید/فروش هر ارز را مدیر تعیین می‌کند */
export async function setCurrencyRate(db: Db, currencyKey: string, buyRaw: unknown, sellRaw: unknown, actorUserId: number | null) {
  const buy = Number(buyRaw);
  const sell = Number(sellRaw);
  if (!Number.isFinite(buy) || !Number.isFinite(sell) || buy <= 0 || sell <= 0 || buy > 1e12 || sell > 1e12) {
    throw ApiError.validation('نرخ وارد شده معتبر نیست.');
  }
  const at = nowSeconds();
  const row = await db.first<{ currency_key: string }>(sql`SELECT currency_key FROM currency_rates WHERE currency_key = ${currencyKey}`);
  if (!row) throw ApiError.validation('این ارز در بازار موجود نیست.');
  await db.run(
    sql`UPDATE currency_rates SET buy_rate = ${buy}, sell_rate = ${sell}, updated_at = ${at} WHERE currency_key = ${currencyKey}`,
  );
  if (actorUserId) {
    await audit(db, { actor: { userId: actorUserId, telegramId: 0 }, action: 'currency.rate_set', targetType: 'currency', targetId: null, after: { currencyKey, buy, sell } });
  }
  return { currencyKey, buyRate: buy, sellRate: sell };
}

/* ===================== ⚙️ موتور خودکار نوسان بازار ارز (هر ۳۰ دقیقه) ===================== */

const ECONOMY_KEYS = { auto: 'fx_auto_enabled', market: 'fx_market_enabled', spread: 'fx_spread_pct' } as const;

const BASE_RATES: Record<string, number> = {
  usd: 95000, eur: 103000, gbp: 121000, cny: 13500, jpy: 620, rub: 1100,
  cad: 70000, aud: 62000, chf: 108000, try: 2800, sar: 25300, aed: 25900,
  inr: 1140, brl: 17200, krw: 68, zar: 5300,
};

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
export async function fxIntervalMinutes(db: Db): Promise<number> {
  const raw = Number(await getFxSetting(db, 'fx_interval_minutes', '30'));
  return Number.isFinite(raw) && raw >= 5 && raw <= 720 ? Math.floor(raw) : 30;
}
export async function setFxIntervalMinutes(db: Db, minutes: number) {
  const clean = Math.max(5, Math.min(720, Math.floor(Number(minutes) || 30)));
  await setFxSetting(db, 'fx_interval_minutes', String(clean));
  return clean;
}
export async function setFxAutoEnabled(db: Db, enabled: boolean) { await setFxSetting(db, ECONOMY_KEYS.auto, enabled ? '1' : '0'); }
export async function setFxMarketEnabled(db: Db, enabled: boolean) { await setFxSetting(db, ECONOMY_KEYS.market, enabled ? '1' : '0'); }
export async function setFxSpreadPct(db: Db, pct: number) {
  const clean = Math.max(0.5, Math.min(10, Number(pct) || 3));
  await setFxSetting(db, ECONOMY_KEYS.spread, String(clean));
}

/** افزایش/کاهش گروهی قیمت همهٔ ارزها با درصد (دکمه‌های «افزایش/کاهش قیمت ارز») */
export async function adjustAllRates(db: Db, pct: number, actorUserId: number | null) {
  const factor = 1 + Math.max(-0.2, Math.min(0.2, pct));
  const now = nowSeconds();
  const rows = await db.all<{ currency_key: string; buy_rate: number; sell_rate: number }>(
    sql`SELECT currency_key, buy_rate, sell_rate FROM currency_rates`,
  );
  const stmts = rows.map((r) => {
    const nb = Math.max(1, Math.round(r.buy_rate * factor));
    const ns = Math.max(1, Math.round(r.sell_rate * factor));
    return [
      sql`UPDATE currency_rates SET buy_rate = ${nb}, sell_rate = ${ns}, updated_at = ${now} WHERE currency_key = ${r.currency_key}`,
      sql`INSERT INTO currency_history (currency_key, old_buy, old_sell, new_buy, new_sell, source, created_at)
           VALUES (${r.currency_key}, ${r.buy_rate}, ${r.sell_rate}, ${nb}, ${ns}, 'admin', ${now})`,
    ];
  }).flat();
  if (stmts.length) await db.batch(stmts);
  if (actorUserId) await audit(db, { actor: { userId: actorUserId, telegramId: 0 }, action: 'currency.adjust_all', targetType: 'currency', targetId: null, after: { pct } });
  return { updated: rows.length };
}

/** نوسان یک ارز با درصد (دکمه‌های +۱٪/−۱٪/+۵٪/−۵٪) */
export async function adjustOneRate(db: Db, currencyKey: string, pct: number, actorUserId: number | null) {
  const row = await db.first<{ buy_rate: number; sell_rate: number }>(
    sql`SELECT buy_rate, sell_rate FROM currency_rates WHERE currency_key = ${currencyKey}`,
  );
  if (!row) throw ApiError.validation('این ارز در بازار موجود نیست.');
  const factor = 1 + Math.max(-0.5, Math.min(0.5, pct));
  const now = nowSeconds();
  const nb = Math.max(1, Math.round(row.buy_rate * factor));
  const ns = Math.max(1, Math.round(row.sell_rate * factor));
  await db.batch([
    sql`UPDATE currency_rates SET buy_rate = ${nb}, sell_rate = ${ns}, updated_at = ${now} WHERE currency_key = ${currencyKey}`,
    sql`INSERT INTO currency_history (currency_key, old_buy, old_sell, new_buy, new_sell, source, created_at)
         VALUES (${currencyKey}, ${row.buy_rate}, ${row.sell_rate}, ${nb}, ${ns}, 'admin', ${now})`,
  ]);
  if (actorUserId) await audit(db, { actor: { userId: actorUserId, telegramId: 0 }, action: 'currency.adjust_one', targetType: 'currency', targetId: null, after: { currencyKey, pct } });
  return { buyRate: nb, sellRate: ns };
}

/** نوسان خودکار ۳۰ دقیقه‌ای — مبتنی بر جریان خرید/فروش اخیر + تصادف تصادفی + بازگشت آرام به مبنا */
export async function fluctuateCurrencyRates(db: Db, now = nowSeconds()) {
  if (!(await fxAutoEnabled(db))) return { updated: 0, skipped: true };
  const spreadPct = await fxSpreadPct(db);
  const halfSpread = spreadPct / 100 / 2;
  const since = now - 30 * 60;

  // جریان خالص ۳۰ دقیقهٔ گذشته (خرید = مثبت، فروش = منفی)
  const flowRows = await db.all<{ reference_type: string; meta: string | null }>(
    sql`SELECT reference_type, meta FROM transactions WHERE reference_type IN ('currency_buy','currency_sell') AND created_at >= ${since}`,
  ).catch(() => [] as { reference_type: string; meta: string | null }[]);
  const net = new Map<string, number>();
  for (const r of flowRows) {
    try {
      const m = JSON.parse(r.meta ?? '{}');
      const key = String(m.currency ?? '');
      const qty = Number(m.qty ?? 0);
      if (!key || !Number.isFinite(qty)) continue;
      const sign = r.reference_type === 'currency_buy' ? 1 : -1;
      net.set(key, (net.get(key) ?? 0) + sign * qty);
    } catch {
      /* ignore */
    }
  }

  const rows = await db.all<{ currency_key: string; buy_rate: number; sell_rate: number }>(
    sql`SELECT currency_key, buy_rate, sell_rate FROM currency_rates`,
  );
  let updated = 0;
  for (const row of rows) {
    const key = row.currency_key;
    const mid = (Number(row.buy_rate) + Number(row.sell_rate)) / 2;
    if (!Number.isFinite(mid) || mid <= 0) continue;
    const pressure = Math.max(-0.04, Math.min(0.04, (net.get(key) ?? 0) / 20000));
    const noise = (Math.random() - 0.5) * 0.03; // ±۱.۵٪
    const base = BASE_RATES[key];
    const reversion = base ? (base / mid - 1) * 0.05 : 0; // بازگشت آرام به نرخ آغازین
    const nextMid = mid * Math.max(0.5, Math.min(2, 1 + pressure + noise + reversion));
    const nb = Math.max(1, Math.round(nextMid * (1 + halfSpread)));
    const ns = Math.max(1, Math.round(nextMid * (1 - halfSpread)));
    if (Math.abs(nb - row.buy_rate) / row.buy_rate < 0.001 && Math.abs(ns - row.sell_rate) / row.sell_rate < 0.001) continue;
    await db.batch([
      sql`UPDATE currency_rates SET buy_rate = ${nb}, sell_rate = ${ns}, updated_at = ${now} WHERE currency_key = ${key}`,
      sql`INSERT INTO currency_history (currency_key, old_buy, old_sell, new_buy, new_sell, source, created_at)
           VALUES (${key}, ${row.buy_rate}, ${row.sell_rate}, ${nb}, ${ns}, 'auto', ${now})`,
    ]);
    updated += 1;
  }
  return { updated };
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
