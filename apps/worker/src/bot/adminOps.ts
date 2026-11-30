import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import type { Db } from '../core/db';
import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { escapeHtml, coins } from './telegram';
import { backButton, formatNumber, pager, yesNoRows } from './ui';
import { spendTreasury, creditTreasury } from '../services/coinSpend';
import { determineCountry, assignExistingNation } from '../services/assignCountryService';
import { setFxSpreadPct } from '../services/currencyService';
import { setUserStatus, adminAdjustInventory, adminUpdateNation, adminListEquipment } from '../services/adminService';
import { recomputeRankings } from '../db/queries';
import { publishRankingsToChannel } from './warOps';
import { publishToChannel } from '../services/channelService';
import { DISASTER_TYPES, DISASTER_BY_TYPE, applyDisaster, severityLabel, severityEmoji } from '../services/disasterService';
import { finalizeWar } from '../services/warService';
import { WAR_ATTACK_FLAGS, isWarAttackOpen } from '../services/warControlService';
import { audit } from '../services/auditService';
import { notify } from '../services/notificationService';
import type { Env } from '../types';
import type { OpsCtx } from './opsCtx';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });
const fmt = formatNumber;

export type AdminRole = 'player' | 'admin' | 'super_admin';
export function isAdmin(role: string | undefined): boolean {
  return role === 'admin' || role === 'super_admin';
}

/** مدیر اصلی: همان شماره‌ای که اول در ADMIN_TELEGRAM_IDS نوشته شده (یا پرچم is_primary_admin) */
export async function isPrimaryAdmin(ctx: OpsCtx, db: Db, telegramId: number): Promise<boolean> {
  const order = (ctx.env.ADMIN_TELEGRAM_IDS ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (order.length > 0) return order[0] === telegramId;
  const row = await db.first<{ is_primary_admin: number }>(sql`SELECT is_primary_admin FROM users WHERE telegram_user_id = ${telegramId}`);
  return Number(row?.is_primary_admin ?? 0) === 1;
}

/** ردیف‌های پنل — دکمهٔ جدید «💱 کنترل بازار ارز» و «🗑️ حذف کشور» طبق مشخصات اضافه شد */
export function adminPanelRows(primary = true): KeyboardRow<InlineKeyboardButton>[] {
  const btn = (label: string, data: string) => M(label, data);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [btn('👤 مدیریت بازیکنان', 'adm:players'), btn('🌍 مدیریت کشورها', 'adm:nations')],
    [btn('💰 افزایش موجودی', 'adm:pickflow:credit'), btn('💸 کاهش موجودی', 'adm:pickflow:debit')],
    [btn('📦 افزودن تجهیزات', 'adm:pickflow:give'), btn('🗑️ حذف تجهیزات', 'adm:pickflow:take')],
    [btn('🏭 افزودن کارخانه', 'adm:factory'), btn('⛏️ افزودن معدن', 'adm:mine')],
    [btn('🔓 رفع مسدودیت بازیکن', 'adm:unblock'), btn('🚫 مسدود کردن بازیکن', 'adm:block')],
    [btn('🏴 تعیین کشور بازیکن', 'adm:assignstart'), btn('✏️ تغییر نام کشور', 'adm:pickflow:rename')],
    [btn('🎁 ارسال جایزه', 'adm:pickflow:reward'), btn('🏳️ تغییر پرچم کشور', 'adm:pickflow:flag')],
    [M('💱 کنترل بازار ارز', 'adm:fx'), btn('🗑️ حذف کشور', 'adm:pickflow:delete')],
    [btn('📰 اخبار جهان', 'adm:flow:news_text'), btn('📢 ارسال پیام همگانی', 'adm:flow:broadcast_text')],
    [btn('⚔️ مدیریت جنگ‌ها', 'adm:wars'), btn('🏆 مدیریت رتبه‌بندی', 'adm:rankings')],
    [M('🎛️ کنترل وضعیت جنگ‌ها', 'adm:warstatus')],
    [btn('🌪️ مدیریت خسارات', 'adm:disasters'), btn('⚙️ تنظیمات بازی', 'adm:settings')],
  ];
  if (primary) rows.push([btn('🟢 روشن کردن ربات', 'adm:bot:on'), btn('🔴 خاموش کردن ربات', 'adm:bot:off')]);
  rows.push([M('🏠 بازگشت به منوی اصلی', 'm')]);
  return rows;
}

