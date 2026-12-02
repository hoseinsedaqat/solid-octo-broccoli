import {
  CITY_BASE_CAPACITY,
  CITY_BUILD_SECONDS,
  CITY_CAPACITY_RAILWAY_KEY,
  CITY_COST,
  CITY_DAILY_INCOME,
  CITY_NAME_MAX,
  CITY_NAME_MIN,
} from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso, humanDuration, faNum } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import { audit } from './auditService';
import { notify } from './notificationService';
import { publishToChannel } from './channelService';
import { cityPreviewUrl } from './mediaService';
import { escapeHtml } from '../bot/telegram';
import type { Env } from '../types';
import { deliverConstructionNotice } from './constructionNoticeService';

export interface CityRow {
  id: number;
  nation_id: number;
  name: string;
  status: 'building' | 'active';
  created_at: number;
  completes_at: number;
  built_at: number | null;
}

/** متن پیام تکمیل (دقیقا مطابق مشخصات) — مشترک بین مسیر آنی و مسیر زمان‌دار */
function completionTextFa(nation: { flag: string; name: string }, cityName: string): string {
  return [
    '🏙️ <b>شهر جدید ساخته شد!</b>',
    '',
    `کشور: ${nation.flag} ${escapeHtml(nation.name)}`,
    `نام شهر: «${escapeHtml(cityName)}»`,
    'وضعیت: <b>تکمیل‌شده</b>',
    `هزینه ساخت: ${faNum(CITY_COST)}$`,
    `درآمد روزانه: ${faNum(CITY_DAILY_INCOME)}$`,
    '',
    `یک شهر جدید به سرزمین ${escapeHtml(nation.name)} اضافه شد!`,
  ].join('\n');
}

/** «🏙️ ساخت شهر اختصاصی» — نام آزاد طبق مشخصات؛ فقط کاراکترهای کنترلی و فاصله‌های اضافه زدوده می‌شود */
export function validateCityName(raw: string): string {
  const cleaned = (raw ?? '')
    .replace(/[\r\n\t\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < CITY_NAME_MIN) throw ApiError.validation(`نام شهر باید حداقل ${CITY_NAME_MIN} نویسه باشد.`);
  if (cleaned.length > CITY_NAME_MAX) throw ApiError.validation(`نام شهر حداکثر ${CITY_NAME_MAX} نویسه است.`);
  return cleaned;
}

/** ظرفیت شهرها: پایهٔ ۱ + سطح‌های ساخته‌شدهٔ «راه‌آهن سریع‌السیر» (هر سطح +۱ شهر) */
export async function cityCapacity(db: Db, nationId: number): Promise<number> {
  try {
    const row = await db.first<{ level: number }>(
      sql`SELECT COALESCE(level, 1) AS level FROM nation_buildings WHERE nation_id = ${nationId} AND building_key = ${CITY_CAPACITY_RAILWAY_KEY}`,
    );
    return CITY_BASE_CAPACITY + Math.max(0, Number(row?.level ?? 0));
  } catch {
    return CITY_BASE_CAPACITY;
  }
}

export async function listCities(db: Db, nationId: number): Promise<CityRow[]> {
  const rows = await db.all<CityRow>(
    sql`SELECT id, nation_id, name, status, created_at, completes_at, built_at FROM nation_cities
         WHERE nation_id = ${nationId} ORDER BY id ASC`,
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), nation_id: Number(r.nation_id), completes_at: Number(r.completes_at), created_at: Number(r.created_at), built_at: r.built_at === null ? null : Number(r.built_at) }));
}

