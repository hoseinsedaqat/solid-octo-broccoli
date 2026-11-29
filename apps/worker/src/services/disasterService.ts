import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ApiError } from '../core/errors';
import type { NationRow } from '../db/queries';
import { ensureNationExt } from '../db/queries';
import { mulberry32 } from '../game-engine/battle';
import { publishToChannel } from './channelService';
import { populationState } from './populationService';
import { audit } from './auditService';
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

interface DisasterResult {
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
  industryLost: number;
  populationLost: number;
  incomeCut: number;
  satisfactionCut: number;
}

async function resourceStocks(db: Db, nationId: number) {
  const rows = await db.all<{ resource_key: string; stock: number }>(
    sql`SELECT resource_key, stock FROM nation_resources WHERE nation_id = ${nationId} AND resource_key IN ('oil','iron','gold')`,
  );
  return new Map(rows.map((r) => [r.resource_key, Number(r.stock)]));
}

export async function applyDisaster(
  db: Db,
  env: Env,
  nation: NationRow,
  opts: { type: string; severityPercent: number; isManual?: boolean; createdByUserId?: number | null; seed?: number },
): Promise<DisasterResult> {
  const def = DISASTER_BY_TYPE.get(opts.type);
  if (!def) throw ApiError.validation('نوع بلایا نامعتبر است.');
  const severity = Math.min(100, Math.max(1, Number(opts.severityPercent) || 10));
  const s = severity / 100;
  const seed = opts.seed ?? ((Date.now() >>> 0) ^ (nation.id * 2654435761)) >>> 0;
  const rng = mulberry32(seed);
  const jitter = () => 0.75 + rng() * 0.5; // 0.75 .. 1.25

  const ext = await ensureNationExt(db, nation.id);
  const stocks = await resourceStocks(db, nation.id);
  const pop = await populationState(db, nation);

  const cashLost = Math.min(nation.treasury, Math.round(nation.treasury * Math.min(0.35, 0.02 + 0.26 * s) * jitter()));
  const stockLoss = (key: 'oil' | 'iron' | 'gold') =>
    Math.min(stocks.get(key) ?? 0, Math.round((stocks.get(key) ?? 0) * Math.min(0.45, 0.05 + 0.34 * s) * jitter() * 10) / 10);
  const oilLost = stockLoss('oil');
  const ironLost = stockLoss('iron');
  const goldLost = stockLoss('gold');
  const industryLost = Math.min(0.6, 0.05 + 0.3 * s * jitter()); // کسری از ظرفیت صنعتی/کارخانه‌ها
  const populationLost = Math.round(pop.total * (0.004 + 0.045 * s) * jitter());
  const incomeCut = Math.min(0.5, 0.05 + 0.25 * s * jitter()); // کسری از درآمد این دوره
  const satisfactionCut = Math.round(6 + severity * 0.32);
  const stabilityCut = Math.round(4 + severity * 0.22);

  const at = nowSeconds();
  const label = severityLabel(severity);

  const sets = [sql`UPDATE nations SET treasury = MAX(0, treasury - ${cashLost}), updated_at = ${at} WHERE id = ${nation.id}`];
  if (oilLost > 0) sets.push(sql`UPDATE nation_resources SET stock = MAX(0, stock - ${oilLost}), updated_at = ${at} WHERE nation_id = ${nation.id} AND resource_key = 'oil'`);
  if (ironLost > 0) sets.push(sql`UPDATE nation_resources SET stock = MAX(0, stock - ${ironLost}), updated_at = ${at} WHERE nation_id = ${nation.id} AND resource_key = 'iron'`);
  if (goldLost > 0) sets.push(sql`UPDATE nation_resources SET stock = MAX(0, stock - ${goldLost}), updated_at = ${at} WHERE nation_id = ${nation.id} AND resource_key = 'gold'`);
  sets.push(
    sql`INSERT INTO nation_economy (nation_id, war_loss_total, updated_at)
         VALUES (${nation.id}, ${cashLost}, ${at})
         ON CONFLICT (nation_id) DO UPDATE SET war_loss_total = war_loss_total + ${cashLost}, updated_at = ${at}`,
  );
  sets.push(
    sql`UPDATE nation_state_ext
           SET satisfaction = MAX(5, satisfaction - ${satisfactionCut}),
               stability = MAX(5, stability - ${stabilityCut}),
               last_disaster_at = ${at},
               last_disaster_type = ${def.type},
               updated_at = ${at}
         WHERE nation_id = ${nation.id}`,
  );
  await db.batch(sets);

  const row = await db.first<{ id: number }>(
    sql`INSERT INTO disasters (nation_id, type, name_fa, emoji, severity_percent, severity_label,
                                cash_lost, oil_lost, iron_lost, gold_lost, industry_lost, population_lost,
                                income_cut, is_manual, created_by_user_id, created_at)
         VALUES (${nation.id}, ${def.type}, ${def.nameFa}, ${def.emoji}, ${severity}, ${label},
                 ${cashLost}, ${oilLost}, ${ironLost}, ${goldLost}, ${Math.round(industryLost * 1000) / 10}, ${populationLost},
                 ${Math.round(incomeCut * 1000) / 10}, ${opts.isManual ? 1 : 0}, ${opts.createdByUserId ?? null}, ${at})
         RETURNING id`,
  );
  const id = Number(row?.id ?? 0);

  await audit(db, {
    actor: opts.createdByUserId != null ? { userId: opts.createdByUserId, telegramId: 0 } : null,
    action: opts.isManual ? 'disaster.manual' : 'disaster.auto',
    targetType: 'nation',
    targetId: nation.id,
    after: { type: def.type, severity, cashLost, oilLost, ironLost, goldLost, industryLost, populationLost },
    reason: def.nameFa,
  });

  const text = formatDisasterChannel(def, severity, label, nation, { cashLost, oilLost, ironLost, goldLost, industryLost, populationLost, incomeCut });
  await publishToChannel(db, env, { kind: 'event', title: `${def.emoji} بلای طبیعی!`, body: text, nationId: nation.id });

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
    industryLost: Math.round(industryLost * 1000) / 10,
    populationLost,
    incomeCut: Math.round(incomeCut * 1000) / 10,
    satisfactionCut,
  };
}

