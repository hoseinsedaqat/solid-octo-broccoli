import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { dayKey, nowSeconds } from '../core/format';
import { loadSettings, type SettingsBundle } from '../core/settings';
import { recomputeRankings } from '../db/queries';
import { expireProposal, finalizeWar, listDueWars, listExpiredProposals, listOverdueWars, resolveRound } from '../services/warService';
import { expireRequests } from '../services/diplomacyService';
import { purgeExpiredSessions } from '../services/authService';
import { getJobState, isCronPaused, markJob, record, snapshotQuota, flushQuota } from '../services/quotaService';
import { autoResolveDueStrikes } from '../services/strikeService';
import { sweepBuildProjects } from '../services/buildService';
import { sweepCities } from '../services/cityService';
import { sweepRepairProjects } from '../services/reconstructionService';
import { autoDisasterJob } from '../services/disasterService';
import { publishToChannel } from '../services/channelService';
import { sweepLoanAnnouncements } from '../services/loanAnnouncementService';
import { runFxCycle, sweepFxEvents } from '../services/currencyMarketService';
import { runCarMarket, sweepCarProduction, sweepCarTradeAnnouncements } from '../services/carService';
import { sweepMediaProjects, sweepMediaProjectNotices } from '../services/mediaProjectService';
import { creditCycle } from '../services/financeService';
import { sweepRevenueNotices } from '../services/revenueNoticeService';
import { loadNation } from '../db/queries';
import { settleContracts, settleExtractions, settleRefineries } from '../services/resourceService';
import { expireTradeOffers, settleTradeDeals } from '../services/p2pTradeService';
import { sweepExpiredBlockades } from '../services/navalBlockadeService';
import { sweepMilitaryMessages } from '../services/militaryOutboxService';
import { sweepGlobalProfit } from '../services/adminFinanceService';
import { sweepConstructionNotices } from '../services/constructionNoticeService';
import { sweepPackNotices } from '../services/adminPackService';
import { sweepExerciseReports } from '../services/exerciseService';
import { listRankings } from '../services/newsService';
import type { Env } from '../types';

export interface JobResult {
  job: string;
  processed: number;
  ok: boolean;
  detail?: string;
}

/** what a job reports back: how much it did and (for paged jobs) where to resume */
export interface JobOutput {
  processed: number;
  detail?: string;
  /** next cursor for job_checkpoints; omitted means "keep the previous one" */
  cursor?: number;
}

export interface CronResult {
  startedAt: number;
  finishedAt: number;
  skipped?: string;
  jobs: JobResult[];
}

/**
 * Cron Triggers entry point.
 *
 * Design notes (Workers free plan):
 *  - stateless: everything is derived from D1 columns (anchor + cycle index), so
 *    a missed run is caught up later and a duplicated run pays nothing twice;
 *  - resumable: each job keeps a cursor in job_checkpoints and processes a bounded
 *    page per run, so 1000s of nations never blow the CPU budget;
 *  - the job list is ordered by importance; when the soft quota guard triggers,
 *    only the non-essential jobs are skipped.
 */
