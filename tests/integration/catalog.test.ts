import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  all,
  botCallback,
  botText,
  createWorld,
  first,
  onboardViaBot,
  run,
  type World,
} from '../helpers/harness';

/**
 * کاتالوگ کشورها/گروهک‌ها:
 *  - ثبت نهایی فقط با «تأیید و ثبت نهایی» انجام می‌شود و بازیکن دوم گزینهٔ گرفته‌شده را نمی‌بیند؛
 *  - VIP بدون تأیید مدیر هرگز اختصاص نمی‌یابد و قیمتش از پنل ادمین قابل تغییر است؛
 *  - «🚩 تعیین کشور» در پنل وب اختصاص می‌دهد و به کانال رسمی گزارش می‌کند؛
 *  - تکمیل پروژه‌های ساخت و «فتح کامل» جنگ در کانال/فید اخبار منتشر می‌شود.
 */

let world: World;
let adminToken = '';

const sentTexts = () =>
  world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));

const announcements = (title: string) =>
  all<{ title: string; body: string; kind: string; nation_id: number | null }>(
    world.db,
    `SELECT title, body, kind, nation_id FROM announcements WHERE title = ?`,
    title,
  );

const channelPosts = (titleNeedle: string) =>
  world.sent.filter((s) => s.method === 'sendMessage' && String(s.payload.chat_id ?? '') === '@Worldwar140' && String(s.payload.text ?? '').includes(titleNeedle));

beforeAll(async () => {
  world = await createWorld({ adminIds: '777', env: { BUILD_SPEED: '0' } });
  adminToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 777 } })).json.token;
}, 240_000);

afterAll(async () => {
  await world.dispose();
});

describe('💎 VIP prices (پنل ادمین)', () => {
  it('admin can read and change VIP prices; players cannot', async () => {
    const list = await world.api('GET', '/api/admin/vip-prices', { token: adminToken });
    expect(list.status).toBe(200);
    const usa = list.json.prices.find((p: any) => p.key === 'vip_usa');
    expect(Number(usa.price_toman)).toBe(80_000);

    const set = await world.api('PUT', '/api/admin/vip-prices/vip_usa', { token: adminToken, body: { priceToman: 88_000 } });
    expect(set.status).toBe(200);

    const again = await world.api('GET', '/api/admin/vip-prices', { token: adminToken });
    expect(Number(again.json.prices.find((p: any) => p.key === 'vip_usa').price_toman)).toBe(88_000);

    // بازیکن عادی دسترسی ندارد
    const playerToken = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 950_050 } })).json.token;
    const forbidden = await world.api('PUT', '/api/admin/vip-prices/vip_usa', { token: playerToken, body: { priceToman: 1 } });
    expect([401, 403]).toContain(forbidden.status);

    // برگرداندن قیمت به مقدار اولیه برای سایر تست‌ها
    await world.api('PUT', '/api/admin/vip-prices/vip_usa', { token: adminToken, body: { priceToman: 80_000 } });
  });

  it('bot shows the live VIP prices from the database', async () => {
    await botText(world, 950_051, '/start');
    world.sent.length = 0;
    await botCallback(world, 950_051, 'tier:vip');
    const labels = sentTexts().slice(-1)[0] ?? '';
    expect(labels).toContain('کشورهای VIP');
    const last = [...world.sent].reverse().find((s) => s.method === 'sendMessage' || s.method === 'editMessageText');
    const markup = (last?.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string }[][] };
    const texts = (markup.inline_keyboard ?? []).flat().map((b) => String(b.text));
    expect(texts.some((t) => t.includes('آمریکا') && t.includes('۸۰٬۰۰۰'))).toBe(true);
    expect(texts.some((t) => t.includes('فرانسه') && t.includes('۶۰٬۰۰۰'))).toBe(true);
  });
});

