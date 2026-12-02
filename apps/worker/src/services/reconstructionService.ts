import {
  RECONSTRUCTION_DEFS,
  RECONSTRUCTION_CATEGORIES,
  reconstructionCost,
  reconstructionDurationSeconds,
  type ReconstructionCategory,
  type ReconstructionCategoryDef,
} from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso, humanDuration } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import { audit } from './auditService';
import { notify } from './notificationService';
import { publishToChannel } from './channelService';
import { buildSpeed } from './buildService';
import { incomeFactorFromDamage } from '../game-engine/economy';
import { escapeHtml } from '../bot/telegram';
import type { Env } from '../types';

const DEF_BY_KEY = new Map<ReconstructionCategory, ReconstructionCategoryDef>(RECONSTRUCTION_DEFS.map((d) => [d.key, d] as const));

export const RECONSTRUCTION_CATEGORY_KEYS: readonly string[] = RECONSTRUCTION_CATEGORIES;

const clampPct = (v: number) => Math.min(100, Math.max(0, Number(v) || 0));
const round1 = (v: number) => Math.round(v * 10) / 10;

export function getReconstructionDef(category: string): ReconstructionCategoryDef | undefined {
  return DEF_BY_KEY.get(category as ReconstructionCategory);
}

/** هزینه و مدت بازسازی یک درصد آسیب مشخص — منبع واحد برای ربات، API و تست‌ها */
export function repairQuote(def: ReconstructionCategoryDef, damagePercent: number, speedFactor = 1) {
  const pct = clampPct(damagePercent);
  return {
    cost: reconstructionCost(def.fullCost, pct),
    durationSeconds: reconstructionDurationSeconds(def.fullDurationSeconds, pct, speedFactor),
  };
}

/**
 * ثبت «خسارت ساختاری واقعی» روی کشور — فقط از مسیرهای جنگ و فاجعه صدا زده می‌شود.
 * درصد اضافه می‌شود و هرگز از ۱۰۰ بیشتر نمی‌شود. هیچ مسیر دیگری اجازهٔ ثبت خسارت ندارد.
 */
export async function applyStructuralDamage(
  db: Db,
  nationId: number,
  items: readonly { category: string; percent: number }[],
  source: 'war' | 'disaster',
  sourceRef: string | null,
  at = nowSeconds(),
): Promise<number> {
  const cleaned = items
    .map((i) => ({ category: String(i.category), percent: round1(clampPct(i.percent)) }))
    .filter((i) => RECONSTRUCTION_CATEGORY_KEYS.includes(i.category) && i.percent > 0);
  if (cleaned.length === 0) return 0;
  await db.batch(
    cleaned.map((item) =>
      sql`INSERT INTO nation_damage_sites (nation_id, category, damage_percent, source, source_ref, damaged_at, updated_at)
          VALUES (${nationId}, ${item.category}, ${item.percent}, ${source}, ${sourceRef}, ${at}, ${at})
          ON CONFLICT(nation_id, category) DO UPDATE SET
            damage_percent = MIN(100, ROUND(nation_damage_sites.damage_percent + excluded.damage_percent, 1)),
            source = excluded.source,
            source_ref = excluded.source_ref,
            updated_at = ${at}`,
    ),
  );
  return cleaned.length;
}

export interface RepairSiteView {
  category: ReconstructionCategory;
  emoji: string;
  nameFa: string;
  actionLabel: string;
  descFa: string;
  damaged: boolean;
  damagePercent: number;
  /** سهم این دسته از کل افت درآمد ملی (واحد: امتیاز درصد) */
  incomePenaltyPercent: number;
  fullCost: number;
  repairCost: number;
  repairDurationSeconds: number;
  repairDurationFa: string;
  activeProjectId: string | null;
  activeProject: {
    id: string;
    damagePercent: number;
    cost: number;
    startedAt: string;
    completesAt: string;
    progressPercent: number;
    remainingSeconds: number;
    remainingFa: string;
  } | null;
}

export interface ReconstructionState {
  treasury: number;
  incomeFactor: number;
  incomePenaltyPercent: number;
  damagedCount: number;
  activeProjectCount: number;
  sites: RepairSiteView[];
  projects: {
    id: string;
    category: ReconstructionCategory;
    emoji: string;
    nameFa: string;
    damagePercent: number;
    cost: number;
    progressPercent: number;
    remainingSeconds: number;
    remainingFa: string;
  }[];
}

async function activeRepairProjects(db: Db, nationId: number) {
  return db.all<{
    id: string;
    category: string;
    damage_percent: number;
    cost: number;
    started_at: number;
    completes_at: number;
  }>(
    sql`SELECT id, category, damage_percent, cost, started_at, completes_at
          FROM nation_repair_projects WHERE nation_id = ${nationId} AND status = 'in_progress'
          ORDER BY completes_at ASC`,
  );
}

