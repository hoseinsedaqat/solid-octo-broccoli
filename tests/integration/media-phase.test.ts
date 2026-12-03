import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ATTACK_MEDIA, STARTER_ECONOMY } from '@ww/shared';
import { all, botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «🎬 فاز رسانه و شهرها» — تست یکپارچگی end-to-end:
 * گزارش حمله با رسانهٔ مخصوص نوع حمله + پرچم و نام هر دو کشور + تفکیک نیروها ·
 * بیانیه با پرچم کشور و تاریخ/ساعت + انتشار خودکار در کانال Worldwar140 ·
 * ۸ پروژهٔ ملی درآمدزا · «🏙️ ساخت شهر اختصاصی» (نام آزاد → پیش‌نمایش → تأیید → ۱٬۰۰۰٬۰۰۰$ → ۳۰ دقیقه) ·
 * نمایش شهرها در «دارایی» · تغییر نام · ظرفیت از راه‌آهن.
 */
let world: World;
const TID_A = 990_501; // مهاجم
const TID_D = 990_502; // مدافع
let nationA = 0;
let nationD = 0;
let tokenA = '';
let tokenD = '';
let tankTpl = 0;
let nameA = '', flagA = '', nameD = '', flagD = '';

const sentTexts = () =>
  world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));
const callbackTexts = () => world.sent.filter((s) => s.method === 'answerCallbackQuery').map((s) => String(s.payload.text ?? ''));
const channelMsgs = () => world.sent.filter((s) => String(s.payload.chat_id) === '@TestChan');
const mediaGroupsToChannel = () => channelMsgs().filter((s) => s.method === 'sendMediaGroup');
const photosToChannel = () => channelMsgs().filter((s) => s.method === 'sendPhoto');

beforeAll(async () => {
  world = await createWorld({
    adminIds: '777',
    env: { BUILD_SPEED: '0', TELEGRAM_CHANNEL_ID: '@TestChan', MEDIA_BASE_URL: 'https://media.test' },
  });
  nationA = await onboardViaBot(world, TID_A, 'طهماسب‌آباد', 'آرمین');
  nationD = await onboardViaBot(world, TID_D, 'سروستان', 'درین');
  await run(world.db, `INSERT INTO nation_land_border_overrides (nation_a,nation_b,created_at) VALUES (?,?,strftime('%s','now'))`, Math.min(nationA,nationD), Math.max(nationA,nationD));
  tokenA = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_A } })).json.token;
  tokenD = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_D } })).json.token;
  const tpl = await first<{ id: number }>(
    world.db,
    `SELECT t.id FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'tanks' AND t.is_active = 1 ORDER BY t.id LIMIT 1`,
  );
  tankTpl = Number(tpl!.id);
  await run(world.db, `DELETE FROM nation_inventory WHERE nation_id = ? AND template_id = ?`, nationA, tankTpl);
  await run(world.db, `INSERT INTO nation_inventory (nation_id, template_id, quantity) VALUES (?, ?, 40)`, nationA, tankTpl);
  await run(world.db, `UPDATE nations SET treasury = 50000000 WHERE id IN (?, ?)`, nationA, nationD);
  const na = (await first<{ name: string; flag: string }>(world.db, `SELECT name, flag FROM nations WHERE id = ?`, nationA))!;
  const nd = (await first<{ name: string; flag: string }>(world.db, `SELECT name, flag FROM nations WHERE id = ?`, nationD))!;
  nameA = na.name; flagA = na.flag; nameD = nd.name; flagD = nd.flag;
}, 240_000);

afterAll(async () => {
  await world.dispose();
});

