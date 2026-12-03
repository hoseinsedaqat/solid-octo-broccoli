import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { advanceTime, botCallback, botText, lastInlineCallback, CATALOG_SQL, createWorld, execScript, first, onboardViaBot, run, runCron, type World } from '../helpers/harness';

// Exercise the actual Telegram handlers, D1 constraints and channel payloads.
let world: World;
const ADMIN = 991_001;
const PLAYER = 991_101;
const BANKER = 991_102;
const TARGET = 991_103;
const GROUP = 991_104;
let playerNation = 0;
let bankerNation = 0;
let targetNation = 0;
let groupNation = 0;
let playerToken = '';
let bankerToken = '';
let adminToken = '';

const messages = () => world.sent.filter((m) => m.method === 'sendMessage' || m.method === 'editMessageText');
const texts = () => messages().map((m) => String(m.payload.text ?? ''));
const channel = () => world.sent.filter((m) => String(m.payload.chat_id) === '@Worldwar140');
const damage = async (nationId = targetNation) => Number((await first<{ damage_percent: number }>(world.db, `SELECT damage_percent FROM nations WHERE id = ?`, nationId))!.damage_percent);
const treasury = async (nationId: number) => Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury);
const clickApply = () => botCallback(world, ADMIN, lastInlineCallback(world, 'adm:damage:apply:', ADMIN));

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN), env: { MEDIA_BASE_URL: 'https://media.test' } });
  playerNation = await onboardViaBot(world, PLAYER);
  bankerNation = await onboardViaBot(world, BANKER);
  targetNation = await onboardViaBot(world, TARGET);
  await botText(world, GROUP, '/start');
  await botCallback(world, GROUP, 'claim:grp_taliban');
  groupNation = Number((await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, GROUP))!.id);
  await botText(world, ADMIN, '/start admin');
  playerToken = (await world.login(PLAYER)).token;
  bankerToken = (await world.login(BANKER)).token;
  adminToken = (await world.login(ADMIN)).token;
}, 240_000);

afterAll(async () => { await world.dispose(); });

