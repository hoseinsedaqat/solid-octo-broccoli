import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { EQUIPMENT_CATEGORIES } from '@ww/shared';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import type { OpsCtx } from './opsCtx';
import { nationGridRows } from './pickers';
import {
  isPrimaryAdmin, ADMIN_CONFIRM_ROWS, adminConfirmSummary,
} from './adminOps';
import { adminListEquipment } from '../services/adminService';
import { sendFxManageMenu, sendFxCurrencyMenu, sendFxAdjustGrid, sendFxIntervalGrid, sendFxStatus, sendFxHistory } from './adminFx';
import { adjustAllRates, adjustOneRate, setFxAutoEnabled, setFxIntervalMinutes, setFxMarketEnabled } from '../services/currencyService';
import { setBotMaintenance } from '../services/maintenanceService';
import { deleteNation, NATION_DELETED_SUCCESS_TEXT } from '../services/deleteNationService';
import { audit } from '../services/auditService';
import { sql as sqlTag } from '../core/sql';
import { handleAdminCars } from './adminCars';
import { handleAdminPacks } from './adminPacks';
import { handleAdminFinance } from './adminFinance';
import { handleAdminPopulation } from './adminPopulation';
import { handleAdminNotices } from './adminNotices';

const M = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });

export const FLAG_CHOICES = ['🇮🇷', '🇺🇸', '🇷🇺', '🇨🇳', '🇩🇪', '🇬🇧', '🇫🇷', '🇹🇷', '🇵🇰', '🇮🇳', '🇸🇦', '🇦🇪', '🇶🇦', '🇮🇶', '🇸🇾', '🇱🇧', '🇦🇫', '🇮🇱', '🇯🇵', '🇰🇷', '🇮🇹', '🇪🇸', '🇧🇷', '🇦🇷', '🇵🇱'];

const PICK_TITLES: Record<string, string> = {
  credit: '💰 افزایش موجودی — کشور موردنظر را انتخاب کنید:',
  debit: '💸 کاهش موجودی — کشور موردنظر را انتخاب کنید:',
  reward: '🎁 ارسال جایزه — کشور موردنظر را انتخاب کنید:',
  give: '📦 افزودن تجهیزات — کشور موردنظر را انتخاب کنید:',
  take: '🗑️ حذف تجهیزات — کشور موردنظر را انتخاب کنید:',
  rename: '✏️ تغییر نام کشور — کشور موردنظر را انتخاب کنید:',
  flag: '🏳️ تغییر پرچم کشور — کشور موردنظر را انتخاب کنید:',
  delete: '🌍 کشور موردنظر برای حذف را انتخاب کنید:',
  disaster: '🌪️ خسارت دستی — کشور هدف را انتخاب کنید:',
  factory: '🏭 افزودن کارخانه — کشور موردنظر را انتخاب کنید:',
  mine: '⛏️ افزودن معدن — کشور موردنظر را انتخاب کنید:',
  assignnation: '🏴 تعیین کشور بازیکن — کشور موردنظر را انتخاب کنید:',
};

async function saveFlow(db: OpsCtx['db'], userId: number, data: Record<string, unknown>, nationId: number | null = null) {
  const now = nowSeconds();
  await db.run(
    sqlTag`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
           VALUES (${userId}, 'admflow', ${nationId}, ${JSON.stringify(data)}, ${now}, ${now + 3600})
           ON CONFLICT (user_id) DO UPDATE SET state = 'admflow', nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
}
/** حالت admconfirm — دقیقاً همان چیزی که شاخهٔ admconfirm:yes در روتر اصلی انتظار دارد */
async function saveConfirmFlow(db: OpsCtx['db'], userId: number, data: Record<string, unknown>, nationId: number | null = null): Promise<string> {
  const now = nowSeconds();
  const token = randomToken(16);
  await db.run(
    sqlTag`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
           VALUES (${userId}, 'admconfirm', ${nationId}, ${JSON.stringify({ ...data, confirmToken: token })}, ${now}, ${now + 3600})
           ON CONFLICT (user_id) DO UPDATE SET state = 'admconfirm', nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
  return token;
}
async function readFlow(db: OpsCtx['db'], userId: number): Promise<Record<string, any> | null> {
  const row = await db.first<{ data: string | null }>(sqlTag`SELECT data FROM bot_flow_states WHERE user_id = ${userId} AND (expires_at IS NULL OR expires_at > ${nowSeconds()})`);
  if (!row) return null;
  try { return JSON.parse(row.data ?? '{}'); } catch { return null; }
}
async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, rows: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}
async function listActiveNations(db: OpsCtx['db']) {
  return db.all<{ id: number; name: string; flag: string }>(
    sqlTag`SELECT id, name, flag FROM nations WHERE status <> 'dissolved' ORDER BY name`,
  );
}

