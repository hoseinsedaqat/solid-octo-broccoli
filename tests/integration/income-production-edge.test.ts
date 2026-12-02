import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { loadSettings } from '../../apps/worker/src/core/settings';
import { loadNation } from '../../apps/worker/src/db/queries';
import { creditCycle } from '../../apps/worker/src/services/financeService';
import { all, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

let world: World; let db: Db; let a = 0; let b = 0; let c = 0;
const stock = async (nation: number, key: string) => first<any>(world.db, 'SELECT stock,reserves FROM nation_resources WHERE nation_id=? AND resource_key=?', nation, key);
const settings = () => loadSettings(db, { force: true });
const anchorFor = (cycles = 1) => Math.floor(Date.now() / 1000) - cycles * 86400 - 60;

beforeAll(async () => {
  world = await createWorld(); db = new Db(world.db);
  a = await onboardViaBot(world, 997_101); b = await onboardViaBot(world, 997_102); c = await onboardViaBot(world, 997_103);
  await run(world.db, 'UPDATE nation_settings SET income_cycle_seconds=86400 WHERE nation_id IN (?,?,?)', a,b,c);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('تولید درآمد: فعال‌سازی، محدودیت ذخیره، تاریخچه و اتمیک بودن', () => {
  it('دوره‌های پیش از فعال‌سازی تولید منابع رتروفعال نمی‌شوند', async () => {
    const now = Math.floor(Date.now()/1000), anchor = anchorFor();
    await run(world.db, 'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id=?', anchor, a);
    await run(world.db, 'UPDATE resource_production_policy SET activated_at=? WHERE id=1', now);
    const before = await stock(a,'oil'); const cfg = await settings();
    await creditCycle(db, await loadNation(db,a), cfg, now);
    expect(await stock(a,'oil')).toEqual(before);
    expect(await all(world.db, 'SELECT * FROM revenue_resource_production WHERE nation_id=?', a)).toHaveLength(0);
    expect((await creditCycle(db, await loadNation(db,a), cfg, now)).status).toBe('not_due');
  });

  it('درآمد نقدی صفر هم تولید دارد، ذخیره تمام نمی‌شود و خطا یا رقابت چیزی را دو بار ثبت نمی‌کند', async () => {
    const now = Math.floor(Date.now()/1000), anchor = anchorFor();
    await run(world.db, 'UPDATE resource_production_policy SET activated_at=? WHERE id=1', anchor - 1);
    await run(world.db, 'UPDATE resource_facility_history SET effective_at=? WHERE nation_id=?', anchor - 1, b);
    await run(world.db, 'UPDATE resource_inventory_history SET effective_at=? WHERE nation_id=?', anchor - 1, b);
    await run(world.db, 'UPDATE resource_template_activity_history SET effective_at=?', anchor - 1);
    await run(world.db, 'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1,treasury=0 WHERE id=?', anchor,b);
    await run(world.db, 'UPDATE nation_economy SET upkeep_base=1000000000000 WHERE nation_id=?', b);
    await run(world.db, "UPDATE nation_resources SET stock=100,reserves=73 WHERE nation_id=? AND resource_key='oil'", b);
    const cfg = await settings(), nation = await loadNation(db,b), before = await stock(b,'oil');
    await run(world.db, "CREATE TRIGGER abort_resource_income BEFORE INSERT ON revenue_resource_production WHEN NEW.nation_id="+b+" AND NEW.resource_key='oil' BEGIN SELECT RAISE(ABORT,'injected production failure'); END");
    await expect(creditCycle(db,nation,cfg,now)).rejects.toThrow();
    expect(await stock(b,'oil')).toEqual(before);
    expect(await all(world.db, 'SELECT id FROM revenue_cycles WHERE nation_id=?', b)).toHaveLength(0);
    await run(world.db, 'DROP TRIGGER abort_resource_income');
    const result = await Promise.all([creditCycle(db,nation,cfg,now),creditCycle(db,nation,cfg,now)]);
    expect(result.map((x)=>x.status).sort()).toEqual(['no_change','skipped']);
    expect(await stock(b,'oil')).toEqual({ stock: 173, reserves: 0 });
    const production = await all<any>(world.db, 'SELECT * FROM revenue_resource_production WHERE nation_id=?', b);
    expect(production).toHaveLength(6); expect(Number(production.find((r)=>r.resource_key==='oil').quantity)).toBe(73);
    expect(await all(world.db, "SELECT id FROM transactions WHERE nation_id=? AND reference_type='revenue_cycle'", b)).toHaveLength(0);
    await creditCycle(db, await loadNation(db,b), cfg, now); expect(await stock(b,'oil')).toEqual({stock:173,reserves:0});
  });

  it('چاه، معدن و وضعیت فعال بودن معدن از پایان همان دوره خوانده می‌شوند، نه از زمان تسویه', async () => {
    const now = Math.floor(Date.now()/1000), anchor = anchorFor(2), firstEnd = anchor + 86400;
    const iron = Number((await first<any>(world.db, "SELECT t.id FROM equipment_templates t JOIN equipment_categories k ON k.id=t.category_id WHERE t.code='iron_mine' AND k.key='mines'"))!.id);
    await run(world.db, 'UPDATE resource_production_policy SET activated_at=? WHERE id=1', anchor-1);
    await run(world.db, 'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id=?', anchor,c);
    await run(world.db, "DELETE FROM resource_facility_history WHERE nation_id=? AND resource_key='oil'", c);
    await run(world.db, "INSERT INTO resource_facility_history(nation_id,resource_key,active_wells,effective_at) VALUES (?,'oil',1,?),(?,'oil',4,?)", c,anchor+1,c,firstEnd+1);
    await run(world.db, 'DELETE FROM resource_inventory_history WHERE nation_id=? AND template_id=?', c,iron);
    await run(world.db, 'INSERT INTO resource_inventory_history(nation_id,template_id,quantity,effective_at) VALUES (?,?,1,?),(?,?,3,?)', c,iron,anchor+1,c,iron,firstEnd+1);
    await run(world.db, 'UPDATE equipment_templates SET is_active=0 WHERE id=?', iron);
    await run(world.db, 'DELETE FROM resource_template_activity_history WHERE template_id=?', iron);
    await run(world.db, 'INSERT INTO resource_template_activity_history(template_id,is_active,effective_at) VALUES (?,1,?),(?,0,?)', iron,anchor+1,iron,firstEnd+1);
    const cfg = await settings();
    await creditCycle(db, await loadNation(db,c), cfg, now);
    await creditCycle(db, await loadNation(db,c), cfg, now);
    const rows = await all<any>(world.db, `SELECT r.cycle_index,p.resource_key,p.quantity,p.capacity FROM revenue_resource_production p JOIN revenue_cycles r ON r.id=p.cycle_id WHERE p.nation_id=? AND p.resource_key IN ('oil','iron') ORDER BY r.cycle_index,p.resource_key`, c);
    expect(rows.map((r)=>[Number(r.cycle_index),r.resource_key,Number(r.quantity),Number(r.capacity)])).toEqual([
      [0,'iron',1500,1500],[0,'oil',1000,1000],[1,'iron',0,0],[1,'oil',4000,4000],
    ]);
  });
});