describe('بیانیهٔ ربات: عکس پرچم واقعی و متن کامل', () => {
  it('عکس پرچم ثبت‌شده بالای پیام است و نه ایموجی تکراری؛ تأیید تکراری پست تکراری نمی‌سازد', async () => {
    await run(world.db, `UPDATE nations SET flag = '🇩🇪' WHERE id = ?`, playerNation);
    const nation = (await first<{ name: string }>(world.db, `SELECT name FROM nations WHERE id = ?`, playerNation))!;
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'st:new');
    await botText(world, PLAYER, 'این متن یک بیانیه رسمی برای صلح و همکاری کشورهای جهان است.');
    expect(channel()).toHaveLength(0);
    await botCallback(world, PLAYER, lastInlineCallback(world, 'sp:yes:', PLAYER));
    const posts = channel().filter((s) => s.method === 'sendPhoto');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.payload.photo).toBe('https://media.test/media/flags/de.png');
    expect(posts[0]!.payload.caption).toContain(`بیانیه رسمی کشور ${nation.name}`);
    expect(posts[0]!.payload.caption).toContain('صلح و همکاری');
    expect(posts[0]!.payload.caption).not.toContain('🇩🇪');
    const statement = (await first<{ id: number }>(world.db, `SELECT id FROM statements WHERE nation_id = ? ORDER BY id DESC LIMIT 1`, playerNation))!;
    const count = (await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM announcements WHERE statement_id = ?`, statement.id))!;
    expect(Number(count.c)).toBe(1);
    await botCallback(world, PLAYER, lastInlineCallback(world, 'sp:yes:', PLAYER));
    expect(channel().filter((s) => s.method === 'sendPhoto')).toHaveLength(1);
  });

  it('پرچم نمادی گروهک از نماد خودش می‌آید و بیانیهٔ بلند قطع نمی‌شود', async () => {
    const group = (await first<{ name: string; flag: string }>(world.db, `SELECT name, flag FROM nations WHERE id = ?`, groupNation))!;
    expect(group.flag).toBe('🌙');
    const suffix = 'پایان-بیانیه';
    const longText = `${'صلح & همکاری '.repeat(120).slice(0, 1200 - suffix.length)}${suffix}`;
    expect(longText.length).toBe(1200);
    world.sent.length = 0;
    await botCallback(world, GROUP, 'st:new');
    await botText(world, GROUP, longText);
    await botCallback(world, GROUP, lastInlineCallback(world, 'sp:yes:', GROUP));
    const posts = channel();
    expect(posts[0]!.method).toBe('sendPhoto');
    expect(posts[0]!.payload.photo).toBe('https://media.test/media/flags/custom-1f319.png');
    expect(String(posts[0]!.payload.caption)).toContain(`بیانیه رسمی کشور ${group.name}`);
    expect(posts[1]!.method).toBe('sendMessage');
    expect(String(posts[1]!.payload.text)).toContain(longText);
    expect(String(posts[1]!.payload.text)).toContain('پایان-بیانیه');
    expect(posts[1]!.payload.parse_mode).toBeUndefined();
  });

  it('اگر تلگرام عکس را رد کند متن بیانیه و فید سالم می‌مانند', async () => {
    const text = 'بیانیه رسمی برای بررسی سلامت انتشار هنگام خطای عکس است.';
    world.sent.length = 0;
    world.failNextTelegram('sendPhoto', '@Worldwar140', 'rejected');
    const result = await world.api('POST', '/api/statements', { token: playerToken, body: { text } });
    expect(result.status).toBe(200);
    const posts = channel();
    expect(posts).toHaveLength(2);
    expect(posts[0]!.method).toBe('sendPhoto');
    expect(posts[0]!.failure).toBe('rejected');
    expect(posts[1]!.method).toBe('sendMessage');
    expect(String(posts[1]!.payload.text)).toContain(text);
    expect(String(posts[1]!.payload.text)).not.toContain('🇩🇪');
    const feed = (await first<{ body: string }>(world.db, `SELECT body FROM announcements WHERE statement_id = ?`, result.json.statementId))!;
    expect(feed.body).toContain(text);
  });

  it('اگر ادامهٔ متن بلند رد شود متن کامل در فید حفظ می‌شود و عکس تکرار نمی‌شود', async () => {
    const text = `${'پیام صلح '.repeat(150).slice(0, 1150)}پایان متن`;
    world.sent.length = 0;
    world.failNextTelegram('sendMessage', '@Worldwar140', 'rejected');
    const result = await world.api('POST', '/api/statements', { token: playerToken, body: { text } });
    expect(result.status).toBe(200);
    const posts = channel();
    expect(posts.filter((p) => p.method === 'sendPhoto')).toHaveLength(1);
    expect(posts.filter((p) => p.method === 'sendMessage')).toHaveLength(1);
    expect(posts[1]!.failure).toBe('rejected');
    const feed = (await first<{ body: string }>(world.db, `SELECT body FROM announcements WHERE statement_id = ?`, result.json.statementId))!;
    expect(feed.body).toContain(text);
  });

  it('بیانیهٔ در انتظار بررسی فقط یک بار بعد از تأیید مدیر با پرچم منتشر می‌شود', async () => {
    const setting = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { statementsRequireApproval: true } } });
    expect(setting.status).toBe(200);
    world.sent.length = 0;
    const statement = await world.api('POST', '/api/statements', { token: playerToken, body: { text: 'بیانیه رسمی در انتظار بررسی مدیر برای روابط جهانی.' } });
    expect(statement.status).toBe(200);
    expect(statement.json.status).toBe('pending_review');
    expect(channel()).toHaveLength(0);
    const id = Number(statement.json.statementId);
    const [approved, concurrent] = await Promise.all([
      world.api('POST', `/api/admin/statements/${id}/review`, { token: adminToken, body: { decision: 'approve' } }),
      world.api('POST', `/api/admin/statements/${id}/review`, { token: adminToken, body: { decision: 'approve' } }),
    ]);
    expect(approved.status).toBe(200);
    expect(concurrent.status).toBe(200);
    expect(channel().filter((m) => m.method === 'sendPhoto')).toHaveLength(1);
    expect(channel()[0]!.payload.photo).toBe('https://media.test/media/flags/de.png');
    const entry = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM announcements WHERE statement_id = ? AND is_active = 1`, id);
    expect(Number(entry!.c)).toBe(1);
    await world.api('POST', `/api/admin/statements/${id}/review`, { token: adminToken, body: { decision: 'approve' } });
    expect(channel().filter((m) => m.method === 'sendPhoto')).toHaveLength(1);
    await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { statementsRequireApproval: false } } });
  });
});

