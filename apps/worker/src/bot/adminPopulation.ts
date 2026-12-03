import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken, uuid } from '../core/ids';
import { loadNation, ensureNationExt } from '../db/queries';
import { populationState } from '../services/populationService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

type Actor={userId:number;telegramId:number};
const M=(text:string,callback_data:string):InlineKeyboardButton=>({text,callback_data});
async function edit(ctx:OpsCtx,chat:number,message:number|null,text:string,rows:KeyboardRow<InlineKeyboardButton>[]) {
  if(message) await ctx.tg.editMessageText(chat,message,text,rows); else await ctx.tg.sendMessage(chat,text,{inline:rows});
}
async function setFlow(ctx:OpsCtx,actor:Actor,state:string,nationId:number,data:Record<string,unknown>,at=nowSeconds()) {
  await ctx.db.run(sql`INSERT INTO bot_flow_states(user_id,state,nation_id,data,updated_at,expires_at)
    VALUES(${actor.userId},${state},${nationId},${JSON.stringify(data)},${at},${at+900})
    ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,nation_id=excluded.nation_id,data=excluded.data,
      updated_at=excluded.updated_at,expires_at=excluded.expires_at`);
}
async function list(ctx:OpsCtx,chat:number,message:number|null,pageNumber:number) {
  const page=Number.isSafeInteger(pageNumber)?Math.max(0,Math.min(pageNumber,100000)):0;
  const nations=await ctx.db.all<{id:number;name:string;flag:string}>(sql`SELECT id,name,flag FROM nations
    WHERE status IN ('active','at_war') ORDER BY name,id LIMIT 17 OFFSET ${page*16}`);
  const rows:KeyboardRow<InlineKeyboardButton>[]=[];
  for(let i=0;i<Math.min(16,nations.length);i+=2) rows.push(nations.slice(i,i+2).map(n=>M(`${n.flag} ${n.name}`.slice(0,40),`adm:pop:country:${n.id}`)));
  const nav:InlineKeyboardButton[]=[];
  if(page>0) nav.push(M('⬅️ قبلی',`adm:pop:page:${page-1}`));
  if(nations.length>16) nav.push(M('بعدی ➡️',`adm:pop:page:${page+1}`));
  if(nav.length) rows.push(nav);
  rows.push([M('⬅️ پنل مدیریت','adm:home')]);
  await edit(ctx,chat,message,'👥 <b>افزایش جمعیت</b>\n\nکشور فعال را انتخاب کنید. رشد و تلفات قبلی دست‌نخورده می‌مانند.',rows);
}
async function choose(ctx:OpsCtx,chat:number,message:number|null,id:number) {
  if(!Number.isSafeInteger(id)||id<=0) throw new Error('کشور نامعتبر است.');
  const n=await loadNation(ctx.db,id);
  if(!['active','at_war'].includes(n.status)) throw new Error('کشور فعال نیست.');
  const p=await populationState(ctx.db,n);
  await edit(ctx,chat,message,`👥 <b>افزایش جمعیت</b>\n\n${n.flag} <b>${escapeHtml(n.name)}</b>\nجمعیت کنونی: ${formatNumber(p.total)} نفر\n\nمقدار افزایش را انتخاب کنید:`,[
    [M('➕ ۲٬۰۰۰',`adm:pop:amount:${id}:2000`),M('➕ ۵٬۰۰۰',`adm:pop:amount:${id}:5000`)],
    [M('➕ ۱۰٬۰۰۰',`adm:pop:amount:${id}:10000`),M('✏️ عدد دلخواه',`adm:pop:custom:${id}`)],
    [M('⬅️ کشورها','adm:pop')],
  ]);
}
async function preview(ctx:OpsCtx,actor:Actor,chat:number,message:number|null,id:number,amount:number) {
  if(!Number.isSafeInteger(id)||id<=0||!Number.isSafeInteger(amount)||amount<2000||amount>10000) throw new Error('افزایش باید عدد صحیح بین ۲٬۰۰۰ تا ۱۰٬۰۰۰ نفر باشد.');
  let snapshot:{name:string;flag:string;owner:number|null;before:number;revision:number}|undefined;
  for(let i=0;i<3;i++) {
    const n=await loadNation(ctx.db,id);
    if(!['active','at_war'].includes(n.status)) throw new Error('کشور فعال نیست.');
    await ensureNationExt(ctx.db,id);
    const first=await ctx.db.first<{population_revision:number}>(sql`SELECT population_revision FROM nation_state_ext WHERE nation_id=${id}`);
    const pop=await populationState(ctx.db,n);
    const last=await ctx.db.first<{population_revision:number}>(sql`SELECT population_revision FROM nation_state_ext WHERE nation_id=${id}`);
    if(Number(first?.population_revision)===Number(last?.population_revision)) {
      snapshot={name:n.name,flag:n.flag,owner:n.owner_user_id,before:pop.total,revision:Number(last?.population_revision)};break;
    }
  }
  if(!snapshot || !Number.isSafeInteger(snapshot.before+amount)) throw new Error('جمعیت هم‌زمان تغییر کرد؛ دوباره انتخاب کنید.');
  const token=randomToken(16);
  await setFlow(ctx,actor,'adminpop:confirm',id,{token,amount,...snapshot});
  await edit(ctx,chat,message,['⚠️ <b>تأیید افزایش جمعیت</b>','',`${snapshot.flag} ${escapeHtml(snapshot.name)}`,
    `جمعیت قبل: <b>${formatNumber(snapshot.before)}</b>`,`افزایش: <b>${formatNumber(amount)}</b>`,
    `جمعیت بعد: <b>${formatNumber(snapshot.before+amount)}</b>`,'','فقط همین کشور تغییر می‌کند. تأیید می‌کنید؟'].join('\n'),[
      [M('✅ تأیید',`adm:pop:yes:${token}`),M('❌ لغو','adm:pop:cancel')],
    ]);
}
async function confirm(ctx:OpsCtx,actor:Actor,token:string) {
  if(!/^[a-z0-9]{16}$/.test(token)) throw new Error('تأیید نامعتبر است.');
  const old=async()=>ctx.db.first<{nation_id:number;population_before:number;population_after:number;amount:number}>(sql`SELECT nation_id,population_before,population_after,amount
    FROM admin_population_operations WHERE admin_user_id=${actor.userId} AND request_token=${token}`);
  const previous=await old();if(previous) return {...previous,replay:true};
  const at=nowSeconds();
  const flow=await ctx.db.first<{nation_id:number;data:string}>(sql`SELECT nation_id,data FROM bot_flow_states WHERE user_id=${actor.userId}
    AND state='adminpop:confirm' AND (expires_at IS NULL OR expires_at>${at}) AND json_valid(data) AND json_extract(data,'$.token')=${token}`);
  if(!flow) throw new Error('پیش‌نمایش منقضی شده یا لغو شده است.');
  const d=JSON.parse(flow.data) as {amount:number;before:number;revision:number;owner:number|null};
  if(!Number.isSafeInteger(d.amount)||d.amount<2000||d.amount>10000||!Number.isSafeInteger(d.before)||!Number.isSafeInteger(d.revision)
    || !Number.isSafeInteger(d.before+d.amount)) throw new Error('پیش‌نمایش نامعتبر است.');
  const id=uuid();
  try {
    const result=await ctx.db.batch([
      sql`INSERT INTO admin_population_operations(id,admin_user_id,admin_telegram_id,request_token,nation_id,population_before,amount,population_after,revision_before,created_at)
        SELECT ${id},${actor.userId},${actor.telegramId},${token},n.id,${d.before},${d.amount},${d.before+d.amount},${d.revision},${at}
        FROM nations n JOIN nation_state_ext e ON e.nation_id=n.id JOIN bot_flow_states f ON f.user_id=${actor.userId} AND f.nation_id=n.id
        WHERE n.id=${Number(flow.nation_id)} AND n.status IN ('active','at_war') AND n.owner_user_id IS ${d.owner}
          AND e.population_revision=${d.revision} AND e.admin_population_delta<=${Number.MAX_SAFE_INTEGER-d.amount}
          AND f.state='adminpop:confirm' AND (f.expires_at IS NULL OR f.expires_at>${at}) AND json_valid(f.data)
          AND json_extract(f.data,'$.token')=${token} AND json_extract(f.data,'$.amount')=${d.amount} RETURNING id`,
      sql`UPDATE nation_state_ext SET admin_population_delta=admin_population_delta+${d.amount},updated_at=${at}
        WHERE nation_id=${Number(flow.nation_id)} AND EXISTS(SELECT 1 FROM admin_population_operations WHERE id=${id})`,
      sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,before_json,after_json,created_at)
        SELECT ${actor.userId},${actor.telegramId},'population.admin_increase','nation',nation_id,json_object('population',population_before),
          json_object('population',population_after,'increase',amount,'operationId',id),${at} FROM admin_population_operations WHERE id=${id}`,
      sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND state='adminpop:confirm' AND json_valid(data)
        AND json_extract(data,'$.token')=${token} AND EXISTS(SELECT 1 FROM admin_population_operations WHERE id=${id})`,
    ]);
    if(!result[0]?.results?.length) {
      const replay=await old();if(replay) return {...replay,replay:true};
      throw new Error('جمعیت، مالک یا وضعیت کشور تغییر کرده است؛ دوباره پیش‌نمایش بگیرید.');
    }
  } catch(err) { const replay=await old();if(replay)return {...replay,replay:true};throw err; }
  return {nation_id:Number(flow.nation_id),population_before:d.before,population_after:d.before+d.amount,amount:d.amount,replay:false};
}
export async function handleAdminPopulation(ctx:OpsCtx,cb:{id:string;message?:{chat:{id:number};message_id:number}},actor:Actor,rest:string[]):Promise<boolean> {
  if(rest[0]!=='pop') return false;
  const chat=cb.message?.chat.id??actor.telegramId, message=cb.message?.message_id??null;
  const answer=(text?:string,alert=false)=>ctx.tg.answerCallbackQuery(cb.id,text,alert);
  try {
    if(chat!==actor.telegramId) throw new Error('این بخش فقط در گفت‌وگوی خصوصی مدیر اصلی است.');
    const sub=rest[1]??'';
    if(sub===''||sub==='page') await list(ctx,chat,message,Number(rest[2]??0));
    else if(sub==='country') await choose(ctx,chat,message,Number(rest[2]));
    else if(sub==='amount') await preview(ctx,actor,chat,message,Number(rest[2]),Number(rest[3]));
    else if(sub==='custom') {
      const id=Number(rest[2]);const n=await loadNation(ctx.db,id);
      if(!['active','at_war'].includes(n.status)) throw new Error('کشور فعال نیست.');
      await setFlow(ctx,actor,'adminpop:input',id,{id});
      await edit(ctx,chat,message,`✏️ افزایش جمعیت ${n.flag} ${escapeHtml(n.name)}\n\nعدد صحیح بین ۲٬۰۰۰ تا ۱۰٬۰۰۰ را وارد کنید:`,[[M('❌ لغو','adm:pop:cancel')]]);
    } else if(sub==='cancel') {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND state LIKE 'adminpop:%'`);
      await list(ctx,chat,message,0);
    } else if(sub==='yes') {
      const result=await confirm(ctx,actor,String(rest[2]??''));
      await edit(ctx,chat,message,`${result.replay?'ℹ️ این تغییر قبلاً ثبت شده بود.':'✅ جمعیت ثبت شد.'}\n\nکشور #${result.nation_id}\nقبل: ${formatNumber(result.population_before)}\nافزایش: ${formatNumber(result.amount)}\nبعد: ${formatNumber(result.population_after)}`,
        [[M('👥 انتخاب کشور دیگر','adm:pop')],[M('⬅️ پنل مدیریت','adm:home')]]);
    } else throw new Error('گزینه نامعتبر است.');
    await answer();return true;
  } catch(err) { await answer(err instanceof Error?err.message:'خطای جمعیت.',true);return true; }
}
export async function handleAdminPopulationText(ctx:OpsCtx,actor:Actor,chat:number,data:string|null,text:string) {
  if(chat!==actor.telegramId) { await ctx.tg.sendMessage(chat,'این بخش فقط در گفت‌وگوی خصوصی مدیر اصلی است.');return {handled:'adminpop:private'}; }
  try {
    const value=text.replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,،\s]/g,'');
    if(!/^\d+$/.test(value)) throw new Error('عدد صحیح بین ۲٬۰۰۰ تا ۱۰٬۰۰۰ وارد کنید.');
    const d=JSON.parse(data??'{}') as {id:number};
    await preview(ctx,actor,chat,null,Number(d.id),Number(value));return {handled:'adminpop:preview'};
  } catch(err) {
    await ctx.tg.sendMessage(chat,`⚠️ ${escapeHtml(err instanceof Error?err.message:'ورودی نامعتبر است.')}\nدوباره تلاش کنید.`,{inline:[[M('❌ لغو','adm:pop:cancel')]]});
    return {handled:'adminpop:invalid'};
  }
}
