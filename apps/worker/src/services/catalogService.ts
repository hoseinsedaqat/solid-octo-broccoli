import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import type { SettingsBundle } from '../core/settings';
import { createNation } from './nationService';

export type CatalogTier = 'vip' | 'medium' | 'regular' | 'group';
export type CatalogTierOrCustom = CatalogTier | 'custom';

export interface CatalogEntry {
  key: string;
  name_fa: string;
  flag: string;
  tier: CatalogTier;
  sort_order: number;
  price_toman: number | null;
  owner_user_id: number | null;
  owner_nation_id: number | null;
  claimed_at: number | null;
}

export interface CatalogTarget {
  nationId: number;
  name: string;
  flag: string;
  tier: CatalogTierOrCustom;
  sort_order: number;
}

/** آیدی تماس برای خرید کشورهای VIP (طبق مشخصات محصول؛ بدون تغییر) */
export const VIP_CONTACT = '@Reza_78991';

export const TIER_LABEL_FA: Record<CatalogTier, string> = {
  vip: 'کشور VIP',
  medium: 'کشور متوسط',
  regular: 'کشور معمولی',
  group: 'گروهک',
};

export const TIER_ORDER: Record<CatalogTierOrCustom, number> = {
  vip: 0,
  medium: 1,
  regular: 2,
  group: 3,
  custom: 4,
};

/** شرح مستقل هر گروهک (صفحهٔ مشخصات گروهک‌ها) — لحن بازی‌گونه و اطلاعاتی */
export const GROUP_INFO: Record<string, { title: string; lines: string[] }> = {
  grp_isis: {
    title: 'گروهک داعش',
    lines: [
      'گروهک تکفیریِ سلفی؛ در سال‌های ۲۰۱۴ تا ۲۰۱۹ بخش‌های بزرگی از عراق و سوریه را در اختیار داشت.',
      'با اعلام «خلافت» و حمله‌های تروریستی بین‌المللی شناخته می‌شود و از آن به‌عنوان خشن‌ترین گروه فعال نام برده می‌شد.',
      'در بازی: شورش‌محرک، جنگ چریکی و حمله‌های برق‌آسا.',
    ],
  },
  grp_taliban: {
    title: 'گروهک طالبان',
    lines: [
      'جنبش مذهبیِ مسلط بر افغانستان؛ از اوت ۲۰۲۱ ادارهٔ افغانستان را در دست دارد.',
      'جهان‌بینی سخت‌گیرانه اسلامی دارد و سال‌ها با نیروهای خارجی و دولت پیشین افغانستان درگیر بود.',
      'در بازی: تکیهٔ کامل بر نیروهای زمینی و جنگ داخلی طولانی.',
    ],
  },
  grp_hamas: {
    title: 'گروهک حماس',
    lines: [
      'جنبش سیاسی–نظامی فلسطینی‌ها مستقر در نوار غزه؛ در انتخابات ۲۰۰۶ فلسطین برنده شد.',
      'شاخهٔ نظامی آن «گردان‌های عزالدین قسام» نام دارد و بارها با اسرائیل درگیر شده است.',
      'در بازی: پرتاب موشک‌های راکتیک و دفاع تونلی.',
    ],
  },
  grp_boko: {
    title: 'گروهک بوکوحرام',
    lines: [
      'گروه جهادی فعال در نیجریهٔ شمال‌شرقی؛ از ۲۰۰۹ تاکنون با دولت نیجریه درگیر است.',
      'مسئول آدم‌ربایی‌های گسترده (از جمله دانش‌آموزان چیبوک) و اعلام همیاری با داعش است.',
      'در بازی: عملیات نامنظم و نافرمانی در مناطق دورافتاده.',
    ],
  },
  grp_hezbollah: {
    title: 'گروهک حزب‌الله',
    lines: [
      'جنبش سیاسی–نظامی لبنان که در ۱۹۸۲ شکل گرفت و مورد حمایت ایران است.',
      'هم در مجلس لبنان نماینده دارد و هم نیروی نظامیِ جداگانه با توان موشکی قابل توجه.',
      'در بازی: رگبار موشکی و شبک متنوع پرتاب‌کننده‌ها.',
    ],
  },
  grp_qaeda: {
    title: 'گروهک القاعده',
    lines: [
      'شبکهٔ جهادی بین‌المللی که اسامه بن‌لادن آن را بنیان گذاشت.',
      'عامل حمله‌های یازده سپتامبر ۲۰۰۱ و پیشرو جریان «جهانی‌سازیِ جهاد».',
      'در بازی: شبکهٔ فرامرزی با سلول‌های پراکنده و عملیات کمین.',
    ],
  },
};

