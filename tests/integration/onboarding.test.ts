import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EQUIPMENT_CATEGORIES, STARTER_ECONOMY, STARTER_PACK } from '@ww/shared';
import { all, createWorld, first, onboardViaBot, botText, botCallback, type World } from '../helpers/harness';

let world: World;

beforeAll(async () => {
  world = await createWorld({ adminIds: '777, 778', env: { TELEGRAM_WEBHOOK_SECRET: 'test-hook-secret' } });
}, 180_000);

afterAll(async () => {
  await world.dispose();
});

const lastMarkup = () => {
  const msgs = world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText');
  const last = msgs[msgs.length - 1];
  return (last?.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string; callback_data?: string }[][] };
};
const lastInlineLabels = () => (lastMarkup().inline_keyboard ?? []).flat().map((b) => String(b.text ?? ''));

const sentTexts = () => world.sent.filter((s) => s.method === 'sendMessage' || s.method === 'editMessageText').map((s) => String(s.payload.text ?? ''));

describe('bot onboarding (the real /start flow, offline)', () => {
  it('answers /start with the 4-tier country picker (nothing is registered yet)', async () => {
    await botText(world, 900_001, '/start');
    const texts = sentTexts();
    expect(texts.some((t) => t.includes('نوع کشور خود را انتخاب کنید'))).toBe(true);
    const labels = lastInlineLabels();
    for (const needle of ['کشورهای VIP', 'کشورهای متوسط', 'کشورهای معمولی', 'گروهک']) {
      expect(labels.some((l) => l.includes(needle))).toBe(true);
    }
    // هنوز کشوری ساخته نشده و هیچ جریانی در D1 ذخیره نشده
    expect(await first(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_001)`)).toBeNull();
  });

  it('shows the 10 main menu buttons (persistent keyboard + Mini App launcher)', async () => {
    await onboardViaBot(world, 900_010, 'دشت مارال', 'یاران', 5);
    world.sent.length = 0;
    await botText(world, 900_010, '/menu');
    const markups = world.sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => (s.payload.reply_markup ?? {}) as { keyboard?: { text: string }[][]; inline_keyboard?: { text: string; web_app?: unknown; url?: string }[][] });
    const labels = markups.flatMap((m) => (m.keyboard ?? []).flat().map((b) => String(b.text ?? '')));
    // every main menu entry must be tappable («ساخت و ساز» و «رتبه‌بندی قدرت‌های جهان» جای «آمار» و «تنظیمات» را گرفتند)
    for (const needle of ['مدیریت کشور', 'دارایی', 'خرید تجهیزات', 'حمله', 'دفاع', 'جوایز روزانه', 'بیانیه‌ها', 'ساخت و ساز', 'رتبه‌بندی کشورها', 'بانک مرکزی']) {
      expect(labels.some((l) => l.includes(needle))).toBe(true);
    }
    const inline = markups.flatMap((m) => (m.inline_keyboard ?? []).flat());
    expect(inline.some((b) => Boolean(b.web_app) || Boolean(b.url))).toBe(true); // Mini App launcher
  });

  it('country management opens the in-chat management hub with inline sections', async () => {
    await onboardViaBot(world, 900_030, 'دشت کیپد', 'سارا', 2);
    world.sent.length = 0;
    await botText(world, 900_030, '🛡️ مدیریت کشور');
    const markups = world.sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => (s.payload.reply_markup ?? {}) as { keyboard?: { text: string }[][]; inline_keyboard?: { text: string }[][] });
    const inlineText = markups.flatMap((m) => (m.inline_keyboard ?? []).flat().map((b) => b.text));
    for (const needle of ['اقتصاد', 'منابع', 'صنایع', 'ساخت', 'ارتش', 'انبار', 'جمعیت', 'امنیت']) {
      expect(inlineText.some((t) => t.includes(needle))).toBe(true);
    }
  });

  it('the purchase keypad installs from «🛒 خرید تجهیزات»; category taps open the in-bot shop card', async () => {
    await onboardViaBot(world, 900_031, 'دشت کیپد دو', 'سارا2', 2);
    world.sent.length = 0;
    await botText(world, 900_031, '🛒 خرید تجهیزات');
    const markups = world.sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => (s.payload.reply_markup ?? {}) as { keyboard?: { text: string }[][]; inline_keyboard?: { text: string }[][] });
    // the marketplace page itself, and the keypad entry message with all 18 purchase buttons
    const keypad = markups.find((m) => (m.keyboard ?? []).flat().some((b) => b.text === 'خرید تانک'));
    expect(keypad).toBeTruthy();
    const keys = (keypad!.keyboard ?? []).flat().map((b) => b.text);
    expect(keys).toHaveLength(EQUIPMENT_CATEGORIES.length + 1); // 18 categories + بازگشت
    expect(keys).toContain('⬅️ بازگشت به منوی اصلی');
    expect(sentTexts().some((t) => t.includes('خب، حالا چه کاری برای انجام بدم'))).toBe(true);

    world.sent.length = 0;
    await botText(world, 900_031, 'خرید تانک');
    const card = world.sent.find((s) => s.method === 'sendMessage');
    const inline = ((card?.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string }[][] }).inline_keyboard ?? [];
    expect(inline.flat().some((b) => /Abrams|Leopard/.test(String(b.text)))).toBe(true);

    // back to the main menu restores the regular player keypad
    world.sent.length = 0;
    await botText(world, 900_030, '⬅️ بازگشت به منوی اصلی');
    const back = world.sent
      .filter((s) => s.method === 'sendMessage')
      .map((s) => (s.payload.reply_markup ?? {}) as { keyboard?: { text: string }[][] });
    expect(back.some((m) => (m.keyboard ?? []).flat().some((b) => String(b.text).includes('دارایی')))).toBe(true);

    // «سایر بخش‌ها» exposes the remaining pages of the design document
    world.sent.length = 0;
    await botCallback(world, 900_030, 'm:more');
    const more = world.sent
      .filter((s) => s.method === 'editMessageText')
      .map((s) => (s.payload.reply_markup ?? {}) as { inline_keyboard?: { text: string; callback_data?: string }[][] });
    expect(more.some((m) => (m.inline_keyboard ?? []).flat().some((b) => b.callback_data === 'nav:diplomacy'))).toBe(true);
  });

  it('lists the 13 regular countries with two tiers of exclusivity and claims سوئد for 900_002', async () => {
    await botText(world, 900_002, '/start');
    world.sent.length = 0;
    await botCallback(world, 900_002, 'tier:regular');
    const labels = lastInlineLabels();
    // هر گزینهٔ معمولی که در DB هنوز آزاد است باید در فهرست دیده شود (همه‌شان «همین حالا» فهرست می‌شوند چون
    // تست‌های دیگر در این فایل ممکن است بعضی را گرفته باشند)
    const available = await all<{ name_fa: string }>(world.db, `SELECT name_fa FROM nation_catalog WHERE tier = 'regular' AND owner_user_id IS NULL`);
    expect(available.length).toBeGreaterThan(0);
    for (const row of available) {
      expect(labels.some((l) => l.includes(row.name_fa))).toBe(true);
    }
    expect(labels.some((l) => l.includes('بازگشت'))).toBe(true);
    // تأیید → ساخت کشور با همان مشخصات کاتالوگ + بستهٔ اولیه
    await botCallback(world, 900_002, 'pick:reg_swe');
    expect(lastInlineLabels().some((l) => l.includes('تأیید و ثبت نهایی'))).toBe(true);
    await botCallback(world, 900_002, 'claim:reg_swe');
    const texts = sentTexts();
    expect(texts.some((t) => t.includes('کشور شما با موفقیت ثبت شد'))).toBe(true);

    const nation = await first<any>(world.db, `SELECT * FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_002)`);
    expect(nation.name).toBe('سوئد');
    expect(nation.catalog_key).toBe('reg_swe');
    expect(nation.flag).toBe('🇸🇪');
    expect(Number(nation.treasury)).toBe(STARTER_ECONOMY.treasury);
    expect(Number(nation.last_income_cycle)).toBe(-1);
    expect(Number(nation.income_anchor_at)).toBeGreaterThan(0);

    const inv = await all<any>(world.db, `SELECT i.quantity, t.code, t.name_fa FROM nation_inventory i JOIN equipment_templates t ON t.id = i.template_id WHERE i.nation_id = ?`, nation.id);
    expect(inv).toHaveLength(Object.values(STARTER_PACK).reduce((n, items) => n + items.length, 0));

    const econ = await first<any>(world.db, `SELECT * FROM nation_economy WHERE nation_id = ?`, nation.id);
    expect(Number(econ.factory_income)).toBe(STARTER_ECONOMY.factoryIncome);
    expect(Number(econ.mine_income)).toBe(STARTER_ECONOMY.mineIncome);
    expect(Number(econ.gross_income)).toBe(STARTER_ECONOMY.factoryIncome + STARTER_ECONOMY.mineIncome);

    const tx = await first<any>(world.db, `SELECT * FROM transactions WHERE nation_id = ? AND type = 'starter_grant'`, nation.id);
    expect(Number(tx!.amount)).toBe(STARTER_ECONOMY.treasury);
    expect(tx!.idempotency_key).toBe(`starter:${nation.id}`);

    // کاتالوگ: سوئد دیگر در فهرست بازیکنان دیگر دیده نمی‌شود
    const owned = await first<{ owner_user_id: number }>(world.db, `SELECT owner_user_id FROM nation_catalog WHERE key = 'reg_swe'`);
    expect(Number(owned!.owner_user_id)).toBe(nation.owner_user_id);
  });

  it('claims the next free catalog option for a second player (separate catalog slot)', async () => {
    // تست‌های قبلی ممکن است چند گزینهٔ معمولی را گرفته باشند؛ هر گزینهٔ آزاد را انتخاب و ادعا می‌کنیم
    const free = await first<{ key: string; name_fa: string }>(
      world.db,
      `SELECT key, name_fa FROM nation_catalog WHERE tier = 'regular' AND owner_user_id IS NULL ORDER BY sort_order ASC LIMIT 1`,
    );
    expect(free).toBeTruthy();
    await botText(world, 900_003, '/start');
    await botCallback(world, 900_003, 'tier:regular');
    await botCallback(world, 900_003, `claim:${free!.key}`);
    const nation = await first<any>(world.db, `SELECT * FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_003)`);
    expect(nation.name).toBe(free!.name_fa);
    expect(nation.catalog_key).toBe(free!.key);
  });

  it('hides claimed countries from later players and rejects their claim', async () => {
    await botText(world, 900_004, '/start');
    world.sent.length = 0;
    await botCallback(world, 900_004, 'tier:regular');
    // سوئد قبلاً گرفته شده → در فهرست نیست
    expect(lastInlineLabels().some((l) => l.includes('سوئد'))).toBe(false);
    // و حتی ثبت دستی هم رد می‌شود
    await botCallback(world, 900_004, 'claim:reg_swe');
    expect(sentTexts().some((t) => t.includes('قبلاً توسط بازیکن دیگری انتخاب شده'))).toBe(true);
    expect(await first(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_004)`)).toBeNull();
  });

  it('does not reserve a country before the player taps «تأیید و ثبت نهایی»', async () => {
    await botText(world, 900_007, '/start');
    await botCallback(world, 900_007, 'tier:regular');
    const free = await first<{ key: string }>(world.db, `SELECT key FROM nation_catalog WHERE tier = 'regular' AND owner_user_id IS NULL ORDER BY sort_order ASC LIMIT 1`);
    expect(free).toBeTruthy();
    await botCallback(world, 900_007, `pick:${free!.key}`);
    const row = await first<{ owner_user_id: number | null }>(world.db, `SELECT owner_user_id FROM nation_catalog WHERE key = ${`'${free!.key}'`}`);
    expect(row!.owner_user_id).toBeNull();
    expect(await first(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_007)`)).toBeNull();
  });

  it('shows all 6 groups with an independent info page and claims one like a country', async () => {
    await botText(world, 900_005, '/start');
    world.sent.length = 0;
    await botCallback(world, 900_005, 'tier:group');
    const labels = lastInlineLabels();
    for (const g of ['داعش', 'طالبان', 'حماس', 'بوکوحرام', 'حزب‌الله', 'القاعده']) {
      expect(labels.some((l) => l.includes(g))).toBe(true);
    }
    await botCallback(world, 900_005, 'pick:grp_hamas');
    const info = sentTexts().find((t) => t.includes('حماس'));
    expect(info).toBeTruthy();
    expect(info!).toContain('گروهک');
    expect(info!).toContain('سیستم مستقل');
    await botCallback(world, 900_005, 'claim:grp_hamas');
    const nation = await first<any>(world.db, `SELECT * FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_005)`);
    expect(nation.name).toBe('حماس');
    expect(nation.catalog_key).toBe('grp_hamas');
    expect(String(nation.flag)).toBe('🟢');
    expect(sentTexts().some((t) => t.includes('کشور شما با موفقیت ثبت شد'))).toBe(true);
  });

  it('shows VIP countries with toman prices and payment instructions but never auto-assigns them', async () => {
    await botText(world, 900_006, '/start');
    world.sent.length = 0;
    await botCallback(world, 900_006, 'tier:vip');
    const list = sentTexts().find((t) => t.includes('کشورهای VIP'));
    expect(list).toBeTruthy();
    const labels = lastInlineLabels();
    expect(labels.some((l) => l.includes('آمریکا') && l.includes('۸۰٬۰۰۰'))).toBe(true);
    expect(labels.some((l) => l.includes('هند') && l.includes('۵۰٬۰۰۰'))).toBe(true);
    await botCallback(world, 900_006, 'vipbuy:vip_ind');
    const purchase = sentTexts().find((t) => t.includes('خرید کشور هند'));
    expect(purchase).toBeTruthy();
    expect(purchase!).toContain('۵۰٬۰۰۰ تومان');
    expect(purchase!).toContain('@Reza_78991');
    // حتی اگر کسی callback تأیید VIP را جعل کند، بدون تأیید مدیر ثبت نمی‌شود
    await botCallback(world, 900_006, 'claim:vip_ind');
    expect(sentTexts().some((t) => t.includes('VIP'))).toBe(true);
    expect(await first(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_006)`)).toBeNull();
    const vip = await first<{ owner_user_id: number | null }>(world.db, `SELECT owner_user_id FROM nation_catalog WHERE key = 'vip_ind'`);
    expect(vip!.owner_user_id).toBeNull();
  });

  it('ignores a replayed webhook update (dedupe by update_id)', async () => {
    const before = world.sent.length;
    const update = { update_id: 555_001, message: { message_id: 1, from: { id: 900_006, username: 'x' }, chat: { id: 900_006, type: 'private' }, text: '/help', date: 1 } };
    await world.telegramUpdate(update);
    const afterFirst = world.sent.length;
    await world.telegramUpdate(update);
    expect(world.sent.length).toBe(afterFirst); // second delivery produced nothing
    expect(afterFirst).toBeGreaterThan(before);
  });
});

