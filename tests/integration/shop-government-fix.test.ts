import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import type { Sql } from '../../apps/worker/src/core/sql';
import { purchaseIdempotencyKey } from '../../apps/worker/src/core/ids';
import { loadSettings } from '../../apps/worker/src/core/settings';
import { loadNation } from '../../apps/worker/src/db/queries';
import { purchase } from '../../apps/worker/src/services/shopService';
import { all, botCallback, createWorld, first, lastInlineCallback, onboardViaBot, run, type World } from '../helpers/harness';

const ADMIN = 991201, A = 991202, B = 991203;
let world:World, a=0, b=0, token='', template=0;
const cash=async(id:number)=>Number((await first<any>(world.db,'SELECT treasury FROM nations WHERE id=?',id))!.treasury);
const qty=async(id:number)=>Number((await first<any>(world.db,'SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?',id,template))?.quantity??0);
const gov=async(id:number)=>String((await first<any>(world.db,'SELECT government FROM nations WHERE id=?',id))!.government);
beforeAll(async()=>{
  world=await createWorld({adminIds:String(ADMIN),env:{TELEGRAM_CHANNEL_ID:'@GovTest'}});
  a=await onboardViaBot(world,A);b=await onboardViaBot(world,B);token=(await world.login(A)).token;
  template=Number((await first<any>(world.db,"SELECT id FROM equipment_templates WHERE code='leopard_2a7'"))!.id);
  await run(world.db,'UPDATE nations SET treasury=100000000 WHERE id IN (?,?)',a,b);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('خرید آزاد و مطمئن',()=>{
  it('کشور در حال جنگ می‌تواند کالای قبلاً VIP بخرد؛ انبار و خزانه با هم تغییر می‌کنند',async()=>{
    await run(world.db,"UPDATE nations SET status='at_war' WHERE id=?",a);
    const before=await cash(a), q=await qty(a);
    const result=await world.api('POST','/api/shop/purchase',{token,body:{templateId:template,quantity:1,idempotencyKey:'free-at-war-0001'}});
    expect(result.status,JSON.stringify(result.json)).toBe(200);
    expect(await cash(a)).toBe(before-result.json.totalCost);expect(await qty(a)).toBe(q+1);
    await run(world.db,"UPDATE nations SET status='active' WHERE id=?",a);
  });
  it('دو تأیید یک پیش‌نمایش را فقط یک بار اعمال می‌کنند',async()=>{
    const before=await cash(a), q=await qty(a);
    await botCallback(world,A,`buy:${template}:1`);const yes=lastInlineCallback(world,'bought:',A);
    expect(yes.length).toBeLessThanOrEqual(64);
    await botCallback(world,B,yes);expect(await cash(a)).toBe(before);expect(await cash(b)).toBe(100000000);
    await Promise.all([botCallback(world,A,yes),botCallback(world,A,yes)]);
    const tx=await all<any>(world.db,"SELECT * FROM transactions WHERE nation_id=? AND reference_type='equipment_template' AND idempotency_key LIKE '%tgshop:%'",a);
    expect(tx).toHaveLength(1);expect(await cash(a)).toBe(before-Math.abs(Number(tx[0].amount)));expect(await qty(a)).toBe(q+1);
    await botCallback(world,A,yes);expect(await qty(a)).toBe(q+1);
  });
  it('تغییر مالک یا قیمت پس از پیش‌نمایش سفارش را متوقف می‌کند',async()=>{
    const before=await cash(a), q=await qty(a);
    await botCallback(world,A,`buy:${template}:1`);const old=lastInlineCallback(world,'bought:',A);
    const original=Number((await first<any>(world.db,'SELECT owner_user_id FROM nations WHERE id=?',a))!.owner_user_id);
    const replacement=Number((await first<any>(world.db,'SELECT owner_user_id FROM nations WHERE id=?',b))!.owner_user_id);
    await run(world.db,'UPDATE nations SET owner_user_id=? WHERE id=?',replacement,a);await botCallback(world,A,old);
    expect(await cash(a)).toBe(before);expect(await qty(a)).toBe(q);
    await run(world.db,'UPDATE nations SET owner_user_id=? WHERE id=?',original,a);
    await botCallback(world,A,`buy:${template}:1`);const newer=lastInlineCallback(world,'bought:',A);
    await run(world.db,'UPDATE equipment_templates SET price=price+1 WHERE id=?',template);await botCallback(world,A,newer);
    expect(await cash(a)).toBe(before);expect(await qty(a)).toBe(q);
  });
  it('هم‌زمانی دو خرید از سقف دوره یا خزانه عبور نمی‌کند',async()=>{
    // A fresh template has no earlier transactions in this window.
    template=Number((await first<any>(world.db,"SELECT id FROM equipment_templates WHERE code='su57'"))!.id);
    await run(world.db,'UPDATE equipment_templates SET purchase_limit_per_cycle=1,price=1000 WHERE id=?',template);
    // Start a clean cycle for this country.
    await run(world.db,'UPDATE nations SET income_anchor_at=strftime(\'%s\',\'now\'),treasury=1000 WHERE id=?',a);
    const q=await qty(a);
    const buy=(key:string)=>world.api('POST','/api/shop/purchase',{token,body:{templateId:template,quantity:1,idempotencyKey:key}});
    const result=await Promise.all([buy('race-first-0001'),buy('race-second-0002')]);
    expect(result.filter(x=>x.status===200)).toHaveLength(1);expect(await cash(a)).toBe(0);expect(await qty(a)).toBe(q+1);
  });
  it('تغییر هم‌زمان وضعیت فروشگاه یا چرخه، خرید با تنظیمات کهنه را متوقف می‌کند',async()=>{
    await run(world.db,'UPDATE nations SET treasury=100000 WHERE id=?',a);
    await run(world.db,'UPDATE equipment_templates SET purchase_limit_per_cycle=100 WHERE id=?',template);
    const db=new Db(world.db), settings=await loadSettings(db,{force:true}), nation=await loadNation(db,a);
    const actor={userId:Number(nation.owner_user_id),telegramId:A};
    const originalFlags=String((await first<any>(world.db,"SELECT value FROM game_settings WHERE key='feature_flags'"))!.value);
    const originalCycle=(await first<any>(world.db,'SELECT income_cycle_seconds FROM nation_settings WHERE nation_id=?',a))!.income_cycle_seconds;
    const beforeCash=await cash(a),beforeQty=await qty(a), beforeTx=(await all(world.db,"SELECT id FROM transactions WHERE nation_id=? AND type='purchase'",a)).length;
    class RacingRulesDb extends Db {
      changed=false;
      constructor(d1:D1Database,private readonly kind:'flag'|'cycle'){super(d1);}
      override async batch(stmts:Sql[]):Promise<D1Result[]> {
        if(!this.changed && stmts[0]?.sql.includes('INSERT INTO transactions')){
          this.changed=true;
          if(this.kind==='flag') await run(world.db,"UPDATE game_settings SET value=json_set(value,'$.shopEnabled',0) WHERE key='feature_flags'");
          else await run(world.db,'UPDATE nation_settings SET income_cycle_seconds=120 WHERE nation_id=?',a);
        }
        return super.batch(stmts);
      }
    }
    const flagRace=new RacingRulesDb(world.db,'flag');
    await expect(purchase(flagRace,nation,{templateId:template,quantity:1,idempotencyKey:'flag-race-0001'},settings,actor)).rejects.toThrow();
    expect(flagRace.changed).toBe(true);
    await run(world.db,"UPDATE game_settings SET value=? WHERE key='feature_flags'",originalFlags);
    const cycleRace=new RacingRulesDb(world.db,'cycle');
    await expect(purchase(cycleRace,nation,{templateId:template,quantity:1,idempotencyKey:'cycle-race-001'},await loadSettings(db,{force:true}),actor)).rejects.toThrow();
    expect(cycleRace.changed).toBe(true);
    await run(world.db,'UPDATE nation_settings SET income_cycle_seconds=? WHERE nation_id=?',originalCycle,a);
    expect(await cash(a)).toBe(beforeCash);expect(await qty(a)).toBe(beforeQty);
    expect((await all(world.db,"SELECT id FROM transactions WHERE nation_id=? AND type='purchase'",a)).length).toBe(beforeTx);
  });
  it('تکرار خرید ثبت‌شده پس از غیرفعال‌شدن فروشگاه رسید قبلی را برمی‌گرداند، ولی خرید تازه ممنوع است',async()=>{
    const db=new Db(world.db), nation=await loadNation(db,a);
    const actor={userId:Number(nation.owner_user_id),telegramId:A};
    const flags=String((await first<any>(world.db,"SELECT value FROM game_settings WHERE key='feature_flags'"))!.value);
    const input={templateId:template,quantity:1,idempotencyKey:'replay-disabled-0001'};
    const bought=await purchase(db,nation,input,await loadSettings(db,{force:true}),actor);
    expect(bought.duplicate).toBe(false);
    const afterCash=await cash(a),afterQty=await qty(a);
    try {
      await run(world.db,"UPDATE game_settings SET value=json_set(value,'$.shopEnabled',json('false')) WHERE key='feature_flags'");
      const disabled=await loadSettings(db,{force:true});
      expect(disabled.features.shopEnabled).toBe(false);
      const receipt=await purchase(db,await loadNation(db,a),input,disabled,actor);
      expect(receipt.duplicate).toBe(true);
      expect(receipt.transactionId).toBe(bought.transactionId);
      await expect(purchase(db,await loadNation(db,a),{...input,idempotencyKey:'new-disabled-0001'},disabled,actor)).rejects.toThrow();
      expect(await cash(a)).toBe(afterCash);
      expect(await qty(a)).toBe(afterQty);
      expect(await all(world.db,"SELECT id FROM transactions WHERE idempotency_key=?",purchaseIdempotencyKey(a,input.idempotencyKey))).toHaveLength(1);
    } finally {
      await run(world.db,"UPDATE game_settings SET value=? WHERE key='feature_flags'",flags);
      await loadSettings(db,{force:true});
    }
  });

});

describe('دکمه‌های حکومت و مالکیت',()=>{
  it('هر شش گزینه در محدودیت callback تلگرام جا می‌شوند و فقط مالک می‌تواند تأیید کند',async()=>{
    world.sent.length=0;await botCallback(world,A,'gov:home');
    const menu=world.sent.find(m=>m.method==='editMessageText' && String(m.payload.text).includes('تنظیم نوع حکومت'));
    expect(menu).toBeTruthy();
    const buttons=(menu!.payload.reply_markup.inline_keyboard as any[][]).flat().filter(b=>String(b.callback_data).startsWith('gov:set:'));
    expect(buttons).toHaveLength(6);
    expect(buttons.every(b=>new TextEncoder().encode(b.callback_data).length<=64)).toBe(true);
    for(const button of buttons){
      await botCallback(world,A,'gov:home');await botCallback(world,A,button.callback_data);
      const yes=lastInlineCallback(world,'gov:confirm:',A);expect(new TextEncoder().encode(yes).length).toBeLessThanOrEqual(64);
      const before=await gov(a);await botCallback(world,B,yes);expect(await gov(a)).toBe(before);
      await botCallback(world,A,yes);
      expect(world.sent.some(m=>m.method==='editMessageText' && String(m.payload.text).includes('حکومت'))).toBe(true);
    }
    expect(await gov(a)).toBe('دموکراسی پارلمانی');
    const events=await all(world.db,"SELECT * FROM audit_logs WHERE action='nation.government' AND target_id=?",a);
    expect(events).toHaveLength(6);
    expect(world.sent.filter(m=>m.method==='sendMessage' && m.payload.chat_id==='@GovTest' && String(m.payload.text).includes('نظام حکومتی'))).toHaveLength(6);
  });
});
