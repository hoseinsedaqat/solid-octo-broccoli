import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { loadNationOwnedBy } from '../db/queries';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { nationGridRows } from './pickers';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';
import type { NationRow } from '../db/queries';
import {
  TRADEABLE_RESOURCES, resourceName, resourceEmoji, createTradeOffer, listIncomingOffers, listOutgoingOffers,
  respondTradeOffer, cancelTradeOffer, createTradeDeal, listTradeDeals, cancelTradeDeal, listTradeRoutes,
  closeTradeRoute, tradeHistory, respondTradeDeal, giveWantSummary,
} from '../services/p2pTradeService';
import {
  SANCTION_TYPES, applySanction, listReceivedSanctions, listAppliedSanctions, sanctionStatus,
  createLiftRequest, listLiftRequests, listMyLiftRequests, respondLiftRequest, liftSanctionDirect,
  createSanctionContract, listSanctionContracts, respondSanctionContract,
} from '../services/sanctionService';
import {
  sendAid, listAidReceived, listAidSent, createAidRequest, listAidRequests, respondAidRequest,
  aidReport, getAidDailyLimit, aidsSentToday,
} from '../services/aidService';
import { publishToChannel } from '../services/channelService';
import type { Env } from '../types';

const M = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });
const fmt = formatNumber;
const pairRows = (buttons: InlineKeyboardButton[]): KeyboardRow<InlineKeyboardButton>[] => {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return rows;
};

/** ایدی پیام قابل ویرایش: اول opts.editMessageId، وگرنه messageId اگر مقدار > 0 داشت */
const resolveEditId = (opt?: number, msg?: number) => (opt && opt > 0 ? opt : msg && msg > 0 ? msg : undefined);

export async function loadActiveNations(db: Db, excludeNationId?: number) {
  return db.all<{ id: number; name: string; flag: string }>(
    excludeNationId
      ? sql`SELECT id, name, flag FROM nations WHERE status <> 'dissolved' AND id <> ${excludeNationId} ORDER BY name`
      : sql`SELECT id, name, flag FROM nations WHERE status <> 'dissolved' ORDER BY name`,
  );
}

const postEnv = (env?: Partial<Env>): Env => (env ?? {}) as Env;
void postEnv;

async function currentNation(ctx: OpsCtx, userId: number): Promise<NationRow | null> {
  return loadNationOwnedBy(ctx.db, userId);
}

/** فرمت مبالغ: دلار */
export const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;



/* ============================ منوی تجارت با کشورها ============================ */

export function tradeMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('📤 صادرات منابع', 'dp2:trade:sell'), M('📥 واردات منابع', 'dp2:trade:buy')],
    [M('🤝 پیشنهاد معامله', 'dp2:trade:sell'), M('📩 درخواست‌های تجاری', 'dp2:trade:inbox')],
    [M('📃 قراردادهای تجاری', 'dp2:deal:menu'), M('🚢 مسیرهای تجاری', 'dp2:routes')],
    [M('📊 تجارت فعال', 'dp2:active'), M('📜 تاریخچه معاملات', 'dp2:history')],
    [M('⬅️ بازگشت به دیپلماسی', 'diplo:home')],
  ];
}

export async function sendTradeMenu(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const me = await currentNation(ctx, userId);
  void me;
  const text = '🤝 <b>تجارت بین کشورها</b>\n\nمنابع خود را به کشورهای دیگر صادر یا از آن‌ها وارد کنید، پیشنهاد دهید و قرارداد ببندید:';
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, tradeMenuRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: tradeMenuRows() });
}

async function noNation(ctx: OpsCtx, chatId: number) {
  await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.', { inline: [[M('🏳️ ساخت کشور', 'new')]] });
}

async function resourceGrid(ctx: OpsCtx, chatId: number, messageId: number, nationId: number, cbPrefix: string, title: string, opts: { editMessageId?: number } = {}) {
  // نمایش موجودی واقعی هر کالا
  const stock = await ctx.db.all<{ resource_key: string; stock: number }>(
    sql`SELECT resource_key, stock FROM nation_resources WHERE nation_id = ${nationId}`,
  );
  const have = new Map(stock.map((r) => [r.resource_key, Number(r.stock)]));
  const buttons = TRADEABLE_RESOURCES.map((r) => M(`${r.emoji} ${r.nameFa} (${fmt(have.get(r.key) ?? 0)})`, `${cbPrefix}:${r.key}`));
  const rows = [...pairRows(buttons), [M('⬅️ بازگشت', 'dp2:trade')]];
  const text = `${title}\n\nکالای موردنظر را انتخاب کنید (موجودی شما داخل پرانتز):`;
  const editId = resolveEditId(opts.editMessageId, messageId);
  if (editId) await ctx.tg.editMessageText(chatId, editId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/* ========================= ویزارد صادرات / واردات ========================= */

async function setFlow(db: Db, userId: number, nationId: number, data: Record<string, unknown>) {
  const now = nowSeconds();
  await db.run(
    sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
         VALUES (${userId}, 'p2pflow', ${nationId}, ${JSON.stringify(data)}, ${now}, ${now + 3600})
         ON CONFLICT (user_id) DO UPDATE SET state = 'p2pflow', nation_id = excluded.nation_id, data = excluded.data,
           updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
}

async function loadFlow(db: Db, userId: number) {
  const row = await db.first<{ state: string; data: string | null; nation_id: number | null }>(
    sql`SELECT state, data, nation_id FROM bot_flow_states WHERE user_id = ${userId}`,
  );
  if (row?.state !== 'p2pflow') return null;
  try {
    return { data: JSON.parse(row.data ?? '{}') as Record<string, any>, nationId: row.nation_id };
  } catch {
    return null;
  }
}

async function targetGrid(ctx: OpsCtx, chatId: number, messageId: number, nationId: number, cbPrefix: string, title: string) {
  const nations = await loadActiveNations(ctx.db, nationId);
  const buttons = nations.map((n) => ({ text: `${n.flag} ${n.name}`.slice(0, 40), callback_data: `${cbPrefix}:${n.id}` }));
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  rows.push([M('⬅️ بازگشت', 'dp2:trade')]);
  const text = `${title}\n\nکشوری را انتخاب کنید:`;
  await ctx.tg.editMessageText(chatId, messageId, text, rows);
}

const QTY_PRESETS = [100, 1_000, 10_000, 100_000];
const moneyInputText = 'مبلغ را وارد کنید (عدد، مثلاً ۵۰۰۰۰۰):';

async function qtyGrid(ctx: OpsCtx, chatId: number, messageId: number, cbPrefix: string, title: string, extra?: KeyboardRow<InlineKeyboardButton>[]) {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  const btns = QTY_PRESETS.map((q) => M(q.toLocaleString('en-US'), `${cbPrefix}:${q}`));
  for (let i = 0; i < btns.length; i += 3) rows.push(btns.slice(i, i + 3));
  rows.push([M('✏️ مقدار دلخواه', `${cbPrefix}:custom`)]);
  if (extra) rows.push(...extra);
  rows.push([M('⬅️ بازگشت', 'dp2:trade')]);
  await ctx.tg.editMessageText(chatId, messageId, title, rows);
}

/** شروع ویزارد فروش (صادرات) یا خرید (واردات) */
export async function startTradeWizard(ctx: OpsCtx, chatId: number, messageId: number, userId: number, kind: 'export' | 'import', opts: { editMessageId?: number } = {}) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const title = kind === 'export' ? '📤 <b>صادرات منابع</b>' : '📥 <b>واردات منابع</b>';
  await resourceGrid(ctx, chatId, messageId, nation.id, kind === 'export' ? 'dp2:sellres' : 'dp2:buyres', title, opts);
}

export async function renderInbox(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const [incoming, outgoing] = await Promise.all([listIncomingOffers(ctx.db, nation.id), listOutgoingOffers(ctx.db, nation.id)]);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  const lines: string[] = ['📩 <b>درخواست‌های تجاری</b>', ''];
  lines.push(`<b>دریافتی (${incoming.length})</b>`);
  if (incoming.length === 0) lines.push('پیشنهادی دریافت نکرده‌اید.');
  for (const o of incoming.slice(0, 6)) {
    lines.push(`• ${o.from_flag} ${escapeHtml(String(o.from_name))}: ${escapeHtml(giveWantSummary(o))}${o.message ? ` — «${escapeHtml(String(o.message))}»` : ''}`);
    rows.push([M('✅ قبول', `dp2:accept:${o.id}`), M('❌ رد', `dp2:reject:${o.id}`)]);
  }
  lines.push('', `<b>ارسالی شما (${outgoing.length})</b>`);
  if (outgoing.length === 0) lines.push('پیشنهادی ارسال نکرده‌اید.');
  for (const o of outgoing.slice(0, 4)) {
    lines.push(`• به ${o.to_flag} ${escapeHtml(String(o.to_name))}: ${escapeHtml(giveWantSummary(o))}`);
    rows.push([M('🗑 لغو پیشنهاد', `dp2:cancel:${o.id}`)]);
  }
  rows.push([M('⬅️ بازگشت به تجارت', 'dp2:trade')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), rows);
}

/* ============================ قراردادهای تجاری ============================ */

export function dealsMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('➕ تنظیم قرارداد جدید', 'dp2:deal:new'), M('📥 قراردادهای پیشنهادی به من', 'dp2:deal:inbox')],
    [M('📃 قراردادهای من', 'dp2:deals')],
    [M('⬅️ بازگشت به تجارت', 'dp2:trade')],
  ];
}