export async function runScheduled(env: Env, db: Db, eventCron?: string, now = nowSeconds()): Promise<CronResult> {
  const startedAt = now;
  const jobs: JobResult[] = [];
  const push = (j: JobResult) => jobs.push(j);
  const run = async (job: string, fn: () => Promise<JobOutput>): Promise<void> => {
    try {
      const r = await fn();
      push({ job, ok: true, processed: r.processed, detail: r.detail });
      await markJob(db, job, { ...(r.cursor === undefined ? {} : { cursor: r.cursor }), rowsProcessed: r.processed, success: true });
      record({ cronRuns: 1 });
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 200) : String(err);
      push({ job, processed: 0, ok: false, detail: message });
      await markJob(db, job, { error: message });
      record({ cronRuns: 1, errors: 1 });
    }
  };

  if (env.CRON_DISABLED === '1') {
    return { startedAt, finishedAt: nowSeconds(), skipped: 'CRON_DISABLED', jobs };
  }

  const settings = await loadSettings(db, { force: true });
  const paused = await isCronPaused(db, settings);

  // Automatic and manual claims share the same unique income cycles.
  await run('wars', () => warJob(db, settings, now, env));
  await run('war_expiry', () => warExpiryJob(db, settings, now));
  await run('strikes', () => strikeJob(db, env, now));
  await run('build_sweep', () => buildSweepJob(db, env, now));
  await run('city_sweep', () => citySweepJob(db, env, now));
  await run('repair_sweep', () => repairSweepJob(db, env, now));
  await run('loan_announcements', async () => ({ processed: await sweepLoanAnnouncements(db, env, now) }));
  await run('currency_market', async () => { const r = await runFxCycle(db, env, now); return { processed: r.updated, detail: r.skipped ? 'already-run-or-disabled' : undefined }; });
  await run('currency_announcements', async () => ({ processed: await sweepFxEvents(db, env, now) }));
  await run('media_projects', async () => ({ processed: await sweepMediaProjects(db, now, env) }));
  await run('media_notifications', async () => ({ processed: await sweepMediaProjectNotices(db, env, now) }));
  await run('car_market', async () => ({ processed: await runCarMarket(db, now) }));
  await run('car_production', async () => ({ processed: await sweepCarProduction(db, now) }));
  await run('car_announcements', async () => ({ processed: await sweepCarTradeAnnouncements(db, env, now) }));
  await run('resources', () => resourceSettlementJob(db, now));
  await run('exercise_announcements', async () => ({ processed: await sweepExerciseReports(db, env, now) }));
  await run('pack_notifications', async () => ({ processed: await sweepPackNotices(db, env, now) }));
  await run('construction_notifications', async () => ({ processed: await sweepConstructionNotices(db, env, now) }));
  await run('income', () => incomeJob(db, settings, now));
  await run('global_profit', async () => ({ processed: await sweepGlobalProfit(db, env, settings, now) }));
  await run('revenue_notifications', async () => ({ processed: await sweepRevenueNotices(db, env, now) }));
  await run('blockades', async () => ({ processed: await sweepExpiredBlockades(db, env, now) }));
  await run('military_messages', async () => ({ processed: await sweepMilitaryMessages(db, env, now) }));
  if (paused) {
    push({ job: 'ranking', processed: 0, ok: true, detail: 'skipped:quota-guard' });
    push({ job: 'diplomacy_expiry', processed: 0, ok: true, detail: 'skipped:quota-guard' });
    push({ job: 'housekeeping', processed: 0, ok: true, detail: 'skipped:quota-guard' });
  } else {
    await run('diplomacy_expiry', () => diplomacyExpiryJob(db, now));
    await run('ranking', () => rankingJob(db, settings, now, env));
    if (Math.floor(now / 60) % 30 === 0) await run('disasters', () => disasterJob(db, env, now, settings));
    await run('housekeeping', () => housekeepingJob(db, now));
  }

  await snapshotQuota(db, settings);
  await flushQuota(db);
  return { startedAt, finishedAt: nowSeconds(), jobs, ...({ cron: eventCron ?? null } as object) };
}

/** Finish overdue extractions and refineries, even when the player is offline. */
async function resourceSettlementJob(db: Db, now: number): Promise<JobOutput> {
  const rows = await db.all<{ nation_id: number }>(sql`SELECT nation_id FROM nation_extraction_ops WHERE settled_at IS NULL AND completes_at <= ${now}
    UNION SELECT nation_id FROM nation_refinery_ops WHERE settled_at IS NULL AND completes_at <= ${now}
    UNION SELECT nation_id FROM nation_contracts WHERE status = 'active' AND completes_at <= ${now} LIMIT 25`);
  let processed = 0;
  for (const row of rows) {
    processed += await settleExtractions(db, Number(row.nation_id), now);
    processed += await settleRefineries(db, Number(row.nation_id), now);
    processed += await settleContracts(db, Number(row.nation_id), now);
  }
  processed += await settleTradeDeals(db, now);
  processed += await expireTradeOffers(db, now);
  return { processed };
}

/** Pay overdue cycles in bounded, rotating pages so failed nations cannot starve others. */
async function incomeJob(db: Db, settings: SettingsBundle, now: number): Promise<JobOutput> {
  const cursor = Math.max(0, Number((await getJobState(db, 'income:scan'))?.cursor ?? 0));
  const after = (id: number) => db.all<{ id: number }>(sql`SELECT n.id FROM nations n JOIN users u ON u.id=n.owner_user_id AND u.status='active' LEFT JOIN nation_settings ns ON ns.nation_id = n.id
    WHERE n.id > ${id} AND n.status IN ('active','at_war')
      AND n.income_anchor_at + (n.last_income_cycle + 2) * MAX(60, COALESCE(ns.income_cycle_seconds, ${settings.economy.incomeCycleSeconds})) <= ${now}
    ORDER BY n.id LIMIT 25`);
  let rows = await after(cursor);
  if (!rows.length && cursor > 0) rows = await after(0);
  let processed = 0; const errors: string[] = [];
  for (const row of rows) {
    try {
      for (let i = 0; i < 3; i++) {
        const nation = await loadNation(db, Number(row.id));
        const result = await creditCycle(db, nation, settings, now);
        if (result.status === 'not_due' || result.status === 'no_change') break;
        processed++;
      }
    } catch (err) { errors.push(`${row.id}: ${err instanceof Error ? err.message : err}`); }
  }
  // Advance even on per-nation errors; after the last page, retry from zero.
  await markJob(db, 'income:scan', { cursor: rows.length === 25 ? Number(rows[rows.length - 1]!.id) : 0 });
  if (errors.length) throw new Error(`پرداخت خودکار ناتمام: ${errors.slice(0, 3).join('; ')}`);
  return { processed, detail: `${processed} cycles` };
}

