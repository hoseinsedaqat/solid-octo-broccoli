import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { adjustCarPrices, deliverCarTrade, resolveUnknownCarTrade } from '../services/carService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import { audit } from '../services/auditService';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
const validId = (id: string) => /^[a-f0-9-]{36}$/.test(id);
interface Model { model_key: string; name_fa: string; emoji: string; sell_price: number; min_price: number; max_price: number }
async function models(ctx: OpsCtx) {
  return ctx.db.all<Model>(sql`SELECT model_key, name_fa, emoji, sell_price, min_price, max_price FROM car_models ORDER BY CASE model_key
    WHEN 'peugeot' THEN 1 WHEN 'pride' THEN 2 WHEN 'lambo' THEN 3 ELSE 4 END`);
}
async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}
async function home(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const all = await models(ctx);
  const text = ['🚗 <b>کنترل قیمت بازار خودرو</b>', '', 'قیمت‌ها برای همه یکسان و هر ۳۰ دقیقه خودکار به‌روز می‌شوند.',
    'برای تغییر دستی یک خودرو یا همهٔ خودروها را انتخاب کنید:', '',
    ...all.map((m) => `${m.emoji} ${escapeHtml(m.name_fa)}: ${formatNumber(m.sell_price)} $ (فروش)`)].join('\n');
  const bs = all.map((m) => M(`${m.emoji} ${m.name_fa}`, `adm:carprices:select:${m.model_key}`));
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [bs.slice(0, 2), bs.slice(2, 4),
    [M('🌍 همه خودروها', 'adm:carprices:select:all')], [M('📨 گزارش معاملات در صف', 'adm:carqueue')], [M('⬅️ بازگشت', 'adm:home')]];
  await edit(ctx, chatId, messageId, text, keyboard);
}
async function select(ctx: OpsCtx, chatId: number, messageId: number | null, key: string) {
  const all = await models(ctx); const m = all.find((x) => x.model_key === key);
  if (key !== 'all' && !m) throw new Error('خودرو یافت نشد.');
  const text = `🚗 <b>${m ? escapeHtml(m.name_fa) : 'همه خودروها'}</b>\n\nدرصد افزایش یا کاهش قیمت را انتخاب کنید؛ پیش از اعمال تأیید می‌خواهیم.`;
  const row = (p: number) => M(`${p > 0 ? '+' : ''}${p}٪`, `adm:carprices:preview:${key}:${p}`);
  await edit(ctx, chatId, messageId, text, [[row(1), row(5), row(10)], [row(-1), row(-5), row(-10)], [M('⬅️ بازگشت', 'adm:carprices')]]);
}
async function queue(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const items = await ctx.db.all<{ trade_id: string; nation_name: string; status: string }>(sql`SELECT trade_id, nation_name, status FROM car_trades
    WHERE status IN ('pending','sending','unknown') ORDER BY created_at LIMIT 10`);
  const statusFa = (s: string) => s === 'unknown' ? '⚠️ بررسی کانال' : s === 'sending' ? 'در حال ارسال' : 'در صف';
  const text = ['📨 <b>وضعیت گزارش معاملات خودرو</b>', '',
    'در صورت قطع مبهم ارتباط، شناسه معامله را در کانال بررسی کنید تا گزارش تکراری نشود.', '',
    ...(items.length ? items.map((x) => `• <code>${x.trade_id}</code> — ${escapeHtml(x.nation_name)}: ${statusFa(x.status)}`) : ['همه گزارش‌ها ارسال شده‌اند.'])].join('\n');
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = items.filter((x) => x.status === 'unknown').map((x) => [M(`⚠️ بررسی ${x.trade_id.slice(0, 8)}`, `adm:carqueue:check:${x.trade_id}`)]);
  keyboard.push([M('🔄 تازه‌سازی', 'adm:carqueue')], [M('⬅️ بازگشت', 'adm:carprices')]);
  await edit(ctx, chatId, messageId, text, keyboard);
}
async function queueCheck(ctx: OpsCtx, chatId: number, messageId: number | null, id: string): Promise<boolean> {
  const row = await ctx.db.first<{ nation_name: string; nation_flag: string; name_fa: string; side: string; quantity: number; total: number }>(sql`SELECT t.nation_name, t.nation_flag, m.name_fa, t.side, t.quantity, t.total
    FROM car_trades t JOIN car_models m ON m.model_key = t.model_key WHERE t.trade_id = ${id} AND t.status = 'unknown'`);
  if (!row) return false;
  const text = ['⚠️ <b>بررسی گزارش معامله خودرو</b>', '',
    'چند دقیقه صبر کنید و شناسه معامله را در کانال جست‌وجو کنید. انتخاب اشتباه ممکن است اعلان را تکرار کند یا باعث ارسال‌نشدن آن شود.', '',
    `شناسه: <code>${id}</code>`, `${escapeHtml(row.nation_flag)} ${escapeHtml(row.nation_name)} — ${escapeHtml(row.name_fa)}`,
    `${row.side === 'buy' ? 'خرید' : 'فروش'} ${formatNumber(row.quantity)} دستگاه؛ مبلغ ${formatNumber(row.total)}$`].join('\n');
  await edit(ctx, chatId, messageId, text, [[M('✅ بررسی کردم؛ پیام موجود است', `adm:carqueue:resolve:present:${id}`)],
    [M('📤 بررسی کردم؛ پیام موجود نیست', `adm:carqueue:resolve:absent:${id}`)], [M('⬅️ بازگشت', 'adm:carqueue')]]);
  return true;
}

