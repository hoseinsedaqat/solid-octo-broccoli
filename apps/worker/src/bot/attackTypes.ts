import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import type { OpsCtx } from './opsCtx';
import { normalizeAttackType, type AttackType } from '../services/attackTypeService';
import { WAR_ATTACK_FLAGS, isWarAttackOpen } from '../services/warControlService';
import type { SettingsBundle } from '../core/settings';

export type { AttackType };
export const ATTACK_TYPES: { key: AttackType; label: string; emoji: string; description: string; short: string }[] = [
  { key: 'land', label: 'زمینی', emoji: '🪖', short: 'هجوم زمینی با زرهی و پیاده‌نظام',
    description: '🪖 <b>عملیات زمینی</b>\n\nتانک‌ها، نفربرها، پیاده‌نظام و توپخانه به مرزهای دشمن هجوم می‌برند. این عملیات در برابر <b>پدافند هوایی</b> دشمن آسیب‌پذیر نیست، اما <b>توپخانهٔ دشمن</b> و موانع زمینی هزینهٔ آن را بالا می‌برند.' },
  { key: 'air', label: 'هوایی', emoji: '✈️', short: 'بمباران و نبرد هوایی',
    description: '✈️ <b>عملیات هوایی</b>\n\nجنگنده‌ها، بالگردهای رزمی و بمب‌افکن‌ها (در غیاب دستهٔ اختصاصی «بمب‌افکن»، از قالب‌های جنگنده و موشک استفاده می‌شود) مواضع دشمن را بمباران می‌کنند. <b>پدافند هوایی و رادار دشمن</b> بیشترین شانس رهگیری را در این عملیات دارد.' },
  { key: 'naval', label: 'دریایی', emoji: '🚢', short: 'حملهٔ ناوگان دریایی',
    description: '🚢 <b>عملیات دریایی</b>\n\nناوها و زیردریایی‌ها به سواحل و ناوگان دشمن حمله می‌کنند. <b>پدافند دریایی</b> و ناوهای دشمن مؤثرترین راه مقابله هستند.' },
];
export const attackTypeDef = (t: string | undefined | null) => {
  const found = ATTACK_TYPES.find((a) => a.key === (normalizeAttackType(t) ?? 'land'));
  return (found ?? ATTACK_TYPES[0])!;
};

type FeatureFlags = SettingsBundle['features'];

/** دکمه‌های نوع عملیات — نوع‌های بسته‌شده 🔒 نمایش داده می‌شوند و قابل انتخاب نیستند */
export function attackTypeRows(features?: FeatureFlags): KeyboardRow<InlineKeyboardButton>[] {
  const M = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });
  const open = (t: AttackType) => (features ? isWarAttackOpen(features, t) : true);
  const btn = (t: AttackType) => {
    const def = WAR_ATTACK_FLAGS.find((f) => f.key === t)!;
    return open(t) ? M(`${def.emoji} ${def.label}`, `atk:type:${t}`) : M(`🔒 ${def.label} (بسته)`, 'noop');
  };
  return [
    [btn('land'), btn('air')],
    [btn('naval'), M('🎖️ رزمایش', 'ex:home')],
    [M('🚢 محاصرهٔ دریایی', 'blk:home')],
    [M('🔙 بازگشت', 'm')],
  ];
}

/** خطوط وضعیت فعلی حمله‌ها برای منوی بازیکن */
export function attackStatusLines(features: FeatureFlags): string[] {
  return WAR_ATTACK_FLAGS.map((f) => {
    const open = features[f.flag] !== false;
    return `${f.emoji} ${f.label}: ${open ? '✅ باز' : '🔒 بسته'}`;
  });
}

/** «⚔️ انتخاب نوع عملیات نظامی» — نقطهٔ شروع جدید حمله طبق مشخصات */
export async function sendAttackTypeMenu(ctx: OpsCtx, chatId: number, opts: { editMessageId?: number; features?: FeatureFlags } = {}) {
  const features = opts.features ?? ctx.settings?.features;
  const status = features ? attackStatusLines(features) : [];
  const text = [
    '⚔️ <b>انتخاب نوع عملیات نظامی</b>',
    '',
    '🎖️ یکی از روش‌های زیر را انتخاب کنید.',
    '',
    ...(status.length ? ['<b>وضعیت فعلی جنگ‌ها:</b>', ...status, ''] : []),
    'پس از انتخاب نوع عملیات، کشور هدف و تجهیزات مناسب همین نوع عملیات نمایش داده می‌شود.',
  ].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, attackTypeRows(features));
  else await ctx.tg.sendMessage(chatId, text, { inline: attackTypeRows(features) });
}

/** Ground targets include all assigned active countries, not only reachable borders. */
export async function listActiveTargets(db: Db, excludeNationId: number, attackType?: AttackType) {
  if (attackType === 'land') return db.all<{ id:number; name:string; flag:string }>(sql`
    SELECT n.id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id
    WHERE n.status IN ('active','at_war') AND u.status='active' AND n.id<>${excludeNationId} ORDER BY n.name,n.id`);
  // Other attack types keep their existing selection policy.
  return db.all<{ id:number; name:string; flag:string }>(sql`SELECT id,name,flag FROM nations
    WHERE status='active' AND owner_user_id IS NOT NULL AND id<>${excludeNationId} ORDER BY name,id`);
}

