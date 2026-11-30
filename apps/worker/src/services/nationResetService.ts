import type { Db } from '../core/db';
import { sql } from '../core/sql';

/** متن دقیق پیام بازداری — طبق مشخصات */
export const NEEDS_NATION_RESET_TEXT =
  'هنوز کشوری انتخاب نکرده‌اید!\n\nبرای شروع دوباره بازی، ابتدا کشور یا گروهک خود را انتخاب کنید.';

/** مشخصات درخواست: آیا کاربر «در انتظار انتخاب مجدد کشور» است؟ */
export async function needsNationReset(db: Db, userId: number): Promise<boolean> {
  try {
    const row = await db.first<{ needs_nation_reset: number }>(
      sql`SELECT needs_nation_reset FROM users WHERE id = ${userId}`,
    );
    return Number(row?.needs_nation_reset ?? 0) === 1;
  } catch {
    // ستون هنوز روی دیتابیس اعمال نشده → رفتار قدیمی (بازی عادی) حفظ شود، نه کرش
    return false;
  }
}

export async function clearNeedsNationReset(db: Db, userId: number): Promise<void> {
  await db
    .run(sql`UPDATE users SET needs_nation_reset = 0 WHERE id = ${userId}`)
    .catch((err) => console.error('[nationReset] clear flag failed:', err instanceof Error ? err.message : err));
}

/** اگر کاربر اکنون یک کشور فعال دارد، پرچم بازنشانی را پاک کن و true برگردان (خودترمیمی) */
export async function clearNeedsNationResetIfOwnsNation(db: Db, userId: number): Promise<boolean> {
  const owned = await db.first<{ id: number }>(
    sql`SELECT id FROM nations WHERE owner_user_id = ${userId} AND status = 'active' LIMIT 1`,
  );
  if (!owned) return false;
  await clearNeedsNationReset(db, userId);
  return true;
}
