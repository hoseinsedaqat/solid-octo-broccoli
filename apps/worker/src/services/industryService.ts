import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso, humanDuration } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';

/** دسته‌های مجاز برای تولید داخلی + برچسب نمایشی */
export const PRODUCT_GROUPS = [
  { key: 'aircraft', labelFa: 'هواپیما', emoji: '✈️', categories: ['fighters', 'transport_aircraft', 'helicopters'] as const },
  { key: 'missile', labelFa: 'موشک', emoji: '🚀', categories: ['missiles'] as const },
  { key: 'air_defense', labelFa: 'سامانه پدافندی', emoji: '🛡️', categories: ['ground_air_defense', 'air_air_defense', 'naval_air_defense'] as const },
  { key: 'armored', labelFa: 'خودروی زرهی', emoji: '🪖', categories: ['tanks', 'apc'] as const },
  { key: 'naval', labelFa: 'تجهیزات دریایی', emoji: '🚢', categories: ['ships', 'submarines'] as const },
  { key: 'ammo', labelFa: 'مهمات', emoji: '💥', categories: ['artillery', 'rockets'] as const },
] as const;
export type ProductGroupKey = (typeof PRODUCT_GROUPS)[number]['key'];
const ALL_PRODUCT_CATEGORIES = [...new Set(PRODUCT_GROUPS.flatMap((g) => g.categories))] as string[];

const PRODUCTION_COST_RATIO = 0.5;
const PRODUCTION_SECONDS_PER_UNIT = 120;
const FACTORY_MAX_LEVEL = 10;

export interface FactoryView {
  templateId: number;
  code: string;
  nameFa: string;
  quantity: number;
  level: number;
  incomePerCycle: number;
  incomePerDay: number;
  statusFa: 'فعال';
  upgradeCost: number | null;
  atMaxLevel: boolean;
}

function upgradeCostFor(price: number | null, level: number): number {
  return Math.max(1, Math.ceil(Number(price ?? 2_000_000) * 0.5 * level));
}

export async function sweepProductionOrders(db: Db, nationId: number, now = nowSeconds()): Promise<number> {
  const res = await db.run(
    sql`UPDATE nation_production_orders SET status = 'ready'
         WHERE nation_id = ${nationId} AND status = 'in_progress' AND completes_at <= ${now}`,
  );
  return Number((res as any)?.changes ?? 0);
}

async function factoryRows(db: Db, nationId: number) {
  return db.all<{
    template_id: number;
    code: string;
    name_fa: string;
    quantity: number;
    price: number | null;
    income_per_cycle: number | null;
    level: number | null;
  }>(
    sql`SELECT t.id AS template_id, t.code, t.name_fa, i.quantity, t.price, t.income_per_cycle, l.level
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
          LEFT JOIN nation_factory_levels l ON l.nation_id = i.nation_id AND l.template_id = t.id
         WHERE i.nation_id = ${nationId} AND c.key = 'factories'`,
  );
}

