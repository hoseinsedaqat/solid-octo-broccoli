-- Pack definitions are game configuration. Silver and economy remain disabled
-- until the manager explicitly supplies real content; no fictional defaults.
CREATE TABLE admin_packs (
  pack_key TEXT PRIMARY KEY,
  name_fa TEXT NOT NULL,
  image_url TEXT,
  price_toman INTEGER CHECK (price_toman IS NULL OR price_toman >= 0),
  money INTEGER NOT NULL DEFAULT 0 CHECK (money >= 0),
  equipment_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(equipment_json) AND json_type(equipment_json) = 'array'),
  configured INTEGER NOT NULL DEFAULT 0 CHECK (configured IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1,
  update_token TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
INSERT INTO admin_packs (pack_key, name_fa, price_toman, money, equipment_json, configured, created_at, updated_at) VALUES
 ('gold', 'پک طلایی', NULL, 500000000, '[{"code":"df41","quantity":100},{"code":"altay","quantity":30},{"code":"su57","quantity":30},{"code":"electronics_factory","quantity":10},{"code":"ar3","quantity":150},{"code":"arrow3","quantity":80},{"code":"arleigh_burke","quantity":5},{"code":"ka52","quantity":30},{"code":"bayraktar_tb2","quantity":40},{"code":"kilo_class","quantity":15},{"code":"kalibr","quantity":50},{"code":"tu160","quantity":10}]', 1, unixepoch(), unixepoch()),
 ('silver', 'پک نقره‌ای', NULL, 0, '[]', 0, unixepoch(), unixepoch()),
 ('economy', 'پک اقتصادی', NULL, 0, '[]', 0, unixepoch(), unixepoch());

-- These two aircraft were not present in the old catalogue. Existing worlds
-- get them here; new worlds receive the identical definitions in the seed.
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, description, is_active, is_for_sale)
 SELECT id, 'ka52', 'Ka-52', 'فروند', NULL, 'بالگرد رزمی پک طلایی', 1, 0 FROM equipment_categories WHERE key = 'helicopters';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, description, is_active, is_for_sale)
 SELECT id, 'tu160', 'Tu-160', 'فروند', NULL, 'هواپیمای رزمی پک طلایی', 1, 0 FROM equipment_categories WHERE key = 'fighters';

-- Each delivery stores an immutable snapshot and a private-notice outbox.
CREATE TABLE admin_pack_deliveries (
  id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  recipient_user_id INTEGER NOT NULL REFERENCES users(id),
  recipient_telegram_id INTEGER NOT NULL,
  admin_user_id INTEGER NOT NULL REFERENCES users(id),
  admin_telegram_id INTEGER NOT NULL,
  request_token TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  pack_version INTEGER NOT NULL,
  pack_name TEXT NOT NULL,
  nation_name TEXT NOT NULL,
  nation_flag TEXT NOT NULL,
  image_url TEXT,
  price_toman INTEGER,
  money INTEGER NOT NULL CHECK (money >= 0),
  equipment_json TEXT NOT NULL CHECK (json_valid(equipment_json)),
  created_at INTEGER NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending','sending','delivered','unknown')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_claim TEXT,
  delivery_claimed_at INTEGER,
  delivery_next_at INTEGER NOT NULL,
  delivery_error TEXT,
  delivery_message_id INTEGER,
  image_delivered INTEGER NOT NULL DEFAULT 0 CHECK (image_delivered IN (0,1)),
  UNIQUE (admin_user_id, request_token)
);
CREATE INDEX ix_admin_pack_deliveries_nation ON admin_pack_deliveries (nation_id, created_at DESC);
CREATE INDEX ix_admin_pack_notice ON admin_pack_deliveries (delivery_status, delivery_next_at, created_at);
