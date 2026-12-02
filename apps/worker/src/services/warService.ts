import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, toIso, humanDuration } from '../core/format';
import { seedFromString, uuid, warTxKey } from '../core/ids';
import type { Db } from '../core/db';
import { loadSettings, type SettingsBundle } from '../core/settings';
import { computeNation, loadInventory, loadCategoryWeights, warLabel, type NationRow } from '../db/queries';
import { computePower } from '../game-engine/scoring';
import { previewBattle, simulateBattle, type Combatant } from '../game-engine/battle';
import { normalizeAttackType, attackCategoryAllowed } from './attackTypeService';
import { assertWarAttackOpen, warAttackFlagFor } from './warControlService';
import { DEFENSE_ARRANGEMENT_KEYS, DEFENSE_FORTIFICATION_TOKEN, GAME_SETTING_KEYS } from '@ww/shared';
import { notify } from './notificationService';
import { publishToChannel } from './channelService';
import { escapeHtml } from '../bot/telegram';
import { exerciseDefenseBonus } from './exerciseService';
import { canLandAttack } from './militaryBaseService';
import type { Env } from '../types';

const ACTIVE = ['proposed', 'accepted', 'active', 'peace_requested'];

export interface WarRow {
  id: number;
  attacker_nation_id: number;
  defender_nation_id: number;
  status: string;
  initiated_by: string;
  attacker_power: number;
  defender_power: number;
  attacker_win_chance: number;
  rounds_played: number;
  max_rounds: number;
  entry_cost: number;
  indemnity_offered: number;
  indemnity_paid: number;
  winner_nation_id: number | null;
  outcome_summary: string | null;
  seed: number;
  proposed_at: number;
  accepted_at: number | null;
  started_at: number | null;
  next_round_at: number | null;
  ends_at: number | null;
  ended_at: number | null;
  peace_requested_at: number | null;
  attacker_name: string;
  attacker_flag: string;
  defender_name: string;
  defender_flag: string;
  attack_plan: string | null;
  attack_plan_remaining: string | null;
  attack_type: string | null;
  land_route_base_id: string | null;
  finalize_pending: number;
}

async function loadWar(db: Db, warId: number): Promise<WarRow> {
  const row = await db.first<WarRow>(
    sql`SELECT w.*, a.name AS attacker_name, a.flag AS attacker_flag, d.name AS defender_name, d.flag AS defender_flag
          FROM wars w
          JOIN nations a ON a.id = w.attacker_nation_id
          JOIN nations d ON d.id = w.defender_nation_id
         WHERE w.id = ${warId}`,
  );
  if (!row) throw ApiError.notFound('جنگ یافت نشد.');
  return row;
}


export interface AttackPlanEntry {
  templateId: number;
  quantity: number;
}

export interface ResolvedAttackPlanEntry {
  templateId: number;
  quantity: number;
  categoryKey: string;
  nameFa: string;
  emoji: string;
}

/** merge duplicate templateIds, floor quantities, reject invalid input */
export function normalizeAttackPlan(raw: unknown): AttackPlanEntry[] | null {
  if (raw === null || raw === undefined) return null;
  const list = Array.isArray(raw) ? raw : [];
  const merged = new Map<number, number>();
  for (const item of list) {
    const templateId = Number((item as AttackPlanEntry)?.templateId);
    const quantity = Number((item as AttackPlanEntry)?.quantity);
    if (!Number.isFinite(templateId) || !Number.isFinite(quantity)) throw ApiError.validation('آرایش حمله نامعتبر است.');
    if (templateId <= 0 || quantity <= 0) throw ApiError.validation('آرایش حمله نامعتبر است.');
    const id = Math.floor(templateId);
    const qty = Math.floor(quantity);
    if (id < 1 || qty < 1) throw ApiError.validation('آرایش حمله نامعتبر است.');
    merged.set(id, (merged.get(id) ?? 0) + qty);
  }
  const entries = [...merged.entries()].map(([templateId, quantity]) => ({ templateId, quantity }));
  if (entries.length === 0) return null;
  if (entries.length > 40 || entries.reduce((n, e) => n + e.quantity, 0) > 100000) {
    throw ApiError.validation('آرایش حمله بیش از حد بزرگ است.');
  }
  return entries;
}

/** Units locked by exercises or blockades cannot be used for attack losses. */
async function reservedByTemplate(db: Db, nationId: number, at: number): Promise<Map<number, number>> {
  const rows = await db.all<{ template_id: number; quantity: number }>(sql`SELECT template_id, SUM(quantity) AS quantity FROM (
    SELECT template_id, quantity FROM military_exercises WHERE nation_id = ${nationId} AND ends_at > ${at}
    UNION ALL SELECT template_id, quantity FROM active_blockade_reservations WHERE nation_id = ${nationId}) GROUP BY template_id`);
  return new Map(rows.map((r) => [Number(r.template_id), Number(r.quantity)]));
}

/** Deployed equipment and commitments to *other* wars also cannot attack. */
async function attackReservations(db: Db, nationId: number, at: number, ownWarId = 0): Promise<Map<number, number>> {
  const locked = await reservedByTemplate(db, nationId, at);
  const rows = await db.all<{template_id:number;quantity:number}>(sql`SELECT template_id, SUM(quantity) AS quantity FROM (
    SELECT template_id, quantity FROM nation_deployed WHERE nation_id=${nationId}
    UNION ALL SELECT template_id, quantity FROM active_war_commitment_rows WHERE nation_id=${nationId} AND war_id<>${ownWarId}
  ) GROUP BY template_id`);
  for (const row of rows) locked.set(Number(row.template_id), (locked.get(Number(row.template_id)) ?? 0) + Number(row.quantity));
  return locked;
}

/** Validate against free inventory, including commitments to already active wars. */
export async function validateAttackPlan(db: Db, nationId: number, plan: AttackPlanEntry[]) {
  const inventory = await loadInventory(db, nationId);
  const byId = new Map(inventory.map((i) => [i.templateId, i]));
  const lockedById = await attackReservations(db, nationId, nowSeconds());
  for (const e of plan) {
    const have = byId.get(e.templateId);
    if (!have || have.quantity - (lockedById.get(e.templateId) ?? 0) < e.quantity) {
      throw ApiError.validation('تعداد انتخاب‌شده از موجودی آزاد کشور شما بیشتر است.', { templateId: e.templateId });
    }
  }
  return byId;
}

async function committedCombatantOf(
  db: Db,
  nation: NationRow,
  settings: SettingsBundle,
  plan: AttackPlanEntry[],
  ownWarId = 0,
  at = nowSeconds(),
): Promise<Combatant & { categories: Record<string, number> }> {
  const inventory = await loadInventory(db, nation.id);
  const reserved = await attackReservations(db, nation.id, at, ownWarId);
  const byId = new Map(inventory.map((i) => [i.templateId, i]));
  const committed = plan
    .map((e) => {
      const inv = byId.get(e.templateId);
      if (!inv) return null;
      return {
        templateId: e.templateId,
        categoryKey: inv.categoryKey,
        quantity: Math.min(e.quantity, Math.max(0, inv.quantity - (reserved.get(e.templateId) ?? 0))),
        attackPoints: inv.attackPoints,
        defensePoints: inv.defensePoints,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null && r.quantity > 0);
  if (committed.length === 0) {
    return { nationId: nation.id, attackPower: 0, defensePower: 0, troopsCount: 0, equipmentCount: 0, treasury: nation.treasury, allianceSupport: 0, fortificationLevel: 0, morale: 1, categories: {} };
  }
  const weights = await loadCategoryWeights(db);
  const power = computePower(committed, weights, { manpowerFactor: settings.battle.manpowerFactor, fortificationLevel: 0 });
  const categories: Record<string, number> = {};
  for (const r of committed) categories[r.categoryKey] = (categories[r.categoryKey] ?? 0) + r.quantity;
  return {
    nationId: nation.id, attackPower: power.attackPower, defensePower: power.defensePower,
    troopsCount: power.troopsCount, equipmentCount: power.equipmentCount, treasury: nation.treasury,
    allianceSupport: 0, fortificationLevel: 0, morale: 1, categories,
  };
}

/** Read a persisted plan without applying the smaller input-size limits: old
 * whole-army wars may have more than 40 templates or 100,000 personnel. */
function parseAttackPlan(raw: string | null | undefined): AttackPlanEntry[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const quantities = new Map<number, number>();
    for (const entry of parsed) {
      const id = Number(entry?.templateId), qty = Number(entry?.quantity);
      if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(qty) || qty <= 0) return null;
      quantities.set(id, (quantities.get(id) ?? 0) + qty);
    }
    return [...quantities].map(([templateId, quantity]) => ({templateId, quantity}));
  } catch { return null; }
}

/** resolve plan entries to names/emojis for display */
export async function resolveAttackPlan(db: Db, plan: AttackPlanEntry[]): Promise<ResolvedAttackPlanEntry[]> {
  const out: ResolvedAttackPlanEntry[] = [];
  for (const e of plan) {
    const t = await db.first<{ name_fa: string; emoji: string | null; categoryKey: string }>(
      sql`SELECT t.name_fa, c.emoji AS emoji, c.key AS categoryKey
            FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE t.id = ${e.templateId}`,
    );
    out.push({ templateId: e.templateId, quantity: e.quantity, categoryKey: t?.categoryKey ?? '', nameFa: t?.name_fa ?? `#${e.templateId}`, emoji: t?.emoji ?? '🎖️' });
  }
  return out;
}

interface UnitLoss { id: number; templateId: number; quantity: number }

/** Prepare committed-force losses without writing; the round claims them atomically. */
async function prepareCommittedLosses(db: Db, nationId: number, plan: AttackPlanEntry[], lossesByCategory: Record<string, number>, at: number, ownWarId: number): Promise<{remaining:AttackPlanEntry[];losses:UnitLoss[]}> {
  const inventory = await loadInventory(db, nationId);
  const reserved = await attackReservations(db, nationId, at, ownWarId);
  const byId = new Map(inventory.map((i) => [i.templateId, i]));
  const byCategory = new Map<string, AttackPlanEntry[]>();
  for (const entry of plan) {
    const inv=byId.get(entry.templateId); if (!inv) continue;
    const list=byCategory.get(inv.categoryKey) ?? []; list.push(entry); byCategory.set(inv.categoryKey,list);
  }
  const remaining:AttackPlanEntry[]=[], losses:UnitLoss[]=[];
  for (const [category,entries] of byCategory) {
    const available=entries.map((e)=>Math.min(e.quantity,Math.max(0,byId.get(e.templateId)!.quantity-(reserved.get(e.templateId) ?? 0))));
    const total=available.reduce((a,b)=>a+b,0), want=Math.min(total,Math.max(0,Math.floor(Number(lossesByCategory[category] ?? 0))));
    const raw=available.map((n)=>total>0?want*n/total:0), allocated=raw.map(Math.floor);
    const leftover=want-allocated.reduce((a,b)=>a+b,0);
    [...raw.keys()].map((i)=>[raw[i]!-allocated[i]!,i] as const).sort((a,b)=>b[0]-a[0]).slice(0,leftover)
      .forEach(([,i])=>{allocated[i]=allocated[i]!+1;});
    for (let i=0;i<entries.length;i++) {
      const entry=entries[i]!, inv=byId.get(entry.templateId)!, lost=Math.min(allocated[i] ?? 0,available[i]!);
      if (lost>0) losses.push({id:inv.id,templateId:inv.templateId,quantity:lost});
      const left=available[i]!-lost; if (left>0) remaining.push({templateId:entry.templateId,quantity:left});
    }
  }
  return {remaining,losses};
}

/** A snapshot is compared in the claiming SQL so a concurrent reservation,
 * inventory change or template edit cannot invalidate computed losses. */
