import { DAILY_PRIZES, DEFENSE_ARRANGEMENT, DEFENSE_FORTIFICATION_TOKEN, BANK_LOAN, CITY_COST, CITY_DAILY_INCOME, type PlayerPage } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds, faNum, faDateLong } from '../core/format';
import { randomToken } from '../core/ids';
import type { Env } from '../types';
import { ApiError } from '../core/errors';
import { loadSettings, type SettingsBundle } from '../core/settings';
import { parseAdminIds, upsertTelegramUser } from '../services/authService';
import {
  buildNationView,
  buildDefenseView,
  createNation,
  type NationRow,
} from '../services/nationService';
import { loadNationOwnedBy, relationCounts, txLabel } from '../db/queries';
import { listCategories, listCategoryItems, purchase, inventoryView } from '../services/shopService';
import { listTransactions } from '../services/financeService';
import { respondToWar, getWarDetail, resolveRound, requestPeace, loadDefensePlan } from '../services/warService';
import { listIncoming, decideRequest, listRelations } from '../services/diplomacyService';
import { createStatement } from '../services/statementService';
import { prizeState, claimDailyPrize } from '../services/dailyPrizeService';
import { bankState, claimIncome, takeLoan, repayLoan } from '../services/bankService';
import { buildState, buildSpeed, construct, lookupBuildDef } from '../services/buildService';
import { citySummary, createCity, renameCity, validateCityName } from '../services/cityService';
import { cityPreviewUrl } from '../services/mediaService';
import { listRankings } from '../services/newsService';
import { configureTelegramApiBase, TelegramApi, escapeHtml, coins, type TgCallbackQuery, type TgMessage, type TgUpdate, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { backButton, CATEGORY_BACK_TEXT, CATEGORY_TO_KEY, CATEGORY_KEYPAD, CATEGORY_ENTRY_TEXT, formatNumber, formatNumber as fmt, mainMenu, moreMenu, pager as pagerRows, percent, REPLY_MENU, REPLY_TO_LABEL, statLine, yesNoRows } from './ui';
import { sendTierPicker, sendTierList, sendPickInfo, sendVipPurchase, claimAndReply } from './catalog';
import { NEEDS_NATION_RESET_TEXT, needsNationReset, clearNeedsNationReset, clearNeedsNationResetIfOwnsNation } from '../services/nationResetService';
import { sendManageMenu, sendAssetsCardFor, renderManageSection } from './manage';
import { sendReconstructionHome, sendReconstructionAsk, executeReconstructionGo } from './rebuild';
import { sendCurrencyHome, sendCurrencyRates, sendCurrencyPick, sendCurrencyPageFor, fxConfirmRows, fxPerform } from './fx';
import { sendAttackIntro, sendDiplomacyMenuFor, sendReligionMenu, sendGovernmentMenu, setReligion, setGovernment, applyReligion, applyGovernment, sendPeaceList, doPeace, sendDeclareTargets, pendingStrikesCard, strikeDefenseCard } from './warOps';
import { sendAttackTypeMenu, sendAttackTargetGrid, sendAttackTargetConfirm, sendAttackDescription } from './attackTypes';
import { notify } from '../services/notificationService';
import { isWarAttackOpen, WAR_ATTACK_FLAGS, normalizeAttackKey, loadPendingWarSelection, savePendingWarSelection, clearPendingWarSelection, applyPendingWarSelection } from '../services/warControlService';
import { audit as auditService } from '../services/auditService';
import { renderAdminWarStatus } from './adminOps';
import { ATTACK_CATEGORY_MAP, normalizeAttackType, previewAttackPower, type AttackType } from '../services/attackTypeService';
import * as p2p from './diplomacy';
import { handleAdminCallback } from './adminCallbacks';
import { botMaintenanceEnabled } from '../services/maintenanceService';
import {
  sendAdminPanel, isAdmin, renderAdminPlayers, setUserBlocked, renderAdminNations, renderAdminWars,
  sendFactoryPicker, sendDisasterPicker, handleAdminFlowText, encodeFlow, decodeFlow,
  adminConfirmSummary, ADMIN_CONFIRM_ROWS, dispatchAdminConfirm, recomputeAndPublishRankings, isPrimaryAdmin,
  renderAdminDamageList, renderAdminDamageDetail, renderAdminLoanQueue, renderAdminLoanQueueCheck,
} from './adminOps';
import { applyDamageChange, nationDamageRow, nationConditionFa, conquestMessageFa, type DamageAction } from '../services/damageService';
import { deliverLoanAnnouncement, resolveUnknownLoanAnnouncement } from '../services/loanAnnouncementService';
import { createStrike, reactToStrike, getStrike, resolveStrike } from '../services/strikeService';
import { declareWar } from '../services/declarationService';
import { getCurrencyRate } from '../services/currencyService';
import { sendFxQueue, sendFxQueueCheck } from './adminFx';
import { deliverFxEvent, resolveUnknownFxEvent } from '../services/currencyMarketService';
import { handleCarCallback, handleCarText } from './cars';
import { handleMediaCallback } from './mediaProjects';
import { handleResourceCallback } from './resources';
import { handleExerciseCallback } from './exercises';
import { handlePackText } from './adminPacks';
import { handleAdminFinanceText } from './adminFinance';
import { handleAdminPopulationText } from './adminPopulation';
import { handleBaseCallback } from './bases';
import { handleBlockadeCallback, handleBlockadeText } from './blockades';

export interface BotCtx {
  db: Db;
  env: Env;
  tg: TelegramApi;
  settings: SettingsBundle;
  webAppUrl: string;
}

export function createBotCtx(env: Env, db: Db, fetchImpl?: typeof fetch): BotCtx {
  configureTelegramApiBase(env.TELEGRAM_API_BASE);
  return {
    db,
    env,
    tg: new TelegramApi(env.BOT_TOKEN ?? '', env.TELEGRAM_API_BASE, fetchImpl),
    settings: {
      battle: {}, economy: {}, profile: {}, diplomacy: {}, features: {}, quota: {}, branding: {}, rankingWeights: {}, loadedAt: 0,
    } as unknown as SettingsBundle,
    webAppUrl: (env.WEBAPP_URL || env.PUBLIC_BASE_URL || '') + '/app/player',
  };
}

/**
 * The persistent 9-button main menu (custom reply keyboard). Telegram only allows one
 * reply_markup per message, so it is installed by its own short message right after the
 * inline menu card. Reply-keyboard taps are mapped back to pages in handleUserMessage.
 */
export async function sendMainMenu(ctx: BotCtx, chatId: number): Promise<void> {
  await ctx.tg.sendMessage(chatId, '⌨️ منوی اصلی کشور (۹ بخش) به‌صورت صفحه‌کلید پایین تلگرام نصب شد. «🔄 منوی اصلی» همیشه آن را بازمی‌گرداند.', { reply: REPLY_MENU });
}

/* ------------------------------ update entry ------------------------------ */

export async function handleUpdate(ctx: BotCtx, update: TgUpdate): Promise<{ handled: string }> {
  const fresh = await ctx.db.run(
    sql`INSERT OR IGNORE INTO processed_webhook_updates (update_id, chat_id, kind, payload_hash, created_at)
         VALUES (${update.update_id}, ${update.message?.chat.id ?? update.callback_query?.message?.chat.id ?? null},
                 ${update.callback_query ? 'callback' : update.message ? 'message' : 'other'},
                 ${hashUpdate(update)}, ${nowSeconds()})`,
  );
  if (!fresh.meta.changes) return { handled: 'duplicate' };

  if (update.callback_query) return handleCallback(ctx, update.callback_query, update.update_id);
  if (update.message) return handleUserMessage(ctx, update.message, update.update_id);
  return { handled: 'ignored' };
}

function hashUpdate(update: TgUpdate): string {
  return `${update.update_id}:${update.message?.message_id ?? update.callback_query?.id ?? ''}`;
}

async function handleUserMessage(ctx: BotCtx, message: TgMessage, updateId: number): Promise<{ handled: string }> {
  const from = message.from;
  if (!from?.id) return { handled: 'no_user' };
  if (message.text?.startsWith('/')) return handleCommand(ctx, message, updateId);

  const identity = await upsertTelegramUser(ctx.db, { telegramId: from.id, username: from.username ?? null, firstName: from.first_name ?? null, lastName: from.last_name ?? null, languageCode: from.language_code ?? null }, ctx.env);
  if (await botMaintenanceEnabled(ctx.db) && !isAdmin(identity.role)) {
    await ctx.tg.sendMessage(message.chat.id, '🔴 ربات موقتاً غیرفعال است! مدیریت بازی در حال انجام تغییرات و به‌روزرسانی است. ⏳ لطفاً بعداً دوباره تلاش کنید.');
    return { handled: 'maintenance_blocked' };
  }
  if (!isAdmin(identity.role) && await needsNationReset(ctx.db, identity.userId)) {
    if (await clearNeedsNationResetIfOwnsNation(ctx.db, identity.userId)) {
      // پرچم کهنه بود (کشور دوباره انتخاب شده) → مسیر عادی باز است
    } else {
      await ctx.tg.sendMessage(message.chat.id, NEEDS_NATION_RESET_TEXT, { inline: [[{ text: '🏳️ انتخاب کشور / گروهک', callback_data: 'new' }]] });
      return { handled: 'needs_nation_reset' };
    }
  }
  const flow = await ctx.db.first<{ state: string; data: string | null }>(
    sql`SELECT state, data FROM bot_flow_states WHERE user_id = ${identity.userId} AND (expires_at IS NULL OR expires_at > ${nowSeconds()})`,
  );
  const text = (message.text ?? '').trim();
  if (!text) {
    await ctx.tg.sendMessage(message.chat.id, 'در این مرحله فقط <b>متن</b> ارسال کنید.');
    return { handled: 'empty' };
  }

  if (flow?.state === 'onb:name' || flow?.state === 'onb:leader' || flow?.state === 'onb:flag') {
    // انتخاب کشور اکنون از کاتالوگ انجام می‌شود؛ جریان کهنه را پاک کن و دوباره پیشنهاد بده
    await clearFlow(ctx.db, identity.userId);
    await sendTierPicker(ctx, message.chat.id);
    return { handled: 'tier_picker_stale' };
  }
  if (flow?.state === 'stmt:text') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await clearFlow(ctx.db, identity.userId);
      return { handled: 'no_nation' };
    }
    const token = randomToken(16);
    const preview = [
      `📜 <b>پیش‌نمایش بیانیه</b>`,
      ``,
      `<b>بیانیه رسمی کشور ${escapeHtml(nation.name)}</b>`,
      ``,
      escapeHtml(text.slice(0, 1200)),
      ``,
      `تأیید می‌کنید؟ پس از ثبت، این متن به عنوان موضع رسمی کشور شما منتشر خواهد شد (پرچم کشور به‌صورت عکس در صدر پیام کانال نمایش داده می‌شود).`,
    ].join('\n');
    await ctx.db.run(
      sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
           VALUES (${identity.userId}, 'stmt:confirm', ${nation.id}, ${JSON.stringify({ text: text.slice(0, 1200), confirmToken: token })}, ${nowSeconds()}, ${nowSeconds() + 3600})
           ON CONFLICT (user_id) DO UPDATE SET state = 'stmt:confirm', nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
    );
    await ctx.tg.sendMessage(message.chat.id, preview, { inline: [[
      { text: '✅ تأیید', callback_data: `sp:yes:${token}` },
      { text: '❌ لغو', callback_data: `sp:no:${token}` },
    ]] });
    return { handled: 'statement_preview' };
  }

  if (flow?.state === 'city:name' || flow?.state === 'city:confirm') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await clearFlow(ctx.db, identity.userId);
      return { handled: 'city:no_nation' };
    }
    // در مرحلهٔ پیش‌نمایش هم اگر کاربر نام جدیدی بنویسد، نام تغییر می‌کند (عادی و دوستانه)
    let validated: string;
    try {
      validated = validateCityName(text);
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'نام شهر نامعتبر است.';
      await ctx.tg.sendMessage(message.chat.id, `⚠️ ${errText}
دوباره نام شهر را وارد کنید:`, {
        inline: [[{ text: '❌ انصراف', callback_data: 'city:cancel' }]],
      });
      return { handled: 'city:bad_name' };
    }
    const summary = await citySummary(ctx.db, nation.id, nowSeconds(), ctx.env);
    const preview = [
      '🏙️ <b>پیش‌نمایش شهر اختصاصی</b>',
      '',
      `کشور: ${nation.flag} <b>${escapeHtml(nation.name)}</b>`,
      `نام شهر: <b>«${escapeHtml(validated)}»</b>`,
      `هزینه ساخت: <b>${faNum(CITY_COST)}$</b>`,
      `درآمد روزانه: <b>${faNum(CITY_DAILY_INCOME)}$</b>`,
      `زمان ساخت: <b>۳۰ دقیقه</b>`,
      `ظرفیت: <b>${summary.used} از ${summary.capacity}</b> شهر استفاده شده`,
      '',
      'تأیید می‌کنید؟ با تأیید، هزینه از خزانه کسر و ساخت آغاز می‌شود.',
    ].join('\n');
    await ctx.db.run(
      sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
           VALUES (${identity.userId}, 'city:confirm', ${nation.id}, ${JSON.stringify({ name: validated })}, ${nowSeconds()}, ${nowSeconds() + 3600})
           ON CONFLICT (user_id) DO UPDATE SET state = 'city:confirm', data = excluded.data, nation_id = excluded.nation_id, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
    );
    const photo = cityPreviewUrl(ctx.env);
    if (photo) {
      try {
        await ctx.tg.sendPhoto(message.chat.id, photo, preview, { inline: yesNoRows('city') });
        return { handled: 'city:preview' };
      } catch (err) {
        console.error('[city] پیش‌نمایش شهر ارسال نشد:', err instanceof Error ? err.message : err);
      }
    }
    await ctx.tg.sendMessage(message.chat.id, preview, { inline: yesNoRows('city') });
    return { handled: 'city:preview' };
  }

  if (flow?.state === 'city:rename') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await clearFlow(ctx.db, identity.userId);
      return { handled: 'city:no_nation' };
    }
    const data = safeJson(flow.data);
    const cityId = Number(data.cityId ?? 0);
    try {
      const renamed = await renameCity(ctx.db, nation.id, cityId, text, nowSeconds());
      await clearFlow(ctx.db, identity.userId);
      await ctx.tg.sendMessage(
        message.chat.id,
        `✏️ نام شهر به «${escapeHtml(renamed.name)}» تغییر کرد.`,
        { inline: [[{ text: '🏙 شهرهای من', callback_data: 'city:list' }, { text: '⬅️ بازگشت', callback_data: 'build:home' }]] },
      );
      return { handled: 'city:renamed' };
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'خطایی رخ داد.';
      await ctx.tg.sendMessage(message.chat.id, `⚠️ ${errText}
دوباره نام جدید را وارد کنید:`, {
        inline: [[{ text: '❌ انصراف', callback_data: 'city:cancel' }]],
      });
      return { handled: 'city:rename_failed' };
    }
  }

  if (flow?.state === 'bank:partial:amount') {
    return handlePartialLoanAmount(ctx, identity.userId, message.chat.id, text, flow.data);
  }

  if (flow?.state === 'block:quantity_input' || flow?.state === 'block:duration_input') {
    return handleBlockadeText(ctx, { userId: identity.userId, telegramId: from.id }, message.chat.id, flow.state, text);
  }
  if (flow?.state === 'finance:amount' || flow?.state === 'finance:lookup') {
    if (!isAdmin(identity.role) || !(await isPrimaryAdmin(ctx, ctx.db, from.id))) {
      await clearFlow(ctx.db, identity.userId);
      await ctx.tg.sendMessage(message.chat.id, 'این بخش فقط برای مدیر اصلی است.');
      return { handled: 'finance:forbidden' };
    }
    return handleAdminFinanceText(ctx, { userId: identity.userId, telegramId: from.id }, message.chat.id, flow.state, flow.data, text);
  }
  if (flow?.state === 'adminpop:input') {
    if (!isAdmin(identity.role) || !(await isPrimaryAdmin(ctx,ctx.db,from.id))) {
      await clearFlow(ctx.db,identity.userId);
      await ctx.tg.sendMessage(message.chat.id,'این بخش فقط برای مدیر اصلی است.');
      return {handled:'adminpop:forbidden'};
    }
    return handleAdminPopulationText(ctx,{userId:identity.userId,telegramId:from.id},message.chat.id,flow.data,text);
  }
  if (flow?.state === 'pack:edit_input') {
    if (!isAdmin(identity.role) || !(await isPrimaryAdmin(ctx, ctx.db, from.id))) {
      await clearFlow(ctx.db, identity.userId);
      await ctx.tg.sendMessage(message.chat.id, 'این بخش فقط برای مدیر اصلی است.');
      return { handled: 'pack:forbidden' };
    }
    return handlePackText(ctx, { userId: identity.userId, telegramId: from.id }, message.chat.id, flow, text);
  }
  if (flow?.state === 'car:qty') {
    return handleCarText(ctx, identity.userId, message.chat.id, flow, text);
  }
  if (flow?.state === 'fxflow') {
    return handleFxFlowMessage(ctx, identity.userId, message.chat.id, flow, text);
  }
  if (flow?.state === 'wdeclflow') {
    return handleWDeclFlowMessage(ctx, identity.userId, message.chat.id, flow, text);
  }
  if (flow?.state === 'admflow') {
    return handleAdminFlowMessage(ctx, identity.userId, identity.role, from.id, message.chat.id, flow, text);
  }
  if (flow?.state === 'admdamage') {
    return handleAdmDamageMessage(ctx, identity.userId, identity.role, from.id, message.chat.id, text);
  }
  if (flow?.state === 'p2pflow') {
    return p2p.handleP2PFlowMessage(ctx, identity.userId, message.chat.id, { data: flow.data, nation_id: null }, text, from.id);
  }

  if (text === '💰 دارایی') {
    await sendAssetsCardFor(ctx, message.chat.id, identity.userId);
    return { handled: 'reply:assets' };
  }
  if (text === '🛡️ مدیریت کشور') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
      return { handled: 'reply:manage:no_nation' };
    }
    await sendManageMenu(ctx, message.chat.id);
    return { handled: 'reply:manage' };
  }
  if (text === '⚔️ حمله') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
      return { handled: 'reply:attack:no_nation' };
    }
    await sendAttackIntro(ctx, message.chat.id, nation.id);
    return { handled: 'reply:attack' };
  }
  if (text === '💱 بازار ارز') {
    await sendCurrencyHome(ctx, message.chat.id);
    return { handled: 'reply:fx' };
  }
  if (text === '🌐 دیپلماسی') {
    await sendDiplomacyMenuFor(ctx, message.chat.id, identity.userId);
    return { handled: 'reply:diplomacy' };
  }

  if (text === '🎁 جوایز روزانه') {
    await sendPrizesCard(ctx, message.chat.id, identity.userId);
    return { handled: 'reply:prizes' };
  }
  if (text === '🛡️ دفاع') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
      return { handled: 'reply:defense:no_nation' };
    }
    const pending = await pendingStrikesCard(ctx, nation);
    if (pending) await ctx.tg.sendMessage(message.chat.id, pending.text, { inline: pending.inline });
    await renderDefenseArranger(ctx, message.chat.id, null, identity.userId, nation);
    return { handled: 'reply:defense' };
  }
  if (text === '🏦 بانک مرکزی') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
      return { handled: 'reply:bank:no_nation' };
    }
    await sendBankHome(ctx, message.chat.id, identity.userId, nation);
    return { handled: 'reply:bank' };
  }
  if (text === '🏗️ ساخت و ساز') {
    const nation = await currentNation(ctx, identity.userId);
    if (!nation) {
      await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
      return { handled: 'reply:build:no_nation' };
    }
    await sendBuildingsHome(ctx, message.chat.id, nation);
    return { handled: 'reply:build' };
  }
  if (text === '🏆 رتبه‌بندی قدرت‌های جهان' || text === '🏆 رتبه‌بندی کشورها') {
    await sendRankingsCard(ctx, message.chat.id, identity.userId, 'global');
    return { handled: 'reply:rankings' };
  }

  // the 18 category buttons of the purchase keypad (installed by tapping «🛒 خرید تجهیزات»)
  const catKey = CATEGORY_TO_KEY[text];
  if (catKey) {
    await sendShopCategoryCard(ctx, message.chat.id, identity.userId, catKey);
    return { handled: `reply:shop:${catKey}` };
  }
  if (text === CATEGORY_BACK_TEXT) {
    await ctx.tg.sendMessage(message.chat.id, await welcomeText(ctx, identity.userId), { inline: mainMenu(ctx.webAppUrl) });
    await sendMainMenu(ctx, message.chat.id);
    return { handled: 'reply:back_to_menu' };
  }

  const mapped = REPLY_TO_LABEL[text];
  if (mapped) {
    await renderPage(ctx, message.chat.id, identity.userId, mapped === 'menu' ? ('dashboard' as PlayerPage) : mapped, message.message_id);
    if (mapped === 'marketplace') {
      // direct purchase keypad — a reply keyboard can't run inline callbacks, so the tap texts route to sendShopCategoryCard
      await ctx.tg.sendMessage(message.chat.id, CATEGORY_ENTRY_TEXT, { reply: CATEGORY_KEYPAD });
    }
    return { handled: `reply:${mapped}` };
  }
  await ctx.tg.sendMessage(message.chat.id, 'دستور ناشناخته. از منوی پایین یا /menu استفاده کنید.');
  return { handled: 'unknown' };
}


const ADMIN_STEP_PROMPTS: Record<string, string> = {
  credit_nation: '💰 <b>افزایش موجودی</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  credit_amount: '💰 مبلغ افزایش موجودی را به$ وارد کنید:',
  debit_nation: '💸 <b>کاهش موجودی</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  debit_amount: '💸 مبلغ کسر از خزانه را به$ وارد کنید:',
  give_nation: '📦 <b>افزودن تجهیزات</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  give_template: '📦 شناسهٔ تجهیز را ارسال کنید:',
  give_qty: '📦 تعداد را وارد کنید:',
  take_nation: '🗑️ <b>حذف تجهیزات</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  take_template: '🗑️ شناسهٔ تجهیز را ارسال کنید:',
  take_qty: '🗑️ تعداد حذف را وارد کنید:',
  factory_qty: '🏭 تعداد واحد اضافه‌شده را وارد کنید:',
  mine_qty: '⛏️ تعداد واحد اضافه‌شده را وارد کنید:',
  disaster_nation: '🆔 شناسهٔ کشور هدف را ارسال کنید:',
  disaster_severity: '⚠️ شدت خسارت را بین ۴ تا ۷ وارد کنید:',
  reward_nation: '🎁 <b>ارسال جایزه</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  reward_amount: '🎁 مبلغ جایزه را به$ وارد کنید:',
  rename_nation: '✏️ <b>تغییر نام کشور</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  rename_name: '✏️ نام جدید کشور را ارسال کنید (۳ تا ۳۰ نویسه):',
  flag_nation: '🏳️ <b>تغییر پرچم کشور</b>\n\n🆔 شناسهٔ کشور موردنظر را ارسال کنید:',
  flag_value: '🏳️ پرچم جدید را ایموجی‌وار ارسال کنید (مثلاً 🇮🇷):',
  assign_telegram: '🏴 <b>تعیین کشور بازیکن</b>\n\n🆔 آیدی عددی تلگرام بازیکن را ارسال کنید:',
  assign_name: '🏴 نام کشور را ارسال کنید (۳ تا ۳۰ نویسه):',
  fxspread: '⚙️ گستردگی خرید/فروش (۰.۵ تا ۱۰٪) — عدد را وارد کنید:',
  news_text: '📰 <b>اخبار جهان</b>\n\nمتن خبر را بنویسید؛ پس از تأیید در کانال رسمی بازی منتشر می‌شود:',
  broadcast_text: '📢 <b>پیام همگانی</b>\n\nمتن پیام همگانی را بنویسید؛ برای همهٔ کشورها و کانال رسمی ارسال می‌شود:',
};

async function handleFxFlowMessage(
  ctx: BotCtx,
  userId: number,
  chatId: number,
  flow: { state: string; data: string | null },
  text: string,
): Promise<{ handled: string }> {
  const data = safeJson(flow.data);
  if (data.step !== 'qty') {
    await clearFlow(ctx.db, userId);
    return { handled: 'fx:reset' };
  }
  const qty = Math.floor(Number(String(text).replace(/[٬,\s]/g, '')));
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000_000) {
    await ctx.tg.sendMessage(chatId, '⚠️ تعداد معتبر وارد کنید (عدد صحیح بزرگ‌تر از صفر).');
    return { handled: 'fx:qty:bad' };
  }
  const currency = String(data.currency ?? 'usd');
  const side: 'buy' | 'sell' = data.side === 'sell' ? 'sell' : 'buy';
  const rate = await getCurrencyRate(ctx.db, currency);
  if (!rate) {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'این ارز در بازار موجود نیست.');
    return { handled: 'fx:bad_currency' };
  }
  const unit = side === 'buy' ? rate.buy_rate : rate.sell_rate;
  const total = Math.round(qty * unit);
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.');
    return { handled: 'fx:no_nation' };
  }
  const token = randomToken(16);
  await ctx.db.run(
    sql`UPDATE bot_flow_states SET state = 'fxflow', nation_id = ${nation.id}, data = ${JSON.stringify({ step: 'confirm', side, currency, qty, confirmToken: token })}, updated_at = ${nowSeconds()}, expires_at = ${nowSeconds() + 3600} WHERE user_id = ${userId} AND state = 'fxflow'`,
  );
  await ctx.tg.sendMessage(
    chatId,
    [
      `${side === 'buy' ? '🛒 خرید' : '💸 فروش'} ${rate.emoji} <b>${escapeHtml(rate.name_fa)}</b>`,
      '',
      statLine('تعداد', formatNumber(qty)),
      statLine('نرخ هر واحد', coins(unit)),
      statLine('مبلغ کل', coins(total)),
      ...(nation ? [statLine('موجودی خزانه', coins(nation.treasury))] : []),
      '',
      'قیمت نهایی بر اساس نرخ زمان تأیید محاسبه می‌شود. تأیید می‌کنید؟',
    ].join('\n'),
    { inline: fxConfirmRows(token) },
  );
  return { handled: 'fx:confirm' };
}

