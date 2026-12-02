import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import type { Env } from '../types';
import { TelegramApi } from '../bot/telegram';
import { channelIdOf, CHANNEL_TAGLINE } from './channelService';

const DAY = 86_400;
const MAX_SAFE = 9_007_199_254_740_991;
const clamp = (v: number, low: number, high: number) => Math.max(low, Math.min(high, v));

interface CarRow {
  model_key: string; template_code: string; name_fa: string; emoji: string;
  initial_cost: number; daily_per_level: number; sell_price: number; min_price: number; max_price: number;
  template_id: number | null; level: number; anchor_at: number | null; last_cycle: number; stock: number; deployed: number; locked: number;
}

export function nextLineCost(initialCost: number, currentLevel: number): number {
  return initialCost * (currentLevel + 1);
}
export function carBuyPrice(sellPrice: number): number { return Math.ceil(sellPrice * 1.1); }

async function rows(db: Db, nationId: number): Promise<CarRow[]> {
  return db.all<CarRow>(sql`SELECT m.*, t.id AS template_id, COALESCE(l.level, 0) AS level, l.anchor_at,
    COALESCE(l.last_cycle, 0) AS last_cycle, COALESCE(i.quantity, 0) AS stock, COALESCE(d.quantity, 0) AS deployed,
    COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id = ${nationId} AND e.template_id = t.id AND e.ends_at > ${nowSeconds()}), 0)
      + COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id = ${nationId} AND template_id = t.id), 0)
      + COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id = ${nationId} AND template_id = t.id), 0) AS locked
    FROM car_models m
    LEFT JOIN equipment_categories c ON c.key = 'apc'
    LEFT JOIN equipment_templates t ON t.code = m.template_code AND t.category_id = c.id AND t.is_active = 1
    LEFT JOIN nation_car_lines l ON l.nation_id = ${nationId} AND l.model_key = m.model_key
    LEFT JOIN nation_inventory i ON i.nation_id = ${nationId} AND i.template_id = t.id
    LEFT JOIN nation_deployed d ON d.nation_id = ${nationId} AND d.template_id = t.id
    ORDER BY CASE m.model_key WHEN 'peugeot' THEN 1 WHEN 'pride' THEN 2 WHEN 'lambo' THEN 3 ELSE 4 END`);
}

/**
 * Credits all overdue cycles for one line in one transaction. The last_cycle
 * compare-and-set and a unique run prevent duplicate production under races.
 * Upgrade settles the previous level first, so catch-up is not retroactively
 * paid at a new rate. The first unit appears after a real 24-hour interval.
 */
export async function settleCarLine(db: Db, nationId: number, modelKey: string, now = nowSeconds()): Promise<number> {
  const line = await db.first<{ level: number; anchor_at: number; last_cycle: number; daily_per_level: number; template_id: number }>(
    sql`SELECT l.level, l.anchor_at, l.last_cycle, m.daily_per_level, t.id AS template_id
      FROM nation_car_lines l JOIN car_models m ON m.model_key = l.model_key
      JOIN equipment_categories c ON c.key = 'apc'
      JOIN equipment_templates t ON t.category_id = c.id AND t.code = m.template_code AND t.is_active = 1
      WHERE l.nation_id = ${nationId} AND l.model_key = ${modelKey} AND l.level > 0`,
  );
  if (!line) return 0;
  const due = Math.max(0, Math.floor((now - Number(line.anchor_at)) / DAY));
  const previous = Number(line.last_cycle);
  if (due <= previous) return 0;
  const quantity = (due - previous) * Number(line.daily_per_level) * Number(line.level);
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw ApiError.validation('مقدار تولید نامعتبر است.');
  const runId = uuid();
  const result = await db.batch([
    sql`INSERT INTO car_production_runs (run_id, nation_id, model_key, first_cycle, last_cycle, level, quantity, created_at)
      SELECT ${runId}, l.nation_id, l.model_key, ${previous + 1}, ${due}, l.level, ${quantity}, ${now}
      FROM nation_car_lines l JOIN nations n ON n.id = l.nation_id
      WHERE l.nation_id = ${nationId} AND l.model_key = ${modelKey} AND l.level = ${line.level}
        AND l.anchor_at = ${line.anchor_at} AND l.last_cycle = ${previous} AND n.status NOT IN ('dissolved','banned')
      RETURNING run_id`,
    sql`UPDATE nation_car_lines SET last_cycle = ${due}, updated_at = ${now} WHERE nation_id = ${nationId} AND model_key = ${modelKey}
      AND EXISTS (SELECT 1 FROM car_production_runs WHERE run_id = ${runId})`,
    sql`INSERT INTO nation_inventory (nation_id, template_id, quantity, created_at, updated_at)
      SELECT ${nationId}, ${line.template_id}, ${quantity}, ${now}, ${now} WHERE EXISTS (SELECT 1 FROM car_production_runs WHERE run_id = ${runId})
      ON CONFLICT (nation_id, template_id) DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = excluded.updated_at`,
  ]);
  return result[0]?.results?.length ? quantity : 0;
}

