import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

let world: World;
let attacker = 0;
let defender = 0;
let fighter = 0;
const ADMIN = 993_001;
const PLAYER = 993_002;
const TARGET = 993_003;

const count = async () => Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM missile_strikes WHERE attacker_nation_id = ?`, attacker))!.c);
const quantity = async () => Number((await first<{ quantity: number }>(world.db, `SELECT quantity FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, attacker, fighter))!.quantity);
let currentAttack = '';
const stage = async (qty: number) => {
  await botCallback(world, PLAYER, `atktype:qty:air:${defender}:${fighter}:${qty}`);
  await botCallback(world, PLAYER, `atktype:preview:air:${defender}`);
  currentAttack = lastInlineCallback(world, `atktype:go:air:${defender}:`, PLAYER);
};
const attack = (callback = currentAttack) => botCallback(world, PLAYER, callback);
const toggleAir = async () => {
  await botCallback(world, ADMIN, 'adm:warstatus:toggle:air');
  await botCallback(world, ADMIN, lastInlineCallback(world, 'adm:warstatus:apply:', ADMIN));
};

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN) });
  attacker = await onboardViaBot(world, PLAYER);
  defender = await onboardViaBot(world, TARGET);
  await botText(world, ADMIN, '/start admin');
  fighter = Number((await first<{ id: number }>(world.db, `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'fighters' AND t.is_active = 1 ORDER BY t.id LIMIT 1`))!.id);
  await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 10)
                       ON CONFLICT(nation_id, template_id) DO UPDATE SET quantity = 10`, attacker, fighter);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('ثبت اتمیک حمله و کنترل قدیمی', () => {
  it('آرایش قدیمی و دکمهٔ حملهٔ قدیمی پس از بستن هوایی هیچ مهماتی مصرف نمی‌کنند', async () => {
    await stage(8);
    const before = await count();
    await toggleAir();
    world.sent.length = 0;
    await attack();
    await botCallback(world, PLAYER, `war:go:${defender}`);
    expect(await count()).toBe(before);
    expect(await quantity()).toBe(10);
    expect(world.sent.some((m) => m.method === 'answerCallbackQuery' && String(m.payload.text).includes('بسته'))).toBe(true);
    await toggleAir();
  });

  it('خطای کسر مهمات ثبت حمله را نیز برمی‌گرداند و پیش‌نویس قابل تلاش دوباره است', async () => {
    await stage(8);
    const before = await count();
    await run(world.db, `CREATE TRIGGER test_strike_rollback BEFORE UPDATE OF quantity ON nation_inventory
                         WHEN OLD.nation_id = ${attacker} AND OLD.template_id = ${fighter}
                         BEGIN SELECT RAISE(ABORT, 'simulated inventory failure'); END`);
    await attack();
    expect(await count()).toBe(before);
    expect(await quantity()).toBe(10);
    await run(world.db, `DROP TRIGGER test_strike_rollback`);
    await attack();
    expect(await count()).toBe(before + 1);
    expect(await quantity()).toBe(2);
  });

  it('دو درخواست هم‌زمان نمی‌توانند از موجودی یکسان بیشتر شلیک کنند', async () => {
    await run(world.db, `UPDATE nation_inventory SET quantity = 10 WHERE nation_id = ? AND template_id = ?`, attacker, fighter);
    await stage(8);
    const before = await count();
    await Promise.all([attack(), attack()]);
    expect(await count()).toBe(before + 1);
    expect(await quantity()).toBe(2);
  });

  it('قالب تکراری پیش از کسر ادغام می‌شود و مجموع بیش از موجودی رد می‌شود', async () => {
    await run(world.db, `UPDATE nation_inventory SET quantity = 10 WHERE nation_id = ? AND template_id = ?`, attacker, fighter);
    await stage(1);
    const saved = (await first<{ data: string }>(world.db, `SELECT data FROM bot_flow_states WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, PLAYER))!;
    const draft = (qty: number) => JSON.stringify({ targetNationId: defender, attackType: 'air', token: JSON.parse(saved.data).token, plan: [
      { templateId: fighter, quantity: qty }, { templateId: fighter, quantity: qty },
    ] });
    await run(world.db, `UPDATE bot_flow_states SET data = ? WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, draft(6), PLAYER);
    const before = await count();
    await attack();
    expect(await count()).toBe(before);
    expect(await quantity()).toBe(10);
    await run(world.db, `UPDATE bot_flow_states SET data = ? WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, draft(4), PLAYER);
    await attack();
    expect(await count()).toBe(before + 1);
    expect(await quantity()).toBe(2);
    const strike = (await first<{ equipment_json: string; missiles_fired: number }>(world.db, `SELECT equipment_json, missiles_fired FROM missile_strikes WHERE attacker_nation_id = ? ORDER BY id DESC LIMIT 1`, attacker))!;
    expect(Number(strike.missiles_fired)).toBe(8);
    expect(JSON.parse(strike.equipment_json)).toHaveLength(1);
    expect(JSON.parse(strike.equipment_json)[0].quantity).toBe(8);
  });

  it('آرایش منقضی‌شده با دکمهٔ قدیمی ثبت نمی‌شود', async () => {
    await run(world.db, `UPDATE nation_inventory SET quantity = 10 WHERE nation_id = ? AND template_id = ?`, attacker, fighter);
    await stage(5);
    await run(world.db, `UPDATE bot_flow_states SET expires_at = 1 WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, PLAYER);
    const before = await count();
    await attack();
    expect(await count()).toBe(before);
    expect(await quantity()).toBe(10);
  });


  it('پیش‌نمایش قدیمی پس از تغییر آرایش بی‌اثر است و پیش‌نمایش تازه حفظ می‌شود', async () => {
    await run(world.db, `UPDATE nation_inventory SET quantity = 20 WHERE nation_id = ? AND template_id = ?`, attacker, fighter);
    await stage(2);
    const oldButton = currentAttack;
    await stage(3);
    const newButton = currentAttack;
    expect(newButton).not.toBe(oldButton);
    const before = await count();
    await attack(oldButton);
    expect(await count()).toBe(before);
    expect(await quantity()).toBe(20);
    await attack(newButton);
    expect(await count()).toBe(before + 1);
    expect(await quantity()).toBe(17);
  });

  it('دوبار فشردن هم‌زمان حتی با موجودی کافی برای هر دو فقط یک حمله ثبت می‌کند', async () => {
    await run(world.db, `UPDATE nation_inventory SET quantity = 20 WHERE nation_id = ? AND template_id = ?`, attacker, fighter);
    await stage(4);
    const before = await count();
    await Promise.all([attack(), attack()]);
    expect(await count()).toBe(before + 1);
    expect(await quantity()).toBe(16);
  });

  it('خطای ثبت خبر، شلیک و کسر و اعلان و پیش‌نویس را یکجا برمی‌گرداند', async () => {
    await run(world.db, `UPDATE nation_inventory SET quantity = 20 WHERE nation_id = ? AND template_id = ?`, attacker, fighter);
    await stage(4);
    const before = await count();
    const beforeAlerts = Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM notifications WHERE nation_id = ? AND title = '🚨 حمله موشکی به کشور شما'`, defender))!.c);
    await run(world.db, `CREATE TRIGGER test_strike_feed_rollback BEFORE INSERT ON announcements
                         WHEN NEW.title LIKE '🚨 حمله%'
                         BEGIN SELECT RAISE(ABORT, 'simulated strike feed failure'); END`);
    try { await attack(); } finally { await run(world.db, `DROP TRIGGER test_strike_feed_rollback`); }
    expect(await count()).toBe(before);
    expect(await quantity()).toBe(20);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM notifications WHERE nation_id = ? AND title = '🚨 حمله موشکی به کشور شما'`, defender))!.c)).toBe(beforeAlerts);
    await attack();
    expect(await count()).toBe(before + 1);
    expect(await quantity()).toBe(16);
  });

});
