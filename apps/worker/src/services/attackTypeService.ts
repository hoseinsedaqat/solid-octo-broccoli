/**
 * «نوع عملیات قلعه‌ای/نظامی» — انتخاب نوع حمله قبل از انتخاب هدف، طبق مشخصات.
 * منبع واحد حقیقت برای نقشهٔ دسته‌ها و ضریب‌ها؛ هم در ربات (UI) و هم در موتور نتیجهٔ حمله استفاده می‌شود.
 */

export type AttackType = 'land' | 'air' | 'naval';

/**
 * کدام دسته‌های تجهیزات برای هر نوع عملیات قابل تعهد هستند:
 *  - زمینی: تانک‌ها، نفربرها (خودروهای زرهی)، سربازها (پیاده‌نظام)، توپخانه، راکت‌ها (موشک‌های زمینی)
 *  - هوایی: جنگنده‌ها، هلیکوپترها (بالگردهای رزمی)، پهپادها (پهپادهای رزمی)، موشک‌ها (موشک‌های کروز؛ بمب‌افکن دستهٔ جدا ندارد)
 *  - دریایی: ناوها (ناو هواپیمابر/ناوشکن/ناوچه از قالب‌های «ناو»)، زیردریایی‌ها، موشک‌ها (ضدکشتی)
 */
export const ATTACK_CATEGORY_MAP: Record<AttackType, string[]> = {
  land: ['tanks', 'apc', 'soldiers', 'artillery', 'rockets'],
  air: ['fighters', 'helicopters', 'drones', 'missiles'],
  naval: ['ships', 'submarines', 'missiles'],
};

export const attackCategoryAllowed = (type: AttackType, categoryKey: string): boolean =>
  ATTACK_CATEGORY_MAP[type].includes(categoryKey);

/** ضریب اثربخشی هر دسته در هر نوع عملیات (تجهیزات نامرتبط ضعیف‌تر عمل می‌کنند؛ پیش‌فرض ۱) */
export const ATTACK_TYPE_MULTIPLIER: Record<AttackType, Record<string, number>> = {
  land: { tanks: 1.5, apc: 1.2, soldiers: 1.3, artillery: 1.5, rockets: 1.2 },
  air: { fighters: 1.5, helicopters: 1.3, drones: 1.4, missiles: 1.5, transport_aircraft: 0.8 },
  naval: { ships: 1.5, submarines: 1.5, missiles: 1.3 },
};

export const normalizeAttackType = (value: unknown): AttackType | null =>
  value === 'land' || value === 'air' || value === 'naval' ? value : null;

export const typeMultiplier = (type: string | undefined | null, categoryKey: string | null | undefined): number => {
  const t = normalizeAttackType(type);
  if (!t || !categoryKey) return 1;
  return ATTACK_TYPE_MULTIPLIER[t][categoryKey] ?? 1;
};

/** ضریب نوع عملیات برای یک دسته — برای موتور حمله؛ fallback ۱ */
export const typeMultiplierFor = typeMultiplier;

/** برچسب فارسی نوع عملیات */
export const attackTypeLabelFa = (type: string | undefined | null): string =>
  normalizeAttackType(type) === 'land' ? '🪖 زمینی' : normalizeAttackType(type) === 'naval' ? '🚢 دریایی' : '✈️ هوایی';

/** قدرت حملهٔ تخمینی برای پیش‌نمایش — با موتور resolveStrike هم‌فرمول: هر واحد attackPoints ?? ۱۲، ضرب در ضریب نوع عملیات */
export const previewAttackPower = (type: string | undefined | null, entries: { categoryKey: string; quantity: number; attackPoints?: number | null }[]): number =>
  Math.round(entries.reduce((sum, e) => sum + Number(e.attackPoints ?? 12) * e.quantity * typeMultiplier(type, e.categoryKey), 0));