async function handleWDeclFlowMessage(
  ctx: BotCtx,
  userId: number,
  chatId: number,
  flow: { state: string; data: string | null },
  text: string,
): Promise<{ handled: string }> {
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await clearFlow(ctx.db, userId);
    return { handled: 'wdecl:no_nation' };
  }
  const data = safeJson(flow.data);
  if (data.step !== 'description') {
    await clearFlow(ctx.db, userId);
    return { handled: 'wdecl:reset' };
  }
  const description = text.trim().slice(0, 500);
  if (description.length < 3) {
    await ctx.tg.sendMessage(chatId, 'شرح اعلام جنگ خیلی کوتاه است (حداقل ۳ نویسه):');
    return { handled: 'wdecl:retry' };
  }
  const target = await ctx.db.first<{ name: string; flag: string }>(sql`SELECT name, flag FROM nations WHERE id = ${Number(data.targetId)}`);
  await ctx.db.run(
    sql`UPDATE bot_flow_states SET state = 'wdeclflow', data = ${JSON.stringify({ step: 'confirm', targetId: Number(data.targetId), description })}, updated_at = ${nowSeconds()}, expires_at = ${nowSeconds() + 3600} WHERE user_id = ${userId}`,
  );
  await ctx.tg.sendMessage(
    chatId,
    [
      '⚔️ <b>پیش‌نمایش اعلام جنگ (گام ۳/۳ — تأیید نهایی)</b>',
      '',
      `${nation.flag} ${escapeHtml(nation.name)} به ${target?.flag ?? ''} <b>${escapeHtml(target?.name ?? '?')}</b>`,
      '',
      '📰 شرح:',
      escapeHtml(description),
      '',
      'تأیید می‌کنید؟ پس از تأیید، خبر در کانال رسمی منتشر می‌شود.',
    ].join('\n'),
    { inline: yesNoRows('wdeclc') },
  );
  return { handled: 'wdecl:preview' };
}

/* ------------------------------ 🏦 پرداخت جزئی وام ------------------------------ */

async function handlePartialLoanAmount(ctx: BotCtx, userId: number, chatId: number, text: string, flowData: string | null): Promise<{ handled: string }> {
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.');
    return { handled: 'bank:partial:no_nation' };
  }
  const amount = parsePercentInput(text);
  const state = await bankState(ctx.db, nation, ctx.settings);
  const remaining = state.activeLoan?.repayAmount ?? 0;
  const expectedLoanId = Number(safeJson(flowData).loanId ?? 0);
  if (!state.activeLoan || state.activeLoan.id !== expectedLoanId) {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'وام عوض شده است؛ پرداخت را دوباره بررسی کنید.');
    return { handled: 'bank:partial:loan_changed' };
  }
  if (amount === null || amount <= 0 || amount > remaining || amount > nation.treasury) {
    await ctx.tg.sendMessage(chatId, `مبلغ صحیحی بین ۱ و ماندهٔ بدهی (${fmt(remaining)}$) وارد کنید؛ موجودی خزانه هم باید کافی باشد.`, {
      inline: [[{ text: '❌ انصراف', callback_data: 'bank:loan' }]],
    });
    return { handled: 'bank:partial:invalid' };
  }
  const now = nowSeconds();
  const token = randomToken(16);
  const updated = await ctx.db.run(
    sql`UPDATE bot_flow_states SET state = 'bank:partial:confirm', nation_id = ${nation.id}, data = ${JSON.stringify({ amount, loanId: expectedLoanId, confirmToken: token })},
         updated_at = ${now}, expires_at = ${now + 3600}
       WHERE user_id = ${userId} AND state = 'bank:partial:amount' AND data = ${flowData}
         AND (expires_at IS NULL OR expires_at > ${now})`,
  );
  if (!updated.meta.changes) {
    await ctx.tg.sendMessage(chatId, 'پرداخت تغییر کرده است؛ دوباره تلاش کنید.');
    return { handled: 'bank:partial:stale' };
  }
  await ctx.tg.sendMessage(chatId, [
    '🏦 <b>تأیید پرداخت بدهی</b>', '',
    `مبلغ پرداخت: <b>${fmt(amount)}$</b>`,
    `مانده بعد از پرداخت: <b>${fmt(remaining - amount)}$</b>`, '',
    'آیا پرداخت را تأیید می‌کنید؟',
  ].join('\n'), { inline: [
    [{ text: '✅ تأیید پرداخت', callback_data: `bank:partial:confirm:${token}` }],
    [{ text: '❌ انصراف', callback_data: `bank:partial:cancel:${token}` }],
  ] });
  return { handled: 'bank:partial:preview' };
}

/* ------------------------------ 📉 مدیریت درصد خسارت (ادمین) ------------------------------ */

function damagePercentLabelFa(n: number): string {
  return `${Math.max(0, Math.min(100, Math.floor(Number(n) || 0))).toLocaleString('fa-IR')}٪`;
}

function damageConfirmText(flag: string, name: string, current: number, action: DamageAction, value: number): string {
  const next =
    action === 'reset' ? 0
    : action === 'inc' ? Math.min(100, current + value)
    : action === 'dec' ? Math.max(0, current - value)
    : Math.max(0, Math.min(100, value));
  return [
    '📉 <b>تأیید تغییرات</b>',
    '',
    `کشور: ${escapeHtml(flag)} <b>${escapeHtml(name)}</b>`,
    `خسارت فعلی: <b>${damagePercentLabelFa(current)}</b>`,
    `خسارت پس از اعمال: <b>${damagePercentLabelFa(next)}</b>`,
    `وضعیت کشور پس از اعمال: <b>${nationConditionFa(next)}</b>`,
    '',
    'تأیید می‌کنید؟',
  ].join('\n');
}

function damageConfirmRows(nationId: number, token: string): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [{ text: 'تأیید تغییرات', callback_data: `adm:damage:apply:${token}` }],
    [{ text: '❌ انصراف', callback_data: `adm:damage:cancel:${token}:${nationId}` }],
  ];
}

async function saveAdmDamageFlow(db: BotCtx['db'], userId: number, data: Record<string, unknown>, nationId: number | null = null): Promise<void> {
  const now = nowSeconds();
  await db.run(
    sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
         VALUES (${userId}, 'admdamage', ${nationId}, ${JSON.stringify(data)}, ${now}, ${now + 3600})
         ON CONFLICT (user_id) DO UPDATE SET state = excluded.state, nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
}

async function readAdmDamageFlow(db: BotCtx['db'], userId: number): Promise<{ step?: string; nationId?: number; action?: DamageAction; value?: number } | null> {
  const row = await db.first<{ state: string; data: string | null }>(sql`SELECT state, data FROM bot_flow_states WHERE user_id = ${userId} AND (expires_at IS NULL OR expires_at > ${nowSeconds()})`);
  if (row?.state !== 'admdamage') return null;
  try {
    return JSON.parse(row.data ?? '{}') as { step?: string; nationId?: number; action?: DamageAction; value?: number };
  } catch {
    return null;
  }
}

/** یک تأیید فقط یک بار قابل مصرف است (حتی با دو کلیک هم‌زمان). */
async function takeAdmDamageConfirmation(db: BotCtx['db'], userId: number, token: string): Promise<Awaited<ReturnType<typeof readAdmDamageFlow>>> {
  if (!/^[a-z0-9]{16}$/.test(token)) return null;
  const row = await db.first<{ data: string }>(
    sql`DELETE FROM bot_flow_states
         WHERE user_id = ${userId} AND state = 'admdamage'
           AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
           AND json_valid(data) AND json_extract(data, '$.step') = 'confirm'
           AND json_extract(data, '$.confirmToken') = ${token}
         RETURNING data`,
  );
  if (!row) return null;
  try { return JSON.parse(row.data); } catch { return null; }
}

async function cancelAdmDamageFlow(db: BotCtx['db'], userId: number): Promise<void> {
  await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND state = 'admdamage'`);
}

/** عدد فارسی/انگلیسی + درصد را به عدد صحیح تبدیل می‌کند (ورودی مدیر) */
function parsePercentInput(raw: string): number | null {
  const latin = String(raw ?? '')
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[٪%٬,\s]/g, '');
  if (!/^-?\d+$/.test(latin)) return null;
  const n = Number(latin);
  return Number.isSafeInteger(n) ? n : null;
}

async function handleAdmDamageMessage(
  ctx: BotCtx,
  userId: number,
  role: string,
  telegramId: number,
  chatId: number,
  text: string,
): Promise<{ handled: string }> {
  // همان قید پنل مدیریت: فقط مدیر اصلی ربات
  if (!isAdmin(role) || !(await isPrimaryAdmin(ctx, ctx.db, telegramId))) {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'این بخش فقط برای مدیر ربات است.');
    return { handled: 'admdamage:forbidden' };
  }
  const flow = await readAdmDamageFlow(ctx.db, userId);
  if (!flow) {
    await clearFlow(ctx.db, userId);
    return { handled: 'admdamage:bad_flow' };
  }
  const nation = flow.nationId ? await nationDamageRow(ctx.db, Number(flow.nationId)) : null;
  if (!nation) {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'این کشور دیگر در بازی نیست.');
    return { handled: 'admdamage:nation_missing' };
  }
  if (flow.step === 'await_value') {
    const action = flow.action as DamageAction;
    const n = parsePercentInput(text);
    if (n === null || (action !== 'set' && n < 0)) {
      await ctx.tg.sendMessage(chatId, action === 'set' ? 'یک عدد صحیح وارد کنید؛ نتیجه به بازهٔ ۰ تا ۱۰۰ محدود می‌شود:' : 'یک عدد صحیح نامنفی وارد کنید؛ نتیجه به بازهٔ ۰ تا ۱۰۰ محدود می‌شود:', { inline: [[{ text: '❌ انصراف', callback_data: `adm:damage:view:${nation.id}` }]] });
      return { handled: 'admdamage:bad_number' };
    }
    const token = randomToken(16);
    await saveAdmDamageFlow(ctx.db, userId, { step: 'confirm', nationId: nation.id, action, value: n, confirmToken: token }, nation.id);
    await ctx.tg.sendMessage(chatId, damageConfirmText(nation.flag, nation.name, nation.damage_percent, action, n), { inline: damageConfirmRows(nation.id, token) });
    return { handled: 'admdamage:confirm' };
  }
  await clearFlow(ctx.db, userId);
  await ctx.tg.sendMessage(chatId, 'جریان نامشخص بود؛ دوباره تلاش کنید.');
  return { handled: 'admdamage:unknown_step' };
}

async function handleAdminFlowMessage(
  ctx: BotCtx,
  userId: number,
  role: string,
  telegramId: number,
  chatId: number,
  flowRow: { state: string; data: string | null },
  text: string,
): Promise<{ handled: string }> {
  if (!isAdmin(role) || !(await isPrimaryAdmin(ctx, ctx.db, telegramId))) {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, 'این بخش فقط برای مدیر اصلی ربات است.');
    return { handled: 'adm:forbidden' };
  }
  const flow = decodeFlow(flowRow.data);
  if (!flow) {
    await clearFlow(ctx.db, userId);
    return { handled: 'adm:bad_flow' };
  }
  const outcome = await handleAdminFlowText(ctx, userId, chatId, flow, text);
  if (outcome.state === 'continue') {
    await ctx.db.run(
      sql`UPDATE bot_flow_states SET data = ${encodeFlow(outcome.data)}, updated_at = ${nowSeconds()}, expires_at = ${nowSeconds() + 3600} WHERE user_id = ${userId}`,
    );
    await ctx.tg.sendMessage(chatId, ADMIN_STEP_PROMPTS[outcome.data.step] ?? 'مرحلهٔ بعدی را تکمیل کنید:');
    return { handled: `adm:${outcome.data.step}` };
  }
  if (outcome.state === 'confirm') {
    const token = randomToken(16);
    const now = nowSeconds();
    const updated = await ctx.db.run(
      sql`UPDATE bot_flow_states SET state = 'admconfirm', data = ${JSON.stringify({ ...outcome.data, confirmToken: token })}, updated_at = ${now}, expires_at = ${now + 3600}
           WHERE user_id = ${userId} AND state = 'admflow' AND data = ${flowRow.data}
             AND (expires_at IS NULL OR expires_at > ${now})`,
    );
    if (!updated.meta.changes) {
      await ctx.tg.sendMessage(chatId, 'پیش‌نویس تغییر کرده است؛ دوباره تلاش کنید.');
      return { handled: 'adm:stale' };
    }
    await ctx.tg.sendMessage(chatId, adminConfirmSummary(outcome.summary), { inline: ADMIN_CONFIRM_ROWS(token) });
    return { handled: 'adm:confirm' };
  }
  if (outcome.state === 'done') {
    await clearFlow(ctx.db, userId);
    await ctx.tg.sendMessage(chatId, outcome.message);
    return { handled: 'adm:done' };
  }
  await ctx.tg.sendMessage(chatId, `⚠️ ${outcome.message}`);
  return { handled: 'adm:error' };
}

async function handleCommand(ctx: BotCtx, message: TgMessage, updateId: number): Promise<{ handled: string }> {
  const from = message.from;
  if (!from?.id) return { handled: 'no_user' };
  const parts = (message.text ?? '').trim().split(/\s+/);
  const cmd = (parts[0] ?? '/start').toLowerCase().split('@')[0]!;
  const identity = await upsertTelegramUser(
    ctx.db,
    { telegramId: from.id, username: from.username ?? null, firstName: from.first_name ?? null, lastName: from.last_name ?? null, languageCode: from.language_code ?? null },
    ctx.env,
  );
  if (await botMaintenanceEnabled(ctx.db) && !isAdmin(identity.role)) {
    await ctx.tg.sendMessage(message.chat.id, '🔴 ربات موقتاً غیرفعال است! مدیریت بازی در حال انجام تغییرات و به‌روزرسانی است. ⏳ لطفاً بعداً دوباره تلاش کنید.');
    return { handled: 'maintenance_blocked' };
  }

  if (!isAdmin(identity.role) && await needsNationReset(ctx.db, identity.userId)) {
    if (await clearNeedsNationResetIfOwnsNation(ctx.db, identity.userId)) {
      // پرچم کهنه بود (کشور دوباره انتخاب شده) → مسیر عادی باز است
    } else if (!['/start', '/menu', '/id', '/myid', '/help'].includes(cmd)) {
      await ctx.tg.sendMessage(message.chat.id, NEEDS_NATION_RESET_TEXT, { inline: [[{ text: '🏳️ انتخاب کشور / گروهک', callback_data: 'new' }]] });
      return { handled: 'needs_nation_reset' };
    }
  }

  const nations = await ctx.db.all<{ id: number }>(sql`SELECT id FROM nations WHERE owner_user_id = ${identity.userId} AND status <> 'dissolved'`);

  switch (cmd) {
    case '/start': {
      const startParam = parts[1] ?? '';
      if (startParam.startsWith('admin')) {
        if (await isPrimaryAdmin(ctx, ctx.db, from.id)) {
          await sendAdminPanel(ctx, message.chat.id, { primary: true });
        } else {
          await ctx.tg.sendMessage(message.chat.id, 'این بخش فقط برای مدیر اصلی ربات است.');
        }
        return { handled: 'start:admin' };
      }
      if (nations.length === 0) { await sendTierPicker(ctx, message.chat.id); return { handled: 'start:tier' }; }
      await ctx.tg.sendMessage(message.chat.id, await welcomeText(ctx, identity.userId), { inline: mainMenu(ctx.webAppUrl) });
      return { handled: 'start' };
    }
    case '/id':
    case '/myid': {
      // the one thing every admin setup needs: your own numeric Telegram id, from a trusted source
      const listed = parseAdminIds(ctx.env).has(from.id);
      const roleFa = identity.role === 'super_admin' ? 'سوپر ادمین' : identity.role === 'admin' ? 'مدیر' : 'بازیکن';
      await ctx.tg.sendMessage(
        message.chat.id,
        [
          `🪪 <b>آی‌دی تلگرام شما:</b> <code>${from.id}</code>`,
          '',
          `نقش در بازی: <b>${roleFa}</b>`,
          `نام کاربری: ${from.username ? `@${escapeHtml(from.username)}` : '—'}`,
          `کشورهای فعال: <b>${nations.length}</b>`,
          `در ADMIN_TELEGRAM_IDS: <b>${listed ? 'هستید ✅' : 'نیستید ✖️'}</b>`,
          '',
          listed
            ? 'برای باز کردن پنل: /start admin'
            : 'برای مدیر شدن: این عدد را به ADMIN_TELEGRAM_IDS اضافه کنید (wrangler secret put) و بعد یک /start بفرستید تا نقش‌تان ارتقا پیدا کند.',
        ].join('\n'),
        { inline: backButton('🏠 منوی اصلی') },
      );
      return { handled: 'id' };
    }
    case '/help':
      await ctx.tg.sendMessage(message.chat.id, helpText(), { inline: backButton('🏠 منوی اصلی') });
      return { handled: 'help' };
    case '/menu':
      if (nations.length === 0) { await sendTierPicker(ctx, message.chat.id); return { handled: 'menu:tier' }; }
      await ctx.tg.sendMessage(message.chat.id, await welcomeText(ctx, identity.userId), { inline: mainMenu(ctx.webAppUrl) });
      await sendMainMenu(ctx, message.chat.id);
      return { handled: 'menu' };
    case '/economy':
      return renderPage(ctx, message.chat.id, identity.userId, 'economy', message.message_id);
    case '/assets':
    case '/military':
      return renderPage(ctx, message.chat.id, identity.userId, 'military', message.message_id);
    case '/shop':
      return renderPage(ctx, message.chat.id, identity.userId, 'marketplace', message.message_id);
    case '/war':
      return renderPage(ctx, message.chat.id, identity.userId, 'war', message.message_id);
    case '/diplomacy':
      return renderPage(ctx, message.chat.id, identity.userId, 'diplomacy', message.message_id);
    case '/statement':
    case '/statements':
      return renderPage(ctx, message.chat.id, identity.userId, 'statements', message.message_id);
    case '/rank':
    case '/rankings':
      return renderPage(ctx, message.chat.id, identity.userId, 'rankings', message.message_id);
    case '/country':
      return renderPage(ctx, message.chat.id, identity.userId, 'country', message.message_id);
    case '/defense':
      return renderPage(ctx, message.chat.id, identity.userId, 'defense', message.message_id);
    case '/build': {
      const nation = await currentNation(ctx, identity.userId);
      if (!nation) {
        await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
        return { handled: 'reply:build:no_nation' };
      }
      await sendBuildingsHome(ctx, message.chat.id, nation);
      return { handled: 'reply:build' };
    }
    case '/ranking':
      return renderPage(ctx, message.chat.id, identity.userId, 'rankings', message.message_id);
    case '/bank': {
      const nation = await currentNation(ctx, identity.userId);
      if (!nation) {
        await ctx.tg.sendMessage(message.chat.id, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
        return { handled: 'bank:no_nation' };
      }
      await sendBankHome(ctx, message.chat.id, identity.userId, nation);
      return { handled: 'reply:bank' };
    }
    case '/settings':
      return renderPage(ctx, message.chat.id, identity.userId, 'settings', message.message_id);
    default:
      await ctx.tg.sendMessage(message.chat.id, 'دستور ناشناخته.\n\n' + helpText(), { inline: backButton('🏠 منوی اصلی') });
      return { handled: 'unknown_command' };
  }
  void updateId;
}

export function helpText(): string {
  return [
    'ℹ️ <b>دستورات ربات World War</b>',
    '',
    '/start — شروع بازی یا منوی اصلی',
    '/id — آی‌دی تلگرام و نقش شما',
    '/menu — منوی اصلی',
    '/country — مدیریت کشور',
    '/economy — دارایی و اقتصاد',
    '/military — دارایی‌های نظامی',
    '/shop — فروشگاه تجهیزات',
    '/war — جنگ‌ها و حملات',
    '/defense — وضعیت دفاعی',
    '/bank — بانک مرکزی (دریافت درآمد و وام)',
    '/build — وزارت ساخت‌وساز',
    '/ranking — رتبه‌بندی کشورها',
    '/diplomacy — دیپلماسی و اتحاد',
    '/statement — صدور بیانیه رسمی',
    '/rankings — رتبه‌بندی جهانی',
    '/settings — تنظیمات',
    '',
    'همه عملیات مالی و نظامی در سرور انجام می‌شود و هیچ مبلغی در کلاینت محاسبه نمی‌شود.',
  ].join('\n');
}

async function welcomeText(ctx: BotCtx, userId: number): Promise<string> {
  const nation = await currentNation(ctx, userId);
  if (!nation) return ctx.settings.branding.welcomeText;
  const view = await buildNationView(ctx.db, nation, ctx.settings, { env: ctx.env });
  const rel = await relationCounts(ctx.db, nation.id);
  return [
    `${ctx.settings.branding.welcomeTitle}`,
    ``,
    `${nation.flag} ${statLine('کشور', nation.name)}`,
    statLine('رئیس کشور', nation.leader_name),
    ``,
    statLine('خزانه', coins(view.economy.treasury)),
    statLine('درآمد هر دوره', coins(view.economy.netIncome)),
    statLine('قدرت نظامی', fmt(view.military.militaryPower)),
    statLine('رتبه جهانی', `#${view.nation.worldRank}`),
    statLine('متحدان', String(rel.allies)),
    statLine('دشمنان', String(rel.enemies)),
    statLine('وضعیت کشور', statusLabel(nation.status)),
    ``,
    `💰 درآمد آماده دریافت: ${fmt(view.economy.pendingIncome ?? 0)}$ — از «🏦 بانک مرکزی»`,
  ].join('\n');
}

function statusLabel(status: string): string {
  return (
    { active: 'فعال', frozen: 'منجمد', banned: 'مسدود', at_war: 'در حال جنگ', dissolved: 'منحل‌شده' } as Record<string, string>
  )[status] ?? status;
}

/* ------------------------------ flow utilities ----------------------------- */

