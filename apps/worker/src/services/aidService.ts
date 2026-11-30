import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { audit } from './auditService';
import { publishToChannel } from './channelService';
import { creditTreasury, spendTreasury } from './coinSpend';
import { activeSanctionBetween } from './sanctionService';
import type { Env } from '../types';

/** کمک مالی خارجی — انتقال اتمیک پول بین دو کشور + انتشار خبر در کانال */

const DAY = 86400;
export const AID_DEFAULT_DAILY_LIMIT = 3;
const postEnv = (env?: Partial<Env>): Env => (env ?? {}) as Env;
const escapeHtmlLite = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function loadNation(db: Db, id: number) {
  const row = await db.first<{ id: number; name: string; flag: string; treasury: number; owner_user_id: number | null }>(
    sql`SELECT id, name, flag, treasury, owner_user_id FROM nations WHERE id = ${id}`,
  );
  if (!row) throw ApiError.notFound('کشور یافت نشد.');
  return row;
}

/** حد مجاز کمک روزانه (قابل تنظیم توسط ادمین) */
export async function getAidDailyLimit(db: Db): Promise<number> {
  const row = await db.first<{ value: string }>(sql`SELECT value FROM economy_settings WHERE key = 'aid_daily_limit'`);
  if (!row) return AID_DEFAULT_DAILY_LIMIT;
  try {
    const v = Number(JSON.parse(row.value));
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : AID_DEFAULT_DAILY_LIMIT;
  } catch {
    return AID_DEFAULT_DAILY_LIMIT;
  }
}
export async function setAidDailyLimit(db: Db, limit: number): Promise<void> {
  const clean = Math.max(0, Math.min(100, Math.floor(Number(limit) || 0)));
  const now = nowSeconds();
  await db.run(
    sql`INSERT INTO economy_settings (key, value, value_type, updated_by, updated_at) VALUES ('aid_daily_limit', ${JSON.stringify(clean)}, 'json', NULL, ${now})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
}

export async function aidsSentToday(db: Db, nationId: number, now = nowSeconds()): Promise<number> {
  const dayStart = now - (now % DAY);
  const row = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM nation_aids WHERE from_nation_id = ${nationId} AND created_at >= ${dayStart}`,
  );
  return Number(row?.c ?? 0);
}

/** ارسال کمک مالی مستقیم */
export async function sendAid(
  db: Db,
  fromNationId: number,
  actor: { userId: number; telegramId: number },
  input: { targetNationId: number; amount: number; reason: string },
  env?: Partial<Env>,
) {
  if (input.targetNationId === fromNationId) throw ApiError.validation('نمی‌توانید به کشور خودتان کمک ارسال کنید.');
  const amount = Math.floor(Number(input.amount) || 0);
  if (!Number.isFinite(amount) || amount <= 0) throw ApiError.validation('مبلغ کمک معتبر نیست.');
  const reason = String(input.reason ?? '').trim().slice(0, 200);

  // کمک مالی با تحریم مالی/کامل مسدود است
  const blocked = await activeSanctionBetween(db, fromNationId, input.targetNationId, 'financial');
  if (blocked) throw ApiError.forbidden('بین این دو کشور تحریم مالی/اقتصادی فعال است؛ کمک مالی ممکن نیست.');

  const limit = await getAidDailyLimit(db);
  const sentToday = await aidsSentToday(db, fromNationId);
  if (sentToday >= limit) throw ApiError.rateLimited(`حداکثر ${limit} کمک در روز مجاز است. فردا دوباره تلاش کنید.`, 3600);

  const from = await loadNation(db, fromNationId);
  const to = await loadNation(db, input.targetNationId);

  // یک شناسهٔ انتقال واحد برای هر دو طرف → انتقال اتمیک و قابل ردگیری
  const transferId = uuid();
  await spendTreasury(db, from as any, {
    amount,
    referenceType: 'aid_sent',
    reason: `کمک مالی به ${to.name}`,
    meta: { toNationId: to.id, note: reason, transferId },
    idempotencyPrefix: `aid_${transferId}`,
  });
  await creditTreasury(db, to as any, {
    amount,
    referenceType: 'aid_received',
    reason: `کمک مالی از ${from.name}`,
    meta: { fromNationId: from.id, note: reason, transferId },
    idempotencyPrefix: `aid_rec_${transferId}`,
  });
  const now = nowSeconds();
  await db.run(
    sql`INSERT INTO nation_aids (from_nation_id, to_nation_id, amount, reason, created_at) VALUES (${from.id}, ${to.id}, ${amount}, ${reason}, ${now})`,
  );
  await audit(db, { actor, action: 'aid.send', targetType: 'nation', targetId: to.id, after: { amount, reason } });
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '💵 کمک مالی بین‌المللی',
    body: [
      '💵 <b>کمک مالی بین‌المللی</b>',
      '',
      `${from.flag} کشور <b>${escapeHtmlLite(from.name)}</b> مبلغ <b>$${amount.toLocaleString('en-US')}</b> به کشور ${to.flag} <b>${escapeHtmlLite(to.name)}</b> کمک مالی ارسال کرد.`,
      `💰 مبلغ کمک: $${amount.toLocaleString('en-US')}`,
      '📈 وضعیت: با موفقیت ارسال شد',
      ...(reason ? [`📜 دلیل: ${escapeHtmlLite(reason)}`] : []),
      '',
      '🤝 همکاری اقتصادی میان کشورها ادامه دارد!',
    ].join('\n'),
    nationId: from.id,
  });
  return { ok: true, amount };
}

