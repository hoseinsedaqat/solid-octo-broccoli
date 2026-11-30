import { ApiError } from '../core/errors';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import type { OpsCtx } from './opsCtx';
import { REPLY_MENU, mainMenu } from './ui';
import { clearNeedsNationReset } from '../services/nationResetService';
import {
  GROUP_INFO,
  TIER_LABEL_FA,
  VIP_CONTACT,
  claimCatalogEntry,
  formatToman,
  getCatalogEntry,
  listCatalog,
  listClaimTargets,
  type CatalogEntry,
  type CatalogTarget,
  type CatalogTier,
} from '../services/catalogService';

const M = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });

export function pairRows<T extends InlineKeyboardButton>(buttons: T[]): KeyboardRow<T>[] {
  const rows: KeyboardRow<T>[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
}

/* --------------------------- 🛂 انتخاب نوع کشور (ورود به بازی) --------------------------- */

export async function sendTierPicker(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number } = {}) {
  const text = [
    '🛂 <b>نوع کشور خود را انتخاب کنید</b>',
    '',
    'لطفاً یکی از دسته‌های زیر را برای شروع بازی انتخاب کنید:',
  ].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M('💎 کشورهای VIP', 'tier:vip')],
    [M('🌟 کشورهای متوسط', 'tier:medium')],
    [M('🔹 کشورهای معمولی', 'tier:regular')],
    [M('🏴 گروهک‌ها', 'tier:group')],
  ];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

const TIER_TITLES: Record<CatalogTier, string> = {
  vip: '💎 <b>کشورهای VIP</b>',
  medium: '🌟 <b>کشورهای متوسط</b>',
  regular: '🔹 <b>کشورهای عادی</b>',
  group: '🏴 <b>انتخاب گروهک</b>',
};

export async function sendTierList(ctx: OpsCtx, chatId: number, tier: CatalogTier, opts: { editMessageId?: number } = {}) {
  const entries = await listCatalog(ctx.db, tier, { onlyAvailable: true });
  let text: string;
  let rows: KeyboardRow<InlineKeyboardButton>[];
  if (entries.length === 0) {
    text = [TIER_TITLES[tier], '', 'تمام کشورهای این دسته انتخاب شده‌اند'].join('\n');
    rows = [[M('⬅️ بازگشت', 'new')]];
  } else {
    text = [
      TIER_TITLES[tier],
      '',
      tier === 'group' ? 'لطفاً گروهک موردنظر خود را انتخاب کنید:' : 'لطفاً کشور موردنظر خود را انتخاب کنید:',
    ].join('\n');
    rows = entries.map((e) =>
      tier === 'vip'
        ? [M(`${e.flag} ${e.name_fa} — ${formatToman(e.price_toman ?? 0)}`, `vipbuy:${e.key}`)]
        : [M(`${e.flag} ${e.name_fa}`, `pick:${e.key}`)],
    );
    rows.push([M('⬅️ بازگشت', 'new')]);
  }
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/* --------------------------- صفحهٔ مشخصات + تأیید نهایی --------------------------- */

export async function sendPickInfo(
  ctx: OpsCtx,
  chatId: number,
  key: string,
  opts: { editMessageId?: number } = {},
) {
  const entry = await getCatalogEntry(ctx.db, key);
  if (!entry) {
    await sendTierPicker(ctx, chatId, opts);
    return;
  }
  if (entry.owner_user_id) {
    const taken = [TIER_TITLES[entry.tier], '', `«${entry.flag} ${escapeHtml(entry.name_fa)}» قبلاً توسط بازیکن دیگری انتخاب شده است.`, '', 'لطفاً گزینهٔ دیگری را انتخاب کنید:'].join('\n');
    if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, taken, [[M('⬅️ بازگشت', `tier:${entry.tier}`)]]);
    else await ctx.tg.sendMessage(chatId, taken, { inline: [[M('⬅️ بازگشت', `tier:${entry.tier}`)]] });
    return;
  }

  let text: string;
  if (entry.tier === 'group') {
    const info = GROUP_INFO[entry.key];
    text = [
      `🏴 <b>${escapeHtml(info?.title ?? `گروهک ${entry.name_fa}`)}</b>`,
      '',
      ...(info?.lines ?? ['اطلاعات این گروهک ثبت نشده است.']),
      '',
      'نوع: گروهک — سیستم مستقل؛ با کشورهای عادی اشتباه گرفته نمی‌شود.',
      '',
      'آیا از انتخاب این گروهک مطمئن هستید؟ پس از ثبت نهایی، گروهک از فهرست انتخاب حذف می‌شود و امکان انتخاب مجدد ندارید.',
    ].join('\n');
  } else {
    text = [
      `${entry.flag} <b>${escapeHtml(entry.name_fa)}</b>`,
      '',
      `نوع: ${TIER_LABEL_FA[entry.tier]}`,
      '',
      'آیا از انتخاب این کشور مطمئن هستید؟ پس از ثبت نهایی، کشور از فهرست انتخاب حذف می‌شود و امکان انتخاب مجدد ندارید.',
    ].join('\n');
  }
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M('✅ تأیید و ثبت نهایی', `claim:${entry.key}`)],
    [M('⬅️ بازگشت', `tier:${entry.tier}`)],
  ];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/* --------------------------- 👑 خرید کشورهای VIP (پرداخت → تأیید مدیر) --------------------------- */

