import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { botCallback, botText, lastInlineCallback, createWorld, first, onboardViaBot, run, type World } from '../helpers/harness';

let world: World;
const ADMIN = 996_001;
const PLAYER = 996_002;
const RETRY_PLAYER = 996_003;
let nation = 0;
let retryNation = 0;
let adminToken = '';
let playerToken = '';

const createPending = async () => {
  const result = await world.api('POST', '/api/statements', { token: playerToken, body: { text: 'این بیانیه برای بررسی هم‌زمان تصمیم‌های مدیر و مالک است.' } });
  expect(result.status).toBe(200);
  expect(result.json.status).toBe('pending_review');
  return Number(result.json.statementId);
};
const review = (id: number, decision: 'approve' | 'reject' | 'remove') => world.api('POST', `/api/admin/statements/${id}/review`, { token: adminToken, body: { decision } });
const posts = () => world.sent.filter((m) => String(m.payload.chat_id) === '@Worldwar140' && m.method === 'sendPhoto');
const state = async (id: number) => (await first<{ status: string; is_active: number }>(world.db,
  `SELECT s.status, a.is_active FROM statements s JOIN announcements a ON a.statement_id = s.id WHERE s.id = ?`, id))!;

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN), env: { MEDIA_BASE_URL: 'https://media.test' } });
  nation = await onboardViaBot(world, PLAYER);
  retryNation = await onboardViaBot(world, RETRY_PLAYER);
  playerToken = (await world.login(PLAYER)).token;
  adminToken = (await world.login(ADMIN)).token;
  const settings = await world.api('POST', '/api/admin/settings', { token: adminToken, body: { feature_flags: { statementsRequireApproval: true } } });
  expect(settings.status).toBe(200);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('بررسی هم‌زمان بیانیه', () => {
  it('تأیید و رد هم‌زمان فقط یک تصمیم می‌نویسند و فید با وضعیت آن سازگار است', async () => {
    for (let i = 0; i < 3; i++) {
      const id = await createPending();
      world.sent.length = 0;
      const [a, b] = await Promise.all([review(id, 'approve'), review(id, 'reject')]);
      expect([a.status, b.status].filter((status) => status === 200)).toHaveLength(1);
      expect([a.status, b.status].filter((status) => status === 409)).toHaveLength(1);
      const result = await state(id);
      const rejectedNotice = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM notifications WHERE nation_id = ? AND title = 'بیانیه رد شد' AND created_at >= (SELECT created_at FROM statements WHERE id = ?)`, nation, id);
      if (result.status === 'published') {
        expect(Number(result.is_active)).toBe(1);
        expect(posts()).toHaveLength(1);
      } else {
        expect(result.status).toBe('rejected');
        expect(Number(result.is_active)).toBe(0);
        expect(posts()).toHaveLength(0);
        expect(Number(rejectedNotice!.c)).toBeGreaterThanOrEqual(1);
      }
      const audits = await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM audit_logs WHERE target_type = 'statement' AND target_id = ? AND action IN ('statement.approve','statement.reject')`, id);
      expect(Number(audits!.c)).toBe(1);
    }
  });

  it('لغو مالک و تأیید مدیر فید ناسازگار باقی نمی‌گذارند', async () => {
    for (let i = 0; i < 2; i++) {
      const id = await createPending();
      world.sent.length = 0;
      const [cancel, approve] = await Promise.all([
        world.api('DELETE', `/api/statements/${id}`, { token: playerToken }),
        review(id, 'approve'),
      ]);
      expect([cancel.status, approve.status].some((status) => status === 200)).toBe(true);
      const result = await state(id);
      expect(['draft', 'published', 'removed']).toContain(result.status);
      expect(Number(result.is_active)).toBe(result.status === 'published' ? 1 : 0);
      expect(posts().length).toBeLessThanOrEqual(1);
    }
  });

  it('خطای فید کل تصمیم بررسی را برمی‌گرداند', async () => {
    const id = await createPending();
    await run(world.db, `CREATE TRIGGER test_statement_review_failure BEFORE UPDATE OF is_active ON announcements
                         WHEN OLD.statement_id = ${id}
                         BEGIN SELECT RAISE(ABORT, 'simulated review failure'); END`);
    try {
      const response = await review(id, 'approve');
      expect(response.status).toBeGreaterThanOrEqual(500);
    } finally {
      await run(world.db, `DROP TRIGGER test_statement_review_failure`);
    }
    expect(await state(id)).toEqual({ status: 'pending_review', is_active: 0 });
    expect((await review(id, 'approve')).status).toBe(200);
    expect(await state(id)).toEqual({ status: 'published', is_active: 1 });
  });

  it('خطای فید ساخت بیانیه را برمی‌گرداند؛ پیش‌نمایش قابل تکرار است و تأیید هم‌زمان یکی ثبت می‌کند', async () => {
    await botCallback(world, RETRY_PLAYER, 'st:new');
    await botText(world, RETRY_PLAYER, 'این بیانیه برای بررسی بازگشت خطا و ثبت اتمیک است.');
    const confirm = lastInlineCallback(world, 'sp:yes:', RETRY_PLAYER);
    await run(world.db, `CREATE TRIGGER test_statement_create_failure BEFORE INSERT ON announcements
                         WHEN NEW.kind = 'statement'
                         BEGIN SELECT RAISE(ABORT, 'simulated statement create failure'); END`);
    try { await botCallback(world, RETRY_PLAYER, confirm); } finally { await run(world.db, `DROP TRIGGER test_statement_create_failure`); }
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM statements WHERE nation_id = ?`, retryNation))!.c)).toBe(0);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM notifications WHERE nation_id = ? AND kind = 'statement'`, retryNation))!.c)).toBe(0);
    const flow = await first<{ state: string }>(world.db, `SELECT state FROM bot_flow_states WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, RETRY_PLAYER);
    expect(flow?.state).toBe('stmt:confirm');

    await Promise.all([botCallback(world, RETRY_PLAYER, confirm), botCallback(world, RETRY_PLAYER, confirm)]);
    const rows = await world.db.prepare(`SELECT id, status FROM statements WHERE nation_id = ?`).bind(retryNation).all<{ id: number; status: string }>();
    expect(rows.results).toHaveLength(1);
    const id = rows.results[0]!.id;
    expect(rows.results[0]!.status).toBe('pending_review');
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM announcements WHERE statement_id = ?`, id))!.c)).toBe(1);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM audit_logs WHERE target_type = 'statement' AND target_id = ? AND action = 'statement.create'`, id))!.c)).toBe(1);
    expect(Number((await first<{ c: number }>(world.db, `SELECT COUNT(*) AS c FROM notifications WHERE nation_id = ? AND kind = 'statement'`, retryNation))!.c)).toBe(1);
    expect(await first(world.db, `SELECT state FROM bot_flow_states WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, RETRY_PLAYER)).toBeNull();
  });

});
