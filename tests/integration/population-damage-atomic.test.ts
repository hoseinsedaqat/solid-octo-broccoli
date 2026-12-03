import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import type { Sql } from '../../apps/worker/src/core/sql';
import type { Env } from '../../apps/worker/src/types';
import { loadNation } from '../../apps/worker/src/db/queries';
import { applyDisaster } from '../../apps/worker/src/services/disasterService';
import { populationState } from '../../apps/worker/src/services/populationService';
import { resolveStrike } from '../../apps/worker/src/services/strikeService';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, type World } from '../helpers/harness';

const ADMIN=997001, A=997002, B=997003, C=997004;
let world:World, a=0, b=0, c=0;
const db=()=>new Db(world.db);
const env={BOT_TOKEN:''} as Env;
const one=(q:string,...p:unknown[])=>first<any>(world.db,q,...p);
const rows=(q:string,...p:unknown[])=>all<any>(world.db,q,...p);
const pop=async(id:number)=>(await populationState(db(),await loadNation(db(),id))).total;
const ext=async(id:number)=>(await one('SELECT * FROM nation_state_ext WHERE nation_id=?',id))!;
async function pendingStrike() {
  const row=await one(`INSERT INTO missile_strikes(attacker_nation_id,defender_nation_id,attacker_name,attacker_flag,defender_name,defender_flag,
    equipment_json,missiles_fired,reaction_deadline,seed,attack_type)
    SELECT ?,?,aa.name,aa.flag,bb.name,bb.flag,?,20,unixepoch()+2400,123456,'air' FROM nations aa,nations bb WHERE aa.id=? AND bb.id=? RETURNING id`,
    a,b,JSON.stringify([{nameFa:'آزمایشی',quantity:20,categoryKey:'fighters'}]),a,b);
  return Number(row!.id);
}

