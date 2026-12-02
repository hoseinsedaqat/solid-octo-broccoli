/**
 * «🎛️ کنترل وضعیت جنگ‌ها» — کنترل مستقل باز/بسته بودن حملهٔ زمینی، هوایی و دریایی.
 *
 * قانون‌ها (طبق خواست ادمین بازی):
 *  - سه کلید مستقل در feature_flags: groundAttackEnabled / airAttackEnabled / navalAttackEnabled
 *  - هر کلید را خاموش کنید فقط همان نوع حمله برای همهٔ بازیکنان مسدود می‌شود؛ دو نوع دیگر دست‌نخورده می‌مانند
 *  - فقط حمله‌های تازه مسدود می‌شوند؛ تاریخچه، گزارش‌ها و جنگ‌های ثبت‌شده دست نمی‌خورند
 *  - روشن‌کردن دوباره، بلافاصله برای همهٔ بازیکنان دوباره فعال می‌شود
 *  - مدیر ابتدا دکمه(های) موردنظر را **انتخاب** می‌کند (فقط در همین جلسه علامت می‌خورند)
 *    و فقط با زدن «تأیید و اعمال تغییرات» وضعیت نهایی ثبت می‌شود — بدون تأیید هیچ تغییری رخ نمی‌دهد
 *  - وضعیت باز/بسته بودن در دیتابیس (game_settings.feature_flags) ذخیره می‌شود؛ با خاموش/روشن‌شدن ربات از بین نمی‌رود
 */
import { FEATURE_FLAGS, GAME_SETTING_KEYS } from '@ww/shared';
import type { SettingsBundle } from '../core/settings';
import { invalidateSettingsCache } from '../core/settings';
import { ApiError } from '../core/errors';
import type { AttackType } from '@ww/shared';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import type { Db } from '../core/db';

export type WarAttackFlag = 'groundAttackEnabled' | 'airAttackEnabled' | 'navalAttackEnabled';

export const WAR_ATTACK_FLAGS: { key: AttackType; label: string; emoji: string; flag: WarAttackFlag }[] = [
  { key: 'land', label: 'زمینی', emoji: '🪖', flag: 'groundAttackEnabled' },
  { key: 'air', label: 'هوایی', emoji: '✈️', flag: 'airAttackEnabled' },
  { key: 'naval', label: 'دریایی', emoji: '🚢', flag: 'navalAttackEnabled' },
];

const BY_KEY = new Map(WAR_ATTACK_FLAGS.map((f) => [f.key, f]));
const VALID_TYPES = new Set(WAR_ATTACK_FLAGS.map((f) => f.key));

export function normalizeAttackKey(type: string | undefined | null): AttackType | null {
  const t = String(type ?? '').trim() as AttackType;
  return VALID_TYPES.has(t) ? t : null;
}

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

/* ───────────── انتخاب مرحله‌ای + تأیید (ربات ادمین) ───────────── */

const FLOW_STATE = 'admwar';

export interface PendingWarSelection {
  selected: AttackType[];
  token: string;
}

function parsePendingWarSelection(data: string | null | undefined): PendingWarSelection | null {
  if (!data) return null;
  try {
    const parsed = JSON.parse(data) as { selected?: unknown; token?: unknown };
    const raw = Array.isArray(parsed?.selected) ? parsed.selected : [];
    const selected = [...new Set(raw.map((t) => normalizeAttackKey(String(t))).filter(Boolean) as AttackType[])];
    const token = String(parsed?.token ?? '');
    return selected.length && /^[a-z0-9]{16}$/.test(token) ? { selected, token } : null;
  } catch {
    return null;
  }
}

export async function loadPendingWarSelection(db: Db, userId: number): Promise<PendingWarSelection | null> {
  const row = await db.first<{ data: string | null }>(
    sql`SELECT data FROM bot_flow_states WHERE user_id = ${userId} AND state = ${FLOW_STATE}
          AND (expires_at IS NULL OR expires_at > ${nowSeconds()})`,
  );
  return parsePendingWarSelection(row?.data);
}

