import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { blockadeUnits } from '../../apps/worker/src/services/navalBlockadeService';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, type World } from '../helpers/harness';

const ADMIN=999901, A=999902, B=999903, C=999904;
let world:World, a=0,b=0,c=0,ship=0,car=0,bToken='',adminToken='', blockade='';
const qty=async(n:number,t:number)=>Number((await first<any>(world.db,`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`,n,t))?.quantity??0);
beforeAll(async()=>{
  world=await createWorld({adminIds:String(ADMIN)});
  a=await onboardViaBot(world,A);b=await onboardViaBot(world,B);c=await onboardViaBot(world,C);
  await botText(world,ADMIN,'/start admin');adminToken=(await world.login(ADMIN)).token;bToken=(await world.login(B)).token;
  const config=await world.api('POST','/api/admin/settings',{token:adminToken,body:{diplomacy_rules:{allowNeutralAttacks:true}}});expect(config.status).toBe(200);
  ship=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='ships' AND t.is_active=1 LIMIT 1`))!.id);
  car=Number((await first<any>(world.db,`SELECT id FROM equipment_templates WHERE code='car_peugeot'`))!.id);
  for(const n of [a,b]) await run(world.db,`INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,20)
    ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=20`,n,ship);
  await run(world.db,`INSERT INTO nation_inventory(nation_id,template_id,quantity) VALUES(?,?,10)
    ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=10`,c,car);
  await run(world.db,`UPDATE nations SET treasury=100000000 WHERE id IN (?,?,?)`,a,b,c);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('تفکیک نیروهای جنگ از رزرو و فروش',()=>{
  it('پیش‌نمایش دفاع محاصره بعد از شروع جنگ نمی‌تواند نیروی متعهد را مصرف کند',async()=>{
    await botCallback(world,A,`blk:au:${b}:${ship}`);await botCallback(world,A,'blk:q:5');await botCallback(world,A,'blk:dur:60');
    await botCallback(world,A,lastInlineCallback(world,'blk:confirmstart:',A));
    blockade=(await first<any>(world.db,`SELECT id FROM naval_blockades WHERE attacker_nation_id=? AND target_nation_id=? AND status='active'`,a,b))!.id;
    await botCallback(world,B,`blk:di:${blockade}:fleet:${ship}`);await botCallback(world,B,'blk:q:10');
    const defense=lastInlineCallback(world,'blk:confdef:',B);
    const dep=await world.api('POST','/api/player/arsenal/deploy',{token:bToken,body:{templateId:ship,quantity:6}});expect(dep.status).toBe(200);
    const tooMany=await world.api('POST','/api/war/propose',{token:bToken,body:{targetNationId:c,attackType:'naval',attackPlan:[{templateId:ship,quantity:15}]}});
    expect(tooMany.status).toBe(422);
    await world.api('POST','/api/player/arsenal/recall',{token:bToken,body:{templateId:ship,quantity:6}});
    const war=await world.api('POST','/api/war/propose',{token:bToken,body:{targetNationId:c,attackType:'naval',attackPlan:[{templateId:ship,quantity:15}]}});
    expect(war.status,war.text).toBe(200);
    const free=(await blockadeUnits(new Db(world.db),b,'fleet')).find(x=>Number(x.id)===ship);
    expect(Number(free?.available)).toBe(5);
    await botCallback(world,B,defense);
    expect(await all(world.db,`SELECT id FROM naval_blockade_battles WHERE blockade_id=?`,blockade)).toHaveLength(0);
    expect(await qty(b,ship)).toBe(20);
    const denied=await world.api('POST','/api/player/arsenal/deploy',{token:bToken,body:{templateId:ship,quantity:6}});expect(denied.status).toBe(422);
    const okay=await world.api('POST','/api/player/arsenal/deploy',{token:bToken,body:{templateId:ship,quantity:5}});expect(okay.status).toBe(200);
    const arsenal=await world.api('GET','/api/player/arsenal',{token:bToken});
    const item=arsenal.json.groups.flatMap((g:any)=>g.items).find((x:any)=>x.templateId===ship);
    expect([item.quantity,item.deployed,item.warLocked,item.total]).toEqual([0,5,15,20]);
  });
  it('فروش خودروی پیش‌نمایش‌شده پس از تعهد به جنگ رد می‌شود',async()=>{
    await botCallback(world,C,'car:qty:sell:peugeot:8');const sell=lastInlineCallback(world,'car:do:',C);
    const plan=JSON.stringify([{templateId:car,quantity:8}]);
    await run(world.db,`INSERT INTO wars(attacker_nation_id,defender_nation_id,status,attack_plan,attack_plan_remaining)
      VALUES (?,?,'active',?,?)`,c,a,plan,plan);
    expect(Number((await first<any>(world.db,`SELECT quantity FROM active_war_commitments WHERE nation_id=? AND template_id=?`,c,car))!.quantity)).toBe(8);
    const before=await qty(c,car);await botCallback(world,C,sell);expect(await qty(c,car)).toBe(before);
    expect(await all(world.db,`SELECT trade_id FROM car_trades WHERE nation_id=? AND side='sell'`,c)).toHaveLength(0);
  });
});
