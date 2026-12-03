import { GAME_SETTING_KEYS, type EconomyRules } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso } from '../core/format';
import { purchaseIdempotencyKey, uuid } from '../core/ids';
import { loadInventory, refreshNationStats, type NationRow } from '../db/queries';
import { loadSettings, type SettingsBundle } from '../core/settings';
import { notify } from './notificationService';

export interface CatalogItem {
  templateId: number;
  code: string;
  nameFa: string;
  unitFa: string;
  description: string;
  price: number | null;
  /** درآمد روزانهٔ هر کارخانه/معدن فعال (دلار) */
  incomePerDay: number | null;
  /** Legacy API field: purchase tier restrictions are no longer applied. */
  minTier: string | null;
  ownedQuantity: number;
  purchasable: boolean;
  disabledReason: string | null;
  purchaseLimitPerCycle: number | null;
  boughtThisCycle: number;
  remainingThisCycle: number | null;
  attackPoints: number | null;
  defensePoints: number | null;
  maintenancePerUnit: number | null;
}

export interface CatalogCategory {
  key: string;
  labelFa: string;
  shopLabelFa: string;
  emoji: string;
  role: string;
  sortOrder: number;
  itemCount: number;
  purchasableCount: number;
}

export async function listCategories(db: Db): Promise<CatalogCategory[]> {
  const rows = await db.all<CatalogCategory & { is_active: number }>(
    sql`SELECT c.key AS key, c.label_fa AS labelFa, c.shop_label_fa AS shopLabelFa, c.emoji AS emoji, c.role AS role,
               c.sort_order AS sortOrder,
               SUM(CASE WHEN t.is_active = 1 AND (c.key NOT IN ('factories','mines') OR t.is_for_sale = 1) THEN 1 ELSE 0 END) AS itemCount,
               SUM(CASE WHEN t.price IS NOT NULL AND t.is_for_sale = 1 AND t.is_active = 1 THEN 1 ELSE 0 END) AS purchasableCount
          FROM equipment_categories c
          LEFT JOIN equipment_templates t ON t.category_id = c.id
         WHERE c.is_active = 1
         GROUP BY c.id
         ORDER BY c.sort_order, c.label_fa`,
  );
  return rows.map((r) => ({ ...r, itemCount: Number(r.itemCount), purchasableCount: Number(r.purchasableCount ?? 0) }));
}

