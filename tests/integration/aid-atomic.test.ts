import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import type { Sql } from '../../apps/worker/src/core/sql';
import { respondSanctionContract } from '../../apps/worker/src/services/sanctionService';
import { createAidRequest, respondAidRequest, sendAid, setAidDailyLimit } from '../../apps/worker/src/services/aidService';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, type World } from '../helpers/harness';

const A=999921, B=999922;
let world:World, a=0, b=0, actorA:{userId:number;telegramId:number}, actorB:{userId:number;telegramId:number};
const cash = async (id:number) => Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,id))!.treasury);
const transfers = async () => all<any>(world.db,`SELECT from_nation_id,to_nation_id,amount,reason FROM nation_aids ORDER BY id`);

beforeAll(async()=>{
  world=await createWorld();
  a=await onboardViaBot(world,A,'الف','فرمانده'); b=await onboardViaBot(world,B,'ب','فرمانده');
  actorA={userId:(await world.login(A)).userId,telegramId:A}; actorB={userId:(await world.login(B)).userId,telegramId:B};
  await run(world.db,`UPDATE nations SET treasury=1000 WHERE id IN (?,?)`,a,b);
  await setAidDailyLimit(new Db(world.db),50);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('انتقال کمک مالی در یک تراکنش',()=>{
  it('خطای اعتباردهی گیرنده، کسر فرستنده و کل دفتر را برمی‌گرداند؛ تکرار موازی یک انتقال می‌سازد',async()=>{
    const db=new Db(world.db), requestId=randomUUID(), input={targetNationId:b,amount:200,reason:'کمک',requestId};
    await run(world.db,`CREATE TRIGGER fail_aid_receiver BEFORE INSERT ON transactions WHEN NEW.reference_type='aid_received'
      BEGIN SELECT RAISE(ABORT,'receiver fault'); END`);
    await expect(sendAid(db,a,actorA,input)).rejects.toThrow();
    await run(world.db,`DROP TRIGGER fail_aid_receiver`);
    expect(await cash(a)).toBe(1000);expect(await cash(b)).toBe(1000);expect(await transfers()).toHaveLength(0);
    expect(await all(world.db,`SELECT id FROM transactions WHERE idempotency_key LIKE ?`,`aid:direct:${a}:${requestId}%`)).toHaveLength(0);
    const pair=await Promise.all([sendAid(db,a,actorA,input),sendAid(db,a,actorA,input)]);
    expect(pair.filter((r)=>r.replay)).toHaveLength(1);
    expect(await cash(a)).toBe(800);expect(await cash(b)).toBe(1200);expect(await transfers()).toHaveLength(1);
    const tx=await all<any>(world.db,`SELECT amount,balance_before,balance_after FROM transactions WHERE idempotency_key LIKE ? ORDER BY id`,`aid:direct:${a}:${requestId}%`);
    expect(tx.map((x)=>[Number(x.amount),Number(x.balance_before),Number(x.balance_after)])).toEqual([[-200,1000,800],[200,1000,1200]]);
    expect(await all(world.db,`SELECT id FROM announcements WHERE title='💵 کمک مالی بین‌المللی'`)).toHaveLength(1);
    await expect(sendAid(db,a,actorA,{...input,amount:201})).rejects.toThrow();
    await expect(sendAid(db,a,actorB,input)).rejects.toThrow();
  });
  it('کمک‌های متفاوت با موجودی کافی برای یکی بیش از خزانه خرج نمی‌کنند',async()=>{
    const db=new Db(world.db);
    await run(world.db,`UPDATE nations SET treasury=150 WHERE id=?`,a);
    const before=await cash(b), inputs=[randomUUID(),randomUUID()].map(requestId=>({targetNationId:b,amount:100,reason:'رقابت',requestId}));
    const results=await Promise.allSettled(inputs.map(input=>sendAid(db,a,actorA,input)));
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(await cash(a)).toBe(50);expect(await cash(b)).toBe(before+100);
  });
  it('پذیرش درخواست هم در خطای ثبت برمی‌گردد و تکرار هم‌زمان یک بار پرداخت می‌کند',async()=>{
    const db=new Db(world.db); await run(world.db,`UPDATE nations SET treasury=1000 WHERE id IN (?,?)`,a,b);
    const req=await createAidRequest(db,b,{targetNationId:a,amount:400,reason:'نیاز'});
    await run(world.db,`CREATE TRIGGER fail_aid_history BEFORE INSERT ON nation_aids BEGIN SELECT RAISE(ABORT,'aid history fault'); END`);
    const input={requestId:req.id,accept:true,acceptedAmount:250};
    await expect(respondAidRequest(db,a,actorA,input)).rejects.toThrow();
    await run(world.db,`DROP TRIGGER fail_aid_history`);
    expect(await cash(a)).toBe(1000);expect(await cash(b)).toBe(1000);
    expect((await first<any>(world.db,`SELECT status FROM aid_requests WHERE id=?`,req.id))!.status).toBe('pending');
    const pair=await Promise.all([respondAidRequest(db,a,actorA,input),respondAidRequest(db,a,actorA,input)]);
    expect(pair.filter(r=>r.accepted && r.replay)).toHaveLength(1);
    expect(await cash(a)).toBe(750);expect(await cash(b)).toBe(1250);
    expect(await all(world.db,`SELECT id FROM transactions WHERE idempotency_key LIKE ?`,`aid:request:${req.id}%`)).toHaveLength(2);
    const saved=(await first<any>(world.db,`SELECT status,accepted_amount FROM aid_requests WHERE id=?`,req.id))!;
    expect(saved).toEqual({status:'accepted',accepted_amount:250});
    await expect(respondAidRequest(db,a,actorA,{...input,acceptedAmount:300})).rejects.toThrow();
  });
  it('رد و پذیرش هم‌زمان به یک نتیجهٔ سازگار می‌رسند',async()=>{
    const db=new Db(world.db), req=await createAidRequest(db,b,{targetNationId:a,amount:80,reason:'رقابت'});
    const beforeA=await cash(a),beforeB=await cash(b);
    const pair=await Promise.allSettled([
      respondAidRequest(db,a,actorA,{requestId:req.id,accept:true}),
      respondAidRequest(db,a,actorA,{requestId:req.id,accept:false}),
    ]);
    expect(pair.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const saved=(await first<any>(world.db,`SELECT status FROM aid_requests WHERE id=?`,req.id))!.status;
    expect(['accepted','rejected']).toContain(saved);
    expect(await cash(a)).toBe(beforeA-(saved==='accepted'?80:0));
    expect(await cash(b)).toBe(beforeB+(saved==='accepted'?80:0));
  });
  it('تحریمی که پس از پیش‌نمایش ایجاد شود انتقال را در همان لحظهٔ ثبت متوقف می‌کند',async()=>{
    const at=Math.floor(Date.now()/1000);
    await run(world.db,`UPDATE nations SET treasury=1000 WHERE id=?`,a);
    class RacingSanctionDb extends Db {
      private injected=false;
      override async batch(stmts:Sql[]) {
        if (!this.injected && stmts[0]?.sql.includes("'aid_sent'")) {
          this.injected=true;
          await run(world.db,`INSERT INTO nation_sanctions(from_nation_id,to_nation_id,type,reason,starts_at,ends_at,status,created_at)
            VALUES(?,?,'financial','race',?,?,'active',?)`,b,a,at,at+3600,at);
        }
        return super.batch(stmts);
      }
    }
    const beforeA=await cash(a),beforeB=await cash(b);
    await expect(sendAid(new RacingSanctionDb(world.db),a,actorA,{targetNationId:b,amount:60,reason:'',requestId:randomUUID()})).rejects.toThrow();
    expect(await cash(a)).toBe(beforeA);expect(await cash(b)).toBe(beforeB);
    await run(world.db,`UPDATE nation_sanctions SET status='lifted' WHERE reason='race'`);
  });
  it('دکمهٔ قدیمی یا تکرار تأیید ربات انتقال را دوباره اجرا نمی‌کند',async()=>{
    await run(world.db,`UPDATE nations SET treasury=1000 WHERE id=?`,a);
    const beforeA=await cash(a),beforeB=await cash(b),beforeCount=(await transfers()).length;
    await botCallback(world,A,`dp2:aidtgt:${b}`); await botText(world,A,'60'); await botText(world,A,'بدون توضیح');
    const yes=lastInlineCallback(world,'dp2:aidgo:',A);
    expect(yes.length).toBeLessThanOrEqual(64);
    await Promise.all([botCallback(world,A,yes),botCallback(world,A,yes)]);
    expect(await cash(a)).toBe(beforeA-60);expect(await cash(b)).toBe(beforeB+60);
    expect((await transfers()).length).toBe(beforeCount+1);
    await botCallback(world,A,yes);
    expect(await cash(a)).toBe(beforeA-60);expect((await transfers()).length).toBe(beforeCount+1);
  });
});


describe('تسویهٔ غرامت رفع تحریم',()=>{
  const makeContract=async (amount:number)=>{
    const now=Math.floor(Date.now()/1000);
    await run(world.db,`INSERT INTO nation_sanctions(from_nation_id,to_nation_id,type,reason,starts_at,ends_at,status,created_at)
      VALUES(?,?,'financial','contract test',?,?,'active',?)`,a,b,now,now+3600,now);
    const sanction=Number((await first<any>(world.db,`SELECT MAX(id) AS id FROM nation_sanctions`))!.id);
    await run(world.db,`INSERT INTO sanction_contracts(sanction_id,from_nation_id,to_nation_id,kind,compensation,duration_days,status,created_at)
      VALUES(?,?,?,'compensation',?,7,'negotiating',?)`,sanction,a,b,amount,now);
    const contract=Number((await first<any>(world.db,`SELECT MAX(id) AS id FROM sanction_contracts`))!.id);
    return {sanction,contract};
  };
  it('خطای دفتر گیرنده تحریم، قرارداد و هر دو خزانه را برمی‌گرداند؛ پاسخ موازی یک غرامت دارد',async()=>{
    const db=new Db(world.db); await run(world.db,`UPDATE nations SET treasury=1000 WHERE id IN (?,?)`,a,b);
    const {sanction,contract}=await makeContract(300), input={contractId:contract,accept:true};
    await run(world.db,`CREATE TRIGGER fail_sanction_credit BEFORE INSERT ON transactions
      WHEN NEW.reference_type='sanction_compensation' AND NEW.amount>0 BEGIN SELECT RAISE(ABORT,'compensation fault'); END`);
    await expect(respondSanctionContract(db,a,actorA,input)).rejects.toThrow();
    await run(world.db,`DROP TRIGGER fail_sanction_credit`);
    expect(await cash(a)).toBe(1000);expect(await cash(b)).toBe(1000);
    expect((await first<any>(world.db,`SELECT status FROM nation_sanctions WHERE id=?`,sanction))!.status).toBe('active');
    expect((await first<any>(world.db,`SELECT status FROM sanction_contracts WHERE id=?`,contract))!.status).toBe('negotiating');
    expect(await all(world.db,`SELECT id FROM transactions WHERE reference_type='sanction_compensation' AND reference_id=?`,contract)).toHaveLength(0);
    const pair=await Promise.all([respondSanctionContract(db,a,actorA,input),respondSanctionContract(db,a,actorA,input)]);
    expect(pair.filter(r=>r.accepted && r.replay)).toHaveLength(1);
    expect(await cash(a)).toBe(1300);expect(await cash(b)).toBe(700);
    expect((await first<any>(world.db,`SELECT status FROM nation_sanctions WHERE id=?`,sanction))!.status).toBe('lifted');
    expect((await first<any>(world.db,`SELECT status FROM sanction_contracts WHERE id=?`,contract))!.status).toBe('completed');
    const tx=await all<any>(world.db,`SELECT amount,balance_before,balance_after FROM transactions WHERE reference_type='sanction_compensation' AND reference_id=? ORDER BY id`,contract);
    expect(tx.map(t=>[Number(t.amount),Number(t.balance_before),Number(t.balance_after)])).toEqual([[-300,1000,700],[300,1000,1300]]);
    expect(await all(world.db,`SELECT id FROM audit_logs WHERE action='sanction.contract_accepted' AND target_id=?`,contract)).toHaveLength(1);
  });
  it('رد در برابر پذیرش بدون غرامت فقط یک وضعیت نهایی دارد',async()=>{
    const db=new Db(world.db),{sanction,contract}=await makeContract(0);
    const beforeA=await cash(a),beforeB=await cash(b);
    const pair=await Promise.allSettled([
      respondSanctionContract(db,a,actorA,{contractId:contract,accept:true}),
      respondSanctionContract(db,a,actorA,{contractId:contract,accept:false}),
    ]);
    expect(pair.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const status=(await first<any>(world.db,`SELECT status FROM sanction_contracts WHERE id=?`,contract))!.status;
    expect(['completed','cancelled']).toContain(status);
    expect((await first<any>(world.db,`SELECT status FROM nation_sanctions WHERE id=?`,sanction))!.status).toBe(status==='completed'?'lifted':'active');
    expect(await cash(a)).toBe(beforeA);expect(await cash(b)).toBe(beforeB);
    expect(await all(world.db,`SELECT id FROM transactions WHERE reference_type='sanction_compensation' AND reference_id=?`,contract)).toHaveLength(0);
  });
  it('قرارداد برای تحریم غیرفعال پول جابه‌جا نمی‌کند',async()=>{
    const db=new Db(world.db),{sanction,contract}=await makeContract(100);
    await run(world.db,`UPDATE nation_sanctions SET status='lifted' WHERE id=?`,sanction);
    const beforeA=await cash(a),beforeB=await cash(b);
    await expect(respondSanctionContract(db,a,actorA,{contractId:contract,accept:true})).rejects.toThrow();
    expect(await cash(a)).toBe(beforeA);expect(await cash(b)).toBe(beforeB);
    expect((await first<any>(world.db,`SELECT status FROM sanction_contracts WHERE id=?`,contract))!.status).toBe('negotiating');
  });
});
