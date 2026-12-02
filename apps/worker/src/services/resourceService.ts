import {
  RESOURCES,
  REFINED_PRODUCTS,
  REFINERY_RECIPES,
  TRADE_PARTNERS,
  CONTRACT_TYPES,
  BUDGET_POTS,
  IMPORT_SHIPPING_FEE,
  CONTRACT_TERM_DAYS,
} from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import { audit } from './auditService';

const resourceDef = (key: string) => RESOURCES.find((r) => r.key === key) ?? null;
const partnerDef = (key: string) => TRADE_PARTNERS.find((p) => p.key === key) ?? null;
const recipeDef = (key: string) => REFINERY_RECIPES.find((r) => r.key === key) ?? null;
const contractTypeDef = (key: string) => CONTRACT_TYPES.find((t) => t.key === key) ?? null;

const EXTRACTION_SECONDS = 1_800;
type ResourceConfirmGuard = { userId: number };
const mineCode: Record<string, string> = { oil: 'oil_field', gas: '', iron: 'iron_mine', gold: 'gold_mine', uranium: 'uranium_mine', diamond: 'diamond_mine' };
const requestKey = (id?: string) => {
  const key = id ?? uuid();
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(key)) throw ApiError.validation('شناسه درخواست نامعتبر است.');
  return key;
};

async function ensureResourceWells(db: Db, nationId: number, now: number) {
  await db.batch([
    sql`INSERT OR IGNORE INTO nation_resource_facilities (nation_id, resource_key, active_wells, updated_at)
      VALUES (${nationId}, 'oil', 5, ${now})`,
    sql`INSERT OR IGNORE INTO nation_resource_facilities (nation_id, resource_key, active_wells, updated_at)
      VALUES (${nationId}, 'gas', 6, ${now})`,
  ]);
}

interface ResourceAction { id: string; nation_id: number; request_id: string; kind: string; item_key: string; partner_key: string | null; unit_price: number | null; quantity: number; amount: number; created_at: number }
async function existingResourceAction(db: Db, nationId: number, requestId: string, kind: string, key: string, quantity: number, partner: string | null = null): Promise<ResourceAction | null> {
  const row = await db.first<ResourceAction>(sql`SELECT * FROM resource_actions WHERE nation_id = ${nationId} AND request_id = ${requestId}`);
  if (row && (row.kind !== kind || row.item_key !== key || Number(row.quantity) !== quantity || (row.partner_key ?? null) !== partner)) {
    throw ApiError.conflict('شناسه درخواست قبلاً برای عملیاتی دیگر استفاده شده است.');
  }
  return row;
}

/** Settle each extraction exactly once; both the claim and stock credit are atomic. */
export async function settleExtractions(db: Db, nationId: number, now = nowSeconds()): Promise<number> {
  const due = await db.all<{ id: string; resource_key: string; quantity: number }>(sql`SELECT id, resource_key, quantity FROM nation_extraction_ops
    WHERE nation_id = ${nationId} AND settled_at IS NULL AND completes_at <= ${now} ORDER BY completes_at, id`);
  let count = 0;
  for (const op of due) {
    const marker = uuid();
    const result = await db.batch([
      sql`UPDATE nation_extraction_ops SET settled_at = ${now}, completion_key = ${marker}
        WHERE id = ${op.id} AND nation_id = ${nationId} AND settled_at IS NULL AND completes_at <= ${now} RETURNING id`,
      sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at)
        SELECT nation_id, resource_key, 0, quantity, ${now} FROM nation_extraction_ops WHERE id = ${op.id} AND completion_key = ${marker}
        ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`,
    ]);
    if (result[0]?.results?.length) count++;
  }
  return count;
}

async function stockOf(db: Db, nationId: number, key: string): Promise<number> {
  const row = await db.first<{ stock: number }>(sql`SELECT stock FROM nation_resources WHERE nation_id = ${nationId} AND resource_key = ${key}`);
  return Number(row?.stock ?? 0);
}

/** اتمی: خزانه را تغییر می‌دهد و یک ردیف دفتر کل می‌نویسد */
async function ledger(
  batch: ReturnType<typeof sql>[],
  nation: NationRow,
  type: string,
  amount: number,
  reason: string,
  referenceType: string,
  referenceId: number | null,
  now: number,
  meta: Record<string, unknown> = {},
) {
  batch.push(
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
                                  idempotency_key, reference_type, reference_id, reason, meta, created_at)
         VALUES (${uuid()}, ${nation.id}, ${type}, ${amount}, ${nation.treasury}, ${nation.treasury + amount}, 'coin',
                 ${`${referenceType}:${nation.id}:${uuid()}`}, ${referenceType}, ${referenceId}, ${reason}, ${JSON.stringify(meta)}, ${now})`,
  );
}

/** Claim and credit each refinery output together, including legacy operations. */
export async function settleRefineries(db: Db, nationId: number, now = nowSeconds()): Promise<number> {
  const due = await db.all<{ id: number }>(sql`SELECT id FROM nation_refinery_ops WHERE nation_id = ${nationId} AND settled_at IS NULL AND completes_at <= ${now}`);
  let count = 0;
  for (const op of due) {
    const marker = uuid();
    const result = await db.batch([
      sql`UPDATE nation_refinery_ops SET settled_at = ${now}, completion_key = ${marker}
        WHERE id = ${op.id} AND nation_id = ${nationId} AND settled_at IS NULL AND completes_at <= ${now} RETURNING id`,
      sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at)
        SELECT nation_id, output_key, 0, output_qty, ${now} FROM nation_refinery_ops WHERE id = ${op.id} AND completion_key = ${marker}
        ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`,
    ]);
    if (result[0]?.results?.length) count++;
  }
  return count;
}

/** Settle each due contract with a unique claim marker in the same transaction. */
export async function settleContracts(db: Db, nationId: number, now = nowSeconds()): Promise<number> {
  const due = await db.all<{ id: number }>(sql`SELECT id FROM nation_contracts WHERE nation_id = ${nationId} AND status = 'active' AND completes_at <= ${now}`);
  let count = 0;
  for (const contract of due) {
    const marker = uuid(); const txKey = `contract-settle:${contract.id}`;
    const result = await db.batch([
      sql`UPDATE nation_contracts SET status = 'completed', settled_at = ${now}, completion_key = ${marker}
        WHERE id = ${contract.id} AND nation_id = ${nationId} AND status = 'active' AND completes_at <= ${now} RETURNING id`,
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
        reference_type, reference_id, reason, meta, created_at)
        SELECT ${uuid()}, n.id, 'contract', c.total, n.treasury, n.treasury + c.total, 'coin', ${txKey}, 'contract', c.id,
          'تسویه قرارداد صادرات', json_object('side', c.side, 'resourceKey', c.resource_key, 'quantity', c.quantity, 'unitPrice', c.unit_price), ${now}
        FROM nation_contracts c JOIN nations n ON n.id = c.nation_id WHERE c.id = ${contract.id} AND c.completion_key = ${marker} AND c.side = 'export'`,
      sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
        WHERE id = ${nationId} AND EXISTS (SELECT 1 FROM nation_contracts WHERE id = ${contract.id} AND completion_key = ${marker} AND side = 'export')`,
      sql`UPDATE nation_economy SET total_income = total_income + (SELECT total FROM nation_contracts WHERE id = ${contract.id}), updated_at = ${now}
        WHERE nation_id = ${nationId} AND EXISTS (SELECT 1 FROM nation_contracts WHERE id = ${contract.id} AND completion_key = ${marker} AND side = 'export')`,
      sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at)
        SELECT nation_id, resource_key, 0, quantity, ${now} FROM nation_contracts WHERE id = ${contract.id} AND completion_key = ${marker} AND side = 'import'
        ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`,
      sql`INSERT INTO trade_log (nation_id, kind, resource_key, partner_key, quantity, unit_price, total, created_at)
        SELECT nation_id, 'contract_settle', resource_key, partner_key, quantity, unit_price, total, ${now}
        FROM nation_contracts WHERE id = ${contract.id} AND completion_key = ${marker}`,
    ]);
    if (result[0]?.results?.length) count++;
  }
  return count;
}

