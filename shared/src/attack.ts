/**
 * «نوع عملیات نظامی» — تنها منبع حقیقت برای ربات، مینی‌اپ و بک‌اند.
 * زمینی/هوایی/دریایی؛ کدام دسته‌های تجهیزات در هر نوع عملیات قابل تعهد هستند.
 */

export type AttackType = 'land' | 'air' | 'naval';

export const ATTACK_TYPES: readonly AttackType[] = ['land', 'air', 'naval'];

/** پرچم «کنترل وضعیت جنگ‌ها» متناظر با هر نوع عملیات */
export const ATTACK_TYPE_FLAGS: Record<AttackType, 'groundAttackEnabled' | 'airAttackEnabled' | 'navalAttackEnabled'> = {
  land: 'groundAttackEnabled',
  air: 'airAttackEnabled',
  naval: 'navalAttackEnabled',
};

export const ATTACK_CATEGORY_MAP: Record<AttackType, string[]> = {
  land: ['tanks', 'apc', 'soldiers', 'artillery', 'rockets'],
  air: ['fighters', 'helicopters', 'drones', 'missiles'],
  naval: ['ships', 'submarines', 'missiles'],
};

export const ATTACK_TYPE_MULTIPLIER: Record<AttackType, Record<string, number>> = {
  land: { tanks: 1.5, apc: 1.2, soldiers: 1.3, artillery: 1.5, rockets: 1.2 },
  air: { fighters: 1.5, helicopters: 1.3, drones: 1.4, missiles: 1.5, transport_aircraft: 0.8 },
  naval: { ships: 1.5, submarines: 1.5, missiles: 1.3 },
};

export const normalizeAttackType = (value: unknown): AttackType | null =>
  value === 'land' || value === 'air' || value === 'naval' ? value : null;

export const attackCategoryAllowed = (type: AttackType, categoryKey: string): boolean =>
  ATTACK_CATEGORY_MAP[type].includes(categoryKey);

export const typeMultiplier = (type: string | undefined | null, categoryKey: string | null | undefined): number => {
  const t = normalizeAttackType(type);
  if (!t || !categoryKey) return 1;
  return ATTACK_TYPE_MULTIPLIER[t][categoryKey] ?? 1;
};

/** برچسب فارسی نوع عملیات (آیکون + نام) */
export const attackTypeLabelFa = (type: string | undefined | null): string =>
  normalizeAttackType(type) === 'land' ? '🪖 زمینی' : normalizeAttackType(type) === 'naval' ? '🚢 دریایی' : '✈️ هوایی';

/** نام فارسی کوتاه بدون آیکون (برای دکمه‌ها) */
export const attackTypeNameFa = (type: string | undefined | null): string =>
  normalizeAttackType(type) === 'land' ? 'زمینی' : normalizeAttackType(type) === 'naval' ? 'دریایی' : 'هوایی';

/**
 * «رسانهٔ حمله» — هر نوع عملیات، GIF/تصویر مخصوص همان نوع را دارد؛ هرگز تصادفی یا نامرتبط.
 * فایل‌ها همراه فرانت داخل خود بازی سرو می‌شوند (از مسیر ریشهٔ عمومی)، بنابراین با تلگرام
 * از طریق همان سرور بازی ارسال می‌شوند و به لینک‌های خارجی وابسته نیستند.
 * اگر MEDIA_BASE_URL/PUBLIC_BASE_URL تنظیم نباشد ربات بدون تصویر (فقط متن) ارسال می‌کند.
 */
export const ATTACK_MEDIA: Record<AttackType, { scene: string; advance: string }> = {
  land: { scene: '/media/attack-ground.jpg', advance: '/media/soldier-advance.jpg' },
  air: { scene: '/media/attack-air.jpg', advance: '/media/soldier-advance.jpg' },
  naval: { scene: '/media/attack-naval.jpg', advance: '/media/soldier-advance.jpg' },
};

/** مسیر پیش‌نمایش اختصاصی ساختمانِ «شهر اختصاصی» (آسمان‌خراش خط ساحلی خلیج فارس) */
export const CITY_PREVIEW_MEDIA = '/media/city-preview.jpg';
