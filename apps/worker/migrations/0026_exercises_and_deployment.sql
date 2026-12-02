-- Deployed units are a reservation within inventory, not an extra copy.
-- Clamp old over-allocations and preserve that invariant when units are lost.
UPDATE nation_deployed SET quantity = MIN(quantity, COALESCE((SELECT i.quantity FROM nation_inventory i
  WHERE i.nation_id = nation_deployed.nation_id AND i.template_id = nation_deployed.template_id), 0));
CREATE TRIGGER trg_deployed_inventory_update AFTER UPDATE OF quantity ON nation_inventory
BEGIN
  UPDATE nation_deployed SET quantity = MIN(quantity, MAX(NEW.quantity, 0))
  WHERE nation_id = NEW.nation_id AND template_id = NEW.template_id AND quantity > MAX(NEW.quantity, 0);
END;
CREATE TRIGGER trg_deployed_inventory_delete AFTER DELETE ON nation_inventory
BEGIN
  UPDATE nation_deployed SET quantity = 0 WHERE nation_id = OLD.nation_id AND template_id = OLD.template_id;
END;

-- A real quantity of one equipment type is reserved for eight hours without
-- deleting it. The 20% bonus has the same expiry, as explicitly requested.
CREATE TABLE military_exercises (
  id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('land','air','naval')),
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id),
  template_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  fuel_used INTEGER NOT NULL CHECK (fuel_used > 0),
  bonus_percent INTEGER NOT NULL DEFAULT 20 CHECK (bonus_percent = 20),
  nation_name TEXT NOT NULL,
  nation_flag TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at = starts_at + 28800),
  request_token TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending','sending','delivered','unknown')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_claim TEXT,
  delivery_claimed_at INTEGER,
  delivery_next_at INTEGER NOT NULL,
  delivery_error TEXT,
  delivery_message_id INTEGER,
  UNIQUE (nation_id, request_token)
);
CREATE INDEX ix_exercise_lock ON military_exercises (nation_id, template_id, ends_at);
CREATE INDEX ix_exercise_delivery ON military_exercises (delivery_status, delivery_next_at, starts_at);
