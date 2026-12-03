import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';

const ADMIN=998501, A=998502, B=998503, SECOND=998504;
let world:World, a=0, b=0, tokenA='', tokenB='', adminToken='';
const cash=async(n:number)=>Number((await first<any>(world.db,'SELECT treasury FROM nations WHERE id=?',n))!.treasury);
const population=async(token:string)=>{const r=await world.api('GET','/api/player/population',{token});expect(r.status,JSON.stringify(r.json)).toBe(200);return Number(r.json.total);};
beforeAll(async()=>{
  world=await createWorld({adminIds:`${ADMIN},${SECOND}`,env:{BUILD_SPEED:'0',TELEGRAM_CHANNEL_ID:'@TestRevenue'}});
  a=await onboardViaBot(world,A);b=await onboardViaBot(world,B);
  tokenA=(await world.login(A)).token;tokenB=(await world.login(B)).token;
  await botText(world,ADMIN,'/start admin');await botText(world,SECOND,'/start admin');adminToken=(await world.login(ADMIN)).token;
  await run(world.db,'UPDATE nations SET treasury=1000000000 WHERE id IN (?,?)',a,b);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('ساختمان‌های ساخت‌وساز',()=>{
  it('دکمه‌ها هزینه و سطح را نشان می‌دهند؛ تأیید قدیمی دوباره پول کم نمی‌کند',async()=>{
    const before=await cash(a);
    await botCallback(world,A,'build:ask:airport');const first=lastInlineCallback(world,'build:go:airport:',A);
    await Promise.all([botCallback(world,A,first),botCallback(world,A,first)]);
    expect(await cash(a)).toBe(before-700000);
    expect(Number((await firstRow('airport')).level)).toBe(1);
    await botCallback(world,A,'build:ask:airport');const upgrade=lastInlineCallback(world,'build:go:airport:',A);
    expect(world.sent.some(m=>String(m.payload.text).includes('420,000'))).toBe(true);
    await botCallback(world,A,upgrade);await botCallback(world,A,upgrade);
    expect(Number((await firstRow('airport')).level)).toBe(2);expect(await cash(a)).toBe(before-1120000);
    const info=await world.api('GET','/api/player/buildings',{token:tokenA});const airport=info.json.buildings.find((x:any)=>x.key==='airport');
    expect(airport.dailyIncome).toBe(2000000);expect(airport.nextCost).toBe(840000);
  });
  it('ساختمان اقتصادی فقط تا سطح ۲۰ با فرمول ۶۰ درصد ارتقا می‌یابد',async()=>{
    for(let current=2;current<20;current++){
      const res=await world.api('POST','/api/player/buildings',{token:tokenA,body:{buildingKey:'airport'}});
      expect(res.status,JSON.stringify(res.json)).toBe(200);expect(res.json.cost).toBe(420000*current);expect(res.json.level).toBe(current+1);
    }
    const state=await world.api('GET','/api/player/buildings',{token:tokenA});const airport=state.json.buildings.find((x:any)=>x.key==='airport');
    expect(airport.level).toBe(20);expect(airport.dailyIncome).toBe(20000000);expect(airport.nextAction).toBe('max');
    expect((await world.api('POST','/api/player/buildings',{token:tokenA,body:{buildingKey:'airport'}})).status).toBeGreaterThanOrEqual(400);
  });
});
async function firstRow(key:string){return (await first<any>(world.db,'SELECT level FROM nation_buildings WHERE nation_id=? AND building_key=?',a,key))!;}

describe('سود دوره‌ای و اعلان خصوصی',()=>{
  it('هر دارایی واقعی از جمله بستهٔ اولیه یک‌بار محاسبه می‌شود؛ خطای ارسال باعث پرداخت دوباره نمی‌شود',async()=>{
    const now=Math.floor(Date.now()/1000), cycleEnd=now-5;
    await run(world.db,'UPDATE industry_income_policy SET activated_at=? WHERE id=1',now-100);
    for(const table of ['industry_income_inventory_history','industry_income_level_history','industry_income_starter_history'])
      await run(world.db,`UPDATE ${table} SET effective_at=?`,now-100);
    await run(world.db,'UPDATE industry_income_template_history SET effective_at=?',now-100);
    // The airport was only level 1 at this cycle's end, although it is 20 now.
    await run(world.db,"UPDATE nation_building_level_history SET effective_at=CASE WHEN level=1 THEN ? ELSE ? END WHERE nation_id=? AND building_key='airport'",now-20,now-1,a);
    await run(world.db,'UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id IN (?,?)',cycleEnd-86400,a,b);
    const beforeA=await cash(a),beforeB=await cash(b);world.sent.length=0;
    world.failNextTelegram('sendMessage',A,'rejected');
    const results=await Promise.all([runCron(world,adminToken,['income']),world.api('POST','/api/player/bank/income-claim',{token:tokenA,body:{}})]);
    expect(results[0].jobs[0].ok).toBe(true);
    const rows=await all<any>(world.db,'SELECT * FROM revenue_cycle_reports WHERE nation_id IN (?,?) ORDER BY nation_id',a,b);
    expect(rows).toHaveLength(2);
    const ra=rows.find(r=>r.nation_id===a)!,rb=rows.find(r=>r.nation_id===b)!;
    expect(Number(ra.factory_income)).toBe(37000000);expect(Number(ra.mine_income)).toBe(53000000);expect(Number(ra.other_income)).toBe(1000000);
    expect(Number(ra.gross_amount)).toBe(91000000);
    expect(Number(ra.treasury_before)).toBe(beforeA);expect(Number(ra.treasury_after)).toBe(await cash(a));
    expect(Number(rb.treasury_before)).toBe(beforeB);expect(Number(rb.treasury_after)).toBe(await cash(b));
    expect(ra.status).toBe('pending');expect(String(ra.last_error)).toContain('telegram_rejected');expect(rb.status).toBe('delivered');
    expect(world.sent.filter(m=>m.method==='sendMessage'&&m.payload.chat_id===B&&String(m.payload.text).includes('سود دوره‌ای'))).toHaveLength(1);
    const afterA=await cash(a),afterB=await cash(b);
    await run(world.db,'UPDATE revenue_cycle_reports SET next_attempt_at=0 WHERE cycle_id=?',ra.cycle_id);
    await runCron(world,adminToken,['income']);
    expect(await cash(a)).toBe(afterA);expect(await cash(b)).toBe(afterB);
    expect((await first<any>(world.db,'SELECT status FROM revenue_cycle_reports WHERE cycle_id=?',ra.cycle_id))!.status).toBe('delivered');
    await botCallback(world,ADMIN,'adm:finance:cycles:0');
    expect(world.sent.some(m=>String(m.payload.text).includes('گزارش واقعی سود کشورها')&&String(m.payload.text).includes('53,000,000'))).toBe(true);
  });
  it('خرابی ثبت گزارش کل پرداخت را برمی‌گرداند',async()=>{
    const before=await cash(a), count=(await all(world.db,'SELECT id FROM revenue_cycles WHERE nation_id=?',a)).length;
    await run(world.db,'UPDATE nations SET income_anchor_at=income_anchor_at-86400 WHERE id=?',a);
    await run(world.db,"CREATE TRIGGER test_report_abort BEFORE INSERT ON revenue_cycle_reports WHEN NEW.nation_id="+a+" BEGIN SELECT RAISE(ABORT,'injected report'); END");
    const job=await runCron(world,adminToken,['income']);expect(job.jobs[0].ok).toBe(false);
    expect(await cash(a)).toBe(before);expect((await all(world.db,'SELECT id FROM revenue_cycles WHERE nation_id=?',a)).length).toBe(count);
    await run(world.db,'DROP TRIGGER test_report_abort');
  });
  it('قطع ارتباط نامعلوم خودکار تکرار نمی‌شود؛ مدیر پس از بررسی فقط پیام را بازمی‌فرستد',async()=>{
    world.sent.length=0;world.failNextTelegram('sendMessage',A,'disconnect');
    const job=await runCron(world,adminToken,['income']);expect(job.jobs[0].ok).toBe(true);
    const report=(await first<any>(world.db,'SELECT * FROM revenue_cycle_reports WHERE nation_id=? ORDER BY cycle_id DESC LIMIT 1',a))!;
    expect(report.status).toBe('unknown');expect(String(report.last_error)).toContain('transport_unknown');
    const after=await cash(a), sent=()=>world.sent.filter(m=>m.method==='sendMessage'&&m.payload.chat_id===A&&String(m.payload.text).includes('سود دوره‌ای'));
    expect(sent()).toHaveLength(1);
    await runCron(world,adminToken,['income']);expect(sent()).toHaveLength(1);expect(await cash(a)).toBe(after);
    await botCallback(world,SECOND,`adm:finance:cycr:a:${report.cycle_id}`);expect(sent()).toHaveLength(1);
    // Several newer delivered reports must not bury an older ambiguous one.
    for(let i=0;i<5;i++) {
      await run(world.db,`INSERT INTO revenue_cycles(nation_id,cycle_index,cycle_key,status) VALUES (?,? ,?,'credited')`,b,1000+i,`ui-test:${i}`);
      const newId=Number((await first<any>(world.db,'SELECT id FROM revenue_cycles WHERE cycle_key=?',`ui-test:${i}`))!.id);
      await run(world.db,`INSERT INTO revenue_cycle_reports(cycle_id,nation_id,owner_user_id,telegram_user_id,nation_name,nation_flag,cycle_end,
        mine_income,factory_income,other_income,gross_amount,tax_amount,maintenance_amount,net_amount,treasury_before,treasury_after,status,next_attempt_at,created_at)
        SELECT ?,nation_id,owner_user_id,telegram_user_id,nation_name,nation_flag,cycle_end,mine_income,factory_income,other_income,gross_amount,
          tax_amount,maintenance_amount,net_amount,treasury_before,treasury_after,'delivered',next_attempt_at,created_at
        FROM revenue_cycle_reports WHERE cycle_id=?`,newId,report.cycle_id);
    }
    world.sent.length=0;
    await botCallback(world,ADMIN,'adm:finance:cycles:0');
    expect(()=>lastInlineCallback(world,`adm:finance:cycfix:${report.cycle_id}`,ADMIN)).toThrow();
    await botCallback(world,ADMIN,'adm:finance:unknown:0');
    expect(lastInlineCallback(world,`adm:finance:cycfix:${report.cycle_id}`,ADMIN)).toBe(`adm:finance:cycfix:${report.cycle_id}`);
    await botCallback(world,ADMIN,`adm:finance:cycfix:${report.cycle_id}`);
    expect(world.sent.some(m=>String(m.payload.text).includes(String(A))&&String(m.payload.text).includes('پایان دوره'))).toBe(true);
    await Promise.all([botCallback(world,ADMIN,`adm:finance:cycr:a:${report.cycle_id}`),botCallback(world,ADMIN,`adm:finance:cycr:a:${report.cycle_id}`)]);
    expect(sent()).toHaveLength(1);expect(await cash(a)).toBe(after); // buffer was cleared before opening the review queue
    expect((await first<any>(world.db,'SELECT status FROM revenue_cycle_reports WHERE cycle_id=?',report.cycle_id))!.status).toBe('delivered');
    expect(await all(world.db,"SELECT id FROM audit_logs WHERE action='revenue.notice_review' AND target_id=?",report.cycle_id)).toHaveLength(1);
  });
  it('تغییر مالک مانع تحویل پیام خصوصیِ پرداخت قدیمی می‌شود',async()=>{
    await run(world.db,'UPDATE nations SET income_anchor_at=income_anchor_at-86400 WHERE id=?',a);
    world.failNextTelegram('sendMessage',A,'rejected');world.sent.length=0;
    await runCron(world,adminToken,['income']);
    const report=(await first<any>(world.db,'SELECT * FROM revenue_cycle_reports WHERE nation_id=? ORDER BY cycle_id DESC LIMIT 1',a))!;
    expect(report.status).toBe('pending');
    const owner=Number((await first<any>(world.db,'SELECT owner_user_id FROM nations WHERE id=?',a))!.owner_user_id);
    const other=Number((await first<any>(world.db,'SELECT owner_user_id FROM nations WHERE id=?',b))!.owner_user_id);
    const cashBefore=await cash(a), messages=world.sent.length;
    await run(world.db,'UPDATE nations SET owner_user_id=? WHERE id=?',other,a);
    await run(world.db,'UPDATE revenue_cycle_reports SET next_attempt_at=0 WHERE cycle_id=?',report.cycle_id);
    await runCron(world,adminToken,['income']);
    expect((await first<any>(world.db,'SELECT status FROM revenue_cycle_reports WHERE cycle_id=?',report.cycle_id))!.status).toBe('cancelled');
    expect(await cash(a)).toBe(cashBefore);expect(world.sent.slice(messages).filter(m=>m.method==='sendMessage'&&m.payload.chat_id===A)).toHaveLength(0);
    await run(world.db,'UPDATE nations SET owner_user_id=? WHERE id=?',owner,a);
  });
});

describe('افزایش جمعیت مدیر',()=>{
  it('فقط مدیر اصلی، با پیش‌نمایش و تأیید یک‌بار، کشور انتخاب‌شده را تغییر می‌دهد',async()=>{
    await run(world.db,'UPDATE nation_state_ext SET population_bonus=1000000,population_lost_total=500 WHERE nation_id=?',a);
    const beforeA=await population(tokenA),beforeB=await population(tokenB);
    await botCallback(world,SECOND,`adm:pop:amount:${a}:2000`);await botCallback(world,A,`adm:pop:amount:${a}:2000`);
    expect(await population(tokenA)).toBe(beforeA);
    await botCallback(world,ADMIN,'adm:pop');await botCallback(world,ADMIN,`adm:pop:country:${a}`);
    await botCallback(world,ADMIN,`adm:pop:amount:${a}:5000`);const yes=lastInlineCallback(world,'adm:pop:yes:',ADMIN);
    await botCallback(world,B,yes);expect(await population(tokenA)).toBe(beforeA);
    await Promise.all([botCallback(world,ADMIN,yes),botCallback(world,ADMIN,yes)]);
    expect(await population(tokenA)).toBe(beforeA+5000);expect(await population(tokenB)).toBe(beforeB);
    const e=(await first<any>(world.db,'SELECT population_bonus,population_lost_total,admin_population_delta FROM nation_state_ext WHERE nation_id=?',a))!;
    expect([e.population_bonus,e.population_lost_total,e.admin_population_delta].map(Number)).toEqual([1000000,500,5000]);
    expect(await all(world.db,"SELECT id FROM audit_logs WHERE action='population.admin_increase' AND target_id=?",a)).toHaveLength(1);
  });
  it('لغو، عدد خارج از محدوده و تغییر جمعیت پس از پیش‌نمایش اجازهٔ ثبت نمی‌دهد',async()=>{
    const before=await population(tokenA);
    await botCallback(world,ADMIN,`adm:pop:custom:${a}`);await botText(world,ADMIN,'1999');expect(await population(tokenA)).toBe(before);
    await botText(world,ADMIN,'۷۰۰۰');const stale=lastInlineCallback(world,'adm:pop:yes:',ADMIN);
    await run(world.db,'UPDATE nation_state_ext SET population_bonus=population_bonus+1 WHERE nation_id=?',a);
    await botCallback(world,ADMIN,stale);expect(await population(tokenA)).toBe(before); // at natural capacity, +1 is capped
    await botCallback(world,ADMIN,`adm:pop:amount:${a}:2000`);const cancelled=lastInlineCallback(world,'adm:pop:yes:',ADMIN);
    await botCallback(world,ADMIN,'adm:pop:cancel');await botCallback(world,ADMIN,cancelled);
    expect(await population(tokenA)).toBe(before);
  });
});
