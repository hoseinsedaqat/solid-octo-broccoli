import { RESOURCES, TRANSACTION_TYPE_LABELS_FA, type TransactionType } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { dayKey, nowSeconds, toIso } from '../core/format';
import { adminTxKey, revenueCycleKey, uuid } from '../core/ids';
import { computeNation, ensureNationExt, type NationRow } from '../db/queries';
import { loadSettings, type SettingsBundle } from '../core/settings';
import { audit } from './auditService';
import { notify as pushNotification } from './notificationService';
import { sweepNationMediaProjects } from './mediaProjectService';

/**
 * index of the most recently COMPLETED income cycle.
 * cycle #k covers [anchor + k*cycle, anchor + (k+1)*cycle) and becomes payable
 * at anchor + (k+1)*cycle. Deterministic => replay-safe.
 */
export function completedCycleIndex(anchorAt: number, cycleSeconds: number, now: number): number {
  if (cycleSeconds <= 0) return -1;
  const elapsed = now - anchorAt;
  if (elapsed < cycleSeconds) return -1;
  return Math.floor(elapsed / cycleSeconds) - 1;
}

export interface CreditResult {
  nationId: number;
  status: 'credited' | 'skipped' | 'not_due' | 'no_change';
  cycleIndex: number;
  gross: number;
  tax: number;
  maintenance: number;
  net: number;
  treasuryAfter: number;
}

/**
 * Credits exactly one income cycle to one nation, idempotently.
 *
 * Double payment is impossible because:
 *  1. revenue_cycles has UNIQUE(nation_id, cycle_index);
 *  2. the `transactions` row uses idempotency_key = 'rev:<nation>:<cycle>' and
 *     has a UNIQUE index — if it already exists the whole batch aborts;
 *  3. everything runs inside a single D1 batch (one SQLite transaction).
 */
