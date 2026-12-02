import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';

let world: World; let nation = 0; let other = 0; let adminToken = '';
const ADMIN = 998_001, PLAYER = 998_002, OTHER = 998_003, SECONDARY = 998_004;
const before = async () => Number((await first<any>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nation))!.treasury);
const counts = async () => new Map((await all<any>(world.db, `SELECT t.code, COALESCE(i.quantity,0) AS qty FROM equipment_templates t LEFT JOIN nation_inventory i ON i.template_id = t.id AND i.nation_id = ?`, nation)).map((r) => [r.code, Number(r.qty)]));
const recipientTexts = () => world.sent.filter((m) => m.method === 'sendMessage' && Number(m.payload.chat_id) === PLAYER && String(m.payload.text).includes('پک برای کشور شما ثبت شد'));
const publicMessages = () => world.sent.filter((m) => m.method === 'sendMessage' && String(m.payload.chat_id) === '@PackTest');

beforeAll(async () => {
  world = await createWorld({ adminIds: `${ADMIN},${SECONDARY}`, env: { TELEGRAM_CHANNEL_ID: '@PackTest' } });
  nation = await onboardViaBot(world, PLAYER, 'دریافتستان', 'دریا');
  other = await onboardViaBot(world, OTHER, 'همسایه', 'سام');
  await botText(world, ADMIN, '/start admin'); await botText(world, SECONDARY, '/start admin');
  adminToken = (await world.login(ADMIN)).token;
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('پک مدیر: محتوای واقعی، ثبت اتمیک و اعلان خصوصی', () => {
  it('سه گزینه موجودند و نقره‌ای و اقتصادی بدون تنظیم قابل ارسال نیستند', async () => {
    await botCallback(world, ADMIN, 'adm:home'); expect(lastInlineCallback(world, 'adm:packs', ADMIN)).toBe('adm:packs');
    await botCallback(world, ADMIN, 'adm:packs');
    for (const k of ['gold','silver','economy']) expect(lastInlineCallback(world, `adm:packs:view:${k}`, ADMIN)).toBe(`adm:packs:view:${k}`);
    await botCallback(world, ADMIN, `adm:packs:target:silver:${nation}`);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM admin_pack_deliveries`))!.n)).toBe(0);
    await botCallback(world, SECONDARY, `adm:packs:target:gold:${nation}`);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM admin_pack_deliveries`))!.n)).toBe(0);
  });

  it('پک طلایی همه ۱۲ قلم و ۵۰۰ میلیون واقعی را دقیقاً یک بار می‌دهد و فقط خصوصی پیام می‌فرستد', async () => {
    world.sent.length = 0;
    const cash = await before(); const prior = await counts();
    await botCallback(world, ADMIN, `adm:packs:target:gold:${nation}`);
    const yes = lastInlineCallback(world, 'adm:packs:yes:', ADMIN);
    await Promise.all([botCallback(world, ADMIN, yes), botCallback(world, ADMIN, yes)]);
    expect(await before()).toBe(cash + 500_000_000);
    const after = await counts();
    const required = { df41:100, altay:30, su57:30, electronics_factory:10, ar3:150, arrow3:80, arleigh_burke:5, ka52:30, bayraktar_tb2:40, kilo_class:15, kalibr:50, tu160:10 };
    for (const [code, qty] of Object.entries(required)) expect(after.get(code)! - (prior.get(code) ?? 0), code).toBe(qty);
    const deliveries = await all<any>(world.db, `SELECT * FROM admin_pack_deliveries WHERE nation_id = ?`, nation);
    expect(deliveries).toHaveLength(1); expect(deliveries[0].delivery_status).toBe('delivered');
    expect(JSON.parse(deliveries[0].equipment_json)).toHaveLength(12);
    expect(recipientTexts()).toHaveLength(1); expect(publicMessages()).toHaveLength(0);
    const text = String(recipientTexts()[0]!.payload.text);
    for (const name of ['Ka-52', 'Tu-160', 'Su-57', 'AR-3', 'Arrow-3']) expect(text).toContain(name);
    await runCron(world, adminToken, ['pack_notifications']); expect(recipientTexts()).toHaveLength(1);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM transactions WHERE nation_id = ? AND reference_type = 'admin_pack'`, nation))!.n)).toBe(1);
  });

  it('تغییر مالک پس از پیش‌نمایش باعث رد تأیید قدیمی می‌شود', async () => {
    const prior = await before();
    const oldOwner = Number((await first<any>(world.db, `SELECT owner_user_id FROM nations WHERE id = ?`, nation))!.owner_user_id);
    const newOwner = Number((await first<any>(world.db, `SELECT owner_user_id FROM nations WHERE id = ?`, other))!.owner_user_id);
    await botCallback(world, ADMIN, `adm:packs:target:gold:${nation}`);
    const yes = lastInlineCallback(world, 'adm:packs:yes:', ADMIN);
    const count = Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM admin_pack_deliveries`))!.n);
    await run(world.db, `UPDATE nations SET owner_user_id = ? WHERE id = ?`, newOwner, nation);
    await botCallback(world, ADMIN, yes);
    expect(await before()).toBe(prior);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM admin_pack_deliveries`))!.n)).toBe(count);
    await run(world.db, `UPDATE nations SET owner_user_id = ? WHERE id = ?`, oldOwner, nation);
  });

  it('خطای ثبت دفتر کل کل پک را برمی‌گرداند و پس از رفع خطا همان تأیید قابل تلاش است', async () => {
    const cash = await before(); const prior = await counts(); const count = (await all(world.db, `SELECT id FROM admin_pack_deliveries WHERE nation_id = ?`, nation)).length;
    await botCallback(world, ADMIN, `adm:packs:target:gold:${nation}`); const yes = lastInlineCallback(world, 'adm:packs:yes:', ADMIN);
    await run(world.db, `CREATE TRIGGER test_pack_abort BEFORE INSERT ON transactions WHEN NEW.reference_type = 'admin_pack' BEGIN SELECT RAISE(ABORT, 'test'); END`);
    world.sent.length = 0; await botCallback(world, ADMIN, yes);
    expect(await before()).toBe(cash); expect((await counts()).get('altay')).toBe(prior.get('altay'));
    expect(await all(world.db, `SELECT id FROM admin_pack_deliveries WHERE nation_id = ?`, nation)).toHaveLength(count); expect(recipientTexts()).toHaveLength(0);
    await run(world.db, `DROP TRIGGER test_pack_abort`);
    await botCallback(world, ADMIN, yes); expect(await before()).toBe(cash + 500_000_000);
    expect((await counts()).get('altay')).toBe(prior.get('altay')! + 30);
  });

  it('پک نقره‌ای را با محتوای واقعی و تصویر تنظیم و با همان محتوا ارسال می‌کند', async () => {
    await botCallback(world, ADMIN, 'adm:packs:edit:silver');
    const input = { name: 'نقره‌ای واقعی', priceToman: 75000, money: 12345, imageUrl: 'https://example.com/p.png', equipment: [{ code: 'su57', quantity: 2 }] };
    await botText(world, ADMIN, JSON.stringify(input));
    const save = lastInlineCallback(world, 'adm:packs:edityes:', ADMIN);
    await Promise.all([botCallback(world, ADMIN, save), botCallback(world, ADMIN, save)]);
    const pack = (await first<any>(world.db, `SELECT * FROM admin_packs WHERE pack_key = 'silver'`))!;
    expect([pack.name_fa, Number(pack.price_toman), Number(pack.money), Number(pack.configured), Number(pack.version)]).toEqual(['نقره‌ای واقعی', 75000, 12345, 1, 2]);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'pack.configure'`))!.n)).toBe(1);
    const cash = await before(); const prior = await counts(); world.sent.length = 0;
    await botCallback(world, ADMIN, `adm:packs:target:silver:${nation}`);
    await botCallback(world, ADMIN, lastInlineCallback(world, 'adm:packs:yes:', ADMIN));
    expect(await before()).toBe(cash + 12345); expect((await counts()).get('su57')).toBe(prior.get('su57')! + 2);
    const photos = world.sent.filter((m) => m.method === 'sendPhoto' && Number(m.payload.chat_id) === PLAYER);
    expect(photos).toHaveLength(1); expect(photos[0]!.payload.photo).toBe(input.imageUrl);
    expect(recipientTexts()).toHaveLength(1); expect(String(recipientTexts()[0]!.payload.text)).toContain('12,345'); expect(publicMessages()).toHaveLength(0);
  });

  it('قطع مبهم پیام خصوصی تکرار خودکار ندارد و پس از بررسی مدیر قابل ارسال مجدد است', async () => {
    world.sent.length = 0;
    await botCallback(world, ADMIN, `adm:packs:target:gold:${nation}`);
    const yes = lastInlineCallback(world, 'adm:packs:yes:', ADMIN);
    world.failNextTelegram('sendMessage', PLAYER, 'disconnect');
    await botCallback(world, ADMIN, yes);
    const delivery = (await first<any>(world.db, `SELECT id, delivery_status FROM admin_pack_deliveries WHERE nation_id = ? ORDER BY rowid DESC LIMIT 1`, nation))!;
    expect(delivery.delivery_status).toBe('unknown'); expect(recipientTexts()).toHaveLength(1);
    await runCron(world, adminToken, ['pack_notifications']); expect(recipientTexts()).toHaveLength(1);
    await botCallback(world, ADMIN, `adm:packs:rv:absent:${delivery.id}`);
    expect(recipientTexts()).toHaveLength(2);
    expect((await first<any>(world.db, `SELECT delivery_status FROM admin_pack_deliveries WHERE id = ?`, delivery.id))!.delivery_status).toBe('delivered');
    expect(publicMessages()).toHaveLength(0);
  });

  it('پک سفارشی با اطلاعات ناقص یا قالب ناموجود ذخیره نمی‌شود', async () => {
    const count = Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM admin_packs`))!.n);
    await botCallback(world, ADMIN, 'adm:packs:new');
    await botText(world, ADMIN, JSON.stringify({ name:'بدون محتوا', money:0, priceToman:0, imageUrl:null, equipment:[] }));
    await botText(world, ADMIN, JSON.stringify({ name:'غلط', money:0, priceToman:0, imageUrl:null, equipment:[{code:'not_real',quantity:1}] }));
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS n FROM admin_packs`))!.n)).toBe(count);
  });
});
