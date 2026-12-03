import { RELATION_LABELS_FA, TRANSACTION_TYPE_LABELS_FA, type TransactionType, WAR_STATUS_LABELS_FA, ECONOMIC_PROJECTS, CITY_DAILY_INCOME } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso } from '../core/format';
import { computePower, computeEconomicScore, type InventoryRow } from '../game-engine/scoring';
import { computeCycleIncome, incomeFactorFromDamage, type EconomySnapshot } from '../game-engine/economy';
import type { SettingsBundle } from '../core/settings';
import type { NationSummary } from '@ww/shared';

export interface NationRow {
  id: number;
  owner_user_id: number;
  name: string;
  flag: string;
  leader_name: string;
  status: string;
  treasury: number;
  military_power: number;
  economic_score: number;
  total_score: number;
  world_rank: number;
  allies_count: number;
  enemies_count: number;
  wars_count: number;
  wins_count: number;
  losses_count: number;
  equipment_count: number;
  troops_count: number;
  income_anchor_at: number;
  last_income_cycle: number;
  last_income_at: number | null;
  last_rename_at: number | null;
  last_leader_rename_at: number | null;
  last_flag_change_at: number | null;
  starter_template_id: number | null;
  created_at: number;
  damage_percent?: number;
  conquered_at?: number | null;
  government: string;
  religion: string;
  at_war_since: number | null;
}

/** raw row shape of `nation_economy` (snake_case, as stored in D1) */
export interface EconomyRow {
  nation_id: number;
  factory_income: number;
  mine_income: number;
  starter_factory_count: number;
  starter_mine_count: number;
  upkeep_base: number;
  gross_income: number;
  maintenance_cost: number;
  tax_cost: number;
  net_income: number;
  total_income: number;
  total_spent: number;
  total_tax: number;
  war_loss_total: number;
  starter_factory_template_income?: number;
  starter_mine_template_income?: number;
  starter_flat_factories?: number | null;
  starter_flat_mines?: number | null;
}

export async function loadNation(db: Db, nationId: number): Promise<NationRow> {
  const row = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${nationId}`);
  if (!row) throw ApiError.notFound('کشور یافت نشد.');
  return row;
}

export async function loadNationOwnedBy(db: Db, userId: number, preferId?: number | null): Promise<NationRow | null> {
  if (preferId) {
    const own = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${preferId} AND owner_user_id = ${userId}`);
    if (own) return own;
  }
  return db.first<NationRow>(sql`SELECT * FROM nations WHERE owner_user_id = ${userId} AND status <> 'dissolved' ORDER BY id LIMIT 1`);
}