/** پروژه‌های بازسازی سررسیده را تکمیل می‌کند — اثر: کسر درصد بازسازی‌شده از آسیب سایت */
export async function sweepRepairProjects(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>): Promise<number> {
  const due = await db.all<{
    id: string;
    category: string;
    damage_percent: number;
    cost: number;
  }>(
    sql`SELECT id, category, damage_percent, cost FROM nation_repair_projects
         WHERE nation_id = ${nationId} AND status = 'in_progress' AND completes_at <= ${now}
         ORDER BY completes_at ASC`,
  );
  let completed = 0;
  for (const project of due) {
    const def = getReconstructionDef(String(project.category));
    const nameFa = def?.nameFa ?? String(project.category);
    const emoji = def?.emoji ?? '🏗️';
    // Claim first; `changes()` ties the damage reduction to this very claim.
    // Two simultaneous sweeps must not both subtract the same repair.
    const result = await db.batch([
      sql`UPDATE nation_repair_projects SET status = 'completed'
          WHERE id = ${project.id} AND nation_id = ${nationId} AND status = 'in_progress'
            AND completes_at <= ${now} RETURNING id`,
      sql`UPDATE nation_damage_sites
             SET damage_percent = MAX(0, ROUND(damage_percent - ${project.damage_percent}, 1)), updated_at = ${now}
           WHERE nation_id = ${nationId} AND category = ${project.category} AND changes() = 1`,
    ]);
    if (!result[0]?.results?.length) continue;
    completed++;
    try {
      await audit(db, {
        actor: null,
        action: 'reconstruction.complete',
        targetType: 'nation',
        targetId: nationId,
        before: { category: project.category, damagePercent: project.damage_percent },
        after: { category: project.category, cost: project.cost },
        reason: `بازسازی ${nameFa}`,
      });
    } catch (err) {
      console.error('[reconstruction] ثبت حسابرسی تکمیل بازسازی ناموفق بود:', err instanceof Error ? err.message : err);
    }
    try {
      await notify(db, {
        nationId,
        kind: 'reconstruction',
        title: '🏗️ بازسازی تکمیل شد',
        body: `${emoji} ${nameFa} پس از تعمیر کامل به حالت عادی بازگشت؛ افت درآمد ناشی از این بخش برطرف شد.`,
        data: { category: project.category, cost: project.cost },
      });
    } catch (err) {
      console.error('[reconstruction] اعلان تکمیل بازسازی ناموفق بود:', err instanceof Error ? err.message : err);
    }
    try {
      const nation = await db.first<{ id: number; name: string; flag: string }>(
        sql`SELECT id, name, flag FROM nations WHERE id = ${nationId}`,
      );
      if (nation) {
        const postEnv = (env ?? {}) as Env;
        await publishToChannel(db, postEnv, {
          kind: 'news',
          title: 'بازسازی کشور',
          body: [
            `کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> بازسازی «${escapeHtml(nameFa)}» را با موفقیت به پایان رساند.`,
            '',
            `هزینهٔ تعمیر: ${Number(project.cost).toLocaleString('en-US')}$`,
          ].join('\n'),
          nationId: nation.id,
        });
      }
    } catch (err) {
      // کانال هرگز نباید عملیات بازی را خراب کند
      console.error('[reconstruction] اعلام تکمیل بازسازی در کانال ناموفق بود:', err instanceof Error ? err.message : err);
    }
  }
  return completed;
}

