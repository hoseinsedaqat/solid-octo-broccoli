import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «حذف کامل کشور» + قفل انتخاب مجدد + بلایای ۴–۷٪ + فهرست اعلام جنگ — تست یکپارچگی.
 * پوشش روی ربات واقعی (آفلاین) — هیچ شبکهٔ واقعی استفاده نمی‌شود.
 */
let world: World;
const TID_R = 960_001; // بازیکنی که کشورش حذف می‌شود
const TID_S = 960_002; // بازیکن سوم برای فهرست اهداف
const TID_ADMIN = 777;
let nationR = 0;
let nationS = 0;
let rCatalogKey = '';
let rUserId = 0;

const sentTexts = () =>
  world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));
const callbackTexts = () => world.sent.filter((s) => s.method === 'answerCallbackQuery').map((s) => String(s.payload.text ?? ''));

beforeAll(async () => {
  world = await createWorld({ adminIds: '777', env: { TELEGRAM_CHANNEL_ID: '@TestChan' } });
  nationR = await onboardViaBot(world, TID_R, 'پاک‌شدستان', 'آرش');
  nationS = await onboardViaBot(world, TID_S, 'سالم‌آباد', 'سارا');
  const row = await first<{ catalog_key: string | null; owner_user_id: number | null }>(
    world.db,
    `SELECT catalog_key, owner_user_id FROM nations WHERE id = ?`,
    nationR,
  );
  rCatalogKey = String(row!.catalog_key);
  rUserId = Number(row!.owner_user_id);
  expect(rCatalogKey).toBeTruthy();
  expect(rUserId).toBeGreaterThan(0);
}, 240_000);

afterAll(async () => {
  await world.dispose();
});

describe('⚔️ فهرست اعلام جنگ (فهرست اهداف)', () => {
  it('اهداف باید کشورهای فعال و دارای مالک باشند؛ کشور خودِ بازیکن نشان داده نمی‌شود', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_S, 'wdecl:list:0');
    const edit = world.sent.find((s) => s.method === 'editMessageText');
    expect(edit).toBeTruthy();
    const kb = JSON.stringify((edit!.payload as any).reply_markup ?? {});
    expect(kb).toContain(`wdecl:ask:${nationR}`); // کشور فعال و دارای مالک دیده می‌شود
    expect(kb).not.toContain(`wdecl:ask:${nationS}`); // کشور خودِ بازیکن هرگز در فهرست نیست
  });
});

