import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { TelegramApi } from '../bot/telegram';
import type { Env } from '../types';

type Report = {
  cycle_id:number; telegram_user_id:number; nation_name:string; nation_flag:string; cycle_end:number;
  mine_income:number; factory_income:number; other_income:number; gross_amount:number; tax_amount:number;
  maintenance_amount:number; net_amount:number; treasury_before:number; treasury_after:number; attempts:number;
};
const money = (n:number) => Number(n).toLocaleString('en-US');

/** Deliver only to the same active owner for whom the cycle was committed. */
export async function deliverRevenueNotice(db:Db, env:Partial<Env>, cycleId:number, now=nowSeconds()):Promise<'pending'|'delivered'|'unknown'|'cancelled'> {
  if (!env.BOT_TOKEN) return 'pending';
  await db.run(sql`UPDATE revenue_cycle_reports SET status='cancelled',last_error='owner_or_status_changed'
    WHERE cycle_id=${cycleId} AND status='pending' AND NOT EXISTS(SELECT 1 FROM nations n JOIN users u ON u.id=n.owner_user_id
      WHERE n.id=revenue_cycle_reports.nation_id AND n.status IN ('active','at_war') AND u.status='active'
        AND u.id=revenue_cycle_reports.owner_user_id AND u.telegram_user_id=revenue_cycle_reports.telegram_user_id)`);
  const claim=uuid();
  const r=await db.first<Report>(sql`UPDATE revenue_cycle_reports SET status='sending',claim_token=${claim},claimed_at=${now},attempts=attempts+1
    WHERE cycle_id=${cycleId} AND status='pending' AND next_attempt_at<=${now}
      AND EXISTS(SELECT 1 FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE n.id=revenue_cycle_reports.nation_id
        AND n.status IN ('active','at_war') AND u.status='active' AND u.id=revenue_cycle_reports.owner_user_id
        AND u.telegram_user_id=revenue_cycle_reports.telegram_user_id)
    RETURNING cycle_id,telegram_user_id,nation_name,nation_flag,cycle_end,mine_income,factory_income,other_income,
      gross_amount,tax_amount,maintenance_amount,net_amount,treasury_before,treasury_after,attempts`);
  if (!r) {
    const old=await db.first<{status:string}>(sql`SELECT status FROM revenue_cycle_reports WHERE cycle_id=${cycleId}`);
    return old?.status==='delivered'?'delivered':old?.status==='unknown'?'unknown':old?.status==='cancelled'?'cancelled':'pending';
  }
  const text=[`💰 سود دوره‌ای ${r.nation_flag} ${r.nation_name}`, '',
    `⛏️ معادن: ${money(r.mine_income)} دلار`, `🏭 کارخانه‌ها: ${money(r.factory_income)} دلار`,
    `🏗️ سایر ساختمان‌ها، شهر، فیلم و بازی: ${money(r.other_income)} دلار`,
    `📊 جمع درآمد: ${money(r.gross_amount)} دلار`, `مالیات: ${money(r.tax_amount)} دلار`,
    `نگهداری: ${money(r.maintenance_amount)} دلار`, `💵 تغییر واقعی خزانه: ${money(r.net_amount)} دلار`,
    `خزانه قبل: ${money(r.treasury_before)} دلار`, `خزانه بعد: ${money(r.treasury_after)} دلار`,
    `شناسه دوره: ${r.cycle_id}`].join('\n');
  let msg:{message_id?:number}|null;
  try {
    msg=await new TelegramApi(env.BOT_TOKEN,env.TELEGRAM_API_BASE).sendMessage(Number(r.telegram_user_id),text,
      {parseMode:'none',disablePreview:true}) as {message_id?:number}|null;
  } catch(err) {
    const payload=(err as {payload?:{ok?:boolean;description?:string;parameters?:{retry_after?:number}}}).payload;
    const rejected=payload?.ok===false, status=rejected?'pending':'unknown';
    const delay=Math.max(Number(payload?.parameters?.retry_after??0)||0,Math.min(3600,60*2**Math.min(Math.max(0,Number(r.attempts)-1),6)));
    const detail=(rejected?`telegram_rejected: ${payload?.description??'rejected'}`:`transport_unknown: ${err instanceof Error?err.message:String(err)}`).slice(0,200);
    await db.run(sql`UPDATE revenue_cycle_reports SET status=${status},next_attempt_at=${now+delay},last_error=${detail}
      WHERE cycle_id=${cycleId} AND claim_token=${claim} AND status IN ('sending','unknown')`);
    console.error('[revenue.notice]',cycleId,detail);
    return status;
  }
  const messageId=Number(msg?.message_id??0);
  if(!Number.isSafeInteger(messageId)||messageId<=0) {
    await db.run(sql`UPDATE revenue_cycle_reports SET status='unknown',last_error='missing_message_id'
      WHERE cycle_id=${cycleId} AND claim_token=${claim} AND status='sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE revenue_cycle_reports SET status='delivered',message_id=${messageId},last_error=NULL
    WHERE cycle_id=${cycleId} AND claim_token=${claim} AND status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepRevenueNotices(db:Db,env:Partial<Env>,now=nowSeconds()):Promise<number> {
  await db.run(sql`UPDATE revenue_cycle_reports SET status='unknown',last_error='interrupted'
    WHERE status='sending' AND claimed_at<=${now-300}`);
  if(!env.BOT_TOKEN) return 0;
  const rows=await db.all<{cycle_id:number}>(sql`SELECT cycle_id FROM revenue_cycle_reports
    WHERE status='pending' AND next_attempt_at<=${now} ORDER BY next_attempt_at,cycle_id LIMIT 25`);
  for(const row of rows) await deliverRevenueNotice(db,env,Number(row.cycle_id),now);
  return rows.length;
}
