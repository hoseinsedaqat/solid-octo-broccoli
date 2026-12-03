import { BANK_LOAN } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { dayKey, faDateLong, faTimeShort, nowSeconds, toIso } from '../core/format';
import type { SettingsBundle } from '../core/settings';
import type { Env } from '../types';
import { uuid } from '../core/ids';
import { computeNation, loadNation, type NationRow } from '../db/queries';
import { completedCycleIndex, creditCycle } from './financeService';

export interface PendingIncome {
  /** due-but-uncollected cycles */
  cycles: number;
  /** what the «دریافت درآمد» button will pay (simulated exactly, no writes) */
  amount: number;
  netPerCycle: number;
  cycleSeconds: number;
}

/** Preview the same oldest completed cycles as a manual or automatic payout. */
export async function pendingIncome(db: Db, nation: NationRow, settings: SettingsBundle, now = nowSeconds()): Promise<PendingIncome> {
  const override = await db.first<{ income_cycle_seconds: number | null }>(sql`SELECT income_cycle_seconds FROM nation_settings WHERE nation_id = ${nation.id}`);
  const cycleSeconds = Math.max(60, override?.income_cycle_seconds ?? settings.economy.incomeCycleSeconds);
  const due = completedCycleIndex(nation.income_anchor_at, cycleSeconds, now);
  const last = Number(nation.last_income_cycle ?? -1);
  const cycles = Math.min(240, Math.max(0, due - last));
  if (!cycles) return { cycles: 0, amount: 0, netPerCycle: 0, cycleSeconds };
  const { sweepNationMediaProjects } = await import('./mediaProjectService');
  const { sweepBuildProjects } = await import('./buildService');
  const { sweepCities } = await import('./cityService');
  await sweepBuildProjects(db, nation.id, now);
  await sweepCities(db, nation.id, now);
  await sweepNationMediaProjects(db, nation.id, now);
  if (await db.first(sql`SELECT 1 FROM media_projects WHERE nation_id = ${nation.id} AND status = 'building' AND completes_at <= ${now}
    UNION ALL SELECT 1 FROM nation_build_projects WHERE nation_id = ${nation.id} AND completes_at <= ${now}
    UNION ALL SELECT 1 FROM nation_cities WHERE nation_id = ${nation.id} AND status = 'building' AND completes_at <= ${now} LIMIT 1`)) {
    throw ApiError.conflict('پروژه‌های سررسیده هنوز در حال تسویه‌اند؛ دوباره تلاش کنید.');
  }
  let sim = nation.treasury; let total = 0; let netPerCycle = 0;
  for (let i = 0; i < cycles; i++) {
    const cycleEnd = Number(nation.income_anchor_at) + (last + i + 2) * cycleSeconds;
    const computed = await computeNation(db, nation, settings, { projectAsOf: cycleEnd });
    const net = Math.max(-sim, computed.income.netIncome);
    if (i === 0) netPerCycle = computed.income.netIncome;
    sim += net; total += net;
  }
  return { cycles, amount: total, netPerCycle, cycleSeconds };
}

/** collects every completed (uncollected) income cycle, oldest first */
export async function claimIncome(db: Db, nation: NationRow, settings: SettingsBundle, now = nowSeconds()) {
  let current = nation;
  let cycles = 0;
  let total = 0;
  for (let i = 0; i < 240; i++) {
    const res = await creditCycle(db, current, settings, now);
    if (res.status === 'credited') {
      cycles++;
      total += res.net;
      current = await loadNation(db, nation.id);
      continue;
    }
    if (res.status === 'skipped') {
      current = await loadNation(db, nation.id);
      continue;
    }
    break; // not_due / no_change
  }
  if (total > 0) {
    // درآمد دوره‌ای واقع شد → رضایت کمی بالا می‌رود
    const { adjustSatisfaction } = await import('./satisfactionService');
    await adjustSatisfaction(db, nation.id, 1, 'وصول درآمد دوره‌ای');
  }
  return { cycles, total, treasury: current.treasury };
}

export interface LoanRow {
  id: number;
  principal: number;
  interest_rate: number;
  repay_amount: number;
  remaining_amount: number | null;
  status: string;
  created_at: number;
  due_at: number;
  repaid_at: number | null;
}

export async function activeLoan(db: Db, nationId: number): Promise<LoanRow | null> {
  return db.first<LoanRow>(sql`SELECT * FROM nation_loans WHERE nation_id = ${nationId} AND status = 'active'`);
}