describe('🎬 گزارش حمله با رسانهٔ مخصوص نوع حمله', () => {
  let strikeId = 0;

  it('همهٔ انواع حمله رسانهٔ مخصوص خود دارند (زمین/هوا/دریا) و هرگز تصادفی انتخاب نمی‌شوند', () => {
    expect(ATTACK_MEDIA.land.scene).toBe('/media/attack-ground.jpg');
    expect(ATTACK_MEDIA.air.scene).toBe('/media/attack-air.jpg');
    expect(ATTACK_MEDIA.naval.scene).toBe('/media/attack-naval.jpg');
    expect(ATTACK_MEDIA.land.advance).toBe('/media/soldier-advance.jpg');
    expect(ATTACK_MEDIA.air.advance).toBe('/media/soldier-advance.jpg');
    expect(ATTACK_MEDIA.naval.advance).toBe('/media/soldier-advance.jpg');
  });

  it('حملهٔ زمینی تانکی → آلبوم ۲ عکس (صحنهٔ تانک + پیشروی پیاده) با پرچم و نام هر دو کشور و تفکیک نیروها در کانال', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'nav:war');
    await botCallback(world, TID_A, 'atk:type:land');
    await botCallback(world, TID_A, `atk:tgt:land:${nationD}`);
    await botCallback(world, TID_A, `atk:confirm:land:${nationD}`);
    await botCallback(world, TID_A, `atktype:plan:land:${nationD}`);
    await botCallback(world, TID_A, `atktype:cat:land:${nationD}:tanks`);
    await botCallback(world, TID_A, `atktype:tpl:land:${nationD}:${tankTpl}`);
    await botCallback(world, TID_A, `atktype:qty:land:${nationD}:${tankTpl}:15`);
    await botCallback(world, TID_A, `atktype:preview:land:${nationD}`);
    await botCallback(world, TID_A, lastInlineCallback(world, `atktype:go:land:${nationD}:`, TID_A));

    const row = await first<{ id: number; attack_type: string }>(
      world.db,
      `SELECT id, attack_type FROM missile_strikes WHERE attacker_nation_id = ? AND defender_nation_id = ? ORDER BY id DESC LIMIT 1`,
      nationA,
      nationD,
    );
    expect(row).toBeTruthy();
    strikeId = Number(row!.id);
    expect(String(row!.attack_type)).toBe('land');

    const groups = mediaGroupsToChannel();
    expect(groups.length).toBeGreaterThanOrEqual(1);
    const album = groups[0]!;
    const media = (album.payload.media ?? []) as Array<{ type: string; media: string; caption?: string }>;
    expect(media).toHaveLength(2);
    expect(media[0]!.media).toBe('https://media.test/media/attack-ground.jpg');
    expect(media[1]!.media).toBe('https://media.test/media/soldier-advance.jpg');
    const caption = String(media[0]!.caption ?? '');
    // پرچم و نام هر دو کشور + تفکیک نیروها
    for (const n of [{ name: nameA, flag: flagA }, { name: nameD, flag: flagD }]) {
      expect(caption).toContain(n.name);
      expect(caption).toContain(n.flag);
    }
    expect(caption).toContain('تانک');
    expect(caption).toContain('نیروهای به‌کاررفته');
    expect(caption).toContain('شلیک‌شده');
    expect(caption).toContain('زمینی');
  }, 120_000);

  it('واکنش مدافع → گزارش نهایی با همان رسانهٔ زمینی و آمار اصابت/رهگیری', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_D, `strike:react:${strikeId}:intercept`);
    const groups = mediaGroupsToChannel();
    expect(groups.length).toBeGreaterThanOrEqual(1);
    const caption = String((((groups[0]!.payload.media ?? []) as Array<{ caption?: string }>)[0]?.caption) ?? '');
    expect(caption).toContain('گزارش نهایی');
    expect(caption).toContain('شلیک‌شده');
    expect(caption).toContain('رهگیری');
    expect(caption).toContain('خسارات');
    expect(caption).toContain(nameA);
    expect(caption).toContain(nameD);
    const strike = await first<{ status: string }>(world.db, `SELECT status FROM missile_strikes WHERE id = ?`, strikeId);
    expect(['resolved', 'auto_resolved']).toContain(String(strike!.status));
  }, 120_000);
});

