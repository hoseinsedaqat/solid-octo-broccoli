import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { tehranDayKey, faDateLong, faTimeShort, nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { loadNation } from '../db/queries';
import type { SettingsBundle } from '../core/settings';
import type { Env } from '../types';
import { TelegramApi } from '../bot/telegram';
import { CHANNEL_TAGLINE, channelIdOf } from './channelService';
import { completedCycleIndex, creditCycle } from './financeService';
import { sweepRevenueNotices } from './revenueNoticeService';

const MAX = Number.MAX_SAFE_INTEGER;
type Actor = { userId: number; telegramId: number };
type Scope = 'all' | 'nation';
const format = (n: number) => Math.round(n).toLocaleString('en-US');

/** Snapshot the exact audience before showing the final amount and recipient. */
export async function createPayoutPreview(db: Db, actor: Actor, scope: Scope, nationId: number | null, amount: number, token: string, now = nowSeconds()) {
  if (!['all','nation'].includes(scope) || (scope === 'nation' && (!Number.isSafeInteger(nationId) || Number(nationId) <= 0))
      || !Number.isSafeInteger(amount) || amount <= 0 || amount > MAX || !/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('اطلاعات پرداخت نامعتبر است.');
  const id = uuid();
  const result = await db.batch([
    sql`INSERT INTO admin_payouts (id, admin_user_id, admin_telegram_id, request_token, scope, amount, created_at, expires_at)
      SELECT ${id}, ${actor.userId}, ${actor.telegramId}, ${token}, ${scope}, ${amount}, ${now}, ${now + 3600}
      WHERE EXISTS (SELECT 1 FROM nations n JOIN users u ON u.id = n.owner_user_id WHERE n.status NOT IN ('dissolved','banned') AND u.status = 'active'
        AND (${scope} = 'all' OR n.id = ${nationId})) RETURNING id`,
    sql`INSERT INTO admin_payout_targets (payout_id, nation_id, owner_user_id, telegram_user_id, nation_name, nation_flag)
      SELECT ${id}, n.id, n.owner_user_id, u.telegram_user_id, n.name, n.flag FROM nations n JOIN users u ON u.id = n.owner_user_id
      WHERE n.status NOT IN ('dissolved','banned') AND u.status = 'active' AND (${scope} = 'all' OR n.id = ${nationId})
        AND EXISTS (SELECT 1 FROM admin_payouts WHERE id = ${id})`,
    sql`UPDATE admin_payouts SET target_count = (SELECT COUNT(*) FROM admin_payout_targets WHERE payout_id = ${id}) WHERE id = ${id}`,
    sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
      SELECT ${actor.userId}, 'finance:payout_confirm', NULL, ${JSON.stringify({ id, token })}, ${now}, ${now + 3600}
      WHERE EXISTS (SELECT 1 FROM admin_payouts WHERE id = ${id} AND target_count > 0)
      ON CONFLICT (user_id) DO UPDATE SET state = excluded.state, nation_id = NULL, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.notFound('کشور فعال دارای مالک پیدا نشد.');
  const draft = await db.first<{ target_count: number }>(sql`SELECT target_count FROM admin_payouts WHERE id = ${id}`);
  const count = Number(draft?.target_count ?? 0);
  if (count < 1 || amount > Math.floor(MAX / count)) {
    await db.batch([
      sql`UPDATE admin_payouts SET status = 'cancelled' WHERE id = ${id} AND status = 'preview'`,
      sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'finance:payout_confirm' AND json_valid(data) AND json_extract(data,'$.id') = ${id}`,
    ]);
    throw ApiError.validation('مبلغ کل پرداخت خارج از محدودهٔ مجاز است.');
  }
  const first = await db.first<{ nation_name: string; nation_flag: string; telegram_user_id: number }>(sql`SELECT nation_name, nation_flag, telegram_user_id
    FROM admin_payout_targets WHERE payout_id = ${id} ORDER BY nation_id LIMIT 1`);
  return { id, token, scope, amount, count, total: amount * count, first };
}

/** Ledger, every recipient, balances, notification, audit and confirmation are one D1 transaction. */
export async function confirmPayout(db: Db, actor: Actor, token: string, now = nowSeconds()) {
  if (!/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('شناسهٔ تأیید نامعتبر است.');
  const existing = await db.first<{ id: string; status: string; target_count: number; amount: number }>(sql`SELECT id, status, target_count, amount
    FROM admin_payouts WHERE admin_user_id = ${actor.userId} AND request_token = ${token}`);
  if (!existing) throw ApiError.conflict('پیش‌نمایش پیدا نشد.');
  if (existing.status === 'committed') return { id: existing.id, count: Number(existing.target_count), amount: Number(existing.amount), replay: true };
  const id = existing.id; const attempt = uuid();
  const result = await db.batch([
    sql`UPDATE admin_payouts SET status = 'committed', attempt_key = ${attempt}, committed_at = ${now}
      WHERE id = ${id} AND admin_user_id = ${actor.userId} AND admin_telegram_id = ${actor.telegramId} AND request_token = ${token}
        AND status = 'preview' AND expires_at > ${now} AND target_count > 0
        AND target_count = (SELECT COUNT(*) FROM admin_payout_targets WHERE payout_id = ${id})
        AND NOT EXISTS (SELECT 1 FROM admin_payout_targets p LEFT JOIN nations n ON n.id = p.nation_id LEFT JOIN users u ON u.id = n.owner_user_id
          WHERE p.payout_id = ${id} AND (n.id IS NULL OR n.owner_user_id <> p.owner_user_id OR u.telegram_user_id <> p.telegram_user_id
            OR u.status <> 'active' OR n.status IN ('dissolved','banned') OR n.treasury > ${MAX} - admin_payouts.amount))
        AND (scope <> 'all' OR (target_count = (SELECT COUNT(*) FROM nations n JOIN users u ON u.id = n.owner_user_id
          WHERE n.status NOT IN ('dissolved','banned') AND u.status = 'active')
          AND NOT EXISTS (SELECT 1 FROM nations n JOIN users u ON u.id = n.owner_user_id WHERE n.status NOT IN ('dissolved','banned') AND u.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM admin_payout_targets p WHERE p.payout_id = ${id} AND p.nation_id = n.id AND p.owner_user_id = n.owner_user_id))))
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.state = 'finance:payout_confirm'
          AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data) AND json_extract(f.data,'$.id') = ${id} AND json_extract(f.data,'$.token') = ${token})
      RETURNING id, target_count, amount`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reason, created_by_user_id, meta, created_at)
      SELECT lower(hex(randomblob(16))), n.id, 'admin_credit', a.amount, n.treasury, n.treasury + a.amount, 'coin',
        'admin-payout:' || a.id || ':' || n.id, 'admin_payout', 'پرداخت تأییدشدهٔ مدیر', a.admin_user_id,
        json_object('payoutId', a.id, 'recipientUserId', t.owner_user_id, 'recipientTelegramId', t.telegram_user_id, 'scope', a.scope), ${now}
      FROM admin_payouts a JOIN admin_payout_targets t ON t.payout_id = a.id JOIN nations n ON n.id = t.nation_id
      WHERE a.id = ${id} AND a.attempt_key = ${attempt}`,
    sql`UPDATE nations SET treasury = treasury + (SELECT amount FROM admin_payouts WHERE id = ${id} AND attempt_key = ${attempt}), updated_at = ${now}
      WHERE id IN (SELECT nation_id FROM admin_payout_targets WHERE payout_id = ${id}) AND EXISTS (SELECT 1 FROM admin_payouts WHERE id = ${id} AND attempt_key = ${attempt})`,
    sql`UPDATE nation_economy SET total_income = total_income + (SELECT amount FROM admin_payouts WHERE id = ${id} AND attempt_key = ${attempt}), updated_at = ${now}
      WHERE nation_id IN (SELECT nation_id FROM admin_payout_targets WHERE payout_id = ${id}) AND EXISTS (SELECT 1 FROM admin_payouts WHERE id = ${id} AND attempt_key = ${attempt})`,
    sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, data, is_read, created_at)
      SELECT t.nation_id, t.owner_user_id, 'admin', '💰 پرداخت مدیر', 'پرداخت ' || a.amount || ' دلار به خزانهٔ کشور افزوده شد.',
        json_object('payoutId', a.id, 'amount', a.amount), 0, ${now}
      FROM admin_payouts a JOIN admin_payout_targets t ON t.payout_id = a.id WHERE a.id = ${id} AND a.attempt_key = ${attempt}`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
      SELECT a.admin_user_id, a.admin_telegram_id, 'finance.admin_payout', 'nation', t.nation_id,
        json_object('payoutId', a.id, 'recipientUserId', t.owner_user_id, 'telegramId', t.telegram_user_id, 'amount', a.amount), ${now}
      FROM admin_payouts a JOIN admin_payout_targets t ON t.payout_id = a.id WHERE a.id = ${id} AND a.attempt_key = ${attempt}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'finance:payout_confirm' AND json_valid(data)
      AND json_extract(data,'$.id') = ${id} AND json_extract(data,'$.token') = ${token}
      AND EXISTS (SELECT 1 FROM admin_payouts WHERE id = ${id} AND attempt_key = ${attempt})`,
  ]);
  const row = result[0]?.results?.[0] as { target_count: number; amount: number } | undefined;
  if (!row) {
    const old = await db.first<{ status: string; target_count: number; amount: number }>(sql`SELECT status, target_count, amount FROM admin_payouts WHERE id = ${id}`);
    if (old?.status === 'committed') return { id, count: Number(old.target_count), amount: Number(old.amount), replay: true };
    throw ApiError.conflict('گیرندگان، مالک، وضعیت، خزانه یا پیش‌نمایش تغییر کرده‌اند؛ دوباره پیش‌نمایش بگیرید.');
  }
  return { id, count: Number(row.target_count), amount: Number(row.amount), replay: false };
}

/** Snapshot an all-nation run at a fixed cutoff, one run per Tehran day. */
export async function startGlobalProfit(db: Db, actor: Actor, token: string, cutoff: number, expectedCount: number, now = nowSeconds()) {
  if (!/^[a-z0-9]{16}$/.test(token) || !Number.isSafeInteger(cutoff) || cutoff > now || cutoff < now - 3600
      || !Number.isSafeInteger(expectedCount) || expectedCount < 1) throw ApiError.validation('پیش‌نمایش سود معتبر نیست.');
  const id = uuid(); const day = tehranDayKey(cutoff);
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO global_profit_runs (id, day, admin_user_id, admin_telegram_id, request_token, cutoff, started_at, status, participant_count, report_next_at)
      SELECT ${id}, ${day}, ${actor.userId}, ${actor.telegramId}, ${token}, ${cutoff}, ${now}, 'running', ${expectedCount}, ${now}
      WHERE (SELECT COUNT(*) FROM nations n JOIN users u ON u.id = n.owner_user_id WHERE n.status IN ('active','at_war') AND u.status = 'active') = ${expectedCount}
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.state = 'finance:profit_confirm'
          AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token') = ${token}
          AND json_extract(f.data,'$.cutoff') = ${cutoff} AND json_extract(f.data,'$.count') = ${expectedCount}) RETURNING id`,
    sql`INSERT INTO global_profit_participants (run_id, nation_id, next_attempt_at)
      SELECT ${id}, n.id, ${now} FROM nations n JOIN users u ON u.id = n.owner_user_id
      WHERE n.status IN ('active','at_war') AND u.status = 'active' AND EXISTS (SELECT 1 FROM global_profit_runs WHERE id = ${id})`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, 'finance.global_profit_start', 'global_profit',
        json_object('runId', id, 'day', day, 'cutoff', cutoff, 'participants', participant_count), ${now} FROM global_profit_runs WHERE id = ${id}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'finance:profit_confirm' AND json_valid(data)
      AND json_extract(data,'$.token') = ${token} AND EXISTS (SELECT 1 FROM global_profit_runs WHERE id = ${id})`,
  ]);
  if (!result[0]?.results?.length) {
    const old = await db.first<{ id: string; status: string }>(sql`SELECT id, status FROM global_profit_runs WHERE day = ${day}`);
    if (old) return { ...old, replay: true };
    throw ApiError.conflict('پیش‌نمایش یا تعداد کشورهای فعال تغییر کرده است.');
  }
  return { id, status: 'running', replay: false };
}

