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
  const rate = await getCurrencyRate(db, currencyKey);
  if (!rate) throw ApiError.validation('این ارز در بازار موجود نیست.');
  const qty = assertQty(qtyRaw);
  const total = Math.round(qty * rate.buy_rate);
  if (total > nation.treasury) throw ApiError.validation(`موجودی کافی نیست. هزینه این خرید ${total.toLocaleString('en-US')} سکه است.`);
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
