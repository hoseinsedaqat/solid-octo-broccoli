import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, type World } from '../helpers/harness';

const ADMIN=999921, OTHER_ADMIN=999922, PLAYER=999923;
let world:World,nation=0,user=0,template=0;
beforeAll(async()=>{
  world=await createWorld({adminIds:`${ADMIN},${OTHER_ADMIN}`,env:{TELEGRAM_CHANNEL_ID:'@NoticeTest'}});
  nation=await onboardViaBot(world,PLAYER); user=Number((await first<any>(world.db,`SELECT owner_user_id FROM nations WHERE id=?`,nation))!.owner_user_id);
  template=Number((await first<any>(world.db,`SELECT id FROM equipment_templates LIMIT 1`))!.id);
  await botText(world,ADMIN,'/start admin');await botText(world,OTHER_ADMIN,'/start admin');
  await run(world.db,`INSERT INTO construction_notices(event_id,nation_id,user_id,telegram_id,title,body,attempt_key,completed_at,created_at,status,next_attempt_at)
    VALUES('build:fixture',?,?,?,'ساخت','تمام شد','attempt',unixepoch(),unixepoch(),'unknown',0)`,nation,user,PLAYER);
  await run(world.db,`INSERT INTO military_message_outbox(id,chat_id,text,status,next_attempt_at,created_at)
    VALUES('military:fixture',?,'هشدار آزمایشی شناسه military:fixture','unknown',0,unixepoch())`,String(PLAYER));
  await run(world.db,`INSERT INTO military_exercises(id,nation_id,kind,template_id,template_name,quantity,fuel_used,nation_name,nation_flag,starts_at,ends_at,request_token,delivery_status,delivery_next_at)
    VALUES('exercise:fixture',?,'land',?,'test',1,1,'test','🏳️',unixepoch()-30000,unixepoch()-1200,'noticeexercisetoken','unknown',0)`,nation,template);
  await run(world.db,`INSERT INTO media_projects(id,nation_id,project_key,category,name_fa,emoji,cost,daily_income,unique_limit,status,started_at,completes_at,delivery_telegram_id,delivery_status,delivery_next_at)
    VALUES('media:fixture',?,'test','game','تست','🎮',1,1,0,'active',unixepoch()-20,unixepoch()-10,?,'unknown',0)`,nation,PLAYER);
},240_000);
afterAll(async()=>{await world.dispose();});

describe('بررسی امن اعلان‌های نامشخص',()=>{
  async function open(kind:string,table:string,idField:string,id:string) {
    const row=(await first<any>(world.db,`SELECT rowid AS seq FROM ${table} WHERE ${idField}=?`,id))!;
    await botCallback(world,ADMIN,`adm:notices:check:${kind}:${row.seq}`);
    const yes=lastInlineCallback(world,`adm:notices:resolve:${kind}:${row.seq}:p:`,ADMIN);
    const no=lastInlineCallback(world,`adm:notices:resolve:${kind}:${row.seq}:a:`,ADMIN);
    expect(Buffer.byteLength(yes)).toBeLessThanOrEqual(64);expect(Buffer.byteLength(no)).toBeLessThanOrEqual(64);
    return {row,yes,no};
  }
  it('هر چهار صف قابل مشاهده‌اند و فقط مدیر اصلی در گفت‌وگوی خصوصی می‌تواند تصمیم بگیرد',async()=>{
    await botCallback(world,ADMIN,'adm:notices');
    expect(world.sent.some(m=>String(m.payload.text).includes('build:fixture')&&String(m.payload.text).includes('military:fixture'))).toBe(true);
    for(const [kind,table,key,id] of [['c','construction_notices','event_id','build:fixture'],['e','military_exercises','id','exercise:fixture'],['p','media_projects','id','media:fixture']]){
      const {yes}=await open(kind!,table!,key!,id!);
      await botCallback(world,OTHER_ADMIN,yes);await botCallback(world,ADMIN,yes,-100_321);
      const column=kind==='c'?'status':'delivery_status';
      expect((await first<any>(world.db,`SELECT ${column} AS status FROM ${table} WHERE ${key}=?`,id))!.status).toBe('unknown');
      await botCallback(world,ADMIN,yes);
      expect((await first<any>(world.db,`SELECT ${column} AS status FROM ${table} WHERE ${key}=?`,id))!.status).toBe('delivered');
    }
    expect(await all(world.db,`SELECT id FROM audit_logs WHERE action='notice.manual_review'`)).toHaveLength(3);
  });
  it('خطای ثبت بررسی برگشت می‌خورد و تلاش هم‌زمان برای پیام غایب فقط یک بار آن را ارسال می‌کند',async()=>{
    const {no}=await open('m','military_message_outbox','id','military:fixture');
    await run(world.db,`CREATE TRIGGER fail_notice_review BEFORE INSERT ON audit_logs WHEN NEW.action='notice.manual_review' BEGIN SELECT RAISE(ABORT,'review fault'); END`);
    world.sent.length=0;await botCallback(world,ADMIN,no);
    expect((await first<any>(world.db,`SELECT status FROM military_message_outbox WHERE id='military:fixture'`))!.status).toBe('unknown');
    expect(world.sent.filter(m=>String(m.payload.text).includes('هشدار آزمایشی شناسه military:fixture'))).toHaveLength(0);
    await run(world.db,`DROP TRIGGER fail_notice_review`);
    await Promise.all([botCallback(world,ADMIN,no),botCallback(world,ADMIN,no)]);
    expect((await first<any>(world.db,`SELECT status FROM military_message_outbox WHERE id='military:fixture'`))!.status).toBe('delivered');
    expect(world.sent.filter(m=>m.method==='sendMessage'&&String(m.payload.text).includes('هشدار آزمایشی شناسه military:fixture'))).toHaveLength(1);
    expect(await all(world.db,`SELECT id FROM audit_logs WHERE action='notice.manual_review' AND json_extract(after_json,'$.eventId')='military:fixture'`)).toHaveLength(1);
  });
  it('دکمهٔ قدیمی نمی‌تواند پیام جدیدی را که همان rowid گرفته تعیین تکلیف کند',async()=>{
    await run(world.db,`INSERT INTO military_message_outbox(rowid,id,chat_id,text,status,next_attempt_at,created_at) VALUES(777,'old-event',?,'قدیمی','unknown',0,unixepoch())`,String(PLAYER));
    const {yes}=await open('m','military_message_outbox','id','old-event');
    await run(world.db,`DELETE FROM military_message_outbox WHERE rowid=777`);
    await run(world.db,`INSERT INTO military_message_outbox(rowid,id,chat_id,text,status,next_attempt_at,created_at) VALUES(777,'new-event',?,'جدید','unknown',0,unixepoch())`,String(PLAYER));
    await botCallback(world,ADMIN,yes);
    expect((await first<any>(world.db,`SELECT status FROM military_message_outbox WHERE id='new-event'`))!.status).toBe('unknown');
  });
});