export async function creditCycle(db: Db, nation: NationRow, settings: SettingsBundle, now = nowSeconds(), dueAsOf = now): Promise<CreditResult> {
  const override = await db.first<{ income_cycle_seconds: number | null }>(sql`SELECT income_cycle_seconds FROM nation_settings WHERE nation_id = ${nation.id}`);
  const cycleSeconds = Math.max(60, override?.income_cycle_seconds ?? settings.economy.incomeCycleSeconds);
  const due = completedCycleIndex(nation.income_anchor_at, cycleSeconds, dueAsOf);
  const lastCredited = Number(nation.last_income_cycle ?? -1);
  if (due <= lastCredited) return { nationId: nation.id, status: 'not_due', cycleIndex: lastCredited, gross: 0, tax: 0, maintenance: 0, net: 0, treasuryAfter: nation.treasury };

  // Complete due projects before computing income. Historical cycles include
  // only media projects already active at the end of that particular cycle.
  const { sweepBuildProjects } = await import('./buildService');
  const { sweepCities } = await import('./cityService');
  await sweepBuildProjects(db, nation.id, now);
  await sweepCities(db, nation.id, now);
  await sweepNationMediaProjects(db, nation.id, now);
  // Some upgraded countries do not yet have their optional state row. Create
  // it before taking the revision, otherwise our own later read would mutate
  // the snapshot and unnecessarily reject the first payout.
  await ensureNationExt(db, nation.id);
  // Take the revision *before* the pending-project check. A new overdue
  // project inserted after that check must invalidate the later settlement,
  // rather than being silently included in a freshly read revision.
  const versions = await db.first<{ nation_version:number; global_version:number }>(sql`SELECT r.version AS nation_version,g.version AS global_version
    FROM nation_income_revisions r CROSS JOIN income_global_revision g WHERE r.nation_id=${nation.id} AND g.id=1`);
  if (!versions) throw ApiError.conflict('نسخهٔ محاسبهٔ سود آماده نیست؛ مهاجرت پایگاه داده را بررسی کنید.');
  if (await db.first(sql`SELECT 1 FROM media_projects WHERE nation_id = ${nation.id} AND status = 'building' AND completes_at <= ${now}
    UNION ALL SELECT 1 FROM nation_build_projects WHERE nation_id = ${nation.id} AND completes_at <= ${now}
    UNION ALL SELECT 1 FROM nation_cities WHERE nation_id = ${nation.id} AND status = 'building' AND completes_at <= ${now} LIMIT 1`)) {
    throw ApiError.conflict('پروژه‌های سررسیده هنوز در حال تسویه‌اند؛ دوباره تلاش کنید.');
  }
  const cycleIndex = lastCredited + 1;
  const cycleEnd = Number(nation.income_anchor_at) + (cycleIndex + 1) * cycleSeconds;
  // Settings are cached per isolate; reject a stale caller instead of committing
  // a snapshot based on old rates after another admin changed the rules.
  const currentSettings = await loadSettings(db, { force: true });
  if (JSON.stringify(settings.economy) !== JSON.stringify(currentSettings.economy))
    throw ApiError.conflict('تنظیمات اقتصاد تغییر کرده است؛ دوباره تلاش کنید.');
  const computed = await computeNation(db, nation, settings, { projectAsOf: cycleEnd });
  const { grossIncome, taxCost, maintenanceCost, mineIncomeEffective, factoryIncomeEffective, projectIncomeEffective } = computed.income;
  const rawNet = grossIncome - taxCost - maintenanceCost;
  const key = revenueCycleKey(nation.id, cycleIndex);
  const attempt = uuid();
  const txUuid = uuid();
  // Economic production uses the facilities that existed at this cycle's end.
  // Manual extraction remains a separate paid, timed, user-confirmed action.
  const mines: Record<string, string> = { oil: 'oil_field', gas: '', iron: 'iron_mine', gold: 'gold_mine', uranium: 'uranium_mine', diamond: 'diamond_mine' };
  const productionDefs = JSON.stringify(RESOURCES.map((r) => ({ key: r.key, capacity: r.capacity, wells: r.wells,
    base: r.key === 'oil' ? 5 : r.key === 'gas' ? 6 : 0, mine: mines[r.key] ?? '' })));

  // All reads needed to charge treasury and advance the cycle are repeated in
  // the transaction. A unique attempt marker prevents an ignored/replayed
  // INSERT from updating the nation, ledger or aggregates belonging to another
  // attempt. The net is clamped against the real balance inside the batch.
  const results = await db.batch([
    sql`INSERT OR IGNORE INTO revenue_cycles (nation_id, cycle_index, cycle_key, gross_amount, tax_amount, maintenance_amount,
      net_amount, status, computed_at, credited_at, attempt_key)
      SELECT n.id, ${cycleIndex}, ${key}, ${grossIncome}, ${taxCost}, ${maintenanceCost}, MAX(-n.treasury, ${rawNet}),
        CASE WHEN MAX(-n.treasury, ${rawNet}) = 0 THEN 'skipped' ELSE 'pending' END, ${now},
        CASE WHEN MAX(-n.treasury, ${rawNet}) = 0 THEN ${now} ELSE NULL END, ${attempt}
      FROM nations n LEFT JOIN nation_settings ns ON ns.nation_id = n.id
      WHERE n.id = ${nation.id} AND n.owner_user_id IS ${nation.owner_user_id} AND n.status IN ('active','at_war')
        AND EXISTS (SELECT 1 FROM users u WHERE u.id=n.owner_user_id AND u.status='active')
        AND n.last_income_cycle = ${lastCredited} AND n.income_anchor_at = ${nation.income_anchor_at}
        AND (SELECT version FROM nation_income_revisions WHERE nation_id=n.id)=${Number(versions.nation_version)}
        AND (SELECT version FROM income_global_revision WHERE id=1)=${Number(versions.global_version)}
        AND NOT EXISTS (SELECT 1 FROM media_projects WHERE nation_id=n.id AND status='building' AND completes_at<=${now}
          UNION ALL SELECT 1 FROM nation_build_projects WHERE nation_id=n.id AND completes_at<=${now}
          UNION ALL SELECT 1 FROM nation_cities WHERE nation_id=n.id AND status='building' AND completes_at<=${now})
        AND MAX(60, COALESCE(ns.income_cycle_seconds, ${settings.economy.incomeCycleSeconds})) = ${cycleSeconds}
        AND n.income_anchor_at + (${cycleIndex} + 1) * ${cycleSeconds} <= ${dueAsOf}
      RETURNING cycle_index, net_amount, status`,
    sql`INSERT INTO revenue_resource_production (cycle_id, nation_id, resource_key, quantity, capacity, cycle_end, created_at)
      SELECT c.id, c.nation_id, r.resource_key,
        MIN(CAST(r.reserves AS INTEGER), MAX(0, CAST(
          CAST(json_extract(j.value, '$.capacity') AS REAL) * ${cycleSeconds} / 86400.0 /
          CAST(json_extract(j.value, '$.wells') AS REAL) * (
            COALESCE((SELECT h.active_wells FROM resource_facility_history h WHERE h.nation_id = c.nation_id
              AND h.resource_key = r.resource_key AND h.effective_at < ${cycleEnd} ORDER BY h.effective_at DESC, h.id DESC LIMIT 1),
              CAST(json_extract(j.value, '$.base') AS INTEGER))
            + COALESCE((SELECT SUM(h.quantity) FROM resource_inventory_history h JOIN equipment_templates t ON t.id = h.template_id
              JOIN equipment_categories cat ON cat.id = t.category_id
              WHERE h.nation_id = c.nation_id AND h.effective_at < ${cycleEnd} AND cat.key = 'mines'
                AND t.code = json_extract(j.value, '$.mine')
                AND COALESCE((SELECT th.is_active FROM resource_template_activity_history th WHERE th.template_id = t.id
                  AND th.effective_at < ${cycleEnd} ORDER BY th.effective_at DESC, th.id DESC LIMIT 1), 0) = 1
                AND h.id = (SELECT hh.id FROM resource_inventory_history hh WHERE hh.nation_id = h.nation_id AND hh.template_id = h.template_id
                  AND hh.effective_at < ${cycleEnd} ORDER BY hh.effective_at DESC, hh.id DESC LIMIT 1)), 0)
          ) AS INTEGER))),
        MAX(0, CAST(CAST(json_extract(j.value, '$.capacity') AS REAL) * ${cycleSeconds} / 86400.0 /
          CAST(json_extract(j.value, '$.wells') AS REAL) * (
            COALESCE((SELECT h.active_wells FROM resource_facility_history h WHERE h.nation_id = c.nation_id
              AND h.resource_key = r.resource_key AND h.effective_at < ${cycleEnd} ORDER BY h.effective_at DESC, h.id DESC LIMIT 1),
              CAST(json_extract(j.value, '$.base') AS INTEGER))
            + COALESCE((SELECT SUM(h.quantity) FROM resource_inventory_history h JOIN equipment_templates t ON t.id = h.template_id
              JOIN equipment_categories cat ON cat.id = t.category_id
              WHERE h.nation_id = c.nation_id AND h.effective_at < ${cycleEnd} AND cat.key = 'mines'
                AND t.code = json_extract(j.value, '$.mine')
                AND COALESCE((SELECT th.is_active FROM resource_template_activity_history th WHERE th.template_id = t.id
                  AND th.effective_at < ${cycleEnd} ORDER BY th.effective_at DESC, th.id DESC LIMIT 1), 0) = 1
                AND h.id = (SELECT hh.id FROM resource_inventory_history hh WHERE hh.nation_id = h.nation_id AND hh.template_id = h.template_id
                  AND hh.effective_at < ${cycleEnd} ORDER BY hh.effective_at DESC, hh.id DESC LIMIT 1)), 0)
          ) AS INTEGER)), ${cycleEnd}, ${now}
      FROM revenue_cycles c JOIN nation_resources r ON r.nation_id = c.nation_id JOIN json_each(${productionDefs}) j
        ON json_extract(j.value, '$.key') = r.resource_key
      WHERE c.cycle_key = ${key} AND c.attempt_key = ${attempt}
        AND ${cycleEnd} > (SELECT activated_at FROM resource_production_policy WHERE id = 1)`,
    sql`UPDATE nation_resources SET reserves = reserves - (SELECT p.quantity FROM revenue_resource_production p
          JOIN revenue_cycles c ON c.id = p.cycle_id WHERE c.cycle_key = ${key} AND c.attempt_key = ${attempt} AND p.resource_key = nation_resources.resource_key),
        stock = stock + (SELECT p.quantity FROM revenue_resource_production p JOIN revenue_cycles c ON c.id = p.cycle_id
          WHERE c.cycle_key = ${key} AND c.attempt_key = ${attempt} AND p.resource_key = nation_resources.resource_key), updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM revenue_resource_production p JOIN revenue_cycles c ON c.id = p.cycle_id
        WHERE c.cycle_key = ${key} AND c.attempt_key = ${attempt} AND p.resource_key = nation_resources.resource_key)`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
      idempotency_key, reference_type, reference_id, reason, meta, created_at)
      SELECT ${txUuid}, n.id, 'revenue', r.net_amount, n.treasury, n.treasury + r.net_amount, 'coin',
        r.cycle_key, 'revenue_cycle', r.id, ${`درآمد دوره ${cycleIndex + 1}`},
        json_object('gross', r.gross_amount, 'tax', r.tax_amount, 'maintenance', r.maintenance_amount), ${now}
      FROM revenue_cycles r JOIN nations n ON n.id = r.nation_id
      WHERE r.cycle_key = ${key} AND r.attempt_key = ${attempt} AND r.status = 'pending'`,
    sql`UPDATE nations SET treasury = treasury + (SELECT net_amount FROM revenue_cycles WHERE cycle_key = ${key} AND attempt_key = ${attempt}),
      last_income_cycle = ${cycleIndex}, last_income_at = ${now}, updated_at = ${now}
      WHERE id = ${nation.id} AND last_income_cycle = ${lastCredited}
        AND EXISTS (SELECT 1 FROM revenue_cycles WHERE cycle_key = ${key} AND attempt_key = ${attempt})`,
    sql`UPDATE revenue_cycles SET status = 'credited', credited_at = ${now},
      transaction_id = (SELECT id FROM transactions WHERE idempotency_key = ${key})
      WHERE cycle_key = ${key} AND attempt_key = ${attempt} AND status = 'pending'`,
    sql`INSERT INTO revenue_cycle_reports(cycle_id,nation_id,owner_user_id,telegram_user_id,nation_name,nation_flag,cycle_end,
      mine_income,factory_income,other_income,gross_amount,tax_amount,maintenance_amount,net_amount,treasury_before,treasury_after,
      status,next_attempt_at,created_at)
      SELECT r.id,n.id,n.owner_user_id,u.telegram_user_id,n.name,n.flag,${cycleEnd},${mineIncomeEffective},${factoryIncomeEffective},
        ${projectIncomeEffective},r.gross_amount,r.tax_amount,r.maintenance_amount,r.net_amount,
        COALESCE(t.balance_before,n.treasury),COALESCE(t.balance_after,n.treasury),
        CASE WHEN u.status='active' AND u.telegram_user_id IS NOT NULL THEN 'pending' ELSE 'none' END,${now},${now}
      FROM revenue_cycles r JOIN nations n ON n.id=r.nation_id LEFT JOIN users u ON u.id=n.owner_user_id
      LEFT JOIN transactions t ON t.idempotency_key=r.cycle_key
      WHERE r.cycle_key=${key} AND r.attempt_key=${attempt} AND r.status IN ('credited','skipped')`,
    sql`UPDATE nation_economy SET total_income = total_income + MAX(0, (SELECT net_amount FROM revenue_cycles WHERE cycle_key = ${key} AND attempt_key = ${attempt})),
      total_tax = total_tax + ${taxCost}, updated_at = ${now}
      WHERE nation_id = ${nation.id} AND EXISTS (SELECT 1 FROM revenue_cycles WHERE cycle_key = ${key} AND attempt_key = ${attempt} AND status = 'credited')`,
    sql`INSERT INTO nation_stat_history (nation_id, day, treasury, income, power, equipment, created_at)
      SELECT n.id, ${dayKey(now)}, n.treasury, r.net_amount, n.military_power, n.equipment_count, ${now}
      FROM nations n JOIN revenue_cycles r ON r.nation_id = n.id
      WHERE r.cycle_key = ${key} AND r.attempt_key = ${attempt} AND r.status = 'credited'
      ON CONFLICT (nation_id, day) DO UPDATE SET treasury = excluded.treasury, income = nation_stat_history.income + excluded.income,
        power = excluded.power, equipment = excluded.equipment`,
  ]);
  const inserted = results[0]?.results?.[0] as { net_amount: number; status: string } | undefined;
  const balance = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  if (!inserted) {
    const existing = await db.first(sql`SELECT id FROM revenue_cycles WHERE cycle_key=${key}`);
    if (!existing) {
      const fresh = await db.first<{ nation_version:number; global_version:number }>(sql`SELECT r.version AS nation_version,g.version AS global_version
        FROM nation_income_revisions r CROSS JOIN income_global_revision g WHERE r.nation_id=${nation.id} AND g.id=1`);
      if (!fresh || Number(fresh.nation_version)!==Number(versions.nation_version) || Number(fresh.global_version)!==Number(versions.global_version))
        throw ApiError.conflict('دارایی یا تنظیمات هم‌زمان تغییر کرد؛ سود دوباره محاسبه می‌شود.');
    }
    return { nationId: nation.id, status: 'no_change', cycleIndex, gross: grossIncome, tax: taxCost, maintenance: maintenanceCost, net: 0, treasuryAfter: Number(balance?.treasury ?? nation.treasury) };
  }
  const net = Number(inserted.net_amount);
  return { nationId: nation.id, status: inserted.status === 'skipped' ? 'skipped' : 'credited', cycleIndex,
    gross: grossIncome, tax: taxCost, maintenance: maintenanceCost, net, treasuryAfter: Number(balance?.treasury ?? nation.treasury) };
}

export interface TxRow {
  id: number;
  uuid: string;
  type: TransactionType;
  typeLabelFa: string;
  amount: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
  reason: string | null;
  referenceType: string | null;
  referenceId: number | null;
  createdAt: string | null;
  items: { nameFa: string; quantity: number; unitPrice: number | null; totalPrice: number | null }[];
}

export async function listTransactions(
  db: Db,
  nationId: number,
  opts: { limit?: number; offset?: number; type?: string | null } = {},
): Promise<{ rows: TxRow[]; nextOffset: number | null }> {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 25));
  const offset = Math.max(0, opts.offset ?? 0);
  const where = opts.type && opts.type !== 'all' ? 'AND t.type = ?' : '';
  const bindings = [nationId, ...(opts.type && opts.type !== 'all' ? [opts.type] : []), limit + 1, offset];
  const rows = await db.all<Record<string, unknown>>({
    sql: `SELECT t.* FROM transactions t WHERE t.nation_id = ? ${where} ORDER BY t.id DESC LIMIT ? OFFSET ?`,
    bindings,
  });
  const page = rows.slice(0, limit);
  const ids = page.map((r) => Number(r.id));
  const items = ids.length
    ? await db.all<Record<string, unknown>>(
        sql`SELECT transaction_id, name_snapshot, quantity, unit_price, total_price
              FROM transaction_items WHERE transaction_id IN (${ids})`,
      )
    : [];
  const byTx = new Map<number, TxRow['items'][number][]>();
  for (const it of items) {
    const list = byTx.get(Number(it.transaction_id)) ?? [];
    list.push({
      nameFa: String(it.name_snapshot),
      quantity: Number(it.quantity),
      unitPrice: it.unit_price === null ? null : Number(it.unit_price),
      totalPrice: it.total_price === null ? null : Number(it.total_price),
    });
    byTx.set(Number(it.transaction_id), list);
  }
  return {
    rows: page.map((r) => ({
      id: Number(r.id),
      uuid: String(r.uuid),
      type: r.type as TransactionType,
      typeLabelFa: TRANSACTION_TYPE_LABELS_FA[r.type as TransactionType] ?? String(r.type),
      amount: Number(r.amount),
      balanceBefore: r.balance_before === null ? null : Number(r.balance_before),
      balanceAfter: r.balance_after === null ? null : Number(r.balance_after),
      reason: (r.reason as string) ?? null,
      referenceType: (r.reference_type as string) ?? null,
      referenceId: r.reference_id === null ? null : Number(r.reference_id),
      createdAt: toIso(Number(r.created_at)),
      items: byTx.get(Number(r.id)) ?? [],
    })),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

export async function treasuryHistory(db: Db, nationId: number, days = 30) {
  const rows = await db.all<{ day: string; treasury: number; income: number; power: number; equipment: number }>(
    sql`SELECT day, treasury, income, power, equipment FROM nation_stat_history
          WHERE nation_id = ${nationId} ORDER BY day DESC LIMIT ${Math.min(365, Math.max(2, days))}`,
  );
  const history = rows.reverse();
  if (history.length > 0) return history;
  // fall back to a reconstruction from the ledger when no snapshots exist yet
  return db.all<{ day: string; treasury: number; income: number }>(
    sql`SELECT strftime('%Y-%m-%d', created_at, 'unixepoch') AS day,
               SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) AS income,
               SUM(amount) AS treasury
          FROM transactions WHERE nation_id = ${nationId}
         GROUP BY day ORDER BY day ASC LIMIT ${Math.min(365, Math.max(2, days))}`,
  );
}

/** admin: add / remove coins with a mandatory reason (append-only ledger) */
export async function adminAdjustTreasury(
  db: Db,
  nation: NationRow,
  delta: number,
  reason: string,
  actor: { userId: number; telegramId: number },
): Promise<{ treasuryBefore: number; treasuryAfter: number }> {
  if (!Number.isInteger(delta) || delta === 0) throw ApiError.validation('مقدار تغییر نامعتبر است.');
  if (reason.trim().length < 3) throw ApiError.validation('ثبت دلیل برای اصلاح مالی الزامی است.');
  const at = nowSeconds();
  const key = adminTxKey(delta > 0 ? 'credit' : 'debit', nation.id, at, uuid().slice(0, 8));
  const type: TransactionType = delta > 0 ? 'admin_credit' : 'admin_debit';
  try {
    await db.batch([
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
                                    reference_type, reference_id, reason, created_by_user_id, created_at)
           VALUES (${uuid()}, ${nation.id}, ${type}, ${delta}, ${nation.treasury}, ${nation.treasury + delta}, 'coin', ${key},
                   'admin', ${actor.userId}, ${reason.trim()}, ${actor.userId}, ${at})`,
      sql`UPDATE nations SET treasury = treasury + ${delta}, updated_at = ${at} WHERE id = ${nation.id}`,
      sql`UPDATE nation_economy
              SET total_income = total_income + CASE WHEN ${delta} > 0 THEN ${delta} ELSE 0 END,
                  total_spent  = total_spent  + CASE WHEN ${delta} < 0 THEN ${-delta} ELSE 0 END,
                  updated_at = ${at}
            WHERE nation_id = ${nation.id}`,
    ]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.toLowerCase().includes('check constraint')) {
      throw ApiError.validation('کاهش موجودی باعث منفی شدن خزانه می‌شود و مجاز نیست.');
    }
    throw err;
  }
  const after = await db.first<{ treasury: number }>(sql`SELECT treasury FROM nations WHERE id = ${nation.id}`);
  await audit(db, {
    actor,
    action: 'economy.adjust_treasury',
    targetType: 'nation',
    targetId: nation.id,
    before: { treasury: nation.treasury },
    after: { treasury: Number(after?.treasury ?? 0), delta },
    reason: reason.trim(),
  });
  await pushNotification(db, {
    nationId: nation.id,
    kind: 'admin',
    title: delta > 0 ? 'افزایش خزانه توسط مدیر' : 'کاهش خزانه توسط مدیر',
    body: `${delta > 0 ? '+' : ''}${delta.toLocaleString('en-US')}$ — دلیل: ${reason.trim()}`,
  });
  return { treasuryBefore: nation.treasury, treasuryAfter: Number(after?.treasury ?? 0) };
}

