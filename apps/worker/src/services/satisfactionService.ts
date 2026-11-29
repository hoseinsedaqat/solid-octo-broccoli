import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { nowSeconds } from '../core/format';
import { ensureNationExt } from '../db/queries';
import { audit } from './auditService';

const clamp = (v: number) => Math.min(99, Math.max(5, Math.round(v)));

/**
 * ❤️ رضایت مردم — شاخص ملی در nation_state_ext.satisfaction (۵..۹۹).
 *
 * همهٔ تغییرات از همین گذرگاه عبور می‌کنند تا clamp و لاگ/هشدار یکدست بماند.
 * منابع تغییر طبق مشخصات:
 *   مالیات↑→خیلی↓ · درآمد↑→کمی↑ · جنگ طولانی/باخت→↓ · برد→↑ · بلایا→↓ ·
 *   ارتقای بهداشت/آموزش/رفاه→↑ · بیکاری→↓
 */
export async function adjustSatisfaction(
  db: Db,
  nationId: number,
  delta: number,
  reason: string,
  actor?: { userId: number; telegramId: number } | null,
): Promise<number> {
  const at = nowSeconds();
  try {
    await ensureNationExt(db, nationId);
  } catch {
    // ensureNationExt may race on first creation — read best effort
  }
  const row = await db.first<{ satisfaction: number }>(sql`SELECT satisfaction FROM nation_state_ext WHERE nation_id = ${nationId}`);
  const before = clamp(Number(row?.satisfaction ?? 75));
  const after = clamp(before + delta);
  if (after === before) return after;
  await db.run(sql`UPDATE nation_state_ext SET satisfaction = ${after}, updated_at = ${at} WHERE nation_id = ${nationId}`);
  // واکنش ملی: سقوط شدید رضایت، اعتراضات و اعلامیهٔ اضطراری را فعال می‌کند
  if (after < 25 && before >= 25) {
    try {
      const { notify } = await import('./notificationService');
      await notify(db, {
        nationId,
        kind: 'unrest',
        title: '✊ اعتراضات خیابانی!',
        body: 'رضایت عمومی به کمتر از ۲۵٪ رسیده است. مردم در خیابان‌ها تجمع کرده‌اند؛ اگر شرایط را بهبود ندهید، ناآرامی‌های بزرگ‌تر (شورش) در راه است.',
      });
    } catch {
      /* best effort */
    }
  }

  try {
    await audit(db, {
      actor: actor ?? null,
      action: 'nation.satisfaction',
      targetType: 'nation',
      targetId: nationId,
      before: { satisfaction: before },
      after: { satisfaction: after, delta, reason },
      reason,
    });
  } catch {
    // audit must never break the game action
  }
  return after;
}

export async function adjustStability(db: Db, nationId: number, delta: number, reason: string): Promise<number> {
  const at = nowSeconds();
  const row = await db.first<{ stability: number }>(sql`SELECT stability FROM nation_state_ext WHERE nation_id = ${nationId}`);
  const before = clamp(Number(row?.stability ?? 80));
  const after = clamp(before + delta);
  if (after === before) return after;
  await db.run(sql`UPDATE nation_state_ext SET stability = ${after}, updated_at = ${at} WHERE nation_id = ${nationId}`);
  return after;
}
