import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { TelegramApi } from '../bot/telegram';
import type { Env } from '../types';

/** Claims ensure a concurrent cron/player read cannot send the same notice twice. */
export async function deliverConstructionNotice(db: Db, env: Partial<Env>, eventId: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN) return 'pending';
  const claim = uuid();
  const row = await db.first<{ telegram_id: number; title: string; body: string; attempts: number }>(sql`UPDATE construction_notices
    SET status = 'sending', claim_token = ${claim}, claimed_at = ${now}, attempts = attempts + 1
    WHERE event_id = ${eventId} AND status = 'pending' AND next_attempt_at <= ${now}
    RETURNING telegram_id, title, body, attempts`);
  if (!row) {
    const current = await db.first<{ status: string }>(sql`SELECT status FROM construction_notices WHERE event_id = ${eventId}`);
    return current?.status === 'delivered' ? 'delivered' : current?.status === 'unknown' ? 'unknown' : 'pending';
  }
  let message: { message_id?: number } | null;
  try {
    message = await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(Number(row.telegram_id), `${row.title}\n\n${row.body}\nشناسه: ${eventId}`,
      { disablePreview: true, parseMode: 'none' }) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } }).payload;
    const rejected = payload?.ok === false; const status = rejected ? 'pending' : 'unknown';
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.attempts) - 1), 6)));
    await db.run(sql`UPDATE construction_notices SET status = ${status}, next_attempt_at = ${now + delay}, last_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}
      WHERE event_id = ${eventId} AND claim_token = ${claim} AND status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE construction_notices SET status = 'unknown', last_error = 'missing_message_id' WHERE event_id = ${eventId} AND claim_token = ${claim} AND status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE construction_notices SET status = 'delivered', message_id = ${messageId}, last_error = NULL
    WHERE event_id = ${eventId} AND claim_token = ${claim} AND status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepConstructionNotices(db: Db, env: Env, now = nowSeconds()): Promise<number> {
  await db.run(sql`UPDATE construction_notices SET status = 'unknown', last_error = 'interrupted' WHERE status = 'sending' AND claimed_at <= ${now - 300}`);
  if (!env.BOT_TOKEN) return 0;
  const rows = await db.all<{ event_id: string }>(sql`SELECT event_id FROM construction_notices WHERE status = 'pending' AND next_attempt_at <= ${now} ORDER BY created_at, event_id LIMIT 25`);
  for (const row of rows) await deliverConstructionNotice(db, env, row.event_id, now);
  return rows.length;
}