describe('🚩 تعیین کشور توسط مدیر (پنل وب)', () => {
  it('assigns India to a player and publishes «اختصاص کشور جدید» once in the channel', async () => {
    await botText(world, 950_001, '/start'); // فقط کاربر را می‌سازد (بدون کشور)
    world.sent.length = 0;
    const res = await world.api('POST', '/api/admin/determine-country', { token: adminToken, body: { telegramId: 950_001, countryName: 'هند' } });
    expect(res.status).toBe(200);
    expect(res.json.nationName).toBe('هند');
    expect(res.json.catalogKey).toBe('vip_ind');
    expect(res.json.channelDelivered).toBe(true);

    const nation = await first<any>(world.db, `SELECT * FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 950_001)`);
    expect(nation.name).toBe('هند');
    expect(nation.flag).toBe('🇮🇳');
    expect(String(nation.catalog_key)).toBe('vip_ind');
    expect(Number(nation.treasury)).toBeGreaterThan(0);

    // کاتالوگ: VIP هند دیگر موجود نیست
    const vip = await first<{ owner_user_id: number | null }>(world.db, `SELECT owner_user_id FROM nation_catalog WHERE key = 'vip_ind'`);
    expect(vip!.owner_user_id).not.toBeNull();

    // کانال: دقیقاً یک پیام «اختصاص کشور جدید» با نام کشور و آیدی بازیکن
    const posts = channelPosts('اختصاص کشور جدید');
    expect(posts).toHaveLength(1);
    expect(String(posts[0]!.payload.text)).toContain('هند');
    expect(String(posts[0]!.payload.text)).toContain('@u950001');

    // و خبر در فید اخبار بازی هم ثبت شده
    const feed = await announcements('اختصاص کشور جدید');
    expect(feed).toHaveLength(1);
    expect(feed[0]!.body).toContain('هند');
  });

  it('blocks a second country for the same player and a re-assignment of an already-taken option', async () => {
    // بازیکن ۹۵۰٬۰۰۱ قبلاً هند دارد
    const second = await world.api('POST', '/api/admin/determine-country', { token: adminToken, body: { telegramId: 950_001, countryName: 'چین' } });
    expect(second.status).toBe(409);

    // هند گرفته شده است
    await botText(world, 950_002, '/start');
    const claimed = await world.api('POST', '/api/admin/determine-country', { token: adminToken, body: { telegramId: 950_002, countryName: 'هند' } });
    expect(claimed.status).toBe(409);

    // خبر دوم منتشر نشده
    expect(channelPosts('اختصاص کشور جدید')).toHaveLength(1);
  });

  it('supports a custom country name outside the catalog (نیوزیلند example)', async () => {
    await botText(world, 950_003, '/start');
    const res = await world.api('POST', '/api/admin/determine-country', { token: adminToken, body: { telegramId: 950_003, countryName: 'نیوزیلند' } });
    expect(res.status).toBe(200);
    expect(res.json.catalogKey).toBeNull();
    const nation = await first<any>(world.db, `SELECT * FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 950_003)`);
    expect(nation.name).toBe('نیوزیلند');

    // و بازیکن نیوزیلند هم کشور دوم نمی‌گیرد
    const second = await world.api('POST', '/api/admin/determine-country', { token: adminToken, body: { telegramId: 950_003, countryName: 'برزیل' } });
    expect(second.status).toBe(409);

    expect(channelPosts('اختصاص کشور جدید').length).toBeGreaterThanOrEqual(2);
  });
});

describe('🏗️ پروژه‌های تکمیل‌شده در کانال اعلام می‌شوند', () => {
  it('publishes «پروژه‌ی جدید تکمیل شد!» exactly once when a build project completes', async () => {
    const nationId = await onboardViaBot(world, 950_020);
    const token = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 950_020 } })).json.token;
    world.sent.length = 0;
    const res = await world.api('POST', '/api/player/buildings', { token, body: { buildingKey: 'barracks' } });
    expect(res.status).toBe(200);

    // BUILD_SPEED=0 → پروژه همان لحظه تکمیل شده
    const feed = await announcements('پروژه‌ی جدید تکمیل شد!');
    expect(feed.length).toBeGreaterThanOrEqual(1);
    const post = feed[feed.length - 1]!;
    expect(post.body).toContain('پادگان نظامی');
    expect(post.kind).toBe('news');

    const channeled = channelPosts('پروژه‌ی جدید تکمیل شد!');
    expect(channeled.length).toBeGreaterThanOrEqual(1);
    expect(String(channeled[0]!.payload.text)).toContain('پادگان نظامی');
    expect(String(channeled[0]!.payload.text)).toContain('اقتصاد این کشور در حال رونق‌گیری است');

    void nationId;
  });
});

