import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';

/** وضعیت «تعمیرات ربات» — خاموش بودن یعنی بازیکنان دسترسی ندارند ولی پنل مدیریت فعال می‌ماند */
const KEY = 'bot_maintenance';

export async function botMaintenanceEnabled(db: Db): Promise<boolean> {
  try {
    const row = await db.first<{ value: string }>(sql`SELECT value FROM economy_settings WHERE key = ${KEY}`);
    if (!row) return false;
    const parsed = JSON.parse(String(row.value));
    return String(parsed) === '1';
  } catch {
    return false;
  }
}

export async function setBotMaintenance(db: Db, on: boolean): Promise<void> {
  const now = nowSeconds();
  await db.run(
    sql`INSERT INTO economy_settings (key, value, value_type, updated_by, updated_at) VALUES (${KEY}, ${JSON.stringify(on ? '1' : '0')}, 'json', NULL, ${now})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
}