export interface CombatInventorySnapshot { id:number; nation_id:number; template_id:number; quantity:number; active:number; category:string; attack:number|null; defense:number|null; weight:number; deployed:number; exercise:number; training:number; blockade:number; war:number }
export async function captureCombatInventory(db:Db, attackerId:number, defenderId:number, at:number):Promise<CombatInventorySnapshot[]> {
  return db.all<CombatInventorySnapshot>(sql`SELECT i.id,i.nation_id,i.template_id,i.quantity,t.is_active AS active,c.key AS category,t.attack_points AS attack,t.defense_points AS defense,c.power_weight AS weight,
    COALESCE((SELECT quantity FROM nation_deployed WHERE nation_id=i.nation_id AND template_id=i.template_id),0) AS deployed,
    COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=i.nation_id AND e.template_id=i.template_id AND e.ends_at>${at}),0) AS exercise,
    COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=i.nation_id AND e.template_id=i.template_id AND e.starts_at<=${at} AND e.ends_at>${at}),0) AS training,
    COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=i.nation_id AND template_id=i.template_id),0) AS blockade,
    COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=i.nation_id AND template_id=i.template_id),0) AS war
    FROM nation_inventory i JOIN equipment_templates t ON t.id=i.template_id JOIN equipment_categories c ON c.id=t.category_id
    WHERE i.nation_id IN (${attackerId},${defenderId}) ORDER BY i.id`);
}

/** SQL predicate over a previously captured combat inventory (all values bound). */
export function combatSnapshotGuard(snapshot: CombatInventorySnapshot[], attackerId:number, defenderId:number, at:number) {
  return sql`(SELECT COUNT(*) FROM nation_inventory WHERE nation_id IN (${attackerId},${defenderId})) = ${snapshot.length}
    AND NOT EXISTS (SELECT 1 FROM json_each(${JSON.stringify(snapshot)}) s
      LEFT JOIN nation_inventory i ON i.id=json_extract(s.value,'$.id')
      LEFT JOIN equipment_templates t ON t.id=i.template_id LEFT JOIN equipment_categories c ON c.id=t.category_id
      WHERE i.id IS NULL OR i.nation_id IS NOT json_extract(s.value,'$.nation_id') OR i.template_id IS NOT json_extract(s.value,'$.template_id')
        OR i.quantity IS NOT json_extract(s.value,'$.quantity') OR t.is_active IS NOT json_extract(s.value,'$.active')
        OR c.key IS NOT json_extract(s.value,'$.category') OR t.attack_points IS NOT json_extract(s.value,'$.attack') OR t.defense_points IS NOT json_extract(s.value,'$.defense')
        OR c.power_weight IS NOT json_extract(s.value,'$.weight')
        OR COALESCE((SELECT quantity FROM nation_deployed WHERE nation_id=i.nation_id AND template_id=i.template_id),0) IS NOT json_extract(s.value,'$.deployed')
        OR COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=i.nation_id AND e.template_id=i.template_id AND e.ends_at>${at}),0) IS NOT json_extract(s.value,'$.exercise')
        OR COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=i.nation_id AND e.template_id=i.template_id AND e.starts_at<=${at} AND e.ends_at>${at}),0) IS NOT json_extract(s.value,'$.training')
        OR COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=i.nation_id AND template_id=i.template_id),0) IS NOT json_extract(s.value,'$.blockade')
        OR COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=i.nation_id AND template_id=i.template_id),0) IS NOT json_extract(s.value,'$.war'))`;
}

/** آرایش دفاعی: NULL => everyone defends (legacy); array => committed subset (may include the 'fortification' token) */
export async function loadDefensePlan(db: Db, nationId: number): Promise<string[] | null> {
  const ns = await db.first<{ defense_plan: string | null }>(
    sql`SELECT defense_plan FROM nation_settings WHERE nation_id = ${nationId}`,
  );
  const raw = ns?.defense_plan;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.filter((k): k is string => typeof k === 'string' && DEFENSE_ARRANGEMENT_KEYS.includes(k));
    return valid;
  } catch {
    return null;
  }
}

interface ExpandedDefenseUnit {
  templateId: number;
  categoryKey: string;
  quantity: number;
  attackPoints: number | null;
  defensePoints: number | null;
}

/** Defender may use deployed and training units, but not fleets at a blockade
 * or units committed to a different attacking war. */
async function defenseUnits(db: Db, nationId: number, plan: string[] | null): Promise<ExpandedDefenseUnit[]> {
  const inventory = await loadInventory(db, nationId);
  const reserved = await db.all<{template_id:number;quantity:number}>(sql`SELECT template_id,SUM(quantity) AS quantity FROM (
    SELECT template_id,quantity FROM active_blockade_reservations WHERE nation_id=${nationId}
    UNION ALL SELECT template_id,quantity FROM active_war_commitments WHERE nation_id=${nationId}
  ) GROUP BY template_id`);
  const locked = new Map(reserved.map((r) => [Number(r.template_id), Number(r.quantity)]));
  const allow = plan ? new Set(plan.filter((key) => key !== DEFENSE_FORTIFICATION_TOKEN)) : null;
  return inventory.filter((i) => !allow || allow.has(i.categoryKey))
    .map((i) => ({templateId:i.templateId, categoryKey:i.categoryKey, quantity:Math.max(0,i.quantity-(locked.get(i.templateId) ?? 0)), attackPoints:i.attackPoints, defensePoints:i.defensePoints}))
    .filter((i) => i.quantity > 0);
}

/** Defender power honours the chosen arrangement and only counts available units. */
export async function defenseCombatantOf(
  db: Db,
  nation: NationRow,
  settings: SettingsBundle,
  at = nowSeconds(),
): Promise<Combatant & { categories: Record<string, number> }> {
  const plan = await loadDefensePlan(db, nation.id);
  const allies = await db.all<{ military_power: number }>(sql`SELECT n.military_power
    FROM alliance_members am JOIN alliance_members am2 ON am2.alliance_id=am.alliance_id
    JOIN nations n ON n.id=am2.nation_id
    WHERE am.nation_id=${nation.id} AND n.id<>${nation.id} AND n.status='active' LIMIT 10`);
  const ns = await db.first<{fortification_level:number;defense_mode:string}>(sql`SELECT fortification_level,defense_mode FROM nation_settings WHERE nation_id=${nation.id}`);
  const fortificationLevel = !plan || plan.includes(DEFENSE_FORTIFICATION_TOKEN) ? ns?.fortification_level ?? 0 : 0;
  const morale = ns?.defense_mode === 'fortified' ? 1.1 : 1;
  const units = await defenseUnits(db, nation.id, plan);
  const categories: Record<string,number> = {};
  for (const unit of units) categories[unit.categoryKey] = (categories[unit.categoryKey] ?? 0) + unit.quantity;
  if (units.length === 0) return {nationId:nation.id,attackPower:0,defensePower:0,troopsCount:0,equipmentCount:0,treasury:nation.treasury,allianceSupport:0,fortificationLevel:0,morale,categories};
  const weights = await loadCategoryWeights(db);
  const power = computePower(units,weights,{manpowerFactor:settings.battle.manpowerFactor,fortificationLevel});
  power.defensePower += await exerciseDefenseBonus(db,nation.id,units,weights,settings.battle.manpowerFactor,fortificationLevel,at);
  const shared=allies.reduce((sum,a)=>sum+Number(a.military_power),0);
  const allianceSupport=settings.battle.allianceSupportRatio*(power.defensePower>0?Math.min(1,shared/power.defensePower):0);
  return {nationId:nation.id,attackPower:power.attackPower,defensePower:power.defensePower,troopsCount:power.troopsCount,
    equipmentCount:power.equipmentCount,treasury:nation.treasury,allianceSupport,fortificationLevel,morale,categories};
}

async function combatantOf(db: Db, nation: NationRow, settings: SettingsBundle, side: 'attacker' | 'defender'): Promise<Combatant & { categories: Record<string, number> }> {
  const computed = await computeNation(db, nation, settings);
  const inventory = await loadInventory(db, nation.id);
  const categories: Record<string, number> = {};
  for (const i of inventory) categories[i.categoryKey] = (categories[i.categoryKey] ?? 0) + i.quantity;

  let allianceSupport = 0;
  if (side === 'defender') {
    const allies = await db.all<{ military_power: number }>(
      sql`SELECT n.military_power
            FROM alliance_members am
            JOIN alliance_members am2 ON am2.alliance_id = am.alliance_id
            JOIN nations n ON n.id = am2.nation_id
           WHERE am.nation_id = ${nation.id} AND n.id <> ${nation.id} AND n.status = 'active'
           LIMIT 10`,
    );
    const shared = allies.reduce((s, a) => s + Number(a.military_power), 0);
    allianceSupport = settings.battle.allianceSupportRatio * (computed.power.defensePower > 0 ? Math.min(1, shared / computed.power.defensePower) : 0);
  }
  const ns = await db.first<{ fortification_level: number; defense_mode: string }>(
    sql`SELECT fortification_level, defense_mode FROM nation_settings WHERE nation_id = ${nation.id}`,
  );
  const trainingBonus = side === 'defender'
    ? await exerciseDefenseBonus(db, nation.id, inventory, await loadCategoryWeights(db), settings.battle.manpowerFactor, ns?.fortification_level ?? 0)
    : 0;
  return {
    nationId: nation.id,
    attackPower: computed.power.attackPower,
    defensePower: computed.power.defensePower + trainingBonus,
    troopsCount: computed.power.troopsCount,
    equipmentCount: computed.power.equipmentCount,
    treasury: nation.treasury,
    allianceSupport,
    fortificationLevel: ns?.fortification_level ?? 0,
    morale: side === 'attacker' ? 1 : ns?.defense_mode === 'fortified' ? 1.1 : 1,
    categories,
  };
}

/** public directory of countries (only non-sensitive, aggregate fields) */
export async function listNations(
  db: Db,
  opts: { search?: string | null; limit?: string | number | null; offset?: string | number | null; excludeNationId?: number | null } = {},
) {
  const limit = Math.min(50, Math.max(1, Number(opts.limit ?? 20) || 20));
  const offset = Math.max(0, Number(opts.offset ?? 0) || 0);
  const clauses: string[] = ["n.status <> 'dissolved'"];
  const bindings: unknown[] = [];
  if (opts.search) {
    clauses.push('(n.name LIKE ? OR n.leader_name LIKE ?)');
    bindings.push(`%${opts.search}%`, `%${opts.search}%`);
  }
  if (opts.excludeNationId) {
    clauses.push('n.id <> ?');
    bindings.push(opts.excludeNationId);
  }
  bindings.push(limit, offset);
  const rows = await db.all<Record<string, unknown>>({
    sql: `SELECT n.id, n.name, n.flag, n.leader_name, n.status, n.treasury, n.military_power, n.economic_score,
                 n.total_score, n.world_rank, n.allies_count, n.enemies_count, n.wins_count, n.equipment_count,
                 n.troops_count, n.created_at,
                 COALESCE(e.net_income, 0) AS net_income,
                 (SELECT COUNT(*) FROM wars w WHERE w.defender_nation_id = n.id AND w.status IN ('proposed','accepted','active','peace_requested')) AS incoming_wars,
                 rel.status AS relation_status
            FROM nations n
            LEFT JOIN nation_economy e ON e.nation_id = n.id
            LEFT JOIN diplomatic_relations rel ON rel.nation_id = ? AND rel.other_nation_id = n.id
           WHERE ${clauses.join(' AND ')}
           ORDER BY n.world_rank ASC, n.total_score DESC
           LIMIT ? OFFSET ?`,
    bindings: [opts.excludeNationId ?? 0, ...bindings],
  });
  return rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name),
    flag: String(r.flag),
    leaderName: String(r.leader_name),
    status: String(r.status),
    treasury: Number(r.treasury),
    militaryPower: Number(r.military_power),
    economicScore: Number(r.economic_score),
    worldRank: Number(r.world_rank),
    alliesCount: Number(r.allies_count),
    enemiesCount: Number(r.enemies_count),
    winsCount: Number(r.wins_count),
    equipmentCount: Number(r.equipment_count),
    troopsCount: Number(r.troops_count),
    incomePerCycle: Number(r.net_income),
    incomingWars: Number(r.incoming_wars),
    relationStatus: (r.relation_status as string) ?? 'neutral',
    createdAt: toIso(Number(r.created_at)),
  }));
}

