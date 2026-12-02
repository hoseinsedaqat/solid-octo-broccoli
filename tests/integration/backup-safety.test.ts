import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BACKUP_TABLES } from '../../apps/worker/src/services/adminService';
import { all, botText, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

const ADMIN=999701, PLAYER=999702;
let world: World, nation=0, token='';
beforeAll(async()=>{
  world=await createWorld({adminIds:String(ADMIN)});
  nation=await onboardViaBot(world,PLAYER);
  await botText(world,ADMIN,'/start admin'); token=(await world.login(ADMIN)).token;
},240_000);
afterAll(async()=>{await world.dispose();});

describe('خروجی تشخیصی و جلوگیری از بازیابی خطرناک',()=>{
  it('تمام جدول‌های پیش‌فرض وجود و rowid دارند و خروجی کامل آن‌ها بی‌خطا است',async()=>{
    const actual = new Set((await all<any>(world.db, `SELECT name FROM sqlite_master WHERE type='table'`)).map((r)=>String(r.name)));
    for (const table of BACKUP_TABLES) {
      expect(actual.has(table),table).toBe(true);
      await world.db.prepare(`SELECT rowid FROM ${table} ORDER BY rowid LIMIT 1`).all();
    }
    const res=await world.api('GET','/api/admin/backup/export',{token});
    expect(res.status,res.text.slice(0,200)).toBe(200);
    expect(res.json.meta.complete).toBe(false);expect(res.json.meta.restorable).toBe(false);
    expect(Object.keys(res.json.data).sort()).toEqual([...BACKUP_TABLES].sort());
    expect(res.json.data.missile_strikes).toBeDefined();expect(res.json.data.nation_damage_sites).toBeDefined();
  });
  it('خروجی محدود بودن و کوتاه شدن جدول را صریح اعلام می‌کند',async()=>{
    await run(world.db,`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5001)
      INSERT INTO trade_log(nation_id,kind,resource_key,partner_key,quantity,unit_price,total) SELECT ?,'export','iron','russia',1,10,10 FROM seq`,nation);
    const res=await world.api('GET','/api/admin/backup/export?tables=trade_log,nation_resources',{token});
    expect(res.status).toBe(200); expect(res.json.meta.complete).toBe(false); expect(res.json.meta.restorable).toBe(false);
    expect(res.json.data.trade_log).toHaveLength(5000);
    expect(res.json.meta.tables.find((r:any)=>r.table==='trade_log')).toEqual({table:'trade_log',rows:5000,truncated:true});
    expect(res.json.meta.tables.find((r:any)=>r.table==='nation_resources').truncated).toBe(false);
    expect(res.json.meta.note).toContain('پشتیبان');
  });
  it('حتی force نمی‌تواند خروجی ناقص را بر روی بازی زنده بنویسد',async()=>{
    const before=(await first<any>(world.db,`SELECT * FROM nations WHERE id=?`,nation))!;
    const res=await world.api('POST','/api/admin/backup/restore',{token,body:{force:true,data:{nations:[{...before,treasury:0}]}}});
    expect(res.status).toBe(409);
    const after=(await first<any>(world.db,`SELECT * FROM nations WHERE id=?`,nation))!;
    expect(after.treasury).toBe(before.treasury); expect(after.owner_user_id).toBe(before.owner_user_id);
    expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM trade_log WHERE nation_id=?`,nation))!.n)).toBe(5001);
  });
});
