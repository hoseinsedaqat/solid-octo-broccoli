import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';

let world: World; let nation = 0; let token = ''; let adminToken = '';
const PLAYER = 996_001; const ADMIN = 996_002;
const get = () => world.api('GET', '/api/player/resources', { token });
const stock = async (key: string) => Number((await first<any>(world.db, `SELECT stock FROM nation_resources WHERE nation_id = ? AND resource_key = ?`, nation, key))?.stock ?? 0);
const reserves = async (key: string) => Number((await first<any>(world.db, `SELECT reserves FROM nation_resources WHERE nation_id = ? AND resource_key = ?`, nation, key))?.reserves ?? 0);
const balance = async () => Number((await first<any>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nation))!.treasury);
const post = (path: string, body: any) => world.api('POST', path, { token, body });

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN) });
  nation = await onboardViaBot(world, PLAYER);
  token = (await world.login(PLAYER)).token;
  await botText(world, ADMIN, '/start admin');
  adminToken = (await world.login(ADMIN)).token;
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('منابع با عملیات اتمیک و زمان‌دار', () => {
  it('کشور جدید ۶ منبع و ۳ محصول واقعی دارد؛ ظرفیت معدن از موجودی فعال می‌آید', async () => {
    const r = await get(); expect(r.status, r.text).toBe(200);
    expect(r.json.resources).toHaveLength(6); expect(r.json.products).toHaveLength(3);
    const oil = r.json.resources.find((x: any) => x.key === 'oil');
    const iron = r.json.resources.find((x: any) => x.key === 'iron');
    const diamond = r.json.resources.find((x: any) => x.key === 'diamond');
    expect([oil.reserves, oil.stock, oil.wells, oil.capacity]).toEqual([500000, 500000, 5, 5000]);
    expect([iron.wells, iron.capacity]).toEqual([3, 4500]);
    expect([diamond.wells, diamond.capacity]).toEqual([0, 0]);
    expect(r.json.products.map((p: any) => p.key).sort()).toEqual(['energy', 'fuel', 'steel']);
  });

  it('استخراج بدون چاه یا معدن فعال ممکن نیست', async () => {
    const r = await post('/api/player/resources/diamond/extract', { amount: 50, requestId: randomUUID() });
    expect(r.status).toBe(409);
    expect(await reserves('diamond')).toBe(1000);
  });

  it('استخراج با هزینه و ذخایر واقعی شروع می‌شود، خروجی تا سررسید به انبار نمی‌رود و تکرار امن است', async () => {
    const requestId = randomUUID(); const beforeCash = await balance();
    const [a, b] = await Promise.all([
      post('/api/player/resources/oil/extract', { amount: 1000, requestId }),
      post('/api/player/resources/oil/extract', { amount: 1000, requestId }),
    ]);
    expect(a.status, a.text).toBe(200); expect(b.status, b.text).toBe(200);
    expect(a.json.operationId).toBe(b.json.operationId);
    expect(Number(a.json.completesInSeconds)).toBeGreaterThan(1790);
    expect(await reserves('oil')).toBe(499000); expect(await stock('oil')).toBe(500000); expect(await balance()).toBe(beforeCash - 500);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM nation_extraction_ops WHERE nation_id = ?`, nation))!.c)).toBe(1);
    const running = await post('/api/player/resources/oil/extract', { amount: 1000, requestId: randomUUID() });
    expect(running.status).toBe(409);
    const mismatch = await post('/api/player/resources/oil/extract', { amount: 500, requestId });
    expect(mismatch.status).toBe(409);
  });

  it('تسویه موازی فقط یک بار انبار را افزایش می‌دهد', async () => {
    await run(world.db, `UPDATE nation_extraction_ops SET completes_at = strftime('%s','now') - 1 WHERE nation_id = ? AND resource_key = 'oil'`, nation);
    const result = await Promise.all([runCron(world, adminToken, ['resources']), runCron(world, adminToken, ['resources']), get()]);
    expect(result[0].jobs[0].ok).toBe(true); expect(result[1].jobs[0].ok).toBe(true); expect(result[2].status).toBe(200);
    expect(await stock('oil')).toBe(501000);
    await runCron(world, adminToken, ['resources']);
    expect(await stock('oil')).toBe(501000);
  });

  it('فروش هم‌زمان بیش از موجودی ممکن نیست و تکرار یک شناسه پول دوم نمی‌سازد', async () => {
    await run(world.db, `UPDATE nation_resources SET stock = 500 WHERE nation_id = ? AND resource_key = 'gold'`, nation);
    const before = await balance();
    const id1 = randomUUID(); const id2 = randomUUID();
    const [a, b] = await Promise.all([
      post('/api/player/resources/gold/sell', { amount: 300, requestId: id1 }),
      post('/api/player/resources/gold/sell', { amount: 300, requestId: id2 }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await stock('gold')).toBe(200); expect(await balance()).toBe(before + 300000);
    const successful = a.status === 200 ? id1 : id2;
    const replay = await post('/api/player/resources/gold/sell', { amount: 300, requestId: successful });
    expect(replay.status).toBe(200); expect(await stock('gold')).toBe(200); expect(await balance()).toBe(before + 300000);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ? AND reference_type = 'resource_sale'`, nation))!.c)).toBe(1);
  });

  it('پالایش مقدار دلخواه با مصرف و هزینه واقعی، خروجی زمان‌دار و تسویه تک‌بار', async () => {
    const id = randomUUID(); const before = await balance(); const raw = await stock('oil');
    const [a, b] = await Promise.all([
      post('/api/player/refinery/start', { recipeKey: 'oil_to_fuel', quantity: 2000, requestId: id }),
      post('/api/player/refinery/start', { recipeKey: 'oil_to_fuel', quantity: 2000, requestId: id }),
    ]);
    expect(a.status, a.text).toBe(200); expect(b.status, b.text).toBe(200);
    expect(a.json.operationId).toBe(b.json.operationId);
    expect([a.json.inputQty, a.json.outputQty, a.json.cost]).toEqual([2000, 1600, 600]);
    expect(await stock('oil')).toBe(raw - 2000); expect(await balance()).toBe(before - 600); expect(await stock('fuel')).toBe(0);
    await run(world.db, `UPDATE nation_refinery_ops SET completes_at = strftime('%s','now') - 1 WHERE action_id = ?`, a.json.operationId);
    await Promise.all([get(), get(), runCron(world, adminToken, ['resources'])]);
    expect(await stock('fuel')).toBe(1600);
    await get(); expect(await stock('fuel')).toBe(1600);
  });

  it('خطای دفترکل کل فروش را برمی‌گرداند و همان درخواست پس از رفع خطا قابل تلاش است', async () => {
    const id = randomUUID(); const before = await balance(); const beforeStock = await stock('gold');
    await run(world.db, `CREATE TRIGGER test_resource_abort BEFORE INSERT ON transactions WHEN NEW.reference_type = 'resource_sale' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
    const fail = await post('/api/player/resources/gold/sell', { amount: 100, requestId: id });
    expect(fail.status).toBe(500); expect(await balance()).toBe(before); expect(await stock('gold')).toBe(beforeStock);
    expect(await first(world.db, `SELECT id FROM resource_actions WHERE request_id = ?`, id)).toBeNull();
    await run(world.db, `DROP TRIGGER test_resource_abort`);
    const retry = await post('/api/player/resources/gold/sell', { amount: 100, requestId: id });
    expect(retry.status, retry.text).toBe(200); expect(await balance()).toBe(before + 100000); expect(await stock('gold')).toBe(beforeStock - 100);
  });

  it('تسویه قرارداد واردات هم در خواندن موازی فقط یک بار موجودی را افزایش می‌دهد', async () => {
    const before = await stock('iron');
    await run(world.db, `INSERT INTO nation_contracts (nation_id, side, contract_type, resource_key, partner_key, quantity, unit_price, total, status, created_at, completes_at)
      VALUES (?, 'import', 'mineral', 'iron', 'russia', 10, 10, 100, 'active', strftime('%s','now') - 10, strftime('%s','now') - 1)`, nation);
    const r = await Promise.all([get(), get()]); expect(r.every((x) => x.status === 200)).toBe(true);
    expect(await stock('iron')).toBe(before + 10);
    const log = await all<any>(world.db, `SELECT * FROM trade_log WHERE nation_id = ? AND kind = 'contract_settle'`, nation);
    expect(log).toHaveLength(1);
  });
  it('دکمه‌های منابع، پیش‌نمایش قدیمی و تأیید تکراری را ایمن مدیریت می‌کنند', async () => {
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'mgr:resources');
    expect(lastInlineCallback(world, 'res:list:extract', PLAYER)).toBe('res:list:extract');
    expect(lastInlineCallback(world, 'res:list:refine', PLAYER)).toBe('res:list:refine');
    expect(lastInlineCallback(world, 'res:warehouse', PLAYER)).toBe('res:warehouse');
    expect(lastInlineCallback(world, 'res:list:sell', PLAYER)).toBe('res:list:sell');
    const before = await balance(); const beforeStock = await stock('iron');
    await botCallback(world, PLAYER, 'res:qty:sell:iron:100');
    const stale = lastInlineCallback(world, 'res:yes:', PLAYER);
    await botCallback(world, PLAYER, 'res:qty:sell:iron:200');
    const current = lastInlineCallback(world, 'res:yes:', PLAYER);
    expect(current).not.toBe(stale);
    await botCallback(world, PLAYER, stale);
    expect(await stock('iron')).toBe(beforeStock);
    await Promise.all([botCallback(world, PLAYER, current), botCallback(world, PLAYER, current)]);
    expect(await stock('iron')).toBe(beforeStock - 200);
    expect(await balance()).toBe(before + 2000);
    await botCallback(world, PLAYER, current);
    expect(await stock('iron')).toBe(beforeStock - 200);
  });
  it('واردات، صادرات و تکرار درخواست حتی در اجرای موازی فقط یک بار ثبت می‌شوند', async () => {
    const beforeCash = await balance(); const beforeOil = await stock('oil');
    const importId = randomUUID();
    const body = { resourceKey: 'oil', quantity: 100, partnerKey: 'russia', requestId: importId };
    const [a,b] = await Promise.all([post('/api/player/trade/import', body), post('/api/player/trade/import', body)]);
    expect([a.status,b.status], `${a.text} / ${b.text}`).toEqual([200,200]);
    expect(a.json.operationId).toBe(b.json.operationId);
    expect(await balance()).toBe(beforeCash - 3000); expect(await stock('oil')).toBe(beforeOil + 100);
    expect((await post('/api/player/trade/import', {...body, quantity: 101})).status).toBe(409);
    expect(await all(world.db, `SELECT id FROM transactions WHERE idempotency_key=?`, `resource:${nation}:${importId}`)).toHaveLength(1);
    const exportId = randomUUID(); const exportBody = {...body, requestId:exportId};
    const [x,y] = await Promise.all([post('/api/player/trade/export', exportBody), post('/api/player/trade/export', exportBody)]);
    expect([x.status,y.status], `${x.text} / ${y.text}`).toEqual([200,200]);
    expect(x.json.operationId).toBe(y.json.operationId);
    expect(await balance()).toBe(beforeCash - 2000); expect(await stock('oil')).toBe(beforeOil);
    expect(await all(world.db, `SELECT id FROM transactions WHERE idempotency_key=?`, `resource:${nation}:${exportId}`)).toHaveLength(1);
  });
  it('واردات هنگام خطا کامل برگشت می‌خورد و دو خرید بیش از خزانه ممکن نیست', async () => {
    const initial = await balance(); const oil = await stock('oil'); const id = randomUUID();
    await run(world.db, `CREATE TRIGGER test_import_abort BEFORE INSERT ON trade_log WHEN NEW.kind='import' BEGIN SELECT RAISE(ABORT,'import fault'); END`);
    expect((await post('/api/player/trade/import', {resourceKey:'oil',quantity:100,partnerKey:'russia',requestId:id})).status).toBe(500);
    expect(await balance()).toBe(initial); expect(await stock('oil')).toBe(oil);
    expect(await first(world.db, `SELECT id FROM resource_actions WHERE request_id=?`,id)).toBeNull();
    await run(world.db, `DROP TRIGGER test_import_abort`);
    await run(world.db, `UPDATE nations SET treasury=5000 WHERE id=?`, nation);
    const [a,b] = await Promise.all([id,randomUUID()].map((requestId)=>post('/api/player/trade/import',{resourceKey:'oil',quantity:100,partnerKey:'russia',requestId})));
    expect([a.status,b.status].sort()).toEqual([200,409]);
    expect(await balance()).toBe(2000); expect(await stock('oil')).toBe(oil+100);
    await run(world.db, `UPDATE nations SET treasury=? WHERE id=?`,initial,nation);
  });

  it('رزرو و لغو قرارداد صادرات هم‌زمان فقط یک بار است و خطا برگشت می‌خورد', async () => {
    const old = await stock('iron'); await run(world.db, `UPDATE nation_resources SET stock=500 WHERE nation_id=? AND resource_key='iron'`, nation);
    const body = {side:'export',contractType:'mineral',resourceKey:'iron',partnerKey:'russia',quantity:300};
    const [a,b] = await Promise.all([post('/api/player/contracts',body),post('/api/player/contracts',body)]);
    expect([a.status,b.status].sort()).toEqual([200,409]); expect(await stock('iron')).toBe(200);
    const id = (a.status===200?a:b).json.contractId;
    await run(world.db, `CREATE TRIGGER test_contract_abort BEFORE INSERT ON trade_log WHEN NEW.kind='contract_cancel' BEGIN SELECT RAISE(ABORT,'cancel fault'); END`);
    expect((await post(`/api/player/contracts/${id}/cancel`,{})).status).toBe(500);
    expect(await stock('iron')).toBe(200); expect((await first<any>(world.db, `SELECT status FROM nation_contracts WHERE id=?`,id))!.status).toBe('active');
    await run(world.db, `DROP TRIGGER test_contract_abort`);
    const cancels = await Promise.all([post(`/api/player/contracts/${id}/cancel`,{}),post(`/api/player/contracts/${id}/cancel`,{})]);
    expect(cancels.map((r)=>r.status).sort()).toEqual([200,409]); expect(await stock('iron')).toBe(500);
    expect(await all(world.db, `SELECT id FROM trade_log WHERE nation_id=? AND kind='contract_cancel'`,nation)).toHaveLength(1);
    await run(world.db, `UPDATE nation_resources SET stock=? WHERE nation_id=? AND resource_key='iron'`,old,nation);
  });
  it('تسویه و لغو هم‌زمان قرارداد واردات نمی‌توانند هم کالا و هم وجه را برگردانند', async () => {
    const beforeCash=await balance(), beforeIron=await stock('iron');
    const body={side:'import',contractType:'mineral',resourceKey:'iron',partnerKey:'russia',quantity:100};
    const created=await post('/api/player/contracts',body); expect(created.status,created.text).toBe(200);
    const id=created.json.contractId; expect(await balance()).toBe(beforeCash-1000);
    await run(world.db, `UPDATE nation_contracts SET completes_at=strftime('%s','now')-1 WHERE id=?`,id);
    await Promise.all([post(`/api/player/contracts/${id}/cancel`,{}),get()]);
    const row=(await first<any>(world.db, `SELECT status FROM nation_contracts WHERE id=?`,id))!;
    if(row.status==='completed') {expect(await balance()).toBe(beforeCash-1000);expect(await stock('iron')).toBe(beforeIron+100);}
    else {expect(row.status).toBe('cancelled');expect(await balance()).toBe(beforeCash);expect(await stock('iron')).toBe(beforeIron);}
    await get(); await post(`/api/player/contracts/${id}/cancel`,{});
    expect(await balance()).toBe(row.status==='completed'?beforeCash-1000:beforeCash);
    expect(await stock('iron')).toBe(row.status==='completed'?beforeIron+100:beforeIron);
  });

  it('انصراف استخراج پیش‌نمایش قدیمی را باطل می‌کند', async () => {
    const before = await reserves('gas');
    await botCallback(world, PLAYER, 'res:qty:extract:gas:1000');
    const yes = lastInlineCallback(world, 'res:yes:', PLAYER);
    const no = lastInlineCallback(world, 'res:no:', PLAYER);
    await botCallback(world, PLAYER, no);
    await botCallback(world, PLAYER, yes);
    expect(await reserves('gas')).toBe(before);
    await botCallback(world, PLAYER, 'res:qty:extract:gas:1000');
    const again = lastInlineCallback(world, 'res:yes:', PLAYER);
    await botCallback(world, PLAYER, again);
    expect(await reserves('gas')).toBe(before - 1000);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM nation_extraction_ops WHERE nation_id = ? AND resource_key = 'gas'`, nation))!.c)).toBe(1);
  });

  it('شناسهٔ ثابت قرارداد، تکرار هم‌زمان با موجودی کافی را فقط یک بار رزرو می‌کند', async () => {
    const beforeCash=await balance(), beforeIron=await stock('iron');
    const requestId=randomUUID();
    const body={side:'export',contractType:'mineral',resourceKey:'iron',partnerKey:'russia',quantity:321,requestId};
    const [a,b]=await Promise.all([post('/api/player/contracts',body),post('/api/player/contracts',body)]);
    expect([a.status,b.status],`${a.text} / ${b.text}`).toEqual([200,200]);
    expect(a.json.contractId).toBe(b.json.contractId);
    expect(await stock('iron')).toBe(beforeIron-321); expect(await balance()).toBe(beforeCash);
    expect(await all(world.db,`SELECT id FROM nation_contracts WHERE nation_id=? AND request_id=?`,nation,requestId)).toHaveLength(1);
    expect((await post('/api/player/contracts',{...body,quantity:322})).status).toBe(409);
    expect((await post(`/api/player/contracts/${a.json.contractId}/cancel`,{})).status).toBe(200);
    const replay=await post('/api/player/contracts',body); expect(replay.status).toBe(200); expect(replay.json.contractId).toBe(a.json.contractId);
    expect(await stock('iron')).toBe(beforeIron);
  });
  it('قرارداد واردات در خطای ثبت کامل برمی‌گردد و تکرار با همان شناسه یک بدهی دارد', async () => {
    const beforeCash=await balance(), beforeOil=await stock('oil'); const requestId=randomUUID();
    const body={side:'import',contractType:'oil',resourceKey:'oil',partnerKey:'russia',quantity:123,requestId};
    await run(world.db,`CREATE TRIGGER abort_contract_create BEFORE INSERT ON trade_log WHEN NEW.kind='contract_create' BEGIN SELECT RAISE(ABORT,'contract fault'); END`);
    expect((await post('/api/player/contracts',body)).status).toBe(500);
    expect(await balance()).toBe(beforeCash); expect(await stock('oil')).toBe(beforeOil);
    expect(await first(world.db,`SELECT id FROM nation_contracts WHERE nation_id=? AND request_id=?`,nation,requestId)).toBeNull();
    await run(world.db,`DROP TRIGGER abort_contract_create`);
    const [a,b]=await Promise.all([post('/api/player/contracts',body),post('/api/player/contracts',body)]);
    expect([a.status,b.status],`${a.text} / ${b.text}`).toEqual([200,200]); expect(a.json.contractId).toBe(b.json.contractId);
    expect(await balance()).toBe(beforeCash-1230); expect(await stock('oil')).toBe(beforeOil);
    expect(await all(world.db,`SELECT id FROM transactions WHERE reference_type='contract' AND reference_id=? AND amount<0`,a.json.contractId)).toHaveLength(1);
  });

});
