import type { Db } from '../core/db';
import { sql } from '../core/sql';
import { ApiError } from '../core/errors';
import { faDateLong, faTimeShort, nowSeconds } from '../core/format';
import { uuid } from '../core/ids';
import { TelegramApi, escapeHtml } from '../bot/telegram';
import type { Env } from '../types';

const MAX = Number.MAX_SAFE_INTEGER;
export interface PackEquipment { code: string; quantity: number }
export interface PackInput { name: string; priceToman: number | null; money: number; imageUrl: string | null; equipment: PackEquipment[] }
export interface PackRow {
  pack_key: string; name_fa: string; image_url: string | null; price_toman: number | null; money: number;
  equipment_json: string; configured: number; version: number; update_token?: string | null;
}
export function validatePack(raw: unknown): PackInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw ApiError.validation('ساختار پک باید یک شیء باشد.');
  const r = raw as Record<string, unknown>;
  const name = typeof r.name === 'string' ? r.name.trim() : '';
  if (name.length < 2 || name.length > 60) throw ApiError.validation('نام پک باید ۲ تا ۶۰ نویسه باشد.');
  const money = Number(r.money ?? 0);
  const price = r.priceToman === null || r.priceToman === undefined ? null : Number(r.priceToman);
  if (!Number.isSafeInteger(money) || money < 0 || money > MAX || (price !== null && (!Number.isSafeInteger(price) || price < 0 || price > MAX))) throw ApiError.validation('مبلغ پک یا قیمت تومان معتبر نیست.');
  const image = r.imageUrl === null || r.imageUrl === undefined || r.imageUrl === '' ? null : String(r.imageUrl).trim();
  if (image) {
    try { const parsed = new URL(image); if (parsed.protocol !== 'https:' || image.length > 1000) throw new Error(); }
    catch { throw ApiError.validation('نشانی تصویر باید یک URL معتبر HTTPS باشد.'); }
  }
  if (!Array.isArray(r.equipment) || r.equipment.length > 60) throw ApiError.validation('تجهیزات باید فهرستی با حداکثر ۶۰ قلم باشند.');
  const equipment: PackEquipment[] = []; const codes = new Set<string>();
  for (const obj of r.equipment) {
    if (!obj || typeof obj !== 'object') throw ApiError.validation('قلم تجهیزات معتبر نیست.');
    const e = obj as Record<string, unknown>; const code = String(e.code ?? '').trim(); const quantity = Number(e.quantity);
    if (!/^[a-z0-9_]{1,60}$/.test(code) || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000 || codes.has(code)) throw ApiError.validation('کد یا تعداد تجهیزات معتبر نیست یا تکراری است.');
    codes.add(code); equipment.push({ code, quantity });
  }
  if (!money && !equipment.length) throw ApiError.validation('پک باید دست‌کم پول یا یک قلم تجهیزات واقعی داشته باشد.');
  return { name, priceToman: price, money, imageUrl: image, equipment };
}

export async function packDetails(db: Db, key: string) {
  const pack = await db.first<PackRow>(sql`SELECT * FROM admin_packs WHERE pack_key = ${key}`);
  if (!pack) throw ApiError.notFound('پک یافت نشد.');
  const raw = JSON.parse(pack.equipment_json) as PackEquipment[];
  const items = await db.all<{ code: string; name_fa: string; quantity: number; active: number }>(sql`SELECT json_extract(j.value,'$.code') AS code,
    COALESCE(t.name_fa, json_extract(j.value,'$.code')) AS name_fa, json_extract(j.value,'$.quantity') AS quantity, COALESCE(t.is_active, 0) AS active
    FROM json_each(${pack.equipment_json}) j LEFT JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')`);
  return { ...pack, money: Number(pack.money), version: Number(pack.version), configured: Number(pack.configured) === 1,
    items: items.map((i) => ({ ...i, quantity: Number(i.quantity), active: Number(i.active) === 1 })), raw };
}

