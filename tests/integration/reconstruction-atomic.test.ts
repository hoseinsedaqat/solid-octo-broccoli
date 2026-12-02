import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { loadNation } from '../../apps/worker/src/db/queries';
import { startRepair, sweepRepairProjects } from '../../apps/worker/src/services/reconstructionService';
import { all, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

let world: World, nationId = 0;
const at = Math.floor(Date.now() / 1000);
const cash = async () => Number((await first<any>(world.db, 'SELECT treasury FROM nations WHERE id=?', nationId))!.treasury);

beforeAll(async () => {
  world = await createWorld();
  nationId = await onboardViaBot(world, 999911);
  await run(world.db, `UPDATE nations SET treasury=1000000000 WHERE id=?`, nationId);
  await run(world.db, `INSERT INTO nation_damage_sites(nation_id,category,damage_percent,damaged_at,updated_at)
    VALUES(?,'roads',40,?,?)`, nationId, at, at);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('بازسازی در خطا و درخواست‌های هم‌زمان', () => {
  let projectId = '', cost = 0;
  it('خطای دفتر پول و پروژه را برمی‌گرداند؛ دو شروع هم‌زمان فقط یک بار هزینه دارند', async () => {
    const db = new Db(world.db), nation = await loadNation(db, nationId), before = await cash();
    await run(world.db, `CREATE TRIGGER fail_repair_ledger BEFORE INSERT ON transactions
      WHEN NEW.reference_type='reconstruction' BEGIN SELECT RAISE(ABORT,'repair ledger fault'); END`);
    await expect(startRepair(db, nation, 'roads', at)).rejects.toThrow();
    await run(world.db, `DROP TRIGGER fail_repair_ledger`);
    expect(await cash()).toBe(before);
    expect(await all(world.db, `SELECT id FROM nation_repair_projects WHERE nation_id=?`, nationId)).toHaveLength(0);
    const starts = await Promise.allSettled([startRepair(db, nation, 'roads', at), startRepair(db, nation, 'roads', at)]);
    const successes = starts.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof startRepair>>> => r.status === 'fulfilled');
    expect(successes).toHaveLength(1);
    expect(starts.filter((r) => r.status === 'rejected')).toHaveLength(1);
    projectId = successes[0]!.value.projectId; cost = successes[0]!.value.cost;
    expect(await cash()).toBe(before - cost);
    const ledger = await all<any>(world.db, `SELECT balance_before,balance_after,amount FROM transactions
      WHERE nation_id=? AND reference_type='reconstruction'`, nationId);
    expect(ledger.map((r) => [Number(r.balance_before), Number(r.balance_after), Number(r.amount)])).toEqual([[before,before-cost,-cost]]);
  });
  it('تکمیل در خطا برگشت می‌خورد؛ sweep هم‌زمان همان خسارت را دو بار ترمیم نمی‌کند', async () => {
    const db = new Db(world.db);
    await run(world.db, `UPDATE nation_damage_sites SET damage_percent=70 WHERE nation_id=? AND category='roads'`, nationId);
    const due = Number((await first<any>(world.db, `SELECT completes_at FROM nation_repair_projects WHERE id=?`, projectId))!.completes_at);
    await run(world.db, `CREATE TRIGGER fail_repair_completion BEFORE UPDATE OF damage_percent ON nation_damage_sites
      WHEN OLD.nation_id=${nationId} AND OLD.category='roads' BEGIN SELECT RAISE(ABORT,'repair completion fault'); END`);
    await expect(sweepRepairProjects(db, nationId, due)).rejects.toThrow();
    await run(world.db, `DROP TRIGGER fail_repair_completion`);
    expect((await first<any>(world.db, `SELECT status FROM nation_repair_projects WHERE id=?`, projectId))!.status).toBe('in_progress');
    expect(Number((await first<any>(world.db, `SELECT damage_percent FROM nation_damage_sites WHERE nation_id=? AND category='roads'`, nationId))!.damage_percent)).toBe(70);
    const counts = await Promise.all([sweepRepairProjects(db, nationId, due), sweepRepairProjects(db, nationId, due)]);
    expect(counts.reduce((a,b)=>a+b,0)).toBe(1);
    expect(Number((await first<any>(world.db, `SELECT damage_percent FROM nation_damage_sites WHERE nation_id=? AND category='roads'`, nationId))!.damage_percent)).toBe(30);
    expect(await all(world.db, `SELECT id FROM audit_logs WHERE action='reconstruction.complete' AND target_id=?`, nationId)).toHaveLength(1);
    expect(await all(world.db, `SELECT id FROM notifications WHERE nation_id=? AND title='🏗️ بازسازی تکمیل شد'`, nationId)).toHaveLength(1);
  });
});
