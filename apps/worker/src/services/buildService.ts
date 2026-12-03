import { BUILDINGS, BUILDING_MAX_LEVEL, BUILDING_UPGRADE_COST_FACTOR, MAX_CONCURRENT_PROJECTS, ECONOMIC_PROJECTS, type BuildingKey, type EconomicProjectDef } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso, humanDuration } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import { publishToChannel } from './channelService';
import { escapeHtml } from '../bot/telegram';
import { citySummary } from './cityService';
import { deliverConstructionNotice } from './constructionNoticeService';
import type { Env } from '../types';

export interface BuildingView {
  key: string;
  emoji: string;
  nameFa: string;
  descFa: string;
  cost: number;
  built: boolean;
  builtAt: string | null;
  level: number;
  /** هزینه و زمان لازم برای عملیات بعدی (ساخت اگر ساخته نشده، ارتقا اگر ساخته شده) */
  nextAction: 'build' | 'upgrade' | 'max';
  nextCost: number;
  nextDurationSeconds: number;
  upgradeCost: number;
  grant: { kind: string; quantity: number; templateCode?: string };
  capacityNow: number | null;
  capacityAfter: number | null;
  /** پروژۀ باز برای همین ساختمان (اگر در حال ساخت/ارتقاست) */
  activeProjectId: string | null;
  /** درآمد روزانه (فقط پروژه‌های درآمدزا؛ null برای سازه‌های عادی) */
  dailyIncome: number | null;
}

export interface BuildProjectView {
  id: string;
  buildingKey: string;
  emoji: string;
  nameFa: string;
  kind: 'build' | 'upgrade';
  targetLevel: number;
  cost: number;
  startedAt: string;
  completesAt: string;
  progressPercent: number;
  remainingSeconds: number;
  remainingFa: string;
  descFa: string;
}

/** سرعت‌گیر پروژه‌های ساخت برای محیط توسعه/تست — BUILD_SPEED=0 پروژه را آنی تکمیل می‌کند (پیش‌فرض ۱×) */
export function buildSpeed(env: { BUILD_SPEED?: string | undefined; APP_ENV?: string | undefined } | null | undefined): number {
  if (env?.APP_ENV === 'production') return 1;
  const raw = Number(env?.BUILD_SPEED ?? '1');
  if (!Number.isFinite(raw) || raw < 0) return 1;
  return Math.min(raw, 100);
}

const BUILDING_BY_KEY = new Map(BUILDINGS.map((b) => [b.key, b] as const));
const ECONOMIC_BY_KEY = new Map(ECONOMIC_PROJECTS.map((b) => [b.key, b] as const));
type AnyBuildDef = (typeof BUILDINGS)[number] | EconomicProjectDef;
const lookupDef = (key: string): AnyBuildDef | undefined => BUILDING_BY_KEY.get(key as BuildingKey) ?? ECONOMIC_BY_KEY.get(key);
/** برای ربات/مینی‌اپ: تعریف سازه/پروژه را بر اساس کلید برمی‌گرداند (یا undefined) */
export const lookupBuildDef = lookupDef;
const isEconomicDef = (d: AnyBuildDef): d is EconomicProjectDef => 'dailyIncome' in d;