function safeJson(v: unknown): Record<string, unknown> {
  try {
    return v ? (JSON.parse(String(v)) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function clearFlow(db: Db, userId: number) {
  await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId}`);
}

async function currentNation(ctx: BotCtx, userId: number): Promise<NationRow | null> {
  return loadNationOwnedBy(ctx.db, userId);
}

/* --------------------------------- router -------------------------------- */

async function handleCallback(ctx: BotCtx, cb: TgCallbackQuery, updateId: number): Promise<{ handled: string }> {
  const data = cb.data ?? '';
  const from = cb.from;
  const chatId = cb.message?.chat.id ?? from.id;
  const messageId = cb.message?.message_id ?? 0;
  if (!from?.id) return { handled: 'no_user' };

  const identity = await upsertTelegramUser(ctx.db, { telegramId: from.id, username: from.username ?? null, firstName: from.first_name ?? null, languageCode: from.language_code ?? null }, ctx.env);
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  if (await botMaintenanceEnabled(ctx.db) && !isAdmin(identity.role)) {
    await ctx.tg.answerCallbackQuery(cb.id, '🔴 ربات موقتاً غیرفعال است! مدیریت بازی در حال انجام تغییرات و به‌روزرسانی است. ⏳ لطفاً بعداً دوباره تلاش کنید.', true);
    return { handled: 'maintenance_blocked' };
  }

  const [head, ...rest] = data.split(':');

  // «حذف کامل کشور» → مدیر قبلی تا انتخاب کشور/گروهک جدید به بازی دسترسی ندارد (فقط همین بازیکن)
  if (!isAdmin(identity.role) && await needsNationReset(ctx.db, identity.userId)) {
    if (await clearNeedsNationResetIfOwnsNation(ctx.db, identity.userId)) {
      // پرچم کهنه بود (کشور دوباره انتخاب شده) → مسیر عادی باز است
    } else {
      const allowedHeads = new Set(['new', 'tier', 'pick', 'vipbuy', 'claim', 'noop']);
      if (!allowedHeads.has(head ?? '')) {
        await answer(NEEDS_NATION_RESET_TEXT, true);
        return { handled: 'needs_nation_reset' };
      }
    }
  }

  try {
    switch (head) {
      case 'noop':
        await answer();
        return { handled: 'noop' };
      case 'm':
        if (rest[0] === 'more') {
          await ctx.tg.editMessageText(chatId, messageId, '🧭 <b>سایر بخش‌ها</b>\n\nهر ۱۲ بخش بازی، همان‌طور که در مینی‌اپ هم در دسترس‌اند:', moreMenu(ctx.webAppUrl));
          await answer();
          return { handled: 'menu:more' };
        }
        await ctx.tg.editMessageText(chatId, messageId, await welcomeText(ctx, identity.userId), mainMenu(ctx.webAppUrl));
        // coming back from the category keypad → put the regular player keypad back
        await ctx.tg.sendMessage(chatId, '⌨️ صفحه‌کلید بازیکن بازگردانده شد.', { reply: REPLY_MENU });
        await answer();
        return { handled: 'menu' };
      case 'h':
        await ctx.tg.editMessageText(chatId, messageId, helpText(), backButton('🏠 منوی اصلی'));
        await answer();
        return { handled: 'help' };
      case 'flow':
        await clearFlow(ctx.db, identity.userId);
        await ctx.tg.editMessageText(chatId, messageId, '❌ عملیات لغو شد.', mainMenu(ctx.webAppUrl));
        await answer();
        return { handled: 'flow_cancel' };
      case 'new': {
        await sendTierPicker(ctx, chatId, { editMessageId: messageId });
        await answer();
        return { handled: 'tier_picker' };
      }
      case 'tier': {
        const tier = String(rest[0] ?? '') as 'vip' | 'medium' | 'regular' | 'group';
        if (!['vip', 'medium', 'regular', 'group'].includes(tier)) {
          await answer('دستهٔ نامعتبر است.', true);
          return { handled: 'tier:invalid' };
        }
        await sendTierList(ctx, chatId, tier, { editMessageId: messageId });
        await answer();
        return { handled: `tier:${tier}` };
      }
      case 'pick': {
        await sendPickInfo(ctx, chatId, String(rest[0] ?? ''), { editMessageId: messageId });
        await answer();
        return { handled: 'pick' };
      }
      case 'vipbuy': {
        await sendVipPurchase(ctx, chatId, String(rest[0] ?? ''), { editMessageId: messageId });
        await answer();
        return { handled: 'vipbuy' };
      }
      case 'claim': {
        const existing = await currentNation(ctx, identity.userId);
        if (existing) {
          await clearNeedsNationReset(ctx.db, identity.userId);
          await answer('شما قبلاً کشور/گروهک دارید.', true);
          return { handled: 'claim:already_owned' };
        }
        await claimAndReply(
          ctx,
          chatId,
          { userId: identity.userId, telegramId: from.id, firstName: from.first_name ?? null },
          String(rest[0] ?? ''),
          { editMessageId: messageId },
        );
        await answer();
        return { handled: 'claim' };
      }
      case 'nav': {
        const page = rest[0] as PlayerPage;
        if (page === 'country') {
          await sendManageMenu(ctx, chatId, { editMessageId: messageId });
          await answer();
          return { handled: 'nav:manage' };
        }
        if (page === 'war') {
          const nation = await currentNation(ctx, identity.userId);
          if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
          await sendAttackTypeMenu(ctx, chatId, { editMessageId: messageId, features: ctx.settings.features });
          await answer();
          return { handled: 'nav:war' };
        }
        await renderPageCallback(ctx, chatId, messageId, identity.userId, page);
        await answer();
        return { handled: `nav:${page}` };
      }
      case 'cat':
        await renderShopCategory(ctx, chatId, messageId, identity.userId, rest[0]!, Number(rest[1] ?? 0));
        await answer();
        return { handled: `cat:${rest[0]}` };
      case 'item':
        await renderShopItem(ctx, chatId, messageId, identity.userId, Number(rest[0]), Number(rest[1] ?? 0));
        await answer();
        return { handled: 'item' };
      case 'buy':
        await confirmPurchaseAsk(ctx, chatId, messageId, identity.userId, Number(rest[0]), Number(rest[1]));
        await answer();
        return { handled: 'buy' };
      case 'shopcancel': {
        const token = String(rest[0] ?? '');
        if (!/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('پیش‌نمایش نامعتبر است.');
        await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id=${identity.userId} AND state='shop:confirm'
          AND json_valid(data) AND json_extract(data,'$.token')=${token}`);
        await ctx.tg.editMessageText(chatId, messageId, '❌ سفارش لغو شد.', backButton());
        await answer('سفارش لغو شد.');
        return { handled: 'shop:cancel' };
      }
      case 'bought': {
        const token = String(rest[0] ?? '');
        if (!/^[a-z0-9]{16}$/.test(token) || rest.length !== 1) throw ApiError.conflict('این دکمه قدیمی است؛ سفارش تازه باز کنید.');
        const flow = await ctx.db.first<{ nation_id:number; data:string }>(sql`SELECT nation_id,data FROM bot_flow_states
          WHERE user_id=${identity.userId} AND state='shop:confirm' AND (expires_at IS NULL OR expires_at>${nowSeconds()})
            AND json_valid(data) AND json_extract(data,'$.token')=${token}`);
        if (!flow) {
          const old = await ctx.db.first(sql`SELECT id FROM transactions WHERE created_by_user_id=${identity.userId}
            AND idempotency_key='buy:' || nation_id || ':tgshop:' || ${token}`);
          if (old) { await answer('این خرید قبلاً ثبت شده و دوباره کسر نشد.'); return {handled:'purchase:replay'}; }
          throw ApiError.conflict('پیش‌نمایش منقضی شده یا متعلق به شما نیست؛ سفارش تازه باز کنید.');
        }
        const draft = safeJson(flow.data);
        const nation = await loadNationOwnedBy(ctx.db, identity.userId, Number(flow.nation_id));
        if (!nation || nation.id !== Number(flow.nation_id)) {
          console.error('[shop.purchase] preview_owner_changed', { nationId:Number(flow.nation_id), userId:identity.userId });
          throw ApiError.forbidden('مالک کشورِ این سفارش تغییر کرده است.');
        }
        const result = await purchase(
          ctx.db, nation,
          { templateId:Number(draft.templateId), quantity:Number(draft.quantity), idempotencyKey:`tgshop:${token}`,
            confirmation:{ token, unitPrice:Number(draft.unitPrice) } },
          ctx.settings, { userId:identity.userId, telegramId:from.id }, ctx.env.BOT_TOKEN,
        );
        await ctx.tg.editMessageText(chatId,messageId,[
          `🛒 <b>خرید انجام شد</b>${result.duplicate ? ' (تکراری — اعمال نشد)' : ''}`,
          `${result.quantity.toLocaleString('en-US')} عدد ${escapeHtml(result.nameFa)}`,
          statLine('قیمت واحد',coins(result.unitPrice)), statLine('مبلغ کل',coins(result.totalCost)),
          statLine('موجودی جدید',formatNumber(result.newQuantity)), statLine('خزانه',coins(result.treasuryAfter)),
        ].join('\n'),backButton());
        await answer();
        return { handled:'purchase' };
      }
      case 'war': {
        if (rest[0] === 'list') {
          await renderWarList(ctx, chatId, messageId, identity.userId);
          await answer();
          return { handled: 'war:list' };
        }
        if (rest[0] === 'targets') {
          const nation = await currentNation(ctx, identity.userId);
          if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
          await sendAttackTypeMenu(ctx, chatId, { editMessageId: messageId, features: ctx.settings.features });
          await answer();
          return { handled: 'war:targets' };
        }
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        if (rest[0] === 'ask') {
          await renderAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, Number(rest[1]));
          await answer();
          return { handled: 'war:ask' };
        }
        if (rest[0] === 'go') {
          const targetIdNum = Number(rest[1]);
          const draft = await loadAttackDraft(ctx.db, identity.userId);
          const planArr = draft && draft.targetNationId === targetIdNum && draft.attackType === 'air' ? draft.plan : [];
          if (planArr.length === 0) {
            await answer('ابتدا آرایش حمله را انتخاب کنید.', true);
            await renderAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, targetIdNum);
            return { handled: 'war:go:plan_required' };
          }
          if (!draft || draft.token !== rest[2]) {
            await answer('این پیش‌نمایش قدیمی است؛ آرایش را دوباره بررسی کنید.', true);
            return { handled: 'war:go:stale' };
          }
          const res = await createStrike(ctx.db, ctx.env, nation, targetIdNum, planArr, { userId: identity.userId, telegramId: from.id }, { attackType: 'air', draftToken: draft.token });
          const committed = planArr.reduce((sum, e) => sum + e.quantity, 0);
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            `🚀 حمله موشکی انجام شد!\nشناسهٔ عملیات: <b>${res.strikeId}</b>\nمهمات شلیک‌شده: <b>${committed.toLocaleString('en-US')} واحد</b>\n\n🚨 هشدار به مدافع ارسال شد؛ نتیجه پس از واکنش او (یا پایان مهلت) محاسبه و در کانال رسمی منتشر می‌شود.`,
            [[{ text: '🏠 منو', callback_data: 'm' }]],
          );
          await answer();
          return { handled: 'war:go' };
        }
        if (rest[0] === 'no') {
          await answer('درخواست لغو شد.');
          return { handled: 'war:no' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'war:unknown' };
      }
      case 'prize': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) {
          await answer('ابتدا کشور بسازید.', true);
          return { handled: 'prize:no_nation' };
        }
        if (rest[0] === 'claim') {
          const res = await claimDailyPrize(ctx.db, nation, ctx.settings, { botToken: ctx.env.BOT_TOKEN });
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            res.alreadyClaimed
              ? `✅ جایزهٔ امروز شما قبلاً دریافت شده بود: ${res.prize.emoji} ${res.prize.labelFa}\n\nفردا (به وقت UTC) برگردید!`
              : `🎉 تبریک! «${res.prize.emoji} ${res.prize.labelFa}» به دارایی شما اضافه شد.`,
            backButton(),
          );
          await answer(res.alreadyClaimed ? 'قبلاً دریافت کرده‌اید' : 'جایزه اضافه شد 🎉');
          return { handled: 'prize:claim' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'prize:unknown' };
      }
      case 'def': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) {
          await answer('ابتدا کشور بسازید.', true);
          return { handled: 'def:no_nation' };
        }
        const sub = rest[0];
        if (sub === 'toggle') {
          const key = String(rest[1] ?? '');
          if (!DEFENSE_ARRANGEMENT.some((t) => t.key === key)) {
            await answer('دسته نامعتبر است.', true);
            return { handled: 'def:bad_key' };
          }
          const saved = await loadDefensePlan(ctx.db, nation.id);
          const draft = (await loadDefenseDraft(ctx.db, identity.userId)) ?? saved ?? ALL_DEFENSE_KEYS;
          const next = draft.includes(key) ? draft.filter((k) => k !== key) : [...draft, key];
          await saveDefenseDraft(ctx.db, identity.userId, nation.id, next);
          await renderDefenseArranger(ctx, chatId, messageId, identity.userId, nation);
          await answer();
          return { handled: 'def:toggle' };
        }
        if (sub === 'apply') {
          const saved = await loadDefensePlan(ctx.db, nation.id);
          const draft = (await loadDefenseDraft(ctx.db, identity.userId)) ?? saved ?? ALL_DEFENSE_KEYS;
          const isAll = ALL_DEFENSE_KEYS.every((k) => draft.includes(k));
          await ctx.db.run(
            sql`INSERT INTO nation_settings (nation_id, defense_plan, updated_at)
                VALUES (${nation.id}, ${isAll ? null : JSON.stringify(draft)}, ${nowSeconds()})
                ON CONFLICT (nation_id) DO UPDATE SET defense_plan = excluded.defense_plan, updated_at = excluded.updated_at`,
          );
          await clearDefenseDraft(ctx.db, identity.userId);
          await renderDefenseArranger(ctx, chatId, messageId, identity.userId, nation);
          await answer('آرایش دفاعی ثبت شد ✅');
          return { handled: 'def:apply' };
        }
        if (sub === 'reset') {
          await ctx.db.run(
            sql`INSERT INTO nation_settings (nation_id, defense_plan, updated_at)
                VALUES (${nation.id}, NULL, ${nowSeconds()})
                ON CONFLICT (nation_id) DO UPDATE SET defense_plan = NULL, updated_at = excluded.updated_at`,
          );
          await clearDefenseDraft(ctx.db, identity.userId);
          await renderDefenseArranger(ctx, chatId, messageId, identity.userId, nation);
          await answer('به حالت پیش‌فرض بازگشت (همه نیروها)');
          return { handled: 'def:reset' };
        }
        if (sub === 'stats') {
          const text = await defenseStatsText(ctx, nation);
          await ctx.tg.editMessageText(chatId, messageId, text, [[{ text: '🛡️ آرایش دفاعی', callback_data: 'def:back' }, { text: '⬅️ منو', callback_data: 'm' }]]);
          await answer();
          return { handled: 'def:stats' };
        }
        if (sub === 'back') {
          await renderDefenseArranger(ctx, chatId, messageId, identity.userId, nation);
          await answer();
          return { handled: 'def:back' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'def:unknown' };
      }
      case 'bank': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) {
          await answer('ابتدا کشور بسازید.', true);
          return { handled: 'bank:no_nation' };
        }
        const sub = rest[0];
        if (sub === 'home') {
          await editBankHome(ctx, chatId, messageId, nation);
          await answer();
          return { handled: 'bank:home' };
        }
        if (sub === 'income') {
          await editBankIncome(ctx, chatId, messageId, nation);
          await answer();
          return { handled: 'bank:income' };
        }
        if (sub === 'claim_income') {
          const result = await claimIncome(ctx.db, nation, ctx.settings);
          if (result.cycles === 0) {
            await answer('درآمدی برای دریافت نیست.', true);
            await editBankIncome(ctx, chatId, messageId, nation);
            return { handled: 'bank:claim:none' };
          }
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            [
              '💴 <b>درآمد کشور</b>',
              '',
              `✅ <b>${fmt(result.total)}$</b> از درآمد دوره‌ای به خزانه واریز شد (${result.cycles} دوره).`,
              '',
              `موجودی خزانه: <b>${fmt(result.treasury)}$</b>`,
            ].join('\n'),
            [[{ text: 'بازگشت ⬅ BACK', callback_data: 'bank:home' }]],
          );
          await answer('درآمد به خزانه واریز شد ✅');
          return { handled: 'bank:claim_income' };
        }
        if (sub === 'loan') {
          await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND state IN ('bank:partial:amount', 'bank:partial:confirm')`);
          await editBankLoan(ctx, chatId, messageId, nation);
          await answer();
          return { handled: 'bank:loan' };
        }
        if (sub === 'take') {
          const principal = Number(rest[1] ?? '');
          try {
            const res = await takeLoan(ctx.db, nation, principal, nowSeconds(), { env: ctx.env });
            const dueDate = faDateLong(res.dueAt);
            await ctx.tg.editMessageText(
              chatId,
              messageId,
              [
                '🏦 <b>بانک مرکزی کشور</b>',
                '',
                `✅ وام <b>${fmt(res.principal)}$‌ای</b> به خزانه واریز شد.`,
                '',
                statLine('مبلغ بازپرداخت (سود ۱۰٪)', `${fmt(res.repayAmount)}$`),
                statLine('سررسید', dueDate),
                '',
                'تا تسویه این وام، امکان دریافت وام جدید وجود ندارد.',
                ...(res.announcementStatus === 'delivered' ? [] : [res.announcementStatus === 'pending'
                  ? 'اعلان کانال در صف ارسال است.'
                  : 'وضعیت اعلان کانال نامشخص است؛ مدیر بررسی می‌کند.']),
              ].join('\n'),
              [[{ text: 'بازگشت ⬅ BACK', callback_data: 'bank:home' }]],
            );
            await answer('وام به خزانه منتقل شد ✅');
            return { handled: 'bank:take' };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'خطایی رخ داد.';
            await answer(message, true);
            await editBankLoan(ctx, chatId, messageId, nation);
            return { handled: 'bank:take:failed' };
          }
        }
        if (sub === 'partial' && !rest[1]) {
          const state = await bankState(ctx.db, nation, ctx.settings);
          if (!state.activeLoan) { await answer('وام فعالی ندارید.', true); return { handled: 'bank:partial:no_loan' }; }
          const now = nowSeconds();
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'bank:partial:amount', ${nation.id}, ${JSON.stringify({ loanId: state.activeLoan.id })}, ${now}, ${now + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = excluded.state, nation_id = excluded.nation_id,
                   data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(chatId, messageId, `💵 <b>پرداخت بخشی از بدهی</b>\n\nماندهٔ بدهی: <b>${fmt(state.activeLoan.repayAmount)}$</b>\nمبلغی را که می‌خواهید پرداخت کنید، به دلار وارد کنید:`,
            [[{ text: '❌ انصراف', callback_data: 'bank:loan' }]]);
          await answer();
          return { handled: 'bank:partial:amount' };
        }
        if (sub === 'partial' && (rest[1] === 'confirm' || rest[1] === 'cancel')) {
          const token = rest[2] ?? '';
          if (!/^[a-z0-9]{16}$/.test(token)) {
            await answer('دکمهٔ پرداخت قدیمی است؛ دوباره شروع کنید.', true);
            return { handled: 'bank:partial:invalid_button' };
          }
          const pending = await ctx.db.first<{ nation_id: number; data: string }>(
            sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND state = 'bank:partial:confirm'
                  AND nation_id = ${nation.id} AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
                  AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${token} RETURNING nation_id, data`,
          );
          const data = safeJson(pending?.data);
          const amount = Number(data.amount ?? 0);
          const loanId = Number(data.loanId ?? 0);
          if (!pending || Number(pending.nation_id) !== nation.id || !Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(loanId) || loanId <= 0) {
            await answer('پرداختی برای تأیید وجود ندارد.', true);
            return { handled: 'bank:partial:empty' };
          }
          if (rest[1] === 'cancel') {
            await editBankLoan(ctx, chatId, messageId, nation);
            await answer('پرداخت لغو شد.');
            return { handled: 'bank:partial:cancelled' };
          }
          try {
            const result = await repayLoan(ctx.db, nation, nowSeconds(), amount, loanId);
            await ctx.tg.editMessageText(chatId, messageId, [
              '🏦 <b>پرداخت بدهی انجام شد</b>', '',
              `مبلغ پرداخت: <b>${fmt(result.repayAmount)}$</b>`,
              `ماندهٔ بدهی: <b>${fmt(result.remaining)}$</b>`,
              result.partial ? 'تا تسویهٔ کامل، وام جدید قابل دریافت نیست.' : '✅ وام به‌طور کامل تسویه شد.',
            ].join('\n'), [[{ text: '⬅️ بازگشت به وام', callback_data: 'bank:loan' }]]);
            await answer('پرداخت ثبت شد ✅');
            return { handled: 'bank:partial:paid' };
          } catch (err) {
            await answer(err instanceof Error ? err.message : 'پرداخت انجام نشد.', true);
            return { handled: 'bank:partial:failed' };
          }
        }
        if (sub === 'repay') {
          try {
            const res = await repayLoan(ctx.db, nation);
            await ctx.tg.editMessageText(
              chatId,
              messageId,
              [
                '🏦 <b>بانک مرکزی کشور</b>',
                '',
                `✅ وام شما تسویه شد. <b>${fmt(res.repayAmount)}$</b> از خزانه کسر شد.`,
                '',
                `موجودی خزانه: <b>${fmt(res.treasury)}$</b>`,
              ].join('\n'),
              [[{ text: 'بازگشت ⬅ BACK', callback_data: 'bank:home' }]],
            );
            await answer('وام تسویه شد ✅');
            return { handled: 'bank:repay' };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'خطایی رخ داد.';
            await answer(message, true);
            await editBankLoan(ctx, chatId, messageId, nation);
            return { handled: 'bank:repay:failed' };
          }
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'bank:unknown' };
      }
      case 'build': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) {
          await answer('ابتدا کشور بسازید.', true);
          return { handled: 'build:no_nation' };
        }
        const sub = rest[0];
        if (sub === 'home') {
          await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id=${identity.userId} AND state='build:confirm'`);
          await editBuildingsHome(ctx, chatId, messageId, nation);
          await answer();
          return { handled: 'build:home' };
        }
        if (sub === 'ask') {
          const b = lookupBuildDef(String(rest[1] ?? ''));
          if (!b) {
            await answer('سازه نامعتبر است.', true);
            return { handled: 'build:ask:bad' };
          }
          const now = nowSeconds();
          const state = await buildState(ctx.db, nation, now, ctx.env);
          const view = state.buildings.find((x) => x.key === b.key);
          if (!view || view.activeProjectId || view.nextAction === 'max') {
            await answer(view?.activeProjectId ? 'این سازه در حال ساخت یا ارتقاست.' : 'این سازه به حداکثر سطح رسیده است.', true);
            return {handled:'build:ask:unavailable'};
          }
          const token = randomToken(16);
          await ctx.db.run(sql`INSERT INTO bot_flow_states(user_id,state,nation_id,data,updated_at,expires_at)
            VALUES (${identity.userId},'build:confirm',${nation.id},${JSON.stringify({token,key:b.key,level:view.level,cost:view.nextCost})},${now},${now+900})
            ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,nation_id=excluded.nation_id,data=excluded.data,
              updated_at=excluded.updated_at,expires_at=excluded.expires_at`);
          const incomeLines = 'dailyIncome' in b ? [
            `درآمد روزانه${view.built ? ' فعلی' : ''}: <b>${fmt(b.dailyIncome * Math.max(1, view.level))}$</b>`,
            ...(view.built ? [`درآمد پس از تکمیل: <b>${fmt(b.dailyIncome * (view.level+1))}$</b>`] : []),
          ] : [];
          const text = [ `${b.emoji} <b>${escapeHtml(b.nameFa)}</b>`, '', escapeHtml(b.descFa), '',
            `سطح فعلی: <b>${view.level}</b> → سطح بعدی: <b>${view.level+1}</b>`,
            `هزینهٔ ${view.built ? 'ارتقا' : 'ساخت'}: <b>${fmt(view.nextCost)}$</b>`, ...incomeLines, '',
            'تغییر تنها پس از پایان پروژه فعال می‌شود. تأیید می‌کنید؟'].join('\n');
          const rows: KeyboardRow<InlineKeyboardButton>[] = [[
            {text:view.built ? '✅ تأیید ارتقا' : '✅ تأیید و ساخت',callback_data:`build:go:${b.key}:${token}`},
            {text:'❌ انصراف',callback_data:'build:home'},
          ]];
          await ctx.tg.editMessageText(chatId, messageId, text, rows);
          await answer();
          return { handled: 'build:ask' };
        }
        if (sub === 'go') {
          const key = String(rest[1] ?? '');
          try {
            const token = String(rest[2] ?? '');
            if (!/^[a-z0-9]{16}$/.test(token)) throw ApiError.conflict('این دکمه قدیمی است؛ دوباره پیش‌نمایش بگیرید.');
            const flow = await ctx.db.first<{data:string}>(sql`SELECT data FROM bot_flow_states WHERE user_id=${identity.userId}
              AND nation_id=${nation.id} AND state='build:confirm' AND (expires_at IS NULL OR expires_at>${nowSeconds()})
              AND json_valid(data) AND json_extract(data,'$.token')=${token} AND json_extract(data,'$.key')=${key}`);
            if (!flow) throw ApiError.conflict('پیش‌نمایش منقضی شده یا قبلاً استفاده شده است.');
            const draft = safeJson(flow.data);
            const res = await construct(ctx.db, nation, key, nowSeconds(), buildSpeed(ctx.env), ctx.env,
              {userId:identity.userId,token,expectedLevel:Number(draft.level),expectedCost:Number(draft.cost)});
            const doneLine = res.completed
              ? res.kind === 'build'
                ? `🏗️ <b>${escapeHtml(res.building.nameFa)}</b> ساخته شد!`
                : `⏫ <b>${escapeHtml(res.building.nameFa)}</b> به سطح ${res.level} ارتقا یافت!`
              : res.kind === 'build'
                ? `🚧 پروژهٔ ساخت <b>${escapeHtml(res.building.nameFa)}</b> آغاز شد`
                : `🚧 پروژهٔ ارتقای <b>${escapeHtml(res.building.nameFa)}</b> به سطح ${res.level} آغاز شد`;
            await ctx.tg.editMessageText(
              chatId,
              messageId,
              [
                doneLine,
                '',
                `هزینه: <b>${fmt(res.cost)}$</b>`,
                `موجودی خزانه: <b>${fmt(res.treasury)}$</b>`,
              ].join('\n'),
              [[{ text: '⬅️ بازگشت به ساخت‌وساز', callback_data: 'build:home' }]],
            );
            await answer(res.completed ? 'انجام شد 🏗️' : 'پروژه آغاز شد 🚧');
            return { handled: 'build:go' };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'خطایی رخ داد.';
            await answer(message, true);
            await editBuildingsHome(ctx, chatId, messageId, nation);
            return { handled: 'build:go:failed' };
          }
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'build:unknown' };
      }
      case 'city': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) {
          await answer('ابتدا کشور بسازید.', true);
          return { handled: 'city:no_nation' };
        }
        const sub = rest[0];
        if (sub === 'start') {
          const summary = await citySummary(ctx.db, nation.id, nowSeconds(), ctx.env);
          if (summary.used >= summary.capacity) {
            await answer(`ظرفیت شهرها تکمیل است (${summary.used} از ${summary.capacity}) — «🚄 راه‌آهن سریع‌السیر» ظرفیت را بالا می‌برد.`, true);
            return { handled: 'city:full' };
          }
          if (nation.treasury < CITY_COST) {
            await answer(`موجودی ناکافی است — هزینه ساخت شهر ${faNum(CITY_COST)}$ است.`, true);
            return { handled: 'city:poor' };
          }
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'city:name', ${nation.id}, '{}', ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'city:name', data = '{}', nation_id = excluded.nation_id, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.sendMessage(
            chatId,
            ['🏙️ <b>ساخت شهر اختصاصی</b>', '', `هزینه: <b>${faNum(CITY_COST)}$</b> · درآمد روزانه: <b>${faNum(CITY_DAILY_INCOME)}$</b> · زمان ساخت: <b>۳۰ دقیقه</b>`, '', 'نام شهر موردنظر خود را وارد کنید:'].join('\n'),
            { inline: [[{ text: '❌ انصراف', callback_data: 'city:cancel' }]] },
          );
          await answer();
          return { handled: 'city:ask_name' };
        }
        if (sub === 'list') {
          const summary = await citySummary(ctx.db, nation.id, nowSeconds(), ctx.env);
          const lines = [
            '🏙 <b>شهرهای اختصاصی شما</b>',
            '',
            `ظرفیت: <b>${summary.used} از ${summary.capacity}</b> · درآمد شهرها: <b>${fmt(summary.dailyIncome)}$</b> در روز`,
          ];
          if (summary.cities.length === 0) {
            lines.push('', 'هنوز شهری نساخته‌اید. با «🏙️ ساخت شهر اختصاصی» شروع کنید!');
          } else {
            lines.push('');
            for (const c of summary.cities) {
              lines.push(c.status === 'active'
                ? `🏙️ <b>${escapeHtml(c.name)}</b> — تکمیل‌شده ✅`
                : `🚧 <b>${escapeHtml(c.name)}</b> — در حال ساخت (${escapeHtml(c.remainingFa ?? '')} باقی‌مانده)`);
            }
          }
          const rows: KeyboardRow<InlineKeyboardButton>[] = summary.cities.map((c) => [
            { text: `✏️ تغییر نام ${c.name.length > 18 ? c.name.slice(0, 17) + '…' : c.name}`, callback_data: `city:rename:${c.id}` },
          ]);
          rows.push([{ text: '➕ ساخت شهر جدید', callback_data: 'city:start' }]);
          rows.push([{ text: '⬅️ بازگشت به ساخت‌وساز', callback_data: 'build:home' }]);
          await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), rows);
          await answer();
          return { handled: 'city:list' };
        }
        if (sub === 'rename') {
          const cityId = Number(rest[1] ?? 0);
          if (!cityId) {
            await answer('شهر نامعتبر است.', true);
            return { handled: 'city:rename:bad' };
          }
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'city:rename', ${nation.id}, ${JSON.stringify({ cityId })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'city:rename', data = excluded.data, nation_id = excluded.nation_id, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.sendMessage(chatId, 'نام جدید شهر را وارد کنید:', { inline: [[{ text: '❌ انصراف', callback_data: 'city:cancel' }]] });
          await answer();
          return { handled: 'city:rename:ask' };
        }
        if (sub === 'cancel') {
          await clearFlow(ctx.db, identity.userId);
          await ctx.tg.sendMessage(chatId, '❌ عملیات شهر لغو شد.', { inline: [[{ text: '🏗️ ساخت‌وساز', callback_data: 'build:home' }]] });
          await answer();
          return { handled: 'city:cancel' };
        }
        if (sub === 'yes') {
          const flow = await ctx.db.first<{ data: string | null }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId}`);
          const name = String(safeJson(flow?.data).name ?? '');
          if (!name) {
            await clearFlow(ctx.db, identity.userId);
            await answer('پیش‌نمایش منقضی شده — دوباره تلاش کنید.', true);
            return { handled: 'city:confirm:stale' };
          }
          try {
            const res = await createCity(ctx.db, nation, name, nowSeconds(), buildSpeed(ctx.env), ctx.env);
            await clearFlow(ctx.db, identity.userId);
            const doneLines = res.completed
              ? [
                  '🏙️ <b>شهر جدید ساخته شد!</b>',
                  '',
                  `کشور: ${nation.flag} <b>${escapeHtml(nation.name)}</b>`,
                  `نام شهر: «${escapeHtml(res.name)}»`,
                  'وضعیت: <b>تکمیل‌شده</b>',
                  `هزینه ساخت: <b>${fmt(res.cost)}$</b>`,
                  `درآمد روزانه: <b>${faNum(CITY_DAILY_INCOME)}$</b>`,
                  '',
                  `یک شهر جدید به سرزمین ${escapeHtml(nation.name)} اضافه شد!`,
                ]
              : [
                  '🚧 <b>ساخت شهر آغاز شد</b>',
                  '',
                  `نام شهر: «${escapeHtml(res.name)}»`,
                  `هزینه: <b>${fmt(res.cost)}$</b> از خزانه کسر شد.`,
                  `زمان ساخت: <b>۳۰ دقیقه</b>`,
                  'پس از تکمیل به شما و کانال Worldwar140 اطلاع داده می‌شود.',
                ];
            await ctx.tg.sendMessage(chatId, doneLines.join('\n'), {
              inline: [
                [{ text: '🏙 شهرهای من', callback_data: 'city:list' }],
                [{ text: '⬅️ بازگشت به ساخت‌وساز', callback_data: 'build:home' }],
              ],
            });
            await answer(res.completed ? 'شهر ساخته شد 🏙️' : 'ساخت شهر آغاز شد 🚧');
            return { handled: 'city:confirm' };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'خطایی رخ داد.';
            await answer(message, true);
            return { handled: 'city:confirm:failed' };
          }
        }
        if (sub === 'no') {
          await clearFlow(ctx.db, identity.userId);
          await ctx.tg.sendMessage(chatId, '❌ ساخت شهر لغو شد — هزینه‌ای کسر نشد.', { inline: [[{ text: '⬅️ بازگشت به ساخت‌وساز', callback_data: 'build:home' }]] });
          await answer();
          return { handled: 'city:cancel' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'city:unknown' };
      }
      case 'rcb': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) {
          await answer('ابتدا کشور بسازید.', true);
          return { handled: 'rcb:no_nation' };
        }
        const sub = rest[0];
        if (sub === 'home') {
          await sendReconstructionHome(ctx, chatId, nation, { editMessageId: messageId });
          await answer();
          return { handled: 'rcb:home' };
        }
        if (sub === 'ask') {
          await sendReconstructionAsk(ctx, chatId, messageId, nation, String(rest[1] ?? ''));
          await answer();
          return { handled: 'rcb:ask' };
        }
        if (sub === 'go') {
          await executeReconstructionGo(ctx, chatId, messageId, identity.userId, String(rest[1] ?? ''));
          await answer('انجام شد');
          return { handled: 'rcb:go' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'rcb:unknown' };
      }
      case 'rank': {
        const metric = (['military', 'economic', 'global', 'development'].includes(String(rest[1] ?? '')) ? String(rest[1]) : 'global') as 'military' | 'economic' | 'global' | 'development';
        if (rest[0] === 'tab') {
          const nation = (await currentNation(ctx, identity.userId)) ?? null;
          const card = await rankingsCard(ctx, nation, metric);
          await ctx.tg.editMessageText(chatId, messageId, card.text, card.inline);
          await answer();
          return { handled: `rank:tab:${metric}` };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'rank:unknown' };
      }
      case 'atk': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        const sub = rest[0];
        // ─── اگر نوع حملهٔ پیش‌نویس فعلی توسط مدیر بسته شده باشد، هیچ مرحله‌ای از مسیر عملیاتی نیست
        if (sub !== 'type') {
          const draftType = normalizeAttackType((await loadAttackDraft(ctx.db, identity.userId))?.attackType);
          if (draftType) ctx.settings = await loadSettings(ctx.db, { force: true });
          if (draftType && !isWarAttackOpen(ctx.settings.features, draftType)) {
            const def = WAR_ATTACK_FLAGS.find((f) => f.key === draftType)!;
            await answer(`🔒 حملهٔ ${def.label} توسط مدیر بسته شده است.`, true);
            await sendAttackTypeMenu(ctx, chatId, { editMessageId: messageId, features: ctx.settings.features });
            return { handled: `atk:blocked:${draftType}` };
          }
        }
        // ─── انتخاب نوع عملیات (طبق مشخصات) — قبل از هر چیز دیگر
        if (sub === 'type') {
          if (rest[1]) {
            const t = normalizeAttackType(rest[1]);
            if (!t) { await answer('نوع عملیات نامعتبر است.', true); return { handled: 'atk:type:bad' }; }
            if (await warTypeClosedGuard(ctx, chatId, messageId, answer, t)) return { handled: `atk:type:${t}:closed` };
            await sendAttackTargetGrid(ctx, chatId, nation.id, t, { editMessageId: messageId });
            await answer();
            return { handled: `atk:type:${t}` };
          }
          await sendAttackTypeMenu(ctx, chatId, { editMessageId: messageId, features: ctx.settings.features });
          await answer();
          return { handled: 'atk:type' };
        }
        if (sub === 'page') {
          if (rest[1] !== 'land') { await answer('صفحه نامعتبر است.', true); return {handled:'atk:page:bad'}; }
          if (await warTypeClosedGuard(ctx,chatId,messageId,answer,'land')) return {handled:'atk:page:closed'};
          await sendAttackTargetGrid(ctx,chatId,nation.id,'land',{editMessageId:messageId,offset:Number(rest[2] ?? 0)});
          await answer(); return {handled:'atk:page'};
        }
        if (sub === 'tgt') {
          const t = normalizeAttackType(rest[1]);
          const targetIdNum = Number(rest[2]);
          if (!t || !Number.isFinite(targetIdNum) || targetIdNum <= 0) {
            await answer('انتخاب نامعتبر است.', true);
            return { handled: 'atk:tgt:bad' };
          }
          if (await warTypeClosedGuard(ctx, chatId, messageId, answer, t)) return { handled: `atk:tgt:${t}:closed` };
          if (t === 'land') await renderTypedAttackPlanPicker(ctx,chatId,messageId,identity.userId,nation,t,targetIdNum);
          else await sendAttackTargetConfirm(ctx, chatId, messageId, t, targetIdNum);
          await answer();
          return { handled: 'atk:tgt' };
        }
        if (sub === 'confirm') {
          const t = normalizeAttackType(rest[1]);
          const targetIdNum = Number(rest[2]);
          if (!t || !Number.isFinite(targetIdNum) || targetIdNum <= 0) {
            await answer('انتخاب نامعتبر است.', true);
            return { handled: 'atk:confirm:bad' };
          }
          if (await warTypeClosedGuard(ctx, chatId, messageId, answer, t)) return { handled: `atk:confirm:${t}:closed` };
          await sendAttackDescription(ctx, chatId, messageId, t, targetIdNum);
          await answer();
          return { handled: 'atk:confirm' };
        }
        const targetId = Number(rest[1]);
        if (!Number.isFinite(targetId) || targetId <= 0) {
          await answer('هدف نامعتبر است.', true);
          return { handled: 'atk:bad_target' };
        }
        if (sub === 'back') {
          await renderAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, targetId);
          await answer();
          return { handled: 'atk:back' };
        }
        if (sub === 'cat') {
          await renderAttackPlanCategory(ctx, chatId, messageId, nation, targetId, String(rest[2] ?? ''));
          await answer();
          return { handled: 'atk:cat' };
        }
        if (sub === 'tpl') {
          await renderAttackPlanItem(ctx, chatId, messageId, identity.userId, nation, targetId, Number(rest[2]));
          await answer();
          return { handled: 'atk:tpl' };
        }
        if (sub === 'qty') {
          const templateId = Number(rest[2]);
          const qtyRaw = Number(rest[3]);
          const units = await ownedOffenseUnits(ctx.db, nation.id);
          const item = units.find((u) => u.templateId === templateId);
          if (!item) {
            await answer('این واحد در انبار شما نیست.', true);
            return { handled: 'atk:qty:not_owned' };
          }
          const qty = Math.max(1, Math.min(Math.floor(Number.isFinite(qtyRaw) ? qtyRaw : 1), item.quantity));
          const draft = await loadAttackDraft(ctx.db, identity.userId);
          const plan = draft && draft.targetNationId === targetId ? [...draft.plan] : [];
          const idx = plan.findIndex((e) => e.templateId === templateId);
          if (idx >= 0) plan[idx] = { templateId, quantity: qty }; else plan.push({ templateId, quantity: qty });
          await saveAttackDraft(ctx.db, identity.userId, nation.id, { targetNationId: targetId, attackType: draft?.attackType ?? 'air', plan });
          await renderAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, targetId);
          await answer('به آرایش اضافه شد ✅');
          return { handled: 'atk:qty' };
        }
        if (sub === 'del') {
          const templateId = Number(rest[2]);
          const draft = await loadAttackDraft(ctx.db, identity.userId);
          const plan = draft && draft.targetNationId === targetId ? draft.plan.filter((e) => e.templateId !== templateId) : [];
          await saveAttackDraft(ctx.db, identity.userId, nation.id, { targetNationId: targetId, attackType: draft?.attackType ?? 'air', plan });
          await renderAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, targetId);
          await answer('از آرایش حذف شد');
          return { handled: 'atk:del' };
        }
        if (sub === 'clear') {
          {
            const draft = await loadAttackDraft(ctx.db, identity.userId);
            await saveAttackDraft(ctx.db, identity.userId, nation.id, { targetNationId: targetId, attackType: draft?.attackType ?? 'air', plan: [] });
          }
          await renderAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, targetId);
          await answer('آرایش پاک شد');
          return { handled: 'atk:clear' };
        }
        if (sub === 'preview') {
          await renderAttackPlanPreview(ctx, chatId, messageId, identity.userId, nation, targetId);
          await answer();
          return { handled: 'atk:preview' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'atk:unknown' };
      }
      case 'atktype': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        const sub = rest[0];
        const attackType = normalizeAttackType(rest[1]);
        const targetId = Number(rest[2]);
        if (!attackType || !Number.isFinite(targetId) || targetId <= 0) {
          await answer('انتخاب نامعتبر است.', true);
          return { handled: 'atktype:bad' };
        }
        if (await warTypeClosedGuard(ctx, chatId, messageId, answer, attackType)) return { handled: `atktype:go:${attackType}:closed` };
        if (sub === 'plan' || sub === 'back') {
          await renderTypedAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, attackType, targetId);
          await answer();
          return { handled: `atktype:${sub}` };
        }
        if (sub === 'cat') {
          await renderTypedAttackPlanCategory(ctx, chatId, messageId, nation, attackType, targetId, String(rest[3] ?? ''));
          await answer();
          return { handled: 'atktype:cat' };
        }
        if (sub === 'tpl') {
          await renderTypedAttackPlanItem(ctx, chatId, messageId, identity.userId, nation, attackType, targetId, Number(rest[3]));
          await answer();
          return { handled: 'atktype:tpl' };
        }
        if (sub === 'qty') {
          const templateId = Number(rest[3]);
          const qtyRaw = Number(rest[4]);
          const units = await ownedTypedOffenseUnits(ctx.db, nation.id, attackType);
          const item = units.find((u) => u.templateId === templateId);
          if (!item) {
            await answer('این واحد در انبار شما نیست یا برای این نوع عملیات مجاز نیست.', true);
            return { handled: 'atktype:qty:not_owned' };
          }
          const qty = Math.max(1, Math.min(Math.floor(Number.isFinite(qtyRaw) ? qtyRaw : 1), item.quantity));
          const draft = await loadAttackDraft(ctx.db, identity.userId);
          const plan = draft && draft.targetNationId === targetId && draft.attackType === attackType ? [...draft.plan] : [];
          const idx = plan.findIndex((e) => e.templateId === templateId);
          if (idx >= 0) plan[idx] = { templateId, quantity: qty }; else plan.push({ templateId, quantity: qty });
          await saveAttackDraft(ctx.db, identity.userId, nation.id, { targetNationId: targetId, attackType, plan });
          await renderTypedAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, attackType, targetId);
          await answer('به آرایش اضافه شد ✅');
          return { handled: 'atktype:qty' };
        }
        if (sub === 'del') {
          const templateId = Number(rest[3]);
          const draft = await loadAttackDraft(ctx.db, identity.userId);
          const plan = draft && draft.targetNationId === targetId && draft.attackType === attackType ? draft.plan.filter((e) => e.templateId !== templateId) : [];
          await saveAttackDraft(ctx.db, identity.userId, nation.id, { targetNationId: targetId, attackType, plan });
          await renderTypedAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, attackType, targetId);
          await answer('از آرایش حذف شد');
          return { handled: 'atktype:del' };
        }
        if (sub === 'clear') {
          await saveAttackDraft(ctx.db, identity.userId, nation.id, { targetNationId: targetId, attackType, plan: [] });
          await renderTypedAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, attackType, targetId);
          await answer('آرایش پاک شد');
          return { handled: 'atktype:clear' };
        }
        if (sub === 'preview') {
          await renderTypedAttackPlanPreview(ctx, chatId, messageId, identity.userId, nation, attackType, targetId);
          await answer();
          return { handled: 'atktype:preview' };
        }
        if (sub === 'go') {
          const draft = await loadAttackDraft(ctx.db, identity.userId);
          const planArr = draft && draft.targetNationId === targetId && draft.attackType === attackType ? draft.plan : [];
          if (planArr.length === 0) {
            await answer('ابتدا آرایش حمله را انتخاب کنید.', true);
            await renderTypedAttackPlanPicker(ctx, chatId, messageId, identity.userId, nation, attackType, targetId);
            return { handled: 'atktype:go:plan_required' };
          }
          if (!draft || draft.token !== rest[3]) {
            await answer('این پیش‌نمایش قدیمی است؛ آرایش را دوباره بررسی کنید.', true);
            return { handled: 'atktype:go:stale' };
          }
          const res = await createStrike(ctx.db, ctx.env, nation, targetId, planArr, { userId: identity.userId, telegramId: from.id }, { attackType, draftToken: draft.token });
          const committed = planArr.reduce((sum, e) => sum + e.quantity, 0);
          const goLabel = attackType === 'land' ? 'زمینی' : attackType === 'naval' ? 'دریایی' : 'هوایی';
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            `🚀 حملهٔ ${goLabel} انجام شد!\nشناسهٔ عملیات: <b>${res.strikeId}</b>\nمهمات شلیک‌شده: <b>${committed.toLocaleString('en-US')} واحد</b>\n\n🚨 هشدار به مدافع ارسال شد؛ نتیجه پس از واکنش او (یا پایان مهلت) محاسبه و در کانال رسمی منتشر می‌شود.`,
            [[{ text: '🏠 منو', callback_data: 'm' }]],
          );
          await answer();
          return { handled: 'atktype:go' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'atktype:unknown' };
      }
      case 'w': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        const warId = Number(rest[0]);
        const action = rest[1] ?? 'view';
        if (action === 'view') {
          const detail = await getWarDetail(ctx.db, warId, [nation.id], false);
          await ctx.tg.editMessageText(chatId, messageId, renderWarDetail(detail), [[{ text: '🔙 بازگشت به حمله', callback_data: 'nav:war' }, { text: '🏠 منو', callback_data: 'm' }]]);
          await answer();
          return { handled: 'war:view' };
        }
        if (action === 'yes' || action === 'reject') {
          await respondToWar(ctx.db, warId, action === 'yes', nation, ctx.settings, ctx.env.BOT_TOKEN);
          await renderWarList(ctx, chatId, messageId, identity.userId);
          await answer(action === 'yes' ? 'جنگ آغاز شد ⚔️' : 'درخواست رد شد');
          return { handled: 'war:respond' };
        }
        if (action === 'round') {
          const res = await resolveRound(ctx.db, warId, ctx.settings, { force: false, env: ctx.env, nationId: nation.id });
          await renderWarList(ctx, chatId, messageId, identity.userId);
          await answer(`نوبت ${res.round} اجرا شد${res.finished ? ' — جنگ پایان یافت' : ''}`);
          return { handled: 'war:round' };
        }
        if (action === 'peace') {
          await requestPeace(ctx.db, warId, nation, ctx.settings, ctx.env.BOT_TOKEN);
          await renderWarList(ctx, chatId, messageId, identity.userId);
          await answer('درخواست صلح ارسال شد 🕊️');
          return { handled: 'war:peace' };
        }
        await answer('نامعلوم', true);
        return { handled: 'w:unknown' };
      }
      case 'd': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        if (rest[0] === 'in') {
          await renderDiplomacyInbox(ctx, chatId, messageId, nation.id);
          await answer();
          return { handled: 'd:in' };
        }
        if (rest[0] === 'rel') {
          await renderRelations(ctx, chatId, messageId, nation.id);
          await answer();
          return { handled: 'd:rel' };
        }
        if (rest[0] === 'friend') {
          const target = Number(rest[1]);
          const { sendRequestFriendly } = await import('./botActions');
          const text = await sendRequestFriendly(ctx.db, nation, target, 'friendship', ctx.settings);
          await ctx.tg.editMessageText(chatId, messageId, text, [[{ text: '📥 درخواست‌ها', callback_data: 'd:in' }, { text: '🏠 منو', callback_data: 'm' }]]);
          await answer('ارسال شد');
          return { handled: 'd:friend' };
        }
        if (rest[0] === 'acc' || rest[0] === 'rej') {
          await decideRequest(ctx.db, Number(rest[1]), nation, rest[0] === 'acc', ctx.settings, { userId: identity.userId, telegramId: from.id }, ctx.env.BOT_TOKEN);
          await renderDiplomacyInbox(ctx, chatId, messageId, nation.id);
          await answer(rest[0] === 'acc' ? 'پذیرفته شد ✅' : 'رد شد ❌');
          return { handled: 'd:decide' };
        }
        await answer('نامعلوم', true);
        return { handled: 'd:unknown' };
      }
      case 'st': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        if (rest[0] === 'new') {
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, nation_id, updated_at, expires_at)
                 VALUES (${identity.userId}, 'stmt:text', ${nation.id}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'stmt:text', nation_id = excluded.nation_id, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(chatId, messageId, ctx.settings.branding.statementPrompt, [[{ text: '❌ انصراف', callback_data: 'flow:cancel' }]]);
          await answer();
          return { handled: 'st:new' };
        }
        await renderStatements(ctx, chatId, messageId, identity.userId);
        await answer();
        return { handled: 'st:list' };
      }
      case 'sp': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
        const decision = rest[0];
        const token = rest[1] ?? '';
        if ((decision !== 'yes' && decision !== 'no') || !/^[a-z0-9]{16}$/.test(token)) {
          await answer('پیش‌نمایش قدیمی است؛ دوباره شروع کنید.', true);
          return { handled: 'st:confirm:invalid' };
        }
        // Cancellation consumes the preview immediately; approval consumes it
        // atomically together with the statement and feed in createStatement.
        const flow = decision === 'no'
          ? await ctx.db.first<{ data: string | null }>(
              sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND state = 'stmt:confirm' AND nation_id = ${nation.id}
                    AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
                    AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${token} RETURNING data`,
            )
          : await ctx.db.first<{ data: string | null }>(
              sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId} AND state = 'stmt:confirm' AND nation_id = ${nation.id}
                    AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
                    AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${token}`,
            );
        if (!flow) { await answer('پیش‌نمایش بیانیه منقضی شده، تغییر کرده یا قبلاً ثبت شده است.', true); return { handled: 'st:confirm:empty' }; }
        if (decision === 'no') {
          await ctx.tg.editMessageText(chatId, messageId, '❌ بیانیه لغو شد.', mainMenu(ctx.webAppUrl));
          await answer();
          return { handled: 'st:cancel' };
        }
        const text = String(safeJson(flow.data).text ?? '');
        const result = await createStatement(ctx.db, nation, { text, via: 'bot' }, ctx.settings, { userId: identity.userId, telegramId: from.id }, ctx.env, { draftToken: token });
        await ctx.tg.editMessageText(
          chatId,
          messageId,
          `📜 بیانیه ثبت شد.\nوضعیت: <b>${result.statusLabelFa}</b>\nشناسه: ${result.statementId}\n\n${result.status === 'published' ? 'بیانیه شما منتشر شد.' : 'پس از بررسی مدیر منتشر می‌شود.'}`,
          [[{ text: '📜 بیانیه‌های من', callback_data: 'st:list' }, { text: '🏠 منو', callback_data: 'm' }]],
        );
        await answer('ثبت شد');
        return { handled: 'st:confirm' };
      }
      case 'set': {
        if (rest[0] === 'notify') {
          const nation = await currentNation(ctx, identity.userId);
          if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
          await ctx.db.run(
            sql`UPDATE nation_settings SET notify_enabled = CASE notify_enabled WHEN 1 THEN 0 ELSE 1 END, updated_at = ${nowSeconds()} WHERE nation_id = ${nation.id}`,
          );
          await renderPageCallback(ctx, chatId, messageId, identity.userId, 'settings');
          await answer('وضعیت اعلان‌ها تغییر کرد');
          return { handled: 'set:notify' };
        }
        if (rest[0] === 'logout') {
          await ctx.db.run(sql`UPDATE sessions SET revoked_at = ${nowSeconds()} WHERE user_id = ${identity.userId} AND revoked_at IS NULL`);
          await answer('نشست‌های Mini App بسته شد', true);
          return { handled: 'set:logout' };
        }
        await renderPageCallback(ctx, chatId, messageId, identity.userId, 'settings');
        await answer();
        return { handled: 'set' };
      }
      case 'nat': {
        const nationId = Number(rest[0]);
        const own = await ctx.db.first<{ id: number }>(sql`SELECT id FROM nations WHERE id = ${nationId} AND owner_user_id = ${identity.userId}`);
        if (!own) throw ApiError.forbidden('این کشور متعلق به شما نیست.');
        await ctx.tg.editMessageText(chatId, messageId, await welcomeText(ctx, identity.userId), mainMenu(ctx.webAppUrl));
        await answer('کشور فعال تغییر کرد');
        return { handled: 'nat' };
      }
      case 'mgr': {
        const sub = rest[0] ?? 'home';
        if (sub === 'home') {
          await sendManageMenu(ctx, chatId, { editMessageId: messageId });
          await answer();
          return { handled: 'mgr:home' };
        }
        if (sub === 'build') {
          const nation = await currentNation(ctx, identity.userId);
          if (nation) await sendBuildingsHome(ctx, chatId, nation);
          await answer();
          return { handled: 'mgr:build' };
        }
        if (sub === 'rebuild') {
          const nation = await currentNation(ctx, identity.userId);
          if (nation) await sendReconstructionHome(ctx, chatId, nation, { editMessageId: messageId });
          await answer();
          return { handled: 'mgr:rebuild' };
        }
        const key = ({ economy: 'economy', resources: 'resources', industries: 'industries', army: 'army', arsenal: 'arsenal', population: 'population', security: 'security', social: 'social', history: 'history' } as Record<string, string>)[sub];
        if (key) {
          await renderManageSection(ctx, chatId, messageId, identity.userId, key);
          await answer();
          return { handled: `mgr:${key}` };
        }
        await answer('بخش ناشناخته', true);
        return { handled: 'mgr:unknown' };
      }
      case 'fx': {
        const sub = rest[0];
        if (sub === 'home') {
          await sendCurrencyHome(ctx, chatId, { editMessageId: messageId });
          await answer();
          return { handled: 'fx:home' };
        }
        if (sub === 'rates') {
          await sendCurrencyRates(ctx, chatId, { editMessageId: messageId });
          await answer();
          return { handled: 'fx:rates' };
        }
        if (sub === 'pick') {
          await sendCurrencyPick(ctx, chatId, rest[1] === 'sell' ? 'sell' : 'buy', { editMessageId: messageId });
          await answer();
          return { handled: 'fx:pick' };
        }
        if (sub === 'buy' || sub === 'sell') {
          await sendCurrencyPageFor(ctx, chatId, identity.userId, String(rest[1] ?? 'usd'), { editMessageId: messageId });
          await answer();
          return { handled: 'fx:page' };
        }
        if (sub === 'qty') {
          const side = rest[1] === 'sell' ? 'sell' : 'buy';
          const currency = String(rest[2] ?? 'usd');
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'fxflow', ${JSON.stringify({ step: 'qty', side, currency })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'fxflow', data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            side === 'buy' ? '💵 تعداد واحدهایی که می‌خواهید بخرید را وارد کنید:' : '💰 تعداد واحدهایی که می‌خواهید بفروشید را وارد کنید:',
            [[{ text: '❌ انصراف', callback_data: 'flow:cancel' }]],
          );
          await answer();
          return { handled: 'fx:qty' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'fx:unknown' };
      }
      case 'ex': {
        return handleExerciseCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'res': {
        return handleResourceCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'media': {
        return handleMediaCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'car': {
        return handleCarCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'fxc': {
        const decision = rest[0];
        const token = rest[1] ?? '';
        const nation = await currentNation(ctx, identity.userId);
        if (!nation || !/^[a-z0-9]{16}$/.test(token) || (decision !== 'yes' && decision !== 'no')) {
          await answer('پیش‌نمایش قدیمی است؛ دوباره شروع کنید.', true);
          return { handled: 'fxc:invalid' };
        }
        const at = nowSeconds();
        const flow = decision === 'no'
          ? await ctx.db.first<{ data: string | null }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id}
              AND state = 'fxflow' AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data)
              AND json_extract(data, '$.step') = 'confirm' AND json_extract(data, '$.confirmToken') = ${token} RETURNING data`)
          : await ctx.db.first<{ data: string | null }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id}
              AND state = 'fxflow' AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data)
              AND json_extract(data, '$.step') = 'confirm' AND json_extract(data, '$.confirmToken') = ${token}`);
        if (!flow) {
          await answer('این پیش‌نمایش تغییر کرده یا قبلاً استفاده شده است.', true);
          return { handled: 'fxc:stale' };
        }
        if (decision === 'no') {
          await ctx.tg.editMessageText(chatId, messageId, '❌ معامله لغو شد.', backButton('🏠 منوی اصلی'));
          await answer();
          return { handled: 'fxc:cancel' };
        }
        const data = safeJson(flow.data);
        const ok = await fxPerform(ctx, chatId, identity.userId, data.side === 'sell' ? 'sell' : 'buy', String(data.currency), Number(data.qty), token);
        await answer(ok ? 'معامله انجام شد ✅' : 'معامله انجام نشد', !ok);
        return { handled: ok ? 'fx:done' : 'fx:failed' };
      }
      case 'blk': {
        return handleBlockadeCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'base': {
        return handleBaseCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'dp2': {
        return p2p.handleP2PCallback(ctx, cb, { userId: identity.userId, telegramId: from.id }, rest);
      }
      case 'diplo': {
        if (rest[0] === 'home') {
          await sendDiplomacyMenuFor(ctx, chatId, identity.userId, { editMessageId: messageId });
          await answer();
          return { handled: 'diplo:home' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'diplo:unknown' };
      }
      case 'rel': {
        if (rest[0] === 'home') {
          await sendReligionMenu(ctx, chatId, identity.userId, { editMessageId: messageId });
          await answer();
          return { handled: 'rel:home' };
        }
        if (rest[0] === 'set') {
          await setReligion(ctx, chatId, identity.userId, decodeURIComponent(String(rest[1] ?? '')), { editMessageId: messageId });
          await answer();
          return { handled: 'rel:set' };
        }
        if (rest[0] === 'confirm') {
          await applyReligion(ctx, chatId, identity.userId, decodeURIComponent(String(rest[1] ?? '')), { editMessageId: messageId });
          await answer('دین ثبت شد ✅');
          return { handled: 'rel:confirm' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'rel:unknown' };
      }
      case 'gov': {
        if (rest[0] === 'home') {
          await sendGovernmentMenu(ctx, chatId, identity.userId, { editMessageId: messageId });
          await answer();
          return { handled: 'gov:home' };
        }
        if (rest[0] === 'set') {
          await setGovernment(ctx, chatId, identity.userId, decodeURIComponent(String(rest[1] ?? '')), { editMessageId: messageId });
          await answer();
          return { handled: 'gov:set' };
        }
        if (rest[0] === 'confirm') {
          const changed = await applyGovernment(ctx, chatId, identity.userId, decodeURIComponent(String(rest[1] ?? '')), String(rest[2] ?? ''), { editMessageId: messageId });
          await answer(changed ? 'حکومت ثبت شد ✅' : 'تغییری لازم نبود.');
          return { handled: 'gov:confirm' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'gov:unknown' };
      }
      case 'peace': {
        if (rest[0] === 'list') {
          await sendPeaceList(ctx, chatId, identity.userId, { editMessageId: messageId });
          await answer();
          return { handled: 'peace:list' };
        }
        if (rest[0] === 'do') {
          await doPeace(ctx, chatId, identity.userId, Number(rest[1]), { userId: identity.userId, telegramId: from.id });
          await answer('صلح ثبت شد 🕊️');
          return { handled: 'peace:do' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'peace:unknown' };
      }
      case 'wdecl': {
        if (rest[0] === 'list') {
          await sendDeclareTargets(ctx, chatId, identity.userId, Number(rest[1] ?? 0), { editMessageId: messageId });
          await answer();
          return { handled: 'wdecl:list' };
        }
        if (rest[0] === 'ask') {
          const targetId = Number(rest[1]);
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'wdeclflow', ${targetId}, ${JSON.stringify({ step: 'description', targetId })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'wdeclflow', nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            '⚔️ <b>مراحل اعلام جنگ (۲/۳ — انتخاب هدف انجام شد)</b>\n\n📝 شرح اعلام جنگ خود را بنویسید:',
            [[{ text: '❌ انصراف', callback_data: 'flow:cancel' }]],
          );
          await answer();
          return { handled: 'wdecl:ask' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'wdecl:unknown' };
      }
      case 'wdeclc': {
        const flow = await ctx.db.first<{ state: string; data: string | null }>(
          sql`SELECT state, data FROM bot_flow_states WHERE user_id = ${identity.userId}`,
        );
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
        const data = flow?.state === 'wdeclflow' ? safeJson(flow?.data) : null;
        if (rest[0] === 'yes' && data && data.step === 'confirm') {
          const result = await declareWar(ctx.db, ctx.env, nation, Number(data.targetId), String(data.description ?? ''), { userId: identity.userId, telegramId: from.id });
          await clearFlow(ctx.db, identity.userId);
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            `⚔️ اعلام جنگ علیه «${result.target.name}» ثبت شد و در کانال رسمی منتشر شد.`,
            [[{ text: '🌐 دیپلماسی', callback_data: 'diplo:home' }, { text: '🏠 منو', callback_data: 'm' }]],
          );
          await answer('اعلام جنگ ثبت شد ⚔️');
          return { handled: 'wdecl:confirm' };
        }
        await clearFlow(ctx.db, identity.userId);
        await ctx.tg.editMessageText(chatId, messageId, '❌ اعلام جنگ لغو شد.', mainMenu(ctx.webAppUrl));
        await answer();
        return { handled: 'wdecl:cancel' };
      }
      case 'strike': {
        const nation = await currentNation(ctx, identity.userId);
        if (!nation) throw ApiError.forbidden('ابتدا کشور بسازید.');
        if (rest[0] === 'react') {
          const strikeId = Number(rest[1]);
          const reaction = String(rest[2] ?? 'none');
          const result = await reactToStrike(ctx.db, ctx.env, strikeId, nation.id, reaction as never);
          await answer(
            ('lateAutoResolved' in result && result.lateAutoResolved)
              ? 'مهلت ۴۰ دقیقه‌ای دفاع به پایان رسیده بود؛ نتیجه بر اساس تجهیزات و پدافند موجود خودکار محاسبه شد.'
              : result.alreadyResolved
                ? 'این حمله قبلاً محاسبه شده است.'
                : 'واکنش شما ثبت شد؛ نتیجه در کانال منتشر شد ✅',
            true,
          );
          return { handled: 'strike:react' };
        }
        if (rest[0] === 'tick') {
          // بروزرسانی شمارش معکوس — اگر مهلت گذشته باشد، همان‌جا خودکار محاسبه می‌شود
          const strikeId = Number(rest[1]);
          const strike = await getStrike(ctx.db, strikeId);
          if (!strike) {
            await answer('عملیات یافت نشد.', true);
            return { handled: 'strike:tick:not_found' };
          }
          if (strike.defender_nation_id !== nation.id) {
            await answer('این عملیات متعلق به کشور شما نیست.', true);
            return { handled: 'strike:tick:forbidden' };
          }
          const now = nowSeconds();
          if (strike.status !== 'pending') {
            await ctx.tg.editMessageText(chatId, messageId, '✅ این حمله قبلاً محاسبه شده است. نتیجه برای هر دو طرف و کانال ارسال شد.', [[{ text: '⬅️ بازگشت به دفاع', callback_data: 'm' }]]);
            await answer();
            return { handled: 'strike:tick:done' };
          }
          if (now >= strike.reaction_deadline) {
            await resolveStrike(ctx.db, ctx.env, strikeId); // بدون واکنش مدافع → بر اساس تجهیزات و پدافند موجود محاسبه می‌شود
            await ctx.tg.editMessageText(chatId, messageId, '⏰ <b>مهلت ۴۰ دقیقه‌ای دفاع پایان یافت.</b>\n\nنتیجه نبرد به‌صورت خودکار بر اساس تجهیزات و پدافند موجود کشور شما محاسبه شد و برای شما، مهاجم و کانال ارسال شد.', [[{ text: '⬅️ بازگشت به منوی اصلی', callback_data: 'm' }]]);
            await answer('مهلت دفاع پایان یافت؛ نتیجه محاسبه شد.');
            return { handled: 'strike:tick:expired' };
          }
          const card = strikeDefenseCard(strike, now);
          await ctx.tg.editMessageText(chatId, messageId, card.text, card.inline);
          await answer();
          return { handled: 'strike:tick' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'strike:unknown' };
      }
      case 'adm': {
        // Every bot-admin callback, including custom ones, is primary-only.
        // Callback data can be forged, so checking the panel entry point is not enough.
        if (!isAdmin(identity.role) || !(await isPrimaryAdmin(ctx, ctx.db, from.id))) {
          await answer('این بخش فقط برای مدیر اصلی ربات است.', true);
          return { handled: 'adm:forbidden' };
        }
        if (await handleAdminCallback(ctx, cb, { userId: identity.userId, telegramId: from.id, role: identity.role }, from, rest)) return { handled: 'adm:custom' };
        const sub = rest[0];
        if (sub === 'warstatus') ctx.settings = await loadSettings(ctx.db, { force: true });
        const actor = { userId: identity.userId, telegramId: from.id, role: identity.role as 'admin' | 'super_admin' };
        const openFlow = async (step: string) => {
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'admflow', ${JSON.stringify({ step })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'admflow', data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(chatId, messageId, ADMIN_STEP_PROMPTS[step] ?? 'مرحلهٔ بعدی را تکمیل کنید:', [[{ text: '❌ انصراف', callback_data: 'flow:cancel' }]]);
        };
        if (sub === 'home') {
          const primary = await isPrimaryAdmin(ctx, ctx.db, from.id);
          await sendAdminPanel(ctx, chatId, { editMessageId: messageId, primary });
          await answer();
          return { handled: 'adm:home' };
        }
        if (sub === 'fxqueue' && (!rest[1] || rest[1] === 'page')) {
          await sendFxQueue(ctx, chatId, messageId, rest[1] === 'page' ? Number(rest[2]) : 0);
          await answer();
          return { handled: 'adm:fxqueue' };
        }
        if (sub === 'fxqueue' && rest[1] === 'check') {
          const eventId = rest[2] ?? '';
          const found = /^[a-f0-9-]{36}$/.test(eventId) && await sendFxQueueCheck(ctx, chatId, messageId, eventId);
          await answer(found ? undefined : 'این گزارش نیازمند بررسی نیست.', !found);
          return { handled: 'adm:fxqueue:check' };
        }
        if (sub === 'fxqueue' && rest[1] === 'resolve') {
          const decision = rest[2]; const eventId = rest[3] ?? '';
          if ((decision !== 'present' && decision !== 'absent') || !/^[a-f0-9-]{36}$/.test(eventId)) {
            await answer('انتخاب نامعتبر است.', true);
            return { handled: 'adm:fxqueue:invalid' };
          }
          const resolved = await resolveUnknownFxEvent(ctx.db, eventId, decision === 'present');
          if (!resolved) { await answer('این گزارش قبلاً بررسی شده است.', true); return { handled: 'adm:fxqueue:stale' }; }
          await auditService(ctx.db, { actor: { userId: identity.userId, telegramId: from.id }, action: 'currency.announcement_review',
            targetType: 'currency', after: { eventId, decision }, reason: 'بررسی دستی اعلان نامشخص در کانال' });
          if (decision === 'absent') await deliverFxEvent(ctx.db, ctx.env, eventId);
          await sendFxQueue(ctx, chatId, messageId);
          await answer(decision === 'present' ? 'وجود گزارش ثبت شد.' : 'گزارش برای ارسال بررسی شد.');
          return { handled: 'adm:fxqueue:resolve' };
        }
        if (sub === 'loanqueue' && (!rest[1] || rest[1] === 'page')) {
          await renderAdminLoanQueue(ctx, chatId, messageId, rest[1] === 'page' ? Number(rest[2]) : 0);
          await answer();
          return { handled: 'adm:loanqueue' };
        }
        if (sub === 'loanqueue' && rest[1] === 'check') {
          const loanId = Number(rest[2]);
          const found = Number.isSafeInteger(loanId) && loanId > 0 && await renderAdminLoanQueueCheck(ctx, chatId, messageId, loanId);
          await answer(found ? undefined : 'این اعلان نیازمند بررسی نیست.', !found);
          return { handled: 'adm:loanqueue:check' };
        }
        if (sub === 'loanqueue' && rest[1] === 'resolve') {
          const decision = rest[2];
          const loanId = Number(rest[3]);
          if ((decision !== 'present' && decision !== 'absent') || !Number.isSafeInteger(loanId) || loanId <= 0) {
            await answer('انتخاب نامعتبر است.', true);
            return { handled: 'adm:loanqueue:invalid' };
          }
          const resolved = await resolveUnknownLoanAnnouncement(ctx.db, loanId, decision === 'present');
          if (!resolved) {
            await answer('این اعلان قبلاً بررسی شده است.', true);
            return { handled: 'adm:loanqueue:stale' };
          }
          await auditService(ctx.db, {
            actor: { userId: identity.userId, telegramId: from.id }, action: 'bank.loan_announcement_review',
            targetType: 'nation_loan', targetId: loanId, after: { decision },
            reason: 'بررسی دستی وضعیت نامشخص اعلان در کانال',
          });
          if (decision === 'absent') await deliverLoanAnnouncement(ctx.db, ctx.env, loanId);
          await renderAdminLoanQueue(ctx, chatId, messageId);
          await answer(decision === 'present' ? 'اعلان موجود ثبت شد.' : 'اعلان برای ارسال بررسی شد.');
          return { handled: 'adm:loanqueue:resolve' };
        }
        if (sub === 'players') {
          await renderAdminPlayers(ctx, chatId, messageId, { blockedOnly: rest[1] === 'blocked' });
          await answer();
          return { handled: 'adm:players' };
        }
        if (sub === 'nations') {
          await renderAdminNations(ctx, chatId, messageId);
          await answer();
          return { handled: 'adm:nations' };
        }
        if (sub === 'unblock' && rest.length === 1) {
          await renderAdminPlayers(ctx, chatId, messageId, { blockedOnly: true });
          await answer();
          return { handled: 'adm:unblock' };
        }
        if (sub === 'block' && rest.length === 1) {
          await renderAdminPlayers(ctx, chatId, messageId, {});
          await answer();
          return { handled: 'adm:block' };
        }
        if (sub === 'block' && rest[1]) {
          await setUserBlocked(ctx, chatId, Number(rest[1]), true, actor);
          await answer('مسدود شد 🚫');
          return { handled: 'adm:blocked' };
        }
        if (sub === 'unblock' && rest[1]) {
          await setUserBlocked(ctx, chatId, Number(rest[1]), false, actor);
          await answer('رفع مسدودیت ✅');
          return { handled: 'adm:unblocked' };
        }
        if (sub === 'flow') {
          const step = String(rest[1] ?? '');
          if (!ADMIN_STEP_PROMPTS[step]) {
            await answer('مرحلهٔ ناشناخته', true);
            return { handled: 'adm:flow:bad' };
          }
          await openFlow(step);
          await answer();
          return { handled: `adm:flow:${step}` };
        }
        if (sub === 'factory' && rest.length === 1) {
          await sendFactoryPicker(ctx, chatId, messageId, 'factory');
          await answer();
          return { handled: 'adm:factory' };
        }
        if (sub === 'mine' && rest.length === 1) {
          await sendFactoryPicker(ctx, chatId, messageId, 'mine');
          await answer();
          return { handled: 'adm:mine' };
        }
        if ((sub === 'factory' || sub === 'mine') && rest[1] === 'tpl') {
          const templateId = Number(rest[2]);
          const step = sub === 'factory' ? 'factory_nation' : 'mine_nation';
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'admflow', ${JSON.stringify({ step, templateId })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'admflow', data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(chatId, messageId, '🆔 شناسهٔ کشور هدف را ارسال کنید:', [[{ text: '❌ انصراف', callback_data: 'flow:cancel' }]]);
          await answer();
          return { handled: 'adm:tpl' };
        }
        if (sub === 'disasters') {
          await sendDisasterPicker(ctx, chatId, messageId);
          await answer();
          return { handled: 'adm:disasters' };
        }
        if (sub === 'disaster' && rest[1] === 'type') {
          const type = String(rest[2] ?? '');
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'admflow', ${JSON.stringify({ step: 'disaster_nation', disasterType: type })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'admflow', data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(chatId, messageId, '🆔 شناسهٔ کشور هدف را ارسال کنید:', [[{ text: '❌ انصراف', callback_data: 'flow:cancel' }]]);
          await answer();
          return { handled: 'adm:disaster:type' };
        }
        if (sub === 'warstatus' && !rest[1]) {
          const pending = await loadPendingWarSelection(ctx.db, identity.userId);
          await renderAdminWarStatus(ctx, chatId, messageId, pending);
          await answer();
          return { handled: 'adm:warstatus' };
        }
        if (sub === 'warstatus' && rest[1] === 'toggle') {
          const t = normalizeAttackKey(rest[2]);
          if (!t) {
            await answer('نوع عملیات نامعتبر است.', true);
            return { handled: 'adm:warstatus:bad' };
          }
          // فقط علامت می‌خورد — هیچ تغییری روی وضعیت واقعی اعمال نمی‌شود تا «تأیید و اعمال تغییرات» زده شود
          const pending = await loadPendingWarSelection(ctx.db, identity.userId);
          const selected = pending?.selected ?? [];
          const next = selected.includes(t) ? selected.filter((x) => x !== t) : [...selected, t];
          const revision = await savePendingWarSelection(ctx.db, identity.userId, next);
          const def = WAR_ATTACK_FLAGS.find((f) => f.key === t)!;
          await renderAdminWarStatus(ctx, chatId, messageId, revision);
          await answer(next.includes(t) ? `☑️ حملهٔ ${def.label} انتخاب شد` : `انتخاب حملهٔ ${def.label} لغو شد`);
          return { handled: `adm:warstatus:toggle:${t}` };
        }
        if (sub === 'warstatus' && rest[1] === 'clear') {
          const token = rest[2] ?? '';
          const cleared = /^[a-z0-9]{16}$/.test(token) && await clearPendingWarSelection(ctx.db, identity.userId, token);
          if (!cleared) { await answer('این انتخاب تغییر کرده یا منقضی شده است.', true); return { handled: 'adm:warstatus:clear_stale' }; }
          await renderAdminWarStatus(ctx, chatId, messageId, null);
          await answer('انتخاب‌ها پاک شدند');
          return { handled: 'adm:warstatus:clear' };
        }
        if (sub === 'warstatus' && rest[1] === 'apply') {
          const res = await applyPendingWarSelection(ctx.db, identity.userId, identity.userId, rest[2] ?? '');
          if (!res) {
            await answer('انتخاب‌ها تغییر کرده‌اند یا منقضی شده‌اند.', true);
            const pending = await loadPendingWarSelection(ctx.db, identity.userId);
            await renderAdminWarStatus(ctx, chatId, messageId, pending);
            return { handled: 'adm:warstatus:apply_empty' };
          }
          await auditService(ctx.db, {
            actor: { userId: identity.userId, telegramId: from.id },
            action: 'war.status_apply',
            targetType: 'feature_flag',
            targetId: null,
            after: { closed: res.closed, opened: res.opened },
          });
          const label = (t: string) => {
            const def = WAR_ATTACK_FLAGS.find((f) => f.key === t)!;
            return `- حملهٔ ${def.label}`;
          };
          const lines: string[] = [];
          if (res.closed.length > 0) {
            lines.push('✅ <b>محدودیت حملات اعمال شد!</b>', '', '<b>انواع حمله بسته‌شده:</b>', ...res.closed.map(label));
          } else {
            lines.push('✅ <b>تغییرات وضعیت حملات اعمال شد!</b>');
          }
          if (res.opened.length > 0) {
            lines.push('', '<b>انواع حمله بازشدهٔ دوباره:</b>', ...res.opened.map(label));
          }
          lines.push('', 'ℹ️ فقط حمله‌های تازه محدود می‌شوند؛ جنگ‌های ثبت‌شده بدون تغییر می‌مانند.');
          await ctx.tg.editMessageText(chatId, messageId, lines.join('\n'), [
            [{ text: '🎛️ بازگشت به کنترل وضعیت جنگ‌ها', callback_data: 'adm:warstatus' }],
            [{ text: '⬅️ مدیریت جنگ‌ها', callback_data: 'adm:wars' }],
          ]);
          await answer(res.closed.length > 0 ? 'محدودیت حملات اعمال شد!' : 'تغییرات اعمال شد');
          return { handled: 'adm:warstatus:apply' };
        }
        if (sub === 'damage' && (!rest[1] || rest[1] === 'page')) {
          await cancelAdmDamageFlow(ctx.db, identity.userId);
          await renderAdminDamageList(ctx, chatId, messageId, rest[1] === 'page' ? Number(rest[2]) : 0);
          await answer();
          return { handled: 'adm:damage' };
        }
        if (sub === 'damage' && rest[1] === 'view') {
          const nationId = Number(rest[2]);
          if (!Number.isFinite(nationId) || nationId <= 0) { await answer('کشور نامعتبر است.', true); return { handled: 'adm:damage:view:bad' }; }
          await cancelAdmDamageFlow(ctx.db, identity.userId);
          await renderAdminDamageDetail(ctx, chatId, messageId, nationId);
          await answer();
          return { handled: 'adm:damage:view' };
        }
        if (sub === 'damage' && ['inc', 'dec', 'set', 'reset'].includes(String(rest[1]))) {
          const action = String(rest[1]) as DamageAction;
          const nationId = Number(rest[2]);
          const nation = await nationDamageRow(ctx.db, nationId);
          if (!nation) { await answer('این کشور یافت نشد.', true); await renderAdminDamageList(ctx, chatId, messageId); return { handled: 'adm:damage:nation_missing' }; }
          if (action === 'reset') {
            const token = randomToken(16);
            await saveAdmDamageFlow(ctx.db, identity.userId, { step: 'confirm', nationId, action: 'reset', value: 0, confirmToken: token }, nationId);
            await ctx.tg.editMessageText(chatId, messageId, damageConfirmText(nation.flag, nation.name, nation.damage_percent, 'reset', 0), damageConfirmRows(nationId, token));
            await answer('برای بازنشانی، «تأیید تغییرات» را بزنید.');
            return { handled: 'adm:damage:reset' };
          }
          await saveAdmDamageFlow(ctx.db, identity.userId, { step: 'await_value', nationId, action }, nationId);
          const ask = action === 'set'
            ? `✏️ <b>تنظیم درصد دلخواه خسارت</b> — ${escapeHtml(nation.flag)} ${escapeHtml(nation.name)}\n\nعدد صحیح درصد خسارت را وارد کنید (نتیجه بین ۰ تا ۱۰۰ خواهد بود):`
            : action === 'inc'
              ? `➕ <b>افزایش درصد خسارت</b> — ${escapeHtml(nation.flag)} ${escapeHtml(nation.name)}\n\nمیزان افزایش را وارد کنید (عدد صحیح نامنفی؛ حداکثر خسارت ۱۰۰٪ است):`
              : `➖ <b>کاهش درصد خسارت</b> — ${escapeHtml(nation.flag)} ${escapeHtml(nation.name)}\n\nمیزان کاهش را وارد کنید (عدد صحیح نامنفی؛ حداقل خسارت ۰٪ است):`;
          await ctx.tg.editMessageText(chatId, messageId, ask, [[{ text: '❌ انصراف', callback_data: `adm:damage:view:${nationId}` }]]);
          await answer();
          return { handled: `adm:damage:${action}` };
        }
        if (sub === 'damage' && rest[1] === 'cancel') {
          const flow = await takeAdmDamageConfirmation(ctx.db, identity.userId, rest[2] ?? '');
          if (!flow?.nationId) {
            await answer('این تأیید منقضی شده یا تغییر کرده است.', true);
            return { handled: 'adm:damage:cancel:stale' };
          }
          await renderAdminDamageDetail(ctx, chatId, messageId, Number(flow.nationId));
          await answer('تغییر لغو شد.');
          return { handled: 'adm:damage:cancel' };
        }
        if (sub === 'damage' && rest[1] === 'apply') {
          const flow = await takeAdmDamageConfirmation(ctx.db, identity.userId, rest[2] ?? '');
          if (!flow || flow.step !== 'confirm' || !Number.isFinite(Number(flow.nationId)) || !flow.action) {
            await answer('چیزی برای تأیید وجود ندارد.', true);
            return { handled: 'adm:damage:apply:empty' };
          }
          try {
            const res = await applyDamageChange(ctx.db, Number(flow.nationId), String(flow.action) as DamageAction, flow.value === undefined || flow.value === null ? null : Number(flow.value));
            await auditService(ctx.db, {
              actor: { userId: identity.userId, telegramId: from.id },
              action: 'nation.damage_set',
              targetType: 'nation',
              targetId: res.nationId,
              before: { damage_percent: res.prev },
              after: { damage_percent: res.next },
              reason: `damage:${res.action}`,
            });
            await notify(ctx.db, { nationId: res.nationId, kind: 'admin', title: '📉 تغییر درصد خسارت کشور', body: `خسارت کشور شما توسط مدیریت از ${faNum(res.prev)}٪ به ${faNum(res.next)}٪ تنظیم شد.` });
            if (res.becameConquest) {
              const msg = conquestMessageFa(res.name);
              if (ctx.env?.BOT_TOKEN) {
                const { publishToChannel } = await import('../services/channelService');
                await publishToChannel(ctx.db, ctx.env, { kind: 'event', title: `🏴 ${msg.title}`, body: msg.body, nationId: res.nationId }).catch((err) => console.error('[damage] conquest channel publish failed', err));
              }
              await ctx.tg.editMessageText(chatId, messageId, [`🏴 ${escapeHtml(msg.title)}`, '', ...msg.body.split('\n').map(escapeHtml)].join('\n'), [[{ text: '📉 بازگشت به فهرست کشورها', callback_data: 'adm:damage' }]]);
              await answer('کشور فتح شد!');
              return { handled: 'adm:damage:apply:conquest' };
            }
            await ctx.tg.editMessageText(
              chatId,
              messageId,
              [`✅ <b>تأیید تغییرات</b>`, '', `خسارت کشور «${escapeHtml(res.name)}» از <b>${faNum(res.prev)}٪</b> به <b>${faNum(res.next)}٪</b> تنظیم شد.`, `وضعیت کشور: <b>${nationConditionFa(res.next)}</b>`].join('\n'),
              [
                [{ text: '📉 بازگشت به فهرست کشورها', callback_data: 'adm:damage' }],
                [{ text: '🏠 پنل مدیریت', callback_data: 'adm:home' }],
              ],
            );
            await answer('خسارت ثبت شد ✅');
            return { handled: 'adm:damage:apply' };
          } catch (err) {
            const message = err instanceof Error ? err.message : 'خطایی رخ داد.';
            await answer(message, true);
            return { handled: 'adm:damage:apply:failed' };
          }
        }
        if (sub === 'wars') {
          await renderAdminWars(ctx, chatId, messageId);
          await answer();
          return { handled: 'adm:wars' };
        }
        if (sub === 'war' && rest[1] === 'end') {
          const warId = Number(rest[2]);
          const token = randomToken(16);
          await ctx.db.run(
            sql`INSERT INTO bot_flow_states (user_id, state, data, updated_at, expires_at)
                 VALUES (${identity.userId}, 'admconfirm', ${JSON.stringify({ action: 'war_end', warId, confirmToken: token })}, ${nowSeconds()}, ${nowSeconds() + 3600})
                 ON CONFLICT (user_id) DO UPDATE SET state = 'admconfirm', data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
          );
          await ctx.tg.editMessageText(chatId, messageId, adminConfirmSummary(`🛑 خاتمهٔ ادمین جنگ #${warId}`), ADMIN_CONFIRM_ROWS(token));
          await answer();
          return { handled: 'adm:war:end' };
        }
        if (sub === 'rankings') {
          const r = await recomputeAndPublishRankings(ctx);
          await ctx.tg.editMessageText(
            chatId,
            messageId,
            `🏆 رتبه‌بندی بازمحاسبه شد (${r.total} کشور) و در کانال رسمی منتشر شد${r.delivered ? ' ✅' : ' (کانال در دسترس نبود)'}.`,
            [[{ text: '⬅️ بازگشت به پنل', callback_data: 'adm:home' }]],
          );
          await answer('منتشر شد 🏆');
          return { handled: 'adm:rankings' };
        }
        if (sub === 'settings') {
          await ctx.tg.sendMessage(chatId, '⚙️ تنظیمات بازی در Mini App مدیریت:', {
            inline: [
              [{ text: '⚙️ باز کردن تنظیمات', web_app: { url: ctx.webAppUrl.replace('/app/player', '/app/admin') + '/settings' } }],
              [{ text: '⬅️ بازگشت به پنل', callback_data: 'adm:home' }],
            ],
          });
          await answer();
          return { handled: 'adm:settings' };
        }
        await answer('دستور ناشناخته', true);
        return { handled: 'adm:unknown' };
      }
      case 'admconfirm': {
        if (!isAdmin(identity.role) || !(await isPrimaryAdmin(ctx, ctx.db, from.id))) {
          await answer('این بخش فقط برای مدیر اصلی ربات است.', true);
          return { handled: 'admconfirm:forbidden' };
        }
        const decision = rest[0];
        const token = rest[1] ?? '';
        if ((decision !== 'yes' && decision !== 'no') || !/^[a-z0-9]{16}$/.test(token)) {
          await answer('این دکمه قدیمی است؛ عملیات را دوباره شروع کنید.', true);
          return { handled: 'admconfirm:invalid' };
        }
        // Atomically consume exactly the draft shown on this button. An old
        // confirmation (or cancellation) cannot apply a newer operation.
        const flow = await ctx.db.first<{ data: string | null }>(
          sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND state = 'admconfirm'
               AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
               AND json_valid(data) AND json_extract(data, '$.confirmToken') = ${token} RETURNING data`,
        );
        const data = flow?.data ? safeJson(flow.data) : null;
        if (!data) {
          await answer('تأیید منقضی شده، تغییر کرده یا قبلاً استفاده شده است.', true);
          return { handled: 'admconfirm:empty' };
        }
        if (decision === 'no') {
          await ctx.tg.editMessageText(chatId, messageId, '❌ عملیات لغو شد.', [[{ text: '👑 بازگشت به پنل مدیریت', callback_data: 'adm:home' }]]);
          await answer();
          return { handled: 'admconfirm:no' };
        }
        try {
          const message = await dispatchAdminConfirm(ctx, data, { userId: identity.userId, telegramId: from.id, role: identity.role as 'admin' | 'super_admin' });
          await ctx.tg.editMessageText(chatId, messageId, message, [[{ text: '👑 بازگشت به پنل مدیریت', callback_data: 'adm:home' }]]);
          await answer('اعمال شد ✅');
        } catch (err) {
          const message = err instanceof Error ? err.message : 'خطا در اعمال عملیات.';
          await ctx.tg.editMessageText(chatId, messageId, `⚠️ ${escapeHtml(message)}`, [[{ text: '👑 بازگشت به پنل مدیریت', callback_data: 'adm:home' }]]);
          await answer('خطا', true);
        }
        return { handled: 'admconfirm:yes' };
      }
      default:
        await answer('نامعلوم', true);
        return { handled: 'unknown' };
    }
  } catch (err) {
    const message = err instanceof ApiError ? err.message : 'خطای غیرمنتظره در پردازش درخواست.';
    await answer(`⚠️ ${message}`.slice(0, 190), true);
    if (!(err instanceof ApiError)) console.error('[bot]', err instanceof Error ? err.message : err);
    return { handled: 'error' };
  }
}

/* ------------------------------- page renderers ---------------------------- */

async function renderPage(ctx: BotCtx, chatId: number, userId: number, page: PlayerPage, _messageId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await ctx.tg.sendMessage(chatId, 'شما هنوز کشور/گروهکی انتخاب نکرده‌اید.\n\nلطفاً دستهٔ کشور را انتخاب کنید:', {
      inline: [[{ text: '🛂 انتخاب کشور', callback_data: 'new' }]],
    });
    return { handled: `page:${page}:no_nation` };
  }
  if (page === 'defense') {
    await renderDefenseArranger(ctx, chatId, null, userId, nation);
    return { handled: 'page:defense' };
  }
  const { text, inline } = await renderFor(ctx, nation, page);
  await ctx.tg.sendMessage(chatId, text, { inline });
  return { handled: `page:${page}` };
}

async function renderPageCallback(ctx: BotCtx, chatId: number, messageId: number, userId: number, page: PlayerPage) {
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await ctx.tg.editMessageText(chatId, messageId, 'برای این بخش ابتدا باید کشور بسازید.', [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }, { text: '🏠 منو', callback_data: 'm' }]]);
    return;
  }
  if (page === 'defense') {
    await renderDefenseArranger(ctx, chatId, messageId, userId, nation);
    return;
  }
  const { text, inline } = await renderFor(ctx, nation, page);
  await ctx.tg.editMessageText(chatId, messageId, text, inline);
}

async function renderFor(ctx: BotCtx, nation: NationRow, page: PlayerPage): Promise<{ text: string; inline: KeyboardRow<InlineKeyboardButton>[] }> {
  switch (page) {
    case 'economy': {
      const view = await buildNationView(ctx.db, nation, ctx.settings, { env: ctx.env });
      const tx = await listTransactions(ctx.db, nation.id, { limit: 6 });
      return {
        text: [
          '💰 <b>اقتصاد کشور</b>',
          '',
          statLine('خزانه', coins(view.economy.treasury)),
          statLine('درآمد کارخانه‌ها', coins(view.economy.factoryIncome)),
          statLine('درآمد معادن', coins(view.economy.mineIncome)),
          statLine('درآمد ناخالص', coins(view.economy.grossIncome)),
          statLine('مالیات', coins(view.economy.taxCost)),
          statLine('هزینه نگهداری', coins(view.economy.maintenanceCost)),
          statLine('درآمد خالص هر دوره', coins(view.economy.netIncome)),
          statLine('دوره واریز', `${Math.round(view.economy.cycleSeconds / 3600)} ساعت`),
          statLine('درآمد آماده دریافت', `${fmt(view.economy.pendingIncome ?? 0)}$`),
          '',
          '🧾 آخرین تراکنش‌ها:',
          ...tx.rows.map((t) => `• ${txLabel(t.type)} — ${t.amount > 0 ? '+' : ''}${formatNumber(t.amount)}$`),
        ].join('\n'),
        inline: [[{ text: '🖥️ نمودارها (Mini App)', url: ctx.webAppUrl + '#/app/player/economy' }], ...backButton()],
      };
    }
    case 'military': {
      const groups = await inventoryView(ctx.db, nation.id, ctx.settings);
      const view = await buildNationView(ctx.db, nation, ctx.settings, { env: ctx.env });
      return {
        text: [
          `🎖️ <b>دارایی‌های نظامی ${nation.flag}</b>`,
          '',
          statLine('قدرت تهاجم', fmt(view.military.attackPower)),
          statLine('قدرت دفاعی', fmt(view.military.defensePower)),
          statLine('نیروی انسانی', fmt(view.military.troopsCount)),
          '',
          ...groups.map((g) => `${g.emoji} ${g.labelFa}: <b>${formatNumber(g.total)}</b>`),
        ].join('\n'),
        inline: [[{ text: '🔎 مشاهده جزئیات', callback_data: 'item:0:0' }], ...backButton()],
      };
    }
    case 'marketplace': {
      const cats = await listCategories(ctx.db);
      const buttons = cats.map((c) => ({ text: `${c.emoji} ${c.shopLabelFa}`, callback_data: `cat:${c.key}:0` }));
      const rows: KeyboardRow<InlineKeyboardButton>[] = [];
      for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
      rows.push([{ text: '🖥️ فروشگاه کامل', url: ctx.webAppUrl + '#/app/shop' }]);
      rows.push([{ text: '⬅️ بازگشت به منوی اصلی', callback_data: 'm' }]);
      return {
        text: [
          '🛒 <b>فروشگاه تجهیزات</b>',
          '',
          `خزانه شما: <b>${coins(nation.treasury)}</b>`,
          'قیمت هر تجهیز توسط مدیر تعیین می‌شود؛ اقلام بدون قیمت قابل خرید نیستند.',
        ].join('\n'),
        inline: rows,
      };
    }
    case 'country': {
      const view = await buildNationView(ctx.db, nation, ctx.settings, { includeStarter: true, env: ctx.env });
      return {
        text: [
          `🛡️ <b>${nation.flag} ${escapeHtml(nation.name)}</b>`,
          '',
          statLine('رئیس کشور', nation.leader_name),
          statLine('وضعیت', statusLabel(nation.status)),
          statLine('تأسیس', view.history.createdAt.slice(0, 10)),
          statLine('رتبه جهانی', `#${view.nation.worldRank}`),
          statLine('امتیاز کل', fmt(view.nation.totalScore)),
          statLine('امتیاز اقتصادی', fmt(view.nation.economicScore)),
          statLine('بسته اولیه', view.starterTemplateName ?? '-'),
          '',
          statLine('محدودیت تغییر نام', view.history.cooldowns.renameSecondsLeft ? `${Math.ceil(view.history.cooldowns.renameSecondsLeft / 3600)} ساعت` : 'آزاد'),
        ].join('\n'),
        inline: [[{ text: '✏️ تغییر مشخصات در Mini App', url: ctx.webAppUrl + '#/app/player/nation' }], ...backButton()],
      };
    }
    case 'defense':
      return {
        text: await defenseStatsText(ctx, nation),
        inline: [[{ text: '🛡️ آرایش دفاعی', callback_data: 'def:back' }, { text: '⬅️ منو', callback_data: 'm' }]],
      };
    case 'war': {
      return {
        text: ['⚔️ <b>حمله نظامی</b>', '', 'ابتدا نوع عملیات را انتخاب کنید، سپس کشور هدف و تجهیزات مناسب را مشخص کنید:'].join('\n'),
        inline: [[{ text: '⚔️ انتخاب نوع عملیات نظامی', callback_data: 'atk:type' }], ...backButton()],
      };
    }
    case 'diplomacy': {
      const rel = await listRelations(ctx.db, nation.id);
      const incoming = await listIncoming(ctx.db, nation.id);
      return {
        text: [
          '🌐 <b>دیپلماسی</b>',
          '',
          statLine('درخواست‌های در انتظار', String(incoming.length)),
          statLine('متحدان', String(rel.filter((r) => r.status === 'ally').length)),
          statLine('دوستان', String(rel.filter((r) => r.status === 'friend').length)),
          statLine('دشمنان', String(rel.filter((r) => r.status === 'enemy').length)),
          '',
          ...(rel.slice(0, 8).map((r) => `${r.otherFlag} ${r.otherNationName}: <b>${r.statusLabelFa}</b>`) as string[]),
          rel.length === 0 ? 'هنوز رابطه دیپلماتیکی ثبت نشده است.' : '',
        ].join('\n'),
        inline: [
          [{ text: '📥 درخواست‌ها', callback_data: 'd:in' }, { text: '🤝 روابط', callback_data: 'd:rel' }],
          [{ text: '🖥️ پنل دیپلماسی', url: ctx.webAppUrl + '#/app/friends' }],
          ...backButton(),
        ],
      };
    }
    case 'statements':
      return renderStatementsBody(ctx, nation);
    case 'rankings': {
      const card = await rankingsCard(ctx, nation, 'military');
      return card;
    }
    case 'settings': {
      const ns = await ctx.db.first<{ notify_enabled: number }>(sql`SELECT notify_enabled FROM nation_settings WHERE nation_id = ${nation.id}`);
      const nations = await ctx.db.all<{ id: number; name: string; flag: string }>(
        sql`SELECT id, name, flag FROM nations WHERE owner_user_id = ${nation.owner_user_id}`,
      );
      return {
        text: [
          '⚙️ <b>تنظیمات</b>',
          '',
          statLine('اعلان‌های تلگرامی', ns?.notify_enabled ? 'روشن' : 'خاموش'),
          statLine('کشورهای شما', String(nations.length)),
          statLine('حداکثر مجاز', String(ctx.settings.profile.maxNationsPerUser)),
          '',
          'برای تغییر نام/پرچم/رئیس کشور به Mini App بروید (محدودیت زمانی از سوی مدیر اعمال می‌شود).',
        ].join('\n'),
        inline: [
          [{ text: '🔔 تغییر وضعیت اعلان‌ها', callback_data: 'set:notify' }],
          ...(nations.length > 1 ? [nations.map((n) => ({ text: `${n.flag} ${n.name}`, callback_data: `nat:${n.id}` }))] : []),
          [{ text: '🔒 بستن نشست‌های Mini App', callback_data: 'set:logout' }],
          ...backButton(),
        ],
      };
    }
    default:
      return { text: await welcomeText(ctx, nation.owner_user_id), inline: mainMenu(ctx.webAppUrl) };
  }
}

function renderWarDetail(detail: Awaited<ReturnType<typeof getWarDetail>>): string {
  const w = detail.war;
  const attackPlan = detail.attackPlan;
  const reports = detail.reports.slice(0, 3).map(
    (r) =>
      `• نوبت ${r.roundNo}: برنده <b>${r.winner === 'attacker' ? w.attackerName : r.winner === 'defender' ? w.defenderName : 'تساوی'}</b> — شانس مهاجم ${percent(r.attackerWinChance)}`,
  );
  return [
    `⚔️ <b>جنگ #${w.id}</b>`,
    `${w.attackerFlag} ${w.attackerName} ⟷ ${w.defenderFlag} ${w.defenderName}`,
    '',
    statLine('وضعیت', w.statusLabelFa),
    statLine('قدرت مهاجم', fmt(w.attackerPower)),
    statLine('قدرت مدافع', fmt(w.defenderPower)),
    statLine('نوبت‌ها', `${w.roundsPlayed}/${w.maxRounds}`),
    statLine('غرامت پرداختی', coins(w.indemnityPaid)),
    w.outcomeSummary ? statLine('نتیجه', w.outcomeSummary) : '',
    '',
    ...(attackPlan && attackPlan.length ? ['', '🎯 آرایش حمله:', ...attackPlan.map((e) => `• ${e.emoji} ${escapeHtml(e.nameFa)} × ${e.quantity.toLocaleString('en-US')}`)] : []),
    ...(reports.length ? ['گزارش نبردها:', ...reports] : ['هنوز گزارشی ثبت نشده است.']),
  ]
    .filter(Boolean)
    .join('\n');
}

async function renderWarList(ctx: BotCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
  const { text, inline } = await renderFor(ctx, nation, 'war');
  await ctx.tg.editMessageText(chatId, messageId, text, inline);
}

/* ------------------------- bot attack-plan picker ------------------------ */

interface AttackDraftEntry { templateId: number; quantity: number }
interface AttackDraft { targetNationId: number; attackType: AttackType; plan: AttackDraftEntry[]; token: string }

async function loadAttackDraft(db: Db, userId: number): Promise<AttackDraft | null> {
  const row = await db.first<{ state: string; data: string | null }>(
    sql`SELECT state, data FROM bot_flow_states WHERE user_id = ${userId} AND (expires_at IS NULL OR expires_at > ${nowSeconds()})`,
  );
  if (row?.state !== 'atk:plan') return null;
  const data = safeJson(row.data) as { targetNationId?: unknown; plan?: unknown; attackType?: unknown; token?: unknown };
  const targetNationId = Number(data.targetNationId);
  const token = String(data.token ?? '');
  const attackType = normalizeAttackType(data.attackType) ?? 'air';
  const rawPlan = Array.isArray(data.plan) ? data.plan : [];
  const plan = rawPlan
    .map((e) => {
      const entry = e as Partial<AttackDraftEntry> | null;
      return { templateId: Number(entry?.templateId), quantity: Number(entry?.quantity) };
    })
    .filter((e) => Number.isFinite(e.templateId) && e.templateId > 0 && Number.isFinite(e.quantity) && e.quantity > 0);
  if (!Number.isFinite(targetNationId) || targetNationId <= 0 || !/^[a-z0-9]{16}$/.test(token)) return null;
  return { targetNationId, attackType, plan, token };
}

async function saveAttackDraft(db: Db, userId: number, nationId: number, draft: Omit<AttackDraft, 'token'>): Promise<void> {
  if (draft.plan.length === 0) {
    await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND state = 'atk:plan'`);
    return;
  }
  await db.run(
    sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
        VALUES (${userId}, 'atk:plan', ${nationId}, ${JSON.stringify({ ...draft, token: randomToken(16) })}, ${nowSeconds()}, ${nowSeconds() + 3600})
        ON CONFLICT (user_id) DO UPDATE SET state = 'atk:plan', nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
}

interface OffenseUnit {
  templateId: number;
  nameFa: string;
  emoji: string;
  unitFa: string;
  categoryKey: string;
  categoryLabelFa: string;
  quantity: number;
  attackPoints: number;
}

/** everything the nation owns in attack-role categories — the raw material of the strike force */
async function ownedOffenseUnits(db: Db, nationId: number): Promise<OffenseUnit[]> {
  const rows = await db.all<Record<string, unknown>>(
    sql`SELECT t.id AS templateId, t.name_fa AS nameFa, c.emoji AS emoji, t.unit_fa AS unitFa,
               c.key AS categoryKey, c.label_fa AS categoryLabelFa,
               COALESCE(t.attack_points, c.power_weight) AS attackPoints,
               MAX(0, COALESCE(i.quantity, 0) - COALESCE(d.quantity, 0) - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e
                 WHERE e.nation_id = ${nationId} AND e.template_id = t.id AND e.ends_at > ${nowSeconds()}), 0)
                 - COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id = ${nationId} AND template_id = t.id), 0)
                 - COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id = ${nationId} AND template_id = t.id), 0)) AS quantity
        FROM equipment_templates t
        JOIN equipment_categories c ON c.id = t.category_id
        LEFT JOIN nation_inventory i ON i.template_id = t.id AND i.nation_id = ${nationId}
        LEFT JOIN nation_deployed d ON d.template_id = t.id AND d.nation_id = ${nationId}
        WHERE c.is_active = 1 AND c.role = 'offense' AND t.is_active = 1 AND COALESCE(i.quantity, 0) - COALESCE(d.quantity, 0)
          - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id = ${nationId} AND e.template_id = t.id AND e.ends_at > ${nowSeconds()}), 0)
          - COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id = ${nationId} AND template_id = t.id), 0)
          - COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id = ${nationId} AND template_id = t.id), 0) > 0
        ORDER BY c.sort_order, t.name_fa`,
  );
  return rows.map((r) => ({
    templateId: Number(r.templateId),
    nameFa: String(r.nameFa),
    emoji: String(r.emoji),
    unitFa: String(r.unitFa),
    categoryKey: String(r.categoryKey),
    categoryLabelFa: String(r.categoryLabelFa),
    quantity: Number(r.quantity),
    attackPoints: Number(r.attackPoints ?? 0),
  }));
}

/** نیروهای تهاجمی مجاز برای یک نوع عملیات (فقط دسته‌های متناسب با نوع) */
async function ownedTypedOffenseUnits(db: Db, nationId: number, type: AttackType): Promise<OffenseUnit[]> {
  const allowed = new Set(ATTACK_CATEGORY_MAP[type]);
  return (await ownedOffenseUnits(db, nationId)).filter((u) => allowed.has(u.categoryKey));
}

function summarizePlan(units: OffenseUnit[], plan: AttackDraftEntry[]) {
  const byId = new Map(units.map((u) => [u.templateId, u]));
  const lines: string[] = [];
  let totalAp = 0;
  let totalUnits = 0;
  for (const e of plan) {
    const u = byId.get(e.templateId);
    const each = u?.attackPoints ?? 0;
    totalAp += each * e.quantity;
    totalUnits += e.quantity;
    lines.push(`• ${u ? `${u.emoji} ${u.nameFa}` : `#${e.templateId}`} × ${e.quantity.toLocaleString('en-US')}`);
  }
  return { lines, totalUnits, totalAp: Math.round(totalAp) };
}

async function renderAttackPlanPicker(ctx: BotCtx, chatId: number, messageId: number, userId: number, nation: NationRow, targetId: number) {
  const target = await ctx.db.first<{ flag: string; name: string }>(sql`SELECT flag, name FROM nations WHERE id = ${targetId}`);
  if (!target) throw ApiError.notFound('کشور هدف یافت نشد.');
  const units = await ownedOffenseUnits(ctx.db, nation.id);
  const draft = await loadAttackDraft(ctx.db, userId);
  const plan = draft && draft.targetNationId === targetId ? draft.plan : [];
  const sum = summarizePlan(units, plan);
  const catTotals = await ctx.db.all<Record<string, unknown>>(
    sql`SELECT c.key AS key, c.label_fa AS labelFa, c.emoji AS emoji, COALESCE(SUM(COALESCE(i.quantity, 0)), 0) AS total
          FROM equipment_categories c
          JOIN equipment_templates t ON t.category_id = c.id AND t.is_active = 1
          LEFT JOIN nation_inventory i ON i.template_id = t.id AND i.nation_id = ${nation.id}
         WHERE c.is_active = 1 AND c.role = 'offense'
         GROUP BY c.id
         ORDER BY c.sort_order`,
  );
  const grandTotal = catTotals.reduce((sumAcc, c) => sumAcc + Number(c.total), 0);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  const catButtons: InlineKeyboardButton[] = catTotals.map((c) => ({
    text: `${String(c.emoji)} ${String(c.labelFa)} (${Number(c.total).toLocaleString('en-US')})`,
    callback_data: `atk:cat:${targetId}:${String(c.key)}`,
  }));
  for (let i = 0; i < catButtons.length; i += 2) rows.push(catButtons.slice(i, i + 2));
  if (plan.length > 0) {
    rows.push([{ text: '✅ ادامه و پیش‌نمایش حمله', callback_data: `atk:preview:${targetId}` }]);
    rows.push([{ text: '🗑 پاک کردن آرایش', callback_data: `atk:clear:${targetId}` }]);
  }
  rows.push([{ text: '❌ انصراف', callback_data: 'nav:war' }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      '🎯 <b>آرایش حمله</b>',
      `هدف: ${String(target.flag)} ${escapeHtml(String(target.name))}`,
      '',
      `<b>نیروهای متعهد (${sum.totalUnits.toLocaleString('en-US')} واحد):</b>`,
      ...(sum.lines.length ? sum.lines : ['— هنوز واحدی انتخاب نشده است —']),
      `قدرت حمله کل: <b>${fmt(sum.totalAp)}</b>`,
      '',
      grandTotal === 0
        ? 'شما هنوز هیچ واحد تهاجمی ندارید؛ ابتدا از «🛒 فروشگاه» بخرید.'
        : '① دسته را انتخاب کن، ② واحد و تعداد را بزن.\nحمله فقط با همین واحدها انجام می‌شود؛ بقیهٔ ارتش در خانه می‌مانَد.',
    ].join('\n'),
    rows,
  );
}

async function renderAttackPlanCategory(ctx: BotCtx, chatId: number, messageId: number, nation: NationRow, targetId: number, categoryKey: string) {
  const units = (await ownedOffenseUnits(ctx.db, nation.id)).filter((u) => u.categoryKey === categoryKey);
  const label = units[0]?.categoryLabelFa;
  const rows: KeyboardRow<InlineKeyboardButton>[] = units.map((u) => [
    { text: `${u.emoji} ${u.nameFa} — ${u.quantity.toLocaleString('en-US')} ${u.unitFa}`, callback_data: `atk:tpl:${targetId}:${u.templateId}` },
  ]);
  rows.push([{ text: '⬅️ دسته‌ها', callback_data: `atk:back:${targetId}` }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `🎯 <b>${label ? escapeHtml(label) : escapeHtml(categoryKey)}</b>`,
      '',
      ...(units.length ? ['کدام واحد؟'] : ['در این دسته موجودی ندارید.']),
    ].join('\n'),
    rows,
  );
}

async function renderAttackPlanItem(ctx: BotCtx, chatId: number, messageId: number, userId: number, nation: NationRow, targetId: number, templateId: number) {
  const units = await ownedOffenseUnits(ctx.db, nation.id);
  const item = units.find((u) => u.templateId === templateId);
  if (!item) {
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      '⚠️ این واحد در انبار شما نیست یا قابل تعهد در حمله نیست.',
      [[{ text: '⬅️ دسته‌ها', callback_data: `atk:back:${targetId}` }]],
    );
    return;
  }
  const draft = await loadAttackDraft(ctx.db, userId);
  const current = draft && draft.targetNationId === targetId ? draft.plan.find((e) => e.templateId === templateId)?.quantity ?? 0 : 0;
  const base = [1, 5, 10, 20].filter((q) => q < item.quantity);
  const presets = [...base, item.quantity];
  const qtyButtons: InlineKeyboardButton[] = presets.map((q, idx) => ({
    text: idx === presets.length - 1 && ![1, 5, 10, 20].includes(item.quantity) ? `همه (${item.quantity.toLocaleString('en-US')})` : q.toLocaleString('en-US'),
    callback_data: `atk:qty:${targetId}:${templateId}:${q}`,
  }));
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < qtyButtons.length; i += 3) rows.push(qtyButtons.slice(i, i + 3));
  if (current > 0) rows.push([{ text: `❌ حذف از آرایش (فعلاً ${current.toLocaleString('en-US')})`, callback_data: `atk:del:${targetId}:${templateId}` }]);
  rows.push([{ text: '⬅️ دسته‌ها', callback_data: `atk:cat:${targetId}:${item.categoryKey}` }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `${item.emoji} <b>${escapeHtml(item.nameFa)}</b>`,
      statLine('موجودی', `${item.quantity.toLocaleString('en-US')} ${escapeHtml(item.unitFa)}`),
      statLine('قدرت حمله هر واحد', fmt(item.attackPoints)),
      statLine('در آرایش فعلی', current > 0 ? `${current.toLocaleString('en-US')} عدد` : '—'),
      '',
      'چند واحد متعهد می‌کنید؟',
    ].join('\n'),
    rows,
  );
}

async function renderAttackPlanPreview(ctx: BotCtx, chatId: number, messageId: number, userId: number, nation: NationRow, targetId: number) {
  const draft = await loadAttackDraft(ctx.db, userId);
  const plan = draft && draft.targetNationId === targetId ? draft.plan : [];
  if (plan.length === 0) {
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      '⚠️ هنوز واحدی انتخاب نکرده‌اید.',
      [[{ text: '⬅️ انتخاب واحدها', callback_data: `atk:back:${targetId}` }]],
    );
    return;
  }
  const { previewForWarTarget } = await import('./botActions');
  const p = await previewForWarTarget(ctx.db, nation, targetId, ctx.settings, plan);
  const units = await ownedOffenseUnits(ctx.db, nation.id);
  const sum = summarizePlan(units, plan);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      '⚔️ <b>پیش‌نمایش حمله</b>',
      '',
      `${nation.flag} ${escapeHtml(nation.name)} → ${p.targetFlag} ${escapeHtml(p.targetName)}`,
      '',
      ...sum.lines,
      statLine('واحدهای متعهد', sum.totalUnits.toLocaleString('en-US')),
      statLine('قدرت شما (تهاجم)', fmt(p.attackerPower)),
      statLine('قدرت دفاع حریف', fmt(p.defenderPower)),
      statLine('هزینه ورود', coins(p.entryCost)),
      '',
      'با زدن دکمهٔ زیر حملهٔ موشکی انجام می‌شود؛ هدف از آن خبر دار می‌شود و فرصت واکنش پیدا می‌کند.',
    ].join('\n'),
    [
      [{ text: '🚀 انجام حمله موشکی', callback_data: `war:go:${targetId}:${draft!.token}` }],
      [{ text: '✏️ ویرایش آرایش', callback_data: `atk:back:${targetId}` }],
      [{ text: '❌ انصراف', callback_data: 'nav:war' }],
    ],
  );
}

/* ------------------ typed attack flow (atktype) — طبق مشخصات ------------------ */

const TYPE_LABEL: Record<AttackType, { label: string; emoji: string }> = {
  land: { label: 'زمینی', emoji: '🪖' },
  air: { label: 'هوایی', emoji: '✈️' },
  naval: { label: 'دریایی', emoji: '🚢' },
};
const typeLabel = (t: AttackType) => `${TYPE_LABEL[t].emoji} ${TYPE_LABEL[t].label}`;

/** اگر نوع حمله بسته باشد، پیام خطا نشان می‌دهد و true برمی‌گرداند */
async function warTypeClosedGuard(ctx: BotCtx, chatId: number, messageId: number, answer: (t?: string, showAlert?: boolean) => Promise<unknown>, t: 'land' | 'air' | 'naval'): Promise<boolean> {
  ctx.settings = await loadSettings(ctx.db, { force: true });
  if (isWarAttackOpen(ctx.settings.features, t)) return false;
  const def = WAR_ATTACK_FLAGS.find((f) => f.key === t)!;
  await answer(`🔒 حملهٔ ${def.label} توسط مدیر بسته شده است.`, true);
  await sendAttackTypeMenu(ctx, chatId, { editMessageId: messageId, features: ctx.settings.features });
  return true;
}

async function renderTypedAttackPlanPicker(ctx: BotCtx, chatId: number, messageId: number, userId: number, nation: NationRow, attackType: AttackType, targetId: number) {
  const target = attackType === 'land'
    ? await ctx.db.first<{ flag:string; name:string }>(sql`SELECT n.flag,n.name FROM nations n JOIN users u ON u.id=n.owner_user_id
        WHERE n.id=${targetId} AND n.id<>${nation.id} AND n.status IN ('active','at_war') AND u.status='active'`)
    : await ctx.db.first<{ flag:string; name:string }>(sql`SELECT flag,name FROM nations WHERE id=${targetId} AND status='active'`);
  if (!target) throw ApiError.notFound('کشور هدف فعال یا دارای مالک نیست.');
  const units = await ownedTypedOffenseUnits(ctx.db, nation.id, attackType);
  const draft = await loadAttackDraft(ctx.db, userId);
  const plan = draft && draft.targetNationId === targetId && draft.attackType === attackType ? draft.plan : [];
  const sum = summarizePlan(units, plan);
  const typedPower = previewAttackPower(attackType, plan.map((e) => {
    const u = units.find((x) => x.templateId === e.templateId);
    return { categoryKey: u?.categoryKey ?? '', quantity: e.quantity, attackPoints: u?.attackPoints ?? null };
  }));
  const allowed = ATTACK_CATEGORY_MAP[attackType];
  const catTotals = await ctx.db.all<Record<string, unknown>>(
    sql`SELECT c.key AS key, c.label_fa AS labelFa, c.emoji AS emoji, COALESCE(SUM(COALESCE(i.quantity, 0)), 0) AS total
          FROM equipment_categories c
          JOIN equipment_templates t ON t.category_id = c.id AND t.is_active = 1
          LEFT JOIN nation_inventory i ON i.template_id = t.id AND i.nation_id = ${nation.id}
         WHERE c.is_active = 1 AND c.role = 'offense'
         GROUP BY c.id
         ORDER BY c.sort_order`,
  );
  const allowedTotals = catTotals.filter((c) => allowed.includes(String(c.key)));
  const grandTotal = allowedTotals.reduce((sumAcc, c) => sumAcc + Number(c.total), 0);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  const catButtons: InlineKeyboardButton[] = allowedTotals.map((c) => ({
    text: `${String(c.emoji)} ${String(c.labelFa)} (${Number(c.total).toLocaleString('en-US')})`,
    callback_data: `atktype:cat:${attackType}:${targetId}:${String(c.key)}`,
  }));
  for (let i = 0; i < catButtons.length; i += 2) rows.push(catButtons.slice(i, i + 2));
  if (plan.length > 0) {
    rows.push([{ text: `✅ ادامه و پیش‌نمایش حملهٔ ${typeLabel(attackType)}`, callback_data: `atktype:preview:${attackType}:${targetId}` }]);
    rows.push([{ text: '🗑 پاک کردن آرایش', callback_data: `atktype:clear:${attackType}:${targetId}` }]);
  }
  rows.push([{ text:'⬅️ بازگشت', callback_data:attackType === 'land' ? 'atk:type:land' : `atk:confirm:${attackType}:${targetId}` }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `🎯 <b>آرایش حملهٔ ${typeLabel(attackType)}</b>`,
      `هدف: ${String(target.flag)} ${escapeHtml(String(target.name))}`,
      `نوع عملیات: <b>${typeLabel(attackType)}</b>`,
      '',
      `<b>نیروهای متعهد (${sum.totalUnits.toLocaleString('en-US')} واحد):</b>`,
      ...(sum.lines.length ? sum.lines : ['— هنوز واحدی انتخاب نشده است —']),
      statLine('قدرت حمله (با ضریب عملیات)', fmt(typedPower)),
      '',
      grandTotal === 0
        ? 'شما هیچ تجهیزات مجازِ این نوع عملیات ندارید؛ ابتدا از «🛒 فروشگاه» بخرید.'
        : '① دسته را انتخاب کن، ② واحد و تعداد را بزن.\nفقط تجهیزات متناسب با این نوع عملیات قابل انتخاب هستند؛ بقیهٔ ارتش در خانه می‌مانَد.',
    ].join('\n'),
    rows,
  );
}

async function renderTypedAttackPlanCategory(ctx: BotCtx, chatId: number, messageId: number, nation: NationRow, attackType: AttackType, targetId: number, categoryKey: string) {
  if (!ATTACK_CATEGORY_MAP[attackType].includes(categoryKey)) {
    await ctx.tg.editMessageText(chatId, messageId, 'این دسته برای نوع عملیات انتخاب‌شده مجاز نیست.', [[{ text: '⬅️ دسته‌ها', callback_data: `atktype:plan:${attackType}:${targetId}` }]]);
    return;
  }
  const units = (await ownedTypedOffenseUnits(ctx.db, nation.id, attackType)).filter((u) => u.categoryKey === categoryKey);
  const label = units[0]?.categoryLabelFa;
  const rows: KeyboardRow<InlineKeyboardButton>[] = units.map((u) => [
    { text: `${u.emoji} ${u.nameFa} — ${u.quantity.toLocaleString('en-US')} ${u.unitFa}`, callback_data: `atktype:tpl:${attackType}:${targetId}:${u.templateId}` },
  ]);
  rows.push([{ text: '⬅️ دسته‌ها', callback_data: `atktype:plan:${attackType}:${targetId}` }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `🎯 <b>${label ? escapeHtml(label) : escapeHtml(categoryKey)}</b>`,
      `عملیات: ${typeLabel(attackType)}`,
      '',
      ...(units.length ? ['کدام واحد؟'] : ['در این دسته موجودی ندارید.']),
    ].join('\n'),
    rows,
  );
}

async function renderTypedAttackPlanItem(ctx: BotCtx, chatId: number, messageId: number, userId: number, nation: NationRow, attackType: AttackType, targetId: number, templateId: number) {
  const units = await ownedTypedOffenseUnits(ctx.db, nation.id, attackType);
  const item = units.find((u) => u.templateId === templateId);
  if (!item) {
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      '⚠️ این واحد در انبار شما نیست یا برای این نوع عملیات مجاز نیست.',
      [[{ text: '⬅️ دسته‌ها', callback_data: `atktype:plan:${attackType}:${targetId}` }]],
    );
    return;
  }
  const draft = await loadAttackDraft(ctx.db, userId);
  const current = draft && draft.targetNationId === targetId && draft.attackType === attackType ? draft.plan.find((e) => e.templateId === templateId)?.quantity ?? 0 : 0;
  const base = [1, 5, 10, 20].filter((q) => q < item.quantity);
  const presets = [...base, item.quantity];
  const qtyButtons: InlineKeyboardButton[] = presets.map((q, idx) => ({
    text: idx === presets.length - 1 && ![1, 5, 10, 20].includes(item.quantity) ? `همه (${item.quantity.toLocaleString('en-US')})` : q.toLocaleString('en-US'),
    callback_data: `atktype:qty:${attackType}:${targetId}:${templateId}:${q}`,
  }));
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < qtyButtons.length; i += 3) rows.push(qtyButtons.slice(i, i + 3));
  if (current > 0) rows.push([{ text: `❌ حذف از آرایش (فعلاً ${current.toLocaleString('en-US')})`, callback_data: `atktype:del:${attackType}:${targetId}:${templateId}` }]);
  rows.push([{ text: '⬅️ دسته‌ها', callback_data: `atktype:cat:${attackType}:${targetId}:${item.categoryKey}` }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `${item.emoji} <b>${escapeHtml(item.nameFa)}</b>`,
      statLine('موجودی', `${item.quantity.toLocaleString('en-US')} ${escapeHtml(item.unitFa)}`),
      statLine('قدرت حمله هر واحد', fmt(item.attackPoints)),
      statLine('نوع عملیات', typeLabel(attackType)),
      statLine('در آرایش فعلی', current > 0 ? `${current.toLocaleString('en-US')} عدد` : '—'),
      '',
      'چند واحد متعهد می‌کنید؟',
    ].join('\n'),
    rows,
  );
}

async function renderTypedAttackPlanPreview(ctx: BotCtx, chatId: number, messageId: number, userId: number, nation: NationRow, attackType: AttackType, targetId: number) {
  const draft = await loadAttackDraft(ctx.db, userId);
  const plan = draft && draft.targetNationId === targetId && draft.attackType === attackType ? draft.plan : [];
  if (plan.length === 0) {
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      '⚠️ هنوز واحدی انتخاب نکرده‌اید.',
      [[{ text: '⬅️ انتخاب واحدها', callback_data: `atktype:plan:${attackType}:${targetId}` }]],
    );
    return;
  }
  const { previewForWarTarget } = await import('./botActions');
  const p = await previewForWarTarget(ctx.db, nation, targetId, ctx.settings, plan);
  const units = await ownedTypedOffenseUnits(ctx.db, nation.id, attackType);
  const sum = summarizePlan(units, plan);
  const typedPower = previewAttackPower(attackType, plan.map((e) => {
    const u = units.find((x) => x.templateId === e.templateId);
    return { categoryKey: u?.categoryKey ?? '', quantity: e.quantity, attackPoints: u?.attackPoints ?? null };
  }));
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `⚔️ <b>پیش‌نمایش حملهٔ ${typeLabel(attackType)}</b>`,
      '',
      `${nation.flag} ${escapeHtml(nation.name)} → ${p.targetFlag} ${escapeHtml(p.targetName)}`,
      `نوع عملیات: <b>${typeLabel(attackType)}</b>`,
      '',
      ...sum.lines,
      statLine('واحدهای متعهد', sum.totalUnits.toLocaleString('en-US')),
      statLine('قدرت شما (با ضریب عملیات)', fmt(typedPower)),
      statLine('قدرت دفاع حریف', fmt(p.defenderPower)),
      statLine('هزینه ورود', coins(p.entryCost)),
      '',
      'با زدن دکمهٔ زیر حمله انجام می‌شود؛ هدف از آن خبر دار می‌شود و فرصت واکنش پیدا می‌کند.',
    ].join('\n'),
    [
      [{ text: `🚀 اجرای حملهٔ ${typeLabel(attackType)}`, callback_data: `atktype:go:${attackType}:${targetId}:${draft!.token}` }],
      [{ text: '✏️ ویرایش آرایش', callback_data: `atktype:plan:${attackType}:${targetId}` }],
      [{ text: '❌ انصراف', callback_data: 'atk:type' }],
    ],
  );
}

async function renderDiplomacyInbox(ctx: BotCtx, chatId: number, messageId: number, nationId: number) {
  const incoming = await listIncoming(ctx.db, nationId);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (const r of incoming.slice(0, 8)) {
    const id = Number(r.id);
    rows.push([{ text: `${r.from_flag} ${String(r.from_name)} — ${kindFa(String(r.kind))}`, callback_data: 'noop' }]);
    rows.push([
      { text: '✅ پذیرش', callback_data: `d:acc:${id}` },
      { text: '❌ رد', callback_data: `d:rej:${id}` },
    ]);
  }
  rows.push([{ text: '🤝 روابط من', callback_data: 'd:rel' }]);
  rows.push([{ text: '⬅️ بازگشت', callback_data: 'nav:diplomacy' }]);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    ['📥 <b>درخواست‌های دیپلماتیک</b>', '', ...(incoming.length ? incoming.slice(0, 8).map((r) => `${r.from_flag} ${String(r.from_name)}: ${kindFa(String(r.kind))}`) : ['درخواستی وجود ندارد.'])].join('\n'),
    rows,
  );
}

async function renderRelations(ctx: BotCtx, chatId: number, messageId: number, nationId: number) {
  const rel = await listRelations(ctx.db, nationId);
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    ['🤝 <b>روابط دیپلماتیک</b>', '', ...(rel.length ? rel.slice(0, 12).map((r) => `${r.otherFlag} ${r.otherNationName} — <b>${r.statusLabelFa}</b>${r.allianceName ? ` (${r.allianceName})` : ''}`) : ['روابطی ثبت نشده است.'])].join('\n'),
    [[{ text: '📥 درخواست‌ها', callback_data: 'd:in' }], [{ text: '⬅️ بازگشت', callback_data: 'nav:diplomacy' }]],
  );
}

function kindFa(kind: string): string {
  return (
    { friendship: 'دوستی', alliance: 'اتحاد', peace: 'صلح', non_aggression: 'عدم تجاوز', war: 'جنگ', message: 'پیام', dissolve: 'لغو روابط' } as Record<string, string>
  )[kind] ?? kind;
}

async function renderStatements(ctx: BotCtx, chatId: number, messageId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
  const { text, inline } = await renderStatementsBody(ctx, nation);
  await ctx.tg.editMessageText(chatId, messageId, text, inline);
}

async function renderStatementsBody(ctx: BotCtx, _nation: NationRow) {
  // طبق مشخصات: هیچ تاریخچه‌ای از بیانیه‌های قبلی (منتشرشده/منتشرنشده) در این صفحه نمایش داده نمی‌شود
  return {
    text: ['📜 <b>بیانیه‌های رسمی</b>', '', 'برای ثبت و انتشار بیانیه رسمی کشور خود، روی دکمه زیر بزنید.'].join('\n'),
    inline: [
      [{ text: '✍️ صدور بیانیه جدید', callback_data: 'st:new' }],
      [{ text: '⬅️ بازگشت به منوی اصلی', callback_data: 'm' }],
    ],
  };
}

async function renderShopCategory(ctx: BotCtx, chatId: number, messageId: number, userId: number, categoryKey: string, offset: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
  const body = await shopCategoryBody(ctx, nation, categoryKey, offset);
  await ctx.tg.editMessageText(chatId, messageId, body.text, body.rows);
}

async function sendShopCategoryCard(ctx: BotCtx, chatId: number, userId: number, categoryKey: string) {
  const nation = await currentNation(ctx, userId);
  if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
  const body = await shopCategoryBody(ctx, nation, categoryKey, 0);
  await ctx.tg.sendMessage(chatId, body.text, { inline: body.rows });
}

async function shopCategoryBody(ctx: BotCtx, nation: NationRow, categoryKey: string, offset: number) {
  const { items } = await listCategoryItems(ctx.db, nation, categoryKey, ctx.settings);
  const page = items.slice(offset, offset + 10);
  const rows: KeyboardRow<InlineKeyboardButton>[] = page.map((item) => [
    {
      text: item.purchasable ? `${item.nameFa} — ${formatNumber(item.price ?? 0)}` : `${item.nameFa} — 🔒 ${item.disabledReason ?? ''}`,
      callback_data: item.purchasable ? `item:${item.templateId}:0` : 'noop',
    },
  ]);
  rows.push(...pagerRows(`cat:${categoryKey}`, offset, items.length, 10));
  rows.push([{ text: '🔙 دسته‌بندی‌ها', callback_data: 'nav:marketplace' }, { text: '🏠 منو', callback_data: 'm' }]);
  const text = [
    `🛒 <b>${items.length} تجهیز در این دسته</b>`,
    '',
    statLine('خزانه', coins(nation.treasury)),
    'تعداد خریداری‌شده در پرانتز نمایش داده می‌شود.',
    ...page.map((i) => `• ${escapeHtml(i.nameFa)} (موجودی: ${formatNumber(i.ownedQuantity)})${i.incomePerDay !== null ? ` — درآمد روزانه: ${coins(i.incomePerDay)}` : ''}`),
  ].join('\n');
  return { text, rows };
}

async function renderShopItem(ctx: BotCtx, chatId: number, messageId: number, userId: number, templateId: number, _offset: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
  if (!templateId) {
    const groups = await inventoryView(ctx.db, nation.id, ctx.settings);
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      ['🎖️ <b>موجودی کشور</b>', '', ...groups.map((g) => `${g.emoji} ${g.labelFa}: ${formatNumber(g.total)}`)].join('\n'),
      backButton(),
    );
    return;
  }
  const item = await ctx.db.first<Record<string, unknown>>(
    sql`SELECT t.id, t.name_fa, t.unit_fa, t.price, t.income_per_cycle, t.description, c.key AS cat, c.label_fa AS cat_label, c.emoji,
               COALESCE(i.quantity, 0) AS owned
          FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id
          LEFT JOIN nation_inventory i ON i.template_id = t.id AND i.nation_id = ${nation.id}
         WHERE t.id = ${templateId}`,
  );
  if (!item) throw ApiError.notFound('تجهیزات یافت نشد.');
  const price = item.price === null ? null : Number(item.price);
  // Old or forged callbacks must not display a purchase action for an item
  // that is no longer offered or has been disabled.
  const category = await listCategoryItems(ctx.db, nation, String(item.cat), ctx.settings);
  const available = category.items.find((entry) => entry.templateId === templateId);
  const disabledReason = available?.disabledReason ?? (available ? null : 'این کالا غیرفعال است یا فروش آن متوقف شده است.');
  const qtyButtons = [1, 5, 10, 25, 100]
    .filter((q) => available?.purchasable && price !== null && q * price <= nation.treasury && (available.remainingThisCycle === null || q <= available.remainingThisCycle))
    .map((q) => ({ text: `${q}`, callback_data: `buy:${templateId}:${q}` }));
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      `${item.emoji} <b>${escapeHtml(String(item.name_fa))}</b> (${item.cat_label})`,
      '',
      price === null ? '🔒 قیمت توسط مدیر تعیین نشده است؛ خرید غیرفعال است.' : statLine('قیمت هر عدد', coins(price)),
      item.income_per_cycle == null ? '' : statLine('درآمد روزانهٔ هر عدد', coins(Number(item.income_per_cycle))),
      ...(disabledReason ? [`🔒 ${escapeHtml(disabledReason)}`] : []),
      statLine('موجودی شما', `${formatNumber(Number(item.owned))} ${item.unit_fa}`),
      item.description ? `\n${escapeHtml(String(item.description))}` : '',
      '',
      'تعداد مورد نظر را انتخاب کنید:',
    ].join('\n'),
    [qtyButtons.length ? qtyButtons : [{ text: '⚠️ قابل خرید نیست', callback_data: 'noop' }], [{ text: '🔙 بازگشت', callback_data: `cat:${String(item.cat)}:0` }]],
  );
}

async function confirmPurchaseAsk(ctx: BotCtx, chatId: number, messageId: number, userId: number, templateId: number, quantity: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) throw ApiError.forbidden('کشوری یافت نشد.');
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 100000) throw ApiError.validation('تعداد نامعتبر است.');
  const item = await ctx.db.first<{ name_fa: string; price: number | null; unit_fa: string; category_key: string }>(
    sql`SELECT t.name_fa, t.price, t.unit_fa, c.key AS category_key FROM equipment_templates t
          JOIN equipment_categories c ON c.id = t.category_id WHERE t.id = ${templateId}`,
  );
  if (!item) throw ApiError.notFound('تجهیزات یافت نشد.');
  const category = await listCategoryItems(ctx.db, nation, item.category_key, ctx.settings);
  const available = category.items.find((entry) => entry.templateId === templateId);
  if (!available?.purchasable) throw ApiError.forbidden(available?.disabledReason ?? 'این کالا غیرفعال است یا فروش آن متوقف شده است.');
  if (available.remainingThisCycle !== null && quantity > available.remainingThisCycle) throw ApiError.validation('سقف خرید این دوره کافی نیست.');
  if (item.price === null) throw ApiError.validation('قیمت این تجهیزات هنوز تعیین نشده است.');
  const total = item.price * quantity;
  if (total > nation.treasury) throw ApiError.insufficientFunds(`موجودی خزانه کافی نیست (نیاز: ${coins(total)}).`);
  const token = randomToken(16);
  const at = nowSeconds();
  await ctx.db.run(sql`INSERT INTO bot_flow_states(user_id,state,nation_id,data,updated_at,expires_at)
    VALUES (${userId},'shop:confirm',${nation.id},${JSON.stringify({token,templateId,quantity,unitPrice:Number(item.price)})},${at},${at+900})
    ON CONFLICT(user_id) DO UPDATE SET state=excluded.state,nation_id=excluded.nation_id,data=excluded.data,
      updated_at=excluded.updated_at,expires_at=excluded.expires_at`);
  const summary = [
    '🧾 <b>خلاصه سفارش</b>',
    '',
    statLine('کشور', `${nation.flag} ${escapeHtml(nation.name)}`),
    statLine('تجهیز', escapeHtml(String(item.name_fa))),
    statLine('تعداد', `${formatNumber(quantity)} ${item.unit_fa}`),
    statLine('قیمت واحد', coins(item.price)),
    statLine('مبلغ کل', coins(total)),
    statLine('خزانه فعلی', coins(nation.treasury)),
    statLine('خزانه پس از خرید', coins(nation.treasury - total)),
    '',
    'با تأیید، مبلغ از خزانه کسر و تجهیزات به انبار اضافه می‌شود.',
  ].join('\n');
  await ctx.tg.editMessageText(chatId, messageId, summary, [
    [{ text: '✅ تأیید و پرداخت', callback_data: `bought:${token}` }],
    [{ text: '❌ انصراف', callback_data: `shopcancel:${token}` }],
  ]);
}

/* ------------------- bot daily prize + defense arrangement ------------------- */

const ALL_DEFENSE_KEYS: string[] = DEFENSE_ARRANGEMENT.map((t) => t.key);

async function defenseStatsText(ctx: BotCtx, nation: NationRow): Promise<string> {
  const d = await buildDefenseView(ctx.db, nation, ctx.settings);
  return [
    `🛡️ <b>وضعیت دفاعی ${nation.flag} ${escapeHtml(nation.name)}</b>`,
    '',
    statLine('وضعیت', d.statusLabelFa),
    statLine('امتیاز دفاع', fmt(d.defenseScore)),
    statLine('امتیاز کلی', fmt(d.overallScore)),
    statLine('نیروها', fmt(d.troopsCount)),
    statLine('رادارها', fmt(d.radarCount)),
    statLine('واحدهای پدافندی', fmt(d.airDefenseUnits)),
    statLine('سطح استحکامات', String(d.fortificationLevel)),
    '',
    'سهم دسته‌ها در دفاع:',
    ...d.breakdown.slice(0, 8).map((b) => `${b.emoji} ${b.labelFa}: ${fmt(b.contribution)}`),
    ...(d.activeThreats.length ? ['', `⚠️ تهدید فعال: ${d.activeThreats.map((t) => t.attackerName).join('، ')}`] : []),
  ].join('\n');
}

/* --- defense arrangement draft (two-phase: taps edit the draft, «تأیید» commits) --- */

async function loadDefenseDraft(db: Db, userId: number): Promise<string[] | null> {
  const row = await db.first<{ state: string; data: string | null }>(
    sql`SELECT state, data FROM bot_flow_states WHERE user_id = ${userId}`,
  );
  if (row?.state !== 'def:plan') return null;
  const data = safeJson(row.data) as { selected?: unknown };
  if (!Array.isArray(data.selected)) return null;
  const valid = (data.selected as unknown[]).filter((k): k is string => typeof k === 'string' && (ALL_DEFENSE_KEYS as string[]).includes(k));
  return valid;
}

async function saveDefenseDraft(db: Db, userId: number, nationId: number, selected: string[]): Promise<void> {
  await db.run(
    sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
        VALUES (${userId}, 'def:plan', ${nationId}, ${JSON.stringify({ selected })}, ${nowSeconds()}, ${nowSeconds() + 3600})
        ON CONFLICT (user_id) DO UPDATE SET state = 'def:plan', nation_id = excluded.nation_id, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
}

async function clearDefenseDraft(db: Db, userId: number): Promise<void> {
  await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND state = 'def:plan'`);
}

