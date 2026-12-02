import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { faDateLong, faTimeShort, humanDuration, nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import type { Env } from '../types';
import { channelIdOf, CHANNEL_TAGLINE } from './channelService';
import { deliverMilitaryMessage } from './militaryOutboxService';

const NAVAL = ['ships','submarines'];
const AIR = ['fighters','helicopters','drones'];
const F = (n:number) => Math.round(n).toLocaleString('en-US');
type Actor = { userId:number; telegramId:number };
export type DefenseKind = 'fleet' | 'air';
const categories = (kind:DefenseKind) => kind==='fleet' ? NAVAL : AIR;

export async function blockadeUnits(db:Db,nationId:number,kind:DefenseKind,now=nowSeconds()) {
  const allowed=categories(kind);
  return db.all<{id:number;name_fa:string;emoji:string;total:number;available:number;attack_power:number;defense_power:number}>(sql`SELECT t.id,t.name_fa,c.emoji,i.quantity AS total,
    MAX(0,i.quantity-COALESCE(d.quantity,0)
      -COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=i.nation_id AND e.template_id=i.template_id AND e.ends_at>${now}),0)
      -COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=i.nation_id AND template_id=i.template_id),0)
      -COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=i.nation_id AND template_id=i.template_id),0)) AS available,
    MAX(1,COALESCE(NULLIF(t.attack_points,0),NULLIF(c.power_weight,0),1)) AS attack_power,
    MAX(1,COALESCE(NULLIF(t.defense_points,0),NULLIF(c.power_weight,0),1)) AS defense_power
    FROM nation_inventory i JOIN equipment_templates t ON t.id=i.template_id JOIN equipment_categories c ON c.id=t.category_id
    LEFT JOIN nation_deployed d ON d.nation_id=i.nation_id AND d.template_id=i.template_id
    WHERE i.nation_id=${nationId} AND t.is_active=1 AND c.key IN (${allowed}) AND i.quantity>0 ORDER BY c.sort_order,t.name_fa`);
}
async function deliver(db:Db,env:Env,ids:string[],now:number) {
  for(const id of ids) try { await deliverMilitaryMessage(db,env,id,now); }
  catch(err){ console.error('[blockade] message queued:',err instanceof Error?err.message:err); }
}

export async function listBlockades(db:Db,nationId:number) {
  return db.all<{id:string;attacker_nation_id:number;target_nation_id:number;attacker_name:string;attacker_flag:string;target_name:string;target_flag:string;status:string;starts_at:number;ends_at:number;attack_power:number;last_defense_power:number|null;last_outcome:string|null}>(
    sql`SELECT id,attacker_nation_id,target_nation_id,attacker_name,attacker_flag,target_name,target_flag,status,starts_at,ends_at,attack_power,last_defense_power,last_outcome
      FROM naval_blockades WHERE (attacker_nation_id=${nationId} OR target_nation_id=${nationId}) AND status='active' AND ends_at>${nowSeconds()} ORDER BY ends_at,id LIMIT 50`);
}

/** Confirm and reserve a real fleet atomically, then privately warn the target. */
export async function startBlockade(db:Db,env:Env,nation:NationRow,actor:Actor,targetId:number,templateId:number,quantity:number,duration:number,token:string,now=nowSeconds()) {
  if(!Number.isSafeInteger(targetId)||targetId<=0||targetId===nation.id||!Number.isSafeInteger(templateId)||templateId<=0||!Number.isSafeInteger(quantity)||quantity<=0||quantity>1_000_000
    ||!Number.isSafeInteger(duration)||duration<300||duration>7*86400||!/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('اطلاعات محاصره معتبر نیست.');
  // Clear this pair specifically: a bounded global sweep may have a long backlog.
  await sweepExpiredBlockades(db,env,now,{attackerId:nation.id,targetId});
  const id=uuid(),forceId=uuid(),targetEvent=`blockade:start:${id}:target`,channelEvent=`blockade:start:${id}:channel`;
  const kb=JSON.stringify([[{text:'🛡️ دفاع از محاصره',callback_data:`blk:def:${id}`}],[{text:'🌐 وضعیت محاصره',callback_data:`blk:view:${id}`}]]);
  const result=await db.batch([
    sql`INSERT OR IGNORE INTO naval_blockades (id,attacker_nation_id,target_nation_id,attacker_user_id,target_user_id,attacker_name,attacker_flag,target_name,target_flag,status,request_token,starts_at,ends_at,attack_power)
      SELECT ${id},a.id,d.id,a.owner_user_id,d.owner_user_id,a.name,a.flag,d.name,d.flag,'active',${token},${now},${now+duration},
        ${quantity}*MAX(1,COALESCE(NULLIF(t.attack_points,0),NULLIF(c.power_weight,0),1))
      FROM nations a JOIN nations d ON d.id=${targetId} JOIN users au ON au.id=a.owner_user_id JOIN users du ON du.id=d.owner_user_id
      JOIN nation_inventory i ON i.nation_id=a.id AND i.template_id=${templateId}
      JOIN equipment_templates t ON t.id=i.template_id AND t.is_active=1 JOIN equipment_categories c ON c.id=t.category_id
      LEFT JOIN nation_deployed dep ON dep.nation_id=a.id AND dep.template_id=t.id
      WHERE a.id=${nation.id} AND a.owner_user_id=${actor.userId} AND a.status='active' AND d.status='active' AND a.id<>d.id AND au.status='active' AND du.status='active'
        AND c.key IN (${NAVAL}) AND i.quantity-COALESCE(dep.quantity,0)
          -COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=a.id AND e.template_id=t.id AND e.ends_at>${now}),0)
          -COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=a.id AND template_id=t.id),0)
          -COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=a.id AND template_id=t.id),0)>=${quantity}
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id=${actor.userId} AND f.nation_id=a.id AND f.state='block:start_confirm'
          AND (f.expires_at IS NULL OR f.expires_at>${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token')=${token}
          AND json_extract(f.data,'$.targetId')=d.id AND json_extract(f.data,'$.targetUserId')=d.owner_user_id
          AND json_extract(f.data,'$.templateId')=t.id AND json_extract(f.data,'$.quantity')=${quantity} AND json_extract(f.data,'$.duration')=${duration})
      RETURNING id`,
    sql`INSERT INTO naval_blockade_forces (id,blockade_id,nation_id,template_id,template_name,role,original_quantity,remaining,unit_power,added_at)
      SELECT ${forceId},b.id,b.attacker_nation_id,t.id,t.name_fa,'attacker',${quantity},${quantity},
        MAX(1,COALESCE(NULLIF(t.attack_points,0),NULLIF(c.power_weight,0),1)),${now}
      FROM naval_blockades b JOIN equipment_templates t ON t.id=${templateId} JOIN equipment_categories c ON c.id=t.category_id WHERE b.id=${id}`,
    sql`INSERT INTO notifications (nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT target_nation_id,target_user_id,'war','🚨 هشدار محاصره دریایی',attacker_name || ' کشور شما را محاصره کرده است.',json_object('blockadeId',id),0,${now}
      FROM naval_blockades WHERE id=${id}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${targetEvent},CAST(u.telegram_user_id AS TEXT),'🚨 هشدار محاصره دریایی\n\n' || b.attacker_flag || ' ' || b.attacker_name || ' کشور شما را با ' || ${F(quantity)} || ' × ' || t.name_fa || ' محاصره کرد.\nقدرت ناوگان: ' || b.attack_power || '\nمدت: ' || ${humanDuration(duration)} || '\nپایان: ' || ${`${faDateLong(now+duration)} ${faTimeShort(now+duration)} تهران`} || '\nشناسه: ' || b.id,
        ${kb},${now},${now} FROM naval_blockades b JOIN users u ON u.id=b.target_user_id JOIN equipment_templates t ON t.id=${templateId} WHERE b.id=${id}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${channelEvent},${channelIdOf(env)},'🚢 محاصره دریایی آغاز شد\n\nمهاجم: ' || attacker_flag || ' ' || attacker_name || '\nهدف: ' || target_flag || ' ' || target_name ||
        '\nناوگان: ' || ${F(quantity)} || ' × ' || t.name_fa || '\nقدرت: ' || attack_power || '\nمدت: ' || ${humanDuration(duration)} || '\nشناسه: ' || b.id || '\n\n' || ${CHANNEL_TAGLINE},${now},${now}
      FROM naval_blockades b JOIN equipment_templates t ON t.id=${templateId} WHERE b.id=${id}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'blockade.start','nation',attacker_nation_id,json_object('blockadeId',id,'targetId',target_nation_id,'templateId',${templateId},'quantity',${quantity},'endsAt',ends_at,'power',attack_power),${now}
      FROM naval_blockades WHERE id=${id}`,
    sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND nation_id=${nation.id} AND state='block:start_confirm' AND json_valid(data) AND json_extract(data,'$.token')=${token}
      AND EXISTS (SELECT 1 FROM naval_blockades WHERE id=${id})`,
  ]);
  if(!result[0]?.results?.length){
    const old=await db.first<{id:string}>(sql`SELECT id FROM naval_blockades WHERE attacker_nation_id=${nation.id} AND request_token=${token}`);
    if(old)return {id:old.id,replay:true};
    throw ApiError.conflict('موجودی آزاد، مالک، هدف، وضعیت یا پیش‌نمایش تغییر کرده است.');
  }
  await deliver(db,env,[targetEvent,channelEvent],now);
  return {id,replay:false};
}

/** Current allies are either reciprocal diplomatic allies or active alliance members. */
export async function listEligibleBlockadeAllies(db:Db,targetId:number,blockadeId:string) {
  return db.all<{id:number;name:string;flag:string}>(sql`SELECT n.id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id
    WHERE n.id<>${targetId} AND n.status='active' AND u.status='active'
      AND (EXISTS (SELECT 1 FROM diplomatic_relations r WHERE r.nation_id=${targetId} AND r.other_nation_id=n.id AND r.status='ally')
        OR EXISTS (SELECT 1 FROM alliance_members am JOIN alliance_members am2 ON am2.alliance_id=am.alliance_id JOIN alliances al ON al.id=am.alliance_id
          WHERE am.nation_id=${targetId} AND am2.nation_id=n.id AND al.status='active'))
      AND NOT EXISTS (SELECT 1 FROM naval_blockade_aid_requests ar WHERE ar.blockade_id=${blockadeId} AND ar.ally_nation_id=n.id)
    ORDER BY n.name LIMIT 40`);
}
export async function requestBlockadeAid(db:Db,env:Env,nation:NationRow,actor:Actor,blockadeId:string,allyId:number,now=nowSeconds()) {
  if(!/^[a-f0-9-]{36}$/.test(blockadeId)||!Number.isSafeInteger(allyId)||allyId<=0)throw ApiError.validation('درخواست کمک نامعتبر است.');
  const id=uuid(),event=`blockade:aid:${id}`;
  const kb=JSON.stringify([[{text:'✅ انتخاب ناوگان کمکی',callback_data:`blk:aok:${id}`},{text:'❌ رد کمک',callback_data:`blk:ano:${id}`}]]);
  const res=await db.batch([
    sql`INSERT OR IGNORE INTO naval_blockade_aid_requests (id,blockade_id,requester_nation_id,ally_nation_id,ally_user_id,status,created_at)
      SELECT ${id},b.id,b.target_nation_id,n.id,n.owner_user_id,'pending',${now} FROM naval_blockades b
      JOIN nations target ON target.id=b.target_nation_id JOIN nations n ON n.id=${allyId} JOIN users u ON u.id=n.owner_user_id
      WHERE b.id=${blockadeId} AND b.status='active' AND b.ends_at>${now} AND target.id=${nation.id} AND target.owner_user_id=${actor.userId}
        AND n.id<>target.id AND n.id<>b.attacker_nation_id AND n.status='active' AND u.status='active'
        AND (EXISTS (SELECT 1 FROM diplomatic_relations r WHERE r.nation_id=target.id AND r.other_nation_id=n.id AND r.status='ally')
          OR EXISTS (SELECT 1 FROM alliance_members am JOIN alliance_members am2 ON am2.alliance_id=am.alliance_id JOIN alliances al ON al.id=am.alliance_id
            WHERE am.nation_id=target.id AND am2.nation_id=n.id AND al.status='active')) RETURNING id`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${event},CAST(u.telegram_user_id AS TEXT),'🤝 درخواست کمک دریایی\n\n' || t.flag || ' ' || t.name || ' برای دفاع در برابر محاصره از شما کمک می‌خواهد.\nشناسه: ' || ar.id,
        ${kb},${now},${now} FROM naval_blockade_aid_requests ar JOIN nations t ON t.id=ar.requester_nation_id JOIN users u ON u.id=ar.ally_user_id WHERE ar.id=${id}`,
    sql`INSERT INTO notifications (nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT ally_nation_id,ally_user_id,'diplomacy','🤝 درخواست کمک دریایی','یک متحد برای مقابله با محاصره درخواست کمک داده است.',json_object('aidId',id,'blockadeId',blockade_id),0,${now}
      FROM naval_blockade_aid_requests WHERE id=${id}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'blockade.aid_request','nation',requester_nation_id,json_object('aidId',id,'blockadeId',blockade_id,'allyId',ally_nation_id),${now}
      FROM naval_blockade_aid_requests WHERE id=${id}`,
  ]);
  if(!res[0]?.results?.length){
    const old=await db.first<{id:string}>(sql`SELECT id FROM naval_blockade_aid_requests WHERE blockade_id=${blockadeId} AND ally_nation_id=${allyId}`);
    if(old)return {id:old.id,replay:true};
    throw ApiError.conflict('فقط هدف محاصره می‌تواند از متحد فعال کمک بخواهد.');
  }
  await deliver(db,env,[event],now);return {id,replay:false};
}

export async function rejectBlockadeAid(db:Db,env:Env,nation:NationRow,actor:Actor,aidId:string,now=nowSeconds()) {
  if(!/^[a-f0-9-]{36}$/.test(aidId))throw ApiError.validation('درخواست کمک نامعتبر است.');
  const attempt=uuid(),event=`blockade:aidresult:${attempt}`;
  const res=await db.batch([
    sql`UPDATE naval_blockade_aid_requests SET status='rejected',handled_at=${now},action_key=${attempt}
      WHERE id=${aidId} AND status='pending' AND ally_nation_id=${nation.id} AND ally_user_id=${actor.userId}
        AND EXISTS (SELECT 1 FROM nations n WHERE n.id=ally_nation_id AND n.owner_user_id=${actor.userId})
        AND EXISTS (SELECT 1 FROM naval_blockades b WHERE b.id=blockade_id AND b.status='active' AND b.ends_at>${now}) RETURNING id`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${event},CAST(u.telegram_user_id AS TEXT),'❌ ' || n.flag || ' ' || n.name || ' درخواست کمک دریایی را رد کرد.\nشناسه: ' || ar.id,
        NULL,${now},${now}
      FROM naval_blockade_aid_requests ar JOIN nations n ON n.id=ar.ally_nation_id JOIN nations t ON t.id=ar.requester_nation_id JOIN users u ON u.id=t.owner_user_id
      WHERE ar.id=${aidId} AND ar.action_key=${attempt}`,
  ]);
  if(!res[0]?.results?.length)throw ApiError.conflict('فقط متحد دعوت‌شده می‌تواند این درخواست فعال را رد کند.');
  await deliver(db,env,[event],now);return {id:aidId};
}

export async function acceptBlockadeAid(db:Db,env:Env,nation:NationRow,actor:Actor,aidId:string,templateId:number,quantity:number,token:string,now=nowSeconds()) {
  if(!/^[a-f0-9-]{36}$/.test(aidId)||!Number.isSafeInteger(templateId)||templateId<=0||!Number.isSafeInteger(quantity)||quantity<=0||quantity>1_000_000||!/^[a-z0-9]{16}$/.test(token))throw ApiError.validation('کمک دریایی نامعتبر است.');
  const attempt=uuid(),forceId=uuid(),event=`blockade:aidresult:${attempt}`;
  const result=await db.batch([
    sql`UPDATE naval_blockade_aid_requests SET status='accepted',handled_at=${now},action_key=${attempt},response_token=${token}
      WHERE id=${aidId} AND status='pending' AND ally_nation_id=${nation.id} AND ally_user_id=${actor.userId}
        AND EXISTS (SELECT 1 FROM nations ally JOIN nations target ON target.id=naval_blockade_aid_requests.requester_nation_id
          JOIN users au ON au.id=ally.owner_user_id JOIN naval_blockades b ON b.id=naval_blockade_aid_requests.blockade_id
          JOIN nation_inventory i ON i.nation_id=ally.id AND i.template_id=${templateId}
          JOIN equipment_templates t ON t.id=i.template_id AND t.is_active=1 JOIN equipment_categories c ON c.id=t.category_id
          LEFT JOIN nation_deployed dep ON dep.nation_id=ally.id AND dep.template_id=t.id
          WHERE ally.id=naval_blockade_aid_requests.ally_nation_id AND ally.owner_user_id=${actor.userId} AND ally.status='active' AND au.status='active'
            AND b.status='active' AND b.ends_at>${now} AND c.key IN (${NAVAL}) AND i.quantity-COALESCE(dep.quantity,0)
              -COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=ally.id AND e.template_id=t.id AND e.ends_at>${now}),0)
              -COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=ally.id AND template_id=t.id),0)
          -COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=ally.id AND template_id=t.id),0)>=${quantity}
            AND (EXISTS (SELECT 1 FROM diplomatic_relations r WHERE r.nation_id=target.id AND r.other_nation_id=ally.id AND r.status='ally')
              OR EXISTS (SELECT 1 FROM alliance_members am JOIN alliance_members am2 ON am2.alliance_id=am.alliance_id JOIN alliances al ON al.id=am.alliance_id
                WHERE am.nation_id=target.id AND am2.nation_id=ally.id AND al.status='active')))
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id=${actor.userId} AND f.nation_id=${nation.id} AND f.state='block:aid_confirm'
          AND (f.expires_at IS NULL OR f.expires_at>${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token')=${token}
          AND json_extract(f.data,'$.aidId')=${aidId} AND json_extract(f.data,'$.templateId')=${templateId} AND json_extract(f.data,'$.quantity')=${quantity})
      RETURNING blockade_id`,
    sql`INSERT INTO naval_blockade_forces (id,blockade_id,nation_id,template_id,template_name,role,original_quantity,remaining,unit_power,added_at)
      SELECT ${forceId},ar.blockade_id,ar.ally_nation_id,t.id,t.name_fa,'ally',${quantity},${quantity},
        MAX(1,COALESCE(NULLIF(t.defense_points,0),NULLIF(c.power_weight,0),1)),${now}
      FROM naval_blockade_aid_requests ar JOIN equipment_templates t ON t.id=${templateId} JOIN equipment_categories c ON c.id=t.category_id
      WHERE ar.id=${aidId} AND ar.action_key=${attempt}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${event},CAST(u.telegram_user_id AS TEXT),'🤝 ' || n.flag || ' ' || n.name || ' برای دفاع شما ' || ${F(quantity)} || ' × ' || t.name_fa || ' اعزام کرد.\nاکنون می‌توانید دفاع را انجام دهید.\nشناسه: ' || ar.blockade_id,
        json_array(json_array(json_object('text','🛡️ دفاع','callback_data','blk:def:' || ar.blockade_id))),${now},${now}
      FROM naval_blockade_aid_requests ar JOIN nations n ON n.id=ar.ally_nation_id JOIN nations target ON target.id=ar.requester_nation_id
        JOIN users u ON u.id=target.owner_user_id JOIN equipment_templates t ON t.id=${templateId} WHERE ar.id=${aidId} AND ar.action_key=${attempt}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'blockade.aid_accept','nation',ally_nation_id,json_object('aidId',id,'blockadeId',blockade_id,'templateId',${templateId},'quantity',${quantity}),${now}
      FROM naval_blockade_aid_requests WHERE id=${aidId} AND action_key=${attempt}`,
    sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND nation_id=${nation.id} AND state='block:aid_confirm' AND json_valid(data)
      AND json_extract(data,'$.token')=${token} AND EXISTS (SELECT 1 FROM naval_blockade_aid_requests WHERE id=${aidId} AND action_key=${attempt})`,
  ]);
  if(!result[0]?.results?.length){
    const old=await db.first(sql`SELECT id FROM naval_blockade_aid_requests WHERE ally_nation_id=${nation.id} AND response_token=${token} AND status='accepted'`);
    if(old)return {id:aidId,replay:true};throw ApiError.conflict('درخواست، اتحاد، مالک یا موجودی آزاد تغییر کرده است.');
  }
  await deliver(db,env,[event],now);return {id:aidId,replay:false};
}