/** attacker sends a war proposal; the defender must accept (unless auto-consent) */
export async function proposeWar(
  db: Db,
  attacker: NationRow,
  targetNationId: number,
  indemnityOffered: number,
  settings: SettingsBundle,
  actor: { userId: number; telegramId: number },
  botToken?: string,
  attackPlan?: unknown,
  attackTypeRaw?: string | null,
) {
  if (!settings.features.warEnabled) throw ApiError.disabled('جنگ');
  const attackType = normalizeAttackType(attackTypeRaw) ?? 'air';
  // «کنترل وضعیت جنگ‌ها»: جنگ تازه از نوع بسته‌شده رد می‌شود (جنگ‌های در جریان و تاریخچه دست نمی‌خورند)
  assertWarAttackOpen(await loadSettings(db, { force: true }), attackType);
  if (attackType === 'land' && !(await canLandAttack(db, attacker.id, targetNationId))) throw ApiError.forbidden('حمله زمینی فقط به هم‌مرز خود یا هم‌مرز میزبانِ پایگاه فعال ممکن است.');
  if (attacker.id === targetNationId) throw ApiError.forbidden('حمله به کشور خود امکان‌پذیر نیست.');
  if (attacker.status !== 'active') throw ApiError.forbidden('وضعیت کشور شما اجازه اعلام جنگ ندارد.');

  const target = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${targetNationId}`);
  if (!target || target.status === 'dissolved') throw ApiError.notFound('کشور هدف یافت نشد.');
  if (target.status !== 'active') throw ApiError.forbidden('این کشور در وضعیت فعال نیست و نمی‌تواند هدف قرار گیرد.');

  if (!settings.diplomacy.allowNeutralAttacks) {
    const rel = await db.first<{ status: string }>(
      sql`SELECT status FROM diplomatic_relations WHERE nation_id = ${attacker.id} AND other_nation_id = ${targetNationId}`,
    );
    const allowed = ['enemy', 'negotiating'];
    if (!rel || !allowed.includes(rel.status)) throw ApiError.forbidden('حمله فقط به کشورهایی که در وضعیت دشمنی یا مذاکره هستند مجاز است.');
  }
  const peace = await db.first<{ id: number }>(
    sql`SELECT id FROM diplomatic_relations WHERE nation_id = ${attacker.id} AND other_nation_id = ${targetNationId} AND status = 'peace_treaty'`,
  );
  if (peace) throw ApiError.forbidden('با این کشور پیمان صلح دارید؛ نقض پیمان توسط مدیر ممکن است.');

  const activeWars = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM wars WHERE (attacker_nation_id = ${attacker.id} OR defender_nation_id = ${attacker.id}) AND status IN ('proposed','accepted','active','peace_requested')`,
  );
  if (Number(activeWars?.c ?? 0) >= settings.battle.maxActiveWarsPerNation) {
    throw ApiError.conflict(`شما هم‌اکنون حداکثر مجاز (${settings.battle.maxActiveWarsPerNation}) جنگ فعال دارید.`);
  }
  const attackers = await db.first<{ c: number }>(
    sql`SELECT COUNT(*) AS c FROM wars WHERE defender_nation_id = ${targetNationId} AND status IN ('proposed','accepted','active')`,
  );
  if (Number(attackers?.c ?? 0) >= settings.battle.maxAttackersPerTarget) {
    throw ApiError.conflict('این کشور هم‌اکنون درگیر جنگ است (سقف مهاجمان per target تکمیل شده).');
  }
  const lastEnded = await db.first<{ ended_at: number }>(
    sql`SELECT ended_at FROM wars WHERE attacker_nation_id = ${attacker.id} AND status = 'ended' ORDER BY ended_at DESC LIMIT 1`,
  );
  if (lastEnded?.ended_at && settings.battle.warCooldownSeconds > 0) {
    const left = settings.battle.warCooldownSeconds - (nowSeconds() - lastEnded.ended_at);
    if (left > 0) throw ApiError.conflict(`برای حمله بعدی ${humanDuration(left)} باید صبر کنید.`);
  }

  const plan = normalizeAttackPlan(attackPlan);
  if (!plan && await db.first(sql`SELECT 1 FROM military_exercises WHERE nation_id = ${attacker.id} AND ends_at > ${nowSeconds()}
    UNION ALL SELECT 1 FROM active_blockade_reservations WHERE nation_id = ${attacker.id}
    UNION ALL SELECT 1 FROM active_war_commitments WHERE nation_id = ${attacker.id} AND quantity > 0
    UNION ALL SELECT 1 FROM nation_deployed WHERE nation_id = ${attacker.id} AND quantity > 0 LIMIT 1`)) {
    throw ApiError.conflict('با نیروهای رزروشده یا مستقر، حمله با کل ارتش ممکن نیست؛ نیروهای آزاد را انتخاب کنید.');
  }
  if (plan) {
    await validateAttackPlan(db, attacker.id, plan);
    const resolvedPlan = await resolveAttackPlan(db, plan);
    for (const r of resolvedPlan) {
      if (!attackCategoryAllowed(attackType, r.categoryKey)) {
        throw ApiError.validation('این تجهیزات برای نوع عملیات انتخاب‌شده مجاز نیستند. ابتدا دسته‌های مجاز را انتخاب کنید.');
      }
    }
  }
  const att = plan ? await committedCombatantOf(db, attacker, settings, plan) : await combatantOf(db, attacker, settings, 'attacker');
  const def = await defenseCombatantOf(db, target, settings);
  const preview = previewBattle(att, def, settings.battle);
  const indemnity = Math.max(0, Math.min(indemnityOffered || 0, attacker.treasury));
  const entryCost = preview.entryCost;
  // attacks are auto-accepted: the only way to fail here is insufficient funds/assets
  if (entryCost > 0 && attacker.treasury < entryCost) {
    throw ApiError.validation('موجودی ناکافی است.');
  }
  const at = nowSeconds();
  const seed = seedFromString(`war:${attacker.id}:${targetNationId}:${at}`);

  // The persisted control, countries, balance and committed inventory are
  // rechecked at insertion. All kickoff writes use this unique request key
  // and share one D1 transaction: a failing announcement/ledger write cannot
  // leave an orphaned active war or deduct a stale balance.
  const requestKey = uuid();
  const flagPath = `$.${warAttackFlagFor(attackType)}`;
  const storedPlan = plan ? JSON.stringify(plan) : null;
  const kickoff = [
    sql`INSERT INTO wars (attacker_nation_id, defender_nation_id, status, initiated_by, attacker_power, defender_power,
                          attacker_win_chance, max_rounds, entry_cost, indemnity_offered, seed, proposed_at, accepted_at, started_at, next_round_at, ends_at, attack_plan, attack_plan_remaining, attack_type, request_key, land_route_base_id)
         SELECT ${attacker.id}, ${targetNationId}, 'active', 'attacker', ${att.attackPower}, ${def.defensePower},
                ${preview.attackerWinChance}, ${settings.battle.maxRounds}, ${entryCost}, MIN(${indemnity}, a.treasury), ${seed}, ${at}, ${at}, ${at}, ${at}, ${at + settings.battle.minWarDurationSeconds * settings.battle.maxRounds},
                ${storedPlan}, ${storedPlan}, ${attackType}, ${requestKey},
                (SELECT base_id FROM land_attack_routes WHERE attacker_nation_id = ${attacker.id} AND target_nation_id = ${targetNationId} ORDER BY base_id IS NOT NULL, base_id LIMIT 1)
           FROM nations a JOIN nations d ON d.id = ${targetNationId}
          WHERE a.id = ${attacker.id} AND a.owner_user_id = ${actor.userId} AND a.status = 'active' AND d.status = 'active'
            AND (${attackType} <> 'land' OR EXISTS (SELECT 1 FROM land_attack_routes r WHERE r.attacker_nation_id = a.id AND r.target_nation_id = d.id))
            AND a.treasury >= ${entryCost} AND (${entryCost === 0 ? 1 : 0} = 1 OR a.treasury = ${attacker.treasury})
            AND COALESCE((SELECT CASE WHEN json_valid(value) THEN json_extract(value, ${flagPath}) ELSE NULL END
                            FROM game_settings WHERE key = ${GAME_SETTING_KEYS.features}), 1) <> 0
            AND COALESCE((SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.warEnabled') ELSE NULL END
                            FROM game_settings WHERE key = ${GAME_SETTING_KEYS.features}), 1) <> 0
            AND (SELECT COUNT(*) FROM wars WHERE (attacker_nation_id = a.id OR defender_nation_id = a.id)
                  AND status IN ('proposed','accepted','active','peace_requested')) < ${settings.battle.maxActiveWarsPerNation}
            AND (SELECT COUNT(*) FROM wars WHERE defender_nation_id = d.id
                  AND status IN ('proposed','accepted','active')) < ${settings.battle.maxAttackersPerTarget}
            AND NOT EXISTS (SELECT 1 FROM diplomatic_relations WHERE nation_id = a.id AND other_nation_id = d.id AND status = 'peace_treaty')
            AND (${settings.diplomacy.allowNeutralAttacks ? 1 : 0} = 1 OR EXISTS
                  (SELECT 1 FROM diplomatic_relations WHERE nation_id = a.id AND other_nation_id = d.id AND status IN ('enemy', 'negotiating')))
            AND (${settings.battle.warCooldownSeconds} <= 0 OR NOT EXISTS
                  (SELECT 1 FROM wars WHERE attacker_nation_id = a.id AND status = 'ended' AND ended_at > ${at - settings.battle.warCooldownSeconds}))
            AND (${storedPlan === null} = 0 OR (NOT EXISTS (SELECT 1 FROM military_exercises e WHERE e.nation_id = a.id AND e.ends_at > ${at})
              AND NOT EXISTS (SELECT 1 FROM active_blockade_reservations br WHERE br.nation_id = a.id)
              AND NOT EXISTS (SELECT 1 FROM active_war_commitments aw WHERE aw.nation_id = a.id AND aw.quantity > 0)
              AND NOT EXISTS (SELECT 1 FROM nation_deployed dep WHERE dep.nation_id = a.id AND dep.quantity > 0)))
            AND NOT EXISTS (
              SELECT 1 FROM json_each(${storedPlan ?? '[]'}) p
              LEFT JOIN nation_inventory i ON i.nation_id = a.id AND i.template_id = json_extract(p.value, '$.templateId')
              WHERE i.id IS NULL OR i.quantity - COALESCE((SELECT quantity FROM nation_deployed d WHERE d.nation_id=i.nation_id AND d.template_id=i.template_id),0) - COALESCE((SELECT SUM(x.quantity) FROM military_exercises x
                WHERE x.nation_id = a.id AND x.template_id = i.template_id AND x.ends_at > ${at}), 0)
                - COALESCE((SELECT quantity FROM active_blockade_reservations br WHERE br.nation_id = a.id AND br.template_id = i.template_id), 0)
                - COALESCE((SELECT quantity FROM active_war_commitments aw WHERE aw.nation_id = a.id AND aw.template_id = i.template_id), 0) < json_extract(p.value, '$.quantity')
            )
         RETURNING id, indemnity_offered`,
    sql`INSERT INTO diplomatic_requests (kind, status, from_nation_id, to_nation_id, message, expires_at, created_at, handled_at)
         SELECT 'war', 'accepted', w.attacker_nation_id, w.defender_nation_id,
                'حمله با پیشنهاد غرامت ' || w.indemnity_offered || '$',
                ${at + settings.diplomacy.requestExpirySeconds}, ${at}, ${at}
           FROM wars w WHERE w.request_key = ${requestKey} ON CONFLICT DO NOTHING`,
    sql`INSERT INTO diplomatic_relations (nation_id, other_nation_id, status, created_at, updated_at)
         SELECT w.attacker_nation_id, w.defender_nation_id, 'enemy', ${at}, ${at}
           FROM wars w WHERE w.request_key = ${requestKey}
         ON CONFLICT (nation_id, other_nation_id) DO UPDATE SET status = 'enemy', updated_at = ${at}`,
    sql`INSERT INTO diplomatic_relations (nation_id, other_nation_id, status, created_at, updated_at)
         SELECT w.defender_nation_id, w.attacker_nation_id, 'enemy', ${at}, ${at}
           FROM wars w WHERE w.request_key = ${requestKey}
         ON CONFLICT (nation_id, other_nation_id) DO UPDATE SET status = 'enemy', updated_at = ${at}`,
    sql`UPDATE nations SET status = 'at_war', updated_at = ${at}
         WHERE id IN (${attacker.id}, ${target.id}) AND EXISTS (SELECT 1 FROM wars WHERE request_key = ${requestKey})`,
  ];
  if (entryCost > 0) {
    kickoff.push(
      sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
                                    reference_type, reference_id, reason, created_at)
           SELECT ${uuid()}, n.id, 'war_cost', ${-entryCost}, n.treasury, n.treasury - ${entryCost}, 'coin',
                  'war:entry:' || w.id || ':attacker', 'war', w.id, 'هزینه ورود به جنگ', ${at}
             FROM nations n JOIN wars w ON w.request_key = ${requestKey}
            WHERE n.id = ${attacker.id}`,
      sql`UPDATE nations SET treasury = treasury - ${entryCost}, updated_at = ${at}
           WHERE id = ${attacker.id} AND EXISTS (SELECT 1 FROM wars WHERE request_key = ${requestKey})`,
    );
  }
  kickoff.push(
    sql`INSERT INTO announcements (kind, title, body, audience, nation_id, created_at)
         SELECT 'war', 'جنگ آغاز شد', ${`⚔️ ${attacker.flag} ${attacker.name} در برابر ${target.flag} ${target.name} — احتمال پیروزی مهاجم ${Math.round(preview.attackerWinChance * 100)}٪`},
                'global', w.attacker_nation_id, ${at} FROM wars w WHERE w.request_key = ${requestKey}`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
         SELECT ${actor.userId}, ${actor.telegramId}, 'war.propose', 'war', w.id,
                json_object('targetNationId', w.defender_nation_id, 'indemnity', w.indemnity_offered, 'autoAccepted', json('true')), ${at}
           FROM wars w WHERE w.request_key = ${requestKey}`,
  );
  const results = await db.batch(kickoff);
  const war = results[0]?.results?.[0] as { id: number; indemnity_offered: number } | undefined;
  const warId = Number(war?.id ?? 0);
  if (!warId) {
    const fresh = await loadSettings(db, { force: true });
    if (!fresh.features.warEnabled) throw ApiError.disabled('جنگ');
    assertWarAttackOpen(fresh, attackType);
    throw ApiError.conflict('موجودی، خزانه یا وضعیت کشور تغییر کرده است؛ دوباره تلاش کنید.');
  }

  // Notifications are best effort once the transaction has committed; a push
  // failure must not make the API imply the war or its fee was rolled back.
  try {
    await sendWarWarning(db, target, botToken, attacker, `${Math.round(preview.attackerWinChance * 100)}`, warId, plan);
    await sendDefenseMobilized(db, target, botToken, attacker.name, warId);
  } catch (err) {
    console.error('[war] اعلان جنگ ارسال نشد:', err instanceof Error ? err.message : err);
  }
  return { warId, preview: { ...preview, indemnity: Number(war!.indemnity_offered) }, status: 'active' };

}

