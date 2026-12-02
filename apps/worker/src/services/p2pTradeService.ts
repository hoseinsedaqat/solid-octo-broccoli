import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { RESOURCES, REFINED_PRODUCTS } from '@ww/shared';
import { audit } from './auditService';
import { activeSanctionBetween } from './sanctionService';

/** بازار تجاری بازیکن‌به‌بازیکن — پیشنهاد، معامله، قراردادهای بلندمدت، مسیرهای تجاری */

export const TRADEABLE_RESOURCES = [...RESOURCES.map((r) => ({ key: r.key, nameFa: r.nameFa, emoji: r.emoji, unitFa: r.unitFa })),
  ...REFINED_PRODUCTS.map((r) => ({ key: r.key, nameFa: r.nameFa, emoji: r.emoji, unitFa: r.unitFa }))];

const resourceLabel = (key: string) => TRADEABLE_RESOURCES.find((r) => r.key === key);
export const resourceName = (key: string) => resourceLabel(key)?.nameFa ?? key;
export const resourceEmoji = (key: string) => resourceLabel(key)?.emoji ?? '📦';

async function loadNation(db: Db, id: number) {
  const row = await db.first<{ id: number; name: string; flag: string; treasury: number; owner_user_id: number | null }>(
    sql`SELECT id, name, flag, treasury, owner_user_id FROM nations WHERE id = ${id}`,
  );
  if (!row) throw ApiError.notFound('کشور یافت نشد.');
  return row;
}

const isOil = (key: string) => key === 'oil' || key === 'fuel';
const needForResource = (key: string): 'oil' | 'goods' => (isOil(key) ? 'oil' : 'goods');

async function stockOf(db: Db, nationId: number, resourceKey: string): Promise<number> {
  const row = await db.first<{ stock: number }>(
    sql`SELECT stock FROM nation_resources WHERE nation_id = ${nationId} AND resource_key = ${resourceKey}`,
  );
  return Number(row?.stock ?? 0);
}

/** مسیر تجاری بین دو کشور را (در صورت نبود) باز می‌کند */
async function ensureTradeRoute(db: Db, aId: number, bId: number, now: number) {
  await db.run(
    sql`INSERT INTO trade_routes (from_nation_id, to_nation_id, opened_at, status) VALUES (${Math.min(aId, bId)}, ${Math.max(aId, bId)}, ${now}, 'active')
        ON CONFLICT (from_nation_id, to_nation_id) DO UPDATE SET status = 'active'`,
  );
}

/**
 * پیشنهاد معامله — دو حالت:
 *  صادرات: give_kind='resource' (آیتم منبع) ← want_kind='coin' (پول) یا 'resource' (پایاپای کالا)
 *  واردات: give_kind='coin' (give_qty = مبلغ دلار) ← want_kind='resource' (کالای درخواستی)
 * (Give می‌تواند سکه هم باشد؛ مقدار سکه داخل همان ستون give_qty ذخیره می‌شود.)
 */
