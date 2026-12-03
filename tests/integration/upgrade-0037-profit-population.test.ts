import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { loadSettings } from '../../apps/worker/src/core/settings';
import { computeNation, loadNation } from '../../apps/worker/src/db/queries';
import { creditCycle } from '../../apps/worker/src/services/financeService';
import { populationState } from '../../apps/worker/src/services/populationService';
import { all, botCallback, createWorld, execScript, first, lastInlineCallback, MIGRATIONS, run, type World } from '../helpers/harness';

const PLAYER=997501;
let world:World, nation=0, user=0, oldTime=0;
const db=()=>new Db(world.db);
const one=(q:string,...p:unknown[])=>first<any>(world.db,q,...p);

beforeAll(async()=>{
  world=await createWorld({throughMigration:'0032_industry_and_war_reservations.sql'});
  oldTime=Math.floor(Date.now()/1000);
  await run(world.db,'INSERT INTO users(telegram_user_id) VALUES (?)',PLAYER);
  user=Number((await one('SELECT id FROM users WHERE telegram_user_id=?',PLAYER))!.id);
  await run(world.db,`INSERT INTO nations(owner_user_id,name,flag,leader_name,treasury,income_anchor_at)
    VALUES (?,'کشور پیشین','🇩🇪','رهبر',7000000,?)`,user,oldTime-86400+5);
  nation=Number((await one('SELECT id FROM nations WHERE owner_user_id=?',user))!.id);
  await run(world.db,'INSERT INTO nation_settings(nation_id) VALUES (?)',nation);
  await run(world.db,`INSERT INTO nation_economy(nation_id) VALUES (?)`,nation);
  await run(world.db,`INSERT INTO nation_state_ext(nation_id,population_bonus,population_lost_total) VALUES (?,250000,90000)`,nation);
  await run(world.db,`INSERT INTO nation_inventory(nation_id,template_id,quantity)
    SELECT ?,id,2 FROM equipment_templates WHERE code IN ('steel_plant','iron_mine')`,nation);
  await run(world.db,`INSERT INTO nation_buildings(nation_id,building_key,built_at,level) VALUES (?,'airport',?,1)`,nation,oldTime-1000);
  // An administrator's catalogue customisation must not be silently reset.
  await run(world.db,"UPDATE equipment_templates SET price=12345678,income_per_cycle=15555555 WHERE code='steel_plant'");
  // This old project was contracted at the previous high price/income.
  await run(world.db,`INSERT INTO media_projects(id,nation_id,project_key,category,name_fa,emoji,cost,daily_income,unique_limit,status,started_at,completes_at,activated_at)
    VALUES('legacy-film',?,'dream_league_2026','game','قدیمی','🎮',4000000000,600000000,1,'active',?,?,?)`,
    nation,oldTime-5000,oldTime-3200,oldTime-3200);
  await run(world.db,`INSERT INTO media_projects(id,nation_id,project_key,category,name_fa,emoji,cost,daily_income,unique_limit,status,started_at,completes_at)
    VALUES('legacy-pending',?,'godal','film','پروژهٔ قدیمی','🎬',1000000000,200000000,1,'building',?,?)`,nation,oldTime-1900,oldTime-100);
  for(const migration of MIGRATIONS.filter(m=>/^003[3-7]_/.test(m.name))) await execScript(world.db,migration.sql);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('ارتقای رو به جلو از دیتابیس ۰۰۳۲ دارای داده',()=>{
  it('دارایی، خزانه، تلفات قبلی و قرارداد رسانه تغییر نمی‌کنند و کلیدهای خارجی سالم‌اند',async()=>{
    expect(Number((await one('SELECT treasury FROM nations WHERE id=?',nation))!.treasury)).toBe(7000000);
    const assets=await all<any>(world.db,`SELECT t.code,i.quantity FROM nation_inventory i JOIN equipment_templates t ON t.id=i.template_id WHERE i.nation_id=? ORDER BY t.code`,nation);
    expect(assets).toEqual([{code:'iron_mine',quantity:2},{code:'steel_plant',quantity:2}]);
    const e=(await one('SELECT population_bonus,population_lost_total,population_legacy_losses,population_admin_losses,admin_population_delta FROM nation_state_ext WHERE nation_id=?',nation))!;
    expect(e).toEqual({population_bonus:250000,population_lost_total:90000,population_legacy_losses:90000,population_admin_losses:0,admin_population_delta:0});
    expect((await one("SELECT cost,daily_income,status FROM media_projects WHERE id='legacy-film'"))).toEqual({cost:4000000000,daily_income:600000000,status:'active'});
    expect((await one("SELECT cost,daily_income,status FROM media_projects WHERE id='legacy-pending'"))).toEqual({cost:1000000000,daily_income:200000000,status:'building'});
    expect((await one("SELECT price,income_per_cycle FROM equipment_templates WHERE code='steel_plant'"))).toEqual({price:12345678,income_per_cycle:15555555});
    expect((await one("SELECT old_price,old_income FROM industry_catalog_before_0034 WHERE code='steel_plant'"))).toEqual({old_price:12345678,old_income:15555555});
    const policy=Number((await one('SELECT activated_at FROM industry_income_policy WHERE id=1'))!.activated_at);
    for(const table of ['industry_income_inventory_history','industry_income_template_history','industry_income_level_history','industry_income_starter_history'])
      expect(Number((await one(`SELECT COUNT(*) AS n FROM ${table} WHERE effective_at<>?`,policy))!.n)).toBe(0);
    expect((await one("SELECT level FROM nation_building_level_history WHERE nation_id=? AND building_key='airport'",nation))!.level).toBe(1);
    expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
    const p=await populationState(db(),await loadNation(db(),nation));
    expect(p.total).toBe(Math.min(p.capacity,2200000+2*180000+2*120000+150000+250000-90000));
  });
  it('قرارداد رسانهٔ قدیمی با همان ۶۰۰ میلیون در سود لحاظ می‌شود و پروژهٔ تازه نرخ جدید دارد',async()=>{
    const settings=await loadSettings(db(),{force:true}), n=await loadNation(db(),nation);
    const computed=await computeNation(db(),n,settings,{projectAsOf:oldTime+10});
    expect(computed.income.projectIncomeEffective).toBe(601000000); // old contract + airport level 1
    expect(computed.income.factoryIncomeEffective).toBe(31111110); // 2 × preserved custom income
    const paid=await creditCycle(db(),n,settings,oldTime+10);
    expect(paid.status).toBe('credited');
    const report=(await one('SELECT other_income,treasury_before,treasury_after FROM revenue_cycle_reports WHERE nation_id=?',nation))!;
    expect(Number(report.other_income)).toBe(801000000);
    expect((await one("SELECT cost,daily_income,status FROM media_projects WHERE id='legacy-pending'"))).toEqual({cost:1000000000,daily_income:200000000,status:'active'});
    expect(Number(report.treasury_after)-Number(report.treasury_before)).toBe(paid.net);
    await botCallback(world,PLAYER,'media:ask:studio');
    await botCallback(world,PLAYER,lastInlineCallback(world,'media:yes:',PLAYER));
    const fresh=(await one("SELECT cost,daily_income FROM media_projects WHERE nation_id=? AND project_key='studio'",nation))!;
    expect(fresh).toEqual({cost:1000000,daily_income:120000});
    expect((await one("SELECT cost,daily_income FROM media_projects WHERE id='legacy-film'"))).toEqual({cost:4000000000,daily_income:600000000});
    expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
  });
});