export async function sendDealsMenu(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const text = [
    '📃 <b>قراردادهای تجاری</b>',
    '',
    'قرارداد = تحویل روزانهٔ کالا با قیمت توافق‌شده برای چند روز (مثلاً صادرات روزانهٔ نفت برای ۷ روز).',
    'قرارداد پس از تأیید هر دو طرف فعال می‌شود.',
  ].join('\n');
  await ctx.tg.editMessageText(chatId, messageId, text, dealsMenuRows());
}

export async function renderDealInbox(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await ctx.db.all<any>(
    sql`SELECT d.*, n.name AS seller_name, n.flag AS seller_flag FROM nation_trade_deals d
          JOIN nations n ON n.id = d.from_nation_id
         WHERE d.to_nation_id = ${nation.id} AND d.status = 'negotiating'
         ORDER BY d.created_at DESC LIMIT 10`,
  );
  const lines = ['📥 <b>قراردادهای پیشنهادی به شما</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (rows.length === 0) lines.push('قرارداد پیشنهادی‌ای در انتظار تأیید شما نیست.');
  for (const d of rows) {
    lines.push(`• ${d.seller_flag} ${escapeHtml(String(d.seller_name))}: روزانه ${fmt(Number(d.qty_per_day))} ${escapeHtml(resourceEmoji(String(d.resource_key)))} ${escapeHtml(resourceName(String(d.resource_key)))} × ${usd(Number(d.unit_price))} — ${Number(d.days)} روز`);
    kb.push([M('✅ قبول', `dp2:dealaccept:${d.id}`), M('❌ رد', `dp2:dealreject:${d.id}`)]);
  }
  kb.push([M('⬅️ بازگشت', 'dp2:deal:menu')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderDeals(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const deals = await listTradeDeals(ctx.db, nation.id);
  const lines = ['📃 <b>قراردادهای تجاری شما</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (deals.length === 0) lines.push('هنوز قراردادی ندارید.');
  for (const d of deals.slice(0, 8)) {
    const mine = d.from_nation_id === nation.id;
    const statusFa = d.status === 'active' ? '🟢 فعال' : d.status === 'negotiating' ? '🟡 در انتظار تأیید' : d.status === 'completed' ? '✅ تکمیل‌شده' : d.status === 'cancelled' ? '❌ لغوشده' : '⚠️ متوقف‌شده';
    lines.push(`• ${d.resourceEmoji} ${mine ? 'به' : 'از'} ${mine ? escapeHtml(String(d.buyer_name)) : escapeHtml(String(d.seller_name))}: روزانه ${fmt(Number(d.qty_per_day))} × ${usd(Number(d.unit_price))} — ${Number(d.runs_done)}/${Number(d.days)} روز (${statusFa})`);
    if (d.status === 'active' || d.status === 'negotiating') kb.push([M('🗑 لغو قرارداد', `dp2:dealcancel:${d.id}`)]);
  }
  kb.push([M('⬅️ بازگشت', 'dp2:deal:menu')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderActiveTrades(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const deals = (await listTradeDeals(ctx.db, nation.id)).filter((d) => d.status === 'active');
  const lines = ['📊 <b>تجارت فعال</b>', ''];
  if (deals.length === 0) lines.push('قرارداد فعالی ندارید.');
  for (const d of deals) {
    const mine = d.from_nation_id === nation.id;
    lines.push(`• ${d.resourceEmoji} <b>${escapeHtml(d.resourceName)}</b> — ${mine ? `فروش به ${escapeHtml(String(d.buyer_name))}` : `خرید از ${escapeHtml(String(d.seller_name))}`}`);
    lines.push(`   مقدار: ${fmt(Number(d.qty_per_day))} در روز × ${usd(Number(d.unit_price))} = ${usd(Number(d.qty_per_day) * Number(d.unit_price))} در روز`);
    lines.push(`   باقی‌مانده: ${Number(d.days) - Number(d.runs_done)} روز | تسویه‌شده تا امروز: ${usd(Number(d.total_settled))}`);
  }
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), [[M('⬅️ بازگشت به تجارت', 'dp2:trade')]]);
}

export async function renderTradeHistory(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const log = await tradeHistory(ctx.db, nation.id, 15);
  const lines = ['📜 <b>تاریخچه معاملات</b>', ''];
  if (log.length === 0) lines.push('هنوز معامله‌ای ثبت نشده است.');
  for (const r of log) {
    const kindFa = r.kind === 'import' ? '📥 واردات' : r.kind === 'export' ? '📤 صادرات' : '🔄 تسویهٔ قرارداد';
    lines.push(`• ${kindFa} ${escapeHtml(resourceEmoji(String(r.resource_key)))} ${fmt(Number(r.quantity))} ${escapeHtml(resourceName(String(r.resource_key)))} — ${usd(Number(r.total))}`);
  }
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), [[M('⬅️ بازگشت به تجارت', 'dp2:trade')]]);
}

export async function renderTradeRoutes(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const routes = await listTradeRoutes(ctx.db, nation.id);
  const lines = ['🚢 <b>مسیرهای تجاری</b>', '', 'مسیر تجاری پس از اولین معامله/قرارداد بین دو کشور باز می‌شود:'];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (routes.length === 0) lines.push('', 'هنوز مسیر تجاری باز نکرده‌اید.');
  for (const r of routes) {
    const mineA = r.from_nation_id === nation.id;
    const other = mineA ? { name: r.b_name, flag: r.b_flag } : { name: r.a_name, flag: r.a_flag };
    lines.push(`• ${other.flag} <b>${escapeHtml(String(other.name))}</b>`);
    kb.push([M(`🗑 بستن مسیر با ${String(other.name).slice(0, 20)}`, `dp2:routeclose:${r.id}`)]);
  }
  kb.push([M('⬅️ بازگشت به تجارت', 'dp2:trade')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

/* ========================= منوی کمک مالی خارجی ========================= */

export function aidMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('💸 ارسال کمک مالی', 'dp2:aid:send'), M('📥 کمک‌های دریافتی', 'dp2:aid:recv')],
    [M('📤 کمک‌های ارسال‌شده', 'dp2:aid:sent'), M('🤝 درخواست کمک مالی', 'dp2:aid:req')],
    [M('📋 درخواست‌های کمک مالی', 'dp2:aid:inbox'), M('📊 گزارش کمک‌ها', 'dp2:aid:report')],
    [M('⬅️ بازگشت به دیپلماسی', 'diplo:home')],
  ];
}

export async function sendAidMenu(ctx: OpsCtx, chatId: number, messageId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const today = await aidsSentToday(ctx.db, nation.id);
  const limit = await getAidDailyLimit(ctx.db);
  const text = [
    '💵 <b>کمک مالی خارجی</b>',
    '',
    `سهمیهٔ امروز شما: <b>${today}/${limit}</b> کمک ارسال‌شده`,
    '',
    'به کشورهای دیگر کمک مالی بفرستید، درخواست کمک کنید یا گزارش فعالیت مالی خارجی خود را ببینید:',
  ].join('\n');
  const editId = resolveEditId(opts.editMessageId, messageId);
  if (editId) await ctx.tg.editMessageText(chatId, editId, text, aidMenuRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: aidMenuRows() });
}

export async function targetGridFor(ctx: OpsCtx, chatId: number, messageId: number, nationId: number, cbPrefix: string, title: string) {
  const nations = await loadActiveNations(ctx.db, nationId);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < nations.length; i += 2) {
    rows.push(nations.slice(i, i + 2).map((n) => M(`${n.flag} ${n.name}`.slice(0, 40), `${cbPrefix}:${n.id}`)));
  }
  rows.push([M('⬅️ بازگشت', 'dp2:aid')]);
  await ctx.tg.editMessageText(chatId, messageId, `${title}\n\nکشوری را انتخاب کنید:`, rows);
}

export async function renderAidReceived(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await listAidReceived(ctx.db, nation.id, 10);
  const lines = ['📥 <b>کمک‌های مالی دریافتی</b>', ''];
  if (rows.length === 0) lines.push('هنوز کمک مالی دریافت نکرده‌اید.');
  for (const r of rows) {
    const d = new Date(Number(r.created_at) * 1000).toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', day: 'numeric', month: 'long' });
    lines.push(`• ${r.from_flag} ${escapeHtml(String(r.from_name))}: <b>${usd(Number(r.amount))}</b> — ${d}${r.reason ? ` — ${escapeHtml(String(r.reason))}` : ''} 🟢`);
  }
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), [[M('⬅️ بازگشت', 'dp2:aid')]]);
}

export async function renderAidSent(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await listAidSent(ctx.db, nation.id, 10);
  const lines = ['📤 <b>کمک‌های مالی ارسال‌شده</b>', ''];
  if (rows.length === 0) lines.push('هنوز کمک مالی ارسال نکرده‌اید.');
  for (const r of rows) {
    const d = new Date(Number(r.created_at) * 1000).toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', day: 'numeric', month: 'long' });
    lines.push(`• به ${r.to_flag} ${escapeHtml(String(r.to_name))}: <b>${usd(Number(r.amount))}</b> — ${d}${r.reason ? ` — ${escapeHtml(String(r.reason))}` : ''} 🟢`);
  }
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), [[M('⬅️ بازگشت', 'dp2:aid')]]);
}

