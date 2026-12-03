-- Forward-only: preserve existing buildings, balances, cycles and contracted media income.
-- A level snapshot allows late income cycles to use the building level that was
-- actually completed at that cycle's end. Existing economic buildings were
-- single-level before this migration; no past assets are altered.
CREATE TABLE nation_building_level_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  building_key TEXT NOT NULL,
  level INTEGER NOT NULL CHECK (level >= 0),
  effective_at INTEGER NOT NULL
);
CREATE INDEX ix_building_level_history ON nation_building_level_history(nation_id, building_key, effective_at DESC, id DESC);
INSERT INTO nation_building_level_history (nation_id, building_key, level, effective_at)
SELECT nation_id, building_key, COALESCE(level, 1), built_at FROM nation_buildings;
CREATE TRIGGER trg_building_level_insert AFTER INSERT ON nation_buildings
BEGIN
  INSERT INTO nation_building_level_history (nation_id, building_key, level, effective_at)
  VALUES (NEW.nation_id, NEW.building_key, COALESCE(NEW.level, 1), NEW.built_at);
END;
CREATE TRIGGER trg_building_level_update AFTER UPDATE OF level ON nation_buildings
WHEN NEW.level <> OLD.level
BEGIN
  INSERT INTO nation_building_level_history (nation_id, building_key, level, effective_at)
  VALUES (NEW.nation_id, NEW.building_key, NEW.level, unixepoch());
END;
CREATE TRIGGER trg_building_level_delete AFTER DELETE ON nation_buildings
WHEN EXISTS (SELECT 1 FROM nations WHERE id=OLD.nation_id)
BEGIN
  INSERT INTO nation_building_level_history (nation_id, building_key, level, effective_at)
  VALUES (OLD.nation_id, OLD.building_key, 0, unixepoch());
END;

-- Each paid cycle has its own immutable report and private-delivery outbox.
-- Creating it in the same transaction as the cycle/ledger makes retries safe.
CREATE TABLE revenue_cycle_reports (
  cycle_id INTEGER PRIMARY KEY REFERENCES revenue_cycles(id) ON DELETE CASCADE,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  telegram_user_id INTEGER,
  nation_name TEXT NOT NULL,
  nation_flag TEXT NOT NULL,
  cycle_end INTEGER NOT NULL,
  mine_income INTEGER NOT NULL,
  factory_income INTEGER NOT NULL,
  other_income INTEGER NOT NULL,
  gross_amount INTEGER NOT NULL,
  tax_amount INTEGER NOT NULL,
  maintenance_amount INTEGER NOT NULL,
  net_amount INTEGER NOT NULL,
  treasury_before INTEGER NOT NULL,
  treasury_after INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('none','pending','sending','delivered','unknown','cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX ix_revenue_report_delivery ON revenue_cycle_reports(status, next_attempt_at, cycle_id);
CREATE INDEX ix_revenue_report_nation ON revenue_cycle_reports(nation_id, cycle_end DESC);
