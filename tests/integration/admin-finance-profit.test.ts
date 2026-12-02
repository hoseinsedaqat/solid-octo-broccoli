import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';
const ADMIN=999301, SECOND=999302, PLAYER=999303, OTHER=999304;
let world:World, a=0, b=0, adminToken='';
const cash = async (n:number) => Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,n))!.treasury);
const stock = async (n:number,k:string) => Number((await first<any>(world.db,`SELECT stock FROM nation_resources WHERE nation_id=? AND resource_key=?`,n,k))!.stock);
const reports = () => world.sent.filter((m)=>m.method==='sendMessage' && m.payload.chat_id==='@ProfitTest' && String(m.payload.text).includes('گزارش سود و تولید واقعی'));
beforeAll(async()=>{
  world=await createWorld({adminIds:`${ADMIN},${SECOND}`,env:{TELEGRAM_CHANNEL_ID:'@ProfitTest'}});
  a=await onboardViaBot(world,PLAYER,'کشور الف','الف'); b=await onboardViaBot(world,OTHER,'کشور ب','ب');
  await botText(world,ADMIN,'/start admin'); await botText(world,SECOND,'/start admin'); adminToken=(await world.login(ADMIN)).token;
},240_000);
afterAll(async()=>{await world.dispose();});

describe('پرداخت مدیریت و سود واقعی همگانی',()=>{
  it('فقط مدیر اصلی پیش‌نمایش می‌گیرد و پرداخت به یک بازیکن یک‌بار، با دفتر و تاریخچه ثبت می‌شود',async()=>{
    const before=await cash(a);
    await botCallback(world,SECOND,'adm:finance:all'); await botText(world,SECOND,'5000'); expect(await cash(a)).toBe(before);
    await botCallback(world,ADMIN,'adm:finance:lookup'); await botText(world,ADMIN,String(PLAYER)); await botText(world,ADMIN,'۱۲٬۳۴۵');
    const yes=lastInlineCallback(world,'adm:finance:yes:',ADMIN);
    await Promise.all([botCallback(world,ADMIN,yes),botCallback(world,ADMIN,yes)]);
    expect(await cash(a)).toBe(before+12345);
    const tx=await all<any>(world.db,`SELECT * FROM transactions WHERE nation_id=? AND reference_type='admin_payout'`,a);
    expect(tx).toHaveLength(1); expect(Number(tx[0].amount)).toBe(12345); expect(Number(tx[0].balance_before)).toBe(before);
    expect(Number(JSON.parse(tx[0].meta).recipientTelegramId)).toBe(PLAYER);
    await botCallback(world,ADMIN,'adm:finance:history');
    expect(world.sent.some((m)=>String(m.payload.text).includes(String(PLAYER)) && String(m.payload.text).includes('12,345'))).toBe(true);
  });
  it('تغییر مالک بعد از پیش‌نمایش پرداخت را متوقف می‌کند',async()=>{
    const before=await cash(a), old=Number((await first<any>(world.db,`SELECT owner_user_id FROM nations WHERE id=?`,a))!.owner_user_id);
    const next=Number((await first<any>(world.db,`SELECT owner_user_id FROM nations WHERE id=?`,b))!.owner_user_id);
    await botCallback(world,ADMIN,`adm:finance:target:${a}`); await botText(world,ADMIN,'1000');
    const yes=lastInlineCallback(world,'adm:finance:yes:',ADMIN);
    await run(world.db,`UPDATE nations SET owner_user_id=? WHERE id=?`,next,a); await botCallback(world,ADMIN,yes);
    expect(await cash(a)).toBe(before);
    await run(world.db,`UPDATE nations SET owner_user_id=? WHERE id=?`,old,a);
  });
  it('پرداخت همه در خطای دفتر کل کاملاً برگشت می‌خورد و تأیید مجدد و رقابتی فقط یک بار می‌پردازد',async()=>{
    const ca=await cash(a), cb=await cash(b);
    await botCallback(world,ADMIN,'adm:finance:all'); await botText(world,ADMIN,'4567'); const yes=lastInlineCallback(world,'adm:finance:yes:',ADMIN);
    await run(world.db,`CREATE TRIGGER abort_admin_payout BEFORE INSERT ON transactions WHEN NEW.reference_type='admin_payout' BEGIN SELECT RAISE(ABORT,'injected payout'); END`);
    await botCallback(world,ADMIN,yes); expect(await cash(a)).toBe(ca); expect(await cash(b)).toBe(cb);
    const pending=(await first<any>(world.db,`SELECT id,status FROM admin_payouts WHERE scope='all' ORDER BY rowid DESC LIMIT 1`))!;
    expect(pending.status).toBe('preview');
    await run(world.db,`DROP TRIGGER abort_admin_payout`);
    await Promise.all([botCallback(world,ADMIN,yes),botCallback(world,ADMIN,yes)]);
    expect(await cash(a)).toBe(ca+4567); expect(await cash(b)).toBe(cb+4567);
    const records=await all<any>(world.db,`SELECT * FROM transactions WHERE reference_type='admin_payout' AND json_extract(meta,'$.payoutId')=?`,pending.id);
    expect(records).toHaveLength(2); expect(records.every((r)=>Number(r.amount)===4567)).toBe(true);
  });
  it('سود همه تا موفقیت همه گزارش نمی‌دهد؛ تولید منابع و خزانه اتمیک و ضدتکرارند',async()=>{
    const now=Math.floor(Date.now()/1000), anchor=now-86430;
    await run(world.db,`UPDATE resource_production_policy SET activated_at=? WHERE id=1`,anchor-1);
    await run(world.db,`UPDATE resource_facility_history SET effective_at=?`,anchor-1);
    await run(world.db,`UPDATE resource_inventory_history SET effective_at=?`,anchor-1);
    await run(world.db,`UPDATE resource_template_activity_history SET effective_at=?`,anchor-1);
    await run(world.db,`UPDATE nations SET income_anchor_at=?,last_income_cycle=-1 WHERE id IN (?,?)`,anchor,a,b);
    const beforeA=await stock(a,'oil'), beforeB=await stock(b,'oil'); world.sent.length=0;
    await run(world.db,`CREATE TRIGGER abort_one_income BEFORE INSERT ON transactions WHEN NEW.reference_type='revenue_cycle' AND NEW.nation_id=${b} BEGIN SELECT RAISE(ABORT,'injected income'); END`);
    await botCallback(world,ADMIN,'adm:finance:profit'); const yes=lastInlineCallback(world,'adm:finance:profy:',ADMIN);
    await botCallback(world,ADMIN,yes);
    const report=(await first<any>(world.db,`SELECT * FROM global_profit_runs ORDER BY rowid DESC LIMIT 1`))!;
    expect(report.status).toBe('running'); expect(reports()).toHaveLength(0);
    expect(await stock(a,'oil')).toBeGreaterThan(beforeA); expect(await stock(b,'oil')).toBe(beforeB);
    expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM revenue_cycles WHERE nation_id=?`,b))!.n)).toBe(0);
    await run(world.db,`DROP TRIGGER abort_one_income`);
    await run(world.db,`UPDATE global_profit_participants SET next_attempt_at=0 WHERE run_id=?`,report.id);
    await Promise.all([runCron(world,adminToken,['global_profit']),runCron(world,adminToken,['global_profit'])]);
    expect((await first<any>(world.db,`SELECT status FROM global_profit_runs WHERE id=?`,report.id))!.status).toBe('ready');
    expect(reports()).toHaveLength(1); expect(await stock(b,'oil')).toBeGreaterThan(beforeB);
    const prod=await all<any>(world.db,`SELECT * FROM revenue_resource_production WHERE nation_id IN (?,?)`,a,b);
    expect(prod).toHaveLength(12); expect(prod.filter((x)=>x.resource_key==='oil').every((x)=>Number(x.quantity)>0)).toBe(true);
    const actual=await cash(a)+await cash(b), text=String(reports()[0]!.payload.text);
    expect(text).toContain(actual.toLocaleString('en-US')); expect(text).toContain('نفت'); expect(text).toContain('آهن'); expect(text).toContain('طلا');
    expect(text).toContain('🥇'); expect(text).toContain('میانگین');
    const aOil=await stock(a,'oil'),bOil=await stock(b,'oil');
    await botCallback(world,ADMIN,yes); await runCron(world,adminToken,['income','global_profit']);
    expect(reports()).toHaveLength(1); expect(await stock(a,'oil')).toBe(aOil); expect(await stock(b,'oil')).toBe(bOil);
    expect(await all(world.db,`SELECT * FROM revenue_cycles WHERE nation_id IN (?,?)`,a,b)).toHaveLength(2);
  });
  it('سه گزارش خطادار یا منتظر تلاش مجدد مانع تسویهٔ گزارش بعدی نمی‌شوند',async()=>{
    const now=Math.floor(Date.now()/1000);
    const admin=Number((await first<any>(world.db,`SELECT id FROM users WHERE telegram_user_id=?`,ADMIN))!.id);
    for(let i=1;i<=4;i++){
      const id=`fair-run-${i}`;
      await run(world.db,`INSERT INTO global_profit_runs(id,day,admin_user_id,admin_telegram_id,request_token,cutoff,started_at,status,participant_count,report_next_at)
        VALUES (?,?,?,?,?,?,?,'running',1,?)`,id,`2020-01-0${i}`,admin,ADMIN,`fairtoken000000${i}`,now,now-100+i,now);
      await run(world.db,`INSERT INTO global_profit_participants(run_id,nation_id,next_attempt_at,attempts,last_error) VALUES (?,?,?,?,?)`,
        id,a,i<4?now+3600:now,i<4?10:0,i<4?'test failure':null);
    }
    const job=await runCron(world,adminToken,['global_profit']);expect(job.jobs[0].ok).toBe(true);
    expect((await first<any>(world.db,`SELECT status FROM global_profit_runs WHERE id='fair-run-4'`))!.status).toBe('ready');
    expect((await first<any>(world.db,`SELECT status FROM global_profit_runs WHERE id='fair-run-1'`))!.status).toBe('running');
    world.sent.length=0;await botCallback(world,ADMIN,'adm:finance:history');
    expect(world.sent.some((m)=>String(m.payload.text).includes('test failure'))).toBe(true);
  });

});
