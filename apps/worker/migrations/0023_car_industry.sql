-- Four car lines. Stock is stored in nation_inventory under the matching
-- equipment template, so sales and land operations consume the same units.
CREATE TABLE car_models (
  model_key TEXT PRIMARY KEY,
  template_code TEXT NOT NULL UNIQUE,
  name_fa TEXT NOT NULL,
  emoji TEXT NOT NULL,
  initial_cost INTEGER NOT NULL CHECK (initial_cost > 0),
  daily_per_level INTEGER NOT NULL CHECK (daily_per_level > 0),
  sell_price INTEGER NOT NULL CHECK (sell_price > 0),
  min_price INTEGER NOT NULL CHECK (min_price > 0),
  max_price INTEGER NOT NULL CHECK (max_price >= min_price),
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
INSERT INTO car_models (model_key, template_code, name_fa, emoji, initial_cost, daily_per_level, sell_price, min_price, max_price) VALUES
 ('peugeot', 'car_peugeot', 'پژو', '🚙', 1000000, 10, 2000, 500, 20000),
 ('pride', 'car_pride', 'پراید', '🚘', 700000, 12, 1500, 400, 15000),
 ('lambo', 'car_lamborghini', 'لامبورگینی', '🏎️', 3000000, 4, 9000, 2000, 90000),
 ('benz', 'car_mercedes', 'مرسدس بنز', '🚗', 2000000, 6, 5000, 1000, 50000);

CREATE TABLE nation_car_lines (
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  model_key TEXT NOT NULL REFERENCES car_models(model_key),
  level INTEGER NOT NULL DEFAULT 0 CHECK (level BETWEEN 0 AND 10),
  anchor_at INTEGER NOT NULL,
  last_cycle INTEGER NOT NULL DEFAULT 0 CHECK (last_cycle >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (nation_id, model_key)
);
CREATE INDEX ix_car_lines_due ON nation_car_lines (level, anchor_at, last_cycle);

CREATE TABLE car_production_runs (
  run_id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  model_key TEXT NOT NULL REFERENCES car_models(model_key),
  first_cycle INTEGER NOT NULL,
  last_cycle INTEGER NOT NULL CHECK (last_cycle >= first_cycle),
  level INTEGER NOT NULL CHECK (level BETWEEN 1 AND 10),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  created_at INTEGER NOT NULL,
  UNIQUE (nation_id, model_key, first_cycle)
);

CREATE TABLE car_trades (
  trade_id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  model_key TEXT NOT NULL REFERENCES car_models(model_key),
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price INTEGER NOT NULL CHECK (unit_price > 0),
  total INTEGER NOT NULL CHECK (total > 0),
  ledger_key TEXT NOT NULL UNIQUE,
  nation_name TEXT NOT NULL,
  nation_flag TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','delivered','unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  message_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ix_car_trades_delivery ON car_trades (status, next_attempt_at, created_at);

CREATE TABLE car_price_events (
  event_id TEXT PRIMARY KEY,
  cycle_slot INTEGER UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('auto','admin')),
  expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
  stored_count INTEGER NOT NULL CHECK (stored_count = expected_count),
  created_at INTEGER NOT NULL
);
CREATE TABLE car_price_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  model_key TEXT NOT NULL REFERENCES car_models(model_key),
  old_price INTEGER NOT NULL,
  new_price INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (event_id, model_key)
);

-- Populated upgrades already have the apc category. Fresh installs create the
-- same templates in the idempotent seed after the standard starter IDs exist.
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'car_peugeot', 'پژو', 'دستگاه', NULL, 2, 1, 'خودروی تولیدشده؛ قابل استفاده در عملیات زمینی', 1, 0 FROM equipment_categories WHERE key='apc';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'car_pride', 'پراید', 'دستگاه', NULL, 2, 1, 'خودروی تولیدشده؛ قابل استفاده در عملیات زمینی', 1, 0 FROM equipment_categories WHERE key='apc';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'car_lamborghini', 'لامبورگینی', 'دستگاه', NULL, 2, 1, 'خودروی تولیدشده؛ قابل استفاده در عملیات زمینی', 1, 0 FROM equipment_categories WHERE key='apc';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'car_mercedes', 'مرسدس بنز', 'دستگاه', NULL, 2, 1, 'خودروی تولیدشده؛ قابل استفاده در عملیات زمینی', 1, 0 FROM equipment_categories WHERE key='apc';