async function renderDefenseArranger(ctx: BotCtx, chatId: number, messageId: number | null, userId: number, nation: NationRow) {
  const saved = await loadDefensePlan(ctx.db, nation.id);
  const draft = await loadDefenseDraft(ctx.db, userId);
  const selected = draft ?? saved ?? ALL_DEFENSE_KEYS;
  const tileButtons: InlineKeyboardButton[] = DEFENSE_ARRANGEMENT.map((t) => ({
    text: `${selected.includes(t.key) ? '✅' : '⬜'} ${t.emoji} ${t.labelFa}`,
    callback_data: `def:toggle:${t.key}`,
  }));
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < tileButtons.length; i += 2) rows.push(tileButtons.slice(i, i + 2));
  rows.push([{ text: '✅ تأیید آرایش دفاعی', callback_data: 'def:apply' }]);
  rows.push([{ text: '♻️ بازنشانی (همه نیروها)', callback_data: 'def:reset' }, { text: '📊 جزئیات دفاع', callback_data: 'def:stats' }]);
  rows.push([{ text: '🏠 منو', callback_data: 'm' }]);
  const text = [
    '🛡️ <b>مرکز فرماندهی دفاع</b>',
    '',
    'تجهیزات موردنظر را برای دفاع از کشور انتخاب کن:',
    '',
    `تعداد دسته‌های متعهد: <b>${selected.length}</b> از ${ALL_DEFENSE_KEYS.length}`,
    selected.includes(DEFENSE_FORTIFICATION_TOKEN) ? '🏰 استحکامات در نبرد احتساب می‌شود.' : '🏰 استحکامات در نبرد احتساب نمی‌شود.',
    '',
    'فقط همین دسته‌ها در جنگ دفاع می‌کنند و فقط همین‌ها خسارت می‌بینند.',
  ].join('\n');
  if (messageId === null) await ctx.tg.sendMessage(chatId, text, { inline: rows });
  else await ctx.tg.editMessageText(chatId, messageId, text, rows);
}