describe('🗑️ حذف کامل کشور توسط مدیر', () => {
  it('ادمین کشور را حذف می‌کند و پیام موفقیت دقیقاً طبق مشخصات است', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:pickflow:delete');
    expect(sentTexts().some((t) => t.includes('کشور موردنظر برای حذف'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, `adm:pick:${nationR}`);
    expect(sentTexts().some((t) => t.includes('مطمئن هستید'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:delete:confirm');
    expect(sentTexts().some((t) => t.includes('کشور با موفقیت حذف شد!'))).toBe(true);
  });

  it('تمام اطلاعات کشور فیزیکی پاک می‌شود (هارد حذف)', async () => {
    const n = await first(world.db, `SELECT id FROM nations WHERE id = ?`, nationR);
    expect(n).toBeFalsy();
    const byNation = [
      'nation_inventory', 'nation_economy', 'nation_state_ext', 'nation_settings',
      'nation_buildings', 'nation_resources', 'nation_loans', 'revenue_cycles',
      'disasters', 'transactions', 'notifications', 'nation_stat_history',
      'nation_build_projects', 'nation_production_orders', 'nation_factory_levels', 'nation_currencies',
    ];
    for (const table of byNation) {
      const c = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM ${table} WHERE nation_id = ?`, nationR);
      expect(Number(c?.c ?? -1), `table ${table} must be empty for the wiped nation`).toBe(0);
    }
    const cWar = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM war_declarations WHERE attacker_nation_id = ? OR target_nation_id = ?`,
      nationR,
      nationR,
    );
    expect(Number(cWar?.c ?? -1)).toBe(0);
    const cMissile = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM missile_strikes WHERE attacker_nation_id = ? OR defender_nation_id = ?`,
      nationR,
      nationR,
    );
    expect(Number(cMissile?.c ?? -1)).toBe(0);
    // رزرو کاتالوگ آزاد شد — کشور دوباره برای انتخاب موجود است
    const cat = await first<{ owner_user_id: number | null; owner_nation_id: number | null }>(
      world.db,
      `SELECT owner_user_id, owner_nation_id FROM nation_catalog WHERE key = ?`,
      rCatalogKey,
    );
    expect(cat?.owner_user_id).toBeNull();
    expect(cat?.owner_nation_id).toBeNull();
    // مدیر قبلی قفل شد — حساب تلگرامش سالم است
    const u = await first<{ needs_nation_reset: number; telegram_user_id: number }>(
      world.db,
      `SELECT needs_nation_reset, telegram_user_id FROM users WHERE id = ?`,
      rUserId,
    );
    expect(Number(u?.needs_nation_reset)).toBe(1);
    expect(Number(u?.telegram_user_id)).toBe(TID_R);
  });

  it('مدیر قبلی: منوی قدیمی فقط پیام «هنوز کشوری انتخاب نکرده‌اید!» می‌دهد', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_R, 'nav:economy');
    expect(callbackTexts().some((t) => t.includes('هنوز کشوری انتخاب نکرده‌اید!'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_R, 'm');
    expect(callbackTexts().some((t) => t.includes('هنوز کشوری انتخاب نکرده‌اید!'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_R, 'diplo:home');
    expect(callbackTexts().some((t) => t.includes('هنوز کشوری انتخاب نکرده‌اید!'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_R, '💰 دارایی');
    expect(sentTexts().some((t) => t.includes('هنوز کشوری انتخاب نکرده‌اید!'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_R, '/economy');
    expect(sentTexts().some((t) => t.includes('هنوز کشوری انتخاب نکرده‌اید!'))).toBe(true);
  });

  it('مدیر قبلی با /start دوباره از صفر شروع می‌کند (انتخاب دسته)', async () => {
    world.sent.length = 0;
    await botText(world, TID_R, '/start');
    expect(sentTexts().some((t) => t.includes('نوع کشور خود را انتخاب کنید'))).toBe(true);
  });

  it('مدیر قبلی کشور جدید برمی‌دارد؛ قفل باز می‌شود و /economy جواب می‌دهد', async () => {
    const free = await first<{ key: string }>(
      world.db,
      `SELECT key FROM nation_catalog
        WHERE tier IN ('regular','medium','group') AND owner_user_id IS NULL
        ORDER BY CASE tier WHEN 'regular' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, sort_order ASC
        LIMIT 1`,
    );
    expect(free).toBeTruthy();
    world.sent.length = 0;
    await botCallback(world, TID_R, `claim:${free!.key}`);
    expect(sentTexts().some((t) => t.includes('ثبت شد') || t.includes('تأسیس') || t.includes('بازی'))).toBe(true);

    const u = await first<{ needs_nation_reset: number }>(world.db, `SELECT needs_nation_reset FROM users WHERE id = ?`, rUserId);
    expect(Number(u?.needs_nation_reset)).toBe(0);

    world.sent.length = 0;
    await botText(world, TID_R, '/economy');
    expect(sentTexts().some((t) => t.includes('اقتصاد کشور'))).toBe(true);
  });

  it('بازیکن دیگر تحت تأثیر حذف قرار نمی‌گیرد', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_S, 'm');
    expect(sentTexts().some((t) => t.includes('World War') || t.includes('داشبورد') || t.includes('منوی') || t.length > 0)).toBe(true);
    const s = await first<{ needs_nation_reset: number }>(world.db, `SELECT needs_nation_reset FROM users WHERE telegram_user_id = ?`, TID_S);
    expect(Number(s?.needs_nation_reset ?? 0)).toBe(0);
  });
});

describe('🌪️ بلایای طبیعی ۴ تا ۷٪', () => {
  it('شدت ۲ و ۱۰۰ رد می‌شوند؛ شدت ۶ پذیرفته می‌شود و ردیف disasters با ۶ ثبت می‌شود', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:disasters');
    await botCallback(world, TID_ADMIN, 'adm:disaster:type:flood');
    world.sent.length = 0;
    await botText(world, TID_ADMIN, String(nationS));
    expect(sentTexts().some((t) => t.includes('بین ۴ تا ۷'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_ADMIN, '2');
    expect(sentTexts().some((t) => t.includes('باید عددی بین ۴ تا ۷'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_ADMIN, '100');
    expect(sentTexts().some((t) => t.includes('باید عددی بین ۴ تا ۷'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_ADMIN, '6');
    expect(sentTexts().some((t) => t.includes('تأیید عملیات'))).toBe(true);

    const confirm = lastInlineCallback(world, 'admconfirm:yes:', TID_ADMIN);
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, confirm);
    expect(sentTexts().some((t) => t.includes('اعمال شد'))).toBe(true);

    const d = await first<{ severity_percent: number; nation_id: number; industry_lost: number; population_lost: number }>(
      world.db,
      `SELECT severity_percent, nation_id, industry_lost, population_lost FROM disasters ORDER BY id DESC LIMIT 1`,
    );
    expect(Number(d!.severity_percent)).toBe(6);
    expect(Number(d!.nation_id)).toBe(nationS);
    expect(Number(d!.industry_lost)).toBeLessThanOrEqual(7);
    expect(Number(d!.industry_lost)).toBeGreaterThanOrEqual(0);
  });

  it('خسارت بلا بیش از ۷٪ هیچ دارایی‌ای کسر نمی‌کند', async () => {
    // خزانه قبل از بلا
    const before = await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationS);
    const beforeTreasury = Number(before!.treasury);
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:disasters');
    await botCallback(world, TID_ADMIN, 'adm:disaster:type:volcano');
    await botText(world, TID_ADMIN, String(nationS));
    await botText(world, TID_ADMIN, '7');
    await botCallback(world, TID_ADMIN, lastInlineCallback(world, 'admconfirm:yes:', TID_ADMIN));
    const after = await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationS);
    const lost = beforeTreasury - Number(after!.treasury);
    expect(lost).toBeGreaterThanOrEqual(0);
    expect(lost).toBeLessThanOrEqual(Math.ceil(beforeTreasury * 0.07));
    const d = await first<{ severity_percent: number }>(world.db, `SELECT severity_percent FROM disasters ORDER BY id DESC LIMIT 1`);
    expect(Number(d!.severity_percent)).toBe(7);
  });
});