export async function sendVipPurchase(ctx: OpsCtx, chatId: number, key: string, opts: { editMessageId?: number } = {}) {
  const entry = await getCatalogEntry(ctx.db, key);
  if (!entry || entry.tier !== 'vip') {
    await sendTierPicker(ctx, chatId, opts);
    return;
  }
  const text = [
    `👑 <b>خرید کشور ${escapeHtml(entry.name_fa)}</b>`,
    '',
    `💰 قیمت کشور: ${formatToman(entry.price_toman ?? 0)}`,
    '',
    `برای خرید و ثبت کشور ${escapeHtml(entry.name_fa)}، لطفاً به آیدی زیر پیام دهید:`,
    '',
    `<b>${VIP_CONTACT}</b>`,
    '',
    'پس از هماهنگی و تأیید خرید، کشور برای شما ثبت خواهد شد.',
  ].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [[M('⬅️ بازگشت', 'tier:vip')]];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/* --------------------------- ثبت نهایی (claim) --------------------------- */

export const CLAIM_SUCCESS_TEXT = [
  '🎉 <b>کشور شما با موفقیت ثبت شد!</b>',
  '',
  'انتخاب شما با موفقیت در بازی ثبت گردید.',
  '',
  '✅ از این لحظه می‌توانید بازی را آغاز کنید.',
].join('\n');

export async function claimAndReply(
  ctx: OpsCtx,
  chatId: number,
  identity: { userId: number; telegramId: number; firstName: string | null },
  key: string,
  opts: { editMessageId?: number } = {},
) {
  try {
    await claimCatalogEntry(ctx.db, { userId: identity.userId, telegramId: identity.telegramId, firstName: identity.firstName }, key, ctx.settings);
  } catch (err) {
    const message = err instanceof ApiError ? err.message : 'خطا در ثبت کشور. دوباره تلاش کنید.';
    const text = [`⚠️ ${escapeHtml(message)}`].join('\n');
    const rows: KeyboardRow<InlineKeyboardButton>[] = [[M('⬅️ بازگشت', 'new')]];
    if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
    else await ctx.tg.sendMessage(chatId, text, { inline: rows });
    return;
  }
  await clearNeedsNationReset(ctx.db, identity.userId);
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, CLAIM_SUCCESS_TEXT, mainMenu(ctx.webAppUrl));
  else await ctx.tg.sendMessage(chatId, CLAIM_SUCCESS_TEXT, { inline: mainMenu(ctx.webAppUrl) });
  await ctx.tg.sendMessage(chatId, '⌨️ منوی اصلی کشور (۹ بخش) به‌صورت صفحه‌کلید پایین تلگرام نصب شد. «🔄 منوی اصلی» همیشه آن را بازمی‌گرداند.', { reply: REPLY_MENU });
}

/* --------------------------- 🎯 شبکهٔ انتخاب اهداف (دو دکمه در هر ردیف) --------------------------- */

export type TargetGridKind = 'attack' | 'peace' | 'war';

const GRID_COPY: Record<TargetGridKind, { title: string; body: string; callbackFor: (n: CatalogTarget) => string; backTo: string }> = {
  attack: {
    title: '🎯 <b>انتخاب هدف حمله</b>',
    body: 'لطفاً هدف حمله خود را انتخاب کنید:',
    callbackFor: (n) => `war:ask:${n.nationId}`,
    backTo: 'm',
  },
  peace: {
    title: '🕊️ <b>اعلام صلح</b>',
    body: 'لطفاً کشور یا گروهک موردنظر برای اعلام صلح را انتخاب کنید:',
    callbackFor: (n) => `peace:do:${n.nationId}`,
    backTo: 'diplo:home',
  },
  war: {
    title: '⚔️ <b>مراحل اعلام جنگ (۱/۳): انتخاب هدف</b>',
    body: 'فهرست کشورها/گروهک‌های فعال و دارای مالک (به‌جز کشور خودتان):\nلطفاً کشور یا گروهک موردنظر را انتخاب کنید:',
    callbackFor: (n) => `wdecl:ask:${n.nationId}`,
    backTo: 'diplo:home',
  },
};

export async function sendTargetGrid(
  ctx: OpsCtx,
  kind: TargetGridKind,
  chatId: number,
  ownerNationId: number,
  opts: { editMessageId?: number } = {},
) {
  const copy = GRID_COPY[kind];
  const entries = await listClaimTargets(ctx.db, ownerNationId);
  const buttons = entries.map((e) => M(`${e.flag} ${e.name}`, copy.callbackFor(e)));
  const rows: KeyboardRow<InlineKeyboardButton>[] = [...pairRows(buttons), [M('⬅️ بازگشت', copy.backTo)]];
  const lines = [copy.title, '', copy.body];
  if (entries.length === 0) lines.push('', 'هنوز کشور/گروهک دیگری در بازی نیست.');
  const text = lines.join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}
