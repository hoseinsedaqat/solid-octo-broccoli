import { sql } from '../core/sql';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { nowSeconds } from '../core/format';
import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { escapeHtml } from './telegram';
import { backButton, formatNumber, statLine } from './ui';
import { securityState } from '../services/securityService';
import { resourceState } from '../services/resourceService';
import { industryState } from '../services/industryService';
import { armyState } from '../services/armyService';
import { populationState } from '../services/populationService';
import { inventoryView } from '../services/shopService';
import { nationalStatus, formatNationalReport } from '../services/reportService';
import { cityAssetLines, sweepCities } from '../services/cityService';
import { mediaAssetLines } from '../services/mediaProjectService';
import type { OpsCtx } from './opsCtx';

const M = (label: string, data: string): InlineKeyboardButton => ({ text: label, callback_data: data });

export const MGR_BACK_ROW: KeyboardRow<InlineKeyboardButton>[] = [
  [M('⬅️ بازگشت به مدیریت کشور', 'mgr:home')],
  [M('🏠 بازگشت به منوی اصلی', 'm')],
];

export function manageMenuRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('💰 اقتصاد کشور', 'mgr:economy'), M('🛢️ منابع کشور', 'mgr:resources')],
    [M('🏭 صنایع و تولید', 'mgr:industries'), M('🏗️ ساخت‌وساز', 'mgr:build')],
    [M('🪖 مدیریت ارتش', 'mgr:army'), M('📦 انبار تجهیزات', 'mgr:arsenal')],
    [M('👥 مدیریت جمعیت', 'mgr:population'), M('🛡️ امنیت کشور', 'mgr:security')],
    [M('🏗️ بازسازی کشور', 'mgr:rebuild')],
    [M('⬅️ بازگشت به منوی اصلی', 'm')],
  ];
}

export async function sendManageMenu(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number } = {}) {
  const text = ['🛡️ <b>مدیریت کشور</b>', '', 'هر بخش مستقیماً در همین چت باز می‌شود؛ همهٔ اطلاعات از دیتابیس بازی می‌آیند.'].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, manageMenuRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: manageMenuRows() });
}

/** گزینه‌های دارایی (report). */
export function assetsCardRows(): KeyboardRow<InlineKeyboardButton>[] {
  return [
    [M('👥 جمعیت کشور', 'mgr:population'), M('❤️ رضایت مردم', 'mgr:social')],
    [M('🏥 بهداشت و درمان', 'mgr:social'), M('🎓 آموزش و پرورش', 'mgr:social')],
    [M('💼 اشتغال و بیکاری', 'mgr:social'), M('🛡️ امنیت داخلی', 'mgr:security')],
    [M('🪖 تجهیزات نظامی', 'mgr:arsenal'), M('🏭 صنایع و زیرساخت‌ها', 'mgr:industries')],
    [M('🛢️ منابع و ذخایر', 'mgr:resources'), M('📜 تاریخچه تغییرات کشور', 'mgr:history')],
    [M('⬅️ بازگشت', 'm')],
  ];
}

export async function sendAssetsCardFor(ctx: OpsCtx, chatId: number, userId: number, opts: { editMessageId?: number } = {}) {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) {
    await ctx.tg.sendMessage(chatId, 'شما هنوز کشوری نساخته‌اید.', { inline: [[M('🏳️ ساخت کشور', 'new')]] });
    return;
  }
  await sweepCities(ctx.db, nation.id, nowSeconds(), ctx.env).catch(() => 0);
  const status = await nationalStatus(ctx.db, nation, ctx.settings, ctx.env);
  let text = formatNationalReport(nation, status);
  // Purchased factories and mines are actual assets, not just a total buried
  // in another menu. Show the current catalogue first; older owned stock is
  // retained and can still be inspected in the full inventory.
  const industrial = (await inventoryView(ctx.db, nation.id, ctx.settings))
    .filter((g) => g.categoryKey === 'factories' || g.categoryKey === 'mines');
  const industryLines: string[] = [];
  for (const group of industrial) {
    const items = [...group.items].filter((i) => i.quantity > 0).sort((a, b) => Number(b.purchasable) - Number(a.purchasable));
    if (!items.length) continue;
    industryLines.push(`${group.emoji} <b>${escapeHtml(group.labelFa)}</b>`);
    industryLines.push(...items.slice(0, 30).map((i) => `• ${escapeHtml(i.nameFa)}: ${formatNumber(i.quantity)} ${escapeHtml(i.unitFa)}`));
    if (items.length > 30) industryLines.push('سایر موارد در انبار تجهیزات دیده می‌شوند.');
  }
  if (industryLines.length) text = [text, '', ...industryLines].join('\n');
  const cityLines = await cityAssetLines(ctx.db, nation.id, nowSeconds());
  if (cityLines.length) text = [text, '', ...cityLines].join('\n');
  const mediaLines = await mediaAssetLines(ctx.db, nation.id, nowSeconds(), ctx.env);
  if (mediaLines.length) text = [text, '', ...mediaLines].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, assetsCardRows());
  else await ctx.tg.sendMessage(chatId, text, { inline: assetsCardRows() });
}

