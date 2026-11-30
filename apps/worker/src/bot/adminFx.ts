import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds, formatNumber } from '../core/format';
import { adjustAllRates, adjustOneRate, fxAutoEnabled, fxHistory, fxIntervalMinutes, fxMarketEnabled, fxSpreadPct, fxStatus, setFxAutoEnabled, setFxIntervalMinutes, setFxMarketEnabled, setFxSpreadPct } from '../services/currencyService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import type { OpsCtx } from './opsCtx';

const M = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });
const PAIRS: [string, string][] = [
  ['usd', 'eur'], ['gbp', 'jpy'], ['cny', 'rub'], ['cad', 'aud'],
  ['chf', 'try'], ['sar', 'aed'], ['inr', 'brl'], ['krw', 'zar'],
];
const PCT_UP = [1, 3, 5, 10];
const PCT_DOWN = [1, 3, 5, 10];

export async function sendFxManageMenu(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const status = await fxStatus(ctx.db);
  const interval = await fxIntervalMinutes(ctx.db);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M('🟢 روشن کردن بازار', 'adm:fx:market:on'), M('🔴 خاموش کردن بازار', 'adm:fx:market:off')],
    [M('📈 افزایش قیمت ارز', 'adm:fx:adjust:up'), M('📉 کاهش قیمت ارز', 'adm:fx:adjust:down')],
    [M('⚙️ تنظیم نوسان', `adm:fx:spread`), M('⏱️ تنظیم زمان نوسان', 'adm:fx:interval')],
    [M(status.auto ? '🤖 خودکار: روشن' : '🤖 خودکار: خاموش', status.auto ? 'adm:fx:auto:off' : 'adm:fx:auto:on')],
  ];
  // جفت‌ارزها دقیقاً طبق مشخصات
  const byKey = new Map<string, { currency_key: string; name_fa: string; emoji: string }>(status.rates.map((r: any) => [r.currency_key, r]));
  for (const [a, b] of PAIRS) {
    const ra = byKey.get(a); const rb = byKey.get(b);
    const pair: InlineKeyboardButton[] = [];
    if (ra) pair.push(M(`${ra.emoji ?? '💱'} ${ra.name_fa}`, `adm:fx:cur:${a}`));
    if (rb) pair.push(M(`${rb.emoji ?? '💱'} ${rb.name_fa}`, `adm:fx:cur:${b}`));
    if (pair.length) rows.push(pair);
  }
  // ارزهای باقیمانده (اگر ارزی خارج از جفت‌ها بود)
  const paired = new Set(PAIRS.flat());
  const rest = status.rates.filter((r: any) => !paired.has(r.currency_key));
  for (let i = 0; i < rest.length; i += 2) {
    rows.push(rest.slice(i, i + 2).map((r: any) => M(`${r.emoji ?? '💱'} ${r.name_fa}`, `adm:fx:cur:${r.currency_key}`)));
  }
  rows.push([M('📊 وضعیت بازار', 'adm:fx:status'), M('📜 تاریخچه تغییرات', 'adm:fx:history')]);
  rows.push([M('🔙 بازگشت', 'adm:home')]);
  const text = [
    '💱 <b>مدیریت بازار ارز</b>',
    '',
    `وضعیت بازار: ${status.market ? '🟢 باز' : '🔴 بسته'}`,
    `نوسان خودکار: ${status.auto ? '🤖 روشن' : '⏸ خاموش'} (هر ${interval} دقیقه)`,
    `گستردگی خرید/فروش: ${status.spread}٪`,
    '',
    'برای هر ارز دکمهٔ آن را بزنید:',
  ].join('\n');
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function sendFxCurrencyMenu(ctx: OpsCtx, chatId: number, messageId: number | null, currencyKey: string) {
  const row = await ctx.db.first<{ name_fa: string; emoji: string; buy_rate: number; sell_rate: number; updated_at: number }>(
    sql`SELECT name_fa, emoji, buy_rate, sell_rate, updated_at FROM currency_rates WHERE currency_key = ${currencyKey}`,
  );
  if (!row) return void (messageId ? ctx.tg.editMessageText(chatId, messageId, 'این ارز در بازار موجود نیست.', [[M('🔙 بازگشت', 'adm:fx')]]) : ctx.tg.sendMessage(chatId, 'این ارز در بازار موجود نیست.'));
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M('📈 +۱٪', `adm:fx:bump:${currencyKey}:1`), M('📈 +۳٪', `adm:fx:bump:${currencyKey}:3`)],
    [M('📈 +۵٪', `adm:fx:bump:${currencyKey}:5`), M('📈 +۱۰٪', `adm:fx:bump:${currencyKey}:10`)],
    [M('📉 −۱٪', `adm:fx:bump:${currencyKey}:-1`), M('📉 −۳٪', `adm:fx:bump:${currencyKey}:-3`)],
    [M('📉 −۵٪', `adm:fx:bump:${currencyKey}:-5`), M('📉 −۱۰٪', `adm:fx:bump:${currencyKey}:-10`)],
    [M('🔙 بازگشت', 'adm:fx')],
  ];
  const text = [
    `💱 <b>${row.emoji ?? '💱'} ${escapeHtml(row.name_fa)}</b>`,
    '',
    `نرخ خرید: <b>${formatNumber(row.buy_rate)}$</b>`,
    `نرخ فروش: <b>${formatNumber(row.sell_rate)}$</b>`,
    `آخرین به‌روزرسانی: ${new Date(Number(row.updated_at) * 1000).toLocaleString('fa-IR')}`,
  ].join('\n');
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function sendFxAdjustGrid(ctx: OpsCtx, chatId: number, messageId: number | null, dir: 'up' | 'down') {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    dir === 'up'
      ? [M('+۱٪', 'adm:fx:bumpall:1'), M('+۳٪', 'adm:fx:bumpall:3'), M('+۵٪', 'adm:fx:bumpall:5'), M('+۱۰٪', 'adm:fx:bumpall:10')]
      : [M('−۱٪', 'adm:fx:bumpall:-1'), M('−۳٪', 'adm:fx:bumpall:-3'), M('−۵٪', 'adm:fx:bumpall:-5'), M('−۱۰٪', 'adm:fx:bumpall:-10')],
    [M('🔙 بازگشت', 'adm:fx')],
  ];
  const text = dir === 'up' ? '📈 افزایش قیمت همهٔ ارزها — درصد را انتخاب کنید:' : '📉 کاهش قیمت همهٔ ارزها — درصد را انتخاب کنید:';
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function sendFxIntervalGrid(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M('۱۵ دقیقه', 'adm:fx:interval:15'), M('۳۰ دقیقه', 'adm:fx:interval:30')],
    [M('۱ ساعت', 'adm:fx:interval:60'), M('۲ ساعت', 'adm:fx:interval:120')],
    [M('🔙 بازگشت', 'adm:fx')],
  ];
  const text = '⏱️ فاصلهٔ نوسان خودکار بازار ارز را انتخاب کنید (پیش‌فرض: ۳۰ دقیقه):';
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

