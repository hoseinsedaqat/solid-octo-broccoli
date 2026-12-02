/**
 * «📉 مدیریت درصد خسارت کشورها» — پنل اختصاصی مدیر.
 *
 * قانون‌ها (طبق مشخصات):
 *  - درصد خسارت هر کشور جداگانه در nations.damage_percent ذخیره می‌شود (در طول ری‌استارت باقی می‌ماند)
 *  - بازهٔ ۰ تا ۱۰۰ — هرگز کمتر یا بیشتر نمی‌شود
 *  - ۰٪ «سالم» · ۱–۵۰٪ «پایدار» · ۵۱–۹۹٪ «در حال مقاومت» · ۱۰۰٪ «فتح شده» (conquered_at ثبت می‌شود)
 *  - با عبور از مرز ۱۰۰ (از کمتر از ۱۰۰)، «کشور … به ۱۰۰٪ خسارت رسید!» منتشر/اطلاع داده می‌شود
 *  - فقط مدیر (ادمین/سوپر مدیریت) اجازهٔ تغییر دارد — اجرای تغییر فقط پس از تأیید با دکمهٔ «تأیید تغییرات»
 */
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import type { Db } from '../core/db';
import type { Env } from '../types';

export type DamageAction = 'inc' | 'dec' | 'set' | 'reset';

export function nationConditionFa(damage: number): string {
  const d = Math.max(0, Math.min(100, Math.floor(Number(damage) || 0)));
  if (d >= 100) return 'فتح شده';
  if (d >= 51) return 'در حال مقاومت';
  if (d >= 1) return 'پایدار';
  return 'سالم';
}

export function nationConditionEmoji(damage: number): string {
  const d = Math.max(0, Math.min(100, Math.floor(Number(damage) || 0)));
  if (d >= 100) return '🏴';
  if (d >= 51) return '🟠';
  if (d >= 1) return '🟡';
  return '🟢';
}

export interface DamageNationRow {
  id: number;
  name: string;
  flag: string;
  status: string;
  damage_percent: number;
  conquered_at: number | null;
}

/** فهرست کشورهای فعال و کشورهای در حال جنگ — برای پنل مدیر */
export async function listDamageReport(db: Db): Promise<DamageNationRow[]> {
  const rows = await db.all<DamageNationRow>(
    sql`SELECT id, name, flag, status, COALESCE(damage_percent, 0) AS damage_percent, conquered_at
          FROM nations WHERE status IN ('active', 'at_war')
         ORDER BY damage_percent DESC, name COLLATE NOCASE ASC`,
  );
  return rows.map((r) => ({ ...r, damage_percent: Math.max(0, Math.min(100, Number(r.damage_percent) || 0)) }));
}

export async function nationDamageRow(db: Db, nationId: number): Promise<DamageNationRow | null> {
  const row = await db.first<DamageNationRow>(
    sql`SELECT id, name, flag, status, COALESCE(damage_percent, 0) AS damage_percent, conquered_at
          FROM nations WHERE id = ${nationId} AND status IN ('active', 'at_war')`,
  );
  return row ? { ...row, damage_percent: Math.max(0, Math.min(100, Number(row.damage_percent) || 0)) } : null;
}

export interface DamageApplyResult {
  nationId: number;
  name: string;
  flag: string;
  prev: number;
  next: number;
  action: DamageAction;
  /** true فقط وقتی قبلاً < ۱۰۰ بوده و حالا به ۱۰۰ رسیده */
  becameConquest: boolean;
}

/** اعمال تغییر خسارت — فراخوانی فقط پس از فشردن «تأیید تغییرات» */
export async function applyDamageChange(
  db: Db,
  nationId: number,
  action: DamageAction,
  value: number | null,
): Promise<DamageApplyResult> {
  if (!['inc', 'dec', 'set', 'reset'].includes(action)) throw new Error('عملیات خسارت نامعتبر است.');
  if (action !== 'reset' && (value === null || !Number.isSafeInteger(value) || ((action === 'inc' || action === 'dec') && value < 0))) {
    throw new Error('درصد خسارت نامعتبر است.');
  }
  // Compare-and-swap prevents two admins' simultaneous edits from silently
  // overwriting one another or publishing the same conquest transition twice.
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await nationDamageRow(db, nationId);
    if (!row) throw new Error('کشور یافت نشد.');
    const prev = Math.max(0, Math.min(100, Math.floor(row.damage_percent)));
    let next: number;
    if (action === 'reset') next = 0;
    else if (action === 'set') next = Number(value);
    else if (action === 'inc') next = prev + Number(value);
    else next = prev - Number(value);
    next = Math.max(0, Math.min(100, next));
    const now = nowSeconds();
    const becameConquest = prev < 100 && next === 100;
    const conqueredAt = next === 100 ? (prev === 100 ? row.conquered_at ?? now : now) : null;
    const updated = await db.first<{ id: number }>(
      sql`UPDATE nations SET damage_percent = ${next}, conquered_at = ${conqueredAt}, updated_at = ${now}
           WHERE id = ${nationId} AND status IN ('active', 'at_war') AND damage_percent = ${prev} RETURNING id`,
    );
    if (updated) return { nationId, name: row.name, flag: row.flag, prev, next, action, becameConquest };
  }
  throw new Error('خسارت هم‌زمان تغییر کرد؛ دوباره تلاش کنید.');
}

/** متن دقیق پیام رسیدن به ۱۰۰٪ طبق مشخصات */
export function conquestMessageFa(nationName: string): { title: string; body: string } {
  return {
    title: `کشور ${nationName} به ۱۰۰٪ خسارت رسید!`,
    body: ['وضعیت: کشور فتح شد.', 'عملیات نظامی با موفقیت به پایان رسید!'].join('\n'),
  };
}