/* --- جایزه شانسی روزانه card --- */

async function sendPrizesCard(ctx: BotCtx, chatId: number, userId: number) {
  const nation = await currentNation(ctx, userId);
  if (!nation) {
    await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.', { inline: [[{ text: '🏳️ ساخت کشور', callback_data: 'new' }]] });
    return;
  }
  const state = await prizeState(ctx.db, nation.id);
  const lines = [
    '🎁 <b>جایزه شانسی روزانه</b>',
    '',
    'یکی از جوایز زیر به‌صورت تصادفی به شما تعلق می‌گیرد:',
    '',
    ...DAILY_PRIZES.map((p) => `${p.emoji} ${p.labelFa}`),
    '',
    state.claimed && state.prize
      ? `✅ جایزهٔ امروز شما: ${state.prize.emoji} ${state.prize.labelFa}\nفردا (به وقت UTC) برگردید!`
      : 'برای دریافت دکمهٔ زیر را بزن:',
  ];
  const inline: KeyboardRow<InlineKeyboardButton>[] =
    state.claimed && state.prize
      ? [[{ text: '✅ دریافت شد', callback_data: 'noop' }], ...backButton()]
      : [[{ text: '🎁 دریافت جایزه شانسی', callback_data: 'prize:claim' }], ...backButton()];
  await ctx.tg.sendMessage(chatId, lines.join('\n'), { inline });
}

