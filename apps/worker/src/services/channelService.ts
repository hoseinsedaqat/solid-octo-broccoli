import type { Db } from '../core/db';
import { nowSeconds } from '../core/format';
import { TelegramApi, escapeHtml } from '../bot/telegram';
import type { Env } from '../types';
import { publish } from './newsService';

export const CHANNEL_TAGLINE = '🌐 کانال رسمی World War';

/** کانال رسمی انتشار اخبار (پیش‌فرض همان کانال بازی است) */
export function channelIdOf(env: Env): string {
  return (env.TELEGRAM_CHANNEL_ID || '@Worldwar140').trim();
}

export interface ChannelPostInput {
  kind: 'news' | 'event' | 'war' | 'statement' | 'admin' | 'alliance';
  title: string;
  body: string;
  nationId?: number | null;
  targetNationId?: number | null;
  warId?: number | null;
  statementId?: number | null;
}

export interface ChannelPostResult {
  announcementId: number;
  messageId: number | null;
  delivered: boolean;
}

/**
 * انتشار خبر در کانال رسمی + ثبت همان خبر در فید اخبار بازی (announcements).
 * شکست تحویل کانال هرگز عملیات بازی را Fail نمی‌کند — خبر در فید ذخیره می‌شود.
 */
export async function publishToChannel(db: Db, env: Env, input: ChannelPostInput): Promise<ChannelPostResult> {
  const announcementId = await publish(db, {
    kind: input.kind,
    title: input.title,
    body: input.body,
    nationId: input.nationId ?? null,
    targetNationId: input.targetNationId ?? null,
    warId: input.warId ?? null,
    statementId: input.statementId ?? null,
  });
  if (!env.BOT_TOKEN) return { announcementId, messageId: null, delivered: false };
  const channel = channelIdOf(env);
  if (!channel) return { announcementId, messageId: null, delivered: false };
  try {
    const text = [`<b>${escapeHtml(input.title)}</b>`, '', input.body, '', CHANNEL_TAGLINE].join('\n');
    const msg = (await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(channel, text, { disablePreview: true })) as
      | { message_id?: number }
      | null;
    return { announcementId, messageId: msg?.message_id ?? null, delivered: true };
  } catch (err) {
    console.error('[channel] ارسال به کانال ناموفق بود:', err instanceof Error ? err.message : err);
    return { announcementId, messageId: null, delivered: false };
  }
}

/**
 * مهلت دفاع پس از حمله — دقیقاً ۴۰ دقیقه از زمان ثبت حمله برای همهٔ بازیکنان یکسان است؛
 * با خروج از ربات یا خاموش‌شدن گوشی متوقف نمی‌شود (مهلت روی دیتابیس است، نه روی کلاینت).
 * عمداً قابل تنظیم با متغیر محیطی نیست — همهٔ کشورها باید یک مهلت واحد داشته باشند.
 */
export const DEFENSE_WINDOW_SECONDS = 40 * 60;

export function nowSec(): number {
  return nowSeconds();
}