/** وضعیت کامل منابع کشور — با تسویهٔ تنبل پالایشگاه و قراردادها */
export async function resourceState(db: Db, nation: NationRow, now = nowSeconds()) {
  await ensureResourceWells(db, nation.id, now);
  await settleExtractions(db, nation.id, now);
  await settleRefineries(db, nation.id, now);
  await settleContracts(db, nation.id, now);

  const rows = await db.all<{ resource_key: string; reserves: number; stock: number }>(
    sql`SELECT resource_key, reserves, stock FROM nation_resources WHERE nation_id = ${nation.id}`,
  );
  const byKey = new Map(rows.map((r) => [String(r.resource_key), { reserves: Number(r.reserves), stock: Number(r.stock) }]));

  const fresh = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  const treasury = Number(fresh?.treasury ?? nation.treasury);

  const facilities = await db.all<{ resource_key: string; active_wells: number }>(sql`SELECT resource_key, active_wells FROM nation_resource_facilities WHERE nation_id = ${nation.id}`);
  const mines = await db.all<{ code: string; quantity: number }>(sql`SELECT t.code, i.quantity FROM nation_inventory i JOIN equipment_templates t ON t.id = i.template_id
    JOIN equipment_categories c ON c.id = t.category_id WHERE i.nation_id = ${nation.id} AND c.key = 'mines' AND t.is_active = 1`);
  const extractionOps = (await db.all<{ id: string; resource_key: string; quantity: number; completes_at: number }>(sql`SELECT id, resource_key, quantity, completes_at
    FROM nation_extraction_ops WHERE nation_id = ${nation.id} AND settled_at IS NULL ORDER BY completes_at`)).map((op) => ({
      id: op.id, resourceKey: op.resource_key, quantity: Number(op.quantity), completesAt: toIso(Number(op.completes_at)),
      completesInSeconds: Math.max(0, Number(op.completes_at) - now),
    }));
  const activeWells = (key: string) => Number(facilities.find((f) => f.resource_key === key)?.active_wells ?? 0)
    + Number(mines.find((m) => m.code === mineCode[key])?.quantity ?? 0);
  const resources = RESOURCES.map((r) => ({
    key: r.key,
    emoji: r.emoji,
    nameFa: r.nameFa,
    unitFa: r.unitFa,
    market: r.market,
    extractCost: r.extractCost,
    capacity: Math.floor(r.capacity * activeWells(r.key) / r.wells),
    wells: activeWells(r.key),
    reserves: byKey.get(r.key)?.reserves ?? 0,
    stock: byKey.get(r.key)?.stock ?? 0,
  }));
  const products = REFINED_PRODUCTS.map((p) => ({
    key: p.key,
    emoji: p.emoji,
    nameFa: p.nameFa,
    unitFa: p.unitFa,
    stock: byKey.get(p.key)?.stock ?? 0,
  }));

  const refineryOps = (
    await db.all<{ id: number; recipe_key: string; input_key: string; input_qty: number; output_key: string; output_qty: number; cost: number; started_at: number; completes_at: number }>(
      sql`SELECT id, recipe_key, input_key, input_qty, output_key, output_qty, cost, started_at, completes_at
            FROM nation_refinery_ops WHERE nation_id = ${nation.id} AND settled_at IS NULL ORDER BY completes_at ASC`,
    )
  ).map((op) => ({
    id: Number(op.id),
    recipeKey: String(op.recipe_key),
    inputKey: String(op.input_key),
    inputQty: Number(op.input_qty),
    outputKey: String(op.output_key),
    outputQty: Number(op.output_qty),
    cost: Number(op.cost),
    startedAt: toIso(Number(op.started_at)),
    completesAt: toIso(Number(op.completes_at)),
    completesInSeconds: Math.max(0, Number(op.completes_at) - now),
  }));

  const tradeTotals = await db.first<{ export_total: number | null; import_total: number | null; export_count: number | null; import_count: number | null }>(
    sql`SELECT SUM(CASE WHEN kind IN ('export','contract_settle') THEN total ELSE 0 END) AS export_total,
               SUM(CASE WHEN kind = 'import' THEN total ELSE 0 END) AS import_total,
               SUM(CASE WHEN kind IN ('export','contract_settle') THEN 1 ELSE 0 END) AS export_count,
               SUM(CASE WHEN kind = 'import' THEN 1 ELSE 0 END) AS import_count
          FROM trade_log WHERE nation_id = ${nation.id}`,
  );

  const pots = await db.all<{ pot_key: string; amount: number }>(sql`SELECT pot_key, amount FROM nation_budget_pots WHERE nation_id = ${nation.id}`);
  const budgets = BUDGET_POTS.map((p) => ({ key: p.key, emoji: p.emoji, nameFa: p.nameFa, amount: Number(pots.find((x) => String(x.pot_key) === p.key)?.amount ?? 0) }));

  return {
    treasury,
    resources,
    products,
    refineryOps,
    extractionOps,
    tradeTotals: {
      exportTotal: Number(tradeTotals?.export_total ?? 0),
      importTotal: Number(tradeTotals?.import_total ?? 0),
      exportCount: Number(tradeTotals?.export_count ?? 0),
      importCount: Number(tradeTotals?.import_count ?? 0),
    },
    budgets,
    market: RESOURCES.map((r) => ({ key: r.key, emoji: r.emoji, nameFa: r.nameFa, unitFa: r.unitFa, price: r.market })),
  };
}