export async function savePendingWarSelection(db: Db, userId: number, selected: AttackType[]): Promise<PendingWarSelection | null> {
  const unique = [...new Set(selected.filter((t) => VALID_TYPES.has(t)))];
  const now = nowSeconds();
  if (unique.length === 0) {
    await clearPendingWarSelection(db, userId);
    return null;
  }
  // Each selection revision gets its own button. A button rendered for a
  // previous combination cannot apply a newer, different combination.
  const pending = { selected: unique, token: randomToken(16) };
  await db.run(
    sql`INSERT INTO bot_flow_states (user_id, state, data, updated_at, expires_at)
         VALUES (${userId}, ${FLOW_STATE}, ${JSON.stringify(pending)}, ${now}, ${now + 3600})
         ON CONFLICT (user_id) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = excluded.updated_at, expires_at = excluded.expires_at`,
  );
  return pending;
}

export async function clearPendingWarSelection(db: Db, userId: number, token?: string): Promise<boolean> {
  const res = token === undefined
    ? await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND state = ${FLOW_STATE}`)
    : await db.run(sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND state = ${FLOW_STATE}
                        AND (expires_at IS NULL OR expires_at > ${nowSeconds()})
                        AND json_valid(data) AND json_extract(data, '$.token') = ${token}`);
  return Boolean(res.meta.changes);
}

export interface WarApplyResult {
  /** انواع بسته‌شده در این عمل */
  closed: AttackType[];
  /** انواع بازشده در این عمل */
  opened: AttackType[];
  features: SettingsBundle['features'];
}

/**
 * اعمال قطعی تغییر وضعیت برای انواع انتخاب‌شده — فقط از همین‌جا فراخوانی می‌شود
 * (پس از زدن دکمهٔ «تأیید و اعمال تغییرات»). هیچ مسیر دیگری feature_flags را عوض نمی‌کند.
 */
export async function applyPendingWarSelection(db: Db, userId: number, actorUserId: number | null, token: string): Promise<WarApplyResult | null> {
  if (!/^[a-z0-9]{16}$/.test(token)) return null;
  const now = nowSeconds();
  const pending = await db.first<{ data: string | null }>(
    sql`SELECT data FROM bot_flow_states WHERE user_id = ${userId} AND state = ${FLOW_STATE}
          AND (expires_at IS NULL OR expires_at > ${now})`,
  );
  const selection = parsePendingWarSelection(pending?.data);
  if (!selection || selection.token !== token || !pending?.data) return null;
  const selected = selection.selected;

  // Both the settings update and consumption of the exact draft are one D1
  // transaction. json_set touches only the selected keys, so an unrelated
  // simultaneous settings update is not overwritten by a stale snapshot.
  const current = "CASE WHEN json_valid(value) AND json_type(value) = 'object' THEN value ELSE '{}' END";
  const edits = selected.map((type) => {
    // Flag names come exclusively from the internal WAR_ATTACK_FLAGS table.
    const path = `$.${warAttackFlagFor(type)}`;
    return `'${path}', json(CASE WHEN COALESCE(json_extract(${current}, '${path}'), 1) = 0 THEN 'true' ELSE 'false' END)`;
  }).join(', ');
  const guard = 'SELECT 1 FROM bot_flow_states WHERE user_id = ? AND state = ? AND data = ? AND (expires_at IS NULL OR expires_at > ?)';
  const results = await db.batch([
    {
      sql: `INSERT INTO game_settings (key, value, value_type, updated_by, updated_at)
            SELECT ?, '{}', 'json', ?, ? WHERE EXISTS (${guard}) ON CONFLICT (key) DO NOTHING`,
      bindings: [GAME_SETTING_KEYS.features, actorUserId, now, userId, FLOW_STATE, pending.data, now],
    },
    {
      sql: `UPDATE game_settings SET value = json_set(${current}, ${edits}), updated_by = ?, updated_at = ?
            WHERE key = ? AND EXISTS (${guard}) RETURNING value`,
      bindings: [actorUserId, now, GAME_SETTING_KEYS.features, userId, FLOW_STATE, pending.data, now],
    },
    sql`DELETE FROM bot_flow_states WHERE user_id = ${userId} AND state = ${FLOW_STATE}
          AND data = ${pending.data} AND (expires_at IS NULL OR expires_at > ${now})`,
  ]);
  const updated = results[1]?.results?.[0] as { value?: string } | undefined;
  if (!updated?.value) return null;
  invalidateSettingsCache();
  const features = { ...FEATURE_FLAGS, ...JSON.parse(updated.value) } as SettingsBundle['features'];
  const closed = selected.filter((type) => !isWarAttackOpen(features, type));
  const opened = selected.filter((type) => isWarAttackOpen(features, type));
  return { closed, opened, features };
}
