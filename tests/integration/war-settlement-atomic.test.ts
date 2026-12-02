import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import type { Sql } from '../../apps/worker/src/core/sql';
import { loadSettings } from '../../apps/worker/src/core/settings';
import { adminStopWar, defenseCombatantOf, expireProposal, finalizeWar, listDueWars, resolveRound } from '../../apps/worker/src/services/warService';
import { loadNation } from '../../apps/worker/src/db/queries';
import { all, botCallback, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';

let world: World, fighter = 0, ship = 0, adminToken = '', adminUser = 0;
let nextUser = 993_000;
const ADMIN = 992_999;
const db = () => new Db(world.db);
const rows = (sql: string, ...args: unknown[]) => all<any>(world.db, sql, ...args);
const one = (sql: string, ...args: unknown[]) => first<any>(world.db, sql, ...args);
const inventories = async (a: number, b: number) => rows(`SELECT nation_id,template_id,quantity FROM nation_inventory WHERE nation_id IN (?,?) ORDER BY nation_id,template_id`, a, b);
const status = async (id: number) => one(`SELECT * FROM wars WHERE id=?`, id);

async function pair() {
  const aid = ++nextUser, bid = ++nextUser;
  const a = await onboardViaBot(world, aid), b = await onboardViaBot(world, bid);
  const ta = (await world.login(aid)).token, tb = (await world.login(bid)).token;
  for (const n of [a, b]) {
    await run(world.db, `INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,100) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=100`, n, fighter);
    await run(world.db, `UPDATE nations SET treasury=100000 WHERE id=?`, n);
  }
  return { a, b, aid, bid, ta, tb };
}

async function start(a: number, b: number, token: string, quantity = 60) {
  const res = await world.api('POST', '/api/war/propose', { token, body: { targetNationId: b, indemnityOffered: 5000, attackPlan: [{ templateId: fighter, quantity }] } });
  expect(res.status, res.text).toBe(200);
  return Number(res.json.warId);
}

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN) });
  adminToken = (await world.login(ADMIN)).token;
  adminUser = Number((await one(`SELECT id FROM users WHERE telegram_user_id=?`, ADMIN))!.id);
  fighter = Number((await one(`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='fighters' AND t.is_active=1 ORDER BY t.id LIMIT 1`))!.id);
  ship = Number((await one(`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='ships' AND t.is_active=1 ORDER BY t.id LIMIT 1`))!.id);
  await run(world.db, `UPDATE equipment_templates SET attack_points=10,defense_points=10 WHERE id IN (?,?)`, fighter, ship);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('تسویهٔ اتمیک جنگ و تعهد نیروها', () => {
  it('خطای گزارش نوبت همهٔ تغییرات را برمی‌گرداند؛ فرد غیرطرف و درخواست موازی نوبت اضافی اجرا نمی‌کنند', async () => {
    const { a, b, ta, tb } = await pair();
    const outsiderId = ++nextUser, outsider = await onboardViaBot(world, outsiderId), outsiderToken = (await world.login(outsiderId)).token;
    void outsider;
    const warId = await start(a, b, ta);
    const beforeWar = await status(warId), beforeInv = await inventories(a, b);
    const denied = await world.api('POST', `/api/war/${warId}/round`, { token: outsiderToken });
    expect(denied.status).toBe(403);
    expect(await rows(`SELECT id FROM battles WHERE war_id=?`, warId)).toHaveLength(0);
    await run(world.db, `CREATE TRIGGER fail_war_report BEFORE INSERT ON battle_reports WHEN NEW.war_id=${warId} BEGIN SELECT RAISE(ABORT,'report fault'); END`);
    const fault = await world.api('POST', `/api/war/${warId}/round`, { token: ta });
    expect(fault.status).toBe(500);
    expect(await status(warId)).toEqual(beforeWar);
    expect(await inventories(a, b)).toEqual(beforeInv);
    expect(await rows(`SELECT id FROM battles WHERE war_id=?`, warId)).toHaveLength(0);
    await run(world.db, `DROP TRIGGER fail_war_report`);
    const [x, y] = await Promise.all([
      world.api('POST', `/api/war/${warId}/round`, { token: ta }),
      world.api('POST', `/api/war/${warId}/round`, { token: tb }),
    ]);
    expect([x.status, y.status].filter((s) => s === 200), `${x.text} / ${y.text}`).toHaveLength(1);
    expect((await status(warId)).rounds_played).toBe(1);
    expect(await rows(`SELECT id FROM battles WHERE war_id=?`, warId)).toHaveLength(1);
    expect(await rows(`SELECT id FROM battle_reports WHERE war_id=?`, warId)).toHaveLength(1);
  });

  it('کران با فهرست قدیمی یا فهرست مهلت‌گذشتهٔ قدیمی نوبت/پایان اضافی ثبت نمی‌کند', async () => {
    const { a, b, ta } = await pair();
    const warId = await start(a, b, ta);
    const settings = await loadSettings(db(), { force: true }), now = Math.floor(Date.now() / 1000);
    const due = (await listDueWars(db(), now, 100)).find((w) => Number(w.id) === warId)!;
    expect(due).toBeTruthy();
    await resolveRound(db(), warId, settings, { now, expectedRound: Number(due.rounds_played) });
    await expect(resolveRound(db(), warId, settings, { now, expectedRound: Number(due.rounds_played) })).rejects.toThrow();
    await expect(finalizeWar(db(), warId, settings, now, undefined, { expectedRounds: Number(due.rounds_played), overdueBefore: now })).rejects.toThrow();
    expect((await status(warId)).rounds_played).toBe(1);
    expect((await status(warId)).status).toBe('active');
  });

  it('پایان جنگ در خطای اعلان کاملاً برمی‌گردد و غرامت از خزانهٔ واقعی هنگام تسویه فقط یک بار ثبت می‌شود', async () => {
    const { a, b, ta } = await pair();
    const warId = await start(a, b, ta);
    await run(world.db, `UPDATE wars SET attacker_power=1000,defender_power=500 WHERE id=?`, warId);
    await run(world.db, `INSERT INTO battles(war_id,round_no,attacker_losses,defender_losses,winner) VALUES(?,1,200,300,'attacker')`, warId);
    await run(world.db, `UPDATE nations SET treasury=1000 WHERE id=?`, b);
    const beforeWar = await status(warId), beforeInv = await inventories(a, b);
    const beforeNations = await rows(`SELECT id,treasury,status,wars_count,wins_count,losses_count FROM nations WHERE id IN (?,?) ORDER BY id`, a, b);
    const beforeExt = await rows(`SELECT nation_id,satisfaction,stability FROM nation_state_ext WHERE nation_id IN (?,?) ORDER BY nation_id`, a, b);
    const settings = await loadSettings(db(), { force: true });
    await run(world.db, `CREATE TRIGGER fail_war_end BEFORE INSERT ON notifications WHEN NEW.kind='war_end' BEGIN SELECT RAISE(ABORT,'end fault'); END`);
    await expect(finalizeWar(db(), warId, settings)).rejects.toThrow();
    expect(await status(warId)).toEqual(beforeWar);
    expect(await inventories(a, b)).toEqual(beforeInv);
    expect(await rows(`SELECT id,treasury,status,wars_count,wins_count,losses_count FROM nations WHERE id IN (?,?) ORDER BY id`, a, b)).toEqual(beforeNations);
    expect(await rows(`SELECT nation_id,satisfaction,stability FROM nation_state_ext WHERE nation_id IN (?,?) ORDER BY nation_id`, a, b)).toEqual(beforeExt);
    expect(await rows(`SELECT * FROM nation_damage_sites WHERE nation_id IN (?,?)`, a, b)).toHaveLength(0);
    expect(await rows(`SELECT * FROM transactions WHERE reference_type='war' AND reference_id=? AND type='war_indemnity'`, warId)).toHaveLength(0);
    await run(world.db, `DROP TRIGGER fail_war_end`);
    class CompetingSpendDb extends Db {
      private changed = false;
      override async batch(stmts: Sql[]): Promise<D1Result[]> {
        if (!this.changed && stmts[0]?.sql.includes("UPDATE wars SET status='ended'")) {
          this.changed = true;
          await run(world.db, `UPDATE nations SET treasury=321 WHERE id=?`, b);
        }
        return super.batch(stmts);
      }
    }
    const paid = await finalizeWar(new CompetingSpendDb(world.db), warId, settings);
    expect(paid.indemnity).toBe(321);
    const [again1, again2] = await Promise.all([finalizeWar(db(), warId, settings), finalizeWar(db(), warId, settings)]);
    expect([again1.indemnity, again2.indemnity]).toEqual([321, 321]);
    const accounts = await rows(`SELECT id,treasury,wars_count,wins_count,losses_count FROM nations WHERE id IN (?,?) ORDER BY id`, a, b);
    expect(Number(accounts.find((n) => Number(n.id) === a)!.treasury)).toBe(100321);
    expect(Number(accounts.find((n) => Number(n.id) === b)!.treasury)).toBe(0);
    expect(accounts.map((n) => Number(n.wars_count))).toEqual([1, 1]);
    const tx = await rows(`SELECT nation_id,amount,balance_before,balance_after FROM transactions WHERE reference_type='war' AND reference_id=? AND type='war_indemnity' ORDER BY amount`, warId);
    expect(tx.map((t) => [Number(t.nation_id), Number(t.amount), Number(t.balance_before), Number(t.balance_after)])).toEqual([[b, -321, 321, 0], [a, 321, 100000, 100321]]);
    expect(await rows(`SELECT id FROM notifications WHERE kind='war_end' AND json_extract(data,'$.warId')=?`, warId)).toHaveLength(2);
    expect(await rows(`SELECT * FROM nation_damage_sites WHERE nation_id IN (?,?)`, a, b)).toHaveLength(14);
  });

  it('نوبت پایانی پس از شکست تسویه از همان نشانگر ادامه می‌یابد، نه با نبرد دوم', async () => {
    const { a, b, ta } = await pair();
    const warId = await start(a, b, ta);
    await run(world.db, `UPDATE wars SET max_rounds=1 WHERE id=?`, warId);
    await run(world.db, `CREATE TRIGGER fail_pending_end BEFORE INSERT ON notifications WHEN NEW.kind='war_end' BEGIN SELECT RAISE(ABORT,'end fault'); END`);
    expect((await world.api('POST', `/api/war/${warId}/round`, { token: ta })).status).toBe(500);
    expect([(await status(warId)).status, (await status(warId)).finalize_pending]).toEqual(['active', 1]);
    expect(await rows(`SELECT id FROM battles WHERE war_id=?`, warId)).toHaveLength(1);
    await run(world.db, `DROP TRIGGER fail_pending_end`);
    await runCron(world, adminToken, ['wars']);
    expect((await status(warId)).status).toBe('ended');
    expect(await rows(`SELECT id FROM battles WHERE war_id=?`, warId)).toHaveLength(1);
    expect(await rows(`SELECT id FROM battle_reports WHERE war_id=?`, warId)).toHaveLength(1);
    expect(await rows(`SELECT id FROM notifications WHERE kind='war_end' AND json_extract(data,'$.warId')=?`, warId)).toHaveLength(2);
  });

  it('توقف مدیر یا انقضای پیشنهاد قدیمی نمی‌توانند تسویه/پذیرش هم‌زمان را بازنویسی کنند', async () => {
    const { a, b, ta } = await pair();
    const warId = await start(a, b, ta);
    const settings = await loadSettings(db(), { force: true });
    class StopBeforeCommitDb extends Db {
      private stopped = false;
      override async batch(stmts: Sql[]): Promise<D1Result[]> {
        if (!this.stopped && stmts[0]?.sql.includes("UPDATE wars SET status='ended'")) {
          this.stopped = true;
          await adminStopWar(db(), warId, 'stop', { userId: adminUser, telegramId: ADMIN }, 'توقف آزمایشی');
        }
        return super.batch(stmts);
      }
    }
    await expect(finalizeWar(new StopBeforeCommitDb(world.db), warId, settings)).rejects.toThrow();
    expect((await status(warId)).status).toBe('stopped_by_admin');
    expect(await rows(`SELECT id FROM notifications WHERE kind='war_end' AND json_extract(data,'$.warId')=?`, warId)).toHaveLength(0);
    expect(await expireProposal(db(), warId, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000) + 10)).toBe(false);
    expect((await status(warId)).status).toBe('stopped_by_admin');
  });

  it('کشتی محاصره‌شده به قدرت دفاع کشور افزوده نمی‌شود و رزرو جنگ از مصرف‌کننده‌های قدیمی هم محافظت می‌شود', async () => {
    const { a, b, aid, ta } = await pair();
    const c = await onboardViaBot(world, ++nextUser);
    await run(world.db, `INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,20) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=20`, a, ship);
    const settings = await loadSettings(db(), { force: true });
    const before = await defenseCombatantOf(db(), await loadNation(db(), a), settings);
    await botCallback(world, aid, `blk:au:${c}:${ship}`); await botCallback(world, aid, 'blk:q:15'); await botCallback(world, aid, 'blk:dur:60');
    await botCallback(world, aid, lastInlineCallback(world, 'blk:confirmstart:', aid));
    const after = await defenseCombatantOf(db(), await loadNation(db(), a), settings);
    expect(Number(after.categories.ships ?? 0)).toBe(Number(before.categories.ships ?? 0) - 15);
    expect(after.defensePower).toBeLessThan(before.defensePower);
    const warId = await start(a, b, ta, 60);
    await expect(run(world.db, `UPDATE nation_inventory SET quantity=59 WHERE nation_id=? AND template_id=?`, a, fighter)).rejects.toThrow();
    expect(Number((await one(`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`, a, fighter))!.quantity)).toBe(100);
    expect((await status(warId)).status).toBe('active');
  });

  it('جنگ قدیمی با کل ارتش، پیش از تلفات به نیروهای آزاد تبدیل می‌شود و استقرار را دست‌نخورده نگه می‌دارد', async () => {
    const { a, b } = await pair();
    await run(world.db, `INSERT INTO nation_deployed(nation_id,template_id,quantity) VALUES(?,?,25)`, a, fighter);
    await run(world.db, `INSERT INTO wars(attacker_nation_id,defender_nation_id,status,attacker_power,defender_power,max_rounds,next_round_at,ends_at) VALUES(?,?,'active',750,1000,12,1,unixepoch()+10000)`, a, b);
    const warId = Number((await one(`SELECT MAX(id) AS id FROM wars`))!.id);
    await run(world.db, `UPDATE nations SET status='at_war' WHERE id IN (?,?)`, a, b);
    const settings = await loadSettings(db(), { force: true });
    await resolveRound(db(), warId, settings);
    const report = await one(`SELECT attacker_json FROM battle_reports WHERE war_id=?`, warId);
    const power = Number(JSON.parse(report!.attacker_json).power);
    expect(power).toBeGreaterThanOrEqual(750);
    const remaining = JSON.parse((await status(warId)).attack_plan_remaining as string) as Array<{templateId:number;quantity:number}>;
    const committed = Number(remaining.find((e) => e.templateId === fighter)?.quantity ?? 0);
    const actual = Number((await one(`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`, a, fighter))!.quantity);
    const deployed = Number((await one(`SELECT quantity FROM nation_deployed WHERE nation_id=? AND template_id=?`, a, fighter))!.quantity);
    expect(deployed).toBe(25);
    expect(actual).toBeGreaterThanOrEqual(committed + deployed);
  });
});