export async function listAidReceived(db: Db, nationId: number, limit = 10) {
  return db.all<any>(
    sql`SELECT a.*, n.name AS from_name, n.flag AS from_flag FROM nation_aids a
          JOIN nations n ON n.id = a.from_nation_id
         WHERE a.to_nation_id = ${nationId} ORDER BY a.created_at DESC LIMIT ${limit}`,
  );
}

export async function listAidSent(db: Db, nationId: number, limit = 10) {
  return db.all<any>(
    sql`SELECT a.*, n.name AS to_name, n.flag AS to_flag FROM nation_aids a
          JOIN nations n ON n.id = a.to_nation_id
         WHERE a.from_nation_id = ${nationId} ORDER BY a.created_at DESC LIMIT ${limit}`,
  );
}

/** درخواست کمک مالی از کشور دیگر */
export async function createAidRequest(
  db: Db,
  fromNationId: number,
  input: { targetNationId: number; amount: number; reason: string },
) {
  if (input.targetNationId === fromNationId) throw ApiError.validation('نمی‌توانید از کشور خودتان درخواست کمک کنید.');
  const amount = Math.floor(Number(input.amount) || 0);
  if (!Number.isFinite(amount) || amount <= 0) throw ApiError.validation('مبلغ درخواست معتبر نیست.');
  const reason = String(input.reason ?? '').trim().slice(0, 200);
  const target = await loadNation(db, input.targetNationId);
  void target;
  const dup = await db.first<{ id: number }>(
    sql`SELECT id FROM aid_requests WHERE from_nation_id = ${fromNationId} AND to_nation_id = ${input.targetNationId} AND status = 'pending'`,
  );
  if (dup) throw ApiError.conflict('یک درخواست فعال برای این کشور در انتظار پاسخ است.');
  const now = nowSeconds();
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO aid_requests (from_nation_id, to_nation_id, amount, reason, status, created_at)
         VALUES (${fromNationId}, ${input.targetNationId}, ${amount}, ${reason}, 'pending', ${now}) RETURNING id`,
  );
  return { id: Number(row!.id) };
}

export async function listAidRequests(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT r.*, n.name AS requester_name, n.flag AS requester_flag
          FROM aid_requests r JOIN nations n ON n.id = r.from_nation_id
         WHERE r.to_nation_id = ${nationId} AND r.status = 'pending'
         ORDER BY r.created_at ASC LIMIT 20`,
  );
}

