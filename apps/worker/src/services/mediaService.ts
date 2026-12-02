import { ATTACK_MEDIA, CITY_PREVIEW_MEDIA, type AttackType } from '@ww/shared';
import type { Env } from '../types';
import { FLAG_IMAGE_CODES, SYMBOL_FLAG_IMAGE_KEYS } from './flagAssets';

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

/**
 * ایموجی پرچم را به کد ISO 3166-1 alpha-2 تمیز می‌کند (نمادهای regional indicator).
 * پرچم‌های غیرواقعی (گروهک‌ها: 🏴/🌙/🟢/…) → null برمی‌گرداند.
 */
export function flagEmojiToIso(flag: string): string | null {
  const cps = [...String(flag ?? '').trim()]
    .map((ch) => ch.codePointAt(0) ?? 0)
    .filter((cp) => cp >= 0x1f1e6 && cp <= 0x1f1ff);
  if (cps.length !== 2) return null;
  return cps.map((cp) => String.fromCharCode(cp - 0x1f1e6 + 65)).join('').toLowerCase();
}

/**
 * آدرس عکس واقعی پرچم کشور (فایل داخلی مخزن — /media/flags/<iso>.png).
 * نمادهای انتخابی بازی تصویر مخصوص خود را دارند؛ نماد ناشناخته بنر عمومی دارد.
 * اگر پایهٔ مدیا تنظیم نشده باشد → null (ربات/کانال متن‌only).
 */
export function flagPhotoUrl(env: Partial<Env> | null | undefined, flagEmoji: string | null | undefined): string | null {
  const base = mediaBaseUrl(env);
  if (!base) return null;
  const iso = flagEmoji ? flagEmojiToIso(flagEmoji) : null;
  if (iso && FLAG_IMAGE_CODES.has(iso)) return join(base, `/media/flags/${iso}.png`);
  // For the game's non-country emoji flags, render the actual selected symbol(s)
  // rather than using the same banner for every group.
  const symbolKey = [...String(flagEmoji ?? '')]
    .map((ch) => ch.codePointAt(0) ?? 0)
    .filter((cp) => cp !== 0xfe0e && cp !== 0xfe0f)
    .map((cp) => cp.toString(16)).join('-');
  if (SYMBOL_FLAG_IMAGE_KEYS.has(symbolKey)) return join(base, `/media/flags/custom-${symbolKey}.png`);
  return join(base, '/media/flags/_group.png');
}
