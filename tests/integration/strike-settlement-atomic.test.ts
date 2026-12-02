import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import type { Sql } from '../../apps/worker/src/core/sql';
import type { Env } from '../../apps/worker/src/types';
import { loadNation } from '../../apps/worker/src/db/queries';
import { populationState } from '../../apps/worker/src/services/populationService';
import { resolveStrike } from '../../apps/worker/src/services/strikeService';
import { all, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

let world: World, a = 0, b = 0, c = 0, fighter = 0;
const db = () => new Db(world.db);
const env = { BOT_TOKEN: '' } as Env;
const rows = (q: string, ...p: unknown[]) => all<any>(world.db, q, ...p);
const one = (q: string, ...p: unknown[]) => first<any>(world.db, q, ...p);
const inv = () => rows(`SELECT nation_id,template_id,quantity FROM nation_inventory WHERE nation_id IN (?,?) ORDER BY nation_id,template_id`, a, b);
const balances = () => rows(`SELECT id,treasury FROM nations WHERE id IN (?,?) ORDER BY id`, a, b);
const stocks = () => rows(`SELECT resource_key,stock FROM nation_resources WHERE nation_id=? ORDER BY resource_key`, b);
const ext = () => one(`SELECT * FROM nation_state_ext WHERE nation_id=?`, b);

async function strike(deadline = Math.floor(Date.now() / 1000) + 2400) {
  const result = await world.db.prepare(`INSERT INTO missile_strikes(attacker_nation_id,defender_nation_id,attacker_name,attacker_flag,defender_name,defender_flag,equipment_json,missiles_fired,reaction_deadline,seed,attack_type)
    SELECT ?,?,aa.name,aa.flag,bb.name,bb.flag,?,20,?,123456,'air' FROM nations aa,nations bb WHERE aa.id=? AND bb.id=? RETURNING id`)
    .bind(a, b, JSON.stringify([{nameFa:'آزمایشی',quantity:20,categoryKey:'fighters'}]), deadline, a, b).first<{id:number}>();
  return Number(result!.id);
}

beforeAll(async () => {
  world = await createWorld();
  a = await onboardViaBot(world, 994_301); b = await onboardViaBot(world, 994_302); c = await onboardViaBot(world, 994_303);
  fighter = Number((await one(`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='fighters' AND t.is_active=1 ORDER BY t.id LIMIT 1`))!.id);
  await run(world.db, `INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,100) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=100`, b, fighter);
  await run(world.db, `UPDATE nations SET treasury=100000 WHERE id IN (?,?)`, a, b);
  // A pending strike may coexist with a later outbound war. Most fighters are
  // already committed to that war and must not be used by this defense.
  const plan = JSON.stringify([{ templateId: fighter, quantity: 80 }]);
  await run(world.db, `INSERT INTO wars(attacker_nation_id,defender_nation_id,status,attack_plan,attack_plan_remaining) VALUES(?,?,'active',?,?)`, b, c, plan, plan);
  await run(world.db, `INSERT INTO nation_deployed(nation_id,template_id,quantity) VALUES(?,?,10)`, b, fighter);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('تسویهٔ حمله فقط یک بار و با موجودی واقعی', () => {
  it('خطای ثبت گزارش همهٔ تلفات و دفتر و وضعیت را برمی‌گرداند؛ واکنش‌های هم‌زمان یک بار محاسبه می‌شوند', async () => {
    const id = await strike(), beforeInventory = await inv(), beforeCash = await balances(), beforeStocks = await stocks(), beforeExt = await ext();
    const beforePopulation = (await populationState(db(), await loadNation(db(), b))).total;
    await run(world.db, `CREATE TRIGGER fail_strike_result BEFORE INSERT ON announcements WHEN NEW.title='🚀 گزارش نهایی برخورد موشکی' BEGIN SELECT RAISE(ABORT,'result fault'); END`);
    await expect(resolveStrike(db(), env, id, 'jets')).rejects.toThrow();
    expect((await one(`SELECT status FROM missile_strikes WHERE id=?`, id))!.status).toBe('pending');
    expect(await inv()).toEqual(beforeInventory); expect(await balances()).toEqual(beforeCash); expect(await stocks()).toEqual(beforeStocks); expect(await ext()).toEqual(beforeExt);
    expect(await rows(`SELECT id FROM transactions WHERE reference_type='strike' AND reference_id=?`, id)).toHaveLength(0);
    expect(await rows(`SELECT id FROM notifications WHERE json_extract(data,'$.strikeId')=?`, id)).toHaveLength(0);
    await run(world.db, `DROP TRIGGER fail_strike_result`);
    const results = await Promise.all([resolveStrike(db(), env, id, 'jets'), resolveStrike(db(), env, id, 'jets')]);
    const settled = results.filter((r) => !r.alreadyResolved);
    expect(settled).toHaveLength(1); expect(results.filter((r) => r.alreadyResolved)).toHaveLength(1);
    const row = (await one(`SELECT * FROM missile_strikes WHERE id=?`, id))!, damage = JSON.parse(row.damage_json);
    expect(row.status).toBe('resolved'); expect(row.reaction).toBe('jets');
    expect(Number((await one(`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`, b, fighter))!.quantity)).toBe(97); // 20 free for defense, not 100
    expect(Number((await one(`SELECT quantity FROM active_war_commitments WHERE nation_id=? AND template_id=?`, b, fighter))!.quantity)).toBe(80);
    const afterPopulation = (await populationState(db(), await loadNation(db(), b))).total;
    expect(beforePopulation - afterPopulation).toBe(damage.populationLost);
    const ledger = await rows(`SELECT amount,balance_before,balance_after FROM transactions WHERE reference_type='strike' AND reference_id=?`, id);
    expect(ledger).toHaveLength(1); expect(Number(ledger[0].amount)).toBe(-damage.cashLost);
    expect(Number(ledger[0].balance_before) - Number(ledger[0].balance_after)).toBe(damage.cashLost);
    expect(await rows(`SELECT id FROM notifications WHERE json_extract(data,'$.strikeId')=?`, id)).toHaveLength(2);
    expect(await rows(`SELECT id FROM announcements WHERE title='🚀 گزارش نهایی برخورد موشکی' AND nation_id=? AND target_nation_id=?`, a, b)).toHaveLength(1);
  });

  it('اگر موجودی خزانه یا منابع بعد از محاسبه تغییر کند عملیات رد می‌شود و تلاش مجدد با مقدار واقعی است', async () => {
    const id = await strike();
    class CompetingSpendDb extends Db {
      private changed = false;
      override async batch(stmts: Sql[]): Promise<D1Result[]> {
        if (!this.changed && stmts[0]?.sql.includes('UPDATE missile_strikes SET reaction=')) {
          this.changed = true;
          await run(world.db, `UPDATE nations SET treasury=50 WHERE id=?`, b);
          await run(world.db, `UPDATE nation_resources SET stock=10 WHERE nation_id=? AND resource_key='oil'`, b);
        }
        return super.batch(stmts);
      }
    }
    const before = await inv();
    await expect(resolveStrike(new CompetingSpendDb(world.db), env, id, 'counter')).rejects.toThrow();
    expect((await one(`SELECT status FROM missile_strikes WHERE id=?`, id))!.status).toBe('pending');
    expect(await inv()).toEqual(before);
    expect(await rows(`SELECT id FROM transactions WHERE reference_type='strike' AND reference_id=?`, id)).toHaveLength(0);
    const done = await resolveStrike(db(), env, id, 'counter');
    expect(done.alreadyResolved).toBe(false);
    const damage = JSON.parse((await one(`SELECT damage_json FROM missile_strikes WHERE id=?`, id))!.damage_json);
    expect(damage.cashLost).toBeLessThanOrEqual(50); expect(damage.oilLost).toBeLessThanOrEqual(10);
    const tx = await rows(`SELECT nation_id,amount,balance_before,balance_after FROM transactions WHERE reference_type='strike' AND reference_id=? ORDER BY nation_id`, id);
    expect(tx.find((r) => Number(r.nation_id) === b).balance_before).toBe(50);
    expect(Number((await one(`SELECT treasury FROM nations WHERE id=?`, b))!.treasury)).toBe(50 - damage.cashLost);
  });

  it('دفاعی که هنگام محاسبه مهلتش منقضی شود پذیرفته نمی‌شود و حل خودکار قابل تکرار است', async () => {
    const id = await strike();
    class ExpiredBeforeCommitDb extends Db {
      private changed = false;
      override async batch(stmts: Sql[]): Promise<D1Result[]> {
        if (!this.changed && stmts[0]?.sql.includes('UPDATE missile_strikes SET reaction=')) {
          this.changed = true;
          await run(world.db, `UPDATE missile_strikes SET reaction_deadline=unixepoch()-1 WHERE id=?`, id);
        }
        return super.batch(stmts);
      }
    }
    await expect(resolveStrike(new ExpiredBeforeCommitDb(world.db), env, id, 'jets')).rejects.toThrow();
    expect((await one(`SELECT status FROM missile_strikes WHERE id=?`, id))!.status).toBe('pending');
    const result = await resolveStrike(db(), env, id);
    expect(result.alreadyResolved).toBe(false);
    const replay = await resolveStrike(db(), env, id);
    expect(replay.alreadyResolved).toBe(true);
    expect([(await one(`SELECT status FROM missile_strikes WHERE id=?`, id))!.status,(await one(`SELECT reaction FROM missile_strikes WHERE id=?`, id))!.reaction]).toEqual(['auto_resolved','none']);
    expect(await rows(`SELECT id FROM notifications WHERE json_extract(data,'$.strikeId')=?`, id)).toHaveLength(2);
  });
});
