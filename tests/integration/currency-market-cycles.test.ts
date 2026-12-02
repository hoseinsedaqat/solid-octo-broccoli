import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';
import { faDateLong, faTimeShort } from '../../apps/worker/src/core/format';

let world: World;
let nation = 0;
let playerToken = '';
let adminToken = '';
const ADMIN = 993_001;
const PLAYER = 993_002;
const channel = () => world.sent.filter((m) => m.method === 'sendMessage' && m.payload.chat_id === '@TestFX' && String(m.payload.text).includes('خبر فوری بازار ارز'));
const rates = () => all<{ currency_key: string; buy_rate: number; sell_rate: number }>(world.db, `SELECT currency_key, buy_rate, sell_rate FROM currency_rates ORDER BY currency_key`);
const balance = async () => Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nation))!.treasury);
const owned = async () => Number((await first<{ amount: number }>(world.db, `SELECT amount FROM nation_currencies WHERE nation_id = ? AND currency_key = 'usd'`, nation))?.amount ?? 0);

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN), env: { TELEGRAM_CHANNEL_ID: '@TestFX' } });
  nation = await onboardViaBot(world, PLAYER);
  playerToken = (await world.login(PLAYER)).token;
  await botText(world, ADMIN, '/start admin');
  adminToken = (await world.login(ADMIN)).token;
  await run(world.db, `UPDATE nations SET treasury = 500000000 WHERE id = ?`, nation);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('بازار ارز: چرخه و خبر پایدار', () => {
  it('شکست ثبت چرخه همه نرخ‌ها و تاریخچه را برمی‌گرداند و گزارشی منتشر نمی‌کند', async () => {
    const before = await rates();
    await run(world.db, `CREATE TRIGGER test_fx_cycle_fail BEFORE INSERT ON currency_market_events WHEN NEW.source = 'auto' BEGIN SELECT RAISE(ABORT, 'simulated event failure'); END`);
    world.sent.length = 0;
    const r = await runCron(world, adminToken, ['currency_market']);
    expect(r.jobs[0].ok).toBe(false);
    expect(await rates()).toEqual(before);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM currency_history WHERE source = 'auto'`))!.c)).toBe(0);
    expect(channel()).toHaveLength(0);
    await run(world.db, `DROP TRIGGER test_fx_cycle_fail`);
  });

  it('هر ۱۶ نرخ در یک تراکنش تغییر می‌کنند و اجرای هم‌زمان یک خبر و یک چرخه دارد', async () => {
    const before = await rates();
    expect(before).toHaveLength(16);
    world.sent.length = 0;
    const runs = await Promise.all([runCron(world, adminToken, ['currency_market']), runCron(world, adminToken, ['currency_market'])]);
    expect(runs.every((r) => r.jobs[0].ok)).toBe(true);
    expect(runs.reduce((s, r) => s + Number(r.jobs[0].processed), 0)).toBe(16);
    const after = await rates();
    for (let i = 0; i < before.length; i++) {
      const a = before[i]!; const b = after[i]!;
      expect(b.currency_key).toBe(a.currency_key);
      const change = Math.abs(Number(b.buy_rate) / Number(a.buy_rate) - 1);
      expect(change).toBeGreaterThanOrEqual(0.01);
      expect(change).toBeLessThanOrEqual(0.05);
      expect(Number(b.sell_rate) / Number(b.buy_rate)).toBeCloseTo(Number(a.sell_rate) / Number(a.buy_rate), 5);
      expect(Number(b.sell_rate)).toBeGreaterThan(0);
      expect(Number(b.buy_rate)).toBeGreaterThan(Number(b.sell_rate));
    }
    const events = await all<any>(world.db, `SELECT * FROM currency_market_events WHERE source = 'auto'`);
    expect(events).toHaveLength(1);
    expect(events[0].stored_count).toBe(16);
    expect(events[0].status).toBe('delivered');
    const history = await all<any>(world.db, `SELECT * FROM currency_history WHERE event_id = ?`, events[0].event_id);
    expect(history).toHaveLength(16);
    expect(channel()).toHaveLength(1);
    const post = String(channel()[0]!.payload.text);
    expect(post).toContain(events[0].event_id);
    expect(post).toContain('USD');
    expect(post).toContain('ZAR');
    expect(post).toContain('فروش:');
    expect(post).toContain('ایران');
    expect(post.length).toBeLessThan(4000);
    await runCron(world, adminToken, ['currency_market', 'currency_announcements']);
    expect(channel()).toHaveLength(1);
  });

  it('تنظیم دستی هم نرخ، تاریخچه و یک گزارش گروهی معتبر تولید می‌کند', async () => {
    const before = await rates();
    world.sent.length = 0;
    await botCallback(world, ADMIN, 'adm:fx:bumpall:5');
    const after = await rates();
    expect(Number(after[0]!.buy_rate)).toBeCloseTo(Number(before[0]!.buy_rate) * 1.05, 3);
    const e = (await first<any>(world.db, `SELECT * FROM currency_market_events WHERE source = 'admin' ORDER BY rowid DESC LIMIT 1`))!;
    expect(e.stored_count).toBe(16);
    expect(e.status).toBe('delivered');
    expect(channel()).toHaveLength(1);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM currency_history WHERE event_id = ?`, e.event_id))!.c)).toBe(16);
  });

  it('رد صریح تلگرام قابل تلاش مجدد است؛ قطع مبهم بدون بررسی مدیر تکرار نمی‌شود', async () => {
    world.sent.length = 0;
    world.failNextTelegram('sendMessage', '@TestFX', 'rejected');
    await botCallback(world, ADMIN, 'adm:fx:bump:usd:1');
    const rejected = (await first<any>(world.db, `SELECT * FROM currency_market_events WHERE source = 'admin' ORDER BY rowid DESC LIMIT 1`))!;
    expect(rejected.status).toBe('pending');
    expect(channel()).toHaveLength(1);
    await run(world.db, `UPDATE currency_market_events SET next_attempt_at = 0 WHERE event_id = ?`, rejected.event_id);
    await Promise.all([runCron(world, adminToken, ['currency_announcements']), runCron(world, adminToken, ['currency_announcements'])]);
    expect(channel()).toHaveLength(2);
    expect(channel().filter((c) => !c.failure)).toHaveLength(1);
    expect((await first<any>(world.db, `SELECT status FROM currency_market_events WHERE event_id = ?`, rejected.event_id))!.status).toBe('delivered');

    world.sent.length = 0;
    world.failNextTelegram('sendMessage', '@TestFX', 'disconnect');
    await botCallback(world, ADMIN, 'adm:fx:bump:eur:1');
    const unknown = (await first<any>(world.db, `SELECT * FROM currency_market_events WHERE source = 'admin' ORDER BY rowid DESC LIMIT 1`))!;
    expect(unknown.status).toBe('unknown');
    expect(channel()).toHaveLength(1);
    await runCron(world, adminToken, ['currency_announcements']);
    expect(channel()).toHaveLength(1);
    await botCallback(world, PLAYER, `adm:fxqueue:resolve:absent:${unknown.event_id}`);
    expect((await first<any>(world.db, `SELECT status FROM currency_market_events WHERE event_id = ?`, unknown.event_id))!.status).toBe('unknown');
    await botCallback(world, ADMIN, 'adm:fxqueue');
    expect(world.sent.some((m) => JSON.stringify(m.payload.reply_markup ?? {}).includes(`adm:fxqueue:check:${unknown.event_id}`))).toBe(true);
    await botCallback(world, ADMIN, `adm:fxqueue:check:${unknown.event_id}`);
    await Promise.all([botCallback(world, ADMIN, `adm:fxqueue:resolve:absent:${unknown.event_id}`), botCallback(world, ADMIN, `adm:fxqueue:resolve:absent:${unknown.event_id}`)]);
    expect((await first<any>(world.db, `SELECT status FROM currency_market_events WHERE event_id = ?`, unknown.event_id))!.status).toBe('delivered');
    expect(channel()).toHaveLength(2);
    expect(channel().filter((c) => !c.failure)).toHaveLength(1);
  });
});