interface BlockForce {id:string;nation_id:number;template_id:number;template_name:string;role:'attacker'|'ally';remaining:number;unit_power:number}
/** Deterministic, quantity-based combat. Both forces and real losses are stored. */
export async function defendBlockade(db:Db,env:Env,nation:NationRow,actor:Actor,blockadeId:string,kind:DefenseKind,templateId:number,quantity:number,token:string,now=nowSeconds()) {
  if(!/^[a-f0-9-]{36}$/.test(blockadeId)||!['fleet','air'].includes(kind)||!Number.isSafeInteger(templateId)||templateId<=0||!Number.isSafeInteger(quantity)||quantity<=0||quantity>1_000_000||!/^[a-z0-9]{16}$/.test(token))throw ApiError.validation('دفاع نامعتبر است.');
  const old=await db.first<{id:string;outcome:string}>(sql`SELECT id,outcome FROM naval_blockade_battles WHERE target_nation_id=${nation.id} AND request_token=${token}`);
  if(old)return {...old,replay:true};
  const block=await db.first<{attacker_nation_id:number;target_nation_id:number;attacker_name:string;attacker_flag:string;target_name:string;target_flag:string}>(sql`SELECT attacker_nation_id,target_nation_id,attacker_name,attacker_flag,target_name,target_flag FROM naval_blockades WHERE id=${blockadeId} AND status='active' AND ends_at>${now}`);
  if(!block||Number(block.target_nation_id)!==nation.id)throw ApiError.conflict('محاصره پایان یافته یا شما کشور هدف نیستید.');
  const unit=(await blockadeUnits(db,nation.id,kind,now)).find((u)=>Number(u.id)===templateId);
  if(!unit||Number(unit.available)<quantity)throw ApiError.conflict('ناوگان یا گشت هوایی آزاد کافی نیست.');
  const forces=await db.all<BlockForce>(sql`SELECT id,nation_id,template_id,template_name,role,remaining,unit_power FROM naval_blockade_forces
    WHERE blockade_id=${blockadeId} AND role IN ('attacker','ally') AND remaining>0 ORDER BY id`);
  const attackPower=forces.filter((f)=>f.role==='attacker').reduce((n,f)=>n+Number(f.remaining)*Number(f.unit_power),0);
  if(attackPower<=0)throw ApiError.conflict('ناوگان محاصره دیگر موجود نیست.');
  const defensePower=quantity*Number(unit.defense_power)+forces.filter((f)=>f.role==='ally').reduce((n,f)=>n+Number(f.remaining)*Number(f.unit_power),0);
  const outcome=defensePower>=attackPower?'lifted':'held';
  const losses=forces.map((f)=>({id:f.id,nationId:Number(f.nation_id),templateId:Number(f.template_id),name:f.template_name,role:f.role,
    before:Number(f.remaining),lost:Math.floor(Number(f.remaining)*(f.role==='attacker'?(outcome==='lifted'?0.30:0.10):(outcome==='lifted'?0.10:0.35)))}));
  const ownLoss=Math.floor(quantity*(outcome==='lifted'?0.10:0.35));
  const detail=[...losses.map((l)=>({nationId:l.nationId,templateId:l.templateId,name:l.name,role:l.role,quantity:l.before,loss:l.lost})),
    {nationId:nation.id,templateId,name:unit.name_fa,role:kind,quantity,loss:ownLoss}];
  const snapshot=JSON.stringify(forces.map((f)=>({id:f.id,remaining:Number(f.remaining),power:Number(f.unit_power)})));
  const id=uuid(),ownForce=uuid(),targetEvent=`blockade:battle:${id}:target`,attackerEvent=`blockade:battle:${id}:attacker`,channelEvent=`blockade:battle:${id}:channel`;
  const resultText=`🛡️ نتیجه دفاع محاصره\n\n${block.attacker_flag} ${block.attacker_name} در برابر ${block.target_flag} ${block.target_name}\nقدرت محاصره: ${F(attackPower)}\nقدرت دفاع و متحدان: ${F(defensePower)}\nنتیجه: ${outcome==='lifted'?'محاصره شکسته شد':'محاصره برقرار ماند'}\nخسارت واقعی:\n${detail.map((l)=>`• ${l.name}: ${F(l.loss)} از ${F(l.quantity)}`).join('\n')}\nشناسه نبرد: ${id}`;
  const stmts=[
    sql`INSERT OR IGNORE INTO naval_blockade_battles (id,blockade_id,target_nation_id,defense_kind,template_id,quantity,attack_power,defense_power,outcome,losses_json,request_token,created_at)
      SELECT ${id},b.id,target.id,${kind},t.id,${quantity},${attackPower},${defensePower},${outcome},${JSON.stringify(detail)},${token},${now}
      FROM naval_blockades b JOIN nations target ON target.id=b.target_nation_id
      JOIN nation_inventory i ON i.nation_id=target.id AND i.template_id=${templateId}
      JOIN equipment_templates t ON t.id=i.template_id AND t.is_active=1 JOIN equipment_categories c ON c.id=t.category_id
      LEFT JOIN nation_deployed dep ON dep.nation_id=target.id AND dep.template_id=t.id
      WHERE b.id=${blockadeId} AND b.status='active' AND b.ends_at>${now} AND target.id=${nation.id} AND target.owner_user_id=${actor.userId}
        AND c.key IN (${categories(kind)}) AND i.quantity-COALESCE(dep.quantity,0)
          -COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=target.id AND e.template_id=t.id AND e.ends_at>${now}),0)
          -COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=target.id AND template_id=t.id),0)
          -COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=target.id AND template_id=t.id),0)>=${quantity}
        AND (SELECT COUNT(*) FROM naval_blockade_forces f WHERE f.blockade_id=b.id AND f.role IN ('attacker','ally') AND f.remaining>0)=json_array_length(${snapshot})
        AND NOT EXISTS (SELECT 1 FROM json_each(${snapshot}) j LEFT JOIN naval_blockade_forces f ON f.id=json_extract(j.value,'$.id')
          WHERE f.id IS NULL OR f.blockade_id<>b.id OR f.remaining<>json_extract(j.value,'$.remaining') OR f.unit_power<>json_extract(j.value,'$.power'))
        AND EXISTS (SELECT 1 FROM bot_flow_states flow WHERE flow.user_id=${actor.userId} AND flow.nation_id=target.id AND flow.state='block:def_confirm'
          AND (flow.expires_at IS NULL OR flow.expires_at>${now}) AND json_valid(flow.data) AND json_extract(flow.data,'$.token')=${token}
          AND json_extract(flow.data,'$.blockadeId')=b.id AND json_extract(flow.data,'$.kind')=${kind}
          AND json_extract(flow.data,'$.templateId')=t.id AND json_extract(flow.data,'$.quantity')=${quantity}) RETURNING id`,
    ...losses.map((l)=>sql`UPDATE naval_blockade_forces SET remaining=${l.role==='attacker'&&outcome==='held'?l.before-l.lost:0},losses=losses+${l.lost}
      WHERE id=${l.id} AND blockade_id=${blockadeId} AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id})`),
    sql`INSERT INTO naval_blockade_forces (id,blockade_id,nation_id,template_id,template_name,role,original_quantity,remaining,losses,unit_power,added_at)
      SELECT ${ownForce},${blockadeId},${nation.id},${templateId},${unit.name_fa},${kind},${quantity},0,${ownLoss},${Number(unit.defense_power)},${now}
      WHERE EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id})`,
    ...losses.filter((l)=>l.lost>0).map((l)=>sql`UPDATE nation_inventory SET quantity=quantity-${l.lost},updated_at=${now}
      WHERE nation_id=${l.nationId} AND template_id=${l.templateId} AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id})`),
    sql`UPDATE nation_inventory SET quantity=quantity-${ownLoss},updated_at=${now}
      WHERE nation_id=${nation.id} AND template_id=${templateId} AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id})`,
    sql`UPDATE naval_blockades SET status=${outcome==='lifted'?'defeated':'active'},ended_at=${outcome==='lifted'?now:null},action_key=${id},
      attack_power=COALESCE((SELECT SUM(remaining*unit_power) FROM naval_blockade_forces WHERE blockade_id=${blockadeId} AND role='attacker'),0),
      last_defense_power=${defensePower},last_outcome=${outcome} WHERE id=${blockadeId} AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id})`,
    sql`UPDATE naval_blockade_aid_requests SET status='cancelled',handled_at=${now} WHERE blockade_id=${blockadeId} AND status='pending'
      AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id} AND outcome='lifted')`,
    sql`UPDATE naval_blockade_negotiations SET status='cancelled',handled_at=${now} WHERE blockade_id=${blockadeId} AND status='pending'
      AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id} AND outcome='lifted')`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${targetEvent},CAST(u.telegram_user_id AS TEXT),${resultText},${now},${now} FROM naval_blockade_battles r JOIN nations n ON n.id=r.target_nation_id JOIN users u ON u.id=n.owner_user_id WHERE r.id=${id}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${attackerEvent},CAST(u.telegram_user_id AS TEXT),${resultText},${now},${now} FROM naval_blockade_battles r JOIN naval_blockades b ON b.id=r.blockade_id JOIN nations n ON n.id=b.attacker_nation_id JOIN users u ON u.id=n.owner_user_id WHERE r.id=${id}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${channelEvent},${channelIdOf(env)},${`${resultText}\n\n${CHANNEL_TAGLINE}`},${now},${now} FROM naval_blockade_battles WHERE id=${id}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'blockade.defense','nation',target_nation_id,json_object('battleId',id,'blockadeId',blockade_id,'attackPower',attack_power,'defensePower',defense_power,'outcome',outcome,'losses',json(losses_json)),${now}
      FROM naval_blockade_battles WHERE id=${id}`,
    sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND nation_id=${nation.id} AND state='block:def_confirm' AND json_valid(data)
      AND json_extract(data,'$.token')=${token} AND EXISTS (SELECT 1 FROM naval_blockade_battles WHERE id=${id})`,
  ];
  const res=await db.batch(stmts);
  if(!res[0]?.results?.length){
    const replay=await db.first<{id:string;outcome:string}>(sql`SELECT id,outcome FROM naval_blockade_battles WHERE target_nation_id=${nation.id} AND request_token=${token}`);
    if(replay)return {...replay,replay:true};throw ApiError.conflict('نیروها، کمک متحد، مالک یا پیش‌نمایش تغییر کرده است.');
  }
  await deliver(db,env,[targetEvent,attackerEvent,channelEvent],now);
  return {id,outcome,replay:false};
}

