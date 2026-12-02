import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { deleteNation } from '../../apps/worker/src/services/deleteNationService';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';
const ADMIN=999501,A=999502,B=999503,C=999504;
let world:World,a=0,b=0,c=0,ship=0,plane=0,adminToken='',aToken='',id='';
const qty=async(n:number,t:number)=>Number((await first<any>(world.db,`SELECT quantity FROM nation_inventory WHERE nation_id=? AND template_id=?`,n,t))!.quantity);
const state=async()=>first<any>(world.db,`SELECT * FROM naval_blockades WHERE id=?`,id);
const active=async(n:number,t:number)=>Number((await first<any>(world.db,`SELECT quantity FROM active_blockade_reservations WHERE nation_id=? AND template_id=?`,n,t))?.quantity??0);
const channel=(needle:string)=>world.sent.filter((m)=>m.method==='sendMessage'&&m.payload.chat_id==='@SeaTest'&&String(m.payload.text).includes(needle));
async function draftStart(q=10){await botCallback(world,A,`blk:au:${b}:${ship}`);await botCallback(world,A,`blk:q:${q}`);await botCallback(world,A,'blk:dur:60');return lastInlineCallback(world,'blk:confirmstart:',A);}
async function start(q=10){const yes=await draftStart(q);await botCallback(world,A,yes);id=(await first<any>(world.db,`SELECT id FROM naval_blockades WHERE attacker_nation_id=? AND target_nation_id=? ORDER BY rowid DESC LIMIT 1`,a,b))!.id;return yes;}
async function draftDefense(kind:'fleet'|'air',template:number,q:number){await botCallback(world,B,`blk:di:${id}:${kind}:${template}`);await botCallback(world,B,`blk:q:${q}`);return lastInlineCallback(world,'blk:confdef:',B);}
beforeAll(async()=>{
 world=await createWorld({adminIds:String(ADMIN),env:{TELEGRAM_CHANNEL_ID:'@SeaTest'}});
 a=await onboardViaBot(world,A);b=await onboardViaBot(world,B);c=await onboardViaBot(world,C);
 await botText(world,ADMIN,'/start admin');adminToken=(await world.login(ADMIN)).token;aToken=(await world.login(A)).token;
 ship=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='ships' AND t.is_active=1 LIMIT 1`))!.id);
 plane=Number((await first<any>(world.db,`SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key='fighters' AND t.is_active=1 LIMIT 1`))!.id);
 await run(world.db,`UPDATE equipment_templates SET attack_points=10,defense_points=10 WHERE id IN (?,?)`,ship,plane);
 for(const n of [a,b,c]) await run(world.db,`INSERT INTO nation_inventory (nation_id,template_id,quantity) VALUES (?,?,20) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=20`,n,ship);
 await run(world.db,`INSERT INTO nation_inventory (nation_id,template_id,quantity) VALUES (?,?,20) ON CONFLICT(nation_id,template_id) DO UPDATE SET quantity=20`,b,plane);
 await run(world.db,`INSERT INTO diplomatic_relations (nation_id,other_nation_id,status) VALUES (?,?,'ally')`,b,c);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('محاصره دریایی واقعی با رزرو، دفاع و دیپلماسی',()=>{
 it('شروع هم‌زمان یک ناوگان را رزرو، هدف را خصوصی با دکمهٔ ویژه هشدار و کانال را گزارش می‌کند',async()=>{
  world.sent.length=0;const before=await qty(a,ship), yes=await draftStart(10);
  await Promise.all([botCallback(world,A,yes),botCallback(world,A,yes)]);
  const rows=await all<any>(world.db,`SELECT * FROM naval_blockades WHERE attacker_nation_id=?`,a);expect(rows).toHaveLength(1);id=rows[0].id;
  expect(rows[0].status).toBe('active');expect(Number(rows[0].ends_at)-Number(rows[0].starts_at)).toBe(3600);
  expect(await qty(a,ship)).toBe(before);expect(await active(a,ship)).toBe(10);
  const alert=world.sent.filter((m)=>m.method==='sendMessage'&&Number(m.payload.chat_id)===B&&String(m.payload.text).includes('هشدار محاصره دریایی'));
  expect(alert).toHaveLength(1);expect(JSON.stringify(alert[0]!.payload.reply_markup)).toContain(`blk:def:${id}`);expect(channel('محاصره دریایی آغاز شد')).toHaveLength(1);
  await botCallback(world,A,`blk:def:${id}`);expect(world.sent.some((m)=>m.method==='answerCallbackQuery'&&String(m.payload.text).includes('متعلق'))).toBe(true);
  const deploy=await world.api('POST','/api/player/arsenal/deploy',{token:aToken,body:{templateId:ship,quantity:11}});expect(deploy.status).toBe(422);
  const arsenal=await world.api('GET','/api/player/arsenal',{token:aToken});const item=arsenal.json.groups.flatMap((g:any)=>g.items).find((x:any)=>x.templateId===ship);
  expect([item.quantity,item.blockadeLocked,item.total]).toEqual([10,10,20]);
 });
 it('فقط متحد دعوت‌شده کمک واقعی می‌دهد؛ دفاع هدف، نیروها و تلفات را اتمیک ثبت و آزاد می‌کند',async()=>{
  await botCallback(world,B,`blk:helpick:${id}:${c}`);
  const aid=(await first<any>(world.db,`SELECT * FROM naval_blockade_aid_requests WHERE blockade_id=? AND ally_nation_id=?`,id,c))!;
  const invite=world.sent.filter((m)=>m.method==='sendMessage'&&Number(m.payload.chat_id)===C&&String(m.payload.text).includes('درخواست کمک دریایی'));
  expect(invite).toHaveLength(1);expect(JSON.stringify(invite[0]!.payload.reply_markup)).toContain(`blk:aok:${aid.id}`);
  await botCallback(world,A,`blk:aok:${aid.id}`);expect((await first<any>(world.db,`SELECT status FROM naval_blockade_aid_requests WHERE id=?`,aid.id))!.status).toBe('pending');
  await botCallback(world,C,`blk:ai:${aid.id}:${ship}`);await botCallback(world,C,'blk:q:5');const aidYes=lastInlineCallback(world,'blk:confai:',C);
  await Promise.all([botCallback(world,C,aidYes),botCallback(world,C,aidYes)]);expect(await active(c,ship)).toBe(5);expect(await qty(c,ship)).toBe(20);
  const beforeA=await qty(a,ship),beforeB=await qty(b,ship),beforeC=await qty(c,ship),yes=await draftDefense('fleet',ship,15);
  await run(world.db,`CREATE TRIGGER fail_sea_battle BEFORE INSERT ON audit_logs WHEN NEW.action='blockade.defense' BEGIN SELECT RAISE(ABORT,'battle fault'); END`);
  await botCallback(world,B,yes);expect(await qty(a,ship)).toBe(beforeA);expect(await qty(b,ship)).toBe(beforeB);expect(await qty(c,ship)).toBe(beforeC);
  expect((await state())!.status).toBe('active');expect(await all(world.db,`SELECT id FROM naval_blockade_battles WHERE blockade_id=?`,id)).toHaveLength(0);
  await run(world.db,`DROP TRIGGER fail_sea_battle`);world.sent.length=0;
  await Promise.all([botCallback(world,B,yes),botCallback(world,B,yes)]);
  const battles=await all<any>(world.db,`SELECT * FROM naval_blockade_battles WHERE blockade_id=?`,id);expect(battles).toHaveLength(1);
  expect(battles[0].outcome).toBe('lifted');expect(Number(battles[0].attack_power)).toBe(100);expect(Number(battles[0].defense_power)).toBe(200);
  expect(await qty(a,ship)).toBe(beforeA-3);expect(await qty(b,ship)).toBe(beforeB-1);expect(await qty(c,ship)).toBe(beforeC);
  expect((await state())!.status).toBe('defeated');expect(await active(a,ship)).toBe(0);expect(await active(c,ship)).toBe(0);
  expect(channel('نتیجه دفاع محاصره')).toHaveLength(1);
  for(const tid of [A,B])expect(world.sent.filter((m)=>m.method==='sendMessage'&&Number(m.payload.chat_id)===tid&&String(m.payload.text).includes('نتیجه دفاع محاصره'))).toHaveLength(1);
 });
 it('گشت هوایی ضعیف نتیجهٔ واقعی دارد، رد مذاکره ادامه می‌دهد و انقضا ناوگان را آزاد می‌کند',async()=>{
  await start(10);const aircraftBefore=await qty(b,plane), yes=await draftDefense('air',plane,2);
  await botCallback(world,B,yes);const battle=(await first<any>(world.db,`SELECT * FROM naval_blockade_battles WHERE blockade_id=?`,id))!;
  expect(battle.outcome).toBe('held');expect(Number(battle.defense_power)).toBe(20);expect(await qty(b,plane)).toBe(aircraftBefore);
  expect((await state())!.status).toBe('active');expect(await active(a,ship)).toBe(9);
  await botCallback(world,B,`blk:neg:${id}`);const neg=(await first<any>(world.db,`SELECT * FROM naval_blockade_negotiations WHERE blockade_id=?`,id))!;
  await botCallback(world,B,`blk:ny:${neg.id}`);expect((await state())!.status).toBe('active');
  await botCallback(world,A,`blk:nn:${neg.id}`);expect((await state())!.status).toBe('active');
  expect((await first<any>(world.db,`SELECT status FROM naval_blockade_negotiations WHERE id=?`,neg.id))!.status).toBe('rejected');
  await run(world.db,`UPDATE naval_blockades SET starts_at=strftime('%s','now')-3601, ends_at=strftime('%s','now')-1 WHERE id=?`,id);world.sent.length=0;
  await Promise.all([runCron(world,adminToken,['blockades']),runCron(world,adminToken,['blockades'])]);
  expect((await state())!.status).toBe('expired');expect(await active(a,ship)).toBe(0);expect(channel('محاصره دریایی منقضی شد')).toHaveLength(1);
 });
 it('پذیرش مذاکره فقط با مهاجم است و هر دو طرف و کانال را یک‌بار آگاه می‌کند',async()=>{
  await start(5);await botCallback(world,B,`blk:neg:${id}`);const neg=(await first<any>(world.db,`SELECT id FROM naval_blockade_negotiations WHERE blockade_id=?`,id))!;
  world.sent.length=0;await Promise.all([botCallback(world,A,`blk:ny:${neg.id}`),botCallback(world,A,`blk:ny:${neg.id}`)]);
  expect((await state())!.status).toBe('negotiated');expect(await active(a,ship)).toBe(0);expect(channel('نتیجه مذاکره دریایی')).toHaveLength(1);
  for(const tid of [A,B])expect(world.sent.filter((m)=>m.method==='sendMessage'&&Number(m.payload.chat_id)===tid&&String(m.payload.text).includes('مذاکره پذیرفته شد'))).toHaveLength(1);
 });
 it('قطع مبهم هشدار به تکرار خودکار نمی‌انجامد و سابقهٔ عملیات باقی می‌ماند',async()=>{
  world.sent.length=0;const yes=await draftStart(5);world.failNextTelegram('sendMessage',B,'disconnect');await botCallback(world,A,yes);
  id=(await first<any>(world.db,`SELECT id FROM naval_blockades WHERE attacker_nation_id=? ORDER BY rowid DESC LIMIT 1`,a))!.id;
  expect((await first<any>(world.db,`SELECT status FROM military_message_outbox WHERE id=?`,`blockade:start:${id}:target`))!.status).toBe('unknown');
  const alerts=()=>world.sent.filter((m)=>m.method==='sendMessage'&&Number(m.payload.chat_id)===B&&String(m.payload.text).includes('هشدار محاصره دریایی'));
  expect(alerts()).toHaveLength(1);await runCron(world,adminToken,['military_messages']);expect(alerts()).toHaveLength(1);expect((await state())!.status).toBe('active');
 });
 it('کاهش موجودی، استقرار و ناوگان رزروشده را روی هم نمی‌اندازد',async()=>{
  expect(await active(a,ship)).toBe(5);
  const deployed=await world.api('POST','/api/player/arsenal/deploy',{token:aToken,body:{templateId:ship,quantity:5}});expect(deployed.status).toBe(200);
  await run(world.db,`UPDATE nation_inventory SET quantity=7 WHERE nation_id=? AND template_id=?`,a,ship);
  const row=(await first<any>(world.db,`SELECT quantity FROM nation_deployed WHERE nation_id=? AND template_id=?`,a,ship))!;
  expect(Number(row.quantity)).toBe(2);expect(await active(a,ship)).toBe(5);expect(await qty(a,ship)).toBe(7);
  await world.api('POST','/api/player/arsenal/recall',{token:aToken,body:{templateId:ship,quantity:2}});
 });
 it('محاصرهٔ منقضی همین جفت حتی پشت ۲۶ محاصرهٔ قدیمی فوراً آزاد می‌شود',async()=>{
  const prior=id;
  await run(world.db,`UPDATE naval_blockades SET starts_at=unixepoch()-3601,ends_at=unixepoch()-1 WHERE id=?`,prior);
  await run(world.db,`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<26)
    INSERT INTO users(telegram_user_id) SELECT 7600000+n FROM seq`);
  await run(world.db,`INSERT INTO nations(owner_user_id,name,flag,leader_name,income_anchor_at)
    SELECT id,'sea-queue-'||telegram_user_id,'🏳️','test',unixepoch() FROM users WHERE telegram_user_id BETWEEN 7600001 AND 7600026`);
  await run(world.db,`INSERT INTO naval_blockades(id,attacker_nation_id,target_nation_id,attacker_user_id,target_user_id,attacker_name,attacker_flag,target_name,target_flag,status,request_token,starts_at,ends_at,attack_power)
    SELECT 'sea-backlog-'||n.id,?,n.id,(SELECT owner_user_id FROM nations WHERE id=?),n.owner_user_id,'A','🏳️',n.name,n.flag,'active','backlog-'||n.id,unixepoch()-5000,unixepoch()-100,1
    FROM nations n WHERE n.name LIKE 'sea-queue-%'`,a,a);
  await start(5);
  expect((await first<any>(world.db,`SELECT status FROM naval_blockades WHERE id=?`,prior))!.status).toBe('expired');
  expect((await state())!.status).toBe('active');expect(await active(a,ship)).toBe(5);
  expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM naval_blockades WHERE id LIKE 'sea-backlog-%' AND status='active'`))!.n)).toBe(26);
 });
 it('حذف کشورِ هدف با پایگاه، کمک متحد، پک و پیش‌نمایش پرداخت، رزرو دیگران را آزاد و کلیدها را سالم نگه می‌دارد',async()=>{
  await botCallback(world,B,`blk:helpick:${id}:${c}`);
  const aid=(await first<any>(world.db,`SELECT id FROM naval_blockade_aid_requests WHERE blockade_id=? AND ally_nation_id=?`,id,c))!;
  await botCallback(world,C,`blk:ai:${aid.id}:${ship}`);await botCallback(world,C,'blk:q:5');await botCallback(world,C,lastInlineCallback(world,'blk:confai:',C));
  expect(await active(c,ship)).toBe(5);const alliedQty=await qty(c,ship),attackerQty=await qty(a,ship);
  await botCallback(world,A,`base:ask:${b}`);await botCallback(world,A,lastInlineCallback(world,'base:send:',A));
  const base=(await first<any>(world.db,`SELECT id FROM military_bases WHERE guest_nation_id=? AND host_nation_id=? AND status='pending'`,a,b))!;
  await botCallback(world,B,`base:accept:${base.id}`);
  await run(world.db,`INSERT INTO wars(attacker_nation_id,defender_nation_id,status,land_route_base_id) VALUES (?,?,'ended',?)`,a,c,base.id);
  const war=(await first<any>(world.db,`SELECT id FROM wars WHERE land_route_base_id=?`,base.id))!;
  await botCallback(world,ADMIN,`adm:packs:target:gold:${b}`);await botCallback(world,ADMIN,lastInlineCallback(world,'adm:packs:yes:',ADMIN));
  expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM admin_pack_deliveries WHERE nation_id=?`,b))!.n)).toBe(1);
  await botCallback(world,ADMIN,'adm:finance:all');await botText(world,ADMIN,'1234');const yes=lastInlineCallback(world,'adm:finance:yes:',ADMIN);
  const ca=Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury);
  const adminUser=Number((await first<any>(world.db,`SELECT id FROM users WHERE telegram_user_id=?`,ADMIN))!.id);
  await deleteNation(new Db(world.db),{userId:adminUser,telegramId:ADMIN},b);
  expect(await first(world.db,`SELECT id FROM nations WHERE id=?`,b)).toBeNull();
  expect(await first(world.db,`SELECT id FROM naval_blockades WHERE id=?`,id)).toBeNull();
  expect(await active(a,ship)).toBe(0);expect(await active(c,ship)).toBe(0);
  expect(await qty(a,ship)).toBe(attackerQty);expect(await qty(c,ship)).toBe(alliedQty);
  expect(await first(world.db,`SELECT id FROM military_bases WHERE id=?`,base.id)).toBeNull();
  expect((await first<any>(world.db,`SELECT land_route_base_id FROM wars WHERE id=?`,war.id))!.land_route_base_id).toBeNull();
  expect(await first(world.db,`SELECT id FROM admin_pack_deliveries WHERE nation_id=?`,b)).toBeNull();
  await botCallback(world,ADMIN,yes);expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,a))!.treasury)).toBe(ca);
  expect((await world.db.prepare('PRAGMA foreign_key_check').all()).results).toEqual([]);
 });

});
