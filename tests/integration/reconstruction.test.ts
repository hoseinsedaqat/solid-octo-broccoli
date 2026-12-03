import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STARTER_ECONOMY, RECONSTRUCTION_DEFS, reconstructionCost } from '@ww/shared';
import { all, botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

/**
 * «🏗️ بازسازی کشور» — تست یکپارچگی end-to-end:
 * آسیب فقط از جنگ/بلایای واقعی ثبت می‌شود، تعمیر فقط برای بخش آسیب‌دیدهٔ واقعی ممکن است،
 * هزینه/زمان با شدت خسارت متناسب است، تا تکمیل پروژه درآمد ملی افت دارد و پس از تکمیل به حالت عادی بازمی‌گردد.
 * ساخت پروژه‌ها آنی است (BUILD_SPEED=0) — همان مسیر کدِ پروژهٔ معمولی.
 */
let world: World;
const TID = 990_201;      // بازیکن اصلی
const TID_OTHER = 990_202; // بازیکن دوم — نباید بتواند کشور دیگری را تعمیر کند
const TID_ADMIN = 777;
let nation = 0;
let otherNation = 0;
let token = '';
let otherToken = '';
let factoryIncomeBeforeDisaster = 0;

const sentTexts = () =>
  world.sent
    .filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText')
    .map((s) => String(s.payload.text ?? ''));

beforeAll(async () => {
  world = await createWorld({ adminIds: String(TID_ADMIN), env: { BUILD_SPEED: '0', TELEGRAM_CHANNEL_ID: '@TestChan' } });
  nation = await onboardViaBot(world, TID, 'بازیافستان', 'آرش');
  otherNation = await onboardViaBot(world, TID_OTHER, 'سالم‌آباد', 'سارا');
  token = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID } })).json.token;
  otherToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: TID_OTHER } })).json.token;
  factoryIncomeBeforeDisaster = Number((await world.api('GET', '/api/player/economy', { token })).json.economy.factoryIncome);
}, 240_000);

afterAll(async () => {
  await world.dispose();
});

const getState = async (tok: string) => world.api('GET', '/api/player/reconstruction', { token: tok });

describe('🏗️ بازسازی کشور — وضعیت اولیه و دسترسی', () => {
  it('یک کشور سالم هیچ بخش قابل تعمیری ندارد و افت درآمد صفر است', async () => {
    const res = await getState(token);
    expect(res.status).toBe(200);
    expect(res.json.sites).toHaveLength(7);
    expect(res.json.sites.map((s: any) => s.category)).toEqual(RECONSTRUCTION_DEFS.map((d) => d.key));
    expect(res.json.damagedCount).toBe(0);
    expect(res.json.activeProjectCount).toBe(0);
    expect(Number(res.json.incomeFactor)).toBe(1);
    expect(Number(res.json.incomePenaltyPercent)).toBe(0);
    expect(Number(res.json.treasury)).toBe(STARTER_ECONOMY.treasury);
  });

  it('بدون توکن هیچ اطلاعاتی افشا نمی‌شود (401)', async () => {
    const res = await world.api('GET', '/api/player/reconstruction');
    expect(res.status).toBe(401);
  });

  it('بازیگری دیگر نمی‌تواند کشور من را تعمیر کند — فقط مالک، از مسیر کشور خودش', async () => {
    const res = await world.api('POST', '/api/player/reconstruction/repair', { token: otherToken, body: { category: 'factories' } });
    // کشور خودش سالم است → خطای «آسیب واقعی ندارد» (422)، نه تعمیر کشور من
    expect(res.status).toBe(422);
    expect(String(res.json?.error?.message ?? '')).toContain('آسیب واقعی ندارد');
  });

  it('تعمیر بخش سالم رد می‌شود — بازسازی فقط برای خسارت واقعی است', async () => {
    const res = await world.api('POST', '/api/player/reconstruction/repair', { token, body: { category: 'factories' } });
    expect(res.status).toBe(422);
    expect(String(res.json?.error?.message ?? '')).toContain('آسیب واقعی ندارد');
    const projects = await all(world.db, `SELECT id FROM nation_repair_projects WHERE nation_id = ?`, nation);
    expect(projects).toHaveLength(0);
  });

  it('دستهٔ نامعتبر بازسازی رد می‌شود', async () => {
    const res = await world.api('POST', '/api/player/reconstruction/repair', { token, body: { category: 'castle' } });
    expect(res.status).toBe(422);
  });
});