/** Target requests negotiation; only the attacking country's current owner can answer. */
export async function requestBlockadeNegotiation(db:Db,env:Env,nation:NationRow,actor:Actor,blockadeId:string,now=nowSeconds()) {
  if(!/^[a-f0-9-]{36}$/.test(blockadeId))throw ApiError.validation('شناسه محاصره نامعتبر است.');
  const id=uuid(),event=`blockade:neg:${id}`;
  const kb=JSON.stringify([[{text:'✅ پذیرش پایان محاصره',callback_data:`blk:ny:${id}`},{text:'❌ رد مذاکره',callback_data:`blk:nn:${id}`}]]);
  const res=await db.batch([
    sql`INSERT OR IGNORE INTO naval_blockade_negotiations (id,blockade_id,status,created_by,created_at)
      SELECT ${id},b.id,'pending',${actor.userId},${now} FROM naval_blockades b JOIN nations n ON n.id=b.target_nation_id
      WHERE b.id=${blockadeId} AND b.status='active' AND b.ends_at>${now} AND n.id=${nation.id} AND n.owner_user_id=${actor.userId} RETURNING id`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,keyboard_json,next_attempt_at,created_at)
      SELECT ${event},CAST(u.telegram_user_id AS TEXT),'🕊️ ' || b.target_flag || ' ' || b.target_name || ' درخواست مذاکره برای پایان محاصره دارد.\nشناسه: ' || neg.id,
        ${kb},${now},${now} FROM naval_blockade_negotiations neg JOIN naval_blockades b ON b.id=neg.blockade_id
        JOIN nations a ON a.id=b.attacker_nation_id JOIN users u ON u.id=a.owner_user_id WHERE neg.id=${id}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'blockade.negotiate','nation',${nation.id},json_object('blockadeId',blockade_id,'negotiationId',id),${now}
      FROM naval_blockade_negotiations WHERE id=${id}`,
  ]);
  if(!res[0]?.results?.length){
    const old=await db.first<{id:string}>(sql`SELECT id FROM naval_blockade_negotiations WHERE blockade_id=${blockadeId}`);
    if(old)return {id:old.id,replay:true};throw ApiError.conflict('فقط هدف محاصرهٔ فعال می‌تواند مذاکره درخواست کند.');
  }
  await deliver(db,env,[event],now);return {id,replay:false};
}

export async function respondBlockadeNegotiation(db:Db,env:Env,nation:NationRow,actor:Actor,id:string,accept:boolean,now=nowSeconds()) {
  if(!/^[a-f0-9-]{36}$/.test(id))throw ApiError.validation('شناسه مذاکره نامعتبر است.');
  const attempt=uuid(),targetEvent=`blockade:negresult:${attempt}:target`,attackerEvent=`blockade:negresult:${attempt}:attacker`,channelEvent=`blockade:negresult:${attempt}:channel`;
  const label=accept?'مذاکره پذیرفته شد و محاصره پایان یافت':'مذاکره رد شد و محاصره ادامه دارد';
  const result=await db.batch([
    sql`UPDATE naval_blockade_negotiations SET status=${accept?'accepted':'rejected'},handled_by=${actor.userId},handled_at=${now},action_key=${attempt}
      WHERE id=${id} AND status='pending' AND EXISTS (SELECT 1 FROM naval_blockades b JOIN nations n ON n.id=b.attacker_nation_id
        WHERE b.id=naval_blockade_negotiations.blockade_id AND b.status='active' AND b.ends_at>${now} AND n.id=${nation.id} AND n.owner_user_id=${actor.userId}) RETURNING blockade_id`,
    sql`UPDATE naval_blockades SET status='negotiated',ended_at=${now},action_key=${attempt},last_outcome='negotiated'
      WHERE id=(SELECT blockade_id FROM naval_blockade_negotiations WHERE id=${id} AND action_key=${attempt} AND status='accepted')`,
    sql`UPDATE naval_blockade_forces SET remaining=0 WHERE blockade_id=(SELECT blockade_id FROM naval_blockade_negotiations WHERE id=${id} AND action_key=${attempt} AND status='accepted')`,
    sql`UPDATE naval_blockade_aid_requests SET status='cancelled',handled_at=${now} WHERE status='pending'
      AND blockade_id=(SELECT blockade_id FROM naval_blockade_negotiations WHERE id=${id} AND action_key=${attempt} AND status='accepted')`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${targetEvent},CAST(u.telegram_user_id AS TEXT),'🕊️ ' || ${label} || '.\nشناسه محاصره: ' || b.id,${now},${now}
      FROM naval_blockade_negotiations neg JOIN naval_blockades b ON b.id=neg.blockade_id JOIN nations n ON n.id=b.target_nation_id JOIN users u ON u.id=n.owner_user_id WHERE neg.id=${id} AND neg.action_key=${attempt}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${attackerEvent},CAST(u.telegram_user_id AS TEXT),'🕊️ ' || ${label} || '.\nشناسه محاصره: ' || b.id,${now},${now}
      FROM naval_blockade_negotiations neg JOIN naval_blockades b ON b.id=neg.blockade_id JOIN nations n ON n.id=b.attacker_nation_id JOIN users u ON u.id=n.owner_user_id WHERE neg.id=${id} AND neg.action_key=${attempt}`,
    sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
      SELECT ${channelEvent},${channelIdOf(env)},'🕊️ نتیجه مذاکره دریایی\n' || b.attacker_flag || ' ' || b.attacker_name || ' / ' || b.target_flag || ' ' || b.target_name || '\n' || ${label} || '\nشناسه: ' || b.id || '\n\n' || ${CHANNEL_TAGLINE},${now},${now}
      FROM naval_blockade_negotiations neg JOIN naval_blockades b ON b.id=neg.blockade_id WHERE neg.id=${id} AND neg.action_key=${attempt}`,
    sql`INSERT INTO audit_logs (actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
      SELECT ${actor.userId},${actor.telegramId},'blockade.negotiation_result','nation',${nation.id},json_object('blockadeId',blockade_id,'negotiationId',id,'status',status),${now}
      FROM naval_blockade_negotiations WHERE id=${id} AND action_key=${attempt}`,
  ]);
  if(!result[0]?.results?.length)throw ApiError.conflict('فقط مهاجم می‌تواند مذاکرهٔ فعال را قبول یا رد کند.');
  await deliver(db,env,[targetEvent,attackerEvent,channelEvent],now);return {id,accepted:accept};
}

/** Durable expiry: release all reservations, record it and notify both sides and channel. */
export async function sweepExpiredBlockades(db:Db,env:Env,now=nowSeconds(),pair?:{attackerId:number;targetId:number}) {
  const due = pair
    ? await db.all<{id:string}>(sql`SELECT id FROM naval_blockades WHERE status='active' AND ends_at<=${now}
        AND attacker_nation_id=${pair.attackerId} AND target_nation_id=${pair.targetId} ORDER BY ends_at,id`)
    : await db.all<{id:string}>(sql`SELECT id FROM naval_blockades WHERE status='active' AND ends_at<=${now} ORDER BY ends_at,id LIMIT 25`);
  let count=0;
  for(const {id} of due){
    const attempt=uuid(),targetEvent=`blockade:expired:${id}:target`,attackerEvent=`blockade:expired:${id}:attacker`,channelEvent=`blockade:expired:${id}:channel`;
    const res=await db.batch([
      sql`UPDATE naval_blockades SET status='expired',ended_at=ends_at,action_key=${attempt},last_outcome='expired' WHERE id=${id} AND status='active' AND ends_at<=${now} RETURNING id`,
      sql`UPDATE naval_blockade_forces SET remaining=0 WHERE blockade_id=${id} AND EXISTS (SELECT 1 FROM naval_blockades WHERE id=${id} AND action_key=${attempt})`,
      sql`UPDATE naval_blockade_aid_requests SET status='cancelled',handled_at=${now} WHERE blockade_id=${id} AND status='pending' AND EXISTS (SELECT 1 FROM naval_blockades WHERE id=${id} AND action_key=${attempt})`,
      sql`UPDATE naval_blockade_negotiations SET status='cancelled',handled_at=${now} WHERE blockade_id=${id} AND status='pending' AND EXISTS (SELECT 1 FROM naval_blockades WHERE id=${id} AND action_key=${attempt})`,
      sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
        SELECT ${targetEvent},CAST(u.telegram_user_id AS TEXT),'⏳ محاصره دریایی پایان یافت؛ ناوگان آزاد شد.\nشناسه: ' || b.id,${now},${now}
        FROM naval_blockades b JOIN nations n ON n.id=b.target_nation_id JOIN users u ON u.id=n.owner_user_id WHERE b.id=${id} AND b.action_key=${attempt}`,
      sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
        SELECT ${attackerEvent},CAST(u.telegram_user_id AS TEXT),'⏳ مدت محاصره دریایی پایان یافت؛ ناوگان آزاد شد.\nشناسه: ' || b.id,${now},${now}
        FROM naval_blockades b JOIN nations n ON n.id=b.attacker_nation_id JOIN users u ON u.id=n.owner_user_id WHERE b.id=${id} AND b.action_key=${attempt}`,
      sql`INSERT INTO military_message_outbox (id,chat_id,text,next_attempt_at,created_at)
        SELECT ${channelEvent},${channelIdOf(env)},'⏳ محاصره دریایی منقضی شد\n' || attacker_flag || ' ' || attacker_name || ' / ' || target_flag || ' ' || target_name || '\nشناسه: ' || id || '\n\n' || ${CHANNEL_TAGLINE},${now},${now}
        FROM naval_blockades WHERE id=${id} AND action_key=${attempt}`,
      sql`INSERT INTO audit_logs (action,target_type,target_id,after_json,created_at)
        SELECT 'blockade.expired','nation',attacker_nation_id,json_object('blockadeId',id,'endedAt',ended_at),${now} FROM naval_blockades WHERE id=${id} AND action_key=${attempt}`,
    ]);
    if(res[0]?.results?.length){count++;await deliver(db,env,[targetEvent,attackerEvent,channelEvent],now);}
  }
  return count;
}