function socialCard(nation: NationRow, status: Awaited<ReturnType<typeof nationalStatus>>): string {
  const s = status.social;
  return [
    `❤️ <b>وضعیت اجتماعی ${nation.flag} ${escapeHtml(nation.name)}</b>`,
    '',
    statLine('رضایت مردم', `${s.satisfaction}٪`),
    statLine('🏥 وضعیت بهداشت', `${s.health}٪`),
    statLine('🎓 سطح آموزش', `${s.education}٪`),
    statLine('🏠 وضعیت رفاه', `${s.welfare}٪`),
    statLine('💼 نرخ اشتغال', `${s.employment}٪`),
    statLine('📉 نرخ بیکاری', `${s.unemployment}٪`),
    '',
    'افزایش درآمد مردم، انرژی و سلامت مردم، آموزش و ثبات سیاسی رضایت را بالا می‌برند؛',
    'جنگ طولانی، شکست، بلایای طبیعی و بیکاری رضایت را کم می‌کنند.',
  ].join('\n');
}

async function historyCard(ctx: OpsCtx, nation: NationRow): Promise<string> {
  const tx = await ctx.db.all<{ type: string; amount: number; created_at: number }>(
    sql`SELECT type, amount, created_at FROM transactions WHERE nation_id = ${nation.id} ORDER BY id DESC LIMIT 6`,
  );
  const label = (t: string): string =>
    ({ purchase: '🛒 خرید', revenue: '💵 درآمد', starter_grant: '🎁 بسته اولیه', war_cost: '⚔️ هزینه جنگ', war_indemnity: '🤝 غرامت', maintenance: '🔧 نگهداری', tax: '🧾 مالیات', loan_disbursement: '🏦 وام', loan_repayment: '🏦 بازپرداخت وام', resource_sale: '🛢 فروش منبع', admin_credit: '🎁 جایزه', admin_debit: '💸 کسر مدیر', prize: '🎁 جایزه روزانه' } as Record<string, string>)[t] ?? t;
  return [
    `📜 <b>تاریخچه تغییرات کشور</b>`,
    '',
    ...(tx.length === 0
      ? ['هنوز تراکنشی ثبت نشده است.']
      : tx.map((t) => `• ${label(t.type)} — ${Number(t.amount) > 0 ? '+' : ''}${formatNumber(Number(t.amount))}$`)),
  ].join('\n');
}