async function cityCountInFlight(db: Db, nationId: number): Promise<number> {
  const row = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM nation_cities WHERE nation_id = ${nationId} AND status IN ('building', 'active')`,
  );
  return Number(row?.c ?? 0);
}

async function settlementState(
  db: Db,
  nationId: number,
): Promise<{ cities: CityRow[]; used: number; capacity: number }> {
  const [cities, capacity] = await Promise.all([listCities(db, nationId), cityCapacity(db, nationId)]);
  return { cities, used: cities.length, capacity };
}

/** خلاصهٔ وضعیت شهرها — برای «🏙️ ساخت‌وساز» و «💰 دارایی» (پروژه‌های سررسیده را همین‌جا تکمیل می‌کند) */
export async function citySummary(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>) {
  // فقط وقتی BOT_TOKEN هست جارو کن — در غیر این‌صورت کرون (با env کامل) شهرها را تکمیل و اعلام می‌کند
  if (env?.BOT_TOKEN) {
    try {
      await sweepCities(db, nationId, now, env);
    } catch (err) {
      console.error('[cities] تکمیل خودکار شهرها ناموفق بود:', err instanceof Error ? err.message : err);
    }
  }
  const { cities, capacity } = await settlementState(db, nationId);
  return {
    cities: cities.map((c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      remainingSeconds: c.status === 'building' ? Math.max(0, Number(c.completes_at) - now) : 0,
      remainingFa: c.status === 'building' ? humanDuration(Math.max(0, Number(c.completes_at) - now)) : null,
      builtAt: c.built_at ? toIso(Number(c.built_at)) : null,
    })),
    count: cities.length,
    used: cities.length,
    capacity,
    dailyIncome: cities.filter((c) => c.status === 'active').length * CITY_DAILY_INCOME,
  };
}

/** خطوط «💰 دارایی» برای شهرها */
export async function cityAssetLines(db: Db, nationId: number, now = nowSeconds()): Promise<string[]> {
  try {
    const s = await citySummary(db, nationId, now);
    if (s.count === 0) {
      return [`🏙️ شهرها: <b>۰ از ${faNum(s.capacity)}</b> (برای ساخت «🏙️ ساخت شهر اختصاصی» در ساخت‌وساز اقدام کنید)`];
    }
    const names = s.cities.map((c) => (c.status === 'active' ? `${escapeHtml(c.name)} (فعال)` : `${escapeHtml(c.name)} (در حال ساخت — ${c.remainingFa} باقی‌مانده)`));
    return [
      `🏙️ شهرها: <b>${faNum(s.count)} از ${faNum(s.capacity)}</b>`,
      ...names.map((n) => `   • ${n}`),
      `💵 درآمد شهرها: <b>${faNum(s.dailyIncome)}$</b> در روز`,
    ];
  } catch (err) {
    console.error('[cities] خلاصهٔ شهرها خوانده نشد (مایگریشن 0020؟):', err instanceof Error ? err.message : err);
    return [];
  }
}

/** پروژه‌های شهرِ سررسیده را تکمیل می‌کند — پیام تکمیل دقیقاً طبق مشخصات */
export async function sweepCities(db: Db, nationId: number, now = nowSeconds(), env?: Partial<Env>): Promise<number> {
  const due = await db.all<CityRow>(sql`SELECT id, nation_id, name, status, created_at, completes_at, built_at FROM nation_cities
    WHERE nation_id = ${nationId} AND status = 'building' AND completes_at <= ${now} ORDER BY completes_at, id`);
  let completed = 0;
  for (const city of due) {
    const eventId = `city:${city.id}`; const attempt = uuid();
    const title = '🏙️ شهر ساخته شد'; const body = `«${city.name}» تکمیل شد؛ درآمد روزانه: ${faNum(CITY_DAILY_INCOME)}$`;
    const res = await db.batch([
      sql`UPDATE nation_cities SET status = 'active', built_at = completes_at, updated_at = ${now}, completion_key = ${attempt}
        WHERE id = ${city.id} AND nation_id = ${nationId} AND status = 'building' AND completes_at <= ${now} RETURNING id`,
      sql`INSERT INTO construction_notices (event_id, nation_id, user_id, telegram_id, title, body, attempt_key, completed_at, created_at, status, next_attempt_at)
        SELECT ${eventId}, c.nation_id, n.owner_user_id, u.telegram_user_id, ${title}, ${body}, ${attempt}, c.completes_at, ${now},
          CASE WHEN u.telegram_user_id IS NULL THEN 'none' ELSE 'pending' END, ${now}
        FROM nation_cities c JOIN nations n ON n.id = c.nation_id LEFT JOIN users u ON u.id = n.owner_user_id
        WHERE c.id = ${city.id} AND c.completion_key = ${attempt}`,
      sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, data, is_read, created_at)
        SELECT nation_id, user_id, 'build', title, body, json_object('constructionEvent', event_id), 0, ${now}
        FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt}`,
      sql`INSERT INTO audit_logs (action, target_type, target_id, after_json, reason, created_at)
        SELECT 'city.build_complete', 'nation', nation_id, json_object('cityId', ${city.id}, 'name', ${city.name}, 'eventId', event_id), ${body}, ${now}
        FROM construction_notices WHERE event_id = ${eventId} AND attempt_key = ${attempt}`,
    ]);
    if (!res[0]?.results?.length) continue;
    completed++;
    if (env?.BOT_TOKEN) {
      try { await deliverConstructionNotice(db, env, eventId, now); }
      catch (err) { console.error('[cities] private notice queued:', err instanceof Error ? err.message : err); }
    }
    const nation = await db.first<{ id: number; name: string; flag: string }>(sql`SELECT id, name, flag FROM nations WHERE id = ${nationId}`);
    if (nation) await announceCityCompletedInline(db, nation, city.name, Number(city.id), now, env);
  }
  return completed;
}