export async function bankState(db: Db, nation: NationRow, settings: SettingsBundle, now = nowSeconds()) {
  const [pending, loan] = await Promise.all([pendingIncome(db, nation, settings, now), activeLoan(db, nation.id)]);
  const daysLeft = loan ? Math.ceil((Number(loan.due_at) - now) / 86400) : null;
  return {
    treasury: nation.treasury,
    pendingIncome: pending,
    activeLoan: loan
      ? {
          id: Number(loan.id),
          principal: Number(loan.principal),
          repayAmount: Number(loan.remaining_amount ?? loan.repay_amount),
          interestRate: Number(loan.interest_rate),
          createdAt: toIso(Number(loan.created_at)),
          dueAt: toIso(Number(loan.due_at)),
          daysLeft,
          overdue: now > Number(loan.due_at),
        }
      : null,
    loanOptions: BANK_LOAN.options.map((principal) => ({
      principal,
      interestRate: BANK_LOAN.interestRate,
      repayAmount: principal + Math.round(principal * BANK_LOAN.interestRate),
      termDays: BANK_LOAN.termDays,
    })),
    canTakeLoan: !loan,
  };
}

/** grants one of the documented loan options; one active loan per nation (DB-enforced) */
export async function takeLoan(db: Db, nation: NationRow, principal: number, now = nowSeconds(), opts: { env?: Env } = {}) {
  const allowed = BANK_LOAN.options.find((o) => o === principal);
  if (!allowed) throw ApiError.validation('مبلغ وام منتخب معتبر نیست.');
  const repayAmount = allowed + Math.round(allowed * BANK_LOAN.interestRate);
  const existing = await activeLoan(db, nation.id);
  if (existing) throw ApiError.conflict('شما یک وام فعال دارید؛ تا تسویه آن امکان دریافت وام جدید وجود ندارد.');
  const at = now;
  const dueAt = at + BANK_LOAN.termDays * 86400;
  const idempotencyKey = `loan:${nation.id}:${uuid()}`;
  const dueDisplay = `${faDateLong(dueAt)}، ساعت ${faTimeShort(dueAt)} (ایران)`;
  const num = (n: number) => Number(n).toLocaleString('en-US');
  const noticeBeforeId = [
    '━━━━━━━━━━━━━━━━━━━━',
    `🏳️ کشور/گروهک: ${nation.name}`,
    'نوع وام: وام کوتاه‌مدت',
    `مبلغ دریافتی: ${num(allowed)} دلار`,
    `مبلغ بازپرداخت: ${num(repayAmount)} دلار`,
    `مهلت بازپرداخت: ${dueDisplay}`,
  ].join('\n');
  const noticeAfterId = [
    '━━━━━━━━━━━━━━━━━━━━',
    'تا زمان تسویه کامل مبلغ بازپرداخت، امکان دریافت وام جدید وجود ندارد.',
    '🏦 بانک مرکزی جهان',
  ].join('\n');
  let committed: { reference_id: number; balance_after: number } | undefined;
  try {
    const results = await db.batch([
      sql`INSERT INTO nation_loans (nation_id, principal, interest_rate, repay_amount, remaining_amount, status, created_at, due_at)
           VALUES (${nation.id}, ${allowed}, ${BANK_LOAN.interestRate}, ${repayAmount}, ${repayAmount}, 'active', ${at}, ${dueAt})`,
      sql`UPDATE nations SET treasury = treasury + ${allowed}, updated_at = ${at} WHERE id = ${nation.id}`,
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
                                    idempotency_key, reference_type, reference_id, reason, meta, created_at)
           SELECT ${uuid()}, n.id, 'loan_disbursement', ${allowed}, n.treasury - ${allowed}, n.treasury, 'coin',
                  ${idempotencyKey}, 'nation_loan', l.id,
                  ${`دریافت وام بانکی ${allowed.toLocaleString('en-US')}$‌ای`},
                  ${JSON.stringify({ principal: allowed, interestRate: BANK_LOAN.interestRate, repayAmount, dueAt })}, ${at}
             FROM nations n JOIN nation_loans l ON l.nation_id = n.id AND l.status = 'active'
            WHERE n.id = ${nation.id}
           RETURNING reference_id, balance_after`,
      sql`INSERT INTO announcements (kind, title, body, audience, nation_id, loan_id, is_active, created_at)
           SELECT 'event', '🏦 دریافت وام جدید', ${noticeBeforeId} || char(10) || 'شناسه وام: #' || tx.reference_id || char(10) || ${noticeAfterId},
                  'global', ${nation.id}, tx.reference_id, 1, ${at}
             FROM transactions tx WHERE tx.idempotency_key = ${idempotencyKey}`,
      sql`INSERT INTO loan_announcement_outbox (loan_id, announcement_id, status, next_attempt_at, updated_at)
           SELECT a.loan_id, a.id, 'pending', ${at}, ${at}
             FROM announcements a JOIN transactions tx ON tx.reference_id = a.loan_id
            WHERE tx.idempotency_key = ${idempotencyKey}` ,
      sql`INSERT INTO nation_stat_history (nation_id, day, treasury, income, power, equipment, created_at)
           VALUES (${nation.id}, ${dayKey(at)},
                   (SELECT treasury FROM nations WHERE id = ${nation.id}), 0,
                   (SELECT military_power FROM nations WHERE id = ${nation.id}),
                   (SELECT equipment_count FROM nations WHERE id = ${nation.id}), ${at})
           ON CONFLICT (nation_id, day) DO UPDATE SET treasury = excluded.treasury`,
      sql`INSERT INTO audit_logs (action, target_type, target_id, before_json, after_json, reason, created_at)
           SELECT 'bank.take_loan', 'nation', ${nation.id}, json_object('treasury', balance_before),
                  json_object('treasury', balance_after, 'principal', ${allowed}, 'dueAt', ${dueAt}), 'وام بانکی', ${at}
             FROM transactions WHERE idempotency_key = ${idempotencyKey}`,
      sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, is_read, created_at)
           SELECT n.id, n.owner_user_id, 'bank', 'وام بانکی دریافت شد',
                  ${`وام ${allowed.toLocaleString('en-US')}$‌ای به خزانه واریز شد. مبلغ بازپرداخت ${repayAmount.toLocaleString('en-US')}$ (سود ۱۰٪) تا ${dueDisplay}.`}, 0, ${at}
             FROM nations n JOIN transactions tx ON tx.nation_id = n.id
            WHERE n.id = ${nation.id} AND tx.idempotency_key = ${idempotencyKey}`,
    ]);
    committed = results[2]?.results?.[0] as typeof committed;
    if (!committed) throw new Error('تراکنش وام ثبت نشد.');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(message)) {
      throw ApiError.conflict('شما یک وام فعال دارید؛ تا تسویه آن امکان دریافت وام جدید وجود ندارد.');
    }
    throw err;
  }
  // The feed entry and its outbox record were committed atomically with the
  // loan. Delivery is attempted immediately; the scheduler retries definite
  // rejections and leaves ambiguous network outcomes for admin verification.
  let announcementStatus: 'pending' | 'delivered' | 'unknown' = 'pending';
  if (opts.env) {
    try {
      const { deliverLoanAnnouncement } = await import('./loanAnnouncementService');
      announcementStatus = await deliverLoanAnnouncement(db, opts.env, Number(committed.reference_id), at);
    } catch (err) {
      // The loan is already committed. The persistent outbox prevents it from
      // being lost even if the isolate stops before attempting delivery.
      console.error('[bank] امکان پردازش صف اعلان وام نبود:', err instanceof Error ? err.message : err);
    }
  }
  return { principal: allowed, repayAmount, dueAt, treasury: Number(committed.balance_after), announcementStatus };
}

