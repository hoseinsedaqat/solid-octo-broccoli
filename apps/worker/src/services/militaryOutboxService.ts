import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { uuid } from '../core/ids';
import { nowSeconds } from '../core/format';
import { TelegramApi, type InlineKeyboardButton, type KeyboardRow } from '../bot/telegram';
import type { Env } from '../types';

/** Outbox rows are inserted atomically with game state, never after the fact. */
export async function deliverMilitaryMessage(db: Db, env: Env, id: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN) return 'pending';
  const claim = uuid();
  const row = await db.first<{ chat_id: string; text: string; keyboard_json: string | null; attempts: number }>(sql`UPDATE military_message_outbox
    SET status='sending',claim_token=${claim},claimed_at=${now},attempts=attempts+1
    WHERE id=${id} AND status='pending' AND next_attempt_at<=${now} RETURNING chat_id,text,keyboard_json,attempts`);
  if (!row) {
    const prior = await db.first<{ status: string }>(sql`SELECT status FROM military_message_outbox WHERE id=${id}`);
    return prior?.status === 'delivered' ? 'delivered' : prior?.status === 'unknown' ? 'unknown' : 'pending';
  }
  let message: { message_id?: number } | null;
  try {
    const inline = row.keyboard_json ? JSON.parse(row.keyboard_json) as KeyboardRow<InlineKeyboardButton>[] : undefined;
    message = await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(row.chat_id, row.text,
      { disablePreview: true, parseMode: 'none', ...(inline ? { inline } : {}) }) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } }).payload;
    const rejected = payload?.ok === false; const status = rejected ? 'pending' : 'unknown';
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600,60 * 2 ** Math.min(Math.max(0,Number(row.attempts)-1),6)));
    await db.run(sql`UPDATE military_message_outbox SET status=${status},next_attempt_at=${now+delay},last_error=${rejected ? 'telegram_rejected' : 'transport_unknown'}
      WHERE id=${id} AND claim_token=${claim} AND status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE military_message_outbox SET status='unknown',last_error='missing_message_id' WHERE id=${id} AND claim_token=${claim} AND status='sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE military_message_outbox SET status='delivered',message_id=${messageId},last_error=NULL
    WHERE id=${id} AND claim_token=${claim} AND status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepMilitaryMessages(db: Db, env: Env, now = nowSeconds()) {
  await db.run(sql`UPDATE military_message_outbox SET status='unknown',last_error='interrupted' WHERE status='sending' AND claimed_at<=${now-300}`);
  if (!env.BOT_TOKEN) return 0;
  const rows = await db.all<{ id: string }>(sql`SELECT id FROM military_message_outbox WHERE status='pending' AND next_attempt_at<=${now} ORDER BY created_at,id LIMIT 25`);
  for (const row of rows) await deliverMilitaryMessage(db,env,row.id,now);
  return rows.length;
}
