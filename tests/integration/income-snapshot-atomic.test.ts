import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import type { Sql } from '../../apps/worker/src/core/sql';
import { loadSettings } from '../../apps/worker/src/core/settings';
import { computeNation, loadNation } from '../../apps/worker/src/db/queries';
import { creditCycle } from '../../apps/worker/src/services/financeService';
import { pendingIncome } from '../../apps/worker/src/services/bankService';
import { triggerJobsManually } from '../../apps/worker/src/scheduled/cron';
import type { Env } from '../../apps/worker/src/types';
import { all, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

let world:World, a=0, b=0, c=0, d=0, e=0, iron=0;
const db=()=>new Db(world.db);
const one=(q:string,...p:unknown[])=>first<any>(world.db,q,...p);
const rows=(q:string,...p:unknown[])=>all<any>(world.db,q,...p);
const settings=()=>loadSettings(db(),{force:true});

beforeAll(async()=>{
  world=await createWorld();a=await onboardViaBot(world,996901);b=await onboardViaBot(world,996902);c=await onboardViaBot(world,996903);
  d=await onboardViaBot(world,996904);e=await onboardViaBot(world,996905);
  iron=Number((await one("SELECT id FROM equipment_templates WHERE code='iron_mine'"))!.id);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('عکس لحظه‌ای سود اتمیک و تاریخچهٔ واقعی',()=>{
  it('خرید هم‌زمان پس از محاسبه از ثبت سود کهنه جلوگیری می‌کند',async()=>{
    const now=Math.floor(Date.now()/1000)+10, end=now-1;
    await run(world.db,'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id=?',end-86400,a);
    const nation=await loadNation(db(),a), cfg=await settings(), before=nation.treasury;
    const baseline=await computeNation(db(),nation,cfg,{projectAsOf:end});
    class RacingInventoryDb extends Db {
      private changed=false;
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('INSERT OR IGNORE INTO revenue_cycles')){
          this.changed=true;
          await run(world.db,'UPDATE nation_inventory SET quantity=quantity+1 WHERE nation_id=? AND template_id=?',a,iron);
        }
        return super.batch(stmts);
      }
    }
    await expect(creditCycle(new RacingInventoryDb(world.db),nation,cfg,now)).rejects.toThrow();
    expect(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',a)).toHaveLength(0);
    expect(await rows('SELECT cycle_id FROM revenue_cycle_reports WHERE nation_id=?',a)).toHaveLength(0);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',a))!.treasury)).toBe(before);
    const paid=await creditCycle(db(),await loadNation(db(),a),cfg,now);
    const report=(await one('SELECT * FROM revenue_cycle_reports WHERE nation_id=?',a))!;
    expect(paid.status).toBe('credited');
    expect(Number(report.mine_income)).toBe(baseline.income.mineIncomeEffective+9000000);
    expect(Number(report.treasury_after)-Number(report.treasury_before)).toBe(paid.net);
  });
  it('تغییر کاتالوگ هم‌زمان نیز محاسبهٔ قدیمی را رد می‌کند',async()=>{
    const now=Math.floor(Date.now()/1000)+10,end=now-1;
    await run(world.db,'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id=?',end-86400,b);
    const nation=await loadNation(db(),b), cfg=await settings(), before=nation.treasury;
    class RacingCatalogDb extends Db {
      private changed=false;
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('INSERT OR IGNORE INTO revenue_cycles')){
          this.changed=true;await run(world.db,'UPDATE equipment_templates SET income_per_cycle=income_per_cycle+100 WHERE id=?',iron);
        }
        return super.batch(stmts);
      }
    }
    await expect(creditCycle(new RacingCatalogDb(world.db),nation,cfg,now)).rejects.toThrow();
    expect(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',b)).toHaveLength(0);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',b))!.treasury)).toBe(before);
    expect((await creditCycle(db(),await loadNation(db(),b),cfg,now)).status).toBe('credited');
    await run(world.db,'UPDATE equipment_templates SET income_per_cycle=income_per_cycle-100 WHERE id=?',iron);
  });
  it('تکمیل دیرهنگام ارتقا در تاریخ صحیح ثبت می‌شود، نه زمان اجرای جاروب',async()=>{
    const now=Math.floor(Date.now()/1000), firstEnd=now-20, completion=now-10;
    await run(world.db,'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1,treasury=5000000 WHERE id=?',firstEnd-86400,c);
    await run(world.db,"INSERT INTO nation_buildings(nation_id,building_key,built_at,level) VALUES (?,'airport',?,1)",c,now-100);
    await run(world.db,`INSERT INTO nation_build_projects(id,nation_id,building_key,kind,level,cost,started_at,completes_at)
      VALUES ('late-upgrade',?,'airport','upgrade',2,420000,?,?)`,c,now-50,completion);
    const cfg=await settings();
    await creditCycle(db(),await loadNation(db(),c),cfg,now);
    const old=(await one('SELECT other_income FROM revenue_cycle_reports WHERE nation_id=?',c))!;
    expect(Number(old.other_income)).toBe(1000000); // the upgrade was not yet due at firstEnd
    const later=await computeNation(db(),await loadNation(db(),c),cfg,{projectAsOf:now-5});
    expect(later.income.projectIncomeEffective).toBe(2000000); // but it had completed by this later boundary
    expect(Number((await one("SELECT level FROM nation_buildings WHERE nation_id=? AND building_key='airport'",c))!.level)).toBe(2);
  });
  it('خرید در ثانیهٔ پایان دوره برای دورهٔ بعد محاسبه می‌شود، نه دوره‌ای که تمام شده است',async()=>{
    const beforeTime=Math.floor(Date.now()/1000)-100;
    await run(world.db,'UPDATE industry_income_policy SET activated_at=? WHERE id=1',beforeTime);
    await run(world.db,'UPDATE industry_income_template_history SET effective_at=?',beforeTime);
    for(const table of ['industry_income_inventory_history','industry_income_level_history','industry_income_starter_history','resource_inventory_history','resource_facility_history'])
      await run(world.db,`UPDATE ${table} SET effective_at=? WHERE nation_id=?`,beforeTime,d);
    await run(world.db,'UPDATE resource_production_policy SET activated_at=? WHERE id=1',beforeTime);
    await run(world.db,'UPDATE resource_template_activity_history SET effective_at=?',beforeTime);
    const oldMines=Number((await one('SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?',d,iron))!.quantity);
    await run(world.db,'UPDATE nation_inventory SET quantity=quantity+1 WHERE nation_id=? AND template_id=?',d,iron);
    const event=Number((await one('SELECT effective_at FROM industry_income_inventory_history WHERE nation_id=? AND template_id=? ORDER BY id DESC LIMIT 1',d,iron))!.effective_at);
    await run(world.db,"INSERT INTO nation_buildings(nation_id,building_key,built_at,level) VALUES (?,'airport',?,1)",d,event);
    await run(world.db,'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id=?',event-86400,d);
    const cfg=await settings(),n=await loadNation(db(),d);
    const historical=await computeNation(db(),n,cfg,{projectAsOf:event});
    const live=await computeNation(db(),n,cfg);
    expect(live.income.mineIncomeEffective-historical.income.mineIncomeEffective).toBe(9000000);
    expect(live.income.projectIncomeEffective-historical.income.projectIncomeEffective).toBe(1000000);
    expect((await creditCycle(db(),n,cfg,event+1)).status).toBe('credited');
    const report=(await one('SELECT mine_income,other_income FROM revenue_cycle_reports WHERE nation_id=?',d))!;
    expect(Number(report.mine_income)).toBe(historical.income.mineIncomeEffective);
    expect(Number(report.other_income)).toBe(0);
    expect(Number((await one("SELECT capacity FROM revenue_resource_production WHERE nation_id=? AND resource_key='iron'",d))!.capacity)).toBe(oldMines*1500);
  });
  it('خطای خواندن خسارت یا پروژه مانع پرداخت می‌شود، نه اینکه بخشی از سود را صفر یا خسارت را نادیده بگیرد',async()=>{
    const now=Math.floor(Date.now()/1000)+5;
    await run(world.db,'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id=?',now-86401,e);
    const cfg=await settings(),n=await loadNation(db(),e);
    class FailedReadDb extends Db {
      constructor(d1:D1Database,private readonly match:string){super(d1);}
      override async all<T = Record<string,unknown>>(statement:Sql):Promise<T[]> {
        if(statement.sql.includes(this.match)) throw new Error('injected input read failure');
        return super.all<T>(statement);
      }
    }
    for(const input of ['FROM nation_damage_sites WHERE','FROM nation_building_level_history h WHERE'])
      await expect(creditCycle(new FailedReadDb(world.db,input),n,cfg,now)).rejects.toThrow('injected input read failure');
    expect(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).toHaveLength(0);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',e))!.treasury)).toBe(n.treasury);
    expect((await creditCycle(db(),n,cfg,now)).status).toBe('credited');
  });
  it('تغییر مالک میان محاسبه و ثبت، تسویهٔ بازیکن قبلی را متوقف می‌کند',async()=>{
    const now=Math.floor(Date.now()/1000)+5;
    // The next unpaid cycle has a fresh key.
    await run(world.db,'UPDATE nations SET income_anchor_at=income_anchor_at-86400 WHERE id=?',e);
    const cfg=await settings(),n=await loadNation(db(),e),newOwner=Number((await one('SELECT owner_user_id FROM nations WHERE id=?',b))!.owner_user_id);
    const count=(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length;
    class RacingOwnerDb extends Db {
      private changed=false;
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('INSERT OR IGNORE INTO revenue_cycles')){
          this.changed=true;await run(world.db,'UPDATE nations SET owner_user_id=? WHERE id=?',newOwner,e);
        }
        return super.batch(stmts);
      }
    }
    expect((await creditCycle(new RacingOwnerDb(world.db),n,cfg,now)).status).toBe('no_change');
    expect((await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length).toBe(count);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',e))!.treasury)).toBe(n.treasury);
    await run(world.db,'UPDATE nations SET owner_user_id=? WHERE id=?',n.owner_user_id,e);
  });
  it('پروژهٔ سررسیدهٔ غیرقابل تکمیل، پیش‌نمایش و پرداخت را متوقف می‌کند',async()=>{
    const now=Math.floor(Date.now()/1000)+10;
    const current=await loadNation(db(),e), next=Number(current.last_income_cycle)+1;
    await run(world.db,'UPDATE nations SET income_anchor_at=? WHERE id=?',now-1-(next+1)*86400,e);
    await run(world.db,`INSERT INTO nation_build_projects(id,nation_id,building_key,kind,level,cost,started_at,completes_at)
      VALUES('unknown-overdue',?,'unknown_building','build',1,100,?,?)`,e,now-500,now-50);
    const nation=await loadNation(db(),e),cfg=await settings(),count=(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length;
    await expect(pendingIncome(db(),nation,cfg,now)).rejects.toThrow();
    await expect(creditCycle(db(),nation,cfg,now)).rejects.toThrow();
    expect((await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length).toBe(count);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',e))!.treasury)).toBe(nation.treasury);
    expect(await rows("SELECT id FROM nation_build_projects WHERE id='unknown-overdue'")).toHaveLength(1);
    await run(world.db,"DELETE FROM nation_build_projects WHERE id='unknown-overdue'");
  });
  it('پروژه‌ای که پس از بررسی سررسید وارد می‌شود باعث پرداخت ناقص نمی‌شود',async()=>{
    const now=Math.floor(Date.now()/1000)+10,end=now-1;
    const current=await loadNation(db(),e),next=Number(current.last_income_cycle)+1;
    await run(world.db,'UPDATE nations SET income_anchor_at=? WHERE id=?',end-(next+1)*86400,e);
    const nation=await loadNation(db(),e),cfg=await settings(),count=(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length;
    class RacingOverdueDb extends Db {
      changed=false;
      override async first<T=Record<string,unknown>>(statement:Sql):Promise<T|null> {
        const result=await super.first<T>(statement);
        if(!this.changed && statement.sql.includes('SELECT 1 FROM media_projects WHERE')) {
          this.changed=true;
          await run(world.db,`INSERT INTO nation_build_projects(id,nation_id,building_key,kind,level,cost,started_at,completes_at)
            VALUES('income-race-project',?,'airport','build',1,100000,?,?)`,e,end-100,end-10);
        }
        return result;
      }
    }
    const racing=new RacingOverdueDb(world.db);
    await expect(creditCycle(racing,nation,cfg,now)).rejects.toThrow();
    expect(racing.changed).toBe(true);
    expect((await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length).toBe(count);
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',e))!.treasury)).toBe(nation.treasury);
    expect((await creditCycle(db(),await loadNation(db(),e),cfg,now)).status).toBe('credited');
    expect(Number((await one('SELECT other_income FROM revenue_cycle_reports WHERE nation_id=? ORDER BY cycle_id DESC LIMIT 1',e))!.other_income)).toBe(1000000);
    expect(await rows("SELECT id FROM nation_build_projects WHERE id='income-race-project'")).toHaveLength(0);
  });
  it('تغییر هم‌زمان تنظیمات اقتصاد قدیمی در game_settings پرداخت کهنه را رد می‌کند',async()=>{
    const originalEconomy=(await one("SELECT value FROM economy_settings WHERE key='economy_rules'"))!.value;
    const originalLegacy=await one("SELECT value FROM game_settings WHERE key='economy_rules'");
    await run(world.db,"INSERT INTO game_settings(key,value) VALUES('economy_rules',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",originalEconomy);
    await run(world.db,"DELETE FROM economy_settings WHERE key='economy_rules'");
    try {
      const now=Math.floor(Date.now()/1000)+10,end=now-1;
      const current=await loadNation(db(),e),next=Number(current.last_income_cycle)+1;
      await run(world.db,'UPDATE nations SET income_anchor_at=? WHERE id=?',end-(next+1)*86400,e);
      const nation=await loadNation(db(),e),cfg=await settings(),count=(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length;
      class RacingLegacySettingsDb extends Db {
        changed=false;
        override async batch(stmts:Sql[]):Promise<D1Result[]> {
          if(!this.changed && stmts[0]?.sql.includes('INSERT OR IGNORE INTO revenue_cycles')) {
            this.changed=true;
            await run(world.db,"UPDATE game_settings SET value=json_set(value,'$.globalMultiplier',2) WHERE key='economy_rules'");
          }
          return super.batch(stmts);
        }
      }
      const racing=new RacingLegacySettingsDb(world.db);
      await expect(creditCycle(racing,nation,cfg,now)).rejects.toThrow();
      expect(racing.changed).toBe(true);
      expect((await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',e)).length).toBe(count);
      expect(Number((await one('SELECT treasury FROM nations WHERE id=?',e))!.treasury)).toBe(nation.treasury);
      expect((await creditCycle(db(),await loadNation(db(),e),await settings(),now)).status).toBe('credited');
    } finally {
      if(originalLegacy) await run(world.db,"UPDATE game_settings SET value=? WHERE key='economy_rules'",originalLegacy.value);
      else await run(world.db,"DELETE FROM game_settings WHERE key='economy_rules'");
      await run(world.db,"INSERT INTO economy_settings(key,value) VALUES('economy_rules',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",originalEconomy);
    }
  });
  it('صف درآمد از ۲۵ کشور خطادار عبور می‌کند و کشور بدون state قدیمی را همان بار اول تسویه می‌کند',async()=>{
    const now=Math.floor(Date.now()/1000),base=9_180_000;
    // Isolate the paging test from the five countries used above.
    await run(world.db,"UPDATE nations SET status='frozen' WHERE id IN (?,?,?,?,?)",a,b,c,d,e);
    await run(world.db,`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<26)
      INSERT INTO users(telegram_user_id) SELECT ?+n FROM seq`,base);
    await run(world.db,`INSERT INTO nations(owner_user_id,name,flag,leader_name,treasury,income_anchor_at)
      SELECT id,'صف-'||telegram_user_id,'🏳️','رهبر',1000,? FROM users
      WHERE telegram_user_id>? AND telegram_user_id<=? ORDER BY telegram_user_id`,now-86460,base,base+26);
    await run(world.db,`INSERT INTO nation_settings(nation_id)
      SELECT n.id FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE u.telegram_user_id>? AND u.telegram_user_id<=?`,base,base+26);
    await run(world.db,`INSERT INTO nation_economy(nation_id)
      SELECT n.id FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE u.telegram_user_id>? AND u.telegram_user_id<=?`,base,base+26);
    await run(world.db,`INSERT INTO nation_build_projects(id,nation_id,building_key,kind,level,cost,started_at,completes_at)
      SELECT 'blocked-'||n.id,n.id,'unknown_building','build',1,100,?,? FROM nations n JOIN users u ON u.id=n.owner_user_id
      WHERE u.telegram_user_id>? AND u.telegram_user_id<?`,now-100,now-1,base,base+26);
    const healthy=Number((await one('SELECT n.id FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE u.telegram_user_id=?',base+26))!.id);
    await run(world.db,"INSERT INTO nation_buildings(nation_id,building_key,built_at,level) VALUES (?,'airport',?,1)",healthy,now-100);
    expect(await one('SELECT nation_id FROM nation_state_ext WHERE nation_id=?',healthy)).toBeNull();
    const env={BOT_TOKEN:''} as Env;
    const firstPage=await triggerJobsManually(env,db(),['income']);
    expect(firstPage.jobs[0]!.ok).toBe(false);
    expect(Number((await one("SELECT cursor FROM job_checkpoints WHERE job_key='income:scan'"))!.cursor)).toBe(healthy-1);
    expect(await rows('SELECT id FROM revenue_cycles WHERE nation_id=?',healthy)).toHaveLength(0);
    const secondPage=await triggerJobsManually(env,db(),['income']);
    expect(secondPage.jobs[0]!.ok).toBe(true);
    expect(Number((await one('SELECT last_income_cycle FROM nations WHERE id=?',healthy))!.last_income_cycle)).toBe(0);
    const report=(await one('SELECT other_income,net_amount FROM revenue_cycle_reports WHERE nation_id=?',healthy))!;
    expect(Number(report.other_income)).toBe(1000000);
    expect(Number(report.net_amount)).toBeGreaterThan(0);
    expect(await one('SELECT nation_id FROM nation_state_ext WHERE nation_id=?',healthy)).not.toBeNull();
    expect(await rows("SELECT id FROM nation_build_projects WHERE building_key='unknown_building'")).toHaveLength(25);
  },90_000);

});
