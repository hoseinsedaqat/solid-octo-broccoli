import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { botCallback, botText, createWorld, first, lastInlineCallback, onboardViaBot, type World } from '../helpers/harness';

let world: World;
const ADMIN = 994_001;
const SECONDARY = 994_002;
const PLAYER = 994_003;
const TARGET = 994_004;
let playerNation = 0;
let targetNation = 0;
let playerToken = '';

const balance = async (id: number) => Number((await first<{ treasury: number }>(world.db, `SELECT treasury FROM nations WHERE id = ?`, id))!.treasury);
const damage = async () => Number((await first<{ damage_percent: number }>(world.db, `SELECT damage_percent FROM nations WHERE id = ?`, targetNation))!.damage_percent);
const flags = async () => JSON.parse((await first<{ value: string }>(world.db, `SELECT value FROM game_settings WHERE key = 'feature_flags'`))!.value);
const channel = () => world.sent.filter((s) => String(s.payload.chat_id) === '@Worldwar140');

beforeAll(async () => {
  world = await createWorld({ adminIds: `${ADMIN},${SECONDARY}`, env: { MEDIA_BASE_URL: 'https://media.test' } });
  playerNation = await onboardViaBot(world, PLAYER);
  targetNation = await onboardViaBot(world, TARGET);
  await botText(world, ADMIN, '/start admin');
  await botText(world, SECONDARY, '/start admin');
  playerToken = (await world.login(PLAYER)).token;
}, 240_000);

afterAll(async () => { await world.dispose(); });