describe('🏴 فتح کامل یک کشور در کانال اعلام می‌شود', () => {
  it('announces «فتح کامل یک کشور!» when the attacker annihilates the defender', async () => {
    const attackerId = await onboardViaBot(world, 950_030);
    const defenderId = await onboardViaBot(world, 950_031);
    const attacker = await first<any>(world.db, `SELECT telegram_user_id FROM users u JOIN nations n ON n.owner_user_id = u.id WHERE n.id = ?`, attackerId);
    const defender = await first<any>(world.db, `SELECT name, flag FROM nations WHERE id = ?`, defenderId);
    const tokenA = (await world.api('POST', '/api/auth/dev-login', { body: { telegramId: Number(attacker!.telegram_user_id) } })).json.token;

    const propose = await world.api('POST', '/api/war/propose', { token: tokenA, body: { targetNationId: defenderId, indemnityOffered: 1000 } });
    expect(propose.status).toBe(200);
    const warId = Number(propose.json.warId);

    // نابودی حتمی مدافع: دفتر جنگ مدافع را ۱ قدرت می‌کنیم و مهاجم را ۱۰۰٬۰۰۰؛ اولین شکست مدافع = فتح کامل
    await run(world.db, `UPDATE wars SET attacker_power = 100000, defender_power = 1 WHERE id = ?`, warId);

    for (let i = 0; i < 14; i++) {
      await run(world.db, `UPDATE wars SET next_round_at = 1, started_at = 1, ends_at = 1 WHERE id = ?`, warId);
      await world.api('POST', `/api/war/${warId}/round`, { token: tokenA });
      const war = await first<{ status: string }>(world.db, `SELECT status FROM wars WHERE id = ?`, warId);
      if (war!.status === 'ended') break;
    }

    const war = await first<any>(world.db, `SELECT * FROM wars WHERE id = ?`, warId);
    expect(war.status).toBe('ended');
    expect(Number(war.winner_nation_id)).toBe(attackerId);

    const feed = await announcements('فتح کامل یک کشور!');
    expect(feed).toHaveLength(1);
    expect(feed[0]!.body).toContain(defender!.name);
    expect(feed[0]!.body).toContain('با اقتدار تمام گسترش یافت');

    const channeled = channelPosts('فتح کامل یک کشور!');
    expect(channeled).toHaveLength(1);
    expect(String(channeled[0]!.payload.text)).toContain(defender!.name);
  });
});

describe('🧺 دستهٔ پر نمایش داده می‌شود', () => {
  it('when a category is exhausted the bot replies «تمام کشورهای این دسته انتخاب شده‌اند»', async () => {
    // شش گروهک را با شش کاربر تازه می‌گیریم
    const groups = await all<{ key: string }>(world.db, `SELECT key FROM nation_catalog WHERE tier = 'group' ORDER BY sort_order ASC`);
    for (let i = 0; i < groups.length; i++) {
      const tid = 950_200 + i;
      await botText(world, tid, '/start');
      await botCallback(world, tid, `claim:${groups[i]!.key}`);
    }
    const remaining = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM nation_catalog WHERE tier = 'group' AND owner_user_id IS NULL`);
    expect(Number(remaining!.c)).toBe(0);

    const tid = 950_299;
    await botText(world, tid, '/start');
    world.sent.length = 0;
    await botCallback(world, tid, 'tier:group');
    expect(sentTexts().some((t) => t.includes('تمام کشورهای این دسته انتخاب شده‌اند'))).toBe(true);
  });
});
