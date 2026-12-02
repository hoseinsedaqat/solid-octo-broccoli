import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';

let world: World;
let nation = 0;
let adminToken = '';
const ADMIN = 994_001;
const PLAYER = 994_002;
const OTHER = 994_003;
const channel = () => world.sent.filter((m) => m.method === 'sendMessage' && m.payload.chat_id === '@CarsTest' && String(m.payload.text).includes('بازار خودرو'));
const balance = async () => Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nation))!.treasury);
const stock = async (key = 'peugeot') => Number((await first<{ quantity: number }>(world.db, `SELECT i.quantity FROM nation_inventory i JOIN equipment_templates t ON t.id = i.template_id JOIN car_models m ON m.template_code = t.code WHERE i.nation_id = ? AND m.model_key = ?`, nation, key))?.quantity ?? 0);
const texts = () => world.sent.filter((m) => m.method === 'editMessageText' || m.method === 'sendMessage').map((m) => String(m.payload.text));

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN), env: { TELEGRAM_CHANNEL_ID: '@CarsTest' } });
  nation = await onboardViaBot(world, PLAYER);
  await onboardViaBot(world, OTHER);
  await botText(world, ADMIN, '/start admin');
  adminToken = (await world.login(ADMIN)).token;
  await run(world.db, `UPDATE nations SET treasury = 20000000 WHERE id = ?`, nation);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('صنعت خودرو، بازار و تولید پایدار', () => {
  it('مدل‌ها مستقل از شناسه seed در زرادخانه زمینی‌اند و منو به آن‌ها راه دارد', async () => {
    const templates = await all<any>(world.db, `SELECT m.*, t.id, t.is_for_sale, c.key AS category FROM car_models m JOIN equipment_templates t ON t.code = m.template_code JOIN equipment_categories c ON c.id = t.category_id ORDER BY m.model_key`);
    expect(templates).toHaveLength(4);
    expect(templates.map((t) => Number(t.initial_cost)).sort((a, b) => a - b)).toEqual([700000, 1000000, 2000000, 3000000]);
    expect(templates.every((t) => t.category === 'apc' && Number(t.is_for_sale) === 0)).toBe(true);
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'mgr:economy');
    expect(lastInlineCallback(world, 'car:home', PLAYER)).toBe('car:home');
    await botCallback(world, PLAYER, 'car:home');
    expect(texts().some((s) => s.includes('مدیریت خطوط تولید صنعتی') && s.includes('پژو'))).toBe(true);
  });

  it('ارتقا فقط یک‌بار از خزانه کم می‌کند؛ تولید پس از ۲۴ ساعت و در رقابت فقط یک‌بار', async () => {
    const before = await balance();
    await botCallback(world, PLAYER, 'car:upgrade:peugeot');
    const button = lastInlineCallback(world, 'car:updo:', PLAYER);
    await Promise.all([botCallback(world, PLAYER, button), botCallback(world, PLAYER, button)]);
    expect(await balance()).toBe(before - 1_000_000);
    expect(Number((await first<any>(world.db, `SELECT level FROM nation_car_lines WHERE nation_id = ? AND model_key = 'peugeot'`, nation))!.level)).toBe(1);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE reference_type = 'car_line_upgrade' AND nation_id = ?`, nation))!.c)).toBe(1);
    expect(await stock()).toBe(0);
    await run(world.db, `UPDATE nation_car_lines SET anchor_at = strftime('%s','now') - 86401 WHERE nation_id = ? AND model_key = 'peugeot'`, nation);
    const runs = await Promise.all([runCron(world, adminToken, ['car_production']), runCron(world, adminToken, ['car_production'])]);
    expect(runs.every((r) => r.jobs[0].ok)).toBe(true);
    expect(await stock()).toBe(10);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM car_production_runs WHERE nation_id = ? AND model_key = 'peugeot'`, nation))!.c)).toBe(1);
    await runCron(world, adminToken, ['car_production']);
    expect(await stock()).toBe(10);
  });

  it('دوره معوق با سطح قبلی تسویه می‌شود و ارتقا به سطح بعد فقط از خزانه واقعی کسر می‌کند', async () => {
    await run(world.db, `UPDATE nation_car_lines SET anchor_at = strftime('%s','now') - 172801 WHERE nation_id = ? AND model_key = 'peugeot'`, nation);
    const before = await balance();
    await botCallback(world, PLAYER, 'car:upgrade:peugeot');
    expect(await stock()).toBe(20);
    await botCallback(world, PLAYER, lastInlineCallback(world, 'car:updo:', PLAYER));
    expect(await balance()).toBe(before - 2_000_000);
    expect(Number((await first<any>(world.db, `SELECT level FROM nation_car_lines WHERE nation_id = ? AND model_key = 'peugeot'`, nation))!.level)).toBe(2);
    await run(world.db, `UPDATE nation_car_lines SET anchor_at = strftime('%s','now') - 259201 WHERE nation_id = ? AND model_key = 'peugeot'`, nation);
    await runCron(world, adminToken, ['car_production']);
    expect(await stock()).toBe(40);
  });

  it('شکست ثبت تولید، هیچ موجودی یا پیشرفت چرخه‌ای باقی نمی‌گذارد', async () => {
    await run(world.db, `CREATE TRIGGER test_car_prod_abort BEFORE INSERT ON car_production_runs BEGIN SELECT RAISE(ABORT, 'failure'); END`);
    await run(world.db, `UPDATE nation_car_lines SET anchor_at = strftime('%s','now') - 345601 WHERE nation_id = ? AND model_key = 'peugeot'`, nation);
    const before = await first<any>(world.db, `SELECT last_cycle FROM nation_car_lines WHERE nation_id = ? AND model_key = 'peugeot'`, nation);
    const result = await runCron(world, adminToken, ['car_production']);
    expect(result.jobs[0].ok).toBe(false);
    expect(await stock()).toBe(40);
    expect(Number((await first<any>(world.db, `SELECT last_cycle FROM nation_car_lines WHERE nation_id = ? AND model_key = 'peugeot'`, nation))!.last_cycle)).toBe(Number(before!.last_cycle));
    await run(world.db, `DROP TRIGGER test_car_prod_abort`);
    await runCron(world, adminToken, ['car_production']);
    expect(await stock()).toBe(60);
  });

  it('قیمت لحظه تأیید اعمال می‌شود و معامله، گزارش، دفتر و موجودی تکرار نمی‌شوند', async () => {
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'car:qty:sell:peugeot:10');
    const token = lastInlineCallback(world, 'car:do:', PLAYER);
    const before = await balance();
    await run(world.db, `UPDATE car_models SET sell_price = 2701 WHERE model_key = 'peugeot'`);
    await Promise.all([botCallback(world, PLAYER, token), botCallback(world, PLAYER, token)]);
    expect(await stock()).toBe(50);
    expect(await balance()).toBe(before + 27010);
    const trades = await all<any>(world.db, `SELECT * FROM car_trades WHERE nation_id = ?`, nation);
    expect(trades).toHaveLength(1);
    expect(Number(trades[0].unit_price)).toBe(2701);
    expect(trades[0].status).toBe('delivered');
    expect(channel()).toHaveLength(1);
    expect(String(channel()[0]!.payload.text)).toContain(trades[0].trade_id);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE reference_type = 'car_sell' AND nation_id = ?`, nation))!.c)).toBe(1);
    await runCron(world, adminToken, ['car_announcements']);
    expect(channel()).toHaveLength(1);
  });

  it('خرید با حاشیه ۱۰ درصدی و موجودی درست ثبت می‌شود و دکمه متعلق به کاربر دیگر پذیرفته نیست', async () => {
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'car:qty:buy:peugeot:5');
    const token = lastInlineCallback(world, 'car:do:', PLAYER);
    const before = await balance();
    await botCallback(world, OTHER, token);
    expect(await stock()).toBe(50);
    await botCallback(world, PLAYER, token);
    expect(await stock()).toBe(55);
    expect(await balance()).toBe(before - 5 * 2972);
    const trade = (await first<any>(world.db, `SELECT * FROM car_trades WHERE nation_id = ? AND side = 'buy'`, nation))!;
    expect(Number(trade.unit_price)).toBe(2972);
    expect(trade.status).toBe('delivered');
  });

  it('خطای دفترکل کل معامله را برمی‌گرداند و هیچ گزارشی فرستاده نمی‌شود', async () => {
    await botCallback(world, PLAYER, 'car:qty:sell:peugeot:1');
    const token = lastInlineCallback(world, 'car:do:', PLAYER);
    const before = await balance();
    await run(world.db, `CREATE TRIGGER test_car_trade_abort BEFORE INSERT ON transactions WHEN NEW.reference_type = 'car_sell' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
    world.sent.length = 0;
    await botCallback(world, PLAYER, token);
    expect(await balance()).toBe(before);
    expect(await stock()).toBe(55);
    expect(channel()).toHaveLength(0);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM car_trades WHERE nation_id = ?`, nation))!.c)).toBe(2);
    await run(world.db, `DROP TRIGGER test_car_trade_abort`);
    await botCallback(world, PLAYER, token);
    expect(await stock()).toBe(54);
  });

  it('یک تغییر قیمت در هر چرخه ثبت و خطای ثبت، همه قیمت‌ها را بازمی‌گرداند', async () => {
    const before = await all<any>(world.db, `SELECT model_key, sell_price FROM car_models ORDER BY model_key`);
    await run(world.db, `CREATE TRIGGER test_car_price_abort BEFORE INSERT ON car_price_events WHEN NEW.source = 'auto' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
    const failed = await runCron(world, adminToken, ['car_market']);
    expect(failed.jobs[0].ok).toBe(false);
    expect(await all<any>(world.db, `SELECT model_key, sell_price FROM car_models ORDER BY model_key`)).toEqual(before);
    await run(world.db, `DROP TRIGGER test_car_price_abort`);
    const r = await Promise.all([runCron(world, adminToken, ['car_market']), runCron(world, adminToken, ['car_market'])]);
    expect(r.every((x) => x.jobs[0].ok)).toBe(true);
    expect(r.reduce((n, x) => n + Number(x.jobs[0].processed), 0)).toBe(4);
    const events = await all<any>(world.db, `SELECT * FROM car_price_events WHERE source = 'auto'`);
    expect(events).toHaveLength(1);
    expect(events[0].stored_count).toBe(4);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM car_price_history WHERE event_id = ?`, events[0].event_id))!.c)).toBe(4);
  });

  it('کنترل دستی مخصوص مدیر اصلی، با تأیید تک‌بار و تاریخچه است', async () => {
    const before = Number((await first<any>(world.db, `SELECT sell_price FROM car_models WHERE model_key = 'peugeot'`))!.sell_price);
    await botCallback(world, OTHER, 'adm:carprices:preview:peugeot:5');
    expect(Number((await first<any>(world.db, `SELECT sell_price FROM car_models WHERE model_key = 'peugeot'`))!.sell_price)).toBe(before);
    await botCallback(world, ADMIN, 'adm:carprices:preview:peugeot:5');
    const button = lastInlineCallback(world, 'adm:carprices:yes:', ADMIN);
    await Promise.all([botCallback(world, ADMIN, button), botCallback(world, ADMIN, button)]);
    expect(Number((await first<any>(world.db, `SELECT sell_price FROM car_models WHERE model_key = 'peugeot'`))!.sell_price)).toBe(Math.round(before * 1.05));
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM car_price_events WHERE source = 'admin'`))!.c)).toBe(1);
  });

  it('قطع مبهم گزارش بدون بررسی مدیر تکرار نمی‌شود', async () => {
    world.sent.length = 0;
    world.failNextTelegram('sendMessage', '@CarsTest', 'disconnect');
    await botCallback(world, PLAYER, 'car:qty:sell:peugeot:1');
    await botCallback(world, PLAYER, lastInlineCallback(world, 'car:do:', PLAYER));
    const trade = (await first<any>(world.db, `SELECT * FROM car_trades ORDER BY created_at DESC, rowid DESC LIMIT 1`))!;
    expect(trade.status).toBe('unknown');
    expect(channel()).toHaveLength(1);
    await runCron(world, adminToken, ['car_announcements']);
    expect(channel()).toHaveLength(1);
    await botCallback(world, ADMIN, `adm:carqueue:check:${trade.trade_id}`);
    expect(texts().some((t) => t.includes(trade.trade_id))).toBe(true);
    await botCallback(world, ADMIN, `adm:carqueue:resolve:present:${trade.trade_id}`);
    expect((await first<any>(world.db, `SELECT status FROM car_trades WHERE trade_id = ?`, trade.trade_id))!.status).toBe('delivered');
    await runCron(world, adminToken, ['car_announcements']);
    expect(channel()).toHaveLength(1);
  });
});
