import { TIER_RANK, TIER_LABEL_FA, type CountryTierKey } from '@ww/shared';
import { sql } from '../core/sql';
import type { Db } from '../core/db';

/** سطح واقعی کشور از کاتالوگ (کشور بدون کاتالوگ یا tier ناشناخته → «معمولی») */
export async function nationTier(db: Db, nationId: number): Promise<CountryTierKey> {
  try {
    const row = await db.first<{ tier: string | null }>(
      sql`SELECT c.tier AS tier
            FROM nations n LEFT JOIN nation_catalog c ON c.key = n.catalog_key
           WHERE n.id = ${nationId}`,
    );
    const t = String(row?.tier ?? 'regular') as CountryTierKey;
    return t in TIER_RANK ? t : 'regular';
  } catch {
    return 'regular';
  }
}

/** آیا کشوری با این tier اجازهٔ خرید کالای min_tier دارد؟ (NULL/ناشناخته = بدون محدودیت) */
export function canBuyWithTier(tier: CountryTierKey, minTier: string | null | undefined): boolean {
  if (!minTier) return true;
  const min = minTier as CountryTierKey;
  if (!(min in TIER_RANK)) return true;
  return TIER_RANK[tier] >= TIER_RANK[min];
}

/** جملهٔ کاربری برای کالای قفل‌شده */
export function tierLockReason(minTier: string): string {
  const label = (TIER_LABEL_FA as Record<string, string>)[minTier] ?? minTier;
  return `این تجهیزات مخصوص کشورهای «${label}» و بالاتر است`;
}
