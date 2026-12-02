import type { AttackType } from '@ww/shared';
import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { nowSeconds, faTimeShort, faDateLong } from '../core/format';
import { uuid } from '../core/ids';
import type { NationRow } from '../db/queries';
import type { Env } from '../types';
import { TelegramApi } from '../bot/telegram';
import { CHANNEL_TAGLINE, channelIdOf } from './channelService';
import { computePower, type InventoryRow } from '../game-engine/scoring';

export const EXERCISE_SECONDS = 8 * 3600;
/** Published up front: units of refined fuel per participating unit. */
export const EXERCISE_FUEL_PER_UNIT: Record<AttackType, number> = { land: 1, air: 5, naval: 10 };
export const EXERCISE_CATEGORIES: Record<AttackType, string[]> = {
  land: ['tanks', 'apc', 'soldiers', 'artillery', 'rockets'],
  air: ['fighters', 'helicopters', 'drones', 'transport_aircraft'],
  naval: ['ships', 'submarines'],
};
export const EXERCISE_LABEL: Record<AttackType, string> = { land: 'زمینی', air: 'هوایی', naval: 'دریایی' };

export async function exerciseUnits(db: Db, nationId: number, kind: AttackType, now = nowSeconds()) {
  const allowed = EXERCISE_CATEGORIES[kind];
  if (!allowed) throw ApiError.validation('نوع رزمایش نامعتبر است.');
  const rows = await db.all<{ id: number; name_fa: string; category: string; total: number; deployed: number; locked: number; emoji: string }>(
    sql`SELECT t.id, t.name_fa, c.key AS category, c.emoji, i.quantity AS total,
      COALESCE(d.quantity, 0) AS deployed,
      COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id = i.nation_id AND e.template_id = i.template_id AND e.ends_at > ${now}), 0)
      + COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id = i.nation_id AND template_id = i.template_id), 0)
      + COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id = i.nation_id AND template_id = i.template_id), 0) AS locked
    FROM nation_inventory i JOIN equipment_templates t ON t.id = i.template_id
    JOIN equipment_categories c ON c.id = t.category_id
    LEFT JOIN nation_deployed d ON d.nation_id = i.nation_id AND d.template_id = i.template_id
    WHERE i.nation_id = ${nationId} AND t.is_active = 1 AND c.key IN (${allowed}) AND i.quantity > 0
    ORDER BY c.sort_order, t.name_fa`,
  );
  return rows.map((r) => ({ ...r, available: Math.max(0, Number(r.total) - Number(r.deployed) - Number(r.locked)) }));
}