export const ADMIN_WELCOME = [
  '👑 <b>به پنل مدیریت اختصاصی خوش آمدید!</b>',
  '',
  'در این بخش، شما به ابزارهای مدیریتی ربات دسترسی دارید و می‌توانید تمام بخش‌های بازی را کنترل و مدیریت کنید.',
  '',
  '⚙️ <b>امکانات مدیریتی پنل:</b>',
  'مدیریت بازیکنان و کشورها، افزایش/کاهش موجودی، افزودن/حذف تجهیزات، افزودن کارخانه و معدن، مسدودسازی، تعیین کشور بازیکن، تغییر نام و پرچم، ارسال جایزه، اخبار جهان، پیام همگانی، مدیریت جنگ‌ها، رتبه‌بندی، خسارات، بازار ارز، حذف کشور و تنظیمات — همه در همین چت.',
  '',
  '⚠️ تمام عملیات حساس قبل از اعمال، از شما تأیید می‌گیرند.',
].join('\n');

export async function sendAdminPanel(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number; primary?: boolean } = {}) {
  const rows = adminPanelRows(opts.primary !== false);
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, ADMIN_WELCOME, rows);
  else await ctx.tg.sendMessage(chatId, ADMIN_WELCOME, { inline: rows });
}

/* ------------------------------- بازیکنان ------------------------------- */

export async function renderAdminPlayers(ctx: OpsCtx, chatId: number, messageId: number | null, opts: { blockedOnly?: boolean } = {}) {
  const rows = await ctx.db.all<{ id: number; telegram_user_id: number; username: string | null; first_name: string | null; status: string; role: string }>(
    opts.blockedOnly
      ? sql`SELECT id, telegram_user_id, username, first_name, status, role FROM users WHERE status <> 'active' ORDER BY id DESC LIMIT 8`
      : sql`SELECT id, telegram_user_id, username, first_name, status, role FROM users ORDER BY id DESC LIMIT 8`,
  );
  const text = [
    opts.blockedOnly ? '🔓 <b>بازیکنان مسدود/غیرفعال</b>' : '👤 <b>مدیریت بازیکنان</b>',
    '',
    ...(rows.length === 0 ? ['بازیکنی یافت نشد.'] : []),
    ...rows.map((u) => `#${u.id} | <code>${u.telegram_user_id}</code> | ${u.username ? `@${escapeHtml(u.username)}` : escapeHtml(u.first_name ?? '—')} | ${u.status === 'active' ? '✅ فعال' : `🚫 ${u.status}`} | ${u.role}`),
  ].join('\n');
  const inline: KeyboardRow<InlineKeyboardButton>[] = rows.map((u) => [
    u.status === 'active'
      ? M(`🚫 مسدود کردن #${u.id}`, `adm:block:${u.id}`)
      : M(`🔓 رفع مسدودیت #${u.id}`, `adm:unblock:${u.id}`),
  ]);
  inline.push([M(opts.blockedOnly ? '👥 همهٔ بازیکنان' : '🚫 فقط مسدودها', opts.blockedOnly ? 'adm:players' : 'adm:players:blocked')]);
  inline.push([M('⬅️ بازگشت به پنل', 'adm:home')]);
  await deliver(ctx, chatId, messageId, text, inline);
}

export async function setUserBlocked(ctx: OpsCtx, chatId: number, targetUserId: number, blocked: boolean, actor: { userId: number; telegramId: number; role: 'player' | 'admin' | 'super_admin' }) {
  await setUserStatus(ctx.db, targetUserId, blocked ? 'blocked' : 'active', 'عملیات از پنل مدیریت ربات', actor);
  await ctx.tg.sendMessage(chatId, blocked ? `🚫 بازیکن #${targetUserId} مسدود شد.` : `✅ مسدودیت بازیکن #${targetUserId} برداشته شد.`, { inline: [[M('⬅️ بازگشت به پنل', 'adm:home')]] });
}

/* ------------------------------- کشورها ------------------------------- */