/** Begin timed extraction; reserves and money are reserved immediately. */
export async function extract(db: Db, nation: NationRow, key: string, amount: number, now = nowSeconds(), idempotencyKey?: string, guard?: ResourceConfirmGuard) {
  const def = resourceDef(key);
  if (!def) throw ApiError.validation('منبع انتخاب‌شده معتبر نیست.');
  const qty = Number(amount); const requestId = requestKey(idempotencyKey);
  if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 1_000_000_000) throw ApiError.validation('مقدار استخراج باید عدد صحیح مثبت باشد.');
  const previous = await existingResourceAction(db, nation.id, requestId, 'extract', key, qty);
  if (previous) return extractionResult(db, previous, now);
  await ensureResourceWells(db, nation.id, now);
  await settleExtractions(db, nation.id, now);
  const id = uuid(); const txKey = `resource:${nation.id}:${requestId}`;
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO resource_actions (id, nation_id, request_id, kind, item_key, quantity, amount, created_at)
      SELECT ${id}, n.id, ${requestId}, 'extract', ${def.key}, ${qty}, ${def.extractCost}, ${now}
      FROM nations n JOIN nation_resources r ON r.nation_id = n.id AND r.resource_key = ${def.key}
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen')
        AND n.treasury >= ${def.extractCost} AND r.reserves >= ${qty}
        AND ${qty} <= CAST(${def.capacity} * (COALESCE((SELECT active_wells FROM nation_resource_facilities
          WHERE nation_id = n.id AND resource_key = ${def.key}), 0) + COALESCE((SELECT SUM(i.quantity) FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id JOIN equipment_categories c ON c.id = t.category_id
          WHERE i.nation_id = n.id AND c.key = 'mines' AND t.is_active = 1 AND t.code = ${mineCode[def.key]}), 0)) / ${def.wells} AS INTEGER)
        AND NOT EXISTS (SELECT 1 FROM nation_extraction_ops WHERE nation_id = n.id AND resource_key = ${def.key} AND settled_at IS NULL)
        AND (${guard?.userId ?? null} IS NULL OR EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${guard?.userId ?? null}
          AND f.nation_id = n.id AND f.state = 'resource:confirm' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
          AND json_extract(f.data, '$.token') = ${requestId} AND json_extract(f.data, '$.kind') = 'extract'
          AND json_extract(f.data, '$.key') = ${def.key} AND json_extract(f.data, '$.qty') = ${qty}))
      RETURNING id`,
    sql`INSERT INTO nation_extraction_ops (id, nation_id, resource_key, quantity, started_at, completes_at)
      SELECT id, nation_id, item_key, quantity, ${now}, ${now + EXTRACTION_SECONDS} FROM resource_actions WHERE id = ${id}`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reason, meta, created_at)
      SELECT ${uuid()}, n.id, 'resource_extract', -a.amount, n.treasury, n.treasury - a.amount, 'coin', ${txKey}, 'resource_extraction',
        ${`استخراج ${def.nameFa}`}, json_object('actionId', a.id, 'resourceKey', a.item_key, 'quantity', a.quantity), ${now}
      FROM resource_actions a JOIN nations n ON n.id = a.nation_id WHERE a.id = ${id}`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`UPDATE nation_resources SET reserves = reserves - ${qty}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND resource_key = ${def.key} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`UPDATE nation_economy SET total_spent = total_spent + ${def.extractCost}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, created_at)
      SELECT 'resource.extract_started', 'nation', ${nation.id}, meta, ${now} FROM transactions WHERE idempotency_key = ${txKey}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${guard?.userId ?? null} AND nation_id = ${nation.id} AND state = 'resource:confirm'
      AND json_valid(data) AND json_extract(data, '$.token') = ${requestId} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
  ]);
  if (!result[0]?.results?.length) {
    const replay = await existingResourceAction(db, nation.id, requestId, 'extract', key, qty);
    if (replay) return extractionResult(db, replay, now);
    throw ApiError.conflict('ذخایر، ظرفیت تأسیسات فعال یا موجودی کافی نیست، یا استخراج همین منبع در جریان است.');
  }
  const action = await existingResourceAction(db, nation.id, requestId, 'extract', key, qty);
  return extractionResult(db, action!, now);
}
async function extractionResult(db: Db, action: ResourceAction, now: number) {
  const op = await db.first<{ completes_at: number; settled_at: number | null }>(sql`SELECT completes_at, settled_at FROM nation_extraction_ops WHERE id = ${action.id}`);
  const reserves = await db.first<{ reserves: number }>(sql`SELECT reserves FROM nation_resources WHERE nation_id = ${action.nation_id} AND resource_key = ${action.item_key}`);
  return { resourceKey: action.item_key, extracted: Number(action.quantity), cost: Number(action.amount), reservesLeft: Number(reserves?.reserves ?? 0),
    operationId: action.id, completesAt: toIso(Number(op?.completes_at ?? action.created_at + EXTRACTION_SECONDS)),
    completesInSeconds: op?.settled_at ? 0 : Math.max(0, Number(op?.completes_at ?? action.created_at + EXTRACTION_SECONDS) - now) };
}

