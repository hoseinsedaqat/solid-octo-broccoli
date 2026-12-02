import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { deliverConstructionNotice } from '../services/constructionNoticeService';
import { deliverMilitaryMessage } from '../services/militaryOutboxService';
import { deliverExercise } from '../services/exerciseService';
import { deliverMediaProjectNotice } from '../services/mediaProjectService';
import { channelIdOf } from '../services/channelService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
type Kind = 'c' | 'm' | 'e' | 'p';
interface PendingNotice { kind: Kind; seq: number; id: string; destination: string; summary: string; at: number }
// Telegram callback data is limited to 64 bytes. Bind a compact fingerprint to
// the actual event so an old button cannot resolve a reused SQLite rowid.
async function fingerprint(n: PendingNotice): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([n.kind,n.seq,n.id,n.at])));
  return [...new Uint8Array(bytes).slice(0,8)].map((b)=>b.toString(16).padStart(2,'0')).join('');
}

async function edit(ctx: OpsCtx, chat: number, message: number | null, text: string, rows: KeyboardRow<InlineKeyboardButton>[]) {
  if (message) await ctx.tg.editMessageText(chat, message, text, rows);
  else await ctx.tg.sendMessage(chat, text, { inline: rows });
}
async function findNotice(ctx: OpsCtx, kind: Kind, seq: number): Promise<PendingNotice | null> {
  if (kind === 'c') return ctx.db.first<PendingNotice>(sql`SELECT 'c' AS kind,rowid AS seq,event_id AS id,CAST(telegram_id AS TEXT) AS destination,title || ' — ' || body AS summary,created_at AS at FROM construction_notices WHERE rowid=${seq} AND status='unknown'`);
  if (kind === 'm') return ctx.db.first<PendingNotice>(sql`SELECT 'm' AS kind,rowid AS seq,id,chat_id AS destination,text AS summary,created_at AS at FROM military_message_outbox WHERE rowid=${seq} AND status='unknown'`);
  if (kind === 'e') return ctx.db.first<PendingNotice>(sql`SELECT 'e' AS kind,rowid AS seq,id,${channelIdOf(ctx.env)} AS destination,'رزمایش ' || nation_flag || ' ' || nation_name || ' — ' || template_name AS summary,starts_at AS at FROM military_exercises WHERE rowid=${seq} AND delivery_status='unknown'`);
  return ctx.db.first<PendingNotice>(sql`SELECT 'p' AS kind,rowid AS seq,id,CAST(delivery_telegram_id AS TEXT) AS destination,'تکمیل پروژهٔ ' || name_fa AS summary,completes_at AS at FROM media_projects WHERE rowid=${seq} AND delivery_status='unknown'`);
}
async function queue(ctx: OpsCtx, chat: number, message: number | null, page: number) {
  const offset = Math.max(0, Math.min(100_000, Math.floor(page || 0))) * 8;
  const items = await ctx.db.all<PendingNotice>(sql`SELECT 'c' AS kind,rowid AS seq,event_id AS id,CAST(telegram_id AS TEXT) AS destination,title AS summary,created_at AS at FROM construction_notices WHERE status='unknown'
    UNION ALL SELECT 'm',rowid,id,chat_id,substr(text,1,80),created_at FROM military_message_outbox WHERE status='unknown'
    UNION ALL SELECT 'e',rowid,id,${channelIdOf(ctx.env)},'رزمایش ' || nation_name,starts_at FROM military_exercises WHERE delivery_status='unknown'
    UNION ALL SELECT 'p',rowid,id,CAST(delivery_telegram_id AS TEXT),'پروژهٔ ' || name_fa,completes_at FROM media_projects WHERE delivery_status='unknown'
    ORDER BY at,kind,seq LIMIT 9 OFFSET ${offset}`);
  const labels: Record<Kind,string> = {c:'ساخت',m:'پیام نظامی',e:'رزمایش',p:'رسانه'};
  const visible = items.slice(0,8);
  const lines = visible.map((x) => `• ${labels[x.kind]} · ${escapeHtml(x.summary.slice(0,70))} · <code>${escapeHtml(x.id)}</code>`);
  const kb: KeyboardRow<InlineKeyboardButton>[] = visible.map((x) => [M(`⚠️ بررسی ${labels[x.kind]} #${x.seq}`, `adm:notices:check:${x.kind}:${x.seq}`)]);
  const nav: InlineKeyboardButton[] = [];
  if (offset > 0) nav.push(M('◀️ قبلی', `adm:notices:page:${Math.floor(offset / 8) - 1}`));
  if (items.length > 8) nav.push(M('بعدی ▶️', `adm:notices:page:${Math.floor(offset / 8) + 1}`));
  if (nav.length) kb.push(nav);
  kb.push([M('🔄 تازه‌سازی','adm:notices')],[M('⬅️ پنل مدیریت','adm:home')]);
  await edit(ctx,chat,message,['📨 <b>پیام‌های با نتیجهٔ نامشخص</b>','','پس از بررسی شناسه در کانال یا با گیرنده، وضعیت را تعیین کنید؛ ارسال خودکار پیام مبهم متوقف است.','',...(lines.length ? lines : ['پیام مبهمی در این صفحه نیست.'])].join('\n'),kb);
}