export async function renderAdminNations(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const rows = await ctx.db.all<{ id: number; name: string; flag: string; treasury: number; status: string }>(
    sql`SELECT id, name, flag, treasury, status FROM nations ORDER BY id DESC LIMIT 8`,
  );
  const text = [
    '🌍 <b>مدیریت کشورها</b>',
    '',
    ...rows.map((n) => `#${n.id} ${n.flag} <b>${escapeHtml(n.name)}</b> — ${fmt(n.treasury)}$ — ${n.status}`),
  ].join('\n');
  const inline: KeyboardRow<InlineKeyboardButton>[] = [[M('🏴 تعیین کشور بازیکن', 'adm:flow:assign_telegram')], [M('⬅️ بازگشت به پنل', 'adm:home')]];
  await deliver(ctx, chatId, messageId, text, inline);
}

/* ------------------------------- flows ------------------------------- */

export type AdminStep =
  | 'credit_nation' | 'credit_amount'
  | 'debit_nation' | 'debit_amount'
  | 'give_nation' | 'give_template' | 'give_qty'
  | 'take_nation' | 'take_template' | 'take_qty'
  | 'factory_nation' | 'factory_qty'
  | 'mine_nation' | 'mine_qty'
  | 'reward_nation' | 'reward_amount'
  | 'rename_nation' | 'rename_name'
  | 'flag_nation' | 'flag_value'
  | 'assign_telegram' | 'assign_name'
  | 'disaster_nation' | 'disaster_severity'
  | 'news_text' | 'broadcast_text'
  | 'fxspread';

export interface AdminFlowData {
  step: AdminStep;
  nationId?: number;
  templateId?: number;
  telegramId?: number;
  disasterType?: string;
}

export function encodeFlow(data: AdminFlowData): string {
  return JSON.stringify(data);
}
export function decodeFlow(raw: string | null | undefined): AdminFlowData | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AdminFlowData;
    return parsed && typeof parsed.step === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/** اولین ورودی متنیِ یک flow را می‌گیرد و مرحلهٔ بعدی را برمی‌گرداند (یا متن نهایی برای تأیید) */
