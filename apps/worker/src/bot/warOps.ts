import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { nowSeconds, formatNumber as fmtNum } from '../core/format';
import { randomToken, uuid } from '../core/ids';
import { ApiError } from '../core/errors';
import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { escapeHtml } from './telegram';
import { backButton, formatNumber } from './ui';
import { listAtWarNations, declarePeace } from '../services/declarationService';
import { publishToChannel, channelIdOf, CHANNEL_TAGLINE } from '../services/channelService';
import { deliverMilitaryMessage } from '../services/militaryOutboxService';
import { listRankings } from '../services/newsService';
import { sendTargetGrid } from './catalog';
import type { OpsCtx } from './opsCtx';
import { listPendingStrikesForOwner, REACTION_LABEL, autoResolveDueStrikes, type StrikeRow } from '../services/strikeService';
import { sendAttackTypeMenu } from './attackTypes';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });
const fmt = formatNumber;

/** «⚔️ حمله» طبق مشخصات: ابتدا «⚔️ انتخاب نوع عملیات نظامی» سپس هدف — نه مستقیم هدف */
export async function sendAttackIntro(ctx: OpsCtx, chatId: number, nationId: number, opts: { editMessageId?: number } = {}) {
  await sendAttackTypeMenu(ctx, chatId, opts);
}

/** منوی دیپلماسی (طبق مشخصات): دین، حکومت، صلح، جنگ + روابط */
export function diplomacyMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('🕌 تنظیم دین', 'rel:home'), M('🏛️ تنظیم حکومت', 'gov:home')],
    [M('🕊️ اعلام صلح', 'peace:list'), M('⚔️ اعلام جنگ', 'wdecl:list:0')],
    [M('🤝 روابط و درخواست‌ها', 'd:in'), M('🏕️ پایگاه‌های نظامی', 'base:home')],
    [M('📤📥🤝💱 تجارت بین کشورها', 'dp2:trade'), M('💵 کمک مالی خارجی', 'dp2:aid')],
    [M('🚫 تحریم اقتصادی', 'dp2:san'), M('🚢 محاصره‌های دریایی', 'blk:home')],
    [M('⬅️ بازگشت به منوی اصلی', 'm')],
  ];
}

/** Compact ASCII callbacks stay within Telegram's 64-byte limit. */
export const GOVERNMENTS: { id: string; key: string; label: string }[] = [
  { id:'king', key:'پادشاهی', label:'👑 پادشاهی' },
  { id:'republic', key:'جمهوری', label:'🏛️ جمهوری' },
  { id:'military', key:'نظامی', label:'🪖 حکومت نظامی' },
  { id:'communist', key:'کمونیستی', label:'☭ کمونیستی' },
  { id:'islamic', key:'جمهوری اسلامی', label:'☪️ جمهوری اسلامی' },
  { id:'parliament', key:'دموکراسی پارلمانی', label:'🗳️ دموکراسی پارلمانی' },
];
const governmentDef = (value:string) => GOVERNMENTS.find((g) => g.id===value || g.key===value);

export const RELIGIONS: { key: string; label: string }[] = [
  { key: 'اسلام', label: '☪️ اسلام' },
  { key: 'مسیحیت', label: '✝️ مسیحیت' },
  { key: 'یهودیت', label: '✡️ یهودیت' },
  { key: 'هندوئیسم', label: '🕉️ هندوئیسم' },
  { key: 'زرتشتی', label: '🔥 زرتشتی' },
  { key: 'بودیسم', label: '☸️ بودیسم' },
];

function pairRows(buttons: InlineKeyboardButton[]): KeyboardRow<InlineKeyboardButton>[] {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
}