/* ------------------------------ 🏦 بانک مرکزی ------------------------------ */

function bankHomeText(state: Awaited<ReturnType<typeof bankState>>): string {
  const lines = ['🏦 <b>بانک مرکزی کشور</b>', '', '🏦 موجودی خزانه ملی 💰', `<b>${fmt(state.treasury)}$</b>`];
  const loan = state.activeLoan;
  if (loan) {
    lines.push('', `🔒 وام فعال: ${fmt(loan.principal)}$ — بازپرداخت ${fmt(loan.repayAmount)}$`);
    if (loan.daysLeft !== null && loan.daysLeft < 0) lines.push('⚠️ سررسید وام گذشته است. هر چه زودتر تسویه کنید.');
    else if (loan.daysLeft !== null) lines.push(`سررسید: ${loan.daysLeft} روز دیگر`);
  }
  return lines.join('\n');
}

function bankHomeRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [
      { text: 'دریافت درآمد 💵', callback_data: 'bank:income' },
      { text: 'وام بانکی 💳', callback_data: 'bank:loan' },
    ],
    [{ text: 'بازگشت به منوی اصلی ⬅ BACK', callback_data: 'm' }],
  ];
}

async function freshBankState(ctx: BotCtx, nation: NationRow) {
  const fresh = await loadNationOwnedBy(ctx.db, Number(nation.owner_user_id), nation.id);
  return bankState(ctx.db, fresh ?? nation, ctx.settings);
}

