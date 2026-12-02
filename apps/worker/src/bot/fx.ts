import { loadNationOwnedBy } from '../db/queries';
import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { formatNumber, yesNoRows, backButton } from './ui';
import { listCurrencyRates, getCurrencyRate, getHoldings, buyCurrency, sellCurrency, type CurrencyRateRow } from '../services/currencyService';
import { coins } from './telegram';
import type { OpsCtx } from './opsCtx';
import { escapeHtml } from './telegram';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });

function pairRows(buttons: InlineKeyboardButton[]): KeyboardRow<InlineKeyboardButton>[] {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
}

export function currencyHomeRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('💵 خرید ارز', 'fx:pick:buy'), M('💰 فروش ارز', 'fx:pick:sell')],
    [M('📊 نرخ ارزها', 'fx:rates')],
    [M('⬅️ بازگشت به منوی اصلی', 'm')],
  ];
}

export function currencyPickRows(side: 'buy' | 'sell', rates: CurrencyRateRow[]): KeyboardRow<InlineKeyboardButton>[] {
  return [
    ...pairRows(rates.map((r) => M(`${r.emoji} ${side === 'buy' ? 'خرید' : 'فروش'} ${r.name_fa}`, `fx:${side}:${r.currency_key}`))),
    [M('⬅️ بازگشت به بازار ارز', 'fx:home')],
  ];
}

async function ratesText(ctx: OpsCtx) {
  const rates = await listCurrencyRates(ctx.db);
  const lines = [
    '📊 <b>نرخ ارزها ($ به ازای هر واحد)</b>',
    '',
    ...rates.map((r) => `${r.emoji} <b>${r.name_fa}</b>\n   نرخ خرید: <b>${formatNumber(r.buy_rate)}</b> | نرخ فروش: <b>${formatNumber(r.sell_rate)}</b>`),
    '',
    'نرخ‌ها خودکار و هر ۳۰ دقیقه طبق وضعیت بازار بازی تغییر می‌کنند.',
  ];
  return { rates, text: lines.join('\n') };
}

export async function sendCurrencyHome(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number } = {}) {
  const text = ['💱 <b>بازار ارز جهانی</b>', '', '۱۶ ارز با نرخ‌های اختصاصی اقتصاد بازی قابل معامله‌اند.', 'عملیات موردنظر را انتخاب کنید:'].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, currencyHomeRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: currencyHomeRows() });
}

export async function sendCurrencyRates(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number } = {}) {
  const { text } = await ratesText(ctx);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [[M('🛒 خرید ارز', 'fx:pick:buy'), M('💸 فروش ارز', 'fx:pick:sell')], [M('⬅️ بازگشت به بازار ارز', 'fx:home')]];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function sendCurrencyPick(ctx: OpsCtx, chatId: number, side: 'buy' | 'sell', opts: { editMessageId?: number } = {}) {
  const rates = await listCurrencyRates(ctx.db);
  const text = side === 'buy' ? '🛒 <b>خرید کدام ارز؟</b>' : '💸 <b>فروش کدام ارز؟</b>';
  const rows = currencyPickRows(side, rates);
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/** صفحه اختصاصی یک ارز (مثلاً بازار دلار آمریکا) */
export async function sendCurrencyPageFor(
  ctx: OpsCtx,
  chatId: number,
  userId: number,
  currencyKey: string,
  opts: { editMessageId?: number } = {},
) {
  const rate = await getCurrencyRate(ctx.db, currencyKey);
  if (!rate) {
    await ctx.tg.sendMessage(chatId, 'این ارز در بازار موجود نیست.');
    return;
  }
  const nation = await loadNationOwnedBy(ctx.db, userId);
  const holdings = nation ? await getHoldings(ctx.db, nation.id) : new Map<string, number>();
  const owned = holdings.get(currencyKey) ?? 0;
  const text = [
    `${rate.emoji} <b>بازار ${escapeHtml(rate.name_fa)}</b>`,
    '',
    statLineC('نرخ خرید هر واحد', `${formatNumber(rate.buy_rate)}$`),
    statLineC('نرخ فروش هر واحد', `${formatNumber(rate.sell_rate)}$`),
    nation ? statLineC('موجودی خزانه کشور', coins(nation.treasury)) : '',
    statLineC('دارایی ارزی شما', `${formatNumber(owned)} واحد`),
    '',
    'عملیات موردنظر را انتخاب کنید:',
  ].filter(Boolean).join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M(`🛒 خرید ${rate.name_fa}`, `fx:qty:buy:${currencyKey}`), M(`💸 فروش ${rate.name_fa}`, `fx:qty:sell:${currencyKey}`)],
    [M('📊 مشاهده نرخ ارز', 'fx:rates')],
    [M('⬅️ بازگشت به بازار ارز', 'fx:home')],
  ];
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

function statLineC(label: string, value: string): string {
  return `${escapeHtml(label)}: <b>${escapeHtml(value)}</b>`;
}

/** Preview + confirm keyboard for a pending fx operation (flow state carries the payload) */
export function fxConfirmRows(token: string): KeyboardRow<InlineKeyboardButton>[] {
  return [[M('✅ تأیید', `fxc:yes:${token}`), M('❌ انصراف', `fxc:no:${token}`)]];
}

export async function fxPerform(
  ctx: OpsCtx,
  chatId: number,
  userId: number,
  side: 'buy' | 'sell',
  currencyKey: string,
  qty: number,
  draftToken?: string,
) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) {
    await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.', { inline: [[M('🏳️ ساخت کشور', 'new')]] });
    return false;
  }
  try {
    const res = side === 'buy'
      ? await buyCurrency(ctx.db, nation, currencyKey, qty, { userId, telegramId: chatId }, { draftToken })
      : await sellCurrency(ctx.db, nation, currencyKey, qty, { userId, telegramId: chatId }, { draftToken });
    const verb = side === 'buy' ? 'خریداری شد' : 'به فروش رفت';
    await ctx.tg.sendMessage(
      chatId,
      [
        `✅ <b>معامله انجام شد</b>`,
        '',
        `${res.rate.emoji} <b>${formatNumber(res.qty)} واحد ${escapeHtml(res.rate.name_fa)}</b> ${verb}.`,
        statLineC('مبلغ کل', `${formatNumber(res.total)}$`),
        statLineC('موجودی خزانه', coins(res.treasuryAfter)),
      ].join('\n'),
      { inline: [[M('💱 بازار ارز', 'fx:home'), M('🏠 منو', 'm')]] },
    );
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'خطا در معامله ارز.';
    await ctx.tg.sendMessage(chatId, `⚠️ ${escapeHtml(message)}`, { inline: [[M('💱 بازار ارز', 'fx:home')]] });
    return false;
  }
}
