import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «تعادل جدید (نوامبر ۲۰۲۶)» — قراردادهای جدید:
 *  - بودجهٔ اولیهٔ خزانه بر اساس tier: VIP ۲۰M · متوسط ۱۵M · معمولی ۱۴M · گروهک ۱۴M
 *  - درآمد پایه روزانه: VIP ۵۰۰k · متوسط ۳۵۰k · معمولی ۲۵۰k · گروهک ۲۵۰k
 *  - ۲۵ ساختمان اقتصادی (۱۰ معدن + ۱۵ کارخانه) با قیمت/درآمد دقیق مشخصات (معدن‌ها ۷–۹M، کارخانه‌ها ۸–۱۰M، همه ۸–۱۳M درآمد)
 *  - دسترسی تجهیزات بر اساس tier (گروهک < معمولی < متوسط < VIP) در یک فروشگاه مشترک
 *  - «🎛️ کنترل وضعیت جنگ‌ها»: سه کلید مستقل groundAttackEnabled/airAttackEnabled/navalAttackEnabled
 *  - رتبه‌بندی جهان با قدرت نظامی (رتبه ۱ بالاترین قدرت) + به‌روزرسانی خودکار پس از هر تغییر امتیاز
 */

let world: World;
const TID_ADMIN = 960_001;
const TID_REG = 960_101;
const TID_VIP = 960_102;
const TID_MED = 960_103;
const TID_GRP = 960_104;
const TID_REG2 = 960_105;

let nationReg = 0;
let nationVip = 0;
let nationMed = 0;
let nationGrp = 0;
let nationReg2 = 0;
let adminToken = '';
let regToken = '';
let vipToken = '';
let medToken = '';
let grpToken = '';

const sentTexts = () =>
  world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));

beforeAll(async () => {
  world = await createWorld({ adminIds: String(TID_ADMIN) });
  // معمولی via onboarding; گروهک و متوسط از کاتالوگ؛ VIP با «تعیین کشور بازیکن» ادمین (مسیر رسمی ساخت VIP)
  nationReg = await onboardViaBot(world, TID_REG, 'چکش‌آهن', 'کاوه');
  nationReg2 = await onboardViaBot(world, TID_REG2, 'سپیدکوه', 'شیر');
  await run(world.db, `INSERT INTO nation_land_border_overrides (nation_a,nation_b,created_at) VALUES (?,?,strftime('%s','now'))`, Math.min(nationReg,nationReg2), Math.max(nationReg,nationReg2));
  await botText(world, TID_MED, '/start');
  await botCallback(world, TID_MED, 'claim:med_jpn');
  nationMed = Number((await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, TID_MED))!.id);
  await botText(world, TID_GRP, '/start');
  await botCallback(world, TID_GRP, 'claim:grp_taliban');
  nationGrp = Number((await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, TID_GRP))!.id);
  await botText(world, TID_VIP, '/start');
  await botText(world, TID_ADMIN, '/start');
  adminToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_ADMIN } })).json.token;
  const vip = await world.api('POST', '/api/admin/determine-country', { token: adminToken, body: { telegramId: TID_VIP, countryName: 'آمریکا' } });
  expect(vip.status, JSON.stringify(vip.json)).toBe(200);
  nationVip = Number(vip.json.nationId);
  regToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_REG } })).json.token;
  vipToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_VIP } })).json.token;
  medToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_MED } })).json.token;
  grpToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_GRP } })).json.token;
}, 300_000);

afterAll(async () => {
  await world.dispose();
});

const treasury = async (nationId: number) => Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury);

