import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../../apps/worker/src/core/db';
import { loadNation } from '../../apps/worker/src/db/queries';
import { createCity } from '../../apps/worker/src/services/cityService';
import { construct } from '../../apps/worker/src/services/buildService';
import { botCallback, botText, createWorld, first, onboardViaBot, run, runCron, type World } from '../helpers/harness';
let world: World; let nation = 0; let playerToken = '', adminToken = '';
const PLAYER = 999_211, ADMIN = 999_212;
const qty = async (code: string) => Number((await first<any>(world.db, `SELECT COALESCE(i.quantity,0) AS qty FROM equipment_templates t LEFT JOIN nation_inventory i ON i.template_id=t.id AND i.nation_id=? WHERE t.code=?`, nation, code))?.qty ?? 0);
const notices = () => world.sent.filter((m) => m.method === 'sendMessage' && Number(m.payload.chat_id) === PLAYER && String(m.payload.text).includes('شناسه: build:'));

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN) });
  nation = await onboardViaBot(world, PLAYER);
  playerToken = (await world.login(PLAYER)).token;
  await botText(world, ADMIN, '/start admin'); adminToken = (await world.login(ADMIN)).token;
  await run(world.db, `UPDATE nations SET treasury = 10000000000 WHERE id = ?`, nation);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('ساخت، تسویه اتمیک و درآمد تاریخی', () => {
  it('پروژه ۳۰ دقیقه است و هنگام خطا کاملاً برمی‌گردد، سپس با تسویهٔ هم‌زمان فقط یک پاداش و پیام دارد', async () => {
    const before = await qty('rangers');
    const start = await world.api('POST', '/api/player/buildings', { token: playerToken, body: { buildingKey: 'barracks' } });
    expect(start.status).toBe(200); expect(start.json.durationSeconds).toBe(1800);
    const p = (await first<any>(world.db, `SELECT * FROM nation_build_projects WHERE nation_id=? AND building_key='barracks'`, nation))!;
    expect(Number(p.completes_at)-Number(p.started_at)).toBe(1800);
    await run(world.db, `UPDATE nation_build_projects SET completes_at=strftime('%s','now')-10 WHERE id=?`, p.id);
    await run(world.db, `CREATE TRIGGER construction_abort BEFORE INSERT ON notifications WHEN NEW.kind='build' AND json_valid(NEW.data) AND json_extract(NEW.data,'$.constructionEvent') IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected'); END`);
    world.sent.length = 0;
    const failed = await runCron(world, adminToken, ['build_sweep']); expect(failed.jobs[0].ok).toBe(false);
    expect(await qty('rangers')).toBe(before);
    expect(await first<any>(world.db, `SELECT id FROM nation_build_projects WHERE id=?`, p.id)).toBeTruthy();
    expect(await first<any>(world.db, `SELECT event_id FROM construction_notices WHERE event_id=?`, `build:${p.id}`)).toBeNull();
    await run(world.db, `DROP TRIGGER construction_abort`);
    const runs = await Promise.all([runCron(world, adminToken, ['build_sweep']), runCron(world, adminToken, ['build_sweep'])]);
    expect(runs.every((r) => r.jobs[0].ok)).toBe(true);
    expect(runs.reduce((n,r) => n + Number(r.jobs[0].processed),0)).toBe(1);
    expect(await qty('rangers')).toBe(before + 1000); expect(notices()).toHaveLength(1);
    expect((await first<any>(world.db, `SELECT status FROM construction_notices WHERE event_id=?`, `build:${p.id}`))!.status).toBe('delivered');
    await runCron(world, adminToken, ['build_sweep','construction_notifications']); expect(notices()).toHaveLength(1);
  });
  it('شهر نیز ۳۰ دقیقه است و چند تسویه فقط یک وضعیت، اعلان خصوصی و تاریخ تکمیل واقعی ایجاد می‌کند', async () => {
    await botCallback(world, PLAYER, 'city:start'); await botText(world, PLAYER, 'شهر آزمایش'); await botCallback(world, PLAYER, 'city:yes');
    const city = (await first<any>(world.db, `SELECT * FROM nation_cities WHERE nation_id=?`, nation))!;
    expect(city.status).toBe('building'); expect(Number(city.completes_at)-Number(city.created_at)).toBe(1800);
    const completed = Math.floor(Date.now()/1000)-10; await run(world.db, `UPDATE nation_cities SET completes_at=? WHERE id=?`, completed, city.id);
    world.sent.length = 0;
    const runs = await Promise.all([runCron(world, adminToken, ['city_sweep']), runCron(world, adminToken, ['city_sweep'])]);
    expect(runs.reduce((n,r) => n+Number(r.jobs[0].processed),0)).toBe(1);
    const row = (await first<any>(world.db, `SELECT * FROM nation_cities WHERE id=?`, city.id))!;
    expect(row.status).toBe('active'); expect(Number(row.built_at)).toBe(completed);
    const received = () => world.sent.filter((m) => m.method==='sendMessage' && Number(m.payload.chat_id)===PLAYER && String(m.payload.text).includes(`شناسه: city:${city.id}`));
    expect(received()).toHaveLength(1); await runCron(world,adminToken,['construction_notifications']); expect(received()).toHaveLength(1);
  });
  it('درآمد شهر و سازه فقط برای دوره‌هایی محاسبه می‌شود که در پایانشان تکمیل بوده‌اند', async () => {
    const anchor = Math.floor(Date.now()/1000) - 2*86400 - 30;
    const start = await world.api('POST', '/api/player/buildings', { token: playerToken, body: { buildingKey:'airport' } }); expect(start.status).toBe(200);
    await run(world.db, `UPDATE nation_build_projects SET completes_at=? WHERE nation_id=? AND building_key='airport'`, anchor+86400+60, nation);
    await run(world.db, `UPDATE nation_cities SET status='building', built_at=NULL, completes_at=?, completion_key=NULL WHERE nation_id=?`, anchor+86400+120, nation);
    await run(world.db, `DELETE FROM construction_notices WHERE event_id LIKE 'city:%' AND nation_id=?`, nation);
    await run(world.db, `UPDATE nations SET income_anchor_at=?, last_income_cycle=-1 WHERE id=?`, anchor, nation);
    const result = await runCron(world,adminToken,['income']); expect(result.jobs[0].ok).toBe(true);
    const rows = await world.db.prepare(`SELECT cycle_index,net_amount FROM revenue_cycles WHERE nation_id=? ORDER BY cycle_index`).bind(nation).all<any>();
    expect(rows.results).toHaveLength(2);
    // Same inventory and taxes across these two cycles; only 1M airport + 900K city are new.
    expect(Number(rows.results[1]!.net_amount)-Number(rows.results[0]!.net_amount)).toBe(1_900_000);
  });
  it('پروژه با قالب مفقود حفظ می‌شود و پس از ترمیم فقط یک بار پاداش می‌گیرد', async () => {
    const before=await qty('su57');
    const start=await world.api('POST','/api/player/buildings',{token:playerToken,body:{buildingKey:'airbase'}}); expect(start.status).toBe(200);
    const id=start.json.projectId;
    await run(world.db, `UPDATE nation_build_projects SET completes_at=strftime('%s','now')-1 WHERE id=?`,id);
    await run(world.db, `UPDATE equipment_templates SET code='test_missing_su57' WHERE code='su57'`);
    await runCron(world,adminToken,['build_sweep']);
    expect(await first(world.db,`SELECT id FROM nation_build_projects WHERE id=?`,id)).toBeTruthy();
    expect(await first(world.db,`SELECT event_id FROM construction_notices WHERE event_id=?`,`build:${id}`)).toBeNull();
    await run(world.db, `UPDATE equipment_templates SET code='su57' WHERE code='test_missing_su57'`);
    await Promise.all([runCron(world,adminToken,['build_sweep']),runCron(world,adminToken,['build_sweep'])]);
    expect(await first(world.db,`SELECT id FROM nation_build_projects WHERE id=?`,id)).toBeNull();
    expect(await qty('su57')).toBe(before+3);
  });
  it('دو ساخت شهر با ظرفیت یک به طور هم‌زمان از سقف عبور نمی‌کنند', async () => {
    const other=await onboardViaBot(world,999_213); await run(world.db,`UPDATE nations SET treasury=10000000 WHERE id=?`,other);
    const db=new Db(world.db), snapshot=await loadNation(db,other);
    const results=await Promise.allSettled([createCity(db,snapshot,'شهر یک'),createCity(db,snapshot,'شهر دو')]);
    expect(results.filter((r)=>r.status==='fulfilled')).toHaveLength(1);
    expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM nation_cities WHERE nation_id=?`,other))!.n)).toBe(1);
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,other))!.treasury)).toBe(9000000);
  });
  it('۲۵ پروژهٔ خراب صف شهرهای بعدی را برای همیشه مسدود نمی‌کنند', async () => {
    await run(world.db, `WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<26)
      INSERT INTO users(telegram_user_id) SELECT 7500000+n FROM seq`);
    await run(world.db, `INSERT INTO nations(owner_user_id,name,flag,leader_name,income_anchor_at)
      SELECT id,'queue-test-'||(telegram_user_id-7500000),'🏳️','test',unixepoch() FROM users WHERE telegram_user_id BETWEEN 7500001 AND 7500026 ORDER BY telegram_user_id`);
    await run(world.db, `INSERT INTO nation_settings(nation_id) SELECT id FROM nations WHERE name LIKE 'queue-test-%'`);
    await run(world.db, `INSERT INTO nation_build_projects(id,nation_id,building_key,kind,level,cost,started_at,completes_at)
      SELECT 'queue:'||id,id,CASE WHEN name='queue-test-26' THEN 'shelter' ELSE 'unknown-test-project' END,'build',1,0,0,1
      FROM nations WHERE name LIKE 'queue-test-%'`);
    const target=(await first<any>(world.db,`SELECT id FROM nations WHERE name='queue-test-26'`))!.id;
    expect((await runCron(world,adminToken,['build_sweep'])).jobs[0].ok).toBe(true);
    expect(await first(world.db,`SELECT id FROM nation_build_projects WHERE nation_id=?`,target)).toBeTruthy();
    expect((await runCron(world,adminToken,['build_sweep'])).jobs[0].ok).toBe(true);
    expect(await first(world.db,`SELECT id FROM nation_build_projects WHERE nation_id=?`,target)).toBeNull();
    expect(await first(world.db,`SELECT id FROM nation_build_projects WHERE building_key='unknown-test-project' LIMIT 1`)).toBeTruthy();
  });

  it('دو سازهٔ متفاوت هم‌زمان نمی‌توانند سقف سه پروژه را رد یا دوبار پول خرج کنند', async () => {
    const other=await onboardViaBot(world,999_214); await run(world.db,`UPDATE nations SET treasury=1000000 WHERE id=?`,other);
    await run(world.db,`INSERT INTO nation_build_projects(id,nation_id,building_key,kind,level,cost,started_at,completes_at)
      VALUES ('limit-one',?,'test-one','build',1,0,unixepoch(),unixepoch()+3600),('limit-two',?,'test-two','build',1,0,unixepoch(),unixepoch()+3600)`,other,other);
    const db=new Db(world.db), snapshot=await loadNation(db,other);
    const results=await Promise.allSettled([construct(db,snapshot,'barracks'),construct(db,snapshot,'airbase')]);
    const success=results.filter((r):r is PromiseFulfilledResult<Awaited<ReturnType<typeof construct>>>=>r.status==='fulfilled');
    expect(success).toHaveLength(1);
    expect(Number((await first<any>(world.db,`SELECT COUNT(*) AS n FROM nation_build_projects WHERE nation_id=?`,other))!.n)).toBe(3);
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,other))!.treasury)).toBe(1000000-success[0]!.value.cost);
    const tx=await world.db.prepare(`SELECT balance_before,balance_after,amount FROM transactions WHERE nation_id=? AND reference_type='building'`).bind(other).all<any>();
    expect(tx.results).toHaveLength(1); expect(Number(tx.results[0]!.balance_before)).toBe(1000000);
    expect(Number(tx.results[0]!.balance_after)).toBe(1000000-success[0]!.value.cost);
  });
  it('خطای اعلان داخلی هنگام شروع سازه کل خرید را برمی‌گرداند', async () => {
    const other=await onboardViaBot(world,999_215); await run(world.db,`UPDATE nations SET treasury=1000000 WHERE id=?`,other);
    const db=new Db(world.db), snapshot=await loadNation(db,other);
    await run(world.db,`CREATE TRIGGER abort_build_start BEFORE INSERT ON notifications WHEN NEW.nation_id=${other} AND NEW.title='🏗️ پروژه ساخت آغاز شد' BEGIN SELECT RAISE(ABORT,'start fault'); END`);
    await expect(construct(db,snapshot,'shelter')).rejects.toThrow();
    expect(Number((await first<any>(world.db,`SELECT treasury FROM nations WHERE id=?`,other))!.treasury)).toBe(1000000);
    expect(await first(world.db,`SELECT id FROM nation_build_projects WHERE nation_id=?`,other)).toBeNull();
    expect(await first(world.db,`SELECT id FROM transactions WHERE nation_id=? AND reference_type='building'`,other)).toBeNull();
    await run(world.db,`DROP TRIGGER abort_build_start`);
    expect((await construct(db,snapshot,'shelter')).cost).toBe(15000);
  });

});
