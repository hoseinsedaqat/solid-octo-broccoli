import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { audit } from './auditService';
import { publishToChannel } from './channelService';
import { TelegramApi, escapeHtml } from '../bot/telegram';
import type { Env } from '../types';

const postEnv = (env?: Partial<Env>): Env => (env ?? {}) as Env;

/** پیام دقیق «حذف موفق» — طبق مشخصات */
export const NATION_DELETED_SUCCESS_TEXT =
  'کشور با موفقیت حذف شد!\n\nتمام اطلاعات، دارایی‌ها و پیشرفت‌های کشور پاک شد.\nمدیر کشور می‌تواند بازی را از ابتدا شروع کند.';

/**
 * «حذف کامل کشور» (فقط ادمین) — طبق مشخصات:
 *  ۱) تمام اطلاعات کشور از دیتابیس حذف می‌شود (هارد حذف)؛
 *  ۲) تمام دارایی‌ها: دلار، منابع، تجهیزات، کارخانه‌ها، معادن، سازه‌ها — همه پاک می‌شوند؛
 *  ۳) اقتصاد/جمعیت/رضایت/درآمد/پروژه‌ها پاک می‌شوند؛
 *  ۴) جنگ‌ها و خسارات مربوط به کشور پاک می‌شوند؛
 *  ۵) مالکیت کشور از مدیر گرفته می‌شود؛
 *  ۶) پرچم «needs_nation_reset» برای مدیر قبلی فعال می‌شود → تا انتخاب کشور جدید به بازی دسترسی ندارد؛
 *  ۷) کشور دوباره در فهرست کشورهای آزاد کاتالوگ برای انتخاب قرار می‌گیرد؛
 *  ۸) مدیر قبلی می‌تواند دوباره وارد شود و کشور جدیدی انتخاب کند؛
 * نکته: فقط اطلاعات بازی مدیر پاک می‌شود — شناسهٔ تلگرام و حساب اصلی او دست‌نخورده می‌ماند.
 */
export async function deleteNation(
  db: Db,
  actor: { userId: number; telegramId: number },
  nationIdRaw: unknown,
  env?: Partial<Env>,
): Promise<{ deletedId: number; name: string; flag: string; ownerWarned: boolean; ownerUserId: number | null }> {
  const nationId = Math.floor(Number(nationIdRaw));
  if (!Number.isFinite(nationId) || nationId <= 0) throw ApiError.validation('کشور نامعتبر است.');
  const nation = await db.first<{
    id: number;
    name: string;
    flag: string;
    owner_user_id: number | null;
    catalog_key: string | null;
    status: string;
  }>(
    sql`SELECT id, name, flag, owner_user_id, catalog_key, status FROM nations WHERE id = ${nationId}`,
  );
  if (!nation) throw ApiError.notFound('کشوری با این شناسه یافت نشد.');

  const now = nowSeconds();
  let ownerWarned = false;
  const ownerUserId = nation.owner_user_id;

  // ۱) هشدار به مالک کشور (اگر دارد) — قبل از حذف کامل اطلاعات
  //    شناسه‌های تلگرام هرگز حذف/مسدود نمی‌شوند؛ فقط اطلاعات بازی پاک می‌شود.
  if (ownerUserId) {
    const owner = await db.first<{ id: number; telegram_user_id: number | null }>(
      sql`SELECT id, telegram_user_id FROM users WHERE id = ${ownerUserId}`,
    );
    // نکته: اطلاع‌رسانی داخل بازی از جدول notifications استفاده نمی‌شود چون با CASCADE همراه ملت پاک می‌شود.
    // هشدار به مالک فقط از مسیر پیام خصوصی تلگرام ارسال می‌شود (اگر ربات در دسترس باشد).
    if (owner?.telegram_user_id && env?.BOT_TOKEN) {
      try {
        const tg = new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE);
        await tg.sendMessage(
          owner.telegram_user_id,
          `⚠️ کشور شما (${nation.flag} <b>${escapeHtml(nation.name)}</b>) توسط مدیریت از بازی حذف شد.\n\n${NATION_DELETED_SUCCESS_TEXT}`,
        );
        ownerWarned = true;
      } catch (err) {
        console.error('[deleteNation] owner telegram warn failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  // ۲) پاک‌سازی کامل — ترتیب مهم است:
  //    اول تراکنش‌ها (RESTRICT) و تراکنش‌اقلام، بعد آزادسازی کاتالوگ، پاک‌کردن ردیف ملت (بقیه با CASCADE پاک می‌شوند)،
  //    فعال‌سازی پرچم بازنشانی برای مدیر قبلی.
  const catalogFree = nation.catalog_key
    ? sql`UPDATE nation_catalog SET owner_user_id = NULL, owner_nation_id = NULL, claimed_at = NULL
           WHERE owner_nation_id = ${nation.id} OR key = ${nation.catalog_key}`
    : sql`UPDATE nation_catalog SET owner_user_id = NULL, owner_nation_id = NULL, claimed_at = NULL
           WHERE owner_nation_id = ${nation.id}`;
  const statements = [
    sql`DELETE FROM transaction_items WHERE transaction_id IN (SELECT id FROM transactions WHERE nation_id = ${nation.id})`,
    sql`DELETE FROM transactions WHERE nation_id = ${nation.id}`,
    catalogFree,
    // پروژه‌های در حال ساخت و بقیهٔ زنجیرهٔ جدول‌ها با ON DELETE CASCADE هنگام حذف ملت پاک می‌شوند
    sql`DELETE FROM nations WHERE id = ${nation.id}`,
  ];
  if (ownerUserId) {
    statements.push(sql`DELETE FROM bot_flow_states WHERE user_id = ${ownerUserId}`);
    statements.push(sql`UPDATE users SET needs_nation_reset = 1 WHERE id = ${ownerUserId}`);
  }
  await db.batch(statements);

  await audit(db, {
    actor,
    action: 'nation.delete',
    targetType: 'nation',
    targetId: nation.id,
    after: { name: nation.name, flag: nation.flag, catalogKey: nation.catalog_key, ownerUserId, fullWipe: true },
    reason: 'حذف کامل کشور توسط مدیریت',
  });

  // ۳) اعلام در کانال رسمی
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '🗑️ کشوری از بازی حذف شد',
    body: [
      '🗑️ <b>حذف کامل یک کشور از بازی</b>',
      '',
      `کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> به‌طور کامل از بازی حذف شد و مدیریت آن به صاحبش بازگردانده نخواهد شد.`,
      '',
      '🌐 جهان بازی در حال تغییر است...',
    ].join('\n'),
    // ردیف کشور دیگر وجود ندارد — اطلاعیه بدون FK ملی ثبت می‌شود
  }).catch((err) => console.error('[deleteNation] channel publish failed:', err instanceof Error ? err.message : err));

  return { deletedId: nation.id, name: nation.name, flag: nation.flag, ownerWarned, ownerUserId };
}