/** Sell once at the authoritative market price, checking stock in the same transaction. */
export async function sellResource(db: Db, nation: NationRow, key: string, amount: number, partnerKey: string | null = null, now = nowSeconds(), idempotencyKey?: string, guard?: ResourceConfirmGuard) {
  const def = resourceDef(key);
  if (!def) throw ApiError.validation('منبع انتخاب‌شده معتبر نیست.');
  if (partnerKey && !partnerDef(partnerKey)) throw ApiError.validation('شریک تجاری معتبر نیست.');
  const qty = Number(amount); const requestId = requestKey(idempotencyKey);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000_000 || !Number.isSafeInteger(Math.floor(qty * def.market))) throw ApiError.validation('مقدار فروش نامعتبر است.');
  const income = Math.floor(qty * def.market);
  if (income <= 0) throw ApiError.validation('ارزش فروش باید مثبت باشد.');
  const previous = await existingResourceAction(db, nation.id, requestId, 'sell', key, qty, partnerKey);
  if (previous) return saleResult(db, previous, def.market);
  await settleExtractions(db, nation.id, now);
  const id = uuid(); const txKey = `resource:${nation.id}:${requestId}`;
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO resource_actions (id, nation_id, request_id, kind, item_key, partner_key, unit_price, quantity, amount, created_at)
      SELECT ${id}, n.id, ${requestId}, 'sell', ${key}, ${partnerKey}, ${def.market}, ${qty}, ${income}, ${now}
      FROM nations n JOIN nation_resources r ON r.nation_id = n.id AND r.resource_key = ${key}
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen')
        AND r.stock >= ${qty} AND n.treasury + ${income} <= ${Number.MAX_SAFE_INTEGER}
        AND (${guard?.userId ?? null} IS NULL OR EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${guard?.userId ?? null}
          AND f.nation_id = n.id AND f.state = 'resource:confirm' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
          AND json_extract(f.data, '$.token') = ${requestId} AND json_extract(f.data, '$.kind') = 'sell'
          AND json_extract(f.data, '$.key') = ${key} AND json_extract(f.data, '$.qty') = ${qty})) RETURNING id`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reason, meta, created_at)
      SELECT ${uuid()}, n.id, ${partnerKey ? 'trade_export' : 'resource_sale'}, a.amount, n.treasury, n.treasury + a.amount, 'coin', ${txKey}, 'resource_sale',
        ${`${partnerKey ? 'صادرات' : 'فروش'} ${def.nameFa}`}, json_object('actionId', a.id, 'resourceKey', a.item_key, 'quantity', a.quantity, 'unitPrice', ${def.market}, 'partnerKey', a.partner_key), ${now}
      FROM resource_actions a JOIN nations n ON n.id = a.nation_id WHERE a.id = ${id}`,
    sql`UPDATE nation_resources SET stock = stock - ${qty}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND resource_key = ${key} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`UPDATE nation_economy SET total_income = total_income + ${income}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`INSERT INTO trade_log (nation_id, kind, resource_key, partner_key, quantity, unit_price, total, created_at)
      SELECT nation_id, 'export', item_key, partner_key, quantity, ${def.market}, amount, ${now}
      FROM resource_actions WHERE id = ${id} AND partner_key IS NOT NULL`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, created_at)
      SELECT ${partnerKey ? 'trade.export' : 'resource.sell'}, 'nation', ${nation.id}, meta, ${now} FROM transactions WHERE idempotency_key = ${txKey}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${guard?.userId ?? null} AND nation_id = ${nation.id} AND state = 'resource:confirm'
      AND json_valid(data) AND json_extract(data, '$.token') = ${requestId} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
  ]);
  if (!result[0]?.results?.length) {
    const replay = await existingResourceAction(db, nation.id, requestId, 'sell', key, qty, partnerKey);
    if (replay) return saleResult(db, replay, def.market);
    throw ApiError.conflict('موجودی منبع یا وضعیت کشور برای این فروش کافی نیست.');
  }
  const action = await existingResourceAction(db, nation.id, requestId, 'sell', key, qty, partnerKey);
  return saleResult(db, action!, def.market);
}
async function saleResult(db: Db, action: ResourceAction, unitPrice: number) {
  const fresh = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${action.nation_id}`);
  return { resourceKey: action.item_key, sold: Number(action.quantity), unitPrice: Number(action.unit_price ?? unitPrice), total: Number(action.amount), treasury: Number(fresh?.treasury ?? 0), operationId: action.id };
}

/** Buy at the market price; the request, debit, resource credit and ledger commit together. */
export async function importResource(db: Db, nation: NationRow, key: string, quantity: number, partnerKey: string, now = nowSeconds(), idempotencyKey?: string) {
  const def = resourceDef(key);
  if (!def) throw ApiError.validation('منبع انتخاب‌شده معتبر نیست.');
  const partner = partnerDef(partnerKey);
  if (!partner) throw ApiError.validation('کشور فروشنده معتبر نیست.');
  const qty = Number(quantity); const requestId = requestKey(idempotencyKey);
  const goods = Math.floor(qty * def.market); const total = goods + IMPORT_SHIPPING_FEE;
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000_000 || !Number.isSafeInteger(total) || total <= 0) throw ApiError.validation('مقدار خرید نامعتبر است.');
  const previous = await existingResourceAction(db, nation.id, requestId, 'import', key, qty, partnerKey);
  if (previous) return importResult(db, previous);
  const id = uuid(); const txKey = `resource:${nation.id}:${requestId}`;
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO resource_actions (id, nation_id, request_id, kind, item_key, partner_key, unit_price, quantity, amount, created_at)
      SELECT ${id}, n.id, ${requestId}, 'import', ${key}, ${partnerKey}, ${def.market}, ${qty}, ${total}, ${now}
      FROM nations n WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id}
        AND n.status NOT IN ('dissolved','banned','frozen') AND n.treasury >= ${total} RETURNING id`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reason, meta, created_at)
      SELECT ${uuid()}, n.id, 'trade_import', -a.amount, n.treasury, n.treasury - a.amount, 'coin', ${txKey}, 'trade',
        ${`واردات ${def.nameFa} از ${partner.nameFa}`}, json_object('actionId', a.id, 'resourceKey', a.item_key, 'quantity', a.quantity, 'unitPrice', a.unit_price, 'shippingFee', ${IMPORT_SHIPPING_FEE}, 'partnerKey', a.partner_key), ${now}
      FROM resource_actions a JOIN nations n ON n.id = a.nation_id WHERE a.id = ${id}`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at)
      SELECT nation_id, item_key, 0, quantity, ${now} FROM resource_actions WHERE id = ${id}
      ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`,
    sql`UPDATE nation_economy SET total_spent = total_spent + ${total}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`INSERT INTO trade_log (nation_id, kind, resource_key, partner_key, quantity, unit_price, total, created_at)
      SELECT nation_id, 'import', item_key, partner_key, quantity, unit_price, amount, ${now} FROM resource_actions WHERE id = ${id}`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, created_at)
      SELECT 'trade.import', 'nation', ${nation.id}, meta, ${now} FROM transactions WHERE idempotency_key = ${txKey}`,
  ]);
  if (!result[0]?.results?.length) {
    const replay = await existingResourceAction(db, nation.id, requestId, 'import', key, qty, partnerKey);
    if (replay) return importResult(db, replay);
    throw ApiError.conflict('موجودی خزانه یا وضعیت کشور برای این خرید کافی نیست.');
  }
  return importResult(db, (await existingResourceAction(db, nation.id, requestId, 'import', key, qty, partnerKey))!);
}
async function importResult(db: Db, action: ResourceAction) {
  const fresh = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${action.nation_id}`);
  return { resourceKey: action.item_key, quantity: Number(action.quantity), goods: Number(action.amount) - IMPORT_SHIPPING_FEE,
    shippingFee: IMPORT_SHIPPING_FEE, total: Number(action.amount), treasury: Number(fresh?.treasury ?? 0), operationId: action.id };
}

/** Begin a timed refinery operation with an explicit input amount. */
export async function startRefinery(db: Db, nation: NationRow, recipeKey: string, now = nowSeconds(), quantity?: number, idempotencyKey?: string, guard?: ResourceConfirmGuard) {
  const recipe = recipeDef(recipeKey);
  if (!recipe) throw ApiError.validation('دستور پالایش انتخاب‌شده معتبر نیست.');
  const qty = Number(quantity ?? recipe.inputQty); const requestId = requestKey(idempotencyKey);
  if (!Number.isSafeInteger(qty) || qty < 2 || qty > 1_000_000_000) throw ApiError.validation('مقدار پالایش باید عدد صحیح معتبر باشد.');
  const output = Math.floor(qty * recipe.outputQty / recipe.inputQty);
  const cost = Math.ceil(qty * recipe.cost / recipe.inputQty);
  const previous = await existingResourceAction(db, nation.id, requestId, 'refine', recipe.key, qty);
  if (previous) return refineryResult(db, previous, now);
  const id = uuid(); const txKey = `resource:${nation.id}:${requestId}`;
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO resource_actions (id, nation_id, request_id, kind, item_key, quantity, amount, created_at)
      SELECT ${id}, n.id, ${requestId}, 'refine', ${recipe.key}, ${qty}, ${cost}, ${now}
      FROM nations n JOIN nation_resources r ON r.nation_id = n.id AND r.resource_key = ${recipe.inputKey}
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen')
        AND n.treasury >= ${cost} AND r.stock >= ${qty}
        AND (${guard?.userId ?? null} IS NULL OR EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${guard?.userId ?? null}
          AND f.nation_id = n.id AND f.state = 'resource:confirm' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
          AND json_extract(f.data, '$.token') = ${requestId} AND json_extract(f.data, '$.kind') = 'refine'
          AND json_extract(f.data, '$.key') = ${recipe.key} AND json_extract(f.data, '$.qty') = ${qty})) RETURNING id`,
    sql`INSERT INTO nation_refinery_ops (nation_id, recipe_key, input_key, input_qty, output_key, output_qty, cost, started_at, completes_at, action_id)
      SELECT nation_id, ${recipe.key}, ${recipe.inputKey}, ${qty}, ${recipe.outputKey}, ${output}, ${cost}, ${now}, ${now + recipe.minutes * 60}, id
      FROM resource_actions WHERE id = ${id}`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reason, meta, created_at)
      SELECT ${uuid()}, n.id, 'refinery', -a.amount, n.treasury, n.treasury - a.amount, 'coin', ${txKey}, 'resource_refinery',
        ${`پالایش ${recipe.inputKey}`}, json_object('actionId', a.id, 'recipeKey', a.item_key, 'inputQty', a.quantity, 'outputQty', ${output}), ${now}
      FROM resource_actions a JOIN nations n ON n.id = a.nation_id WHERE a.id = ${id}`,
    sql`UPDATE nation_resources SET stock = stock - ${qty}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND resource_key = ${recipe.inputKey} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`UPDATE nation_economy SET total_spent = total_spent + ${cost}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, created_at)
      SELECT 'refinery.start', 'nation', ${nation.id}, meta, ${now} FROM transactions WHERE idempotency_key = ${txKey}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${guard?.userId ?? null} AND nation_id = ${nation.id} AND state = 'resource:confirm'
      AND json_valid(data) AND json_extract(data, '$.token') = ${requestId} AND EXISTS (SELECT 1 FROM resource_actions WHERE id = ${id})`,
  ]);
  if (!result[0]?.results?.length) {
    const replay = await existingResourceAction(db, nation.id, requestId, 'refine', recipe.key, qty);
    if (replay) return refineryResult(db, replay, now);
    throw ApiError.conflict('موجودی ماده خام یا خزانه برای پالایش کافی نیست.');
  }
  const action = await existingResourceAction(db, nation.id, requestId, 'refine', recipe.key, qty);
  return refineryResult(db, action!, now);
}
async function refineryResult(db: Db, action: ResourceAction, now: number) {
  const op = await db.first<{ input_key: string; output_key: string; output_qty: number; completes_at: number; settled_at: number | null }>(
    sql`SELECT input_key, output_key, output_qty, completes_at, settled_at FROM nation_refinery_ops WHERE action_id = ${action.id}`);
  if (!op) throw ApiError.internal('عملیات پالایش یافت نشد.');
  return { recipeKey: action.item_key, inputKey: op.input_key, inputQty: Number(action.quantity), outputKey: op.output_key,
    outputQty: Number(op.output_qty), cost: Number(action.amount), operationId: action.id,
    completesInSeconds: op.settled_at ? 0 : Math.max(0, Number(op.completes_at) - now) };
}

