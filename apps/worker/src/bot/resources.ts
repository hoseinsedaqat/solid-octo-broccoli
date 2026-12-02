import { REFINED_PRODUCTS, REFINERY_RECIPES, RESOURCES } from '@ww/shared';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { extract, resourceState, sellResource, startRefinery } from '../services/resourceService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
const money = (n: number) => `${formatNumber(n)}$`;
type Mode = 'extract' | 'sell' | 'refine';
async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}
async function menu(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, mode: Mode | 'warehouse') {
  const state = await resourceState(ctx.db, nation);
  if (mode === 'warehouse') {
    const text = ['📦 <b>انبار منابع کشور</b>', '', ...[...state.resources, ...state.products].map((r) => `${r.emoji} ${escapeHtml(r.nameFa)}: <b>${formatNumber(r.stock)}</b> ${escapeHtml(r.unitFa)}`)].join('\n');
    await edit(ctx, chatId, messageId, text, [[M('⬅️ منابع کشور', 'mgr:resources')]]);
    return;
  }
  if (mode === 'refine') {
    const text = ['🏭 <b>پالایش منابع</b>', '', ...REFINERY_RECIPES.map((r) => {
      const input = RESOURCES.find((x) => x.key === r.inputKey)!;
      const output = REFINED_PRODUCTS.find((x) => x.key === r.outputKey)!;
      return `${input.emoji} ${input.nameFa} ← ${output.emoji} ${output.nameFa} | ${formatNumber(r.inputQty)} ← ${formatNumber(r.outputQty)} | ${money(r.cost)} | ${r.minutes} دقیقه`;
    }), '', ...state.refineryOps.map((op) => `⏳ ${op.recipeKey}: ${formatNumber(op.outputQty)} واحد، ${Math.ceil(op.completesInSeconds / 60)} دقیقه باقی‌مانده`)].join('\n');
    await edit(ctx, chatId, messageId, text, [...REFINERY_RECIPES.map((r) => [M(`${r.emoji} ${RESOURCES.find((x) => x.key === r.inputKey)!.nameFa} ← ${REFINED_PRODUCTS.find((x) => x.key === r.outputKey)!.nameFa}`, `res:detail:refine:${r.key}`)]), [M('⬅️ منابع کشور', 'mgr:resources')]]);
    return;
  }
  const text = [mode === 'extract' ? '⛏️ <b>استخراج منابع</b>' : '💰 <b>بازار فروش منابع</b>', '',
    ...state.resources.map((r) => mode === 'sell'
      ? `${r.emoji} ${r.nameFa}: موجودی ${formatNumber(r.stock)} ${r.unitFa} | قیمت ${money(r.market)} | ارزش ${money(Math.floor(r.stock * r.market))}`
      : `${r.emoji} ${r.nameFa}: ذخایر ${formatNumber(r.reserves)} | تأسیسات فعال ${formatNumber(r.wells)} | ظرفیت ${formatNumber(r.capacity)}`)].join('\n');
  const buttons = state.resources.map((r) => M(`${r.emoji} ${r.nameFa}`, `res:detail:${mode}:${r.key}`));
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) keyboard.push(buttons.slice(i, i + 2));
  keyboard.push([M('⬅️ منابع کشور', 'mgr:resources')]);
  await edit(ctx, chatId, messageId, text, keyboard);
}