/** The ground list is paginated and explains that actual route checks still apply. */
export async function sendAttackTargetGrid(ctx: OpsCtx, chatId: number, nationId: number, attackType: AttackType,
  opts: { editMessageId?: number; offset?: number } = {}) {
  const def = attackTypeDef(attackType);
  const targets = await listActiveTargets(ctx.db, nationId, attackType);
  const size = 16;
  const requested = Number(opts.offset ?? 0);
  const offset = attackType === 'land' ? Math.max(0, Math.min(Math.floor((targets.length - 1) / size) * size,
    Number.isSafeInteger(requested) ? Math.floor(requested / size) * size : 0)) : 0;
  const page = attackType === 'land' ? targets.slice(offset, offset + size) : targets;
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < page.length; i += 2) {
    rows.push(page.slice(i, i + 2).map((t) => ({ text: `${t.flag} ${t.name}`.slice(0, 40), callback_data: `atk:tgt:${attackType}:${t.id}` })));
  }
  if (attackType === 'land' && targets.length > size) {
    const navigation: InlineKeyboardButton[] = [];
    if (offset > 0) navigation.push({text:'⬅️ قبلی',callback_data:`atk:page:land:${offset-size}`});
    if (offset + size < targets.length) navigation.push({text:'بعدی ➡️',callback_data:`atk:page:land:${offset+size}`});
    rows.push(navigation);
  }
  rows.push([{ text:'⬅️ بازگشت', callback_data:'atk:type' }]);
  const text = ['🎯 <b>انتخاب کشور هدف</b>', '', `نوع عملیات: <b>${def.emoji} ${def.label}</b> (${def.short})`, '',
    targets.length ? 'کشور هدف را انتخاب کنید:' : 'در حال حاضر هیچ کشور فعالی (دارای صاحب فعال) برای هدف قرار دادن وجود ندارد.',
    ...(attackType === 'land' ? ['', '⚠️ اجرای حملهٔ زمینی همچنان به مرز مشترک یا پایگاه فعال نیاز دارد.'] : []),
  ].join('\n');
  if (opts.editMessageId) await ctx.tg.editMessageText(chatId, opts.editMessageId, text, rows);
  else await ctx.tg.sendMessage(chatId, text, { inline: rows });
}

/** صفحهٔ تأیید هدف */
export async function sendAttackTargetConfirm(ctx: OpsCtx, chatId: number, messageId: number, attackType: AttackType, targetId: number) {
  const def = attackTypeDef(attackType);
  const target = await ctx.db.first<{ flag: string; name: string }>(sql`SELECT flag, name FROM nations WHERE id = ${targetId} AND status = 'active'`);
  if (!target) {
    await ctx.tg.editMessageText(chatId, messageId, 'این کشور دیگر در بازی نیست.', [[{ text: '⬅️ بازگشت', callback_data: 'atk:type' }]]);
    return;
  }
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      '🎯 <b>تأیید کشور هدف</b>',
      '',
      `نوع عملیات: <b>${def.emoji} ${def.label}</b>`,
      `کشور هدف: ${target.flag} <b>${escapeHtml(target.name)}</b>`,
      '',
      'آیا از حمله به این کشور مطمئن هستید؟',
    ].join('\n'),
    [
      [{ text: '✅ تأیید هدف و ادامه', callback_data: `atk:confirm:${attackType}:${targetId}` }],
      [{ text: '❌ انصراف', callback_data: `atk:type:${attackType}` }],
    ],
  );
}

/** یادداشت توضیح عملیات (طبق مشخصات: «attack description note») */
export async function sendAttackDescription(ctx: OpsCtx, chatId: number, messageId: number, attackType: AttackType, targetId: number) {
  const def = attackTypeDef(attackType);
  const target = await ctx.db.first<{ flag: string; name: string }>(sql`SELECT flag, name FROM nations WHERE id = ${targetId}`);
  const targetText = target ? `${target.flag} <b>${escapeHtml(target.name)}</b>` : `#${targetId}`;
  const bar = '━━━━━━━━━━━━━━━━';
  await ctx.tg.editMessageText(
    chatId,
    messageId,
    [
      def.description,
      '',
      bar,
      `هدف: ${targetText}`,
      '⚠️ محدودیت تجهیزات: فقط تجهیزات <b>مطابق نوع عملیات</b> قابل تعهد هستند و از انبار کم می‌شوند.',
      bar,
      '',
      'برای ادامه، تجهیزات عملیات را انتخاب کنید:',
    ].join('\n'),
    [
      [{ text: `${def.emoji} انتخاب تجهیزات عملیات`, callback_data: `atktype:plan:${attackType}:${targetId}` }],
      [{ text: '❌ انصراف', callback_data: 'atk:type' }],
    ],
  );
}