export async function sendDiplomacyMenuFor(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  let warLine = '';
  if (nation) {
    const atWar = await listAtWarNations(ctx.db, nation.id);
    if (atWar.length > 0) {
      warLine = `وضعیت: <b>در جنگ</b> با ${atWar.map((w) => `${w.flag} ${escapeHtml(w.name)}`).join('، ')}`;
    } else {
      warLine = 'وضعیت: <b>در صلح</b>';
    }
  }
  const text = [
    '🌐 <b>دیپلماسی کشور</b>',
    '',
    nation ? `حکومت فعلی: <b>${escapeHtml(nation.government ?? 'جمهوری')}</b> | دین رسمی: <b>${escapeHtml(nation.religion ?? 'اسلام')}</b>` : '',
    warLine,
    ...(nation ? [await (async () => { const row = await ctx.db.first<{n:number}>(sql`SELECT COUNT(*) AS n FROM naval_blockades WHERE status='active' AND ends_at>${nowSeconds()} AND (attacker_nation_id=${nation.id} OR target_nation_id=${nation.id})`); return `محاصرهٔ دریایی فعال: <b>${Number(row?.n ?? 0)}</b>`; })()] : []),
    '',
    'عملیات موردنظر را انتخاب کنید:',
  ].filter(Boolean).join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, diplomacyMenuRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: diplomacyMenuRows() });
}

export async function sendReligionMenu(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  const current = nation.religion ?? 'اسلام';
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    ...pairRows(RELIGIONS.map((r) => M(`${r.label}${current === r.key ? ' ✅' : ''}`, `rel:set:${encodeURIComponent(r.key)}`))),
    [M('⬅️ بازگشت به دیپلماسی', 'diplo:home')],
  ];
  const text = ['🕌 <b>تنظیم دین رسمی کشور</b>', '', `دین رسمی فعلی: <b>${escapeHtml(current)}</b>`, '', 'دین جدید را انتخاب کنید:'].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function sendGovernmentMenu(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  const current = nation.government ?? 'جمهوری';
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    ...pairRows(GOVERNMENTS.map((g) => M(`${g.label}${current === g.key ? ' ✅' : ''}`, `gov:set:${g.id}`))),
    [M('⬅️ بازگشت به دیپلماسی', 'diplo:home')],
  ];
  const text = ['🏛️ <b>تنظیم نوع حکومت</b>', '', `حکومت فعلی: <b>${escapeHtml(current)}</b>`, '', 'نوع حکومت جدید را انتخاب کنید:'].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/** مرحلهٔ اول: فقط پیام تأیید نشان می‌دهد — هیچ تغییری هنوز اعمال نشده */
export async function setReligion(ctx: OpsCtx, chatId: number, userId: number, religionKey: string, opts: { editMessageId?: number } = {}) {
  const def = RELIGIONS.find((r) => r.key === religionKey);
  if (!def) {
    await ctx.tg.sendMessage(chatId, 'گزینهٔ نامعتبر است.');
    return;
  }
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  const current = nation.religion ?? 'اسلام';
  const text = [
    '🕌 <b>تأیید تغییر دین رسمی</b>',
    '',
    `🌍 کشور: ${nation.flag} <b>${escapeHtml(nation.name)}</b>`,
    `دین فعلی: <b>${escapeHtml(current)}</b>`,
    `دین جدید: <b>${def.label}</b>`,
    '',
    'آیا از ثبت دین رسمی جدید این کشور مطمئن هستید؟',
  ].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M('✅ تأیید تغییر دین', `rel:confirm:${encodeURIComponent(religionKey)}`)],
    [M('❌ انصراف', 'rel:home')],
  ];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/** مرحلهٔ دوم: اعمال قطعی — فقط وقتی دین واقعاً تغییر کرده باشد ثبت و یک‌بار در کانال اعلام می‌شود */