describe('🌪️ ثبت خسارت از فاجعهٔ واقعی', () => {
  it('زلزلهٔ شدت ۵ باعث خسارت ساختاری واقعی در همهٔ هفت دسته می‌شود', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:disasters');
    await botCallback(world, TID_ADMIN, 'adm:disaster:type:earthquake');
    await botText(world, TID_ADMIN, String(nation));
    await botText(world, TID_ADMIN, '5');
    await botCallback(world, TID_ADMIN, lastInlineCallback(world, 'admconfirm:yes:', TID_ADMIN));
    expect(sentTexts().some((t) => t.includes('اعمال شد'))).toBe(true);

    const sites = await all<{ category: string; damage_percent: number; source: string }>(
      world.db,
      `SELECT category, damage_percent, source FROM nation_damage_sites WHERE nation_id = ?`,
      nation,
    );
    expect(sites.length).toBeGreaterThanOrEqual(7);
    for (const s of sites) {
      expect(s.source).toBe('disaster');
      expect(Number(s.damage_percent)).toBeGreaterThan(0);
      expect(Number(s.damage_percent)).toBeLessThanOrEqual(100);
    }

    const res = await getState(token);
    expect(res.json.damagedCount).toBeGreaterThanOrEqual(7);
    expect(Number(res.json.incomeFactor)).toBeLessThan(1);
    expect(Number(res.json.incomePenaltyPercent)).toBeGreaterThan(0);
    const factories = res.json.sites.find((s: any) => s.category === 'factories');
    expect(Number(factories.damagePercent)).toBeGreaterThan(0);
    expect(Number(factories.repairCost)).toBe(reconstructionCost(RECONSTRUCTION_DEFS.find((d) => d.key === 'factories')!.fullCost, Number(factories.damagePercent)));
  });

  it('تا تکمیل بازسازی، درآمد ملی واقعاً افت می‌کند', async () => {
    const economy = await world.api('GET', '/api/player/economy', { token });
    expect(economy.status).toBe(200);
    // درآمد کارخانه‌ها با ضریب خسارت مقیاس می‌شود — نیمی از نرخ می‌شود نه کامل
    const factories = await first<{ damage_percent: number }>(world.db, `SELECT damage_percent FROM nation_damage_sites WHERE nation_id = ? AND category = 'factories'`, nation);
    expect(Number(factories!.damage_percent)).toBeGreaterThan(0);
    expect(factoryIncomeBeforeDisaster).toBeGreaterThan(0);
    expect(Number(economy.json.economy.factoryIncome)).toBeLessThan(factoryIncomeBeforeDisaster);
  });
});