export async function assertNationAccess(user: { userId: number; role: string; nationIds: number[] }, db: Db, nationId: number) {
  const ok = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM nations WHERE id = ${nationId} AND owner_user_id = ${user.userId}`,
  );
  if (!ok || Number(ok.c) === 0) throw ApiError.forbidden('این کشور متعلق به شما نیست.');
}

export interface InventoryRowFull extends InventoryRow {
  id: number;
  code: string;
  nameFa: string;
  unitFa: string;
  price: number | null;
  categoryLabelFa: string;
  emoji: string;
  description: string;
  is_for_sale: number;
  is_active: number;
  purchase_limit_per_cycle: number | null;
  maintenance_per_unit: number | null;
  updated_at: number;
}

export async function loadInventory(db: Db, nationId: number): Promise<InventoryRowFull[]> {
  const rows = await db.all<InventoryRowFull & { templateId: number; categoryKey: string }>(
    sql`SELECT i.id AS id, t.id AS templateId, t.code AS code, t.name_fa AS nameFa, t.unit_fa AS unitFa,
               t.price AS price, t.attack_points AS attackPoints, t.defense_points AS defensePoints,
               t.description AS description, t.is_for_sale AS is_for_sale, t.is_active AS is_active,
               t.purchase_limit_per_cycle AS purchase_limit_per_cycle, t.maintenance_per_unit AS maintenance_per_unit,
               c.key AS categoryKey, c.label_fa AS categoryLabelFa, c.emoji AS emoji,
               i.quantity AS quantity, i.updated_at AS updated_at
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
         WHERE i.nation_id = ${nationId} AND t.is_active = 1
         ORDER BY c.sort_order, t.name_fa`,
  );
  return rows as InventoryRowFull[];
}

export async function loadCategoryWeights(db: Db): Promise<Record<string, number>> {
  const rows = await db.all<{ key: string; power_weight: number }>(sql`SELECT key, power_weight FROM equipment_categories`);
  return Object.fromEntries(rows.map((r) => [r.key, Number(r.power_weight)]));
}

export async function loadEconomyRow(db: Db, nationId: number) {
  return db.first<EconomyRow>(
    sql`SELECT nation_id, factory_income, mine_income, starter_factory_count, starter_mine_count,
               upkeep_base, gross_income, maintenance_cost, tax_cost, net_income,
               total_income, total_spent, total_tax, war_loss_total,
               starter_factory_template_income, starter_mine_template_income,
               starter_flat_factories, starter_flat_mines
          FROM nation_economy WHERE nation_id = ${nationId}`,
  );
}

export async function loadSettingsForNation(db: Db, nationId: number) {
  return db.first<{ income_cycle_seconds: number | null; tax_rate_override: number | null; defense_mode: string; fortification_level: number }>(
    sql`SELECT income_cycle_seconds, tax_rate_override, defense_mode, fortification_level FROM nation_settings WHERE nation_id = ${nationId}`,
  );
}

export const POLICE_UPKEEP_PER_DAY = 150;

/** nation_state_ext is created lazily with defaults; safe to call from every read path */
export async function ensureNationExt(db: Db, nationId: number) {
  await db.run(
    sql`INSERT OR IGNORE INTO nation_state_ext (nation_id) VALUES (${nationId})`,
  );
  return db.first<{
    nation_id: number;
    police: number;
    border_level: number;
    infra_level: number;
    education_level: number;
    housing_level: number;
    hospital_level: number;
    fuel_level: number;
    ammo_level: number;
    equipment_health: number;
    satisfaction: number;
    stability: number;
    last_disaster_at: number | null;
    last_disaster_type: string | null;
    population_lost_total: number;
    population_bonus: number;
    admin_population_delta: number;
    population_revision: number;
    population_legacy_losses: number;
    population_admin_losses: number;
  }>(
    sql`SELECT nation_id, police, border_level, infra_level, education_level, housing_level, hospital_level,
               fuel_level, ammo_level, equipment_health, satisfaction, stability, last_disaster_at, last_disaster_type,
               population_lost_total, population_bonus, admin_population_delta, population_revision, population_legacy_losses, population_admin_losses
          FROM nation_state_ext WHERE nation_id = ${nationId}`,
  ).catch(async (err) => {
    // During a forward upgrade a 0032 database still contains growth and
    // casualties. Never silently zero those columns just because 0035 is absent.
    if (!String(err).includes('no such column')) throw err;
    return db.first<{
      nation_id: number; police: number; border_level: number; infra_level: number;
      education_level: number; housing_level: number; hospital_level: number; fuel_level: number;
      ammo_level: number; equipment_health: number; satisfaction: number; stability: number;
      last_disaster_at: number | null; last_disaster_type: string | null;
      population_lost_total: number; population_bonus: number; admin_population_delta: number;
      population_revision: number; population_legacy_losses: number; population_admin_losses: number;
    }>(sql`SELECT nation_id, police, border_level, infra_level, education_level, housing_level, hospital_level,
      fuel_level, ammo_level, equipment_health, satisfaction, stability, last_disaster_at, last_disaster_type,
      population_lost_total, population_bonus, 0 AS admin_population_delta, 0 AS population_revision,
      MAX(0,population_lost_total) AS population_legacy_losses, 0 AS population_admin_losses
      FROM nation_state_ext WHERE nation_id = ${nationId}`);
  });
}

/**
 * درآمد خریدهای فعال، بدون دوباره‌شماری بستهٔ اولیه. سهم اولیه به تفکیک
 * قالب ذخیره شده است؛ غیرفعال‌شدن یا تغییر قیمت یک قالب نباید درآمد قالب
 * دیگر را از بین ببرد. ارتقای کارخانه همچنان به واحدهای اولیه پاداش می‌دهد.
 */
export async function templateIncomeSums(db: Db, nationId: number) {
  const factories = await db.first<{ tpl: number | null; flat: number | null; starter_active: number | null }>(
    sql`SELECT COALESCE(SUM(MIN(i.quantity, COALESCE(s.quantity, 0))), 0) AS starter_active,
               COALESCE(SUM(t.income_per_cycle *
                 (MAX(0, i.quantity - COALESCE(s.quantity, 0)) + i.quantity * (MAX(1, COALESCE(l.level, 1)) - 1))), 0) AS tpl,
               COALESCE(SUM(CASE WHEN t.income_per_cycle IS NULL THEN MAX(0, i.quantity - COALESCE(s.quantity, 0)) ELSE 0 END), 0) AS flat
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
          LEFT JOIN nation_factory_levels l ON l.nation_id = i.nation_id AND l.template_id = t.id
          LEFT JOIN nation_starter_industries s ON s.nation_id = i.nation_id AND s.template_id = i.template_id
         WHERE i.nation_id = ${nationId} AND c.key = 'factories' AND t.is_active = 1`,
  );
  const mines = await db.first<{ tpl: number | null; flat: number | null; starter_active: number | null }>(
    sql`SELECT COALESCE(SUM(MIN(i.quantity, COALESCE(s.quantity, 0))), 0) AS starter_active,
               COALESCE(SUM(t.income_per_cycle * MAX(0, i.quantity - COALESCE(s.quantity, 0))), 0) AS tpl,
               COALESCE(SUM(CASE WHEN t.income_per_cycle IS NULL THEN MAX(0, i.quantity - COALESCE(s.quantity, 0)) ELSE 0 END), 0) AS flat
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
          LEFT JOIN nation_starter_industries s ON s.nation_id = i.nation_id AND s.template_id = i.template_id
         WHERE i.nation_id = ${nationId} AND c.key = 'mines' AND t.is_active = 1`,
  );
  return {
    activeStarterFactories: Number(factories?.starter_active ?? 0),
    activeStarterMines: Number(mines?.starter_active ?? 0),
    templateFactoryIncome: Number(factories?.tpl ?? 0),
    templateMineIncome: Number(mines?.tpl ?? 0),
    nullIncomeFactories: Number(factories?.flat ?? 0),
    nullIncomeMines: Number(mines?.flat ?? 0),
  };
}

// For the requested 25 industries every owned, active unit earns its listed
// amount, including units received in a starter pack. Legacy starter base is
// retained only for non-catalogued industries, preventing double counting.
const FULL_INCOME_INDUSTRIES = new Set([
  'iron_mine','gold_mine','oil_field','copper_mine','coal_mine','uranium_mine','silver_mine','diamond_mine','lithium_mine','bauxite_mine',
  'steel_plant','car_factory','weapons_factory','aircraft_plant','shipyard_factory','food_factory','military_factory','textile_factory',
  'pharma_factory','cement_factory','electronics_factory','petrochemical_factory','glass_factory','rubber_factory','machinery_factory',
]);
async function historicalTemplateIncomeSums(db:Db,nationId:number,asOf:number) {
  const rows=await db.all<{code:string;category:string;quantity:number;income:number|null;starter:number;level:number}>(sql`
    SELECT t.code,c.key AS category,i.quantity,th.income,COALESCE(sh.quantity,0) AS starter,COALESCE(lh.level,1) AS level
    FROM industry_income_inventory_history i JOIN equipment_templates t ON t.id=i.template_id JOIN equipment_categories c ON c.id=t.category_id
    JOIN industry_income_template_history th ON th.id=(SELECT x.id FROM industry_income_template_history x
      WHERE x.template_id=i.template_id AND x.effective_at<=${asOf} ORDER BY x.effective_at DESC,x.id DESC LIMIT 1)
    LEFT JOIN industry_income_level_history lh ON lh.id=(SELECT x.id FROM industry_income_level_history x
      WHERE x.nation_id=i.nation_id AND x.template_id=i.template_id AND x.effective_at<=${asOf} ORDER BY x.effective_at DESC,x.id DESC LIMIT 1)
    LEFT JOIN industry_income_starter_history sh ON sh.id=(SELECT x.id FROM industry_income_starter_history x
      WHERE x.nation_id=i.nation_id AND x.template_id=i.template_id AND x.effective_at<=${asOf} ORDER BY x.effective_at DESC,x.id DESC LIMIT 1)
    WHERE i.nation_id=${nationId} AND i.effective_at<=${asOf} AND i.quantity>0 AND th.active=1 AND c.key IN ('factories','mines')
      AND i.id=(SELECT x.id FROM industry_income_inventory_history x WHERE x.nation_id=i.nation_id AND x.template_id=i.template_id
        AND x.effective_at<=${asOf} ORDER BY x.effective_at DESC,x.id DESC LIMIT 1)`);
  const sums={activeStarterFactories:0,activeStarterMines:0,templateFactoryIncome:0,templateMineIncome:0,nullIncomeFactories:0,nullIncomeMines:0};
  for(const r of rows) {
    const quantity=Math.max(0,Number(r.quantity)); const starter=Math.min(quantity,Math.max(0,Number(r.starter)));
    const level=Math.max(1,Number(r.level)); const exact=FULL_INCOME_INDUSTRIES.has(r.code);
    const income=r.income===null ? null : Math.max(0,Number(r.income));
    if(r.category==='factories') {
      if(!exact) sums.activeStarterFactories+=starter;
      if(income!==null) sums.templateFactoryIncome+=income*(exact ? quantity*level : Math.max(0,quantity-starter)+quantity*(level-1));
      else if(!exact) sums.nullIncomeFactories+=Math.max(0,quantity-starter);
    } else {
      if(!exact) sums.activeStarterMines+=starter;
      if(income!==null) sums.templateMineIncome+=income*(exact ? quantity : Math.max(0,quantity-starter));
      else if(!exact) sums.nullIncomeMines+=Math.max(0,quantity-starter);
    }
  }
  return sums;
}

/** Inventory category -> quantity (skips soldiers? no: includes everything). */
export function categoryQuantities(rows: { categoryKey: string; quantity: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.categoryKey] = (out[r.categoryKey] ?? 0) + Math.max(0, r.quantity);
  return out;
}

export async function perUnitMaintenance(db: Db, nationId: number, rules: SettingsBundle['economy']): Promise<number> {
  const row = await db.first<{ total: number | null }>(
    sql`SELECT COALESCE(SUM(COALESCE(t.maintenance_per_unit, 0) * i.quantity), 0) AS total
          FROM nation_inventory i JOIN equipment_templates t ON t.id = i.template_id
         WHERE i.nation_id = ${nationId}`,
  );
  const byCategory = await db.all<{ category_key: string; qty: number }>(
    sql`SELECT c.key AS category_key, SUM(i.quantity) AS qty
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
         WHERE i.nation_id = ${nationId} GROUP BY c.key`,
  );
  let extra = 0;
  for (const b of byCategory) extra += (rules.maintenancePerUnit[b.category_key] ?? 0) * Number(b.qty);
  return Math.round(Number(row?.total ?? 0) + extra);
}

export interface NationComputed {
  income: ReturnType<typeof computeCycleIncome>;
  power: ReturnType<typeof computePower>;
  economicScore: number;
  factoryCount: number;
  mineCount: number;
}

export async function computeNation(db: Db, nation: NationRow, settings: SettingsBundle, opts: { forceZeroMaintenance?: boolean; projectAsOf?: number } = {}): Promise<NationComputed> {
  const inventory = await loadInventory(db, nation.id);
  const weights = await loadCategoryWeights(db);
  const economyRow = await loadEconomyRow(db, nation.id);
  const nationSettings = await loadSettingsForNation(db, nation.id);
  const factoryCount = inventory.filter((i) => i.categoryKey === 'factories').reduce((s, i) => s + i.quantity, 0);
  const mineCount = inventory.filter((i) => i.categoryKey === 'mines').reduce((s, i) => s + i.quantity, 0);
  const perUnit = opts.forceZeroMaintenance ? 0 : await perUnitMaintenance(db, nation.id, settings.economy);
  // A paid cycle covers [start, end): changes recorded during its end second
  // take effect in the next cycle. Live views remain inclusive of the current
  // second. D1 stores these histories at one-second resolution.
  const incomeAsOf=opts.projectAsOf === undefined ? nowSeconds() : opts.projectAsOf - 1;
  const policy=await db.first<{activated_at:number}>(sql`SELECT activated_at FROM industry_income_policy WHERE id=1`)
    .catch((err) => { if (String(err).includes('no such table') && String(err).includes('industry_income_policy')) return null; throw err; });
  const tplIncome=policy && incomeAsOf>=Number(policy.activated_at)
    ? await historicalTemplateIncomeSums(db,nation.id,incomeAsOf)
    : await templateIncomeSums(db,nation.id);
  const ext = await ensureNationExt(db, nation.id);
  // Missing tables are tolerated only while reading an older schema. Other
  // database errors must abort settlement rather than silently pay zero or
  // ignore structural damage.
  const missingTable = (err: unknown, name: string) =>
    String(err).includes('no such table') && String(err).includes(name);
  let incomeFactor = 1;
  try {
    const damageRows = await db.all<{ category: string; damage_percent: number }>(
      sql`SELECT category, damage_percent FROM nation_damage_sites WHERE nation_id = ${nation.id}`,
    );
    incomeFactor = incomeFactorFromDamage(damageRows);
  } catch (err) {
    if (!missingTable(err, 'nation_damage_sites')) throw err;
  }

  // New history stores completed building levels. An older database can still
  // be read during upgrade using its existing level-one building records.
  const asOf = incomeAsOf;
  let built: { building_key: string; level: number }[];
  try {
    built = await db.all<{ building_key: string; level: number }>(
      sql`SELECT h.building_key,h.level FROM nation_building_level_history h WHERE h.nation_id=${nation.id} AND h.effective_at<=${asOf}
        AND h.id=(SELECT h2.id FROM nation_building_level_history h2 WHERE h2.nation_id=h.nation_id AND h2.building_key=h.building_key
          AND h2.effective_at<=${asOf} ORDER BY h2.effective_at DESC,h2.id DESC LIMIT 1)`,
    );
  } catch (err) {
    if (!missingTable(err, 'nation_building_level_history')) throw err;
    built = await db.all<{ building_key: string; level: number }>(sql`SELECT building_key,COALESCE(level,1) AS level
      FROM nation_buildings WHERE nation_id=${nation.id} AND built_at<=${asOf}`);
  }
  const incomeByKey = new Map(ECONOMIC_PROJECTS.map((p) => [p.key, p.dailyIncome] as const));
  let projectDailyIncome = 0;
  for (const row of built) projectDailyIncome += (incomeByKey.get(String(row.building_key)) ?? 0) * Math.max(0, Number(row.level));
  const cityRow = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM nation_cities WHERE nation_id = ${nation.id} AND status = 'active' AND built_at <= ${asOf}`,
  ).catch((err) => { if (missingTable(err, 'nation_cities')) return null; throw err; });
  projectDailyIncome += Number(cityRow?.c ?? 0) * CITY_DAILY_INCOME;
  const media = await db.first<{ income: number }>(sql`SELECT COALESCE(SUM(daily_income), 0) AS income FROM media_projects
    WHERE nation_id = ${nation.id} AND status = 'active' AND activated_at <= ${asOf}`)
    .catch((err) => { if (missingTable(err, 'media_projects')) return null; throw err; });
  projectDailyIncome += Number(media?.income ?? 0);

  const snap: EconomySnapshot = {
    factoryIncome: Number(economyRow?.factory_income ?? 0),
    mineIncome: Number(economyRow?.mine_income ?? 0),
    starterFactoryCount: Number(economyRow?.starter_factory_count ?? 0),
    starterMineCount: Number(economyRow?.starter_mine_count ?? 0),
    activeStarterFactories: tplIncome.activeStarterFactories,
    activeStarterMines: tplIncome.activeStarterMines,
    factoryCount,
    mineCount,
    upkeepBase: Number(economyRow?.upkeep_base ?? 0),
    perUnitMaintenance: perUnit,
    taxRateOverride: nationSettings?.tax_rate_override ?? null,
    cycleSecondsOverride: nationSettings?.income_cycle_seconds ?? null,
    templateFactoryIncome: tplIncome.templateFactoryIncome,
    templateMineIncome: tplIncome.templateMineIncome,
    nullIncomeFactories: tplIncome.nullIncomeFactories,
    nullIncomeMines: tplIncome.nullIncomeMines,
    policeUpkeep: Math.max(0, Number(ext?.police ?? 0) * POLICE_UPKEEP_PER_DAY),
    starterFlatFactories: 0, // nullIncomeFactories already excludes the starter units
    starterFlatMines: 0, // nullIncomeMines already excludes the starter units
    incomeFactor,
    projectDailyIncome,
  };
  const income = computeCycleIncome(snap, settings.economy);
  const power = computePower(inventory, weights, {
    manpowerFactor: settings.battle.manpowerFactor,
    fortificationLevel: nationSettings?.fortification_level ?? 0,
  });
  const economicScore = computeEconomicScore({
    treasury: nation.treasury,
    grossIncome: income.grossIncome,
    netIncome: income.netIncome,
    factories: factoryCount,
    mines: mineCount,
  });
  return { income, power, economicScore, factoryCount, mineCount };
}