describe('تأیید هر دکمه به همان پیش‌نمایش وابسته است', () => {
  it('دکمهٔ تأیید و لغو قدیمی عملیات تازهٔ مدیر را مصرف نمی‌کند', async () => {
    const draft = async (amount: number) => {
      await botCallback(world, ADMIN, 'adm:pickflow:credit');
      await botCallback(world, ADMIN, `adm:pick:${targetNation}`);
      await botText(world, ADMIN, String(amount));
      return lastInlineCallback(world, 'admconfirm:yes:', ADMIN);
    };
    const before = await balance(targetNation);
    const old = await draft(1000);
    const current = await draft(2000);
    expect(current).not.toBe(old);
    await botCallback(world, ADMIN, old);
    await botCallback(world, ADMIN, old.replace('admconfirm:yes:', 'admconfirm:no:'));
    expect(await balance(targetNation)).toBe(before);
    await botCallback(world, ADMIN, current);
    expect(await balance(targetNation)).toBe(before + 2000);
    await botCallback(world, ADMIN, current);
    expect(await balance(targetNation)).toBe(before + 2000);
  });

  it('تأیید یا لغو خسارت قدیمی مقدار تازه را تغییر نمی‌دهد', async () => {
    const draft = async (value: number) => {
      await botCallback(world, ADMIN, `adm:damage:inc:${targetNation}`);
      await botText(world, ADMIN, String(value));
      return lastInlineCallback(world, 'adm:damage:apply:', ADMIN);
    };
    const old = await draft(10);
    const current = await draft(30);
    await botCallback(world, ADMIN, old);
    await botCallback(world, ADMIN, old.replace('adm:damage:apply:', 'adm:damage:cancel:') + `:${targetNation}`);
    expect(await damage()).toBe(0);
    await botCallback(world, ADMIN, current);
    expect(await damage()).toBe(30);
  });

  it('دکمهٔ ترکیب قدیمی حملات ترکیب تازه را اجرا یا پاک نمی‌کند', async () => {
    await botCallback(world, ADMIN, 'adm:warstatus:toggle:land');
    const old = lastInlineCallback(world, 'adm:warstatus:apply:', ADMIN);
    await botCallback(world, ADMIN, 'adm:warstatus:toggle:air');
    const current = lastInlineCallback(world, 'adm:warstatus:apply:', ADMIN);
    expect(current).not.toBe(old);
    await botCallback(world, ADMIN, old);
    await botCallback(world, ADMIN, old.replace('adm:warstatus:apply:', 'adm:warstatus:clear:'));
    expect((await flags()).groundAttackEnabled).toBe(true);
    expect((await flags()).airAttackEnabled).toBe(true);
    await botCallback(world, ADMIN, current);
    expect((await flags()).groundAttackEnabled).toBe(false);
    expect((await flags()).airAttackEnabled).toBe(false);
  });

  it('دکمهٔ پرداخت قدیمی مبلغ تازهٔ همان وام را پرداخت یا لغو نمی‌کند', async () => {
    expect((await world.api('POST', '/api/player/bank/loan', { token: playerToken, body: { principal: 10000 } })).status).toBe(200);
    const draft = async (amount: number) => {
      await botCallback(world, PLAYER, 'bank:partial');
      await botText(world, PLAYER, String(amount));
      return lastInlineCallback(world, 'bank:partial:confirm:', PLAYER);
    };
    const before = await balance(playerNation);
    const old = await draft(1000);
    const current = await draft(2000);
    await botCallback(world, PLAYER, old);
    await botCallback(world, PLAYER, old.replace('bank:partial:confirm:', 'bank:partial:cancel:'));
    expect(await balance(playerNation)).toBe(before);
    await botCallback(world, PLAYER, current);
    expect(await balance(playerNation)).toBe(before - 2000);
    const bank = await world.api('GET', '/api/player/bank', { token: playerToken });
    expect(bank.json.activeLoan.repayAmount).toBe(9000);
  });

  it('تأیید و لغو بیانیهٔ قبلی متن پیش‌نمایش تازه را منتشر یا حذف نمی‌کند', async () => {
    const draft = async (text: string) => {
      await botCallback(world, PLAYER, 'st:new');
      await botText(world, PLAYER, text);
      return lastInlineCallback(world, 'sp:yes:', PLAYER);
    };
    const oldText = 'این متن بیانیهٔ قدیمی کشور درباره صلح جهانی است.';
    const newText = 'این متن بیانیهٔ تازه کشور درباره همکاری جهانی است.';
    world.sent.length = 0;
    const old = await draft(oldText);
    const current = await draft(newText);
    await botCallback(world, PLAYER, old);
    await botCallback(world, PLAYER, old.replace('sp:yes:', 'sp:no:'));
    expect(channel()).toHaveLength(0);
    await botCallback(world, PLAYER, current);
    const row = await first<{ text: string }>(world.db, `SELECT text FROM statements WHERE nation_id = ? ORDER BY id DESC LIMIT 1`, playerNation);
    expect(row?.text).toBe(newText);
    expect(channel().filter((s) => s.method === 'sendPhoto')).toHaveLength(1);
  });

  it('مدیر دوم با کال‌بک ساختگی نمی‌تواند عملیات پنل ویژهٔ مدیر اصلی را اجرا کند', async () => {
    const beforeRate = await first<{ buy_rate: number }>(world.db, `SELECT buy_rate FROM currency_rates WHERE currency_key = 'usd'`);
    world.sent.length = 0;
    await botCallback(world, SECONDARY, 'adm:fx:bumpall:10');
    await botCallback(world, SECONDARY, 'adm:pickflow:delete');
    await botCallback(world, SECONDARY, `adm:damage:reset:${targetNation}`);
    await botCallback(world, SECONDARY, 'adm:warstatus:toggle:naval');
    const afterRate = await first<{ buy_rate: number }>(world.db, `SELECT buy_rate FROM currency_rates WHERE currency_key = 'usd'`);
    expect(Number(afterRate!.buy_rate)).toBe(Number(beforeRate!.buy_rate));
    expect(await damage()).toBe(30);
    expect((await flags()).navalAttackEnabled).toBe(true);
    const flow = await first<{ state: string }>(world.db, `SELECT state FROM bot_flow_states WHERE user_id = (SELECT id FROM users WHERE telegram_user_id = ?)`, SECONDARY);
    expect(flow).toBeNull();
    expect(world.sent.filter((s) => s.method === 'answerCallbackQuery' && String(s.payload.text).includes('مدیر اصلی'))).toHaveLength(4);
  });
});
