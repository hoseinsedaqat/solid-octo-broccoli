import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { nowSeconds, formatNumber as fmtNum } from '../core/format';
import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { escapeHtml } from './telegram';
import { backButton, formatNumber, pager } from './ui';
import { listAtWarNations, declarePeace, declareWar } from '../services/declarationService';
import { publishToChannel } from '../services/channelService';
import { listRankings } from '../services/newsService';
import { notify } from '../services/notificationService';
import type { OpsCtx } from './opsCtx';
import { listPendingStrikesForOwner, REACTION_LABEL } from '../services/strikeService';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });
const fmt = formatNumber;

export const ATTACK_INTRO: KeyboardRow<InlineKeyboardButton>[] = [
  [M('🌍 انتخاب کشور برای حمله', 'war:targets:0')],
  [M('⬅️ بازگشت', 'm')],
];

/** «⚔️ حمله» طبق مشخصات: پیامی با دکمهٔ انتخاب کشور هدف */
export async function sendAttackIntro(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number } = {}) {
  const text = [
    '⚔️ <b>عملیات حمله نظامی</b>',
    '',
    'برای آغاز حمله، ابتدا کشور هدف خود را انتخاب کنید.',
    '',
    '🌍 کشور موردنظر را از فهرست زیر انتخاب کنید تا وارد مرحلهٔ بعدی عملیات شوید.',
  ].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, ATTACK_INTRO);
  else await ctx.tg.sendMessage(chatId, text, { inline: ATTACK_INTRO });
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

export async function sendPeaceList(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  const atWar = await listAtWarNations(ctx.db, nation.id);
  if (atWar.length === 0) {
    const text = '🕊️ <b>اعلام صلح</b>\n\nدر حال حاضر با کشوری در وضعیت جنگ نیستید.';
    const rows = [[M('⬅️ بازگشت به دیپلماسی', 'diplo:home')]];
    if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
    else await ctx.tg.sendMessage(chatId, text, { inline: rows });
    return;
  }
  const text = ['🕊️ <b>اعلام صلح</b>', '', 'کشوری که می‌خواهید با آن صلح کنید را انتخاب کنید:'].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = atWar.map((n) => [M(`${n.flag} ${n.name} — در جنگ از ${new Date(Number(n.since ?? 0) * 1000).toISOString().slice(0, 10)}`, `peace:do:${n.id}`)]);
  rows.push([M('⬅️ بازگشت به دیپلماسی', 'diplo:home')]);
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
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

/** فهرست کشورهای هدف برای اعلام جنگ (صفحه‌بندی ساده) */
export async function sendDeclareTargets(ctx: OpsCtx, chatId: number, userId: number, offset: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) return void noNation(ctx, chatId);
  const pageSize = 8;
  const totalRow = await ctx.db.first<{ c: number }>(sql`SELECT COUNT(*) AS c FROM nations WHERE status = 'active' AND id <> ${nation.id}`);
  const total = Number(totalRow?.c ?? 0);
  const off = Math.max(0, Math.floor(offset));
  const targets = await ctx.db.all<{ id: number; name: string; flag: string }>(
    sql`SELECT id, name, flag FROM nations WHERE status = 'active' AND id <> ${nation.id} ORDER BY world_rank ASC, name COLLATE NOCASE LIMIT ${pageSize} OFFSET ${off}`,
  );
  const text = ['⚔️ <b>اعلام جنگ</b>', '', 'کشور هدف اعلام جنگ را انتخاب کنید:', total === 0 ? '(فعلاً کشور فعالی برای انتخاب نیست)' : ''].filter(Boolean).join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = targets.map((t) => [M(`${t.flag} ${t.name}`, `wdecl:ask:${t.id}`)]);
  rows.push(...pager('wdecl:list', off, Math.max(total, targets.length), pageSize));
  rows.push([M('⬅️ بازگشت به دیپلماسی', 'diplo:home')]);
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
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