/** اعلام «پروژهٔ جدید تکمیل شد!» در کانال رسمی — فقط پس از ثبت موفق پروژه در دیتابیس */
async function announceProjectCompletion(
  db: Db,
  nationId: number,
  building: { nameFa: string; emoji: string },
  project: { building_key: string; kind: 'build' | 'upgrade'; level: number; cost: number },
  categoryFa: string,
  at: number,
  env?: Partial<Env>,
): Promise<void> {
  try {
    const nation = await db.first<{ id: number; name: string; flag: string }>(
      sql`SELECT id, name, flag FROM nations WHERE id = ${nationId}`,
    );
    if (!nation) return;
    const def = lookupDef(project.building_key);
    let effectLine = '';
    if (def && isEconomicDef(def)) {
      effectLine = `درآمد روزانهٔ سطح ${project.level}: <b>+${(def.dailyIncome * project.level).toLocaleString('en-US')}$</b> (از این پس به درآمد ملی افزوده می‌شود)`;
    } else if (def && def.grant.kind === 'fortification') {
      effectLine = `اثر پروژه: <b>+${def.grant.quantity}</b> سطح استحکامات`;
    } else if (def && def.grant.kind === 'units') {
      const t = await db.first<{ name_fa: string }>(
        sql`SELECT name_fa FROM equipment_templates WHERE code = ${def.grant.templateCode ?? ''}`,
      );
      effectLine = `اثر پروژه: <b>+${Number(def.grant.quantity).toLocaleString('en-US')}</b> ${escapeHtml(t?.name_fa ?? def.grant.templateCode ?? 'واحد')} به انبار اضافه شد`;
    }
    const projectTitle = project.kind === 'build' ? building.nameFa : `ارتقای ${building.nameFa} به سطح ${project.level}`;
    const body = [
      `کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> پروژه‌ی «${escapeHtml(projectTitle)}» (${categoryFa}) را با موفقیت به بهره‌برداری رساند.`,
      '',
      `${project.kind === 'build' ? 'هزینه ساخت' : 'هزینه پروژه'}: ${Number(project.cost).toLocaleString('en-US')}$`,
      ...(effectLine ? [effectLine] : []),
      '',
      'اقتصاد این کشور در حال رونق‌گیری است!',
    ].join('\n');
    const postEnv = (env ?? {}) as Env;
    await publishToChannel(db, postEnv, { kind: 'news', title: 'پروژه‌ی جدید تکمیل شد!', body, nationId: nation.id });
  } catch (err) {
    // کانال هرگز نباید عملیات بازی را خراب کند
    console.error('[build] اعلام پروژه در کانال ناموفق بود:', err instanceof Error ? err.message : err);
  }
}


/** پادگان ظرفیت نیرو را بالا می‌برد؛ پایهٔ ظرفیت ۲ است و هر سطح +۱ */
function barracksCapacity(level: number) {
  return 2 + level;
}

function upgradeCost(baseCost: number, currentLevel: number): number {
  return Math.max(1, Math.ceil(baseCost * BUILDING_UPGRADE_COST_FACTOR * currentLevel));
}

function projectHash(nationId: number, key: string, kind: string, level: number): string {
  return `build:${nationId}:${key}:${kind}:${level}`;
}