export async function respondToWar(db: Db, warId: number, accept: boolean, nation: NationRow, settings: SettingsBundle, botToken?: string) {
  const war = await loadWar(db, warId);
  if (war.defender_nation_id !== nation.id) throw ApiError.forbidden('فقط کشور هدف می‌تواند به درخواست جنگ پاسخ دهد.');
  if (war.status !== 'proposed') throw ApiError.conflict(`این درخواست دیگر در وضعیت انتظار نیست (${warLabel(war.status)}).`);
  const at = nowSeconds();

  if (!accept) {
    const attempt = uuid();
    const result = await db.batch([
      sql`UPDATE wars SET status = 'cancelled', ended_at = ${at}, attack_plan_remaining = NULL, response_key = ${attempt}
        WHERE id = ${warId} AND status = 'proposed' AND defender_nation_id = ${nation.id}
          AND EXISTS (SELECT 1 FROM nations d WHERE d.id = ${nation.id} AND d.owner_user_id = ${nation.owner_user_id}) RETURNING id`,
      sql`UPDATE diplomatic_requests SET status = 'rejected', handled_at = ${at} WHERE kind = 'war' AND from_nation_id = ${war.attacker_nation_id} AND to_nation_id = ${war.defender_nation_id} AND status = 'pending'
        AND EXISTS (SELECT 1 FROM wars WHERE id = ${warId} AND response_key = ${attempt})`,
      sql`INSERT INTO announcements (kind, title, body, audience, nation_id, created_at)
        SELECT 'war', 'رد درخواست جنگ', ${`${nation.flag} ${nation.name} درخواست جنگ را رد کرد.`}, 'global', ${nation.id}, ${at}
        WHERE EXISTS (SELECT 1 FROM wars WHERE id = ${warId} AND response_key = ${attempt})`,
    ]);
    if (!result[0]?.results?.length) throw ApiError.conflict('این درخواست تغییر کرده است.');
    await notifyAttacker(db, war, '❌ درخواست جنگ شما رد شد.', `${nation.name} درخواست جنگ را رد کرد.`, botToken);
    return { status: 'cancelled' };
  }

  const attacker = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id = ${war.attacker_nation_id}`);
  if (!attacker) throw ApiError.notFound('کشور مهاجم یافت نشد.');
  const attackType = normalizeAttackType(war.attack_type) ?? 'air';
  if (attackType === 'land' && !(await canLandAttack(db, attacker.id, nation.id))) {
    throw ApiError.forbidden('حمله زمینی فقط به هم‌مرز خود یا هم‌مرز میزبانِ پایگاه فعال ممکن است.');
  }
  const plan = parseAttackPlan(war.attack_plan);
  if (plan) await validateAttackPlan(db, attacker.id, plan);
  else if (await db.first(sql`SELECT 1 FROM military_exercises WHERE nation_id = ${attacker.id} AND ends_at > ${at}
    UNION ALL SELECT 1 FROM active_blockade_reservations WHERE nation_id = ${attacker.id}
    UNION ALL SELECT 1 FROM active_war_commitments WHERE nation_id = ${attacker.id} AND quantity > 0
    UNION ALL SELECT 1 FROM nation_deployed WHERE nation_id = ${attacker.id} AND quantity > 0 LIMIT 1`)) {
    throw ApiError.conflict('نیروهای رزروشده برای این حمله در دسترس نیستند.');
  }
  const att = plan ? await committedCombatantOf(db, attacker, settings, plan) : await combatantOf(db, attacker, settings, 'attacker');
  const def = await defenseCombatantOf(db, nation, settings);
  const preview = previewBattle(att, def, settings.battle);
  const entryCost = war.entry_cost || preview.entryCost;
  const attempt = uuid();

  // Pending wars may originate from an older version of the game. Recheck the
  // route, force reservations, ownership and funds *inside* the same D1
  // transaction as the state transition and fee; cancellation of the host base
  // or a competing acceptance can no longer start an unauthorized war.
  const result = await db.batch([
    sql`UPDATE wars SET status = 'active', accepted_at = ${at}, started_at = ${at}, next_round_at = ${at},
      attacker_power = ${att.attackPower}, defender_power = ${def.defensePower},
      attacker_win_chance = ${preview.attackerWinChance}, entry_cost = ${entryCost}, response_key = ${attempt},
      land_route_base_id = CASE WHEN ${attackType} = 'land' THEN (SELECT base_id FROM land_attack_routes r
        WHERE r.attacker_nation_id = ${attacker.id} AND r.target_nation_id = ${nation.id}
        ORDER BY base_id IS NOT NULL, base_id LIMIT 1) ELSE land_route_base_id END
      WHERE id = ${warId} AND status = 'proposed' AND defender_nation_id = ${nation.id} AND attacker_nation_id = ${attacker.id}
        AND COALESCE(attack_plan, '') = ${war.attack_plan ?? ''}
        AND EXISTS (SELECT 1 FROM nations a JOIN nations d ON d.id = ${nation.id}
          WHERE a.id = ${attacker.id} AND a.owner_user_id = ${attacker.owner_user_id} AND d.owner_user_id = ${nation.owner_user_id}
            AND a.status IN ('active','at_war') AND d.status IN ('active','at_war')
            AND NOT EXISTS (SELECT 1 FROM wars other WHERE other.id <> ${warId} AND other.status IN ('accepted','active','peace_requested')
              AND (other.attacker_nation_id IN (a.id,d.id) OR other.defender_nation_id IN (a.id,d.id)))
            AND a.treasury >= ${entryCost}
            AND (${attackType} <> 'land' OR EXISTS (SELECT 1 FROM land_attack_routes r WHERE r.attacker_nation_id = a.id AND r.target_nation_id = d.id))
            AND (${plan === null} = 0 OR (NOT EXISTS (SELECT 1 FROM military_exercises e WHERE e.nation_id = a.id AND e.ends_at > ${at})
              AND NOT EXISTS (SELECT 1 FROM active_blockade_reservations br WHERE br.nation_id = a.id)
              AND NOT EXISTS (SELECT 1 FROM active_war_commitments aw WHERE aw.nation_id = a.id AND aw.quantity > 0)
              AND NOT EXISTS (SELECT 1 FROM nation_deployed dep WHERE dep.nation_id = a.id AND dep.quantity > 0)))
            AND NOT EXISTS (SELECT 1 FROM json_each(${JSON.stringify(plan ?? [])}) p
              LEFT JOIN nation_inventory i ON i.nation_id = a.id AND i.template_id = json_extract(p.value, '$.templateId')
              WHERE i.id IS NULL OR i.quantity
                - COALESCE((SELECT quantity FROM nation_deployed dep WHERE dep.nation_id=i.nation_id AND dep.template_id=i.template_id),0)
                - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id = a.id AND e.template_id = i.template_id AND e.ends_at > ${at}), 0)
                - COALESCE((SELECT quantity FROM active_blockade_reservations br WHERE br.nation_id = a.id AND br.template_id = i.template_id), 0)
                - COALESCE((SELECT quantity FROM active_war_commitments aw WHERE aw.nation_id = a.id AND aw.template_id = i.template_id), 0)
                < json_extract(p.value, '$.quantity')))
      RETURNING id`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key,
      reference_type, reference_id, reason, created_at)
      SELECT ${uuid()}, a.id, 'war_cost', ${-entryCost}, a.treasury, a.treasury - ${entryCost}, 'coin',
        ${warTxKey('entry', warId, 'attacker')}, 'war', ${warId}, 'هزینه ورود به جنگ', ${at}
      FROM nations a JOIN wars w ON w.attacker_nation_id = a.id WHERE w.id = ${warId} AND w.response_key = ${attempt} AND ${entryCost} > 0`,
    sql`UPDATE nations SET treasury = treasury - ${entryCost}, updated_at = ${at}
      WHERE id = ${attacker.id} AND EXISTS (SELECT 1 FROM wars WHERE id = ${warId} AND response_key = ${attempt})`,
    sql`UPDATE nations SET status = 'at_war', updated_at = ${at} WHERE id IN (${attacker.id}, ${nation.id})
      AND EXISTS (SELECT 1 FROM wars WHERE id = ${warId} AND response_key = ${attempt})`,
    sql`UPDATE diplomatic_requests SET status = 'accepted', handled_at = ${at} WHERE kind = 'war' AND from_nation_id = ${attacker.id} AND to_nation_id = ${nation.id} AND status = 'pending'
      AND EXISTS (SELECT 1 FROM wars WHERE id = ${warId} AND response_key = ${attempt})`,
    sql`INSERT INTO announcements (kind, title, body, audience, nation_id, created_at)
      SELECT 'war', 'جنگ آغاز شد', ${`⚔️ ${attacker.flag} ${attacker.name} در برابر ${nation.flag} ${nation.name} — احتمال پیروزی مهاجم ${Math.round(preview.attackerWinChance * 100)}٪`}, 'global', ${attacker.id}, ${at}
      WHERE EXISTS (SELECT 1 FROM wars WHERE id = ${warId} AND response_key = ${attempt})`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.conflict('مسیر زمینی، موجودی، مالک یا وضعیت درخواست تغییر کرده است.');

  await notify(db, {
    nationId: attacker.id,
    kind: 'war_started',
    title: '⚔️ جنگ آغاز شد',
    body: 'دفاع از کشور درخواست جنگ را پذیرفت. نوبت‌های نبرد توسط زمان‌بند اجرا می‌شود.',
    data: { warId },
  });
  await sendDefenseMobilized(db, nation, botToken, attacker.name, warId);
  return { status: 'active', preview };
}


