import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ApiError } from '../core/errors';
import type { NationRow } from '../db/queries';
import { mulberry32 } from '../game-engine/battle';
import { publishToChannel } from './channelService';
import { planPopulationLoss, populationSnapshot } from './populationService';
import { uuid } from '../core/ids';
import type { Env } from '../types';

export interface DisasterTypeDef {
  type: string;
  nameFa: string;
  emoji: string;
}

/** همهٔ بلایا/حوادث، خودکار یا انتخاب ادمین */
export const DISASTER_TYPES: DisasterTypeDef[] = [
  { type: 'volcano', nameFa: 'فوران آتشفشان', emoji: '🌋' },
  { type: 'tsunami', nameFa: 'سونامی', emoji: '🌊' },
  { type: 'storm', nameFa: 'طوفان شدید', emoji: '🌪️' },
  { type: 'earthquake', nameFa: 'زلزله', emoji: '🌍' },
  { type: 'pandemic', nameFa: 'بیماری همه‌گیر', emoji: '🦠' },
  { type: 'drought', nameFa: 'خشکسالی', emoji: '🌵' },
  { type: 'flood', nameFa: 'سیل گسترده', emoji: '🌧️' },
  { type: 'wildfire', nameFa: 'آتش‌سوزی جنگلی', emoji: '🔥' },
  { type: 'coldwave', nameFa: 'سرمای شدید', emoji: '❄️' },
  { type: 'locust', nameFa: 'هجوم آفت‌های کشاورزی', emoji: '🦗' },
  { type: 'desertification', nameFa: 'بیابان‌زایی', emoji: '🏜️' },
  { type: 'meteor', nameFa: 'برخورد شهاب‌سنگ', emoji: '☄️' },
  { type: 'dust', nameFa: 'گردوخاک', emoji: '🌫️' },
  { type: 'elnino', nameFa: 'ال‌نینو', emoji: '🌡️' },
];

export const DISASTER_BY_TYPE = new Map(DISASTER_TYPES.map((d) => [d.type, d]));

export function severityLabel(percent: number): string {
  const s = Number(percent);
  if (s <= 20) return 'آسان';
  if (s <= 40) return 'متوسط';
  if (s <= 60) return 'شدید';
  if (s <= 80) return 'فاجعه‌بار';
  return 'بحرانی';
}

export function severityEmoji(percent: number): string {
  const s = Number(percent);
  if (s <= 20) return '🟢';
  if (s <= 40) return '🟡';
  if (s <= 60) return '🟠';
  if (s <= 80) return '🔴';
  return '☠️';
}

/**
 * پروندهٔ هر نوع بلا: ضریب خسارت هر بعد (جمعیت/پول/منابع/زیرساخت/درآمد).
 * عدد نهایی هر بعد = clamp(severity × ضریب × ضریب_وضعیت, ۰, ۷) — «هرگز بالاتر از ۷٪».
 */