/** کارت‌های متنی هشت زیرمنوی مدیریت کشور — همگی مبتنی بر دیتابیس */
export async function renderManageSection(
  ctx: OpsCtx,
  chatId: number,
  messageId: number | null,
  userId: number,
  section: string,
): Promise<string> {
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation) {
    await ctx.tg.sendMessage(chatId, 'ابتدا کشور بسازید.', { inline: [[M('🏳️ ساخت کشور', 'new')]] });
    return 'no_nation';
  }
  let text: string;
  let inline: KeyboardRow<InlineKeyboardButton>[] = MGR_BACK_ROW;

  switch (section) {
    case 'economy': {
      const { buildNationView } = await import('../services/nationService');
      const view = await buildNationView(ctx.db, nation, ctx.settings, { env: ctx.env });
      text = [
        '💰 <b>اقتصاد کشور</b>',
        '',
        statLine('خزانه', `${formatNumber(nation.treasury)}$`),
        statLine('درآمد کارخانه‌ها', `${formatNumber(view.economy.factoryIncome)}$`),
        statLine('درآمد معادن', `${formatNumber(view.economy.mineIncome)}$`),
        statLine('درآمد ناخالص', `${formatNumber(view.economy.grossIncome)}$`),
        statLine('مالیات', `${formatNumber(view.economy.taxCost)}$`),
        statLine('هزینه نگهداری', `${formatNumber(view.economy.maintenanceCost)}$`),
        statLine('درآمد خالص هر دوره', `${formatNumber(view.economy.netIncome)}$`),
        statLine('درآمد آماده دریافت', `${formatNumber(view.economy.pendingIncome ?? 0)}$`),
      ].join('\n');
      inline = [[M('🚗 خط تولید خودرو', 'car:home')], ...MGR_BACK_ROW];
      break;
    }
    case 'resources': {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND nation_id = ${nation.id} AND state = 'resource:confirm'`);
      const state = await resourceState(ctx.db, nation);
      const rows = state.resources
        .filter((r) => r.reserves > 0 || r.stock > 0)
        .slice(0, 12)
        .map((r) => `${r.emoji} ${r.nameFa}: موجودی <b>${formatNumber(Math.round(r.stock))}</b> ${r.unitFa} (ذخیره: ${formatNumber(Math.round(r.reserves))})`);
      text = ['🛢️ <b>منابع کشور</b>', '', ...(rows.length ? rows : ['هنوز منبعی برای این کشور ثبت نشده است.'])].join('\n');
      inline = [[M('⛏️ استخراج', 'res:list:extract'), M('🏭 پالایش', 'res:list:refine')],
        [M('📦 انبار', 'res:warehouse'), M('💰 فروش', 'res:list:sell')], ...MGR_BACK_ROW];
      break;
    }
    case 'industries': {
      const state = await industryState(ctx.db, nation);
      text = [
        '🏭 <b>صنایع و تولید</b>',
        '',
        statLine('تعداد کارخانه‌ها', formatNumber(state.factoryCount)),
        statLine('ظرفیت تولید', `${formatNumber(state.productionCapacity)} واحد`),
        statLine('حداکثر سطح کارخانه', String(state.maxFactoryLevel)),
        statLine('سفارش‌های در حال تولید', String(state.inProgress.length)),
        statLine('آمادهٔ تحویل', String(state.readyToClaim.length)),
        '',
        ...state.factories.slice(0, 6).map((f) => `• ${f.nameFa} ×${f.quantity} (سطح ${f.level}) — درآمد/دوره ${formatNumber(f.incomePerCycle)}`),
      ].join('\n');
      break;
    }
    case 'army': {
      const a = await armyState(ctx.db, nation);
      const sections = a.sections.map((s) => `${s.emoji} ${s.labelFa}: <b>${formatNumber(s.units)}</b> (${(s as { sharePercent?: number }).sharePercent ?? 0}٪ قدرت)`);
      text = [
        '🪖 <b>مدیریت ارتش</b>',
        '',
        statLine('نیروی انسانی', formatNumber(a.troops)),
        statLine('آمادگی ارتش', `${a.readiness}٪`),
        statLine('سلامت تجهیزات', `${Math.round(a.equipmentHealth)}٪`),
        statLine('سطح سوخت', `${Math.round(a.fuelLevel)}٪`),
        statLine('سطح مهمات', `${Math.round(a.ammoLevel)}٪`),
        '',
        ...sections,
      ].join('\n');
      break;
    }
    case 'arsenal': {
      // requirement 9: exact item names + quantities, grouped by category — inventory is the single source of truth
      const groups = await inventoryView(ctx.db, nation.id, ctx.settings);
      const lines: string[] = ['📦 <b>انبار تجهیزات کشور</b>', ''];
      if (groups.length === 0) {
        lines.push('انبار خالی است؛ از «🛒 خرید تجهیزات» بروید.');
      } else {
        for (const g of groups) {
          lines.push(`${g.emoji} <b>${g.labelFa}</b> (${formatNumber(g.total)} واحد)`);
          for (const item of g.items) {
            lines.push(`   • ${escapeHtml(item.nameFa)}: <b>${formatNumber(item.quantity)}</b> ${escapeHtml(item.unitFa)}`);
          }
          lines.push('');
        }
      }
      text = lines.join('\n').trimEnd();
      break;
    }
    case 'population': {
      const p = await populationState(ctx.db, nation);
      text = [
        '👥 <b>مدیریت جمعیت</b>',
        '',
        statLine('جمعیت کل', `${formatNumber(p.total)} نفر`),
        statLine('ظرفیت مسکن/خدمات', `${formatNumber(p.capacity)} نفر`),
        statLine('شاغلان', `${formatNumber(p.employed)} نفر (${Math.round(p.employmentRate * 100)}٪)`),
        statLine('بیکاران', `${formatNumber(p.unemployed)} نفر (${Math.round(p.unemploymentRate * 100)}٪)`),
        statLine('رشد جمعیت', `${p.growthRate}٪`),
        statLine('رضایت مردم', `${p.happiness}٪`),
        statLine('بیمارستان / مدرسه / مسکن', `${p.hospitalLevel} / ${p.schoolLevel} / ${p.housingLevel}`),
      ].join('\n');
      break;
    }
    case 'security': {
      const s = await securityState(ctx.db, nation);
      const alerts = s.alerts.length
        ? s.alerts.map((a) => `${a.severity === 'critical' ? '🔴' : '🟡'} <b>${escapeHtml(a.title)}</b> — ${escapeHtml(a.hint)}`)
        : ['هشدار فعالی ثبت نشده است.'];
      text = [
        '🛡️ <b>امنیت کشور</b>',
        '',
        statLine('وضعیت', s.alerts.some((a) => a.severity === 'critical') ? 'بحرانی' : s.alerts.length ? 'هشدار' : 'امن'),
        statLine('پلیس', String(Math.round(Number(s.police ?? 0)))),
        statLine('مرزبانی', String(Math.round(Number(s.borderLevel ?? 1)))),
        statLine('زیرساخت', String(Math.round(Number(s.infraLevel ?? 1)))),
        '',
        '🚨 هشدارهای فعال:',
        ...alerts,
      ].join('\n');
      break;
    }
    case 'social': {
      const status = await nationalStatus(ctx.db, nation, ctx.settings, ctx.env);
      text = socialCard(nation, status);
      break;
    }
    case 'history': {
      text = await historyCard(ctx, nation);
      break;
    }
    default:
      return 'unknown_section';
  }

  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
  return `section:${section}`;
}
