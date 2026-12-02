import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorld, execScript, first, MIGRATIONS, run, type World } from '../helpers/harness';

let world: World;
const TID = 991_901;
let nationId = 0;
let token = '';

beforeAll(async () => {
  // Real earlier schema + existing players and loans: seed happens before the
  // new migration, as on an already deployed game (not just a fresh install).
  world = await createWorld({ throughMigration: '0020_cities_economic_media.sql' });
  await run(world.db, `INSERT INTO users (telegram_user_id) VALUES (?)`, TID);
  const user = (await first<{ id: number }>(world.db, `SELECT id FROM users WHERE telegram_user_id = ?`, TID))!;
  const now = Math.floor(Date.now() / 1000);
  await run(world.db, `INSERT INTO nations (owner_user_id, name, flag, leader_name, treasury, income_anchor_at, starter_template_id)
                       VALUES (?, 'کشور قدیمی', '🇩🇪', 'فرمانده', 5000000, ?, 1)`, user.id, now - 86460);
  nationId = Number((await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = ?`, user.id))!.id);
  await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity)
                      SELECT ?, ti.equipment_template_id, ti.quantity FROM starter_template_items ti WHERE ti.starter_template_id = 1`, nationId);
  // One extra steel plant was purchased before the upgrade.
  await run(world.db, `UPDATE nation_inventory SET quantity = quantity + 1
                       WHERE nation_id = ? AND template_id = (SELECT id FROM equipment_templates WHERE code = 'steel_plant')`, nationId);
  // Two original iron mines were lost before the upgrade; the backfill may
  // not reserve those slots as starter units when replacements are bought.
  await run(world.db, `UPDATE nation_inventory SET quantity = 1 WHERE nation_id = ? AND template_id = (SELECT id FROM equipment_templates WHERE code = 'iron_mine')`, nationId);
  await run(world.db, `UPDATE equipment_templates SET income_per_cycle = 1000000 WHERE code = 'steel_plant'`);
  await run(world.db, `INSERT INTO nation_economy (nation_id, factory_income, mine_income, starter_factory_count, starter_mine_count,
                      starter_factory_template_income, starter_mine_template_income, starter_flat_factories, starter_flat_mines)
                      VALUES (?, 150000, 100000, 3, 5, 3600000, 5300000, 0, 0)`, nationId);
  await run(world.db, `INSERT INTO nation_settings (nation_id) VALUES (?)`, nationId);
  // Before the migration a partial payment could only reduce 11,000 to 10,500
  // because the old CHECK constraint did not allow a debt below 10,000.
  await run(world.db, `INSERT INTO nation_loans (nation_id, principal, interest_rate, repay_amount, status, created_at, due_at)
                      VALUES (?, 10000, 0.1, 10500, 'active', ?, ?)`, nationId, now - 100, now + 100);
  // Older installations might have initialized only part of their market.
  await run(world.db, `DELETE FROM equipment_templates WHERE code IN ('bauxite_mine', 'car_factory')`);
  // A deployed worker uses the full current schema, so exercise *all* new
  // migrations against the populated old database before invoking new code.
  const start = MIGRATIONS.findIndex((m) => m.name === '0021_nation_damage_and_industry.sql');
  for (const migration of MIGRATIONS.slice(start)) await execScript(world.db, migration.sql);
  expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  token = (await world.login(TID)).token;
}, 240_000);

afterAll(async () => { await world.dispose(); });

describe('ارتقا از دیتابیس واقعی قدیمی', () => {
  it('قالب‌های اقتصادی گمشدهٔ کاتالوگ قدیمی با قیمت صحیح ساخته می‌شوند', async () => {
    const rows = await world.db.prepare(`SELECT code, price, income_per_cycle FROM equipment_templates WHERE code IN ('bauxite_mine', 'car_factory') ORDER BY code`).all<{ code: string; price: number; income_per_cycle: number }>();
    expect(rows.results).toEqual([
      { code: 'bauxite_mine', price: 7_000_000, income_per_cycle: 8_000_000 },
      { code: 'car_factory', price: 10_000_000, income_per_cycle: 13_000_000 },
    ]);
  });

  it('ماندهٔ وام و خزانهٔ قبلی حفظ می‌شوند، پرداخت جزئی زیر اصل وام ممکن است', async () => {
    const row = (await first<{ repay_amount: number; remaining_amount: number }>(world.db, `SELECT repay_amount, remaining_amount FROM nation_loans WHERE nation_id = ?`, nationId))!;
    expect(Number(row.repay_amount)).toBe(11000);
    expect(Number(row.remaining_amount)).toBe(10500);
    const before = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury);
    expect(before).toBe(5_000_000);
    const pay = await world.api('POST', '/api/player/bank/loan/repay', { token, body: { amount: 3000 } });
    expect(pay.status, JSON.stringify(pay.json)).toBe(200);
    expect(pay.json.remaining).toBe(7500);
    expect((await world.api('GET', '/api/player/bank', { token })).json.canTakeLoan).toBe(false);
  });

  it('موجودی بستهٔ اولیه دوباره درآمد کاتالوگ نمی‌گیرد، اما یک کارخانهٔ خریداری‌شده درآمد جدید دارد', async () => {
    const starter = (await first<{ quantity: number }>(world.db,
      `SELECT quantity FROM nation_starter_industries WHERE nation_id = ? AND template_id = (SELECT id FROM equipment_templates WHERE code = 'steel_plant')`, nationId))!;
    expect(Number(starter.quantity)).toBe(2);
    const claim = await world.api('POST', '/api/player/bank/income-claim', { token, body: {} });
    expect(claim.status, JSON.stringify(claim.json)).toBe(200);
    expect(claim.json.total).toBe(12_210_000);
    expect((await first<{ damage_percent: number }>(world.db, `SELECT damage_percent FROM nations WHERE id = ?`, nationId))!.damage_percent).toBe(0);
  });

  it('ساختمان اولیهٔ نابودشده پیش از ارتقا مانع درآمد کامل خرید جایگزین نمی‌شود', async () => {
    const iron = (await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'iron_mine'`))!.id;
    const starter = (await first<{ quantity: number }>(world.db, `SELECT quantity FROM nation_starter_industries WHERE nation_id = ? AND template_id = ?`, nationId, iron))!;
    expect(Number(starter.quantity)).toBe(1);
    const buy = await world.api('POST', '/api/shop/purchase', { token, body: { templateId: iron, quantity: 1, idempotencyKey: 'upgrade-iron-01' } });
    expect(buy.status, JSON.stringify(buy.json)).toBe(200);
    await run(world.db, `UPDATE nations SET income_anchor_at = income_anchor_at - 86400 WHERE id = ?`, nationId);
    const claim = await world.api('POST', '/api/player/bank/income-claim', { token, body: {} });
    expect(claim.status).toBe(200);
    expect(claim.json.total).toBe(21_210_000);
  });
});
