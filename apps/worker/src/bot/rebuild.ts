import { RECONSTRUCTION_DEFS } from '@ww/shared';
import { nowSeconds, humanDuration } from '../core/format';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { reconstructionState, startRepair, type ReconstructionState, type RepairSiteView } from '../services/reconstructionService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber as fmt } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });

function siteButton(site: RepairSiteView): InlineKeyboardButton {
  if (site.activeProject) {
    return M(`${site.emoji} ${site.nameFa} — 🚧 در حال بازسازی (${site.activeProject.progressPercent}٪)`, 'noop');
  }
  if (!site.damaged) return M(`${site.emoji} ${site.actionLabel} — ✅ سالم`, 'noop');
  return M(`${site.emoji} ${site.actionLabel} — ${site.damagePercent}٪ آسیب · ${fmt(site.repairCost)}$`, `rcb:ask:${site.category}`);
}

export function reconstructionRows(state: ReconstructionState): KeyboardRow<InlineKeyboardButton>[] {
  const rows: KeyboardRow<InlineKeyboardButton>[] = state.sites.map((s) => [siteButton(s)]);
  rows.push([M('🔁 بروزرسانی', 'rcb:home'), M('⬅️ بازگشت به مدیریت کشور', 'mgr:home')]);
  rows.push([M('🏠 بازگشت به منوی اصلی', 'm')]);
  return rows;
}

export function reconstructionScreenText(state: ReconstructionState): string {
  const lines = [
    '🏗️ <b>بازسازی و ترمیم کشور</b>',
    '',
    'جنگ و بلایای طبیعی به زیرساخت‌های کشور آسیب می‌زنند.',
    'فقط بخش‌هایی که <b>واقعاً آسیب دیده‌اند</b> قابل بازسازی هستند — یک کشور سالم چیزی برای تعمیر ندارد.',
    '',
    `💰 موجودی خزانه: <b>${fmt(state.treasury)}$</b>`,
    `📉 افت درآمد ملی به دلیل خسارت: <b>${state.incomePenaltyPercent}٪</b>`,
    `آسیب فعال: <b>${state.damagedCount}</b> بخش از ${state.sites.length} · پروژه‌های باز: <b>${state.activeProjectCount}</b>`,
  ];
  const active = state.sites.filter((s) => s.activeProject);
  if (active.length > 0) {
    lines.push('', '🚧 <b>پروژه‌های در حال بازسازی:</b>');
    for (const s of active) {
      const p = s.activeProject!;
      lines.push(`${s.emoji} ${escapeHtml(s.nameFa)} — ${p.progressPercent}٪ · ${escapeHtml(p.remainingFa)} باقی‌مانده`);
    }
  }
  lines.push('', 'هزینه و زمان هر تعمیر با <b>شدت خسارت</b> متناسب است؛ تا تکمیل پروژه، درآمد ملی از همین بخش افت دارد.', '', 'یک بخش را برای بازسازی انتخاب کنید:');
  return lines.join('\n');
}

export async function sendReconstructionHome(ctx: OpsCtx, chatId: number, nation: NationRow, opts: { editMessageId?: number } = {}) {
  const state = await reconstructionState(ctx.db, nation, nowSeconds(), ctx.env);
  const text = reconstructionScreenText(state);
  const rows = reconstructionRows(state);
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/** صفحهٔ تأیید تعمیر یک بخش — فقط وقتی خسارت واقعی وجود دارد */
export async function sendReconstructionAsk(ctx: OpsCtx, chatId: number, messageId: number, nation: NationRow, category: string) {
  const state = await reconstructionState(ctx.db, nation, nowSeconds(), ctx.env);
  const site = state.sites.find((s) => s.category === category);
  if (!site) {
    await ctx.tg.editMessageText(chatId, messageId, 'بخش بازسازی نامعتبر است.', [[M('⬅️ بازگشت', 'rcb:home')]]);
    return;
  }
  if (site.activeProject) {
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      `${site.emoji} <b>${escapeHtml(site.nameFa)}</b>\n\n🚧 برای این بخش همین حالا پروژهٔ بازسازی در جریان است (${site.activeProject.progressPercent}٪). تا تکمیل صبر کنید.`,
      [[M('⬅️ بازگشت', 'rcb:home')]],
    );
    return;
  }
  if (!site.damaged) {
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      `${site.emoji} <b>${escapeHtml(site.nameFa)}</b>\n\n✅ این بخش آسیب واقعی ندارد؛ فقط بخش‌های آسیب‌دیده قابل بازسازی هستند.`,
      [[M('⬅️ بازگشت', 'rcb:home')]],
    );
    return;
  }
  const text = [
    `${site.emoji} <b>${escapeHtml(site.actionLabel)}</b>`,
    '',
    escapeHtml(site.descFa),
    '',
    `شدت خسارت: <b>${site.damagePercent}٪</b>`,
    `هزینهٔ تعمیر: <b>${fmt(site.repairCost)}$</b>`,
    `مدت زمان: <b>${escapeHtml(site.repairDurationFa)}</b>`,
    `افت درآمد تا تکمیل: <b>${site.incomePenaltyPercent}٪</b>`,
    '',
    'این بخش تعمیر شود؟',
  ].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [
    [M(`✅ تأیید و تعمیر (${fmt(site.repairCost)}$)`, `rcb:go:${site.category}`), M('❌ انصراف', 'rcb:home')],
  ];
  await ctx.tg.editMessageText(chatId, messageId, text, rows);
}

/** اجرای تعمیر پس از تأیید صاحب کشور */
export async function executeReconstructionGo(ctx: OpsCtx, chatId: number, messageId: number, userId: number, category: string) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) {
    await ctx.tg.editMessageText(chatId, messageId, 'ابتدا کشور بسازید.', [[M('🏳️ ساخت کشور', 'new')]]);
    return;
  }
  try {
    const res = await startRepair(ctx.db, nation, category, nowSeconds(), ctx.env);
    const doneLine = res.completed
      ? `✅ <b>${escapeHtml(res.nameFa)}</b> کاملاً بازسازی شد!`
      : `🚧 پروژهٔ بازسازی <b>${escapeHtml(res.nameFa)}</b> آغاز شد`;
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      [
        doneLine,
        '',
        `شدت خسارت: <b>${res.damagePercent}٪</b>`,
        `هزینه: <b>${fmt(res.cost)}$</b>`,
        `موجودی خزانه: <b>${fmt(res.treasury)}$</b>`,
        ...(res.completed ? [] : [`تکمیل پس از: <b>${escapeHtml(humanDuration(res.durationSeconds))}</b> — تا آن موقع درآمد ملی از این بخش افت دارد.`]),
      ].join('\n'),
      [[M('⬅️ بازگشت به بازسازی', 'rcb:home')]],
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : 'خطایی رخ داد.';
    await ctx.tg.editMessageText(
      chatId,
      messageId,
      `⚠️ ${escapeHtml(message)}`,
      [[M('⬅️ بازگشت', 'rcb:home')]],
    );
  }
}