describe('🏗️ بازسازی و ترمیم کشور — تعمیر واقعی', () => {
  it('پروژهٔ هم‌زمان برای همان بخش مانع تعمیر دوباره می‌شود (409)', async () => {
    const state = await getState(token);
    const hospitals = state.json.sites.find((s: any) => s.category === 'hospitals');
    const pct = Number(hospitals.damagePercent);
    expect(pct).toBeGreaterThan(0);
    const now = Math.floor(Date.now() / 1000);
    await run(
      world.db,
      `INSERT INTO nation_repair_projects (id, nation_id, category, damage_percent, cost, status, started_at, completes_at)
       VALUES ('fake-in-progress-test', ?, 'hospitals', ?, 1000, 'in_progress', ?, ?)`,
      nation, pct, now, now + 99_999,
    );
    const res = await world.api('POST', '/api/player/reconstruction/repair', { token, body: { category: 'hospitals' } });
    expect(res.status).toBe(409);
    expect(String(res.json?.error?.message ?? '')).toContain('در جریان');
    // پاکسازی ردیف آزمایشی تا بقیهٔ مسیرها اجرا شوند
    await run(world.db, `DELETE FROM nation_repair_projects WHERE id = 'fake-in-progress-test'`);
  });

  it('بازیگری با خزانهٔ خالی نمی‌تواند تعمیر کند (422 موجودی ناکافی)', async () => {
    const treasuryBefore = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nation))!.treasury);
    await run(world.db, `UPDATE nations SET treasury = 1 WHERE id = ?`, nation);
    const res = await world.api('POST', '/api/player/reconstruction/repair', { token, body: { category: 'roads' } });
    expect(res.status).toBe(422);
    expect(String(res.json?.error?.message ?? '')).toContain('ناکافی');
    await run(world.db, `UPDATE nations SET treasury = ? WHERE id = ?`, treasuryBefore, nation);
  });

  it('تعمیر کارخانه‌ها: مبلغ متناسب با خسارت از خزانه کم و پروژه ثبت می‌شود', async () => {
    const before = await getState(token);
    const factories = before.json.sites.find((s: any) => s.category === 'factories');
    const pct = Number(factories.damagePercent);
    const expected = reconstructionCost(RECONSTRUCTION_DEFS.find((d) => d.key === 'factories')!.fullCost, pct);
    const treasuryBefore = Number(before.json.treasury);

    const res = await world.api('POST', '/api/player/reconstruction/repair', { token, body: { category: 'factories' } });
    expect(res.status).toBe(200);
    expect(res.json.completed).toBe(true); // BUILD_SPEED=0 → همین‌جا تکمیل شد
    expect(Number(res.json.cost)).toBe(expected);
    expect(Number(res.json.treasury)).toBe(treasuryBefore - expected);

    const site = await first<{ damage_percent: number }>(
      world.db,
      `SELECT damage_percent FROM nation_damage_sites WHERE nation_id = ? AND category = 'factories'`,
      nation,
    );
    expect(Number(site!.damage_percent)).toBe(0);

    const txn = await first<{ amount: number; reference_type: string }>(
      world.db,
      `SELECT amount, reference_type FROM transactions WHERE nation_id = ? AND reference_type = 'reconstruction' ORDER BY id DESC LIMIT 1`,
      nation,
    );
    expect(txn).toBeTruthy();
    expect(Number(txn!.amount)).toBe(-expected);

    // هزینهٔ صفر برای بخش سالم = تقلب؛ پروژه باید completed ثبت شده باشد
    const completed = await first<{ c: number }>(
      world.db,
      `SELECT COUNT(*) AS c FROM nation_repair_projects WHERE nation_id = ? AND category = 'factories' AND status = 'completed'`,
      nation,
    );
    expect(Number(completed!.c)).toBe(1);
  });

  it('بازسازی همهٔ بخش‌های باقی‌مانده؛ افت درآمد کاملاً برطرف می‌شود', async () => {
    // تا وقتی زیانی باقی است تعمیر کن (حداکثر ۱۰ تکرار — محافظتی)
    for (let i = 0; i < 10; i++) {
      const state = await getState(token);
      const targets = state.json.sites.filter((s: any) => s.damaged && !s.activeProjectId);
      if (targets.length === 0) break;
      for (const site of targets) {
        const res = await world.api('POST', '/api/player/reconstruction/repair', { token, body: { category: site.category } });
        expect(res.status).toBe(200);
        expect(res.json.completed).toBe(true);
      }
    }
    const state = await getState(token);
    expect(state.json.damagedCount).toBe(0);
    expect(Number(state.json.incomeFactor)).toBe(1);
    expect(Number(state.json.incomePenaltyPercent)).toBe(0);

    // هفت پرداخت ثبت شده (یکی در تست قبلی + شش بخش دیگر)
    const reconTxns = await all<{ id: number }>(
      world.db,
      `SELECT id FROM transactions WHERE nation_id = ? AND reference_type = 'reconstruction'`,
      nation,
    );
    expect(reconTxns.length).toBe(7);

    // حسابرسی تکمیل ثبت شده است
    const audits = await all<{ id: number }>(
      world.db,
      `SELECT id FROM audit_logs WHERE target_type = 'nation' AND target_id = ? AND action = 'reconstruction.complete'`,
      nation,
    );
    expect(audits.length).toBeGreaterThanOrEqual(7);
  });
});