export async function handleAdminFlowText(
  ctx: OpsCtx,
  userId: number,
  chatId: number,
  flow: AdminFlowData,
  text: string,
): Promise<{ state: 'continue'; data: AdminFlowData } | { state: 'confirm'; data: Record<string, unknown>; summary: string } | { state: 'error'; message: string } | { state: 'done'; message: string }> {
  const money = (s: string) => {
    const n = Number(s.replace(/[٬,\s]/g, ''));
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  };
  const nationId = (s: string) => {
    const n = Number(s.trim());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  };
  const nationExists = async (id: number) => {
    const row = await ctx.db.first<{ id: number; name: string }>(sql`SELECT id, name FROM nations WHERE id = ${id}`);
    return row;
  };

  switch (flow.step) {
    case 'credit_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'credit_amount', nationId: id } };
    }
    case 'debit_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'debit_amount', nationId: id } };
    }
    case 'credit_amount': {
      const amount = money(text);
      if (amount === null) return { state: 'error', message: 'مبلغ معتبر نیست (عدد بزرگ‌تر از صفر).' };
      return { state: 'confirm', data: { action: 'credit', nationId: flow.nationId, amount }, summary: `💰 افزودن <b>${fmt(amount)}</b>$ به خزانهٔ کشور #${flow.nationId}` };
    }
    case 'debit_amount': {
      const amount = money(text);
      if (amount === null) return { state: 'error', message: 'مبلغ معتبر نیست.' };
      return { state: 'confirm', data: { action: 'debit', nationId: flow.nationId, amount }, summary: `💸 کسر <b>${fmt(amount)}</b>$ از خزانهٔ کشور #${flow.nationId}` };
    }
    case 'give_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'give_template', nationId: id } };
    }
    case 'take_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'take_template', nationId: id } };
    }
    case 'give_template':
    case 'take_template': {
      const isGive = flow.step === 'give_template';
      const id = Number(text.trim());
      if (!Number.isFinite(id) || id <= 0) return { state: 'error', message: 'شناسهٔ تجهیز نامعتبر است.' };
      const tpl = await ctx.db.first<{ id: number; name_fa: string }>(sql`SELECT id, name_fa FROM equipment_templates WHERE id = ${id}`);
      if (!tpl) return { state: 'error', message: 'تجهیزی با این شناسه یافت نشد.' };
      return { state: 'continue', data: { step: isGive ? 'give_qty' : 'take_qty', nationId: flow.nationId, templateId: id } };
    }
    case 'give_qty':
    case 'take_qty': {
      const isGive = flow.step === 'give_qty';
      const qty = Number(text.trim());
      if (!Number.isFinite(qty) || qty <= 0) return { state: 'error', message: 'تعداد معتبر نیست.' };
      const n = Math.floor(qty);
      return {
        state: 'confirm',
        data: { action: isGive ? 'give' : 'take', nationId: flow.nationId, templateId: flow.templateId, qty: n },
        summary: `${isGive ? '📦 افزودن' : '🗑️ حذف'} <b>${fmt(n)}</b> واحد از تجهیز #${flow.templateId} ${isGive ? 'به' : 'از'} انبار کشور #${flow.nationId}`,
      };
    }
    case 'factory_nation':
    case 'mine_nation': {
      const isFactory = flow.step === 'factory_nation';
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: isFactory ? 'factory_qty' : 'mine_qty', nationId: id, templateId: flow.templateId } };
    }
    case 'factory_qty':
    case 'mine_qty': {
      const isFactory = flow.step === 'factory_qty';
      const qty = Number(text.trim());
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty)) return { state: 'error', message: 'تعداد (عدد صحیح) معتبر نیست.' };
      return {
        state: 'confirm',
        data: { action: isFactory ? 'factory' : 'mine', nationId: flow.nationId, templateId: flow.templateId, qty },
        summary: `${isFactory ? '🏭 افزودن' : '⛏️ افزودن'} <b>${fmt(qty)}</b> واحد از قالب #${flow.templateId} به کشور #${flow.nationId}`,
      };
    }
    case 'reward_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'reward_amount', nationId: id } };
    }
    case 'reward_amount': {
      const amount = money(text);
      if (amount === null) return { state: 'error', message: 'مبلغ معتبر نیست.' };
      return { state: 'confirm', data: { action: 'reward', nationId: flow.nationId, amount }, summary: `🎁 ارسال جایزهٔ <b>${fmt(amount)}</b>$ به کشور #${flow.nationId}` };
    }
    case 'rename_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'rename_name', nationId: id } };
    }
    case 'rename_name': {
      const name = text.trim().slice(0, 30);
      if (name.length < 3) return { state: 'error', message: 'نام کشور حداقل ۳ نویسه باشد.' };
      return { state: 'confirm', data: { action: 'rename', nationId: flow.nationId, name }, summary: `✏️ تغییر نام کشور #${flow.nationId} به «<b>${escapeHtml(name)}</b>»` };
    }
    case 'flag_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'flag_value', nationId: id } };
    }
    case 'flag_value': {
      const flag = text.trim().slice(0, 16);
      if (!flag) return { state: 'error', message: 'پرچم را ارسال کنید (مثلاً 🇮🇷).' };
      return { state: 'confirm', data: { action: 'flag', nationId: flow.nationId, flag }, summary: `🏳️ تغییر پرچم کشور #${flow.nationId} به ${escapeHtml(flag)}` };
    }
    case 'assign_telegram': {
      const id = Number(text.trim());
      if (!Number.isFinite(id) || id <= 0) return { state: 'error', message: 'آیدی عددی نامعتبر است.' };
      return { state: 'continue', data: { step: 'assign_name', telegramId: Math.floor(id) } };
    }
    case 'assign_name': {
      const name = text.trim().slice(0, 30);
      if (name.length < 3) return { state: 'error', message: 'نام کشور حداقل ۳ نویسه باشد.' };
      return { state: 'confirm', data: { action: 'assign', telegramId: flow.telegramId, name }, summary: `🏴 تعیین/ساخت کشور «<b>${escapeHtml(name)}</b>» برای تلگرام <code>${flow.telegramId}</code>` };
    }
    case 'fxspread': {
      const pct = Number(String(text).replace('٪', '%').replace('%', '').trim());
      if (!Number.isFinite(pct) || pct < 0.5 || pct > 10) return { state: 'error', message: 'گستردگی باید عددی بین ۰.۵ تا ۱۰ باشد.' };
      await setFxSpreadPct(ctx.db, pct);
      return { state: 'done', message: `✅ گستردگی خرید/فروش بازار ارز روی <b>${pct}٪</b> تنظیم شد.` };
    }
    case 'disaster_nation': {
      const id = nationId(text);
      if (!id || !(await nationExists(id))) return { state: 'error', message: 'شناسهٔ کشور نامعتبر است.' };
      return { state: 'continue', data: { step: 'disaster_severity', nationId: id, disasterType: flow.disasterType } };
    }
    case 'disaster_severity': {
      const sev = Number(String(text).trim().replace('٪', '').replace('%', ''));
      if (!Number.isFinite(sev) || sev < 4 || sev > 7) return { state: 'error', message: 'شدت باید عددی بین ۴ تا ۷ باشد.' };
      const def = flow.disasterType ? DISASTER_BY_TYPE.get(flow.disasterType) : undefined;
      return {
        state: 'confirm',
        data: { action: 'disaster', nationId: flow.nationId, type: flow.disasterType, severity: Math.round(sev * 10) / 10 },
        summary: `🌪️ اعمال «${def?.nameFa ?? flow.disasterType}» با شدت <b>${Math.round(sev * 10) / 10}٪</b> (${severityEmoji(sev)} ${severityLabel(sev)}) روی کشور #${flow.nationId} — خسارت به‌صورت خودکار (۴ تا ۷٪) از دارایی‌های واقعی کسر می‌شود`,
      };
    }
    case 'news_text': {
      const body = text.trim();
      if (body.length < 5) return { state: 'error', message: 'متن خبر خیلی کوتاه است.' };
      return { state: 'confirm', data: { action: 'news', text: body }, summary: `📰 انتشار خبر در کانال رسمی:\n\n${escapeHtml(body.slice(0, 600))}` };
    }
    case 'broadcast_text': {
      const body = text.trim();
      if (body.length < 5) return { state: 'error', message: 'متن پیام خیلی کوتاه است.' };
      return { state: 'confirm', data: { action: 'broadcast', text: body }, summary: `📢 ارسال پیام همگانی به همهٔ بازیکنان و کانال:\n\n${escapeHtml(body.slice(0, 600))}` };
    }
    default:
      return { state: 'error', message: 'مرحلهٔ ناشناخته.' };
  }
}

