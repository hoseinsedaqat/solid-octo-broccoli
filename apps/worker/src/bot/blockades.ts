import { sql } from '../core/sql';
import { faDateLong, faTimeShort, humanDuration, nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { acceptBlockadeAid, blockadeUnits, defendBlockade, listBlockades, listEligibleBlockadeAllies, rejectBlockadeAid,
  requestBlockadeAid, requestBlockadeNegotiation, respondBlockadeNegotiation, startBlockade, sweepExpiredBlockades, type DefenseKind } from '../services/navalBlockadeService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';
const M=(text:string,callback_data:string):InlineKeyboardButton=>({text,callback_data});
type Actor={userId:number;telegramId:number};
type Flow={intent:'start'|'defend'|'aid';targetId?:number;targetUserId?:number;blockadeId?:string;aidId?:string;kind?:DefenseKind;templateId:number;quantity?:number;duration?:number;token?:string};
async function edit(ctx:OpsCtx,chat:number,msg:number|null,text:string,inline:KeyboardRow<InlineKeyboardButton>[]){if(msg)await ctx.tg.editMessageText(chat,msg,text,inline);else await ctx.tg.sendMessage(chat,text,{inline});}
async function save(ctx:OpsCtx,userId:number,nationId:number,state:string,data:Flow){const now=nowSeconds();await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id,state,nation_id,data,updated_at,expires_at)
  VALUES (${userId},${state},${nationId},${JSON.stringify(data)},${now},${now+3600}) ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,nation_id=excluded.nation_id,data=excluded.data,updated_at=excluded.updated_at,expires_at=excluded.expires_at`);}
async function load(ctx:OpsCtx,userId:number,nationId:number,states:string[]) {
  const r=await ctx.db.first<{state:string;data:string}>(sql`SELECT state,data FROM bot_flow_states WHERE user_id=${userId} AND nation_id=${nationId} AND state IN (${states}) AND (expires_at IS NULL OR expires_at>${nowSeconds()})`);
  if(!r)throw new Error('مرحلهٔ انتخاب منقضی شده است.');return {state:r.state,data:JSON.parse(r.data) as Flow};
}
async function block(ctx:OpsCtx,id:string,nationId:number,need:'any'|'target'|'attacker'='any') {
  if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('شناسهٔ محاصره نامعتبر است.');
  const b=await ctx.db.first<{id:string;attacker_nation_id:number;target_nation_id:number;attacker_name:string;attacker_flag:string;target_name:string;target_flag:string;status:string;ends_at:number;attack_power:number;last_defense_power:number|null;last_outcome:string|null}>(sql`SELECT * FROM naval_blockades WHERE id=${id}`);
  if(!b || (need==='target'&&Number(b.target_nation_id)!==nationId) || (need==='attacker'&&Number(b.attacker_nation_id)!==nationId)
    || (need==='any'&&Number(b.target_nation_id)!==nationId&&Number(b.attacker_nation_id)!==nationId))throw new Error('این محاصره متعلق به کشور شما نیست.');
  return b;
}
const active=(b:{status:string;ends_at:number})=>b.status==='active'&&Number(b.ends_at)>nowSeconds();
async function home(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow){
  await sweepExpiredBlockades(ctx.db,ctx.env);
  const rows=await listBlockades(ctx.db,nation.id);const lines=['🚢 <b>محاصرهٔ دریایی</b>','',
    'محاصره ناوگان واقعی را تا پایان عملیات قفل می‌کند. کشور هدف می‌تواند ناوگان، گشت هوایی، کمک متحد یا مذاکره را انتخاب کند.',''];
  const kb:KeyboardRow<InlineKeyboardButton>[]=rows.map((r)=>{
    const incoming=Number(r.target_nation_id)===nation.id;
    lines.push(`• ${incoming?'🚨 علیه شما':'🚢 عملیات شما'}: ${incoming?r.attacker_flag:r.target_flag} ${escapeHtml(incoming?r.attacker_name:r.target_name)} · ${escapeHtml(humanDuration(Number(r.ends_at)-nowSeconds()))}`);
    return [M(incoming?`🛡️ دفاع از ${r.attacker_name}`:`📋 محاصرهٔ ${r.target_name}`,incoming?`blk:def:${r.id}`:`blk:view:${r.id}`)];
  });
  if(!rows.length)lines.push('محاصرهٔ فعالی ندارید.');
  kb.push([M('➕ شروع محاصره','blk:new:0')],[M('⬅️ عملیات نظامی','atk:type'),M('🌐 دیپلماسی','diplo:home')]);
  await edit(ctx,chat,msg,lines.join('\n'),kb);
}
async function targetGrid(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow,page:number){const offset=Math.max(0,Math.floor(page))*10;
  const rows=await ctx.db.all<{id:number;name:string;flag:string}>(sql`SELECT n.id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id
    WHERE n.id<>${nation.id} AND n.status='active' AND u.status='active' ORDER BY n.name LIMIT 11 OFFSET ${offset}`);
  const kb:KeyboardRow<InlineKeyboardButton>[]=rows.slice(0,10).map((r)=>[M(`${r.flag} ${r.name}`,`blk:target:${r.id}`)]);const nav:InlineKeyboardButton[]=[];
  if(page>0)nav.push(M('◀️ قبلی',`blk:new:${page-1}`));if(rows.length>10)nav.push(M('بعدی ▶️',`blk:new:${page+1}`));if(nav.length)kb.push(nav);
  kb.push([M('⬅️ بازگشت','blk:home')]);await edit(ctx,chat,msg,'🎯 کشور هدف محاصره را انتخاب کنید:',kb);
}
async function units(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow,kind:DefenseKind,prefix:string,back:string,title:string){
  const available=(await blockadeUnits(ctx.db,nation.id,kind)).filter((u)=>Number(u.available)>0).slice(0,30);
  const kb:KeyboardRow<InlineKeyboardButton>[]=available.map((u)=>[M(`${u.emoji} ${u.name_fa} — ${formatNumber(Number(u.available))} آزاد`,`${prefix}:${u.id}`)]);
  kb.push([M('⬅️ بازگشت',back)]);await edit(ctx,chat,msg,`${title}\n\n${available.length?'تجهیز آزاد را انتخاب کنید:':'تجهیز آزاد کافی وجود ندارد.'}`,kb);
}
async function quantityPrompt(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow,actor:Actor,data:Flow){
  const kind=data.intent==='defend'?data.kind!:'fleet';
  const u=(await blockadeUnits(ctx.db,nation.id,kind)).find((x)=>Number(x.id)===Number(data.templateId));
  if(!u||Number(u.available)<=0)throw new Error('تجهیز آزاد موجود نیست.');
  await save(ctx,actor.userId,nation.id,'block:quantity',data);
  const values=[...new Set([1,5,10,20,50,100,Number(u.available)].filter((n)=>n<=Number(u.available)))];
  const rows:KeyboardRow<InlineKeyboardButton>[]=[];
  for(let i=0;i<values.length;i+=3)rows.push(values.slice(i,i+3).map((v)=>M(v===Number(u.available)?`همه (${formatNumber(v)})`:formatNumber(v),`blk:q:${v}`)));
  rows.push([M('✏️ تعداد دلخواه','blk:customq')],[M('❌ انصراف','blk:home')]);
  await edit(ctx,chat,msg,`${u.emoji} <b>${escapeHtml(u.name_fa)}</b>\nتعداد آزاد: ${formatNumber(Number(u.available))}\n\nتعداد را انتخاب کنید:`,rows);
}
async function chooseQuantity(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow,actor:Actor,qty:number){
  if(!Number.isSafeInteger(qty)||qty<1||qty>1_000_000)throw new Error('تعداد باید عدد صحیح معتبر باشد.');
  const {data}=await load(ctx,actor.userId,nation.id,['block:quantity','block:quantity_input']);
  const kind=data.intent==='defend'?data.kind!:'fleet';const u=(await blockadeUnits(ctx.db,nation.id,kind)).find((x)=>Number(x.id)===Number(data.templateId));
  if(!u||qty>Number(u.available))throw new Error('تعداد از موجودی آزاد بیشتر است.');
  if(data.intent==='start'){
    const t=await ctx.db.first<{owner_user_id:number;name:string;flag:string}>(sql`SELECT n.owner_user_id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id
      WHERE n.id=${data.targetId??0} AND n.id<>${nation.id} AND n.status='active' AND u.status='active'`);
    if(!t)throw new Error('هدف دیگر فعال نیست.');
    await save(ctx,actor.userId,nation.id,'block:duration',{...data,quantity:qty,targetUserId:Number(t.owner_user_id)});
    await edit(ctx,chat,msg,`⏳ مدت محاصرهٔ ${t.flag} ${escapeHtml(t.name)} را انتخاب کنید:`,[
      [M('۱ ساعت','blk:dur:60'),M('۴ ساعت','blk:dur:240')],[M('۸ ساعت','blk:dur:480'),M('۲۴ ساعت','blk:dur:1440')],
      [M('✏️ مدت دلخواه به دقیقه','blk:customd')],[M('❌ انصراف','blk:home')]]);
  }else if(data.intent==='defend'){
    const b=await block(ctx,data.blockadeId??'',nation.id,'target');if(!active(b))throw new Error('محاصره پایان یافته است.');
    const token=randomToken(16);await save(ctx,actor.userId,nation.id,'block:def_confirm',{...data,quantity:qty,token});
    await edit(ctx,chat,msg,`🛡️ <b>پیش‌نمایش دفاع</b>\n\n${data.kind==='air'?'گشت هوایی':'ناوگان'}: ${escapeHtml(u.name_fa)} × ${formatNumber(qty)}\nقدرت پایه: ${formatNumber(qty*Number(u.defense_power))}\nنیروی متحدانِ پذیرفته‌شده نیز محاسبه می‌شود؛ نتیجه و خسارت واقعی ثبت می‌گردد.`,
      [[M('✅ دفاع قطعی',`blk:confdef:${token}`),M('❌ لغو',`blk:def:${data.blockadeId}`)]]);
  }else{
    const aid=await ctx.db.first<{blockade_id:string}>(sql`SELECT ar.blockade_id FROM naval_blockade_aid_requests ar JOIN naval_blockades b ON b.id=ar.blockade_id
      WHERE ar.id=${data.aidId??''} AND ar.ally_nation_id=${nation.id} AND ar.ally_user_id=${actor.userId} AND ar.status='pending' AND b.status='active' AND b.ends_at>${nowSeconds()}`);
    if(!aid)throw new Error('درخواست کمک دیگر فعال نیست.');
    const token=randomToken(16);await save(ctx,actor.userId,nation.id,'block:aid_confirm',{...data,quantity:qty,token});
    await edit(ctx,chat,msg,`🤝 <b>تأیید کمک متحد</b>\n\n${escapeHtml(u.name_fa)} × ${formatNumber(qty)} تا نتیجه یا پایان محاصره رزرو می‌شود؛ خسارت واقعی ممکن است.`,
      [[M('✅ اعزام',`blk:confai:${token}`),M('❌ لغو','blk:home')]]);
  }
}
async function chooseDuration(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow,actor:Actor,minutes:number){
  if(!Number.isSafeInteger(minutes)||minutes<5||minutes>7*1440)throw new Error('مدت باید بین ۵ دقیقه و ۷ روز باشد.');
  const {data}=await load(ctx,actor.userId,nation.id,['block:duration','block:duration_input']);
  if(data.intent!=='start'||!data.quantity)throw new Error('مرحلهٔ محاصره منقضی شده است.');
  const t=await ctx.db.first<{name:string;flag:string;owner_user_id:number}>(sql`SELECT name,flag,owner_user_id FROM nations WHERE id=${data.targetId??0} AND status='active'`);
  const unit=(await blockadeUnits(ctx.db,nation.id,'fleet')).find((x)=>Number(x.id)===Number(data.templateId));
  if(!t||Number(t.owner_user_id)!==Number(data.targetUserId)||!unit||Number(unit.available)<data.quantity)throw new Error('هدف یا موجودی آزاد تغییر کرده است.');
  const token=randomToken(16),duration=minutes*60;await save(ctx,actor.userId,nation.id,'block:start_confirm',{...data,duration,token});
  await edit(ctx,chat,msg,`🚢 <b>تأیید نهایی محاصره</b>\n\nهدف: ${t.flag} ${escapeHtml(t.name)}\nناوگان: ${escapeHtml(unit.name_fa)} × ${formatNumber(data.quantity)}\nقدرت: ${formatNumber(data.quantity*Number(unit.attack_power))}\nمدت: ${escapeHtml(humanDuration(duration))}\n\nموجودی رزرو می‌شود و به هدف هشدار خصوصی می‌رسد.`,
    [[M('✅ آغاز محاصره',`blk:confirmstart:${token}`),M('❌ لغو','blk:home')]]);
}
async function defenseMenu(ctx:OpsCtx,chat:number,msg:number|null,nation:NationRow,id:string){
  const b=await block(ctx,id,nation.id,'target');if(!active(b))throw new Error('محاصره پایان یافته است.');
  const allies=await ctx.db.first<{n:number;power:number}>(sql`SELECT COUNT(*) AS n,COALESCE(SUM(remaining*unit_power),0) AS power FROM naval_blockade_forces WHERE blockade_id=${id} AND role='ally' AND remaining>0`);
  await edit(ctx,chat,msg,`🚨 <b>دفاع در برابر محاصره</b>\n\nمهاجم: ${b.attacker_flag} ${escapeHtml(b.attacker_name)}\nقدرت محاصره: ${formatNumber(Number(b.attack_power))}\nکمک متحدان آماده: ${Number(allies?.n??0)} · قدرت ${formatNumber(Number(allies?.power??0))}\nباقی‌مانده: ${escapeHtml(humanDuration(Number(b.ends_at)-nowSeconds()))}\n\nروش دفاع یا مذاکره را انتخاب کنید:`,[
    [M('🚢 دفاع با ناوگان',`blk:df:${id}:fleet`),M('✈️ گشت هوایی',`blk:df:${id}:air`)],
    [M('🤝 درخواست کمک متحد',`blk:help:${id}`),M('🕊️ درخواست مذاکره',`blk:neg:${id}`)],[M('⬅️ محاصره‌ها','blk:home')]]);
}
export async function handleBlockadeCallback(ctx:OpsCtx,cb:{id:string;message?:{chat:{id:number};message_id:number}},actor:Actor,rest:string[]){
  const chat=cb.message?.chat.id??actor.telegramId,msg=cb.message?.message_id??null,answer=(text?:string,alert=false)=>ctx.tg.answerCallbackQuery(cb.id,text,alert);
  try{
    if(chat!==actor.telegramId)throw new Error('عملیات محاصره فقط در گفت‌وگوی خصوصی ممکن است.');
    const nation=await loadNationOwnedBy(ctx.db,actor.userId);if(!nation)throw new Error('ابتدا کشور بسازید.');
    const sub=rest[0]??'home',a=rest[1]??'',b=rest[2]??'',c=rest[3]??'';
    if(sub==='home')await home(ctx,chat,msg,nation);
    else if(sub==='new')await targetGrid(ctx,chat,msg,nation,Math.max(0,Number(a)||0));
    else if(sub==='target'&&Number.isSafeInteger(Number(a))&&Number(a)>0){
      const target=await ctx.db.first<{id:number;name:string;flag:string}>(sql`SELECT n.id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE n.id=${Number(a)} AND n.id<>${nation.id} AND n.status='active' AND u.status='active'`);
      if(!target)throw new Error('هدف فعال یافت نشد.');await units(ctx,chat,msg,nation,'fleet',`blk:au:${target.id}`,'blk:new:0',`🚢 انتخاب ناوگان برای ${target.flag} ${escapeHtml(target.name)}`);
    }else if(sub==='au'&&Number.isSafeInteger(Number(a))&&Number.isSafeInteger(Number(b)))await quantityPrompt(ctx,chat,msg,nation,actor,{intent:'start',targetId:Number(a),templateId:Number(b)});
    else if(sub==='q')await chooseQuantity(ctx,chat,msg,nation,actor,Number(a));
    else if(sub==='customq'){const f=await load(ctx,actor.userId,nation.id,['block:quantity']);await save(ctx,actor.userId,nation.id,'block:quantity_input',f.data);await edit(ctx,chat,msg,'✏️ تعداد واحدها را به عدد وارد کنید:',[[M('❌ انصراف','blk:home')]]);}
    else if(sub==='dur')await chooseDuration(ctx,chat,msg,nation,actor,Number(a));
    else if(sub==='customd'){const f=await load(ctx,actor.userId,nation.id,['block:duration']);await save(ctx,actor.userId,nation.id,'block:duration_input',f.data);await edit(ctx,chat,msg,'✏️ مدت محاصره را به دقیقه (۵ تا ۱۰٬۰۸۰) وارد کنید:',[[M('❌ انصراف','blk:home')]]);}
    else if(sub==='confirmstart'&&/^[a-z0-9]{16}$/.test(a)){
      let f:Flow|undefined;try{f=(await load(ctx,actor.userId,nation.id,['block:start_confirm'])).data;}catch{}
      if(!f||f.token!==a){const old=await ctx.db.first(sql`SELECT id FROM naval_blockades WHERE attacker_nation_id=${nation.id} AND request_token=${a}`);if(old){await answer('این محاصره قبلاً ثبت شده است.');return {handled:'blockade:replay'};}throw new Error('پیش‌نمایش منقضی شده است.');}
      const r=await startBlockade(ctx.db,ctx.env,nation,actor,Number(f.targetId),Number(f.templateId),Number(f.quantity),Number(f.duration),a);
      await edit(ctx,chat,msg,`✅ محاصره آغاز شد و هشدار خصوصی هدف ثبت شد.\nشناسه: <code>${r.id}</code>`,[[M('📋 وضعیت',`blk:view:${r.id}`)]]);
    }else if(sub==='view'){
      const item=await block(ctx,a,nation.id);const fs=await ctx.db.all<{template_name:string;role:string;original_quantity:number;remaining:number;losses:number}>(sql`SELECT template_name,role,original_quantity,remaining,losses FROM naval_blockade_forces WHERE blockade_id=${a} ORDER BY added_at,id`);
      const lines=[`🚢 <b>وضعیت محاصره</b>`,`مهاجم: ${item.attacker_flag} ${escapeHtml(item.attacker_name)}`,`هدف: ${item.target_flag} ${escapeHtml(item.target_name)}`,
        `وضعیت: ${item.status==='active'?'فعال':escapeHtml(item.status)}`,`قدرت فعلی: ${formatNumber(Number(item.attack_power))}`,
        `پایان: ${faDateLong(Number(item.ends_at))} ${faTimeShort(Number(item.ends_at))} تهران`,...(item.last_defense_power===null?[]:[`آخرین قدرت دفاع: ${formatNumber(Number(item.last_defense_power))}`]),'',
        ...fs.map((f)=>`• ${escapeHtml(f.template_name)} (${escapeHtml(f.role)}): ${formatNumber(Number(f.original_quantity))} · خسارت ${formatNumber(Number(f.losses))} · رزرو ${formatNumber(Number(f.remaining))}`)];
      const kb:KeyboardRow<InlineKeyboardButton>[]=[];if(active(item)&&Number(item.target_nation_id)===nation.id)kb.push([M('🛡️ دفاع',`blk:def:${a}`)]);kb.push([M('⬅️ محاصره‌ها','blk:home')]);await edit(ctx,chat,msg,lines.join('\n'),kb);
    }else if(sub==='def')await defenseMenu(ctx,chat,msg,nation,a);
    else if(sub==='df'&&['fleet','air'].includes(b)){const item=await block(ctx,a,nation.id,'target');if(!active(item))throw new Error('محاصره پایان یافته است.');
      await units(ctx,chat,msg,nation,b as DefenseKind,`blk:di:${a}:${b}`,`blk:def:${a}`,b==='fleet'?'🚢 انتخاب ناوگان دفاعی':'✈️ انتخاب گشت هوایی');}
    else if(sub==='di'&&['fleet','air'].includes(b)&&Number.isSafeInteger(Number(c))){const item=await block(ctx,a,nation.id,'target');if(!active(item))throw new Error('محاصره پایان یافته است.');
      await quantityPrompt(ctx,chat,msg,nation,actor,{intent:'defend',blockadeId:a,kind:b as DefenseKind,templateId:Number(c)});}
    else if(sub==='confdef'&&/^[a-z0-9]{16}$/.test(a)){
      let f:Flow|undefined;try{f=(await load(ctx,actor.userId,nation.id,['block:def_confirm'])).data;}catch{}
      if(!f||f.token!==a){const old=await ctx.db.first(sql`SELECT id FROM naval_blockade_battles WHERE target_nation_id=${nation.id} AND request_token=${a}`);if(old){await answer('این دفاع قبلاً ثبت شده است.');return {handled:'blockade:def_replay'};}throw new Error('پیش‌نمایش منقضی شده است.');}
      const r=await defendBlockade(ctx.db,ctx.env,nation,actor,String(f.blockadeId),f.kind!,Number(f.templateId),Number(f.quantity),a);
      await edit(ctx,chat,msg,`✅ دفاع ثبت شد.\nنتیجه: ${r.outcome==='lifted'?'محاصره شکسته شد':'محاصره برقرار ماند'}\nشناسه نبرد: <code>${r.id}</code>`,[[M('📋 وضعیت',`blk:view:${f.blockadeId}`)],[M('⬅️ محاصره‌ها','blk:home')]]);
    }else if(sub==='help'){
      const item=await block(ctx,a,nation.id,'target');if(!active(item))throw new Error('محاصره پایان یافته است.');
      const allies=(await listEligibleBlockadeAllies(ctx.db,nation.id,a)).filter((x)=>Number(x.id)!==Number(item.attacker_nation_id));
      const kb:KeyboardRow<InlineKeyboardButton>[]=allies.map((x)=>[M(`${x.flag} ${x.name}`,`blk:helpick:${a}:${x.id}`)]);kb.push([M('⬅️ دفاع',`blk:def:${a}`)]);
      await edit(ctx,chat,msg,allies.length?'🤝 متحد موردنظر را انتخاب کنید:':'متحد فعال قابل دعوتی پیدا نشد.',kb);
    }else if(sub==='helpick'&&Number.isSafeInteger(Number(b))){await requestBlockadeAid(ctx.db,ctx.env,nation,actor,a,Number(b));await defenseMenu(ctx,chat,msg,nation,a);}
    else if(sub==='aok'){
      const aid=await ctx.db.first(sql`SELECT ar.id FROM naval_blockade_aid_requests ar JOIN naval_blockades b ON b.id=ar.blockade_id
        WHERE ar.id=${a} AND ar.ally_nation_id=${nation.id} AND ar.ally_user_id=${actor.userId} AND ar.status='pending' AND b.status='active' AND b.ends_at>${nowSeconds()}`);
      if(!aid)throw new Error('درخواست کمک متعلق به شما نیست یا پایان یافته است.');await units(ctx,chat,msg,nation,'fleet',`blk:ai:${a}`,'blk:home','🤝 ناوگان کمک متحد را انتخاب کنید:');
    }else if(sub==='ai'&&Number.isSafeInteger(Number(b))){
      const aid=await ctx.db.first(sql`SELECT ar.id FROM naval_blockade_aid_requests ar JOIN naval_blockades b ON b.id=ar.blockade_id WHERE ar.id=${a}
        AND ar.ally_nation_id=${nation.id} AND ar.ally_user_id=${actor.userId} AND ar.status='pending' AND b.status='active' AND b.ends_at>${nowSeconds()}`);
      if(!aid)throw new Error('درخواست کمک معتبر نیست.');await quantityPrompt(ctx,chat,msg,nation,actor,{intent:'aid',aidId:a,templateId:Number(b)});
    }else if(sub==='ano'){await rejectBlockadeAid(ctx.db,ctx.env,nation,actor,a);await home(ctx,chat,msg,nation);}
    else if(sub==='confai'&&/^[a-z0-9]{16}$/.test(a)){
      let f:Flow|undefined;try{f=(await load(ctx,actor.userId,nation.id,['block:aid_confirm'])).data;}catch{}
      if(!f||f.token!==a){const old=await ctx.db.first(sql`SELECT id FROM naval_blockade_aid_requests WHERE ally_nation_id=${nation.id} AND response_token=${a}`);if(old){await answer('کمک قبلاً ثبت شده است.');return {handled:'blockade:aid_replay'};}throw new Error('پیش‌نمایش منقضی شده است.');}
      await acceptBlockadeAid(ctx.db,ctx.env,nation,actor,String(f.aidId),Number(f.templateId),Number(f.quantity),a);await home(ctx,chat,msg,nation);
    }else if(sub==='neg'){await requestBlockadeNegotiation(ctx.db,ctx.env,nation,actor,a);await defenseMenu(ctx,chat,msg,nation,a);}
    else if(sub==='ny'||sub==='nn'){await respondBlockadeNegotiation(ctx.db,ctx.env,nation,actor,a,sub==='ny');await home(ctx,chat,msg,nation);}
    else throw new Error('گزینهٔ محاصره نامعتبر است.');
    await answer();return {handled:`blockade:${sub}`};
  }catch(err){await answer(err instanceof Error?err.message:'خطای محاصره.',true);return {handled:'blockade:error'};}
}
function digits(text:string){return text.replace(/[۰-۹]/g,(d)=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,(d)=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,،\s]/g,'');}
export async function handleBlockadeText(ctx:OpsCtx,actor:Actor,chat:number,state:string,text:string){
  try{
    if(chat!==actor.telegramId)throw new Error('این عملیات فقط در گفت‌وگوی خصوصی است.');
    const nation=await loadNationOwnedBy(ctx.db,actor.userId);if(!nation)throw new Error('ابتدا کشور بسازید.');
    const raw=digits(text);if(!/^\d+$/.test(raw))throw new Error('عدد صحیح وارد کنید.');
    if(state==='block:quantity_input')await chooseQuantity(ctx,chat,null,nation,actor,Number(raw));else await chooseDuration(ctx,chat,null,nation,actor,Number(raw));
    return {handled:'blockade:input'};
  }catch(err){await ctx.tg.sendMessage(chat,`⚠️ ${escapeHtml(err instanceof Error?err.message:'ورودی نامعتبر است.')}\nدوباره عدد وارد کنید.`,{inline:[[M('❌ انصراف','blk:home')]]});return {handled:'blockade:input_error'};}
}
