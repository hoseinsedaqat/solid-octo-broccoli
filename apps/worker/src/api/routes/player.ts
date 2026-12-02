import { Hono } from 'hono';
import { z } from 'zod';
import { formatZodError, nationUpdateSchema } from '@ww/shared';
import { ApiError } from '../../core/errors';
import { sql } from '../../core/sql';
import { nowSeconds, toIso } from '../../core/format';
import { requireNation, requireUser, actorOf, settingsFor, parseJson } from '../middleware';
import { buildDefenseView, buildNationView, updateNationProfile, type NationRow } from '../../services/nationService';
import { inventoryView } from '../../services/shopService';
import { listTransactions, treasuryHistory } from '../../services/financeService';
import { listNotifications, markRead, unreadCount } from '../../services/notificationService';
import { DEFENSE_ARRANGEMENT_KEYS, DEFENSE_ARRANGEMENT } from '@ww/shared';
import { claimDailyPrize, prizeState, publicPrizes } from '../../services/dailyPrizeService';
import { bankState, claimIncome, listLoans, repayLoan, takeLoan } from '../../services/bankService';
import { buildState, buildSpeed, construct } from '../../services/buildService';
import { reconstructionState, startRepair } from '../../services/reconstructionService';
import { RECONSTRUCTION_CATEGORIES } from '@ww/shared';
import { industryState, startProduction, claimProduction, upgradeFactory } from '../../services/industryService';
import { arsenalState, deployUnits, recallUnits } from '../../services/arsenalService';
import { armyState, repairEquipment, supply } from '../../services/armyService';
import { securityState, hirePolice, upgradeBorder, upgradeInfra, toggleProtectedAsset } from '../../services/securityService';
import { populationState, upgradePopulation } from '../../services/populationService';
import { resourceState, extract as extractResource, sellResource, importResource, startRefinery, createContract, cancelContract, listContracts, tradeHistory, budgetAllocate, budgetWithdraw } from '../../services/resourceService';
import type { HonoEnv } from '../../types';

export const playerRoutes = new Hono<HonoEnv>();

playerRoutes.use(requireUser);
playerRoutes.use(requireNation);

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success) {
    const e = formatZodError(res.error);
    throw ApiError.validation(e.message, e.fields);
  }
  return res.data;
}

playerRoutes.get('/nation', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  const view = await buildNationView(db, c.get('nation'), settings, { includeStarter: true, env: c.env });
  const unread = await unreadCount(db, c.get('user').nationIds);
  return c.json({ ...view, unreadNotifications: unread });
});