/** telegram chat id of a nation's owner = their telegram id, never the internal users.id */
async function ownerTelegramId(db: Db, nationId: number): Promise<number | null> {
  const row = await db.first<{ telegram_user_id: number }>(
    sql`SELECT u.telegram_user_id FROM nations n JOIN users u ON u.id = n.owner_user_id WHERE n.id = ${nationId}`,
  );
  return row ? Number(row.telegram_user_id) : null;
}

/** self-defense tally for the warning text: fighters / missiles / air-defense */
async function defenseTally(db: Db, nationId: number): Promise<{ fighters: number; missiles: number; airDefense: number }> {
  const rows = await db.all<{ key: string; qty: number }>(
    sql`SELECT c.key AS key, COALESCE(SUM(i.quantity), 0) AS qty
          FROM nation_inventory i
          JOIN equipment_templates t ON t.id = i.template_id
          JOIN equipment_categories c ON c.id = t.category_id
         WHERE i.nation_id = ${nationId} AND c.key IN ('fighters', 'missiles', 'ground_air_defense', 'air_air_defense', 'naval_air_defense')
         GROUP BY c.key`,
  );
  const get = (k: string) => Number(rows.find((r) => r.key === k)?.qty ?? 0);
  return { fighters: get('fighters'), missiles: get('missiles'), airDefense: get('ground_air_defense') + get('air_air_defense') + get('naval_air_defense') };
}

/** the big red-alert message the defender sees when an attack is declared */
async function sendWarWarning(
  db: Db,
  defender: NationRow,
  botToken: string | undefined,
  attacker: NationRow,
  winChancePercent: string,
  warId: number,
  plan: AttackPlanEntry[] | null,
) {
  const tally = await defenseTally(db, defender.id);
  const resolved = plan ? await resolveAttackPlan(db, plan) : [];
  const commitLine = resolved.length ? `نیروهای اعزام‌شده مهاجم: ${resolved.map((r) => `${r.quantity}× ${r.nameFa}`).join('، ')}` : null;
  const body = [
    'هشدار وضعیت جنگی!',
    'کشور شما مورد حمله نظامی قرار گرفت!',
    '',
    `کشور مهاجم: ${attacker.name}`,
    `کشور مدافع: ${defender.name}`,
    '',
    'نیروهای دشمن در حال پیشروی هستند!',
    'نیروهای دفاعی شما به حالت آماده‌باش درآمده‌اند.',
    `جنگنده‌ها: ${tally.fighters}`,
    `موشک‌ها: ${tally.missiles}`,
    `پدافند: ${tally.airDefense}`,
    ...(commitLine ? ['', commitLine] : []),
    '',
    'سرنوشت این نبرد به آرایش دفاعی شما بستگی دارد.',
    'عملیات دفاع از کشور آغاز شد!',
  ].join('\n');
  const chatId = await ownerTelegramId(db, defender.id);
  await notify(db, {
    nationId: defender.id,
    kind: 'war_warning',
    title: '🚨 هشدار وضعیت جنگی!',
    body,
    data: { warId, attackerNationId: attacker.id },
    telegram: botToken && chatId ? { botToken, chatId, text: body } : null,
  });
}

/** the defence-phase alert sent when the defender accepts and the war goes active */
async function sendDefenseMobilized(db: Db, defender: NationRow, botToken: string | undefined, attackerName: string, warId: number) {
  const tally = await defenseTally(db, defender.id);
  const body = [
    '🛡️ عملیات دفاع از کشور آغاز شد!',
    '',
    `کشور مهاجم: ${attackerName}`,
    `کشور مدافع: ${defender.name}`,
    '',
    `جنگنده‌ها: ${tally.fighters}`,
    `موشک‌ها: ${tally.missiles}`,
    `پدافند: ${tally.airDefense}`,
  ].join('\n');
  const chatId = await ownerTelegramId(db, defender.id);
  await notify(db, {
    nationId: defender.id,
    kind: 'war_defense',
    title: '🛡️ سپر کشور فعال شد',
    body,
    data: { warId },
    telegram: botToken && chatId ? { botToken, chatId, text: body } : null,
  });
}

async function notifyAttacker(db: Db, war: WarRow, title: string, body: string, botToken?: string) {
  const chatId = await ownerTelegramId(db, war.attacker_nation_id);
  await notify(db, {
    nationId: war.attacker_nation_id,
    kind: 'war',
    title,
    body,
    data: { warId: war.id },
    telegram: botToken && chatId ? { botToken, chatId, text: `${title}\n${body}` } : null,
  });
}

/** Compute one round, then atomically record the report, losses and remaining plan. */
export async function resolveRound(db: Db, warId: number, settings: SettingsBundle, opts: { force?: boolean; env?: Partial<Env>; now?: number; expectedRound?: number; nationId?: number } = {}) {
  const war=await loadWar(db,warId);
  if (opts.nationId !== undefined && opts.nationId !== war.attacker_nation_id && opts.nationId !== war.defender_nation_id) throw ApiError.forbidden('شما طرف این جنگ نیستید.');
  if (!['active','peace_requested'].includes(war.status)) throw ApiError.conflict('این جنگ در وضعیت اجرا نیست.');
  if (opts.expectedRound !== undefined && war.rounds_played !== opts.expectedRound) throw ApiError.conflict('نوبت جنگ تغییر کرده است.');
  const at=opts.now ?? nowSeconds();
  if (Number(war.finalize_pending)===1) {
    await finalizeWar(db,warId,settings,at,opts.env);
    return {round:war.rounds_played,finished:true,outcome:null};
  }
  if (!opts.force && war.next_round_at && war.next_round_at>at) throw ApiError.rateLimited(`نوبت بعدی ${humanDuration(war.next_round_at-at)} دیگر فرا می‌رسد.`,war.next_round_at-at);
  const attacker=await db.first<NationRow>(sql`SELECT * FROM nations WHERE id=${war.attacker_nation_id}`);
  const defender=await db.first<NationRow>(sql`SELECT * FROM nations WHERE id=${war.defender_nation_id}`);
  if (!attacker || !defender) throw ApiError.notFound('کشورهای درگیر یافت نشدند.');
  const snapshot=await captureCombatInventory(db,attacker.id,defender.id,at);
  const defenseSettings=await db.first<{defense_plan:string|null;fortification_level:number;defense_mode:string}>(sql`SELECT defense_plan,fortification_level,defense_mode FROM nation_settings WHERE nation_id=${defender.id}`);
  const savedPlan=parseAttackPlan(war.attack_plan_remaining ?? war.attack_plan);
  // Convert legacy whole-army wars to an explicit remaining plan before losses
  // so their own reservation is released in the same transaction.
  const reserved=await attackReservations(db,attacker.id,at,warId);
  const plan=savedPlan ?? (await loadInventory(db,attacker.id)).map((i)=>({templateId:i.templateId,quantity:Math.max(0,i.quantity-(reserved.get(i.templateId) ?? 0))})).filter((i)=>i.quantity>0);
  const att=await committedCombatantOf(db,attacker,settings,plan,warId,at);
  const def=await defenseCombatantOf(db,defender,settings,at);
  const maxRounds=Math.max(1,Number(war.max_rounds));
  const roundsLeft=Math.max(1,maxRounds-war.rounds_played);
  const outcome=simulateBattle({attacker:att,defender:def,params:settings.battle,seed:(war.seed+war.rounds_played+1)>>>0,
    attackerCategories:att.categories,defenderCategories:def.categories,rounds:Math.min(roundsLeft,1)});
  const nextRound=war.rounds_played+1, finished=outcome.finished || nextRound>=maxRounds;
  const attackerPrepared=await prepareCommittedLosses(db,attacker.id,plan,outcome.attackerLossesByCategory,at,warId);
  const defPlan=await loadDefensePlan(db,defender.id);
  const allow=defPlan ? new Set(defPlan.filter((k)=>k!==DEFENSE_FORTIFICATION_TOKEN)) : null;
  const defLosses=allow ? Object.fromEntries(Object.entries(outcome.defenderLossesByCategory).filter(([k])=>allow.has(k))) : outcome.defenderLossesByCategory;
  const defenderLosses=await prepareLosses(db,defender.id,defLosses,at,true);
  const marker=uuid(), guard=combatSnapshotGuard(snapshot,attacker.id,defender.id,at);
  const claim=sql`UPDATE wars SET rounds_played=${nextRound},next_round_at=${at+settings.battle.minWarDurationSeconds},
      ends_at=${at+settings.battle.minWarDurationSeconds*Math.max(1,maxRounds-nextRound)},
      attack_plan_remaining=${JSON.stringify(attackerPrepared.remaining)},
      round_key=${marker},finalize_pending=${finished ? 1 : 0}
    WHERE id=${warId} AND status=${war.status} AND rounds_played=${war.rounds_played}
      AND COALESCE(finalize_pending,0)=0 AND attack_plan IS ${war.attack_plan} AND attack_plan_remaining IS ${war.attack_plan_remaining}
      AND next_round_at IS ${war.next_round_at} AND ends_at IS ${war.ends_at}
      AND (SELECT defense_plan FROM nation_settings WHERE nation_id=${defender.id}) IS ${defenseSettings?.defense_plan ?? null}
      AND (SELECT fortification_level FROM nation_settings WHERE nation_id=${defender.id}) IS ${defenseSettings?.fortification_level ?? null}
      AND (SELECT defense_mode FROM nation_settings WHERE nation_id=${defender.id}) IS ${defenseSettings?.defense_mode ?? null}
      AND (${opts.force ? 1 : 0}=1 OR next_round_at IS NULL OR next_round_at<=${at}) AND `;
  const statements=[
    {sql:claim.sql+guard.sql+' RETURNING id',bindings:[...claim.bindings,...guard.bindings]},
    sql`INSERT INTO battles(war_id,round_no,attacker_power,defender_power,attacker_losses,defender_losses,winner,seed,created_at)
      SELECT id,${nextRound},${outcome.rounds[0]?.attackerPower ?? 0},${outcome.rounds[0]?.defenderPower ?? 0},
        ${outcome.attackerLosses},${outcome.defenderLosses},${outcome.winner ?? 'draw'},${war.seed+nextRound},${at}
      FROM wars WHERE id=${warId} AND round_key=${marker}`,
    sql`INSERT INTO battle_reports(battle_id,war_id,attacker_nation_id,defender_nation_id,attacker_win_chance,attacker_json,defender_json,indemnity,detail_json,created_at)
      SELECT b.id,${warId},${attacker.id},${defender.id},${outcome.rounds[0]?.attackerWinChance ?? 0.5},
        ${JSON.stringify({power:att.attackPower,remaining:outcome.attackerRemaining,losses:outcome.attackerLosses,byCategory:outcome.attackerLossesByCategory,troops:att.troopsCount})},
        ${JSON.stringify({power:def.defensePower,remaining:outcome.defenderRemaining,losses:outcome.defenderLosses,byCategory:outcome.defenderLossesByCategory,troops:def.troopsCount})},
        ${outcome.indemnity},${JSON.stringify({round:nextRound,finished,rolls:outcome.rolls.slice(0,20),seed:war.seed+nextRound})},${at}
      FROM battles b JOIN wars w ON w.id=b.war_id WHERE b.war_id=${warId} AND b.round_no=${nextRound} AND w.round_key=${marker}`,
    lossUpdate([...attackerPrepared.losses,...defenderLosses],warId,marker,'round',at),
  ];
  const committed=await db.batch(statements);
  if (!committed[0]?.results?.length) throw ApiError.conflict('وضعیت جنگ، نیروی رزروشده یا موجودی تغییر کرده است؛ دوباره تلاش کنید.');
  if (finished) await finalizeWar(db,warId,settings,at,opts.env);
  return {round:nextRound,finished,outcome};
}