const DISASTER_PROFILES: Record<string, { population: number; cash: number; resources: number; infrastructure: number; income: number }> = {
  volcano:          { population: 0.9, cash: 0.8, resources: 0.8, infrastructure: 1.2, income: 0.8 },
  tsunami:          { population: 1.0, cash: 1.0, resources: 0.9, infrastructure: 0.9, income: 0.9 },
  storm:            { population: 0.4, cash: 0.8, resources: 0.7, infrastructure: 0.8, income: 0.7 },
  earthquake:       { population: 0.8, cash: 0.9, resources: 0.6, infrastructure: 1.2, income: 0.9 },
  pandemic:         { population: 1.2, cash: 0.4, resources: 0.2, infrastructure: 0.3, income: 0.8 },
  drought:          { population: 0.3, cash: 0.5, resources: 1.1, infrastructure: 0.3, income: 0.8 },
  flood:            { population: 0.7, cash: 0.7, resources: 0.8, infrastructure: 0.8, income: 0.8 },
  wildfire:         { population: 0.3, cash: 0.5, resources: 0.8, infrastructure: 0.7, income: 0.4 },
  coldwave:         { population: 0.4, cash: 0.5, resources: 0.7, infrastructure: 0.4, income: 0.6 },
  locust:           { population: 0.1, cash: 0.3, resources: 0.6, infrastructure: 0.2, income: 0.9 },
  desertification:  { population: 0.1, cash: 0.2, resources: 0.9, infrastructure: 0.3, income: 0.6 },
  meteor:           { population: 0.9, cash: 1.0, resources: 0.7, infrastructure: 1.2, income: 0.7 },
  dust:             { population: 0.1, cash: 0.1, resources: 0.3, infrastructure: 0.2, income: 0.2 },
  elnino:           { population: 0.2, cash: 0.4, resources: 0.9, infrastructure: 0.3, income: 0.7 },
};
const DEFAULT_PROFILE = { population: 0.5, cash: 0.6, resources: 0.6, infrastructure: 0.6, income: 0.6 };

/** پیمان بلای طبیعی: شدت همیشه بین ۴ و ۷ درصد (یک رقم اعشار) */
export const DISASTER_MIN_SEVERITY = 4;
export const DISASTER_MAX_SEVERITY = 7;
export const clampDisasterSeverity = (v: number): number =>
  Math.min(DISASTER_MAX_SEVERITY, Math.max(DISASTER_MIN_SEVERITY, Number.isFinite(v) ? v : DISASTER_MIN_SEVERITY));

const clampPct = (v: number) => Math.min(DISASTER_MAX_SEVERITY, Math.max(0, v));
const clamp01 = (v: number) => Math.min(1.25, Math.max(0.75, v));

export interface DisasterResult {
  id: number;
  nationId: number;
  type: string;
  nameFa: string;
  emoji: string;
  severityPercent: number;
  severityLabel: string;
  cashLost: number;
  oilLost: number;
  ironLost: number;
  goldLost: number;
  gasLost: number;
  uraniumLost: number;
  diamondLost: number;
  industryLost: number;
  populationLost: number;
  incomeCut: number;
  satisfactionCut: number;
  equipmentLost: { templateId: number; nameFa: string; quantity: number }[];
}

