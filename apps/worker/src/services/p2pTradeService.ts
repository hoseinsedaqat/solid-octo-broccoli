import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds } from '../core/format';
import { RESOURCES, REFINED_PRODUCTS } from '@ww/shared';
import { audit } from './auditService';
import { creditTreasury, spendTreasury } from './coinSpend';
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

async function moveResource(db: Db, fromId: number, toId: number, resourceKey: string, qty: number, now: number) {
  const upd = await db.run(
    sql`UPDATE nation_resources SET stock = stock - ${qty}, updated_at = ${now}
         WHERE nation_id = ${fromId} AND resource_key = ${resourceKey} AND stock >= ${qty}`,
  );
  if (Number(upd.meta?.changes ?? 0) !== 1) throw ApiError.validation('موجودی منابع کشور فروشنده کافی نیست.');
  await db.run(
    sql`INSERT INTO nation_resources (nation_id, resource_key, reserves, stock, updated_at) VALUES (${toId}, ${resourceKey}, ${qty}, ${qty}, ${now})
        ON CONFLICT (nation_id, resource_key) DO UPDATE SET stock = stock + excluded.stock, updated_at = excluded.updated_at`,
  );
}

async function tradeLog(db: Db, nationId: number, kind: 'import' | 'export' | 'contract_create' | 'contract_settle' | 'contract_cancel', resourceKey: string, partnerId: number | null, qty: number, price: number, total: number, now: number) {
  // تجارت نباید به‌خاطر لاگ خراب شود
  await db.run(
    sql`INSERT INTO trade_log (nation_id, kind, resource_key, partner_key, quantity, unit_price, total, created_at)
         VALUES (${nationId}, ${kind}, ${resourceKey}, ${partnerId ? `nation:${partnerId}` : 'peer'}, ${qty}, ${Math.round(price)}, ${Math.round(total)}, ${now})`,
  ).catch(() => undefined);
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
  if (offer.to_nation_id !== responderNationId) throw ApiError.forbidden('فقط کشور دریافت‌کننده می‌تواند پاسخ دهد.');
  if (offer.status !== 'pending') throw ApiError.conflict('این پیشنهاد قبلاً پاسخ داده شده است.');
  const now = nowSeconds();
  if (!input.accept) {
    await db.run(sql`UPDATE trade_offers SET status = 'rejected', responded_at = ${now} WHERE id = ${offer.id}`);
    return { accepted: false as const };
  }
  const seller = await loadNation(db, Number(offer.from_nation_id));
  const buyer = await loadNation(db, Number(offer.to_nation_id));

  // تحریم را دوباره بررسی کن (ممکن است بعداً اعمال شده باشد)
  const blocked = await activeSanctionBetween(db, seller.id, buyer.id, needForResource(String(offer.give_resource)));
  if (blocked) throw ApiError.forbidden('به‌خاطر تحریم فعال، این معامله انجام نمی‌شود.');

  const giveKind = (offer.give_kind ?? 'resource') as 'coin' | 'resource';
  const giveQty = Number(offer.give_qty);

  // تحریم مسیر پولی
  if (giveKind === 'coin' || offer.want_kind === 'coin') {
    const blockedMoney = await activeSanctionBetween(db, seller.id, buyer.id, 'financial');
    if (blockedMoney) throw ApiError.forbidden('به‌خاطر تحریم مالی/اقتصادی فعال، این معامله انجام نمی‌شود.');
  }

  if (giveKind === 'resource') {
    const have = await stockOf(db, seller.id, String(offer.give_resource));
    if (have < giveQty) throw ApiError.validation('موجودی فروشنده دیگر کافی نیست؛ پیشنهاد رد شد.');
    await moveResource(db, seller.id, buyer.id, String(offer.give_resource), giveQty, now);
  } else {
    if (seller.treasury < giveQty) throw ApiError.validation('خزانه فروشنده دیگر کافی نیست؛ پیشنهاد رد شد.');
    await spendTreasury(db, seller as any, {
      amount: giveQty,
      referenceType: 'trade_p2p_buy',
      reason: `دریافت پیشنهاد خرید کالا از ${buyer.name}`,
      meta: { offerId: offer.id },
      idempotencyPrefix: `p2p_give_${offer.id}`,
      now,
    });
    await creditTreasury(db, buyer as any, {
      amount: giveQty,
      referenceType: 'trade_p2p_sell',
      reason: `فروش کالا به ${seller.name}`,
      meta: { offerId: offer.id },
      idempotencyPrefix: `p2p_give_c_${offer.id}`,
      now,
    });
  }

  if (offer.want_kind === 'coin') {
    if (giveKind !== 'resource') throw ApiError.validation('ترکیب معامله نامعتبر است.');
    const amount = Number(offer.want_amount);
    await spendTreasury(db, buyer as any, {
      amount,
      referenceType: 'trade_p2p_buy',
      reason: `خرید ${resourceName(String(offer.give_resource))} از ${seller.name}`,
      meta: { offerId: offer.id },
      idempotencyPrefix: `p2p_${offer.id}`,
      now,
    });
    await creditTreasury(db, seller as any, {
      amount,
      referenceType: 'trade_p2p_sell',
      reason: `فروش ${resourceName(String(offer.give_resource))} به ${buyer.name}`,
      meta: { offerId: offer.id },
      idempotencyPrefix: `p2p_c_${offer.id}`,
      now,
    });
    await tradeLog(db, seller.id, 'export', String(offer.give_resource), buyer.id, giveQty, amount / giveQty, amount, now);
    await tradeLog(db, buyer.id, 'import', String(offer.give_resource), seller.id, giveQty, amount / giveQty, amount, now);
  } else {
    const wantResource = String(offer.want_resource);
    const wantQty = Number(offer.want_qty);
    const blocked2 = await activeSanctionBetween(db, buyer.id, seller.id, needForResource(wantResource));
    if (blocked2) throw ApiError.forbidden('کالای درخواستی شما نیز تحریم است؛ معامله انجام نمی‌شود.');
    const haveWant = await stockOf(db, buyer.id, wantResource);
    if (haveWant < wantQty) throw ApiError.validation('موجودی کالای درخواستی شما کافی نیست؛ معامله انجام نمی‌شود.');
    await moveResource(db, buyer.id, seller.id, wantResource, wantQty, now);
    const loggedResource = giveKind === 'resource' ? String(offer.give_resource) : wantResource;
    const loggedQty = giveKind === 'resource' ? giveQty : wantQty;
    await tradeLog(db, seller.id, 'export', loggedResource, buyer.id, loggedQty, 0, 0, now);
    await tradeLog(db, seller.id, 'import', wantResource, buyer.id, wantQty, 0, 0, now);
    await tradeLog(db, buyer.id, 'export', wantResource, seller.id, wantQty, 0, 0, now);
    await tradeLog(db, buyer.id, 'import', loggedResource, seller.id, loggedQty, 0, 0, now);
  }

  await db.run(sql`UPDATE trade_offers SET status = 'accepted', responded_at = ${now} WHERE id = ${offer.id}`);
  await ensureTradeRoute(db, seller.id, buyer.id, now);
  await audit(db, { actor: null, action: 'trade.offer_accepted', targetType: 'nation', targetId: responderNationId, after: { offerId: offer.id } });
  return { accepted: true as const };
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
  if (qtyPerDay <= 0) throw ApiError.validation('مقدار روزانه معتبر نیست.');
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
    await db.run(sql`UPDATE nation_trade_deals SET status = 'cancelled' WHERE id = ${deal.id}`);
    return { accepted: false as const };
  }
  const blocked = await activeSanctionBetween(db, Number(deal.from_nation_id), Number(deal.to_nation_id), needForResource(String(deal.resource_key)));
  if (blocked) return { accepted: false as const, blocked: true as const };
  await db.run(sql`UPDATE nation_trade_deals SET status = 'active', next_run_at = ${now + 86400} WHERE id = ${deal.id}`);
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

