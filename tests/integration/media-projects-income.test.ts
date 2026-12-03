import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MEDIA_BUILD_SECONDS, MEDIA_PROJECTS, CITY_BUILD_SECONDS, BUILDINGS, ECONOMIC_PROJECTS } from '@ww/shared';
import { all, botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, run, runCron, type World } from '../helpers/harness';

let world: World;
let nation = 0;
let playerToken = '';
let adminToken = '';
const ADMIN = 995_001;
const PLAYER = 995_002;
const OTHER = 995_003;
const balance = async () => Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, nation))!.treasury);
const rows = () => all<any>(world.db, `SELECT * FROM media_projects WHERE nation_id = ? ORDER BY rowid`, nation);
const privateCompletions = () => world.sent.filter((m) => m.method === 'sendMessage' && String(m.payload.chat_id) === String(PLAYER) && String(m.payload.text).includes('تکمیل و فعال شد'));

beforeAll(async () => {
  world = await createWorld({ adminIds: String(ADMIN), env: { TELEGRAM_CHANNEL_ID: '@MediaTest' } });
  nation = await onboardViaBot(world, PLAYER);
  await onboardViaBot(world, OTHER);
  playerToken = (await world.login(PLAYER)).token;
  await botText(world, ADMIN, '/start admin');
  adminToken = (await world.login(ADMIN)).token;
  await run(world.db, `UPDATE nations SET treasury = 100000000000 WHERE id = ?`, nation);
}, 240_000);
afterAll(async () => { await world.dispose(); });