/** پروژه‌های سررسیده را می‌بندد و اثرشان را اعمال می‌کند؛ هر مسیر خواندن/نوشتن ساخت‌وساز از اینجا رد می‌شود */
export async function sweepBuildProjects(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>): Promise<number> {
  const due = await db.all<{ id: string; building_key: string; kind: 'build' | 'upgrade'; level: number; cost: number; completes_at: number }>(
    sql`SELECT id, building_key, kind, level, cost, completes_at FROM nation_build_projects
      WHERE nation_id = ${nationId} AND completes_at <= ${now} ORDER BY completes_at, id`,
  );
  let completed = 0;
  for (const project of due) {
    const building = lookupDef(project.building_key);
    if (!building) { console.error('[build] unknown project retained for review:', project.id); continue; }
    // Do not consume a paid project if its grant cannot be applied. Leaving
    // it pending makes the fault visible/recoverable instead of silently
    // completing a construction without the promised equipment.
    let grantTemplateId: number | null = null;
    if (!isEconomicDef(building) && building.grant.kind === 'units') {
      const template = await db.first<{ id: number }>(sql`SELECT id FROM equipment_templates WHERE code = ${building.grant.templateCode}`);
      if (!template?.id) { console.error('[build] missing equipment template; project retained:', project.id); continue; }
      grantTemplateId = Number(template.id);
    }
    const eventId = `build:${project.id}`; const attempt = uuid();
    const title = project.kind === 'build' ? '🏗️ سازه ساخته شد' : '⏫ ارتقای سازه کامل شد';
    const body = project.kind === 'build' ? `${building.emoji} ${building.nameFa} تکمیل شد (سطح ${project.level}).`
      : `${building.emoji} ${building.nameFa} به سطح ${project.level} ارتقا یافت.`;
    const statements = [
      sql`INSERT OR IGNORE INTO construction_notices (event_id, nation_id, user_id, telegram_id, title, body, attempt_key, completed_at, created_at, status, next_attempt_at)
        SELECT ${eventId}, p.nation_id, n.owner_user_id, u.telegram_user_id, ${title}, ${body}, ${attempt}, p.completes_at, ${now},
          CASE WHEN u.telegram_user_id IS NULL THEN 'none' ELSE 'pending' END, ${now}
        FROM nation_build_projects p JOIN nations n ON n.id = p.nation_id LEFT JOIN users u ON u.id = n.owner_user_id
        WHERE p.id = ${project.id} AND p.nation_id = ${nationId} AND p.completes_at <= ${now} RETURNING event_id`,
      sql`INSERT INTO nation_buildings (nation_id, building_key, built_at, level)
        SELECT p.nation_id, p.building_key, p.completes_at, p.level FROM nation_build_projects p
        WHERE p.id = ${project.id} AND EXISTS (SELECT 1 FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt})
        ON CONFLICT (nation_id, building_key) DO UPDATE SET level = excluded.level`,
    ];
    // Sweeps can run late. Record the scheduled completion time as well as the
    // trigger's processing time, so overdue income never sees future upgrades.
    statements.push(sql`INSERT INTO nation_building_level_history(nation_id,building_key,level,effective_at)
      SELECT p.nation_id,p.building_key,p.level,p.completes_at FROM nation_build_projects p
      WHERE p.id=${project.id} AND EXISTS (SELECT 1 FROM construction_notices WHERE event_id=${eventId} AND attempt_key=${attempt})`);
    if (!isEconomicDef(building) && building.grant.kind === 'units') {
      statements.push(sql`INSERT INTO nation_inventory (nation_id, template_id, quantity, created_at, updated_at)
        SELECT ${nationId}, ${grantTemplateId}, ${building.grant.quantity}, ${now}, ${now}
        WHERE EXISTS (SELECT 1 FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt})
        ON CONFLICT (nation_id, template_id) DO UPDATE SET quantity = nation_inventory.quantity + excluded.quantity, updated_at = excluded.updated_at`);
    } else if (!isEconomicDef(building) && building.grant.kind === 'fortification') {
      statements.push(sql`UPDATE nation_settings SET fortification_level = MIN(20, COALESCE(fortification_level, 0) + ${building.grant.quantity}), updated_at = ${now}
        WHERE nation_id = ${nationId} AND EXISTS (SELECT 1 FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt})`);
    }
    statements.push(
      sql`DELETE FROM nation_build_projects WHERE id = ${project.id} AND EXISTS (SELECT 1 FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt})`,
      sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, data, is_read, created_at)
        SELECT nation_id, user_id, 'build', title, body, json_object('constructionEvent', event_id), 0, ${now}
        FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt}`,
      sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, reason, created_at)
        SELECT ${project.kind === 'build' ? 'build.complete' : 'build.upgrade_complete'}, 'nation', nation_id,
          json_object('building', ${building.key}, 'level', ${project.level}, 'cost', ${project.cost}, 'eventId', event_id), ${body}, ${now}
        FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt}`,
    );
    const result = await db.batch(statements);
    if (!result[0]?.results?.length) continue;
    completed++;
    if (env?.BOT_TOKEN) {
      try { await deliverConstructionNotice(db, env, eventId, now); }
      catch (err) { console.error('[build] private notice queued:', err instanceof Error ? err.message : err); }
    }
    await announceProjectCompletion(db, nationId, building, project, building.categoryFa, now, env);
  }
  return completed;
}

async function activeProjects(db: Db, nationId: number) {
  return db.all<{
    id: string;
    building_key: string;
    kind: 'build' | 'upgrade';
    level: number;
    cost: number;
    started_at: number;
    completes_at: number;
  }>(
    sql`SELECT id, building_key, kind, level, cost, started_at, completes_at
          FROM nation_build_projects WHERE nation_id = ${nationId} ORDER BY completes_at ASC`,
  );
}

