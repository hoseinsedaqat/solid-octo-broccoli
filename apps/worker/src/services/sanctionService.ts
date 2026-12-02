import type { Db } from '../core/db';
import { sql, type Sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { audit } from './auditService';
import { publishToChannel } from './channelService';
import type { Env } from '../types';

const postEnv = (env?: Partial<Env>): Env => (env ?? {}) as Env;
const escapeHtmlLite = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** تحریم‌های اقتصادی بین کشورها — طبق مشخصات: فقط روابط اقتصادی همان دو کشور را محدود می‌کند */

export type SanctionType = 'oil' | 'financial' | 'trade' | 'full';
export const SANCTION_TYPES: { key: SanctionType; label: string; emoji: string; blocks: ('oil' | 'goods' | 'financial')[] }[] = [
  { key: 'oil', label: '🛢️ نفتی', emoji: '🛢️', blocks: ['oil'] },
  { key: 'financial', label: '💰 مالی', emoji: '💰', blocks: ['financial'] },
  { key: 'trade', label: '📦 تجاری', emoji: '📦', blocks: ['oil', 'goods'] },
  { key: 'full', label: '🌐 کامل اقتصادی', emoji: '🌐', blocks: ['oil', 'goods', 'financial'] },
];
export const SANCTION_LABEL: Record<SanctionType, string> = Object.fromEntries(SANCTION_TYPES.map((t) => [t.key, t.label])) as Record<SanctionType, string>;

export interface SanctionRow {
  id: number;
  from_nation_id: number;
  to_nation_id: number;
  type: SanctionType;
  reason: string;
  starts_at: number;
  ends_at: number;
  status: 'active' | 'lifted' | 'expired';
}

const faDate = (at: number) => new Date(at * 1000).toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', day: 'numeric', month: 'long' });

async function loadNationPair(db: Db, fromId: number, toId: number) {
  const from = await db.first<{ id: number; name: string; flag: string; owner_user_id: number | null }>(
    sql`SELECT id, name, flag, owner_user_id FROM nations WHERE id = ${fromId}`,
  );
  const to = await db.first<{ id: number; name: string; flag: string; owner_user_id: number | null }>(
    sql`SELECT id, name, flag, owner_user_id FROM nations WHERE id = ${toId}`,
  );
  if (!from || !to) throw ApiError.notFound('کشور موردنظر یافت نشد.');
  return { from, to };
}

/** تحریم «فعال» بین دو کشور (در هر دو جهت تحریم نفتی/تجاری/کامل، یا مالی) */
export async function activeSanctionBetween(
  db: Db,
  aId: number,
  bId: number,
  need: 'oil' | 'goods' | 'financial',
): Promise<SanctionRow | null> {
  const rows = await db.all<SanctionRow>(
    sql`SELECT * FROM nation_sanctions WHERE status = 'active' AND ends_at > ${nowSeconds()}
          AND ((from_nation_id = ${aId} AND to_nation_id = ${bId}) OR (from_nation_id = ${bId} AND to_nation_id = ${aId}))`,
  );
  for (const row of rows) {
    const def = SANCTION_TYPES.find((t) => t.key === row.type);
    if (def?.blocks.includes(need)) return row;
  }
  return null;
}

export async function applySanction(
  db: Db,
  fromNationId: number,
  actor: { userId: number; telegramId: number },
  input: { targetNationId: number; type: SanctionType; days: number; reason: string },
  env?: Partial<Env>,
) {
  if (!SANCTION_TYPES.some((t) => t.key === input.type)) throw ApiError.validation('نوع تحریم نامعتبر است.');
  if (input.targetNationId === fromNationId) throw ApiError.validation('امکان تحریم کشور خودتان وجود ندارد.');
  const days = Math.max(1, Math.min(365, Math.floor(Number(input.days) || 0)));
  const reason = String(input.reason ?? '').trim().slice(0, 280);
  if (reason.length < 3) throw ApiError.validation('دلیل تحریم را بنویسید (حداقل ۳ نویسه).');
  const { from, to } = await loadNationPair(db, fromNationId, input.targetNationId);
  if (from.id === to.id) throw ApiError.validation('امکان تحریم کشور خودتان وجود ندارد.');

  const existing = await db.first<{ id: number }>(
    sql`SELECT id FROM nation_sanctions WHERE from_nation_id = ${from.id} AND to_nation_id = ${to.id} AND type = ${input.type} AND status = 'active' AND ends_at > ${nowSeconds()}`,
  );
  if (existing) throw ApiError.conflict('شما قبلاً همین نوع تحریم را علیه این کشور اعمال کرده‌اید.');

  const now = nowSeconds();
  const endsAt = now + days * 86400;
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO nation_sanctions (from_nation_id, to_nation_id, type, reason, starts_at, ends_at, status, created_at)
         VALUES (${from.id}, ${to.id}, ${input.type}, ${reason}, ${now}, ${endsAt}, 'active', ${now}) RETURNING id`,
  );
  await audit(db, {
    actor,
    action: 'sanction.apply',
    targetType: 'nation_sanction',
    targetId: Number(row!.id),
    reason: `${SANCTION_LABEL[input.type]} علیه ${to.name}`,
    after: { type: input.type, targetNationId: to.id, days, endsAt, reason },
  });
  const span = faDate(now) + ' تا ' + faDate(endsAt);
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '🚫 تحریم اقتصادی',
    body: [
      '🚫 <b>تحریم اقتصادی علیه کشور اعلام شد!</b>',
      '',
      `🌍 کشور تحریم‌شده: ${to.flag} <b>${escapeHtmlLite(to.name)}</b>`,
      `🌍 کشور تحریم‌کننده: ${from.flag} <b>${escapeHtmlLite(from.name)}</b>`,
      `🎯 نوع تحریم: ${SANCTION_LABEL[input.type]}`,
      `📅 تاریخ شروع: ${faDate(now)}`,
      `⏳ مدت: ${days} روز (${span})`,
      `📜 دلیل: ${escapeHtmlLite(reason)}`,
      '🔴 وضعیت: تحریم فعال',
      '',
      '🌐 تحولات اقتصادی جهان ادامه دارد!',
    ].join('\n'),
    nationId: from.id,
  });
  return { id: Number(row!.id), endsAt };
}

/** فهرست تحریم‌های فعال علیه من */
export async function listReceivedSanctions(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT s.*, n.name AS from_name, n.flag AS from_flag FROM nation_sanctions s
          JOIN nations n ON n.id = s.from_nation_id
         WHERE s.to_nation_id = ${nationId} AND s.status = 'active' AND s.ends_at > ${nowSeconds()}
         ORDER BY s.ends_at ASC`,
  );
}