async function sendBankHome(ctx: BotCtx, chatId: number, userId: number, nation: NationRow) {
  void userId;
  const state = await freshBankState(ctx, nation);
  await ctx.tg.sendMessage(chatId, bankHomeText(state), { inline: bankHomeRows() });
}

async function editBankHome(ctx: BotCtx, chatId: number, messageId: number, nation: NationRow) {
  const state = await freshBankState(ctx, nation);
  await ctx.tg.editMessageText(chatId, messageId, bankHomeText(state), bankHomeRows());
}

function bankIncomeLines(state: Awaited<ReturnType<typeof bankState>>): string {
  return [
    '💴 <b>درآمد کشور</b>',
    '',
    'درآمد آماده دریافت',
    `💰 <b>${fmt(state.pendingIncome.amount)}$</b>`,
    '',
    'فرمانده، درآمد اقتصادی کشور شما آماده دریافت است.',
  ].join('\n');
}

function bankIncomeRows(state: Awaited<ReturnType<typeof bankState>>): KeyboardRow<InlineKeyboardButton>[] {
  const amount = state.pendingIncome.amount;
  const claimRow: InlineKeyboardButton[] =
    amount > 0
      ? [{ text: `دریافت ${fmt(amount)}$ 💰`, callback_data: 'bank:claim_income' }]
      : [{ text: '✅ درآمدی آماده نیست', callback_data: 'noop' }];
  return [claimRow, [{ text: 'بازگشت ⬅ BACK', callback_data: 'bank:home' }]];
}

