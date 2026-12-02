import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { botCallback, botText, createWorld, first, onboardViaBot, run, runCron, type World } from '../helpers/harness';

let world: World;
let nationId = 0;
let token = '';
let adminToken = '';
const ADMIN = 992_001;
const PLAYER = 992_002;
const posts = () => world.sent.filter((m) => m.method === 'sendMessage' && m.payload.chat_id === '@Worldwar140' && String(m.payload.text).includes('دریافت وام جدید'));
const queue = async (id: number) => (await first<{ status: string; attempts: number; message_id: number | null }>(world.db,
  `SELECT status, attempts, message_id FROM loan_announcement_outbox WHERE loan_id = ?`, id))!;
const activeId = async () => Number((await first<{ id: number }>(world.db, `SELECT id FROM nation_loans WHERE nation_id = ? AND status = 'active'`, nationId))!.id);
const payFull = async () => expect((await world.api('POST', '/api/player/bank/loan/repay', { token })).status).toBe(200);

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN) });
  nationId = await onboardViaBot(world, PLAYER);
  await botText(world, ADMIN, '/start admin');
  token = (await world.login(PLAYER)).token;
  adminToken = (await world.login(ADMIN)).token;
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('صف پایدار اعلان وام', () => {
  it('خطای ثبت صف، وام و واریز و خبر را هم‌زمان برمی‌گرداند', async () => {
    const before = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury);
    const txBefore = Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ?`, nationId))!.c);
    await run(world.db, `CREATE TRIGGER test_loan_rollback BEFORE INSERT ON loan_announcement_outbox
                         BEGIN SELECT RAISE(ABORT, 'simulated queue failure'); END`);
    world.sent.length = 0;
    const result = await world.api('POST', '/api/player/bank/loan', { token, body: { principal: 5000 } });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury)).toBe(before);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ?`, nationId))!.c)).toBe(txBefore);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM nation_loans WHERE nation_id = ?`, nationId))!.c)).toBe(0);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM announcements WHERE loan_id IS NOT NULL`))!.c)).toBe(0);
    expect(posts()).toHaveLength(0);
    await run(world.db, `DROP TRIGGER test_loan_rollback`);
  });

  it('در ثبت هم‌زمان فقط یک وام و یک خبر ساخته و ارسال می‌شود', async () => {
    world.sent.length = 0;
    const [a, b] = await Promise.all([
      world.api('POST', '/api/player/bank/loan', { token, body: { principal: 5000 } }),
      world.api('POST', '/api/player/bank/loan', { token, body: { principal: 5000 } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect((a.status === 200 ? a : b).json.announcementStatus).toBe('delivered');
    const id = await activeId();
    expect(posts()).toHaveLength(1);
    expect(String(posts()[0]!.payload.text)).toContain(`شناسه وام: #${id}`);
    expect(await queue(id)).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM announcements WHERE loan_id = ?`, id))!.c)).toBe(1);
    await runCron(world, adminToken, ['loan_announcements']);
    await runCron(world, adminToken, ['loan_announcements']);
    expect(posts()).toHaveLength(1);
  });

  it('بکاپ انتخابی، دادهٔ وام و صف و سهم صنایع اولیه را دارد', async () => {
    const backup = await world.api('GET', '/api/admin/backup/export?tables=nation_loans,loan_announcement_outbox,nation_starter_industries', { token: adminToken });
    expect(backup.status).toBe(200);
    expect(backup.json.data.nation_loans).toHaveLength(1);
    expect(backup.json.data.loan_announcement_outbox).toHaveLength(1);
    expect(backup.json.data.nation_starter_industries.length).toBeGreaterThan(0);
  });

  it('خطای ثبت ممیزی، بازپرداخت را بدون کسر خزانه برمی‌گرداند', async () => {
    const before = Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury);
    const loan = await activeId();
    const remaining = Number((await first<{ remaining_amount: number }>(world.db, `SELECT remaining_amount FROM nation_loans WHERE id = ?`, loan))!.remaining_amount);
    await run(world.db, `CREATE TRIGGER test_repayment_rollback BEFORE INSERT ON audit_logs
                         WHEN NEW.action = 'bank.repay_loan' BEGIN SELECT RAISE(ABORT, 'simulated audit failure'); END`);
    const result = await world.api('POST', '/api/player/bank/loan/repay', { token, body: { amount: 1000 } });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nationId))!.treasury)).toBe(before);
    expect(Number((await first<{ remaining_amount: number }>(world.db, `SELECT remaining_amount FROM nation_loans WHERE id = ?`, loan))!.remaining_amount)).toBe(remaining);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE type = 'loan_repayment' AND reference_id = ?`, loan))!.c)).toBe(0);
    await run(world.db, `DROP TRIGGER test_repayment_rollback`);
  });

  it('رد صریح تلگرام وام را از بین نمی‌برد؛ صف فقط یک‌بار خبر را پس از تلاش مجدد تحویل می‌دهد', async () => {
    await payFull();
    world.sent.length = 0;
    world.failNextTelegram('sendMessage', '@Worldwar140', 'rejected');
    const loan = await world.api('POST', '/api/player/bank/loan', { token, body: { principal: 10000 } });
    expect(loan.status).toBe(200);
    expect(loan.json.announcementStatus).toBe('pending');
    const id = await activeId();
    expect(await queue(id)).toMatchObject({ status: 'pending', attempts: 1, message_id: null });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.failure).toBe('rejected');
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM announcements WHERE loan_id = ?`, id))!.c)).toBe(1);
    await runCron(world, adminToken, ['loan_announcements']);
    expect(posts()).toHaveLength(1); // wait for backoff
    await run(world.db, `UPDATE loan_announcement_outbox SET next_attempt_at = 0 WHERE loan_id = ?`, id);
    await Promise.all([runCron(world, adminToken, ['loan_announcements']), runCron(world, adminToken, ['loan_announcements'])]);
    expect(posts()).toHaveLength(2);
    expect(posts().filter((p) => !p.failure)).toHaveLength(1);
    expect(await queue(id)).toMatchObject({ status: 'delivered', attempts: 2 });
    await runCron(world, adminToken, ['loan_announcements']);
    expect(posts()).toHaveLength(2);
  });

  it('قطع ارتباط مبهم دوبارهٔ خودکار ندارد؛ مدیر بعد از بررسی کانال می‌تواند ارسال کند', async () => {
    await payFull();
    world.sent.length = 0;
    world.failNextTelegram('sendMessage', '@Worldwar140', 'disconnect');
    const loan = await world.api('POST', '/api/player/bank/loan', { token, body: { principal: 5000 } });
    expect(loan.status).toBe(200);
    expect(loan.json.announcementStatus).toBe('unknown');
    const id = await activeId();
    expect(await queue(id)).toMatchObject({ status: 'unknown', attempts: 1 });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.failure).toBe('disconnect');
    await run(world.db, `UPDATE loan_announcement_outbox SET next_attempt_at = 0 WHERE loan_id = ?`, id);
    await runCron(world, adminToken, ['loan_announcements']);
    expect(posts()).toHaveLength(1);

    await botCallback(world, PLAYER, `adm:loanqueue:resolve:absent:${id}`);
    expect((await queue(id)).status).toBe('unknown');
    await botCallback(world, ADMIN, 'adm:loanqueue');
    const panel = world.sent.find((m) => String(m.payload.text).includes('وضعیت اعلان‌های وام'));
    expect(JSON.stringify(panel?.payload.reply_markup)).toContain(`adm:loanqueue:check:${id}`);
    await botCallback(world, ADMIN, `adm:loanqueue:check:${id}`);
    expect(world.sent.some((m) => String(m.payload.text).includes(`شناسه وام: #${id}`))).toBe(true);
    await Promise.all([
      botCallback(world, ADMIN, `adm:loanqueue:resolve:absent:${id}`),
      botCallback(world, ADMIN, `adm:loanqueue:resolve:absent:${id}`),
    ]);
    expect(posts()).toHaveLength(2);
    expect(posts().filter((p) => !p.failure)).toHaveLength(1);
    expect(await queue(id)).toMatchObject({ status: 'delivered', attempts: 2 });
    await runCron(world, adminToken, ['loan_announcements']);
    expect(posts()).toHaveLength(2);
  });

  it('ارسال نیمه‌تمام پس از توقف پردازش مبهم می‌شود و گزینهٔ «موجود است» تکرار نمی‌کند', async () => {
    await payFull();
    world.failNextTelegram('sendMessage', '@Worldwar140', 'rejected');
    const loan = await world.api('POST', '/api/player/bank/loan', { token, body: { principal: 5000 } });
    expect(loan.status).toBe(200);
    const id = await activeId();
    const before = posts().length;
    await run(world.db, `UPDATE loan_announcement_outbox SET status = 'sending', claimed_at = ?, claim_token = 'interrupted' WHERE loan_id = ?`, Math.floor(Date.now() / 1000) - 301, id);
    await runCron(world, adminToken, ['loan_announcements']);
    expect((await queue(id)).status).toBe('unknown');
    expect(posts()).toHaveLength(before);
    await botCallback(world, ADMIN, `adm:loanqueue:check:${id}`);
    await botCallback(world, ADMIN, `adm:loanqueue:resolve:present:${id}`);
    expect((await queue(id)).status).toBe('delivered');
    await runCron(world, adminToken, ['loan_announcements']);
    expect(posts()).toHaveLength(before);
  });
});