export async function applyReligion(ctx: OpsCtx, chatId: number, userId: number, religionKey: string, opts: { editMessageId?: number } = {}) {
  const def = RELIGIONS.find((r) => r.key === religionKey);
  if (!def) {
    await ctx.tg.sendMessage(chatId, 'گزینهٔ نامعتبر است.');
    return;
  }
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  const current = nation.religion ?? 'اسلام';
  if (current === religionKey) {
    // همان دین دوباره انتخاب شد — هیچ ثبتی و هیچ پیامی در کانال منتشر نمی‌شود
    const text = `ℹ️ دین رسمی کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> هم‌اکنون <b>${escapeHtml(religionKey)}</b> است و تغییری اعمال نشد.`;
    const rows: KeyboardRow<InlineKeyboardButton>[] = [[M('🕌 دین کشور', 'rel:home'), M('🌐 دیپلماسی', 'diplo:home')]];
    if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
    else await ctx.tg.sendMessage(chatId, text, { inline: rows });
    return;
  }
  await ctx.db.run(sql`UPDATE nations SET religion = ${religionKey}, updated_at = ${nowSeconds()} WHERE id = ${nation.id}`);
  // انتشار در کانال — فقط پس از موفق‌بودن ذخیره و دقیقاً یک‌بار
  try {
    await publishToChannel(ctx.db, ctx.env, {
      kind: 'news',
      title: '🕌🌍 دین رسمی جدید یک کشور!',
      body: [
        `${nation.flag} <b>${escapeHtml(nation.name)}</b> دین رسمی خود را انتخاب کرد.`,
        '',
        `☪️ دین رسمی: ${escapeHtml(religionKey)}`,
        '📜 مذهب رسمی این کشور در اطلاعات ملی ثبت شد.',
        '',
        '🌐 تحولات فرهنگی جهان ادامه دارد!',
      ].join('\n'),
      nationId: nation.id,
    });
  } catch (err) {
    console.error('[religion] publish failed:', err instanceof Error ? err.message : err);
  }
  const text = [
    '✅ تغییر دین با موفقیت انجام شد!',
    '',
    `🌍 کشور: ${nation.flag} <b>${escapeHtml(nation.name)}</b>`,
    `دین قبلی: <b>${escapeHtml(current)}</b> → دین جدید: <b>${escapeHtml(religionKey)}</b>`,
    '',
    '📈 اطلاعات مذهبی کشور به‌روزرسانی شد.',
  ].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [[M('🌐 دیپلماسی', 'diplo:home'), M('🏠 منو', 'm')]];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/** A short-lived confirmation binds this choice to this user and country. */
export async function setGovernment(ctx: OpsCtx, chatId:number, userId:number, governmentKey:string, opts:{editMessageId?:number}={}) {
  const def=governmentDef(governmentKey);
  if (!def) throw ApiError.validation('گزینهٔ حکومت نامعتبر است.');
  const nation=await loadNationOwnedBy(ctx.db,userId);
  if (!nation || !['active','at_war'].includes(nation.status)) throw ApiError.forbidden('کشور فعال متعلق به شما پیدا نشد.');
  const current=nation.government ?? 'جمهوری', token=randomToken(16), at=nowSeconds();
  await ctx.db.run(sql`INSERT INTO bot_flow_states(user_id,state,nation_id,data,updated_at,expires_at)
    VALUES (${userId},'gov:confirm',${nation.id},${JSON.stringify({token,choice:def.id,previous:current})},${at},${at+900})
    ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,nation_id=excluded.nation_id,data=excluded.data,
      updated_at=excluded.updated_at,expires_at=excluded.expires_at`);
  const text=['🏛️ <b>تأیید تغییر نوع حکومت</b>','',
    `🌍 کشور: ${escapeHtml(nation.flag)} <b>${escapeHtml(nation.name)}</b>`,
    `حکومت فعلی: <b>${escapeHtml(current)}</b>`,`حکومت جدید: <b>${def.label}</b>`,'',
    'آیا از ثبت نوع حکومت جدید این کشور مطمئن هستید؟'].join('\n');
  const rows:KeyboardRow<InlineKeyboardButton>[]=[
    [M('✅ تأیید تغییر حکومت',`gov:confirm:${def.id}:${token}`)],
    [M('❌ انصراف','gov:home')],
  ];
  if(opts.editMessageId) await ctx.tg.editMessageText(chatId,opts.editMessageId,text,rows);
  else await ctx.tg.sendMessage(chatId,text,{inline:rows});
}

/** Commit the owned country's change and channel queue together, once. */
export async function applyGovernment(ctx:OpsCtx,chatId:number,userId:number,governmentKey:string,token:string,opts:{editMessageId?:number}={}) {
  const def=governmentDef(governmentKey);
  if(!def || !/^[a-z0-9]{16}$/.test(token)) throw ApiError.conflict('تأیید قدیمی یا نامعتبر است؛ دوباره انتخاب کنید.');
  const at=nowSeconds();
  const flow=await ctx.db.first<{nation_id:number;data:string}>(sql`SELECT nation_id,data FROM bot_flow_states
    WHERE user_id=${userId} AND state='gov:confirm' AND (expires_at IS NULL OR expires_at>${at}) AND json_valid(data)
      AND json_extract(data,'$.token')=${token} AND json_extract(data,'$.choice')=${def.id}`);
  if(!flow) throw ApiError.conflict('پیش‌نمایش منقضی شده یا متعلق به شما نیست.');
  const draft=JSON.parse(flow.data) as {previous:string};
  const nation=await loadNationOwnedBy(ctx.db,userId,Number(flow.nation_id));
  if(!nation || nation.id!==Number(flow.nation_id) || !['active','at_war'].includes(nation.status)) throw ApiError.forbidden('مالک یا وضعیت کشور تغییر کرده است.');
  if(nation.government!==draft.previous) throw ApiError.conflict('حکومت کشور تغییر کرده است؛ دوباره انتخاب کنید.');
  if(nation.government===def.key) {
    await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id=${userId} AND state='gov:confirm' AND json_valid(data) AND json_extract(data,'$.token')=${token}`);
    const text=`ℹ️ حکومت کشور ${escapeHtml(nation.flag)} <b>${escapeHtml(nation.name)}</b> هم‌اکنون <b>${def.label}</b> است و تغییری اعمال نشد.`;
    const rows:KeyboardRow<InlineKeyboardButton>[]=[[M('🏛️ حکومت کشور','gov:home'),M('🌐 دیپلماسی','diplo:home')]];
    if(opts.editMessageId) await ctx.tg.editMessageText(chatId,opts.editMessageId,text,rows); else await ctx.tg.sendMessage(chatId,text,{inline:rows});
    return false;
  }
  const eventId=`gov:${uuid()}`;
  const plain=`🏛️ نظام حکومتی جدید یک کشور!\n\n${nation.flag} ${nation.name} نظام حکومتی خود را تغییر داد.\nحکومت جدید: ${def.label}\n\n${CHANNEL_TAGLINE}`;
  const body=`${escapeHtml(nation.flag)} <b>${escapeHtml(nation.name)}</b> نظام حکومتی خود را انتخاب کرد.\n👑 نوع حکومت: ${def.label}`;
  const result=await ctx.db.batch([
    sql`INSERT INTO military_message_outbox(id,chat_id,text,status,next_attempt_at,created_at)
      SELECT ${eventId},${channelIdOf(ctx.env)},${plain},'pending',${at},${at} FROM nations n JOIN users u ON u.id=n.owner_user_id
      JOIN bot_flow_states f ON f.user_id=${userId} AND f.nation_id=n.id
      WHERE n.id=${nation.id} AND n.owner_user_id=${userId} AND u.status='active' AND n.status IN ('active','at_war')
        AND n.government=${draft.previous} AND f.state='gov:confirm' AND (f.expires_at IS NULL OR f.expires_at>${at})
        AND json_valid(f.data) AND json_extract(f.data,'$.token')=${token} AND json_extract(f.data,'$.choice')=${def.id} RETURNING id`,
    sql`UPDATE nations SET government=${def.key},updated_at=${at} WHERE id=${nation.id} AND owner_user_id=${userId}
      AND government=${draft.previous} AND EXISTS(SELECT 1 FROM military_message_outbox WHERE id=${eventId})`,
    sql`INSERT INTO announcements(kind,title,body,audience,nation_id,is_active,created_at)
      SELECT 'news','🏛️🌍 نظام حکومتی جدید یک کشور!',${body},'global',${nation.id},1,${at}
      WHERE EXISTS(SELECT 1 FROM military_message_outbox WHERE id=${eventId})`,
    sql`INSERT INTO audit_logs(actor_user_id,action,target_type,target_id,before_json,after_json,created_at)
      SELECT ${userId},'nation.government','nation',${nation.id},${JSON.stringify({government:draft.previous})},
        ${JSON.stringify({government:def.key,eventId})},${at} WHERE EXISTS(SELECT 1 FROM military_message_outbox WHERE id=${eventId})`,
    sql`DELETE FROM bot_flow_states WHERE user_id=${userId} AND state='gov:confirm' AND json_valid(data)
      AND json_extract(data,'$.token')=${token} AND EXISTS(SELECT 1 FROM military_message_outbox WHERE id=${eventId})`,
  ]);
  if(!result[0]?.results?.length) throw ApiError.conflict('مالک، حکومت یا پیش‌نمایش تغییر کرده است؛ دوباره انتخاب کنید.');
  try { await deliverMilitaryMessage(ctx.db,ctx.env,eventId,at); }
  catch(err) { console.error('[government] channel queue failed',err instanceof Error?err.message:err); }
  const text=['✅ تغییر حکومت با موفقیت انجام شد!','',`🌍 کشور: ${escapeHtml(nation.flag)} <b>${escapeHtml(nation.name)}</b>`,
    `حکومت قبلی: <b>${escapeHtml(draft.previous)}</b> → حکومت جدید: <b>${def.label}</b>`,'','📈 اطلاعات حکومت کشور به‌روزرسانی شد.'].join('\n');
  const rows:KeyboardRow<InlineKeyboardButton>[]=[[M('🌐 دیپلماسی','diplo:home'),M('🏠 منو','m')]];
  if(opts.editMessageId) await ctx.tg.editMessageText(chatId,opts.editMessageId,text,rows); else await ctx.tg.sendMessage(chatId,text,{inline:rows});
  return true;
}

/** «🕊 اعلام صلح» طبق مشخصات: همان فهرست کامل کشورها/گروهک‌ها (۲ دکمه در هر ردیف) */
export async function sendPeaceList(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  await sendTargetGrid(ctx, 'peace', chatId, nation.id, opts);
}

export async function doPeace(ctx: OpsCtx, chatId: number, userId: number, otherNationId: number, actor: { userId: number; telegramId: number }) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  try {
    const { other } = await declarePeace(ctx.db, ctx.env, nation, otherNationId, actor);
    await ctx.tg.sendMessage(
      chatId,
      `🕊️ صلح میان <b>${escapeHtml(nation.name)}</b> و <b>${escapeHtml(other.name)}</b> برقرار شد و خبر آن در کانال رسمی منتشر شد.`,
      { inline: [[M('🌐 دیپلماسی', 'diplo:home'), M('🏠 منو', 'm')]] },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'خطا در ثبت صلح.';
    await ctx.tg.sendMessage(chatId, `⚠️ ${escapeHtml(message)}`);
  }
}

/** «⚔️ اعلام جنگ» طبق مشخصات: همان فهرست کامل کشورها/گروهک‌ها (۲ دکمه در هر ردیف) */
export async function sendDeclareTargets(ctx: OpsCtx, chatId: number, userId: number, _offset: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  await sendTargetGrid(ctx, 'war', chatId, nation.id, opts);
}

/** شمارش معکوس مهلت دفاع — دقیقه:ثانیه (ASCII مثل بقیهٔ ربات) */
export function formatDefenseCountdown(deadline: number, now: number): string {
  const remaining = Math.max(0, Math.floor(deadline - now));
  const mm = Math.floor(remaining / 60);
  const ss = remaining % 60;
  return `${mm}:${String(ss).padStart(2, '0')}`;
}

/** کارت واکنش مدافع یک حملهٔ در انتظار — شامل شمارش معکوس و دکمهٔ بروزرسانی */
export function strikeDefenseCard(strike: StrikeRow, now: number): { text: string; inline: KeyboardRow<InlineKeyboardButton>[] } {
  const text = [
    '🚨 <b>حمله موشکی در انتظار واکنش شما!</b>',
    '',
    `⚔️ مهاجم: ${strike.attacker_flag} <b>${escapeHtml(strike.attacker_name)}</b>`,
    `🚀 تعداد موشک‌های شلیک‌شده: <b>${fmt(strike.missiles_fired)} فروند</b>`,
    `⏳ مهلت باقی‌مانده: <b>${formatDefenseCountdown(strike.reaction_deadline, now)}</b> (دقیقه:ثانیه)`,
    '',
    'مهلت 40 دقیقه‌ای از لحظهٔ ثبت حمله شروع شده و با خروج از ربات یا خاموش‌شدن گوشی متوقف نمی‌شود. از تجهیزات دفاعی خود استفاده کنید:',
  ].join('\n');
  const inline: KeyboardRow<InlineKeyboardButton>[] = [
    [M(REACTION_LABEL.air_defense, `strike:react:${strike.id}:air_defense`)],
    [M(REACTION_LABEL.intercept, `strike:react:${strike.id}:intercept`), M(REACTION_LABEL.jets, `strike:react:${strike.id}:jets`)],
    [M(REACTION_LABEL.radar, `strike:react:${strike.id}:radar`), M(REACTION_LABEL.counter, `strike:react:${strike.id}:counter`)],
    [M('🔁 بروزرسانی شمارش معکوس', `strike:tick:${strike.id}`)],
  ];
  return { text, inline };
}

/** pending strikes with inline reaction buttons (shown at top of «دفاع») — مهلت‌های گذشته همین‌جا خودکار محاسبه می‌شوند */
export async function pendingStrikesCard(ctx: OpsCtx, nation: NationRow): Promise<{ text: string; inline: KeyboardRow<InlineKeyboardButton>[] } | null> {
  const now = nowSeconds();
  try {
    await autoResolveDueStrikes(ctx.db, ctx.env, now, 3);
  } catch (err) {
    console.error('[defense] خودکار-حل حملات سررسیدگذشته ناموفق:', err instanceof Error ? err.message : err);
  }
  const pending = await listPendingStrikesForOwner(ctx.db, nation.id);
  if (pending.length === 0) return null;
  return strikeDefenseCard(pending[0]!, nowSeconds());
}

function noNation(ctx: OpsCtx, chatId: number) {
  return ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.', { inline: [[M('🏳️ ساخت کشور', 'new')]] });
}

/** انتشار رتبه‌بندی کشورها در کانال رسمی (ادمین / پس از نبردهای مهم) */
export async function publishRankingsToChannel(ctx: OpsCtx, limit = 10) {
  const rows = await listRankings(ctx.db, ctx.settings, { metric: undefined, limit });
  const medals = ['🥇', '🥈', '🥉'];
  const lines = [
    '🏆 <b>رتبه‌بندی قدرت کشورهای جهان</b>',
    '',
    ...rows.map((r, i) => `${medals[i] ?? `#${i + 1}`} ${r.flag} <b>${escapeHtml(r.name)}</b> — امتیاز ${fmt(r.score)} (رتبه ${r.rank})`),
    '',
    'قدرت براساس نظامی، تجهیزات، اقتصاد، منابع و زیرساخت محاسبه می‌شود.',
  ];
  return publishToChannel(ctx.db, ctx.env, { kind: 'news', title: '🏆 رتبه‌بندی قدرت‌های جهان', body: lines.join('\n') });
}
