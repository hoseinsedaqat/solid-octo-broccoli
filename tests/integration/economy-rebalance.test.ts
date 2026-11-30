import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «تعادل جدید اقتصاد (نوامبر ۲۰۲۶)» — قرارداد بازی:
 * - درآمد پایه روزانه بر اساس نوع کشور (VIP ۵۰۰k · متوسط ۳۵۰k · معمولی ۲۵۰k · گروهک ۱۵۰k) — ۶۰٪ کارخانه + ۴۰٪ معدن
 * - قیمت تمام تجهیزات با دلار و در باندهای قیمتی مشخص: ارزان ۱۰۰–۳۰۰k · متوسط ۳۰۰–۷۰۰k · پیشرفته ۷۰۰k–۱.۵M · فوق‌پیشرفته ۲–۴M
 * - تجهیزات گران‌قیمت «از نظر ریالی» هم ارزش خرید بالاتری دارند (جدول زیر باید همچنان صدق کند)
 * - کارخانه‌ها/معادن جداگانه روی همان درآمد نشسته‌اند (هرکدام ۸ روزِ درآمد روزانه قیمت دارند)
 */
let world: World;
const TID_REG = 941_001;
const TID_MED = 941_002;
const TID_GRP = 941_003;
let nationReg = 0;
let nationMed = 0;
let nationGrp = 0;

beforeAll(async () => {
  world = await createWorld({ adminIds: '777' });
  nationReg = await onboardViaBot(world, TID_REG, 'آروان', 'بهار');
  // یک کشور متوسط و یک گروهک را مستقیم از کاتالوگ می‌سازیم (onboardViaBot همیشه معمولی برمی‌دارد)
  await botCallback(world, TID_MED, 'claim:med_kor');
  const medRow = await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, TID_MED);
  nationMed = Number(medRow!.id);
  await botCallback(world, TID_GRP, 'claim:grp_taliban');
  const grpRow = await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, TID_GRP);
  nationGrp = Number(grpRow!.id);
}, 240_000);

afterAll(async () => {
  await world.dispose();
});

describe('درآمد پایه روزانه بر اساس نوع کشور', () => {
  it('کشور معمولی: ۱۵۰k کارخانه + ۱۰۰k معدن (۲۵۰k در روز)', async () => {
    const econ = await first<any>(world.db, `SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ?`, nationReg);
    expect(Number(econ.factory_income)).toBe(150_000);
    expect(Number(econ.mine_income)).toBe(100_000);
  });

  it('کشور متوسط: ۲۱۰k کارخانه + ۱۴۰k معدن (۳۵۰k در روز)', async () => {
    const econ = await first<any>(world.db, `SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ?`, nationMed);
    expect(Number(econ.factory_income)).toBe(210_000);
    expect(Number(econ.mine_income)).toBe(140_000);
  });

  it('گروهک: ۹۰k کارخانه + ۶۰k معدن (۱۵۰k در روز)', async () => {
    const econ = await first<any>(world.db, `SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ?`, nationGrp);
    expect(Number(econ.factory_income)).toBe(90_000);
    expect(Number(econ.mine_income)).toBe(60_000);
  });

  it('کارخانهٔ فولاد: ۱۲۰k درآمد روزانه و قیمت دقیقاً ۸ برابر آن', async () => {
    const steel = await first<{ income_per_cycle: number; price: number }>(
      world.db,
      `SELECT income_per_cycle, price FROM equipment_templates WHERE code = 'steel_plant'`,
    );
    expect(Number(steel!.income_per_cycle)).toBe(120_000); // جدول معادن/کارخانه‌های اعلام‌شده
    expect(Number(steel!.price)).toBe(960_000); // ۸ × درآمد روزانه
  });

  it('آهن/طلا/الماس/اورانیوم/لیتیوم/مس/زغال‌سنگ طبق جدول و معدن‌الماس = ۸× درآمد', async () => {
    const mines = await all<{ code: string; income_per_cycle: number; price: number }>(
      world.db,
      `SELECT code, income_per_cycle, price FROM equipment_templates WHERE code IN ('iron_mine','copper_mine','gold_mine','diamond_mine','uranium_mine','lithium_mine','coal_mine')`,
    );
    const byCode = new Map(mines.map((m) => [m.code, m]));
    const expected: Record<string, number> = { iron_mine: 60_000, copper_mine: 70_000, gold_mine: 150_000, diamond_mine: 200_000, uranium_mine: 180_000, lithium_mine: 130_000, coal_mine: 50_000 };
    for (const [code, income] of Object.entries(expected)) {
      const row = byCode.get(code)!;
      expect(Number(row.income_per_cycle), code).toBe(income);
      expect(Number(row.price), `${code} price`).toBe(income * 8);
    }
  });

  it('کارخانه‌های اعلام‌شده طبق جدول‌اند و قیمت = ۸ × درآمد روزانه', async () => {
    const factories = await all<{ code: string; income_per_cycle: number; price: number }>(
      world.db,
      `SELECT code, income_per_cycle, price FROM equipment_templates WHERE code IN ('food_factory','steel_plant','car_factory','pharma_factory','electronics_factory','aircraft_plant','shipyard_factory')`,
    );
    const byCode = new Map(factories.map((m) => [m.code, m]));
    const expected: Record<string, number> = { food_factory: 80_000, steel_plant: 120_000, car_factory: 150_000, pharma_factory: 100_000, electronics_factory: 180_000, aircraft_plant: 250_000, shipyard_factory: 220_000 };
    for (const [code, income] of Object.entries(expected)) {
      const row = byCode.get(code)!;
      expect(Number(row.income_per_cycle), code).toBe(income);
      expect(Number(row.price), `${code} price`).toBe(income * 8);
    }
  });
});