describe('authentication & initData validation', () => {
  it('accepts a correctly signed initData payload and issues a bearer token', async () => {
    const initData = await world.signedInitData({ id: 900_002, username: 'persia', first_name: 'Reza' });
    const res = await world.api('POST', '/api/auth/session', { body: { initData } });
    expect(res.status).toBe(200);
    expect(res.json.token).toBeTruthy();
    expect(res.json.nations?.length ?? 0).toBeGreaterThanOrEqual(1);
    const me = await world.api('GET', '/api/auth/me', { token: res.json.token });
    expect(me.status).toBe(200);
    expect(me.json.telegramId).toBe(900_002);
    expect(me.json.role).toBe('player');
    expect(me.json.isPrimaryAdmin).toBe(false);
  });

  it('rejects a tampered hash and a stale auth_date', async () => {
    const initData = await world.signedInitData({ id: 900_002, username: 'persia' });
    const tampered = initData.replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64));
    const bad = await world.api('POST', '/api/auth/session', { body: { initData: tampered } });
    expect(bad.status).toBe(401);

    const stale = await world.signedInitData({ id: 900_002 }, { authDate: Math.floor(Date.now() / 1000) - 40 * 3600 });
    const staleRes = await world.api('POST', '/api/auth/session', { body: { initData: stale } });
    expect(staleRes.status).toBe(401);
  });

  it('never lets the client assert an identity without initData', async () => {
    const res = await world.api('POST', '/api/auth/session', { body: { initData: 'user={"id":777}&auth_date=1&hash=deadbeef' } });
    expect(res.status).toBe(401);
    const noAuth = await world.api('GET', '/api/player/nation');
    expect(noAuth.status).toBe(401);
  });

  it('bootstraps ADMIN_TELEGRAM_IDS into the super admin role, everyone else stays a player', async () => {
    const admin = await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 777 } });
    expect(admin.json.role).toBe('super_admin');
    const player = await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 900_002 } });
    expect(player.json.role).toBe('player');
    const rows = await all<any>(world.db, `SELECT telegram_user_id, role, is_primary_admin FROM users WHERE telegram_user_id IN (777, 900_002)`);
    expect(rows.map((r) => `${r.telegram_user_id}:${r.role}`).sort()).toEqual(['777:super_admin', '900002:player']);
    expect(rows.filter((r) => r.is_primary_admin === 1).map((r) => r.telegram_user_id)).toEqual([777]);
  });

  it('refuses a webhook that does not carry the secret token', async () => {
    const res = await world.api('POST', '/api/telegram/webhook', { body: { update_id: 1, message: { text: '/start', chat: { id: 1 }, from: { id: 1 } } } });
    expect(res.status).toBe(401);
  });

  it('reports health without leaking secrets', async () => {
    const res = await world.api('GET', '/api/health');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('test-hook-secret');
    expect(res.json.telegramBotConfigured).toBe(true);
    expect(res.text).not.toContain('123456:TEST');
  });
});

