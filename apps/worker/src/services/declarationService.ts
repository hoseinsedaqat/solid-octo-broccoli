import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ApiError } from '../core/errors';
import type { NationRow } from '../db/queries';
import { publishToChannel } from './channelService';
import { notify } from './notificationService';
import { audit } from './auditService';
import type { Env } from '../types';
import { escapeHtml } from '../bot/telegram';

export interface DeclaredWar {
  declarationId: number;
  target: NationRow;
}

/** «⚔️ اعلام جنگ»: ثبت وضعیت جنگ (رابطهٔ دشمن) میان دو کشور + انتشار در کانال رسمی */
export async function declareWar(
  db: Db,
  env: Env,
  attacker: NationRow,
  targetNationId: number,
  description: string,
  actor: { userId: number; telegramId: number },
): Promise<DeclaredWar> {
  const text = description.trim().slice(0, 500);
  if (text.length < 3) throw ApiError.validation('شرح اعلام جنگ را بنویسید (حداقل ۳ حرف).');
  if (attacker.id === targetNationId) throw ApiError.forbidden('اعلام جنگ به کشور خود امکان‌پذیر نیست.');
  if (attacker.status !== 'active') throw ApiError.forbidden('کشور شما در وضعیت فعال نیست.');

  const target = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${targetNationId}`);
  if (!target || target.status === 'dissolved') throw ApiError.notFound('کشور هدف یافت نشد.');
  if (target.status !== 'active') throw ApiError.forbidden('این کشور در حال حاضر قابل اعلام جنگ نیست.');

  // اعلام جنگ تکراری → ممنوع
  const existing = await db.first<{ id: number }>(
    sql`SELECT id FROM diplomatic_relations WHERE nation_id = ${attacker.id} AND other_nation_id = ${target.id} AND status = 'enemy'`,
  );
  if (existing) throw ApiError.conflict('این کشور همین حالا هم در وضعیت جنگ با شماست.');

  const at = nowSeconds();
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO war_declarations (attacker_nation_id, target_nation_id, attacker_name, attacker_flag, target_name, target_flag, description, created_at)
         VALUES (${attacker.id}, ${target.id}, ${attacker.name}, ${attacker.flag}, ${target.name}, ${target.flag}, ${text}, ${at})
         RETURNING id`,
  );
  const declarationId = Number(row?.id ?? 0);

  // وضعیت جنگ برای هر دو کشور ثبت می‌شود
  await db.batch([
    sql`INSERT INTO diplomatic_relations (nation_id, other_nation_id, status, note, created_at, updated_at)
         VALUES (${attacker.id}, ${target.id}, 'enemy', ${`اعلام جنگ: ${text.slice(0, 120)}`}, ${at}, ${at})
         ON CONFLICT (nation_id, other_nation_id) DO UPDATE SET status = 'enemy', note = excluded.note, updated_at = excluded.updated_at`,
    sql`INSERT INTO diplomatic_relations (nation_id, other_nation_id, status, note, created_at, updated_at)
         VALUES (${target.id}, ${attacker.id}, 'enemy', ${`اعلان جنگ از سوی ${attacker.name}`}, ${at}, ${at})
         ON CONFLICT (nation_id, other_nation_id) DO UPDATE SET status = 'enemy', note = excluded.note, updated_at = excluded.updated_at`,
    sql`UPDATE nations SET at_war_since = COALESCE(at_war_since, ${at}), updated_at = ${at} WHERE id IN (${attacker.id}, ${target.id})`,
    sql`UPDATE nations SET wars_count = wars_count + 1, updated_at = ${at} WHERE id IN (${attacker.id}, ${target.id})`,
  ]);

  await notify(db, {
    nationId: target.id,
    kind: 'war',
    title: '⚔️ اعلان جنگ',
    body: `${attacker.name} رسماً به کشور شما اعلام جنگ کرد.`,
    data: { declarationId },
  });

  await publishToChannel(db, env, {
    kind: 'war',
    title: '⚔️ اعلام جنگ انجام شد!',
    body: [
      `کشور ${attacker.flag} <b>${escapeHtml(attacker.name)}</b> به‌طور رسمی به کشور ${target.flag} <b>${escapeHtml(target.name)}</b> اعلام جنگ کرد 💣`,
      '',
      `📰 شرح:`,
      escapeHtml(text),
      '',
      `⚔️ ${attacker.flag} ${attacker.name} مقابل ${target.flag} ${target.name} ⚔️`,
    ].join('\n'),
    nationId: attacker.id,
    targetNationId: target.id,
  });

  await audit(db, { actor, action: 'war.declare', targetType: 'war_declaration', targetId: declarationId, after: { attackerId: attacker.id, targetId: target.id, description: text } });

  return { declarationId, target };
}

export interface AtWarNation {
  id: number;
  name: string;
  flag: string;
  leaderName: string;
  since: number;
}

export async function listAtWarNations(db: Db, nationId: number): Promise<AtWarNation[]> {
  const rows = await db.all<AtWarNation>(
    sql`SELECT n.id, n.name, n.flag, n.leader_name AS leaderName, COALESCE(n.at_war_since, r.updated_at) AS since
          FROM diplomatic_relations r JOIN nations n ON n.id = r.other_nation_id
         WHERE r.nation_id = ${nationId} AND r.status = 'enemy' AND n.status <> 'dissolved'
         ORDER BY since DESC`,
  );
  return rows.map((r) => ({ ...r, since: Number(r.since) }));
}

/** «🕊️ اعلام صلح»: حذف وضعیت جنگ میان دو کشور + انتشار در کانال */
export async function declarePeace(db: Db, env: Env, nation: NationRow, otherNationId: number, actor: { userId: number; telegramId: number }) {
  const rel = await db.first<{ status: string }>(
    sql`SELECT status FROM diplomatic_relations WHERE nation_id = ${nation.id} AND other_nation_id = ${otherNationId}`,
  );
  if (!rel || rel.status !== 'enemy') throw ApiError.validation('با این کشور در وضعیت جنگ نیستید.');
  const other = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${otherNationId}`);
  if (!other) throw ApiError.notFound('کشور مقابل یافت نشد.');

  const at = nowSeconds();
  await db.batch([
    sql`UPDATE diplomatic_relations SET status = 'peace_treaty', note = 'صلح اعلام شد', updated_at = ${at}
         WHERE (nation_id = ${nation.id} AND other_nation_id = ${other.id}) OR (nation_id = ${other.id} AND other_nation_id = ${nation.id})`,
    sql`UPDATE nations SET at_war_since = NULL, updated_at = ${at} WHERE id IN (${nation.id}, ${other.id})
         AND NOT EXISTS (SELECT 1 FROM diplomatic_relations r WHERE r.nation_id = nations.id AND r.status = 'enemy')`,
  ]);

  await notify(db, {
    nationId: other.id,
    kind: 'alliance',
    title: '🕊️ صلح برقرار شد',
    body: `${nation.name} اعلام صلح کرد؛ جنگ میان دو کشور پایان یافت.`,
  });

  await publishToChannel(db, env, {
    kind: 'alliance',
    title: '🕊️ اعلام صلح!',
    body: [
      `کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> و کشور ${other.flag} <b>${escapeHtml(other.name)}</b> به‌طور رسمی صلح اعلام کردند.`,
      '',
      `🕊️ جنگ میان این دو کشور پایان یافت.`,
    ].join('\n'),
    nationId: nation.id,
    targetNationId: other.id,
  });

  await audit(db, { actor, action: 'war.peace', targetType: 'nation', targetId: other.id, after: { nationId: nation.id, otherNationId: other.id } });
  return { other };
}