interface ProfitStats { count: number; cash: number; oil: number; iron: number; gold: number; ranking_json: string }
async function finishGlobalProfit(db: Db, runId: string, now: number) {
  const pending = await db.first(sql`SELECT nation_id FROM global_profit_participants WHERE run_id = ${runId} AND status = 'pending' LIMIT 1`);
  if (pending) return false;
  const stats = await db.first<ProfitStats>(sql`SELECT COUNT(*) AS count, COALESCE(SUM(n.treasury), 0) AS cash,
    COALESCE(SUM((SELECT stock FROM nation_resources WHERE nation_id = n.id AND resource_key = 'oil')), 0) AS oil,
    COALESCE(SUM((SELECT stock FROM nation_resources WHERE nation_id = n.id AND resource_key = 'iron')), 0) AS iron,
    COALESCE(SUM((SELECT stock FROM nation_resources WHERE nation_id = n.id AND resource_key = 'gold')), 0) AS gold,
    COALESCE((SELECT json_group_array(json_object('name', top.name, 'flag', top.flag, 'cash', top.treasury)) FROM
      (SELECT n2.name, n2.flag, n2.treasury FROM global_profit_participants p2 JOIN nations n2 ON n2.id = p2.nation_id
       WHERE p2.run_id = ${runId} AND n2.status NOT IN ('dissolved','banned') ORDER BY n2.treasury DESC, n2.id LIMIT 3) top), '[]') AS ranking_json
    FROM global_profit_participants p JOIN nations n ON n.id = p.nation_id WHERE p.run_id = ${runId} AND n.status IN ('active','at_war')`);
  if (!stats) throw new Error('آمار سود در دسترس نیست.');
  const rank = JSON.parse(stats.ranking_json) as { name: string; flag: string; cash: number }[];
  const medals = ['🥇','🥈','🥉']; const count = Number(stats.count);
  const text = ['💹 گزارش سود و تولید واقعی کشورها', '', `زمان: ${faDateLong(now)}، ${faTimeShort(now)} تهران`,
    `تعداد کشورها: ${format(count)}`, `💰 نقدینگی واقعی خزانه‌ها: ${format(Number(stats.cash))} دلار`,
    `📊 میانگین نقدینگی: ${format(count ? Number(stats.cash) / count : 0)} دلار`,
    `🛢️ موجودی واقعی نفت: ${format(Number(stats.oil))}`, `⛏️ موجودی واقعی آهن: ${format(Number(stats.iron))}`,
    `🥇 موجودی واقعی طلا: ${format(Number(stats.gold))}`, '', '🏆 پیشتازان بر اساس خزانه:',
    ...(rank.length ? rank.map((x, i) => `${medals[i]} ${x.flag} ${x.name} — ${format(Number(x.cash))}$`) : ['—']),
    '', `شناسهٔ گزارش: ${runId}`, CHANNEL_TAGLINE].join('\n');
  const completed = await db.first(sql`UPDATE global_profit_runs SET status = 'ready', finished_at = ${now}, report_text = ${text}, report_next_at = ${now}
    WHERE id = ${runId} AND status = 'running' AND NOT EXISTS (SELECT 1 FROM global_profit_participants WHERE run_id = ${runId} AND status = 'pending') RETURNING id`);
  return Boolean(completed);
}

