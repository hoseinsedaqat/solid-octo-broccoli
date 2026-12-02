import { randomUUID } from 'node:crypto';
import { Db } from '../../apps/worker/src/core/db';
import { loadNation } from '../../apps/worker/src/db/queries';
import { creditTreasury, spendTreasury } from '../../apps/worker/src/services/coinSpend';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

const PLAYER=999801;
let world:World, nation=0, token='', factory=0, product=0, unitCost=0;
const post=(path:string,body:unknown)=>world.api('POST',`/api/player/industries/${path}`,{token,body});
const cash=async()=>Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,nation))!.treasury);
const inventory=async()=>Number((await first<any>(world.db,`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`,nation,product))?.quantity??0);

beforeAll(async()=>{
  world=await createWorld(); nation=await onboardViaBot(world,PLAYER); token=(await world.login(PLAYER)).token;
  const f=(await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='factories' ORDER BY t.id LIMIT 1`))!;
  const p=(await first<any>(world.db,`SELECT t.id,t.price FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id
    WHERE c.key='tanks' AND t.is_active=1 AND t.price>0 ORDER BY t.id LIMIT 1`))!;
  factory=Number(f.id);product=Number(p.id);unitCost=Math.max(1,Math.floor(Number(p.price)*0.5));
  await run(world.db,`INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,5)
    ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=5`,nation,factory);
  await run(world.db,`UPDATE nations SET treasury=100000000 WHERE id=?`,nation);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('سفارش و ارتقای صنعت قدیمی اتمیک است',()=>{
  let order='';
  it('خطای اعلان شروع تولید کل عملیات را برمی‌گرداند و تکرار شناسه فقط یک سفارش می‌سازد',async()=>{
    const before=await cash(), requestId=randomUUID(), body={templateId:product,quantity:2,requestId};
    await run(world.db,`CREATE TRIGGER fail_prod_notice BEFORE INSERT ON notifications WHEN NEW.kind='industry' BEGIN SELECT RAISE(ABORT,'production fault'); END`);
    expect((await post('start',body)).status).toBe(500);expect(await cash()).toBe(before);
    expect(await first(world.db,`SELECT id FROM nation_production_orders WHERE nation_id=? AND request_id=?`,nation,requestId)).toBeNull();
    expect(await first(world.db,`SELECT id FROM transactions WHERE idempotency_key=?`,`production:${nation}:${requestId}`)).toBeNull();
    await run(world.db,`DROP TRIGGER fail_prod_notice`);
    const [a,b]=await Promise.all([post('start',body),post('start',body)]);
    expect([a.status,b.status],`${a.text} / ${b.text}`).toEqual([200,200]);expect(a.json.orderId).toBe(b.json.orderId);order=a.json.orderId;
    expect(await cash()).toBe(before-unitCost*2);
    const tx=await all<any>(world.db,`SELECT * FROM transactions WHERE idempotency_key=?`,`production:${nation}:${requestId}`);
    expect(tx).toHaveLength(1);expect(Number(tx[0].balance_before)).toBe(before);expect(Number(tx[0].balance_after)).toBe(before-unitCost*2);
    expect((await post('start',{...body,quantity:3})).status).toBe(409);
  });
  it('تحویل سفارش در خطا برگشت می‌خورد و تحویل موازی فقط یک بار موجودی می‌دهد',async()=>{
    await run(world.db,`UPDATE nation_production_orders SET completes_at=unixepoch()-1 WHERE id=?`,order);
    const before=await inventory();
    await run(world.db,`CREATE TRIGGER fail_prod_claim BEFORE INSERT ON audit_logs WHEN NEW.action='industry.production_claimed' BEGIN SELECT RAISE(ABORT,'claim fault'); END`);
    expect((await post('claim',{orderId:order})).status).toBe(500);expect(await inventory()).toBe(before);
    expect((await first<any>(world.db,`SELECT status FROM nation_production_orders WHERE id=?`,order))!.status).toBe('ready');
    await run(world.db,`DROP TRIGGER fail_prod_claim`);
    const [a,b]=await Promise.all([post('claim',{orderId:order}),post('claim',{orderId:order})]);
    expect([a.status,b.status],`${a.text} / ${b.text}`).toEqual([200,200]);expect(await inventory()).toBe(before+2);
    expect(await all(world.db,`SELECT id FROM audit_logs WHERE action='industry.production_claimed' AND json_extract(after_json,'$.orderId')=?`,order)).toHaveLength(1);
  });
  it('ارتقای کارخانه در خطای دفتر برمی‌گردد و درخواست تکراری دوبار هزینه ندارد',async()=>{
    const before=await cash(),requestId=randomUUID(),body={templateId:factory,requestId};
    await run(world.db,`CREATE TRIGGER fail_factory_ledger BEFORE INSERT ON transactions WHEN NEW.reference_type='factory_upgrade' BEGIN SELECT RAISE(ABORT,'upgrade fault'); END`);
    expect((await post('upgrade-factory',body)).status).toBe(500);expect(await cash()).toBe(before);
    expect(await first(world.db,`SELECT id FROM industry_factory_upgrades WHERE nation_id=? AND request_id=?`,nation,requestId)).toBeNull();
    await run(world.db,`DROP TRIGGER fail_factory_ledger`);
    const [a,b]=await Promise.all([post('upgrade-factory',body),post('upgrade-factory',body)]);
    expect([a.status,b.status],`${a.text} / ${b.text}`).toEqual([200,200]);expect(a.json.level).toBe(2);expect(b.json.level).toBe(2);
    expect(await cash()).toBe(before-a.json.cost);
    expect(Number((await first<any>(world.db,`SELECT level FROM nation_factory_levels WHERE nation_id=? AND template_id=?`,nation,factory))!.level)).toBe(2);
    expect(await all(world.db,`SELECT id FROM transactions WHERE idempotency_key=?`,`factory-upgrade:${nation}:${requestId}`)).toHaveLength(1);
    expect((await post('upgrade-factory',{templateId:factory+1,requestId})).status).toBe(409);
  });
  it('دو سفارش با خزانهٔ کافی برای یکی، فقط یک هزینه ثبت می‌کنند',async()=>{
    await run(world.db,`UPDATE nations SET treasury=? WHERE id=?`,unitCost,nation);
    const [a,b]=await Promise.all([randomUUID(),randomUUID()].map(requestId=>post('start',{templateId:product,quantity:1,requestId})));
    expect([a.status,b.status].sort(),`${a.text} / ${b.text}`).toEqual([200,409]);expect(await cash()).toBe(0);
  });
});


describe('ماندهٔ زنده در دفتر خزانهٔ قدیمی',()=>{
  it('خرج‌های هم‌زمان فقط با ماندهٔ واقعی ثبت می‌شوند و خطا کل دفتر و موجودی را برمی‌گرداند',async()=>{
    await run(world.db,`UPDATE nations SET treasury=100 WHERE id=?`,nation);
    const db=new Db(world.db), stale=await loadNation(db,nation);
    const opts={amount:60,referenceType:'test_live_cash',reason:'test'};
    const results=await Promise.allSettled([spendTreasury(db,stale,opts),spendTreasury(db,stale,opts)]);
    expect(results.filter((r)=>r.status==='fulfilled')).toHaveLength(1);
    expect(results.filter((r)=>r.status==='rejected')).toHaveLength(1);
    expect(await cash()).toBe(40);
    const tx=await all<any>(world.db,`SELECT amount,balance_before,balance_after FROM transactions WHERE reference_type='test_live_cash' AND nation_id=?`,nation);
    expect(tx.map((r)=>[Number(r.amount),Number(r.balance_before),Number(r.balance_after)])).toEqual([[-60,100,40]]);
    await run(world.db,`CREATE TRIGGER fail_legacy_cash BEFORE UPDATE OF total_spent ON nation_economy WHEN OLD.nation_id=${nation} BEGIN SELECT RAISE(ABORT,'cash fault'); END`);
    await expect(spendTreasury(db,stale,{...opts,amount:10})).rejects.toThrow();
    await run(world.db,`DROP TRIGGER fail_legacy_cash`);
    expect(await cash()).toBe(40);
    expect(await all(world.db,`SELECT id FROM transactions WHERE reference_type='test_live_cash' AND nation_id=?`,nation)).toHaveLength(1);
    const credits=await Promise.all([creditTreasury(db,stale,{amount:10,referenceType:'test_live_credit',reason:'test'}),creditTreasury(db,stale,{amount:20,referenceType:'test_live_credit',reason:'test'})]);
    expect(Math.max(...credits)).toBe(70);expect(await cash()).toBe(70);
    const creditsLog=await all<any>(world.db,`SELECT amount,balance_before,balance_after FROM transactions WHERE reference_type='test_live_credit' AND nation_id=? ORDER BY id`,nation);
    expect(creditsLog).toHaveLength(2);expect(Number(creditsLog[0].balance_before)).toBe(40);
    expect(Number(creditsLog[1].balance_before)).toBe(Number(creditsLog[0].balance_after));expect(Number(creditsLog[1].balance_after)).toBe(70);
  });
});