export async function settleNationCarLines(db: Db, nationId: number, now = nowSeconds()): Promise<number> {
  const due = await db.all<{ model_key: string }>(sql`SELECT model_key FROM nation_car_lines
    WHERE nation_id = ${nationId} AND level > 0 AND anchor_at + (last_cycle + 1) * ${DAY} <= ${now}`);
  let units = 0;
  for (const row of due) units += await settleCarLine(db, nationId, row.model_key, now);
  return units;
}

export async function sweepCarProduction(db: Db, now = nowSeconds(), limit = 100): Promise<number> {
  const due = await db.all<{ nation_id: number; model_key: string }>(sql`SELECT l.nation_id, l.model_key FROM nation_car_lines l
    JOIN nations n ON n.id = l.nation_id WHERE l.level > 0 AND n.status NOT IN ('dissolved','banned')
      AND l.anchor_at + (l.last_cycle + 1) * ${DAY} <= ${now} ORDER BY l.anchor_at + (l.last_cycle + 1) * ${DAY} LIMIT ${limit}`);
  let units = 0;
  for (const row of due) units += await settleCarLine(db, Number(row.nation_id), row.model_key, now);
  return units;
}

export async function carState(db: Db, nation: NationRow, now = nowSeconds()) {
  await settleNationCarLines(db, nation.id, now);
  const [all, fresh] = await Promise.all([rows(db, nation.id), db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`)]);
  return {
    treasury: Number(fresh?.treasury ?? 0),
    models: all.map((r) => ({
      key: r.model_key, nameFa: r.name_fa, emoji: r.emoji, templateId: r.template_id === null ? null : Number(r.template_id),
      initialCost: Number(r.initial_cost), level: Number(r.level), maxLevel: 10,
      nextCost: Number(r.level) >= 10 ? null : nextLineCost(Number(r.initial_cost), Number(r.level)),
      dailyOutput: Number(r.level) * Number(r.daily_per_level), dailyPerLevel: Number(r.daily_per_level), stock: Number(r.stock),
      available: Math.max(0, Number(r.stock) - Number(r.deployed) - Number(r.locked)),
      sellPrice: Number(r.sell_price), buyPrice: carBuyPrice(Number(r.sell_price)),
      nextProductionAt: r.anchor_at && Number(r.level) > 0 ? Number(r.anchor_at) + (Number(r.last_cycle) + 1) * DAY : null,
    })),
  };
}

export async function upgradeCarLine(
  db: Db, nation: NationRow, modelKey: string, expectedLevel: number,
  actor: { userId: number; telegramId: number }, token: string, now = nowSeconds(),
) {
  if (!/^[a-z0-9]{16}$/.test(token) || !Number.isInteger(expectedLevel) || expectedLevel < 0 || expectedLevel >= 10) throw ApiError.validation('پیش‌نمایش ارتقا معتبر نیست.');
  await settleCarLine(db, nation.id, modelKey, now);
  const model = (await rows(db, nation.id)).find((r) => r.model_key === modelKey);
  if (!model || !model.template_id) throw ApiError.validation('خط یا قالب خودرو در دسترس نیست.');
  const cost = nextLineCost(Number(model.initial_cost), expectedLevel);
  if (!Number.isSafeInteger(cost)) throw ApiError.validation('هزینه نامعتبر است.');
  const txKey = `carline:${nation.id}:${token}`;
  const txId = uuid();
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO nation_car_lines (nation_id, model_key, level, anchor_at, last_cycle, updated_at)
      SELECT n.id, m.model_key, 0, ${now}, 0, ${now} FROM nations n JOIN car_models m ON m.model_key = ${modelKey}
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${actor.userId}`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
        idempotency_key, reference_type, reason, meta, created_at)
      SELECT ${txId}, n.id, 'purchase', -${cost}, n.treasury, n.treasury - ${cost}, 'coin', ${txKey}, 'car_line_upgrade',
        ${`ارتقای خط تولید ${model.name_fa} به سطح ${expectedLevel + 1}`}, json_object('model', ${modelKey}, 'level', ${expectedLevel + 1}), ${now}
      FROM nations n JOIN nation_car_lines l ON l.nation_id = n.id AND l.model_key = ${modelKey}
      JOIN car_models m ON m.model_key = l.model_key
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${actor.userId} AND n.status NOT IN ('dissolved','banned','frozen')
        AND n.treasury >= ${cost} AND l.level = ${expectedLevel} AND ${cost} = m.initial_cost * (l.level + 1)
        AND (l.level = 0 OR l.anchor_at + (l.last_cycle + 1) * ${DAY} > ${now})
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.nation_id = n.id
          AND f.state = 'car:upgrade' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
          AND json_extract(f.data, '$.token') = ${token} AND json_extract(f.data, '$.model') = ${modelKey}
          AND json_extract(f.data, '$.level') = ${expectedLevel}) RETURNING id`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${txKey})`,
    sql`UPDATE nation_car_lines SET level = ${expectedLevel + 1}, anchor_at = CASE WHEN level = 0 THEN ${now} ELSE anchor_at END,
      last_cycle = CASE WHEN level = 0 THEN 0 ELSE last_cycle END, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND model_key = ${modelKey} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${txKey})`,
    sql`UPDATE nation_economy SET total_spent = total_spent + ${cost}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${txKey})`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, 'car.line_upgrade', 'nation', ${nation.id}, meta, ${now} FROM transactions WHERE idempotency_key = ${txKey}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id} AND state = 'car:upgrade'
      AND json_valid(data) AND json_extract(data, '$.token') = ${token} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${txKey})`,
  ]);
  if (!result[1]?.results?.length) throw ApiError.conflict('موجودی، سطح خط یا پیش‌نمایش تغییر کرده است؛ دوباره بررسی کنید.');
  return { key: modelKey, nameFa: model.name_fa, level: expectedLevel + 1, cost, dailyOutput: (expectedLevel + 1) * Number(model.daily_per_level) };
}

export async function tradeCar(
  db: Db, env: Env, nation: NationRow, modelKey: string, side: 'buy' | 'sell', quantity: number,
  actor: { userId: number; telegramId: number }, token: string, now = nowSeconds(),
) {
  if (!/^[a-z0-9]{16}$/.test(token) || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1_000_000) throw ApiError.validation('تعداد یا پیش‌نمایش معامله نامعتبر است.');
  await settleCarLine(db, nation.id, modelKey, now);
  const model = (await rows(db, nation.id)).find((r) => r.model_key === modelKey);
  if (!model || !model.template_id) throw ApiError.validation('خودرو در بازار موجود نیست.');
  const tradeId = uuid();
  const txId = uuid();
  const txKey = `cartrade:${nation.id}:${token}`;
  const isBuy = side === 'buy';
  const result = await db.batch([
    sql`INSERT INTO car_trades (trade_id, nation_id, model_key, side, quantity, unit_price, total, ledger_key, nation_name, nation_flag,
        status, next_attempt_at, created_at, updated_at)
      SELECT ${tradeId}, n.id, m.model_key, ${side}, ${quantity}, CASE WHEN ${isBuy} THEN ((m.sell_price * 11 + 9) / 10) ELSE m.sell_price END,
        ${quantity} * CASE WHEN ${isBuy} THEN ((m.sell_price * 11 + 9) / 10) ELSE m.sell_price END,
        ${txKey}, n.name, n.flag, 'pending', ${now}, ${now}, ${now}
      FROM nations n JOIN car_models m ON m.model_key = ${modelKey}
      JOIN equipment_categories c ON c.key = 'apc'
      JOIN equipment_templates t ON t.category_id = c.id AND t.code = m.template_code AND t.is_active = 1
      LEFT JOIN nation_inventory i ON i.nation_id = n.id AND i.template_id = t.id
      LEFT JOIN nation_deployed d ON d.nation_id = n.id AND d.template_id = t.id
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${actor.userId} AND n.status NOT IN ('dissolved','banned','frozen')
        AND ${quantity} * CASE WHEN ${isBuy} THEN ((m.sell_price * 11 + 9) / 10) ELSE m.sell_price END BETWEEN 1 AND ${MAX_SAFE}
        AND CASE WHEN ${isBuy} THEN n.treasury >= ${quantity} * ((m.sell_price * 11 + 9) / 10)
          ELSE COALESCE(i.quantity, 0) - COALESCE(d.quantity, 0) - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id = n.id AND e.template_id = t.id AND e.ends_at > ${now}), 0)
          - COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id = n.id AND template_id = t.id), 0)
          - COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id = n.id AND template_id = t.id), 0) >= ${quantity} AND n.treasury + ${quantity} * m.sell_price <= ${MAX_SAFE} END
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.nation_id = n.id
          AND f.state = 'car:trade' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
          AND json_extract(f.data, '$.token') = ${token} AND json_extract(f.data, '$.model') = ${modelKey}
          AND json_extract(f.data, '$.side') = ${side} AND json_extract(f.data, '$.qty') = ${quantity}) RETURNING trade_id`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
        reference_type, reason, meta, created_at)
      SELECT ${txId}, n.id, ${isBuy ? 'purchase' : 'revenue'}, CASE WHEN ${isBuy} THEN -c.total ELSE c.total END,
        n.treasury, n.treasury + CASE WHEN ${isBuy} THEN -c.total ELSE c.total END, 'coin', c.ledger_key,
        ${isBuy ? 'car_buy' : 'car_sell'}, ${`${isBuy ? 'خرید' : 'فروش'} خودرو ${model.name_fa}`},
        json_object('tradeId', c.trade_id, 'model', c.model_key, 'quantity', c.quantity, 'unitPrice', c.unit_price), ${now}
      FROM car_trades c JOIN nations n ON n.id = c.nation_id WHERE c.trade_id = ${tradeId}`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM car_trades WHERE trade_id = ${tradeId})`,
    isBuy
      ? sql`INSERT INTO nation_inventory (nation_id, template_id, quantity, created_at, updated_at)
          SELECT ${nation.id}, ${model.template_id}, ${quantity}, ${now}, ${now} WHERE EXISTS (SELECT 1 FROM car_trades WHERE trade_id = ${tradeId})
          ON CONFLICT (nation_id, template_id) DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = excluded.updated_at`
      : sql`UPDATE nation_inventory SET quantity = quantity - ${quantity}, updated_at = ${now}
          WHERE nation_id = ${nation.id} AND template_id = ${model.template_id} AND EXISTS (SELECT 1 FROM car_trades WHERE trade_id = ${tradeId})`,
    sql`UPDATE nation_economy SET total_spent = total_spent + CASE WHEN ${isBuy} THEN (SELECT total FROM car_trades WHERE trade_id = ${tradeId}) ELSE 0 END,
      total_income = total_income + CASE WHEN ${isBuy} THEN 0 ELSE (SELECT total FROM car_trades WHERE trade_id = ${tradeId}) END, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM car_trades WHERE trade_id = ${tradeId})`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, ${isBuy ? 'car.buy' : 'car.sell'}, 'nation', ${nation.id}, meta, ${now} FROM transactions WHERE idempotency_key = ${txKey}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id} AND state = 'car:trade'
      AND json_valid(data) AND json_extract(data, '$.token') = ${token} AND EXISTS (SELECT 1 FROM car_trades WHERE trade_id = ${tradeId})`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.conflict('موجودی خودرو یا خزانه، قیمت یا پیش‌نمایش تغییر کرده است؛ دوباره بررسی کنید.');
  const row = await db.first<{ total: number; unit_price: number }>(sql`SELECT total, unit_price FROM car_trades WHERE trade_id = ${tradeId}`);
  try { await deliverCarTrade(db, env, tradeId, now); }
  catch (err) { console.error('[cars] گزارش معامله در صف باقی ماند:', err instanceof Error ? err.message : err); }
  return { tradeId, nameFa: model.name_fa, side, quantity, unitPrice: Number(row!.unit_price), total: Number(row!.total) };
}

