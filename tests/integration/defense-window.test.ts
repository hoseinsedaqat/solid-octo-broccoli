import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «سیستم مهلت دفاع در برابر حمله» — تست یکپارچگی:
 * هشدار فوری به مدافع · مهلت دقیقاً ۴۰ دقیقه (یکسان برای همه) · شمارش معکوس mm:ss با دکمهٔ بروزرسانی
 * · پایان مهلت ⇒ محاسبهٔ خودکار بدون اقدام مدافع (بر اساس پدافند موجود) · نتیجه به مهاجم، مدافع و کانال @Worldwar140 (تست: @TestChan)
 * · مهلت روی دیتابیس است — با خروج از ربات متوقف نمی‌شود.
 */
let world: World;
const TID_A = 931_001;
const TID_B = 931_002;
let nationA = 0;
let nationB = 0;
let missileTpl = 0;

const sentTexts = () =>
  world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));
const privateTo = (telegramId: number) =>
  world.sent.filter((s) => String(s.payload.chat_id ?? '') === String(telegramId)).map((s) => String(s.payload.text ?? ''));
const channelSends = () => world.sent.filter((s) => s.method === 'sendMessage' && String(s.payload.chat_id ?? '') === '@TestChan');

beforeAll(async () => {
  world = await createWorld({ adminIds: '777', env: { TELEGRAM_CHANNEL_ID: '@TestChan' } });
  nationA = await onboardViaBot(world, TID_A, 'ونکورالف', 'رها');
  nationB = await onboardViaBot(world, TID_B, 'بریزبنا', 'نیما');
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

async function launchStrike(count: number): Promise<number> {
  await botCallback(world, TID_A, 'nav:war');
  await botCallback(world, TID_A, 'war:targets:0');
  await botCallback(world, TID_A, `war:ask:${nationB}`);
  await botCallback(world, TID_A, `atk:cat:${nationB}:missiles`);
  await botCallback(world, TID_A, `atk:tpl:${nationB}:${missileTpl}`);
  await botCallback(world, TID_A, `atk:qty:${nationB}:${missileTpl}:${count}`);
  await botCallback(world, TID_A, `atk:preview:${nationB}`);
  await botCallback(world, TID_A, lastInlineCallback(world, `war:go:${nationB}:`, TID_A));
  const row = await first<{ id: number }>(
    world.db,
    `SELECT id FROM missile_strikes WHERE attacker_nation_id = ? AND defender_nation_id = ? ORDER BY id DESC LIMIT 1`,
    nationA,
    nationB,
  );
  return Number(row!.id);
}

describe('سیستم مهلت دفاع ۴۰ دقیقه‌ای', () => {
  let strikeId = 0;

  it('حمله ثبت می‌شود؛ مهلت دقیقاً ۴۰ دقیقه از زمان ثبت حمله است', async () => {
    world.sent.length = 0;
    strikeId = await launchStrike(10);
    const row = await first<{ created_at: number; reaction_deadline: number; status: string }>(
      world.db,
      `SELECT created_at, reaction_deadline, status FROM missile_strikes WHERE id = ?`,
      strikeId,
    );
    expect(row).toBeTruthy();
    expect(String(row!.status)).toBe('pending');
    expect(Number(row!.reaction_deadline) - Number(row!.created_at)).toBe(40 * 60);
  }, 60_000);

  it('هشدار فوری خصوصی برای مالک مدافع ارسال می‌شود و مهلت و عدم توقف با خروج از ربات را می‌گوید', async () => {
    const mine = privateTo(TID_B).join('\n');
    expect(mine).toContain('هشدار حمله نظامی');
    expect(mine).toContain('40 دقیقه');
    expect(mine).toContain('با خروج از ربات');
    // خود مهاجم هشدار هشدار-حمله را نمی‌گیرد
    expect(privateTo(TID_A).join('\n')).not.toContain('هشدار حمله نظامی');
  });

  it('«🛡️ دفاع» کارت حمله با شمارش معکوس mm:ss و دکمهٔ بروزرسانی نشان می‌دهد؛ دکمه‌های واکنش هم هست', async () => {
    world.sent.length = 0;
    await botText(world, TID_B, '🛡️ دفاع');
    const card = world.sent.find((s) => s.method === 'sendMessage' && String(s.payload.text ?? '').includes('حمله موشکی در انتظار واکنش شما'));
    expect(card).toBeTruthy();
    const text = String(card!.payload.text ?? '');
    expect(text).toContain('دقیقه:ثانیه');
    expect(/\d{1,2}:\d{2}/.test(text)).toBe(true);
    expect(text).toContain('40 دقیقه‌ای');
    const buttons = ((card!.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string; callback_data?: string }[][] }).inline_keyboard?.flat() ?? [];
    expect(buttons.some((b) => b.callback_data === `strike:tick:${strikeId}`)).toBe(true);
    expect(buttons.some((b) => String(b.callback_data).startsWith(`strike:react:${strikeId}:`))).toBe(true);
  });

  it('دکمهٔ بروزرسانی شمارش معکوس، زمان را نو می‌کند و حمله همچنان pending می‌ماند', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_B, `strike:tick:${strikeId}`);
    const text = sentTexts().join('\n');
    expect(text).toContain('مهلت باقی‌مانده');
    expect(/\d{1,2}:\d{2}/.test(text)).toBe(true);
    expect(text).not.toContain('پایان یافت');
    const row = await first<{ status: string }>(world.db, `SELECT status FROM missile_strikes WHERE id = ?`, strikeId);
    expect(String(row!.status)).toBe('pending');
  });

  it('هیچ‌کس جز مدافعِ صاحب کشور نمی‌تواند شمارش معکوس را برای این حمله بگیرد/تغییر دهد', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, `strike:tick:${strikeId}`);
    const answer = world.sent.find((s) => s.method === 'answerCallbackQuery');
    expect(String(answer?.payload.text ?? '')).toContain('کشور شما نیست');
  });

  it('پس از پایان مهلت، با بازشدن «دفاع» نتیجه خودکار محاسبه می‌شود — بدون هیچ اقدامی از مدافع', async () => {
    const now = Math.floor(Date.now() / 1000);
    await run(world.db, `UPDATE missile_strikes SET reaction_deadline = ? WHERE id = ?`, now - 5, strikeId);

    world.sent.length = 0;
    await botText(world, TID_B, '🛡️ دفاع');

    const row = await first<{ status: string; reaction: string | null }>(
      world.db,
      `SELECT status, reaction FROM missile_strikes WHERE id = ?`,
      strikeId,
    );
    expect(String(row!.status)).toBe('auto_resolved');
    expect(String(row!.reaction)).toBe('none');

    // نتیجه به هر دو طرف (خصوصی در تلگرام) و به کانال ارسال شد
    expect(privateTo(TID_B).join('\n')).toContain('نتیجه عملیات موشکی');
    expect(privateTo(TID_A).join('\n')).toContain('نتیجه عملیات موشکی');
    expect(channelSends().some((s) => String(s.payload.text ?? '').includes('گزارش نهایی برخورد موشکی'))).toBe(true);

    // و هر دو طرف هم نوتیف داخل بازی گرفته‌اند
    const notifB = await first<{ title: string }>(
      world.db,
      `SELECT title FROM notifications WHERE nation_id = ? ORDER BY id DESC LIMIT 1`,
      nationB,
    );
    const notifA = await first<{ title: string }>(
      world.db,
      `SELECT title FROM notifications WHERE nation_id = ? ORDER BY id DESC LIMIT 1`,
      nationA,
    );
    expect(String(notifB?.title ?? '')).toContain('نتیجه حمله به کشور شما');
    expect(String(notifA?.title ?? '')).toContain('نتیجه عملیات شما');
  });

  it('تیک روی حملهٔ خودکار-حل‌شده می‌گوید قبلاً محاسبه شده است', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_B, `strike:tick:${strikeId}`);
    expect(sentTexts().join('\n')).toContain('قبلاً محاسبه شده است');
  });

  it('دکمهٔ واکنش پس از پایان مهلت پذیرفته نمی‌شود؛ همان لحظه خودکار محاسبه می‌شود (واکنش none)', async () => {
    world.sent.length = 0;
    const strikeId3 = await launchStrike(4);
    const now = Math.floor(Date.now() / 1000);
    await run(world.db, `UPDATE missile_strikes SET reaction_deadline = ? WHERE id = ?`, now - 10, strikeId3);

    world.sent.length = 0;
    await botCallback(world, TID_B, `strike:react:${strikeId3}:intercept`);
    const answerMsg = world.sent.find((s) => s.method === 'answerCallbackQuery');
    expect(String(answerMsg?.payload.text ?? '')).toContain('به پایان رسیده');
    const row = await first<{ status: string; reaction: string | null }>(
      world.db,
      `SELECT status, reaction FROM missile_strikes WHERE id = ?`,
      strikeId3,
    );
    expect(String(row!.status)).toBe('auto_resolved');
    expect(String(row!.reaction)).toBe('none'); // واکنش مدافع اعمال نشد
  }, 60_000);

  it('حملهٔ دوم: تیک پیش از انقضای مهلت فقط زمان را نو می‌کند و چیزی حل نمی‌شود', async () => {
    world.sent.length = 0;
    const strikeId2 = await launchStrike(5);
    expect(strikeId2).toBeGreaterThan(strikeId);

    world.sent.length = 0;
    await botCallback(world, TID_B, `strike:tick:${strikeId2}`);
    expect(sentTexts().join('\n')).toContain('مهلت باقی‌مانده');
    const row = await first<{ status: string; reaction_deadline: number }>(
      world.db,
      `SELECT status, reaction_deadline FROM missile_strikes WHERE id = ?`,
      strikeId2,
    );
    expect(String(row!.status)).toBe('pending');
    expect(Number(row!.reaction_deadline)).toBeGreaterThan(Math.floor(Date.now() / 1000));
  }, 60_000);
});