export async function createTradeOffer(
  db: Db,
  fromNationId: number,
  input: {
    targetNationId: number;
    giveKind: 'coin' | 'resource';
    giveResource?: string | null;
    giveQty?: number | null;   // مقدار منبع برای صادرات، یا مبلغ دلار برای واردات
    wantKind: 'coin' | 'resource';
    wantResource?: string | null;
    wantQty?: number | null;
    wantAmount?: number | null;
    message?: string;
  },
) {
  if (input.targetNationId === fromNationId) throw ApiError.validation('پیشنهاد معامله به کشور خودتان مجاز نیست.');
  const giveKind = input.giveKind === 'coin' ? 'coin' : 'resource';
  const giveQtyRaw = Math.floor(Number(input.giveQty) || 0);
  if (!Number.isFinite(giveQtyRaw) || giveQtyRaw <= 0) throw ApiError.validation('مقدار معامله معتبر نیست.');

  let giveResource = '';
  if (giveKind === 'resource') {
    giveResource = String(input.giveResource ?? '');
    if (!TRADEABLE_RESOURCES.some((r) => r.key === giveResource)) throw ApiError.validation('کالای قابل معامله انتخاب کنید.');
    const have = await stockOf(db, fromNationId, giveResource);
    if (have < giveQtyRaw) throw ApiError.validation(`موجودی ${resourceName(giveResource)} شما کافی نیست (موجود: ${have.toLocaleString('en-US')}).`);
  }

  const wantKind = input.wantKind === 'resource' ? 'resource' : 'coin';
  if (giveKind === 'coin' && wantKind === 'coin') throw ApiError.validation('مبادلهٔ سکه با سکه معنا ندارد.');
  let wantAmount = 0;
  let wantResource: string | null = null;
  let wantQty = 0;
  if (wantKind === 'coin') {
    wantAmount = Math.floor(Number(input.wantAmount) || 0);
    if (wantAmount <= 0) throw ApiError.validation('مبلغ پیشنهادی معتبر نیست.');
  } else {
    wantResource = String(input.wantResource ?? '');
    wantQty = Math.floor(Number(input.wantQty) || 0);
    if (!TRADEABLE_RESOURCES.some((r) => r.key === wantResource)) throw ApiError.validation('کالای درخواستی نامعتبر است.');
    if (wantQty <= 0) throw ApiError.validation('مقدار کالای درخواستی معتبر نیست.');
  }

  // تحریم‌ها روی معاملات اقتصادی اعمال می‌شوند (هر دو مسیر)
  const sanctionKeys = [giveKind === 'resource' ? giveResource : null, wantKind === 'resource' ? wantResource : null].filter(Boolean) as string[];
  for (const key of sanctionKeys) {
    const blocked = await activeSanctionBetween(db, fromNationId, input.targetNationId, needForResource(key));
    if (blocked) throw ApiError.forbidden('به‌خاطر تحریم فعال، معامله این کالا با کشور هدف ممکن نیست.');
  }
  if (giveKind === 'coin' || wantKind === 'coin') {
    const blocked = await activeSanctionBetween(db, fromNationId, input.targetNationId, 'financial');
    if (blocked) throw ApiError.forbidden('بین این دو کشور تحریم مالی/اقتصادی فعال است.');
  }

  const giverRow = await loadNation(db, fromNationId);
  if (giveKind === 'coin') {
    if (giverRow.treasury < giveQtyRaw) throw ApiError.validation('موجودی خزانه شما کافی نیست.');
  }
  await loadNation(db, input.targetNationId); // هدف باید وجود داشته باشد
  const now = nowSeconds();
  const message = String(input.message ?? '').trim().slice(0, 200);
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO trade_offers (from_nation_id, to_nation_id, give_kind, give_resource, give_qty, want_kind, want_resource, want_qty, want_amount, message, status, created_at, expires_at)
         VALUES (${fromNationId}, ${input.targetNationId}, ${giveKind}, ${giveResource}, ${giveQtyRaw}, ${wantKind}, ${wantResource}, ${wantQty}, ${wantAmount}, ${message}, 'pending', ${now}, ${now + 3 * 86400})
         RETURNING id`,
  );
  await audit(db, { actor: null, action: 'trade.offer_create', targetType: 'nation', targetId: fromNationId, after: { offerId: row!.id, to: input.targetNationId, giveKind, giveResource, wantKind } });
  return { id: Number(row!.id) };
}

export async function listIncomingOffers(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT o.*, n.name AS from_name, n.flag AS from_flag FROM trade_offers o
          JOIN nations n ON n.id = o.from_nation_id
         WHERE o.to_nation_id = ${nationId} AND o.status = 'pending' AND o.expires_at > ${nowSeconds()}
         ORDER BY o.created_at DESC LIMIT 15`,
  );
}
export async function listOutgoingOffers(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT o.*, n.name AS to_name, n.flag AS to_flag FROM trade_offers o
          JOIN nations n ON n.id = o.to_nation_id
         WHERE o.from_nation_id = ${nationId} AND o.status = 'pending' AND o.expires_at > ${nowSeconds()}
         ORDER BY o.created_at DESC LIMIT 15`,
  );
}

export async function respondTradeOffer(
  db: Db,
  responderNationId: number,
  input: { offerId: number; accept: boolean },
) {
  const offer = await db.first<any>(sql`SELECT * FROM trade_offers WHERE id = ${input.offerId}`);
  if (!offer) throw ApiError.notFound('پیشنهاد یافت نشد.');
  if (Number(offer.to_nation_id) !== responderNationId) throw ApiError.forbidden('فقط کشور دریافت‌کننده می‌تواند پاسخ دهد.');
  if (offer.status === 'accepted' && input.accept) return { accepted: true as const, replay: true };
  if (offer.status !== 'pending') throw ApiError.conflict('این پیشنهاد قبلاً پاسخ داده شده است.');
  const now = nowSeconds();
  if (!input.accept) {
    const row = await db.first(sql`UPDATE trade_offers SET status = 'rejected', responded_at = ${now}
      WHERE id = ${offer.id} AND to_nation_id = ${responderNationId} AND status = 'pending' RETURNING id`);
    if (!row) throw ApiError.conflict('این پیشنهاد قبلاً پاسخ داده شده است.');
    return { accepted: false as const };
  }
  const seller = await loadNation(db, Number(offer.from_nation_id));
  const buyer = await loadNation(db, Number(offer.to_nation_id));
  const giveKind = (offer.give_kind ?? 'resource') as 'coin' | 'resource';
  const wantKind = offer.want_kind as 'coin' | 'resource';
  const giveQty = Number(offer.give_qty); const wantQty = Number(offer.want_qty); const wantAmount = Number(offer.want_amount);
  if (!['coin','resource'].includes(giveKind) || !['coin','resource'].includes(wantKind) || (giveKind === 'coin' && wantKind === 'coin')
    || !Number.isSafeInteger(giveQty) || giveQty <= 0 || (wantKind === 'resource' && (!Number.isSafeInteger(wantQty) || wantQty <= 0))
    || (wantKind === 'coin' && (!Number.isSafeInteger(wantAmount) || wantAmount <= 0))) throw ApiError.validation('اطلاعات پیشنهاد نامعتبر است.');
  const giveResource = giveKind === 'resource' ? String(offer.give_resource) : null;
  const wantResource = wantKind === 'resource' ? String(offer.want_resource) : null;
  if ([giveResource,wantResource].some((key) => key !== null && !TRADEABLE_RESOURCES.some((r) => r.key === key))) throw ApiError.validation('کالای پیشنهاد معتبر نیست.');
  const money = giveKind === 'coin' ? giveQty : wantKind === 'coin' ? wantAmount : 0;
  const payer = giveKind === 'coin' ? seller.id : buyer.id;
  const payee = giveKind === 'coin' ? buyer.id : seller.id;
  const blockedTypes = ['full','trade', ...([giveResource,wantResource].some((key) => key !== null && isOil(key)) ? ['oil'] : []), ...(money ? ['financial'] : [])];
  const attempt = uuid(); const debitKey = `p2p-offer:${offer.id}:debit`; const creditKey = `p2p-offer:${offer.id}:credit`;
  const statements: ReturnType<typeof sql>[] = [
    // Claim, expiry, sanctions, funds and both resource legs are revalidated in
    // one D1 transaction. All following writes are tied to this claim marker.
    sql`UPDATE trade_offers SET status = 'accepted', responded_at = ${now}, response_key = ${attempt}
      WHERE id = ${offer.id} AND to_nation_id = ${responderNationId} AND status = 'pending' AND expires_at > ${now}
        AND EXISTS (SELECT 1 FROM nations n WHERE n.id = ${seller.id} AND n.status NOT IN ('dissolved','banned','frozen'))
        AND EXISTS (SELECT 1 FROM nations n WHERE n.id = ${buyer.id} AND n.status NOT IN ('dissolved','banned','frozen'))
        AND (${giveResource} IS NULL OR EXISTS (SELECT 1 FROM nation_resources r WHERE r.nation_id = ${seller.id} AND r.resource_key = ${giveResource} AND r.stock >= ${giveQty}))
        AND (${wantResource} IS NULL OR EXISTS (SELECT 1 FROM nation_resources r WHERE r.nation_id = ${buyer.id} AND r.resource_key = ${wantResource} AND r.stock >= ${wantQty || 0}))
        AND (${money} = 0 OR (EXISTS (SELECT 1 FROM nations n WHERE n.id = ${payer} AND n.treasury >= ${money})
          AND EXISTS (SELECT 1 FROM nations n WHERE n.id = ${payee} AND n.treasury <= ${Number.MAX_SAFE_INTEGER} - ${money})))
        AND NOT EXISTS (SELECT 1 FROM nation_sanctions s WHERE s.status = 'active' AND s.ends_at > ${now} AND s.type IN (${blockedTypes})
          AND ((s.from_nation_id = ${seller.id} AND s.to_nation_id = ${buyer.id}) OR (s.from_nation_id = ${buyer.id} AND s.to_nation_id = ${seller.id})))
      RETURNING id`,
  ];
  const move = (fromId: number, toId: number, key: string, qty: number) => {
    statements.push(sql`UPDATE nation_resources SET stock = stock - ${qty}, updated_at = ${now}
      WHERE nation_id = ${fromId} AND resource_key = ${key} AND EXISTS (SELECT 1 FROM trade_offers WHERE id = ${offer.id} AND response_key = ${attempt})`);
    statements.push(sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at)
      SELECT ${toId}, ${key}, 0, ${qty}, ${now} FROM trade_offers WHERE id = ${offer.id} AND response_key = ${attempt}
      ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`);
  };
  if (giveResource) move(seller.id,buyer.id,giveResource,giveQty);
  if (wantResource) move(buyer.id,seller.id,wantResource,wantQty);
  if (money) {
    statements.push(
      sql`INSERT INTO transactions (uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,counterparty_nation_id,meta,created_at)
        SELECT ${uuid()},n.id,'purchase',${-money},n.treasury,n.treasury-${money},'coin',${debitKey},'trade_p2p_buy','معامله با کشور دیگر',${payee},json_object('offerId',${offer.id}),${now}
        FROM nations n WHERE n.id=${payer} AND EXISTS (SELECT 1 FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt})`,
      sql`INSERT INTO transactions (uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,counterparty_nation_id,meta,created_at)
        SELECT ${uuid()},n.id,'revenue',${money},n.treasury,n.treasury+${money},'coin',${creditKey},'trade_p2p_sell','معامله با کشور دیگر',${payer},json_object('offerId',${offer.id}),${now}
        FROM nations n WHERE n.id=${payee} AND EXISTS (SELECT 1 FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt})`,
      sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${debitKey}),updated_at=${now}
        WHERE id=${payer} AND EXISTS (SELECT 1 FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt})`,
      sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${creditKey}),updated_at=${now}
        WHERE id=${payee} AND EXISTS (SELECT 1 FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt})`,
      sql`UPDATE nation_economy SET total_spent=total_spent+${money},updated_at=${now} WHERE nation_id=${payer}
        AND EXISTS (SELECT 1 FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt})`,
      sql`UPDATE nation_economy SET total_income=total_income+${money},updated_at=${now} WHERE nation_id=${payee}
        AND EXISTS (SELECT 1 FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt})`,
    );
  }
  const logLeg = (fromId: number, toId: number, key: string, qty: number) => {
    const total = money || 0; const unit = money ? Math.round(money / qty) : 0;
    for (const [nationId, kind, partnerId] of [[fromId,'export',toId],[toId,'import',fromId]] as const) {
      statements.push(sql`INSERT INTO trade_log(nation_id,kind,resource_key,partner_key,quantity,unit_price,total,created_at)
        SELECT ${nationId},${kind},${key},${`nation:${partnerId}`},${qty},${unit},${total},${now}
        FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt}`);
    }
  };
  if (giveResource) logLeg(seller.id,buyer.id,giveResource,giveQty);
  if (wantResource) logLeg(buyer.id,seller.id,wantResource,wantQty);
  statements.push(
    sql`INSERT INTO trade_routes(from_nation_id,to_nation_id,opened_at,status)
      SELECT ${Math.min(seller.id,buyer.id)},${Math.max(seller.id,buyer.id)},${now},'active' FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt}
      ON CONFLICT(from_nation_id,to_nation_id) DO UPDATE SET status='active'`,
    sql`INSERT INTO audit_logs(action,target_type,target_id,after_json,created_at)
      SELECT 'trade.offer_accepted','nation',${responderNationId},json_object('offerId',id),${now} FROM trade_offers WHERE id=${offer.id} AND response_key=${attempt}`,
  );
  const result = await db.batch(statements);
  if (!result[0]?.results?.length) {
    const current = await db.first<{ status: string }>(sql`SELECT status FROM trade_offers WHERE id = ${offer.id}`);
    if (current?.status === 'accepted') return { accepted: true as const, replay: true };
    throw ApiError.conflict('پیشنهاد، تحریم، موجودی یا خزانه تغییر کرده یا پیشنهاد منقضی شده است.');
  }
  return { accepted: true as const, replay: false };
}