/** Work is bounded, resumable and each actual cycle is protected by its unique ledger key. */
export async function advanceGlobalProfit(db: Db, env: Env, settings: SettingsBundle, id: string, now = nowSeconds()) {
  const run = await db.first<{ status: string; cutoff: number }>(sql`SELECT status, cutoff FROM global_profit_runs WHERE id = ${id}`);
  if (!run) throw ApiError.notFound('گزارش سود یافت نشد.');
  if (run.status === 'ready') { await deliverGlobalProfit(db, env, id, now); return { processed: 0, ready: true }; }
  const participants = await db.all<{ nation_id: number }>(sql`SELECT nation_id FROM global_profit_participants
    WHERE run_id = ${id} AND status = 'pending' AND next_attempt_at <= ${now} ORDER BY next_attempt_at, nation_id LIMIT 20`);
  let processed = 0;
  for (const item of participants) {
    try {
      let nation = await loadNation(db, Number(item.nation_id));
      if (!['active','at_war'].includes(nation.status) || !(await db.first(sql`SELECT 1 FROM users WHERE id=${nation.owner_user_id} AND status='active'`))) {
        await db.run(sql`UPDATE global_profit_participants SET status = 'done', last_error = 'ineligible_after_start' WHERE run_id = ${id} AND nation_id = ${nation.id} AND status = 'pending'`);
        processed++; continue;
      }
      for (let i = 0; i < 3; i++) {
        nation = await loadNation(db, Number(item.nation_id));
        const result = await creditCycle(db, nation, settings, now, Number(run.cutoff));
        if (result.status === 'not_due' || result.status === 'no_change') break;
      }
      nation = await loadNation(db, Number(item.nation_id));
      const ns = await db.first<{ income_cycle_seconds: number | null }>(sql`SELECT income_cycle_seconds FROM nation_settings WHERE nation_id = ${nation.id}`);
      const cycle = Math.max(60, Number(ns?.income_cycle_seconds ?? settings.economy.incomeCycleSeconds));
      const due = completedCycleIndex(Number(nation.income_anchor_at), cycle, Number(run.cutoff));
      if (Number(nation.last_income_cycle) >= due) {
        await db.run(sql`UPDATE global_profit_participants SET status = 'done', attempts = attempts + 1, last_error = NULL
          WHERE run_id = ${id} AND nation_id = ${nation.id} AND status = 'pending'`);
        processed++;
      } else {
        await db.run(sql`UPDATE global_profit_participants SET attempts = attempts + 1, next_attempt_at = ${now + 1}, last_error = NULL
          WHERE run_id = ${id} AND nation_id = ${nation.id} AND status = 'pending'`);
      }
    } catch (err) {
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 200);
      await db.run(sql`UPDATE global_profit_participants SET attempts = attempts + 1, next_attempt_at = ${now + 60}, last_error = ${message}
        WHERE run_id = ${id} AND nation_id = ${item.nation_id} AND status = 'pending'`);
    }
  }
  await finishGlobalProfit(db, id, now);
  const current = await db.first<{ status: string }>(sql`SELECT status FROM global_profit_runs WHERE id = ${id}`);
  const ready = current?.status === 'ready';
  if (ready) await deliverGlobalProfit(db, env, id, now);
  await sweepRevenueNotices(db, env, now);
  return { processed, ready };
}

