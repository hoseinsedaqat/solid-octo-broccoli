import { MAX_STATEMENT_CHARS, STATEMENT_STATUS_LABELS_FA, type StatementStatus } from '@ww/shared';
import type { Db } from '../core/db';
import type { Env } from '../types';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso, faDateLong, faTimeShort } from '../core/format';
import { uuid } from '../core/ids';
import type { SettingsBundle } from '../core/settings';
import { type NationRow } from '../db/queries';
import { flagPhotoUrl } from './mediaService';

export interface CreateStatementInput {
  text: string;
  via?: 'bot' | 'webapp' | 'admin';
}

function sanitize(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .trim()
    .slice(0, MAX_STATEMENT_CHARS);
}

export function validateStatement(text: string): string {
  const clean = sanitize(text ?? '');
  if (clean.length < 10) throw ApiError.validation('متن بیانیه باید حداقل ۱۰ نویسه باشد.');
  if (clean.length > MAX_STATEMENT_CHARS) throw ApiError.validation(`حداکثر طول بیانیه ${MAX_STATEMENT_CHARS} نویسه است.`);
  return clean;
}

/**
 * عنوان رسمی بیانیه — مطابق مشخصات: هیچ ایموجی/عکس پرچم داخل متن تکرار نمی‌شود؛
 * پرچم فقط به‌صورت تصویر واقعی در ابتدای پیام (کپشن عکس) نمایش داده می‌شود.
 */
export function statementTitleFa(name: string): string {
  return `بیانیه رسمی کشور ${name}`;
}

/** بدنهٔ بیانیه برای کانال رسمی — نام کشور (بدون پرچم) + تاریخ + ساعت + متن */
export function statementChannelBodyFa(nation: { name: string; leader_name: string }, text: string, at: number): string {
  return [
    `<b>${escapeHtml(nation.name)}</b> — ${escapeHtml(nation.leader_name)}`,
    `📅 تاریخ: ${faDateLong(at)} · ⏰ ساعت: ${faTimeShort(at)}`,
    '',
    escapeHtml(text),
  ].join('\n');
}

/** بدنهٔ بیانیه برای جدول announcements (بدون تگ HTML، بدون پرچم تکراری) */
export function statementFeedBodyFa(nation: { name: string; leader_name: string }, text: string, at: number): string {
  return [
    `${nation.name} — ${nation.leader_name}`,
    `📅 تاریخ: ${faDateLong(at)} · ⏰ ساعت: ${faTimeShort(at)}`,
    '',
    text,
  ].join('\n');
}

/**
 * رسانهٔ بیانیه: عکس واقعی پرچم کشور (خودکار از پرچم ایموجی ثبت‌شدهٔ کشور) —
 * اگر نتوان تصویر ساخت/پایه تنظیم نباشد null → ارسال متن‌محور (هرگز شکست نمی‌خورد).
 */
function statementFlagMedia(env: Env, flag: string) {
  const url = flagPhotoUrl(env, flag);
  return url ? { kind: 'photo' as const, urls: [url] } : null;
}

/**
 * Publish flow (design doc §13): the bot first shows a preview, only the
 * confirmed text reaches this function. If the admin enabled moderation the
 * statement becomes `pending_review` and is not shown in the news feed.
 */