interface PriceRow { model_key: string; sell_price: number; min_price: number; max_price: number }
async function commitPrices(db: Db, before: PriceRow[], next: number[], source: 'auto' | 'admin', now: number, slot: number | null,
  admin?: { userId: number; token: string; modelKey: string; pct: number }): Promise<number> {
  const eventId = uuid();
  const changed = before.map((r, i) => ({ r, value: next[i]! })).filter(({ r, value }) => Number(r.sell_price) !== value);
  const userId = admin?.userId ?? null; const token = admin?.token ?? null; const modelKey = admin?.modelKey ?? null; const pct = admin?.pct ?? null;
  const stmts = changed.flatMap(({ r, value }) => [
    sql`INSERT INTO car_price_history (event_id, model_key, old_price, new_price, created_at)
      SELECT ${eventId}, model_key, sell_price, ${value}, ${now} FROM car_models WHERE model_key = ${r.model_key} AND sell_price = ${r.sell_price}
        AND (${token} IS NULL OR EXISTS (SELECT 1 FROM bot_flow_states WHERE user_id = ${userId} AND state = 'car:adminprice'
          AND (expires_at IS NULL OR expires_at > ${now}) AND json_valid(data) AND json_extract(data, '$.token') = ${token}
          AND json_extract(data, '$.model') = ${modelKey} AND json_extract(data, '$.pct') = ${pct}))`,
    sql`UPDATE car_models SET sell_price = ${value}, updated_at = ${now} WHERE model_key = ${r.model_key} AND sell_price = ${r.sell_price}
      AND EXISTS (SELECT 1 FROM car_price_history WHERE event_id = ${eventId} AND model_key = ${r.model_key})`,
  ]);
  const eventIndex = stmts.length;
  stmts.push(sql`INSERT INTO car_price_events (event_id, cycle_slot, source, expected_count, stored_count, created_at)
    SELECT ${eventId}, ${slot}, ${source}, ${changed.length}, (SELECT COUNT(*) FROM car_price_history WHERE event_id = ${eventId}), ${now}
    WHERE ${token} IS NULL OR EXISTS (SELECT 1 FROM bot_flow_states WHERE user_id = ${userId} AND state = 'car:adminprice'
      AND (expires_at IS NULL OR expires_at > ${now}) AND json_valid(data) AND json_extract(data, '$.token') = ${token}
      AND json_extract(data, '$.model') = ${modelKey} AND json_extract(data, '$.pct') = ${pct}) RETURNING event_id`);
  if (admin) {
    stmts.push(sql`INSERT INTO audit_logs (actor_user_id, action, target_type, after_json, created_at)
      SELECT ${admin.userId}, 'car.price_adjust', 'car_market', ${JSON.stringify({ eventId, prices: changed.map(({ r, value }) => ({ key: r.model_key, old: r.sell_price, new: value })) })}, ${now}
      WHERE EXISTS (SELECT 1 FROM car_price_events WHERE event_id = ${eventId})`);
    stmts.push(sql`DELETE FROM bot_flow_states WHERE user_id = ${admin.userId} AND state = 'car:adminprice' AND json_valid(data)
      AND json_extract(data, '$.token') = ${admin.token} AND EXISTS (SELECT 1 FROM car_price_events WHERE event_id = ${eventId})`);
  }
  const result = await db.batch(stmts);
  if (!result[eventIndex]?.results?.length) throw ApiError.conflict('این تأیید قدیمی یا قبلاً استفاده شده است.');
  return changed.length;
}