/** ساخت شهر اختصاصی: کسر هزینه، ثبت پروژهٔ ۳۰ دقیقه‌ای (BUILD_SPEED=0 = آنی) */
export async function createCity(
  db: Db,
  nation: NationRow,
  rawName: string,
  now = nowSeconds(),
  buildSpeedMultiplier = 1,
  env?: Partial<Env>,
): Promise<{ cityId: number; name: string; completesAt: string; durationSeconds: number; cost: number; treasury: number; completed: boolean }> {
  const name = validateCityName(rawName);
  await sweepCities(db, nation.id, now, env);
  const capacity = await cityCapacity(db, nation.id);
  const used = await cityCountInFlight(db, nation.id);
  if (used >= capacity) {
    throw ApiError.conflict(`ظرفیت شهرهای شما تکمیل است (${faNum(used)} از ${faNum(capacity)}). با ساخت «🚄 راه‌آهن سریع‌السیر» ظرفیت را افزایش دهید.`);
  }
  const dupe = await db.first<{ id: number }>(
    sql`SELECT id FROM nation_cities WHERE nation_id = ${nation.id} AND name = ${name} COLLATE NOCASE`,
  );
  if (dupe) throw ApiError.conflict('شهری با این نام در کشور شما وجود دارد.');
  if (nation.treasury < CITY_COST) throw ApiError.validation('موجودی ناکافی است.');

  const durationSeconds = Math.max(0, Math.round(CITY_BUILD_SECONDS * Math.max(0, buildSpeedMultiplier)));
  const completesAt = now + durationSeconds;
  const txUuid = uuid();
  try {
    const result = await db.batch([
      sql`INSERT INTO nation_cities (nation_id, name, status, created_at, completes_at, updated_at, completion_key)
           SELECT ${nation.id}, ${name}, 'building', ${now}, ${completesAt}, ${now}, ${txUuid}
           WHERE (SELECT COUNT(*) FROM nation_cities WHERE nation_id = ${nation.id} AND status IN ('building','active'))
             < (${CITY_BASE_CAPACITY} + COALESCE((SELECT MAX(0, COALESCE(level, 1)) FROM nation_buildings WHERE nation_id = ${nation.id} AND building_key = ${CITY_CAPACITY_RAILWAY_KEY}), 0))
           RETURNING id`,
      sql`UPDATE nations SET treasury = treasury - ${CITY_COST}, updated_at = ${now} WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_cities WHERE nation_id = ${nation.id} AND completion_key = ${txUuid})`,
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
                                    idempotency_key, reference_type, reference_id, reason, meta, created_at)
           SELECT ${txUuid}, n.id, 'purchase', ${-CITY_COST}, n.treasury + ${CITY_COST}, n.treasury, 'coin',
                   ${`city:${nation.id}:${name.toLowerCase()}`}, 'city', NULL,
                   ${`🏙️ ساخت شهر اختصاصی: ${name}`},
                   ${JSON.stringify({ cityName: name, durationSeconds })}, ${now} FROM nations n
           WHERE n.id = ${nation.id} AND EXISTS (SELECT 1 FROM nation_cities WHERE nation_id = ${nation.id} AND completion_key = ${txUuid})`,
      sql`UPDATE nation_economy SET total_spent = total_spent + ${CITY_COST}, updated_at = ${now} WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE uuid = ${txUuid})`,
    ]);
    if (!result[0]?.results?.length) throw ApiError.conflict('ظرفیت شهرهای شما تکمیل است.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed: nation_cities/i.test(message)) {
      throw ApiError.conflict('شهری با این نام در کشور شما وجود دارد.');
    }
    if (message.toLowerCase().includes('check constraint')) {
      throw ApiError.validation('موجودی ناکافی است.');
    }
    throw err;
  }
  const cityRow = await db.first<{ id: number }>(
    sql`SELECT id FROM nation_cities WHERE nation_id = ${nation.id} AND name = ${name} COLLATE NOCASE ORDER BY id DESC LIMIT 1`,
  );
  const cityId = Number(cityRow?.id ?? 0);
  if (durationSeconds === 0) {
    // Development/test speed-up uses the same completion transaction.
    await sweepCities(db, nation.id, now, env);
  } else {
    await audit(db, { actor: null, action: 'city.build_started', targetType: 'nation', targetId: nation.id, before: { treasury: nation.treasury }, after: { treasury: nation.treasury - CITY_COST, city: name, durationSeconds }, reason: `شروع ساخت شهر «${name}»` });
    await notify(db, { nationId: nation.id, kind: 'build', title: '🏙️ ساخت شهر آغاز شد', body: `«${name}» در حال ساخت است؛ ${humanDuration(durationSeconds)} تا تکمیل باقی مانده. هزینه: ${faNum(CITY_COST)}$` });
  }
  const after = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  return {
    cityId,
    name,
    completesAt: new Date(completesAt * 1000).toISOString(),
    durationSeconds,
    cost: CITY_COST,
    treasury: Number(after?.treasury ?? nation.treasury - CITY_COST),
    completed: durationSeconds === 0,
  };
}

/** اعلام تکمیل برای حالت آنی (BUILD_SPEED=0) — بدون passer از جدول پروژه‌ها */
async function announceCityCompletedInline(db: Db, nation: { id: number; name: string; flag: string }, name: string, _cityId: number, _now: number, env?: Partial<Env>) {
  const completion = completionTextFa(nation, name);
  try {
    const photo = cityPreviewUrl(env);
    await publishToChannel(db, (env ?? {}) as Env, { kind: 'news', title: '🏙️ شهر جدید ساخته شد!', body: completion, nationId: nation.id, media: photo ? { kind: 'photo', urls: [photo] } : null });
  } catch (err) {
    console.error('[cities] اعلام شهر در کانال ناموفق بود:', err instanceof Error ? err.message : err);
  }
}

/** تغییر نام شهر — فقط شهرهای خودِ کشور */
export async function renameCity(db: Db, nationId: number, cityId: number, rawName: string, now = nowSeconds()): Promise<{ id: number; name: string }> {
  const name = validateCityName(rawName);
  const existing = await db.first<{ id: number }>(
    sql`SELECT id FROM nation_cities WHERE id = ${cityId} AND nation_id = ${nationId}`,
  );
  if (!existing) throw ApiError.notFound('شهر یافت نشد.');
  const dupe = await db.first<{ id: number }>(
    sql`SELECT id FROM nation_cities WHERE nation_id = ${nationId} AND name = ${name} COLLATE NOCASE AND id <> ${cityId}`,
  );
  if (dupe) throw ApiError.conflict('شهری با این نام در کشور شما وجود دارد.');
  await db.run(sql`UPDATE nation_cities SET name = ${name}, updated_at = ${now} WHERE id = ${cityId}`);
  await audit(db, { actor: null, action: 'city.rename', targetType: 'nation', targetId: nationId, after: { cityId, name }, reason: `تغییر نام شهر به «${name}»` });
  return { id: cityId, name };
}