/** تسویهٔ روزانهٔ قراردادها (کرون): تولیدکننده کالا تحویل می‌دهد و پول می‌گیرد */
export async function settleTradeDeals(db: Db, now = nowSeconds(), limit = 25) {
  const due = await db.all<any>(
    sql`SELECT d.* FROM nation_trade_deals d WHERE d.status = 'active' AND d.next_run_at <= ${now} ORDER BY d.id LIMIT ${limit}`,
  );
  let settled = 0;
  for (const deal of due) {
    const sellerId = Number(deal.from_nation_id);
    const buyerId = Number(deal.to_nation_id);
    const resource = String(deal.resource_key);
    const qty = Number(deal.qty_per_day);
    const unit = Number(deal.unit_price);
    const total = qty * unit;
    try {
      const blocked = await activeSanctionBetween(db, sellerId, buyerId, needForResource(resource));
      if (blocked) throw new Error('تحریم فعال');
      const seller = await loadNation(db, sellerId);
      const buyer = await loadNation(db, buyerId);
      const have = await stockOf(db, sellerId, resource);
      if (have < qty) throw new Error('موجودی کافی نیست');
      if (buyer.treasury < total) throw new Error('خزانهٔ خریدار کافی نیست');
      await moveResource(db, sellerId, buyerId, resource, qty, now);
      if (total > 0) {
        await spendTreasury(db, buyer as any, { amount: total, referenceType: 'trade_contract', reason: `تسویهٔ قرارداد تجاری`, idempotencyPrefix: `deal_${deal.id}_${deal.runs_done + 1}`, now });
        await creditTreasury(db, seller as any, { amount: total, referenceType: 'trade_contract', reason: `تسویهٔ قرارداد تجاری`, idempotencyPrefix: `deal_${deal.id}_${deal.runs_done + 1}`, now });
      }
      const runs = Number(deal.runs_done) + 1;
      const done = runs >= Number(deal.days);
      await db.run(
        sql`UPDATE nation_trade_deals SET runs_done = ${runs}, total_settled = total_settled + ${total}, fail_streak = 0,
              next_run_at = ${now + 86400}, status = ${done ? 'completed' : 'active'} WHERE id = ${deal.id}`,
      );
      await tradeLog(db, sellerId, 'contract_settle', resource, buyerId, qty, unit, total, now);
      await tradeLog(db, buyerId, 'contract_settle', resource, sellerId, qty, unit, total, now);
      settled += 1;
    } catch (err) {
      const streak = Number(deal.fail_streak) + 1;
      const failed = streak >= 3;
      await db.run(
        sql`UPDATE nation_trade_deals SET fail_streak = ${streak}, status = ${failed ? 'failed' : 'active'}, next_run_at = ${now + 86400} WHERE id = ${deal.id}`,
      );
    }
  }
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
  const res = await db.run(sql`UPDATE trade_offers SET status = 'expired' WHERE status = 'pending' AND expires_at <= ${now}`);
  return Number(res.meta?.changes ?? 0);
}
