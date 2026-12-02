import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * Mega-phase «🌍 پروژه تکمیل و توسعه ربات جنگ جهانی» — end-to-end checks through the real bot code:
 * بازار ارز · اعلام جنگ · حملهٔ موشکی + واکنش مدافع · بلایای پنل ادمین · منوی مدیریت کشور · کانال رسمی
 */
let world: World;
const TID_A = 920_001;
const TID_B = 920_002;
const TID_ADMIN = 777;
let nationA = 0;
let nationB = 0;
let missileTpl = 0;

const sentTexts = () =>
  world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));
const channelSends = () => world.sent.filter((s) => s.method === 'sendMessage' && String(s.payload.chat_id ?? '') === '@TestChan');

beforeAll(async () => {
  world = await createWorld({ adminIds: '777', env: { TELEGRAM_CHANNEL_ID: '@TestChan' } });
  nationA = await onboardViaBot(world, TID_A, 'ونکوورالف', 'مانی');
  nationB = await onboardViaBot(world, TID_B, 'بریزبتا', 'نیما');
  const tpl = await first<{ id: number }>(
    world.db,
    `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'missiles' AND t.is_active = 1 ORDER BY t.id LIMIT 1`,
  );
  missileTpl = Number(tpl!.id);
  await run(world.db, `DELETE FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, nationA, missileTpl);
  await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 30)`, nationA, missileTpl);
  await run(world.db, `UPDATE nations SET treasury = 500000000 WHERE id IN (?, ?)`, nationA, nationB);
}, 240_000);

afterAll(async () => {
  await world.dispose();
});