/** فهرست تحریم‌های فعال اعمالیِ من */
export async function listAppliedSanctions(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT s.*, n.name AS to_name, n.flag AS to_flag FROM nation_sanctions s
          JOIN nations n ON n.id = s.to_nation_id
         WHERE s.from_nation_id = ${nationId} AND s.status = 'active' AND s.ends_at > ${nowSeconds()}
         ORDER BY s.ends_at ASC`,
  );
}

/** وضعیت تحریم‌ها (نمای کلی) */
export async function sanctionStatus(db: Db, nationId: number) {
  const received = await listReceivedSanctions(db, nationId);
  const applied = await listAppliedSanctions(db, nationId);
  const counts = { oil: 0, financial: 0, trade: 0, full: 0 } as Record<SanctionType, number>;
  for (const r of received) counts[r.type as SanctionType] += 1;
  const soon = received.reduce((min: number | null, r: any) => (min === null || r.ends_at < min ? Number(r.ends_at) : min), null);
  return { received, applied, counts, soonestExpiry: soon };
}

/** درخواست رفع تحریم از طرف تحریمی */
export async function createLiftRequest(
  db: Db,
  requestingNationId: number,
  input: { sanctionId: number; message: string },
) {
  const sanction = await db.first<SanctionRow>(sql`SELECT * FROM nation_sanctions WHERE id = ${input.sanctionId}`);
  if (!sanction || sanction.status !== 'active') throw ApiError.notFound('این تحریم فعال نیست.');
  if (sanction.to_nation_id !== requestingNationId) throw ApiError.forbidden('فقط کشور تحریم‌شده می‌تواند درخواست رفع ارسال کند.');
  const message = String(input.message ?? '').trim().slice(0, 280);
  if (message.length < 3) throw ApiError.validation('متن درخواست را بنویسید.');
  const dup = await db.first<{ id: number }>(
    sql`SELECT id FROM sanction_lift_requests WHERE sanction_id = ${sanction.id} AND status = 'pending'`,
  );
  if (dup) throw ApiError.conflict('یک درخواست رفع برای این تحریم در انتظار پاسخ است.');
  const now = nowSeconds();
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO sanction_lift_requests (sanction_id, from_nation_id, to_nation_id, message, status, created_at)
         VALUES (${sanction.id}, ${sanction.from_nation_id}, ${sanction.to_nation_id}, ${message}, 'pending', ${now}) RETURNING id`,
  );
  return { id: Number(row!.id) };
}