describe('باندهای قیمتی فروشگاه (دلار)', () => {
  it('هیچ کالای نظامی‌ گران‌تر از ۴ میلیون یا ارزان‌تر از ۱۰۰ هزار دلار نیست', async () => {
    const bad = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM equipment_templates t
        JOIN equipment_categories c0 ON c0.id = t.category_id
        WHERE c0.key NOT IN ('factories','mines') AND (t.price < 100000 OR t.price > 4000000)`,
    );
    expect(Number(bad!.c)).toBe(0);
  });

  it('بازهٔ ۱.۵ تا ۲ میلیون (چاه قیمتی) از فروشگاه حذف شده است', async () => {
    const gap = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM equipment_templates t
        JOIN equipment_categories c0 ON c0.id = t.category_id
        WHERE c0.key NOT IN ('factories','mines') AND t.price > 1500000 AND t.price < 2000000`,
    );
    expect(Number(gap!.c)).toBe(0);
  });

  it('گران‌ترین کالاها دقیقاً در باند فوق‌پیشرفته (۲ تا ۴ میلیون) می‌افتند و نمونه‌های ارزانی هم هست', async () => {
    const cheap = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM equipment_templates t JOIN equipment_categories c0 ON c0.id = t.category_id
        WHERE c0.key NOT IN ('factories','mines') AND t.price BETWEEN 100000 AND 300000`,
    );
    const ultra = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM equipment_templates t JOIN equipment_categories c0 ON c0.id = t.category_id
        WHERE c0.key NOT IN ('factories','mines') AND t.price BETWEEN 2000000 AND 4000000`,
    );
    expect(Number(cheap!.c)).toBeGreaterThan(0);
    expect(Number(ultra!.c)).toBeGreaterThan(0);
  });
});

describe('هدف اصلی: بازیکن با درآمد روزانه بتواند مرتب تجهیزات بخرد', () => {
  it('بیش از ۱۰۰ قلم تجهیزات نظامی با درآمد یک روزِ کشور معمولی (۲۵۰k) خریدنی است', async () => {
    const row = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM equipment_templates t
        JOIN equipment_categories c0 ON c0.id = t.category_id
       WHERE c0.key NOT IN ('factories','mines') AND t.price <= 250000`,
    );
    expect(Number(row!.c)).toBeGreaterThanOrEqual(100);
  });
});

describe('اتصال واقعی: خرید کارخانه ⇒ همان روز درآمد بیشتر', () => {
  it('پس از افزودن استیل‌پلنت به انبار، یک دورهٔ کامل درآمد شامل +۱۲۰k می‌شود', async () => {
    // world از همان TID_REG استفاده می‌کنیم؛ قبلاً هیچ‌گاه claim درآمد نکرده
    const login = await world.login(TID_REG);
    // قیک‌ه: افزودن مستقیم یک کارخانه به انبار (معادل پس از تأیید خرید از فروشگاه)
    const tpl = await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'steel_plant'`);
    const now = Math.floor(Date.now() / 1000);
    await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity, created_at, updated_at) VALUES (?, ?, 1, ?, ?) ON CONFLICT (nation_id, template_id) DO UPDATE SET quantity = quantity + 1, updated_at = ?`, nationReg, tpl!.id, now, now, now);
    // یک چرخه کامل می‌گذرد
    await run(world.db, `UPDATE nations SET income_anchor_at = income_anchor_at - ? WHERE id = ?`, 86400 + 60, nationReg);
    const res = await world.api('POST', '/api/player/bank/income-claim', { token: login.token, body: {} });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // درآمد پایه ۲۵۰k + کاتالوگ کارخانه ۱۲۰k به‌ازای کارخانهٔ اضافه‌شده
    expect(Number(res.json.total)).toBe(370_000);
  });
});
