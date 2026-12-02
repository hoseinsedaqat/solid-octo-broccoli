import { MEDIA_BUILD_SECONDS, MEDIA_PROJECTS, mediaProjectDef, type MediaProjectCategory } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { humanDuration, nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import type { Env } from '../types';
import { TelegramApi } from '../bot/telegram';

interface ProjectRow {
  id: string; project_key: string; category: MediaProjectCategory; name_fa: string; emoji: string;
  cost: number; daily_income: number; unique_limit: number; status: 'building' | 'active';
  started_at: number; completes_at: number; activated_at: number | null;
}

export async function mediaProjectsState(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>) {
  await sweepNationMediaProjects(db, nationId, now, env);
  const rows = await db.all<ProjectRow>(sql`SELECT id, project_key, category, name_fa, emoji, cost, daily_income, unique_limit,
    status, started_at, completes_at, activated_at FROM media_projects WHERE nation_id = ${nationId} ORDER BY started_at, id`);
  const items = MEDIA_PROJECTS.map((p) => {
    const matches = rows.filter((r) => r.project_key === p.key);
    return { ...p, active: matches.filter((r) => r.status === 'active').length,
      building: matches.filter((r) => r.status === 'building').length,
      nextCompletionAt: matches.filter((r) => r.status === 'building').reduce<number | null>((a, r) => a === null ? Number(r.completes_at) : Math.min(a, Number(r.completes_at)), null) };
  });
  return {
    projects: rows.map((r) => ({ id: r.id, key: r.project_key, category: r.category, nameFa: r.name_fa, emoji: r.emoji,
      status: r.status, dailyIncome: Number(r.daily_income), completesAt: Number(r.completes_at),
      remainingSeconds: r.status === 'building' ? Math.max(0, Number(r.completes_at) - now) : 0 })),
    items,
    dailyIncome: rows.filter((r) => r.status === 'active').reduce((n, r) => n + Number(r.daily_income), 0),
  };
}

/** Spend and start using the exact one-use, player-bound preview in the same batch. */
export async function startMediaProject(db: Db, nation: NationRow, key: string,
  actor: { userId: number; telegramId: number }, token: string, now = nowSeconds()) {
  const def = mediaProjectDef(key);
  if (!def || !/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('پروژه یا پیش‌نمایش نامعتبر است.');
  const id = uuid(); const txKey = `media:${nation.id}:${token}`;
  let result: Awaited<ReturnType<Db['batch']>>;
  try {
    result = await db.batch([
      sql`INSERT INTO media_projects (id, nation_id, project_key, category, name_fa, emoji, cost, daily_income,
        unique_limit, status, started_at, completes_at)
        SELECT ${id}, n.id, ${def.key}, ${def.category}, ${def.nameFa}, ${def.emoji}, ${def.cost}, ${def.dailyIncome},
          ${def.unique ? 1 : 0}, 'building', ${now}, ${now + MEDIA_BUILD_SECONDS}
        FROM nations n WHERE n.id = ${nation.id} AND n.owner_user_id = ${actor.userId} AND n.status NOT IN ('dissolved','banned','frozen')
          AND n.treasury >= ${def.cost}
          AND (${def.unique ? 1 : 0} = 0 OR NOT EXISTS (SELECT 1 FROM media_projects WHERE nation_id = n.id AND project_key = ${def.key}))
          AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.nation_id = n.id
            AND f.state = 'media:confirm' AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data)
            AND json_extract(f.data, '$.token') = ${token} AND json_extract(f.data, '$.key') = ${def.key}) RETURNING id`,
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
        reference_type, reason, created_by_user_id, meta, created_at)
        SELECT ${uuid()}, n.id, 'purchase', -p.cost, n.treasury, n.treasury - p.cost, 'coin', ${txKey}, 'media_project',
          ${`شروع ساخت ${def.nameFa}`}, ${actor.userId}, json_object('projectId', p.id, 'projectKey', p.project_key, 'durationSeconds', ${MEDIA_BUILD_SECONDS}), ${now}
        FROM media_projects p JOIN nations n ON n.id = p.nation_id WHERE p.id = ${id}`,
      sql`UPDATE nations SET treasury = (SELECT balance_after FROM transactions WHERE idempotency_key = ${txKey}), updated_at = ${now}
        WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM media_projects WHERE id = ${id})`,
      sql`UPDATE nation_economy SET total_spent = total_spent + ${def.cost}, updated_at = ${now}
        WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM media_projects WHERE id = ${id})`,
      sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
        SELECT ${actor.userId}, ${actor.telegramId}, 'media.project_started', 'nation', ${nation.id}, meta, ${now}
        FROM transactions WHERE idempotency_key = ${txKey}`,
      sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id} AND state = 'media:confirm'
        AND json_valid(data) AND json_extract(data, '$.token') = ${token} AND EXISTS (SELECT 1 FROM media_projects WHERE id = ${id})`,
    ]);
  } catch (err) {
    if (/UNIQUE constraint failed: media_projects/i.test(String(err))) throw ApiError.conflict('این پروژه قبلاً ساخته شده یا در حال ساخت است.');
    throw err;
  }
  if (!result[0]?.results?.length) throw ApiError.conflict('خزانه، مالکیت یا پیش‌نمایش تغییر کرده یا سقف ساخت پر شده است.');
  const current = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  return { id, def, treasury: Number(current?.treasury ?? 0), completesAt: now + MEDIA_BUILD_SECONDS };
}

/** Activate exactly once and atomically queue one private completion notification. */
export async function completeMediaProject(db: Db, id: string, now = nowSeconds(), env?: Partial<Env>): Promise<boolean> {
  const completion = uuid();
  const result = await db.batch([
    sql`UPDATE media_projects SET status = 'active', activated_at = completes_at, completion_key = ${completion},
      delivery_telegram_id = (SELECT u.telegram_user_id FROM nations n JOIN users u ON u.id = n.owner_user_id WHERE n.id = media_projects.nation_id),
      delivery_status = CASE WHEN EXISTS (SELECT 1 FROM nations n JOIN users u ON u.id = n.owner_user_id
        WHERE n.id = media_projects.nation_id AND u.telegram_user_id IS NOT NULL) THEN 'pending' ELSE NULL END,
      delivery_next_at = ${now}
      WHERE id = ${id} AND status = 'building' AND completes_at <= ${now} RETURNING id`,
    sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, data, is_read, created_at)
      SELECT p.nation_id, n.owner_user_id, 'build', '🎬 پروژه تکمیل شد',
        p.emoji || ' ' || p.name_fa || ' تکمیل شد؛ درآمد روزانه: ' || p.daily_income || ' دلار.',
        json_object('mediaProjectId', p.id), 0, ${now} FROM media_projects p JOIN nations n ON n.id = p.nation_id
      WHERE p.id = ${id} AND p.completion_key = ${completion}`,
    sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, created_at)
      SELECT 'media.project_completed', 'nation', nation_id,
        json_object('projectId', id, 'projectKey', project_key, 'dailyIncome', daily_income), ${now}
      FROM media_projects WHERE id = ${id} AND completion_key = ${completion}`,
  ]);
  const completed = Boolean(result[0]?.results?.length);
  if (completed && env?.BOT_TOKEN) {
    try { await deliverMediaProjectNotice(db, env, id, now); }
    catch (err) { console.error('[media] اعلان تکمیل در صف باقی ماند:', err instanceof Error ? err.message : err); }
  }
  return completed;
}

export async function sweepNationMediaProjects(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>): Promise<number> {
  const due = await db.all<{ id: string }>(sql`SELECT id FROM media_projects WHERE nation_id = ${nationId}
    AND status = 'building' AND completes_at <= ${now} ORDER BY completes_at, id LIMIT 100`);
  let completed = 0;
  for (const row of due) if (await completeMediaProject(db, row.id, now, env)) completed++;
  return completed;
}
export async function sweepMediaProjects(db: Db, now = nowSeconds(), env?: Partial<Env>): Promise<number> {
  const due = await db.all<{ id: string }>(sql`SELECT id FROM media_projects WHERE status = 'building' AND completes_at <= ${now}
    ORDER BY completes_at, id LIMIT 100`);
  let completed = 0;
  for (const row of due) if (await completeMediaProject(db, row.id, now, env)) completed++;
  return completed;
}

/** Telegram cannot de-duplicate sendMessage: ambiguous failures require review, never auto-replay. */
export async function deliverMediaProjectNotice(db: Db, env: Partial<Env>, id: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN) return 'pending';
  const claim = uuid();
  const row = await db.first<{ delivery_telegram_id: number; name_fa: string; emoji: string; daily_income: number; delivery_attempts: number }>(
    sql`UPDATE media_projects SET delivery_status = 'sending', delivery_claim = ${claim}, delivery_claimed_at = ${now}, delivery_attempts = delivery_attempts + 1
      WHERE id = ${id} AND delivery_status = 'pending' AND delivery_telegram_id IS NOT NULL AND delivery_next_at <= ${now}
      RETURNING delivery_telegram_id, name_fa, emoji, daily_income, delivery_attempts`);
  if (!row) {
    const p = await db.first<{ delivery_status: string }>(sql`SELECT delivery_status FROM media_projects WHERE id = ${id}`);
    return p?.delivery_status === 'delivered' ? 'delivered' : p?.delivery_status === 'unknown' ? 'unknown' : 'pending';
  }
  const text = `${row.emoji} پروژه «${row.name_fa}» تکمیل و فعال شد.\nدرآمد روزانه: ${Number(row.daily_income).toLocaleString('en-US')} دلار\nشناسه پروژه: ${id}`;
  let msg: { message_id?: number } | null;
  try {
    msg = await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(Number(row.delivery_telegram_id), text, { parseMode: 'none', disablePreview: true }) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } })?.payload;
    const rejected = payload?.ok === false;
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.delivery_attempts) - 1), 6)));
    const status = rejected ? 'pending' : 'unknown';
    await db.run(sql`UPDATE media_projects SET delivery_status = ${status}, delivery_next_at = ${now + delay},
      delivery_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'} WHERE id = ${id} AND delivery_claim = ${claim}
      AND delivery_status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(msg?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE media_projects SET delivery_status = 'unknown', delivery_error = 'missing_message_id'
      WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE media_projects SET delivery_status = 'delivered', delivery_message_id = ${messageId}, delivery_error = NULL
    WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepMediaProjectNotices(db: Db, env: Partial<Env>, now = nowSeconds()): Promise<number> {
  await db.run(sql`UPDATE media_projects SET delivery_status = 'unknown', delivery_error = 'interrupted'
    WHERE delivery_status = 'sending' AND delivery_claimed_at <= ${now - 300}`);
  if (!env.BOT_TOKEN) return 0;
  const rows = await db.all<{ id: string }>(sql`SELECT id FROM media_projects WHERE delivery_status = 'pending' AND delivery_next_at <= ${now}
    ORDER BY delivery_next_at, id LIMIT 25`);
  for (const row of rows) await deliverMediaProjectNotice(db, env, row.id, now);
  return rows.length;
}

/** Compact asset list includes every category and distinguishes active and in-progress projects. */
export async function mediaAssetLines(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>): Promise<string[]> {
  const state = await mediaProjectsState(db, nationId, now, env);
  if (!state.projects.length) return [];
  const lines = ['🎬 <b>پروژه‌های بازی و فیلم</b>'];
  for (const item of state.items.filter((i) => i.active || i.building)) {
    lines.push(`• ${item.emoji} ${item.nameFa}: ${item.active} فعال${item.building ? `، ${item.building} در حال ساخت (${humanDuration(Math.max(0, Number(item.nextCompletionAt) - now))})` : ''}`);
  }
  lines.push(`💵 درآمد روزانه پروژه‌ها: <b>${state.dailyIncome.toLocaleString('en-US')}$</b>`);
  return lines;
}