export async function createStatement(
  db: Db,
  nation: NationRow,
  input: CreateStatementInput,
  settings: SettingsBundle,
  actor: { userId: number; telegramId: number },
  env?: Env,
  opts: { draftToken?: string } = {},
) {
  if (!settings.features.statementsEnabled) throw ApiError.disabled('بیانیه‌ها');
  if (nation.status === 'banned' || nation.status === 'frozen') throw ApiError.forbidden('امکان انتشار بیانیه برای این کشور وجود ندارد.');
  const text = validateStatement(input.text);

  const needsReview = settings.features.statementsRequireApproval;
  const status: StatementStatus = needsReview ? 'pending_review' : 'published';
  const at = nowSeconds();

  const statementUuid = uuid();
  const draftToken = opts.draftToken ?? null;
  if (draftToken !== null && !/^[a-z0-9]{16}$/.test(draftToken)) throw ApiError.conflict('پیش‌نمایش بیانیه قدیمی است.');
  // The statement, feed item, audit, optional notification and consumption of
  // the exact bot preview are one D1 transaction. Failed inserts leave the
  // preview retryable; concurrent confirmations cannot create two statements.
  const stmts = [
    sql`INSERT INTO statements (uuid, nation_id, leader_snapshot, text, status, published_at, created_via, created_at, updated_at)
         SELECT ${statementUuid}, ${nation.id}, ${nation.leader_name}, ${text}, ${status}, ${status === 'published' ? at : null},
                ${input.via ?? 'bot'}, ${at}, ${at}
          WHERE ${draftToken} IS NULL OR EXISTS (
            SELECT 1 FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id}
              AND state = 'stmt:confirm' AND (expires_at IS NULL OR expires_at > ${at})
              AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${draftToken}
          ) RETURNING id`,
    sql`INSERT INTO announcements (kind, title, body, audience, nation_id, statement_id, is_active, created_at)
         SELECT 'statement', ${statementTitleFa(nation.name).slice(0, 120)}, ${statementFeedBodyFa(nation, text, at)},
                'global', ${nation.id}, id, ${status === 'published' ? 1 : 0}, ${at}
           FROM statements WHERE uuid = ${statementUuid} RETURNING id`,
  ];
  if (status === 'pending_review') {
    stmts.push(sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, is_read, created_at)
         SELECT n.id, n.owner_user_id, 'statement', 'بیانیه در انتظار بررسی',
                'بیانیه شما ثبت شد و پس از تأیید مدیر منتشر می‌شود.', 0, ${at}
           FROM nations n JOIN statements s ON s.nation_id = n.id WHERE s.uuid = ${statementUuid}`);
  }
  stmts.push(sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
       SELECT ${actor.userId}, ${actor.telegramId}, 'statement.create', 'statement', id,
              json_object('status', ${status}, 'length', ${text.length}), ${at}
         FROM statements WHERE uuid = ${statementUuid}`);
  if (draftToken !== null) {
    stmts.push(sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id} AND state = 'stmt:confirm'
         AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${draftToken}
         AND EXISTS (SELECT 1 FROM statements WHERE uuid = ${statementUuid})`);
  }
  const results = await db.batch(stmts);
  const statementId = Number((results[0]?.results?.[0] as { id?: number } | undefined)?.id ?? 0);
  const announcementId = Number((results[1]?.results?.[0] as { id?: number } | undefined)?.id ?? 0);
  if (!statementId) throw ApiError.conflict('پیش‌نمایش بیانیه تغییر کرده یا قبلاً ثبت شده است.');

  if (status === 'published' && env) {
    try {
      const { publishToChannel } = await import('./channelService');
      const media = statementFlagMedia(env, nation.flag);
      // Telegram is external; this check narrows, but cannot eliminate, a race
      // with an owner removing a post already sent or in flight.
      const stillPublished = await db.first<{ id: number }>(
        sql`SELECT id FROM statements WHERE id = ${statementId} AND status = 'published'`,
      );
      if (stillPublished) await publishToChannel(db, env, {
        kind: 'statement',
        title: statementTitleFa(nation.name),
        body: statementChannelBodyFa(nation, text, at),
        nationId: nation.id,
        statementId,
        media,
        existingAnnouncementId: announcementId,
        mediaOverflowText: statementFeedBodyFa(nation, text, at),
      });
    } catch (err) {
      // The D1 batch is already committed; do not report its success as a
      // failed statement merely because the subsequent external delivery failed.
      console.error('[statement] channel publish failed', err);
    }
  }
  return { statementId, status, statusLabelFa: STATEMENT_STATUS_LABELS_FA[status], preview: text };
}

export async function listMyStatements(db: Db, nationIds: number[], limit = 30) {
  if (nationIds.length === 0) return [];
  const rows = await db.all<Record<string, unknown>>(
    sql`SELECT s.*, n.name AS nation_name, n.flag AS flag
          FROM statements s JOIN nations n ON n.id = s.nation_id
         WHERE s.nation_id IN (${nationIds}) AND s.status <> 'removed'
         ORDER BY s.id DESC LIMIT ${Math.min(100, Math.max(1, limit))}`,
  );
  return rows.map(mapStatement);
}

export function mapStatement(r: Record<string, unknown>) {
  const status = String(r.status) as StatementStatus;
  return {
    id: Number(r.id),
    nationId: Number(r.nation_id),
    nationName: String(r.nation_name ?? ''),
    flag: String(r.flag ?? ''),
    leaderName: String(r.leader_snapshot ?? ''),
    text: String(r.text),
    status,
    statusLabelFa: STATEMENT_STATUS_LABELS_FA[status] ?? status,
    createdAt: toIso(Number(r.created_at)),
    publishedAt: toIso(r.published_at === null ? null : Number(r.published_at)),
    reviewNote: (r.review_note as string) ?? null,
  };
}

/** Player cancellation is conditional on the exact status they observed. */
export async function cancelStatement(db: Db, statementId: number, nationIds: number[]) {
  const row = await db.first<{ id: number; status: string; nation_id: number; review_token: string | null }>(
    sql`SELECT id, status, nation_id, review_token FROM statements WHERE id = ${statementId}`,
  );
  if (!row) throw ApiError.notFound('بیانیه یافت نشد.');
  if (!nationIds.includes(row.nation_id)) throw ApiError.forbidden('این بیانیه متعلق به شما نیست.');
  if (row.status !== 'published' && row.status !== 'pending_review') throw ApiError.conflict('این بیانیه قابل لغو نیست.');
  const token = uuid();
  const status = row.status === 'published' ? 'removed' : 'draft';
  const results = await db.batch([
    sql`UPDATE statements SET status = ${status}, review_token = ${token}, updated_at = ${nowSeconds()}
         WHERE id = ${statementId} AND status = ${row.status} AND review_token IS ${row.review_token} RETURNING id`,
    sql`UPDATE announcements SET is_active = 0 WHERE statement_id = ${statementId}
         AND EXISTS (SELECT 1 FROM statements WHERE id = ${statementId} AND review_token = ${token})`,
  ]);
  if (!results[0]?.results?.length) throw ApiError.conflict('وضعیت بیانیه تغییر کرده است؛ دوباره بررسی کنید.');
  return { status };
}

/* ---------------------------------- admin ---------------------------------- */

export async function adminListStatements(db: Db, filter: { status?: string | null; search?: string | null; limit?: number; offset?: number } = {}) {
  const limit = Math.min(100, Math.max(1, filter.limit ?? 30));
  const offset = Math.max(0, filter.offset ?? 0);
  const where: string[] = [];
  const bindings: unknown[] = [];
  if (filter.status && filter.status !== 'all') {
    where.push('s.status = ?');
    bindings.push(filter.status);
  }
  if (filter.search) {
    where.push('(s.text LIKE ? OR n.name LIKE ?)');
    bindings.push(`%${filter.search}%`, `%${filter.search}%`);
  }
  const rows = await db.all<Record<string, unknown>>({
    sql: `SELECT s.*, n.name AS nation_name, n.flag AS flag
            FROM statements s JOIN nations n ON n.id = s.nation_id
           ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY s.id DESC LIMIT ? OFFSET ?`,
    bindings: [...bindings, limit, offset],
  });
  const counts = await db.all<{ status: string; c: number }>(sql`SELECT status, COUNT(*) AS c FROM statements GROUP BY status`);
  return { rows: rows.map(mapStatement), counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.c)])) };
}

export async function adminReviewStatement(
  db: Db,
  statementId: number,
  decision: 'approve' | 'reject' | 'remove',
  note: string | null,
  actor: { userId: number; telegramId: number },
  env?: Env,
) {
  const row = await db.first<{ id: number; nation_id: number; status: string; text: string; review_token: string | null }>(
    sql`SELECT id, nation_id, status, text, review_token FROM statements WHERE id = ${statementId}`,
  );
  if (!row) throw ApiError.notFound('بیانیه یافت نشد.');
  const next = decision === 'approve' ? 'published' : decision === 'reject' ? 'rejected' : 'removed';
  if (row.status === next) return { status: next }; // idempotent repeat, no second post
  const expected = decision === 'remove' ? 'published' : 'pending_review';
  if (row.status !== expected) throw ApiError.conflict('این تصمیم برای وضعیت فعلی بیانیه مجاز نیست.');

  const at = nowSeconds();
  const token = uuid();
  // Every write after the conditional state change is guarded by its unique
  // token. Two reviewers, or a reviewer and the owner, cannot activate a feed
  // item or create a rejection notification for a losing decision.
  const stmts = [
    sql`UPDATE statements SET status = ${next}, published_at = CASE WHEN ${decision} = 'approve' THEN ${at} ELSE published_at END,
           review_note = ${note}, reviewed_by = ${actor.userId}, reviewed_at = ${at}, updated_at = ${at}, review_token = ${token}
         WHERE id = ${statementId} AND status = ${expected} AND review_token IS ${row.review_token} RETURNING id`,
    sql`UPDATE announcements SET is_active = ${decision === 'approve' ? 1 : 0}
         WHERE statement_id = ${statementId}
           AND EXISTS (SELECT 1 FROM statements WHERE id = ${statementId} AND review_token = ${token})`,
  ];
  if (decision === 'reject') {
    stmts.push(sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, is_read, created_at)
         SELECT ${row.nation_id}, owner_user_id, 'statement', 'بیانیه رد شد', ${`یادداشت مدیر: ${note ?? '-'}`}, 0, ${at}
           FROM nations WHERE id = ${row.nation_id}
             AND EXISTS (SELECT 1 FROM statements WHERE id = ${statementId} AND review_token = ${token})`);
  }
  stmts.push(sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, reason, created_at)
       SELECT ${actor.userId}, ${actor.telegramId}, ${`statement.${decision}`}, 'statement', ${statementId}, ${note}, ${at}
         WHERE EXISTS (SELECT 1 FROM statements WHERE id = ${statementId} AND review_token = ${token})`);
  const results = await db.batch(stmts);
  if (!results[0]?.results?.length) {
    const current = await db.first<{ status: string }>(sql`SELECT status FROM statements WHERE id = ${statementId}`);
    if (current?.status === next) return { status: next };
    throw ApiError.conflict('وضعیت بیانیه هم‌زمان تغییر کرد؛ دوباره بررسی کنید.');
  }

  if (decision === 'approve' && env) {
    // The channel is an external service, not part of the D1 transaction.
    // Recheck immediately before sending; removal from the feed cannot retract
    // a Telegram post already sent (or one that is in flight).
    try {
      const nation = await db.first<{ name: string; flag: string; leader_name: string }>(
        sql`SELECT name, flag, leader_name FROM nations WHERE id = ${row.nation_id}`,
      );
      const { publishToChannel } = await import('./channelService');
      const media = nation ? statementFlagMedia(env, nation.flag) : null;
      const announcement = await db.first<{ id: number }>(sql`SELECT id FROM announcements WHERE statement_id = ${statementId} ORDER BY id LIMIT 1`);
      const stillPublished = await db.first<{ id: number }>(
        sql`SELECT id FROM statements WHERE id = ${statementId} AND status = 'published' AND review_token = ${token}`,
      );
      if (stillPublished) {
        await publishToChannel(db, env, {
          kind: 'statement',
          title: statementTitleFa(nation?.name ?? ''),
          body: statementChannelBodyFa({ name: nation?.name ?? '', leader_name: nation?.leader_name ?? '' }, row.text, at),
          nationId: row.nation_id,
          statementId,
          media,
          existingAnnouncementId: announcement?.id,
          mediaOverflowText: statementFeedBodyFa({ name: nation?.name ?? '', leader_name: nation?.leader_name ?? '' }, row.text, at),
        });
      }
    } catch (err) {
      console.error('[statement] channel publish failed', err);
    }
  }
  return { status: next };
}

function escapeHtml(v: string): string {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