export async function renderAidInbox(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await listAidRequests(ctx.db, nation.id);
  const lines = ['📋 <b>درخواست‌های کمک مالی دریافتی</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (rows.length === 0) lines.push('درخواست فعالی ندارید.');
  for (const r of rows.slice(0, 6)) {
    lines.push(`• ${r.requester_flag} ${escapeHtml(String(r.requester_name))}: <b>${usd(Number(r.amount))}</b>${r.reason ? ` — ${escapeHtml(String(r.reason))}` : ''}`);
    kb.push([M('✅ قبول', `dp2:aidaccept:${r.id}`), M('💬 مبلغ کمتر', `dp2:aidcounter:${r.id}`), M('❌ رد', `dp2:aidreject:${r.id}`)]);
  }
  kb.push([M('⬅️ بازگشت', 'dp2:aid')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderAidReport(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rep = await aidReport(ctx.db, nation.id);
  const text = [
    '📊 <b>گزارش کمک‌های مالی خارجی</b>',
    '',
    `💵 مجموع کمک‌های ارسالی: <b>${usd(rep.totalSent)}</b>`,
    `📥 مجموع کمک‌های دریافتی: <b>${usd(rep.totalReceived)}</b>`,
    `📩 درخواست‌های ارسال‌شده: <b>${rep.requestCount}</b>`,
    `📋 درخواست‌های دریافتی: <b>${rep.incomingRequestCount}</b>`,
    `🤝 کشورهای کمک‌کننده: <b>${rep.donorsCount}</b>`,
    `🌍 کشورهای دریافت‌کننده از شما: <b>${rep.aidPartnersCount}</b>`,
  ].join('\n');
  await ctx.tg.editMessageText(chatId, messageId, text, [[M('⬅️ بازگشت', 'dp2:aid')]]);
}

/* ========================= منوی تحریم اقتصادی ========================= */

export function sanctionsMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('🚫 اعمال تحریم', 'dp2:san:apply'), M('📋 تحریم‌های دریافتی', 'dp2:san:recv')],
    [M('🌍 تحریم‌های اعمال‌شده', 'dp2:san:applied'), M('🤝 درخواست لغو تحریم', 'dp2:san:liftreq')],
    [M('📜 قرارداد رفع تحریم', 'dp2:san:contracts'), M('📊 وضعیت تحریم‌ها', 'dp2:san:status')],
    [M('⬅️ بازگشت به دیپلماسی', 'diplo:home')],
  ];
}

export async function sendSanctionsMenu(ctx: OpsCtx, chatId: number, messageId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const text = [
    '🚫 <b>تحریم اقتصادی</b>',
    '',
    'تحریم فقط روابط اقتصادی بین <b>شما و کشور هدف</b> را محدود می‌کند — انبار و خزانه دست‌نخورده می‌ماند:',
    '',
    '🛢️ نفتی | 💰 مالی | 📦 تجاری | 🌐 کامل اقتصادی',
  ].join('\n');
  const editId = resolveEditId(opts.editMessageId, messageId);
  if (editId) await ctx.tg.editMessageText(chatId, editId, text, sanctionsMenuRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: sanctionsMenuRows() });
}

export function sanctionTypeGrid(cbPrefix: string): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('🛢️ نفتی', `${cbPrefix}:oil`), M('💰 مالی', `${cbPrefix}:financial`)],
    [M('📦 تجاری', `${cbPrefix}:goods`), M('🌐 کامل اقتصادی', `${cbPrefix}:full`)],
    [M('⬅️ بازگشت', 'dp2:san')],
  ];
}

export const SANCTION_DURATIONS = [7, 14, 30, 90];
export function sanctionDurationGrid(cbPrefix: string): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('۷ روز', `${cbPrefix}:7`), M('۱۴ روز', `${cbPrefix}:14`)],
    [M('۳۰ روز', `${cbPrefix}:30`), M('۹۰ روز', `${cbPrefix}:90`)],
    [M('⬅️ بازگشت', 'dp2:san:apply')],
  ];
}

export const SANCTION_REASONS: Array<{ id: string; label: string }> = [
  { id: 'aggression', label: '⚔️ تجاوز نظامی' },
  { id: 'human_rights', label: '✊ نقض حقوق بشر' },
  { id: 'nuclear', label: '☢️ برنامهٔ هسته‌ای' },
  { id: 'instability', label: '🌪️ بی‌ثباتی منطقه‌ای' },
  { id: 'treaty_violation', label: '📜 نقض تعهدات بین‌المللی' },
  { id: 'cyber', label: '💻 حملات سایبری' },
  { id: 'other', label: '📌 سایر دلایل' },
];
export function sanctionReasonGrid(cbPrefix: string): KeyboardRow<InlineKeyboardButton>[] {
  const btns = SANCTION_REASONS.map((r) => M(r.label, `${cbPrefix}:${r.id}`));
  return [...pairRows(btns), [M('⬅️ بازگشت', 'dp2:san:apply')]];
}

