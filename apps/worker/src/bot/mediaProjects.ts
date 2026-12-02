import { MEDIA_PROJECTS, mediaProjectDef, type MediaProjectCategory } from '@ww/shared';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { loadNationOwnedBy, type NationRow } from '../db/queries';
import { mediaProjectsState, startMediaProject } from '../services/mediaProjectService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
const money = (n: number) => `${formatNumber(n)}$`;
async function edit(ctx: OpsCtx, chatId: number, messageId: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (messageId) await ctx.tg.editMessageText(chatId, messageId, text, inline);
  else await ctx.tg.sendMessage(chatId, text, { inline });
}
async function menu(ctx: OpsCtx, chatId: number, messageId: number | null, nation: NationRow, category: MediaProjectCategory) {
  const state = await mediaProjectsState(ctx.db, nation.id, nowSeconds(), ctx.env);
  const current = await ctx.db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  const items = state.items.filter((p) => p.category === category);
  const text = [category === 'game' ? '🎮 <b>ساخت بازی</b>' : '🎬 <b>ساخت فیلم</b>', '',
    `💰 خزانه: ${money(Number(current?.treasury ?? 0))}`, '⏳ مدت ساخت: ۳۰ دقیقه واقعی',
    '💵 درآمد روزانه فقط پس از تکمیل به درآمد ملی اضافه می‌شود.', '',
    ...items.map((p) => `${p.emoji} <b>${escapeHtml(p.nameFa)}</b> — هزینه ${money(p.cost)} | درآمد ${money(p.dailyIncome)}/روز${p.unique ? ' | حداکثر یک' : ' | نامحدود'}${p.active || p.building ? ` | ${p.active} فعال، ${p.building} در حال ساخت` : ''}`)].join('\n');
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = items.map((p) => [M(`${p.emoji} ${p.nameFa}${p.unique && p.active + p.building > 0 ? ' ✅' : ''}`, `media:ask:${p.key}`)]);
  keyboard.push([M('📦 پروژه‌های من', 'media:assets')], [M('⬅️ بازگشت به ساخت‌وساز', 'build:home')]);
  await edit(ctx, chatId, messageId, text, keyboard);
}

export async function handleMediaCallback(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } },
  identity: { userId: number; telegramId: number }, rest: string[]): Promise<{ handled: string }> {
  const chatId = cb.message?.chat.id ?? identity.telegramId;
  const messageId = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  const nation = await loadNationOwnedBy(ctx.db, identity.userId);
  if (!nation) { await answer('ابتدا کشور بسازید.', true); return { handled: 'media:no_nation' }; }
  const sub = rest[0] ?? '';
  try {
    if ((sub === 'list' && (rest[1] === 'film' || rest[1] === 'game')) || sub === 'assets') {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id} AND state = 'media:confirm'`);
      if (sub === 'list') await menu(ctx, chatId, messageId, nation, rest[1] as MediaProjectCategory);
      else {
        const state = await mediaProjectsState(ctx.db, nation.id, nowSeconds(), ctx.env);
        const rows = state.items.filter((i) => i.active || i.building);
        const text = ['🎬 <b>پروژه‌های بازی و فیلم من</b>', '',
          ...(rows.length ? rows.map((p) => `${p.emoji} ${escapeHtml(p.nameFa)} — ${p.active} فعال، ${p.building} در حال ساخت`) : ['هنوز پروژه‌ای ندارید.']),
          '', `درآمد روزانه پروژه‌های فعال: ${money(state.dailyIncome)}`].join('\n');
        await edit(ctx, chatId, messageId, text, [[M('🎮 بازی‌ها', 'media:list:game'), M('🎬 فیلم‌ها', 'media:list:film')], [M('⬅️ ساخت‌وساز', 'build:home')]]);
      }
    } else if (sub === 'ask') {
      const def = mediaProjectDef(rest[1] ?? '');
      if (!def) throw new Error('پروژه نامعتبر است.');
      const state = await mediaProjectsState(ctx.db, nation.id, nowSeconds(), ctx.env);
      const entry = state.items.find((x) => x.key === def.key)!;
      if (entry.unique && entry.active + entry.building > 0) throw new Error('این پروژه قبلاً ساخته شده یا در حال ساخت است.');
      const current = await ctx.db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
      const token = randomToken(16); const at = nowSeconds();
      await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, nation_id, state, data, updated_at, expires_at)
        VALUES (${identity.userId}, ${nation.id}, 'media:confirm', ${JSON.stringify({ token, key: def.key })}, ${at}, ${at + 3600})
        ON CONFLICT (user_id) DO UPDATE SET nation_id = excluded.nation_id, state = excluded.state, data = excluded.data,
        updated_at = excluded.updated_at, expires_at = excluded.expires_at`);
      const text = [`${def.emoji} <b>تأیید ساخت ${escapeHtml(def.nameFa)}</b>`, '',
        `هزینه: ${money(def.cost)}`, `درآمد پس از تکمیل: ${money(def.dailyIncome)} در روز`, 'زمان: ۳۰ دقیقه واقعی',
        `محدودیت: ${def.unique ? 'حداکثر یک پروژه' : 'نامحدود'}`, `خزانه کنونی: ${money(Number(current?.treasury ?? 0))}`, '',
        'موجودی و سقف پروژه در لحظهٔ تأیید مجدداً بررسی می‌شود.'].join('\n');
      await edit(ctx, chatId, messageId, text, [[M('✅ تأیید و ساخت', `media:yes:${token}`), M('❌ لغو', `media:no:${token}`)],
        [M('⬅️ بازگشت', `media:list:${def.category}`)]]);
    } else if ((sub === 'yes' || sub === 'no') && /^[a-z0-9]{16}$/.test(rest[1] ?? '')) {
      const token = rest[1]!; const at = nowSeconds();
      const flow = sub === 'no'
        ? await ctx.db.first<{ data: string }>(sql`DELETE FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id}
          AND state = 'media:confirm' AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token} RETURNING data`)
        : await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id = ${identity.userId} AND nation_id = ${nation.id}
          AND state = 'media:confirm' AND (expires_at IS NULL OR expires_at > ${at}) AND json_valid(data) AND json_extract(data, '$.token') = ${token}`);
      if (!flow) throw new Error('این پیش‌نمایش منقضی شده، تغییر کرده یا قبلاً استفاده شده است.');
      const data = JSON.parse(flow.data) as { key: string };
      const def = MEDIA_PROJECTS.find((x) => x.key === data.key);
      if (!def) throw new Error('پروژه نامعتبر است.');
      if (sub === 'no') await menu(ctx, chatId, messageId, nation, def.category);
      else {
        const r = await startMediaProject(ctx.db, nation, data.key, identity, token, at);
        await edit(ctx, chatId, messageId, [`✅ ساخت ${escapeHtml(r.def.nameFa)} آغاز شد.`, '', `هزینه: ${money(r.def.cost)}`,
          `خزانه: ${money(r.treasury)}`, 'زمان تکمیل: ۳۰ دقیقه', `درآمد پس از تکمیل: ${money(r.def.dailyIncome)}/روز`,
          `شناسه: <code>${r.id}</code>`].join('\n'), [[M('⬅️ بازگشت به پروژه‌ها', `media:list:${r.def.category}`)]]);
      }
    } else throw new Error('دستور ناشناخته است.');
    await answer();
    return { handled: `media:${sub}` };
  } catch (err) {
    await answer(err instanceof Error ? err.message : 'خطا در عملیات پروژه.', true);
    return { handled: 'media:error' };
  }
}