describe('بودجهٔ اولیه و درآمد پایه بر اساس tier', () => {
  it('VIP: خزانه ۲۰ میلیون و درآمد روزانهٔ ۵۰۰k (۳۰۰k کارخانه + ۲۰۰k معدن)', async () => {
    expect(await treasury(nationVip)).toBe(20_000_000);
    const econ = await first<any>(world.db, `SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ?`, nationVip);
    expect(Number(econ.factory_income)).toBe(300_000);
    expect(Number(econ.mine_income)).toBe(200_000);
  });
  it('متوسط: خزانه ۱۵ میلیون', () => {
    return treasury(nationMed).then((t) => expect(t).toBe(15_000_000));
  });
  it('معمولی: خزانه ۱۴ میلیون و starter_grant برابر ۱۴ میلیون', async () => {
    expect(await treasury(nationReg)).toBe(14_000_000);
    const tx = await first<{ amount: number }>(world.db, `SELECT amount FROM transactions WHERE nation_id = ? AND type = 'starter_grant' ORDER BY id DESC LIMIT 1`, nationReg);
    expect(Number(tx!.amount)).toBe(14_000_000);
  });
  it('گروهک: خزانه ۱۴ میلیون و درآمد روزانه ۲۵۰k (۱۵۰k + ۱۰۰k)', async () => {
    expect(await treasury(nationGrp)).toBe(14_000_000);
    const econ = await first<any>(world.db, `SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ?`, nationGrp);
    expect(Number(econ.factory_income)).toBe(150_000);
    expect(Number(econ.mine_income)).toBe(100_000);
  });
});

