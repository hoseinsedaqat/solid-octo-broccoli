import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { nowSeconds, formatNumber as fmtNum } from '../core/format';
import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { escapeHtml } from './telegram';
import { backButton, formatNumber } from './ui';
import { listAtWarNations, declarePeace } from '../services/declarationService';
import { publishToChannel } from '../services/channelService';
import { listRankings } from '../services/newsService';
import { sendTargetGrid } from './catalog';
import type { OpsCtx } from './opsCtx';
import { listPendingStrikesForOwner, REACTION_LABEL } from '../services/strikeService';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });
const fmt = formatNumber;

/** «⚔️ حمله» طبق مشخصات: مستقیم صفحه انتخاب هدف با ۲ دکمه در هر ردیف */
export async function sendAttackIntro(ctx: OpsCtx, chatId: number, nationId: number, opts: { editMessageId?: number } = {}) {
  await sendTargetGrid(ctx, 'attack', chatId, nationId, opts);
}

/** منوی دیپلماسی (طبق مشخصات): دین، حکومت، صلح، جنگ + روابط */
export function diplomacyMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('🕌 تنظیم دین', 'rel:home'), M('🏛️ تنظیم حکومت', 'gov:home')],
    [M('🕊️ اعلام صلح', 'peace:list'), M('⚔️ اعلام جنگ', 'wdecl:list:0')],
    [M('🤝 روابط و درخواست‌ها', 'd:in')],
    [M('⬅️ بازگشت به منوی اصلی', 'm')],
  ];
}

export const GOVERNMENTS: { key: string; label: string }[] = [
  { key: 'پادشاهی', label: '👑 پادشاهی' },
  { key: 'جمهوری', label: '🏛️ جمهوری' },
  { key: 'نظامی', label: '🎖️ نظامی' },
  { key: 'کمونیستی', label: '☭ کمونیستی' },
  { key: 'جمهوری اسلامی', label: '🕌 جمهوری اسلامی' },
  { key: 'دموکراسی پارلمانی', label: '🗳️ دموکراسی پارلمانی' },
];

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
    ...pairRows(GOVERNMENTS.map((g) => M(`${g.label}${current === g.key ? ' ✅' : ''}`, `gov:set:${encodeURIComponent(g.key)}`))),
    [M('⬅️ بازگشت به دیپلماسی', 'diplo:home')],
  ];
  const text = ['🏛️ <b>تنظیم نوع حکومت</b>', '', `حکومت فعلی: <b>${escapeHtml(current)}</b>`, '', 'نوع حکومت جدید را انتخاب کنید:'].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function setReligion(ctx: OpsCtx, chatId: number, userId: number, religionKey: string) {
  const def = RELIGIONS.find((r) => r.key === religionKey);
  if (!def) {
    await ctx.tg.sendMessage(chatId, 'گزینهٔ نامعتبر است.');
    return;
  }
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  await ctx.db.run(sql`UPDATE nations SET religion = ${religionKey}, updated_at = ${nowSeconds()} WHERE id = ${nation.id}`);
  await ctx.tg.sendMessage(
    chatId,
    `✅ دین رسمی کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> با موفقیت به <b>${def.label}</b> تغییر کرد.`,
    { inline: [[M('🌐 دیپلماسی', 'diplo:home'), M('🏠 منو', 'm')]] },
  );
}

export async function setGovernment(ctx: OpsCtx, chatId: number, userId: number, governmentKey: string) {
  const def = GOVERNMENTS.find((g) => g.key === governmentKey);
  if (!def) {
    await ctx.tg.sendMessage(chatId, 'گزینهٔ نامعتبر است.');
    return;
  }
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  await ctx.db.run(sql`UPDATE nations SET government = ${governmentKey}, updated_at = ${nowSeconds()} WHERE id = ${nation.id}`);
  await ctx.tg.sendMessage(
    chatId,
    `✅ نوع حکومت کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> با موفقیت به <b>${def.label}</b> تغییر کرد.`,
    { inline: [[M('🌐 دیپلماسی', 'diplo:home'), M('🏠 منو', 'm')]] },
  );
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

/** pending strikes with inline reaction buttons (shown at top of «دفاع») */
export async function pendingStrikesCard(ctx: OpsCtx, nation: NationRow): Promise<{ text: string; inline: KeyboardRow<InlineKeyboardButton>[] } | null> {
  const pending = await listPendingStrikesForOwner(ctx.db, nation.id);
  if (pending.length === 0) return null;
  const strike = pending[0]!;
  const deadlineMin = Math.max(0, Math.round((strike.reaction_deadline - nowSeconds()) / 60));
  const text = [
    '🚨 <b>حمله موشکی در انتظار واکنش شما!</b>',
    '',
    `⚔️ مهاجم: ${strike.attacker_flag} <b>${escapeHtml(strike.attacker_name)}</b>`,
    `🚀 تعداد موشک‌های شلیک‌شده: <b>${fmt(strike.missiles_fired)} فروند</b>`,
    `⏳ مهلت باقی‌مانده: <b>${deadlineMin} دقیقه</b>`,
  ].join('\n');
  const inline: KeyboardRow<InlineKeyboardButton>[] = [
    [M(REACTION_LABEL.air_defense, `strike:react:${strike.id}:air_defense`)],
    [M(REACTION_LABEL.intercept, `strike:react:${strike.id}:intercept`), M(REACTION_LABEL.jets, `strike:react:${strike.id}:jets`)],
    [M(REACTION_LABEL.radar, `strike:react:${strike.id}:radar`), M(REACTION_LABEL.counter, `strike:react:${strike.id}:counter`)],
  ];
  return { text, inline };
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