/** Router has already verified primary-admin authorization; only private chat can review. */
export async function handleAdminNotices(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } }, actor: { userId: number; telegramId: number }, rest: string[]): Promise<boolean> {
  if (rest[0] !== 'notices') return false;
  const chat = cb.message?.chat.id ?? actor.telegramId, message = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id,text,alert);
  try {
    if (chat !== actor.telegramId) throw new Error('بررسی پیام‌ها فقط در گفت‌وگوی خصوصی مدیر اصلی ممکن است.');
    if (!rest[1] || rest[1] === 'page') await queue(ctx,chat,message,Number(rest[2]) || 0);
    else {
      const kind = rest[2] as Kind, seq = Number(rest[3]);
      if (!['c','m','e','p'].includes(kind) || !Number.isSafeInteger(seq) || seq <= 0) throw new Error('شناسهٔ پیام نامعتبر است.');
      if (rest[1] === 'check') {
        const notice = await findNotice(ctx,kind,seq);
        if (!notice) throw new Error('این پیام دیگر نیازمند بررسی نیست.');
        const token = await fingerprint(notice);
        await edit(ctx,chat,message,['⚠️ <b>بررسی وضعیت ارسال</b>','','چند دقیقه صبر کنید و شناسه را در مقصد زیر بررسی کنید. انتخاب اشتباه ممکن است باعث تکرار یا از دست رفتن پیام شود.',
          `مقصد: <code>${escapeHtml(String(notice.destination ?? 'نامشخص'))}</code>`,`شناسه: <code>${escapeHtml(notice.id)}</code>`,'',escapeHtml(notice.summary.slice(0,1200))].join('\n'),[
          [M('✅ بررسی کردم؛ پیام موجود است',`adm:notices:resolve:${kind}:${seq}:p:${token}`)],
          [M('📤 بررسی کردم؛ پیام موجود نیست',`adm:notices:resolve:${kind}:${seq}:a:${token}`)],
          [M('⬅️ بازگشت','adm:notices')],
        ]);
      } else if (rest[1] === 'resolve' && ['p','a'].includes(rest[4] ?? '')) {
        const notice = await findNotice(ctx,kind,seq);
        if (!notice || rest[5] !== await fingerprint(notice)) throw new Error('این پیش‌نمایش قدیمی است؛ دوباره پیام را بررسی کنید.');
        const present = rest[4] === 'p', at = nowSeconds(), marker = present ? 'verified_by_admin' : null, next = present ? 'delivered' : 'pending';
        const update = kind === 'c'
          ? sql`UPDATE construction_notices SET status=${next},next_attempt_at=${at},last_error=${marker},claim_token=NULL,claimed_at=NULL WHERE rowid=${seq} AND event_id=${notice.id} AND status='unknown' RETURNING event_id AS id`
          : kind === 'm'
            ? sql`UPDATE military_message_outbox SET status=${next},next_attempt_at=${at},last_error=${marker},claim_token=NULL,claimed_at=NULL WHERE rowid=${seq} AND id=${notice.id} AND status='unknown' RETURNING id`
            : kind === 'e'
              ? sql`UPDATE military_exercises SET delivery_status=${next},delivery_next_at=${at},delivery_error=${marker},delivery_claim=NULL,delivery_claimed_at=NULL WHERE rowid=${seq} AND id=${notice.id} AND delivery_status='unknown' RETURNING id`
              : sql`UPDATE media_projects SET delivery_status=${next},delivery_next_at=${at},delivery_error=${marker},delivery_claim=NULL,delivery_claimed_at=NULL WHERE rowid=${seq} AND id=${notice.id} AND delivery_status='unknown' RETURNING id`;
        const audit = sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,after_json,created_at)
          SELECT ${actor.userId},${actor.telegramId},'notice.manual_review','notice',json_object('kind',${kind},'eventId',${notice.id},'rowid',${seq},'present',${present ? 1 : 0}),${at}
          WHERE changes() = 1`;
        const result = await ctx.db.batch([update,audit]);
        const row = result[0]?.results?.[0] as { id: string } | undefined;
        if (!row) throw new Error('این پیام قبلاً بررسی شده است.');
        if (!present) {
          if (kind === 'c') await deliverConstructionNotice(ctx.db,ctx.env,row.id,at);
          else if (kind === 'm') await deliverMilitaryMessage(ctx.db,ctx.env,row.id,at);
          else if (kind === 'e') await deliverExercise(ctx.db,ctx.env,row.id,at);
          else await deliverMediaProjectNotice(ctx.db,ctx.env,row.id,at);
        }
        await queue(ctx,chat,message,0);
      } else throw new Error('گزینهٔ بررسی پیام نامعتبر است.');
    }
    await answer(); return true;
  } catch (err) { await answer(err instanceof Error ? err.message : 'خطای بررسی پیام.',true); return true; }
}
