import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { carState, tradeCar, upgradeCarLine } from '../services/carService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
const money = (n: number) => `${formatNumber(n)} $`;
const modelKeys = ['peugeot', 'pride', 'lambo', 'benz'];
type CarSide = 'buy' | 'sell';

async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}
async function save(ctx: OpsCtx, userId: number, nationId: number, state: string, data: Record<string, unknown>) {
  const at = nowSeconds();
  await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, nation_id, state, data, updated_at, expires_at)
    VALUES (${userId}, ${nationId}, ${state}, ${JSON.stringify(data)}, ${at}, ${at + 3600})
    ON CONFLICT (user_id) DO UPDATE SET nation_id = excluded.nation_id, state = excluded.state, data = excluded.data,
      updated_at = excluded.updated_at, expires_at = excluded.expires_at`);
}

export async function sendCarHome(ctx: OpsCtx, chatId: number, nation: NationRow, messageId: number | null = null) {
  const state = await carState(ctx.db, nation);
  const text = ['🏭 <b>مدیریت خطوط تولید صنعتی</b> 🏭', '',
    'با ارتقای کارخانه‌ها، تولید روزانه را افزایش دهید.', '⚠️ حداکثر سطح: ۱۰', `💰 موجودی خزانه: <b>${money(state.treasury)}</b>`, '',
    ...state.models.flatMap((m) => [`${m.emoji} <b>${escapeHtml(m.nameFa)}</b>`,
      `⭐ سطح ${m.level} | تولید روزانه: ${formatNumber(m.dailyOutput)} دستگاه | موجودی انبار: ${formatNumber(m.stock)}`, '']),
    '📦 خودروها در انبار واقعی ذخیره می‌شوند و در عملیات زمینی قابل استفاده‌اند.',
    '🕒 تولید هر خط ۲۴ ساعت پس از فعال‌شدن آن آغاز و سپس روزانه تکرار می‌شود.'].join('\n');
  const buttons = state.models.map((m) => M(`${m.emoji} ${m.nameFa} | هزینه اولیه: ${money(m.initialCost)}`, `car:line:${m.key}`));
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) keyboard.push(buttons.slice(i, i + 2));
  keyboard.push([M('💰 فروش ماشین', 'car:market:sell'), M('🛒 خرید ماشین', 'car:market:buy')]);
  keyboard.push([M('⬅️ بازگشت به اقتصاد کشور', 'mgr:economy')]);
  await edit(ctx, chatId, messageId, text, keyboard);
}

async function sendLine(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, key: string) {
  const state = await carState(ctx.db, nation);
  const m = state.models.find((x) => x.key === key);
  if (!m) throw new Error('خودرو یافت نشد.');
  const text = [`${m.emoji} <b>خط تولید ${escapeHtml(m.nameFa)}</b>`, '', `⭐ سطح فعلی: ${m.level} از ۱۰`,
    `💵 هزینه سطح بعدی: ${m.nextCost === null ? 'حداکثر سطح' : money(m.nextCost)}`,
    `📈 تولید روزانه: ${formatNumber(m.dailyOutput)} دستگاه`, `📦 موجودی انبار: ${formatNumber(m.stock)} دستگاه`,
    `💰 خزانه: ${money(state.treasury)}`].join('\n');
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [];
  if (m.nextCost !== null && m.templateId) keyboard.push([M('🏗️ ارتقای خط تولید', `car:upgrade:${key}`)]);
  keyboard.push([M('⬅️ بازگشت', 'car:home')]);
  await edit(ctx, chatId, messageId, text, keyboard);
}

async function sendMarket(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, side: CarSide) {
  const state = await carState(ctx.db, nation);
  const text = [`${side === 'buy' ? '🛒 خرید ماشین' : '💰 فروش ماشین'}`, '',
    'نوع خودرو را انتخاب کنید. نرخ بازار در زمان تأیید اعمال می‌شود.', '',
    ...state.models.map((m) => `${m.emoji} ${escapeHtml(m.nameFa)}: ${money(side === 'buy' ? m.buyPrice : m.sellPrice)} / دستگاه — موجودی آزاد ${formatNumber(m.available)}`)].join('\n');
  const buttons = state.models.map((m) => M(`${m.emoji} ${m.nameFa}`, `car:pick:${side}:${m.key}`));
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) keyboard.push(buttons.slice(i, i + 2));
  keyboard.push([M('⬅️ بازگشت', 'car:home')]);
  await edit(ctx, chatId, messageId, text, keyboard);
}

async function sendPick(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, side: CarSide, key: string) {
  const state = await carState(ctx.db, nation);
  const m = state.models.find((x) => x.key === key);
  if (!m) throw new Error('خودرو یافت نشد.');
  const qtyButtons = [1, 5, 10, 50, 100].map((n) => M(String(n), `car:qty:${side}:${key}:${n}`));
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [qtyButtons.slice(0, 3), qtyButtons.slice(3)];
  if (side === 'sell' && m.available > 0) keyboard.push([M(`فروش همه (${formatNumber(m.available)})`, `car:qty:${side}:${key}:all`)]);
  keyboard.push([M('✍️ ورود تعداد دلخواه', `car:input:${side}:${key}`)], [M('⬅️ بازگشت', `car:market:${side}`)]);
  const price = side === 'buy' ? m.buyPrice : m.sellPrice;
  await edit(ctx, chatId, messageId, [`${m.emoji} <b>${side === 'buy' ? 'خرید' : 'فروش'} ${escapeHtml(m.nameFa)}</b>`, '',
    `قیمت کنونی هر دستگاه: ${money(price)}`, `موجودی قابل فروش: ${formatNumber(m.available)} دستگاه`, `خزانه: ${money(state.treasury)}`, '', 'تعداد را انتخاب کنید:'].join('\n'), keyboard);
}

async function prepareTrade(ctx: OpsCtx, chatId: number, messageId: number | null, userId: number, nation: NationRow, side: CarSide, key: string, qty: number) {
  if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 1_000_000) throw new Error('تعداد باید عدد صحیح بین ۱ و ۱٬۰۰۰٬۰۰۰ باشد.');
  const state = await carState(ctx.db, nation);
  const m = state.models.find((x) => x.key === key);
  if (!m?.templateId) throw new Error('این خودرو در دسترس نیست.');
  const price = side === 'buy' ? m.buyPrice : m.sellPrice;
  if (side === 'sell' && qty > m.available) throw new Error('موجودی آزاد خودرو کافی نیست.');
  if (side === 'buy' && qty * price > state.treasury) throw new Error('موجودی خزانه برای این خرید کافی نیست.');
  const token = randomToken(16);
  await save(ctx, userId, nation.id, 'car:trade', { token, model: key, side, qty });
  await edit(ctx, chatId, messageId, [`${side === 'buy' ? '🛒' : '💰'} <b>تأیید ${side === 'buy' ? 'خرید' : 'فروش'} خودرو</b>`, '',
    `${m.emoji} ${escapeHtml(m.nameFa)}`, `تعداد: ${formatNumber(qty)} دستگاه`, `قیمت فعلی: ${money(price)}`,
    `مبلغ فعلی: ${money(qty * price)}`, `خزانه: ${money(state.treasury)}`, '',
    'قیمت و موجودی در لحظهٔ تأیید مجدداً از پایگاه داده بررسی می‌شوند.'].join('\n'),
    [[M('✅ تأیید معامله', `car:do:${token}`), M('❌ لغو', `car:cancel:${token}`)], [M('⬅️ بازگشت', `car:pick:${side}:${key}`)]]);
}

function parseQty(text: string): number {
  const fa = '۰۱۲۳۴۵۶۷۸۹'; const ar = '٠١٢٣٤٥٦٧٨٩';
  const latin = text.replace(/[۰-۹٠-٩]/g, (d) => String(fa.includes(d) ? fa.indexOf(d) : ar.indexOf(d))).replace(/[٬,\s]/g, '');
  return /^\d+$/.test(latin) ? Number(latin) : NaN;
}

export async function handleCarText(ctx: OpsCtx, userId: number, chatId: number, flow: { data: string | null }, text: string): Promise<{ handled: string }> {
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(flow.data ?? '{}'); } catch { /* invalid draft */ }
  const nation = await loadNationOwnedBy(ctx.db, userId);
  if (!nation || !modelKeys.includes(String(data.model)) || (data.side !== 'buy' && data.side !== 'sell')) {
    await ctx.tg.sendMessage(chatId, 'این درخواست منقضی شده است؛ دوباره شروع کنید.', { inline: [[M('🚗 خط تولید خودرو', 'car:home')]] });
    return { handled: 'car:input:stale' };
  }
  try {
    await prepareTrade(ctx, chatId, null, userId, nation, data.side, String(data.model), parseQty(text));
    return { handled: 'car:input:preview' };
  } catch (err) {
    await ctx.tg.sendMessage(chatId, `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'تعداد نامعتبر است.')}`, { inline: [[M('⬅️ بازگشت', `car:pick:${data.side}:${String(data.model)}`)]] });
    return { handled: 'car:input:invalid' };
  }
}

export async function handleCarCallback(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } }, identity: { userId: number; telegramId: number }, rest: string[]): Promise<{ handled: string }> {
  const chatId = cb.message?.chat.id ?? identity.telegramId;
  const messageId = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  const nation = await loadNationOwnedBy(ctx.db, identity.userId);
  if (!nation) { await answer('ابتدا کشور بسازید.', true); return { handled: 'car:no_nation' }; }
  const sub = rest[0] ?? 'home';
  try {
    if (['home', 'line', 'market', 'pick'].includes(sub)) {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state IN ('car:qty','car:trade','car:upgrade')`);
    }
    if (sub === 'home') { await sendCarHome(ctx, chatId, nation, messageId); }
    else if (sub === 'line') { await sendLine(ctx, chatId, messageId, nation, rest[1] ?? ''); }
    else if (sub === 'market' && (rest[1] === 'buy' || rest[1] === 'sell')) { await sendMarket(ctx, chatId, messageId, nation, rest[1]); }
    else if (sub === 'pick' && (rest[1] === 'buy' || rest[1] === 'sell')) { await sendPick(ctx, chatId, messageId, nation, rest[1], rest[2] ?? ''); }
    else if (sub === 'qty' && (rest[1] === 'buy' || rest[1] === 'sell')) {
      const side = rest[1]; const key = rest[2] ?? '';
      const state = await carState(ctx.db, nation);
      const m = state.models.find((x) => x.key === key);
      const qty = rest[3] === 'all' && side === 'sell' ? Number(m?.available ?? 0) : Number(rest[3]);
      await prepareTrade(ctx, chatId, messageId, identity.userId, nation, side, key, qty);
    } else if (sub === 'input' && (rest[1] === 'buy' || rest[1] === 'sell') && modelKeys.includes(rest[2] ?? '')) {
      await save(ctx, identity.userId, nation.id, 'car:qty', { side: rest[1], model: rest[2] });
      await edit(ctx, chatId, messageId, '✍️ تعداد خودرو را به عدد وارد کنید:', [[M('❌ انصراف', `car:market:${rest[1]}`)]]);
    } else if (sub === 'upgrade') {
      const state = await carState(ctx.db, nation);
      const m = state.models.find((x) => x.key === rest[1]);
      if (!m || m.nextCost === null || !m.templateId) throw new Error('این خط قابل ارتقا نیست.');
      const token = randomToken(16);
      await save(ctx, identity.userId, nation.id, 'car:upgrade', { token, model: m.key, level: m.level });
      await edit(ctx, chatId, messageId, [`🏗️ <b>تأیید ارتقای خط ${escapeHtml(m.nameFa)}</b>`, '',
        `سطح: ${m.level} ← ${m.level + 1}`, `هزینه: ${money(m.nextCost)}`, `خزانه: ${money(state.treasury)}`,
        `تولید روزانه پس از ارتقا: ${formatNumber(m.dailyPerLevel * (m.level + 1))} دستگاه`, '',
        'هزینه از خزانه واقعی کسر می‌شود.'].join('\n'),
        [[M('✅ تأیید و ارتقا', `car:updo:${token}`), M('❌ لغو', `car:cancel:${token}`)], [M('⬅️ بازگشت', `car:line:${m.key}`)]]);
    } else if (sub === 'cancel' || sub === 'do' || sub === 'updo') {
      const token = rest[1] ?? '';
      if (!/^[a-z0-9]{16}$/.test(token)) throw new Error('پیش‌نمایش نامعتبر است.');
      const at = nowSeconds();
      const stateName = sub === 'do' ? 'car:trade' : sub === 'updo' ? 'car:upgrade' : null;
      const flow = sub === 'cancel'
        ? await ctx.db.first<{ data: string }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id}
          AND state IN ('car:trade','car:upgrade') AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data)
          AND json_extract(data, '$.token') = ${token} RETURNING data`)
        : await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id}
          AND state = ${stateName} AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token}`);
      if (!flow) throw new Error('این پیش‌نمایش تغییر کرده، منقضی یا قبلاً استفاده شده است.');
      if (sub === 'cancel') { await edit(ctx, chatId, messageId, '❌ عملیات لغو شد.', [[M('🚗 خط تولید خودرو', 'car:home')]]); }
      else {
        const data = JSON.parse(flow.data) as { model: string; level: number; side: CarSide; qty: number };
        if (sub === 'updo') {
          const r = await upgradeCarLine(ctx.db, nation, data.model, Number(data.level), identity, token, at);
          await edit(ctx, chatId, messageId, `✅ خط ${escapeHtml(r.nameFa)} به سطح ${r.level} رسید.\nهزینه: ${money(r.cost)}\nتولید روزانه: ${formatNumber(r.dailyOutput)} دستگاه`, [[M('🚗 مدیریت خطوط', 'car:home')]]);
        } else {
          if (data.side !== 'buy' && data.side !== 'sell') throw new Error('نوع معامله نامعتبر است.');
          const r = await tradeCar(ctx.db, ctx.env, nation, data.model, data.side, Number(data.qty), identity, token, at);
          await edit(ctx, chatId, messageId, `✅ ${r.side === 'buy' ? 'خرید' : 'فروش'} ${escapeHtml(r.nameFa)} انجام شد.\nتعداد: ${formatNumber(r.quantity)}\nقیمت هر دستگاه: ${money(r.unitPrice)}\nمبلغ نهایی: ${money(r.total)}\nشناسه: <code>${r.tradeId}</code>`, [[M('🚗 بازار خودرو', 'car:home')]]);
        }
      }
    } else { await answer('دستور ناشناخته است.', true); return { handled: 'car:unknown' }; }
    await answer();
    return { handled: `car:${sub}` };
  } catch (err) {
    await answer(err instanceof Error ? err.message : 'خطا در عملیات خودرو.', true);
    return { handled: 'car:error' };
  }
}