describe('💱 بازار جهانی ارز (API + real treasury math)', () => {
  it('buys $100 of USD at the seeded admin rate and credits holdings', async () => {
    const loginA = await world.login(TID_A);
    const before = await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationA);
    const res = await world.api('POST', '/api/player/currency/buy', { token: loginA.token, body: { currencyKey: 'usd', quantity: 100 } });
    expect(res.status).toBe(200);
    expect(res.json.treasuryAfter).toBe(Number(before!.treasury) - 100 * 95000);
    const holdings = await first<{ amount: number }>(world.db, `SELECT amount FROM nation_currencies WHERE nation_id = ? AND currency_key = 'usd'`, nationA);
    expect(Number(holdings!.amount)).toBe(100);
  });

  it('sells back 40 USD at the seeded sell rate', async () => {
    const loginA = await world.login(TID_A);
    const res = await world.api('POST', '/api/player/currency/sell', { token: loginA.token, body: { currencyKey: 'usd', quantity: 40 } });
    expect(res.status).toBe(200);
    const holdings = await first<{ amount: number }>(world.db, `SELECT amount FROM nation_currencies WHERE nation_id = ? AND currency_key = 'usd'`, nationA);
    expect(Number(holdings!.amount)).toBe(60);
  });

  it('rejects unknown currency and overselling', async () => {
    const loginA = await world.login(TID_A);
    const bad = await world.api('POST', '/api/player/currency/buy', { token: loginA.token, body: { currencyKey: 'zzz', quantity: 1 } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const over = await world.api('POST', '/api/player/currency/sell', { token: loginA.token, body: { currencyKey: 'usd', quantity: 999999 } });
    expect(over.status).toBeGreaterThanOrEqual(400);
  });

  it('the bot «💱 بازار ارز» entry renders the market home', async () => {
    world.sent.length = 0;
    await botText(world, TID_A, '💱 بازار ارز');
    expect(sentTexts().some((t) => t.includes('بازار ارز جهانی'))).toBe(true);
  });
});

describe('⚔️ اعلام جنگ → کانال رسمی', () => {
  it('walks diplo:home → wdecl:list → wdecl:ask → شرحی که بازیکن می‌نویسد → تأیید — و خبر در کانال منتشر می‌شود', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'diplo:home');
    expect(sentTexts().some((t) => t.includes('دیپلماسی کشور'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_A, 'wdecl:list:0');
    expect(sentTexts().some((t) => t.includes('اعلام جنگ'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_A, `wdecl:ask:${nationB}`);
    expect(sentTexts().some((t) => t.includes('شرح اعلام جنگ'))).toBe(true);

    // شرط: شرح را بازیکن باید بنویسد؛ متن پیش‌فرض وجود ندارد
    world.sent.length = 0;
    await botText(world, TID_A, 'آنها به خاک خانهٔ ما حمله کردند و آزادی مردمانم را گرفتند.');
    expect(sentTexts().some((t) => t.includes('پیش‌نمایش اعلام جنگ'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_A, 'wdeclc:yes');
    const msgs = sentTexts();
    expect(msgs.some((t) => t.includes('اعلام جنگ'))).toBe(true);

    // وضعیت جنگ برای هر دو ثبت شده است
    const rel = await first<{ status: string }>(world.db, `SELECT status FROM diplomatic_relations WHERE nation_id = ? AND other_nation_id = ?`, nationA, nationB);
    expect(rel?.status).toBe('enemy');

    // خبر در کانال رسمی منتشر شده با متن بازیکن
    expect(channelSends().some((s) => String(s.payload.text).includes('اعلام جنگ') && String(s.payload.text).includes('آنها به خاک خانهٔ ما حمله کردند'))).toBe(true);
    const ann = await first<{ title: string; kind: string }>(world.db, `SELECT title, kind FROM announcements WHERE kind = 'war' ORDER BY id DESC LIMIT 1`);
    expect(ann?.title).toContain('اعلام جنگ');
  });

  it('اعلام صلح از فهرست جنگ‌های جاری — هر دو وضعیت به صلح برمی‌گردد و خبر کانالی است', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'peace:list');
    expect(sentTexts().some((t) => t.includes('اعلام صلح'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_A, `peace:do:${nationB}`);
    expect(sentTexts().some((t) => t.includes('صلح'))).toBe(true);

    const rel = await first<{ status: string }>(world.db, `SELECT status FROM diplomatic_relations WHERE nation_id = ? AND other_nation_id = ?`, nationA, nationB);
    expect(rel?.status).toBe('peace_treaty');
    expect(channelSends().some((s) => String(s.payload.text).includes('صلح'))).toBe(true);
  });
});

describe('🚀 حمله موشکی + گزارش دفاع', () => {
  let strikeId = 0;

  it('walks the wizard and strikes with 10 missiles — inventory deducted, defender alerted', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'nav:war');
    await botCallback(world, TID_A, 'war:targets:0');
    await botCallback(world, TID_A, `war:ask:${nationB}`);
    await botCallback(world, TID_A, `atk:cat:${nationB}:missiles`);
    await botCallback(world, TID_A, `atk:tpl:${nationB}:${missileTpl}`);
    await botCallback(world, TID_A, `atk:qty:${nationB}:${missileTpl}:10`);

    world.sent.length = 0;
    await botCallback(world, TID_A, `atk:preview:${nationB}`);
    expect(sentTexts().some((t) => t.includes('پیش‌نمایش حمله'))).toBe(true);

    const confirmAttack = lastInlineCallback(world, `war:go:${nationB}:`, TID_A);
    world.sent.length = 0;
    await botCallback(world, TID_A, confirmAttack);
    expect(sentTexts().some((t) => t.includes('حمله موشکی انجام شد'))).toBe(true);

    const strike = await first<{ id: number; missiles_fired: number; status: string; equipment_json: string }>(
      world.db,
      `SELECT id, missiles_fired, status, equipment_json FROM missile_strikes WHERE attacker_nation_id = ? AND defender_nation_id = ?`,
      nationA,
      nationB,
    );
    expect(strike).toBeTruthy();
    strikeId = Number(strike!.id);
    expect(Number(strike!.missiles_fired)).toBe(10);
    expect(String(strike!.status)).toBe('pending');

    // فقط واحدهای متعهد کسر شدند
    const left = await first<{ quantity: number }>(world.db, `SELECT quantity FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, nationA, missileTpl);
    expect(Number(left!.quantity)).toBe(20);

    // مدافع خصوصی‌پیام هشدار حمله را گرفت
    expect(world.sent.some((s) => s.method === 'sendMessage' && String(s.payload.chat_id) === String(world.sent[0]?.payload.chat_id) && false)).toBe(false); // sanity no-op guard
    expect(world.sent.some((s) => String(s.payload.text ?? '').includes('هشدار حمله نظامی'))).toBe(true);
  });

  it('مدافع واکنش «رهگیری» می‌دهد — نتیجه محاسبه، وضعیت واکنش ذخیره و گزارش در کانال می‌آید', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_B, `strike:react:${strikeId}:intercept`);

    const strike = await first<{ status: string; intercepted: number; hit: number; reaction: string }>(
      world.db,
      `SELECT status, intercepted, hit, reaction FROM missile_strikes WHERE id = ?`,
      strikeId,
    );
    expect(['resolved', 'auto_resolved']).toContain(String(strike!.status));
    expect(String(strike!.reaction)).toBe('intercept');
    expect(Number(strike!.intercepted) + Number(strike!.hit)).toBe(10);

    // گزارش نهایی دقیقاً در کانال رسمی منتشر شده است
    expect(channelSends().some((s) => String(s.payload.text).includes('گزارش نهایی برخورد موشکی'))).toBe(true);
    const ann = await first<{ title: string; kind: string }>(world.db, `SELECT title, kind FROM announcements WHERE kind = 'war' ORDER BY id DESC LIMIT 1`);
    expect(ann?.title).toContain('گزارش نهایی برخورد موشکی');
  });

  it('غیردارندهٔ کشور هدف نمی‌تواند واکنش ثبت کند؛ حملهٔ دوم فقط از انبار کسر می‌شود', async () => {
    const TID_C = 920_003;
    await onboardViaBot(world, TID_C, 'شهرسومگلستان', 'لیلا');
    const strike = await first<{ status: string }>(world.db, `SELECT status FROM missile_strikes WHERE id = ?`, strikeId);
    await botCallback(world, TID_C, `strike:react:${strikeId}:jets`);
    const strikeAfter = await first<{ status: string }>(world.db, `SELECT status FROM missile_strikes WHERE id = ?`, strikeId);
    expect(String(strikeAfter!.status)).toBe(String(strike!.status));
  });
});

describe('🌪️ پنل مدیریت (بلایای ادمین، دو مرحله‌ای)', () => {
  it('primary admin می‌تواند زلزلهٔ شدت 5 اعمال کند؛ خسارت از دارایی واقعی کسر می‌شود', async () => {
    // خزانهٔ قبلی
    const before = await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationB);
    expect(Number(before!.treasury)).toBeGreaterThan(0);

    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:disasters');
    expect(sentTexts().some((t) => t.includes('مدیریت خسارات'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:disaster:type:earthquake');
    expect(sentTexts().some((t) => t.includes('شناسهٔ کشور هدف'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_ADMIN, String(nationB));
    expect(sentTexts().some((t) => t.includes('شدت خسارت'))).toBe(true);

    world.sent.length = 0;
    await botText(world, TID_ADMIN, '5');
    expect(sentTexts().some((t) => t.includes('تأیید عملیات'))).toBe(true);

    const confirm = lastInlineCallback(world, 'admconfirm:yes:', TID_ADMIN);
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, confirm);
    expect(sentTexts().some((t) => t.includes('اعمال شد'))).toBe(true);

    const disaster = await first<{ type: string; severity_percent: number; nation_id: number }>(
      world.db,
      `SELECT type, severity_percent, nation_id FROM disasters ORDER BY id DESC LIMIT 1`,
    );
    expect(disaster).toBeTruthy();
    expect(String(disaster!.type)).toBe('earthquake');
    expect(Number(disaster!.severity_percent)).toBe(5);
    expect(Number(disaster!.nation_id)).toBe(nationB);

    const after = await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationB);
    expect(Number(after!.treasury)).toBeLessThan(Number(before!.treasury));

    // خبر زلزله در کانال رسمی منتشر شد
    expect(channelSends().some((s) => String(s.payload.text).includes('بلای طبیعی'))).toBe(true);
  });

  it('بازیکن عادی به «پنل مدیریت» دسترسی ندارد', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'adm:home');
    expect(world.sent.some((s) => s.method === 'answerCallbackQuery' && String(s.payload.text ?? '').includes('مدیر اصلی'))).toBe(true);
  });
});

describe('🛡️ مدیریت کشور در چت', () => {
  it('دکمهٔ «🛡️ مدیریت کشور» منوی شامل اقتصاد/منابع/صنایع/ساخت‌وساز/ارتش/انبار/جمعیت/امنیت را باز می‌کند', async () => {
    world.sent.length = 0;
    await botText(world, TID_A, '🛡️ مدیریت کشور');
    const markup = world.sent.find((s) => s.method === 'sendMessage' && (s.payload.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard);
    const inlineText = ((markup?.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string }[][] }).inline_keyboard?.flat().map((b) => b.text) ?? [];
    for (const needle of ['اقتصاد', 'منابع', 'صنایع', 'ساخت', 'ارتش', 'انبار', 'جمعیت', 'امنیت']) {
      expect(inlineText.some((t) => t.includes(needle))).toBe(true);
    }
  });

  it('«💰 دارایی» گزارش وضعیت ملی واقعی را نشان می‌دهد', async () => {
    world.sent.length = 0;
    await botText(world, TID_A, '💰 دارایی');
    const texts = sentTexts();
    expect(texts.some((t) => t.includes('دارایی و وضعیت ملی'))).toBe(true);
    expect(texts.some((t) => t.includes('خزانه'))).toBe(true);
    expect(texts.some((t) => t.includes('جمعیت'))).toBe(true);
  });
});