describe('وام: اعلان واقعی و بازپرداخت جزئی', () => {
  it('وام ربات یک اعلان در کانال پیش‌فرض می‌فرستد و اعداد از رکورد وام هستند', async () => {
    world.sent.length = 0;
    await botCallback(world, BANKER, 'bank:take:10000');
    const loan = (await first<{ principal: number; repay_amount: number; remaining_amount: number; due_at: number }>(world.db, `SELECT principal, repay_amount, remaining_amount, due_at FROM nation_loans WHERE nation_id = ? AND status = 'active'`, bankerNation))!;
    expect(loan).toBeTruthy();
    const posts = channel().filter((p) => p.method === 'sendMessage' && String(p.payload.text).includes('دریافت وام جدید'));
    expect(posts).toHaveLength(1);
    const body = String(posts[0]!.payload.text);
    const name = (await first<{ name: string }>(world.db, `SELECT name FROM nations WHERE id = ?`, bankerNation))!.name;
    const due = new Date(Number(loan.due_at) * 1000);
    const date = due.toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', year: 'numeric', month: 'long', day: 'numeric' });
    const time = due.toLocaleTimeString('fa-IR', { timeZone: 'Asia/Tehran', hour: '2-digit', minute: '2-digit' });
    expect(body).toContain(`کشور/گروهک: ${name}`);
    expect(body).toContain('نوع وام: وام کوتاه‌مدت');
    expect(body).toContain(`مبلغ دریافتی: ${Number(loan.principal).toLocaleString('en-US')} دلار`);
    expect(body).toContain(`مبلغ بازپرداخت: ${Number(loan.repay_amount).toLocaleString('en-US')} دلار`);
    expect(body).toContain(`مهلت بازپرداخت: ${date}، ساعت ${time} (ایران)`);
    expect(body).toContain('تا زمان تسویه کامل');
    expect(body).toContain('🏦 بانک مرکزی جهان');
    expect(body.match(/━━━━━━━━/g)?.length).toBeGreaterThanOrEqual(2);
    await botCallback(world, BANKER, 'bank:take:10000');
    expect(channel().filter((p) => p.method === 'sendMessage' && String(p.payload.text).includes('دریافت وام جدید'))).toHaveLength(1);
  });

  it('پرداخت جزئی در ربات فقط بعد از تأیید انجام می‌شود و وام جدید تا تسویه بسته است', async () => {
    const before = await treasury(bankerNation);
    await botCallback(world, BANKER, 'bank:partial');
    await botText(world, BANKER, '۳٬۰۰۰');
    expect(await treasury(bankerNation)).toBe(before);
    expect((await world.api('GET', '/api/player/bank', { token: bankerToken })).json.activeLoan.repayAmount).toBe(11000);
    await botCallback(world, BANKER, lastInlineCallback(world, 'bank:partial:confirm:', BANKER));
    expect(await treasury(bankerNation)).toBe(before - 3000);
    let state = await world.api('GET', '/api/player/bank', { token: bankerToken });
    expect(state.json.activeLoan.repayAmount).toBe(8000); // less than the original principal
    expect(state.json.canTakeLoan).toBe(false);
    const row = (await first<{ repay_amount: number; remaining_amount: number }>(world.db, `SELECT repay_amount, remaining_amount FROM nation_loans WHERE nation_id = ? AND status = 'active'`, bankerNation))!;
    expect(Number(row.repay_amount)).toBe(11000);
    expect(Number(row.remaining_amount)).toBe(8000);
    await botCallback(world, BANKER, lastInlineCallback(world, 'bank:partial:confirm:', BANKER));
    expect(await treasury(bankerNation)).toBe(before - 3000);
    expect((await world.api('POST', '/api/player/bank/loan', { token: bankerToken, body: { principal: 5000 } })).status).toBe(409);

    // A past due date and a real cron tick must not debit or settle the loan.
    await run(world.db, `UPDATE nation_loans SET due_at = ? WHERE nation_id = ? AND status = 'active'`, Math.floor(Date.now() / 1000) - 100, bankerNation);
    await runCron(world, adminToken, ['housekeeping']);
    state = await world.api('GET', '/api/player/bank', { token: bankerToken });
    expect(state.json.activeLoan.repayAmount).toBe(8000);
    expect(state.json.canTakeLoan).toBe(false);
    expect(await treasury(bankerNation)).toBe(before - 3000);

    await botCallback(world, BANKER, 'bank:partial');
    await botText(world, BANKER, '8000');
    await botCallback(world, BANKER, lastInlineCallback(world, 'bank:partial:confirm:', BANKER));
    state = await world.api('GET', '/api/player/bank', { token: bankerToken });
    expect(state.json.activeLoan).toBeNull();
    expect(state.json.canTakeLoan).toBe(true);
    expect(await treasury(bankerNation)).toBe(before - 11000);
  });

  it('مسیر API هم برای وام بعدی فقط یک اعلان دارد و مقدار نامعتبر کل بدهی را تسویه نمی‌کند', async () => {
    world.sent.length = 0;
    const loan = await world.api('POST', '/api/player/bank/loan', { token: bankerToken, body: { principal: 5000 } });
    expect(loan.status).toBe(200);
    expect(channel().filter((p) => p.method === 'sendMessage' && String(p.payload.text).includes('دریافت وام جدید'))).toHaveLength(1);
    const invalid = await world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken, body: { amount: '5' } });
    expect(invalid.status).toBeGreaterThanOrEqual(400);
    expect((await world.api('GET', '/api/player/bank', { token: bankerToken })).json.activeLoan.repayAmount).toBe(5500);
    const partial = await world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken, body: { amount: 3000 } });
    expect(partial.status).toBe(200);
    expect(partial.json.remaining).toBe(2500);
  });

  it('دکمهٔ قدیمی پرداخت به وام بعدی دست نمی‌زند', async () => {
    // A 2,500 balance remains from the preceding test.
    await botCallback(world, BANKER, 'bank:partial');
    await botText(world, BANKER, '1000');
    const paid = await world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken });
    expect(paid.status).toBe(200);
    expect((await world.api('POST', '/api/player/bank/loan', { token: bankerToken, body: { principal: 5000 } })).status).toBe(200);
    const before = await treasury(bankerNation);
    await botCallback(world, BANKER, lastInlineCallback(world, 'bank:partial:confirm:', BANKER));
    expect(await treasury(bankerNation)).toBe(before);
    expect((await world.api('GET', '/api/player/bank', { token: bankerToken })).json.activeLoan.repayAmount).toBe(5500);
  });

  it('تسویه‌های کامل و جزئی هم‌زمان هیچ مبلغی را دوبار کسر نمی‌کنند', async () => {
    // Four full-payment races, through the actual authenticated API.
    for (let i = 0; i < 4; i++) {
      const state = await world.api('GET', '/api/player/bank', { token: bankerToken });
      const loanId = Number(state.json.activeLoan.id);
      const before = await treasury(bankerNation);
      const [a, b] = await Promise.all([
        world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken }),
        world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken }),
      ]);
      expect([a.status, b.status].filter((status) => status === 200)).toHaveLength(1);
      expect(await treasury(bankerNation)).toBe(before - 5500);
      const ledger = (await first<{ c: number; paid: number }>(world.db,
        `SELECT COUNT(*) AS c, -COALESCE(SUM(amount), 0) AS paid FROM transactions WHERE type = 'loan_repayment' AND reference_type = 'nation_loan' AND reference_id = ?`, loanId))!;
      expect(Number(ledger.c)).toBe(1);
      expect(Number(ledger.paid)).toBe(5500);
      if (i < 3) expect((await world.api('POST', '/api/player/bank/loan', { token: bankerToken, body: { principal: 5000 } })).status).toBe(200);
    }
    expect((await world.api('POST', '/api/player/bank/loan', { token: bankerToken, body: { principal: 5000 } })).status).toBe(200);
    const state = await world.api('GET', '/api/player/bank', { token: bankerToken });
    const loanId = Number(state.json.activeLoan.id);
    const before = await treasury(bankerNation);
    await Promise.all([
      world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken, body: { amount: 3000 } }),
      world.api('POST', '/api/player/bank/loan/repay', { token: bankerToken }),
    ]);
    const next = await world.api('GET', '/api/player/bank', { token: bankerToken });
    const remaining = Number(next.json.activeLoan?.repayAmount ?? 0);
    const ledger = (await first<{ paid: number }>(world.db,
      `SELECT -COALESCE(SUM(amount), 0) AS paid FROM transactions WHERE type = 'loan_repayment' AND reference_type = 'nation_loan' AND reference_id = ?`, loanId))!;
    expect(Number(ledger.paid) + remaining).toBe(5500);
    expect(await treasury(bankerNation)).toBe(before - Number(ledger.paid));
  });

});