/** repays the active loan early or on due date; treasury may never go negative.
 *  Optional `partial` pays a smaller amount against the outstanding repay amount (the «پرداخت بدهی» screen). */
export async function repayLoan(db: Db, nation: NationRow, now = nowSeconds(), partial?: number, expectedLoanId?: number) {
  const loan = await activeLoan(db, nation.id);
  if (!loan) throw ApiError.validation('وامی برای بازپرداخت ندارید.');
  if (expectedLoanId !== undefined && Number(loan.id) !== expectedLoanId) {
    throw ApiError.conflict('وام عوض شده است؛ پرداخت را دوباره بررسی کنید.');
  }
  const fullAmount = Number(loan.remaining_amount ?? loan.repay_amount);
  const repayAmount = partial === undefined ? fullAmount : Math.floor(Number(partial));
  if (!Number.isFinite(repayAmount) || repayAmount <= 0) throw ApiError.validation('مبلغ بازپرداخت نامعتبر است.');
  if (repayAmount > fullAmount) throw ApiError.validation('مبلغ بازپرداخت بیشتر از باقی‌ماندهٔ بدهی است.');
  if (nation.treasury < repayAmount) {
    throw ApiError.validation(`موجودی خزانه (${nation.treasury.toLocaleString('en-US')}$) برای بازپرداخت وام (${repayAmount.toLocaleString('en-US')}$) کافی نیست.`);
  }
  const isPartial = repayAmount < fullAmount;
  const at = now;
  // Every attempt, including a full payment, needs a unique key. Otherwise a
  // losing batch could find the winning transaction in its EXISTS clauses and
  // debit the treasury again even though its own INSERT matched no active loan.
  // The outstanding balance and funds are rechecked atomically in the batch.
  const idempotencyKey = `loan-repay:${loan.id}:${uuid()}`;
  let committed: { balance_after: number } | undefined;
  try {
    const results = await db.batch([
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency,
                                    idempotency_key, reference_type, reference_id, reason, meta, created_at)
           SELECT ${uuid()}, n.id, 'loan_repayment', ${-repayAmount}, n.treasury, n.treasury - ${repayAmount}, 'coin',
                  ${idempotencyKey}, 'nation_loan', l.id,
                  ${`پرداخت وام بانکی ${Number(loan.principal).toLocaleString('en-US')}$‌ای`},
                  ${JSON.stringify({ principal: Number(loan.principal), interestRate: Number(loan.interest_rate), repayAmount })}, ${at}
             FROM nations n JOIN nation_loans l ON l.nation_id = n.id
            WHERE n.id = ${nation.id} AND l.id = ${loan.id} AND l.status = 'active'
              AND COALESCE(l.remaining_amount, l.repay_amount) = ${fullAmount} AND n.treasury >= ${repayAmount}
           RETURNING balance_after`,
      sql`UPDATE nation_loans
             SET remaining_amount = ${fullAmount - repayAmount},
                 status = ${isPartial ? 'active' : 'repaid'},
                 repaid_at = ${isPartial ? null : at}
           WHERE id = ${loan.id} AND status = 'active'
             AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${idempotencyKey})`,
      sql`UPDATE nations SET treasury = treasury - ${repayAmount}, updated_at = ${at}
           WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${idempotencyKey})`,
      sql`INSERT INTO nation_stat_history (nation_id, day, treasury, income, power, equipment, created_at)
           SELECT id, ${dayKey(at)}, treasury, 0, military_power, equipment_count, ${at} FROM nations
            WHERE id = ${nation.id} AND EXISTS (SELECT 1 FROM transactions WHERE idempotency_key = ${idempotencyKey})
           ON CONFLICT (nation_id, day) DO UPDATE SET treasury = excluded.treasury`,
      sql`INSERT INTO audit_logs (action, target_type, target_id, before_json, after_json, reason, created_at)
           SELECT 'bank.repay_loan', 'nation', ${nation.id}, json_object('treasury', balance_before),
                  json_object('treasury', balance_after, 'repayAmount', ${repayAmount}),
                  ${isPartial ? 'پرداخت جزئی بدهی بانکی' : 'تسویه وام بانکی'}, ${at}
             FROM transactions WHERE idempotency_key = ${idempotencyKey}`,
    ]);
    committed = results[0]?.results?.[0] as typeof committed;
    if (!committed || Number(results[0]?.meta?.changes ?? 0) !== 1) {
      throw ApiError.conflict('ماندهٔ بدهی یا موجودی تغییر کرده است؛ دوباره تلاش کنید.');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(message)) {
      throw ApiError.validation('این وام قبلاً تسویه شده است.');
    }
    if (message.toLowerCase().includes('check constraint')) {
      throw ApiError.validation('بازپرداخت باعث منفی شدن خزانه می‌شود و مجاز نیست.');
    }
    throw err;
  }
  return { repayAmount, partial: isPartial, remaining: isPartial ? fullAmount - repayAmount : 0, treasury: Number(committed.balance_after) };
}

/** تاریخچهٔ همهٔ وام‌های کشور — برای صفحهٔ «تاریخچه وام‌ها» */
export async function listLoans(db: Db, nationId: number, limit = 20) {
  const rows = await db.all<{ id: number; principal: number; repay_amount: number; interest_rate: number; status: string; created_at: number; due_at: number; repaid_at: number | null }>(
    sql`SELECT id, principal, repay_amount, interest_rate, status, created_at, due_at, repaid_at
          FROM nation_loans WHERE nation_id = ${nationId} ORDER BY id DESC LIMIT ${Math.min(50, Math.max(1, limit))}`,
  );
  return {
    loans: rows.map((r) => ({
      id: Number(r.id),
      principal: Number(r.principal),
      repayAmount: Number(r.repay_amount),
      interestRate: Number(r.interest_rate),
      status: String(r.status),
      statusLabelFa: String(r.status) === 'active' ? 'فعال' : String(r.status) === 'repaid' ? 'تسویه‌شده' : String(r.status),
      createdAt: toIso(Number(r.created_at)),
      dueAt: toIso(Number(r.due_at)),
      repaidAt: r.repaid_at ? toIso(Number(r.repaid_at)) : null,
    })),
  };
}