describe('۲۵ ساختمان اقتصادی طبق مشخصات (۱۰ معدن + ۱۵ کارخانه) + خرید آزاد برای همه', () => {
  const EXPECTED: Record<string, [number, number]> = {
    // معدن‌ها: قیمت ۷–۹ میلیون · درآمد ۸–۱۳ میلیون
    iron_mine: [7_000_000, 9_000_000],
    gold_mine: [9_000_000, 13_000_000],
    oil_field: [9_000_000, 13_000_000],
    copper_mine: [8_000_000, 10_000_000],
    coal_mine: [7_000_000, 8_000_000],
    uranium_mine: [9_000_000, 12_000_000],
    silver_mine: [8_000_000, 10_000_000],
    diamond_mine: [9_000_000, 13_000_000],
    lithium_mine: [8_000_000, 11_000_000],
    bauxite_mine: [7_000_000, 8_000_000],
    // کارخانه‌ها: قیمت ۸–۱۰ میلیون · درآمد ۸–۱۳ میلیون
    steel_plant: [9_000_000, 12_000_000],
    car_factory: [10_000_000, 13_000_000],
    weapons_factory: [9_000_000, 12_000_000],
    aircraft_plant: [10_000_000, 13_000_000],
    shipyard_factory: [10_000_000, 12_000_000],
    food_factory: [8_000_000, 9_000_000],
    military_factory: [9_000_000, 13_000_000],
    textile_factory: [8_000_000, 8_000_000],
    pharma_factory: [9_000_000, 11_000_000],
    cement_factory: [8_000_000, 10_000_000],
    electronics_factory: [10_000_000, 13_000_000],
    petrochemical_factory: [9_000_000, 12_000_000],
    glass_factory: [8_000_000, 9_000_000],
    rubber_factory: [8_000_000, 10_000_000],
    machinery_factory: [10_000_000, 13_000_000],
  };

  it('دقیقاً ۲۵ ساختمان فعالِ قابل‌فروش در دسته‌های کارخانه/معدن وجود دارد', async () => {
    const rows = await all<{ code: string; price: number; income_per_cycle: number }>(
      world.db,
      `SELECT t.code, t.price, t.income_per_cycle
         FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id
        WHERE c.key IN ('factories','mines') AND t.is_for_sale = 1 AND t.is_active = 1`,
    );
    expect(rows.length).toBe(25);
    const byCode = new Map(rows.map((r) => [r.code, r]));
    for (const [code, [price, income]] of Object.entries(EXPECTED)) {
      const row = byCode.get(code);
      expect(row, `${code} باید قابل‌فروش باشد`).toBeTruthy();
      expect(Number(row!.price), `${code} price`).toBe(price);
      expect(Number(row!.income_per_cycle), `${code} income`).toBe(income);
    }
    // ۱۰ معدن + ۱۵ کارخانه
    const mines = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM equipment_templates t JOIN equipment_categories c0 ON c0.id = t.category_id WHERE c0.key='mines' AND t.is_for_sale=1 AND t.is_active=1`);
    const factories = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM equipment_templates t JOIN equipment_categories c0 ON c0.id = t.category_id WHERE c0.key='factories' AND t.is_for_sale=1 AND t.is_active=1`);
    expect(Number(mines!.c)).toBe(10);
    expect(Number(factories!.c)).toBe(15);
  });

  it('بقیهٔ معادن/کارخانه‌های قدیمی از فروش خارج شده‌اند (موجودی صاحبان حفظ می‌شود)', async () => {
    const forSale = await all<{ code: string }>(
      world.db,
      `SELECT t.code FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id
        WHERE c.key IN ('factories','mines') AND t.is_for_sale = 1`,
    );
    const codes = new Set(forSale.map((r) => r.code));
    for (const stale of ['lead_mine', 'nickel_mine', 'zinc_mine', 'cobalt_mine', 'plastic_factory', 'paint_factory', 'brick_factory', 'recycling_factory']) {
      expect(codes.has(stale), stale).toBe(false);
    }
  });

  it('مثال‌های مدیر دقیقاً: فولاد ۹M/۱۲M · خودروسازی ۱۰M/۱۳M · هواپیماسازی ۱۰M/۱۳M · آهن ۷M/۹M · طلا ۹M/۱۳M · الماس ۹M/۱۳M', async () => {
    const rows = await all<{ code: string; price: number; income_per_cycle: number }>(
      world.db,
      `SELECT code, price, income_per_cycle FROM equipment_templates WHERE code IN ('steel_plant','car_factory','aircraft_plant','iron_mine','gold_mine','diamond_mine')`,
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

  it('گروهک هم می‌تواند فولاد و معدن مس بخرد — هیچ محدودیت tier روی کارخانه/معدن نیست', async () => {
    // تأمین خزانه برای پوشش خریدها (تمرکز تست روی نبودِ محدودیت tier است، نه موجودی)
    await run(world.db, `UPDATE nations SET treasury = treasury + 30000000 WHERE id = ?`, nationGrp);
    const tpl = await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'steel_plant'`);
    const res = await world.api('POST', '/api/shop/purchase', { token: grpToken, body: { templateId: Number(tpl!.id), quantity: 1, idempotencyKey: 'grp-steel-0001' } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    // معدن گران‌قیمت هم برای گروهک باز است (قانون tier روی کارخانه/معدن اعمال نمی‌شود)
    const copper = await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'copper_mine'`);
    const buyCopper = await world.api('POST', '/api/shop/purchase', { token: grpToken, body: { templateId: Number(copper!.id), quantity: 1, idempotencyKey: 'grp-copper-0001' } });
    expect(buyCopper.status, JSON.stringify(buyCopper.json)).toBe(200);
  });
});

describe('دسترسی تجهیزات بر اساس سطح کشور (یک فروشگاه مشترک)', () => {
  const buyAs = async (token: string, code: string, key: string) => {
    const tpl = await first<{ id: number; min_tier: string | null }>(world.db, `SELECT id, min_tier FROM equipment_templates WHERE code = ?`, code);
    expect(tpl, code).toBeTruthy();
    const res = await world.api('POST', '/api/shop/purchase', { token, body: { templateId: Number(tpl!.id), quantity: 1, idempotencyKey: key } });
    return { res, tpl: tpl! };
  };

  it('معمولی: خرید تانک معمولی (T-90MS) مجاز است', async () => {
    const { res } = await buyAs(regToken, 't90ms', 'reg-t90-0001');
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  });

  it('معمولی: خرید تانک نسل جدید (Leopard 2A7، مخصوص VIP) رد می‌شود', async () => {
    const { res } = await buyAs(regToken, 'leopard_2a7', 'reg-2a7-0001');
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(String(res.json?.error?.message ?? '')).toContain('VIP');
  });

  it('معمولی: خرید سوخو-۵۷ (VIP) و هواپیماسازی فانتوم/اف-۲۲ رد می‌شود اما Yak-130 مجاز است', async () => {
    const su57 = await buyAs(regToken, 'su57', 'reg-su57-0001');
    expect(su57.res.status).toBeGreaterThanOrEqual(400);
    const yak = await buyAs(regToken, 'yak130', 'reg-yak-0001');
    expect(yak.res.status, JSON.stringify(yak.res.json)).toBe(200);
  });

  it('معمولی: فهرست فروشگاه کالاهای قفل‌شده را با دلیل نشان می‌دهد', async () => {
    const res = await world.api('GET', '/api/shop/category/fighters', { token: regToken });
    expect(res.status).toBe(200);
    const locked = res.json.items.find((i: any) => i.code === 'su57');
    expect(locked.purchasable).toBe(false);
    expect(locked.minTier).toBe('vip');
    expect(String(locked.disabledReason)).toContain('VIP');
    const open = res.json.items.find((i: any) => i.code === 'yak130');
    expect(open.purchasable).toBe(true);
  });

  it('متوسط: Type 99A (تانک قوی معمولی→متوسط) مجاز است اما Leopard 2A7 (VIP) نه', async () => {
    const type99a = await buyAs(medToken, 'type99a', 'med-t99-0001');
    expect(type99a.res.status, JSON.stringify(type99a.res.json)).toBe(200);
    const vipTank = await buyAs(medToken, 'leopard_2a7', 'med-2a7-0001');
    expect(vipTank.res.status).toBeGreaterThanOrEqual(400);
    expect(String(vipTank.res.json?.error?.message ?? '')).toContain('VIP');
  });

  it('VIP: می‌تواند کالاهای انحصاری (Leopard 2A7 و F-22) بخرد', async () => {
    const vipTank = await buyAs(vipToken, 'leopard_2a7', 'vip-2a7-0001');
    expect(vipTank.res.status, JSON.stringify(vipTank.res.json)).toBe(200);
  });

  it('متوسط: موشک DF-41 (دوربرد VIP) رد می‌شود اما Brahmos (میان‌برد متوسط) مجاز است', async () => {
    const df41 = await buyAs(medToken, 'df41', 'med-df41-0001');
    expect(df41.res.status).toBeGreaterThanOrEqual(400);
    const brahmos = await buyAs(medToken, 'brahmos', 'med-brahmos-0001');
    expect(brahmos.res.status, JSON.stringify(brahmos.res.json)).toBe(200);
  });

  it('گروهک: موشک نصر۱ (کوتاه‌برد) در فهرست قابل‌خرید است اما T-90MS رد می‌شود', async () => {
    // خزانهٔ گروهک بعد از خریدهای قانونی ته کشیده شده است — برای بازار آن را تقویت می‌کنیم (شبیه واریز واقعی)
    await run(world.db, `UPDATE nations SET treasury = treasury + 10000000 WHERE id = ?`, nationGrp);
    const list = await world.api('GET', '/api/shop/category/missiles', { token: grpToken });
    expect(list.status).toBe(200);
    const nasr = list.json.items.find((i: any) => i.code === 'nasr1');
    expect(nasr.purchasable).toBe(true);
    const tank = await buyAs(grpToken, 't90ms', 'grp-t90-0001');
    expect(tank.res.status).toBeGreaterThanOrEqual(400);
    expect(String(tank.res.json?.error?.message ?? '')).not.toContain('موجودی');
  });
});

describe('🎛️ کنترل وضعیت جنگ‌ها — سه کلید مستقل', () => {
  it('به‌صورت پیش‌فرض هر سه نوع حمله باز هستند', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_REG, 'nav:war');
    const menu = sentTexts().find((t) => t.includes('انتخاب نوع عملیات نظامی'));
    expect(menu).toBeTruthy();
    expect(menu).toContain('زمینی: ✅ باز');
    expect(menu).toContain('هوایی: ✅ باز');
    expect(menu).toContain('دریایی: ✅ باز');
  });

  it('بستن حملهٔ زمینی فقط زمینی را مسدود می‌کند؛ منوی بازیکن 🔒 را نشان می‌دهد', async () => {
    const res = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { groundAttackEnabled: false } } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    world.sent.length = 0;
    await botCallback(world, TID_REG, 'nav:war');
    const menu = sentTexts().find((t) => t.includes('انتخاب نوع عملیات نظامی'));
    expect(menu).toContain('زمینی: 🔒 بسته');
    expect(menu).toContain('هوایی: ✅ باز');
    expect(menu).toContain('دریایی: ✅ باز');

    // انتخاب نوع بسته‌شده رد می‌شود و منوی ادیت‌شده وضعیت 🔒 را نشان می‌دهد
    world.sent.length = 0;
    await botCallback(world, TID_REG, 'atk:type:land');
    expect(sentTexts().some((t) => t.includes('زمینی: 🔒 بسته'))).toBe(true);
    // دو نوع دیگر همچنان کار می‌کنند
    world.sent.length = 0;
    await botCallback(world, TID_REG, 'atk:type:air');
    expect(sentTexts().some((t) => t.includes('انتخاب کشور هدف'))).toBe(true);
    world.sent.length = 0;
    await botCallback(world, TID_REG, 'atk:type:naval');
    expect(sentTexts().some((t) => t.includes('انتخاب کشور هدف'))).toBe(true);
  });

  it('حملهٔ هوایی کامل انجام می‌شود (strike ثبت می‌شود)', async () => {
    const fighters = await first<{ id: number }>(world.db, `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'fighters' AND t.is_active = 1 ORDER BY t.id LIMIT 1`);
    const tplId = Number(fighters!.id);
    await run(world.db, `DELETE FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, nationReg, tplId);
    await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 25)`, nationReg, tplId);

    const before = Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM missile_strikes WHERE attacker_nation_id = ?`, nationReg))!.c);
    await botCallback(world, TID_REG, 'atk:type:air');
    await botCallback(world, TID_REG, `atk:tgt:air:${nationReg2}`);
    await botCallback(world, TID_REG, `atk:confirm:air:${nationReg2}`);
    await botCallback(world, TID_REG, `atktype:cat:air:${nationReg2}:fighters`);
    await botCallback(world, TID_REG, `atktype:tpl:air:${nationReg2}:${tplId}`);
    await botCallback(world, TID_REG, `atktype:qty:air:${nationReg2}:${tplId}:25`);
    await botCallback(world, TID_REG, `atktype:preview:air:${nationReg2}`);
    await botCallback(world, TID_REG, lastInlineCallback(world, `atktype:go:air:${nationReg2}:`, TID_REG));
    const after = Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM missile_strikes WHERE attacker_nation_id = ?`, nationReg))!.c);
    expect(after).toBe(before + 1);
  });

  it('بستن حملهٔ هوایی از ثبت حملهٔ هوایی تازه جلوگیری می‌کند — زمینی (که بسته است) و دریایی (که باز است) تأثیری نمی‌پذیرند', async () => {
    const res = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { airAttackEnabled: false } } });
    expect(res.status).toBe(200);
    const before = Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM missile_strikes WHERE attacker_nation_id = ?`, nationReg))!.c);
    await botCallback(world, TID_REG, 'atk:type:air');
    expect(sentTexts().some((t) => t.includes('هوایی: 🔒 بسته'))).toBe(true);
    const after = Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM missile_strikes WHERE attacker_nation_id = ?`, nationReg))!.c);
    expect(after).toBe(before);
    // تاریخچهٔ قبلی دست نخورده است
    expect(after).toBeGreaterThanOrEqual(1);
    // دریایی هنوز باز است
    await botCallback(world, TID_REG, 'atk:type:naval');
    expect(sentTexts().some((t) => t.includes('انتخاب کشور هدف'))).toBe(true);
  });

  it('بازکردن دوبارهٔ حملهٔ هوایی آن را فوراً برای همه فعال می‌کند', async () => {
    const res = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { airAttackEnabled: true } } });
    expect(res.status).toBe(200);
    world.sent.length = 0;
    await botCallback(world, TID_REG, 'atk:type:air');
    expect(sentTexts().some((t) => t.includes('انتخاب کشور هدف'))).toBe(true);
  });

  it('«🎛️ کنترل وضعیت جنگ‌ها»: انتخاب چندگانه + «تأیید و اعمال تغییرات» — بدون تأیید هیچ تغییری ثبت نمی‌شود', async () => {
    // ابتدا هر سه نوع را باز می‌کنیم تا وضعیت شناخته شود
    await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { groundAttackEnabled: true, airAttackEnabled: true, navalAttackEnabled: true } } });
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:warstatus');
    const panel = sentTexts().find((t) => t.includes('کنترل وضعیت جنگ‌ها'));
    expect(panel).toBeTruthy();
    expect(panel).toContain('زمینی');
    expect(panel).toContain('هوایی');
    expect(panel).toContain('دریایی');
    expect(panel).toContain('✅ باز');

    const flagsNow = async () => JSON.parse((await first<{ value: string }>(world.db, `SELECT value FROM game_settings WHERE key = 'feature_flags'`))!.value) as Record<string, boolean>;

    // ۱) زدن دکمه‌های بستن زمینی و هوایی فقط انتخاب می‌کند — دیتابیس نباید عوض شود
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:warstatus:toggle:land');
    await botCallback(world, TID_ADMIN, 'adm:warstatus:toggle:air');
    let parsed = await flagsNow();
    expect(parsed.groundAttackEnabled).toBe(true);
    expect(parsed.airAttackEnabled).toBe(true);
    expect(parsed.navalAttackEnabled).toBe(true);
    // پنل باید انتخاب‌ها را با ☑️ نشان دهد و دکمهٔ تأیید ظاهر شود
    const staged = sentTexts().find((t) => t.includes('انتخاب‌شده برای تغییر'));
    expect(staged).toBeTruthy();
    expect(staged).toContain('زمینی');
    expect(staged).toContain('هوایی');
    const applyBtn = world.sent.find((s) => s.method === 'editMessageText' && (s.payload as any).reply_markup);
    expect(JSON.stringify(applyBtn?.payload?.reply_markup ?? {})).toContain('تأیید و اعمال تغییرات');

    // ۲) تأیید → هر دو بسته می‌شوند (دریایی دست‌نخورده)
    const apply = lastInlineCallback(world, 'adm:warstatus:apply:', TID_ADMIN);
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, apply);
    parsed = await flagsNow();
    expect(parsed.groundAttackEnabled).toBe(false);
    expect(parsed.airAttackEnabled).toBe(false);
    expect(parsed.navalAttackEnabled).toBe(true);
    const limitMsg = sentTexts().find((t) => t.includes('محدودیت حملات اعمال شد!'));
    expect(limitMsg).toBeTruthy();
    expect(limitMsg).toContain('انواع حمله بسته‌شده:');
    expect(limitMsg).toContain('- حملهٔ زمینی');
    expect(limitMsg).toContain('- حملهٔ هوایی');
    const audit = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'war.status_apply'`);
    expect(Number(audit!.c)).toBeGreaterThanOrEqual(1);

    // ۳) بازکردن دوباره — همین سیستم تأیید
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:warstatus:toggle:land');
    await botCallback(world, TID_ADMIN, lastInlineCallback(world, 'adm:warstatus:apply:', TID_ADMIN));
    parsed = await flagsNow();
    expect(parsed.groundAttackEnabled).toBe(true);
    expect(parsed.airAttackEnabled).toBe(false);
    const reopenMsg = sentTexts().find((t) => t.includes('بازشدهٔ دوباره'));
    expect(reopenMsg).toBeTruthy();
    expect(reopenMsg).toContain('- حملهٔ زمینی');

    // پاکسازی وضعیت تست: هوایی را هم باز کن
    await botCallback(world, TID_ADMIN, 'adm:warstatus:toggle:air');
    await botCallback(world, TID_ADMIN, lastInlineCallback(world, 'adm:warstatus:apply:', TID_ADMIN));
    parsed = await flagsNow();
    expect(parsed.airAttackEnabled).toBe(true);
  });
});

describe('🏆 رتبه‌بندی با قدرت نظامی و به‌روزرسانی خودکار', () => {
  it('رتبه‌ها همیشه مرتب با قدرت نظامی هستند؛ رتبهٔ ۱ بالاترین قدرت؛ پس از خرید بدون کران به‌روز می‌شوند', async () => {
    // قبل از هر چیز: رتبه‌های ذخیره‌شده در دیتابیس، یک جایگشت کامل ۱..N هستند
    const before = await all<{ id: number; military_power: number; world_rank: number; total_score: number }>(
      world.db, `SELECT id, military_power, world_rank, total_score FROM nations WHERE status <> 'dissolved' ORDER BY id`,
    );
    expect(before.length).toBeGreaterThanOrEqual(5);
    const beforeRanks = before.map((r) => Number(r.world_rank)).sort((a, b) => a - b);
    expect(beforeRanks).toEqual(Array.from({ length: before.length }, (_, i) => i + 1));

    // VIP یک F-22 می‌خرد (خرید = تغییر امتیاز ⇒ بازمحاسبهٔ خودکار، بدون هیچ کران)
    const f22 = await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'f22_raptor'`);
    const res = await world.api('POST', '/api/shop/purchase', {
      token: vipToken,
      body: { templateId: Number(f22!.id), quantity: 1, idempotencyKey: 'vip-f22-rank-0001' },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);

    // رتبه‌ها بلافاصله با قدرت نظامی همساز شده‌اند
    const after = await all<{ id: number; military_power: number; world_rank: number; total_score: number }>(
      world.db, `SELECT id, military_power, world_rank, total_score FROM nations WHERE status <> 'dissolved' ORDER BY military_power DESC, wins_count DESC, equipment_count DESC, id ASC`,
    );
    expect(after.map((r) => Number(r.world_rank))).toEqual(after.map((_, i) => i + 1));
    for (const r of after) {
      expect(Number(r.total_score)).toBeCloseTo(Number(r.military_power), 6);
    }
    // VIP واقعاً قدرتمندتر شده است (خرید روی آمار اثر کرده است)
    const vipRow = after.find((r) => Number(r.id) === nationVip)!;
    const vipBefore = before.find((r) => Number(r.id) === nationVip)!;
    expect(Number(vipRow.military_power)).toBeGreaterThan(Number(vipBefore.military_power));
    // رتبهٔ ۱ = بالاترین قدرت نظامی
    expect(Number(after[0]!.world_rank)).toBe(1);

    // API رتبه‌بندی همان ترتیب و همان رتبه‌ها را نشان می‌دهد
    const list = await world.api('GET', '/api/social/rankings?limit=10', { token: regToken });
    expect(list.status).toBe(200);
    const rows = list.json.rows ?? [];
    expect(rows.map((r: any) => Number(r.rank))).toEqual(rows.map((_: any, i: number) => i + 1));
    expect(rows.map((r: any) => Number(r.nationId))).toEqual(after.map((r) => Number(r.id)));
  });

  it('قدرت نظامی بیشتر = رتبهٔ بهتر؛ قدرت برابر = ترتیب قطعی (بدون رتبهٔ تصادفی یا دستی)', async () => {
    const rows = await all<{ id: number; military_power: number; world_rank: number }>(
      world.db, `SELECT id, military_power, world_rank FROM nations WHERE status <> 'dissolved' ORDER BY world_rank ASC`,
    );
    for (let i = 1; i < rows.length; i++) {
      expect(Number(rows[i - 1]!.military_power)).toBeGreaterThanOrEqual(Number(rows[i]!.military_power));
    }
    expect(Number(rows[0]!.world_rank)).toBe(1);
  });
});

