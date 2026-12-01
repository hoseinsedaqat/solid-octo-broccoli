import { ATTACK_MEDIA, CITY_PREVIEW_MEDIA, type AttackType } from '@ww/shared';
import type { Env } from '../types';

/**
 * «رسانهٔ بازی»: فایل‌های public/media فرانت همراه خود بازی سرو می‌شوند؛
 * تلگرام از سرور بازی آن‌ها را fetch می‌کند. MEDIA_BASE_URL در صورت ست‌شدن
 * جایگزین PUBLIC_BASE_URL می‌شود (مثلاً وقتی مدیا روی دامنهٔ دیگری است).
 * اگر هیچ‌کدام در دسترس نباشد → null (ربات بدون عکس، فقط متن ارسال می‌کند).
 */
export function mediaBaseUrl(env: Partial<Env> | null | undefined): string | null {
  const raw = ((env?.MEDIA_BASE_URL as string | undefined) || env?.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  // در تولید همیشه https است؛ http فقط برای محیط محلی/تست‌های محلی پذیرفته می‌شود
  if (!/^https?:\/\//.test(raw)) return null;
  if (raw.includes('SUBDOMAIN')) return null; // مقدار نمونه/جایگزین‌نشدهٔ wrangler.jsonc را لینک واقعی نکن
  return raw;
}

function join(base: string, path: string): string {
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

/** دو عکس مخصوص نوع حمله: [صحنهٔ نبرد همان نوع, پیشروی نیروهای زمینی] */
export function attackMediaUrls(env: Partial<Env> | null | undefined, type: AttackType): [string, string] | null {
  const base = mediaBaseUrl(env);
  if (!base) return null;
  const m = ATTACK_MEDIA[type] ?? ATTACK_MEDIA.air;
  return [join(base, m.scene), join(base, m.advance)];
}

/** تصویر پیش‌نمایش «🏙️ ساخت شهر اختصاصی» */
export function cityPreviewUrl(env: Partial<Env> | null | undefined): string | null {
  const base = mediaBaseUrl(env);
  if (!base) return null;
  return join(base, CITY_PREVIEW_MEDIA);
}