/** Start a seven-day contract, reserving the actual goods or money atomically. */
export async function createContract(db: Db, nation: NationRow, input: { side: string; contractType: string; resourceKey: string; partnerKey: string; quantity: number; requestId?: string }, now = nowSeconds()) {
  const def = resourceDef(String(input.resourceKey));
  if (!def) throw ApiError.validation('منبع معامله معتبر نیست.');
  const type = contractTypeDef(String(input.contractType));
  if (!type) throw ApiError.validation('نوع قرارداد معتبر نیست.');
  const partner = partnerDef(String(input.partnerKey));
  if (!partner) throw ApiError.validation('کشور طرف قرارداد معتبر نیست.');
  if (input.side !== 'export' && input.side !== 'import') throw ApiError.validation('جهت قرارداد معتبر نیست.');
  const qty = Number(input.quantity); const total = Math.floor(qty * def.market);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000_000 || !Number.isSafeInteger(total) || total <= 0) throw ApiError.validation('مقدار قرارداد نامعتبر است.');
  const marker = uuid(); const requestId = requestKey(input.requestId); const txKey = `contract-create:${marker}`;
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO nation_contracts (nation_id, side, contract_type, resource_key, partner_key, quantity, unit_price, total, status, created_at, completes_at, completion_key, request_id)
      SELECT n.id, ${input.side}, ${type.key}, ${def.key}, ${partner.key}, ${qty}, ${def.market}, ${total}, 'active', ${now}, ${now + CONTRACT_TERM_DAYS * 86400}, ${marker}, ${requestId}
      FROM nations n WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen')
        AND ((${input.side} = 'export' AND EXISTS (SELECT 1 FROM nation_resources r WHERE r.nation_id = n.id AND r.resource_key = ${def.key} AND r.stock >= ${qty}))
          OR (${input.side} = 'import' AND n.treasury >= ${total})) RETURNING id`,
    sql`UPDATE nation_resources SET stock = stock - ${qty}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND resource_key = ${def.key} AND EXISTS (SELECT 1 FROM nation_contracts WHERE completion_key = ${marker} AND side = 'export')`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reference_id, reason, meta, created_at)
      SELECT ${uuid()}, n.id, 'contract', -c.total, n.treasury, n.treasury - c.total, 'coin', ${txKey}, 'contract', c.id,
        ${`قرارداد واردات ${def.nameFa} از ${partner.nameFa}`}, json_object('side', c.side, 'resourceKey', c.resource_key, 'quantity', c.quantity, 'unitPrice', c.unit_price), ${now}
      FROM nation_contracts c JOIN nations n ON n.id = c.nation_id WHERE c.completion_key = ${marker} AND c.side = 'import'`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_contracts WHERE completion_key = ${marker} AND side = 'import')`,
    sql`UPDATE nation_economy SET total_spent = total_spent + ${total}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_contracts WHERE completion_key = ${marker} AND side = 'import')`,
    sql`INSERT INTO trade_log (nation_id, kind, resource_key, partner_key, quantity, unit_price, total, created_at)
      SELECT nation_id, 'contract_create', resource_key, partner_key, quantity, unit_price, total, ${now} FROM nation_contracts WHERE completion_key = ${marker}`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, reason, created_at)
      SELECT 'contract.create', 'nation', nation_id, json_object('contractId', id, 'side', side, 'resourceKey', resource_key, 'quantity', quantity, 'total', total),
        ${`قرارداد ${type.nameFa}`}, ${now} FROM nation_contracts WHERE completion_key = ${marker}`,
  ]);
  const inserted = result[0]?.results?.[0] as { id: number } | undefined;
  // A concurrent retry may have won the INSERT, including when settlement or
  // cancellation has since changed completion_key. Match the entire request.
  const row = await db.first<{id: number; side: string; contract_type: string; resource_key: string; partner_key: string; quantity: number; unit_price: number; total: number}>(
    sql`SELECT id, side, contract_type, resource_key, partner_key, quantity, unit_price, total FROM nation_contracts WHERE nation_id = ${nation.id} AND request_id = ${requestId}`);
  if (!row) throw ApiError.conflict('موجودی، خزانه یا وضعیت کشور برای ایجاد قرارداد کافی نیست.');
  if (row.side !== input.side || row.contract_type !== type.key || row.resource_key !== def.key || row.partner_key !== partner.key || Number(row.quantity) !== qty) {
    throw ApiError.conflict('شناسه درخواست قبلاً برای قرارداد دیگری استفاده شده است.');
  }
  return { contractId: Number(row.id), side: row.side, resourceKey: row.resource_key, quantity: Number(row.quantity), unitPrice: Number(row.unit_price), total: Number(row.total), completesInDays: CONTRACT_TERM_DAYS, replay: !inserted };
}