export async function listCategoryItems(
  db: Db,
  nation: NationRow,
  categoryKey: string,
  settings: SettingsBundle,
): Promise<{ category: CatalogCategory; items: CatalogItem[] }> {
  const category = await db.first<CatalogCategory & { id: number }>(
    sql`SELECT id, key, label_fa AS labelFa, shop_label_fa AS shopLabelFa, emoji, role, sort_order AS sortOrder
          FROM equipment_categories WHERE key = ${categoryKey} COLLATE NOCASE`,
  );
  if (!category) throw ApiError.notFound('دسته‌بندی یافت نشد.');

  const rows = await db.all<Record<string, unknown>>(
    sql`SELECT t.id AS templateId, t.code, t.name_fa AS nameFa, t.unit_fa AS unitFa, t.description,
               t.price, t.income_per_cycle AS incomePerDay, t.attack_points AS attackPoints, t.defense_points AS defensePoints,
               t.purchase_limit_per_cycle AS purchaseLimitPerCycle, t.maintenance_per_unit AS maintenancePerUnit,
               t.is_for_sale AS isForSale, t.is_active AS isActive, t.min_tier AS minTier,
               COALESCE(i.quantity, 0) AS ownedQuantity
          FROM equipment_templates t
          LEFT JOIN nation_inventory i ON i.template_id = t.id AND i.nation_id = ${nation.id}
         WHERE t.category_id = ${category.id} AND t.is_active = 1
           AND (${category.key} NOT IN ('factories', 'mines') OR t.is_for_sale = 1)
         ORDER BY t.name_fa`,
  );

  const cycleWindow = await currentCycleWindow(db, nation, settings);
  const items: CatalogItem[] = [];
  for (const r of rows) {
    const price = r.price === null || r.price === undefined ? null : Number(r.price);
    const owned = Number(r.ownedQuantity ?? 0);
    const limit = r.purchaseLimitPerCycle === null || r.purchaseLimitPerCycle === undefined ? null : Number(r.purchaseLimitPerCycle);
    let boughtThisCycle = 0;
    if (limit) boughtThisCycle = await boughtInWindow(db, nation.id, Number(r.templateId), cycleWindow);
    const remaining = limit ? Math.max(0, limit - boughtThisCycle) : null;


    let disabledReason: string | null = null;
    if (!settings.features.shopEnabled) disabledReason = 'فروشگاه غیرفعال است';
    else if (Number(r.isActive) !== 1) disabledReason = 'این تجهیزات غیرفعال است';
    else if (Number(r.isForSale) !== 1) disabledReason = 'فروش متوقف شده است';
    else if (price === null) disabledReason = 'قیمت توسط مدیر تعیین نشده است';
    else if (price <= 0) disabledReason = 'قیمت نامعتبر است';
    else if (remaining === 0) disabledReason = 'سقف خرید این دوره تکمیل شده است';
    else if (price > nation.treasury) disabledReason = 'موجودی خزانه کافی نیست';

    items.push({
      templateId: Number(r.templateId),
      code: String(r.code),
      nameFa: String(r.nameFa),
      unitFa: String(r.unitFa),
      description: String(r.description ?? ''),
      price,
      incomePerDay: r.incomePerDay == null ? null : Number(r.incomePerDay),
      minTier: null,
      ownedQuantity: owned,
      purchasable: disabledReason === null,
      disabledReason,
      purchaseLimitPerCycle: limit,
      boughtThisCycle,
      remainingThisCycle: remaining,
      attackPoints: r.attackPoints === null || r.attackPoints === undefined ? null : Number(r.attackPoints),
      defensePoints: r.defensePoints === null || r.defensePoints === undefined ? null : Number(r.defensePoints),
      maintenancePerUnit: r.maintenancePerUnit === null || r.maintenancePerUnit === undefined ? null : Number(r.maintenancePerUnit),
    });
  }
  return {
    category: {
      key: category.key,
      labelFa: category.labelFa,
      shopLabelFa: category.shopLabelFa,
      emoji: category.emoji,
      role: category.role,
      sortOrder: Number(category.sortOrder),
      itemCount: items.length,
      purchasableCount: items.filter((i) => i.purchasable).length,
    },
    items,
  };
}

async function currentCycleWindow(db: Db, nation: NationRow, settings: SettingsBundle, at = nowSeconds()): Promise<{ from: number; to: number; override: number | null }> {
  const override = await db.first<{ income_cycle_seconds: number | null }>(
    sql`SELECT income_cycle_seconds FROM nation_settings WHERE nation_id = ${nation.id}`,
  );
  const cycle = Math.max(60, override?.income_cycle_seconds ?? settings.economy.incomeCycleSeconds);
  const completed = Math.max(0, Math.floor((at - nation.income_anchor_at) / cycle));
  return { from: nation.income_anchor_at + completed * cycle, to: nation.income_anchor_at + (completed + 1) * cycle,
    override: override?.income_cycle_seconds ?? null };
}

async function boughtInWindow(db: Db, nationId: number, templateId: number, window: { from: number; to: number }): Promise<number> {
  const row = await db.first<{ c: number | null }>(
    sql`SELECT COALESCE(SUM(ti.quantity), 0) AS c
          FROM transaction_items ti
          JOIN transactions t ON t.id = ti.transaction_id
         WHERE t.nation_id = ${nationId} AND t.type = 'purchase'
           AND ti.template_id = ${templateId}
           AND t.created_at >= ${window.from} AND t.created_at < ${window.to}`,
  );
  return Number(row?.c ?? 0);
}

export interface PurchaseInput {
  templateId: number;
  quantity: number;
  idempotencyKey: string;
  /** Optional Telegram preview, checked and consumed atomically with the purchase. */
  confirmation?: { token: string; unitPrice: number };
}