export function formatToman(value: number): string {
  return `${Number(value || 0).toLocaleString('fa-IR')} تومان`;
}

function mapEntry(row: Record<string, unknown>): CatalogEntry {
  return {
    key: String(row.key),
    name_fa: String(row.name_fa),
    flag: String(row.flag),
    tier: String(row.tier) as CatalogTier,
    sort_order: Number(row.sort_order ?? 0),
    price_toman: row.price_toman === null || row.price_toman === undefined ? null : Number(row.price_toman),
    owner_user_id: row.owner_user_id === null || row.owner_user_id === undefined ? null : Number(row.owner_user_id),
    owner_nation_id: row.owner_nation_id === null || row.owner_nation_id === undefined ? null : Number(row.owner_nation_id),
    claimed_at: row.claimed_at === null || row.claimed_at === undefined ? null : Number(row.claimed_at),
  };
}

export async function listCatalog(db: Db, tier: CatalogTier, opts: { onlyAvailable?: boolean } = {}): Promise<CatalogEntry[]> {
  const rows = opts.onlyAvailable
    ? await db.all<Record<string, unknown>>(
        sql`SELECT * FROM nation_catalog WHERE tier = ${tier} AND owner_user_id IS NULL ORDER BY sort_order ASC`,
      )
    : await db.all<Record<string, unknown>>(
        sql`SELECT * FROM nation_catalog WHERE tier = ${tier} ORDER BY sort_order ASC`,
      );
  return rows.map(mapEntry);
}

export async function getCatalogEntry(db: Db, key: string): Promise<CatalogEntry | null> {
  const row = await db.first<Record<string, unknown>>(sql`SELECT * FROM nation_catalog WHERE key = ${key}`);
  return row ? mapEntry(row) : null;
}

/** یافتن گزینهٔ کاتالوگ با نام (case-insensitive) — برای اختصاص دستی ادمین */
export async function findCatalogByName(db: Db, name: string): Promise<CatalogEntry | null> {
  const row = await db.first<Record<string, unknown>>(
    sql`SELECT * FROM nation_catalog WHERE name_fa = ${name.trim()} COLLATE NOCASE`,
  );
  return row ? mapEntry(row) : null;
}

/** فهرست اهداف قابل حمله/صلح/جنگ: کشور/گروهک‌های کاتالوگِ صاحبدار + کشورهای سفارشی ادمینی */
export async function listClaimTargets(db: Db, excludeNationId: number): Promise<CatalogTarget[]> {
  const rows = await db.all<Record<string, unknown>>(
    sql`SELECT * FROM (
          SELECT n.id AS nation_id, n.name, n.flag, c.tier AS tier, c.sort_order AS sort_order
            FROM nation_catalog c
            JOIN nations n ON n.catalog_key = c.key
           WHERE c.owner_user_id IS NOT NULL AND n.status = 'active' AND n.owner_user_id IS NOT NULL AND n.id <> ${excludeNationId}
          UNION ALL
          SELECT n.id, n.name, n.flag, 'custom' AS tier, 999 AS sort_order
            FROM nations n
           WHERE n.catalog_key IS NULL AND n.status = 'active' AND n.owner_user_id IS NOT NULL AND n.id <> ${excludeNationId}
        )
        ORDER BY CASE tier
          WHEN 'vip' THEN 0 WHEN 'medium' THEN 1 WHEN 'regular' THEN 2 WHEN 'group' THEN 3 ELSE 4 END,
          sort_order ASC, name COLLATE NOCASE`,
  );
  return rows.map((r) => ({
    nationId: Number(r.nation_id),
    name: String(r.name),
    flag: String(r.flag),
    tier: String(r.tier) as CatalogTierOrCustom,
    sort_order: Number(r.sort_order ?? 0),
  }));
}