describe('🤖 مسیر ربات — مدیریت کشور', () => {
  it('منوی مدیریت کشور دکمهٔ بازسازی کشور را دارد', async () => {
    world.sent.length = 0;
    await botText(world, TID, '🛡️ مدیریت کشور');
    const markup = world.sent.find((s) => s.method === 'sendMessage' && (s.payload.reply_markup as { inline_keyboard?: unknown } | undefined)?.inline_keyboard);
    const inlineText = ((markup?.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string }[][] }).inline_keyboard?.flat().map((b) => b.text) ?? [];
    expect(inlineText.some((t) => t.includes('بازسازی کشور'))).toBe(true);
  });

  it('«🏗️ بازسازی کشور» صفحهٔ بازسازی با هفت دکمه را باز می‌کند و کشور سالم همه «سالم» است', async () => {
    world.sent.length = 0;
    await botCallback(world, TID_OTHER, 'mgr:rebuild');
    const card = world.sent.find((s) => s.method === 'editMessageText' && String(s.payload.text ?? '').includes('بازسازی و ترمیم کشور'));
    expect(card).toBeTruthy();
    const buttons = ((card!.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string; callback_data?: string }[][] }).inline_keyboard?.flat() ?? [];
    // هفت دکمهٔ دسته‌بندی با عبارت‌های کاربر
    for (const needle of ['بازسازی شهرها', 'ترمیم بیمارستان‌ها', 'بازسازی کارخانه‌ها', 'ترمیم جاده‌ها', 'ترمیم نیروگاه‌ها', 'احیای زمین‌های کشاورزی', 'بازسازی زیرساخت‌ها']) {
      expect(buttons.some((b) => String(b.text).includes(needle))).toBe(true);
    }
    // کشور بازیکن دوم سالم است → هیچ دکمهٔ تعمیری فعال نیست
    expect(buttons.every((b) => b.callback_data === 'noop' || String(b.callback_data).startsWith('rcb:home') || String(b.callback_data).startsWith('mgr:home') || String(b.callback_data) === 'm')).toBe(true);
    // افت درآمد صفر
    expect(String(card!.payload.text ?? '')).toContain('0٪');
  });

  it('پس از فاجعهٔ واقعی، دکمه‌ها فعال می‌شوند و مسیر تأیید → تعمیر کار می‌کند', async () => {
    // به کشور بازیکن اول فاجعه بزن (بازیکن دوم هم می‌توانست اما مالک اول کشور او است)
    world.sent.length = 0;
    await botCallback(world, TID_ADMIN, 'adm:disasters');
    await botCallback(world, TID_ADMIN, 'adm:disaster:type:flood');
    await botText(world, TID_ADMIN, String(nation));
    await botText(world, TID_ADMIN, '5');
    await botCallback(world, TID_ADMIN, lastInlineCallback(world, 'admconfirm:yes:', TID_ADMIN));
    expect(sentTexts().some((t) => t.includes('اعمال شد'))).toBe(true);

    world.sent.length = 0;
    await botCallback(world, TID, 'mgr:rebuild');
    const card = world.sent.find((s) => s.method === 'editMessageText' && String(s.payload.text ?? '').includes('بازسازی و ترمیم کشور'));
    const buttons = ((card!.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string; callback_data?: string }[][] }).inline_keyboard?.flat() ?? [];
    const repairButton = buttons.find((b) => String(b.callback_data).startsWith('rcb:ask:'));
    expect(repairButton).toBeTruthy();

    // صفحهٔ تأیید هزینه و زمان را نشان می‌دهد
    const category = String(repairButton!.callback_data!).split(':')[2]!;
    world.sent.length = 0;
    await botCallback(world, TID, `rcb:ask:${category}`);
    expect(sentTexts().join('\n')).toContain('شدت خسارت');
    expect(sentTexts().join('\n')).toContain('هزینهٔ تعمیر');

    // تعمیر با موفقیت انجام می‌شود (BUILD_SPEED=0 → آنی)
    world.sent.length = 0;
    await botCallback(world, TID, `rcb:go:${category}`);
    expect(sentTexts().join('\n')).toContain('بازسازی');
    const site = await first<{ damage_percent: number }>(
      world.db,
      `SELECT damage_percent FROM nation_damage_sites WHERE nation_id = ? AND category = ?`,
      nation,
      category,
    );
    expect(Number(site!.damage_percent)).toBe(0);
  });
});