/** Save a validated revision only if the original config and preview are unchanged. */
export async function savePack(db: Db, actor: { userId: number; telegramId: number }, key: string, expectedVersion: number, input: PackInput, token: string, now = nowSeconds()) {
  if (!/^[a-z0-9_]{1,40}$/.test(key) || !/^[a-z0-9]{16}$/.test(token) || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw ApiError.validation('پیش‌نمایش نامعتبر است.');
  const valid = validatePack(input); const json = JSON.stringify(valid.equipment); const attempt = uuid();
  // Draft fields are compared to server-parsed, canonical data so a forged
  // request cannot substitute content after the administrator's preview.
  const statements = [
    expectedVersion === 0
      ? sql`INSERT INTO admin_packs (pack_key, name_fa, image_url, price_toman, money, equipment_json, configured, version, update_token, created_at, updated_at)
        SELECT ${key}, ${valid.name}, ${valid.imageUrl}, ${valid.priceToman}, ${valid.money}, ${json}, 1, 1, ${attempt}, ${now}, ${now}
        WHERE NOT EXISTS (SELECT 1 FROM admin_packs WHERE pack_key = ${key})
          AND NOT EXISTS (SELECT 1 FROM json_each(${json}) j LEFT JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')
            WHERE t.id IS NULL OR t.is_active <> 1)
          AND (SELECT COALESCE(SUM(LENGTH(t.name_fa) + 32), 0) FROM json_each(${json}) j JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')) <= 3000
          AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.state = 'pack:edit_confirm'
            AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token') = ${token}
            AND json_extract(f.data,'$.key') = ${key} AND json_extract(f.data,'$.expectedVersion') = 0 AND json_extract(f.data,'$.canonical') = ${JSON.stringify(valid)}) RETURNING pack_key`
      : sql`UPDATE admin_packs SET name_fa = ${valid.name}, image_url = ${valid.imageUrl}, price_toman = ${valid.priceToman}, money = ${valid.money},
          equipment_json = ${json}, configured = 1, version = version + 1, update_token = ${attempt}, updated_at = ${now}
        WHERE pack_key = ${key} AND version = ${expectedVersion}
          AND NOT EXISTS (SELECT 1 FROM json_each(${json}) j LEFT JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')
            WHERE t.id IS NULL OR t.is_active <> 1)
          AND (SELECT COALESCE(SUM(LENGTH(t.name_fa) + 32), 0) FROM json_each(${json}) j JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')) <= 3000
          AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.state = 'pack:edit_confirm'
            AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token') = ${token}
            AND json_extract(f.data,'$.key') = ${key} AND json_extract(f.data,'$.expectedVersion') = ${expectedVersion} AND json_extract(f.data,'$.canonical') = ${JSON.stringify(valid)}) RETURNING pack_key`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, 'pack.configure', 'pack', json_object('key', pack_key, 'version', version, 'name', name_fa), ${now}
      FROM admin_packs WHERE pack_key = ${key} AND update_token = ${attempt}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'pack:edit_confirm' AND json_valid(data)
      AND json_extract(data,'$.token') = ${token} AND EXISTS (SELECT 1 FROM admin_packs WHERE pack_key = ${key} AND update_token = ${attempt})`,
  ];
  const res = await db.batch(statements);
  if (!res[0]?.results?.length) throw ApiError.conflict('پیش‌نمایش، نسخهٔ پک یا تجهیزات تغییر کرده است.');
  return packDetails(db, key);
}

/** The target, owner, version, complete item list, balances and draft are rechecked at commit. */
export async function sendPack(db: Db, env: Env, actor: { userId: number; telegramId: number }, key: string, version: number, nationId: number, token: string, now = nowSeconds()) {
  if (!/^[a-z0-9_]{1,40}$/.test(key) || !/^[a-z0-9]{16}$/.test(token) || !Number.isSafeInteger(nationId) || nationId <= 0 || !Number.isSafeInteger(version) || version <= 0) throw ApiError.validation('درخواست ارسال پک معتبر نیست.');
  const id = uuid(); const ledger = `pack:${id}`;
  const res = await db.batch([
    sql`INSERT OR IGNORE INTO admin_pack_deliveries (id, nation_id, recipient_user_id, recipient_telegram_id, admin_user_id, admin_telegram_id, request_token,
      pack_key, pack_version, pack_name, nation_name, nation_flag, image_url, price_toman, money, equipment_json, created_at, delivery_next_at)
      SELECT ${id}, n.id, u.id, u.telegram_user_id, ${actor.userId}, ${actor.telegramId}, ${token}, p.pack_key, p.version, p.name_fa, n.name, n.flag,
        p.image_url, p.price_toman, p.money,
        (SELECT json_group_array(json_object('code', json_extract(j.value,'$.code'), 'quantity', json_extract(j.value,'$.quantity'), 'name', t.name_fa))
          FROM json_each(p.equipment_json) j JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')), ${now}, ${now}
      FROM admin_packs p JOIN nations n ON n.id = ${nationId} JOIN users u ON u.id = n.owner_user_id
      WHERE p.pack_key = ${key} AND p.version = ${version} AND p.configured = 1 AND n.status NOT IN ('dissolved','banned') AND u.status = 'active'
        AND n.treasury + p.money <= ${MAX}
        AND NOT EXISTS (SELECT 1 FROM json_each(p.equipment_json) j LEFT JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')
          WHERE t.id IS NULL OR t.is_active <> 1 OR CAST(json_extract(j.value,'$.quantity') AS INTEGER) < 1)
        AND (SELECT COALESCE(SUM(LENGTH(t.name_fa) + 32), 0) FROM json_each(p.equipment_json) j JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')) <= 3000
        AND EXISTS (SELECT 1 FROM bot_flow_states f WHERE f.user_id = ${actor.userId} AND f.state = 'pack:send_confirm'
          AND (f.expires_at IS NULL OR f.expires_at > ${now}) AND json_valid(f.data) AND json_extract(f.data,'$.token') = ${token}
          AND json_extract(f.data,'$.key') = p.pack_key AND json_extract(f.data,'$.version') = p.version AND json_extract(f.data,'$.nationId') = n.id
          AND json_extract(f.data,'$.ownerId') = n.owner_user_id AND json_extract(f.data,'$.recipientTelegramId') = u.telegram_user_id)
      RETURNING id`,
    sql`INSERT INTO transactions (uuid, nation_id, type, amount, balance_before, balance_after, currency, idempotency_key, reference_type, reason, created_by_user_id, meta, created_at)
      SELECT ${uuid()}, n.id, 'admin_credit', d.money, n.treasury, n.treasury + d.money, 'coin', ${ledger}, 'admin_pack',
        'واریز پک ' || d.pack_name, ${actor.userId}, json_object('deliveryId', d.id, 'packKey', d.pack_key), ${now}
      FROM admin_pack_deliveries d JOIN nations n ON n.id = d.nation_id WHERE d.id = ${id} AND d.money > 0`,
    sql`UPDATE nations SET treasury = treasury + (SELECT money FROM admin_pack_deliveries WHERE id = ${id}), updated_at = ${now}
      WHERE id = ${nationId} AND EXISTS (SELECT 1 FROM admin_pack_deliveries WHERE id = ${id})`,
    sql`INSERT INTO nation_inventory (nation_id, template_id, quantity, created_at, updated_at)
      SELECT d.nation_id, t.id, CAST(json_extract(j.value,'$.quantity') AS INTEGER), ${now}, ${now}
      FROM admin_pack_deliveries d JOIN json_each(d.equipment_json) j JOIN equipment_templates t ON t.code = json_extract(j.value,'$.code')
      WHERE d.id = ${id} ON CONFLICT (nation_id, template_id) DO UPDATE SET quantity = nation_inventory.quantity + excluded.quantity, updated_at = excluded.updated_at`,
    sql`UPDATE nation_economy SET total_income = total_income + (SELECT money FROM admin_pack_deliveries WHERE id = ${id}), updated_at = ${now}
      WHERE nation_id = ${nationId} AND EXISTS (SELECT 1 FROM admin_pack_deliveries WHERE id = ${id})`,
    sql`INSERT INTO notifications (nation_id, user_id, kind, title, body, data, is_read, created_at)
      SELECT nation_id, recipient_user_id, 'reward', '🎁 پک دریافت شد', 'پک ' || pack_name || ' با پول و تجهیزات ثبت‌شده به کشورتان افزوده شد.',
        json_object('packDeliveryId', id), 0, ${now} FROM admin_pack_deliveries WHERE id = ${id}`,
    sql`INSERT INTO audit_logs (actor_user_id, actor_telegram_id, action, target_type, target_id, after_json, created_at)
      SELECT ${actor.userId}, ${actor.telegramId}, 'pack.send', 'nation', nation_id,
        json_object('deliveryId', id, 'packKey', pack_key, 'recipientUserId', recipient_user_id, 'money', money, 'equipment', json(equipment_json)), ${now}
      FROM admin_pack_deliveries WHERE id = ${id}`,
    sql`DELETE FROM bot_flow_states WHERE user_id = ${actor.userId} AND state = 'pack:send_confirm' AND json_valid(data)
      AND json_extract(data,'$.token') = ${token} AND EXISTS (SELECT 1 FROM admin_pack_deliveries WHERE id = ${id})`,
  ]);
  if (!res[0]?.results?.length) {
    const old = await db.first<{ id: string; pack_key: string; nation_id: number }>(sql`SELECT id, pack_key, nation_id FROM admin_pack_deliveries WHERE admin_user_id = ${actor.userId} AND request_token = ${token}`);
    if (old && old.pack_key === key && Number(old.nation_id) === nationId) return { id: old.id, replay: true };
    throw ApiError.conflict('کشور، مالک، نسخهٔ پک، موجودی یا پیش‌نمایش تغییر کرده است.');
  }
  try { await deliverPackNotice(db, env, id, now); } catch (err) { console.error('[pack] private notice queued', err instanceof Error ? err.message : err); }
  return { id, replay: false };
}

export async function deliverPackNotice(db: Db, env: Env, id: string, now = nowSeconds()): Promise<'pending' | 'delivered' | 'unknown'> {
  if (!env.BOT_TOKEN) return 'pending';
  const claim = uuid();
  const row = await db.first<{ recipient_telegram_id: number; pack_name: string; nation_name: string; image_url: string | null; money: number; equipment_json: string; created_at: number; delivery_attempts: number; image_delivered: number }>(
    sql`UPDATE admin_pack_deliveries SET delivery_status = 'sending', delivery_claim = ${claim}, delivery_claimed_at = ${now}, delivery_attempts = delivery_attempts + 1
      WHERE id = ${id} AND delivery_status = 'pending' AND delivery_next_at <= ${now}
      RETURNING recipient_telegram_id, pack_name, nation_name, image_url, money, equipment_json, created_at, delivery_attempts, image_delivered`,
  );
  if (!row) {
    const current = await db.first<{ delivery_status: string }>(sql`SELECT delivery_status FROM admin_pack_deliveries WHERE id = ${id}`);
    return current?.delivery_status === 'delivered' ? 'delivered' : current?.delivery_status === 'unknown' ? 'unknown' : 'pending';
  }
  const items = JSON.parse(row.equipment_json) as { name: string; quantity: number }[];
  const text = ['🎁 پک برای کشور شما ثبت شد', '', `پک: ${row.pack_name}`, `کشور: ${row.nation_name}`,
    `💵 پول افزوده‌شده: ${Number(row.money).toLocaleString('en-US')} دلار`, '📦 تجهیزات افزوده‌شده:',
    ...(items.length ? items.map((e) => `• ${e.name}: ${Number(e.quantity).toLocaleString('en-US')}`) : ['—']), '',
    `زمان: ${faDateLong(Number(row.created_at))}، ${faTimeShort(Number(row.created_at))} تهران`, `شناسه: ${id}`].join('\n');
  let message: { message_id?: number } | null;
  try {
    const tg = new TelegramApi(env.BOT_TOKEN, env.TELEGRAM_API_BASE);
    // The image is optional and sent only once. The complete, untruncated
    // itemized receipt is always a separate private text message.
    if (row.image_url && !Number(row.image_delivered)) {
      const photo = await tg.sendPhoto(Number(row.recipient_telegram_id), row.image_url, `🎁 ${escapeHtml(row.pack_name)}\nشناسه: ${id}`) as { message_id?: number } | null;
      if (!Number.isSafeInteger(Number(photo?.message_id)) || Number(photo?.message_id) <= 0) throw new Error('missing_photo_message_id');
      await db.run(sql`UPDATE admin_pack_deliveries SET image_delivered = 1 WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status = 'sending'`);
    }
    message = await tg.sendMessage(Number(row.recipient_telegram_id), text, { disablePreview: true, parseMode: 'none' }) as { message_id?: number } | null;
  } catch (err) {
    const payload = (err as { payload?: { ok?: boolean; parameters?: { retry_after?: number } } }).payload;
    const rejected = payload?.ok === false; const status = rejected ? 'pending' : 'unknown';
    const delay = Math.max(Number(payload?.parameters?.retry_after ?? 0) || 0, Math.min(3600, 60 * 2 ** Math.min(Math.max(0, Number(row.delivery_attempts) - 1), 6)));
    await db.run(sql`UPDATE admin_pack_deliveries SET delivery_status = ${status}, delivery_next_at = ${now + delay}, delivery_error = ${rejected ? 'telegram_rejected' : 'transport_unknown'}
      WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status IN ('sending','unknown')`);
    return status;
  }
  const messageId = Number(message?.message_id ?? 0);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) {
    await db.run(sql`UPDATE admin_pack_deliveries SET delivery_status = 'unknown', delivery_error = 'missing_message_id' WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status = 'sending'`);
    return 'unknown';
  }
  await db.run(sql`UPDATE admin_pack_deliveries SET delivery_status = 'delivered', delivery_message_id = ${messageId}, delivery_error = NULL
    WHERE id = ${id} AND delivery_claim = ${claim} AND delivery_status IN ('sending','unknown')`);
  return 'delivered';
}

export async function sweepPackNotices(db: Db, env: Env, now = nowSeconds()) {
  await db.run(sql`UPDATE admin_pack_deliveries SET delivery_status = 'unknown', delivery_error = 'interrupted' WHERE delivery_status = 'sending' AND delivery_claimed_at <= ${now - 300}`);
  if (!env.BOT_TOKEN) return 0;
  const rows = await db.all<{ id: string }>(sql`SELECT id FROM admin_pack_deliveries WHERE delivery_status = 'pending' AND delivery_next_at <= ${now} ORDER BY created_at, id LIMIT 25`);
  for (const row of rows) await deliverPackNotice(db, env, row.id, now);
  return rows.length;
}