export const giveWantSummary = (o: any): string => {
  const give = (o.give_kind ?? 'resource') === 'coin'
    ? usd(Number(o.give_qty))
    : `${Number(o.give_qty).toLocaleString('en-US')} ${resourceEmoji(String(o.give_resource))} ${resourceName(String(o.give_resource))}`;
  const want = o.want_kind === 'coin'
    ? usd(Number(o.want_amount))
    : `${Number(o.want_qty).toLocaleString('en-US')} ${resourceEmoji(String(o.want_resource))} ${resourceName(String(o.want_resource))}`;
  return `${give} ← ${want}`;
};
const usd = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

export async function cancelTradeOffer(db: Db, nationId: number, offerId: number) {
  const res = await db.run(
    sql`UPDATE trade_offers SET status = 'cancelled', responded_at = ${nowSeconds()} WHERE id = ${offerId} AND from_nation_id = ${nationId} AND status = 'pending'`,
  );
  if (Number(res.meta?.changes ?? 0) !== 1) throw ApiError.conflict('این پیشنهاد قابل لغو نیست.');
  return { ok: true };
}

/** افزودن قرارداد بلندمدت (تولیدکننده روزانه ← خریدار) */
export async function createTradeDeal(
  db: Db,
  sellerNationId: number,
  input: { targetNationId: number; resourceKey: string; qtyPerDay: number; unitPrice: number; days: number },
) {
  if (input.targetNationId === sellerNationId) throw ApiError.validation('قرارداد با خودتان مجاز نیست.');
  if (!TRADEABLE_RESOURCES.some((r) => r.key === input.resourceKey)) throw ApiError.validation('کالای نامعتبر.');
  const qtyPerDay = Math.floor(Number(input.qtyPerDay) || 0);
  const unitPrice = Math.max(0, Math.floor(Number(input.unitPrice) || 0));
  const days = Math.max(1, Math.min(30, Math.floor(Number(input.days) || 7)));
  if (!Number.isSafeInteger(qtyPerDay) || qtyPerDay <= 0 || !Number.isSafeInteger(unitPrice)
    || !Number.isSafeInteger(qtyPerDay * unitPrice)) throw ApiError.validation('مقدار یا قیمت روزانه معتبر نیست.');
  const blocked = await activeSanctionBetween(db, sellerNationId, input.targetNationId, needForResource(input.resourceKey));
  if (blocked) throw ApiError.forbidden('به‌خاطر تحریم فعال، قرارداد این کالا ممکن نیست.');
  await loadNation(db, input.targetNationId);
  const now = nowSeconds();
  const row = await db.first<{ id: number }>(
    sql`INSERT INTO nation_trade_deals (from_nation_id, to_nation_id, resource_key, qty_per_day, unit_price, days, next_run_at, status, created_at)
         VALUES (${sellerNationId}, ${input.targetNationId}, ${input.resourceKey}, ${qtyPerDay}, ${unitPrice}, ${days}, ${now + 86400}, 'negotiating', ${now})
         RETURNING id`,
  );
  await ensureTradeRoute(db, sellerNationId, input.targetNationId, now);
  await audit(db, { actor: null, action: 'trade.deal_create', targetType: 'nation', targetId: sellerNationId, after: { dealId: row!.id } });
  return { id: Number(row!.id) };
}

