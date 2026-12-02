import { sql } from '../core/sql';
import { nowSeconds, faDateLong, faTimeShort } from '../core/format';
import { randomToken } from '../core/ids';
import { deliverPackNotice, packDetails, savePack, sendPack, validatePack, type PackInput } from '../services/adminPackService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
const validKey = (key: string) => /^[a-z0-9_]{1,25}$/.test(key);
async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}
async function store(ctx: OpsCtx, userId: number, state: string, data: unknown) {
  const now = nowSeconds();
  await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
    VALUES (${userId}, ${state}, NULL, ${JSON.stringify(data)}, ${now}, ${now + 3600})
    ON CONFLICT (user_id) DO UPDATE SET state = excluded.state, nation_id = NULL, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`);
}
async function home(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const packs = await ctx.db.all<{ pack_key: string; name_fa: string; configured: number; price_toman: number | null }>(
    sql`SELECT pack_key, name_fa, configured, price_toman FROM admin_packs ORDER BY CASE pack_key WHEN 'gold' THEN 0 WHEN 'silver' THEN 1 WHEN 'economy' THEN 2 ELSE 3 END, created_at, pack_key LIMIT 40`);
  const text = ['🎁 <b>مدیریت پک‌ها</b>', '', 'پک فقط پس از تأیید نهایی به کشورِ دارای مالک ارسال می‌شود؛ گزارش عمومی منتشر نمی‌شود.',
    'پک‌های نقره‌ای و اقتصادی تا تنظیم محتوای واقعی غیرقابل ارسال‌اند.', '',
    ...packs.map((p) => `• ${escapeHtml(p.name_fa)} — ${Number(p.configured) ? '✅ تنظیم‌شده' : '⚠️ نیازمند تنظیم'} — ${p.price_toman === null ? 'قیمت تعیین نشده' : `${formatNumber(Number(p.price_toman))} تومان`}`)].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = packs.map((p) => [M(`${Number(p.configured) ? '🎁' : '⚠️'} ${p.name_fa}`, `adm:packs:view:${p.pack_key}`)]);
  rows.push([M('➕ افزودن پک دلخواه', 'adm:packs:new')], [M('📜 تاریخچهٔ خصوصی ارسال‌ها', 'adm:packs:history')], [M('⬅️ پنل مدیریت', 'adm:home')]);
  await edit(ctx, chatId, messageId, text, rows);
}
async function view(ctx: OpsCtx, chatId: number, messageId: number | null, key: string) {
  const p = await packDetails(ctx.db, key);
  const text = [`🎁 <b>${escapeHtml(p.name_fa)}</b>`, '', `قیمت: ${p.price_toman === null ? 'تعیین نشده' : `${formatNumber(Number(p.price_toman))} تومان`}`,
    `💵 پول: ${formatNumber(p.money)} دلار`, `تصویر: ${p.image_url ? escapeHtml(p.image_url) : 'ندارد'}`, `وضعیت: ${p.configured ? 'تنظیم شده' : 'در انتظار محتوای واقعی'}`,
    '', '<b>تجهیزات:</b>', ...(p.items.length ? p.items.map((i) => `• ${escapeHtml(i.name_fa)} (${escapeHtml(i.code)}): ${formatNumber(i.quantity)}${i.active ? '' : ' ⚠️ ناموجود'}`) : ['—'])].join('\n');
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  if (p.configured && p.items.every((i) => i.active)) rows.push([M('📤 انتخاب کشور برای ارسال', `adm:packs:targets:${key}:0`)]);
  rows.push([M('✏️ ویرایش پک', `adm:packs:edit:${key}`)], [M('⬅️ پک‌ها', 'adm:packs')]);
  await edit(ctx, chatId, messageId, text, rows);
}
async function targets(ctx: OpsCtx, chatId: number, messageId: number | null, key: string, page: number) {
  const pack = await packDetails(ctx.db, key);
  if (!pack.configured || !pack.items.every((i) => i.active)) throw new Error('ابتدا محتوای واقعی پک را تنظیم کنید.');
  const offset = Math.max(0, Math.floor(page || 0)) * 10;
  const nations = await ctx.db.all<{ id: number; flag: string; name: string; telegram_user_id: number }>(sql`SELECT n.id, n.flag, n.name, u.telegram_user_id FROM nations n JOIN users u ON u.id = n.owner_user_id
    WHERE n.status NOT IN ('dissolved','banned') AND u.status = 'active' ORDER BY n.name LIMIT 11 OFFSET ${offset}`);
  const rows: KeyboardRow<InlineKeyboardButton>[] = nations.slice(0, 10).map((n) => [M(`${n.flag} ${n.name}`, `adm:packs:target:${key}:${n.id}`)]);
  const nav: InlineKeyboardButton[] = [];
  if (page > 0) nav.push(M('◀️ قبلی', `adm:packs:targets:${key}:${page - 1}`));
  if (nations.length > 10) nav.push(M('بعدی ▶️', `adm:packs:targets:${key}:${page + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([M('⬅️ بازگشت', `adm:packs:view:${key}`)]);
  await edit(ctx, chatId, messageId, `📤 <b>ارسال ${escapeHtml(pack.name_fa)}</b>\n\nفقط کشورهای دارای مالک نمایش داده می‌شوند. مقصد را انتخاب کنید:`, rows);
}
async function sendPreview(ctx: OpsCtx, chatId: number, messageId: number | null, actor: { userId: number }, key: string, nationId: number) {
  const pack = await packDetails(ctx.db, key);
  const nation = await ctx.db.first<{ name: string; flag: string; owner_user_id: number; telegram_user_id: number }>(sql`SELECT n.name, n.flag, n.owner_user_id, u.telegram_user_id FROM nations n JOIN users u ON u.id = n.owner_user_id
    WHERE n.id = ${nationId} AND n.status NOT IN ('dissolved','banned') AND u.status = 'active'`);
  if (!nation || !pack.configured || !pack.items.every((i) => i.active)) throw new Error('کشور مالک‌دار یا پک آماده یافت نشد.');
  const token = randomToken(16);
  await store(ctx, actor.userId, 'pack:send_confirm', { token, key, version: pack.version, nationId, ownerId: Number(nation.owner_user_id), recipientTelegramId: Number(nation.telegram_user_id) });
  const text = [`⚠️ <b>تأیید نهایی ارسال ${escapeHtml(pack.name_fa)}</b>`, '', `کشور: ${nation.flag} ${escapeHtml(nation.name)}`,
    `گیرنده: <code>${nation.telegram_user_id}</code>`, `پول: ${formatNumber(pack.money)} دلار`,
    `قیمت پک: ${pack.price_toman === null ? 'تعیین نشده' : `${formatNumber(Number(pack.price_toman))} تومان`}`, '',
    ...pack.items.map((i) => `• ${escapeHtml(i.name_fa)}: ${formatNumber(i.quantity)}`), '',
    'ارسال نهایی با موجودی و مالک واقعی ثبت می‌شود. گزارش فقط خصوصی است.'].join('\n');
  await edit(ctx, chatId, messageId, text, [[M('✅ ارسال قطعی', `adm:packs:yes:${token}`), M('❌ لغو', `adm:packs:no:${token}`)]]);
}
async function history(ctx: OpsCtx, chatId: number, messageId: number | null) {
  const rows = await ctx.db.all<{ id: string; nation_name: string; nation_flag: string; pack_name: string; money: number; created_at: number; delivery_status: string }>(
    sql`SELECT id, nation_name, nation_flag, pack_name, money, created_at, delivery_status FROM admin_pack_deliveries ORDER BY created_at DESC, id DESC LIMIT 15`);
  const label = (s: string) => s === 'delivered' ? '✅ پیام ارسال شد' : s === 'unknown' ? '⚠️ بررسی پیام خصوصی' : '⏳ در صف';
  const lines = rows.map((r) => `• ${r.nation_flag} ${escapeHtml(r.nation_name)} — ${escapeHtml(r.pack_name)} — ${formatNumber(Number(r.money))}$\n  ${faDateLong(Number(r.created_at))} ${faTimeShort(Number(r.created_at))} تهران — ${label(r.delivery_status)}\n  <code>${r.id}</code>`);
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = rows.filter((r) => r.delivery_status === 'unknown').map((r) => [M(`⚠️ بررسی ${r.id.slice(0, 8)}`, `adm:packs:check:${r.id}`)]);
  keyboard.push([M('⬅️ پک‌ها', 'adm:packs')]);
  await edit(ctx, chatId, messageId, ['📜 <b>تاریخچهٔ خصوصی پک‌ها</b>', '', ...(lines.length ? lines : ['هنوز پکی ارسال نشده است.'])].join('\n'), keyboard);
}
const EXAMPLE = '{"name":"پک سفارشی","priceToman":50000,"money":1000000,"imageUrl":null,"equipment":[{"code":"su57","quantity":5}]}';
async function editPrompt(ctx: OpsCtx, chatId: number, messageId: number | null, userId: number, key: string, version: number) {
  await store(ctx, userId, 'pack:edit_input', { key, expectedVersion: version });
  const text = ['✏️ <b>تنظیم محتوای پک</b>', '', 'مشخصات را به صورت JSON در یک پیام بفرستید؛ برای نداشتن تصویر یا قیمت، مقدار null بدهید.',
    'کد تجهیزات باید کد واقعی کاتالوگ و تعداد عدد صحیح باشد. پول و قیمت به ترتیب دلار و تومان‌اند.', '', `<code>${escapeHtml(EXAMPLE)}</code>`].join('\n');
  await edit(ctx, chatId, messageId, text, [[M('❌ لغو', 'adm:packs')]]);
}

/** Called only after the router checked the primary admin role. */
export async function handleAdminPacks(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } },
  actor: { userId: number; telegramId: number }, rest: string[]): Promise<boolean> {
  if (rest[0] !== 'packs') return false;
  const chatId = cb.message?.chat.id ?? actor.telegramId; const messageId = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  try {
    if (chatId !== actor.telegramId) throw new Error('مدیریت پک فقط در گفت‌وگوی خصوصی مدیر ممکن است.');
    const sub = rest[1] ?? ''; const key = rest[2] ?? '';
    if (!sub) { await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state IN ('pack:edit_input','pack:edit_confirm','pack:send_confirm')`); await home(ctx, chatId, messageId); }
    else if (sub === 'view' && validKey(key)) await view(ctx, chatId, messageId, key);
    else if (sub === 'targets' && validKey(key)) await targets(ctx, chatId, messageId, key, Number(rest[3]) || 0);
    else if (sub === 'target' && validKey(key) && Number.isSafeInteger(Number(rest[3])) && Number(rest[3]) > 0) await sendPreview(ctx, chatId, messageId, actor, key, Number(rest[3]));
    else if (sub === 'history') await history(ctx, chatId, messageId);
    else if (sub === 'new') await editPrompt(ctx, chatId, messageId, actor.userId, `p_${randomToken(16)}`, 0);
    else if (sub === 'edit' && validKey(key)) { const p = await packDetails(ctx.db, key); await editPrompt(ctx, chatId, messageId, actor.userId, key, p.version); }
    else if ((sub === 'yes' || sub === 'no' || sub === 'edityes' || sub === 'editno') && /^[a-z0-9]{16}$/.test(key)) {
      const state = sub.startsWith('edit') ? 'pack:edit_confirm' : 'pack:send_confirm'; const cancel = sub === 'no' || sub === 'editno'; const at = nowSeconds();
      const flow = cancel
        ? await ctx.db.first<{ data: string }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = ${state} AND json_valid(data) AND json_extract(data,'$.token') = ${key} RETURNING data`)
        : await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = ${state}
          AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data,'$.token') = ${key}`);
      if (!flow) {
        const old = await ctx.db.first(sql`SELECT id FROM admin_pack_deliveries WHERE admin_user_id = ${actor.userId} AND request_token = ${key}`);
        if (sub === 'yes' && old) { await answer('این پک قبلاً ثبت شده است.'); return true; }
        throw new Error('پیش‌نمایش قدیمی، منقضی یا قبلاً استفاده شده است.');
      }
      const data = JSON.parse(flow.data) as { key: string; version: number; nationId: number; expectedVersion: number; canonical: string };
      if (cancel) await home(ctx, chatId, messageId);
      else if (sub === 'yes') {
        const out = await sendPack(ctx.db, ctx.env, actor, data.key, Number(data.version), Number(data.nationId), key, at);
        const status = await ctx.db.first<{ delivery_status: string }>(sql`SELECT delivery_status FROM admin_pack_deliveries WHERE id = ${out.id}`);
        await edit(ctx, chatId, messageId, `✅ پک در دارایی واقعی کشور ثبت شد.\nشناسه: <code>${out.id}</code>\nپیام خصوصی: ${status?.delivery_status === 'delivered' ? 'ارسال شد' : 'در صف یا نیازمند بررسی'}\nگزارش عمومی ارسال نشد.`, [[M('📜 تاریخچه', 'adm:packs:history')], [M('⬅️ پک‌ها', 'adm:packs')]]);
      } else {
        await savePack(ctx.db, actor, data.key, Number(data.expectedVersion), JSON.parse(data.canonical) as PackInput, key, at);
        await view(ctx, chatId, messageId, data.key);
      }
    } else if (sub === 'check' && /^[a-f0-9-]{36}$/.test(key)) {
      const row = await ctx.db.first<{ nation_name: string; pack_name: string; image_url: string | null }>(sql`SELECT nation_name, pack_name, image_url FROM admin_pack_deliveries WHERE id = ${key} AND delivery_status = 'unknown'`);
      if (!row) throw new Error('این پیام نیازمند بررسی نیست.');
      const rows: KeyboardRow<InlineKeyboardButton>[] = [[M('✅ رسید متنی موجود است', `adm:packs:rv:present:${key}`)],
        [M('📤 رسید و تصویر موجود نیستند', `adm:packs:rv:absent:${key}`)]];
      if (row.image_url) rows.push([M('🖼 تصویر هست؛ رسید متنی نیست', `adm:packs:rv:photo:${key}`)]);
      rows.push([M('⬅️ تاریخچه', 'adm:packs:history')]);
      await edit(ctx, chatId, messageId, `⚠️ <b>بررسی پیام خصوصی</b>\n\nبرای جلوگیری از تکرار، پس از بررسی با گیرنده وضعیت واقعی را انتخاب کنید.\n${escapeHtml(row.nation_name)} — ${escapeHtml(row.pack_name)}\n<code>${key}</code>`, rows);
    } else if (sub === 'rv' && ['present','absent','photo'].includes(key) && /^[a-f0-9-]{36}$/.test(rest[3] ?? '')) {
      const id = rest[3]!; const now = nowSeconds();
      const updated = await ctx.db.first(sql`UPDATE admin_pack_deliveries SET delivery_status = ${key === 'present' ? 'delivered' : 'pending'},
        image_delivered = CASE WHEN ${key === 'photo'} THEN 1 WHEN ${key === 'absent'} THEN 0 ELSE image_delivered END,
        delivery_next_at = ${now}, delivery_claim = NULL, delivery_claimed_at = NULL, delivery_error = ${key === 'present' ? 'verified_by_admin' : null}
        WHERE id = ${id} AND delivery_status = 'unknown' RETURNING id`);
      if (!updated) throw new Error('این پیام قبلاً بررسی شده است.');
      if (key !== 'present') await deliverPackNotice(ctx.db, ctx.env, id, now);
      await history(ctx, chatId, messageId);
    } else throw new Error('گزینهٔ پک نامعتبر است.');
    await answer(); return true;
  } catch (err) { await answer(err instanceof Error ? err.message : 'خطای پک.', true); return true; }
}

export async function handlePackText(ctx: OpsCtx, identity: { userId: number; telegramId: number }, chatId: number, flow: { state: string; data: string | null }, text: string) {
  if (chatId !== identity.telegramId) { await ctx.tg.sendMessage(chatId, 'مدیریت پک فقط در گفت‌وگوی خصوصی مدیر ممکن است.'); return { handled: 'pack:private_only' }; }
  try {
    const previous = JSON.parse(flow.data ?? '{}') as { key: string; expectedVersion: number };
    const input = validatePack(JSON.parse(text));
    const names = await ctx.db.all<{ code: string; name_fa: string; quantity: number; active: number }>(sql`SELECT json_extract(j.value,'$.code') AS code, t.name_fa,
      json_extract(j.value,'$.quantity') AS quantity, COALESCE(t.is_active, 0) AS active FROM json_each(${JSON.stringify(input.equipment)}) j
      LEFT JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')`);
    if (names.some((r) => !r.name_fa || Number(r.active) !== 1)) throw new Error('یک یا چند کد تجهیزات وجود ندارد یا غیرفعال است.');
    if (names.reduce((n, r) => n + r.name_fa.length + 32, 0) > 3000) throw new Error('فهرست تجهیزات برای یک رسید کامل بیش از حد طولانی است.');
    const token = randomToken(16);
    await store(ctx, identity.userId, 'pack:edit_confirm', { token, key: previous.key, expectedVersion: Number(previous.expectedVersion), canonical: JSON.stringify(input) });
    const preview = [`✏️ <b>تأیید تنظیم ${escapeHtml(input.name)}</b>`, '', `قیمت: ${input.priceToman === null ? 'تعیین نشده' : `${formatNumber(input.priceToman)} تومان`}`,
      `پول: ${formatNumber(input.money)} دلار`, `تصویر: ${input.imageUrl ? escapeHtml(input.imageUrl) : 'ندارد'}`, '',
      ...(names.length ? names.map((r) => `• ${escapeHtml(r.name_fa)}: ${formatNumber(Number(r.quantity))}`) : ['بدون تجهیزات']), '', 'پس از تأیید، این محتوا قابل ارسال است.'].join('\n');
    await ctx.tg.sendMessage(chatId, preview, { inline: [[M('✅ ذخیره', `adm:packs:edityes:${token}`), M('❌ لغو', `adm:packs:editno:${token}`)]] });
    return { handled: 'pack:edit_preview' };
  } catch (err) {
    await ctx.tg.sendMessage(chatId, `⚠️ ${escapeHtml(err instanceof Error ? err.message : 'فرمت نامعتبر است.')}\nنمونهٔ معتبر:\n<code>${escapeHtml(EXAMPLE)}</code>`);
    return { handled: 'pack:edit_invalid' };
  }
}