/** Cancel and refund exactly once, atomically with the status change. */
export async function cancelContract(db: Db, nation: NationRow, contractId: number, now = nowSeconds()) {
  const marker = uuid(); const txKey = `contract-cancel:${contractId}`;
  const result = await db.batch([
    sql`UPDATE nation_contracts SET status = 'cancelled', settled_at = ${now}, completion_key = ${marker}
      WHERE id = ${contractId} AND nation_id = ${nation.id} AND status = 'active'
        AND EXISTS (SELECT 1 FROM nations n WHERE n.id = nation_contracts.nation_id AND n.owner_user_id = ${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen'))
      RETURNING id`,
    sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at)
      SELECT nation_id, resource_key, 0, quantity, ${now} FROM nation_contracts WHERE id = ${contractId} AND completion_key = ${marker} AND side = 'export'
      ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reference_id, reason, meta, created_at)
      SELECT ${uuid()}, n.id, 'contract', c.total, n.treasury, n.treasury + c.total, 'coin', ${txKey}, 'contract', c.id,
        'لغو قرارداد واردات — بازگشت وجه', json_object('side', c.side, 'cancelled', 1), ${now}
      FROM nation_contracts c JOIN nations n ON n.id = c.nation_id WHERE c.id = ${contractId} AND c.completion_key = ${marker} AND c.side = 'import'`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_contracts WHERE id = ${contractId} AND completion_key = ${marker} AND side = 'import')`,
    sql`INSERT INTO trade_log (nation_id, kind, resource_key, partner_key, quantity, unit_price, total, created_at)
      SELECT nation_id, 'contract_cancel', resource_key, partner_key, quantity, 0, total, ${now} FROM nation_contracts WHERE id = ${contractId} AND completion_key = ${marker}`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, reason, created_at)
      SELECT 'contract.cancel', 'nation', nation_id, json_object('contractId', id), 'لغو قرارداد', ${now} FROM nation_contracts WHERE id = ${contractId} AND completion_key = ${marker}`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.conflict('قرارداد پیدا نشد، قبلاً تسویه یا لغو شده است.');
  return { contractId, cancelled: true };
}

export async function listContracts(db: Db, nation: NationRow, now = nowSeconds()) {
  await settleContracts(db, nation.id, now);
  const rows = await db.all<{ id: number; side: string; contract_type: string; resource_key: string; partner_key: string; quantity: number; unit_price: number; total: number; status: string; created_at: number; completes_at: number }>(
    sql`SELECT id, side, contract_type, resource_key, partner_key, quantity, unit_price, total, status, created_at, completes_at
          FROM nation_contracts WHERE nation_id = ${nation.id} ORDER BY id DESC LIMIT 20`,
  );
  return {
    contracts: rows.map((r) => ({
      id: Number(r.id),
      side: String(r.side),
      sideLabelFa: String(r.side) === 'export' ? 'صادرات' : 'واردات',
      contractType: String(r.contract_type),
      contractTypeLabelFa: contractTypeDef(String(r.contract_type))?.nameFa ?? String(r.contract_type),
      resourceKey: String(r.resource_key),
      partnerKey: String(r.partner_key),
      partnerLabelFa: partnerDef(String(r.partner_key))?.nameFa ?? String(r.partner_key),
      partnerFlag: partnerDef(String(r.partner_key))?.flag ?? '',
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      total: Number(r.total),
      status: String(r.status),
      daysLeft: String(r.status) === 'active' ? Math.max(0, Math.ceil((Number(r.completes_at) - now) / 86400)) : null,
      createdAt: toIso(Number(r.created_at)),
      completesAt: toIso(Number(r.completes_at)),
    })),
  };
}

export async function tradeHistory(db: Db, nationId: number, limit = 20) {
  const rows = await db.all<{ id: number; kind: string; resource_key: string; partner_key: string; quantity: number; unit_price: number; total: number; created_at: number }>(
    sql`SELECT id, kind, resource_key, partner_key, quantity, unit_price, total, created_at
          FROM trade_log WHERE nation_id = ${nationId} ORDER BY id DESC LIMIT ${Math.min(50, Math.max(1, limit))}`,
  );
  const kindFa: Record<string, string> = { import: 'واردات', export: 'صادرات', contract_create: 'قرارداد (ایجاد)', contract_settle: 'قرارداد (تسویه)', contract_cancel: 'قرارداد (لغو)' };
  return {
    rows: rows.map((r) => ({
      id: Number(r.id),
      kind: String(r.kind),
      kindLabelFa: kindFa[String(r.kind)] ?? String(r.kind),
      resourceKey: String(r.resource_key),
      partnerKey: String(r.partner_key),
      partnerLabelFa: partnerDef(String(r.partner_key))?.nameFa ?? String(r.partner_key),
      partnerFlag: partnerDef(String(r.partner_key))?.flag ?? '',
      quantity: Number(r.quantity),
      unitPrice: Number(r.unit_price),
      total: Number(r.total),
      createdAt: toIso(Number(r.created_at)),
    })),
  };
}

/** بودجهٔ کشور — زیرحساب‌های خزانه؛ قابل واریز و برداشت مجدد */
export async function budgetAllocate(db: Db, nation: NationRow, potKey: string, amount: number, now = nowSeconds()) {
  const pot = BUDGET_POTS.find((p) => p.key === potKey);
  if (!pot) throw ApiError.validation('سرفصل بودجه معتبر نیست.');
  const qty = Math.floor(Number(amount));
  if (!Number.isFinite(qty) || qty <= 0) throw ApiError.validation('مبلغ نامعتبر است.');
  if (nation.treasury < qty) throw ApiError.validation('موجودی ناکافی است.');

  const batch: ReturnType<typeof sql>[] = [
    sql`UPDATE nations SET treasury = treasury - ${qty}, updated_at = ${now} WHERE id = ${nation.id}`,
    sql`INSERT INTO nation_budget_pots (nation_id, pot_key, amount, updated_at)
         VALUES (${nation.id}, ${pot.key}, ${qty}, ${now})
         ON CONFLICT (nation_id, pot_key) DO UPDATE SET amount = amount + ${qty}, updated_at = ${now}`,
  ];
  await ledger(batch, nation, 'budget_transfer', -qty, `واریز به ${pot.nameFa}`, 'budget', null, now, { potKey: pot.key });
  batch.push(sql`UPDATE nation_economy SET total_spent = total_spent + ${qty}, updated_at = ${now} WHERE nation_id = ${nation.id}`);
  await db.batch(batch);
  return { potKey: pot.key, allocated: qty, treasury: nation.treasury - qty };
}

export async function budgetWithdraw(db: Db, nation: NationRow, potKey: string, amount: number, now = nowSeconds()) {
  const pot = BUDGET_POTS.find((p) => p.key === potKey);
  if (!pot) throw ApiError.validation('سرفصل بودجه معتبر نیست.');
  const qty = Math.floor(Number(amount));
  if (!Number.isFinite(qty) || qty <= 0) throw ApiError.validation('مبلغ نامعتبر است.');
  const row = await db.first<{ amount: number }>(sql`SELECT amount FROM nation_budget_pots WHERE nation_id = ${nation.id} AND pot_key = ${pot.key}`);
  const current = Number(row?.amount ?? 0);
  if (current < qty) throw ApiError.validation('موجودی این سرفصل کافی نیست.');

  const batch: ReturnType<typeof sql>[] = [
    sql`UPDATE nation_budget_pots SET amount = amount - ${qty}, updated_at = ${now} WHERE nation_id = ${nation.id} AND pot_key = ${pot.key} AND amount >= ${qty}`,
    sql`UPDATE nations SET treasury = treasury + ${qty}, updated_at = ${now} WHERE id = ${nation.id}`,
  ];
  await ledger(batch, nation, 'budget_transfer', qty, `برداشت از ${pot.nameFa}`, 'budget', null, now, { potKey: pot.key });
  await db.batch(batch);
  return { potKey: pot.key, withdrawn: qty, treasury: nation.treasury + qty };
}