describe('player API isolation', () => {
  it('serves only the nation owned by the session, never the one named in the query', async () => {
    const a = await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 900_002 } });
    const b = await world.api('POST', '/api/auth/dev-login', { body: { telegramId: 900_003 } });
    const nationA = await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_002)`);
    const nationB = await first<{ id: number }>(world.db, `SELECT id FROM nations WHERE owner_user_id = (SELECT id FROM users WHERE telegram_user_id = 900_003)`);
    expect(nationA).not.toBeNull();
    expect(nationB).not.toBeNull();

    const natA = await world.api('GET', '/api/player/nation', { token: a.json.token });
    expect(natA.status).toBe(200);
    expect(natA.json.nation.id).toBe(Number(nationA!.id));
    // a client-supplied nationId is simply ignored (it is never read by the API)
    const spoof = await world.api('GET', `/api/player/nation?nationId=${nationB!.id}`, { token: a.json.token });
    expect(spoof.json.nation.id).toBe(Number(nationA!.id));
    const spoofPatch = await world.api('PATCH', `/api/player/nation?nationId=${nationB!.id}`, { token: a.json.token, body: { leaderName: 'متجاوز' } });
    expect([200, 400].includes(spoofPatch.status)).toBe(true);
    const leaderB = await first<{ leader_name: string }>(world.db, `SELECT leader_name FROM nations WHERE id = ?`, Number(nationB!.id));
    expect(leaderB!.leader_name).not.toBe('متجاوز');

    const natB = await world.api('GET', '/api/player/nation', { token: b.json.token });
    expect(natB.json.nation.id).toBe(Number(nationB!.id));

    // economy rows only ever belong to the session nation
    const econA = await world.api('GET', '/api/player/economy', { token: a.json.token });
    expect(econA.status).toBe(200);
    expect(Number(econA.json.economy.treasury)).toBeGreaterThan(0);
    const txA = await world.api('GET', '/api/player/transactions', { token: a.json.token });
    const idsA = new Set((txA.json.rows ?? []).map((t: any) => Number(t.id)));
    const foreignTx = await first<{ id: number }>(
      world.db,
      `SELECT id FROM transactions WHERE nation_id = ? AND id NOT IN (SELECT id FROM transactions WHERE nation_id = ?)`,
      Number(nationB!.id),
      Number(nationA!.id),
    );
    expect(foreignTx).not.toBeNull();
    expect(idsA.has(Number(foreignTx!.id))).toBe(false);

    const cats = await world.api('GET', '/api/shop/categories', { token: a.json.token });
    expect(cats.json.categories).toHaveLength(EQUIPMENT_CATEGORIES.length);
    const tanks = await world.api('GET', '/api/shop/category/tanks', { token: a.json.token });
    expect(tanks.json.items.length).toBeGreaterThan(0);
    expect(tanks.json.items.every((i: any) => typeof i.ownedQuantity === 'number' && typeof i.templateId === 'number')).toBe(true);
    // nothing is purchasable before the admin sets a price (no invented prices)
    expect(tanks.json.items.every((i: any) => i.price === null ? i.purchasable === false && i.disabledReason.includes('قیمت') : true)).toBe(true);
  });
});