/** Called only after the router has checked that the actor is the primary admin. */
export async function handleAdminCars(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } },
  actor: { userId: number; telegramId: number }, rest: string[]): Promise<boolean> {
  if (rest[0] !== 'carprices' && rest[0] !== 'carqueue') return false;
  const chatId = cb.message?.chat.id ?? actor.telegramId;
  const messageId = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  try {
    if (rest[0] === 'carqueue') {
      if (!rest[1]) await queue(ctx, chatId, messageId);
      else if (rest[1] === 'check' && validId(rest[2] ?? '')) {
        const ok = await queueCheck(ctx, chatId, messageId, rest[2]!);
        if (!ok) throw new Error('گزارش نیازمند بررسی نیست.');
      } else if (rest[1] === 'resolve' && (rest[2] === 'present' || rest[2] === 'absent') && validId(rest[3] ?? '')) {
        const id = rest[3]!; const exists = rest[2] === 'present';
        if (!(await resolveUnknownCarTrade(ctx.db, id, exists))) throw new Error('این گزارش قبلاً بررسی شده است.');
        await audit(ctx.db, { actor, action: 'car.announcement_review', targetType: 'car_trade', after: { tradeId: id, exists } });
        if (!exists) await deliverCarTrade(ctx.db, ctx.env, id);
        await queue(ctx, chatId, messageId);
      } else throw new Error('گزینهٔ گزارش نامعتبر است.');
    } else if (!rest[1]) await home(ctx, chatId, messageId);
    else if (rest[1] === 'select') await select(ctx, chatId, messageId, rest[2] ?? '');
    else if (rest[1] === 'preview') {
      const key = rest[2] ?? ''; const pct = Number(rest[3]);
      const all = await models(ctx); const selected = key === 'all' ? all : all.filter((m) => m.model_key === key);
      if (!selected.length || ![-10, -5, -1, 1, 5, 10].includes(pct)) throw new Error('درصد یا خودرو نامعتبر است.');
      const at = nowSeconds(); const token = randomToken(16);
      await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
        VALUES (${actor.userId}, 'car:adminprice', NULL, ${JSON.stringify({ token, model: key, pct: pct / 100 })}, ${at}, ${at + 3600})
        ON CONFLICT (user_id) DO UPDATE SET state = excluded.state, nation_id = NULL, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`);
      const text = ['🚗 <b>تأیید تغییر قیمت خودرو</b>', '', `تغییر: ${pct > 0 ? '+' : ''}${pct}٪`,
        ...selected.map((m) => {
          const next = Math.min(Number(m.max_price), Math.max(Number(m.min_price), Math.round(Number(m.sell_price) * (1 + pct / 100))));
          return `${m.emoji} ${escapeHtml(m.name_fa)}: ${formatNumber(m.sell_price)} ← ${formatNumber(next)} $`;
        }), '', 'قیمت‌ها هنگام تأیید دوباره بررسی و ثبت می‌شوند.'].join('\n');
      await edit(ctx, chatId, messageId, text, [[M('✅ تأیید تغییر', `adm:carprices:yes:${token}`), M('❌ لغو', `adm:carprices:no:${token}`)]]);
    } else if ((rest[1] === 'yes' || rest[1] === 'no') && /^[a-z0-9]{16}$/.test(rest[2] ?? '')) {
      const token = rest[2]!; const at = nowSeconds();
      const flow = rest[1] === 'no'
        ? await ctx.db.first<{ data: string }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'car:adminprice'
          AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token} RETURNING data`)
        : await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'car:adminprice'
          AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token}`);
      if (!flow) throw new Error('این تأیید قدیمی است یا قبلاً استفاده شده است.');
      if (rest[1] === 'yes') {
        const data = JSON.parse(flow.data) as { model: string; pct: number };
        await adjustCarPrices(ctx.db, data.model, Number(data.pct), actor.userId, token, at);
      }
      await home(ctx, chatId, messageId);
    } else throw new Error('دستور مدیریت خودرو نامعتبر است.');
    await answer();
    return true;
  } catch (err) {
    await answer(err instanceof Error ? err.message : 'خطای بازار خودرو.', true);
    return true;
  }
}
