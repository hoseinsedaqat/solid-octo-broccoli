import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { loadNation } from '../../apps/worker/src/db/queries';
import { claimProduction } from '../../apps/worker/src/services/industryService';
import { respondSanctionContract } from '../../apps/worker/src/services/sanctionService';
import { all, createWorld, execScript, first, MIGRATIONS, run, type World } from '../helpers/harness';

let world: World, a = 0, b = 0, fighter = 0, war = 0, userA = 0, contract = 0;
beforeAll(async () => {
  world = await createWorld({throughMigration:'0031_naval_blockades.sql'});
  await run(world.db, `INSERT INTO users(telegram_user_id) VALUES (998301),(998302)`);
  const users = await all<any>(world.db, `SELECT id FROM users WHERE telegram_user_id IN (998301,998302) ORDER BY telegram_user_id`);
  await run(world.db, `INSERT INTO nations(owner_user_id,name,flag,leader_name,treasury,income_anchor_at) VALUES(?,'قدیمی الف','🇮🇷','الف',123456,1),(?,'قدیمی ب','🇩🇪','ب',654321,1)`, users[0].id, users[1].id);
  const nations = await all<any>(world.db, `SELECT id FROM nations WHERE owner_user_id IN (?,?) ORDER BY owner_user_id`, users[0].id, users[1].id);
  a=Number(nations[0].id);b=Number(nations[1].id); userA=Number(users[0].id);
  fighter=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='fighters' AND t.is_active=1 LIMIT 1`))!.id);
  await run(world.db, `INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,20)`,a,fighter);
  await run(world.db, `INSERT INTO nation_deployed(nation_id,template_id,quantity) VALUES(?,?,5)`,a,fighter);
  const plan=JSON.stringify([{templateId:fighter,quantity:10}]);
  await run(world.db, `INSERT INTO wars(attacker_nation_id,defender_nation_id,status,attack_plan,attack_plan_remaining) VALUES(?,?,'active',?,?)`,a,b,plan,plan);
  war=Number((await first<any>(world.db,`SELECT MAX(id) AS id FROM wars`))!.id);
  await run(world.db, `INSERT INTO nation_production_orders(id,nation_id,product_key,template_id,quantity,unit_cost,total_cost,started_at,completes_at,status)
    VALUES('old-ready-order',?,'air',?,3,100,300,1,1,'ready')`,a,fighter);
  const now=Math.floor(Date.now()/1000);
  await run(world.db, `INSERT INTO nation_sanctions(from_nation_id,to_nation_id,type,starts_at,ends_at,status,created_at)
    VALUES(?,?,'financial',?,?,'active',?)`,a,b,now,now+3600,now);
  const sanction=Number((await first<any>(world.db,`SELECT MAX(id) AS id FROM nation_sanctions`))!.id);
  await run(world.db, `INSERT INTO sanction_contracts(sanction_id,from_nation_id,to_nation_id,kind,compensation,duration_days,status,created_at)
    VALUES(?,?,?,'compensation',123,7,'negotiating',?)`,sanction,a,b,now);
  contract=Number((await first<any>(world.db,`SELECT MAX(id) AS id FROM sanction_contracts`))!.id);
  const migration=MIGRATIONS.find((m)=>m.name==='0032_industry_and_war_reservations.sql')!;
  await execScript(world.db,migration.sql);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('ارتقای دیتابیس پُر از ۰۰۳۱ به ۰۰۳۲',()=>{
  it('خزانه، سفارش آماده و جنگ قبلی را نگه می‌دارد و کلیدهای خارجی سالم‌اند',async()=>{
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury)).toBe(123456);
    const order=(await first<any>(world.db,`SELECT status,request_id,claim_key FROM nation_production_orders WHERE id='old-ready-order'`))!;
    expect(order).toEqual({status:'ready',request_id:null,claim_key:null});
    const saved=(await first<any>(world.db,`SELECT status,finalize_pending,round_key,finalize_key FROM wars WHERE id=?`,war))!;
    expect(saved).toEqual({status:'active',finalize_pending:0,round_key:null,finalize_key:null});
    expect(await first<any>(world.db,`SELECT status,settlement_key FROM sanction_contracts WHERE id=?`,contract))
      .toEqual({status:'negotiating',settlement_key:null});
    expect(Number((await first<any>(world.db,`SELECT quantity FROM active_war_commitments WHERE nation_id=? AND template_id=?`,a,fighter))!.quantity)).toBe(10);
    expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  });
  it('تجهیز رزروشده محافظت می‌شود و سفارش آمادهٔ قدیمی دقیقاً یک بار تحویل می‌شود',async()=>{
    await expect(run(world.db,`UPDATE nation_inventory SET quantity=9 WHERE nation_id=? AND template_id=?`,a,fighter)).rejects.toThrow();
    const db=new Db(world.db), nation=await loadNation(db,a);
    const result=await Promise.all([claimProduction(db,nation,'old-ready-order'),claimProduction(db,nation,'old-ready-order')]);
    expect(result.filter((r)=>!r.replay)).toHaveLength(1);
    expect(Number((await first<any>(world.db,`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`,a,fighter))!.quantity)).toBe(23);
    expect(Number((await first<any>(world.db,`SELECT quantity FROM nation_deployed WHERE nation_id=? AND template_id=?`,a,fighter))!.quantity)).toBe(5);
    expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  });
  it('قرارداد تحریم قدیمی پس از ارتقا با کلید جدید یک بار تسویه می‌شود',async()=>{
    const db=new Db(world.db), actor={userId:userA,telegramId:998301};
    const pair=await Promise.all([respondSanctionContract(db,a,actor,{contractId:contract,accept:true}),
      respondSanctionContract(db,a,actor,{contractId:contract,accept:true})]);
    expect(pair.filter((r)=>r.accepted && r.replay)).toHaveLength(1);
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury)).toBe(123579);
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,b))!.treasury)).toBe(654198);
    expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  });

});
