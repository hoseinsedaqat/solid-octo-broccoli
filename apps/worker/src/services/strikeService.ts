import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ApiError } from '../core/errors';
import type { Env } from '../types';
import type { NationRow } from '../db/queries';
import { loadInventory } from '../db/queries';
import { mulberry32 } from '../game-engine/battle';
import { normalizeAttackPlan, resolveAttackPlan, validateAttackPlan, type AttackPlanEntry } from './warService';
import { publishToChannel, DEFENSE_WINDOW_SECONDS } from './channelService';
import { notify } from './notificationService';
import { TelegramApi, escapeHtml } from '../bot/telegram';
import { ensureNationExt } from '../db/queries';
import { populationState } from './populationService';
import { audit } from './auditService';
import { normalizeAttackType, attackCategoryAllowed, typeMultiplier } from './attackTypeService';
import { assertWarAttackOpen } from './warControlService';
import { loadSettings } from '../core/settings';

export type StrikeReaction = 'air_defense' | 'intercept' | 'jets' | 'radar' | 'counter' | 'none';

export const REACTION_LABEL: Record<StrikeReaction, string> = {
  air_defense: '🛡️ فعال‌سازی پدافند هوایی',
  intercept: '🚀 رهگیری موشک‌ها',
  jets: '✈️ اعزام جنگنده‌ها',
  radar: '📡 فعال‌سازی رادار',
  counter: '⚔️ دستور ضدحمله',
  none: 'بدون واکنش',
};

const OFFENSE_KEYS = ['missiles', 'rockets', 'drones', 'artillery', 'helicopters'];

export interface StrikeRow {
  id: number;
  attacker_nation_id: number;
  defender_nation_id: number;
  war_id: number | null;
  attacker_name: string;
  attacker_flag: string;
  defender_name: string;
  defender_flag: string;
  equipment_json: string;
  missiles_fired: number;
  reaction: StrikeReaction | null;
  reaction_deadline: number;
  status: 'pending' | 'resolved' | 'auto_resolved';
  seed: number;
  created_at: number;
  resolved_at: number | null;
  attack_type?: string | null;
}

async function ownerTelegramId(db: Db, nationId: number): Promise<number | null> {
  const row = await db.first<{ telegram_user_id: number }>(
    sql`SELECT u.telegram_user_id
          FROM nations n JOIN users u ON u.id = n.owner_user_id
         WHERE n.id = ${nationId}`,
  );
  return row ? Number(row.telegram_user_id) : null;
}

async function deductInventory(db: Db, nationId: number, plan: AttackPlanEntry[], at: number): Promise<void> {
  const inventory = await loadInventory(db, nationId);
  const byId = new Map(inventory.map((i) => [i.templateId, i]));
  const stmts = [];
  for (const e of plan) {
    const inv = byId.get(e.templateId);
    if (!inv) continue;
    stmts.push(sql`UPDATE nation_inventory SET quantity = MAX(0, quantity - ${e.quantity}), updated_at = ${at} WHERE id = ${inv.id}`);
  }
  if (stmts.length) await db.batch(stmts);
}

/** مقادیر مصرفی دفاعی هر نوع واکنش (از موجودی واقعی کم می‌شود) */
const DEFENSE_COST: Record<Exclude<StrikeReaction, 'none' | 'counter'>, { categories: string[]; fraction: number }> = {
  air_defense: { categories: ['ground_air_defense', 'naval_air_defense'], fraction: 0.06 },
  intercept: { categories: ['air_air_defense'], fraction: 0.5 }, // هر رهگیری ~۲ «موشک رهگیر» فرض می‌شود؛ کسر از موجودی
  jets: { categories: ['fighters'], fraction: 0.15 },
  radar: { categories: ['radars'], fraction: 0.2 },
};