export function adminConfirmSummary(summary: string): string {
  return ['👑 <b>تأیید عملیات</b>', '', summary, '', 'این عملیات ثبت و در لاگ مدیران ذخیره می‌شود. تأیید می‌کنید؟'].join('\n');
}
export const ADMIN_CONFIRM_ROWS = () => yesNoRows('admconfirm', '✅ تأیید و اعمال', '❌ انصراف');

/** اجرای عملیات تأیید شدهٔ پنل مدیریت */
export async function dispatchAdminConfirm(
  ctx: OpsCtx,
  data: Record<string, unknown>,
  actor: { userId: number; telegramId: number; role: 'player' | 'admin' | 'super_admin' },
): Promise<string> {
  const action = String(data.action ?? '');
  const nationId = Number(data.nationId ?? 0);
  const nation = async (): Promise<NationRow> => {
    const n = await ctx.db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${nationId}`);
    if (!n) throw new Error('کشور یافت نشد.');
    return n;
  };

  switch (action) {
    case 'credit': {
      const n = await nation();
      const amount = Number(data.amount);
      await creditTreasury(ctx.db, n, { amount, referenceType: 'admin_credit', reason: 'افزایش موجودی توسط مدیر', idempotencyPrefix: 'admin' });
      await audit(ctx.db, { actor, action: 'nation.admin_credit', targetType: 'nation', targetId: n.id, after: { amount } });
      await notify(ctx.db, { nationId: n.id, kind: 'admin', title: '💰 افزایش موجودی', body: `${fmt(amount)}$ توسط مدیریت به خزانهٔ کشور اضافه شد.` });
      return `✅ ${fmt(amount)}$ به خزانهٔ «${escapeHtml(n.name)}» واریز شد.`;
    }
    case 'debit': {
      const n = await nation();
      const amount = Number(data.amount);
      await spendTreasury(ctx.db, n, { amount, referenceType: 'admin_debit', reason: 'کاهش موجودی توسط مدیر', idempotencyPrefix: 'admin' });
      await audit(ctx.db, { actor, action: 'nation.admin_debit', targetType: 'nation', targetId: n.id, after: { amount } });
      await notify(ctx.db, { nationId: n.id, kind: 'admin', title: '💸 کاهش موجودی', body: `${fmt(amount)}$ توسط مدیریت از خزانهٔ کشور کسر شد.` });
      return `✅ ${fmt(amount)}$ از خزانهٔ «${escapeHtml(n.name)}» کسر شد.`;
    }
    case 'give':
    case 'take': {
      const delta = action === 'give' ? Number(data.qty) : -Number(data.qty);
      const res = await adminAdjustInventory(ctx.db, nationId, Number(data.templateId), delta, 'تنظیم تجهیزات توسط مدیر', ctx.settings, actor);
      await notify(ctx.db, { nationId, kind: 'admin', title: action === 'give' ? '📦 افزودن تجهیزات' : '🗑️ حذف تجهیزات', body: `${fmt(Math.abs(delta))} واحد تجهیز #${data.templateId} ${action === 'give' ? 'به' : 'از'} انبار کشور اضافه/کم شد.` });
      return `✅ موجودی تجهیز #${data.templateId} در کشور #${nationId} به <b>${fmt(res.quantity)}</b> رسید.`;
    }
    case 'factory':
    case 'mine': {
      const res = await adminAdjustInventory(ctx.db, nationId, Number(data.templateId), Number(data.qty), action === 'factory' ? 'افزودن کارخانه توسط مدیر' : 'افزودن معدن توسط مدیر', ctx.settings, actor);
      await notify(ctx.db, { nationId, kind: 'admin', title: action === 'factory' ? '🏭 افزودن کارخانه' : '⛏️ افزودن معدن', body: `${fmt(Number(data.qty))} واحد به کشور اضافه شد.` });
      return `✅ موجودی قالب #${data.templateId} در کشور #${nationId} به <b>${fmt(res.quantity)}</b> رسید.`;
    }
    case 'reward': {
      const n = await nation();
      const amount = Number(data.amount);
      await creditTreasury(ctx.db, n, { amount, referenceType: 'admin_credit', reason: 'جایزهٔ ارسالی مدیر', idempotencyPrefix: 'admin' });
      await audit(ctx.db, { actor, action: 'nation.admin_prize', targetType: 'nation', targetId: n.id, after: { amount } });
      await notify(ctx.db, { nationId: n.id, kind: 'admin', title: '🎁 جایزهٔ مدیریتی', body: `${fmt(amount)}$ جایزه از طرف مدیریت به کشور شما تعلق گرفت. 🎉` });
      return `✅ جایزهٔ ${fmt(amount)}$‌ای به «${escapeHtml(n.name)}» داده شد.`;
    }
    case 'rename': {
      const res = await adminUpdateNation(ctx.db, nationId, { name: String(data.name) }, 'تغییر نام توسط مدیر', actor, ctx.settings);
      return `✅ نام کشور #${nationId} تغییر کرد (${res.updated.join('، ')}).`;
    }
    case 'flag': {
      const res = await adminUpdateNation(ctx.db, nationId, { flag: String(data.flag) }, 'تغییر پرچم توسط مدیر', actor, ctx.settings);
      return `✅ پرچم کشور #${nationId} تغییر کرد (${res.updated.join('، ')}).`;
    }
    case 'assign': {
      const res = await determineCountry(ctx.db, { userId: actor.userId, telegramId: actor.telegramId, role: 'admin' }, { telegramId: Number(data.telegramId), countryName: String(data.name) }, ctx.settings);
      return res.created
        ? `✅ کشور «${escapeHtml(res.nationName)}» برای تلگرام <code>${data.telegramId}</code> ساخته و ثبت شد (#${res.nationId}).`
        : `✅ نام کشور بازیکن (تلگرام <code>${data.telegramId}</code>) به «${escapeHtml(res.nationName)}» تغییر کرد (#${res.nationId}).`;
    }
    case 'assignnation': {
      const res = await assignExistingNation(ctx.db, actor, { telegramId: Number(data.telegramId), nationId: Number(data.nationId) }, ctx.env);
      return `✅ کشور ${res.flag} <b>${escapeHtml(res.nationName)}</b> (#${res.nationId}) به بازیکن تلگرام <code>${data.telegramId}</code> تعیین شد.`;
    }
    case 'disaster': {
      const n = await nation();
      const res = await applyDisaster(ctx.db, ctx.env, n, {
        type: String(data.type),
        severityPercent: Number(data.severity),
        isManual: true,
        createdByUserId: actor.userId,
        settings: ctx.settings,
      });
      return `✅ «${res.nameFa}» با شدت ${Math.round(res.severityPercent)}٪ روی کشور #${n.id} اعمال شد (خسارت: ${fmt(res.cashLost)}$ + منابع).`;
    }
    case 'news': {
      await publishToChannel(ctx.db, ctx.env, { kind: 'news', title: '📰 اخبار جهان', body: escapeHtml(String(data.text)) });
      return '✅ خبر در کانال رسمی بازی منتشر شد.';
    }
    case 'broadcast': {
      const body = String(data.text);
      const nations = await ctx.db.all<{ id: number }>(sql`SELECT id FROM nations WHERE status <> 'dissolved'`);
      for (const n of nations) {
        await notify(ctx.db, { nationId: n.id, kind: 'admin', title: '📢 پیام همگانی از مدیریت', body });
      }
      await publishToChannel(ctx.db, ctx.env, { kind: 'admin', title: '📢 پیام همگانی', body: escapeHtml(body) });
      return `✅ پیام همگانی به ${nations.length} کشور و کانال رسمی ارسال شد.`;
    }
    case 'war_end': {
      await finalizeWar(ctx.db, Number(data.warId), ctx.settings, nowSeconds(), ctx.env);
      await audit(ctx.db, { actor, action: 'war.admin_finalize', targetType: 'war', targetId: Number(data.warId) });
      return `✅ جنگ #${data.warId} به‌صورت ادمین خاتمه یافت.`;
    }
    default:
      return 'عملیات ناشناخته.';
  }
}