/** کال‌بک‌های پنل مدیریت — اگر یکی از آن‌ها پردازش شد true برمی‌گرداند */
export async function handleAdminCallback(
  ctx: OpsCtx,
  cb: { id: string; message?: { chat: { id: number }; message_id: number } },
  identity: { userId: number; telegramId: number; role: string },
  from: { id: number },
  rest: string[],
): Promise<boolean> {
  // قید سخت: هیچ کال‌بک مدیریتی برای بازیکن عادی اجرا نمی‌شود (کال‌بک‌ها forgeable هستند)
  if (identity.role !== 'admin' && identity.role !== 'super_admin') return false;
  const chatId = cb.message?.chat.id ?? identity.telegramId;
  const messageId = cb.message?.message_id ?? null;
  const userId = identity.userId;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  const actor = { userId, telegramId: from.id };
  const actorFull = { userId, telegramId: from.id, role: identity.role as 'player' | 'admin' | 'super_admin' };
  void actorFull;
  if (await handleAdminNotices(ctx, cb, actor, rest)) return true;
  if (await handleAdminFinance(ctx, cb, actor, rest)) return true;
  if (await handleAdminPopulation(ctx, cb, actor, rest)) return true;
  if (await handleAdminPacks(ctx, cb, actor, rest)) return true;
  if (await handleAdminCars(ctx, cb, actor, rest)) return true;

  // ─── شروع جریان «انتخاب کشور» (دکمه‌های ۲ ستونی — بدون تایپ شناسه)
  if (rest[0] === 'pickflow' && rest[1]) {
    const flow = rest[1];
    if (!PICK_TITLES[flow]) return false;
    const nations = await listActiveNations(ctx.db);
    if (nations.length === 0) { await answer('هیچ کشور ثبت‌شده‌ای وجود ندارد.', true); return true; }
    await saveFlow(ctx.db, userId, { step: 'pick', flow });
    const rows = nationGridRows(nations, 'adm:pick', { backCallback: 'adm:home', backLabel: '🔙 بازگشت به پنل', pageSize: 20 });
    await edit(ctx, chatId, messageId, PICK_TITLES[flow], rows);
    await answer();
    return true;
  }

  // ─── انتخاب کشور در جریان (نتیجهٔ دکمه‌های بالا)
  if (rest[0] === 'pick' && rest[1]) {
    const flow = await readFlow(ctx.db, userId);
    const kind = String(flow?.flow ?? '');
    if (flow?.step !== 'pick' || !kind) return false;
    const nationId = Number(rest[1]);
    const nation = await ctx.db.first<{ id: number; name: string; flag: string; treasury: number }>(
      sqlTag`SELECT id, name, flag, treasury FROM nations WHERE id = ${nationId} AND status <> 'dissolved'`,
    );
    if (!nation) { await answer('این کشور دیگر در بازی نیست.', true); return true; }
    const label = `${nation.flag} ${escapeHtml(nation.name)} (#${nation.id})`;

    if (kind === 'credit' || kind === 'debit' || kind === 'reward') {
      const step = `${kind}_amount`;
      await saveFlow(ctx.db, userId, { step, nationId }, nationId);
      const prompts: Record<string, string> = {
        credit: `💰 افزایش موجودی — ${label}\n\nمبلغ افزایش موجودی را به$ وارد کنید:`,
        debit: `💸 کاهش موجودی — ${label}\n\nمبلغ کسر از خزانه را به$ وارد کنید:`,
        reward: `🎁 ارسال جایزه — ${label}\n\nمبلغ جایزه را به$ وارد کنید:`,
      };
      await edit(ctx, chatId, messageId, prompts[kind] ?? 'مبلغ را به$ وارد کنید:', [[M('❌ انصراف', 'flow:cancel')]]);
      await answer();
      return true;
    }
    if (kind === 'give' || kind === 'take') {
      await saveFlow(ctx.db, userId, { step: 'picktplcat', flow: kind, nationId }, nationId);
      const rows: KeyboardRow<InlineKeyboardButton>[] = [];
      for (let i = 0; i < EQUIPMENT_CATEGORIES.length; i += 2) {
        rows.push(EQUIPMENT_CATEGORIES.slice(i, i + 2).map((c) => M(`${c.emoji} ${c.labelFa}`, `adm:cat:${c.key}`)));
      }
      rows.push([M('🔙 بازگشت به پنل', 'adm:home')]);
      await edit(ctx, chatId, messageId, `📦 تجهیزات ${kind === 'give' ? 'افزوده' : 'حذف‌شده'} — نوع تجهیز را انتخاب کنید (${label}):`, rows);
      await answer();
      return true;
    }
    if (kind === 'rename') {
      await saveFlow(ctx.db, userId, { step: 'rename_name', nationId }, nationId);
      await edit(ctx, chatId, messageId, `✏️ تغییر نام — ${label}\n\nنام جدید کشور را ارسال کنید (۳ تا ۳۰ نویسه):`, [[M('❌ انصراف', 'flow:cancel')]]);
      await answer();
      return true;
    }
    if (kind === 'flag') {
      await saveFlow(ctx.db, userId, { step: 'pick', flow: 'flag', nationId }, nationId);
      const rows: KeyboardRow<InlineKeyboardButton>[] = [];
      for (let i = 0; i < FLAG_CHOICES.length; i += 4) {
        rows.push(FLAG_CHOICES.slice(i, i + 4).map((f) => M(f, `adm:flagset:${f}`)));
      }
      rows.push([M('🔙 بازگشت به پنل', 'adm:home')]);
      await edit(ctx, chatId, messageId, `🏳️ تغییر پرچم — ${label}\n\nپرچم جدید را انتخاب کنید:`, rows);
      await answer();
      return true;
    }
    if (kind === 'delete') {
      await saveFlow(ctx.db, userId, { step: 'delete_confirm', nationId }, nationId);
      await edit(ctx, chatId, messageId,
        `⚠️ آیا از حذف کشور ${label} مطمئن هستید؟\n\nاین عمل قابل بازگشت نیست؛ کشور از تمام فهرست‌های بازی حذف می‌شود و مالک کشور (اگر دارد) مطلع می‌شود.`,
        [[M('🗑️ تأیید حذف', 'adm:delete:confirm'), M('❌ انصراف', 'adm:home')]]);
      await answer();
      return true;
    }
    if (kind === 'disaster') {
      const disasterType = String(flow?.disasterType ?? 'earthquake');
      await saveFlow(ctx.db, userId, { step: 'disaster_severity', disasterType, nationId }, nationId);
      await edit(ctx, chatId, messageId, `🌪️ خسارت — ${label}\n\nشدت خسارت را بین ۴ تا ۷ وارد کنید:`, [[M('❌ انصراف', 'flow:cancel')]]);
      await answer();
      return true;
    }
    if (kind === 'factory' || kind === 'mine') {
      const templateId = Number(flow?.templateId ?? 0);
      await saveFlow(ctx.db, userId, { step: kind === 'factory' ? 'factory_qty' : 'mine_qty', templateId, nationId }, nationId);
      await edit(ctx, chatId, messageId, `${kind === 'factory' ? '🏭 افزودن کارخانه' : '⛏️ افزودن معدن'} — ${label}\n\nتعداد واحد را وارد کنید:`, [[M('❌ انصراف', 'flow:cancel')]]);
      await answer();
      return true;
    }
    if (kind === 'assignnation') {
      const telegramId = Number(flow?.telegramId ?? 0);
      const user = await ctx.db.first<{ id: number; first_name: string | null; username: string | null; telegram_user_id: number }>(
        sqlTag`SELECT id, first_name, username, telegram_user_id FROM users WHERE telegram_user_id = ${telegramId}`,
      );
      if (!user) { await answer('بازیکن یافت نشد.', true); return true; }
      const token = await saveConfirmFlow(ctx.db, userId, { action: 'assignnation', telegramId, nationId, nationName: nation.name }, nationId);
      await edit(ctx, chatId, messageId,
        adminConfirmSummary(`🏴 تعیین کشور <b>${escapeHtml(nation.name)}</b> ${nation.flag} برای بازیکن <code>${telegramId}</code>`),
        ADMIN_CONFIRM_ROWS(token));
      await answer();
      return true;
    }
    return false;
  }

  // ─── انتخاب نوع تجهیز → فهرست قالب‌ها
  if (rest[0] === 'cat' && rest[1]) {
    const flow = await readFlow(ctx.db, userId);
    if (flow?.step !== 'picktplcat') return false;
    const categoryKey = rest[1];
    const templates = await adminListEquipment(ctx.db, { categoryKey, limit: 8 });
    const kind = String(flow.flow);
    const rows: KeyboardRow<InlineKeyboardButton>[] = templates.map((t: { id: number; nameFa: string }) => [M(`#${t.id} ${t.nameFa}`, `adm:picktpl:${t.id}`)]);
    rows.push([M('🔙 بازگشت', kind === 'give' ? 'adm:pickflow:give' : 'adm:pickflow:take')]);
    if (templates.length === 0) rows.unshift([M('(قالبی در این دسته نیست)', 'noop')]);
    await edit(ctx, chatId, messageId, `${kind === 'give' ? '📦 افزودن' : '🗑️ حذف'} تجهیزات از دستهٔ — قالب را انتخاب کنید:`, rows);
    await answer();
    return true;
  }
  if (rest[0] === 'picktpl' && rest[1]) {
    const flow = await readFlow(ctx.db, userId);
    if (flow?.step !== 'picktplcat') return false;
    const templateId = Number(rest[1]);
    const kind = String(flow.flow);
    await saveFlow(ctx.db, userId, { step: kind === 'give' ? 'give_qty' : 'take_qty', nationId: flow.nationId, templateId }, Number(flow.nationId));
    await edit(ctx, chatId, messageId, '🔢 تعداد را وارد کنید:', [[M('❌ انصراف', 'flow:cancel')]]);
    await answer();
    return true;
  }

  // ─── پرچم جدید
  if (rest[0] === 'flagset' && rest[1]) {
    const flow = await readFlow(ctx.db, userId);
    if (flow?.step !== 'pick' || flow?.flow !== 'flag') return false;
    const flag = rest[1];
    if (!FLAG_CHOICES.includes(flag)) { await answer('پرچم نامعتبر است.', true); return true; }
    const nationId = Number(flow.nationId);
    await ctx.db.run(sqlTag`UPDATE nations SET flag = ${flag}, updated_at = ${nowSeconds()} WHERE id = ${nationId}`);
    await audit(ctx.db, { actor, action: 'nation.flag', targetType: 'nation', targetId: nationId, after: { flag } });
    await edit(ctx, chatId, messageId, `✅ پرچم کشور به ${flag} تغییر کرد.`, [[M('🌍 مدیریت کشورها', 'adm:nations'), M('👑 پنل مدیریت', 'adm:home')]]);
    await answer('ثبت شد ✅');
    return true;
  }

  // ─── حذف قطعی کشور
  if (rest[0] === 'delete' && rest[1] === 'confirm') {
    const flow = await readFlow(ctx.db, userId);
    if (flow?.step !== 'delete_confirm') return false;
    const nationId = Number(flow.nationId);
    try {
      const res = await deleteNation(ctx.db, actor, nationId, ctx.env);
      await edit(ctx, chatId, messageId,
        `${escapeHtml(NATION_DELETED_SUCCESS_TEXT)}${res.ownerWarned ? '\n\n(پیام خصوصی به مدیر کشور ارسال شد.)' : ''}\nخبر حذف در کانال رسمی منتشر شد.`,
        [[M('🌍 مدیریت کشورها', 'adm:nations'), M('👑 پنل مدیریت', 'adm:home')]]);
      await answer('حذف شد');
    } catch (err) {
      await edit(ctx, chatId, messageId, `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'خطا در حذف کشور')}`, [[M('👑 پنل مدیریت', 'adm:home')]]);
      await answer('خطا', true);
    }
    return true;
  }

  // ─── تعیین کشور بازیکن: اول انتخاب بازیکن
  if (rest[0] === 'assignstart') {
    const users = await ctx.db.all<{ id: number; telegram_user_id: number; username: string | null; first_name: string | null }>(
      sqlTag`SELECT id, telegram_user_id, username, first_name FROM users WHERE status = 'active' ORDER BY id DESC LIMIT 12`,
    );
    if (users.length === 0) { await answer('بازیکنی ثبت نشده است.', true); return true; }
    const rows: KeyboardRow<InlineKeyboardButton>[] = [];
    for (let i = 0; i < users.length; i += 2) {
      rows.push(users.slice(i, i + 2).map((u) => M(`👤 ${u.username ? '@' + u.username : (u.first_name ?? 'بازیکن')} (${u.telegram_user_id})`.slice(0, 40), `adm:assignuser:${u.telegram_user_id}`)));
    }
    rows.push([M('🔙 بازگشت به پنل', 'adm:home')]);
    await edit(ctx, chatId, messageId, '🏴 تعیین کشور بازیکن — بازیکن موردنظر را انتخاب کنید:', rows);
    await answer();
    return true;
  }
  if (rest[0] === 'assignuser' && rest[1]) {
    const telegramId = Number(rest[1]);
    const user = await ctx.db.first<{ id: number }>(sqlTag`SELECT id FROM users WHERE telegram_user_id = ${telegramId}`);
    if (!user) { await answer('بازیکن یافت نشد.', true); return true; }
    await saveFlow(ctx.db, userId, { step: 'pick', flow: 'assignnation', telegramId });
    const nations = await listActiveNations(ctx.db);
    const rows = nationGridRows(nations, 'adm:pick', { backCallback: 'adm:assignstart', backLabel: '⬅️ بازگشت', pageSize: 20 });
    await edit(ctx, chatId, messageId, `🏴 بازیکن <code>${telegramId}</code> — کشور موردنظر را انتخاب کنید:`, rows);
    await answer();
    return true;
  }

  // ─── بازار ارز (FX مدیریت)
  if (rest[0] === 'fx') {
    const sub = rest[1];
    if (!sub) { await sendFxManageMenu(ctx, chatId, messageId); await answer(); return true; }
    if (sub === 'market' && (rest[2] === 'on' || rest[2] === 'off')) {
      await setFxMarketEnabled(ctx.db, rest[2] === 'on');
      await sendFxManageMenu(ctx, chatId, messageId);
      await answer(rest[2] === 'on' ? '🟢 بازار باز شد' : '🔴 بازار بسته شد');
      return true;
    }
    if (sub === 'auto' && (rest[2] === 'on' || rest[2] === 'off')) {
      await setFxAutoEnabled(ctx.db, rest[2] === 'on');
      await sendFxManageMenu(ctx, chatId, messageId);
      await answer(rest[2] === 'on' ? '🤖 نوسان خودکار روشن شد' : '⏸ نوسان خودکار خاموش شد');
      return true;
    }
    if (sub === 'adjust' && (rest[2] === 'up' || rest[2] === 'down')) {
      await sendFxAdjustGrid(ctx, chatId, messageId, rest[2]);
      await answer();
      return true;
    }
    if (sub === 'bumpall' && rest[2]) {
      const pct = Number(rest[2]);
      const res = await adjustAllRates(ctx.db, pct / 100, userId, ctx.env);
      await sendFxManageMenu(ctx, chatId, messageId);
      await answer(`✅ ${res.updated} ارز ${pct >= 0 ? 'افزایش' : 'کاهش'} یافت`);
      return true;
    }
    if (sub === 'cur' && rest[2]) {
      await sendFxCurrencyMenu(ctx, chatId, messageId, rest[2]);
      await answer();
      return true;
    }
    if (sub === 'bump' && rest[2] && rest[3]) {
      const pct = Number(rest[3]);
      try { await adjustOneRate(ctx.db, rest[2], pct / 100, userId, ctx.env); } catch (err) { await answer(err instanceof Error ? err.message : 'خطا', true); return true; }
      await sendFxCurrencyMenu(ctx, chatId, messageId, rest[2]);
      await answer('✅ نرخ به‌روز شد');
      return true;
    }
    if (sub === 'spread' || sub === 'interval') {
      await answer('نوسان هر ۳۰ دقیقه انجام می‌شود و اختلاف خرید/فروش حفظ می‌شود.', true);
      return true;
    }
    if (sub === 'status') { await sendFxStatus(ctx, chatId, messageId); await answer(); return true; }
    if (sub === 'history') { await sendFxHistory(ctx, chatId, messageId); await answer(); return true; }
    return false;
  }

  // ─── روشن/خاموش کردن ربات (فقط مدیر اصلی)
  if (rest[0] === 'bot' && (rest[1] === 'on' || rest[1] === 'off')) {
    const enabling = rest[1] === 'on';
    const primary = await isPrimaryAdmin(ctx, ctx.db, from.id);
    if (!primary) {
      await answer('⛔ فقط مدیر اصلی می‌تواند وضعیت ربات را تغییر دهد.', true);
      return true;
    }
    await setBotMaintenance(ctx.db, !enabling);
    await audit(ctx.db, {
      actor,
      action: enabling ? 'bot.enabled' : 'bot.disabled',
      targetType: 'bot',
      after: { maintenance: !enabling },
      reason: 'کلید روشن/خاموش ربات از پنل مدیریت',
    });
    const text = enabling
      ? '🟢 <b>ربات روشن شد!</b>\n\nبازیکنان دوباره می‌توانند از ربات استفاده کنند.'
      : '🔴 <b>ربات خاموش شد.</b>\n\nبازیکنان با پیام «ربات موقتاً غیرفعال است» روبه‌رو می‌شوند؛ پنل مدیریت همچنان فعال است.';
    await edit(ctx, chatId, messageId, text, [[M('👑 پنل مدیریت', 'adm:home')]]);
    await answer(enabling ? '🟢 ربات روشن شد' : '🔴 ربات خاموش شد');
    return true;
  }

  return false;
}