describe('📜 بیانیه رسمی — تصویر واقعی پرچم در صدر + نام کشور در متن (بدون ایموجی پرچم)', () => {
  it('بیانیه منتشرشده خودکار در کانال با عکس پرچم و تاریخ/ساعت ارسال می‌شود', async () => {
    world.sent.length = 0;
    const text = 'کشور ما از این پس سیاست «اعتماد متقابل و شفافیت اقتصادی» را دنبال خواهد کرد. این بیانیه موضع رسمی دولت است.';
    const res = await world.api('POST', '/api/statements', { token: tokenA, body: { text } });
    expect(res.status).toBe(200);
    const statementId = Number(res.json.statementId);
    expect(statementId).toBeGreaterThan(0);

    const post = channelMsgs().find((s) => {
      const t = String(s.payload.caption ?? s.payload.text ?? '');
      return t.includes('بیانیه رسمی');
    });
    expect(post).toBeTruthy();
    // پرچم به‌صورت عکس واقعی و مستقل ارسال می‌شود (نه ایموجی داخل متن)
    expect(post!.method).toBe('sendPhoto');
    expect(String(post!.payload.photo)).toContain('/media/flags/');
    expect(String(post!.payload.photo)).toMatch(/\/media\/flags\/[a-z]{2}\.png$/);
    const caption = String(post!.payload.caption ?? '');
    // نام کشور در متن هست؛ پرچم داخل متن تکرار نشده
    expect(caption).toContain(`بیانیه رسمی کشور ${nameA}`);
    expect(caption).not.toContain(flagA);
    expect(caption).toContain('📅 تاریخ:');
    expect(caption).toContain('⏰ ساعت:');
    expect(caption).toContain('اعتماد متقابل');
    expect(caption.indexOf('بیانیه رسمی')).toBeLessThan(caption.indexOf('اعتماد متقابل'));

    const row = await first<{ title: string; is_active: number }>(world.db, `SELECT title, is_active FROM announcements WHERE statement_id = ?`, statementId);
    expect(row).toBeTruthy();
    expect(String(row!.title)).toContain('بیانیه رسمی');
    expect(String(row!.title)).not.toContain(flagA);
    expect(Number(row!.is_active)).toBe(1);
  }, 120_000);
});