export async function sendFxStatus(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const status = await fxStatus(ctx.db);
  const lines = ['📊 <b>وضعیت بازار ارز</b>', ''];
  for (const r of status.rates as any[]) {
    lines.push(`${r.emoji ?? '💱'} <b>${escapeHtml(r.name_fa)}</b> — خرید ${formatNumber(r.buy_rate)}$ | فروش ${formatNumber(r.sell_rate)}$`);
  }
  lines.push('', `بازار: ${status.market ? '🟢 باز' : '🔴 بسته'} | خودکار: ${status.auto ? 'روشن' : 'خاموش'} | گسترده: ${status.spread}٪`);
  const back = [[M('🔙 بازگشت', 'adm:fx')]];
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), back);
  else await ctx.tg.sendMessage(chatId, lines.join('\n'), { inline: back });
}

export async function sendFxHistory(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const rows = await fxHistory(ctx.db, null, 15) as any[];
  const lines = ['📜 <b>تاریخچهٔ تغییرات نرخ ارز</b>', ''];
  if (rows.length === 0) lines.push('هنوز تغییری ثبت نشده است.');
  for (const r of rows) {
    const d = new Date(Number(r.created_at) * 1000).toLocaleString('fa-IR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const src = r.source === 'auto' ? '🤖 خودکار' : '🛠️ ادمین';
    lines.push(`• ${src} <b>${escapeHtml(String(r.currency_key))}</b>: ${formatNumber(r.old_buy)}→${formatNumber(r.new_buy)}$ خرید | ${d}`);
  }
  const back = [[M('🔙 بازگشت', 'adm:fx')]];
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), back);
  else await ctx.tg.sendMessage(chatId, lines.join('\n'), { inline: back });
}