playerRoutes.patch('/nation', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  const body = parse(nationUpdateSchema, await parseJson(c));
  const nation = c.get('nation');
  const changed = await updateNationProfile(db, nation, body, settings, actorOf(c.get('user')));
  const fresh = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${nation.id}`);
  const view = fresh ? await buildNationView(db, fresh, settings, { env: c.env }) : null;
  return c.json({ changed, view });
});

playerRoutes.get('/economy', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  const view = await buildNationView(db, c.get('nation'), settings, { env: c.env });
  const days = Math.min(180, Math.max(7, Number(c.req.query('days') ?? 30)));
  const history = await treasuryHistory(db, c.get('nation').id, days);
  return c.json({ economy: view.economy, history });
});

playerRoutes.get('/transactions', async (c) => {
  const db = c.get('db');
  const limit = Math.min(50, Math.max(5, Number(c.req.query('limit') ?? 20)));
  const offset = Math.max(0, Number(c.req.query('offset') ?? 0));
  const res = await listTransactions(db, c.get('nation').id, { limit, offset, type: c.req.query('type') ?? null });
  return c.json(res);
});

playerRoutes.get('/inventory', async (c) => inventoryHandler(c));
playerRoutes.get('/military', async (c) => inventoryHandler(c));
async function inventoryHandler(c: any) {
  const db = c.get('db');
  const settings = await settingsFor(c);
  const groups = await inventoryView(db, c.get('nation').id, settings);
  const search = (c.req.query('q') ?? '').trim().toLowerCase();
  const category = c.req.query('category') ?? null;
  let out = groups;
  if (category && category !== 'all') out = out.filter((g) => g.categoryKey === category);
  if (search) {
    out = out
      .map((g) => ({ ...g, items: g.items.filter((i) => i.nameFa.toLowerCase().includes(search) || String(i.code).toLowerCase().includes(search)) }))
      .filter((g) => g.items.length > 0);
  }
  // وضعیت سه نوع حمله — برای نمایش قفل‌ها در مینی‌اپ (همان کلیدهای «🎛️ کنترل وضعیت جنگ‌ها»)
  const f = settings.features;
  return c.json({
    groups: out,
    totalCategories: groups.length,
    attackStatus: {
      land: f.groundAttackEnabled !== false,
      air: f.airAttackEnabled !== false,
      naval: f.navalAttackEnabled !== false,
    },
  });
}

playerRoutes.get('/currency', async (c) => {
  const db = c.get('db');
  const { listCurrencyRates, getHoldings } = await import('../../services/currencyService');
  const rates = await listCurrencyRates(db);
  const holdings = await getHoldings(db, c.get('nation').id);
  return c.json({
    treasury: c.get('nation').treasury,
    rates: rates.map((r) => ({ ...r, owned: holdings.get(r.currency_key) ?? 0 })),
  });
});

playerRoutes.post('/currency/buy', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ currencyKey: z.string().min(1).max(10), quantity: z.coerce.number().positive() }), await parseJson(c));
  const { buyCurrency } = await import('../../services/currencyService');
  const res = await buyCurrency(db, c.get('nation'), body.currencyKey, body.quantity, actorOf(c.get('user')));
  return c.json(res);
});

playerRoutes.post('/currency/sell', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ currencyKey: z.string().min(1).max(10), quantity: z.coerce.number().positive() }), await parseJson(c));
  const { sellCurrency } = await import('../../services/currencyService');
  const res = await sellCurrency(db, c.get('nation'), body.currencyKey, body.quantity, actorOf(c.get('user')));
  return c.json(res);
});

playerRoutes.get('/defense', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  return c.json(await buildDefenseView(db, c.get('nation'), settings));
});

/** آرایش دفاعی کشور: NULL => everybody defends; array => committed subset */
playerRoutes.get('/defense-plan', async (c) => {
  const db = c.get('db');
  const ns = await db.first<{ defense_plan: string | null }>(
    sql`SELECT defense_plan FROM nation_settings WHERE nation_id = ${c.get('nation').id}`,
  );
  let plan: string[] | null = null;
  try {
    const parsed = ns?.defense_plan ? (JSON.parse(ns.defense_plan) as unknown) : null;
    plan = Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : null;
  } catch {
    plan = null;
  }
  return c.json({ plan, tiles: DEFENSE_ARRANGEMENT });
});

playerRoutes.put('/defense-plan', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ categories: z.array(z.string()).max(DEFENSE_ARRANGEMENT.length).nullable() }), await parseJson(c));
  let value: string | null = null;
  if (body.categories !== null) {
    const unique = [...new Set(body.categories)];
    const invalid = unique.filter((k) => !DEFENSE_ARRANGEMENT_KEYS.includes(k));
    if (invalid.length) throw ApiError.validation(`دسته نامعتبر: ${invalid.join('، ')}`);
    value = JSON.stringify(unique);
  }
  await db.run(
    sql`INSERT INTO nation_settings (nation_id, defense_plan, updated_at) VALUES (${c.get('nation').id}, ${value}, ${nowSeconds()})
        ON CONFLICT (nation_id) DO UPDATE SET defense_plan = excluded.defense_plan, updated_at = excluded.updated_at`,
  );
  return c.json({ plan: value === null ? null : JSON.parse(value) });
});

/** جایزه شانسی روزانه — state (shown list + today's status) */
playerRoutes.get('/daily-prize', async (c) => {
  const db = c.get('db');
  const state = await prizeState(db, c.get('nation').id);
  return c.json({ ...state, prizes: publicPrizes() });
});

/** دریافت جایزه شانسی — idempotent per UTC day, atomic with the grant */
playerRoutes.post('/daily-prize/claim', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  const result = await claimDailyPrize(db, c.get('nation'), settings, { botToken: c.env.BOT_TOKEN });
  return c.json(result);
});

/* ---------------------------- بانک مرکزی ---------------------------- */

/** موجودی خزانه + درآمد آماده دریافت + وضعیت وام فعال */
playerRoutes.get('/bank', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  return c.json(await bankState(db, c.get('nation'), settings));
});

/** «دریافت درآمد» — همهٔ دوره‌های تکمیل‌شدهٔ پرداخت‌نشده را یک‌جا واریز می‌کند */
playerRoutes.post('/bank/income-claim', async (c) => {
  const db = c.get('db');
  const settings = await settingsFor(c);
  const result = await claimIncome(db, c.get('nation'), settings);
  return c.json(result);
});

/** دریافت وام بانکی: ۵٬۰۰۰ / ۱۰٬۰۰۰ / ۲۰٬۰۰۰ — سود ۱۰٪ — بازپرداخت طی ۷ روز — فقط یک وام فعال */
playerRoutes.post('/bank/loan', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ principal: z.number().int().positive() }), await parseJson(c));
  const nation = c.get('nation');
  const result = await takeLoan(db, nation, body.principal, nowSeconds(), { env: c.env });
  return c.json(result);
});

/** بازپرداخت (تسویه) وام فعال — زودتر از موعد هم مجاز است؛ «amount» اختیاری = پرداخت جزئی */
playerRoutes.post('/bank/loan/repay', async (c) => {
  const db = c.get('db');
  const body = await c.req.json().catch(() => ({}));
  const { amount } = parse(z.object({ amount: z.number().int().positive().optional() }), body);
  const result = await repayLoan(db, c.get('nation'), nowSeconds(), amount);
  return c.json(result);
});

playerRoutes.get('/bank/loans', async (c) => {
  const db = c.get('db');
  return c.json(await listLoans(db, c.get('nation').id));
});

/* --------------------------- 🛢️ منابع طبیعی کشور --------------------------- */

playerRoutes.get('/resources', async (c) => {
  const db = c.get('db');
  return c.json(await resourceState(db, c.get('nation')));
});

/** استخراج از میدان — هزینهٔ ثابت هر عملیات؛ مقدار در هر عملیات ≤ ظرفیت میدان */
playerRoutes.post('/resources/:key/extract', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ amount: z.coerce.number().int().positive(), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/) }), await parseJson(c));
  const result = await extractResource(db, c.get('nation'), c.req.param('key'), body.amount, nowSeconds(), body.requestId);
  return c.json(result);
});

/** فروش در بازار منابع (یا صادرات، در صورت دادن partnerKey) */
playerRoutes.post('/resources/:key/sell', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ amount: z.coerce.number().positive(), partnerKey: z.string().optional(), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/) }), await parseJson(c));
  const result = await sellResource(db, c.get('nation'), c.req.param('key'), body.amount, body.partnerKey ?? null, nowSeconds(), body.requestId);
  return c.json(result);
});

playerRoutes.post('/trade/import', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ resourceKey: z.string().min(1), quantity: z.coerce.number().positive(), partnerKey: z.string().min(1), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/).optional() }), await parseJson(c));
  const result = await importResource(db, c.get('nation'), body.resourceKey, body.quantity, body.partnerKey, nowSeconds(), body.requestId);
  return c.json(result);
});

playerRoutes.post('/trade/export', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ resourceKey: z.string().min(1), quantity: z.coerce.number().positive(), partnerKey: z.string().min(1), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/).optional() }), await parseJson(c));
  const result = await sellResource(db, c.get('nation'), body.resourceKey, body.quantity, body.partnerKey, nowSeconds(), body.requestId);
  return c.json(result);
});

playerRoutes.get('/trade/history', async (c) => {
  const db = c.get('db');
  return c.json(await tradeHistory(db, c.get('nation').id, Number(c.req.query('limit') ?? 20)));
});

playerRoutes.post('/refinery/start', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ recipeKey: z.string().min(1), quantity: z.coerce.number().int().min(2).optional(), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/) }), await parseJson(c));
  const result = await startRefinery(db, c.get('nation'), body.recipeKey, nowSeconds(), body.quantity, body.requestId);
  return c.json(result);
});

playerRoutes.get('/contracts', async (c) => {
  const db = c.get('db');
  return c.json(await listContracts(db, c.get('nation')));
});

playerRoutes.post('/contracts', async (c) => {
  const db = c.get('db');
  const body = parse(
    z.object({
      side: z.enum(['export', 'import']),
      contractType: z.string().min(1),
      resourceKey: z.string().min(1),
      partnerKey: z.string().min(1),
      quantity: z.coerce.number().positive(),
      requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/).optional(),
    }),
    await parseJson(c),
  );
  const result = await createContract(db, c.get('nation'), body);
  return c.json(result);
});

playerRoutes.post('/contracts/:id/cancel', async (c) => {
  const db = c.get('db');
  const id = Number(c.req.param('id'));
  const result = await cancelContract(db, c.get('nation'), id);
  return c.json(result);
});

playerRoutes.post('/budget/allocate', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ potKey: z.string().min(1), amount: z.coerce.number().positive() }), await parseJson(c));
  const result = await budgetAllocate(db, c.get('nation'), body.potKey, body.amount);
  return c.json(result);
});

playerRoutes.post('/budget/withdraw', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ potKey: z.string().min(1), amount: z.coerce.number().positive() }), await parseJson(c));
  const result = await budgetWithdraw(db, c.get('nation'), body.potKey, body.amount);
  return c.json(result);
});

/* --------------------------- وزارت ساخت‌وساز --------------------------- */

playerRoutes.get('/buildings', async (c) => {
  const db = c.get('db');
  return c.json(await buildState(db, c.get('nation'), nowSeconds(), c.env));
});

/** ساخت یک سازه — هزینه از خزانه و جایزهٔ آن در همان تراکنش */
playerRoutes.post('/buildings', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ buildingKey: z.string().min(1) }), await parseJson(c));
  const result = await construct(db, c.get('nation'), body.buildingKey, nowSeconds(), buildSpeed(c.env), c.env);
  return c.json(result);
});

/* --------------------------- 🏗️ بازسازی کشور --------------------------- */

/** وضعیت بازسازی — فقط برای کشور خودِ بازیکن (requireNation) و فقط بخش‌های آسیب‌دیدهٔ واقعی */
playerRoutes.get('/reconstruction', async (c) => {
  const db = c.get('db');
  return c.json(await reconstructionState(db, c.get('nation'), nowSeconds(), c.env));
});

/** شروع بازسازی یک بخش آسیب‌دیده — هزینه و زمان متناسب با شدت خسارت؛ تا تکمیل، درآمد ملی افت دارد */
playerRoutes.post('/reconstruction/repair', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ category: z.enum(RECONSTRUCTION_CATEGORIES) }), await parseJson(c));
  const result = await startRepair(db, c.get('nation'), body.category, nowSeconds(), c.env);
  return c.json(result);
});

/* --------------------------- 🏭 صنایع و تولید --------------------------- */

playerRoutes.get('/industries', async (c) => {
  return c.json(await industryState(c.get('db'), c.get('nation')));
});

playerRoutes.post('/industries/start', async (c) => {
  const body = parse(z.object({ templateId: z.coerce.number().int().positive(), quantity: z.coerce.number().int().min(1).max(10000), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/).optional() }), await parseJson(c));
  return c.json(await startProduction(c.get('db'), c.get('nation'), body));
});

playerRoutes.post('/industries/claim', async (c) => {
  const body = parse(z.object({ orderId: z.string().min(1) }), await parseJson(c));
  return c.json(await claimProduction(c.get('db'), c.get('nation'), body.orderId));
});

playerRoutes.post('/industries/upgrade-factory', async (c) => {
  const body = parse(z.object({ templateId: z.coerce.number().int().positive(), requestId: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/).optional() }), await parseJson(c));
  return c.json(await upgradeFactory(c.get('db'), c.get('nation'), body.templateId, nowSeconds(), body.requestId));
});

/* --------------------------- 📦 انبار تجهیزات --------------------------- */

playerRoutes.get('/arsenal', async (c) => {
  return c.json(await arsenalState(c.get('db'), c.get('nation')));
});

playerRoutes.post('/arsenal/deploy', async (c) => {
  const body = parse(z.object({ templateId: z.coerce.number().int().positive(), quantity: z.coerce.number().int().min(1).max(1_000_000) }), await parseJson(c));
  return c.json(await deployUnits(c.get('db'), c.get('nation'), body.templateId, body.quantity));
});

playerRoutes.post('/arsenal/recall', async (c) => {
  const body = parse(z.object({ templateId: z.coerce.number().int().positive(), quantity: z.coerce.number().int().min(1).max(1_000_000) }), await parseJson(c));
  return c.json(await recallUnits(c.get('db'), c.get('nation'), body.templateId, body.quantity));
});

/* --------------------------- 🪖 مدیریت ارتش --------------------------- */

playerRoutes.get('/army', async (c) => {
  return c.json(await armyState(c.get('db'), c.get('nation')));
});

playerRoutes.post('/army/repair', async (c) => {
  return c.json(await repairEquipment(c.get('db'), c.get('nation')));
});

playerRoutes.post('/army/supply', async (c) => {
  const body = parse(z.object({ kind: z.enum(['fuel', 'ammo']) }), await parseJson(c));
  return c.json(await supply(c.get('db'), c.get('nation'), body.kind));
});

/* --------------------------- 🛡️ امنیت کشور --------------------------- */

playerRoutes.get('/security', async (c) => {
  return c.json(await securityState(c.get('db'), c.get('nation')));
});

playerRoutes.post('/security/police', async (c) => {
  const body = parse(z.object({ quantity: z.coerce.number().int().min(1).max(500) }), await parseJson(c));
  return c.json(await hirePolice(c.get('db'), c.get('nation'), body.quantity));
});

playerRoutes.post('/security/border', async (c) => {
  return c.json(await upgradeBorder(c.get('db'), c.get('nation')));
});

playerRoutes.post('/security/infra', async (c) => {
  return c.json(await upgradeInfra(c.get('db'), c.get('nation')));
});

playerRoutes.post('/security/protect', async (c) => {
  const body = parse(
    z.object({
      assetType: z.enum(['factory', 'mine', 'building']),
      assetRef: z.string().min(1).max(64),
      assetName: z.string().min(1).max(120),
    }),
    await parseJson(c),
  );
  return c.json(await toggleProtectedAsset(c.get('db'), c.get('nation'), body));
});

/* --------------------------- 👥 مدیریت جمعیت --------------------------- */

playerRoutes.get('/population', async (c) => {
  return c.json(await populationState(c.get('db'), c.get('nation')));
});

playerRoutes.post('/population/upgrade', async (c) => {
  const body = parse(z.object({ kind: z.enum(['hospital', 'school', 'housing']) }), await parseJson(c));
  return c.json(await upgradePopulation(c.get('db'), c.get('nation'), body.kind));
});

playerRoutes.get('/notifications', async (c) => {
  const db = c.get('db');
  const rows = await listNotifications(db, c.get('nation').id, Number(c.req.query('limit') ?? 30));
  return c.json({
    rows: rows.map((r) => ({
      id: Number(r.id),
      kind: String(r.kind),
      title: String(r.title),
      body: String(r.body),
      isRead: Number(r.is_read) === 1,
      createdAt: toIso(Number(r.created_at)),
    })),
  });
});

playerRoutes.post('/notifications/read', async (c) => {
  const db = c.get('db');
  const body = await c.req.json().catch(() => ({}));
  const id = Number((body as { id?: number }).id ?? 0) || undefined;
  await markRead(db, c.get('user').nationIds, id);
  return c.json({ ok: true });
});

playerRoutes.post('/settings/notifications', async (c) => {
  const db = c.get('db');
  const body = parse(z.object({ enabled: z.coerce.boolean() }), await parseJson(c));
  await db.run(
    sql`UPDATE nation_settings SET notify_enabled = ${body.enabled ? 1 : 0}, updated_at = ${nowSeconds()} WHERE nation_id = ${c.get('nation').id}`,
  );
  return c.json({ enabled: body.enabled });
});

/** بستن همهٔ نشست‌های Mini App — همان کاری که دکمهٔ «🔒 بستن نشست‌های Mini App» در ربات انجام می‌دهد */
playerRoutes.post('/sessions/revoke-all', async (c) => {
  const db = c.get('db');
  const user = c.get('user');
  const at = nowSeconds();
  await db.run(sql`UPDATE sessions SET revoked_at = ${at} WHERE user_id = ${user.userId} AND revoked_at IS NULL`);
  return c.json({ ok: true });
});

/** one nation of the player becomes the active one for the whole session UI */
playerRoutes.post('/settings/active-nation', async (c) => {
  const user = c.get('user');
  const body = parse(z.object({ nationId: z.coerce.number().int().positive() }), await parseJson(c));
  const { setActiveNation } = await import('../../services/authService');
  return c.json(await setActiveNation(c.get('db'), user.userId, user.sessionId, body.nationId, user.nationIds));
});

export function mountPlayer(app: Hono<HonoEnv>) {
  app.route('/api/player', playerRoutes);
}
