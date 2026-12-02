import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { loadNationOwnedBy } from '../db/queries';
import { listBaseRelations, requestBase, respondBase } from '../services/militaryBaseService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import type { OpsCtx } from './opsCtx';
const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
async function edit(ctx: OpsCtx, chat: number, message: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (message) await ctx.tg.editMessageText(chat,message,text,inline); else await ctx.tg.sendMessage(chat,text,{inline});
}
async function home(ctx: OpsCtx, chat: number, message: number | null, nationId: number, page = 0) {
  const relations = await listBaseRelations(ctx.db,nationId);
  const mine = relations.filter((r)=>Number(r.guest_nation_id)===nationId);
  const lines = ['🏕️ <b>پایگاه‌های نظامی</b>', '', `میزبان‌های من (فعال و در انتظار): ${mine.length} از ۳`,
    'میزبانی از کشورهای دیگر محدودیت تعداد ندارد. پایگاه فعال فقط برای حملهٔ زمینی به هم‌مرز میزبان مسیر ایجاد می‌کند؛ لغو فوراً مؤثر است.', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  const slice=relations.slice(page*10,page*10+10);
  if (!slice.length) lines.push('درخواست یا پایگاه فعالی وجود ندارد.');
  for (const r of slice) {
    const guest=Number(r.guest_nation_id)===nationId;
    lines.push(`• ${guest ? 'میزبان' : 'مهمان'}: ${guest ? r.host_flag : r.guest_flag} ${escapeHtml(guest ? r.host_name : r.guest_name)} — ${r.status==='active' ? Number(r.valid_owner) ? '🟢 فعال' : '⚠️ مالک تغییر کرده' : '⏳ در انتظار'}`);
    if (!guest && r.status==='pending') kb.push([M('✅ پذیرش',`base:accept:${r.id}`),M('❌ رد',`base:reject:${r.id}`)]);
    else kb.push([M(`🗑 لغو ${guest ? r.host_name : r.guest_name}`,`base:cancel:${r.id}`)]);
  }
  const nav: InlineKeyboardButton[]=[];
  if (page>0) nav.push(M('◀️ قبلی',`base:page:${page-1}`));
  if (relations.length>(page+1)*10) nav.push(M('بعدی ▶️',`base:page:${page+1}`));
  if (nav.length) kb.push(nav);
  kb.push([M('➕ درخواست میزبان جدید','base:pick:0')],[M('⬅️ دیپلماسی','diplo:home')]);
  await edit(ctx,chat,message,lines.join('\n'),kb);
}
async function pick(ctx: OpsCtx, chat: number, message: number | null, nationId: number, page: number) {
  const offset=Math.max(0,Math.floor(page||0))*10;
  const rows=await ctx.db.all<{id:number;name:string;flag:string}>(sql`SELECT n.id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id
    WHERE n.id<>${nationId} AND n.status='active' AND u.status='active' ORDER BY n.name LIMIT 11 OFFSET ${offset}`);
  const kb:KeyboardRow<InlineKeyboardButton>[]=rows.slice(0,10).map((r)=>[M(`${r.flag} ${r.name}`,`base:ask:${r.id}`)]);
  const nav:InlineKeyboardButton[]=[];
  if(page>0)nav.push(M('◀️ قبلی',`base:pick:${page-1}`)); if(rows.length>10)nav.push(M('بعدی ▶️',`base:pick:${page+1}`));
  if(nav.length)kb.push(nav); kb.push([M('⬅️ بازگشت','base:home')]);
  await edit(ctx,chat,message,'🌍 <b>انتخاب میزبان</b>\n\nمالک کشور میزبان باید درخواست را تأیید کند.',kb);
}
export async function handleBaseCallback(ctx: OpsCtx, cb: { id:string;message?:{chat:{id:number};message_id:number} }, actor: { userId:number;telegramId:number }, rest:string[]) {
  const chat=cb.message?.chat.id??actor.telegramId, message=cb.message?.message_id??null;
  const answer=(text?:string,alert=false)=>ctx.tg.answerCallbackQuery(cb.id,text,alert);
  try {
    if(chat!==actor.telegramId)throw new Error('پایگاه فقط در گفت‌وگوی خصوصی قابل مدیریت است.');
    const nation=await loadNationOwnedBy(ctx.db,actor.userId); if(!nation)throw new Error('ابتدا کشور بسازید.');
    const sub=rest[0]??'home',arg=rest[1]??'';
    if(sub==='home' || sub==='page')await home(ctx,chat,message,nation.id,sub==='page'?Math.max(0,Number(arg)||0):0);
    else if(sub==='pick')await pick(ctx,chat,message,nation.id,Math.max(0,Number(arg)||0));
    else if(sub==='ask' && Number.isSafeInteger(Number(arg)) && Number(arg)>0 && Number(arg)!==nation.id){
      const target=await ctx.db.first<{id:number;name:string;flag:string;owner_user_id:number}>(sql`SELECT n.id,n.name,n.flag,n.owner_user_id FROM nations n JOIN users u ON u.id=n.owner_user_id
        WHERE n.id=${Number(arg)} AND n.status='active' AND u.status='active'`);
      if(!target)throw new Error('میزبان فعال پیدا نشد.');
      const token=randomToken(16), now=nowSeconds();
      await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id,state,nation_id,data,updated_at,expires_at)
        VALUES (${actor.userId},'base:confirm',${nation.id},${JSON.stringify({token,hostId:Number(target.id),hostUserId:Number(target.owner_user_id)})},${now},${now+3600})
        ON CONFLICT (user_id) DO UPDATE SET state=excluded.state,nation_id=excluded.nation_id,data=excluded.data,updated_at=excluded.updated_at,expires_at=excluded.expires_at`);
      await edit(ctx,chat,message,`🏕️ <b>پیش‌نمایش درخواست پایگاه</b>\n\nمیزبان: ${target.flag} ${escapeHtml(target.name)}\nپس از تأیید میزبان، حملهٔ زمینی به هم‌مرز میزبان ممکن می‌شود. سقف شما سه میزبان است.`,
        [[M('✅ ارسال درخواست',`base:send:${token}`),M('❌ لغو','base:home')]]);
    } else if(sub==='send' && /^[a-z0-9]{16}$/.test(arg)){
      const flow=await ctx.db.first<{data:string}>(sql`SELECT data FROM bot_flow_states WHERE user_id=${actor.userId} AND nation_id=${nation.id} AND state='base:confirm'
        AND (expires_at IS NULL OR expires_at>${nowSeconds()}) AND json_valid(data) AND json_extract(data,'$.token')=${arg}`);
      if(!flow){
        const old=await ctx.db.first(sql`SELECT id FROM military_bases WHERE guest_nation_id=${nation.id} AND request_token=${arg}`);
        if(old){await answer('درخواست قبلاً ثبت شده است.');return {handled:'base:replay'};}
        throw new Error('پیش‌نمایش منقضی شده است.');
      }
      const data=JSON.parse(flow.data) as {hostId:number};
      const result=await requestBase(ctx.db,ctx.env,nation,actor,Number(data.hostId),arg);
      await edit(ctx,chat,message,`✅ درخواست ثبت شد و پیام خصوصی میزبان در صف ارسال است.\nشناسه: <code>${result.id}</code>`,[[M('🏕️ فهرست پایگاه‌ها','base:home')]]);
    } else if(['accept','reject','cancel'].includes(sub) && /^[a-f0-9-]{36}$/.test(arg)){
      await respondBase(ctx.db,ctx.env,nation,actor,arg,sub as 'accept'|'reject'|'cancel');
      await home(ctx,chat,message,nation.id);
    } else throw new Error('گزینهٔ پایگاه نامعتبر است.');
    await answer();return {handled:`base:${sub}`};
  } catch(err){await answer(err instanceof Error?err.message:'خطای پایگاه.',true);return {handled:'base:failed'};}
}
