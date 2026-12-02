import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { createTradeDeal, createTradeOffer, respondTradeDeal, respondTradeOffer } from '../../apps/worker/src/services/p2pTradeService';
import { all, botText, createWorld, first, onboardViaBot, run, runCron, type World } from '../helpers/harness';
let world: World, db: Db, a=0,b=0,c=0, adminToken='';
const stock=async(n:number,k:string)=>Number((await first<any>(world.db,'SELECT stock FROM nation_resources WHERE nation_id=? AND resource_key=?',n,k))!.stock);
const cash=async(n:number)=>Number((await first<any>(world.db,'SELECT treasury FROM nations WHERE id=?',n))!.treasury);

beforeAll(async()=>{
  world=await createWorld({adminIds:'996104'});db=new Db(world.db);
  await botText(world,996104,'/start admin');adminToken=(await world.login(996104)).token;
  a=await onboardViaBot(world,996_101);b=await onboardViaBot(world,996_102);c=await onboardViaBot(world,996_103);
  await run(world.db,'UPDATE nations SET treasury=10000 WHERE id IN (?,?,?)',a,b,c);
  await run(world.db,"UPDATE nation_resources SET stock=1000 WHERE nation_id IN (?,?,?) AND resource_key IN ('oil','iron')",a,b,c);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('معاملهٔ بازیکنان: دو طرف و دفتر مالی اتمیک',()=>{
  it('تأیید موازی صادرات یک بار کالا و پول را جابه‌جا می‌کند',async()=>{
    const sa=await stock(a,'oil'),sb=await stock(b,'oil'),ca=await cash(a),cb=await cash(b);
    const offer=await createTradeOffer(db,a,{targetNationId:b,giveKind:'resource',giveResource:'oil',giveQty:100,wantKind:'coin',wantAmount:1000});
    const [x,y]=await Promise.all([respondTradeOffer(db,b,{offerId:offer.id,accept:true}),respondTradeOffer(db,b,{offerId:offer.id,accept:true})]);
    expect(x.accepted&&y.accepted).toBe(true);expect(await stock(a,'oil')).toBe(sa-100);expect(await stock(b,'oil')).toBe(sb+100);
    expect(await cash(a)).toBe(ca+1000);expect(await cash(b)).toBe(cb-1000);
    const tx=await all<any>(world.db,'SELECT * FROM transactions WHERE idempotency_key LIKE ? ORDER BY amount',`p2p-offer:${offer.id}:%`);
    expect(tx).toHaveLength(2);expect(tx.map((x)=>Number(x.amount))).toEqual([-1000,1000]);
    expect(tx.every((x)=>Number(x.balance_after)-Number(x.balance_before)===Number(x.amount))).toBe(true);
  });
  it('پایاپای ناقص یا خطای لاگ هیچ‌کدام از دو کالا را منتقل نمی‌کند',async()=>{
    await run(world.db,"UPDATE nation_resources SET stock=0 WHERE nation_id=? AND resource_key='oil'",b);
    const offer=await createTradeOffer(db,a,{targetNationId:b,giveKind:'resource',giveResource:'iron',giveQty:100,wantKind:'resource',wantResource:'oil',wantQty:50});
    const ai=await stock(a,'iron'),bi=await stock(b,'iron'),ao=await stock(a,'oil');
    await expect(respondTradeOffer(db,b,{offerId:offer.id,accept:true})).rejects.toThrow();
    expect(await stock(a,'iron')).toBe(ai);expect(await stock(b,'iron')).toBe(bi);expect(await stock(a,'oil')).toBe(ao);
    await run(world.db,"UPDATE nation_resources SET stock=60 WHERE nation_id=? AND resource_key='oil'",b);
    await run(world.db,"CREATE TRIGGER fail_peer_log BEFORE INSERT ON trade_log WHEN NEW.partner_key LIKE 'nation:%' BEGIN SELECT RAISE(ABORT,'peer fault'); END");
    await expect(respondTradeOffer(db,b,{offerId:offer.id,accept:true})).rejects.toThrow();
    expect(await stock(a,'iron')).toBe(ai);expect(await stock(b,'iron')).toBe(bi);expect(await stock(a,'oil')).toBe(ao);expect(await stock(b,'oil')).toBe(60);
    expect((await first<any>(world.db,'SELECT status FROM trade_offers WHERE id=?',offer.id))!.status).toBe('pending');
    await run(world.db,'DROP TRIGGER fail_peer_log');
    await Promise.all([respondTradeOffer(db,b,{offerId:offer.id,accept:true}),respondTradeOffer(db,b,{offerId:offer.id,accept:true})]);
    expect(await stock(a,'iron')).toBe(ai-100);expect(await stock(b,'iron')).toBe(bi+100);expect(await stock(a,'oil')).toBe(ao+50);expect(await stock(b,'oil')).toBe(10);
  });
  it('پیشنهاد واردات پولی، تحریم جدید و انقضا را پیش از انتقال واقعی بررسی می‌کند',async()=>{
    const offer=await createTradeOffer(db,a,{targetNationId:b,giveKind:'coin',giveQty:1200,wantKind:'resource',wantResource:'oil',wantQty:5});
    const ca=await cash(a),cb=await cash(b),oa=await stock(a,'oil'),ob=await stock(b,'oil');
    const now=Math.floor(Date.now()/1000);
    await run(world.db,"INSERT INTO nation_sanctions(from_nation_id,to_nation_id,type,reason,starts_at,ends_at,status,created_at) VALUES (?,?,'oil','test',?,?,'active',?)",b,a,now,now+3600,now);
    await expect(respondTradeOffer(db,b,{offerId:offer.id,accept:true})).rejects.toThrow();
    expect(await cash(a)).toBe(ca);expect(await cash(b)).toBe(cb);expect(await stock(a,'oil')).toBe(oa);expect(await stock(b,'oil')).toBe(ob);
    await run(world.db,"UPDATE nation_sanctions SET status='lifted' WHERE from_nation_id=? AND to_nation_id=?",b,a);
    await respondTradeOffer(db,b,{offerId:offer.id,accept:true});
    expect(await cash(a)).toBe(ca-1200);expect(await cash(b)).toBe(cb+1200);expect(await stock(a,'oil')).toBe(oa+5);expect(await stock(b,'oil')).toBe(ob-5);
    const expired=await createTradeOffer(db,a,{targetNationId:b,giveKind:'resource',giveResource:'iron',giveQty:10,wantKind:'coin',wantAmount:100});
    await run(world.db,'UPDATE trade_offers SET expires_at=? WHERE id=?',now-1,expired.id);
    await expect(respondTradeOffer(db,b,{offerId:expired.id,accept:true})).rejects.toThrow();
  });
  it('پیشنهادهای مستقل نمی‌توانند هم‌زمان بیش از خزانهٔ خریدار برداشت کنند',async()=>{
    await run(world.db,'UPDATE nations SET treasury=8000 WHERE id=?',b);
    const x=await createTradeOffer(db,a,{targetNationId:b,giveKind:'resource',giveResource:'iron',giveQty:10,wantKind:'coin',wantAmount:6000});
    const y=await createTradeOffer(db,c,{targetNationId:b,giveKind:'resource',giveResource:'iron',giveQty:10,wantKind:'coin',wantAmount:6000});
    const results=await Promise.allSettled([respondTradeOffer(db,b,{offerId:x.id,accept:true}),respondTradeOffer(db,b,{offerId:y.id,accept:true})]);
    expect(results.filter((r)=>r.status==='fulfilled')).toHaveLength(1);expect(await cash(b)).toBe(2000);
  });
  it('تسویهٔ دوره‌ای در کرون، هم‌زمانی و خطای دفتر را بدون دوباره‌پرداخت مدیریت می‌کند',async()=>{
    const deal=await createTradeDeal(db,a,{targetNationId:b,resourceKey:'iron',qtyPerDay:20,unitPrice:5,days:2});
    await respondTradeDeal(db,b,{dealId:deal.id,accept:true});
    await run(world.db,"UPDATE nation_trade_deals SET next_run_at=unixepoch()-1 WHERE id=?",deal.id);
    const sa=await stock(a,'iron'),sb=await stock(b,'iron'),ca=await cash(a),cb=await cash(b);
    await run(world.db,"CREATE TRIGGER fail_peer_deal BEFORE INSERT ON transactions WHEN NEW.reference_type='trade_contract' BEGIN SELECT RAISE(ABORT,'deal fault'); END");
    expect((await runCron(world,adminToken,['resources'])).jobs[0].ok).toBe(false);
    expect(await stock(a,'iron')).toBe(sa);expect(await stock(b,'iron')).toBe(sb);expect(await cash(a)).toBe(ca);expect(await cash(b)).toBe(cb);
    expect(Number((await first<any>(world.db,'SELECT runs_done FROM nation_trade_deals WHERE id=?',deal.id))!.runs_done)).toBe(0);
    await run(world.db,'DROP TRIGGER fail_peer_deal');
    const results=await Promise.all([runCron(world,adminToken,['resources']),runCron(world,adminToken,['resources'])]);
    expect(results.every((r)=>r.jobs[0].ok)).toBe(true);
    expect(await stock(a,'iron')).toBe(sa-20);expect(await stock(b,'iron')).toBe(sb+20);expect(await cash(a)).toBe(ca+100);expect(await cash(b)).toBe(cb-100);
    expect(Number((await first<any>(world.db,'SELECT runs_done FROM nation_trade_deals WHERE id=?',deal.id))!.runs_done)).toBe(1);
    await run(world.db,"UPDATE nation_trade_deals SET next_run_at=unixepoch()-1 WHERE id=?",deal.id);
    await runCron(world,adminToken,['resources']);
    const final=(await first<any>(world.db,'SELECT status,runs_done FROM nation_trade_deals WHERE id=?',deal.id))!;
    expect([final.status,Number(final.runs_done)]).toEqual(['completed',2]);
    expect(await all(world.db,'SELECT id FROM transactions WHERE idempotency_key LIKE ?',`p2p-deal:${deal.id}:%`)).toHaveLength(4);
  });
  it('تحریم مالی قرارداد پولی را متوقف می‌کند و سه سررسید ناموفق واقعاً آن را می‌بندند',async()=>{
    const deal=await createTradeDeal(db,a,{targetNationId:b,resourceKey:'iron',qtyPerDay:10,unitPrice:5,days:2});
    await respondTradeDeal(db,b,{dealId:deal.id,accept:true});
    const now=Math.floor(Date.now()/1000),sa=await stock(a,'iron'),cb=await cash(b);
    await run(world.db,"INSERT INTO nation_sanctions(from_nation_id,to_nation_id,type,reason,starts_at,ends_at,status,created_at) VALUES (?,?,'financial','test',?,?,'active',?)",b,a,now,now+3600,now);
    for(let i=0;i<3;i++){await run(world.db,"UPDATE nation_trade_deals SET next_run_at=unixepoch()-1 WHERE id=?",deal.id);await runCron(world,adminToken,['resources']);}
    const row=(await first<any>(world.db,'SELECT status,fail_streak,runs_done FROM nation_trade_deals WHERE id=?',deal.id))!;
    expect([row.status,Number(row.fail_streak),Number(row.runs_done)]).toEqual(['failed',3,0]);
    expect(await stock(a,'iron')).toBe(sa);expect(await cash(b)).toBe(cb);
  });

});