/** Commit the reservation, actual refined-fuel deduction, audit and bot-token consumption together. */
export async function startExercise(db: Db, env: Env, nation: NationRow, actor: { userId: number; telegramId: number },
  kind: AttackType, templateId: number, quantity: number, token: string, now = nowSeconds()) {
  const allowed = EXERCISE_CATEGORIES[kind];
  if (!allowed || !Number.isSafeInteger(templateId) || templateId <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1_000_000 || !/^[a-z0-9]{16}$/.test(token)) throw ApiError.validation('اطلاعات رزمایش نامعتبر است.');
  const fuel = quantity * EXERCISE_FUEL_PER_UNIT[kind];
  const id = uuid();
  const result = await db.batch([
    sql`INSERT INTO military_exercises (id, nation_id, kind, template_id, template_name, quantity, fuel_used, nation_name, nation_flag, starts_at, ends_at, request_token, delivery_next_at)
      SELECT ${id}, n.id, ${kind}, t.id, t.name_fa, ${quantity}, ${fuel}, n.name, n.flag, ${now}, ${now + EXERCISE_SECONDS}, ${token}, ${now}
      FROM nations n JOIN nation_inventory i ON i.nation_id = n.id AND i.template_id = ${templateId}
      JOIN equipment_templates t ON t.id = i.template_id AND t.is_active = 1
      JOIN equipment_categories c ON c.id = t.category_id
      JOIN nation_resources fuel ON fuel.nation_id = n.id AND fuel.resource_key = 'fuel'
      WHERE n.id = ${nation.id} AND n.owner_user_id = ${actor.userId} AND n.status = 'active' AND c.key IN (${allowed}) AND fuel.stock >= ${fuel}
        AND i.quantity - COALESCE((SELECT d.quantity FROM nation_deployed d WHERE d.nation_id = n.id AND d.template_id = i.template_id), 0)
          - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id = n.id AND e.template_id = i.template_id AND e.ends_at > ${now}), 0)
          - COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id = n.id AND template_id = i.template_id), 0)
          - COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id = n.id AND template_id = i.template_id), 0) >= ${quantity}
        AND NOT EXISTS (SELECT 1 FROM wars w WHERE (w.attacker_nation_id = n.id OR w.defender_nation_id = n.id)
          AND w.status IN ('proposed','accepted','active','peace_requested'))
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.nation_id = n.id AND f.state = 'exercise:confirm'
          AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token') = ${token}
          AND json_extract(f.data,'$.kind') = ${kind} AND json_extract(f.data,'$.templateId') = ${templateId} AND json_extract(f.data,'$.qty') = ${quantity}) RETURNING id, template_name`,
    sql`UPDATE nation_resources SET stock = stock - ${fuel}, updated_at = ${now} WHERE nation_id = ${nation.id} AND resource_key = 'fuel'
      AND EXISTS (SELECT 1 FROM military_exercises WHERE id = ${id})`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, 'exercise.start', 'nation', nation_id,
        json_object('exerciseId', id, 'kind', kind, 'templateId', template_id, 'quantity', quantity, 'fuel', fuel_used, 'endsAt', ends_at), ${now}
      FROM military_exercises WHERE id = ${id}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND nation_id = ${nation.id} AND state = 'exercise:confirm'
      AND json_valid(data) AND json_extract(data,'$.token') = ${token} AND EXISTS (SELECT 1 FROM military_exercises WHERE id = ${id})`,
  ]);
  const row = result[0]?.results?.[0] as { template_name: string } | undefined;
  if (!row) throw ApiError.conflict('موجودی آزاد، سوخت، وضعیت جنگ یا پیش‌نمایش تغییر کرده است.');
  try { await deliverExercise(db, env, id, now); } catch (err) { console.error('[exercise] report queued', err instanceof Error ? err.message : err); }
  return { id, name: row.template_name, quantity, fuel, endsAt: now + EXERCISE_SECONDS };
}

/** A claimed outbox avoids duplicate public reports on concurrent requests. */
export async function deliverExercise(db: Db, env: Env, id: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN) return 'pending';
  const claim = uuid();
  const row = await db.first<{ kind: AttackType; nation_name: string; nation_flag: string; template_name: string; quantity: number; fuel_used: number; starts_at: number; ends_at: number; delivery_attempts: number }>(
    sql`UPDATE military_exercises SET delivery_status = 'sending', delivery_claim = ${claim}, delivery_claimed_at = ${now}, delivery_attempts = delivery_attempts + 1
      WHERE id = ${id} AND delivery_status = 'pending' AND delivery_next_at <= ${now}
      RETURNING kind, nation_name, nation_flag, template_name, quantity, fuel_used, starts_at, ends_at, delivery_attempts`,
  );
  if (!row) {
    const state = await db.first<{ delivery_status: string }>(sql`SELECT delivery_status FROM military_exercises WHERE id = ${id}`);
    return state?.delivery_status === 'delivered' ? 'delivered' : state?.delivery_status === 'unknown' ? 'unknown' : 'pending';
  }
  const text = [`🎖️ رزمایش ${EXERCISE_LABEL[row.kind]}`, '', `کشور: ${row.nation_flag} ${row.nation_name}`,
    `تجهیزات: ${Number(row.quantity).toLocaleString('en-US')} × ${row.template_name}`, `سوخت مصرف‌شده: ${Number(row.fuel_used).toLocaleString('en-US')} واحد`,
    `شروع: ${faDateLong(Number(row.starts_at))}، ${faTimeShort(Number(row.starts_at))} تهران`,
    `پایان قفل و پاداش: ${faDateLong(Number(row.ends_at))}، ${faTimeShort(Number(row.ends_at))} تهران`,
    'پاداش دفاع همان نیروها: ۲۰٪؛ آن نیروها تا پایان رزمایش امکان حمله ندارند.', `شناسه: ${id}`, '', CHANNEL_TAGLINE].join('\n');
  let message: { message_id?: number } | null;
  try {
    message = await new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE).sendMessage(channelIdOf(env), text, { disablePreview: true, parseMode: 'none' }) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } }).payload;
    const rejected = payload?.ok === false;
    const status = rejected ? 'pending' : 'unknown';
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.delivery_attempts) - 1), 6)));
    await db.run(sql`UPDATE military_exercises SET delivery_status = ${status}, delivery_next_at = ${now + delay}, delivery_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}
      WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE military_exercises SET delivery_status = 'unknown', delivery_error = 'missing_message_id' WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE military_exercises SET delivery_status = 'delivered', delivery_message_id = ${messageId}, delivery_error = NULL
    WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepExerciseReports(db: Db, env: Env, now = nowSeconds()) {
  await db.run(sql`UPDATE military_exercises SET delivery_status = 'unknown', delivery_error = 'interrupted'
    WHERE delivery_status = 'sending' AND delivery_claimed_at <= ${now - 300}`);
  if (!env.BOT_TOKEN) return 0;
  const rows = await db.all<{ id: string }>(sql`SELECT id FROM military_exercises WHERE delivery_status = 'pending' AND delivery_next_at <= ${now} ORDER BY starts_at, id LIMIT 25`);
  for (const row of rows) await deliverExercise(db, env, row.id, now);
  return rows.length;
}

/** 20% of only the still-owned, selected trained units' combat strength; never the whole army. */
export async function exerciseDefenseBonus(db: Db, nationId: number, units: InventoryRow[], weights: Record<string, number>,
  manpowerFactor: number, fortificationLevel: number, now = nowSeconds()): Promise<number> {
  const active = await db.all<{ template_id: number; quantity: number }>(sql`SELECT template_id, SUM(quantity) AS quantity FROM military_exercises
    WHERE nation_id = ${nationId} AND starts_at <= ${now} AND ends_at > ${now} GROUP BY template_id`);
  const trained = new Map(active.map((r) => [Number(r.template_id), Number(r.quantity)]));
  let bonus = 0;
  for (const item of units) {
    const quantity = Math.min(item.quantity, trained.get(item.templateId) ?? 0);
    if (quantity <= 0) continue;
    const p = computePower([{ ...item, quantity }], weights, { manpowerFactor, fortificationLevel });
    // Some offensive units carry no separate defense score; their actual attack
    // strength is the fallback so their training has an observable defense effect.
    bonus += 0.2 * Math.max(p.defensePower, p.attackPower * (1 + Math.max(0, fortificationLevel) * 0.02));
  }
  return Math.round(bonus * 100) / 100;
}
