import type { AttackType } from '@ww/shared';
import { sql } from '../core/sql';
import { humanDuration, nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { loadNationOwnedBy } from '../db/queries';
import { EXERCISE_FUEL_PER_UNIT, EXERCISE_LABEL, exerciseUnits, startExercise } from '../services/exerciseService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
const kindOf = (s: string | undefined): AttackType | null => s === 'land' || s === 'air' || s === 'naval' ? s : null;
async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}

export async function handleExerciseCallback(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } },
  identity: { userId: number; telegramId: number }, rest: string[]): Promise<{ handled: string }> {
  const chatId = cb.message?.chat.id ?? identity.telegramId; const messageId = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  const nation = await loadNationOwnedBy(ctx.db, identity.userId);
  if (!nation) { await answer('ابتدا کشور بسازید.', true); return { handled: 'exercise:no_nation' }; }
  const sub = rest[0] ?? ''; const at = nowSeconds();
  try {
    if (sub === 'home') {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'exercise:confirm'`);
      const active = await ctx.db.all<{ kind: AttackType; template_name: string; quantity: number; ends_at: number }>(sql`SELECT kind, template_name, quantity, ends_at FROM military_exercises
        WHERE nation_id = ${nation.id} AND ends_at > ${at} ORDER BY ends_at LIMIT 20`);
      const fuel = await ctx.db.first<{ stock: number }>(sql`SELECT stock FROM nation_resources WHERE nation_id = ${nation.id} AND resource_key = 'fuel'`);
      const text = ['🎖️ <b>رزمایش نظامی</b>', '', `⛽ سوخت پالایش‌شدهٔ انبار: ${formatNumber(Number(fuel?.stock ?? 0))} واحد`,
        'پاداش ۲۰٪ فقط برای نیروهای شرکت‌کننده و در دفاع است. همان نیروها به مدت ۸ ساعت از حمله قفل می‌شوند؛ پاداش نیز پس از ۸ ساعت پایان می‌یابد.',
        'تجهیزات حذف نمی‌شوند؛ سوخت واقعاً مصرف می‌شود.', '', '<b>رزمایش‌های فعال:</b>',
        ...(active.length ? active.map((r) => `• ${EXERCISE_LABEL[r.kind]}: ${formatNumber(Number(r.quantity))} × ${escapeHtml(r.template_name)} — ${humanDuration(Number(r.ends_at) - at)} باقی‌مانده`) : ['—']), '', 'نوع رزمایش را انتخاب کنید.'].join('\n');
      await edit(ctx, chatId, messageId, text, [[M('🪖 زمینی', 'ex:type:land'), M('✈️ هوایی', 'ex:type:air')], [M('🚢 دریایی', 'ex:type:naval')], [M('⬅️ عملیات نظامی', 'atk:type')]]);
    } else if (sub === 'type') {
      const kind = kindOf(rest[1]); if (!kind) throw new Error('نوع رزمایش نامعتبر است.');
      const units = (await exerciseUnits(ctx.db, nation.id, kind, at)).filter((u) => u.available > 0);
      const page = Math.max(0, Math.floor(Number(rest[2] ?? 0) || 0)); const slice = units.slice(page * 10, page * 10 + 10);
      const rows: KeyboardRow<InlineKeyboardButton>[] = slice.map((u) => [M(`${u.emoji} ${u.name_fa} — ${formatNumber(u.available)} آزاد`, `ex:item:${kind}:${u.id}`)]);
      const nav: InlineKeyboardButton[] = [];
      if (page > 0) nav.push(M('◀️ قبلی', `ex:type:${kind}:${page - 1}`));
      if ((page + 1) * 10 < units.length) nav.push(M('بعدی ▶️', `ex:type:${kind}:${page + 1}`));
      if (nav.length) rows.push(nav);
      rows.push([M('⬅️ رزمایش', 'ex:home')]);
      await edit(ctx, chatId, messageId, `🎖️ <b>رزمایش ${EXERCISE_LABEL[kind]}</b>\n\nمصرف سوخت هر واحد: ${EXERCISE_FUEL_PER_UNIT[kind]} واحد\n${slice.length ? 'تجهیزات آزاد را انتخاب کنید:' : 'تجهیزات آزاد در این بخش موجود نیست.'}`, rows);
    } else if (sub === 'item') {
      const kind = kindOf(rest[1]); const id = Number(rest[2]);
      if (!kind) throw new Error('نوع رزمایش نامعتبر است.');
      const unit = (await exerciseUnits(ctx.db, nation.id, kind, at)).find((u) => Number(u.id) === id);
      if (!unit || unit.available <= 0) throw new Error('تجهیز آزاد موجود نیست.');
      const presets = [...new Set([1, 5, 10, 20, 50, 100, unit.available].filter((n) => n <= unit.available))];
      const rows: KeyboardRow<InlineKeyboardButton>[] = [];
      for (let i = 0; i < presets.length; i += 3) rows.push(presets.slice(i, i + 3).map((n) => M(n === unit.available ? `همه (${formatNumber(n)})` : formatNumber(n), `ex:qty:${kind}:${id}:${n}`)));
      rows.push([M('⬅️ تجهیزات', `ex:type:${kind}:0`)]);
      await edit(ctx, chatId, messageId, `${unit.emoji} <b>${escapeHtml(unit.name_fa)}</b>\nتعداد آزاد: ${formatNumber(unit.available)}\nسوخت هر واحد: ${EXERCISE_FUEL_PER_UNIT[kind]}\n\nتعداد شرکت‌کننده را انتخاب کنید:`, rows);
    } else if (sub === 'qty') {
      const kind = kindOf(rest[1]); const templateId = Number(rest[2]); const qty = Number(rest[3]);
      if (!kind || !Number.isSafeInteger(qty) || qty <= 0 || qty > 1_000_000) throw new Error('تعداد یا نوع نامعتبر است.');
      const unit = (await exerciseUnits(ctx.db, nation.id, kind, at)).find((u) => Number(u.id) === templateId);
      if (!unit || qty > unit.available) throw new Error('موجودی آزاد کافی نیست.');
      const fuel = qty * EXERCISE_FUEL_PER_UNIT[kind];
      const balance = await ctx.db.first<{ stock: number }>(sql`SELECT stock FROM nation_resources WHERE nation_id = ${nation.id} AND resource_key = 'fuel'`);
      if (Number(balance?.stock ?? 0) < fuel) throw new Error('سوخت پالایش‌شدهٔ کافی در انبار وجود ندارد.');
      const token = randomToken(16);
      await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, nation_id, state, data, updated_at, expires_at)
        VALUES (${identity.userId}, ${nation.id}, 'exercise:confirm', ${JSON.stringify({ kind, templateId, qty, token })}, ${at}, ${at + 3600})
        ON CONFLICT (user_id) DO UPDATE SET nation_id = excluded.nation_id, state = excluded.state, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`);
      await edit(ctx, chatId, messageId, `🎖️ <b>تأیید رزمایش ${EXERCISE_LABEL[kind]}</b>\n\n${escapeHtml(unit.name_fa)}: ${formatNumber(qty)} واحد\nسوخت مصرفی: ${formatNumber(fuel)} واحد\nقفل حمله و پاداش دفاعی: ۸ ساعت\n\nشرایط و موجودی در لحظهٔ تأیید دوباره بررسی می‌شوند.`,
        [[M('✅ شروع رزمایش', `ex:yes:${token}`), M('❌ لغو', `ex:no:${token}`)], [M('⬅️ رزمایش', 'ex:home')]]);
    } else if ((sub === 'yes' || sub === 'no') && /^[a-z0-9]{16}$/.test(rest[1] ?? '')) {
      const token = rest[1]!;
      const flow = sub === 'no'
        ? await ctx.db.first<{ data: string }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'exercise:confirm' AND json_valid(data) AND json_extract(data,'$.token') = ${token} RETURNING data`)
        : await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'exercise:confirm' AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data,'$.token') = ${token}`);
      if (!flow) {
        const existing = await ctx.db.first(sql`SELECT id FROM military_exercises WHERE nation_id = ${nation.id} AND request_token = ${token}`);
        if (existing && sub === 'yes') { await answer('رزمایش قبلاً ثبت شده است.'); return { handled: 'exercise:replay' }; }
        throw new Error('پیش‌نمایش منقضی شده، تغییر کرده یا لغو شده است.');
      }
      if (sub === 'no') await edit(ctx, chatId, messageId, '❌ رزمایش لغو شد.', [[M('⬅️ رزمایش', 'ex:home')]]);
      else {
        const data = JSON.parse(flow.data) as { kind: AttackType; templateId: number; qty: number };
        const result = await startExercise(ctx.db, ctx.env, nation, identity, data.kind, Number(data.templateId), Number(data.qty), token, at);
        await edit(ctx, chatId, messageId, `✅ رزمایش آغاز شد.\n${escapeHtml(result.name)}: ${formatNumber(result.quantity)} واحد\nمصرف سوخت: ${formatNumber(result.fuel)} واحد\nقفل حمله و پاداش: ۸ ساعت\nشناسه: <code>${result.id}</code>`, [[M('⬅️ رزمایش', 'ex:home')]]);
      }
    } else throw new Error('دستور رزمایش نامعتبر است.');
    await answer(); return { handled: `exercise:${sub}` };
  } catch (err) { await answer(err instanceof Error ? err.message : 'خطا در رزمایش.', true); return { handled: 'exercise:error' }; }
}