/* ----------------------- خسارات / کارخانه / معدن ----------------------- */

export function disasterAdminRows(): KeyboardRow<InlineKeyboardButton>[] {
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < DISASTER_TYPES.length; i += 2) {
    rows.push(DISASTER_TYPES.slice(i, i + 2).map((d) => M(`${d.emoji} ${d.nameFa}`, `adm:disaster:type:${d.type}`)));
  }
  rows.push([M('⬅️ بازگشت به پنل', 'adm:home')]);
  return rows;
}

export async function sendDisasterPicker(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const text = [
    '🌪️ <b>مدیریت خسارات (پنل ادمین)</b>',
    '',
    'نوع خسارت را انتخاب کنید؛ سپس شناسهٔ کشور و شدت (بین ۴ تا ۷٪) پرسیده می‌شود.',
    'خسارت به‌صورت ۴ تا ۷٪ از دارایی‌های واقعی کشور (خزانه، جمعیت، منابع، کارخانه/معدن) کسر می‌شود.',
    'این بخش از سیستم بلایای خودکار جداست.',
  ].join('\n');
  await deliver(ctx, chatId, messageId, text, disasterAdminRows());
}

export async function sendFactoryPicker(ctx: OpsCtx, chatId: number, messageId: number | null, kind: 'factory' | 'mine') {
  const templates = await adminListEquipment(ctx.db, { categoryKey: kind === 'factory' ? 'factories' : 'mines', limit: 8 });
  const rows: KeyboardRow<InlineKeyboardButton>[] = templates.map((t: { id: number; nameFa: string }) => [M(`#${t.id} ${escapeHtml(t.nameFa)}`, `adm:${kind}:tpl:${t.id}`)]);
  rows.push([M('⬅️ بازگشت به پنل', 'adm:home')]);
  const text = kind === 'factory'
    ? '🏭 <b>افزودن کارخانه</b>\n\nقالب کارخانه را انتخاب کنید؛ سپس شناسهٔ کشور و تعداد پرسیده می‌شود:'
    : '⛏️ <b>افزودن معدن</b>\n\nقالب معدن را انتخاب کنید؛ سپس شناسهٔ کشور و تعداد پرسیده می‌شود:';
  await deliver(ctx, chatId, messageId, text, rows);
}