describe('بازی و فیلم و درآمد خودکار', () => {
  it('فهرست و هزینه‌ها، درآمد و محدودیت‌ها دقیق‌اند و پروژه جدید ۳۰ دقیقه است', async () => {
    expect(MEDIA_BUILD_SECONDS).toBe(1800);
    expect(CITY_BUILD_SECONDS).toBe(1800);
    expect([...BUILDINGS, ...ECONOMIC_PROJECTS].every((b) => b.durationSeconds === 1800)).toBe(true);
    expect(MEDIA_PROJECTS).toHaveLength(18);
    const expected: Record<string, [number, number, boolean]> = {
      studio: [1000000, 120000, false], dream_league_2026: [2000000, 220000, true], delta_force: [2500000, 300000, true], free_fire: [3000000, 380000, true], cod_mobile: [5000000, 650000, true], pubg_mobile: [5500000, 750000, true],
      godal: [1500000, 180000, true], ramo: [2000000, 250000, true], silver_horizon: [2500000, 300000, false], silent_storm: [3000000, 380000, true], neon_rift: [3500000, 450000, true], midnight_echo: [4500000, 550000, false], nova_quest: [5500000, 650000, false], frozen_echo: [6500000, 800000, false], lunar_veil: [8000000, 1000000, false], ghost_river: [9000000, 1200000, true], crimson_twilight: [11000000, 1500000, false], sino: [14000000, 1900000, false],
    };
    for (const p of MEDIA_PROJECTS) expect([p.cost, p.dailyIncome, p.unique], p.key).toEqual(expected[p.key]);
    await botCallback(world, PLAYER, 'build:home');
    expect(lastInlineCallback(world, 'media:list:game', PLAYER)).toBe('media:list:game');
    expect(lastInlineCallback(world, 'media:list:film', PLAYER)).toBe('media:list:film');
    await botCallback(world, PLAYER, 'media:list:game');
    expect(lastInlineCallback(world, 'media:ask:dream_league_2026', PLAYER)).toBe('media:ask:dream_league_2026');
  });

  it('پیش‌نمایش متعلق به بازیکن است و تأیید هم‌زمان فقط یک پروژه و کسر هزینه می‌سازد', async () => {
    const before = await balance();
    await botCallback(world, PLAYER, 'media:ask:dream_league_2026');
    const button = lastInlineCallback(world, 'media:yes:', PLAYER);
    await botCallback(world, OTHER, button);
    expect(await rows()).toHaveLength(0);
    await Promise.all([botCallback(world, PLAYER, button), botCallback(world, PLAYER, button)]);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe('building');
    expect(Number(all[0].completes_at) - Number(all[0].started_at)).toBe(1800);
    expect(await balance()).toBe(before - 2000000);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ? AND reference_type = 'media_project'`, nation))!.c)).toBe(1);
    await botCallback(world, PLAYER, 'media:ask:dream_league_2026');
    expect(await rows()).toHaveLength(1);
  });

  it('پروژه نامحدود بارها با تأیید جداگانه ساخته می‌شود و نوع محدود تکرار نمی‌شود', async () => {
    for (let i = 0; i < 2; i++) {
      await botCallback(world, PLAYER, 'media:ask:studio');
      await botCallback(world, PLAYER, lastInlineCallback(world, 'media:yes:', PLAYER));
    }
    const all = await rows();
    expect(all.filter((r) => r.project_key === 'studio')).toHaveLength(2);
    expect(all.filter((r) => r.project_key === 'dream_league_2026')).toHaveLength(1);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ? AND reference_type = 'media_project'`, nation))!.c)).toBe(3);
  });

  it('تکمیل پروژه، اعلان خصوصی و تغییر وضعیت اتمیک‌اند و اجرای هم‌زمان اعلان تکراری ندارد', async () => {
    await run(world.db, `UPDATE media_projects SET completes_at = strftime('%s','now') - 100 WHERE nation_id = ? AND project_key = 'dream_league_2026'`, nation);
    await run(world.db, `CREATE TRIGGER test_media_fail BEFORE INSERT ON notifications WHEN NEW.kind = 'build' AND json_valid(NEW.data) AND json_extract(NEW.data, '$.mediaProjectId') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    world.sent.length = 0;
    const failed = await runCron(world, adminToken, ['media_projects']);
    expect(failed.jobs[0].ok).toBe(false);
    expect((await rows())[0].status).toBe('building');
    expect(privateCompletions()).toHaveLength(0);
    await run(world.db, `DROP TRIGGER test_media_fail`);
    const r = await Promise.all([runCron(world, adminToken, ['media_projects']), runCron(world, adminToken, ['media_projects'])]);
    expect(r.every((x) => x.jobs[0].ok)).toBe(true);
    expect(r.reduce((n, x) => n + Number(x.jobs[0].processed), 0)).toBe(1);
    expect((await rows())[0].status).toBe('active');
    expect(privateCompletions()).toHaveLength(1);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM notifications WHERE nation_id = ? AND json_valid(data) AND json_extract(data, '$.mediaProjectId') = ?`, nation, (await rows())[0].id))!.c)).toBe(1);
    await runCron(world, adminToken, ['media_projects', 'media_notifications']);
    expect(privateCompletions()).toHaveLength(1);
    await botText(world, PLAYER, '💰 دارایی');
    expect(world.sent.some((m) => String(m.payload.text).includes('دریم لیگ') && String(m.payload.text).includes('۱') || String(m.payload.text).includes('دریم لیگ') && String(m.payload.text).includes('1 فعال'))).toBe(true);
  });

  it('درآمد خودکار و دریافت دستی دوره‌های معوق را فقط یک‌بار می‌پردازند، بدون درآمد پیش از تکمیل پروژه', async () => {
    // The second cycle must end after the starter assets existed. Timestamp
    // the synthetic history explicitly rather than racing within one second.
    const historicalAt = Math.floor(Date.now() / 1000) - 100;
    await run(world.db, 'UPDATE industry_income_policy SET activated_at=? WHERE id=1', historicalAt);
    await run(world.db, 'UPDATE industry_income_template_history SET effective_at=?', historicalAt);
    for (const table of ['industry_income_inventory_history','industry_income_level_history','industry_income_starter_history'])
      await run(world.db, `UPDATE ${table} SET effective_at=? WHERE nation_id=?`, historicalAt, nation);
    await run(world.db, `UPDATE nations SET income_anchor_at = strftime('%s','now') - 172800, last_income_cycle = -1 WHERE id = ?`, nation);
    const before = await balance();
    const [cron] = await Promise.all([
      runCron(world, adminToken, ['income']),
      world.api('POST', '/api/player/bank/income-claim', { token: playerToken, body: {} }),
    ]);
    expect(cron.jobs[0].ok).toBe(true);
    const cycles = await all<any>(world.db, `SELECT * FROM revenue_cycles WHERE nation_id = ? ORDER BY cycle_index`, nation);
    expect(cycles).toHaveLength(2);
    expect(cycles.map((c) => Number(c.net_amount))).toEqual([250000, 90220000]);
    expect(await balance()).toBe(before + 90470000);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM transactions WHERE nation_id = ? AND reference_type = 'revenue_cycle'`, nation))!.c)).toBe(2);
    await runCron(world, adminToken, ['income']);
    expect(await balance()).toBe(before + 90470000);
  });

  it('خطای ثبت دفتر، پرداخت و پیشرفت چرخه را بازمی‌گرداند', async () => {
    await run(world.db, `UPDATE nations SET income_anchor_at = income_anchor_at - 86400 WHERE id = ?`, nation);
    const before = await balance();
    await run(world.db, `CREATE TRIGGER test_income_fail BEFORE INSERT ON transactions WHEN NEW.reference_type = 'revenue_cycle' BEGIN SELECT RAISE(ABORT, 'failed'); END`);
    const result = await runCron(world, adminToken, ['income']);
    expect(result.jobs[0].ok).toBe(false);
    expect(await balance()).toBe(before);
    expect(Number((await first<any>(world.db, `SELECT last_income_cycle FROM nations WHERE id = ?`, nation))!.last_income_cycle)).toBe(1);
    expect(Number((await first<any>(world.db, `SELECT COUNT(*) AS c FROM revenue_cycles WHERE nation_id = ?`, nation))!.c)).toBe(2);
    await run(world.db, `DROP TRIGGER test_income_fail`);
    const retry = await runCron(world, adminToken, ['income']);
    expect(retry.jobs[0].ok).toBe(true);
    expect(await balance()).toBe(before + 90220000);
  });
});