export function formatDisasterChannel(
  def: DisasterTypeDef,
  severity: number,
  label: string,
  nation: { name: string; flag: string },
  dmg: { cashLost: number; oilLost: number; ironLost: number; goldLost: number; industryLost: number; populationLost: number; incomeCut: number },
): string {
  const pct = Math.round(severity);
  return [
    `${def.emoji} ${def.nameFa} با شدت <b>${pct}٪</b> (${severityEmoji(severity)} ${label}) کشور ${nation.flag} ${nation.name} را درنوردید.`,
    '',
    'بخش‌هایی از زیرساخت اقتصادی این کشور در این حادثه آسیب دید.',
    '',
    '💥 جزئیات خسارت:',
    `💵 پول نقد ازدست‌رفته: <b>${dmg.cashLost.toLocaleString('en-US')} سکه</b>`,
    `🛢 نفت ازدست‌رفته: <b>${Math.round(dmg.oilLost).toLocaleString('en-US')} بشکه</b>`,
    `🔨 آهن ازدست‌رفته: <b>${Math.round(dmg.ironLost).toLocaleString('en-US')} تن</b>`,
    `🥇 طلا ازدست‌رفته: <b>${Math.round(dmg.goldLost).toLocaleString('en-US')} کیلوگرم</b>`,
    `🏭 تخریب زیرساخت صنعتی: <b>${Math.round(dmg.industryLost)}٪</b>`,
    `👥 تلفات انسانی: <b>${dmg.populationLost.toLocaleString('en-US')} نفر</b>`,
    `📉 کاهش درآمد این دوره: <b>${Math.round(dmg.incomeCut)}٪</b>`,
  ].join('\n');
}

/** فقط همان ۱۲ بلای طبیعی خودکار؛ دو مورد گردوخاک/ال‌نینو برای پنل ادمین باقی می‌مانند */
const AUTO_DISASTER_TYPES = DISASTER_TYPES.filter((d) => d.type !== 'dust' && d.type !== 'elnino');
const COOLDOWN_SECONDS = 6 * 3600;

/** job خودکار: با احتمال مشخص، برای یک کشور واجد شرایط بلای طبیعی تصادفی رخ می‌دهد */
export async function autoDisasterJob(db: Db, env: Env, now = nowSeconds(), chance = 0.22): Promise<{ processed: number; detail?: string }> {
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
  const severity = Math.round((0.1 + rng() * 0.9) * 100);
  const result = await applyDisaster(db, env, nation, { type: type.type, severityPercent: severity, seed: Math.floor(rng() * 1e9) });
  return { processed: 1, detail: `${type.type}:${severity}->${nation.id}` };
}