export async function listTradeDeals(db: Db, nationId: number) {
  const rows = await db.all<any>(
    sql`SELECT d.*, f.name AS seller_name, f.flag AS seller_flag, t.name AS buyer_name, t.flag AS buyer_flag
          FROM nation_trade_deals d
          JOIN nations f ON f.id = d.from_nation_id
          JOIN nations t ON t.id = d.to_nation_id
         WHERE (d.from_nation_id = ${nationId} OR d.to_nation_id = ${nationId})
         ORDER BY d.created_at DESC LIMIT 20`,
  );
  return rows.map((d) => ({ ...d, resourceName: resourceName(d.resource_key), resourceEmoji: resourceEmoji(d.resource_key) }));
}

/** پاسخ به قرارداد پیشنهادی (از طرف خریدار) */
export async function respondTradeDeal(db: Db, responderNationId: number, input: { dealId: number; accept: boolean }) {
  const deal = await db.first<any>(sql`SELECT * FROM nation_trade_deals WHERE id = ${input.dealId}`);
  if (!deal) throw ApiError.notFound('قرارداد یافت نشد.');
  if (Number(deal.to_nation_id) !== responderNationId) throw ApiError.forbidden('فقط کشور طرف خرید می‌تواند پاسخ دهد.');
  if (deal.status !== 'negotiating') throw ApiError.conflict('این قرارداد قبلاً پاسخ داده شده است.');
  const now = nowSeconds();
  if (!input.accept) {
    const rejected=await db.first(sql`UPDATE nation_trade_deals SET status='cancelled' WHERE id=${deal.id} AND to_nation_id=${responderNationId} AND status='negotiating' RETURNING id`);
    if (!rejected) throw ApiError.conflict('این قرارداد قبلاً پاسخ داده شده است.');
    return { accepted: false as const };
  }
  const seller=Number(deal.from_nation_id), buyer=Number(deal.to_nation_id), resource=String(deal.resource_key);
  const blockedTypes=['full','trade',...(isOil(resource)?['oil']:[]),...(Number(deal.unit_price)>0?['financial']:[])];
  const accepted=await db.first(sql`UPDATE nation_trade_deals SET status='active',next_run_at=${now+86400}
    WHERE id=${deal.id} AND to_nation_id=${responderNationId} AND status='negotiating'
      AND NOT EXISTS (SELECT 1 FROM nation_sanctions s WHERE s.status='active' AND s.ends_at>${now} AND s.type IN (${blockedTypes})
        AND ((s.from_nation_id=${seller} AND s.to_nation_id=${buyer}) OR (s.from_nation_id=${buyer} AND s.to_nation_id=${seller}))) RETURNING id`);
  if (!accepted) throw ApiError.conflict('قرارداد یا تحریم آن تغییر کرده است.');
  await audit(db, { actor: null, action: 'trade.deal_accepted', targetType: 'nation', targetId: responderNationId, after: { dealId: deal.id } });
  return { accepted: true as const };
}