async function detail(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, mode: Mode, key: string) {
  const state = await resourceState(ctx.db, nation);
  const r = mode === 'refine' ? null : state.resources.find((x) => x.key === key);
  const recipe = mode === 'refine' ? REFINERY_RECIPES.find((x) => x.key === key) : null;
  if ((mode === 'refine' && !recipe) || (mode !== 'refine' && !r)) throw new Error('منبع یا دستور پالایش یافت نشد.');
  const prefix = `res:qty:${mode}:${key}`;
  const options = mode === 'sell' ? [100, 200, 500] : [100, 500, 1000, 5000];
  const buttons = options.map((n) => M(formatNumber(n), `${prefix}:${n}`));
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = [];
  for (let i = 0; i < buttons.length; i += 2) keyboard.push(buttons.slice(i, i + 2));
  keyboard.push([M(mode === 'extract' ? 'حداکثر ظرفیت' : mode === 'sell' ? 'فروش همه' : 'حداکثر موجودی', `${prefix}:all`)], [M('⬅️ بازگشت', `res:list:${mode}`)]);
  let text: string;
  if (recipe) {
    const raw = state.resources.find((x) => x.key === recipe.inputKey)!;
    const out = REFINED_PRODUCTS.find((x) => x.key === recipe.outputKey)!;
    text = [`🏭 <b>پالایش ${raw.nameFa} به ${out.nameFa}</b>`, '', `موجودی ورودی: ${formatNumber(raw.stock)} ${raw.unitFa}`,
      `برای هر ${formatNumber(recipe.inputQty)} ورودی: ${formatNumber(recipe.outputQty)} خروجی و ${money(recipe.cost)} هزینه`, `مدت: ${recipe.minutes} دقیقه`, '', 'مقدار ورودی را انتخاب کنید:'].join('\n');
  } else if (mode === 'extract') {
    const op = state.extractionOps.find((x) => x.resourceKey === key);
    text = [`⛏️ <b>استخراج ${r!.nameFa}</b>`, '', `ذخایر: ${formatNumber(r!.reserves)} ${r!.unitFa}`,
      `تأسیسات فعال: ${formatNumber(r!.wells)}`, `ظرفیت: ${formatNumber(r!.capacity)}`, `هزینه: ${money(r!.extractCost)}`, 'مدت: ۳۰ دقیقه',
      ...(op ? [`⏳ عملیات جاری: ${formatNumber(op.quantity)} — ${Math.ceil(op.completesInSeconds / 60)} دقیقه باقی‌مانده`] : []), '', 'مقدار را انتخاب کنید:'].join('\n');
  } else text = [`💰 <b>فروش ${r!.nameFa}</b>`, '', `موجودی: ${formatNumber(r!.stock)} ${r!.unitFa}`,
    `قیمت واحد: ${money(r!.market)}`, `ارزش کل: ${money(Math.floor(r!.stock * r!.market))}`, '', 'مقدار فروش را انتخاب کنید:'].join('\n');
  await edit(ctx, chatId, messageId, text, keyboard);
}

