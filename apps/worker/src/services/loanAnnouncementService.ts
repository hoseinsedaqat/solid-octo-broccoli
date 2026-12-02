import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { TelegramApi, escapeHtml } from '../bot/telegram';
import { channelIdOf, CHANNEL_TAGLINE } from './channelService';
import type { Env } from '../types';

/**
 * A D1 transaction creates one feed entry and one outbox row per loan. A
 * conditional claim prevents concurrent workers from sending the same row.
 * Telegram's sendMessage has no idempotency key, however: if the network drops
 * after Telegram accepted the message, automatic retry could duplicate it. We
 * retry explicit Telegram rejections, but mark uncertain outcomes for a primary
 * admin to verify in the channel before resolving them in the bot UI.
 */
export type LoanAnnouncementStatus = 'pending' | 'delivered' | 'unknown';

export async function deliverLoanAnnouncement(db: Db, env: Env, loanId: number, now = nowSeconds()): Promise<LoanAnnouncementStatus> {
  if (!env.BOT_TOKEN || !channelIdOf(env)) return 'pending';
  const claim = uuid();
  const claimed = await db.first<{ attempts: number; announcement_id: number }>(
    sql`UPDATE loan_announcement_outbox
           SET status = 'sending', attempts = attempts + 1, claimed_at = ${now}, claim_token = ${claim}, updated_at = ${now}
         WHERE loan_id = ${loanId} AND status = 'pending' AND next_attempt_at <= ${now}
         RETURNING attempts, announcement_id`,
  );
  if (!claimed) {
    const row = await db.first<{ status: string }>(sql`SELECT status FROM loan_announcement_outbox WHERE loan_id = ${loanId}`);
    return row?.status === 'delivered' ? 'delivered' : row?.status === 'unknown' ? 'unknown' : 'pending';
  }

  // This row is protected by foreign keys and was created in the same batch as
  // the loan. If reading it fails, leave the claim for the stale-claim sweep.
  const notice = await db.first<{ title: string; body: string }>(
    sql`SELECT title, body FROM announcements WHERE id = ${claimed.announcement_id} AND loan_id = ${loanId}`,
  );
  if (!notice) throw new Error('اعلان وام در دیتابیس یافت نشد.');

  const message = [`<b>${escapeHtml(notice.title)}</b>`, '', escapeHtml(notice.body), '', CHANNEL_TAGLINE].join('\n');
  let msg: { message_id?: number } | null;
  try {
    msg = (await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(channelIdOf(env), message, { disablePreview: true })) as { message_id?: number } | null;
  } catch (err) {
    // The Telegram API itself explicitly returned ok:false, so it rejected the
    // send; transport/parse errors cannot establish whether a message exists.
    const response = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } })?.payload;
    const rejected = response?.ok === false;
    const attempts = Number(claimed.attempts);
    const backoff = Math.min(3600, 60 * 2 ** Math.min(Math.max(0, attempts - 1), 6));
    const retryAfter = Math.max(0, Number(response?.parameters?.retry_after ?? 0) || 0);
    const status = rejected ? 'pending' : 'unknown';
    await db.run(
      sql`UPDATE loan_announcement_outbox
             SET status = ${status}, next_attempt_at = ${now + Math.max(backoff, retryAfter)},
                 last_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}, updated_at = ${nowSeconds()}
           WHERE loan_id = ${loanId} AND claim_token = ${claim} AND status IN ('sending', 'unknown')`,
    );
    console.error(`[bank] اعلان وام #${loanId}: ${rejected ? 'رد تلگرام؛ در صف تلاش دوباره' : 'نتیجه نامشخص؛ بررسی مدیر لازم است'}`);
    return status;
  }

  const messageId = Number(msg?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(
      sql`UPDATE loan_announcement_outbox SET status = 'unknown', last_error = 'missing_message_id', updated_at = ${nowSeconds()}
           WHERE loan_id = ${loanId} AND claim_token = ${claim} AND status = 'sending'`,
    );
    return 'unknown';
  }
  await db.run(
    sql`UPDATE loan_announcement_outbox
           SET status = 'delivered', message_id = ${messageId}, last_error = NULL, updated_at = ${nowSeconds()}
         WHERE loan_id = ${loanId} AND claim_token = ${claim} AND status IN ('sending', 'unknown')`,
  );
  return 'delivered';
}

/** At most 25 deliveries per tick; stale in-flight requests need verification. */
export async function sweepLoanAnnouncements(db: Db, env: Env, now = nowSeconds()): Promise<number> {
  await db.run(
    sql`UPDATE loan_announcement_outbox SET status = 'unknown', last_error = 'interrupted', updated_at = ${now}
         WHERE status = 'sending' AND claimed_at <= ${now - 300}`,
  );
  if (!env.BOT_TOKEN || !channelIdOf(env)) return 0;
  const due = await db.all<{ loan_id: number }>(
    sql`SELECT loan_id FROM loan_announcement_outbox WHERE status = 'pending' AND next_attempt_at <= ${now}
         ORDER BY next_attempt_at, loan_id LIMIT 25`,
  );
  let attempted = 0;
  for (const row of due) {
    await deliverLoanAnnouncement(db, env, Number(row.loan_id), now);
    attempted++;
  }
  return attempted;
}

/** Admin action after inspecting the unique loan ID in the channel. */
export async function resolveUnknownLoanAnnouncement(db: Db, loanId: number, existsInChannel: boolean, now = nowSeconds()): Promise<boolean> {
  const updated = await db.first<{ loan_id: number }>(
    sql`UPDATE loan_announcement_outbox
           SET status = ${existsInChannel ? 'delivered' : 'pending'}, next_attempt_at = ${now},
               claim_token = NULL, claimed_at = NULL,
               last_error = ${existsInChannel ? 'verified_by_admin' : null}, updated_at = ${now}
         WHERE loan_id = ${loanId} AND status = 'unknown' RETURNING loan_id`,
  );
  return Boolean(updated);
}