/** persist cached stats for one nation (never trust the client with them) */
export async function refreshNationStats(db: Db, nation: NationRow, settings: SettingsBundle): Promise<NationComputed> {
  const computed = await computeNation(db, nation, settings);
  await db.batch([
    sql`UPDATE nations SET military_power = ${computed.power.militaryPower}, economic_score = ${computed.economicScore},
               equipment_count = ${computed.power.equipmentCount}, troops_count = ${computed.power.troopsCount},
               updated_at = ${nowSeconds()}
           WHERE id = ${nation.id}`,
    sql`UPDATE nation_economy SET gross_income = ${computed.income.grossIncome}, tax_cost = ${computed.income.taxCost},
               maintenance_cost = ${computed.income.maintenanceCost}, net_income = ${computed.income.netIncome},
               updated_at = ${nowSeconds()}
           WHERE nation_id = ${nation.id}`,
  ]);
  // هر تغییر امتیاز → رتبه‌های جهانی فوراً به‌روز می‌شوند (نیازی به انتظار کران نیست)
  try {
    await recomputeRankings(db, settings);
  } catch (err) {
    console.error('[ranking] بازمحاسبهٔ خودکار رتبه‌ها ناموفق بود (با کران بعدی اصلاح می‌شود):', err instanceof Error ? err.message : err);
  }
  return computed;
}