/* ------------------------------- جنگ‌ها ------------------------------- */

export async function renderAdminWars(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const wars = await ctx.db.all<{ id: number; status: string; a: string; b: string; aflag: string; bflag: string; started_at: number | null }>(
    sql`SELECT w.id, w.status, a.name AS a, d.name AS b, a.flag AS aflag, d.flag AS bflag, w.started_at
          FROM wars w JOIN nations a ON a.id = w.attacker_nation_id JOIN nations d ON d.id = w.defender_nation_id
         WHERE w.status IN ('proposed','accepted','active','peace_requested')
         ORDER BY w.id DESC LIMIT 8`,
  );
  const status = ctx.settings?.features ? WAR_ATTACK_FLAGS.map((f) => `${f.emoji} ${f.label}: ${isWarAttackOpen(ctx.settings.features, f.key) ? '✅ باز' : '🔒 بسته'}`) : [];
  const text = [
    '⚔️ <b>مدیریت جنگ‌ها</b>',
    '',
    '<b>وضعیت فعلی جنگ‌ها:</b>',
    ...status,
    '',
    wars.length === 0 ? 'جنگ فعالی ثبت نشده است.' : '',
    ...wars.map((w) => `#${w.id} | ${w.aflag} ${escapeHtml(w.a)} ⚔️ ${w.bflag} ${escapeHtml(w.b)} | ${w.status}`),
  ].filter(Boolean).join('\n');
  const inline: KeyboardRow<InlineKeyboardButton>[] = wars.map((w) => [M(`🛑 خاتمهٔ جنگ #${w.id}`, `adm:war:end:${w.id}`)]);
  inline.push([M('🎛️ کنترل وضعیت جنگ‌ها', 'adm:warstatus')]);
  inline.push([M('⬅️ بازگشت به پنل', 'adm:home')]);
  await deliver(ctx, chatId, messageId, text, inline);
}

