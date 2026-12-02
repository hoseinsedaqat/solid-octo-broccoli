import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import type { Env } from '../types';
import type { NationRow } from '../db/queries';
import { deliverMilitaryMessage } from './militaryOutboxService';

type Actor = { userId: number; telegramId: number };
export async function canLandAttack(db: Db, attackerId: number, targetId: number) {
  return Boolean(await db.first(sql`SELECT 1 FROM land_attack_routes WHERE attacker_nation_id=${attackerId} AND target_nation_id=${targetId} LIMIT 1`));
}
export async function listBaseRelations(db: Db, nationId: number) {
  return db.all<{ id: string; status: string; guest_nation_id: number; host_nation_id: number; guest_name: string; guest_flag: string; host_name: string; host_flag: string; valid_owner: number }>(
    sql`SELECT b.id,b.status,b.guest_nation_id,b.host_nation_id,g.name AS guest_name,g.flag AS guest_flag,h.name AS host_name,h.flag AS host_flag,
      CASE WHEN b.guest_user_id=g.owner_user_id AND b.host_user_id=h.owner_user_id AND g.status NOT IN ('banned','dissolved') AND h.status NOT IN ('banned','dissolved') THEN 1 ELSE 0 END AS valid_owner
    FROM military_bases b JOIN nations g ON g.id=b.guest_nation_id JOIN nations h ON h.id=b.host_nation_id
    WHERE (b.guest_nation_id=${nationId} OR b.host_nation_id=${nationId}) AND b.status IN ('pending','active') ORDER BY b.created_at DESC,b.id`);
}

