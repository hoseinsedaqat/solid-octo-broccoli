-- Production is enabled from the migration onward, never retroactively for
-- historical cycles whose real inventories were not tracked at the time.
CREATE TABLE resource_production_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  activated_at INTEGER NOT NULL
);
INSERT INTO resource_production_policy (id, activated_at) VALUES (1, unixepoch());

-- A mine can be disabled or re-enabled after a cycle has ended. Retain the
-- historical template activity as well as each nation's historical quantity.
CREATE TABLE resource_template_activity_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id) ON DELETE CASCADE,
  is_active INTEGER NOT NULL CHECK (is_active IN (0,1)),
  effective_at INTEGER NOT NULL
);
CREATE INDEX ix_resource_template_activity ON resource_template_activity_history(template_id, effective_at DESC, id DESC);
INSERT INTO resource_template_activity_history (template_id, is_active, effective_at)
SELECT t.id, t.is_active, unixepoch() FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'mines';
CREATE TRIGGER trg_resource_template_insert AFTER INSERT ON equipment_templates
WHEN EXISTS (SELECT 1 FROM equipment_categories WHERE id = NEW.category_id AND key = 'mines')
BEGIN
  INSERT INTO resource_template_activity_history (template_id, is_active, effective_at) VALUES (NEW.id, NEW.is_active, unixepoch());
END;
CREATE TRIGGER trg_resource_template_update AFTER UPDATE OF is_active ON equipment_templates
WHEN NEW.is_active <> OLD.is_active AND EXISTS (SELECT 1 FROM equipment_categories WHERE id = NEW.category_id AND key = 'mines')
BEGIN
  INSERT INTO resource_template_activity_history (template_id, is_active, effective_at) VALUES (NEW.id, NEW.is_active, unixepoch());
END;

-- Append quantity snapshots for accurate end-of-cycle capacity even when a
-- country buys/sells mines before an overdue cycle is eventually paid.
CREATE TABLE resource_inventory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id),
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  effective_at INTEGER NOT NULL
);
CREATE INDEX ix_resource_inventory_history ON resource_inventory_history(nation_id, template_id, effective_at DESC, id DESC);
INSERT INTO resource_inventory_history (nation_id, template_id, quantity, effective_at)
SELECT i.nation_id, i.template_id, i.quantity, unixepoch() FROM nation_inventory i
JOIN equipment_templates t ON t.id = i.template_id JOIN equipment_categories c ON c.id = t.category_id WHERE c.key = 'mines';
CREATE TRIGGER trg_resource_inventory_insert AFTER INSERT ON nation_inventory
WHEN EXISTS (SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE t.id = NEW.template_id AND c.key = 'mines')
BEGIN
  INSERT INTO resource_inventory_history (nation_id, template_id, quantity, effective_at) VALUES (NEW.nation_id, NEW.template_id, MAX(0, NEW.quantity), unixepoch());
END;
CREATE TRIGGER trg_resource_inventory_update AFTER UPDATE OF quantity ON nation_inventory
WHEN NEW.quantity <> OLD.quantity AND EXISTS (SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE t.id = NEW.template_id AND c.key = 'mines')
BEGIN
  INSERT INTO resource_inventory_history (nation_id, template_id, quantity, effective_at) VALUES (NEW.nation_id, NEW.template_id, MAX(0, NEW.quantity), unixepoch());
END;
CREATE TRIGGER trg_resource_inventory_delete AFTER DELETE ON nation_inventory
WHEN EXISTS (SELECT 1 FROM nations WHERE id = OLD.nation_id)
 AND EXISTS (SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id = t.category_id WHERE t.id = OLD.template_id AND c.key = 'mines')
BEGIN
  INSERT INTO resource_inventory_history (nation_id, template_id, quantity, effective_at) VALUES (OLD.nation_id, OLD.template_id, 0, unixepoch());
END;