/** وضعیت کامل بخش بازسازی — قبل از هر خواندن، پروژه‌های سررسیده تکمیل می‌شوند */
export async function reconstructionState(db: Db, nation: NationRow, now = nowSeconds(), env?: Partial<Env>): Promise<ReconstructionState> {
  await sweepRepairProjects(db, nation.id, now, env);
  const speed = buildSpeed(env);
  const [siteRows, projectRows] = await Promise.all([
    db.all<{ category: string; damage_percent: number }>(
      sql`SELECT category, damage_percent FROM nation_damage_sites WHERE nation_id = ${nation.id}`,
    ),
    activeRepairProjects(db, nation.id),
  ]);
  const siteMap = new Map(siteRows.map((r) => [String(r.category), round1(clampPct(r.damage_percent))] as const));
  const projectMap = new Map(projectRows.map((p) => [String(p.category), p] as const));
  const incomeFactor = incomeFactorFromDamage(siteRows);

  const sites: RepairSiteView[] = RECONSTRUCTION_DEFS.map((def) => {
    const pct = siteMap.get(def.key) ?? 0;
    const quote = repairQuote(def, pct, speed);
    const proj = projectMap.get(def.key);
    const activeProject = proj
      ? {
          id: String(proj.id),
          damagePercent: round1(clampPct(proj.damage_percent)),
          cost: Number(proj.cost),
          startedAt: toIso(Number(proj.started_at)) ?? '',
          completesAt: toIso(Number(proj.completes_at)) ?? '',
          progressPercent:
            Number(proj.completes_at) > Number(proj.started_at)
              ? Math.min(100, Math.max(0, Math.round(((now - Number(proj.started_at)) * 100) / (Number(proj.completes_at) - Number(proj.started_at)))))
              : 100,
          remainingSeconds: Math.max(0, Number(proj.completes_at) - now),
          remainingFa: humanDuration(Math.max(0, Number(proj.completes_at) - now)),
        }
      : null;
    return {
      category: def.key,
      emoji: def.emoji,
      nameFa: def.nameFa,
      actionLabel: def.actionLabel,
      descFa: def.descFa,
      damaged: pct > 0,
      damagePercent: pct,
      incomePenaltyPercent: round1(def.incomeWeight * pct),
      fullCost: def.fullCost,
      repairCost: quote.cost,
      repairDurationSeconds: quote.durationSeconds,
      repairDurationFa: humanDuration(quote.durationSeconds),
      activeProjectId: proj ? String(proj.id) : null,
      activeProject,
    };
  });

  const projects = projectRows.map((p) => {
    const def = getReconstructionDef(String(p.category));
    const completesAt = Number(p.completes_at);
    const startedAt = Number(p.started_at);
    return {
      id: String(p.id),
      category: (def?.key ?? String(p.category)) as ReconstructionCategory,
      emoji: def?.emoji ?? '🏗️',
      nameFa: def?.nameFa ?? String(p.category),
      damagePercent: round1(clampPct(p.damage_percent)),
      cost: Number(p.cost),
      progressPercent: completesAt > startedAt ? Math.min(100, Math.max(0, Math.round(((now - startedAt) * 100) / (completesAt - startedAt)))) : 100,
      remainingSeconds: Math.max(0, completesAt - now),
      remainingFa: humanDuration(Math.max(0, completesAt - now)),
    };
  });

  return {
    treasury: Number(nation.treasury),
    incomeFactor: Math.round(incomeFactor * 10_000) / 10_000,
    incomePenaltyPercent: round1((1 - incomeFactor) * 100),
    damagedCount: sites.filter((s) => s.damaged).length,
    activeProjectCount: projects.length,
    sites,
    projects,
  };
}

export interface StartRepairResult {
  completed: boolean;
  projectId: string;
  category: ReconstructionCategory;
  nameFa: string;
  emoji: string;
  damagePercent: number;
  cost: number;
  durationSeconds: number;
  remainingFa: string;
  treasury: number;
}

/**
 * شروع بازسازی یک بخش آسیب‌دیده — فقط مالک کشور مجاز است (مسیرهای فراخوانی
 * nationِ متعلق به کاربر را بارگذاری می‌کنند) و فقط وقتی خسارت واقعی ثبت شده باشد.
 */