/** Prepare general category losses, excluding equipment reserved elsewhere. */
async function prepareLosses(db:Db,nationId:number,lossesByCategory:Record<string,number>,at:number,excludeOtherWars:boolean):Promise<UnitLoss[]> {
  const inventory=await loadInventory(db,nationId), reserved=await reservedByTemplate(db,nationId,at);
  if (excludeOtherWars) {
    const rows=await db.all<{template_id:number;quantity:number}>(sql`SELECT template_id,quantity FROM active_war_commitments WHERE nation_id=${nationId}`);
    for (const row of rows) reserved.set(Number(row.template_id),(reserved.get(Number(row.template_id)) ?? 0)+Number(row.quantity));
  }
  const result:UnitLoss[]=[];
  for (const [category,lost] of Object.entries(lossesByCategory).filter(([,n])=>n>0)) {
    const rows=inventory.filter((i)=>i.categoryKey===category && i.quantity>0);
    const available=rows.map((r)=>Math.max(0,r.quantity-(reserved.get(r.templateId) ?? 0)));
    const total=available.reduce((a,b)=>a+b,0), wanted=Math.min(total,Math.floor(lost));
    const raw=available.map((n)=>total?wanted*n/total:0), allocated=raw.map(Math.floor);
    const leftover=wanted-allocated.reduce((a,b)=>a+b,0);
    [...raw.keys()].map((i)=>[raw[i]!-allocated[i]!,i] as const).sort((a,b)=>b[0]-a[0]).slice(0,leftover)
      .forEach(([,i])=>{allocated[i]=allocated[i]!+1;});
    for (let i=0;i<rows.length;i++) if (allocated[i]!>0) result.push({id:rows[i]!.id,templateId:rows[i]!.templateId,quantity:allocated[i]!});
  }
  return result;
}

/** Prepare final attrition without consuming a different reservation. */
async function prepareResidualLosses(
  db: Db, war: WarRow, attackerRatio: number, defenderRatio: number, at: number,
): Promise<UnitLoss[]> {
  const attackerPlan = parseAttackPlan(war.attack_plan_remaining ?? war.attack_plan);
  const defenderPlan = await loadDefensePlan(db, war.defender_nation_id);
  const defenderAllowed = defenderPlan ? new Set(defenderPlan.filter((k) => k !== DEFENSE_FORTIFICATION_TOKEN)) : null;
  const attackerLocked = await attackReservations(db, war.attacker_nation_id, at, war.id);
  const defenderLocked = await reservedByTemplate(db, war.defender_nation_id, at);
  const defenderWars = await db.all<{template_id:number;quantity:number}>(sql`SELECT template_id,quantity FROM active_war_commitments WHERE nation_id=${war.defender_nation_id}`);
  for (const row of defenderWars) defenderLocked.set(Number(row.template_id), (defenderLocked.get(Number(row.template_id)) ?? 0) + Number(row.quantity));
  const result: UnitLoss[] = [];
  for (const [nationId, ratio, locked, plan] of [
    [war.attacker_nation_id, attackerRatio, attackerLocked, attackerPlan],
    [war.defender_nation_id, defenderRatio, defenderLocked, null],
  ] as const) {
    if (ratio <= 0.05) continue;
    const planById = plan ? new Map(plan.map((e) => [e.templateId, e.quantity])) : null;
    for (const row of await loadInventory(db, nationId)) {
      if (row.categoryKey === 'factories' || row.categoryKey === 'mines') continue;
      if (nationId === war.defender_nation_id && defenderAllowed && !defenderAllowed.has(row.categoryKey)) continue;
      const available = Math.max(0, row.quantity - (locked.get(row.templateId) ?? 0));
      const eligible = planById ? Math.min(available, planById.get(row.templateId) ?? 0) : available;
      const quantity = Math.floor(eligible * Math.min(0.5, ratio * 0.5));
      if (quantity > 0) result.push({id:row.id, templateId:row.templateId, quantity});
    }
  }
  return result;
}

/** One bounded statement for any number of inventory rows, guarded by the
 * unique transition token. SQLite triggers still run for every affected row. */
function lossUpdate(losses: UnitLoss[], warId: number, marker: string, kind: 'round' | 'final', at: number) {
  const data = JSON.stringify(losses);
  return kind === 'round'
    ? sql`UPDATE nation_inventory SET quantity=quantity-(SELECT CAST(json_extract(j.value,'$.quantity') AS INTEGER) FROM json_each(${data}) j WHERE CAST(json_extract(j.value,'$.id') AS INTEGER)=nation_inventory.id), updated_at=${at}
        WHERE id IN (SELECT CAST(json_extract(j.value,'$.id') AS INTEGER) FROM json_each(${data}) j)
          AND EXISTS (SELECT 1 FROM wars WHERE id=${warId} AND round_key=${marker})`
    : sql`UPDATE nation_inventory SET quantity=quantity-(SELECT CAST(json_extract(j.value,'$.quantity') AS INTEGER) FROM json_each(${data}) j WHERE CAST(json_extract(j.value,'$.id') AS INTEGER)=nation_inventory.id), updated_at=${at}
        WHERE id IN (SELECT CAST(json_extract(j.value,'$.id') AS INTEGER) FROM json_each(${data}) j)
          AND EXISTS (SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`;
}

interface FinalizeOptions { expectedRounds?: number; overdueBefore?: number }

/**
 * Final settlement is one transaction, including real inventory, structural
 * damage, satisfaction, live treasury ledgers, notifications and status. The
 * conditional claim makes retries/concurrent cron/admin requests harmless.
 */