export async function listLiftRequests(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT r.*, n.name AS requester_name, n.flag AS requester_flag, s.type AS sanction_type
          FROM sanction_lift_requests r
          JOIN nations n ON n.id = r.to_nation_id
          JOIN nation_sanctions s ON s.id = r.sanction_id
         WHERE r.from_nation_id = ${nationId} AND r.status = 'pending'
         ORDER BY r.created_at ASC`,
  );
}

export async function respondLiftRequest(
  db: Db,
  sanctionerNationId: number,
  actor: { userId: number; telegramId: number },
  input: { requestId: number; accept: boolean },
  env?: Partial<Env>,
) {
  const req = await db.first<any>(
    sql`SELECT * FROM sanction_lift_requests WHERE id = ${input.requestId}`,
  );
  if (!req) throw ApiError.notFound('درخواست یافت نشد.');
  if (req.from_nation_id !== sanctionerNationId) throw ApiError.forbidden('فقط کشور تحریم‌کننده می‌تواند پاسخ دهد.');
  if (req.status !== 'pending') throw ApiError.conflict('این درخواست قبلاً پاسخ داده شده است.');
  const now = nowSeconds();
  if (!input.accept) {
    await db.run(sql`UPDATE sanction_lift_requests SET status = 'rejected', responded_at = ${now} WHERE id = ${req.id}`);
    await audit(db, { actor, action: 'sanction.lift_rejected', targetType: 'sanction_lift_request', targetId: req.id });
    return { accepted: false };
  }
  await db.batch([
    sql`UPDATE sanction_lift_requests SET status = 'accepted', responded_at = ${now} WHERE id = ${req.id}`,
    sql`UPDATE nation_sanctions SET status = 'lifted', lifted_at = ${now} WHERE id = ${req.sanction_id}`,
  ]);
  const { from, to } = await loadNationPair(db, sanctionerNationId, req.to_nation_id);
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '🕊️ لغو تحریم اقتصادی',
    body: [
      '🕊️ <b>تحریم اقتصادی لغو شد!</b>',
      '',
      `🌍 کشور تحریم‌کننده: ${from.flag} <b>${escapeHtmlLite(from.name)}</b>`,
      `🌍 کشور تحریم‌شده: ${to.flag} <b>${escapeHtmlLite(to.name)}</b>`,
      '🔴 وضعیت: تحریم لغو شد',
      '🤝 امکان تجارت و همکاری اقتصادی دوباره فراهم شد.',
      '',
      '🌐 تحولات اقتصادی جهان ادامه دارد!',
    ].join('\n'),
    nationId: sanctionerNationId,
  });
  await audit(db, { actor, action: 'sanction.lift_accepted', targetType: 'sanction_lift_request', targetId: req.id });
  return { accepted: true };
}

/** قرارداد صلح/رفع تحریم — غرامت + لغو (بر اساس توافق هر دو کشور) */
export async function createSanctionContract(
  db: Db,
  requestingNationId: number,
  actor: { userId: number; telegramId: number },
  input: { sanctionId: number; kind: string; compensation: number; durationDays: number },
  env?: Partial<Env>,
) {
  const allowed = ['full_lift', 'oil_resume', 'goods_resume', 'financial_resume', 'compensation', 'term'];
  if (!allowed.includes(input.kind)) throw ApiError.validation('نوع قرارداد نامعتبر است.');
  const sanction = await db.first<SanctionRow>(sql`SELECT * FROM nation_sanctions WHERE id = ${input.sanctionId}`);
  if (!sanction || sanction.status !== 'active') throw ApiError.notFound('این تحریم فعال نیست.');
  if (sanction.to_nation_id !== requestingNationId) throw ApiError.forbidden('فقط کشور تحریم‌شده می‌تواند قرارداد رفع تحریم تنظیم کند.');
  const compensation = Math.max(0, Math.floor(Number(input.compensation) || 0));
  const durationDays = Math.max(1, Math.min(365, Math.floor(Number(input.durationDays) || 7)));
  const now = nowSeconds();
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO sanction_contracts (sanction_id, from_nation_id, to_nation_id, kind, compensation, duration_days, status, created_at)
         VALUES (${sanction.from_nation_id}, ${sanction.to_nation_id}, ${input.kind}, ${compensation}, ${durationDays}, 'negotiating', ${now}) RETURNING id`,
  );
  await audit(db, { actor, action: 'sanction.contract_proposed', targetType: 'sanction_contract', targetId: Number(row!.id), after: { kind: input.kind, compensation, durationDays } });
  return { id: Number(row!.id) };
}

