/**
 * «نوع عملیات قلعه‌ای/نظامی» — انتخاب نوع حمله قبل از انتخاب هدف، طبق مشخصات.
 * منبع واحد حقیقت اکنون «@ww/shared/attack» است؛ این فایل برای سازگاری importهای قدیمی نگه داشته شده است.
 */
import { typeMultiplier } from '@ww/shared';

export {
  type AttackType,
  ATTACK_CATEGORY_MAP,
  ATTACK_TYPE_MULTIPLIER,
  ATTACK_TYPES,
  ATTACK_TYPE_FLAGS,
  normalizeAttackType,
  attackCategoryAllowed,
  typeMultiplier,
  attackTypeLabelFa,
  attackTypeNameFa,
} from '@ww/shared';
export { typeMultiplier as typeMultiplierFor } from '@ww/shared';

/** قدرت حملهٔ تخمینی برای پیش‌نمایش — با موتور resolveStrike هم‌فرمول: هر واحد attackPoints ?? ۱۲، ضرب در ضریب نوع عملیات */
export const previewAttackPower = (type: string | undefined | null, entries: { categoryKey: string; quantity: number; attackPoints?: number | null }[]): number =>
  Math.round(entries.reduce((sum, e) => sum + Number(e.attackPoints ?? 12) * e.quantity * typeMultiplier(type, e.categoryKey), 0));