export interface PurchaseResult {
  duplicate: boolean;
  transactionId: number;
  transactionUuid: string;
  templateId: number;
  nameFa: string;
  quantity: number;
  unitPrice: number;
  totalCost: number;
  treasuryBefore: number;
  treasuryAfter: number;
  newQuantity: number;
  maintenanceImpact: number;
}

/**
 * Atomic marketplace purchase.
 *
 * Guarantees:
 *  - a UNIQUE idempotency_key inside the same D1 batch makes a replayed request
 *    impossible to double-charge (the whole batch aborts and the stored result
 *    is returned instead);
 *  - `nations.treasury CHECK (treasury >= 0)` makes an overdraft impossible at
 *    the database level, even if two requests race past the pre-check;
 *  - prices are read from D1 only — never from the client.
 */
export async function purchase(
  db: Db,
  nation: NationRow,
  input: PurchaseInput,
  settings: SettingsBundle,
  actor: { userId: number; telegramId: number },
  botToken?: string,
): Promise<PurchaseResult> {
  if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0 || input.quantity > 100000) {
    throw ApiError.validation('تعداد باید بین ۱ تا ۱۰۰٬۰۰۰ باشد.');
  }
  if (!Number.isSafeInteger(input.templateId) || input.templateId <= 0 || !input.idempotencyKey) throw ApiError.validation('درخواست خرید نامعتبر است.');
  const now = nowSeconds();
  const current = await db.first<NationRow & { owner_status: string | null; owner_telegram_id: number | null }>(sql`
    SELECT n.*, u.status AS owner_status, u.telegram_user_id AS owner_telegram_id
      FROM nations n LEFT JOIN users u ON u.id = n.owner_user_id WHERE n.id = ${nation.id}`);
  if (!current) {
    console.error('[shop.purchase] nation_not_found', { nationId: nation.id, userId: actor.userId });
    throw ApiError.notFound('کشور پیدا نشد.');
  }
  if (Number(current.owner_user_id) !== actor.userId || Number(current.owner_telegram_id) !== actor.telegramId || current.owner_status !== 'active') {
    console.error('[shop.purchase] owner_mismatch_or_inactive', { nationId: nation.id, userId: actor.userId, ownerStatus: current.owner_status });
    throw ApiError.forbidden('مالک فعال این کشور با حساب شما مطابقت ندارد.');
  }
  if (!['active', 'at_war'].includes(current.status)) {
    console.error('[shop.purchase] nation_inactive', { nationId: nation.id, status: current.status });
    throw ApiError.forbidden(`وضعیت کشور اجازهٔ خرید نمی‌دهد: ${current.status}.`);
  }
  const key = purchaseIdempotencyKey(current.id, input.idempotencyKey);
  // A retry is answered before checking the current price, funds or stock: the
  // original payment has already happened, even if the shop has since changed.
  const replay = async (): Promise<PurchaseResult | null> => {
    const existing = await db.first<Record<string, unknown>>(sql`
      SELECT t.id, t.uuid, t.amount, t.balance_before, t.balance_after, ti.template_id,
        ti.name_snapshot, ti.quantity, ti.unit_price, ti.total_price
      FROM transactions t JOIN transaction_items ti ON ti.transaction_id = t.id
      WHERE t.idempotency_key = ${key} AND t.created_by_user_id = ${actor.userId} LIMIT 1`);
    if (!existing) return null;
    if (Number(existing.template_id) !== input.templateId || Number(existing.quantity) !== input.quantity) {
      throw ApiError.conflict('شناسهٔ درخواست قبلاً برای خرید دیگری استفاده شده است.');
    }
    return {
      duplicate: true, transactionId: Number(existing.id), transactionUuid: String(existing.uuid),
      templateId: Number(existing.template_id), nameFa: String(existing.name_snapshot),
      quantity: Number(existing.quantity), unitPrice: Number(existing.unit_price), totalCost: Number(existing.total_price),
      treasuryBefore: Number(existing.balance_before), treasuryAfter: Number(existing.balance_after),
      newQuantity: await quantityOf(db, current.id, input.templateId), maintenanceImpact: 0,
    };
  };
  const previous = await replay();
  if (previous) return previous;
  if (!settings.features.shopEnabled) throw ApiError.disabled('فروشگاه');

  const tpl = await db.first<Record<string, unknown>>(sql`
    SELECT t.id,t.code,t.name_fa,t.price,t.is_for_sale,t.is_active,t.purchase_limit_per_cycle,t.maintenance_per_unit,
      c.is_active AS category_active,c.key AS category_key
    FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=${input.templateId}`);
  if (!tpl) throw ApiError.notFound('تجهیزات یافت نشد.');
  if (Number(tpl.is_active) !== 1 || Number(tpl.category_active) !== 1) throw ApiError.forbidden('این تجهیزات یا دستهٔ آن غیرفعال است.');
  if (Number(tpl.is_for_sale) !== 1) throw ApiError.forbidden('فروش این تجهیزات متوقف شده است.');
  const unitPrice = tpl.price == null ? null : Number(tpl.price);
  if (unitPrice === null) throw ApiError.validation(`قیمت «${tpl.name_fa}» هنوز توسط مدیر تعیین نشده است.`);
  if (!Number.isSafeInteger(unitPrice) || unitPrice <= 0 || !Number.isSafeInteger(unitPrice * input.quantity)) throw ApiError.validation('قیمت یا مبلغ کل نامعتبر است.');
  if (input.confirmation && (input.confirmation.unitPrice !== unitPrice || !/^[a-z0-9]{16}$/.test(input.confirmation.token))) {
    throw ApiError.conflict('قیمت یا پیش‌نمایش تغییر کرده؛ دوباره سفارش را بررسی کنید.');
  }
  const totalCost = unitPrice * input.quantity;
  if (totalCost > Number(current.treasury)) throw ApiError.insufficientFunds(`موجودی خزانه کافی نیست. هزینه: ${totalCost.toLocaleString('en-US')}$ — موجودی: ${Number(current.treasury).toLocaleString('en-US')}$.`);
  // The purchase limit uses the persisted cycle setting. Guard both the
  // nation override and global rules while checking it in the transaction.
  const revision = await db.first<{version:number}>(sql`SELECT version FROM income_global_revision WHERE id=1`);
  if (!revision) throw ApiError.conflict('نسخهٔ تنظیمات آماده نیست؛ مهاجرت پایگاه داده را بررسی کنید.');
  const freshSettings = await loadSettings(db, { force: true });
  const window = await currentCycleWindow(db, current, settings, now);
  if (window.override === null && freshSettings.economy.incomeCycleSeconds !== settings.economy.incomeCycleSeconds)
    throw ApiError.conflict('مدت چرخه تغییر کرده است؛ دوباره سفارش را بررسی کنید.');
  const limit = tpl.purchase_limit_per_cycle == null ? null : Number(tpl.purchase_limit_per_cycle);
  if (limit && (await boughtInWindow(db, current.id, input.templateId, window)) + input.quantity > limit) {
    throw ApiError.validation(`سقف خرید این تجهیزات در هر دوره ${limit} عدد است.`);
  }
  const txUuid = uuid();
  const token = input.confirmation?.token ?? '';
  const needsConfirmation = input.confirmation ? 1 : 0;
  const statements = [
    sql`INSERT INTO transactions (uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,
      reference_type,reference_id,reason,created_by_user_id,meta,created_at)
      SELECT ${txUuid},n.id,'purchase',${-totalCost},n.treasury,n.treasury-${totalCost},'coin',${key},
        'equipment_template',${input.templateId},'خرید تجهیزات',${actor.userId},
        ${JSON.stringify({ templateId: input.templateId, quantity: input.quantity, unitPrice })},${now}
      FROM nations n JOIN users u ON u.id=n.owner_user_id
      JOIN equipment_templates t ON t.id=${input.templateId} JOIN equipment_categories c ON c.id=t.category_id
      WHERE n.id=${current.id} AND n.owner_user_id=${actor.userId} AND u.telegram_user_id=${actor.telegramId} AND u.status='active'
        AND n.status IN ('active','at_war') AND n.treasury>=${totalCost} AND n.income_anchor_at=${current.income_anchor_at}
        AND (SELECT income_cycle_seconds FROM nation_settings WHERE nation_id=n.id) IS ${window.override}
        AND (SELECT version FROM income_global_revision WHERE id=1)=${Number(revision.version)} AND unixepoch()<${window.to}
        AND COALESCE((SELECT CASE WHEN json_valid(value) THEN json_extract(value,'$.shopEnabled') ELSE NULL END
          FROM game_settings WHERE key=${GAME_SETTING_KEYS.features}),1)<>0
        AND t.is_active=1 AND t.is_for_sale=1 AND c.is_active=1 AND t.price=${unitPrice}
        AND (t.purchase_limit_per_cycle IS NULL OR t.purchase_limit_per_cycle <= 0 OR
          (SELECT COALESCE(SUM(ti.quantity),0) FROM transaction_items ti JOIN transactions tx ON tx.id=ti.transaction_id
           WHERE tx.nation_id=n.id AND tx.type='purchase' AND ti.template_id=t.id
             AND tx.created_at>=${window.from} AND tx.created_at<${window.to}) + ${input.quantity} <= t.purchase_limit_per_cycle)
        AND (${needsConfirmation}=0 OR EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id=${actor.userId} AND f.nation_id=n.id
          AND f.state='shop:confirm' AND (f.expires_at IS NULL OR f.expires_at>MAX(${now},unixepoch())) AND json_valid(f.data)
          AND json_extract(f.data,'$.token')=${token} AND json_extract(f.data,'$.templateId')=t.id
          AND json_extract(f.data,'$.quantity')=${input.quantity} AND json_extract(f.data,'$.unitPrice')=t.price))
      RETURNING id,balance_before,balance_after`,
    sql`INSERT INTO transaction_items(transaction_id,template_id,name_snapshot,category_snapshot,quantity,unit_price,total_price,created_at)
      SELECT id,${input.templateId},${String(tpl.name_fa)},${String(tpl.category_key)},${input.quantity},${unitPrice},${totalCost},${now}
      FROM transactions WHERE uuid=${txUuid}`,
    sql`INSERT INTO nation_inventory(nation_id,template_id,quantity,created_at,updated_at)
      SELECT nation_id,${input.templateId},${input.quantity},${now},${now} FROM transactions WHERE uuid=${txUuid}
      ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=nation_inventory.quantity+excluded.quantity,updated_at=excluded.updated_at`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE uuid=${txUuid}),updated_at=${now}
      WHERE id=${current.id} AND EXISTS (SELECT 1 FROM transactions WHERE uuid=${txUuid})`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${totalCost},updated_at=${now}
      WHERE nation_id=${current.id} AND EXISTS (SELECT 1 FROM transactions WHERE uuid=${txUuid})`,
    sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,reason,created_at)
      SELECT ${actor.userId},${actor.telegramId},'shop.purchase','nation',nation_id,
        ${JSON.stringify({templateId:input.templateId, code:tpl.code, quantity:input.quantity, unitPrice, totalCost})},'marketplace',${now}
      FROM transactions WHERE uuid=${txUuid}`,
    sql`DELETE FROM bot_flow_states WHERE ${needsConfirmation}=1 AND user_id=${actor.userId} AND nation_id=${current.id}
      AND state='shop:confirm' AND json_valid(data) AND json_extract(data,'$.token')=${token}
      AND EXISTS (SELECT 1 FROM transactions WHERE uuid=${txUuid})`,
  ];
  let first: { id: number; balance_before: number; balance_after: number } | undefined;
  try {
    const result = await db.batch(statements);
    first = result[0]?.results?.[0] as typeof first;
  } catch (err) {
    // Only the exact idempotency key can make this a replay. Other constraint
    // failures must remain visible in technical logs, not be labelled 'funds'.
    const already = await replay();
    if (already) return already;
    console.error('[shop.purchase] transaction_failed', { nationId: current.id, templateId: input.templateId, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
  if (!first) {
    // Another request may have committed the same token while this batch waited.
    const already = await replay();
    if (already) return already;
    const state = await db.first<{ treasury:number; status:string; owner_user_id:number }>(sql`SELECT treasury,status,owner_user_id FROM nations WHERE id=${current.id}`);
    console.error('[shop.purchase] guarded_purchase_rejected', { nationId:current.id, templateId:input.templateId, status:state?.status ?? 'missing' });
    if (state && Number(state.treasury) < totalCost) throw ApiError.insufficientFunds('موجودی خزانه برای این خرید کافی نیست.');
    throw ApiError.conflict('مالک، وضعیت، قیمت، سقف خرید یا پیش‌نمایش تغییر کرده است؛ دوباره سفارش را بررسی کنید.');
  }
  const treasuryAfter = Number(first.balance_after);
  // These follow-up effects must not make a successfully committed purchase
  // appear to have failed or cause a second debit on retry.
  try { await refreshNationStats(db, { ...current, treasury: treasuryAfter }, settings); }
  catch (err) { console.error('[shop.purchase] stats_refresh_failed', err instanceof Error ? err.message : String(err)); }
  try {
    await notify(db, { nationId: current.id, kind:'purchase', title:'✅ خرید انجام شد',
      body:`${input.quantity.toLocaleString('en-US')} × ${tpl.name_fa} برای ${current.name} خریداری شد (${totalCost.toLocaleString('en-US')}$).`,
      telegram:botToken ? {botToken,chatId:actor.telegramId,text:`✅ خرید موفق\n${input.quantity} عدد ${tpl.name_fa}\nهزینه: ${totalCost.toLocaleString('en-US')}$`} : null });
  } catch (err) { console.error('[shop.purchase] notification_failed', err instanceof Error ? err.message : String(err)); }
  return { duplicate:false, transactionId:Number(first.id), transactionUuid:txUuid, templateId:input.templateId,
    nameFa:String(tpl.name_fa), quantity:input.quantity, unitPrice, totalCost, treasuryBefore:Number(first.balance_before),
    treasuryAfter, newQuantity:await quantityOf(db,current.id,input.templateId),
    maintenanceImpact:Number(tpl.maintenance_per_unit ?? 0)*input.quantity };
}

async function quantityOf(db: Db, nationId: number, templateId: number): Promise<number> {
  const row = await db.first<{ quantity: number }>(
    sql`SELECT quantity FROM nation_inventory WHERE nation_id = ${nationId} AND template_id = ${templateId}`,
  );
  return Number(row?.quantity ?? 0);
}

export interface InventoryItemView {
  inventoryId: number;
  templateId: number;
  code: string;
  nameFa: string;
  quantity: number;
  unitFa: string;
  price: number | null;
  attackPoints: number | null;
  defensePoints: number | null;
  description: string;
  purchasable: boolean;
  updatedAt: string | null;
}

export interface InventoryGroupView {
  categoryKey: string;
  labelFa: string;
  emoji: string;
  total: number;
  items: InventoryItemView[];
}

export async function inventoryView(db: Db, nationId: number, settings: SettingsBundle): Promise<InventoryGroupView[]> {
  const rows = await loadInventory(db, nationId);
  const grouped = new Map<string, { labelFa: string; emoji: string; items: InventoryItemView[]; total: number }>();
  for (const r of rows) {
    const bucket = grouped.get(r.categoryKey) ?? { labelFa: r.categoryLabelFa, emoji: r.emoji, items: [], total: 0 };
    bucket.items.push({
      inventoryId: r.id,
      templateId: r.templateId,
      code: r.code,
      nameFa: r.nameFa,
      quantity: r.quantity,
      unitFa: r.unitFa,
      price: r.price,
      attackPoints: r.attackPoints,
      defensePoints: r.defensePoints,
      description: r.description,
      purchasable: Number(r.is_for_sale) === 1 && r.price !== null,
      updatedAt: toIso(r.updated_at),
    });
    bucket.total += r.quantity;
    grouped.set(r.categoryKey, bucket);
  }
  void settings;
  return [...grouped.entries()].map(([key, v]) => ({ categoryKey: key, labelFa: v.labelFa, emoji: v.emoji, total: v.total, items: v.items }));
}

export function estimateMaintenance(rules: EconomyRules, gross: number, perUnit: number, upkeepBase: number) {
  return Math.floor(gross * rules.maintenanceRate) + perUnit + upkeepBase;
}
