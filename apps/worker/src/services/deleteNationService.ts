import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { audit } from './auditService';
import { publishToChannel } from './channelService';
import { notify } from './notificationService';
import { TelegramApi, escapeHtml } from '../bot/telegram';
import type { Env } from '../types';

const postEnv = (env?: Partial<Env>): Env => (env ?? {}) as Env;

/**
 * حذف یک کشور از بازی (فقط ادمین):
 *  - مالک کشور قبل از حذف مطلع و هشدار داده می‌شود؛
 *  - کشور به حالت «dissolved» می‌رود → از فهرست انتخاب/حمله/تحریم/تجارت ناپدید می‌شود؛
 *  - رزرو کاتالوگ آن کشور آزاد می‌شود؛
 *  - جنگ‌های معلق متوقف می‌شود؛
 *  - خبر حذف در کانال رسمی منتشر می‌شود.
 */
export async function deleteNation(
  db: Db,
  actor: { userId: number; telegramId: number },
  nationIdRaw: unknown,
  env?: Partial<Env>,
): Promise<{ deletedId: number; name: string; flag: string; ownerWarned: boolean }> {
  const nationId = Math.floor(Number(nationIdRaw));
  if (!Number.isFinite(nationId) || nationId <= 0) throw ApiError.validation('کشور نامعتبر است.');
  const nation = await db.first<{ id: number; name: string; flag: string; owner_user_id: number | null; catalog_key: string | null; status: string }>(
    sql`SELECT id, name, flag, owner_user_id, catalog_key, status FROM nations WHERE id = ${nationId}`,
  );
  if (!nation) throw ApiError.notFound('کشوری با این شناسه یافت نشد.');
  if (nation.status === 'dissolved') throw ApiError.conflict('این کشور قبلاً حذف شده است.');

  const now = nowSeconds();
  let ownerWarned = false;

  // ۱) هشدار به مالک کشور (اگر دارد) — قبل از حذف
  if (nation.owner_user_id) {
    const owner = await db.first<{ id: number; telegram_user_id: number | null }>(
      sql`SELECT id, telegram_user_id FROM users WHERE id = ${nation.owner_user_id}`,
    );
    try {
      await notify(db, {
        nationId: nation.id,
        kind: 'admin',
        title: '⚠️ کشور شما از بازی حذف شد',
        body: `کشور ${nation.flag} ${nation.name} توسط مدیریت بازی به‌طور کامل از بازی حذف شد.`,
      });
    } catch (err) {
      console.error('[deleteNation] notify owner failed:', err instanceof Error ? err.message : err);
    }
    if (owner?.telegram_user_id && env?.BOT_TOKEN) {
      try {
        const tg = new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE);
        await tg.sendMessage(owner.telegram_user_id, `⚠️ کشور شما (${nation.flag} <b>${escapeHtml(nation.name)}</b>) توسط مدیریت از بازی حذف شد.`);
        ownerWarned = true;
      } catch (err) {
        console.error('[deleteNation] owner telegram warn failed:', err instanceof Error ? err.message : err);
      }
    } else {
      ownerWarned = true; // خودِ notify ذخیره شد — مالک حتماً در اپ می‌بیند
    }
  }

  // ۲) حذف از بازی + آزادسازی کاتالوگ + توقف جنگ‌های معلق — اتمیک
  await db.batch([
    sql`UPDATE nations SET status = 'dissolved', owner_user_id = NULL, updated_at = ${now} WHERE id = ${nation.id}`,
    sql`UPDATE nation_catalog SET owner_user_id = NULL, owner_nation_id = NULL, claimed_at = NULL
         WHERE owner_nation_id = ${nation.id}${nation.catalog_key ? sql` OR key = ${nation.catalog_key}` : sql``}`,
    sql`UPDATE wars SET status = 'stopped_by_admin', ended_at = ${now}
         WHERE status NOT IN ('ended','cancelled','stopped_by_admin')
           AND (attacker_nation_id = ${nation.id} OR defender_nation_id = ${nation.id})`,
    sql`UPDATE missile_strikes SET status = 'auto_resolved', resolved_at = ${now}
         WHERE status = 'pending' AND (attacker_nation_id = ${nation.id} OR defender_nation_id = ${nation.id})`,
  ]);

  await audit(db, {
    actor,
    action: 'nation.delete',
    targetType: 'nation',
    targetId: nation.id,
    after: { name: nation.name, flag: nation.flag, catalogKey: nation.catalog_key },
    reason: 'حذف کشور توسط مدیریت',
  });

  // ۳) اعلام در کانال رسمی
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '🗑️ کشوری از بازی حذف شد',
    body: [
      '🗑️ <b>حذف یک کشور از بازی</b>',
      '',
      `کشور ${nation.flag} <b>${escapeHtml(nation.name)}</b> به‌طور کامل از بازی حذف شد.`,
      '',
      '🌐 جهان بازی در حال تغییر است...',
    ].join('\n'),
    nationId: nation.id,
  }).catch((err) => console.error('[deleteNation] channel publish failed:', err instanceof Error ? err.message : err));

  return { deletedId: nation.id, name: nation.name, flag: nation.flag, ownerWarned };
}