/* ------------------------------- misc ------------------------------- */

export async function recomputeAndPublishRankings(ctx: OpsCtx) {
  const total = await recomputeRankings(ctx.db, ctx.settings);
  const res = await publishRankingsToChannel(ctx, 10);
  return { total, delivered: res.delivered };
}

async function deliver(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}


/* --------------------- 🎛️ کنترل وضعیت جنگ‌ها (باز/بستهٔ حمله‌ها) --------------------- */

/** نمایش وضعیت سه نوع حمله + دکمه‌های باز/بستهٔ مستقل — فقط حمله‌های تازه را مسدود می‌کند */
export async function renderAdminWarStatus(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const features = ctx.settings.features;
  const lines = WAR_ATTACK_FLAGS.map((f) => {
    const open = isWarAttackOpen(features, f.key);
    return `${f.emoji} <b>${f.label}</b>: ${open ? '✅ باز' : '🔒 بسته'}`;
  });
  const text = [
    '🎛️ <b>کنترل وضعیت جنگ‌ها</b>',
    '',
    ...lines,
    '',
    'با زدن دکمهٔ هر نوع عملیات، همان حمله برای <b>همهٔ بازیکنان</b> باز یا بسته می‌شود.',
    'دو نوع دیگر بدون تغییر می‌مانند.',
    '',
    'ℹ️ فقط حمله‌های تازه مسدود می‌شوند؛ تاریخچه، گزارش‌ها و جنگ‌های ثبت‌شده دست نمی‌خورند.',
    'با بازکردن دوباره، حمله‌ها فوراً برای همه فعال می‌شوند.',
  ].join('\n');
  const inline: KeyboardRow<InlineKeyboardButton>[] = WAR_ATTACK_FLAGS.map((f) => {
    const open = isWarAttackOpen(features, f.key);
    return [M(open ? `🔒 بستن حملهٔ ${f.label}` : `✅ باز کردن حملهٔ ${f.label}`, `adm:warstatus:toggle:${f.key}`)];
  });
  inline.push([M('⬅️ بازگشت به مدیریت جنگ‌ها', 'adm:wars')]);
  inline.push([M('🏠 پنل مدیریت', 'adm:home')]);
  await deliver(ctx, chatId, messageId, text, inline);
}