export async function finalizeWar(db: Db, warId: number, settings: SettingsBundle, at = nowSeconds(), env?: Partial<Env>, opts: FinalizeOptions = {}) {
  const war = await loadWar(db, warId);
  const endedResult = (row: WarRow) => ({status:'ended' as const, winnerNationId:row.winner_nation_id,
    indemnity:Number(row.indemnity_paid), winnerSide:row.winner_nation_id === null ? 'draw' as const : row.winner_nation_id === row.attacker_nation_id ? 'attacker' as const : 'defender' as const});
  if (war.status === 'ended') return endedResult(war);
  if (!ACTIVE.includes(war.status)) throw ApiError.conflict('این جنگ دیگر در حال اجرا نیست.');
  if (opts.expectedRounds !== undefined && war.rounds_played !== opts.expectedRounds) throw ApiError.conflict('نوبت جنگ تغییر کرده است.');
  if (opts.overdueBefore !== undefined && (war.ends_at === null || war.ends_at >= opts.overdueBefore)) throw ApiError.conflict('مهلت جنگ دیگر سررسید نشده است.');
  const attacker = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id=${war.attacker_nation_id}`);
  const defender = await db.first<NationRow>(sql`SELECT * FROM nations WHERE id=${war.defender_nation_id}`);
  if (!attacker || !defender) throw ApiError.notFound('کشورهای درگیر یافت نشدند.');
  const inventorySnapshot = await captureCombatInventory(db, attacker.id, defender.id, at);
  const defenseSnapshot = await db.first<{defense_plan:string|null}>(sql`SELECT defense_plan FROM nation_settings WHERE nation_id=${defender.id}`);
  const totals = await db.first<{al:number;dl:number}>(sql`SELECT COALESCE(SUM(attacker_losses),0) AS al,COALESCE(SUM(defender_losses),0) AS dl FROM battles WHERE war_id=${warId}`);
  const attStart=Math.max(0,Number(war.attacker_power)), defStart=Math.max(0,Number(war.defender_power));
  const attRemaining=Math.max(0,attStart-Number(totals?.al ?? 0)), defRemaining=Math.max(0,defStart-Number(totals?.dl ?? 0));
  const winnerSide: 'attacker'|'defender'|'draw'=attRemaining===defRemaining?'draw':attRemaining>defRemaining?'attacker':'defender';
  const winner=winnerSide==='defender'?defender:attacker, loser=winnerSide==='defender'?attacker:defender;
  const destroyed=Math.max(attStart-attRemaining,defStart-defRemaining);
  const wanted=winnerSide==='draw'?0:winnerSide==='attacker'?Math.max(0,Number(war.indemnity_offered)):Math.round(destroyed*settings.battle.indemnityPerPoint);
  const attRatio=attStart>0?Math.min(1,(attStart-attRemaining)/attStart):0, defRatio=defStart>0?Math.min(1,(defStart-defRemaining)/defStart):0;
  const losses=await prepareResidualLosses(db,war,attRatio,defRatio,at);
  const marker=uuid(), guard=combatSnapshotGuard(inventorySnapshot,attacker.id,defender.id,at);
  const claim=sql`UPDATE wars SET status='ended',ended_at=${at},winner_nation_id=${winnerSide==='draw'?null:winner.id},
      indemnity_paid=MIN(${wanted},MAX(0,(SELECT treasury FROM nations WHERE id=${loser.id}))),
      attacker_power=${attRemaining},defender_power=${defRemaining},finalize_pending=0,finalize_key=${marker},
      outcome_summary=${winnerSide==='draw'?'🤝 نبرد با تساوی پایان یافت.':`برنده: ${winner.name} (قدرت باقی‌مانده مهاجم ${Math.round(attRemaining)} / مدافع ${Math.round(defRemaining)})`}
    WHERE id=${warId} AND status=${war.status} AND rounds_played=${war.rounds_played}
      AND attacker_power=${war.attacker_power} AND defender_power=${war.defender_power}
      AND attack_plan IS ${war.attack_plan} AND attack_plan_remaining IS ${war.attack_plan_remaining}
      AND next_round_at IS ${war.next_round_at} AND ends_at IS ${war.ends_at}
      AND finalize_pending=${war.finalize_pending} AND (SELECT defense_plan FROM nation_settings WHERE nation_id=${defender.id}) IS ${defenseSnapshot?.defense_plan ?? null}
      AND `;
  const statements=[
    {sql:claim.sql+guard.sql+' RETURNING id,indemnity_paid',bindings:[...claim.bindings,...guard.bindings]},
    lossUpdate(losses,warId,marker,'final',at),
    sql`UPDATE nations SET status='active',updated_at=${at} WHERE id IN (${attacker.id},${defender.id}) AND status='at_war'
      AND EXISTS (SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})
      AND NOT EXISTS (SELECT 1 FROM wars other WHERE other.id<>${warId} AND other.status IN ('accepted','active','peace_requested')
        AND (other.attacker_nation_id=nations.id OR other.defender_nation_id=nations.id))`,
    sql`UPDATE nations SET wars_count=wars_count+1,updated_at=${at} WHERE id IN (${attacker.id},${defender.id})
      AND EXISTS (SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  ];
  if (winnerSide!=='draw') statements.push(
    sql`UPDATE nations SET wins_count=wins_count+1 WHERE id=${winner.id} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`UPDATE nations SET losses_count=losses_count+1 WHERE id=${loser.id} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reference_id,counterparty_nation_id,reason,created_at)
      SELECT ${uuid()},n.id,'war_indemnity',-w.indemnity_paid,n.treasury,n.treasury-w.indemnity_paid,'coin',${warTxKey('indemnity',warId,'loser')},'war',w.id,${winner.id},'غرامت جنگ',${at}
      FROM wars w JOIN nations n ON n.id=${loser.id} WHERE w.id=${warId} AND w.finalize_key=${marker} AND w.indemnity_paid>0`,
    sql`UPDATE nations SET treasury=treasury-(SELECT indemnity_paid FROM wars WHERE id=${warId}),updated_at=${at}
      WHERE id=${loser.id} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO transactions(uuid,nation_id,type,amount,balance_before,balance_after,currency,idempotency_key,reference_type,reference_id,counterparty_nation_id,reason,created_at)
      SELECT ${uuid()},n.id,'war_indemnity',w.indemnity_paid,n.treasury,n.treasury+w.indemnity_paid,'coin',${warTxKey('indemnity',warId,'winner')},'war',w.id,${loser.id},'غرامت دریافتی',${at}
      FROM wars w JOIN nations n ON n.id=${winner.id} WHERE w.id=${warId} AND w.finalize_key=${marker} AND w.indemnity_paid>0`,
    sql`UPDATE nations SET treasury=treasury+(SELECT indemnity_paid FROM wars WHERE id=${warId}),updated_at=${at}
      WHERE id=${winner.id} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`UPDATE nation_economy SET war_loss_total=war_loss_total+(SELECT indemnity_paid FROM wars WHERE id=${warId})
      WHERE nation_id=${loser.id} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  );
  const structural: [string,number][]=[['factories',50],['infrastructure',42],['power_plants',36],['cities',40],['roads',30],['farmland',22],['hospitals',25]];
  for (const [nationId,ratio,scale] of [[attacker.id,attRatio,winnerSide==='attacker'?0.4:1],[defender.id,defRatio,winnerSide==='defender'?0.4:1]] as const) {
    if (ratio<=0.05) continue;
    for (const [category,weight] of structural) {
      const percent=Math.round(Math.min(100,Math.max(0,ratio*weight*scale))*10)/10;
      if (percent<=0) continue;
      statements.push(sql`INSERT INTO nation_damage_sites(nation_id,category,damage_percent,source,source_ref,damaged_at,updated_at)
        SELECT ${nationId},${category},${percent},'war',${String(warId)},${at},${at}
        WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})
        ON CONFLICT(nation_id,category) DO UPDATE SET damage_percent=MIN(100,ROUND(nation_damage_sites.damage_percent+excluded.damage_percent,1)),
          source=excluded.source,source_ref=excluded.source_ref,updated_at=excluded.updated_at`);
    }
  }
  // Apply social effects and the corresponding in-app alerts in the same claim.
  const effects: Array<{id:number; satisfaction:number; stability:number; reason:string}> = winnerSide==='draw'
    ? [{id:attacker.id,satisfaction:-2,stability:0,reason:'تساوی در جنگ'},{id:defender.id,satisfaction:-2,stability:0,reason:'تساوی در جنگ'}]
    : [{id:winner.id,satisfaction:12,stability:5,reason:'پیروزی در جنگ'},{id:loser.id,satisfaction:-12,stability:-8,reason:'شکست در جنگ'}];
  for (const effect of effects) statements.push(
    sql`INSERT OR IGNORE INTO nation_state_ext(nation_id) SELECT ${effect.id} WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO notifications(nation_id,user_id,kind,title,body,is_read,created_at)
      SELECT n.id,n.owner_user_id,'unrest','✊ اعتراضات خیابانی!','رضایت عمومی به کمتر از ۲۵٪ رسیده است. مردم در خیابان‌ها تجمع کرده‌اند؛ اگر شرایط را بهبود ندهید، ناآرامی‌های بزرگ‌تر (شورش) در راه است.',0,${at}
      FROM nation_state_ext e JOIN nations n ON n.id=e.nation_id WHERE e.nation_id=${effect.id}
        AND e.satisfaction>=25 AND MIN(99,MAX(5,ROUND(e.satisfaction+${effect.satisfaction})))<25
        AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO audit_logs(action,target_type,target_id,before_json,after_json,reason,created_at)
      SELECT 'nation.satisfaction','nation',e.nation_id,json_object('satisfaction',MIN(99,MAX(5,ROUND(e.satisfaction)))),
        json_object('satisfaction',MIN(99,MAX(5,ROUND(MIN(99,MAX(5,ROUND(e.satisfaction)))+${effect.satisfaction}))), 'delta',${effect.satisfaction},'reason',${effect.reason}),${effect.reason},${at}
      FROM nation_state_ext e WHERE e.nation_id=${effect.id}
        AND MIN(99,MAX(5,ROUND(e.satisfaction)))<>MIN(99,MAX(5,ROUND(MIN(99,MAX(5,ROUND(e.satisfaction)))+${effect.satisfaction})))
        AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`UPDATE nation_state_ext SET satisfaction=MIN(99,MAX(5,ROUND(MIN(99,MAX(5,ROUND(satisfaction)))+${effect.satisfaction}))),
      stability=MIN(99,MAX(5,ROUND(MIN(99,MAX(5,ROUND(stability)))+${effect.stability}))),updated_at=${at}
      WHERE nation_id=${effect.id} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  );
  statements.push(
    sql`INSERT INTO announcements(kind,title,body,audience,nation_id,created_at)
      SELECT 'war','پایان جنگ',CASE WHEN ${winnerSide}='draw' THEN ${`🤝 جنگ ${war.attacker_name} و ${war.defender_name} با تساوی پایان یافت.`}
        ELSE ${`🏁 ${winner.flag} ${winner.name} پیروز نبرد با ${loser.flag} ${loser.name} شد (غرامت: `} || printf('%,d',indemnity_paid) || '$).' END,
        'global',${winner.id},${at} FROM wars WHERE id=${warId} AND finalize_key=${marker}`,
    sql`INSERT INTO notifications(nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT n.id,n.owner_user_id,'war_end','🏁 جنگ پایان یافت',${winnerSide==='draw'?'نتیجه: تساوی':`برنده: ${winner.name}`},json_object('warId',${warId}),0,${at}
      FROM nations n WHERE n.id IN (${attacker.id},${defender.id}) AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`UPDATE diplomatic_requests SET status='cancelled',handled_at=${at} WHERE status='pending' AND kind IN ('peace','war')
      AND ((from_nation_id=${attacker.id} AND to_nation_id=${defender.id}) OR (from_nation_id=${defender.id} AND to_nation_id=${attacker.id}))
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  );
  const result=await db.batch(statements);
  const claimed=result[0]?.results?.[0] as {indemnity_paid:number}|undefined;
  if (!claimed) {
    const fresh=await loadWar(db,warId);
    if (fresh.status==='ended') return endedResult(fresh);
    throw ApiError.conflict('وضعیت جنگ، آرایش دفاعی یا موجودی تغییر کرده است؛ دوباره تلاش کنید.');
  }
  if (winnerSide==='attacker' && defRemaining===0 && defStart>0) {
    try {
      await publishToChannel(db,(env ?? {}) as Env,{kind:'war',title:'فتح کامل یک کشور!',
        body:[`کشور ${defender.flag} <b>${escapeHtml(defender.name)}</b> توسط ${attacker.flag} <b>${escapeHtml(attacker.name)}</b> به‌طور کامل فتح و منابعش غارت شد!`,'',`امپراتوری ${escapeHtml(attacker.name)} با اقتدار تمام گسترش یافت.`].join('\n'),
        nationId:attacker.id,targetNationId:defender.id});
    } catch (err) { console.error('[war] اعلام فتح کامل ناموفق بود:',err instanceof Error?err.message:err); }
  }
  for (const id of [attacker.id,defender.id]) {
    try { await refreshAfterWar(db,id,settings); }
    catch (err) { console.error('[war] بازمحاسبه آمار ناموفق بود:',err instanceof Error?err.message:err); }
  }
  return {status:'ended' as const,winnerNationId:winnerSide==='draw'?null:winner.id,indemnity:Number(claimed.indemnity_paid),winnerSide};
}

async function refreshAfterWar(db: Db, nationId: number, settings: SettingsBundle) {
  const { loadNation, refreshNationStats } = await import('../db/queries');
  const nation = await loadNation(db, nationId);
  await refreshNationStats(db, nation, settings);
}

export async function requestPeace(db: Db, warId: number, nation: NationRow, settings: SettingsBundle, botToken?: string) {
  const war=await loadWar(db,warId);
  if (war.status!=='active' || war.finalize_pending) throw ApiError.conflict('این جنگ فعال نیست یا در حال تسویه است.');
  if (war.attacker_nation_id!==nation.id && war.defender_nation_id!==nation.id) throw ApiError.forbidden('شما طرف این جنگ نیستید.');
  const at=nowSeconds(), other=war.attacker_nation_id===nation.id?war.defender_nation_id:war.attacker_nation_id, marker=uuid();
  const result=await db.batch([
    sql`UPDATE wars SET status='peace_requested',peace_requested_at=${at},finalize_key=${marker}
      WHERE id=${warId} AND status='active' AND finalize_pending=0 AND rounds_played=${war.rounds_played}
        AND EXISTS(SELECT 1 FROM nations WHERE id=${nation.id} AND owner_user_id=${nation.owner_user_id}) RETURNING id`,
    sql`UPDATE diplomatic_requests SET status='cancelled',handled_at=${at} WHERE kind='peace' AND status='pending'
      AND ((from_nation_id=${nation.id} AND to_nation_id=${other}) OR (from_nation_id=${other} AND to_nation_id=${nation.id}))
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO diplomatic_requests(kind,status,from_nation_id,to_nation_id,message,expires_at,created_at)
      SELECT 'peace','pending',${nation.id},${other},${`${nation.name} درخواست صلح داد (پایان جنگ ${warId}).`},${at+settings.diplomacy.requestExpirySeconds},${at}
      WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO notifications(nation_id,user_id,kind,title,body,data,is_read,created_at)
      SELECT id,owner_user_id,'peace_request','🕊️ درخواست صلح',${`${nation.flag} ${nation.name} درخواست پایان جنگ داد.`},json_object('warId',${warId}),0,${at}
      FROM nations WHERE id=${other} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.conflict('وضعیت جنگ تغییر کرده است.');
  // An in-app notification is durable; the optional Telegram push is best effort.
  if (botToken) {
    try {
      const chatId=await ownerTelegramId(db,other);
      if (chatId) {
        const { TelegramApi }=await import('../bot/telegram');
        await new TelegramApi(botToken).sendMessage(chatId,`🕊️ ${nation.name} از شما درخواست صلح کرد.`);
      }
    } catch { /* the state transition has already committed */ }
  }
  return {status:'peace_requested' as const};
}