describe('معامله امن ارز و تأیید منحصربه‌فرد', () => {
  it('خرید با نرخ لحظه تأیید، فقط یک بار و بدون مصرف پیش‌نمایش جدید انجام می‌شود', async () => {
    await botCallback(world, PLAYER, 'fx:qty:buy:usd');
    await botText(world, PLAYER, '2');
    const old = lastInlineCallback(world, 'fxc:yes:', PLAYER);
    await botCallback(world, PLAYER, 'fx:qty:buy:usd');
    await botText(world, PLAYER, '3');
    const current = lastInlineCallback(world, 'fxc:yes:', PLAYER);
    expect(current).not.toBe(old);
    const before = await balance();
    const holdings = await owned();
    await botCallback(world, PLAYER, old);
    expect(await balance()).toBe(before);
    await botCallback(world, ADMIN, 'adm:fx:bump:usd:5');
    const rate = Number((await first<any>(world.db, `SELECT buy_rate FROM currency_rates WHERE currency_key='usd'`))!.buy_rate);
    await Promise.all([botCallback(world, PLAYER, current), botCallback(world, PLAYER, current)]);
    expect(await balance()).toBe(before - Math.round(3 * rate));
    expect(await owned()).toBe(holdings + 3);
    const tx = (await first<any>(world.db, `SELECT meta FROM transactions WHERE nation_id = ? AND reference_type='currency_buy' ORDER BY id DESC LIMIT 1`, nation))!;
    expect(JSON.parse(tx.meta).rate).toBe(rate);
    await botCallback(world, PLAYER, current);
    expect(await balance()).toBe(before - Math.round(3 * rate));
  });

  it('فروش هم‌زمان بیش از موجودی را ممکن نمی‌کند', async () => {
    await run(world.db, `UPDATE nation_currencies SET amount = 10 WHERE nation_id = ? AND currency_key = 'usd'`, nation);
    const before = await balance();
    const rate = Number((await first<any>(world.db, `SELECT sell_rate FROM currency_rates WHERE currency_key='usd'`))!.sell_rate);
    const [a, b] = await Promise.all([
      world.api('POST', '/api/player/currency/sell', { token: playerToken, body: { currencyKey: 'usd', quantity: 7 } }),
      world.api('POST', '/api/player/currency/sell', { token: playerToken, body: { currencyKey: 'usd', quantity: 7 } }),
    ]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    expect(await owned()).toBe(3);
    expect(await balance()).toBe(before + Math.round(7 * rate));
  });

  it('خطای پایگاه داده هیچ بخشی از خرید را ثبت نمی‌کند و دکمه تأیید باقی می‌ماند', async () => {
    await botCallback(world, PLAYER, 'fx:qty:buy:usd');
    await botText(world, PLAYER, '2');
    const confirm = lastInlineCallback(world, 'fxc:yes:', PLAYER);
    const before = await balance(); const holdings = await owned();
    await run(world.db, `CREATE TRIGGER test_fx_trade_fail BEFORE INSERT ON audit_logs WHEN NEW.action = 'currency.buy' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END`);
    await botCallback(world, PLAYER, confirm);
    expect(await balance()).toBe(before);
    expect(await owned()).toBe(holdings);
    await run(world.db, `DROP TRIGGER test_fx_trade_fail`);
    await botCallback(world, PLAYER, confirm);
    expect(await owned()).toBe(holdings + 2);
    expect(await balance()).toBeLessThan(before);
  });
});

describe('نمایش تاریخ و ساعت ایران', () => {
  it('فرمت بیانیه‌ها بر اساس Asia/Tehran است و به ساعت محلی سرور وابسته نیست', () => {
    const at = Date.UTC(2026, 0, 1, 21, 15) / 1000;
    const date = new Date(at * 1000);
    expect(faDateLong(at)).toBe(date.toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', year: 'numeric', month: 'long', day: 'numeric' }));
    expect(faTimeShort(at)).toBe(date.toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit' }));
  });
});
