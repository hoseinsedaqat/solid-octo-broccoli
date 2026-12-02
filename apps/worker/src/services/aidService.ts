import type { Db } from '../core/db';
import { sql, type Sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { audit } from './auditService';
import { publishToChannel } from './channelService';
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

/** Complete a transfer only if this attempt inserted its debit ledger row. */
function transferStatements(input: {
  fromId: number; toId: number; amount: number; at: number; attempt: string; key: string;
  receivedReason: string; note: string; meta: string;
}): Sql[] {
  const { fromId, toId, amount, at, attempt, key, receivedReason, note, meta } = input;
  return [
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE uuid=${attempt}),updated_at=${at}
        WHERE id=${fromId} AND EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${amount},updated_at=${at}
        WHERE nation_id=${fromId} AND EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,
          counterparty_nation_id,reason,meta,created_at)
        SELECT ${uuid()},n.id,'revenue',${amount},n.treasury,n.treasury+${amount},'coin',${`${key}:received`},'aid_received',
          ${fromId},${receivedReason},${meta},${at} FROM nations n
        WHERE n.id=${toId} AND EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${`${key}:received`}),updated_at=${at}
        WHERE id=${toId} AND EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`UPDATE nation_economy SET total_income=total_income+${amount},updated_at=${at}
        WHERE nation_id=${toId} AND EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`INSERT INTO nation_aids(from_nation_id,to_nation_id,amount,reason,created_at)
        SELECT ${fromId},${toId},${amount},${note},${at} WHERE EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
  ];
}

async function deliverAidAnnouncement(db: Db, env: Partial<Env> | undefined, id: number, nationId: number, body: string) {
  try {
    await publishToChannel(db, postEnv(env), {kind:'news', title:'💵 کمک مالی بین‌المللی', body, nationId, existingAnnouncementId:id});
  } catch (err) {
    // Telegram is deliberately outside the money transaction; the feed entry
    // was already stored. A delivery error must not turn success into a retry.
    console.error('[aid] ارسال گزارش کمک ناموفق بود:', err instanceof Error ? err.message : err);
  }
}