beforeAll(async()=>{
  world=await createWorld({adminIds:String(ADMIN)});
  a=await onboardViaBot(world,A);b=await onboardViaBot(world,B);c=await onboardViaBot(world,C);
  await botText(world,ADMIN,'/start admin');
  await run(world.db,'UPDATE nations SET treasury=10000000 WHERE id IN (?,?)',a,b);
  // At natural capacity, with nonzero growth, legacy and admin contributions.
  await run(world.db,`UPDATE nation_state_ext SET population_bonus=5000000,population_lost_total=1000,
    population_legacy_losses=1000,admin_population_delta=10000 WHERE nation_id=?`,b);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('تلفات جمعیت، حمله و بلا',()=>{
  it('تلفات گزارش‌شدهٔ حمله در سقف ظرفیت واقعاً کسر می‌شود و بازسازی، موجودی و audit یک‌بار ثبت می‌شوند',async()=>{
    const before=await pop(b), e=await ext(b), id=await pendingStrike();
    const results=await Promise.all([resolveStrike(db(),env,id,'none'),resolveStrike(db(),env,id,'none')]);
    expect(results.filter(r=>!r.alreadyResolved)).toHaveLength(1);
    const damage=JSON.parse((await one('SELECT damage_json FROM missile_strikes WHERE id=?',id))!.damage_json);
    expect(damage.populationLost).toBeGreaterThan(0);expect(before-await pop(b)).toBe(damage.populationLost);
    const after=await ext(b);
    expect(Number(after.population_lost_total)-Number(e.population_lost_total)).toBe(damage.populationLost);
    expect(Number(after.population_bonus)).toBe(Number(e.population_bonus));
    expect(Number(after.admin_population_delta)).toBe(Number(e.admin_population_delta));
    expect(await rows("SELECT * FROM nation_damage_sites WHERE nation_id=? AND category='infrastructure' AND source_ref=?",b,`strike:${id}`)).toHaveLength(1);
    expect(await rows("SELECT * FROM audit_logs WHERE action='strike.resolve' AND target_id=?",id)).toHaveLength(1);
  });
  it('تغییر جمعیت هنگام محاسبه مانع تسویهٔ حمله می‌شود و تلاش مجدد با جمعیت واقعی است',async()=>{
    const id=await pendingStrike(), before=(await ext(b)).population_lost_total;
    class CompetingGrantDb extends Db {
      private changed=false;
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('UPDATE missile_strikes SET reaction=')){
          this.changed=true;await run(world.db,'UPDATE nation_state_ext SET admin_population_delta=admin_population_delta+5000 WHERE nation_id=?',b);
        }
        return super.batch(stmts);
      }
    }
    await expect(resolveStrike(new CompetingGrantDb(world.db),env,id,'none')).rejects.toThrow();
    expect((await one('SELECT status FROM missile_strikes WHERE id=?',id))!.status).toBe('pending');
    expect(Number((await ext(b)).population_lost_total)).toBe(Number(before));
    const pre=await pop(b);await resolveStrike(db(),env,id,'none');
    const damage=JSON.parse((await one('SELECT damage_json FROM missile_strikes WHERE id=?',id))!.damage_json);
    expect(pre-await pop(b)).toBe(damage.populationLost);
  });
  it('خرابی ثبت خسارت ساختاری همهٔ اجزای بلا را برمی‌گرداند و سپس تلفات واقعی یک‌بار ثبت می‌شود',async()=>{
    const before=await pop(b), beforeExt=await ext(b), beforeCash=Number((await one('SELECT treasury FROM nations WHERE id=?',b))!.treasury);
    const stocks=await rows('SELECT resource_key,stock FROM nation_resources WHERE nation_id=? ORDER BY resource_key',b);
    const oldDisasters=(await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length;
    await run(world.db,"CREATE TRIGGER fail_disaster_site BEFORE INSERT ON nation_damage_sites WHEN NEW.source='disaster' BEGIN SELECT RAISE(ABORT,'injected site'); END");
    const nation=await loadNation(db(),b);
    await expect(applyDisaster(db(),env,nation,{type:'earthquake',severityPercent:6,isManual:true})).rejects.toThrow();
    expect(await ext(b)).toEqual(beforeExt);expect(await pop(b)).toBe(before);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',b))!.treasury)).toBe(beforeCash);
    expect(await rows('SELECT resource_key,stock FROM nation_resources WHERE nation_id=? ORDER BY resource_key',b)).toEqual(stocks);
    expect((await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length).toBe(oldDisasters);
    await run(world.db,'DROP TRIGGER fail_disaster_site');
    const result=await applyDisaster(db(),env,await loadNation(db(),b),{type:'earthquake',severityPercent:6,isManual:true});
    expect(result.populationLost).toBeGreaterThan(0);expect(result.equipmentLost).toHaveLength(0);
    expect(before-await pop(b)).toBe(result.populationLost);
    expect(Number((await ext(b)).population_lost_total)-Number(beforeExt.population_lost_total)).toBe(result.populationLost);
    expect(Number((await ext(b)).population_bonus)).toBe(Number(beforeExt.population_bonus));
    expect(Number((await ext(b)).admin_population_delta)).toBe(Number(beforeExt.admin_population_delta));
    expect(await rows('SELECT id FROM disasters WHERE id=? AND population_lost=?',result.id,result.populationLost)).toHaveLength(1);
    expect(await rows("SELECT category FROM nation_damage_sites WHERE nation_id=? AND source='disaster' AND source_ref=?",b,String(result.id))).toHaveLength(7);
  });
  it('تغییر هم‌زمان دارایی یا جمعیت اجازهٔ ثبت بلای با دادهٔ کهنه را نمی‌دهد',async()=>{
    const before=await ext(b), count=(await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length;
    class CompetingDisasterDb extends Db {
      private changed=false;
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('INSERT INTO disasters')){
          this.changed=true;await run(world.db,'UPDATE nation_state_ext SET admin_population_delta=admin_population_delta+2000 WHERE nation_id=?',b);
        }
        return super.batch(stmts);
      }
    }
    await expect(applyDisaster(new CompetingDisasterDb(world.db),env,await loadNation(db(),b),{type:'flood',severityPercent:6,isManual:true})).rejects.toThrow();
    expect((await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length).toBe(count);
    expect(Number((await ext(b)).population_lost_total)).toBe(Number(before.population_lost_total));
  });
  it('تغییر موجودی یا سطح کارخانه هنگام بلا تسویهٔ کهنه را رد می‌کند',async()=>{
    const steel=Number((await one("SELECT id FROM equipment_templates WHERE code='steel_plant'"))!.id);
    await run(world.db,`INSERT INTO nation_factory_levels(nation_id,template_id,level) VALUES(?,?,1)
      ON CONFLICT(nation_id,template_id) DO UPDATE SET level=1`,b,steel);
    const count=(await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length;
    const cash=Number((await one('SELECT treasury FROM nations WHERE id=?',b))!.treasury);
    const casualties=Number((await ext(b)).population_lost_total);
    class RacingIndustryDb extends Db {
      changed=false;
      constructor(d1:D1Database,private readonly kind:'inventory'|'level'){super(d1);}
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('INSERT INTO disasters')) {
          this.changed=true;
          if(this.kind==='inventory') await run(world.db,'UPDATE nation_inventory SET quantity=quantity+100 WHERE nation_id=? AND template_id=?',b,steel);
          else await run(world.db,'UPDATE nation_factory_levels SET level=level+1 WHERE nation_id=? AND template_id=?',b,steel);
        }
        return super.batch(stmts);
      }
    }
    for(const kind of ['inventory','level'] as const) {
      const racing=new RacingIndustryDb(world.db,kind);
      await expect(applyDisaster(racing,env,await loadNation(db(),b),{type:'earthquake',severityPercent:6,isManual:true})).rejects.toThrow();
      expect(racing.changed).toBe(true);
      expect((await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length).toBe(count);
      expect(Number((await one('SELECT treasury FROM nations WHERE id=?',b))!.treasury)).toBe(cash);
      expect(Number((await ext(b)).population_lost_total)).toBe(casualties);
    }
    const quantity=Number((await one('SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?',b,steel))!.quantity);
    const beforePop=await pop(b);
    const result=await applyDisaster(db(),env,await loadNation(db(),b),{type:'earthquake',severityPercent:6,isManual:true});
    const lost=result.equipmentLost.find(x=>x.templateId===steel)?.quantity??0;
    expect(lost).toBeGreaterThan(0);
    expect(Number((await one('SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?',b,steel))!.quantity)).toBe(quantity-lost);
    expect(beforePop-await pop(b)).toBe(result.populationLost);
    expect((await rows('SELECT id FROM disasters WHERE nation_id=?',b)).length).toBe(count+1);
  });
  it('در کف جمعیت، تلفات از افزایش‌های قبلی نیز کم می‌شود و افزایش جدید دقیقاً به همان مقدار اضافه می‌شود',async()=>{
    await run(world.db,'UPDATE nation_state_ext SET population_bonus=-100000000,admin_population_delta=10000 WHERE nation_id=?',c);
    expect(await pop(c)).toBe(110000);
    const result=await applyDisaster(db(),env,await loadNation(db(),c),{type:'pandemic',severityPercent:7,isManual:true});
    expect(result.populationLost).toBeGreaterThan(0);
    expect(await pop(c)).toBe(110000-result.populationLost);
    expect(Number((await ext(c)).admin_population_delta)).toBe(10000);
    expect(Number((await ext(c)).population_admin_losses)).toBe(result.populationLost);
    const before=await pop(c);
    await botCallback(world,ADMIN,`adm:pop:amount:${c}:5000`);
    const yes=lastInlineCallback(world,'adm:pop:yes:',ADMIN);await botCallback(world,ADMIN,yes);
    expect(await pop(c)).toBe(before+5000);
    expect(Number((await ext(c)).population_lost_total)).toBe(result.populationLost);
    expect(Number((await ext(c)).population_admin_losses)).toBe(result.populationLost);
  });
  it('خرابی اعلان پس از ثبت بلا، موفقیت واقعی را پنهان نمی‌کند',async()=>{
    const before=await pop(c), count=(await rows('SELECT id FROM disasters WHERE nation_id=?',c)).length;
    class FailedAnnouncementDb extends Db {
      override async all<T=Record<string,unknown>>(statement:Sql):Promise<T[]> {
        if(statement.sql.includes('INSERT INTO announcements')) throw new Error('injected announcement failure');
        return super.all<T>(statement);
      }
    }
    const result=await applyDisaster(new FailedAnnouncementDb(world.db),env,await loadNation(db(),c),{type:'pandemic',severityPercent:7,isManual:true});
    expect((await rows('SELECT id FROM disasters WHERE nation_id=?',c)).length).toBe(count+1);
    expect(before-await pop(c)).toBe(result.populationLost);
    expect(await rows("SELECT id FROM audit_logs WHERE action='disaster.manual' AND target_id=?",c)).toHaveLength(2);
  });

});