export async function runCarMarket(db: Db, now = nowSeconds()): Promise<number> {
  const slot = Math.floor(now / 1800);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await db.first(sql`SELECT event_id FROM car_price_events WHERE cycle_slot = ${slot}`)) return 0;
    const prices = await db.all<PriceRow>(sql`SELECT model_key, sell_price, min_price, max_price FROM car_models ORDER BY model_key`);
    const next = prices.map((r) => {
      const pct = 0.01 + Math.random() * 0.04;
      let dir = Math.random() < 0.5 ? -1 : 1;
      if (Number(r.sell_price) * (1 + dir * pct) < Number(r.min_price)) dir = 1;
      if (Number(r.sell_price) * (1 + dir * pct) > Number(r.max_price)) dir = -1;
      return clamp(Math.round(Number(r.sell_price) * (1 + dir * pct)), Number(r.min_price), Number(r.max_price));
    });
    try { return await commitPrices(db, prices, next, 'auto', now, slot); }
    catch (err) {
      if (await db.first(sql`SELECT event_id FROM car_price_events WHERE cycle_slot = ${slot}`)) return 0;
      if (!/CHECK constraint failed.*stored_count/i.test(String(err)) || attempt === 2) throw err;
    }
  }
  return 0;
}

/** Owner-only interface must guard this call; bounded model prices are global. */
export async function adjustCarPrices(db: Db, modelKey: string, pct: number, actorUserId: number, token: string, now = nowSeconds()) {
  if (!/^[a-z0-9]{16}$/.test(token) || !Number.isFinite(pct) || pct === 0 || Math.abs(pct) > 0.2) throw ApiError.validation('درصد باید بین ۱ تا ۲۰ درصد باشد.');
  for (let attempt = 0; attempt < 3; attempt++) {
    const list = await db.all<PriceRow>(modelKey === 'all'
      ? sql`SELECT model_key, sell_price, min_price, max_price FROM car_models ORDER BY model_key`
      : sql`SELECT model_key, sell_price, min_price, max_price FROM car_models WHERE model_key = ${modelKey}`);
    if (!list.length) throw ApiError.validation('خودرو یافت نشد.');
    const next = list.map((r) => clamp(Math.round(Number(r.sell_price) * (1 + pct)), Number(r.min_price), Number(r.max_price)));
    try { return await commitPrices(db, list, next, 'admin', now, null, { userId: actorUserId, token, modelKey, pct }); }
    catch (err) { if (!/CHECK constraint failed.*stored_count/i.test(String(err)) || attempt === 2) throw err; }
  }
  return 0;
}

