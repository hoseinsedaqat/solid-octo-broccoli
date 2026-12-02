import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';

/**
 * کسر$ از خزانه + ثبت در دفتر کل + total_spent، همه در یک batch اتمیک.
 * ماندهٔ ثبت‌شده از خزانهٔ زنده داخل batch گرفته می‌شود. عملیات فراخواننده
 * باید برای تغییر دارایی خود، اتمی‌بودن جداگانه را تضمین کند.
 */
export async function spendTreasury(
  db: Db,
  nation: NationRow,
  opts: { amount: number; referenceType: string; reason: string; meta?: Record<string, unknown> | null; idempotencyPrefix?: string; now?: number },
): Promise<number> {
  const amount=Math.max(0,Math.floor(opts.amount)), now=opts.now ?? nowSeconds();
  const key=`${opts.idempotencyPrefix ?? 'spend'}:${nation.id}:${opts.referenceType}:${uuid()}`;
  const result=await db.batch([
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reference_id,reason,meta,created_at)
      SELECT ${uuid()},n.id,${amount>0?'purchase':'revenue'},${-amount},n.treasury,n.treasury-${amount},'coin',${key},${opts.referenceType},NULL,${opts.reason},${JSON.stringify(opts.meta ?? null)},${now}
      FROM nations n WHERE n.id=${nation.id} AND n.treasury>=${amount} RETURNING balance_after`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${key}),updated_at=${now}
      WHERE id=${nation.id} AND EXISTS(SELECT 1 FROM transactions WHERE idempotency_key=${key})`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${amount},updated_at=${now}
      WHERE nation_id=${nation.id} AND EXISTS(SELECT 1 FROM transactions WHERE idempotency_key=${key})`,
  ]);
  const row=result[0]?.results?.[0] as {balance_after:number}|undefined;
  if (!row) throw ApiError.validation('موجودی ناکافی است.');
  return Number(row.balance_after);
}

/** پرداخت به خزانه + دفتر کل؛ مانده همیشه از ردیف واقعی همان تراکنش گرفته می‌شود. */
export async function creditTreasury(
  db: Db,
  nation: NationRow,
  opts: { amount: number; referenceType: string; reason: string; meta?: Record<string, unknown> | null; idempotencyPrefix?: string; now?: number },
): Promise<number> {
  const amount=Math.max(0,Math.floor(opts.amount)), now=opts.now ?? nowSeconds();
  const key=`${opts.idempotencyPrefix ?? 'credit'}:${nation.id}:${opts.referenceType}:${uuid()}`;
  const result=await db.batch([
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reference_id,reason,meta,created_at)
      SELECT ${uuid()},n.id,'revenue',${amount},n.treasury,n.treasury+${amount},'coin',${key},${opts.referenceType},NULL,${opts.reason},${JSON.stringify(opts.meta ?? null)},${now}
      FROM nations n WHERE n.id=${nation.id} RETURNING balance_after`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${key}),updated_at=${now}
      WHERE id=${nation.id} AND EXISTS(SELECT 1 FROM transactions WHERE idempotency_key=${key})`,
    sql`UPDATE nation_economy SET total_income=total_income+${amount},updated_at=${now}
      WHERE nation_id=${nation.id} AND EXISTS(SELECT 1 FROM transactions WHERE idempotency_key=${key})`,
  ]);
  const row=result[0]?.results?.[0] as {balance_after:number}|undefined;
  if (!row) throw ApiError.notFound('کشور یافت نشد.');
  return Number(row.balance_after);
}
