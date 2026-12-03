import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, type World } from '../helpers/harness';
const ADMIN=999401,A=999402,B=999403,C=999404,D=999405,E=999406;
let world:World,a=0,b=0,c=0,d=0,e=0,tokenA='',tokenC='',tokenAdmin='',baseId='';
const relation = async () => first<any>(world.db,`SELECT id,status FROM military_bases WHERE guest_nation_id=? AND host_nation_id=? ORDER BY rowid DESC LIMIT 1`,a,b);
const route = async () => first<any>(world.db,`SELECT base_id FROM land_attack_routes WHERE attacker_nation_id=? AND target_nation_id=?`,a,c);
async function ask(host:number){await botCallback(world,A,`base:ask:${host}`);return lastInlineCallback(world,'base:send:',A);}
beforeAll(async()=>{
  world=await createWorld({adminIds:String(ADMIN),env:{TELEGRAM_CHANNEL_ID:'@BaseTest'}});
  a=await onboardViaBot(world,A);b=await onboardViaBot(world,B);c=await onboardViaBot(world,C);d=await onboardViaBot(world,D);e=await onboardViaBot(world,E);
  await botText(world,ADMIN,'/start admin'); tokenA=(await world.login(A)).token; tokenC=(await world.login(C)).token; tokenAdmin=(await world.login(ADMIN)).token;
  await world.api('POST','/api/admin/settings',{token:tokenAdmin,body:{diplomacy_rules:{allowNeutralAttacks:true}}});
  await run(world.db,`INSERT INTO nation_land_border_overrides (nation_a,nation_b,created_at) VALUES (?,?,strftime('%s','now'))`,Math.min(b,c),Math.max(b,c));
},240_000);
afterAll(async()=>{await world.dispose();});