export async function industryState(db: Db, nation: NationRow, now = nowSeconds()) {
  await sweepProductionOrders(db, nation.id, now);
  const rows = await factoryRows(db, nation.id);
  const factories: FactoryView[] = rows
    .map((r) => {
      const level = Math.max(1, Number(r.level ?? 1));
      const incomePerCycle = Math.max(0, Number(r.income_per_cycle ?? 0)) * level;
      const atMaxLevel = level >= FACTORY_MAX_LEVEL;
      return {
        templateId: Number(r.template_id),
        code: r.code,
        nameFa: r.name_fa,
        quantity: Number(r.quantity),
        level,
        incomePerCycle,
        incomePerDay: incomePerCycle,
        statusFa: 'فعال' as const,
        upgradeCost: atMaxLevel ? null : upgradeCostFor(r.price, level),
        atMaxLevel,
      };
    })
    .sort((a, b) => b.incomePerDay - a.incomePerDay);

  const factoryCount = factories.reduce((s, f) => s + f.quantity, 0);
  const productionCapacity = factories.reduce((s, f) => s + f.quantity * f.level, 0);
  const activeFactories = factories.filter((f) => f.quantity > 0).length;
  const maxFactoryLevel = factories.reduce((m, f) => Math.max(m, f.level), 1);

  const orders = await db.all<{
    id: string;
    product_key: string;
    template_id: number;
    template_name: string;
    category_key: string;
    quantity: number;
    total_cost: number;
    started_at: number;
    completes_at: number;
    status: 'in_progress' | 'ready';
  }>(
    sql`SELECT o.id, o.product_key, o.template_id, t.name_fa AS template_name, t.category_id, c.key AS category_key,
               o.quantity, o.total_cost, o.started_at, o.completes_at, o.status
          FROM nation_production_orders o
          JOIN equipment_templates t ON t.id = o.template_id
          JOIN equipment_categories c ON c.id = t.category_id
         WHERE o.nation_id = ${nation.id} AND o.status IN ('in_progress','ready')
         ORDER BY o.completes_at ASC`,
  );
  const inProgress = orders
    .filter((o) => o.status === 'in_progress')
    .map((o) => {
      const total = Math.max(1, Number(o.completes_at) - Number(o.started_at));
      const progress = Math.min(100, Math.max(0, Math.floor(((now - Number(o.started_at)) / total) * 100)));
      const remaining = Math.max(0, Number(o.completes_at) - now);
      return {
        id: o.id,
        productKey: o.product_key,
        templateId: Number(o.template_id),
        templateName: o.template_name,
        quantity: Number(o.quantity),
        totalCost: Number(o.total_cost),
        startedAt: toIso(Number(o.started_at))!,
        completesAt: toIso(Number(o.completes_at))!,
        progressPercent: progress,
        remainingSeconds: remaining,
        remainingFa: humanDuration(remaining),
      };
    });
  const readyToClaim = orders
    .filter((o) => o.status === 'ready')
    .map((o) => ({
      id: o.id,
      productKey: o.product_key,
      templateId: Number(o.template_id),
      templateName: o.template_name,
      quantity: Number(o.quantity),
      totalCost: Number(o.total_cost),
    }));

  // گزینه‌های تولید — فقط قالب‌های فعالِ دسته‌های مجاز
  const available = await db.all<{ id: number; code: string; name_fa: string; price: number | null; category_key: string }>(
    sql`SELECT t.id, t.code, t.name_fa, t.price, c.key AS category_key
          FROM equipment_templates t
          JOIN equipment_categories c ON c.id = t.category_id
         WHERE t.is_active = 1 AND c.key IN (${ALL_PRODUCT_CATEGORIES})`,
  );
  const byCategory = new Map<string, { templateId: number; code: string; nameFa: string; price: number | null; unitCost: number }[]>();
  for (const t of available) {
    const price = t.price === null ? null : Number(t.price);
    const unitCost = price === null ? 0 : Math.max(1, Math.floor(price * PRODUCTION_COST_RATIO));
    const arr = byCategory.get(t.category_key) ?? [];
    arr.push({ templateId: Number(t.id), code: t.code, nameFa: t.name_fa, price, unitCost });
    byCategory.set(t.category_key, arr);
  }

  return {
    treasury: nation.treasury,
    factoryCount,
    activeFactories,
    factoryLines: factories.length,
    productionCapacity,
    maxFactoryLevel,
    productionSecondsPerUnit: PRODUCTION_SECONDS_PER_UNIT,
    productionCostRatio: PRODUCTION_COST_RATIO,
    factoryUpgradeFactor: 0.5,
    factories,
    products: PRODUCT_GROUPS.map((g) => ({
      key: g.key,
      labelFa: g.labelFa,
      emoji: g.emoji,
      templates: g.categories.flatMap((c) => byCategory.get(c) ?? []),
    })),
    inProgress,
    readyToClaim,
  };
}

const industryRequestKey = (value?: string) => {
  const key = value ?? uuid();
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(key)) throw ApiError.validation('شناسهٔ درخواست نامعتبر است.');
  return key;
};