describe('🏗️ پروژه‌های ملی درآمدزا', () => {
  it('هر ۸ پروژه در ساخت‌وساز دیده می‌شوند با هزینه و درآمد روزانه', async () => {
    const res = await world.api('GET', '/api/player/buildings', { token: tokenA });
    expect(res.status).toBe(200);
    const byKey = new Map((res.json.buildings as any[]).map((b) => [b.key, b]));
    const expected: Array<[string, number, number]> = [
      ['airport', 700_000, 1_000_000],
      ['seaport', 900_000, 1_200_000],
      ['university', 500_000, 900_000],
      ['tech_center', 800_000, 1_400_000],
      ['mall', 400_000, 900_000],
      ['hydro_dam', 700_000, 1_100_000],
      ['hotel', 350_000, 900_000],
      ['hsr', 600_000, 1_000_000],
    ];
    for (const [key, cost, income] of expected) {
      const b = byKey.get(key);
      expect(b, key).toBeTruthy();
      expect(Number(b.cost)).toBe(cost);
      expect(Number(b.dailyIncome)).toBe(income);
    }
  }, 60_000);

  it('ساخت فرودگاه با BUILD_SPEED=0 آنی تکمیل می‌شود، ۷۰۰٬۰۰۰$ کم می‌شود و درآمد روزانه در اقتصاد ثبت می‌شود', async () => {
    const ecoBefore = Number((await world.api('GET', '/api/player/economy', { token: tokenA })).json.economy.grossIncome ?? 0);
    const treasuryBefore = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationA))!.treasury);
    const res = await world.api('POST', '/api/player/buildings', { token: tokenA, body: { buildingKey: 'airport' } });
    expect(res.status).toBe(200);
    expect(res.json.completed).toBe(true);
    expect(Number(res.json.cost)).toBe(700_000);
    expect(Number(res.json.treasury)).toBe(treasuryBefore - 700_000);

    const built = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM nation_buildings WHERE nation_id = ? AND building_key = 'airport'`, nationA);
    expect(Number(built!.c)).toBe(1);

    // فرودگاه ۱٬۰۰۰٬۰۰۰$ درآمد روزانه دارد و چرخهٔ درآمد پیش‌فرض روزانه است → ناخالص هر چرخه دقیقاً ۱٬۰۰۰٬۰۰۰$ بیشتر می‌شود
    const ecoAfter = Number((await world.api('GET', '/api/player/economy', { token: tokenA })).json.economy.grossIncome ?? 0);
    expect(ecoAfter - ecoBefore).toBe(1_000_000);

    // پروژهٔ ملی حالا با ۶۰٪ قیمت پایه × سطح فعلی به سطح بعد ارتقا می‌یابد.
    const again = await world.api('POST', '/api/player/buildings', { token: tokenA, body: { buildingKey: 'airport' } });
    expect(again.status).toBe(200);
    expect(again.json.level).toBe(2);
    expect(again.json.cost).toBe(420_000);
  }, 120_000);
});

describe('🏙️ ساخت شهر اختصاصی', () => {
  let ecoBeforeCities = 0;

  it('دکمهٔ «🏙️ ساخت شهر اختصاصی» و «🏙 شهرهای من» در ساخت‌وساز ظاهر می‌شوند', async () => {
    world.sent.length = 0;
    await botText(world, TID_A, '🏗️ ساخت و ساز');
    const card = world.sent.find((s) => s.method === 'sendMessage' && String(s.payload.text ?? '').includes('وزارت ساخت‌وساز'));
    expect(card).toBeTruthy();
    const buttons = ((card!.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string; callback_data?: string }[][] }).inline_keyboard?.flat() ?? [];
    expect(buttons.some((b) => String(b.callback_data) === 'city:start')).toBe(true);
    expect(buttons.some((b) => String(b.callback_data) === 'city:list')).toBe(true);
    expect(buttons.some((b) => String(b.text).includes('فرودگاه'))).toBe(true);
  }, 60_000);

  it('شروع ساخت → ربات «نام شهر موردنظر خود را وارد کنید:» می‌پرسد', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'city:start');
    expect(sentTexts().join('\n')).toContain('نام شهر موردنظر خود را وارد کنید:');
  }, 60_000);

  it('نام نامعتبر (۱ نویسه) رد می‌شود و ربات دوباره می‌پرسد', async () => {
    world.sent.length = 0;
    await botText(world, TID_A, 'خ');
    expect(sentTexts().join('\n')).toContain('نام شهر باید حداقل');
  }, 60_000);

  it('نام آزاد «فردوسی‌آباد» → پیش‌نمایش شهر با تصویر و دکمهٔ تأیید/انصراف', async () => {
    world.sent.length = 0;
    await botText(world, TID_A, 'فردوسی‌آباد');
    const photo = world.sent.find((s) => s.method === 'sendPhoto' && String(s.payload.chat_id) === String(TID_A));
    expect(photo).toBeTruthy();
    expect(String(photo!.payload.photo)).toBe('https://media.test/media/city-preview.jpg');
    const caption = String(photo!.payload.caption ?? '');
    expect(caption).toContain('پیش‌نمایش شهر اختصاصی');
    expect(caption).toContain('فردوسی‌آباد');
    expect(caption).toContain('۱٬۰۰۰٬۰۰۰');
    expect(caption).toContain('۹۰۰٬۰۰۰');
    expect(caption).toContain('۳۰ دقیقه');
    const buttons = ((photo!.payload.reply_markup ?? {}) as { inline_keyboard?: { callback_data?: string }[][] }).inline_keyboard?.flat() ?? [];
    expect(buttons.some((b) => b.callback_data === 'city:yes')).toBe(true);
    expect(buttons.some((b) => b.callback_data === 'city:no')).toBe(true);
    ecoBeforeCities = Number((await world.api('GET', '/api/player/economy', { token: tokenA })).json.economy.grossIncome ?? 0);
  }, 60_000);

  it('لغو در پیش‌نمایش — هیچ هزینه‌ای کسر نمی‌شود', async () => {
    const treasuryBefore = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationA))!.treasury);
    world.sent.length = 0;
    await botCallback(world, TID_A, 'city:start');
    await botText(world, TID_A, 'نام لغوشده');
    await botCallback(world, TID_A, 'city:no');
    const after = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationA))!.treasury);
    expect(after).toBe(treasuryBefore);
    const count = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM nation_cities WHERE nation_id = ? AND name = 'نام لغوشده'`, nationA);
    expect(Number(count!.c)).toBe(0);
    // پیش‌نمایش «فردوسی‌آباد» را دوباره بساز تا تست بعدی بتواند تأیید کند
    await botCallback(world, TID_A, 'city:start');
    await botText(world, TID_A, 'فردوسی‌آباد');
  }, 120_000);

  it('تأیید → کسر ۱٬۰۰۰٬۰۰۰$ و ساخت آنی (BUILD_SPEED=0) + پیام «شهر جدید ساخته شد!» + اعلام کانال', async () => {
    world.sent.length = 0;
    const treasuryBefore = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationA))!.treasury);
    await botCallback(world, TID_A, 'city:yes');

    const city = await first<{ id: number; name: string; status: string }>(
      world.db,
      `SELECT id, name, status FROM nation_cities WHERE nation_id = ? ORDER BY id LIMIT 1`,
      nationA,
    );
    expect(city).toBeTruthy();
    expect(String(city!.name)).toBe('فردوسی‌آباد');
    expect(String(city!.status)).toBe('active');

    const after = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationA))!.treasury);
    expect(after).toBe(treasuryBefore - 1_000_000);

    // پیام تکمیل دقیقاً مطابق مشخصات + تصویر
    const texts = sentTexts().join('\n');
    expect(texts).toContain('شهر جدید ساخته شد!');
    expect(texts).toContain('فردوسی‌آباد');
    expect(texts).toContain('تکمیل‌شده');
    expect(texts).toContain('یک شهر جدید به سرزمین');
    const channelPost = photosToChannel().find((s) => String(s.payload.caption ?? '').includes('شهر جدید ساخته شد!'));
    expect(channelPost).toBeTruthy();
    expect(String(channelPost!.payload.photo)).toBe('https://media.test/media/city-preview.jpg');
  }, 120_000);

  it('درآمد شهر در اقتصاد دیده می‌شود و شهر در «💰 دارایی» با نامش نمایش داده می‌شود', async () => {
    const eco = await world.api('GET', '/api/player/economy', { token: tokenA });
    expect(Number(eco.json.economy.grossIncome)).toBeGreaterThan(ecoBeforeCities);

    world.sent.length = 0;
    await botText(world, TID_A, '💰 دارایی');
    const texts = sentTexts().join('\n');
    expect(texts).toContain('شهرها');
    expect(texts).toContain('فردوسی‌آباد');
    expect(texts).toContain('درآمد شهرها');
  }, 120_000);

  it('ظرفیت ۱ تکمیل است — شهر دوم رد می‌شود تا «🚄 راه‌آهن سریع‌السیر» ساخته شود', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_A, 'city:start');
    expect(callbackTexts().join('\n')).toContain('ظرفیت');

    // ساخت راه‌آهن (۶۰۰٬۰۰۰$، آنی) → ظرفیت ۲
    const build = await world.api('POST', '/api/player/buildings', { token: tokenA, body: { buildingKey: 'hsr' } });
    expect(build.status).toBe(200);

    world.sent.length = 0;
    await botCallback(world, TID_A, 'city:start');
    expect(sentTexts().join('\n')).toContain('نام شهر موردنظر خود را وارد کنید:');
    await botText(world, TID_A, 'ساحل نخل');
    await botCallback(world, TID_A, 'city:yes');
    const rows = await all<{ name: string }>(world.db, `SELECT name FROM nation_cities WHERE nation_id = ? ORDER BY id`, nationA);
    expect(rows.map((r) => r.name)).toEqual(['فردوسی‌آباد', 'ساحل نخل']);
  }, 120_000);

  it('تغییر نام شهر از «🏙 شهرهای من»', async () => {
    const target = await first<{ id: number }>(world.db, `SELECT id FROM nation_cities WHERE nation_id = ? AND name = 'فردوسی‌آباد'`, nationA);
    world.sent.length = 0;
    await botCallback(world, TID_A, 'city:list');
    expect(sentTexts().join('\n')).toContain('فردوسی‌آباد');

    world.sent.length = 0;
    await botCallback(world, TID_A, `city:rename:${Number(target!.id)}`);
    await botText(world, TID_A, 'خلیج روشن');
    expect(sentTexts().join('\n')).toContain('تغییر کرد');
    const renamed = await first<{ name: string }>(world.db, `SELECT name FROM nation_cities WHERE id = ?`, Number(target!.id));
    expect(String(renamed!.name)).toBe('خلیج روشن');
  }, 120_000);

  it('لغو جریان با «❌ انصراف» جریان فعال را پاک می‌کند', async () => {
    const target = await first<{ id: number }>(world.db, `SELECT id FROM nation_cities WHERE nation_id = ? ORDER BY id LIMIT 1`, nationA);
    await botCallback(world, TID_A, `city:rename:${Number(target!.id)}`);
    const ownerRow = await first<{ user_id: number }>(world.db, `SELECT owner_user_id AS user_id FROM nations WHERE id = ?`, nationA);
    const flow = await first<{ state: string }>(world.db, `SELECT state FROM bot_flow_states WHERE user_id = ?`, Number(ownerRow!.user_id));
    expect(String(flow!.state)).toBe('city:rename');
    world.sent.length = 0;
    await botCallback(world, TID_A, 'city:cancel');
    expect(sentTexts().join('\n')).toContain('لغو');
    const flowAfter = await first(world.db, `SELECT state FROM bot_flow_states WHERE user_id = ?`, Number(ownerRow!.user_id));
    expect(flowAfter).toBeNull();
  }, 60_000);
});
