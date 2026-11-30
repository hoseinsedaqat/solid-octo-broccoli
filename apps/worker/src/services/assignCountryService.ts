import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import type { SettingsBundle } from '../core/settings';
import type { Env } from '../types';
import { createNation } from './nationService';
import { loadNationOwnedBy } from '../db/queries';
import { audit } from './auditService';
import { publishToChannel } from './channelService';
import { findCatalogByName } from './catalogService';
import { escapeHtml } from '../bot/telegram';

export interface AssignCountryInput {
  telegramId: number;
  countryName: string;
}

export interface AssignCountryResult {
  nationId: number;
  nationName: string;
  created: boolean;
  catalogKey: string | null;
  channelDelivered: boolean;
  user: { id: number; telegramId: number; firstName: string | null; username: string | null };
}

/**
 * «تعیین کشور بازیکن» (فقط ادمین) — مثلاً پس از پرداخت VIP:
 *  - بازیکنِ صاحبدار کشور → ممنوع (اختصاص کشور دوم جلوگیری می‌شود)؛
 *  - اگر نام واردشده با یک گزینهٔ کاتالوگ (مثلاً «هند») یکی باشد، همان رزرو می‌شود
 *    تا در فهرست انتخاب بازیکنان ناپدید شود؛
 *  - پس از ثبت موفق در دیتابیس، یک‌بار در کانال رسمی اعلام می‌شود.
 */
export async function determineCountry(
  db: Db,
  actor: { userId: number; telegramId: number; role: string },
  input: AssignCountryInput,
  settings: SettingsBundle,
  env?: Partial<Env>,
  now = nowSeconds(),
): Promise<AssignCountryResult> {
  const telegramId = Math.floor(Number(input.telegramId));
  if (!Number.isFinite(telegramId) || telegramId <= 0) throw ApiError.validation('آیدی عددی نامعتبر است.');
  const countryName = String(input.countryName ?? '').trim();
  if (countryName.length < 3) throw ApiError.validation('نام کشور باید دست‌کم ۳ نویسه باشد.');
  if (countryName.length > 30) throw ApiError.validation('نام کشور حداکثر ۳۰ نویسه می‌تواند باشد.');

  const user = await db.first<{ id: number; telegram_user_id: number; first_name: string | null; username: string | null }>(
    sql`SELECT id, telegram_user_id, first_name, username FROM users WHERE telegram_user_id = ${telegramId}`,
  );
  if (!user) throw ApiError.notFound('بازیکنی با این آیدی یافت نشد.');

  const owned = await loadNationOwnedBy(db, user.id);
  if (owned) {
    throw ApiError.conflict(`این بازیکن قبلاً کشور «${owned.name}» را دارد و امکان اختصاص کشور دوم وجود ندارد.`);
  }

  // تطبیق با کاتالوگ (هم برای VIPها پس از تأیید پرداخت، هم برای کشورهای عادی/متوسط/گروهک‌ها)
  const match = await findCatalogByName(db, countryName);
  if (match?.owner_user_id) {
    throw ApiError.conflict('این کشور/گروهک قبلاً توسط بازیکن دیگری انتخاب یا اختصاص یافته است.');
  }
  let reservedKey: string | null = null;
  if (match) {
    const reserved = await db.run(
      sql`UPDATE nation_catalog SET owner_user_id = ${user.id}, claimed_at = ${now}
           WHERE key = ${match.key} AND owner_user_id IS NULL`,
    );
    if (Number(reserved.meta?.changes ?? 0) !== 1) {
      throw ApiError.conflict('این کشور/گروهک همین لحظه توسط فرد دیگری اختصاص یافت.');
    }
    reservedKey = match.key;
  }

  const flag = match?.flag ?? '🏳️';
  const leaderName = (user.first_name ?? '').trim() || 'فرمانده';
  let nationId: number;
  try {
    const result = await createNation(
      db,
      { userId: user.id, telegramId: Number(user.telegram_user_id) },
      { name: countryName, leaderName, flag },
      settings,
      { catalogKey: reservedKey },
    );
    nationId = result.nationId;
    if (reservedKey) {
      await db.batch([
        sql`UPDATE nation_catalog SET owner_nation_id = ${nationId} WHERE key = ${reservedKey}`,
        sql`UPDATE nations SET catalog_key = ${reservedKey}, updated_at = ${now} WHERE id = ${nationId}`,
      ]);
    }
  } catch (err) {
    if (reservedKey) {
      await db.run(
        sql`UPDATE nation_catalog SET owner_user_id = NULL, owner_nation_id = NULL, claimed_at = NULL
             WHERE key = ${reservedKey} AND owner_user_id = ${user.id}`,
      );
    }
    throw err;
  }

  await audit(db, {
    actor,
    action: 'admin.assign_country',
    targetType: 'nation',
    targetId: nationId,
    before: { telegramId, previousName: null },
    after: { telegramId, name: countryName, catalogKey: reservedKey },
    reason: `تعیین کشور بازیکن توسط ادمین: ${countryName}`,
  });

  // انتشار در کانال رسمی — فقط پس از ثبت موفق در دیتابیس و دقیقاً یک‌بار
  const mention = user.username ? `@${user.username}` : (user.first_name ?? '').trim() || String(telegramId);
  let channelDelivered = false;
  try {
    const pub = await publishToChannel(db, (env ?? {}) as Env, {
      kind: 'news',
      title: 'اختصاص کشور جدید',
      body: [
        `کشور ${flag} <b>${escapeHtml(countryName)}</b> به ${escapeHtml(mention)} اختصاص یافت!`,
        '',
        'برای این فرمانده در فصل جدید آرزوی موفقیت و پیروزی‌های بزرگ داریم!',
      ].join('\n'),
      nationId,
    });
    channelDelivered = pub.delivered;
  } catch (err) {
    // ثبت در دیتابیس موفق بود؛ شکست کانال نباید عملیات را Fail کند
    console.error('[admin] اعلام اختصاص کشور در کانال ناموفق بود:', err instanceof Error ? err.message : err);
  }

  return {
    nationId,
    nationName: countryName,
    created: true,
    catalogKey: reservedKey,
    channelDelivered,
    user: { id: Number(user.id), telegramId, firstName: user.first_name, username: user.username },
  };
}