type ProductionRecord = {
  id: string; template_id: number; template_name: string; quantity: number; unit_cost: number; total_cost: number;
  started_at: number; completes_at: number; balance_after: number | null;
};
async function productionRecord(db: Db, nationId: number, requestId: string) {
  const txKey = `production:${nationId}:${requestId}`;
  return db.first<ProductionRecord>(sql`SELECT o.id, o.template_id, t.name_fa AS template_name, o.quantity, o.unit_cost, o.total_cost,
      o.started_at, o.completes_at, tx.balance_after FROM nation_production_orders o
    JOIN equipment_templates t ON t.id=o.template_id LEFT JOIN transactions tx ON tx.idempotency_key=${txKey}
    WHERE o.nation_id=${nationId} AND o.request_id=${requestId}`);
}
function productionResult(r: ProductionRecord, replay: boolean) {
  return { orderId:r.id, templateId:Number(r.template_id), templateName:r.template_name, quantity:Number(r.quantity),
    unitCost:Number(r.unit_cost), totalCost:Number(r.total_cost), durationSeconds:Number(r.completes_at)-Number(r.started_at),
    completesAt:toIso(Number(r.completes_at))!, treasury:Number(r.balance_after ?? 0), replay };
}

/** Create the order, ledger, treasury deduction, notification and audit atomically. */
export async function startProduction(db: Db, nation: NationRow, input: { templateId: number; quantity: number; requestId?: string }, now = nowSeconds()) {
  const templateId=Number(input.templateId), quantity=Number(input.quantity), requestId=industryRequestKey(input.requestId);
  if (!Number.isSafeInteger(templateId) || templateId <= 0 || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
    throw ApiError.validation('تجهیز یا تعداد تولید معتبر نیست.');
  }
  const previous=await productionRecord(db,nation.id,requestId);
  if (previous) {
    if (Number(previous.template_id)!==templateId || Number(previous.quantity)!==quantity) throw ApiError.conflict('شناسهٔ درخواست برای سفارش دیگری استفاده شده است.');
    return productionResult(previous,true);
  }
  await sweepProductionOrders(db,nation.id,now);
  const factories=(await factoryRows(db,nation.id)).filter((r)=>Number(r.quantity)>0);
  if (!factories.length) throw ApiError.conflict('برای تولید باید حداقل یک کارخانه داشته باشید.');
  const maxLevel=factories.reduce((m,r)=>Math.max(m,Math.max(1,Number(r.level ?? 1))),1);
  const capacity=factories.reduce((sum,r)=>sum+Number(r.quantity)*Math.max(1,Number(r.level ?? 1)),0);
  if (quantity>capacity) throw ApiError.validation(`ظرفیت تولید شما ${capacity} واحد در هر سفارش است (کارخانه‌ها × سطوحشان).`);
  const template=await db.first<{id:number;name_fa:string;price:number|null;is_active:number;category_key:string}>(
    sql`SELECT t.id,t.name_fa,t.price,t.is_active,c.key AS category_key FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=${templateId}`);
  if (!template || Number(template.is_active)!==1) throw ApiError.notFound('این محصول معتبر نیست یا غیرفعال شده است.');
  if (!ALL_PRODUCT_CATEGORIES.includes(template.category_key)) throw ApiError.validation('این دسته قابل تولید در کارخانه‌های کشور نیست.');
  const price=Number(template.price ?? 0);
  if (!Number.isSafeInteger(price) || price<=0) throw ApiError.validation('این محصول هنوز قیمت‌گذاری نشده است.');
  const unitCost=Math.max(1,Math.floor(price*PRODUCTION_COST_RATIO)), totalCost=unitCost*quantity;
  if (!Number.isSafeInteger(totalCost)) throw ApiError.validation('هزینهٔ تولید نامعتبر است.');
  const durationSeconds=Math.max(15,Math.ceil(quantity*PRODUCTION_SECONDS_PER_UNIT/(1+0.25*(maxLevel-1))));
  const completesAt=now+durationSeconds, orderId=uuid(), txKey=`production:${nation.id}:${requestId}`;
  const group=PRODUCT_GROUPS.find((g)=>(g.categories as readonly string[]).includes(template.category_key));
  const reason=`🏭 سفارش تولید: ${quantity} × ${template.name_fa}`;
  const meta=JSON.stringify({templateId,quantity,unitCost,durationSeconds});
  const result=await db.batch([
    sql`INSERT OR IGNORE INTO nation_production_orders(id,nation_id,product_key,template_id,quantity,unit_cost,total_cost,started_at,completes_at,status,request_id)
      SELECT ${orderId},n.id,${group?.key ?? 'custom'},t.id,${quantity},${unitCost},${totalCost},${now},${completesAt},'in_progress',${requestId}
      FROM nations n JOIN equipment_templates t ON t.id=${templateId} JOIN equipment_categories c ON c.id=t.category_id
      WHERE n.id=${nation.id} AND n.owner_user_id=${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen') AND n.treasury>=${totalCost}
        AND t.is_active=1 AND t.price=${price} AND c.key IN (${ALL_PRODUCT_CATEGORIES})
        AND ${quantity} <= COALESCE((SELECT SUM(i.quantity*MAX(1,COALESCE(l.level,1))) FROM nation_inventory i
          JOIN equipment_templates ft ON ft.id=i.template_id JOIN equipment_categories fc ON fc.id=ft.category_id
          LEFT JOIN nation_factory_levels l ON l.nation_id=i.nation_id AND l.template_id=i.template_id
          WHERE i.nation_id=n.id AND fc.key='factories' AND i.quantity>0),0)
        AND ${maxLevel} = COALESCE((SELECT MAX(MAX(1,COALESCE(l.level,1))) FROM nation_inventory i
          JOIN equipment_templates ft ON ft.id=i.template_id JOIN equipment_categories fc ON fc.id=ft.category_id
          LEFT JOIN nation_factory_levels l ON l.nation_id=i.nation_id AND l.template_id=i.template_id
          WHERE i.nation_id=n.id AND fc.key='factories' AND i.quantity>0),0)
      RETURNING id`,
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,meta,created_at)
      SELECT ${uuid()},n.id,'purchase',-${totalCost},n.treasury,n.treasury-${totalCost},'coin',${txKey},'production',${reason},${meta},${now}
      FROM nations n JOIN nation_production_orders o ON o.nation_id=n.id WHERE o.id=${orderId}`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${txKey}),updated_at=${now}
      WHERE id=${nation.id} AND EXISTS(SELECT 1 FROM nation_production_orders WHERE id=${orderId})`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${totalCost},updated_at=${now}
      WHERE nation_id=${nation.id} AND EXISTS(SELECT 1 FROM nation_production_orders WHERE id=${orderId})`,
    sql`INSERT INTO audit_logs(action,target_type,target_id,before_json,after_json,reason,created_at)
      SELECT 'industry.production_started','nation',n.id,json_object('treasury',t.balance_before),
        json_object('treasury',t.balance_after,'templateId',${templateId},'quantity',${quantity},'totalCost',${totalCost},'durationSeconds',${durationSeconds}),${reason},${now}
      FROM nations n JOIN nation_production_orders o ON o.nation_id=n.id JOIN transactions t ON t.idempotency_key=${txKey} WHERE o.id=${orderId}`,
    sql`INSERT INTO notifications(nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT n.id,n.owner_user_id,'industry','🏭 سفارش تولید ثبت شد',${`${quantity} × ${template.name_fa} — تکمیل در ${humanDuration(durationSeconds)} دیگر.`},NULL,0,${now}
      FROM nations n JOIN nation_production_orders o ON o.nation_id=n.id WHERE o.id=${orderId}`,
  ]);
  const row=await productionRecord(db,nation.id,requestId);
  if (!row) throw ApiError.conflict('موجودی، ظرفیت کارخانه، قیمت یا وضعیت کشور تغییر کرده است.');
  if (Number(row.template_id)!==templateId || Number(row.quantity)!==quantity) throw ApiError.conflict('شناسهٔ درخواست برای سفارش دیگری استفاده شده است.');
  return productionResult(row,!result[0]?.results?.length);
}

/** Claiming a ready order and granting its inventory are one retry-safe batch. */
export async function claimProduction(db: Db, nation: NationRow, orderId: string, now = nowSeconds()) {
  await sweepProductionOrders(db,nation.id,now);
  const marker=uuid();
  const result=await db.batch([
    sql`UPDATE nation_production_orders SET status='claimed',claim_key=${marker}
      WHERE id=${orderId} AND nation_id=${nation.id} AND status='ready'
        AND EXISTS (SELECT 1 FROM nations n WHERE n.id=nation_id AND n.owner_user_id=${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen')) RETURNING id`,
    sql`INSERT INTO nation_inventory(nation_id,template_id,quantity,created_at,updated_at)
      SELECT nation_id,template_id,quantity,${now},${now} FROM nation_production_orders WHERE id=${orderId} AND claim_key=${marker}
      ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=nation_inventory.quantity+excluded.quantity,updated_at=excluded.updated_at`,
    sql`INSERT INTO audit_logs(action,target_type,target_id,after_json,reason,created_at)
      SELECT 'industry.production_claimed','nation',o.nation_id,json_object('orderId',o.id,'templateId',o.template_id,'quantity',o.quantity),
        'دریافت سفارش تولید: ' || o.quantity || ' × ' || t.name_fa,${now}
      FROM nation_production_orders o JOIN equipment_templates t ON t.id=o.template_id WHERE o.id=${orderId} AND o.claim_key=${marker}`,
  ]);
  const order=await db.first<{id:string;template_id:number;quantity:number;status:string;name_fa:string}>(sql`SELECT o.id,o.template_id,o.quantity,o.status,t.name_fa
    FROM nation_production_orders o JOIN equipment_templates t ON t.id=o.template_id WHERE o.id=${orderId} AND o.nation_id=${nation.id}`);
  if (!order) throw ApiError.notFound('این سفارش پیدا نشد.');
  if (order.status!=='claimed') throw ApiError.conflict('این سفارش هنوز آماده دریافت نیست.');
  return {orderId:order.id,templateId:Number(order.template_id),templateName:order.name_fa,quantity:Number(order.quantity),replay:!result[0]?.results?.length};
}

type UpgradeRecord = {template_id:number;from_level:number;to_level:number;cost:number;balance_after:number|null};
async function upgradeRecord(db: Db, nationId:number, requestId:string) {
  const txKey=`factory-upgrade:${nationId}:${requestId}`;
  return db.first<UpgradeRecord>(sql`SELECT u.template_id,u.from_level,u.to_level,u.cost,t.balance_after FROM industry_factory_upgrades u
    LEFT JOIN transactions t ON t.idempotency_key=${txKey} WHERE u.nation_id=${nationId} AND u.request_id=${requestId}`);
}
function upgradeResult(row:UpgradeRecord,replay:boolean) {
  return {templateId:Number(row.template_id),level:Number(row.to_level),cost:Number(row.cost),treasury:Number(row.balance_after ?? 0),replay};
}

/** A factory upgrade can only charge against the exact owned level and price. */
export async function upgradeFactory(db: Db, nation: NationRow, templateId: number, now = nowSeconds(), key?: string) {
  const tid=Number(templateId), requestId=industryRequestKey(key);
  if (!Number.isSafeInteger(tid) || tid<=0) throw ApiError.validation('کارخانه نامعتبر است.');
  const previous=await upgradeRecord(db,nation.id,requestId);
  if (previous) {
    if (Number(previous.template_id)!==tid) throw ApiError.conflict('شناسهٔ درخواست برای کارخانهٔ دیگری استفاده شده است.');
    return upgradeResult(previous,true);
  }
  const row=await db.first<{price:number|null;quantity:number;name_fa:string;level:number|null}>(sql`SELECT t.price,i.quantity,t.name_fa,l.level
    FROM nation_inventory i JOIN equipment_templates t ON t.id=i.template_id JOIN equipment_categories c ON c.id=t.category_id
    LEFT JOIN nation_factory_levels l ON l.nation_id=i.nation_id AND l.template_id=t.id
    WHERE i.nation_id=${nation.id} AND t.id=${tid} AND c.key='factories' AND i.quantity>0`);
  if (!row) throw ApiError.notFound('این کارخانه را ندارید.');
  const level=Math.max(1,Number(row.level ?? 1));
  if (level>=FACTORY_MAX_LEVEL) throw ApiError.conflict('کارخانه به حداکثر سطح (۱۰) رسیده است.');
  const cost=upgradeCostFor(row.price===null?null:Number(row.price),level);
  if (!Number.isSafeInteger(cost) || cost<=0) throw ApiError.validation('هزینهٔ ارتقا معتبر نیست.');
  const id=uuid(), txKey=`factory-upgrade:${nation.id}:${requestId}`, reason=`⏫ ارتقای کارخانه: ${row.name_fa} → سطح ${level+1}`;
  const result=await db.batch([
    sql`INSERT OR IGNORE INTO industry_factory_upgrades(id,nation_id,template_id,request_id,from_level,to_level,cost,created_at)
      SELECT ${id},n.id,t.id,${requestId},${level},${level+1},${cost},${now}
      FROM nations n JOIN nation_inventory i ON i.nation_id=n.id AND i.template_id=${tid}
      JOIN equipment_templates t ON t.id=i.template_id JOIN equipment_categories c ON c.id=t.category_id
      LEFT JOIN nation_factory_levels l ON l.nation_id=n.id AND l.template_id=t.id
      WHERE n.id=${nation.id} AND n.owner_user_id=${nation.owner_user_id} AND n.status NOT IN ('dissolved','banned','frozen')
        AND n.treasury>=${cost} AND i.quantity>0 AND c.key='factories' AND t.price IS ${row.price}
        AND COALESCE(l.level,1)=${level} RETURNING id`,
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,meta,created_at)
      SELECT ${uuid()},n.id,'purchase',-u.cost,n.treasury,n.treasury-u.cost,'coin',${txKey},'factory_upgrade',${reason},
        json_object('templateId',u.template_id,'fromLevel',u.from_level,'toLevel',u.to_level),${now}
      FROM industry_factory_upgrades u JOIN nations n ON n.id=u.nation_id WHERE u.id=${id}`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${txKey}),updated_at=${now}
      WHERE id=${nation.id} AND EXISTS(SELECT 1 FROM industry_factory_upgrades WHERE id=${id})`,
    sql`INSERT INTO nation_factory_levels(nation_id,template_id,level,updated_at)
      SELECT nation_id,template_id,to_level,${now} FROM industry_factory_upgrades WHERE id=${id}
      ON CONFLICT(nation_id,template_id) DO UPDATE SET level=excluded.level,updated_at=excluded.updated_at`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${cost},updated_at=${now}
      WHERE nation_id=${nation.id} AND EXISTS(SELECT 1 FROM industry_factory_upgrades WHERE id=${id})`,
    sql`INSERT INTO audit_logs(action,target_type,target_id,before_json,after_json,reason,created_at)
      SELECT 'industry.factory_upgraded','nation',u.nation_id,json_object('level',u.from_level,'treasury',t.balance_before),
        json_object('level',u.to_level,'treasury',t.balance_after),${reason},${now}
      FROM industry_factory_upgrades u JOIN transactions t ON t.idempotency_key=${txKey} WHERE u.id=${id}`,
  ]);
  const saved=await upgradeRecord(db,nation.id,requestId);
  if (!saved) throw ApiError.conflict('موجودی، مالکیت، سطح یا قیمت کارخانه تغییر کرده است.');
  if (Number(saved.template_id)!==tid) throw ApiError.conflict('شناسهٔ درخواست برای کارخانهٔ دیگری استفاده شده است.');
  return upgradeResult(saved,!result[0]?.results?.length);
}