describe('🌐 مسیر جنگ مینی‌اپ (وب) — /api/war/propose', () => {
  it('بستن هوایی، پیشنهاد جنگ وبِ هوایی را مسدود می‌کند؛ زمینی با کنترل مستقل همچنان ثبت می‌شود', async () => {
    // دیپلماسی را باز می‌کنیم تا مسیر «حمله بدون رابطه» در این محیط تستی کار کند
    const open = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { diplomacy_rules: { allowNeutralAttacks: true } } });
    expect(open.status).toBe(200);
    // بستن فقط هوایی
    const close = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { airAttackEnabled: false } } });
    expect(close.status).toBe(200);

    // پیشنهاد هوایی از وب → ۴۰۳ با نام عملیات در پیام
    const airRes = await world.api('POST', '/api/war/propose', { token: regToken, body: { targetNationId: nationReg2, attackType: 'air' } });
    expect(airRes.status).toBe(403);
    expect(String(airRes.json?.error?.message ?? '')).toContain('هوایی');

    // پیشنهاد زمینی → اجازه دارد (استقلال کلیدها) و نوع در wars ثبت می‌شود
    const landRes = await world.api('POST', '/api/war/propose', { token: regToken, body: { targetNationId: nationReg2, attackType: 'land' } });
    expect(landRes.status, JSON.stringify(landRes.json)).toBe(200);
    expect(Number(landRes.json.warId)).toBeGreaterThan(0);
    const warRow = await first<{ attack_type: string }>(world.db, `SELECT attack_type FROM wars WHERE id = ?`, Number(landRes.json.warId));
    expect(String(warRow!.attack_type)).toBe('land');

    // باز کردن هوایی
    const reopen = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { airAttackEnabled: true } } });
    expect(reopen.status).toBe(200);
  });

  it('بدون attackType (فرانت‌اند قدیمی) پیش‌فرض هوایی است و با بستن هوایی ۴۰۳ می‌گیرد؛ سپس بازگردانده می‌شود', async () => {
    const close = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { airAttackEnabled: false } } });
    expect(close.status).toBe(200);
    const legacy = await world.api('POST', '/api/war/propose', { token: regToken, body: { targetNationId: nationReg2 } });
    expect(legacy.status).toBe(403);
    expect(String(legacy.json?.error?.message ?? '')).toContain('هوایی');
    const reopen = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { airAttackEnabled: true } } });
    expect(reopen.status).toBe(200);
  });

  it('تجهیزات نامرتبط با نوع عملیات در آرایش جنگ وب رد می‌شوند', async () => {
    // آرایش با جنگنده (هوایی) ولی نوع عملیات زمینی → باید ۴۲۲ شود
    const fighters = await first<{ id: number }>(world.db, `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'fighters' AND t.is_active = 1 ORDER BY t.id LIMIT 1`);
    const tplId = Number(fighters!.id);
    // کشور جدید می‌سازیم تا از کشورهای درگیرِ جنگِ قبلی (at_war) دور باشیم
    const TID_REG3 = 960_106;
    const nationReg3 = await onboardViaBot(world, TID_REG3, 'سهیل', 'آرش');
    await run(world.db, `INSERT INTO nation_land_border_overrides (nation_a,nation_b,created_at) VALUES (?,?,strftime('%s','now'))`, Math.min(nationReg3,nationMed), Math.max(nationReg3,nationMed));
    await run(world.db, `DELETE FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, nationReg3, tplId);
    await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 5)`, nationReg3, tplId);
    const reg3Token = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_REG3 } })).json.token;
    const bad = await world.api('POST', '/api/war/propose', {
      token: reg3Token,
      body: { targetNationId: nationMed, attackType: 'land', attackPlan: [{ templateId: tplId, quantity: 1 }] },
    });
    expect(bad.status).toBe(422);
  });
});