describe('پایگاه، مرز و مجوز واقعی حملهٔ زمینی',()=>{
  it('هدف زمینی نمایش داده می‌شود اما بدون مرز یا پایگاه، اجرای حمله مجاز نیست',async()=>{
    expect(await route()).toBeNull();
    const result=await world.api('POST','/api/war/propose',{token:tokenA,body:{targetNationId:c,attackType:'land'}});
    expect(result.status).toBe(403); expect(String(result.json.error.message)).toContain('هم‌مرز');
    await botCallback(world,A,'atk:type:land');
    expect(world.sent.some((s)=>s.method==='editMessageText' && JSON.stringify(s.payload.reply_markup).includes(`atk:tgt:land:${c}`))).toBe(true);
    await botCallback(world,A,`atk:tgt:land:${c}`);
    expect(world.sent.some(s=>s.method==='editMessageText' && String(s.payload.text).includes('آرایش حمله'))).toBe(true);
    // A forged/old equipment draft cannot bypass the route guard at execution.
    const tank=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories cat ON cat.id=t.category_id WHERE cat.key='tanks' LIMIT 1`))!.id);
    await run(world.db,`INSERT INTO nation_inventory (nation_id,template_id,quantity) VALUES (?,?,10) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=10`,a,tank);
    await botCallback(world,A,`atktype:qty:land:${c}:${tank}:2`);
    await botCallback(world,A,`atktype:preview:land:${c}`);
    await botCallback(world,A,lastInlineCallback(world,`atktype:go:land:${c}:`,A));
    expect(await all(world.db,`SELECT id FROM missile_strikes WHERE attacker_nation_id=?`,a)).toHaveLength(0);
    expect(Number((await first<any>(world.db,`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`,a,tank))!.quantity)).toBe(10);
  });
  it('درخواست تکراری یک پیام خصوصی دارد و فقط مالک میزبان می‌تواند بپذیرد',async()=>{
    world.sent.length=0; const send=await ask(b);
    await Promise.all([botCallback(world,A,send),botCallback(world,A,send)]);
    const rows=await all<any>(world.db,`SELECT * FROM military_bases WHERE guest_nation_id=? AND host_nation_id=?`,a,b);
    expect(rows).toHaveLength(1);baseId=rows[0].id;expect(rows[0].status).toBe('pending');
    const alerts=world.sent.filter((m)=>m.method==='sendMessage' && Number(m.payload.chat_id)===B && String(m.payload.text).includes('درخواست پایگاه نظامی'));
    expect(alerts).toHaveLength(1); expect(JSON.stringify(alerts[0]!.payload.reply_markup)).toContain(`base:accept:${baseId}`);
    await botCallback(world,C,`base:accept:${baseId}`); expect((await relation())!.status).toBe('pending');
    await Promise.all([botCallback(world,B,`base:accept:${baseId}`),botCallback(world,B,`base:accept:${baseId}`)]);
    expect((await relation())!.status).toBe('active'); expect((await route())!.base_id).toBe(baseId);
  });
  it('تغییر مالک و لغو میزبان دسترسی را فوراً می‌بندد و تأیید حملهٔ قدیمی اجرا نمی‌شود',async()=>{
    const original=Number((await first<any>(world.db,`SELECT owner_user_id FROM nations WHERE id=?`,b))!.owner_user_id);
    const next=Number((await first<any>(world.db,`SELECT owner_user_id FROM nations WHERE id=?`,d))!.owner_user_id);
    await run(world.db,`UPDATE nations SET owner_user_id=? WHERE id=?`,next,b); expect(await route()).toBeNull();
    await run(world.db,`UPDATE nations SET owner_user_id=? WHERE id=?`,original,b); expect((await route())!.base_id).toBe(baseId);
    const tank=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='tanks' LIMIT 1`))!.id);
    await run(world.db,`INSERT INTO nation_inventory (nation_id,template_id,quantity) VALUES (?,?,10) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=10`,a,tank);
    await botCallback(world,A,`atktype:qty:land:${c}:${tank}:2`); await botCallback(world,A,`atktype:preview:land:${c}`);
    const launch=lastInlineCallback(world,`atktype:go:land:${c}:`,A);
    await botCallback(world,B,`base:cancel:${baseId}`); expect(await route()).toBeNull();
    await botCallback(world,A,launch);
    expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM missile_strikes WHERE attacker_nation_id=?`,a))!.n)).toBe(0);
    expect(Number((await first<any>(world.db,`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`,a,tank))!.quantity)).toBe(10);
  });
  it('پس از پذیرش جدید جنگ زمینی واقعاً از همان پایگاه ثبت می‌شود',async()=>{
    const send=await ask(b);await botCallback(world,A,send);baseId=(await relation())!.id;
    await botCallback(world,B,`base:accept:${baseId}`);
    const result=await world.api('POST','/api/war/propose',{token:tokenA,body:{targetNationId:c,attackType:'land'}});
    expect(result.status,JSON.stringify(result.json)).toBe(200);
    expect((await first<any>(world.db,`SELECT land_route_base_id FROM wars WHERE id=?`,result.json.warId))!.land_route_base_id).toBe(baseId);
    // Restore live countries for the remaining request tests; war history remains intact.
    await run(world.db,`UPDATE wars SET status='ended',ended_at=strftime('%s','now') WHERE id=?`,result.json.warId);
    await run(world.db,`UPDATE nations SET status='active' WHERE id IN (?,?)`,a,c);
  });
  it('جنگ پیشنهادی قدیمی پس از لغو پایگاه پذیرفته نمی‌شود؛ پس از اتصال دوباره پذیرش و هزینه اتمیک است',async()=>{
    await run(world.db,`INSERT INTO wars (attacker_nation_id,defender_nation_id,status,attack_type,entry_cost) VALUES (?,?,'proposed','land',123)`,a,c);
    const war=(await first<any>(world.db,`SELECT id FROM wars WHERE attacker_nation_id=? AND defender_nation_id=? AND status='proposed'`,a,c))!;
    const cash=Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury);
    await botCallback(world,B,`base:cancel:${baseId}`);
    const denied=await world.api('POST',`/api/war/${war.id}/respond`,{token:tokenC,body:{accept:true}});
    expect(denied.status).toBe(403);expect((await first<any>(world.db,`SELECT status FROM wars WHERE id=?`,war.id))!.status).toBe('proposed');
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury)).toBe(cash);
    await botCallback(world,A,await ask(b));baseId=(await relation())!.id;await botCallback(world,B,`base:accept:${baseId}`);
    await run(world.db,`CREATE TRIGGER abort_legacy_accept BEFORE INSERT ON announcements WHEN NEW.title='جنگ آغاز شد' BEGIN SELECT RAISE(ABORT,'injected'); END`);
    const fault=await world.api('POST',`/api/war/${war.id}/respond`,{token:tokenC,body:{accept:true}});expect(fault.status).toBeGreaterThanOrEqual(400);
    expect((await first<any>(world.db,`SELECT status FROM wars WHERE id=?`,war.id))!.status).toBe('proposed');
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury)).toBe(cash);
    expect(await all(world.db,`SELECT id FROM transactions WHERE idempotency_key=?`,`war:entry:${war.id}:attacker`)).toHaveLength(0);
    await run(world.db,`DROP TRIGGER abort_legacy_accept`);
    const results=await Promise.all([world.api('POST',`/api/war/${war.id}/respond`,{token:tokenC,body:{accept:true}}),world.api('POST',`/api/war/${war.id}/respond`,{token:tokenC,body:{accept:true}})]);
    expect(results.filter((x)=>x.status===200)).toHaveLength(1);
    const saved=(await first<any>(world.db,`SELECT status,land_route_base_id FROM wars WHERE id=?`,war.id))!;
    expect(saved.status).toBe('active');expect(saved.land_route_base_id).toBe(baseId);
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury)).toBe(cash-123);
    expect(await all(world.db,`SELECT id FROM transactions WHERE idempotency_key=?`,`war:entry:${war.id}:attacker`)).toHaveLength(1);
    await run(world.db,`UPDATE wars SET status='ended',ended_at=strftime('%s','now') WHERE id=?`,war.id);
    await run(world.db,`UPDATE nations SET status='active' WHERE id IN (?,?)`,a,c);
  });
  it('درخواست‌های در انتظار نیز سقف سه میزبان را حفظ می‌کنند، ولی میزبان می‌تواند چند مهمان بپذیرد',async()=>{
    for(const host of [c,d]){const send=await ask(host);await botCallback(world,A,send);}
    let rows=await all<any>(world.db,`SELECT id FROM military_bases WHERE guest_nation_id=? AND status IN ('pending','active')`,a);
    expect(rows).toHaveLength(3);
    const fourth=await ask(e);await botCallback(world,A,fourth);
    rows=await all<any>(world.db,`SELECT id FROM military_bases WHERE guest_nation_id=? AND status IN ('pending','active')`,a);expect(rows).toHaveLength(3);
    // Another guest can request the same host even though the first guest is active there.
    await botCallback(world,E,`base:ask:${b}`);await botCallback(world,E,lastInlineCallback(world,'base:send:',E));
    const req=(await first<any>(world.db,`SELECT * FROM military_bases WHERE guest_nation_id=? AND host_nation_id=? AND status='pending'`,e,b))!;
    await botCallback(world,B,`base:accept:${req.id}`);
    expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM military_bases WHERE host_nation_id=? AND status='active'`,b))!.n)).toBe(2);
  });
  it('هدف در حال جنگ با مسیر معتبر قابل انتخاب و اجرای ضربهٔ زمینی است',async()=>{
    expect((await relation())!.status).toBe('active');
    await run(world.db,`UPDATE nations SET status='at_war' WHERE id=?`,c);
    world.sent.length=0;await botCallback(world,A,'atk:type:land');
    expect(world.sent.some(s=>s.method==='editMessageText' && JSON.stringify(s.payload.reply_markup).includes(`atk:tgt:land:${c}`))).toBe(true);
    await botCallback(world,A,`atk:tgt:land:${c}`);
    const tank=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories cat ON cat.id=t.category_id WHERE cat.key='tanks' LIMIT 1`))!.id);
    await botCallback(world,A,`atktype:qty:land:${c}:${tank}:2`);
    await botCallback(world,A,`atktype:preview:land:${c}`);
    await botCallback(world,A,lastInlineCallback(world,`atktype:go:land:${c}:`,A));
    expect(await all(world.db,`SELECT id FROM missile_strikes WHERE attacker_nation_id=? AND defender_nation_id=? AND attack_type='land'`,a,c)).toHaveLength(1);
    await run(world.db,`UPDATE nations SET status='active' WHERE id=?`,c);
  });

});