export async function cancelTradeDeal(db: Db, nationId: number, dealId: number) {
  const res = await db.run(
    sql`UPDATE nation_trade_deals SET status = 'cancelled' WHERE id = ${dealId} AND (from_nation_id = ${nationId} OR to_nation_id = ${nationId}) AND status = 'active'`,
  );
  if (Number(res.meta?.changes ?? 0) !== 1) throw ApiError.conflict('این قرارداد قابل لغو نیست.');
  return { ok: true };
}

/** Settle each recurring trade in one transaction; overlapping cron runs cannot double-pay. */
export async function settleTradeDeals(db: Db, now = nowSeconds(), limit = 25) {
  const due = await db.all<any>(sql`SELECT * FROM nation_trade_deals WHERE status = 'active' AND next_run_at <= ${now} ORDER BY next_run_at,id LIMIT ${limit}`);
  let settled = 0; const errors: string[] = [];
  for (const deal of due) {
    const seller = Number(deal.from_nation_id), buyer = Number(deal.to_nation_id), resource = String(deal.resource_key);
    const qty = Number(deal.qty_per_day), unit = Number(deal.unit_price), total = qty * unit;
    const runs = Number(deal.runs_done), previousDue = Number(deal.next_run_at), attempt = uuid();
    const debitKey = `p2p-deal:${deal.id}:${runs+1}:debit`, creditKey = `p2p-deal:${deal.id}:${runs+1}:credit`;
    try {
      if (!Number.isSafeInteger(qty) || qty <= 0 || !Number.isSafeInteger(total) || total < 0 || !TRADEABLE_RESOURCES.some((r)=>r.key===resource)) throw new Error('قرارداد نامعتبر است.');
      const blockedTypes = ['full','trade', ...(isOil(resource) ? ['oil'] : []), ...(total ? ['financial'] : [])];
      const stmts: ReturnType<typeof sql>[] = [
        sql`UPDATE nation_trade_deals SET runs_done = runs_done + 1, total_settled = total_settled + ${total}, fail_streak = 0,
            next_run_at = ${now + 86400}, status = CASE WHEN runs_done + 1 >= days THEN 'completed' ELSE 'active' END, settlement_key = ${attempt}
          WHERE id = ${deal.id} AND status = 'active' AND runs_done = ${runs} AND next_run_at = ${previousDue} AND next_run_at <= ${now}
            AND total_settled <= ${Number.MAX_SAFE_INTEGER} - ${total}
            AND EXISTS (SELECT 1 FROM nations n JOIN nation_resources r ON r.nation_id=n.id AND r.resource_key=${resource}
              WHERE n.id=${seller} AND n.status NOT IN ('dissolved','banned','frozen') AND r.stock >= ${qty} AND n.treasury <= ${Number.MAX_SAFE_INTEGER} - ${total})
            AND EXISTS (SELECT 1 FROM nations n WHERE n.id=${buyer} AND n.status NOT IN ('dissolved','banned','frozen') AND n.treasury >= ${total})
            AND NOT EXISTS (SELECT 1 FROM nation_sanctions s WHERE s.status='active' AND s.ends_at>${now} AND s.type IN (${blockedTypes})
              AND ((s.from_nation_id=${seller} AND s.to_nation_id=${buyer}) OR (s.from_nation_id=${buyer} AND s.to_nation_id=${seller}))) RETURNING id`,
        sql`UPDATE nation_resources SET stock=stock-${qty},updated_at=${now} WHERE nation_id=${seller} AND resource_key=${resource}
          AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
        sql`INSERT INTO nation_resources(nation_id,resource_key,reserves,stock,updated_at)
          SELECT ${buyer},${resource},0,${qty},${now} FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt}
          ON CONFLICT(nation_id,resource_key) DO UPDATE SET stock=stock+excluded.stock,updated_at=excluded.updated_at`,
      ];
      if (total > 0) stmts.push(
        sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,counterparty_nation_id,meta,created_at)
          SELECT ${uuid()},n.id,'purchase',${-total},n.treasury,n.treasury-${total},'coin',${debitKey},'trade_contract','تسویهٔ قرارداد تجاری',${seller},json_object('dealId',${deal.id},'run',${runs+1}),${now}
          FROM nations n WHERE n.id=${buyer} AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
        sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reason,counterparty_nation_id,meta,created_at)
          SELECT ${uuid()},n.id,'revenue',${total},n.treasury,n.treasury+${total},'coin',${creditKey},'trade_contract','تسویهٔ قرارداد تجاری',${buyer},json_object('dealId',${deal.id},'run',${runs+1}),${now}
          FROM nations n WHERE n.id=${seller} AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
        sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${debitKey}),updated_at=${now}
          WHERE id=${buyer} AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
        sql`UPDATE nations SET treasury=(SELECT balance_after FROM transactions WHERE idempotency_key=${creditKey}),updated_at=${now}
          WHERE id=${seller} AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
        sql`UPDATE nation_economy SET total_spent=total_spent+${total},updated_at=${now} WHERE nation_id=${buyer}
          AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
        sql`UPDATE nation_economy SET total_income=total_income+${total},updated_at=${now} WHERE nation_id=${seller}
          AND EXISTS (SELECT 1 FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt})`,
      );
      for (const [n,partner] of [[seller,buyer],[buyer,seller]] as const) stmts.push(sql`INSERT INTO trade_log(nation_id,kind,resource_key,partner_key,quantity,unit_price,total,created_at)
        SELECT ${n},'contract_settle',${resource},${`nation:${partner}`},${qty},${unit},${total},${now} FROM nation_trade_deals WHERE id=${deal.id} AND settlement_key=${attempt}`);
      const result=await db.batch(stmts);
      if (result[0]?.results?.length) settled++;
      else {
        // Only the runner that still sees this exact due version can record a
        // failed day. A competing successful settlement must not count as one.
        await db.run(sql`UPDATE nation_trade_deals SET fail_streak=fail_streak+1,
          status=CASE WHEN fail_streak+1>=3 THEN 'failed' ELSE 'active' END,next_run_at=${now+86400}
          WHERE id=${deal.id} AND status='active' AND runs_done=${runs} AND next_run_at=${previousDue} AND next_run_at<=${now}`);
      }
    } catch (err) {
      // A database/ledger failure rolls the batch back. Leave it due for retry,
      // rather than misclassifying infrastructure faults as three failed days.
      errors.push(`${deal.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (errors.length) throw new Error(`تسویهٔ قرارداد ناتمام: ${errors.slice(0,3).join('; ')}`);
  return settled;
}

export async function listTradeRoutes(db: Db, nationId: number) {
  return db.all<any>(
    sql`SELECT r.*, fa.name AS a_name, fa.flag AS a_flag, fb.name AS b_name, fb.flag AS b_flag
          FROM trade_routes r
          JOIN nations fa ON fa.id = r.from_nation_id
          JOIN nations fb ON fb.id = r.to_nation_id
         WHERE (r.from_nation_id = ${nationId} OR r.to_nation_id = ${nationId}) AND r.status = 'active'
         ORDER BY r.opened_at DESC LIMIT 25`,
  );
}

export async function closeTradeRoute(db: Db, nationId: number, routeId: number) {
  const res = await db.run(
    sql`UPDATE trade_routes SET status = 'inactive' WHERE id = ${routeId} AND (from_nation_id = ${nationId} OR to_nation_id = ${nationId})`,
  );
  if (Number(res.meta?.changes ?? 0) !== 1) throw ApiError.conflict('مسیر تجاری یافت نشد.');
  return { ok: true };
}

export async function tradeHistory(db: Db, nationId: number, limit = 30) {
  return db.all<any>(
    sql`SELECT * FROM trade_log WHERE nation_id = ${nationId} ORDER BY id DESC LIMIT ${limit}`,
  ).catch(() => []);
}

/** پیشنهادها/قراردادهای منقضی‌شده */
export async function expireTradeOffers(db: Db, now = nowSeconds()) {
  const res = await db.run(sql`UPDATE trade_offers SET status = 'expired' WHERE id IN
    (SELECT id FROM trade_offers WHERE status = 'pending' AND expires_at <= ${now} ORDER BY expires_at,id LIMIT 200)`);
  return Number(res.meta?.changes ?? 0);
}