/** ثبت حملهٔ موشکی: کسر مهمات مهاجم، هشدار خصوصی به مدافع، گزارش کانال */
export async function createStrike(
  db: Db,
  env: Env,
  attacker: NationRow,
  targetNationId: number,
  planRaw: unknown,
  actor: { userId: number; telegramId: number },
  opts: { attackType?: string | null } = {},
) {
  if (attacker.id === targetNationId) throw ApiError.forbidden('حمله به کشور خود امکان‌پذیر نیست.');
  if (attacker.status !== 'active') throw ApiError.forbidden('وضعیت کشور شما اجازه حمله ندارد.');

  const target = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${targetNationId}`);
  if (!target || target.status === 'dissolved') throw ApiError.notFound('کشور هدف یافت نشد.');
  if (target.status !== 'active') throw ApiError.forbidden('این کشور در وضعیت فعال نیست و نمی‌تواند هدف قرار گیرد.');

  const plan = normalizeAttackPlan(planRaw);
  if (!plan || plan.length === 0) throw ApiError.validation('ابتدا حداقل یک سلاح برای عملیات انتخاب کنید.');
  await validateAttackPlan(db, attacker.id, plan);

  const attackType = normalizeAttackType(opts.attackType) ?? 'air';
  // «کنترل وضعیت جنگ‌ها»: حملهٔ تازه از نوع بسته‌شده رد می‌شود (تاریخچه دست نمی‌خورد)
  assertWarAttackOpen(await loadSettings(db), attackType);
  const resolved = await resolveAttackPlan(db, plan);
  const fired = resolved.reduce((n, e) => n + e.quantity, 0);
  if (fired <= 0) throw ApiError.validation('مهمات انتخابی معتبر نیست.');
  // طبق مشخصات: فقط تجهیزات مطابق نوع عملیات مجازند
  for (const r of resolved) {
    if (!attackCategoryAllowed(attackType, r.categoryKey)) {
      throw ApiError.validation('این تجهیزات برای نوع عملیات انتخاب‌شده مجاز نیستند. ابتدا دسته‌های مجاز را انتخاب کنید.');
    }
  }

  const at = nowSeconds();
  // موشک‌ها شلیک شدند — از انبار خارج می‌شوند
  await deductInventory(db, attacker.id, plan, at);

  const equipmentJson = JSON.stringify(resolved.map((r) => ({ templateId: r.templateId, quantity: r.quantity, nameFa: r.nameFa, emoji: r.emoji, categoryKey: r.categoryKey })));
  const seed = ((at >>> 0) ^ (attacker.id * 2654435761) ^ (target.id * 40503)) >>> 0;
  const deadline = at + DEFENSE_WINDOW_SECONDS;

  const row = await db.first<{ id: number }>(
    sql`INSERT INTO missile_strikes (attacker_nation_id, defender_nation_id, attacker_name, attacker_flag, defender_name, defender_flag,
                                      equipment_json, missiles_fired, reaction_deadline, seed, created_at, attack_type)
         VALUES (${attacker.id}, ${target.id}, ${attacker.name}, ${attacker.flag}, ${target.name}, ${target.flag},
                 ${equipmentJson}, ${fired}, ${deadline}, ${seed}, ${at}, ${attackType})
         RETURNING id`,
  );
  const strikeId = Number(row?.id ?? 0);

  // نوتیف داخلی + پیام خصوصی به صاحب کشور هدف (best effort)
  const alertText = [
    '🚨 <b>هشدار حمله نظامی!</b>',
    '',
    `کشور ${attacker.flag} <b>${escapeHtml(attacker.name)}</b> به کشور شما ${target.flag} <b>${escapeHtml(target.name)}</b> حمله موشکی کرده است!`,
    '',
    `🚀 تعداد موشک‌های شلیک‌شده: <b>${fired.toLocaleString('en-US')} فروند</b>`,
    '🛡️ وضعیت پدافند: <b>در انتظار واکنش شما</b>',
    '',
    `⏳ تا ${Math.max(1, Math.round(DEFENSE_WINDOW_SECONDS / 60))} دقیقه مهلت دارید واکنش نشان دهید؛ در غیر این صورت حمله بدون دفاع شما محاسبه می‌شود.`,
    'ℹ️ این مهلت 40 دقیقه‌ای از لحظهٔ ثبت حمله شروع شده و با خروج از ربات یا خاموش‌شدن گوشی متوقف نمی‌شود.',
    '',
  ].join('\n');
  const reactionKeyboard = [
    [{ text: REACTION_LABEL.air_defense, callback_data: `strike:react:${strikeId}:air_defense` }],
    [{ text: REACTION_LABEL.intercept, callback_data: `strike:react:${strikeId}:intercept` }, { text: REACTION_LABEL.jets, callback_data: `strike:react:${strikeId}:jets` }],
    [{ text: REACTION_LABEL.radar, callback_data: `strike:react:${strikeId}:radar` }, { text: REACTION_LABEL.counter, callback_data: `strike:react:${strikeId}:counter` }],
  ];

  await notify(db, {
    nationId: target.id,
    kind: 'war',
    title: '🚨 حمله موشکی به کشور شما',
    body: `${attacker.name} طی یک حمله ${fired.toLocaleString('en-US')} فروند مهمات شلیک کرد.`,
    data: { strikeId },
  });

  const defenderTg = await ownerTelegramId(db, target.id);
  if (defenderTg && env.BOT_TOKEN) {
    try {
      await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(defenderTg, alertText, { inline: reactionKeyboard });
    } catch (err) {
      console.error('[strike] پیام خصوصی مدافع ارسال نشد:', err instanceof Error ? err.message : err);
    }
  }

  // گزارش اولیه در کانال رسمی
  const equipmentList = resolved.map((r) => `${r.emoji} ${escapeHtml(r.nameFa)} × ${r.quantity.toLocaleString('en-US')}`).join('\n');
  await publishToChannel(db, env, {
    kind: 'war',
    title: '🚨 حمله موشکی گزارش شد!',
    body: [
      `کشور ${attacker.flag} <b>${escapeHtml(attacker.name)}</b> به کشور ${target.flag} <b>${escapeHtml(target.name)}</b> حملهٔ ${attackType === 'land' ? '🪖 زمینی' : attackType === 'naval' ? '🚢 دریایی' : '✈️ هوایی'} انجام داد.`,
      '',
      `🚀 تعداد موشک‌های شلیک‌شده: <b>${fired.toLocaleString('en-US')} فروند</b>`,
      '🛡️ وضعیت دفاع: <b>در انتظار واکنش مدافع</b>',
      '',
      '📰 سامانه دفاعی کشور هدف از حمله مطلع شده و فرصت واکنش دارد.',
    ].join('\n'),
    nationId: attacker.id,
    targetNationId: target.id,
  });

  await audit(db, { actor, action: 'strike.launch', targetType: 'strike', targetId: strikeId, after: { attackerId: attacker.id, targetId: target.id, fired } });

  return { strikeId, fired, deadline };
}

/** واکنش مدافع به حمله (فقط صاحب کشور هدف مجاز است) */
export async function reactToStrike(db: Db, env: Env, strikeId: number, ownerNationId: number, reaction: StrikeReaction) {
  const strike = await getStrike(db, strikeId);
  if (!strike) throw ApiError.notFound('عملیات یافت نشد.');
  if (strike.defender_nation_id !== ownerNationId) throw ApiError.forbidden('فقط صاحب کشور هدف می‌تواند واکنش نشان دهد.');
  if (strike.status !== 'pending') throw ApiError.conflict('این حمله قبلاً محاسبه شده است.');
  if (!REACTION_LABEL[reaction]) throw ApiError.validation('واکنش نامعتبر است.');
  if (nowSeconds() >= strike.reaction_deadline) {
    // مهلت ۴۰ دقیقه‌ای به پایان رسیده — واکنش پذیرفته نمی‌شود؛ نتیجه بر اساس تجهیزات/پدافند موجود محاسبه می‌شود
    const auto = await resolveStrike(db, env, strikeId);
    return { ...auto, alreadyResolved: true as const, lateAutoResolved: true as const };
  }
  return resolveStrike(db, env, strikeId, reaction);
}

export async function getStrike(db: Db, strikeId: number): Promise<StrikeRow | null> {
  const row = await db.first<StrikeRow>(sql`SELECT * FROM missile_strikes WHERE id = ${strikeId}`);
  if (!row) return null;
  return { ...row, missiles_fired: Number(row.missiles_fired) };
}

export async function listPendingStrikesForOwner(db: Db, nationId: number) {
  return db.all<StrikeRow>(sql`SELECT * FROM missile_strikes WHERE defender_nation_id = ${nationId} AND status = 'pending' ORDER BY created_at DESC LIMIT 5`);
}

/** محاسبه خودکار نتیجه حمله بر اساس واکنش (یا بدون دفاع پس از انقضای مهلت) و انتشار گزارش نهایی */
export async function resolveStrike(db: Db, env: Env, strikeId: number, forcedReaction?: StrikeReaction) {
  const strike = await getStrike(db, strikeId);
  if (!strike) throw ApiError.notFound('عملیات یافت نشد.');
  if (strike.status !== 'pending') return { alreadyResolved: true as const, strike };

  const at = nowSeconds();
  const reaction: StrikeReaction = forcedReaction ?? strike.reaction ?? 'none';
  const deadlinePassed = at >= strike.reaction_deadline;
  const auto = forcedReaction === undefined && reaction === 'none' && deadlinePassed;
  const fired = strike.missiles_fired;

  const attackerNation = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${strike.attacker_nation_id}`);
  const defenderNation = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${strike.defender_nation_id}`);
  if (!attackerNation || !defenderNation) throw ApiError.notFound('کشور درگیر یافت نشد.');

  // امتیاز دفاعی واقعی مدافع
  const equipment = safeParseEquipment(strike.equipment_json);
  const attackPower =
    equipment.reduce((sum, e) => sum + offensePowerOf(e) * e.quantity * typeMultiplier(strike.attack_type, e.categoryKey), 0) || fired * 10;
  const rng = mulberry32(strike.seed ^ 0xa53a9d11);
  const defenderInventory = await loadInventory(db, defenderNation.id);
  const defWeight = (cats: string[]) => defenderInventory.filter((i) => cats.includes(i.categoryKey)).reduce((s, i) => s + i.quantity, 0);

  // شانس رهگیری پایهٔ پدافند + پاداش نوع واکنش
  const defUnits = defenderInventory.reduce((s, i) => s + i.quantity, 0);
  const base = defUnits <= 0 ? 0.06 : Math.min(0.3, 0.08 + Math.log10(defUnits + 1) * 0.07);

  let reactionBonus = 0;
  let consumedNote = '';
  if (reaction === 'air_defense') {
    const have = defWeight(['ground_air_defense', 'naval_air_defense']);
    reactionBonus = have > 0 ? Math.min(0.4, 0.22 + Math.log10(have + 1) * 0.06) : 0.1;
    await consumeDefense(db, defenderNation.id, defenderInventory, ['ground_air_defense', 'naval_air_defense'], 0.06, at);
    consumedNote = 'پدافند هوایی درگیر شد';
  } else if (reaction === 'intercept') {
    const have = defWeight(['air_air_defense']);
    reactionBonus = have > 0 ? Math.min(0.55, 0.3 + Math.log10(have + 1) * 0.08) : 0.05;
    await consumeDefense(db, defenderNation.id, defenderInventory, ['air_air_defense'], 0.5, at);
    consumedNote = have > 0 ? 'موشک‌های رهگیر شلیک شدند' : 'موشکی رهگیر موجود نبود!';
  } else if (reaction === 'jets') {
    const have = defWeight(['fighters']);
    reactionBonus = have > 0 ? Math.min(0.35, 0.2 + Math.log10(have + 1) * 0.05) : 0.08;
    await consumeDefense(db, defenderNation.id, defenderInventory, ['fighters'], 0.15, at);
    consumedNote = 'جنگنده‌ها به پرواز درآمدند';
  } else if (reaction === 'radar') {
    const have = defWeight(['radars']);
    reactionBonus = have > 0 ? Math.min(0.3, 0.18 + Math.log10(have + 1) * 0.05) : 0.05;
    await consumeDefense(db, defenderNation.id, defenderInventory, ['radars'], 0.2, at);
    consumedNote = 'رادار فعال شد؛ دقت پدافند افزایش یافت';
  } else if (reaction === 'counter') {
    const have = defWeight(['fighters', 'missiles', 'rockets']);
    reactionBonus = have > 0 ? 0.15 : 0.05;
    await consumeDefense(db, defenderNation.id, defenderInventory, ['fighters', 'missiles', 'rockets'], 0.1, at);
    consumedNote = 'دستور ضدحمله صادر شد';
  } else {
    consumedNote = 'مدافع واکنشی نشان نداد («بدون دفاع» ثبت شد)';
  }

  let interceptChance = Math.min(0.9, Math.max(0.05, base + reactionBonus));
  if (reaction === 'counter') interceptChance = Math.min(interceptChance, 0.35);

  const intercepted = Math.min(fired, Math.round(fired * interceptChance * (0.85 + rng() * 0.3)));
  const hit = Math.max(0, fired - intercepted);

  // خسارات واقعی (هرگز بیشتر از موجودی مدافع نیست)
  const damageFrac = fired > 0 ? hit / fired : 0;
  const cashLost = Math.min(defenderNation.treasury, Math.round(defenderNation.treasury * (0.02 + 0.16 * damageFrac) * (0.8 + rng() * 0.4)));
  const ext = await ensureNationExt(db, defenderNation.id);
  const stocks = await db.all<{ resource_key: string; stock: number }>(
    sql`SELECT resource_key, stock FROM nation_resources WHERE nation_id = ${defenderNation.id} AND resource_key IN ('oil','iron','gold')`,
  );
  const stockMap = new Map(stocks.map((s) => [s.resource_key, Number(s.stock)]));
  const resLoss = (key: string) => Math.min(stockMap.get(key) ?? 0, Math.round((stockMap.get(key) ?? 0) * (0.03 + 0.22 * damageFrac) * (0.8 + rng() * 0.4)));
  const oilLost = resLoss('oil');
  const ironLost = resLoss('iron');
  const goldLost = resLoss('gold');
  const infraDamage = Math.min(0.5, (0.02 + 0.18 * damageFrac) * (0.8 + rng() * 0.4));
  let populationLost = 0;
  try {
    const pop = await populationState(db, defenderNation);
    populationLost = Math.round(pop.total * (0.004 + 0.05 * damageFrac) * (0.8 + rng() * 0.4));
  } catch {
    populationLost = 0;
  }
  const satisfactionCut = Math.round(3 + hit * 0.4);

  const at2 = nowSeconds();
  const stmts = [
    sql`UPDATE nations SET treasury = MAX(0, treasury - ${cashLost}), updated_at = ${at2} WHERE id = ${defenderNation.id}`,
    sql`UPDATE nation_economy SET war_loss_total = war_loss_total + ${cashLost}, updated_at = ${at2} WHERE nation_id = ${defenderNation.id}`,
    sql`UPDATE nation_state_ext
           SET infra_level = MAX(1, infra_level - ${Math.max(0, Math.floor(infraDamage * 3))}),
               satisfaction = MAX(5, satisfaction - ${satisfactionCut}),
               updated_at = ${at2}
         WHERE nation_id = ${defenderNation.id}`,
  ];
  if (oilLost > 0) stmts.push(sql`UPDATE nation_resources SET stock = MAX(0, stock - ${oilLost}), updated_at = ${at2} WHERE nation_id = ${defenderNation.id} AND resource_key = 'oil'`);
  if (ironLost > 0) stmts.push(sql`UPDATE nation_resources SET stock = MAX(0, stock - ${ironLost}), updated_at = ${at2} WHERE nation_id = ${defenderNation.id} AND resource_key = 'iron'`);
  if (goldLost > 0) stmts.push(sql`UPDATE nation_resources SET stock = MAX(0, stock - ${goldLost}), updated_at = ${at2} WHERE nation_id = ${defenderNation.id} AND resource_key = 'gold'`);
  await db.batch(stmts);

  const damageJson = JSON.stringify({ cashLost, oilLost, ironLost, goldLost, infraDamage: Math.round(infraDamage * 1000) / 10, populationLost, satisfactionCut, attackPower: Math.round(attackPower) });
  const defenseReport = [
    consumedNote,
    `رهگیری‌شده: ${intercepted.toLocaleString('en-US')} از ${fired.toLocaleString('en-US')} فروند (${Math.round((intercepted / Math.max(1, fired)) * 100)}٪)`,
  ].join(' — ');

  await db.run(
    sql`UPDATE missile_strikes
           SET reaction = ${reaction}, intercepted = ${intercepted}, hit = ${hit}, damage_json = ${damageJson},
               defense_report = ${defenseReport}, status = ${auto ? 'auto_resolved' : 'resolved'}, resolved_at = ${at2}
         WHERE id = ${strike.id}`,
  );

  // پیام نتیجه برای هر دو طرف (best effort)
  const hitPct = Math.round(damageFrac * 100);
  const resultLines = [
    `📊 <b>نتیجه عملیات موشکی</b>`,
    ``,
    `🚀 شلیک‌شده: <b>${fired.toLocaleString('en-US')} فروند</b>`,
    `🚫 رهگیری‌شده: <b>${intercepted.toLocaleString('en-US')} فروند</b>`,
    `💥 اصابت‌کرده: <b>${hit.toLocaleString('en-US')} فروند (${hitPct}٪)</b>`,
    ``,
    `🛡 عملکرد دفاعی: ${defenseReport}`,
    ``,
    `💥 خسارات وارده:`,
    `💰 پول ازدست‌رفته: <b>${cashLost.toLocaleString('en-US')}$</b>`,
    `🛢 نفت: <b>${Math.round(oilLost).toLocaleString('en-US')}</b> | 🔨 آهن: <b>${Math.round(ironLost).toLocaleString('en-US')}</b> | 🥇 طلا: <b>${Math.round(goldLost).toLocaleString('en-US')}</b>`,
    `🏭 خسارت زیرساختی: <b>${Math.round(infraDamage * 100)}٪</b>`,
    `☠️ تلفات: <b>${populationLost.toLocaleString('en-US')} نفر</b>`,
  ];
  const notifyOwner = async (nationId: number, title: string) => {
    await notify(db, { nationId, kind: 'war', title, body: `نتیجه حمله ${attackerNation.name} به ${defenderNation.name} ثبت شد.`, data: { strikeId: strike.id } });
    const tgId = await ownerTelegramId(db, nationId);
    if (tgId && env.BOT_TOKEN) {
      try {
        await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(tgId, resultLines.join('\n'));
      } catch (err) {
        console.error('[strike] پیام نتیجه ارسال نشد:', err instanceof Error ? err.message : err);
      }
    }
  };
  await notifyOwner(defenderNation.id, '🚨 نتیجه حمله به کشور شما');
  await notifyOwner(attackerNation.id, '📊 نتیجه عملیات شما');

  // گزارش نهایی در کانال رسمی
  const equipmentText = equipment.map((e) => `${e.emoji} ${escapeHtml(e.nameFa)} × ${e.quantity.toLocaleString('en-US')}`).join('\n');
  await publishToChannel(db, env, {
    kind: 'war',
    title: '🚀 گزارش نهایی برخورد موشکی',
    body: [
      `⚔️ مهاجم: ${attackerNation.flag} ${escapeHtml(attackerNation.name)}`,
      `🛡 هدف: ${defenderNation.flag} ${escapeHtml(defenderNation.name)}`,
      `🛡 لایه دفاعی درگیر: <b>${REACTION_LABEL[reaction].replace(/^\S+\s/, '')}</b>${reaction === 'none' ? ' («بدون دفاع» ثبت شد)' : ''}`,
      ``,
      `📊 آمار عملیات:`,
      `🚀 شلیک‌شده: <b>${fired.toLocaleString('en-US')} فروند</b>`,
      `🚫 رهگیری‌شده: <b>${intercepted.toLocaleString('en-US')} فروند</b>`,
      `💥 اصابت موفق: <b>${hit.toLocaleString('en-US')} فروند</b>`,
      ``,
      `🧨 تجهیزات استفاده‌شده:`,
      equipmentText,
      ``,
      `🛡 عملکرد دفاعی:`,
      defenseReport,
      ``,
      `💥 خسارات وارده:`,
      `💰 پول ازدست‌رفته: <b>${cashLost.toLocaleString('en-US')}$</b>`,
      `🛢 نفت ازدست‌رفته: <b>${Math.round(oilLost).toLocaleString('en-US')}</b>`,
      `🔨 آهن ازدست‌رفته: <b>${Math.round(ironLost).toLocaleString('en-US')}</b>`,
      `🥇 طلا ازدست‌رفته: <b>${Math.round(goldLost).toLocaleString('en-US')}</b>`,
      `🏭 خسارت زیرساختی: <b>${Math.round(infraDamage * 100)}٪</b>`,
      `⚰️ تلفات: <b>${populationLost.toLocaleString('en-US')} نفر</b>`,
    ].join('\n'),
    nationId: attackerNation.id,
    targetNationId: defenderNation.id,
  });

  // ضدحمله: آسیب کوچک به خزانه مهاجم + اعلان
  if (reaction === 'counter') {
    const counterDamage = Math.min(attackerNation.treasury, Math.round(attackerNation.treasury * 0.03));
    if (counterDamage > 0) {
      await db.batch([
        sql`UPDATE nations SET treasury = MAX(0, treasury - ${counterDamage}), updated_at = ${at2} WHERE id = ${attackerNation.id}`,
        sql`UPDATE nation_economy SET war_loss_total = war_loss_total + ${counterDamage}, updated_at = ${at2} WHERE nation_id = ${attackerNation.id}`,
      ]);
    }
  }

  return {
    alreadyResolved: false as const,
    strikeId: strike.id,
    reaction,
    fired,
    intercepted,
    hit,
    cashLost,
    oilLost,
    ironLost,
    goldLost,
    infraDamage: Math.round(infraDamage * 1000) / 10,
    populationLost,
  };
}

async function consumeDefense(db: Db, nationId: number, inventory: Awaited<ReturnType<typeof loadInventory>>, categories: string[], fraction: number, at: number) {
  const units = inventory.filter((i) => categories.includes(i.categoryKey) && i.quantity > 0);
  if (units.length === 0) return;
  const stmts = [];
  for (const u of units) {
    const consume = Math.max(1, Math.floor(u.quantity * fraction));
    stmts.push(sql`UPDATE nation_inventory SET quantity = MAX(0, quantity - ${consume}), updated_at = ${at} WHERE id = ${u.id}`);
  }
  await db.batch(stmts);
}

function safeParseEquipment(raw: string) {
  try {
    const parsed = JSON.parse(raw) as Array<{ nameFa: string; emoji: string; quantity: number; attackPoints?: number | null; categoryKey?: string | null }>;
    if (Array.isArray(parsed)) return parsed;
  } catch {
    /* ignore */
  }
  return [];
}

function offensePowerOf(e: { nameFa: string; quantity: number; attackPoints?: number | null }): number {
  return Number(e.attackPoints ?? 12);
}

/** cron/lazy: حملات pending که مهلتشان گذشته را بدون واکنش محاسبه کن */
export async function autoResolveDueStrikes(db: Db, env: Env, now = nowSeconds(), limit = 10): Promise<number> {
  const due = await db.all<{ id: number }>(
    sql`SELECT id FROM missile_strikes WHERE status = 'pending' AND reaction_deadline <= ${now} ORDER BY id LIMIT ${limit}`,
  );
  let done = 0;
  for (const s of due) {
    try {
      await resolveStrike(db, env, Number(s.id));
      done++;
    } catch (err) {
      console.error('[strike] خودکار-حل عملیات %s ناموفق:', s.id, err);
    }
  }
  return done;
}