export async function respondPeace(db: Db, warId: number, accept: boolean, nation: NationRow, botToken?: string) {
  const war=await loadWar(db,warId);
  if (war.status!=='peace_requested' || war.finalize_pending) throw ApiError.conflict('درخواست صلحی برای پاسخ دادن ثبت نشده است.');
  if (war.attacker_nation_id!==nation.id && war.defender_nation_id!==nation.id) throw ApiError.forbidden('شما طرف این جنگ نیستید.');
  const offer=await db.first<{id:number;from_nation_id:number;to_nation_id:number}>(sql`SELECT id,from_nation_id,to_nation_id FROM diplomatic_requests
    WHERE kind='peace' AND status='pending' AND ((from_nation_id=${war.attacker_nation_id} AND to_nation_id=${war.defender_nation_id})
      OR (from_nation_id=${war.defender_nation_id} AND to_nation_id=${war.attacker_nation_id})) ORDER BY id DESC LIMIT 1`);
  if (!offer) throw ApiError.conflict('درخواست صلح در انتظار یافت نشد.');
  if (Number(offer.to_nation_id)!==nation.id) throw ApiError.forbidden('درخواست صلح را همین کشور ثبت کرده است؛ باید طرف مقابل پاسخ دهد.');
  const at=nowSeconds(), marker=uuid(), other=Number(offer.from_nation_id);
  const status=accept?'ended':'active';
  const statements=[
    sql`UPDATE wars SET status=${status},ended_at=${accept?at:null},next_round_at=${accept?war.next_round_at:at},
      outcome_summary=${accept?'🕊️ پیمان صلح امضا شد — بدون غرامت.':war.outcome_summary},finalize_key=${marker}
      WHERE id=${warId} AND status='peace_requested' AND finalize_pending=0 AND rounds_played=${war.rounds_played}
        AND EXISTS(SELECT 1 FROM nations WHERE id=${nation.id} AND owner_user_id=${nation.owner_user_id})
        AND EXISTS(SELECT 1 FROM diplomatic_requests WHERE id=${offer.id} AND kind='peace' AND status='pending' AND to_nation_id=${nation.id}) RETURNING id`,
    sql`UPDATE diplomatic_requests SET status=${accept?'accepted':'rejected'},handled_at=${at} WHERE id=${offer.id} AND status='pending'
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  ];
  if (accept) statements.push(
    sql`UPDATE nations SET status='active',updated_at=${at} WHERE id IN (${war.attacker_nation_id},${war.defender_nation_id}) AND status='at_war'
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})
      AND NOT EXISTS(SELECT 1 FROM wars other WHERE other.id<>${warId} AND other.status IN ('accepted','active','peace_requested')
        AND (other.attacker_nation_id=nations.id OR other.defender_nation_id=nations.id))`,
    sql`INSERT INTO diplomatic_relations(nation_id,other_nation_id,status,created_at,updated_at)
      SELECT ${war.attacker_nation_id},${war.defender_nation_id},'peace_treaty',${at},${at} WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})
      ON CONFLICT(nation_id,other_nation_id) DO UPDATE SET status='peace_treaty',updated_at=excluded.updated_at`,
    sql`INSERT INTO diplomatic_relations(nation_id,other_nation_id,status,created_at,updated_at)
      SELECT ${war.defender_nation_id},${war.attacker_nation_id},'peace_treaty',${at},${at} WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})
      ON CONFLICT(nation_id,other_nation_id) DO UPDATE SET status='peace_treaty',updated_at=excluded.updated_at`,
    sql`INSERT INTO announcements(kind,title,body,audience,nation_id,created_at)
      SELECT 'war','پیمان صلح',${`🕊️ صلح میان ${war.attacker_name} و ${war.defender_name} امضا شد.`},'global',${nation.id},${at}
      WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  );
  statements.push(sql`INSERT INTO notifications(nation_id,user_id,kind,title,body,data,is_read,created_at)
    SELECT id,owner_user_id,'peace',${accept?'🕊️ صلح امضا شد':'❌ درخواست صلح رد شد'},${accept?'جنگ با پیمان صلح پایان یافت.':`${nation.name} درخواست صلح را رد کرد.`},json_object('warId',${warId}),0,${at}
    FROM nations WHERE id=${other} AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`);
  const result=await db.batch(statements);
  if (!result[0]?.results?.length) throw ApiError.conflict('وضعیت جنگ یا درخواست صلح تغییر کرده است.');
  if (accept && botToken) {
    try {
      const chatId=await ownerTelegramId(db,other);
      if (chatId) { const { TelegramApi }=await import('../bot/telegram'); await new TelegramApi(botToken).sendMessage(chatId,'🕊️ پیمان صلح امضا شد.'); }
    } catch { /* the in-app notification is durable */ }
  }
  return {status:accept?'ended' as const:'active' as const};
}

export async function getWarsForNation(db: Db, nationId: number) {
  const rows = await db.all<WarRow>(
    sql`SELECT w.*, a.name AS attacker_name, a.flag AS attacker_flag, d.name AS defender_name, d.flag AS defender_flag
          FROM wars w JOIN nations a ON a.id = w.attacker_nation_id JOIN nations d ON d.id = w.defender_nation_id
         WHERE (w.attacker_nation_id = ${nationId} OR w.defender_nation_id = ${nationId})
         ORDER BY (w.status IN ('proposed','accepted','active','peace_requested')) DESC, w.id DESC
         LIMIT 50`,
  );
  return rows.map((w) => mapWar(w));
}

export function mapWar(w: WarRow) {
  return {
    id: w.id,
    attackerNationId: w.attacker_nation_id,
    defenderNationId: w.defender_nation_id,
    attackerName: w.attacker_name,
    defenderName: w.defender_name,
    attackerFlag: w.attacker_flag,
    defenderFlag: w.defender_flag,
    status: w.status,
    statusLabelFa: warLabel(w.status),
    initiatedBy: w.initiated_by,
    attackerPower: Number(w.attacker_power),
    defenderPower: Number(w.defender_power),
    attackerWinChance: Number(w.attacker_win_chance),
    roundsPlayed: Number(w.rounds_played),
    maxRounds: Number(w.max_rounds),
    entryCost: Number(w.entry_cost),
    indemnityOffered: Number(w.indemnity_offered),
    indemnityPaid: Number(w.indemnity_paid),
    winnerNationId: w.winner_nation_id,
    outcomeSummary: w.outcome_summary,
    proposedAt: toIso(w.proposed_at),
    startedAt: toIso(w.started_at),
    nextRoundAt: toIso(w.next_round_at),
    nextRoundInSeconds: w.next_round_at === null ? 0 : Math.max(0, Number(w.next_round_at) - nowSeconds()),
    endedAt: toIso(w.ended_at),
    endsAt: toIso(w.ends_at),
  };
}

export async function getWarDetail(db: Db, warId: number, viewerNationIds: number[], isAdmin: boolean) {
  const war = await loadWar(db, warId);
  if (!isAdmin && !viewerNationIds.includes(war.attacker_nation_id) && !viewerNationIds.includes(war.defender_nation_id)) {
    throw ApiError.forbidden('دسترسی به این جنگ ندارید.');
  }
  const reports = await db.all<Record<string, unknown>>(
    sql`SELECT br.*, b.round_no, b.winner, b.attacker_losses, b.defender_losses
          FROM battle_reports br JOIN battles b ON b.id = br.battle_id
         WHERE br.war_id = ${warId} ORDER BY b.round_no DESC LIMIT 30`,
  );
  const plan = parseAttackPlan(war.attack_plan);
  const remaining = parseAttackPlan(war.attack_plan_remaining ?? war.attack_plan);
  return {
    war: mapWar(war),
    attackPlan: plan ? await resolveAttackPlan(db, plan) : null,
    attackPlanRemaining: remaining ? await resolveAttackPlan(db, remaining) : null,
    reports: reports.map((r) => ({
      id: Number(r.id),
      roundNo: Number(r.round_no),
      winner: String(r.winner),
      attackerWinChance: Number(r.attacker_win_chance),
      attacker: safeParse(r.attacker_json as string),
      defender: safeParse(r.defender_json as string),
      indemnity: Number(r.indemnity),
      detail: safeParse(r.detail_json as string),
      createdAt: toIso(Number(r.created_at)),
    })),
  };
}

function safeParse(text: string) {
  try {
    return JSON.parse(text || '{}');
  } catch {
    return {};
  }
}

/** admin controls */
export async function adminStopWar(db: Db, warId: number, mode: 'stop' | 'end', actor: { userId: number; telegramId: number }, reason: string) {
  const war=await loadWar(db,warId);
  if (!ACTIVE.includes(war.status)) throw ApiError.conflict('این جنگ دیگر فعال نیست.');
  const at=nowSeconds(), status=mode==='stop'?'stopped_by_admin':'ended', marker=uuid();
  const result=await db.batch([
    sql`UPDATE wars SET status=${status},ended_at=${at},stopped_by_user_id=${actor.userId},finalize_pending=0,finalize_key=${marker},outcome_summary=${`توسط مدیر: ${reason}`}
      WHERE id=${warId} AND status=${war.status} AND rounds_played=${war.rounds_played} RETURNING id`,
    sql`UPDATE nations SET status='active',updated_at=${at} WHERE id IN (${war.attacker_nation_id},${war.defender_nation_id}) AND status='at_war'
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})
      AND NOT EXISTS(SELECT 1 FROM wars other WHERE other.id<>${warId} AND other.status IN ('accepted','active','peace_requested')
        AND (other.attacker_nation_id=nations.id OR other.defender_nation_id=nations.id))`,
    sql`UPDATE diplomatic_requests SET status='cancelled',handled_at=${at} WHERE kind IN ('war','peace') AND status='pending'
      AND ((from_nation_id=${war.attacker_nation_id} AND to_nation_id=${war.defender_nation_id}) OR (from_nation_id=${war.defender_nation_id} AND to_nation_id=${war.attacker_nation_id}))
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO announcements(kind,title,body,audience,created_at)
      SELECT 'admin','توقف جنگ توسط مدیر',${`جنگ #${warId} (${war.attacker_name} ↔ ${war.defender_name}) متوقف شد. دلیل: ${reason}`},'global',${at}
      WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
    sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,reason,created_at)
      SELECT ${actor.userId},${actor.telegramId},${`war.${mode}`},'war',${warId},${reason},${at}
      WHERE EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  ]);
  if (!result[0]?.results?.length) throw ApiError.conflict('وضعیت جنگ تغییر کرده است.');
  return {status};
}

export async function listDueWars(db: Db, now = nowSeconds(), limit = 20) {
  return db.all<{ id: number; rounds_played: number }>(
    sql`SELECT id,rounds_played FROM wars WHERE status IN ('active','peace_requested') AND (finalize_pending = 1 OR (status = 'active' AND (next_round_at IS NULL OR next_round_at <= ${now}))) ORDER BY id LIMIT ${limit}`,
  );
}

/** proposals that were never answered expire (cron) */
export async function listExpiredProposals(db: Db, expirySeconds: number, now = nowSeconds(), limit = 25) {
  return db.all<{ id: number; attacker_nation_id: number; defender_nation_id: number }>(
    sql`SELECT id, attacker_nation_id, defender_nation_id FROM wars
          WHERE status = 'proposed' AND proposed_at < ${now - Math.max(300, expirySeconds)}
         ORDER BY id LIMIT ${limit}`,
  );
}

export async function expireProposal(db: Db, warId: number, at = nowSeconds(), before = at) {
  const marker=uuid();
  const result=await db.batch([
    sql`UPDATE wars SET status='cancelled',ended_at=${at},outcome_summary='درخواست جنگ بدون پاسخ ماند و منقضی شد.',finalize_key=${marker}
      WHERE id=${warId} AND status='proposed' AND proposed_at<${before} RETURNING id`,
    sql`UPDATE diplomatic_requests SET status='expired',handled_at=${at} WHERE kind='war' AND status='pending'
      AND from_nation_id=(SELECT attacker_nation_id FROM wars WHERE id=${warId})
      AND to_nation_id=(SELECT defender_nation_id FROM wars WHERE id=${warId})
      AND EXISTS(SELECT 1 FROM wars WHERE id=${warId} AND finalize_key=${marker})`,
  ]);
  return Boolean(result[0]?.results?.length);
}

/** wars whose schedule passed the hard deadline are force-ended by cron */
export async function listOverdueWars(db: Db, now = nowSeconds(), limit = 25) {
  return db.all<{ id: number; rounds_played: number }>(
    sql`SELECT id,rounds_played FROM wars WHERE status IN ('active','peace_requested') AND ends_at IS NOT NULL AND ends_at < ${now} ORDER BY id LIMIT ${limit}`,
  );
}