/** «تعیین کشور بازیکن» نسخهٔ دیتابیسی: اختصاص یک کشورِ ثبت‌شدهٔ بدون مالک به بازیکن */
export async function assignExistingNation(
  db: Db,
  actor: { userId: number; telegramId: number; role: string },
  input: { telegramId: number; nationId: number },
  env?: Partial<Env>,
) {
  const telegramId = Math.floor(Number(input.telegramId));
  const nationId = Math.floor(Number(input.nationId));
  if (!Number.isFinite(telegramId) || telegramId <= 0) throw ApiError.validation('آیدی عددی نامعتبر است.');
  if (!Number.isFinite(nationId) || nationId <= 0) throw ApiError.validation('کشور نامعتبر است.');

  const user = await db.first<{ id: number; telegram_user_id: number; first_name: string | null; username: string | null }>(
    sql`SELECT id, telegram_user_id, first_name, username FROM users WHERE telegram_user_id = ${telegramId}`,
  );
  if (!user) throw ApiError.notFound('بازیکنی با این آیدی یافت نشد.');
  const owned = await loadNationOwnedBy(db, user.id);
  if (owned) throw ApiError.conflict(`این بازیکن قبلاً کشور «${owned.name}» را دارد.`);

  const nation = await db.first<{ id: number; name: string; flag: string; owner_user_id: number | null; catalog_key: string | null; status: string }>(
    sql`SELECT id, name, flag, owner_user_id, catalog_key, status FROM nations WHERE id = ${nationId}`,
  );
  if (!nation) throw ApiError.notFound('کشور یافت نشد.');
  if (nation.status === 'dissolved') throw ApiError.conflict('این کشور از بازی حذف شده است.');
  if (nation.owner_user_id) throw ApiError.conflict('این کشور مالک دارد.');

  const now = nowSeconds();
  if (nation.catalog_key) {
    const cat = await db.first<{ owner_user_id: number | null }>(
      sql`SELECT owner_user_id FROM nation_catalog WHERE key = ${nation.catalog_key}`,
    );
    if (cat?.owner_user_id) throw ApiError.conflict('این کشور در کاتالوگ رزرو شده است.');
    await db.run(
      sql`UPDATE nation_catalog SET owner_user_id = ${user.id}, owner_nation_id = ${nation.id}, claimed_at = ${now} WHERE key = ${nation.catalog_key}`,
    );
  }
  await db.run(sql`UPDATE nations SET owner_user_id = ${user.id}, updated_at = ${now} WHERE id = ${nation.id} AND owner_user_id IS NULL`);
  await audit(db, {
    actor,
    action: 'nation.assign',
    targetType: 'nation',
    targetId: nation.id,
    after: { telegramId, nationId: nation.id, name: nation.name },
    reason: 'اختصاص کشور از پنل مدیریت',
  });
  const name = nation.name;
  const flag = nation.flag;
  let delivered = false;
  try {
    const pub = await publishToChannel(db, (env ?? {}) as Env, {
      kind: 'news',
      title: '🏴 تعیین کشور برای بازیکن',
      body: `${flag} کشور <b>${escapeHtml(name)}</b> توسط مدیریت بازی به بازیکن جدیدی اختصاص داده شد.`,
      nationId: nation.id,
    });
    delivered = Boolean(pub);
  } catch (err) {
    console.error('[assignExistingNation] channel publish failed:', err instanceof Error ? err.message : err);
  }
  return { nationId: nation.id, nationName: name, flag, user, channelDelivered: delivered };
}
