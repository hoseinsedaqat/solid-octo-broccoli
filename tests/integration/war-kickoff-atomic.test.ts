import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';
import { warTxKey } from '../../apps/worker/src/core/ids';

let world: World;
const ADMIN = 995_001;
const PLAYER = 995_002;
const DEFENDER = 995_003;
let attacker = 0;
let target = 0;
let fighter = 0;
let token = '';

const nation = async (id: number) => (await first<{ status: string; treasury: number }>(world.db, `SELECT status, treasury FROM nations WHERE id = ?`, id))!;
const wars = async () => Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM wars WHERE attacker_nation_id = ?`, attacker))!.c);
const plan = (quantity: number) => [{ templateId: fighter, quantity }, { templateId: fighter, quantity }];
const propose = (entries: ReturnType<typeof plan>) => world.api('POST', '/api/war/propose', { token, body: { targetNationId: target, attackType: 'air', attackPlan: entries } });

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN) });
  attacker = await onboardViaBot(world, PLAYER);
  target = await onboardViaBot(world, DEFENDER);
  token = (await world.login(PLAYER)).token;
  const admin = (await world.login(ADMIN)).token;
  fighter = Number((await first<{ id: number }>(world.db, `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'fighters' AND t.is_active = 1 ORDER BY t.id LIMIT 1`))!.id);
  await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 10)
                       ON CONFLICT(nation_id, template_id) DO UPDATE SET quantity = 10`, attacker, fighter);
  const settings = await world.api('POST', '/api/admin/settings', { token: admin, body: { battle_params: { warEntryTaxRate: 0.1 } } });
  expect(settings.status, JSON.stringify(settings.json)).toBe(200);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('شروع اتمیک جنگ وب', () => {
  it('آیتم تکراری قبل از بررسی موجودی ادغام می‌شود', async () => {
    const result = await propose(plan(6)); // 6 + 6 > 10; neither line is checked in isolation
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(await wars()).toBe(0);
    expect((await nation(attacker)).status).toBe('active');
  });

  it('خطای ثبت خبر، جنگ و وضعیت و هزینهٔ ورود و دیپلماسی را هم برمی‌گرداند', async () => {
    const before = Number((await nation(attacker)).treasury);
    await run(world.db, `CREATE TRIGGER test_kickoff_failure BEFORE INSERT ON announcements
                         WHEN NEW.title = 'جنگ آغاز شد'
                         BEGIN SELECT RAISE(ABORT, 'simulated kickoff failure'); END`);
    try {
      const result = await propose(plan(4));
      expect(result.status).toBeGreaterThanOrEqual(500);
    } finally {
      await run(world.db, `DROP TRIGGER test_kickoff_failure`);
    }
    expect(await wars()).toBe(0);
    expect(await nation(attacker)).toEqual({ status: 'active', treasury: before });
    expect((await nation(target)).status).toBe('active');
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ? AND type = 'war_cost'`, attacker))!.c)).toBe(0);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM diplomatic_requests WHERE kind = 'war' AND from_nation_id = ?`, attacker))!.c)).toBe(0);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'war.propose'`))!.c)).toBe(0);
  });

  it('درخواست‌های هم‌زمان فقط یک جنگ و یک هزینه با ماندهٔ درست ثبت می‌کنند', async () => {
    const before = Number((await nation(attacker)).treasury);
    const [a, b] = await Promise.all([propose(plan(4)), propose(plan(4))]);
    expect([a.status, b.status].filter((status) => status === 200)).toHaveLength(1);
    expect(await wars()).toBe(1);
    const successful = a.status === 200 ? a : b;
    const cost = Number(successful.json.preview.entryCost);
    expect(cost).toBe(Math.round(before * 0.1));
    expect(Number((await nation(attacker)).treasury)).toBe(before - cost);
    expect((await nation(attacker)).status).toBe('at_war');
    expect((await nation(target)).status).toBe('at_war');
    const war = (await first<{ attack_plan: string }>(world.db, `SELECT attack_plan FROM wars WHERE id = ?`, successful.json.warId))!;
    expect(JSON.parse(war.attack_plan)).toEqual([{ templateId: fighter, quantity: 8 }]);
    const ledger = await all<{ amount: number; balance_before: number; balance_after: number; reference_id: number; idempotency_key: string }>(world.db,
      `SELECT amount, balance_before, balance_after, reference_id, idempotency_key FROM transactions WHERE nation_id = ? AND type = 'war_cost'`, attacker);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ amount: -cost, balance_before: before, balance_after: before - cost, reference_id: successful.json.warId, idempotency_key: warTxKey('entry', successful.json.warId, 'attacker') });
    const relations = await all<{ status: string }>(world.db, `SELECT status FROM diplomatic_relations WHERE (nation_id = ? AND other_nation_id = ?) OR (nation_id = ? AND other_nation_id = ?)`, attacker, target, target, attacker);
    expect(relations.map((r) => r.status)).toEqual(['enemy', 'enemy']);
  });
});