export async function listSanctionContracts(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT c.*, n.name AS other_name, n.flag AS other_flag, s.type AS sanction_type
          FROM sanction_contracts c
          JOIN nation_sanctions s ON s.id = c.sanction_id
          JOIN nations n ON n.id = (CASE WHEN c.from_nation_id = ${nationId} THEN c.to_nation_id ELSE c.from_nation_id END)
         WHERE c.from_nation_id = ${nationId} OR c.to_nation_id = ${nationId}
         ORDER BY c.created_at DESC LIMIT 15`,
  );
}

export async function respondSanctionContract(
  db: Db,
  responderNationId: number,
  actor: { userId: number; telegramId: number },
  input: { contractId: number; accept: boolean },
  env?: Partial<Env>,
) {
  const c = await db.first<any>(sql`SELECT * FROM sanction_contracts WHERE id = ${input.contractId}`);
  if (!c) throw ApiError.notFound('قرارداد یافت نشد.');
  if (Number(c.from_nation_id) !== responderNationId) throw ApiError.forbidden('فقط کشور تحریم‌کننده می‌تواند این قرارداد را پاسخ دهد.');
  const {from,to} = await loadNationPair(db,Number(c.from_nation_id),Number(c.to_nation_id));
  if (Number(from.owner_user_id) !== actor.userId) throw ApiError.forbidden('فقط مالک کشور می‌تواند پاسخ دهد.');
  if (c.status !== 'negotiating') {
    if (input.accept && c.status === 'completed') return {accepted:true as const,replay:true};
    throw ApiError.conflict('این قرارداد قبلاً پاسخ داده شده است.');
  }
  const now = nowSeconds();
  if (!input.accept) {
    const result = await db.batch([
      sql`UPDATE sanction_contracts SET status='cancelled',responded_at=${now} WHERE id=${c.id} AND status='negotiating'
        AND from_nation_id=${responderNationId} AND EXISTS(SELECT 1 FROM nations WHERE id=${from.id} AND owner_user_id=${actor.userId}) RETURNING id`,
      sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,created_at)
        SELECT ${actor.userId},${actor.telegramId},'sanction.contract_rejected','sanction_contract',${c.id},${now} WHERE changes()=1`,
    ]);
    if (!result[0]?.results?.length) throw ApiError.conflict('این قرارداد قبلاً پاسخ داده شده است.');
    return {accepted:false as const};
  }
  const amount = Number(c.compensation), duration = Number(c.duration_days);
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(duration) || duration < 1 || duration > 365)
    throw ApiError.validation('مبلغ یا مدت قرارداد معتبر نیست.');
  const attempt=uuid(), payKey=`sanction:contract:${c.id}:paid`, receiveKey=`sanction:contract:${c.id}:received`;
  const meta=JSON.stringify({contractId:c.id});
  const body=[
    '🕊️ <b>قرارداد رفع تحریم اقتصادی اجرا شد!</b>','',
    `🌍 کشور تحریم‌کننده: ${from.flag} <b>${escapeHtmlLite(from.name)}</b>`,
    `🌍 کشور تحریم‌شده: ${to.flag} <b>${escapeHtmlLite(to.name)}</b>`,
    ...(amount>0?[`💰 غرامت پرداختی: $${amount.toLocaleString('en-US')}`]:[]),
    '✅ تحریم مرتبط لغو شد.','','🌐 تحولات اقتصادی جهان ادامه دارد!',
  ].join('\n');
  const statements: Sql[] = [
    // Claim the pending contract only while both countries, the sanction and
    // the payer's live balance are still valid. This marker gates every write.
    sql`UPDATE sanction_contracts SET status='completed',responded_at=${now},starts_at=${now},ends_at=${now+duration*86400},settlement_key=${attempt}
        WHERE id=${c.id} AND status='negotiating' AND from_nation_id=${from.id} AND to_nation_id=${to.id}
          AND sanction_id=${c.sanction_id} AND compensation=${amount} AND duration_days=${duration}
          AND EXISTS(SELECT 1 FROM nation_sanctions s WHERE s.id=${c.sanction_id} AND s.status='active' AND s.ends_at>${now}
            AND s.from_nation_id=${from.id} AND s.to_nation_id=${to.id})
          AND EXISTS(SELECT 1 FROM nations receiver JOIN nations payer ON payer.id=${to.id}
            WHERE receiver.id=${from.id} AND receiver.owner_user_id=${actor.userId}
              AND receiver.status NOT IN ('dissolved','banned','frozen') AND payer.status NOT IN ('dissolved','banned','frozen')
              AND payer.treasury>=${amount} AND receiver.treasury<=${Number.MAX_SAFE_INTEGER}-${amount}) RETURNING id`,
    sql`UPDATE nation_sanctions SET status='lifted',lifted_at=${now} WHERE id=${c.sanction_id} AND status='active'
        AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
  ];
  if (amount > 0) statements.push(
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,
          reference_type,reference_id,counterparty_nation_id,reason,meta,created_at)
        SELECT ${uuid()},n.id,'purchase',${-amount},n.treasury,n.treasury-${amount},'coin',${payKey},'sanction_compensation',
          ${c.id},${from.id},'غرامت قرارداد رفع تحریم',${meta},${now} FROM nations n
        WHERE n.id=${to.id} AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${payKey}),updated_at=${now}
        WHERE id=${to.id} AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
    sql`UPDATE nation_economy SET total_spent=total_spent+${amount},updated_at=${now}
        WHERE nation_id=${to.id} AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,
          reference_type,reference_id,counterparty_nation_id,reason,meta,created_at)
        SELECT ${uuid()},n.id,'revenue',${amount},n.treasury,n.treasury+${amount},'coin',${receiveKey},'sanction_compensation',
          ${c.id},${to.id},'غرامت قرارداد رفع تحریم',${meta},${now} FROM nations n
        WHERE n.id=${from.id} AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
    sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${receiveKey}),updated_at=${now}
        WHERE id=${from.id} AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
    sql`UPDATE nation_economy SET total_income=total_income+${amount},updated_at=${now}
        WHERE nation_id=${from.id} AND EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
  );
  statements.push(
    sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
        SELECT ${actor.userId},${actor.telegramId},'sanction.contract_accepted','sanction_contract',${c.id},${meta},${now}
        WHERE EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt})`,
    sql`INSERT INTO announcements(kind,title,body,audience,nation_id,created_at)
        SELECT 'news','🕊️ قرارداد رفع تحریم',${body.slice(0,1200)},'global',${from.id},${now}
        WHERE EXISTS(SELECT 1 FROM sanction_contracts WHERE id=${c.id} AND settlement_key=${attempt}) RETURNING id`,
  );
  const result=await db.batch(statements);
  if (!result[0]?.results?.length) {
    const fresh=await db.first<{status:string}>(sql`SELECT status FROM sanction_contracts WHERE id=${c.id}`);
    if (fresh?.status==='completed') return {accepted:true as const,replay:true};
    const payer=await db.first<{treasury:number}>(sql`SELECT treasury FROM nations WHERE id=${to.id}`);
    if (payer && Number(payer.treasury)<amount) throw ApiError.validation('موجودی ناکافی است.');
    throw ApiError.conflict('وضعیت قرارداد، تحریم یا موجودی تغییر کرده است.');
  }
  const announcement=result[result.length-1]?.results?.[0] as {id:number};
  try {
    await publishToChannel(db,postEnv(env),{kind:'news',title:'🕊️ قرارداد رفع تحریم',body,nationId:from.id,existingAnnouncementId:Number(announcement.id)});
  } catch (err) {
    console.error('[sanction] ارسال گزارش ناموفق بود:',err instanceof Error?err.message:err);
  }
  return {accepted:true as const,replay:false};
}