/** پاسخ به درخواست: قبول (کل یا کمتر) / رد */
export async function respondAidRequest(
  db: Db,
  responderNationId: number,
  actor: { userId: number; telegramId: number },
  input: { requestId: number; accept: boolean; acceptedAmount?: number },
  env?: Partial<Env>,
) {
  const req = await db.first<any>(sql`SELECT * FROM aid_requests WHERE id = ${input.requestId}`);
  if (!req) throw ApiError.notFound('درخواست یافت نشد.');
  if (req.to_nation_id !== responderNationId) throw ApiError.forbidden('فقط کشور درخواست‌شونده می‌تواند پاسخ دهد.');
  if (req.status !== 'pending') throw ApiError.conflict('این درخواست قبلاً پاسخ داده شده است.');
  const now = nowSeconds();
  if (!input.accept) {
    await db.run(sql`UPDATE aid_requests SET status = 'rejected', responded_at = ${now} WHERE id = ${req.id}`);
    await audit(db, { actor, action: 'aid.request_rejected', targetType: 'aid_request', targetId: req.id });
    return { accepted: false as const };
  }
  const asked = Number(req.amount);
  const acceptedAmount = Math.max(1, Math.min(asked, Math.floor(Number(input.acceptedAmount ?? asked) || asked)));
  const giver = await loadNation(db, responderNationId);
  const ask = await loadNation(db, Number(req.from_nation_id));

  const blocked = await activeSanctionBetween(db, giver.id, ask.id, 'financial');
  if (blocked) throw ApiError.forbidden('بین این دو کشور تحریم مالی/اقتصادی فعال است.');

  await spendTreasury(db, giver as any, {
    amount: acceptedAmount,
    referenceType: 'aid_sent',
    reason: `پاسخ به درخواست کمک ${ask.name}`,
    meta: { requestId: req.id },
    idempotencyPrefix: `aidreq_${req.id}`,
    now,
  });
  await creditTreasury(db, ask as any, {
    amount: acceptedAmount,
    referenceType: 'aid_received',
    reason: `کمک مالی پذیرفته‌شده از ${giver.name}`,
    meta: { requestId: req.id },
    idempotencyPrefix: `aidreqrec_${req.id}`,
    now,
  });
  await db.batch([
    sql`UPDATE aid_requests SET status = 'accepted', accepted_amount = ${acceptedAmount}, responded_at = ${now} WHERE id = ${req.id}`,
    sql`INSERT INTO nation_aids (from_nation_id, to_nation_id, amount, reason, created_at) VALUES (${giver.id}, ${ask.id}, ${acceptedAmount}, ${'پاسخ به درخواست: ' + String(req.reason ?? '')}, ${now})`,
  ]);
  await audit(db, { actor, action: 'aid.request_accepted', targetType: 'aid_request', targetId: req.id, after: { acceptedAmount } });
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '💵 کمک مالی بین‌المللی',
    body: [
      '💵 <b>کمک مالی بین‌المللی</b>',
      '',
      `${giver.flag} کشور <b>${escapeHtmlLite(giver.name)}</b> مبلغ <b>$${acceptedAmount.toLocaleString('en-US')}</b> به کشور ${ask.flag} <b>${escapeHtmlLite(ask.name)}</b> کمک مالی ارسال کرد.`,
      `💰 مبلغ کمک: $${acceptedAmount.toLocaleString('en-US')}`,
      '📈 وضعیت: با موفقیت ارسال شد',
      '',
      '🤝 همکاری اقتصادی میان کشورها ادامه دارد!',
    ].join('\n'),
    nationId: giver.id,
  });
  return { accepted: true as const, acceptedAmount };
}

/** گزارش کمک‌های مالی خارجی کشور */
export async function aidReport(db: Db, nationId: number) {
  const sent = await db.first<{ total: number | null; c: number }>(
    sql`SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS c FROM nation_aids WHERE from_nation_id = ${nationId}`,
  );
  const received = await db.first<{ total: number | null; c: number; from_countries: number }>(
    sql`SELECT COALESCE(SUM(amount),0) AS total, COUNT(*) AS c, COUNT(DISTINCT from_nation_id) AS from_countries FROM nation_aids WHERE to_nation_id = ${nationId}`,
  );
  const reqSent = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM aid_requests WHERE from_nation_id = ${nationId}`,
  );
  const reqReceived = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM aid_requests WHERE to_nation_id = ${nationId}`,
  );
  const partners = await db.first<{ c: number }>(
    sql`SELECT COUNT(DISTINCT to_nation_id) AS c FROM nation_aids WHERE from_nation_id = ${nationId}`,
  );
  return {
    totalSent: Number(sent?.total ?? 0),
    totalReceived: Number(received?.total ?? 0),
    requestCount: Number(reqSent?.c ?? 0),
    incomingRequestCount: Number(reqReceived?.c ?? 0),
    donorsCount: Number(received?.from_countries ?? 0),
    aidPartnersCount: Number(partners?.c ?? 0),
  };
}