export async function renderReceivedSanctions(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await listReceivedSanctions(ctx.db, nation.id);
  const lines = ['📋 <b>تحریم‌های دریافتی علیه کشور شما</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (rows.length === 0) lines.push('🕊️ در حال حاضر تحریم فعالی علیه شما نیست.');
  for (const s of rows) {
    const t = SANCTION_TYPES.find((x) => x.key === s.type);
    const d = new Date(Number(s.ends_at) * 1000).toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', day: 'numeric', month: 'long' });
    const daysLeft = Math.max(0, Math.ceil((Number(s.ends_at) - nowSeconds()) / 86400));
    lines.push(`🚫 <b>تحریم اقتصادی علیه کشور شما</b>`);
    lines.push(`• از طرف: ${s.from_flag} ${escapeHtml(String(s.from_name))}`);
    lines.push(`• نوع: ${t?.emoji ?? '🚫'} ${escapeHtml(t?.label ?? String(s.type))}`);
    lines.push(`• آغاز: ${new Date(Number(s.created_at) * 1000).toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', day: 'numeric', month: 'long' })} | باقی‌مانده: <b>${daysLeft} روز</b> (تا ${d})`);
    lines.push(`• دلیل: ${s.reason ? escapeHtml(String(s.reason)) : 'ذکر نشده'} | وضعیت: 🔴 فعال`);
    kb.push([M('🤝 درخواست لغو تحریم', `dp2:san:liftreq:${s.id}`), M('📜 قرارداد رفع تحریم', `dp2:san:contract:${s.id}`)]);
  }
  kb.push([M('⬅️ بازگشت', 'dp2:san')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderAppliedSanctions(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await listAppliedSanctions(ctx.db, nation.id);
  const lines = ['🌍 <b>تحریم‌هایی که شما اعمال کرده‌اید</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (rows.length === 0) lines.push('هنوز تحریمی اعمال نکرده‌اید.');
  for (const s of rows) {
    const t = SANCTION_TYPES.find((x) => x.key === s.type);
    const daysLeft = Math.max(0, Math.ceil((Number(s.ends_at) - nowSeconds()) / 86400));
    lines.push(`• ${s.to_flag} ${escapeHtml(String(s.to_name))} — ${t?.emoji ?? '🚫'} ${escapeHtml(t?.label ?? String(s.type))} — باقی‌مانده: <b>${daysLeft} روز</b> — ${s.reason ? escapeHtml(String(s.reason)) : ''}`);
    if (s.status === 'active') kb.push([M(`🔓 لغو تحریم ${String(s.to_name).slice(0, 16)}`, `dp2:san:lift:${s.id}`)]);
  }
  kb.push([M('⬅️ بازگشت', 'dp2:san')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderLiftRequests(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const incoming = await listLiftRequests(ctx.db, nation.id);   // من تحریم‌کننده‌ام — طرف مقابل درخواست رفع فرستاده
  const mine = await listMyLiftRequests(ctx.db, nation.id);     // من تحریم‌شده‌ام — درخواست‌های ارسالی من
  const lines = ['🤝 <b>درخواست‌های لغو تحریم</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  lines.push(`<b>دریافتی (${incoming.length})</b>`);
  if (incoming.length === 0) lines.push('درخواست فعالی ندارید.');
  for (const r of incoming.slice(0, 6)) {
    const t = SANCTION_TYPES.find((x) => x.key === r.sanction_type);
    lines.push(`• از ${r.requester_flag} ${escapeHtml(String(r.requester_name))} — ${t?.emoji ?? '🚫'} ${escapeHtml(t?.label ?? '')}`);
    if (r.message) lines.push(`   «${escapeHtml(String(r.message))}»`);
    kb.push([M('✅ قبول (لغو فوری)', `dp2:san:liftaccept:${r.id}`), M('❌ رد', `dp2:san:liftreject:${r.id}`)]);
  }
  lines.push('', `<b>ارسالی شما (${mine.length})</b>`);
  if (mine.length === 0) lines.push('درخواستی ارسال نکرده‌اید.');
  for (const r of mine.slice(0, 4)) {
    const t = SANCTION_TYPES.find((x) => x.key === r.sanction_type);
    const statusFa = r.status === 'pending' ? '🟡 در انتظار پاسخ' : r.status === 'accepted' ? '✅ پذیرفته (تحریم لغو شد)' : '❌ رد شد';
    lines.push(`• به ${r.sanctioner_flag} ${escapeHtml(String(r.sanctioner_name))} — ${t?.emoji ?? '🚫'} ${escapeHtml(t?.label ?? '')} — ${statusFa}`);
  }
  kb.push([M('⬅️ بازگشت', 'dp2:san')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderSanctionContracts(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const rows = await listSanctionContracts(ctx.db, nation.id);
  const kindFa = (k: string) => k === 'full_lift' ? '🕊️ رفع کامل تحریم' : k === 'oil_resume' ? '🛢️ ازسرگیری صادرات نفت' : k === 'goods_resume' ? '📦 ازسرگیری مبادلهٔ کالا' : k === 'financial_resume' ? '💰 ازسرگیری مبادلات مالی' : k === 'compensation' ? '💰 رفع در برابر غرامت' : '📌 قرارداد رفع تحریم';
  const lines = ['📜 <b>قراردادهای رفع تحریم</b>', ''];
  const kb: KeyboardRow<InlineKeyboardButton>[] = [];
  if (rows.length === 0) lines.push('قراردادی ثبت نشده است.');
  for (const r of rows.slice(0, 6)) {
    const comp = Number(r.compensation ?? 0);
    const iAmSanctioner = r.from_nation_id === nation.id;
    lines.push(`• ${kindFa(String(r.kind))}${comp > 0 ? ` — غرامت ${usd(comp)}` : ''} (${Number(r.duration_days)} روز)`);
    lines.push(`   طرف مقابل: ${r.other_flag} ${escapeHtml(String(r.other_name))} | وضعیت: ${r.status === 'negotiating' ? '🟡 در انتظار تأیید' : r.status === 'completed' ? '✅ اجرا شد' : String(r.status)}`);
    if (r.status === 'negotiating' && iAmSanctioner) {
      kb.push([M('✅ تأیید (اجرا)', `dp2:san:contractaccept:${r.id}`), M('❌ رد', `dp2:san:contractreject:${r.id}`)]);
    }
  }
  kb.push([M('⬅️ بازگشت', 'dp2:san')]);
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), kb);
}

export async function renderSanctionStatus(ctx: OpsCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) return void noNation(ctx, chatId);
  const s = await sanctionStatus(ctx.db, nation.id);
  const c = s.counts;
  const appliedCount = { oil: 0, financial: 0, trade: 0, full: 0 } as Record<string, number>;
  for (const r of s.applied) appliedCount[r.type as string] = (appliedCount[r.type as string] ?? 0) + 1;
  const soonest = s.soonestExpiry
    ? new Date(Number(s.soonestExpiry) * 1000).toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', day: 'numeric', month: 'long' })
    : '—';
  const lines = [
    '📊 <b>وضعیت تحریم‌ها</b>',
    '',
    `🟢 تحریم‌های اعمال‌شدهٔ شما: <b>${s.applied.length}</b> (نفت: ${appliedCount.oil ?? 0} | مالی: ${appliedCount.financial ?? 0} | تجاری: ${appliedCount.trade ?? 0} | کامل: ${appliedCount.full ?? 0})`,
    `📥 تحریم‌های علیه شما: <b>${s.received.length}</b> (نفت: ${c.oil} | مالی: ${c.financial} | تجاری: ${c.trade} | کامل: ${c.full})`,
    `⏳ نزدیک‌ترین انقضای تحریم‌های علیه شما: ${soonest}`,
  ];
  await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), [[M('⬅️ بازگشت', 'dp2:san')]]);
}

/* ============================ روتر کال‌بک‌های dp2 ============================ */

const faDigits = (s: string) => s.replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,،\s]/g, '');
export const parseFaNumber = (s: string): number => {
  const n = Number(faDigits(String(s ?? '')));
  return Number.isFinite(n) ? n : NaN;
};

async function setFlowData(db: Db, userId: number, nationId: number | null, data: Record<string, unknown>) {
  const now = nowSeconds();
  await db.run(
    sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
         VALUES (${userId}, 'p2pflow', ${nationId}, ${JSON.stringify(data)}, ${now}, ${now + 3600})
         ON CONFLICT (user_id) DO UPDATE SET state = 'p2pflow', nation_id = COALESCE(excluded.nation_id, bot_flow_states.nation_id),
           data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
}

async function clearP2PFlow(db: Db, userId: number) {
  await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId}`);
}

async function getNationShort(db: Db, id: number) {
  return db.first<{ id: number; name: string; flag: string }>(sql`SELECT id, name, flag FROM nations WHERE id = ${id}`);
}

const numFa = (n: number) => Math.max(0, Math.round(n)).toLocaleString('en-US');

/** ویزارد انتخاب مبلغ/تعداد — متن نهایی را در همان پیام ویرایش می‌کند */
async function editOrSend(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, rows: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

const backToTrade: KeyboardRow<InlineKeyboardButton>[] = [[M('⬅️ بازگشت به تجارت', 'dp2:trade')]];
const backToAid: KeyboardRow<InlineKeyboardButton>[] = [[M('⬅️ بازگشت', 'dp2:aid')]];
const backToSan: KeyboardRow<InlineKeyboardButton>[] = [[M('⬅️ بازگشت', 'dp2:san')]];

export async function handleP2PCallback(
  ctx: OpsCtx,
  cb: { id: string; from?: { id?: number }; message?: { chat: { id: number }; message_id: number } },
  identity: { userId: number; telegramId: number },
  rest: string[],
): Promise<{ handled: string }> {
  const chatId = cb.message?.chat.id ?? identity.telegramId;
  const messageId = cb.message?.message_id ?? null;
  const userId = identity.userId;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  const nation = await currentNation(ctx, userId);
  const fail = async (text: string) => { await answer(text, true); return { handled: 'dp2:error' }; };
  const ok = async (handled: string, text?: string) => { await answer(text); return { handled }; };
  const needNation = async () => { if (!nation) { await noNation(ctx, chatId); return null; } return nation; };

  // ─── منوهای اصلی
  if (rest[0] === 'trade' && rest.length === 1) {
    const n = await needNation(); if (!n) return ok('dp2:trade:no_nation');
    await sendTradeMenu(ctx, chatId, userId, { editMessageId: messageId ?? undefined });
    return ok('dp2:trade');
  }
  if (rest[0] === 'aid' && rest.length === 1) {
    const n = await needNation(); if (!n) return ok('dp2:aid:no_nation');
    await sendAidMenu(ctx, chatId, messageId ?? 0, userId, { editMessageId: messageId ?? undefined });
    return ok('dp2:aid');
  }
  if (rest[0] === 'san' && rest.length === 1) {
    const n = await needNation(); if (!n) return ok('dp2:san:no_nation');
    await sendSanctionsMenu(ctx, chatId, messageId ?? 0, userId, { editMessageId: messageId ?? undefined });
    return ok('dp2:san');
  }

  // ─── تجارت: زیرمنوها
  if (rest[0] === 'trade' && rest[1] === 'sell') {
    const n = await needNation(); if (!n) return ok('dp2:sell:no_nation');
    await resourceGrid(ctx, chatId, messageId ?? 0, n.id, 'dp2:sellres', '📤 <b>صادرات منابع</b>', { editMessageId: messageId ?? undefined });
    return ok('dp2:sell');
  }
  if (rest[0] === 'trade' && rest[1] === 'buy') {
    const n = await needNation(); if (!n) return ok('dp2:buy:no_nation');
    await resourceGrid(ctx, chatId, messageId ?? 0, n.id, 'dp2:buyres', '📥 <b>واردات منابع</b>', { editMessageId: messageId ?? undefined });
    return ok('dp2:buy');
  }
  if (rest[0] === 'trade' && rest[1] === 'inbox') {
    const n = await needNation(); if (!n) return ok('dp2:inbox:no_nation');
    await renderInbox(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:inbox');
  }
  if (rest[0] === 'active') { const n = await needNation(); if (!n) return ok('dp2:active:no_nation'); await renderActiveTrades(ctx, chatId, messageId ?? 0, userId); return ok('dp2:active'); }
  if (rest[0] === 'history') { const n = await needNation(); if (!n) return ok('dp2:history:no_nation'); await renderTradeHistory(ctx, chatId, messageId ?? 0, userId); return ok('dp2:history'); }
  if (rest[0] === 'routes') { const n = await needNation(); if (!n) return ok('dp2:routes:no_nation'); await renderTradeRoutes(ctx, chatId, messageId ?? 0, userId); return ok('dp2:routes'); }
  if (rest[0] === 'deals') { const n = await needNation(); if (!n) return ok('dp2:deals:no_nation'); await renderDeals(ctx, chatId, messageId ?? 0, userId); return ok('dp2:deals'); }

  // ─── ویزارد صادرات / واردات
  if (rest[0] === 'sellres' || rest[0] === 'buyres') {
    const n = await needNation(); if (!n) return ok('dp2:pick:no_nation');
    const kind = rest[0] === 'sellres' ? 'export' : 'import';
    const resourceKey = rest[1];
    if (!TRADEABLE_RESOURCES.some((r) => r.key === resourceKey)) return fail('کالای نامعتبر است.');
    const title = kind === 'export' ? '📤 صادرات به کدام کشور؟' : '📥 واردات از کدام کشور؟';
    await targetGrid(ctx, chatId, messageId ?? 0, n.id, `dp2:${rest[0] === 'sellres' ? 'selltgt' : 'buytgt'}:${resourceKey}`, title);
    return ok('dp2:pick');
  }
  if (rest[0] === 'selltgt' || rest[0] === 'buytgt') {
    const n = await needNation(); if (!n) return ok('dp2:tgt:no_nation');
    const kind = rest[0] === 'selltgt' ? 'export' : 'import';
    const resourceKey = rest[1] ?? '';
    const targetId = Number(rest[2]);
    const target = await getNationShort(ctx.db, targetId);
    if (!target) return fail('کشور یافت نشد.');
    const cbPrefix = `dp2:${rest[0] === 'selltgt' ? 'sellqty' : 'buyqty'}:${resourceKey}:${targetId}`;
    const title = kind === 'export'
      ? `📤 صادرات ${resourceEmoji(resourceKey)} <b>${escapeHtml(resourceName(resourceKey))}</b> به ${target.flag} <b>${escapeHtml(target.name)}</b>\n\nچه مقداری صادر شود؟`
      : `📥 واردات ${resourceEmoji(resourceKey)} <b>${escapeHtml(resourceName(resourceKey))}</b> از ${target.flag} <b>${escapeHtml(target.name)}</b>\n\nچه مقداری نیاز دارید؟`;
    await qtyGrid(ctx, chatId, messageId ?? 0, cbPrefix, title);
    return ok('dp2:qty');
  }
  if (rest[0] === 'sellqty' || rest[0] === 'buyqty') {
    const n = await needNation(); if (!n) return ok('dp2:qty:no_nation');
    const kind = rest[0] === 'sellqty' ? 'export' : 'import';
    const resourceKey = rest[1] ?? '';
    const targetId = Number(rest[2]);
    const rawQty = rest[3];
    if (rawQty === 'custom') {
      await setFlowData(ctx.db, userId, n.id, { step: 'qty', kind, resourceKey, targetId });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✏️ مقدار را به عدد وارد کنید:', [[M('❌ انصراف', kind === 'export' ? 'dp2:trade:sell' : 'dp2:trade:buy')]]);
      else await ctx.tg.sendMessage(chatId, '✏️ مقدار را به عدد وارد کنید:');
      return ok('dp2:qty:custom');
    }
    const qty = Math.floor(Number(rawQty) || 0);
    if (qty <= 0) return fail('مقدار نامعتبر است.');
    if (kind === 'export') {
      // صادرات: در مقابل پول ثابت یا کالای دیگر
      if (messageId) {
        await ctx.tg.editMessageText(chatId, messageId,
          `در مقابل صادرات ${numFa(qty)} ${escapeHtml(resourceName(resourceKey))} چه می‌خواهید؟`,
          [[M('💵 پول ثابت', `dp2:want:${resourceKey}:${targetId}:${qty}:coin`), M('🔄 کالا به ازای کالا', `dp2:want:${resourceKey}:${targetId}:${qty}:res`)],
           [M('⬅️ بازگشت', `dp2:sellres:${resourceKey}`)]]);
      }
      return ok('dp2:want');
    }
    // واردات: قیمت کل پیشنهادی را بپرس
    await setFlowData(ctx.db, userId, n.id, { step: 'import_amount', resourceKey, targetId, wantQty: qty });
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💵 قیمت کل پیشنهادی (دلار) را وارد کنید:', [[M('❌ انصراف', `dp2:buyres:${resourceKey}`)]]);
    else await ctx.tg.sendMessage(chatId, '💵 قیمت کل پیشنهادی (دلار) را وارد کنید:');
    return ok('dp2:import_amount');
  }
  if (rest[0] === 'want') {
    const n = await needNation(); if (!n) return ok('dp2:want:no_nation');
    const resourceKey = rest[1] ?? ''; const targetId = Number(rest[2]); const qty = Number(rest[3]); const kind = rest[4];
    if (kind === 'coin') {
      await setFlowData(ctx.db, userId, n.id, { step: 'want_amount', resourceKey, targetId, qty, wantKind: 'coin' });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💵 مبلغ درخواستی (دلار) را وارد کنید:', [[M('❌ انصراف', `dp2:sellqty:${resourceKey}:${targetId}:1000`)]]);
      else await ctx.tg.sendMessage(chatId, '💵 مبلغ درخواستی (دلار) را وارد کنید:');
      return ok('dp2:want:coin');
    }
    // کالای درخواستی: اول خود کالا را انتخاب کن
    await resourceGrid(ctx, chatId, messageId ?? 0, n.id, `dp2:wantres:${resourceKey}:${targetId}:${qty}`, '🔄 کدام کالا را می‌خواهید؟', { editMessageId: messageId ?? undefined });
    return ok('dp2:want:res');
  }
  if (rest[0] === 'wantres') {
    const n = await needNation(); if (!n) return ok('dp2:wantres:no_nation');
    const giveRes = rest[1] ?? ''; const targetId = Number(rest[2]); const giveQty = Number(rest[3]); const wantRes = rest[4] ?? '';
    if (!TRADEABLE_RESOURCES.some((r) => r.key === wantRes)) return fail('کالای نامعتبر است.');
    const cbPrefix = `dp2:wantqty:${giveRes}:${targetId}:${giveQty}:${wantRes}`;
    await qtyGrid(ctx, chatId, messageId ?? 0, cbPrefix, `🔄 چه مقدار ${escapeHtml(resourceName(wantRes))} می‌خواهید؟\n(در مقابل ${numFa(giveQty)} ${escapeHtml(resourceName(giveRes))})`);
    return ok('dp2:wantqty');
  }
  if (rest[0] === 'wantqty') {
    const n = await needNation(); if (!n) return ok('dp2:wantqty:no_nation');
    const giveRes = rest[1] ?? ''; const targetId = Number(rest[2]); const giveQty = Number(rest[3]); const wantRes = rest[4] ?? ''; const rawQty = rest[5];
    if (rawQty === 'custom') {
      await setFlowData(ctx.db, userId, n.id, { step: 'want_qty', resourceKey: giveRes, targetId, qty: giveQty, wantResource: wantRes });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✏️ مقدار کالای درخواستی را به عدد وارد کنید:', [[M('❌ انصراف', 'dp2:trade')]]);
      return ok('dp2:want_qty:custom');
    }
    const wantQty = Math.floor(Number(rawQty) || 0);
    if (wantQty <= 0) return fail('مقدار نامعتبر است.');
    try {
      const created = await createTradeOffer(ctx.db, n.id, { targetNationId: targetId, giveKind: 'resource', giveResource: giveRes, giveQty, wantKind: 'resource', wantResource: wantRes, wantQty });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, `✅ پیشنهاد معاملهٔ شمارهٔ #${created.id} ثبت شد.\n\nمنتظر تأیید طرف مقابل باشید. ${escapeHtml(resourceName(giveRes))} تا پایان بررسی در موجودی شما می‌ماند.`, backToTrade);
      return ok('dp2:offer_created');
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'خطا در ثبت پیشنهاد');
    }
  }
  if (rest[0] === 'accept' || rest[0] === 'reject') {
    const n = await needNation(); if (!n) return ok('dp2:offer:no_nation');
    const offerId = Number(rest[1]);
    try {
      const res = await respondTradeOffer(ctx.db, n.id, { offerId, accept: rest[0] === 'accept' });
      await renderInbox(ctx, chatId, messageId ?? 0, userId);
      return ok(rest[0] === 'accept' ? 'dp2:offer_accepted' : 'dp2:offer_rejected', res.accepted ? '✅ معامله انجام شد' : '❌ رد شد');
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'خطا');
    }
  }
  if (rest[0] === 'cancel') {
    const n = await needNation(); if (!n) return ok('dp2:cancel:no_nation');
    try { await cancelTradeOffer(ctx.db, n.id, Number(rest[1])); } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
    await renderInbox(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:offer_cancelled', '🗑 پیشنهاد لغو شد');
  }

  // ─── قراردادهای تجاری
  if (rest[0] === 'deal' && rest[1] === 'menu') {
    const n = await needNation(); if (!n) return ok('dp2:deal:no_nation');
    await sendDealsMenu(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:deal:menu');
  }
  if (rest[0] === 'deal' && rest[1] === 'inbox') {
    const n = await needNation(); if (!n) return ok('dp2:dealinbox:no_nation');
    await renderDealInbox(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:deal:inbox');
  }
  if (rest[0] === 'deal' && rest[1] === 'new') {
    const n = await needNation(); if (!n) return ok('dp2:dealnew:no_nation');
    await targetGrid(ctx, chatId, messageId ?? 0, n.id, 'dp2:dealtgt', '📃 قرارداد جدید — طرف قرارداد:');
    return ok('dp2:deal:new');
  }
  if (rest[0] === 'dealtgt') {
    const n = await needNation(); if (!n) return ok('dp2:dealtgt:no_nation');
    const targetId = Number(rest[1]);
    if (!(await getNationShort(ctx.db, targetId))) return fail('کشور یافت نشد.');
    await resourceGrid(ctx, chatId, messageId ?? 0, n.id, `dp2:dealres:${targetId}`, '📃 کدام کالا را روزانه تحویل می‌دهید؟', { editMessageId: messageId ?? undefined });
    return ok('dp2:dealtgt');
  }
  if (rest[0] === 'dealres') {
    const n = await needNation(); if (!n) return ok('dp2:dealres:no_nation');
    const targetId = Number(rest[1]); const resourceKey = rest[2] ?? '';
    if (!TRADEABLE_RESOURCES.some((r) => r.key === resourceKey)) return fail('کالای نامعتبر است.');
    await qtyGrid(ctx, chatId, messageId ?? 0, `dp2:dealqty:${targetId}:${resourceKey}`, `📃 مقدار روزانهٔ ${escapeHtml(resourceName(resourceKey))} چقدر باشد؟`);
    return ok('dp2:dealres');
  }
  if (rest[0] === 'dealqty') {
    const n = await needNation(); if (!n) return ok('dp2:dealqty:no_nation');
    const targetId = Number(rest[1]); const resourceKey = rest[2]; const rawQty = rest[3];
    if (rawQty === 'custom') {
      await setFlowData(ctx.db, userId, n.id, { step: 'dealqty', targetId, resourceKey });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✏️ مقدار روزانه را به عدد وارد کنید:', [[M('❌ انصراف', 'dp2:deal:menu')]]);
      return ok('dp2:dealqty:custom');
    }
    const qty = Math.floor(Number(rawQty) || 0);
    if (qty <= 0) return fail('مقدار نامعتبر است.');
    await setFlowData(ctx.db, userId, n.id, { step: 'dealprice', targetId, resourceKey, qtyPerDay: qty });
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💵 قیمت هر واحد (دلار) را وارد کنید:', [[M('❌ انصراف', 'dp2:deal:menu')]]);
    else await ctx.tg.sendMessage(chatId, '💵 قیمت هر واحد (دلار) را وارد کنید:');
    return ok('dp2:dealprice');
  }
  if (rest[0] === 'dealdays') {
    const n = await needNation(); if (!n) return ok('dp2:dealdays:no_nation');
    const targetId = Number(rest[1]); const resourceKey = rest[2] ?? ''; const qtyPerDay = Number(rest[3]); const unitPrice = Number(rest[4]); const days = Number(rest[5]);
    try {
      const created = await createTradeDeal(ctx.db, n.id, { targetNationId: targetId, resourceKey, qtyPerDay, unitPrice, days });
      const target = await getNationShort(ctx.db, targetId);
      try {
        const { notify } = await import('../services/notificationService');
        await notify(ctx.db, { nationId: targetId, kind: 'trade_deal', title: '📜 قرارداد تجاری پیشنهادی', body: `${n.flag} ${n.name} پیشنهاد قرارداد روزانهٔ ${numFa(qtyPerDay)} واحد ${resourceName(resourceKey)} به قیمت هر واحد ${usd(unitPrice)} برای ${days} روز را ثبت کرد.` });
      } catch (err) { console.error('[trade] notify failed:', err); }
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, `✅ قرارداد شمارهٔ #${created.id} ثبت شد.\n\nطرف قرارداد (${target?.flag ?? ''} ${target?.name ?? ''}) باید آن را تأیید کند تا فعال شود.`, [[M('📃 قراردادهای من', 'dp2:deals'), M('⬅️ بازگشت به تجارت', 'dp2:trade')]]);
      return ok('dp2:deal_created');
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'خطا در ثبت قرارداد');
    }
  }
  if (rest[0] === 'dealaccept' || rest[0] === 'dealreject') {
    const n = await needNation(); if (!n) return ok('dp2:dealans:no_nation');
    const dealId = Number(rest[1]);
    try {
      const res = await respondTradeDeal(ctx.db, n.id, { dealId, accept: rest[0] === 'dealaccept' });
      await renderDealInbox(ctx, chatId, messageId ?? 0, userId);
      if ('blocked' in res && res.blocked) return ok('dp2:deal_blocked', 'به‌خاطر تحریم فعال، قرارداد انجام نمی‌شود');
      return ok(rest[0] === 'dealaccept' ? 'dp2:deal_accepted' : 'dp2:deal_rejected', res.accepted ? '✅ قرارداد فعال شد' : 'رده شد');
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'خطا');
    }
  }
  if (rest[0] === 'dealcancel') {
    const n = await needNation(); if (!n) return ok('dp2:dealcancel:no_nation');
    try { await cancelTradeDeal(ctx.db, n.id, Number(rest[1])); } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
    await renderDeals(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:deal_cancelled', '🗑 قرارداد لغو شد');
  }
  if (rest[0] === 'routeclose') {
    const n = await needNation(); if (!n) return ok('dp2:routeclose:no_nation');
    try { await closeTradeRoute(ctx.db, n.id, Number(rest[1])); } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
    await renderTradeRoutes(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:route_closed', '🗑 مسیر تجاری بسته شد');
  }

  // ─── کمک مالی خارجی
  if (rest[0] === 'aid' && rest[1] === 'send') {
    const n = await needNation(); if (!n) return ok('dp2:aidsend:no_nation');
    await targetGridFor(ctx, chatId, messageId ?? 0, n.id, 'dp2:aidtgt', '💸 به کدام کشور کمک مالی می‌فرستید؟');
    return ok('dp2:aid:send');
  }
  if (rest[0] === 'aidtgt') {
    const n = await needNation(); if (!n) return ok('dp2:aidtgt:no_nation');
    const targetId = Number(rest[1]);
    if (!(await getNationShort(ctx.db, targetId))) return fail('کشور یافت نشد.');
    await setFlowData(ctx.db, userId, n.id, { step: 'aidamount', targetId });
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💵 مبلغ کمک (دلار) را وارد کنید:', [[M('❌ انصراف', 'dp2:aid')]]);
    else await ctx.tg.sendMessage(chatId, '💵 مبلغ کمک (دلار) را وارد کنید:');
    return ok('dp2:aid:amount');
  }
  if (rest[0] === 'aid' && rest[1] === 'recv') { const n = await needNation(); if (!n) return ok('x'); await renderAidReceived(ctx, chatId, messageId ?? 0, userId); return ok('dp2:aid:recv'); }
  if (rest[0] === 'aid' && rest[1] === 'sent') { const n = await needNation(); if (!n) return ok('x'); await renderAidSent(ctx, chatId, messageId ?? 0, userId); return ok('dp2:aid:sent'); }
  if (rest[0] === 'aid' && rest[1] === 'report') { const n = await needNation(); if (!n) return ok('x'); await renderAidReport(ctx, chatId, messageId ?? 0, userId); return ok('dp2:aid:report'); }
  if (rest[0] === 'aid' && rest[1] === 'req') {
    const n = await needNation(); if (!n) return fail('x');
    await targetGridFor(ctx, chatId, messageId ?? 0, n.id, 'dp2:aidreqtgt', '🤝 از کدام کشور درخواست کمک مالی دارید؟');
    return ok('dp2:aid:req');
  }
  if (rest[0] === 'aidreqtgt') {
    const n = await needNation(); if (!n) return ok('dp2:aidreqtgt:no_nation');
    const targetId = Number(rest[1]);
    if (!(await getNationShort(ctx.db, targetId))) return fail('کشور یافت نشد.');
    await setFlowData(ctx.db, userId, n.id, { step: 'aidreqamount', targetId });
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💵 مبلغ درخواست (دلار) را وارد کنید:', [[M('❌ انصراف', 'dp2:aid')]]);
    else await ctx.tg.sendMessage(chatId, '💵 مبلغ درخواست (دلار) را وارد کنید:');
    return ok('dp2:aidreq:amount');
  }
  if (rest[0] === 'aid' && rest[1] === 'inbox') { const n = await needNation(); if (!n) return ok('x'); await renderAidInbox(ctx, chatId, messageId ?? 0, userId); return ok('dp2:aid:inbox'); }
  if (rest[0] === 'aidaccept' || rest[0] === 'aidreject') {
    const n = await needNation(); if (!n) return fail('x');
    const requestId = Number(rest[1]);
    try {
      await respondAidRequest(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { requestId, accept: rest[0] === 'aidaccept' }, ctx.env);
      await renderAidInbox(ctx, chatId, messageId ?? 0, userId);
      return ok(rest[0] === 'aidaccept' ? 'dp2:aid_accepted' : 'dp2:aid_rejected', rest[0] === 'aidaccept' ? '✅ کمک پرداخت شد' : '❌ رد شد');
    } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
  }
  if (rest[0] === 'aidcounter') {
    const n = await needNation(); if (!n) return fail('x');
    const requestId = Number(rest[1]);
    await setFlowData(ctx.db, userId, n.id, { step: 'aidcounter', requestId });
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💬 مبلغ کمتر پیشنهادی (دلار) را وارد کنید:', [[M('❌ انصراف', 'dp2:aid:inbox')]]);
    return ok('dp2:aidcounter');
  }
  if (rest[0] === 'aidgo') {
    const n = await needNation(); if (!n) return fail('x');
    const flow = await loadFlow(ctx.db, userId);
    const requestId = String(rest[1] ?? '');
    if (!flow || flow.data.step !== 'aidconfirm' || !requestId || flow.data.requestId !== requestId) return fail('این تأیید قدیمی است؛ دوباره پیش‌نمایش کمک را باز کنید.');
    try {
      await sendAid(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { targetNationId: Number(flow.data.targetId), amount: Number(flow.data.amount), reason: String(flow.data.reason ?? ''), requestId }, ctx.env);
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id=${userId} AND state='p2pflow' AND json_valid(data)
        AND json_extract(data,'$.step')='aidconfirm' AND json_extract(data,'$.requestId')=${requestId}`);
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✅ کمک مالی ثبت شد؛ گزارش در فید بازی قرار گرفت.', backToAid);
      return ok('dp2:aid_sent', '✅ ارسال شد');
    } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
  }
  if (rest[0] === 'aidcancel') {
    await clearP2PFlow(ctx.db, userId);
    await sendAidMenu(ctx, chatId, messageId ?? 0, userId, { editMessageId: messageId ?? undefined });
    return ok('dp2:aid_cancelled');
  }

  // ─── تحریم اقتصادی
  if (rest[0] === 'san' && rest[1] === 'apply') {
    const n = await needNation(); if (!n) return ok('x');
    await targetGrid(ctx, chatId, messageId ?? 0, n.id, 'dp2:santgt', '🚫 علیه کدام کشور تحریم اعمال می‌کنید؟');
    return ok('dp2:san:apply');
  }
  if (rest[0] === 'santgt') {
    const n = await needNation(); if (!n) return ok('x');
    const targetId = Number(rest[1]);
    if (!(await getNationShort(ctx.db, targetId))) return fail('کشور یافت نشد.');
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '🎯 نوع تحریم را انتخاب کنید:', sanctionTypeGrid(`dp2:santype:${targetId}`));
    else await ctx.tg.sendMessage(chatId, '🎯 نوع تحریم را انتخاب کنید:', { inline: sanctionTypeGrid(`dp2:santype:${targetId}`) });
    return ok('dp2:san:type');
  }
  if (rest[0] === 'santype') {
    const n = await needNation(); if (!n) return ok('x');
    const targetId = Number(rest[1]); const type = rest[2] ?? '';
    if (!['oil', 'financial', 'trade', 'full'].includes(type)) return fail('نوع تحریم نامعتبر است.');
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '⏳ مدت تحریم را انتخاب کنید:', sanctionDurationGrid(`dp2:sandur:${targetId}:${type}`));
    return ok('dp2:san:duration');
  }
  if (rest[0] === 'sandur') {
    const n = await needNation(); if (!n) return ok('x');
    const targetId = Number(rest[1]); const type = rest[2] ?? ''; const days = Number(rest[3]);
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '📜 دلیل تحریم را انتخاب کنید:', sanctionReasonGrid(`dp2:sanreason:${targetId}:${type}:${days}`));
    return ok('dp2:san:reason');
  }
  if (rest[0] === 'sanreason') {
    const n = await needNation(); if (!n) return ok('x');
    const targetId = Number(rest[1]); const type = rest[2] ?? ''; const days = Number(rest[3]); const reasonId = rest[4] ?? '';
    if (reasonId === 'other') {
      await setFlowData(ctx.db, userId, n.id, { step: 'sanreason', targetId, sanctionType: type, days });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '📜 دلیل تحریم را بنویسید:', [[M('❌ انصراف', 'dp2:san')]]);
      return ok('dp2:san:reason_custom');
    }
    const reason = SANCTION_REASONS.find((r) => r.id === reasonId)?.label ?? reasonId;
    try {
      await applySanction(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { targetNationId: targetId, type: type as any, days, reason }, ctx.env);
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✅ تحریم با موفقیت اعمال شد و در کانال اعلام شد.', backToSan);
      return ok('dp2:san_applied', '✅ اعمال شد');
    } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
  }
  if (rest[0] === 'san' && rest[1] === 'recv') { const n = await needNation(); if (!n) return ok('x'); await renderReceivedSanctions(ctx, chatId, messageId ?? 0, userId); return ok('dp2:san:recv'); }
  if (rest[0] === 'san' && rest[1] === 'applied') { const n = await needNation(); if (!n) return ok('x'); await renderAppliedSanctions(ctx, chatId, messageId ?? 0, userId); return ok('dp2:san:applied'); }
  if (rest[0] === 'san' && rest[1] === 'status') { const n = await needNation(); if (!n) return ok('x'); await renderSanctionStatus(ctx, chatId, messageId ?? 0, userId); return ok('dp2:san:status'); }
  if (rest[0] === 'san' && rest[1] === 'liftreq' && rest.length === 2) { const n = await needNation(); if (!n) return ok('x'); await renderLiftRequests(ctx, chatId, messageId ?? 0, userId); return ok('dp2:san:liftreq'); }
  if (rest[0] === 'san' && rest[1] === 'contracts') { const n = await needNation(); if (!n) return ok('x'); await renderSanctionContracts(ctx, chatId, messageId ?? 0, userId); return ok('dp2:san:contracts'); }
  if (rest[0] === 'san' && rest[1] === 'liftreq' && rest[2]) {
    // «🤝 درخواست لغو تحریم» از فهرست تحریم‌های دریافتی
    const n = await needNation(); if (!n) return ok('x');
    const sanctionId = Number(rest[2]);
    await setFlowData(ctx.db, userId, n.id, { step: 'lifrereq_msg', sanctionId });
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '🤝 درخواست لغو تحریم — متن درخواست را بنویسید (یا «بدون توضیح» بفرستید):', [[M('❌ انصراف', 'dp2:san:recv')]]);
    return ok('dp2:san:liftreq_msg');
  }
  if (rest[0] === 'san' && rest[1] === 'liftreqgo' && rest[2]) {
    const n = await needNation(); if (!n) return ok('x');
    try { await createLiftRequest(ctx.db, n.id, { sanctionId: Number(rest[2]), message: 'خواهشمند است تحریم را لغو کنید.' }); } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✅ درخواست لغو تحریم ارسال شد.', backToSan);
    return ok('dp2:san:liftreq_sent');
  }
  if (rest[0] === 'san' && (rest[1] === 'liftaccept' || rest[1] === 'liftreject')) {
    const n = await needNation(); if (!n) return ok('x');
    try {
      await respondLiftRequest(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { requestId: Number(rest[2]), accept: rest[1] === 'liftaccept' }, ctx.env);
      await renderLiftRequests(ctx, chatId, messageId ?? 0, userId);
      return ok(rest[1] === 'liftaccept' ? 'dp2:san:lift_accepted' : 'dp2:san:lift_rejected', rest[1] === 'liftaccept' ? '✅ تحریم لغو شد' : '❌ رد شد');
    } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
  }
  if (rest[0] === 'san' && rest[1] === 'lift' && rest.length === 3) {
    const n = await needNation(); if (!n) return ok('x');
    const sanctionId = Number(rest[2]);
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '⚠️ آیا از لغو این تحریم مطمئن هستید؟', [[M('✅ تأیید لغو', `dp2:san:liftconfirm:${sanctionId}`), M('❌ انصراف', 'dp2:san:applied')]]);
    return ok('dp2:san:lift_confirm');
  }
  if (rest[0] === 'san' && rest[1] === 'liftconfirm' && rest[2]) {
    const n = await needNation(); if (!n) return ok('x');
    try { await liftSanctionDirect(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { sanctionId: Number(rest[2]) }, ctx.env); } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
    await renderAppliedSanctions(ctx, chatId, messageId ?? 0, userId);
    return ok('dp2:san:lifted', '✅ تحریم لغو شد');
  }
  if (rest[0] === 'san' && rest[1] === 'contract' && rest.length === 3) {
    const n = await needNation(); if (!n) return ok('x');
    const sanctionId = Number(rest[2]);
    const rows: KeyboardRow<InlineKeyboardButton>[] = [
      [M('🕊️ رفع کامل تحریم', `dp2:sancontractkind:${sanctionId}:full_lift`), M('🛢️ ازسرگیری نفت', `dp2:sancontractkind:${sanctionId}:oil_resume`)],
      [M('📦 ازسرگیری کالا', `dp2:sancontractkind:${sanctionId}:goods_resume`), M('💰 رفع در برابر غرامت', `dp2:sancontractkind:${sanctionId}:compensation`)],
      [M('⬅️ بازگشت', 'dp2:san:recv')],
    ];
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '📜 نوع قرارداد رفع تحریم را انتخاب کنید:', rows);
    return ok('dp2:san:contract_kind');
  }
  if (rest[0] === 'sancontractkind') {
    const n = await needNation(); if (!n) return ok('x');
    const sanctionId = Number(rest[1]); const kind = rest[2] ?? '';
    if (kind === 'compensation') {
      await setFlowData(ctx.db, userId, n.id, { step: 'contractcomp', sanctionId });
      if (messageId) await ctx.tg.editMessageText(chatId, messageId, '💰 مبلغ غرامت (دلار) را وارد کنید:', [[M('❌ انصراف', 'dp2:san:recv')]]);
      return ok('dp2:san:compensation');
    }
    try { await createSanctionContract(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { sanctionId, kind, compensation: 0, durationDays: 7 }, ctx.env); } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
    if (messageId) await ctx.tg.editMessageText(chatId, messageId, '✅ قرارداد رفع تحریم ثبت شد. پس از تأیید کشور تحریم‌کننده اجرا می‌شود.', [[M('📜 قراردادهای رفع تحریم', 'dp2:san:contracts'), M('⬅️ بازگشت', 'dp2:san')]]);
    return ok('dp2:san:contract_created');
  }
  if (rest[0] === 'san' && (rest[1] === 'contractaccept' || rest[1] === 'contractreject')) {
    const n = await needNation(); if (!n) return ok('x');
    try {
      await respondSanctionContract(ctx.db, n.id, { userId, telegramId: identity.telegramId }, { contractId: Number(rest[2]), accept: rest[1] === 'contractaccept' }, ctx.env);
      await renderSanctionContracts(ctx, chatId, messageId ?? 0, userId);
      return ok(rest[1] === 'contractaccept' ? 'dp2:san:contract_accepted' : 'dp2:san:contract_rejected', rest[1] === 'contractaccept' ? '✅ اجرا شد' : '❌ رد شد');
    } catch (err) { return fail(err instanceof Error ? err.message : 'خطا'); }
  }

  return fail('دستور ناشناخته');
}

/* ============================ پردازش پیام‌های متنی جریان dp2 ============================ */

export async function handleP2PFlowMessage(
  ctx: OpsCtx,
  userId: number,
  chatId: number,
  flow: { data: string | null; nation_id: number | null },
  text: string,
  telegramId = 0,
): Promise<{ handled: string }> {
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await clearP2PFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.');
    return { handled: 'p2pflow:no_nation' };
  }
  let data: Record<string, any> = {};
  try { data = JSON.parse(flow.data ?? '{}'); } catch { data = {}; }
  const step = String(data.step ?? '');
  const failMsg = async (msg: string) => { await ctx.tg.sendMessage(chatId, msg); return { handled: `p2pflow:${step}:error` }; };
  const num = parseFaNumber(text);
  const actor = { userId, telegramId };

  const errText = (err: unknown) => (err instanceof Error ? err.message : 'خطای ناشناخته');

  if (step === 'qty') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مقدار معتبر نیست — یک عدد بزرگتر از صفر وارد کنید:');
    const qty = Math.floor(num);
    if (data.kind === 'export') {
      await setFlowData(ctx.db, userId, nation.id, data); // keep raw
      await ctx.tg.sendMessage(chatId, `در مقابل صادرات ${numFa(qty)} ${escapeHtml(resourceName(String(data.resourceKey)))} چه می‌خواهید؟`, {
        inline: [[M('💵 پول ثابت', `dp2:want:${data.resourceKey}:${data.targetId}:${qty}:coin`), M('🔄 کالا به ازای کالا', `dp2:want:${data.resourceKey}:${data.targetId}:${qty}:res`)]],
      });
      return { handled: 'p2pflow:qty:export' };
    }
    await setFlowData(ctx.db, userId, nation.id, { step: 'import_amount', resourceKey: data.resourceKey, targetId: data.targetId, wantQty: qty });
    await ctx.tg.sendMessage(chatId, '💵 قیمت کل پیشنهادی (دلار) را وارد کنید:');
    return { handled: 'p2pflow:qty:import' };
  }

  if (step === 'want_amount') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مبلغ معتبر نیست — عددی بزرگتر از صفر وارد کنید:');
    try {
      const created = await createTradeOffer(ctx.db, nation.id, {
        targetNationId: Number(data.targetId), giveKind: 'resource', giveResource: String(data.resourceKey), giveQty: Number(data.qty),
        wantKind: 'coin', wantAmount: Math.floor(num),
      });
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, `✅ پیشنهاد معاملهٔ شمارهٔ #${created.id} ثبت شد (${numFa(Number(data.qty))} ${escapeHtml(resourceName(String(data.resourceKey)))} ← ${usd(Math.floor(num))}).\nمنتظر تأیید طرف مقابل باشید.`, { inline: [[M('⬅️ بازگشت به تجارت', 'dp2:trade')]] });
      return { handled: 'p2pflow:offer_created' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'want_qty') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مقدار معتبر نیست.');
    try {
      const created = await createTradeOffer(ctx.db, nation.id, {
        targetNationId: Number(data.targetId), giveKind: 'resource', giveResource: String(data.resourceKey), giveQty: Number(data.qty),
        wantKind: 'resource', wantResource: String(data.wantResource), wantQty: Math.floor(num),
      });
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, `✅ پیشنهاد معاملهٔ شمارهٔ #${created.id} ثبت شد.\nمنتظر تأیید طرف مقابل باشید.`, { inline: [[M('⬅️ بازگشت به تجارت', 'dp2:trade')]] });
      return { handled: 'p2pflow:offer_created_res' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'import_amount') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مبلغ معتبر نیست.');
    try {
      const created = await createTradeOffer(ctx.db, nation.id, {
        targetNationId: Number(data.targetId), giveKind: 'coin', giveQty: Math.floor(num),
        wantKind: 'resource', wantResource: String(data.resourceKey), wantQty: Number(data.wantQty),
      });
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, `✅ پیشنهاد خرید شمارهٔ #${created.id} ثبت شد (${numFa(Number(data.wantQty))} ${escapeHtml(resourceName(String(data.resourceKey)))} در ازای ${usd(Math.floor(num))}).\nمنتظر تأیید فروشنده باشید.`, { inline: [[M('⬅️ بازگشت به تجارت', 'dp2:trade')]] });
      return { handled: 'p2pflow:import_offer_created' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'dealqty') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مقدار روزانه معتبر نیست.');
    await setFlowData(ctx.db, userId, nation.id, { ...data, step: 'dealprice', qtyPerDay: Math.floor(num) });
    await ctx.tg.sendMessage(chatId, '💵 قیمت هر واحد (دلار) را وارد کنید:');
    return { handled: 'p2pflow:dealqty' };
  }

  if (step === 'dealprice') {
    if (!Number.isFinite(num) || num < 0) return failMsg('قیمت معتبر نیست.');
    const price = Math.floor(num);
    await setFlowData(ctx.db, userId, nation.id, { ...data, step: 'dealdays', unitPrice: price });
    await ctx.tg.sendMessage(chatId, '⏳ تعداد روزهای قرارداد را انتخاب کنید:', {
      inline: [[M('۷ روز', `dp2:dealdays:${data.targetId}:${data.resourceKey}:${data.qtyPerDay}:${price}:7`), M('۱۴ روز', `dp2:dealdays:${data.targetId}:${data.resourceKey}:${data.qtyPerDay}:${price}:14`), M('۳۰ روز', `dp2:dealdays:${data.targetId}:${data.resourceKey}:${data.qtyPerDay}:${price}:30`)]],
    });
    return { handled: 'p2pflow:dealprice' };
  }

  if (step === 'aidamount') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مبلغ معتبر نیست — عددی بزرگتر از صفر وارد کنید:');
    await setFlowData(ctx.db, userId, nation.id, { ...data, step: 'aidreason', amount: Math.floor(num) });
    await ctx.tg.sendMessage(chatId, '📜 دلیل/یادداشت کمک را بنویسید (یا «بدون توضیح» بفرستید):');
    return { handled: 'p2pflow:aidamount' };
  }

  if (step === 'aidreason') {
    const reason = text.trim() === 'بدون توضیح' ? '' : text.trim().slice(0, 200);
    const requestId = uuid();
    await setFlowData(ctx.db, userId, nation.id, { ...data, step: 'aidconfirm', reason, requestId });
    const target = await getNationShort(ctx.db, Number(data.targetId));
    await ctx.tg.sendMessage(chatId, [
      '💵 <b>تأیید ارسال کمک مالی</b>',
      '',
      `گیرنده: ${target?.flag ?? ''} <b>${escapeHtml(target?.name ?? '')}</b>`,
      `مبلغ: <b>${usd(Number(data.amount))}</b>`,
      ...(reason ? [`دلیل: ${escapeHtml(reason)}`] : []),
      '',
      'تأیید می‌کنید؟',
    ].join('\n'), { inline: [[M('✅ ارسال کمک', `dp2:aidgo:${requestId}`), M('❌ انصراف', 'dp2:aidcancel')]] });
    return { handled: 'p2pflow:aidreason' };
  }

  if (step === 'aidreqamount') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مبلغ معتبر نیست.');
    await setFlowData(ctx.db, userId, nation.id, { ...data, step: 'aidreqreason', amount: Math.floor(num) });
    await ctx.tg.sendMessage(chatId, '📜 علت درخواست کمک را بنویسید (یا «بدون توضیح» بفرستید):');
    return { handled: 'p2pflow:aidreqamount' };
  }

  if (step === 'aidreqreason') {
    const reason = text.trim() === 'بدون توضیح' ? '' : text.trim().slice(0, 200);
    try {
      const created = await createAidRequest(ctx.db, nation.id, { targetNationId: Number(data.targetId), amount: Number(data.amount), reason });
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, `✅ درخواست کمک شمارهٔ #${created.id} برای ${usd(Number(data.amount))} ثبت شد.\nپس از پاسخ آن کشور، نتیجه اعلام می‌شود.`, { inline: [[M('⬅️ بازگشت', 'dp2:aid')]] });
      return { handled: 'p2pflow:aidreq_created' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'aidcounter') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مبلغ معتبر نیست.');
    try {
      await respondAidRequest(ctx.db, nation.id, actor, { requestId: Number(data.requestId), accept: true, acceptedAmount: Math.floor(num) }, ctx.env);
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, `✅ کمک مالی با مبلغ ${usd(Math.floor(num))} پرداخت و در فید بازی ثبت شد.`, { inline: [[M('⬅️ بازگشت', 'dp2:aid')]] });
      return { handled: 'p2pflow:aidcounter_done' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'sanreason') {
    const reason = text.trim().slice(0, 280);
    if (reason.length < 3) return failMsg('دلیل را حداقل با ۳ نویسه بنویسید:');
    try {
      await applySanction(ctx.db, nation.id, actor, { targetNationId: Number(data.targetId), type: String(data.sanctionType) as any, days: Number(data.days) || 7, reason }, ctx.env);
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, '✅ تحریم با موفقیت اعمال شد و در کانال اعلام شد.', { inline: [[M('⬅️ بازگشت', 'dp2:san')]] });
      return { handled: 'p2pflow:sanction_applied' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'lifrereq_msg') {
    const message = text.trim() === 'بدون توضیح' ? 'خواهشمند است تحریم را لغو کنید.' : text.trim().slice(0, 280);
    try {
      await createLiftRequest(ctx.db, nation.id, { sanctionId: Number(data.sanctionId), message });
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, '✅ درخواست لغو تحریم ارسال شد.', { inline: [[M('⬅️ بازگشت', 'dp2:san')]] });
      return { handled: 'p2pflow:lift_request_sent' };
    } catch (err) { return failMsg(errText(err)); }
  }

  if (step === 'contractcomp') {
    if (!Number.isFinite(num) || num <= 0) return failMsg('مبلغ غرامت معتبر نیست.');
    try {
      await createSanctionContract(ctx.db, nation.id, actor, { sanctionId: Number(data.sanctionId), kind: 'compensation', compensation: Math.floor(num), durationDays: 7 }, ctx.env);
      await clearP2PFlow(ctx.db, userId);
      await ctx.tg.sendMessage(chatId, `✅ قرارداد رفع در برابر غرامت ${usd(Math.floor(num))} ثبت شد. پس از تأیید کشور تحریم‌کننده اجرا می‌شود.`, { inline: [[M('📜 قراردادهای رفع تحریم', 'dp2:san:contracts')]] });
      return { handled: 'p2pflow:contract_created' };
    } catch (err) { return failMsg(errText(err)); }
  }

  return failMsg('این مرحله از جریان شناخته نشد — دوباره تلاش کنید.');
}