export async function deliverGlobalProfit(db: Db, env: Env, id: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN) return 'pending';
  const claim = uuid();
  const row = await db.first<{ report_text: string; report_attempts: number }>(sql`UPDATE global_profit_runs
    SET report_status = 'sending', report_claim = ${claim}, report_claimed_at = ${now}, report_attempts = report_attempts + 1
    WHERE id = ${id} AND status = 'ready' AND report_status = 'pending' AND report_next_at <= ${now} RETURNING report_text, report_attempts`);
  if (!row) {
    const old = await db.first<{ report_status: string }>(sql`SELECT report_status FROM global_profit_runs WHERE id = ${id}`);
    return old?.report_status === 'delivered' ? 'delivered' : old?.report_status === 'unknown' ? 'unknown' : 'pending';
  }
  let message: { message_id?: number } | null;
  try {
    message = await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(channelIdOf(env), row.report_text,
      { disablePreview: true, parseMode: 'none' }) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } }).payload;
    const rejected = payload?.ok === false; const status = rejected ? 'pending' : 'unknown';
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.report_attempts) - 1), 6)));
    await db.run(sql`UPDATE global_profit_runs SET report_status = ${status}, report_next_at = ${now + delay}, report_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}
      WHERE id = ${id} AND report_claim = ${claim} AND report_status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE global_profit_runs SET report_status = 'unknown', report_error = 'missing_message_id' WHERE id = ${id} AND report_claim = ${claim} AND report_status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE global_profit_runs SET report_status = 'delivered', report_message_id = ${messageId}, report_error = NULL
    WHERE id = ${id} AND report_claim = ${claim} AND report_status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepGlobalProfit(db: Db, env: Env, settings: SettingsBundle, now = nowSeconds()) {
  await db.run(sql`UPDATE global_profit_runs SET report_status = 'unknown', report_error = 'interrupted' WHERE report_status = 'sending' AND report_claimed_at <= ${now - 300}`);
  // A permanent failure or a retry that is not due must not starve later runs.
  // Prioritize runs with fewer attempts, while allowing an empty run to finish.
  const running = await db.all<{ id: string }>(sql`SELECT r.id FROM global_profit_runs r WHERE r.status = 'running'
    AND (NOT EXISTS (SELECT 1 FROM global_profit_participants p WHERE p.run_id = r.id AND p.status = 'pending')
      OR EXISTS (SELECT 1 FROM global_profit_participants p WHERE p.run_id = r.id AND p.status = 'pending' AND p.next_attempt_at <= ${now}))
    ORDER BY COALESCE((SELECT MIN(p.attempts) FROM global_profit_participants p
      WHERE p.run_id = r.id AND p.status = 'pending' AND p.next_attempt_at <= ${now}), -1), r.started_at, r.id LIMIT 3`);
  let processed = 0;
  for (const r of running) processed += (await advanceGlobalProfit(db, env, settings, r.id, now)).processed;
  const reports = await db.all<{ id: string }>(sql`SELECT id FROM global_profit_runs WHERE status = 'ready' AND report_status = 'pending' AND report_next_at <= ${now} ORDER BY finished_at LIMIT 10`);
  for (const r of reports) await deliverGlobalProfit(db, env, r.id, now);
  return processed;
}