export async function adminSetIncome(
  db: Db,
  nation: NationRow,
  patch: { factoryIncome?: number; mineIncome?: number; upkeepBase?: number },
  reason: string,
  settings: SettingsBundle,
  actor: { userId: number; telegramId: number },
) {
  const at = nowSeconds();
  const sets: string[] = [];
  const bindings: unknown[] = [];
  for (const [col, value] of [
    ['factory_income', patch.factoryIncome],
    ['mine_income', patch.mineIncome],
    ['upkeep_base', patch.upkeepBase],
  ] as const) {
    if (value === undefined) continue;
    if (!Number.isInteger(value) || (value as number) < 0) throw ApiError.validation('مقادیر درآمد و هزینه نگهداری باید عدد صحیح غیرمنفی باشند.');
    sets.push(`${col} = ?`);
    bindings.push(value);
  }
  if (sets.length === 0) throw ApiError.validation('هیچ تغییری ارسال نشده است.');
  if (reason.trim().length < 3) throw ApiError.validation('ثبت دلیل الزامی است.');
  bindings.push(at, nation.id);
  await db.run({
    sql: `UPDATE nation_economy SET ${sets.join(', ')}, updated_at = ? WHERE nation_id = ?`,
    bindings,
  });
  const updated = await db.first<{ factory_income: number; mine_income: number }>(
    sql`SELECT factory_income, mine_income FROM nation_economy WHERE nation_id = ${nation.id}`,
  );
  await db.run(
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
                                  reference_type, reference_id, reason, created_by_user_id, meta, created_at)
         VALUES (${uuid()}, ${nation.id}, 'admin_correction', 0, ${nation.treasury}, ${nation.treasury}, 'coin', ${adminTxKey('income', nation.id, at, uuid().slice(0, 8))},
                 'economy', NULL, ${reason.trim()}, ${actor.userId}, ${JSON.stringify({ ...patch })}, ${at})`,
  );
  await refreshNationStatsAfterIncomeChange(db, nation, settings);
  await audit(db, {
    actor,
    action: 'economy.set_income',
    targetType: 'nation',
    targetId: nation.id,
    before: { factoryIncome: (await loadIncome(db, nation.id))?.factory_income },
    after: { ...patch, factory_income: updated?.factory_income, mine_income: updated?.mine_income },
    reason: reason.trim(),
  });
  return updated;
}

async function loadIncome(db: Db, nationId: number) {
  return db.first<{ factory_income: number; mine_income: number; upkeep_base: number }>(
    sql`SELECT factory_income, mine_income, upkeep_base FROM nation_economy WHERE nation_id = ${nationId}`,
  );
}

async function refreshNationStatsAfterIncomeChange(db: Db, nation: NationRow, settings: SettingsBundle) {
  const { refreshNationStats } = await import('../db/queries');
  await refreshNationStats(db, nation, settings);
}

export async function globalMoneyStats(db: Db) {
  const row = await db.first<{ total_treasury: number | null; total_income: number | null; total_tx: number | null }>(
    sql`SELECT (SELECT COALESCE(SUM(treasury),0) FROM nations) AS total_treasury,
               (SELECT COALESCE(SUM(gross_income),0) FROM nation_economy) AS total_income,
               (SELECT COUNT(*) FROM transactions) AS total_tx`,
  );
  return {
    totalTreasury: Number(row?.total_treasury ?? 0),
    totalIncomePerCycle: Number(row?.total_income ?? 0),
    transactionCount: Number(row?.total_tx ?? 0),
  };
}