describe('صنعت: فروش، دارایی و درآمد فقط از واحد فعال', () => {
  it('فروشگاه دقیقاً ۱۰ معدن و ۱۵ کارخانه را با قیمت و درآمد روزانه نمایش می‌دهد', async () => {
    const mines = await world.api('GET', '/api/shop/category/mines', { token: playerToken });
    const factories = await world.api('GET', '/api/shop/category/factories', { token: playerToken });
    expect(mines.json.items).toHaveLength(10);
    expect(factories.json.items).toHaveLength(15);
    const oil = mines.json.items.find((i: any) => i.code === 'oil_field');
    const petro = factories.json.items.find((i: any) => i.code === 'petrochemical_factory');
    expect([oil.price, oil.incomePerDay]).toEqual([9_000_000, 13_000_000]);
    expect([petro.price, petro.incomePerDay]).toEqual([9_000_000, 12_000_000]);
    expect(factories.json.items.some((i: any) => i.code === 'plastic_factory')).toBe(false);
    world.sent.length = 0;
    await botCallback(world, PLAYER, `item:${petro.templateId}:0`);
    expect(texts().some((t) => t.includes('درآمد روزانهٔ هر عدد') && t.includes('12,000,000'))).toBe(true);
  });

  it('کال‌بک قدیمی کالاهای خارج از فروش یا محدودشده دکمهٔ خرید نمی‌دهد', async () => {
    for (const code of ['plastic_factory']) {
      const id = (await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = ?`, code))!.id;
      const before = await treasury(playerNation);
      world.sent.length = 0;
      await botCallback(world, PLAYER, `item:${id}:0`);
      const card = messages().find((m) => String(m.payload.text).includes('موجودی شما'))!;
      expect(String(card.payload.text)).toContain('🔒');
      expect(JSON.stringify(card.payload.reply_markup)).not.toContain(`buy:${id}:`);
      world.sent.length = 0;
      await botCallback(world, PLAYER, `buy:${id}:1`);
      expect(texts().some((t) => t.includes('خلاصه سفارش'))).toBe(false);
      await botCallback(world, PLAYER, `bought:${id}:1`);
      expect(await treasury(playerNation)).toBe(before);
    }
  });

  it('با تأیید خرید به دارایی اضافه و مبلغ دقیق کم می‌شود؛ خرید بدون موجودی رد می‌شود', async () => {
    const petro = (await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'petrochemical_factory'`))!;
    const oil = (await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'oil_field'`))!;
    const before = await treasury(playerNation);
    await botCallback(world, PLAYER, `buy:${petro.id}:1`);
    expect(await treasury(playerNation)).toBe(before);
    await botCallback(world, PLAYER, lastInlineCallback(world, 'bought:', PLAYER));
    expect(await treasury(playerNation)).toBe(before - 9_000_000);
    world.sent.length = 0;
    await botText(world, PLAYER, '💰 دارایی');
    expect(texts().some((t) => t.includes('کارخانه پتروشیمی'))).toBe(true);
    const cannot = await world.api('POST', '/api/shop/purchase', { token: playerToken, body: { templateId: oil.id, quantity: 1, idempotencyKey: 'oil-over-budget-01' } });
    expect(cannot.status).toBe(409);
    expect(await treasury(playerNation)).toBe(before - 9_000_000);
    expect(await first(world.db, `SELECT quantity FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, playerNation, oil.id)).toBeNull();
  });

  it('درآمد فعال یک بار در روز پرداخت می‌شود؛ واحد غیرفعال درآمد نمی‌دهد', async () => {
    const before = await treasury(playerNation);
    await advanceTime(world.db, playerNation, 86460);
    const pay = await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} });
    expect(pay.status).toBe(200);
    expect(pay.json.total).toBe(12_250_000);
    expect(await treasury(playerNation)).toBe(before + 12_250_000);
    const again = await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} });
    expect(again.json.total).toBe(0);
    await run(world.db, `UPDATE equipment_templates SET is_active = 0 WHERE code = 'petrochemical_factory'`);
    await advanceTime(world.db, playerNation, 86400);
    const inactive = await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} });
    expect(inactive.status).toBe(200);
    expect(inactive.json.total).toBe(250_000);
    await run(world.db, `UPDATE equipment_templates SET is_active = 1 WHERE code = 'petrochemical_factory'`);
  });

  it('غیرفعال شدن کارخانهٔ بستهٔ اولیه درآمد کارخانهٔ خریداری‌شدهٔ دیگر را حذف نمی‌کند', async () => {
    await run(world.db, `UPDATE equipment_templates SET is_active = 0 WHERE code = 'steel_plant'`);
    await advanceTime(world.db, playerNation, 86400);
    const pay = await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} });
    expect(pay.status).toBe(200);
    // 1/3 of the 150,000 starter factory baseline + 100,000 mines,
    // plus the fully active purchased petrochemical factory.
    expect(pay.json.total).toBe(12_150_000);
    await run(world.db, `UPDATE equipment_templates SET is_active = 1 WHERE code = 'steel_plant'`);
  });

  it('اجرای دوبارهٔ seed وضعیت غیرفعال ساختمان را تغییر نمی‌دهد', async () => {
    await run(world.db, `UPDATE equipment_templates SET is_active = 0 WHERE code IN ('steel_plant', 'petrochemical_factory')`);
    await execScript(world.db, CATALOG_SQL);
    const row = (await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM equipment_templates WHERE code IN ('steel_plant', 'petrochemical_factory') AND is_active = 0`))!;
    expect(Number(row.c)).toBe(2);
    await run(world.db, `UPDATE equipment_templates SET is_active = 1 WHERE code IN ('steel_plant', 'petrochemical_factory')`);
  });

  it('تغییر بستهٔ اولیه بعد از ساخت، سهم اولیهٔ ثبت‌شدهٔ کشور را تغییر نمی‌دهد', async () => {
    const steelId = (await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'steel_plant'`))!.id;
    const before = (await first<{ quantity: number }>(world.db, `SELECT quantity FROM nation_starter_industries WHERE nation_id = ? AND template_id = ?`, playerNation, steelId))!.quantity;
    await run(world.db, `UPDATE starter_template_items SET quantity = quantity + 5 WHERE starter_template_id = 1 AND equipment_template_id = ?`, steelId);
    const after = (await first<{ quantity: number }>(world.db, `SELECT quantity FROM nation_starter_industries WHERE nation_id = ? AND template_id = ?`, playerNation, steelId))!.quantity;
    expect(Number(after)).toBe(Number(before));
    await run(world.db, `UPDATE starter_template_items SET quantity = quantity - 5 WHERE starter_template_id = 1 AND equipment_template_id = ?`, steelId);
  });

  it('واحد اولیهٔ نابودشده پس از خرید مجدد، درآمد کامل کالای خریداری‌شده را می‌دهد', async () => {
    const steelId = (await first<{ id: number }>(world.db, `SELECT id FROM equipment_templates WHERE code = 'steel_plant'`))!.id;
    await run(world.db, `DELETE FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, playerNation, steelId);
    const starter = (await first<{ quantity: number }>(world.db, `SELECT quantity FROM nation_starter_industries WHERE nation_id = ? AND template_id = ?`, playerNation, steelId))!;
    expect(Number(starter.quantity)).toBe(0);
    const buy = await world.api('POST', '/api/shop/purchase', { token: playerToken, body: { templateId: steelId, quantity: 1, idempotencyKey: 'replacement-steel-01' } });
    expect(buy.status).toBe(200);
    await advanceTime(world.db, playerNation, 86400);
    const pay = await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} });
    // 12M steel + 12M petro + 1/3 of factory base + all of mine base
    expect(pay.json.total).toBe(24_150_000);
    expect((await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} })).json.total).toBe(0);
  });

  it('در چرخهٔ یک‌ساعته فقط یک‌بیست‌وچهارم درآمد روزانهٔ ساختمان پرداخت می‌شود', async () => {
    await run(world.db, `UPDATE nation_settings SET income_cycle_seconds = 3600 WHERE nation_id = ?`, playerNation);
    // Use a fresh cycle index, since earlier credits remain in the ledger.
    await run(world.db, `UPDATE nations SET income_anchor_at = ?, last_income_cycle = 200 WHERE id = ?`, Math.floor(Date.now() / 1000) - 202 * 3600 - 50, playerNation);
    const pay = await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} });
    expect(pay.status).toBe(200);
    expect(pay.json.total).toBe(1_150_000); // 24M/24 + 150k legacy starter base per cycle
    expect((await world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} })).json.total).toBe(0);
  });

});

describe('کنترل جنگ و پنل درصد خسارت', () => {
  it('بازیکن عادی حتی با کال‌بک ساختگی به پنل و تغییرات دسترسی ندارد', async () => {
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'adm:damage');
    await botCallback(world, PLAYER, `adm:damage:inc:${targetNation}`);
    await botCallback(world, PLAYER, 'adm:warstatus:toggle:land');
    await botCallback(world, PLAYER, 'adm:warstatus:apply');
    expect(await damage()).toBe(0);
    expect(texts().some((t) => t.includes('مدیریت درصد خسارت کشورها'))).toBe(false);
    const playerFlow = await first<{ state: string }>(world.db, `SELECT state FROM bot_flow_states WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, PLAYER);
    expect(playerFlow?.state).not.toBe('admdamage');
    expect(playerFlow?.state).not.toBe('admwar');
  });

  it('تأیید عمومی مدیر بعد از انقضا یا دوبار کلیک، پول دوباره جابه‌جا نمی‌کند', async () => {
    const draft = async () => {
      await botCallback(world, ADMIN, 'adm:pickflow:credit');
      await botCallback(world, ADMIN, `adm:pick:${targetNation}`);
      await botText(world, ADMIN, '1000');
    };
    const before = await treasury(targetNation);
    await draft();
    await run(world.db, `UPDATE bot_flow_states SET expires_at = 1 WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, ADMIN);
    await botCallback(world, ADMIN, lastInlineCallback(world, 'admconfirm:yes:', ADMIN));
    expect(await treasury(targetNation)).toBe(before);
    await draft();
    await Promise.all([botCallback(world, ADMIN, lastInlineCallback(world, 'admconfirm:yes:', ADMIN)), botCallback(world, ADMIN, lastInlineCallback(world, 'admconfirm:yes:', ADMIN))]);
    expect(await treasury(targetNation)).toBe(before + 1000);
  });

  it('تنظیم مستقیم دیتابیس و کال‌بک قدیمی هم حملهٔ بسته را دور نمی‌زنند', async () => {
    await botCallback(world, PLAYER, 'nav:war'); // cache the original open settings
    await run(world.db, `UPDATE game_settings SET value = json_set(value, '$.groundAttackEnabled', json('false')) WHERE key = 'feature_flags'`);
    world.sent.length = 0;
    await botCallback(world, PLAYER, 'atk:type:land');
    expect(world.sent.some((s) => s.method === 'answerCallbackQuery' && String(s.payload.text).includes('بسته'))).toBe(true);
    const direct = await world.api('POST', '/api/war/propose', { token: playerToken, body: { targetNationId: targetNation, attackType: 'land' } });
    expect(direct.status).toBe(403);
    expect(String(direct.json.error.message)).toContain('بسته');
    const flags = (await first<{ value: string }>(world.db, `SELECT value FROM game_settings WHERE key = 'feature_flags'`))!;
    expect(JSON.parse(flags.value).groundAttackEnabled).toBe(false);
    await botCallback(world, ADMIN, 'adm:warstatus:toggle:land');
    await botCallback(world, ADMIN, lastInlineCallback(world, 'adm:warstatus:apply:', ADMIN));
  });

  it('افزایش به ۵۱٪ فقط بعد از تأیید ثبت می‌شود و فتح نیست', async () => {
    world.sent.length = 0;
    await botCallback(world, ADMIN, 'adm:damage');
    expect(texts().some((t) => t.includes('مدیریت درصد خسارت کشورها'))).toBe(true);
    await botCallback(world, ADMIN, `adm:damage:inc:${targetNation}`);
    await botText(world, ADMIN, '۵۱');
    expect(await damage()).toBe(0);
    expect(texts().some((t) => t.includes('تأیید تغییرات') && t.includes('۵۱٪'))).toBe(true);
    await clickApply();
    expect(await damage()).toBe(51);
    const n = (await first<{ conquered_at: number | null }>(world.db, `SELECT conquered_at FROM nations WHERE id = ?`, targetNation))!;
    expect(n.conquered_at).toBeNull();
    expect(channel().some((p) => String(p.payload.text ?? '').includes('فتح شد'))).toBe(false);
    world.sent.length = 0;
    await botCallback(world, ADMIN, `adm:damage:view:${targetNation}`);
    expect(texts().some((t) => t.includes('در حال مقاومت'))).toBe(true);
    expect(texts().some((t) => t.includes('فتح شده'))).toBe(false);
  });

  it('رسیدن به ۱۰۰٪ دقیقاً یک پیام فتح می‌فرستد و بازپخش تأیید تغییری ایجاد نمی‌کند', async () => {
    const nation = (await first<{ name: string }>(world.db, `SELECT name FROM nations WHERE id = ?`, targetNation))!;
    world.sent.length = 0;
    await botCallback(world, ADMIN, `adm:damage:inc:${targetNation}`);
    await botText(world, ADMIN, '۶۰');
    expect(await damage()).toBe(51);
    await Promise.all([clickApply(), clickApply()]);
    expect(await damage()).toBe(100);
    expect(Number((await first<{ conquered_at: number }>(world.db, `SELECT conquered_at FROM nations WHERE id = ?`, targetNation))!.conquered_at)).toBeGreaterThan(0);
    const posts = channel().filter((p) => String(p.payload.text ?? '').includes('خسارت رسید'));
    expect(posts).toHaveLength(1);
    expect(String(posts[0]!.payload.text)).toContain(`کشور ${nation.name} به ۱۰۰٪ خسارت رسید!`);
    expect(String(posts[0]!.payload.text)).toContain('وضعیت: کشور فتح شد.');
    expect(String(posts[0]!.payload.text)).toContain('عملیات نظامی با موفقیت به پایان رسید!');
    await botCallback(world, ADMIN, `adm:damage:set:${targetNation}`);
    await botText(world, ADMIN, '100');
    await clickApply();
    expect(channel().filter((p) => String(p.payload.text ?? '').includes('خسارت رسید'))).toHaveLength(1);
  });

  it('کاهش، تنظیم، لغو، انقضا و بازنشانی با حدود ۰ تا ۱۰۰ درست هستند', async () => {
    await botCallback(world, ADMIN, `adm:damage:dec:${targetNation}`);
    await botText(world, ADMIN, '۷۰');
    await clickApply();
    expect(await damage()).toBe(30);
    expect((await first<{ conquered_at: number | null }>(world.db, `SELECT conquered_at FROM nations WHERE id = ?`, targetNation))!.conquered_at).toBeNull();
    await botCallback(world, ADMIN, `adm:damage:dec:${targetNation}`);
    await botText(world, ADMIN, '۹۰');
    await clickApply();
    expect(await damage()).toBe(0);
    await botCallback(world, ADMIN, `adm:damage:set:${targetNation}`);
    await botText(world, ADMIN, '۲۵');
    await clickApply();
    expect(await damage()).toBe(25);

    // Cancel must invalidate the old confirmation button.
    await botCallback(world, ADMIN, `adm:damage:reset:${targetNation}`);
    await botCallback(world, ADMIN, `adm:damage:view:${targetNation}`);
    await clickApply();
    expect(await damage()).toBe(25);

    await botCallback(world, ADMIN, `adm:damage:reset:${targetNation}`);
    await run(world.db, `UPDATE bot_flow_states SET expires_at = 1 WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, ADMIN);
    await clickApply();
    expect(await damage()).toBe(25);
    await botCallback(world, ADMIN, `adm:damage:reset:${targetNation}`);
    await clickApply();
    expect(await damage()).toBe(0);

    // Direct set outside the range is clamped, not silently wrapped.
    await botCallback(world, ADMIN, `adm:damage:set:${targetNation}`);
    await botText(world, ADMIN, '۱۵۰');
    expect(await damage()).toBe(0);
    await clickApply();
    expect(await damage()).toBe(100);
    await botCallback(world, ADMIN, `adm:damage:set:${targetNation}`);
    await botText(world, ADMIN, '-۲۰');
    await clickApply();
    expect(await damage()).toBe(0);

    await botCallback(world, ADMIN, `adm:damage:inc:${targetNation}`);
    await botText(world, ADMIN, '۱٫۵');
    await clickApply();
    expect(await damage()).toBe(0);
  });

  it('کشور غیرفعال در فهرست و عملیات خسارت نیست', async () => {
    await run(world.db, `UPDATE nations SET status = 'frozen' WHERE id = ?`, groupNation);
    world.sent.length = 0;
    await botCallback(world, ADMIN, 'adm:damage');
    const group = (await first<{ name: string }>(world.db, `SELECT name FROM nations WHERE id = ?`, groupNation))!;
    expect(texts().some((t) => t.includes(group.name))).toBe(false);
    await botCallback(world, ADMIN, `adm:damage:inc:${groupNation}`);
    await botText(world, ADMIN, '100');
    await botCallback(world, ADMIN, 'adm:damage:apply:abcdefghijklmnop'); // forged button, no valid draft
    expect(await damage(groupNation)).toBe(0);
    await run(world.db, `UPDATE nations SET status = 'active' WHERE id = ?`, groupNation);
  });

  it('کشوری که در حال جنگ است نیز در پنل خسارت قابل انتخاب است', async () => {
    await run(world.db, `UPDATE nations SET status = 'at_war' WHERE id = ?`, groupNation);
    world.sent.length = 0;
    await botCallback(world, ADMIN, `adm:damage:view:${groupNation}`);
    const group = (await first<{ name: string }>(world.db, `SELECT name FROM nations WHERE id = ?`, groupNation))!;
    expect(texts().some((t) => t.includes(group.name) && t.includes('میزان خسارت'))).toBe(true);
    await botCallback(world, ADMIN, `adm:damage:inc:${groupNation}`);
    await botText(world, ADMIN, '5');
    await clickApply();
    expect(await damage(groupNation)).toBe(5);
    await run(world.db, `UPDATE nations SET status = 'active', damage_percent = 0 WHERE id = ?`, groupNation);
  });

  it('فهرست طولانی کشورها صفحه‌بندی دارد و دسترسی به کشورهای صفحهٔ بعد ممکن است', async () => {
    const owner = (await first<{ owner_user_id: number }>(world.db, `SELECT owner_user_id FROM nations WHERE id = ?`, playerNation))!.owner_user_id;
    for (let i = 0; i < 12; i++) {
      await run(world.db, `INSERT INTO nations (owner_user_id, name, flag, leader_name, income_anchor_at) VALUES (?, ?, '🏳️', 'مدیر', ?)`, owner, `صفحه آزمون ${i.toString().padStart(2, '0')}`, Math.floor(Date.now() / 1000));
    }
    world.sent.length = 0;
    await botCallback(world, ADMIN, 'adm:damage');
    const panel = messages().find((p) => String(p.payload.text).includes('مدیریت درصد خسارت کشورها'))!;
    expect(JSON.stringify(panel.payload.reply_markup)).toContain('adm:damage:page:10');
    world.sent.length = 0;
    await botCallback(world, ADMIN, 'adm:damage:page:10');
    const next = messages().find((p) => String(p.payload.text).includes('مدیریت درصد خسارت کشورها'))!;
    expect(JSON.stringify(next.payload.reply_markup)).toContain('adm:damage:view:');
    expect(JSON.stringify(next.payload.reply_markup)).toContain('adm:damage:page:0');
  });
});
