import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';
import { Db } from '../../apps/worker/src/core/db';
import { loadSettings } from '../../apps/worker/src/core/settings';
import { loadNation } from '../../apps/worker/src/db/queries';
import { defenseCombatantOf } from '../../apps/worker/src/services/warService';

let world: World; let a = 0; let b = 0; let tank = 0; let car = 0; let userToken = ''; let adminToken = '';
const A = 997_001, B = 997_002, ADMIN = 997_003;
const messages = () => world.sent.filter((m) => m.method === 'sendMessage' && m.payload.chat_id === '@ExerciseTest' && String(m.payload.text).includes('رزمایش'));
const fuel = async () => Number((await first<any>(world.db, `SELECT stock FROM nation_resources WHERE nation_id = ? AND resource_key = 'fuel'`, a))!.stock);
const tankQty = async () => Number((await first<any>(world.db, `SELECT quantity FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, a, tank))!.quantity);
const combat = async () => { const db = new Db(world.db); return defenseCombatantOf(db, await loadNation(db, a), await loadSettings(db, { force: true })); };

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN), env: { TELEGRAM_CHANNEL_ID: '@ExerciseTest' } });
  a = await onboardViaBot(world, A, 'رزمایشستان', 'آزاده');
  b = await onboardViaBot(world, B, 'دفاعستان', 'داریوش');
  await run(world.db, `INSERT INTO nation_land_border_overrides (nation_a,nation_b,created_at) VALUES (?,?,strftime('%s','now'))`, Math.min(a,b), Math.max(a,b));
  await botText(world, ADMIN, '/start admin'); adminToken = (await world.login(ADMIN)).token; userToken = (await world.login(A)).token;
  tank = Number((await first<any>(world.db, `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'tanks' ORDER BY t.id LIMIT 1`))!.id);
  car = Number((await first<any>(world.db, `SELECT id FROM equipment_templates WHERE code = 'car_peugeot'`))!.id);
  await run(world.db, `UPDATE equipment_templates SET attack_points = 10, defense_points = 10 WHERE id = ?`, tank);
  await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 100)
    ON CONFLICT(nation_id, template_id) DO UPDATE SET quantity = 100`, a, tank);
  await run(world.db, `UPDATE nation_resources SET stock = 1000 WHERE nation_id = ? AND resource_key = 'fuel'`, a);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('رزمایش با سوخت، قفل و پاداش واقعی', () => {
  let beforeDefense = 0;
  it('از منوی عملیات در دسترس است و هر سه نوع و سوخت انبار را نشان می‌دهد', async () => {
    await botCallback(world, A, 'nav:war');
    expect(lastInlineCallback(world, 'ex:home', A)).toBe('ex:home');
    await botCallback(world, A, 'ex:home');
    for (const k of ['land', 'air', 'naval']) expect(lastInlineCallback(world, `ex:type:${k}`, A)).toBe(`ex:type:${k}`);
    expect((await combat()).defensePower).toBeGreaterThanOrEqual(0);
    beforeDefense = (await combat()).defensePower;
  });

  it('تأیید تکراری تنها یک رزمایش می‌سازد و دقیقاً همان نیرو و سوخت را قفل می‌کند', async () => {
    world.sent.length = 0;
    await botCallback(world, A, `ex:qty:land:${tank}:60`);
    const confirm = lastInlineCallback(world, 'ex:yes:', A);
    await botCallback(world, B, confirm);
    await Promise.all([botCallback(world, A, confirm), botCallback(world, A, confirm)]);
    expect(await fuel()).toBe(940); expect(await tankQty()).toBe(100);
    const exercises = await all<any>(world.db, `SELECT * FROM military_exercises WHERE nation_id = ?`, a);
    expect(exercises).toHaveLength(1); expect(Number(exercises[0].quantity)).toBe(60);
    expect(Number(exercises[0].ends_at) - Number(exercises[0].starts_at)).toBe(28800);
    expect(exercises[0].delivery_status).toBe('delivered'); expect(messages()).toHaveLength(1);
    const arsenal = await world.api('GET', '/api/player/arsenal', { token: userToken });
    const item = arsenal.json.groups.flatMap((g: any) => g.items).find((i: any) => i.templateId === tank);
    expect([item.quantity, item.exerciseLocked, item.total]).toEqual([40, 60, 100]);
    const after = (await combat()).defensePower;
    const fort = Number((await first<any>(world.db, `SELECT fortification_level FROM nation_settings WHERE nation_id = ?`, a))?.fortification_level ?? 0);
    expect(after - beforeDefense).toBeCloseTo(60 * 10 * (1 + fort * 0.02) * 0.2, 2);
    await runCron(world, adminToken, ['exercise_announcements']); expect(messages()).toHaveLength(1);
  });

  it('استقرار و بازگشت موازی نمی‌توانند ذخیرهٔ آزاد یا مستقر را بیش از یک بار مصرف کنند', async () => {
    const req = (path: string, quantity: number) => world.api('POST', `/api/player/arsenal/${path}`, { token: userToken, body: { templateId: tank, quantity } });
    const deploy = await Promise.all([req('deploy', 25), req('deploy', 25)]);
    expect(deploy.map((x) => x.status).sort()).toEqual([200, 422]);
    expect(Number((await first<any>(world.db, `SELECT quantity FROM nation_deployed WHERE nation_id = ? AND template_id = ?`, a, tank))!.quantity)).toBe(25);
    const recall = await Promise.all([req('recall', 25), req('recall', 25)]);
    expect(recall.map((x) => x.status).sort()).toEqual([200, 422]);
  });

  it('در حمله فقط نیروهای آزاد قابل انتخاب‌اند و استقرار پس از پیش‌نمایش مانع شلیک می‌شود', async () => {
    await botCallback(world, A, `atktype:qty:land:${b}:${tank}:100`);
    const flow = (await first<any>(world.db, `SELECT data FROM bot_flow_states WHERE user_id = (SELECT owner_user_id FROM nations WHERE id = ?)`, a))!;
    expect(JSON.parse(flow.data).plan.find((p: any) => p.templateId === tank).quantity).toBe(40);
    await botCallback(world, A, `atktype:preview:land:${b}`);
    const go = lastInlineCallback(world, `atktype:go:land:${b}:`, A);
    expect((await world.api('POST', '/api/player/arsenal/deploy', { token: userToken, body: { templateId: tank, quantity: 5 } })).status).toBe(200);
    await botCallback(world, A, go);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM missile_strikes WHERE attacker_nation_id = ?`, a))!.n)).toBe(0);
    expect(await tankQty()).toBe(100);
    await world.api('POST', '/api/player/arsenal/recall', { token: userToken, body: { templateId: tank, quantity: 5 } });
    await botCallback(world, A, go);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM missile_strikes WHERE attacker_nation_id = ?`, a))!.n)).toBe(1);
    expect(await tankQty()).toBe(60);
  });

  it('پس از ۸ ساعت پاداش همان نیرو و قفل حمله هم‌زمان منقضی می‌شوند', async () => {
    const trained = (await combat()).defensePower;
    await run(world.db, `UPDATE military_exercises SET starts_at = strftime('%s','now') - 28801, ends_at = strftime('%s','now') - 1 WHERE nation_id = ?`, a);
    const expired = (await combat()).defensePower;
    expect(trained).toBeGreaterThan(expired);
    const arsenal = await world.api('GET', '/api/player/arsenal', { token: userToken });
    const item = arsenal.json.groups.flatMap((g: any) => g.items).find((i: any) => i.templateId === tank);
    expect([item.quantity, item.exerciseLocked, item.total]).toEqual([60, 0, 60]);
  });

  it('شکست ثبت لاگ کل عملیات و مصرف سوخت را برمی‌گرداند', async () => {
    const before = await fuel(); const count = (await all(world.db, `SELECT id FROM military_exercises WHERE nation_id = ?`, a)).length;
    await botCallback(world, A, `ex:qty:land:${tank}:10`);
    const confirm = lastInlineCallback(world, 'ex:yes:', A);
    await run(world.db, `CREATE TRIGGER test_exercise_abort BEFORE INSERT ON audit_logs WHEN NEW.action = 'exercise.start' BEGIN SELECT RAISE(ABORT, 'test'); END`);
    await botCallback(world, A, confirm);
    expect(await fuel()).toBe(before); expect((await all(world.db, `SELECT id FROM military_exercises WHERE nation_id = ?`, a))).toHaveLength(count);
    await run(world.db, `DROP TRIGGER test_exercise_abort`);
    await botCallback(world, A, confirm);
    expect(await fuel()).toBe(before - 10);
  });

  it('خودروی قفل‌شدهٔ رزمایش قابل فروش نیست', async () => {
    await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 5)
      ON CONFLICT(nation_id, template_id) DO UPDATE SET quantity = 5`, a, car);
    await botCallback(world, A, `ex:qty:land:${car}:4`);
    await botCallback(world, A, lastInlineCallback(world, 'ex:yes:', A));
    await botCallback(world, A, 'car:qty:sell:peugeot:1');
    const confirm = lastInlineCallback(world, 'car:do:', A);
    // Inventory changes between preview and confirmation cannot consume a reserved vehicle.
    await run(world.db, `UPDATE nation_inventory SET quantity = 4 WHERE nation_id = ? AND template_id = ?`, a, car);
    await botCallback(world, A, confirm);
    expect(Number((await first<any>(world.db, `SELECT quantity FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, a, car))!.quantity)).toBe(4);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM car_trades WHERE nation_id = ?`, a))!.n)).toBe(0);
  });
});