/** A request reserves one of the guest's three slots until it is answered. */
export async function requestBase(db: Db, env: Env, guest: NationRow, actor: Actor, hostId: number, token: string, now = nowSeconds()) {
  if (!Number.isSafeInteger(hostId) || hostId <= 0 || hostId === guest.id || !/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('درخواست پایگاه نامعتبر است.');
  const id = uuid(); const event = `base:request:${id}`;
  const keyboard = JSON.stringify([[{ text:'✅ پذیرش پایگاه',callback_data:`base:accept:${id}` },{ text:'❌ رد درخواست',callback_data:`base:reject:${id}` }]]);
  const result = await db.batch([
    sql`INSERT OR IGNORE INTO military_bases (id,guest_nation_id,host_nation_id,guest_user_id,host_user_id,request_token,status,created_at)
      SELECT ${id},g.id,h.id,g.owner_user_id,h.owner_user_id,${token},'pending',${now}
      FROM nations g JOIN nations h ON h.id=${hostId} JOIN users gu ON gu.id=g.owner_user_id JOIN users hu ON hu.id=h.owner_user_id
      WHERE g.id=${guest.id} AND g.owner_user_id=${actor.userId} AND g.status='active' AND h.status='active' AND g.id<>h.id
        AND gu.status='active' AND hu.status='active'
        AND (SELECT COUNT(*) FROM military_bases b WHERE b.guest_nation_id=g.id AND b.status IN ('pending','active')) < 3
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id=${actor.userId} AND f.nation_id=g.id AND f.state='base:confirm'
          AND (f.expires_at IS NULL OR f.expires_at>${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token')=${token}
          AND json_extract(f.data,'$.hostId')=h.id AND json_extract(f.data,'$.hostUserId')=h.owner_user_id)
      RETURNING id`,
    sql`INSERT INTO notifications (nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT b.host_nation_id,b.host_user_id,'diplomacy','📨 درخواست پایگاه',g.name || ' درخواست پایگاه در کشور شما دارد.',json_object('baseId',b.id),0,${now}
      FROM military_bases b JOIN nations g ON g.id=b.guest_nation_id WHERE b.id=${id}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${event},CAST(u.telegram_user_id AS TEXT),'📨 درخواست پایگاه نظامی\n\nکشور ' || g.flag || ' ' || g.name || ' درخواست ساخت پایگاه در کشور شما را دارد. پذیرش یا رد کنید.\nشناسه: ' || b.id,
        ${keyboard},${now},${now} FROM military_bases b JOIN nations g ON g.id=b.guest_nation_id JOIN users u ON u.id=b.host_user_id WHERE b.id=${id}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'base.request','nation',guest_nation_id,json_object('baseId',id,'hostNationId',host_nation_id),${now}
      FROM military_bases WHERE id=${id}`,
    sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND nation_id=${guest.id} AND state='base:confirm' AND json_valid(data)
      AND json_extract(data,'$.token')=${token} AND EXISTS (SELECT 1 FROM military_bases WHERE id=${id})`,
  ]);
  if (!result[0]?.results?.length) {
    const old = await db.first<{ id: string }>(sql`SELECT id FROM military_bases WHERE guest_nation_id=${guest.id} AND request_token=${token}`);
    if (old) return { id:old.id,replay:true };
    throw ApiError.conflict('مالک یا پیش‌نمایش تغییر کرده، درخواست تکراری است یا سقف سه میزبان پر شده است.');
  }
  try { await deliverMilitaryMessage(db,env,event,now); } catch (err) { console.error('[base] notice queued:',err instanceof Error ? err.message : err); }
  return { id,replay:false };
}

/** Only the host may accept/reject; either current owner may revoke an active base. */
export async function respondBase(db: Db, env: Env, nation: NationRow, actor: Actor, id: string, action: 'accept' | 'reject' | 'cancel', now = nowSeconds()) {
  if (!/^[a-f0-9-]{36}$/.test(id) || !['accept','reject','cancel'].includes(action)) throw ApiError.validation('درخواست پایگاه معتبر نیست.');
  const attempt = uuid(); const next = action === 'accept' ? 'active' : action === 'reject' ? 'rejected' : 'cancelled';
  const label = action === 'accept' ? 'پذیرفته و فعال شد' : action === 'reject' ? 'رد شد' : 'لغو شد و دسترسی زمینی فوراً پایان یافت';
  const guestEvent = `base:result:${attempt}:guest`; const hostEvent = `base:result:${attempt}:host`;
  const result = await db.batch([
    sql`UPDATE military_bases SET status=${next},handled_at=${now},handled_by=${actor.userId},action_key=${attempt}
      WHERE id=${id} AND (
        (${action} IN ('accept','reject') AND status='pending' AND host_nation_id=${nation.id} AND host_user_id=${actor.userId}
          AND EXISTS (SELECT 1 FROM nations h JOIN nations g ON g.id=military_bases.guest_nation_id
            WHERE h.id=military_bases.host_nation_id AND h.owner_user_id=military_bases.host_user_id AND g.owner_user_id=military_bases.guest_user_id
              AND h.status NOT IN ('banned','dissolved') AND g.status NOT IN ('banned','dissolved')))
        OR (${action}='cancel' AND status IN ('pending','active') AND (guest_nation_id=${nation.id} OR host_nation_id=${nation.id})
          AND EXISTS (SELECT 1 FROM nations n WHERE n.id=${nation.id} AND n.owner_user_id=${actor.userId}))
      ) RETURNING id`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${guestEvent},CAST(u.telegram_user_id AS TEXT),'🏕️ وضعیت پایگاه در ' || h.flag || ' ' || h.name || ': ' || ${label} || '.\nشناسه: ' || b.id,
        ${JSON.stringify([[{text:'🏕️ پایگاه‌های من',callback_data:'base:home'}]])},${now},${now}
      FROM military_bases b JOIN nations h ON h.id=b.host_nation_id JOIN nations g ON g.id=b.guest_nation_id JOIN users u ON u.id=g.owner_user_id
      WHERE b.id=${id} AND b.action_key=${attempt}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${hostEvent},CAST(u.telegram_user_id AS TEXT),'🏕️ وضعیت پایگاه ' || g.flag || ' ' || g.name || ' در کشور شما: ' || ${label} || '.\nشناسه: ' || b.id,
        ${JSON.stringify([[{text:'🏕️ پایگاه‌ها',callback_data:'base:home'}]])},${now},${now}
      FROM military_bases b JOIN nations g ON g.id=b.guest_nation_id JOIN nations h ON h.id=b.host_nation_id JOIN users u ON u.id=h.owner_user_id
      WHERE b.id=${id} AND b.action_key=${attempt}`,
    sql`INSERT INTO notifications (nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT guest_nation_id,guest_user_id,'diplomacy','🏕️ وضعیت پایگاه',${label},json_object('baseId',id,'status',status),0,${now}
      FROM military_bases WHERE id=${id} AND action_key=${attempt}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'base.' || ${action},'nation',guest_nation_id,json_object('baseId',id,'hostNationId',host_nation_id,'status',status),${now}
      FROM military_bases WHERE id=${id} AND action_key=${attempt}`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.conflict('این عملیات مجاز نیست یا درخواست قبلاً تغییر کرده است.');
  for (const event of [guestEvent,hostEvent]) {
    try { await deliverMilitaryMessage(db,env,event,now); } catch (err) { console.error('[base] status notice queued:',err instanceof Error ? err.message : err); }
  }
  return { id,status:next };
}