CREATE TABLE resource_facility_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  active_wells INTEGER NOT NULL CHECK (active_wells >= 0),
  effective_at INTEGER NOT NULL
);
CREATE INDEX ix_resource_facility_history ON resource_facility_history(nation_id, resource_key, effective_at DESC, id DESC);
INSERT INTO resource_facility_history (nation_id, resource_key, active_wells, effective_at)
SELECT nation_id, resource_key, active_wells, unixepoch() FROM nation_resource_facilities;
CREATE TRIGGER trg_resource_facility_insert AFTER INSERT ON nation_resource_facilities
BEGIN
  INSERT INTO resource_facility_history (nation_id, resource_key, active_wells, effective_at) VALUES (NEW.nation_id, NEW.resource_key, NEW.active_wells, unixepoch());
END;
CREATE TRIGGER trg_resource_facility_update AFTER UPDATE OF active_wells ON nation_resource_facilities WHEN NEW.active_wells <> OLD.active_wells
BEGIN
  INSERT INTO resource_facility_history (nation_id, resource_key, active_wells, effective_at) VALUES (NEW.nation_id, NEW.resource_key, NEW.active_wells, unixepoch());
END;
CREATE TRIGGER trg_resource_facility_delete AFTER DELETE ON nation_resource_facilities
WHEN EXISTS (SELECT 1 FROM nations WHERE id = OLD.nation_id)
BEGIN
  INSERT INTO resource_facility_history (nation_id, resource_key, active_wells, effective_at) VALUES (OLD.nation_id, OLD.resource_key, 0, unixepoch());
END;

-- One row per raw material per credited cycle; same transaction updates stock
-- and reserves, including cycles whose net cash income is zero.
CREATE TABLE revenue_resource_production (
  cycle_id INTEGER NOT NULL REFERENCES revenue_cycles(id) ON DELETE CASCADE,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  capacity INTEGER NOT NULL CHECK (capacity >= 0),
  cycle_end INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (cycle_id, resource_key)
);
CREATE INDEX ix_revenue_resource_nation ON revenue_resource_production(nation_id, cycle_end);

-- Draft snapshots allow one or all nations to be paid at a single confirmed
-- amount, while rejecting changes of owner or membership before confirmation.
CREATE TABLE admin_payouts (
  id TEXT PRIMARY KEY,
  admin_user_id INTEGER NOT NULL REFERENCES users(id),
  admin_telegram_id INTEGER NOT NULL,
  request_token TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('nation','all')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  target_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview','committed','cancelled')),
  attempt_key TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  committed_at INTEGER,
  UNIQUE (admin_user_id, request_token)
);
CREATE TABLE admin_payout_targets (
  payout_id TEXT NOT NULL REFERENCES admin_payouts(id) ON DELETE CASCADE,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  owner_user_id INTEGER NOT NULL REFERENCES users(id),
  telegram_user_id INTEGER NOT NULL,
  nation_name TEXT NOT NULL,
  nation_flag TEXT NOT NULL,
  PRIMARY KEY (payout_id, nation_id)
);
CREATE INDEX ix_admin_payout_history ON admin_payouts(status, committed_at DESC);

-- A resumable, bounded all-nation profit execution. Each participant is
-- advanced against the same cutoff; normal income jobs use identical cycles.
CREATE TABLE global_profit_runs (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL UNIQUE,
  admin_user_id INTEGER NOT NULL REFERENCES users(id),
  admin_telegram_id INTEGER NOT NULL,
  request_token TEXT NOT NULL,
  cutoff INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','ready')),
  participant_count INTEGER NOT NULL DEFAULT 0,
  report_text TEXT,
  report_status TEXT NOT NULL DEFAULT 'pending' CHECK (report_status IN ('pending','sending','delivered','unknown')),
  report_attempts INTEGER NOT NULL DEFAULT 0,
  report_claim TEXT,
  report_claimed_at INTEGER,
  report_next_at INTEGER NOT NULL,
  report_error TEXT,
  report_message_id INTEGER,
  UNIQUE (admin_user_id, request_token)
);
CREATE TABLE global_profit_participants (
  run_id TEXT NOT NULL REFERENCES global_profit_runs(id) ON DELETE CASCADE,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (run_id, nation_id)
);
CREATE INDEX ix_global_profit_pending ON global_profit_participants(run_id, status, next_attempt_at, nation_id);
CREATE INDEX ix_global_profit_report ON global_profit_runs(status, report_status, report_next_at);