function aidBody(from: {name:string;flag:string}, to: {name:string;flag:string}, amount: number, reason = '') {
  return [
    '💵 <b>کمک مالی بین‌المللی</b>', '',
    `${from.flag} کشور <b>${escapeHtmlLite(from.name)}</b> مبلغ <b>$${amount.toLocaleString('en-US')}</b> به کشور ${to.flag} <b>${escapeHtmlLite(to.name)}</b> کمک مالی ارسال کرد.`,
    `💰 مبلغ کمک: $${amount.toLocaleString('en-US')}`, '📈 وضعیت: با موفقیت ارسال شد',
    ...(reason ? [`📜 دلیل: ${escapeHtmlLite(reason)}`] : []), '', '🤝 همکاری اقتصادی میان کشورها ادامه دارد!',
  ].join('\n');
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
  input: { targetNationId: number; amount: number; reason: string; requestId?: string },
  env?: Partial<Env>,
) {
  if (input.targetNationId === fromNationId) throw ApiError.validation('نمی‌توانید به کشور خودتان کمک ارسال کنید.');
  const amount = Math.floor(Number(input.amount) || 0);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw ApiError.validation('مبلغ کمک معتبر نیست.');
  const reason = String(input.reason ?? '').trim().slice(0, 200);
  const requestId = input.requestId ?? uuid();
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) throw ApiError.validation('شناسهٔ درخواست معتبر نیست.');
  const from = await loadNation(db, fromNationId);
  if (Number(from.owner_user_id) !== actor.userId) throw ApiError.forbidden('فقط مالک کشور می‌تواند کمک بفرستد.');
  const to = await loadNation(db, input.targetNationId);
  const key = `aid:direct:${from.id}:${requestId}`;
  const replay = async () => {
    const old = await db.first<{amount:number;counterparty_nation_id:number|null;meta:string|null}>(sql`SELECT amount,counterparty_nation_id,meta FROM transactions WHERE idempotency_key=${key}`);
    if (!old) return false;
    let note: unknown;
    try { note = JSON.parse(old.meta ?? '{}').note; } catch { note = undefined; }
    if (-Number(old.amount) !== amount || Number(old.counterparty_nation_id) !== to.id || note !== reason)
      throw ApiError.conflict('این شناسه قبلاً برای کمک دیگری استفاده شده است.');
    return true;
  };
  if (await replay()) return { ok:true as const, amount, replay:true };
  if (await activeSanctionBetween(db, from.id, to.id, 'financial'))
    throw ApiError.forbidden('بین این دو کشور تحریم مالی/اقتصادی فعال است؛ کمک مالی ممکن نیست.');
  const limit = await getAidDailyLimit(db), now = nowSeconds(), dayStart = now - (now % DAY);
  if (await aidsSentToday(db, from.id, now) >= limit)
    throw ApiError.rateLimited(`حداکثر ${limit} کمک در روز مجاز است. فردا دوباره تلاش کنید.`, 3600);

  const attempt = uuid(), meta = JSON.stringify({toNationId:to.id,note:reason,transferId:requestId});
  const body = aidBody(from,to,amount,reason);
  const statements: Sql[] = [
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,
          reference_type,counterparty_nation_id,reason,meta,created_at)
        SELECT ${attempt},n.id,'purchase',${-amount},n.treasury,n.treasury-${amount},'coin',${key},'aid_sent',
          t.id,${`کمک مالی به ${to.name}`},${meta},${now} FROM nations n JOIN nations t ON t.id=${to.id}
        WHERE n.id=${from.id} AND n.owner_user_id=${actor.userId} AND n.status NOT IN ('dissolved','banned','frozen')
          AND t.status NOT IN ('dissolved','banned','frozen') AND n.treasury>=${amount}
          AND t.treasury<=${Number.MAX_SAFE_INTEGER}-${amount}
          AND (SELECT COUNT(*) FROM nation_aids a WHERE a.from_nation_id=n.id AND a.created_at>=${dayStart})<${limit}
          AND NOT EXISTS(SELECT 1 FROM transactions WHERE idempotency_key=${key})
          AND NOT EXISTS(SELECT 1 FROM nation_sanctions s WHERE s.status='active' AND s.ends_at>${now}
            AND s.type IN ('financial','full') AND ((s.from_nation_id=n.id AND s.to_nation_id=t.id) OR (s.from_nation_id=t.id AND s.to_nation_id=n.id)))
        RETURNING uuid`,
    ...transferStatements({fromId:from.id,toId:to.id,amount,at:now,attempt,key,
      receivedReason:`کمک مالی از ${from.name}`,note:reason,meta}),
    sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
        SELECT ${actor.userId},${actor.telegramId},'aid.send','nation',${to.id},${JSON.stringify({amount,reason,requestId})},${now}
        WHERE EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`INSERT INTO announcements(kind,title,body,audience,nation_id,created_at)
        SELECT 'news','💵 کمک مالی بین‌المللی',${body.slice(0,1200)},'global',${from.id},${now}
        WHERE EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt}) RETURNING id`,
  ];
  const result = await db.batch(statements);
  if (!result[0]?.results?.length) {
    if (await replay()) return { ok:true as const, amount, replay:true };
    const current = await loadNation(db, from.id);
    if (Number(current.treasury) < amount) throw ApiError.validation('موجودی ناکافی است.');
    if (await aidsSentToday(db,from.id,now) >= limit) throw ApiError.rateLimited(`حداکثر ${limit} کمک در روز مجاز است. فردا دوباره تلاش کنید.`,3600);
    throw ApiError.conflict('وضعیت کشور، تحریم یا سقف موجودی تغییر کرده است؛ دوباره بررسی کنید.');
  }
  const announcement = result[result.length-1]?.results?.[0] as {id:number};
  await deliverAidAnnouncement(db, env, Number(announcement.id), from.id, body);
  return { ok:true as const, amount, replay:false };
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
  if (Number(req.to_nation_id) !== responderNationId) throw ApiError.forbidden('فقط کشور درخواست‌شونده می‌تواند پاسخ دهد.');
  const giver = await loadNation(db,responderNationId);
  if (Number(giver.owner_user_id) !== actor.userId) throw ApiError.forbidden('فقط مالک کشور می‌تواند پاسخ دهد.');
  const asked = Number(req.amount);
  if (!Number.isSafeInteger(asked) || asked < 1) throw ApiError.validation('مبلغ درخواست معتبر نیست.');
  const acceptedAmount = Math.max(1,Math.min(asked,Math.floor(Number(input.acceptedAmount ?? asked) || asked)));
  const alreadyAccepted = () => input.accept && req.status === 'accepted' && Number(req.accepted_amount) === acceptedAmount;
  if (req.status !== 'pending') {
    if (alreadyAccepted()) return {accepted:true as const,acceptedAmount,replay:true};
    throw ApiError.conflict('این درخواست قبلاً پاسخ داده شده است.');
  }
  const now = nowSeconds();
  if (!input.accept) {
    const result = await db.batch([
      sql`UPDATE aid_requests SET status='rejected',responded_at=${now} WHERE id=${req.id} AND status='pending' AND to_nation_id=${giver.id}
          AND EXISTS(SELECT 1 FROM nations WHERE id=${giver.id} AND owner_user_id=${actor.userId}) RETURNING id`,
      sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,created_at)
          SELECT ${actor.userId},${actor.telegramId},'aid.request_rejected','aid_request',${req.id},${now} WHERE changes()=1`,
    ]);
    if (!result[0]?.results?.length) throw ApiError.conflict('این درخواست قبلاً پاسخ داده شده است.');
    return {accepted:false as const};
  }
  const ask = await loadNation(db,Number(req.from_nation_id));
  if (await activeSanctionBetween(db,giver.id,ask.id,'financial'))
    throw ApiError.forbidden('بین این دو کشور تحریم مالی/اقتصادی فعال است.');
  const attempt = uuid(), key = `aid:request:${req.id}`, meta = JSON.stringify({requestId:req.id});
  const body = aidBody(giver,ask,acceptedAmount);
  const statements: Sql[] = [
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,
          reference_type,reference_id,counterparty_nation_id,reason,meta,created_at)
        SELECT ${attempt},g.id,'purchase',${-acceptedAmount},g.treasury,g.treasury-${acceptedAmount},'coin',${key},'aid_sent',
          r.id,a.id,${`پاسخ به درخواست کمک ${ask.name}`},${meta},${now}
        FROM aid_requests r JOIN nations g ON g.id=r.to_nation_id JOIN nations a ON a.id=r.from_nation_id
        WHERE r.id=${req.id} AND r.status='pending' AND r.amount=${asked} AND g.id=${giver.id} AND g.owner_user_id=${actor.userId}
          AND g.status NOT IN ('dissolved','banned','frozen') AND a.status NOT IN ('dissolved','banned','frozen')
          AND g.treasury>=${acceptedAmount} AND a.treasury<=${Number.MAX_SAFE_INTEGER}-${acceptedAmount}
          AND NOT EXISTS(SELECT 1 FROM transactions WHERE idempotency_key=${key})
          AND NOT EXISTS(SELECT 1 FROM nation_sanctions s WHERE s.status='active' AND s.ends_at>${now}
            AND s.type IN ('financial','full') AND ((s.from_nation_id=g.id AND s.to_nation_id=a.id) OR (s.from_nation_id=a.id AND s.to_nation_id=g.id)))
        RETURNING uuid`,
    ...transferStatements({fromId:giver.id,toId:ask.id,amount:acceptedAmount,at:now,attempt,key,
      receivedReason:`کمک مالی پذیرفته‌شده از ${giver.name}`,note:'پاسخ به درخواست: '+String(req.reason ?? ''),meta}),
    sql`UPDATE aid_requests SET status='accepted',accepted_amount=${acceptedAmount},responded_at=${now}
        WHERE id=${req.id} AND status='pending' AND EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
        SELECT ${actor.userId},${actor.telegramId},'aid.request_accepted','aid_request',${req.id},${JSON.stringify({acceptedAmount})},${now}
        WHERE EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt})`,
    sql`INSERT INTO announcements(kind,title,body,audience,nation_id,created_at)
        SELECT 'news','💵 کمک مالی بین‌المللی',${body.slice(0,1200)},'global',${giver.id},${now}
        WHERE EXISTS(SELECT 1 FROM transactions WHERE uuid=${attempt}) RETURNING id`,
  ];
  const result = await db.batch(statements);
  if (!result[0]?.results?.length) {
    const fresh = await db.first<{status:string;accepted_amount:number|null}>(sql`SELECT status,accepted_amount FROM aid_requests WHERE id=${req.id}`);
    if (fresh?.status==='accepted' && Number(fresh.accepted_amount)===acceptedAmount) return {accepted:true as const,acceptedAmount,replay:true};
    const current = await loadNation(db,giver.id);
    if (Number(current.treasury)<acceptedAmount) throw ApiError.validation('موجودی ناکافی است.');
    throw ApiError.conflict('وضعیت درخواست، کشور، تحریم یا موجودی تغییر کرده است.');
  }
  const announcement=result[result.length-1]?.results?.[0] as {id:number};
  await deliverAidAnnouncement(db,env,Number(announcement.id),giver.id,body);
  return {accepted:true as const,acceptedAmount,replay:false};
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