export async function deliverCarTrade(db: Db, env: Env, tradeId: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN || !channelIdOf(env)) return 'pending';
  const claim = uuid();
  const row = await db.first<{ nation_name: string; nation_flag: string; side: string; quantity: number; total: number; model_key: string; attempts: number }>(
    sql`UPDATE car_trades SET status = 'sending', claim_token = ${claim}, claimed_at = ${now}, attempts = attempts + 1, updated_at = ${now}
      WHERE trade_id = ${tradeId} AND status = 'pending' AND next_attempt_at <= ${now}
      RETURNING nation_name, nation_flag, side, quantity, total, model_key, attempts`,
  );
  if (!row) {
    const current = await db.first<{ status: string }>(sql`SELECT status FROM car_trades WHERE trade_id = ${tradeId}`);
    return current?.status === 'delivered' ? 'delivered' : current?.status === 'unknown' ? 'unknown' : 'pending';
  }
  const model = await db.first<{ emoji: string; name_fa: string }>(sql`SELECT emoji, name_fa FROM car_models WHERE model_key = ${row.model_key}`);
  if (!model) throw new Error('خودرو در گزارش معامله یافت نشد.');
  const buy = row.side === 'buy';
  const text = [buy ? '🚗 خرید جدید در بازار خودرو' : '💰 فروش جدید در بازار خودرو', '',
    `🏳️ کشور: ${row.nation_flag} ${row.nation_name}`, `${model.emoji} خودرو: ${model.name_fa}`,
    `🔢 تعداد ${buy ? 'خرید' : 'فروش'}: ${Number(row.quantity).toLocaleString('en-US')} دستگاه`,
    `💵 مبلغ ${buy ? 'پرداختی' : 'دریافتی'}: ${Number(row.total).toLocaleString('en-US')} دلار`, '',
    '📈 معامله با قیمت روز بازار انجام شد!', `شناسه معامله: ${tradeId}`, CHANNEL_TAGLINE].join('\n');
  let message: { message_id?: number } | null;
  try {
    message = (await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(channelIdOf(env), text, { disablePreview: true, parseMode: 'none' })) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } })?.payload;
    const rejected = payload?.ok === false;
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.attempts) - 1), 6)));
    const status = rejected ? 'pending' : 'unknown';
    await db.run(sql`UPDATE car_trades SET status = ${status}, next_attempt_at = ${now + delay},
      last_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}, updated_at = ${nowSeconds()}
      WHERE trade_id = ${tradeId} AND claim_token = ${claim} AND status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE car_trades SET status = 'unknown', last_error = 'missing_message_id', updated_at = ${nowSeconds()}
      WHERE trade_id = ${tradeId} AND claim_token = ${claim} AND status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE car_trades SET status = 'delivered', message_id = ${messageId}, last_error = NULL, updated_at = ${nowSeconds()}
    WHERE trade_id = ${tradeId} AND claim_token = ${claim} AND status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepCarTradeAnnouncements(db: Db, env: Env, now = nowSeconds()): Promise<number> {
  await db.run(sql`UPDATE car_trades SET status = 'unknown', last_error = 'interrupted', updated_at = ${now} WHERE status = 'sending' AND claimed_at <= ${now - 300}`);
  if (!env.BOT_TOKEN || !channelIdOf(env)) return 0;
  const items = await db.all<{ trade_id: string }>(sql`SELECT trade_id FROM car_trades WHERE status = 'pending' AND next_attempt_at <= ${now} ORDER BY created_at LIMIT 25`);
  for (const item of items) await deliverCarTrade(db, env, item.trade_id, now);
  return items.length;
}

/** Resolve only after the primary admin checks the transaction ID in the channel. */
export async function resolveUnknownCarTrade(db: Db, tradeId: string, exists: boolean, now = nowSeconds()): Promise<boolean> {
  const row = await db.first(sql`UPDATE car_trades SET status = ${exists ? 'delivered' : 'pending'},
    next_attempt_at = ${now}, claim_token = NULL, claimed_at = NULL, last_error = ${exists ? 'verified_by_admin' : null}, updated_at = ${now}
    WHERE trade_id = ${tradeId} AND status = 'unknown' RETURNING trade_id`);
  return Boolean(row);
}