async function preview(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, userId: number, mode: Mode, key: string, raw: string) {
  const state = await resourceState(ctx.db, nation);
  const recipe = mode === 'refine' ? REFINERY_RECIPES.find((x) => x.key === key) : null;
  const resource = state.resources.find((r) => r.key === (recipe?.inputKey ?? key));
  if (!resource || (mode === 'refine' && !recipe)) throw new Error('منبع نامعتبر است.');
  let qty = raw === 'all' ? (mode === 'extract' ? Math.floor(Math.min(resource.capacity, resource.reserves)) : mode === 'refine' ? Math.floor(resource.stock) : resource.stock) : Number(raw);
  if (mode !== 'sell') qty = Math.floor(qty);
  if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000_000 || (mode === 'refine' && qty < 2)) throw new Error('مقدار معتبر نیست.');
  if (mode === 'extract' && (qty > resource.capacity || qty > resource.reserves || state.extractionOps.some((x) => x.resourceKey === key))) throw new Error('ظرفیت یا ذخایر کافی نیست یا استخراج در جریان است.');
  if (mode !== 'extract' && qty > resource.stock) throw new Error('موجودی انبار کافی نیست.');
  const price = mode === 'extract' ? resource.extractCost : mode === 'sell' ? Math.floor(qty * resource.market) : Math.ceil(qty * recipe!.cost / recipe!.inputQty);
  if (mode !== 'sell' && price > state.treasury) throw new Error('خزانه کافی نیست.');
  const token = randomToken(16); const at = nowSeconds();
  await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, nation_id, state, data, updated_at, expires_at)
    VALUES (${userId}, ${nation.id}, 'resource:confirm', ${JSON.stringify({ token, kind: mode, key, qty })}, ${at}, ${at + 3600})
    ON CONFLICT (user_id) DO UPDATE SET nation_id = excluded.nation_id, state = excluded.state, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`);
  const name = mode === 'refine' ? `${resource.nameFa} به ${REFINED_PRODUCTS.find((x) => x.key === recipe!.outputKey)!.nameFa}` : resource.nameFa;
  const text = [`${mode === 'extract' ? '⛏️' : mode === 'sell' ? '💰' : '🏭'} <b>تأیید ${mode === 'extract' ? 'استخراج' : mode === 'sell' ? 'فروش' : 'پالایش'} ${escapeHtml(name)}</b>`, '',
    `مقدار: ${formatNumber(qty)} ${resource.unitFa}`, `${mode === 'sell' ? 'دریافتی' : 'هزینه'} فعلی: ${money(price)}`,
    ...(mode === 'refine' ? [`خروجی: ${formatNumber(Math.floor(qty * recipe!.outputQty / recipe!.inputQty))} واحد`] : []),
    ...(mode === 'sell' ? [] : ['مدت: ۳۰ دقیقه واقعی']), '', 'موجودی و شرایط هنگام تأیید دوباره بررسی می‌شوند.'].join('\n');
  await edit(ctx, chatId, messageId, text, [[M('✅ تأیید', `res:yes:${token}`), M('❌ لغو', `res:no:${token}`)], [M('⬅️ بازگشت', `res:detail:${mode}:${key}`)]]);
}

export async function handleResourceCallback(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } },
  identity: { userId: number; telegramId: number }, rest: string[]): Promise<{ handled: string }> {
  const chatId = cb.message?.chat.id ?? identity.telegramId; const messageId = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  const nation = await loadNationOwnedBy(ctx.db, identity.userId);
  if (!nation) { await answer('ابتدا کشور بسازید.', true); return { handled: 'resource:no_nation' }; }
  const sub = rest[0] ?? '';
  try {
    if (['list', 'detail', 'warehouse'].includes(sub)) {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'resource:confirm'`);
    }
    if (sub === 'warehouse') await menu(ctx, chatId, messageId, nation, 'warehouse');
    else if (sub === 'list' && ['extract', 'sell', 'refine'].includes(rest[1] ?? '')) await menu(ctx, chatId, messageId, nation, rest[1] as Mode);
    else if (sub === 'detail' && ['extract', 'sell', 'refine'].includes(rest[1] ?? '')) await detail(ctx, chatId, messageId, nation, rest[1] as Mode, rest[2] ?? '');
    else if (sub === 'qty' && ['extract', 'sell', 'refine'].includes(rest[1] ?? '')) await preview(ctx, chatId, messageId, nation, identity.userId, rest[1] as Mode, rest[2] ?? '', rest[3] ?? '');
    else if ((sub === 'yes' || sub === 'no') && /^[a-z0-9]{16}$/.test(rest[1] ?? '')) {
      const token = rest[1]!; const at = nowSeconds();
      const flow = sub === 'no'
        ? await ctx.db.first<{ data: string }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'resource:confirm'
          AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token} RETURNING data`)
        : await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'resource:confirm'
          AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token}`);
      if (!flow) {
        const existing = await ctx.db.first<{ id: string }>(sql`SELECT id FROM resource_actions WHERE nation_id = ${nation.id} AND request_id = ${token}`);
        if (sub === 'yes' && existing) { await answer('این درخواست قبلاً انجام شده است.'); return { handled: 'resource:replay' }; }
        throw new Error('این پیش‌نمایش تغییر کرده، منقضی یا استفاده شده است.');
      }
      const data = JSON.parse(flow.data) as { kind: Mode; key: string; qty: number };
      if (sub === 'no') await menu(ctx, chatId, messageId, nation, data.kind);
      else {
        if (data.kind === 'extract') {
          const result = await extract(ctx.db, nation, data.key, Number(data.qty), at, token, { userId: identity.userId });
          await edit(ctx, chatId, messageId, `✅ استخراج آغاز شد.\nمقدار: ${formatNumber(result.extracted)}\nهزینه: ${money(result.cost)}\n⏳ محصول پس از ۳۰ دقیقه به انبار می‌رسد.`, [[M('⬅️ استخراج', 'res:list:extract')]]);
        } else if (data.kind === 'sell') {
          const result = await sellResource(ctx.db, nation, data.key, Number(data.qty), null, at, token, { userId: identity.userId });
          await edit(ctx, chatId, messageId, `✅ فروش انجام شد.\nمقدار: ${formatNumber(result.sold)}\nدریافتی: ${money(result.total)}\nخزانه: ${money(result.treasury)}`, [[M('⬅️ بازار فروش', 'res:list:sell')]]);
        } else if (data.kind === 'refine') {
          const result = await startRefinery(ctx.db, nation, data.key, at, Number(data.qty), token, { userId: identity.userId });
          await edit(ctx, chatId, messageId, `✅ پالایش آغاز شد.\nورودی: ${formatNumber(result.inputQty)}\nخروجی: ${formatNumber(result.outputQty)}\nهزینه: ${money(result.cost)}\n⏳ زمان: ۳۰ دقیقه`, [[M('⬅️ پالایش', 'res:list:refine')]]);
        } else throw new Error('عملیات نامعتبر است.');
      }
    } else throw new Error('دستور ناشناخته است.');
    await answer(); return { handled: `resource:${sub}` };
  } catch (err) { await answer(err instanceof Error ? err.message : 'خطا در عملیات منابع.', true); return { handled: 'resource:error' }; }
}