export async function buildState(db: Db, nation: NationRow, now = nowSeconds(), env?: Partial<Env>) {
  await sweepBuildProjects(db, nation.id, now, env);
  const [rows, projects] = await Promise.all([
    db.all<{ building_key: string; built_at: number; level: number }>(
      sql`SELECT building_key, built_at, COALESCE(level, 1) AS level FROM nation_buildings WHERE nation_id = ${nation.id}`,
    ),
    activeProjects(db, nation.id),
  ]);
  const built = new Map(rows.map((r) => [String(r.building_key), { builtAt: Number(r.built_at), level: Number(r.level) || 1 }]));
  const projectByKey = new Map(projects.map((p) => [p.building_key, p]));

  const economicViews: BuildingView[] = ECONOMIC_PROJECTS.map((p) => {
    const row = built.get(p.key);
    const proj = projectByKey.get(p.key);
    const level = row?.level ?? 0;
    const isBuilt = Boolean(row);
    const atMax = isBuilt && level >= BUILDING_MAX_LEVEL;
    const nextAction: BuildingView['nextAction'] = !isBuilt ? 'build' : atMax ? 'max' : 'upgrade';
    const nextCost = !isBuilt ? p.cost : atMax ? 0 : upgradeCost(p.cost, level);
    return {
      key:p.key, emoji:p.emoji, nameFa:p.nameFa, descFa:p.descFa, cost:p.cost,
      built:isBuilt, builtAt:row ? toIso(row.builtAt) : null, level, nextAction,
      nextCost, nextDurationSeconds:p.durationSeconds, upgradeCost:isBuilt && !atMax ? nextCost : 0,
      grant:{ kind:'income', quantity:p.dailyIncome * Math.max(1,level) },
      capacityNow:null, capacityAfter:null, activeProjectId:proj?.id ?? null,
      dailyIncome:p.dailyIncome * Math.max(1,level),
    };
  });

  const buildings: BuildingView[] = BUILDINGS.map((b) => {
    const row = built.get(b.key);
    const level = row?.level ?? 0;
    const isBuilt = Boolean(row);
    const atMax = isBuilt && level >= BUILDING_MAX_LEVEL;
    const nextAction: BuildingView['nextAction'] = !isBuilt ? 'build' : atMax ? 'max' : 'upgrade';
    const nextCost = !isBuilt ? b.cost : atMax ? 0 : upgradeCost(b.cost, level);
    const nextDurationSeconds = b.durationSeconds;
    const proj = projectByKey.get(b.key);
    return {
      key: b.key,
      emoji: b.emoji,
      nameFa: b.nameFa,
      descFa: b.descFa,
      cost: b.cost,
      built: isBuilt,
      builtAt: row ? toIso(row.builtAt) : null,
      level,
      nextAction,
      nextCost,
      nextDurationSeconds: Math.round(nextDurationSeconds),
      upgradeCost: isBuilt && !atMax ? upgradeCost(b.cost, level) : 0,
      grant: b.grant.kind === 'units'
        ? { kind: 'units', quantity: b.grant.quantity, templateCode: b.grant.templateCode }
        : { kind: 'fortification', quantity: b.grant.quantity },
      capacityNow: b.key === 'barracks' ? barracksCapacity(level) : null,
      capacityAfter: b.key === 'barracks' ? barracksCapacity(level + 1) : null,
      activeProjectId: proj?.id ?? null,
      dailyIncome: null,
    };
  });
  buildings.push(...economicViews);

  const projectViews: BuildProjectView[] = projects.map((p) => {
    const b = lookupDef(p.building_key);
    const total = Math.max(1, p.completes_at - p.started_at);
    const progress = Math.min(100, Math.max(0, Math.floor(((now - p.started_at) / total) * 100)));
    const remaining = Math.max(0, p.completes_at - now);
    return {
      id: p.id,
      buildingKey: p.building_key,
      emoji: b?.emoji ?? '🏗️',
      nameFa: b?.nameFa ?? p.building_key,
      kind: p.kind,
      targetLevel: Number(p.level),
      cost: Number(p.cost),
      startedAt: toIso(p.started_at)!,
      completesAt: toIso(p.completes_at)!,
      progressPercent: progress,
      remainingSeconds: remaining,
      remainingFa: humanDuration(remaining),
      descFa: b?.descFa ?? '',
    };
  });

  let cities: Awaited<ReturnType<typeof citySummary>> | null = null;
  try {
    cities = await citySummary(db, nation.id, now, env);
  } catch (err) {
    console.error('[build] خوانش شهرها ناموفق بود (مایگریشن 0020؟):', err instanceof Error ? err.message : err);
  }

  return {
    treasury: nation.treasury,
    buildings,
    builtCount: buildings.filter((b) => b.built).length,
    totalCount: buildings.length,
    projects: projectViews,
    maxConcurrent: MAX_CONCURRENT_PROJECTS,
    activeProjectCount: projectViews.length,
    maxLevel: BUILDING_MAX_LEVEL,
    cities,
  };
}