/** پروژه‌های ساخت سررسیده را می‌بندد و خبر تکمیل‌شان را در کانال منتشر می‌کند */
async function buildSweepJob(db: Db, env: Env, now: number): Promise<JobOutput> {
  // Retained projects (e.g. a temporarily missing equipment template) must not
  // pin the first page forever. Rotate through nation ids, including on errors.
  const cursor = Number((await getJobState(db, 'build_sweep:scan'))?.cursor ?? 0);
  let rows = await db.all<{ nation_id: number }>(sql`SELECT DISTINCT nation_id FROM nation_build_projects
    WHERE completes_at <= ${now} AND nation_id > ${cursor} ORDER BY nation_id LIMIT 25`);
  if (!rows.length && cursor > 0) rows = await db.all<{ nation_id: number }>(sql`SELECT DISTINCT nation_id FROM nation_build_projects
    WHERE completes_at <= ${now} ORDER BY nation_id LIMIT 25`);
  await markJob(db, 'build_sweep:scan', { cursor: rows.length === 25 ? Number(rows[rows.length - 1]!.nation_id) : 0 });
  let done = 0; const errors: string[] = [];
  for (const r of rows) {
    try { done += await sweepBuildProjects(db, Number(r.nation_id), now, env); }
    catch (err) { errors.push(`${r.nation_id}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  if (errors.length) throw new Error(`تکمیل ساخت ناتمام: ${errors.slice(0, 3).join('; ')}`);
  return { processed: done, detail: String(done) };
}

/** شهرهای اختصاصیِ سررسیده را تکمیل می‌کند و خبر تکمیل را منتشر می‌کند */
async function citySweepJob(db: Db, env: Env, now: number): Promise<JobOutput> {
  const rows = await db.all<{ nation_id: number }>(
    sql`SELECT DISTINCT nation_id FROM nation_cities WHERE status = 'building' AND completes_at <= ${now} LIMIT 25`,
  );
  let done = 0;
  for (const r of rows) {
    done += await sweepCities(db, Number(r.nation_id), now, env);
  }
  return { processed: done, detail: String(done) };
}

/** پروژه‌های بازسازی سررسیده را می‌بندد و خبر تکمیل‌شان را در کانال منتشر می‌کند */
async function repairSweepJob(db: Db, env: Env, now: number): Promise<JobOutput> {
  const rows = await db.all<{ nation_id: number }>(
    sql`SELECT DISTINCT nation_id FROM nation_repair_projects WHERE status = 'in_progress' AND completes_at <= ${now} LIMIT 25`,
  );
  let done = 0;
  for (const r of rows) {
    done += await sweepRepairProjects(db, Number(r.nation_id), now, env);
  }
  return { processed: done, detail: String(done) };
}

/** executes every war round that is due (capped per run) */
async function warJob(db: Db, settings: SettingsBundle, now: number, env?: Env): Promise<JobOutput> {
  const due = await listDueWars(db, now, 12);
  let done = 0;
  for (const w of due) {
    try {
      await resolveRound(db, w.id, settings, { now, expectedRound: Number(w.rounds_played), env });
      done++;
    } catch (err) {
      await markJob(db, 'wars', { error: `${w.id}: ${err instanceof Error ? err.message.slice(0, 120) : 'round failed'}` });
    }
  }
  const overdue = await listOverdueWars(db, now, 8);
  for (const w of overdue) {
    await finalizeWar(db, w.id, settings, now, env, { expectedRounds: Number(w.rounds_played), overdueBefore: now });
    done++;
  }
  return { processed: done, detail: String(done) };
}

async function warExpiryJob(db: Db, settings: SettingsBundle, now: number): Promise<JobOutput> {
  const expired = await listExpiredProposals(db, settings.diplomacy.requestExpirySeconds, now, 20);
  for (const w of expired) await expireProposal(db, w.id, now, now - Math.max(300, settings.diplomacy.requestExpirySeconds));
  return { processed: expired.length, detail: String(expired.length) };
}

async function diplomacyExpiryJob(db: Db, now: number): Promise<JobOutput> {
  const expired = await expireRequests(db, now, 200);
  return { processed: expired, detail: String(expired) };
}

async function strikeJob(db: Db, env: Env, now: number): Promise<JobOutput> {
  const done = await autoResolveDueStrikes(db, env, now, 12);
  return { processed: done, detail: String(done) };
}

async function disasterJob(db: Db, env: Env, now: number, settings: SettingsBundle): Promise<JobOutput> {
  return autoDisasterJob(db, env, now, 0.22, settings);
}

/** گزارش روزانهٔ رتبه‌بندی در کانال رسمی (با فاصلهٔ حداقل ۲۰ ساعته) */
async function maybePostRankings(db: Db, env: Env, settings: SettingsBundle, now: number): Promise<void> {
  try {
    const last = await db.first<{ last_success_at: number }>(sql`SELECT last_success_at FROM job_checkpoints WHERE job_key = 'ranking_post'`);
    if (last?.last_success_at && now - Number(last.last_success_at) < 20 * 3600) return;
    const rows = await listRankings(db, settings, { limit: 10 });
    if (rows.length === 0) return;
    const medals = ['🥇', '🥈', '🥉'];
    const lines = [
      '🏆 <b>رتبه‌بندی قدرت کشورهای جهان</b>',
      '',
      ...rows.map((r, i) => `${medals[i] ?? `#${i + 1}`} ${r.flag} <b>${r.name}</b> — امتیاز ${Math.round(r.score).toLocaleString('en-US')}`),
      '',
      'قدرت براساس نظامی، تجهیزات، اقتصاد، منابع و زیرساخت محاسبه می‌شود.',
    ];
    await publishToChannel(db, env, { kind: 'news', title: '🏆 رتبه‌بندی قدرت‌های جهان', body: lines.join('\n') });
    await markJob(db, 'ranking_post', { rowsProcessed: rows.length, success: true });
  } catch (err) {
    console.error('[ranking_post] ارسال ناموفق بود:', err instanceof Error ? err.message : err);
  }
}

async function rankingJob(db: Db, settings: SettingsBundle, now: number, env?: Env): Promise<JobOutput> {
  const last = await db.first<{ last_success_at: number }>(sql`SELECT last_success_at FROM job_checkpoints WHERE job_key = 'ranking'`);
  if (last?.last_success_at && now - Number(last.last_success_at) < 600) {
    return { processed: 0, detail: 'too-soon' };
  }
  const total = await recomputeRankings(db, settings);
  if (env) await maybePostRankings(db, env, settings, now);
  // counts + snapshots in the same pass keeps the leaderboard and charts cheap
  await db.batch([
    sql`UPDATE nations SET
          allies_count = (SELECT COUNT(*) FROM diplomatic_relations r WHERE r.nation_id = nations.id AND r.status IN ('friend','ally')),
          enemies_count = (SELECT COUNT(*) FROM diplomatic_relations r WHERE r.nation_id = nations.id AND r.status = 'enemy')`,
  ]);
  const day = dayKey(now);
  await db.run(
    sql`INSERT INTO nation_stat_history (nation_id, day, treasury, income, power, equipment, created_at)
         SELECT n.id, ${day}, n.treasury, COALESCE(e.net_income, 0), n.military_power, n.equipment_count, ${now}
           FROM nations n LEFT JOIN nation_economy e ON e.nation_id = n.id
          WHERE n.status <> 'dissolved'
          ON CONFLICT (nation_id, day) DO UPDATE SET treasury = excluded.treasury, income = excluded.income,
                                                      power = excluded.power, equipment = excluded.equipment`,
  );
  return { processed: total, detail: String(total) };
}

async function housekeepingJob(db: Db, now: number): Promise<JobOutput> {
  const sessions = await purgeExpiredSessions(db, now);
  const webhook = await db.run(
    sql`DELETE FROM processed_webhook_updates WHERE created_at < ${now - 30 * 86400} AND id IN (SELECT id FROM processed_webhook_updates WHERE created_at < ${now - 30 * 86400} ORDER BY id LIMIT 500)`,
  );
  const stale = await db.run(
    sql`DELETE FROM bot_flow_states WHERE expires_at IS NOT NULL AND expires_at < ${now} AND user_id IN (SELECT user_id FROM bot_flow_states WHERE expires_at < ${now} ORDER BY user_id LIMIT 200)`,
  );
  return { processed: sessions, detail: `sessions=${sessions} webhook=${webhook.meta.changes ?? 0} flows=${stale.meta.changes ?? 0}` };
}

/** manual trigger used by the admin panel (same code path as cron) */
export async function triggerJobsManually(env: Env, db: Db, jobs: string[]): Promise<CronResult> {
  const settings = await loadSettings(db, { force: true });
  const now = nowSeconds();
  const results: JobResult[] = [];
  const runOne = async (job: string, fn: () => Promise<JobOutput>) => {
    try {
      const r = await fn();
      results.push({ job, ok: true, processed: r.processed, detail: r.detail });
      await markJob(db, job, { ...(r.cursor === undefined ? {} : { cursor: r.cursor }), rowsProcessed: r.processed, success: true });
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 200) : String(err);
      results.push({ job, processed: 0, ok: false, detail: message });
      await markJob(db, job, { error: message });
    }
  };
  for (const job of jobs) {
    switch (job) {
      case 'wars':
        await runOne(job, () => warJob(db, settings, now, env));
        break;
      case 'war_expiry':
        await runOne(job, () => warExpiryJob(db, settings, now));
        break;
      case 'ranking':
        await runOne(job, () => rankingJob(db, settings, now, env));
        break;
      case 'diplomacy_expiry':
        await runOne(job, () => diplomacyExpiryJob(db, now));
        break;
      case 'housekeeping':
        await runOne(job, () => housekeepingJob(db, now));
        break;
      case 'strikes':
        await runOne(job, () => strikeJob(db, env, now));
        break;
      case 'build_sweep':
        await runOne(job, () => buildSweepJob(db, env, now));
        break;
      case 'city_sweep':
        await runOne(job, () => citySweepJob(db, env, now));
        break;
      case 'repair_sweep':
        await runOne(job, () => repairSweepJob(db, env, now));
        break;
      case 'blockades':
        await runOne(job, async () => ({ processed: await sweepExpiredBlockades(db, env, now) }));
        break;
      case 'military_messages':
        await runOne(job, async () => ({ processed: await sweepMilitaryMessages(db, env, now) }));
        break;
      case 'global_profit':
        await runOne(job, async () => ({ processed: await sweepGlobalProfit(db, env, settings, now) }));
        break;
      case 'construction_notifications':
        await runOne(job, async () => ({ processed: await sweepConstructionNotices(db, env, now) }));
        break;
      case 'pack_notifications':
        await runOne(job, async () => ({ processed: await sweepPackNotices(db, env, now) }));
        break;
      case 'exercise_announcements':
        await runOne(job, async () => ({ processed: await sweepExerciseReports(db, env, now) }));
        break;
      case 'resources':
        await runOne(job, () => resourceSettlementJob(db, now));
        break;
      case 'income':
        await runOne(job, async () => { const r=await incomeJob(db, settings, now); await sweepRevenueNotices(db,env,now); return r; });
        break;
      case 'media_projects':
        await runOne(job, async () => ({ processed: await sweepMediaProjects(db, now, env) }));
        break;
      case 'media_notifications':
        await runOne(job, async () => ({ processed: await sweepMediaProjectNotices(db, env, now) }));
        break;
      case 'car_market':
        await runOne(job, async () => ({ processed: await runCarMarket(db, now) }));
        break;
      case 'car_production':
        await runOne(job, async () => ({ processed: await sweepCarProduction(db, now) }));
        break;
      case 'car_announcements':
        await runOne(job, async () => ({ processed: await sweepCarTradeAnnouncements(db, env, now) }));
        break;
      case 'currency_market':
        await runOne(job, async () => { const r = await runFxCycle(db, env, now); return { processed: r.updated, detail: r.skipped ? 'already-run-or-disabled' : undefined }; });
        break;
      case 'currency_announcements':
        await runOne(job, async () => ({ processed: await sweepFxEvents(db, env, now) }));
        break;
      case 'loan_announcements':
        await runOne(job, async () => ({ processed: await sweepLoanAnnouncements(db, env, now) }));
        break;
      case 'disasters':
        await runOne(job, () => disasterJob(db, env, now, settings));
        break;
      default:
        results.push({ job, processed: 0, ok: false, detail: 'unknown job' });
    }
  }
  return { startedAt: now, finishedAt: nowSeconds(), jobs: results };
}