async function editBankIncome(ctx: BotCtx, chatId: number, messageId: number, nation: NationRow) {
  const state = await freshBankState(ctx, nation);
  await ctx.tg.editMessageText(chatId, messageId, bankIncomeLines(state), bankIncomeRows(state));
}

function bankLoanLines(state: Awaited<ReturnType<typeof bankState>>): string {
  const loan = state.activeLoan;
  if (loan) {
    const due = (loan.dueAt ?? '').slice(0, 10);
    const daysLeft = loan.daysLeft;
    const dueLabel = daysLeft === null ? '' : daysLeft < 0 ? ' — سررسید گذشته است ⚠️' : ` — ${daysLeft} روز دیگر`;
    return [
      '🏦 <b>بانک مرکزی کشور</b>',
      '',
      'فرمانده، شما یک وام فعال دارید:',
      '',
      `🔒 اصل وام: <b>${fmt(loan.principal)}$</b>`,
      `مبلغ بازپرداخت (سود ۱۰٪): <b>${fmt(loan.repayAmount)}$</b>`,
      `سررسید: ${due}${dueLabel}`,
      '',
      'تا تسویه این وام، امکان دریافت وام جدید وجود ندارد.',
    ].join('\n');
  }
  return [
    '🏦 <b>بانک مرکزی کشور</b>',
    '',
    'فرمانده، می‌تونی از بانک مرکزی وام دریافت کنی.',
    '',
    '💰 مبلغ وام قابل دریافت:',
    '',
    '• وام کوچک: ۵٬۰۰۰$',
    '• وام متوسط: ۱۰٬۰۰۰$',
    '• وام بزرگ: ۲۰٬۰۰۰$',
    '',
    '📌 شرایط وام:',
    '',
    '• بازپرداخت بعد از ۷ روز',
    '• سود وام: ۱۰٪',
    '• تا تسویه وام قبلی، امکان دریافت وام جدید وجود ندارد.',
  ].join('\n');
}

function bankLoanRows(state: Awaited<ReturnType<typeof bankState>>): KeyboardRow<InlineKeyboardButton>[] {
  const loan = state.activeLoan;
  if (loan) {
    return [
      [{ text: `بازپرداخت کامل وام (${fmt(loan.repayAmount)}$) 💵`, callback_data: 'bank:repay' }],
      [{ text: '💵 پرداخت بخشی از بدهی', callback_data: 'bank:partial' }],
      [{ text: 'بازگشت ⬅ BACK', callback_data: 'bank:home' }],
    ];
  }
  return [
    [{ text: 'دریافت وام 5,000$ 💵', callback_data: 'bank:take:5000' }],
    [{ text: 'دریافت وام 10,000$ 💵', callback_data: 'bank:take:10000' }],
    [{ text: 'دریافت وام 20,000$ 💵', callback_data: 'bank:take:20000' }],
    [{ text: 'بازگشت ⬅ BACK', callback_data: 'bank:home' }],
  ];
}

async function editBankLoan(ctx: BotCtx, chatId: number, messageId: number, nation: NationRow) {
  const state = await freshBankState(ctx, nation);
  await ctx.tg.editMessageText(chatId, messageId, bankLoanLines(state), bankLoanRows(state));
}

/* --------------------------- 🏗️ وزارت ساخت‌وساز --------------------------- */

function buildingsScreenText(state: Awaited<ReturnType<typeof buildState>>): string {
  const projectLines = state.projects.length
    ? ['', '🚧 <b>پروژه‌های در حال ساخت:</b>', ...state.projects.map((p) => `${p.emoji} ${escapeHtml(p.nameFa)} — ${p.kind === 'build' ? 'ساخت' : 'ارتقا به سطح ' + p.targetLevel} · ${p.progressPercent}٪ · ${escapeHtml(p.remainingFa)} باقی‌مانده`)]
    : [];
  return [
    '🏗️ <b>وزارت ساخت‌وساز</b>',
    '',
    'فرمانده، برای توسعه کشور خود سازه‌های جدید بساز.',
    '',
    `💰 موجودی خزانه: <b>${fmt(state.treasury)}$</b>`,
    `سازه‌های ساخته‌شده: <b>${state.builtCount}</b> از ${state.totalCount} · پروژه‌های باز: <b>${state.activeProjectCount}</b> از ${state.maxConcurrent}`,
    ...(state.cities ? [`🏙️ شهرها: <b>${state.cities.used} از ${state.cities.capacity}</b> — درآمد: <b>${fmt(state.cities.dailyIncome)}$</b>/روز`] : []),
    ...projectLines,
    '',
    'پروژه‌های ملی پس از تکمیل درآمد روزانه دارند؛ سود در پایان چرخه به خزانه واریز می‌شود.',
    '',
    'برای ساخت یا ارتقای یک سازه، دکمهٔ آن را بزنید:',
  ].join('\n');
}

function buildingsRows(state: Awaited<ReturnType<typeof buildState>>): KeyboardRow<InlineKeyboardButton>[] {
  const rows: KeyboardRow<InlineKeyboardButton>[] = state.buildings.map((b) => [
    b.activeProjectId
      ? { text: `${b.emoji} ${b.nameFa} — 🚧 در حال ساخت`, callback_data: 'noop' } as InlineKeyboardButton
      : {
          text: b.built
            ? b.dailyIncome
              ? `${b.emoji} ${b.nameFa} · سطح ${b.level} · ${fmt(b.dailyIncome)}$/روز${b.nextAction === 'upgrade' ? ` · ارتقا ${fmt(b.nextCost)}$` : ' · حداکثر'}`
              : b.nextAction === 'upgrade'
                ? `${b.emoji} ${b.nameFa} ✅ سطح ${b.level} — ارتقا ${fmt(b.nextCost)}$`
                : `${b.emoji} ${b.nameFa} ✅ حداکثر سطح`
            : b.dailyIncome
              ? `${b.emoji} ${b.nameFa} — ${fmt(b.cost)}$ · +${fmt(b.dailyIncome)}$/روز`
              : `${b.emoji} ${b.nameFa} — ${fmt(b.cost)}$`,
          callback_data: b.nextAction === 'max' ? 'noop' : `build:ask:${b.key}`,
        },
  ]);
  rows.push([{ text: '🎮 ساخت بازی', callback_data: 'media:list:game' }, { text: '🎬 ساخت فیلم', callback_data: 'media:list:film' }]);
  rows.push([
    { text: '🏙️ ساخت شهر اختصاصی — ۱٬۰۰۰٬۰۰۰$', callback_data: 'city:start' },
  ]);
  rows.push([{ text: '🏙 شهرهای من', callback_data: 'city:list' }]);
  rows.push([{ text: 'بازگشت به منوی اصلی ⬅ BACK', callback_data: 'm' }]);
  return rows;
}

async function sendBuildingsHome(ctx: BotCtx, chatId: number, nation: NationRow) {
  const state = await buildState(ctx.db, nation, nowSeconds(), ctx.env);
  await ctx.tg.sendMessage(chatId, buildingsScreenText(state), { inline: buildingsRows(state) });
}

async function editBuildingsHome(ctx: BotCtx, chatId: number, messageId: number, nation: NationRow) {
  const fresh = await loadNationOwnedBy(ctx.db, Number(nation.owner_user_id), nation.id);
  const state = await buildState(ctx.db, fresh ?? nation, nowSeconds(), ctx.env);
  await ctx.tg.editMessageText(chatId, messageId, buildingsScreenText(state), buildingsRows(state));
}

/* --------------------------- 🏆 رتبه‌بندی قدرت‌های جهان --------------------------- */

type RankingTab = 'military' | 'economic' | 'global' | 'development';

const RANKING_TABS: { key: RankingTab; label: string; scoreLabel: string }[] = [
  { key: 'military', label: '⚔️ رتبه‌بندی قدرت نظامی', scoreLabel: 'قدرت نظامی' },
  { key: 'economic', label: '💰 رتبه‌بندی اقتصادی', scoreLabel: 'امتیاز اقتصادی' },
  { key: 'global', label: '🌍 رتبه‌بندی قدرت جهانی', scoreLabel: 'امتیاز کل' },
  { key: 'development', label: '🏭 رتبه‌بندی توسعه کشورها', scoreLabel: 'سازه‌های ساخته‌شده' },
];
const RANK_WORDS = ['اول', 'دوم', 'سوم', 'چهارم', 'پنجم'];
const RANK_MEDALS = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];

async function rankingsCard(ctx: BotCtx, nation: NationRow | null, metric: RankingTab): Promise<{ text: string; inline: KeyboardRow<InlineKeyboardButton>[] }> {
  const apiMetric =
    metric === 'military' ? 'military_power' : metric === 'economic' ? 'economic_score' : metric === 'development' ? 'development' : undefined;
  const rows = await listRankings(ctx.db, ctx.settings, { metric: apiMetric, limit: 5 });
  const tab = RANKING_TABS.find((t) => t.key === metric) ?? RANKING_TABS[2]!;

  const lines = ['🏆 <b>رتبه‌بندی قدرت‌های جهان</b>', '', 'برترین کشورهای جهان بر اساس عملکرد و قدرت', ''];
  const top = rows[0];
  if (top) {
    lines.push(`🥇 رتبه اول 🎖️ ابرقدرت`);
    lines.push(`${top.flag} <b>${escapeHtml(top.name)}</b>`);
    lines.push(`${tab.scoreLabel}: <b>${fmt(top.score)}</b>`);
    lines.push('');
  }
  for (let i = 1; i < Math.min(5, rows.length); i++) {
    const r = rows[i]!;
    lines.push(`${RANK_MEDALS[i]} رتبه ${RANK_WORDS[i]} ${r.flag} ${escapeHtml(r.name)} — ${fmt(r.score)}`);
  }
  if (rows.length === 0) lines.push('هنوز هیچ کشوری در فهرست نیست.');
  const mine = nation ? rows.find((r) => r.nationId === nation.id) : undefined;
  lines.push('');
  lines.push(mine ? `رتبه شما: <b>#${mine.rank}</b> از ${RANK_WORDS[Math.min(4, mine.rank - 1)] ?? mine.rank}` : 'شما هنوز در فهرست برتر نیستید.');

  const inline: KeyboardRow<InlineKeyboardButton>[] = RANKING_TABS.map((t) => [
    { text: `${t.label}${metric === t.key ? ' ✅' : ''}`, callback_data: `rank:tab:${t.key}` },
  ]);
  inline.push([{ text: 'بازگشت ⬅ BACK', callback_data: 'm' }]);
  return { text: lines.join('\n'), inline };
}

async function sendRankingsCard(ctx: BotCtx, chatId: number, userId: number, metric: RankingTab) {
  const nation = (await currentNation(ctx, userId)) ?? null;
  const card = await rankingsCard(ctx, nation, metric);
  await ctx.tg.sendMessage(chatId, card.text, { inline: card.inline });
}