/**
 * global ranking pass — «رتبهٔ جهانی» همیشه بر اساس امتیاز قدرت نظامی است:
 * مرتب‌سازی قطعی (قدرت ↓، پیروزی ↓، تجهیزات ↓، id ↑)؛ رتبه ۱ = بالاترین قدرت نظامی.
 * total_score هم برابر همین قدرت نظامی ذخیره می‌شود تا همهٔ نمایش‌ها یکسان باشند.
 * one CASE statement per chunk, cheap on D1
 */
export async function recomputeRankings(db: Db, settings: SettingsBundle, chunkSize = 80): Promise<number> {
  void settings; // رتبه‌بندی اکنون وزنی نیست — صرفاً قدرت نظامی
  const rows = await db.all<{
    id: number;
    military_power: number;
    wins_count: number;
    equipment_count: number;
  }>(
    sql`SELECT n.id, n.military_power, n.wins_count, n.equipment_count
          FROM nations n
         WHERE n.status <> 'dissolved'`,
  );
  const ranked = [...rows].sort((a, b) =>
    Number(b.military_power) - Number(a.military_power)
    || Number(b.wins_count) - Number(a.wins_count)
    || Number(b.equipment_count) - Number(a.equipment_count)
    || a.id - b.id,
  );

  const stmts = [];
  for (let i = 0; i < ranked.length; i += chunkSize) {
    const chunk = ranked.slice(i, i + chunkSize);
    const whenRank = chunk.map((r, j) => `WHEN ${Number(r.id)} THEN ${i + j + 1}`).join(' ');
    const whenScore = chunk.map((r) => `WHEN ${Number(r.id)} THEN ${Number(r.military_power).toFixed(2)}`).join(' ');
    const ids = chunk.map((r) => Number(r.id));
    stmts.push({
      sql: `UPDATE nations SET world_rank = CASE id ${whenRank} ELSE world_rank END,
                                   total_score = CASE id ${whenScore} ELSE total_score END
              WHERE id IN (${ids.map(() => '?').join(', ')})`,
      bindings: ids,
    });
  }
  if (stmts.length) await db.batch(stmts);
  return ranked.length;
}

