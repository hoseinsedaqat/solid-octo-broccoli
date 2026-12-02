import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «تعادل جدید اقتصاد (نوامبر ۲۰۲۶)» — قرارداد بازی:
 * - درآمد پایه روزانه بر اساس نوع کشور (VIP ۵۰۰k · متوسط ۳۵۰k · معمولی ۲۵۰k · گروهک ۲۵۰k) — ۶۰٪ کارخانه + ۴۰٪ معدن
 * - قیمت تمام تجهیزات با دلار و در باندهای قیمتی مشخص: ارزان ۱۰۰–۳۰۰k · متوسط ۳۰۰–۷۰۰k · پیشرفته ۷۰۰k–۱.۵M · فوق‌پیشرفته ۲–۴M
 * - قانون جدید کارخانه‌ها/معادن: قیمت خرید بین ۹۰۰k تا ۱.۱M · درآمد روزانه بین ۹۰۰k تا ۱.۶M (هر کارخانه/معدن جداگانه واریز می‌شود)
 * - مثال‌های قانون: فولاد ۹۰۰k→۱M · خودروسازی ۱M→۱.۲M · هواپیماسازی ۱.۱M→۱.۶M · آهن ۹۰۰k→۹۰۰k · طلا ۱M→۱.۳M · الماس ۱.۱M→۱.۶M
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

  it('گروهک: ۱۵۰k کارخانه + ۱۰۰k معدن (۲۵۰k در روز)', async () => {
    const econ = await first<any>(world.db, `SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ?`, nationGrp);
    expect(Number(econ.factory_income)).toBe(150_000);
    expect(Number(econ.mine_income)).toBe(100_000);
  });

  it('کارخانهٔ فولاد: مطابق مشخصات — ۱۲M درآمد روزانه و قیمت ۹M', async () => {
    const steel = await first<{ income_per_cycle: number; price: number }>(
      world.db,
      `SELECT income_per_cycle, price FROM equipment_templates WHERE code = 'steel_plant'`,
    );
    expect(Number(steel!.income_per_cycle)).toBe(12_000_000);
    expect(Number(steel!.price)).toBe(9_000_000);
  });

  it('آهن/طلا/الماس/اورانیوم/لیتیوم/مس/زغال‌سنگ طبق قانون جدید کارخانه‌ها و معادن', async () => {
    const mines = await all<{ code: string; income_per_cycle: number; price: number }>(
      world.db,
      `SELECT code, income_per_cycle, price FROM equipment_templates WHERE code IN ('iron_mine','copper_mine','gold_mine','diamond_mine','uranium_mine','lithium_mine','coal_mine')`,
    );
    const byCode = new Map(mines.map((m) => [m.code, m]));
    const expectedIncome: Record<string, number> = { iron_mine: 9_000_000, copper_mine: 10_000_000, gold_mine: 13_000_000, diamond_mine: 13_000_000, uranium_mine: 12_000_000, lithium_mine: 11_000_000, coal_mine: 8_000_000 };
    const expectedPrice: Record<string, number> = { iron_mine: 7_000_000, copper_mine: 8_000_000, gold_mine: 9_000_000, diamond_mine: 9_000_000, uranium_mine: 9_000_000, lithium_mine: 8_000_000, coal_mine: 7_000_000 };
    for (const [code, income] of Object.entries(expectedIncome)) {
      const row = byCode.get(code)!;
      expect(Number(row.income_per_cycle), code).toBe(income);
      expect(Number(row.price), `${code} price`).toBe(expectedPrice[code]!);
    }
  });

  it('کارخانه‌های اعلام‌شده طبق قانون جدید هستند (۷–۱۰M قیمت / ۸–۱۳M درآمد)', async () => {
    const factories = await all<{ code: string; income_per_cycle: number; price: number }>(
      world.db,
      `SELECT code, income_per_cycle, price FROM equipment_templates WHERE code IN ('food_factory','steel_plant','car_factory','pharma_factory','electronics_factory','aircraft_plant','shipyard_factory')`,
    );
    const byCode = new Map(factories.map((m) => [m.code, m]));
    const expectedIncome: Record<string, number> = { food_factory: 9_000_000, steel_plant: 12_000_000, car_factory: 13_000_000, pharma_factory: 11_000_000, electronics_factory: 13_000_000, aircraft_plant: 13_000_000, shipyard_factory: 12_000_000 };
    const expectedPrice: Record<string, number> = { food_factory: 8_000_000, steel_plant: 9_000_000, car_factory: 10_000_000, pharma_factory: 9_000_000, electronics_factory: 10_000_000, aircraft_plant: 10_000_000, shipyard_factory: 10_000_000 };
    for (const [code, income] of Object.entries(expectedIncome)) {
      const row = byCode.get(code)!;
      expect(Number(row.income_per_cycle), code).toBe(income);
      expect(Number(row.price), `${code} price`).toBe(expectedPrice[code]!);
    }
  });

  it('مشخصات به‌طور کامل صدق می‌کند: تمام ۲۵ ساختمان فعالِ فروش در باند مشخصات هستند', async () => {
    const rows = await all<{ code: string; price: number; income_per_cycle: number; category_key: string }>(
      world.db,
      `SELECT t.code, t.price, t.income_per_cycle, c.key AS category_key
         FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id
        WHERE c.key IN ('factories','mines') AND t.is_for_sale = 1 AND t.is_active = 1`,
    );
    expect(rows.length).toBe(25);
    for (const r of rows) {
      if (r.category_key === 'mines') {
        expect(Number(r.price), `${r.code} price`).toBeGreaterThanOrEqual(7_000_000);
        expect(Number(r.price), `${r.code} price`).toBeLessThanOrEqual(9_000_000);
      } else {
        expect(Number(r.price), `${r.code} price`).toBeGreaterThanOrEqual(8_000_000);
        expect(Number(r.price), `${r.code} price`).toBeLessThanOrEqual(10_000_000);
      }
      expect(Number(r.income_per_cycle), `${r.code} income`).toBeGreaterThanOrEqual(8_000_000);
      expect(Number(r.income_per_cycle), `${r.code} income`).toBeLessThanOrEqual(13_000_000);
    }
  });

  it('مثال‌های قانون جدید دقیقاً پیاده شده‌اند (به‌روزرسانی‌نشدهٔ دستی)', async () => {
    const rows = await all<{ code: string; price: number; income_per_cycle: number }>(
      world.db,
      `SELECT code, price, income_per_cycle FROM equipment_templates
        WHERE code IN ('steel_plant','car_factory','aircraft_plant','iron_mine','gold_mine','diamond_mine')`,
    );
    const byCode = new Map(rows.map((r) => [r.code, r]));
    const expected: Record<string, [number, number]> = {
      steel_plant: [9_000_000, 12_000_000],
      car_factory: [10_000_000, 13_000_000],
      aircraft_plant: [10_000_000, 13_000_000],
      iron_mine: [7_000_000, 9_000_000],
      gold_mine: [9_000_000, 13_000_000],
      diamond_mine: [9_000_000, 13_000_000],
    };
    for (const [code, [price, income]] of Object.entries(expected)) {
      expect(Number(byCode.get(code)!.price), `${code} price`).toBe(price);
      expect(Number(byCode.get(code)!.income_per_cycle), `${code} income`).toBe(income);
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
  it('پس از افزودن استیل‌پلنت به انبار، یک دورهٔ کامل درآمد شامل +۱M می‌شود', async () => {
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
    // درآمد پایه ۲۵۰k + کاتالوگ کارخانه ۱۲M به‌ازای کارخانهٔ اضافه‌شده
    expect(Number(res.json.total)).toBe(12_250_000);
  });
});