export async function applyDisaster(
  db: Db,
  env: Env,
  nation: NationRow,
  opts: { type: string; severityPercent: number; isManual?: boolean; createdByUserId?: number | null; seed?: number; settings?: import('../core/settings').SettingsBundle },
): Promise<DisasterResult> {
  const def = DISASTER_BY_TYPE.get(opts.type);
  if (!def) throw ApiError.validation('نوع بلایا نامعتبر است.');
  const severity = clampDisasterSeverity(Number(opts.severityPercent));
  const profile = DISASTER_PROFILES[def.type] ?? DEFAULT_PROFILE;
  void opts.seed; // نگه‌داشته‌شده برای سازگاری API — شدت تصادفی را فراخواننده (کران/ادمین) تعیین می‌کند

  // Re-read the live nation and take one revision-checked population snapshot.
  const current = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id=${nation.id}`);
  if (!current || !['active', 'at_war'].includes(current.status)) throw ApiError.conflict('کشور فعال نیست.');
  nation = current;
  const pop = await populationSnapshot(db, nation);
  // وضعیت کشور: پایداری و رضایت بالاتر → خسارت کمتر؛ همه‌جا در بازهٔ ۴ تا ۷٪
  const stability = pop.stability;
  const satisfaction = pop.satisfaction;
  const stateFactor = clamp01(1 + (70 - (stability + satisfaction) / 2) / 150);
  const pct = (weight: number) => clampPct(severity * weight * stateFactor);

  const cashPct = pct(profile.cash);
  const resourcesPct = pct(profile.resources);
  const populationPct = pct(profile.population);
  const infrastructurePct = pct(profile.infrastructure);
  const incomePct = pct(profile.income);

  // خسارت از دارایی‌های واقعی — هیچ‌وقت بیش از ۷٪ هر دارایی و کل خسارت صفر نشده
  const cashLost = Math.floor(nation.treasury * (cashPct / 100));

  const resourceRows = await db.all<{ resource_key: string; stock: number }>(
    sql`SELECT resource_key, stock FROM nation_resources WHERE nation_id = ${nation.id}`,
  );
  const resourceLosses = new Map<string, number>();
  for (const row of resourceRows) {
    const lost = Math.floor(Number(row.stock) * (resourcesPct / 100) * 10) / 10;
    if (lost > 0) resourceLosses.set(String(row.resource_key), lost);
  }
  const oilLost = resourceLosses.get('oil') ?? 0;
  const ironLost = resourceLosses.get('iron') ?? 0;
  const goldLost = resourceLosses.get('gold') ?? 0;
  const gasLost = resourceLosses.get('gas') ?? 0;
  const uraniumLost = resourceLosses.get('uranium') ?? 0;
  const diamondLost = resourceLosses.get('diamond') ?? 0;

  // زیرساخت: کارخانه‌ها و معادن واقعی انبار — floor تضمین می‌کند خسارت هرگز از ۷٪ بیشتر نشود
  const factoryRows = await db.all<{ template_id: number; name_fa: string; quantity: number; category_key: string; level: number }>(
    sql`SELECT i.template_id, t.name_fa, i.quantity, c.key AS category_key, COALESCE(l.level,1) AS level
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
          LEFT JOIN nation_factory_levels l ON l.nation_id=i.nation_id AND l.template_id=i.template_id
         WHERE i.nation_id = ${nation.id} AND c.key IN ('factories','mines')`,
  );
  const equipmentLosses: { templateId: number; nameFa: string; quantity: number }[] = [];
  const equipmentUnitsLost: { templateId: number; units: number }[] = [];
  let removedFactoryLevels = 0, removedMines = 0;
  for (const row of factoryRows) {
    const units = Math.floor(Number(row.quantity) * (infrastructurePct / 100));
    if (units > 0) {
      equipmentLosses.push({ templateId: Number(row.template_id), nameFa: String(row.name_fa), quantity: units });
      equipmentUnitsLost.push({ templateId: Number(row.template_id), units });
      if (row.category_key === 'factories') removedFactoryLevels += units * Math.max(1, Number(row.level));
      else removedMines += units;
    }
  }
  const industryLost = infrastructurePct;

  // Explicit deaths are calculated from the live population and allocated
  // after the simultaneous loss of factories/mines. This prevents a capacity
  // cap or industry-dependent base from masking the reported human loss.
  const populationLoss = planPopulationLoss(pop, Math.floor(pop.state.total * populationPct / 100),
    { factoryLevels: removedFactoryLevels, mines: removedMines });
  const populationLost = populationLoss.amount;
  const incomeCut = incomePct;
  const satisfactionCut = Math.round(2 + severity * 0.9);
  const stabilityCut = Math.round(2 + severity * 0.7);
  const at = nowSeconds(), label = severityLabel(severity), key = uuid();
  const stockSnapshot = JSON.stringify(resourceRows.map((r) => ({ key: r.resource_key, stock: Number(r.stock) })));
  const after = JSON.stringify({ type: def.type, severity, cashLost, oilLost, ironLost, goldLost,
    industryLost, populationLost, equipmentLost: equipmentLosses });

  // The disaster row is the transition claim. Assets, casualty accounting,
  // reconstruction sites and audit all refer to its unique key and commit in
  // the same D1 batch. Any stale input rejects the entire operation.
  const sets = [sql`INSERT INTO disasters (nation_id,type,name_fa,emoji,severity_percent,severity_label,
      cash_lost,oil_lost,iron_lost,gold_lost,gas_lost,uranium_lost,diamond_lost,
      industry_lost,population_lost,income_cut,is_manual,created_by_user_id,created_at,
      resources_json,equipment_lost_json,operation_key)
    SELECT n.id,${def.type},${def.nameFa},${def.emoji},${severity},${label},${cashLost},${oilLost},${ironLost},${goldLost},
      ${gasLost},${uraniumLost},${diamondLost},${Math.round(industryLost * 10) / 10},${populationLost},
      ${Math.round(incomeCut * 10) / 10},${opts.isManual ? 1 : 0},${opts.createdByUserId ?? null},${at},
      ${JSON.stringify(Object.fromEntries(resourceLosses))},${JSON.stringify(equipmentLosses)},${key}
    FROM nations n JOIN nation_state_ext e ON e.nation_id=n.id
    WHERE n.id=${nation.id} AND n.owner_user_id=${nation.owner_user_id} AND n.status IN ('active','at_war')
      AND n.treasury=${nation.treasury} AND e.population_revision=${pop.revision}
      AND e.satisfaction=${satisfaction} AND e.stability=${stability}
      AND (${opts.isManual ? 1 : 0}=1 OR e.last_disaster_at IS NULL OR e.last_disaster_at<${at-6*3600})
      AND (SELECT COUNT(*) FROM nation_resources r WHERE r.nation_id=n.id)=json_array_length(${stockSnapshot})
      AND NOT EXISTS (SELECT 1 FROM json_each(${stockSnapshot}) j LEFT JOIN nation_resources r
        ON r.nation_id=n.id AND r.resource_key=json_extract(j.value,'$.key')
        WHERE r.resource_key IS NULL OR r.stock<>json_extract(j.value,'$.stock'))
    RETURNING id`];
  sets.push(sql`UPDATE nations SET treasury=treasury-${cashLost},updated_at=${at} WHERE id=${nation.id}
    AND EXISTS(SELECT 1 FROM disasters WHERE operation_key=${key})`);
  for (const [resource, lost] of resourceLosses) sets.push(sql`UPDATE nation_resources SET stock=stock-${lost},updated_at=${at}
    WHERE nation_id=${nation.id} AND resource_key=${resource} AND EXISTS(SELECT 1 FROM disasters WHERE operation_key=${key})`);
  for (const item of equipmentUnitsLost) sets.push(sql`UPDATE nation_inventory SET quantity=quantity-${item.units},updated_at=${at}
    WHERE nation_id=${nation.id} AND template_id=${item.templateId} AND EXISTS(SELECT 1 FROM disasters WHERE operation_key=${key})`);
  sets.push(sql`DELETE FROM nation_inventory WHERE nation_id=${nation.id} AND quantity<=0
    AND EXISTS(SELECT 1 FROM disasters WHERE operation_key=${key})`);
  sets.push(sql`UPDATE nation_state_ext SET satisfaction=MAX(5,satisfaction-${satisfactionCut}),
    stability=MAX(5,stability-${stabilityCut}),population_lost_total=population_lost_total+${populationLost},
    population_admin_losses=population_admin_losses+${populationLoss.adminLosses},last_disaster_at=${at},
    last_disaster_type=${def.type},updated_at=${at}
    WHERE nation_id=${nation.id} AND EXISTS(SELECT 1 FROM disasters WHERE operation_key=${key})`);
  const structural = [
    { category:'factories', percent:infrastructurePct*3 }, { category:'infrastructure', percent:infrastructurePct*2.2 },
    { category:'roads', percent:infrastructurePct*1.6 }, { category:'power_plants', percent:infrastructurePct*2 },
    { category:'hospitals', percent:infrastructurePct*1.5 }, { category:'cities', percent:infrastructurePct*2 },
    { category:'farmland', percent:infrastructurePct*1.5 },
  ];
  for (const site of structural) {
    const percent = Math.round(Math.min(100,Math.max(0,site.percent))*10)/10;
    if (percent <= 0) continue;
    sets.push(sql`INSERT INTO nation_damage_sites(nation_id,category,damage_percent,source,source_ref,damaged_at,updated_at)
      SELECT ${nation.id},${site.category},${percent},'disaster',CAST(id AS TEXT),${at},${at} FROM disasters WHERE operation_key=${key}
      ON CONFLICT(nation_id,category) DO UPDATE SET damage_percent=MIN(100,ROUND(nation_damage_sites.damage_percent+excluded.damage_percent,1)),
        source=excluded.source,source_ref=excluded.source_ref,updated_at=excluded.updated_at`);
  }
  sets.push(sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,reason,created_at)
    SELECT ${opts.createdByUserId ?? null},(SELECT telegram_user_id FROM users WHERE id=${opts.createdByUserId ?? null}),
      ${opts.isManual ? 'disaster.manual' : 'disaster.auto'},'nation',nation_id,${after},${def.nameFa},${at}
    FROM disasters WHERE operation_key=${key}`);
  const result = await db.batch(sets);
  const inserted = result[0]?.results?.[0] as { id:number } | undefined;
  if (!inserted) throw ApiError.conflict('جمعیت، دارایی یا وضعیت کشور هم‌زمان تغییر کرد؛ دوباره تلاش کنید.');
  const id = Number(inserted.id);

  if (opts.settings) {
    try {
      const fresh = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${nation.id}`);
      if (fresh) {
        const { refreshNationStats } = await import('../db/queries');
        await refreshNationStats(db, fresh, opts.settings);
      }
    } catch (err) {
      console.error('[disaster] refreshNationStats failed:', err instanceof Error ? err.message : err);
    }
  }

  const text = formatDisasterChannel(def, severity, label, nation, { cashLost, oilLost, ironLost, goldLost, gasLost, uraniumLost, diamondLost, industryLost, populationLost, incomeCut, equipmentLosses });
  // The damage is already committed. A later feed or network failure must not
  // be reported as a failed disaster, which could prompt a second application.
  try { await publishToChannel(db, env, { kind: 'event', title: `${def.emoji} بلای طبیعی!`, body: text, nationId: nation.id }); }
  catch (err) { console.error('[disaster] post-commit announcement failed:', err instanceof Error ? err.message : err); }

  return {
    id,
    nationId: nation.id,
    type: def.type,
    nameFa: def.nameFa,
    emoji: def.emoji,
    severityPercent: severity,
    severityLabel: label,
    cashLost,
    oilLost,
    ironLost,
    goldLost,
    gasLost,
    uraniumLost,
    diamondLost,
    industryLost: Math.round(industryLost * 10) / 10,
    populationLost,
    incomeCut: Math.round(incomeCut * 10) / 10,
    satisfactionCut,
    equipmentLost: equipmentLosses,
  };
}

export function formatDisasterChannel(
  def: DisasterTypeDef,
  severity: number,
  label: string,
  nation: { name: string; flag: string },
  dmg: { cashLost: number; oilLost: number; ironLost: number; goldLost: number; gasLost?: number; uraniumLost?: number; diamondLost?: number; industryLost: number; populationLost: number; incomeCut: number; equipmentLosses?: { nameFa: string; quantity: number }[] },
): string {
  const pct = Math.round(severity);
  return [
    `${def.emoji} ${def.nameFa} با شدت <b>${pct}٪</b> (${severityEmoji(severity)} ${label}) کشور ${nation.flag} ${nation.name} را درنوردید.`,
    '',
    'بخش‌هایی از زیرساخت اقتصادی این کشور در این حادثه آسیب دید.',
    '',
    '💥 جزئیات خسارت (از دارایی‌های واقعی کسر شد):',
    `💵 پول نقد ازدست‌رفته: <b>${dmg.cashLost.toLocaleString('en-US')}$</b>`,
    `🛢 نفت ازدست‌رفته: <b>${Math.round(dmg.oilLost).toLocaleString('en-US')} واحد</b>`,
    `🔨 آهن ازدست‌رفته: <b>${Math.round(dmg.ironLost).toLocaleString('en-US')} واحد</b>`,
    `🥇 طلا ازدست‌رفته: <b>${Math.round(dmg.goldLost).toLocaleString('en-US')} واحد</b>`,
    `⛽ گاز ازدست‌رفته: <b>${Math.round(dmg.gasLost ?? 0).toLocaleString('en-US')} واحد</b>`,
    `☢️ اورانیوم ازدست‌رفته: <b>${Math.round(dmg.uraniumLost ?? 0).toLocaleString('en-US')} واحد</b>`,
    `💎 الماس ازدست‌رفته: <b>${Math.round(dmg.diamondLost ?? 0).toLocaleString('en-US')} واحد</b>`,
    `🏭 تخریب زیرساخت صنعتی: <b>${Math.round(dmg.industryLost * 10) / 10}٪</b>`,
    ...(dmg.equipmentLosses && dmg.equipmentLosses.length
      ? dmg.equipmentLosses.slice(0, 4).map((e) => `   └ ${e.nameFa}: <b>${e.quantity.toLocaleString('en-US')} واحد</b> نابود شد`)
      : []),
    `👥 تلفات انسانی: <b>${dmg.populationLost.toLocaleString('en-US')} نفر</b>`,
    `📉 کاهش تقریبی درآمد این دوره: <b>${Math.round(dmg.incomeCut * 10) / 10}٪</b>`,
  ].join('\n');
}

/** فقط همان ۱۲ بلای طبیعی خودکار؛ دو مورد گردوخاک/ال‌نینو برای پنل ادمین باقی می‌مانند */
const AUTO_DISASTER_TYPES = DISASTER_TYPES.filter((d) => d.type !== 'dust' && d.type !== 'elnino');
const COOLDOWN_SECONDS = 6 * 3600;

/** job خودکار: با احتمال مشخص، برای یک کشور واجد شرایط بلای طبیعی تصادفی رخ می‌دهد */
export async function autoDisasterJob(db: Db, env: Env, now = nowSeconds(), chance = 0.22, settings?: import('../core/settings').SettingsBundle): Promise<{ processed: number; detail?: string }> {
  const roll = mulberry32(((now >>> 0) ^ 0x9e3779b9) >>> 0);
  if (roll() > chance) return { processed: 0, detail: 'no-disaster' };

  const eligible = await db.all<{ id: number }>(
    sql`SELECT n.id FROM nations n
          LEFT JOIN nation_state_ext e ON e.nation_id = n.id
         WHERE n.status = 'active'
           AND (e.last_disaster_at IS NULL OR e.last_disaster_at < ${now - COOLDOWN_SECONDS})
         ORDER BY RANDOM() LIMIT 1`,
  );
  const pick = eligible[0];
  if (!pick) return { processed: 0, detail: 'no-eligible-nation' };

  const nation = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${pick.id}`);
  if (!nation) return { processed: 0, detail: 'nation-missing' };

  const rng = mulberry32((((now >>> 0) + nation.id * 40503) ^ 0x51ab) >>> 0);
  const type = AUTO_DISASTER_TYPES[Math.floor(rng() * AUTO_DISASTER_TYPES.length)]!;
  const severity = Math.round((DISASTER_MIN_SEVERITY + rng() * (DISASTER_MAX_SEVERITY - DISASTER_MIN_SEVERITY)) * 10) / 10;
  const result = await applyDisaster(db, env, nation, { type: type.type, severityPercent: severity, seed: Math.floor(rng() * 1e9), settings });
  return { processed: 1, detail: `${type.type}:${severity}->${nation.id}` };
}