export function mapNationSummary(
  n: NationRow,
  extra: { incomePerCycle: number; allies: number; enemies: number } = { incomePerCycle: 0, allies: 0, enemies: 0 },
): NationSummary {
  return {
    id: n.id,
    name: n.name,
    flag: n.flag,
    leaderName: n.leader_name,
    status: n.status,
    treasury: Number(n.treasury),
    incomePerCycle: Math.round(extra.incomePerCycle),
    militaryPower: Number(n.military_power),
    economicScore: Number(n.economic_score),
    totalScore: Number(n.total_score),
    worldRank: Number(n.world_rank),
    alliesCount: extra.allies || Number(n.allies_count),
    enemiesCount: extra.enemies || Number(n.enemies_count),
    warsCount: Number(n.wars_count),
    winsCount: Number(n.wins_count),
    lossesCount: Number(n.losses_count),
    equipmentCount: Number(n.equipment_count),
    troopsCount: Number(n.troops_count),
    createdAt: toIso(n.created_at) ?? '',
  };
}

export async function relationCounts(db: Db, nationId: number) {
  const rows = await db.all<{ status: string; c: number }>(
    sql`SELECT status, COUNT(*) AS c FROM diplomatic_relations WHERE nation_id = ${nationId} GROUP BY status`,
  );
  const map: Record<string, number> = {};
  for (const r of rows) map[r.status] = Number(r.c);
  return {
    allies: (map.ally ?? 0) + (map.friend ?? 0),
    enemies: map.enemy ?? 0,
    neutral: map.neutral ?? 0,
    negotiating: map.negotiating ?? 0,
    peace: map.peace_treaty ?? 0,
  };
}

export const relationLabel = (status: string) => RELATION_LABELS_FA[status as keyof typeof RELATION_LABELS_FA] ?? status;
export const txLabel = (type: string) => TRANSACTION_TYPE_LABELS_FA[type as TransactionType] ?? type;
export const warLabel = (status: string) => WAR_STATUS_LABELS_FA[status as keyof typeof WAR_STATUS_LABELS_FA] ?? status;