export interface ClaimInput {
  userId: number;
  telegramId: number;
  firstName?: string | null;
}

/**
 * انتخاب نهایی یک کشور/گروهک کاتالوگ:
 *  - فقط یک‌بار برای هر بازیکن (بازیکنِ صاحبدار کشور نمی‌تواند دوباره انتخاب کند)؛
 *  - رزرو اتمیک است — اگر دو نفر هم‌زمان بزنند، فقط یکی موفق می‌شود؛
 *  - اگر ساخت کشور شکست بخورد، رزرو آزاد می‌شود (چیزی در اختیار کسی نمی‌ماند)؛
 *  - VIP از این مسیر قابل انتخاب نیست (پرداخت → تأیید دستی مدیر).
 */
export async function claimCatalogEntry(
  db: Db,
  user: ClaimInput,
  key: string,
  settings: SettingsBundle,
  now = nowSeconds(),
): Promise<{ entry: CatalogEntry; nationId: number; summary: string }> {
  const entry = await getCatalogEntry(db, key);
  if (!entry) throw ApiError.notFound('گزینهٔ انتخاب‌شده معتبر نیست.');
  if (entry.tier === 'vip') {
    throw ApiError.forbidden(`این کشور VIP است؛ خرید فقط پس از هماهنگی با ${VIP_CONTACT} و تأیید مدیر انجام می‌شود.`);
  }
  if (entry.owner_user_id) throw ApiError.conflict('این گزینه قبلاً توسط بازیکن دیگری انتخاب شده است.');

  const owned = await db.first<{ id: number }>(
    sql`SELECT id FROM nations WHERE owner_user_id = ${user.userId} AND status <> 'dissolved' LIMIT 1`,
  );
  if (owned) {
    throw ApiError.conflict('شما قبلاً یک کشور/گروهک انتخاب کرده‌اید؛ امکان انتخاب مجدد وجود ندارد.');
  }

  const reserved = await db.run(
    sql`UPDATE nation_catalog SET owner_user_id = ${user.userId}, claimed_at = ${now}
         WHERE key = ${entry.key} AND owner_user_id IS NULL`,
  );
  if (Number(reserved.meta?.changes ?? 0) !== 1) {
    throw ApiError.conflict('این گزینه همین لحظه انتخاب شد؛ لطفاً گزینهٔ دیگری را انتخاب کنید.');
  }

  const leader = (user.firstName ?? '').trim() || 'فرمانده';
  try {
    const created = await createNation(
      db,
      { userId: user.userId, telegramId: user.telegramId },
      { name: entry.name_fa, leaderName: leader, flag: entry.flag },
      settings,
      { catalogKey: entry.key },
    );
    await db.batch([
      sql`UPDATE nation_catalog SET owner_nation_id = ${created.nationId} WHERE key = ${entry.key}`,
      sql`UPDATE nations SET catalog_key = ${entry.key}, updated_at = ${now} WHERE id = ${created.nationId}`,
    ]);
    return { entry: { ...entry, owner_user_id: user.userId, owner_nation_id: created.nationId, claimed_at: now }, nationId: created.nationId, summary: created.summary };
  } catch (err) {
    // شکست ساخت کشور → آزادسازی رزرو تا گزینه برای دیگران باز بماند
    await db.run(
      sql`UPDATE nation_catalog SET owner_user_id = NULL, owner_nation_id = NULL, claimed_at = NULL
           WHERE key = ${entry.key} AND owner_user_id = ${user.userId}`,
    );
    throw err;
  }
}