export async function startRepair(db: Db, nation: NationRow, category: string, now = nowSeconds(), env?: Partial<Env>): Promise<StartRepairResult> {
  const def = getReconstructionDef(String(category));
  if (!def) throw ApiError.validation('بخش بازسازی نامعتبر است.');

  await sweepRepairProjects(db, nation.id, now, env);

  const site = await db.first<{ damage_percent: number }>(
    sql`SELECT damage_percent FROM nation_damage_sites WHERE nation_id = ${nation.id} AND category = ${def.key}`,
  );
  const pct = clampPct(Number(site?.damage_percent ?? 0));
  if (pct <= 0) {
    throw ApiError.validation('این بخش آسیب واقعی ندارد؛ فقط بخش‌هایی که در جنگ یا فاجعه واقعاً آسیب دیده‌اند قابل بازسازی هستند.');
  }
  const active = await db.first<{ id: string }>(
    sql`SELECT id FROM nation_repair_projects WHERE nation_id = ${nation.id} AND category = ${def.key} AND status = 'in_progress'`,
  );
  if (active) throw ApiError.conflict('برای این بخش همین حالا پروژهٔ بازسازی در جریان است.');

  const speed = buildSpeed(env);
  const quote = repairQuote(def, pct, speed);
  if (Number(nation.treasury) < quote.cost) throw ApiError.validation('موجودی ناکافی است.');

  const projectId = uuid();
  const completesAt = now + quote.durationSeconds;
  const txKey = `reconstruction:${nation.id}:${projectId}`;
  // The project claim, live-balance ledger and debit are a single transaction.
  // Recheck damage and the absence of another project inside the claim, since
  // another request/sweep may have run after the preview was loaded.
  const result = await db.batch([
    sql`INSERT INTO nation_repair_projects (id, nation_id, category, damage_percent, cost, status, started_at, completes_at)
        SELECT ${projectId}, n.id, ${def.key}, ${round1(pct)}, ${quote.cost}, 'in_progress', ${now}, ${completesAt}
        FROM nations n JOIN nation_damage_sites d ON d.nation_id = n.id AND d.category = ${def.key}
        WHERE n.id = ${nation.id} AND n.owner_user_id = ${nation.owner_user_id}
          AND n.status NOT IN ('dissolved','banned','frozen') AND n.treasury >= ${quote.cost}
          AND d.damage_percent = ${pct} AND d.damage_percent > 0
          AND NOT EXISTS (SELECT 1 FROM nation_repair_projects p
            WHERE p.nation_id = n.id AND p.category = ${def.key} AND p.status = 'in_progress')
        RETURNING id`,
    sql`INSERT INTO transactions (uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,meta,created_at)
        SELECT ${uuid()},n.id,'purchase',${-quote.cost},n.treasury,n.treasury-${quote.cost},'coin',${txKey},
          'reconstruction',${`بازسازی: ${def.actionLabel}`},${JSON.stringify({category:def.key,damagePercent:round1(pct),durationSeconds:quote.durationSeconds})},${now}
        FROM nations n JOIN nation_repair_projects p ON p.nation_id=n.id WHERE p.id=${projectId}
        RETURNING balance_before,balance_after`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${txKey}),updated_at=${now}
        WHERE id=${nation.id} AND EXISTS(SELECT 1 FROM nation_repair_projects WHERE id=${projectId})`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${quote.cost},updated_at=${now}
        WHERE nation_id=${nation.id} AND EXISTS(SELECT 1 FROM nation_repair_projects WHERE id=${projectId})`,
  ]);
  if (!result[0]?.results?.length) {
    const live = await db.first<{treasury:number}>(sql`SELECT treasury FROM nations WHERE id=${nation.id}`);
    if (live && Number(live.treasury) < quote.cost) throw ApiError.validation('موجودی ناکافی است.');
    throw ApiError.conflict('خسارت، پروژه یا وضعیت کشور تغییر کرده است؛ دوباره تلاش کنید.');
  }
  const ledger = result[1]?.results?.[0] as {balance_before:number;balance_after:number};
  const remaining = Number(ledger.balance_after);

  // In development BUILD_SPEED=0 uses the same guarded completion path.
  let completed = false;
  if (quote.durationSeconds === 0) {
    await sweepRepairProjects(db, nation.id, now, env);
    const project = await db.first<{status:string}>(sql`SELECT status FROM nation_repair_projects WHERE id=${projectId}`);
    completed = project?.status === 'completed';
  }

  if (!completed) {
    try {
      await audit(db, {
        actor: null,
        action: 'reconstruction.start',
        targetType: 'nation',
        targetId: nation.id,
        before: { treasury: Number(ledger.balance_before) },
        after: { treasury: remaining, category: def.key, damagePercent: round1(pct), cost: quote.cost, durationSeconds: quote.durationSeconds },
        reason: `شروع ${def.actionLabel}`,
      });
    } catch (err) {
      console.error('[reconstruction] ثبت حسابرسی آغاز بازسازی ناموفق بود:', err instanceof Error ? err.message : err);
    }
    try {
      await notify(db, {
        nationId: nation.id,
        kind: 'reconstruction',
        title: '🚧 بازسازی آغاز شد',
        body: `${def.emoji} ${def.nameFa} — تکمیل تا ${humanDuration(quote.durationSeconds)} دیگر. هزینه ${quote.cost.toLocaleString('en-US')}$ از خزانه کسر شد.`,
        data: { category: def.key, cost: quote.cost },
      });
    } catch (err) {
      console.error('[reconstruction] اعلان آغاز بازسازی ناموفق بود:', err instanceof Error ? err.message : err);
    }
  }

  const fresh = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  return {
    completed,
    projectId,
    category: def.key,
    nameFa: def.nameFa,
    emoji: def.emoji,
    damagePercent: round1(pct),
    cost: quote.cost,
    durationSeconds: quote.durationSeconds,
    remainingFa: humanDuration(quote.durationSeconds),
    treasury: Number(fresh?.treasury ?? remaining),
  };
}