export interface ConstructResult {
  building: { key: string; nameFa: string; emoji: string };
  kind: 'build' | 'upgrade';
  level: number;
  cost: number;
  treasury: number;
  projectId: string;
  completesAt: string;
  durationSeconds: number;
  /** true وقتی BUILD_SPEED=0 یا زمان‌بندی صفر — پروژه در همان درخواست تکمیل شد */
  completed: boolean;
}

/**
 * یک پروژهٔ ساخت/ارتقا باز می‌کند. پرداخت به‌صورت اتمیک با ثبت پروژه انجام می‌شود
 * و اثر (اعطای تجهیزات / استحکامات / سطح) هنگام تکمیل پروژه اعمال می‌گردد.
 */
export async function construct(
  db: Db,
  nation: NationRow,
  key: string,
  now = nowSeconds(),
  speed = 1,
  env?: Partial<Env>,
  confirmation?: { userId:number; token:string; expectedLevel:number; expectedCost:number },
): Promise<ConstructResult> {
  const building = lookupDef(key);
  if (!building) throw ApiError.validation('سازهٔ انتخاب‌شده معتبر نیست.');
  await sweepBuildProjects(db, nation.id, now, env);

  const existing = await db.first<{ level: number }>(
    sql`SELECT COALESCE(level, 1) AS level FROM nation_buildings WHERE nation_id = ${nation.id} AND building_key = ${building.key}`,
  );
  const active = await db.all<{ id: string }>(
    sql`SELECT id FROM nation_build_projects WHERE nation_id = ${nation.id}`,
  );
  const kind: 'build' | 'upgrade' = existing ? 'upgrade' : 'build';
  const currentLevel = Number(existing?.level ?? 0);
  if (kind === 'upgrade' && currentLevel >= BUILDING_MAX_LEVEL) {
    throw ApiError.conflict('این سازه به حداکثر سطح ممکن رسیده است.');
  }
  const sameBuildingActive = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM nation_build_projects WHERE nation_id = ${nation.id} AND building_key = ${building.key}`,
  );
  if (Number(sameBuildingActive?.c ?? 0) > 0) {
    throw ApiError.conflict('برای این سازه همین حالا پروژه‌ای در حال انجام است.');
  }
  if (active.length >= MAX_CONCURRENT_PROJECTS) {
    throw ApiError.conflict(`حداکثر ${MAX_CONCURRENT_PROJECTS} پروژهٔ هم‌زمان می‌توانید داشته باشید؛ صبر کنید تا یکی تکمیل شود.`);
  }

  const targetLevel = kind === 'build' ? 1 : currentLevel + 1;
  const cost = kind === 'build' ? building.cost : upgradeCost(building.cost, currentLevel);
  if (confirmation && (!/^[a-z0-9]{16}$/.test(confirmation.token) || confirmation.userId !== nation.owner_user_id
      || confirmation.expectedLevel !== currentLevel || confirmation.expectedCost !== cost)) {
    throw ApiError.conflict('سطح یا پیش‌نمایش تغییر کرده است؛ دوباره بررسی کنید.');
  }
  const durationSeconds = Math.max(0, Math.round(building.durationSeconds * speed));
  const projectId = uuid();
  const completesAt = now + durationSeconds;

  const txKey = projectHash(nation.id, building.key, kind, targetLevel);
  // The capacity, building level, ownership and live treasury are checked as
  // part of the claim. A concurrent request cannot spend a stale snapshot or
  // start a fourth project, even for a different building.
  const statements = [
    sql`INSERT INTO nation_build_projects (id, nation_id, building_key, kind, level, cost, started_at, completes_at)
      SELECT ${projectId}, n.id, ${building.key}, ${kind}, ${targetLevel}, ${cost}, ${now}, ${completesAt}
      FROM nations n WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id}
        AND n.status NOT IN ('dissolved','banned','frozen') AND n.treasury >= ${cost}
        AND (SELECT COUNT(*) FROM nation_build_projects p WHERE p.nation_id = n.id) < ${MAX_CONCURRENT_PROJECTS}
        AND NOT EXISTS (SELECT 1 FROM nation_build_projects p WHERE p.nation_id = n.id AND p.building_key = ${building.key})
        AND COALESCE((SELECT COALESCE(b.level,1) FROM nation_buildings b WHERE b.nation_id = n.id AND b.building_key = ${building.key}), 0) = ${currentLevel}
        AND (${confirmation ? 1 : 0}=0 OR EXISTS(SELECT 1 FROM bot_flow_states f WHERE f.user_id=${confirmation?.userId ?? 0}
          AND f.nation_id=n.id AND f.state='build:confirm' AND (f.expires_at IS NULL OR f.expires_at>${now}) AND json_valid(f.data)
          AND json_extract(f.data,'$.token')=${confirmation?.token ?? ''} AND json_extract(f.data,'$.key')=${building.key}
          AND json_extract(f.data,'$.level')=${currentLevel} AND json_extract(f.data,'$.cost')=${cost}))
      RETURNING id`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
                                  idempotency_key, reference_type, reference_id, reason, meta, created_at)
      SELECT ${uuid()}, n.id, 'purchase', ${-cost}, n.treasury, n.treasury - ${cost}, 'coin',
        ${txKey}, 'building', NULL,
        ${kind === 'build' ? `🏗️ ساخت‌وساز: ${building.nameFa}` : `⏫ ارتقای سازه: ${building.nameFa} → سطح ${targetLevel}`},
        ${JSON.stringify({ buildingKey: building.key, kind, targetLevel, durationSeconds })}, ${now}
      FROM nations n JOIN nation_build_projects p ON p.nation_id = n.id WHERE p.id = ${projectId}`,
    sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
      WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_build_projects WHERE id = ${projectId})`,
    sql`UPDATE nation_economy SET total_spent = total_spent + ${cost}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_build_projects WHERE id = ${projectId})`,
  ];
  if (confirmation) statements.push(sql`DELETE FROM bot_flow_states WHERE user_id=${confirmation.userId} AND nation_id=${nation.id}
    AND state='build:confirm' AND json_valid(data) AND json_extract(data,'$.token')=${confirmation.token}
    AND EXISTS(SELECT 1 FROM nation_build_projects WHERE id=${projectId})`);
  if (durationSeconds > 0) {
    const title = kind === 'build' ? '🏗️ پروژه ساخت آغاز شد' : '⏫ ارتقای سازه آغاز شد';
    const body = `${building.emoji} ${building.nameFa} — آماده‌سازی ${humanDuration(durationSeconds)} دیگر. هزینه ${cost.toLocaleString('en-US')}$ از خزانه کسر شد.`;
    statements.push(
      sql`INSERT INTO audit_logs (action,target_type,target_id,before_json,after_json,reason,created_at)
        SELECT 'build.project_started','nation',n.id,json_object('treasury',t.balance_before),
          json_object('treasury',t.balance_after,'building',${building.key},'kind',${kind},'targetLevel',${targetLevel},'durationSeconds',${durationSeconds}),
          ${kind === 'build' ? `شروع ساخت ${building.nameFa}` : `شروع ارتقای ${building.nameFa}`},${now}
        FROM nations n JOIN nation_build_projects p ON p.nation_id=n.id JOIN transactions t ON t.idempotency_key=${txKey} WHERE p.id=${projectId}`,
      sql`INSERT INTO notifications (nation_id,user_id,kind,title,body,data,is_read,created_at)
        SELECT n.id,n.owner_user_id,'build',${title},${body},NULL,0,${now}
        FROM nations n JOIN nation_build_projects p ON p.nation_id=n.id WHERE p.id=${projectId}`,
    );
  }
  const result = await db.batch(statements);
  if (!result[0]?.results?.length) {
    const current = await db.first<{treasury: number}>(sql`SELECT treasury FROM nations WHERE id=${nation.id}`);
    if (current && Number(current.treasury) < cost) throw ApiError.validation('موجودی ناکافی است.');
    throw ApiError.conflict('ظرفیت، سطح سازه یا وضعیت کشور تغییر کرده است؛ دوباره بررسی کنید.');
  }

  // In test/dev speed=0, completion uses the same claim/settlement path.
  if (durationSeconds === 0) await sweepBuildProjects(db, nation.id, now, env);

  const after = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  return {
    building: { key: building.key, nameFa: building.nameFa, emoji: building.emoji },
    kind,
    level: targetLevel,
    cost,
    treasury: Number(after?.treasury ?? nation.treasury - cost),
    projectId,
    completesAt: toIso(completesAt)!,
    durationSeconds,
    completed: durationSeconds === 0,
  };
}