/** لغو مستقیم تحریم توسط تحریم‌کننده (بدون نیاز به تأیید طرف مقابل) */
export async function liftSanctionDirect(
  db: Db,
  sanctionerNationId: number,
  actor: { userId: number; telegramId: number },
  input: { sanctionId: number },
  env?: Partial<Env>,
) {
  const sanction = await db.first<SanctionRow>(sql`SELECT * FROM nation_sanctions WHERE id = ${input.sanctionId}`);
  if (!sanction) throw ApiError.notFound('تحریم یافت نشد.');
  if (sanction.from_nation_id !== sanctionerNationId) throw ApiError.forbidden('فقط کشور تحریم‌کننده می‌تواند این تحریم را لغو کند.');
  if (sanction.status !== 'active') throw ApiError.conflict('این تحریم فعال نیست.');
  const now = nowSeconds();
  await db.run(sql`UPDATE nation_sanctions SET status = 'lifted', lifted_at = ${now} WHERE id = ${sanction.id}`);
  const { from, to } = await loadNationPair(db, sanctionerNationId, sanction.to_nation_id);
  await publishToChannel(db, postEnv(env), {
    kind: 'news',
    title: '🕊️ لغو تحریم اقتصادی',
    body: [
      '🕊️ <b>تحریم اقتصادی لغو شد!</b>',
      '',
      `🌍 کشور تحریم‌کننده: ${from.flag} <b>${escapeHtmlLite(from.name)}</b>`,
      `🌍 کشور تحریم‌شده: ${to.flag} <b>${escapeHtmlLite(to.name)}</b>`,
      '🔴 وضعیت: تحریم لغو شد',
      '🤝 امکان تجارت و همکاری اقتصادی دوباره فراهم شد.',
      '',
      '🌐 تحولات اقتصادی جهان ادامه دارد!',
    ].join('\n'),
    nationId: sanctionerNationId,
  });
  await audit(db, { actor, action: 'sanction.lift_direct', targetType: 'nation_sanction', targetId: sanction.id });
  return { ok: true };
}

/** درخواست‌های رفع تحریمی که خودم ارسال کرده‌ام (کشور تحریم‌شده) */
export async function listMyLiftRequests(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT r.*, n.name AS sanctioner_name, n.flag AS sanctioner_flag, s.type AS sanction_type
          FROM sanction_lift_requests r
          JOIN nations n ON n.id = r.from_nation_id
          JOIN nation_sanctions s ON s.id = r.sanction_id
         WHERE r.to_nation_id = ${nationId}
         ORDER BY r.created_at DESC LIMIT 10`,
  );
}

/** انقضای خودکار تحریم‌ها (کرون) */
export async function expireSanctions(db: Db, now = nowSeconds(), limit = 50) {
  const res = await db.run(
    sql`UPDATE nation_sanctions SET status = 'expired' WHERE status = 'active' AND ends_at <= ${now}`,
  );
  return Number(res.meta?.changes ?? 0);
}

export function sanctionTypeLabel(type: string): string {
  return SANCTION_LABEL[type as SanctionType] ?? type;
}
