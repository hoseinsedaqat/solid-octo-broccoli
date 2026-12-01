/**
 * «🎛️ کنترل وضعیت جنگ‌ها» — کنترل مستقل باز/بسته بودن حملهٔ زمینی، هوایی و دریایی.
 *
 * قانون‌ها (طبق خواست ادمین بازی):
 *  - سه کلید مستقل در feature_flags: groundAttackEnabled / airAttackEnabled / navalAttackEnabled
 *  - هر کلید را خاموش کنید فقط همان نوع حمله برای همهٔ بازیکنان مسدود می‌شود؛ دو نوع دیگر دست‌نخورده می‌مانند
 *  - فقط حمله‌های تازه مسدود می‌شوند؛ تاریخچه، گزارش‌ها و جنگ‌های ثبت‌شده دست نمی‌خورند
 *  - روشن‌کردن دوباره، بلافاصله برای همهٔ بازیکنان دوباره فعال می‌شود
 */
import { GAME_SETTING_KEYS } from '@ww/shared';
import type { SettingsBundle } from '../core/settings';
import { setSettingsBulk, loadSettings } from '../core/settings';
import { ApiError } from '../core/errors';
import type { AttackType } from '@ww/shared';

export type WarAttackFlag = 'groundAttackEnabled' | 'airAttackEnabled' | 'navalAttackEnabled';

export const WAR_ATTACK_FLAGS: { key: AttackType; label: string; emoji: string; flag: WarAttackFlag }[] = [
  { key: 'land', label: 'زمینی', emoji: '🪖', flag: 'groundAttackEnabled' },
  { key: 'air', label: 'هوایی', emoji: '✈️', flag: 'airAttackEnabled' },
  { key: 'naval', label: 'دریایی', emoji: '🚢', flag: 'navalAttackEnabled' },
];

const BY_KEY = new Map(WAR_ATTACK_FLAGS.map((f) => [f.key, f]));

export function warAttackFlagFor(type: AttackType): WarAttackFlag {
  return BY_KEY.get(type)!.flag;
}

export function isWarAttackOpen(features: SettingsBundle['features'], type: AttackType): boolean {
  return features[warAttackFlagFor(type)] !== false;
}

/** خطای کاربری برای حملهٔ بسته — استفاده در مسیرهای ثبت حمله */
export function assertWarAttackOpen(settings: SettingsBundle, type: AttackType): void {
  if (!isWarAttackOpen(settings.features, type)) {
    const def = BY_KEY.get(type)!;
    throw ApiError.forbidden(`🔒 حملهٔ ${def.label} در حال حاضر توسط مدیر بسته شده است. بعداً دوباره تلاش کنید.`);
  }
}

/** خطوط وضعیت برای نمایش در پنل ادمین و منوی حملهٔ بازیکنان */
export function warStatusLines(features: SettingsBundle['features']): string[] {
  return WAR_ATTACK_FLAGS.map((f) => {
    const open = features[f.flag] !== false;
    return `${f.emoji} ${f.label}: ${open ? '✅ باز' : '🔒 بسته'}`;
  });
}

/** یک کلید را برعکس می‌کند و bundle تازه برمی‌گرداند (برای ربات ادمین) */
export async function toggleWarAttackFlag(db: Parameters<typeof setSettingsBulk>[0], type: AttackType, actorUserId: number | null): Promise<{ nowOpen: boolean }> {
  const fresh = await loadSettings(db, { force: true });
  const flag = warAttackFlagFor(type);
  const next = { ...fresh.features, [flag]: !(fresh.features[flag] !== false) };
  await setSettingsBulk(db, { [GAME_SETTING_KEYS.features]: next }, actorUserId);
  return { nowOpen: next[flag] };
}
