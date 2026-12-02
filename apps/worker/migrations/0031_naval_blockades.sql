-- A blockade reserves real fleet quantities without deleting them. Its expiry
-- is an epoch timestamp, so it is independent of the worker or phone restart.
CREATE TABLE naval_blockades (
  id TEXT PRIMARY KEY,
  attacker_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  target_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  attacker_user_id INTEGER NOT NULL REFERENCES users(id),
  target_user_id INTEGER NOT NULL REFERENCES users(id),
  attacker_name TEXT NOT NULL,
  attacker_flag TEXT NOT NULL,
  target_name TEXT NOT NULL,
  target_flag TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','defeated','negotiated','expired')),
  request_token TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  ended_at INTEGER,
  action_key TEXT,
  attack_power REAL NOT NULL CHECK (attack_power >= 0),
  last_defense_power REAL,
  last_outcome TEXT,
  CHECK (attacker_nation_id <> target_nation_id),
  UNIQUE (attacker_nation_id, request_token)
);
CREATE UNIQUE INDEX ux_active_blockade_pair ON naval_blockades(attacker_nation_id,target_nation_id) WHERE status='active';
CREATE INDEX ix_blockade_expiry ON naval_blockades(status,ends_at);
CREATE INDEX ix_blockade_target ON naval_blockades(target_nation_id,status,ends_at);

CREATE TABLE naval_blockade_forces (
  id TEXT PRIMARY KEY,
  blockade_id TEXT NOT NULL REFERENCES naval_blockades(id) ON DELETE CASCADE,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id),
  template_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('attacker','ally','fleet','air')),
  original_quantity INTEGER NOT NULL CHECK (original_quantity > 0),
  remaining INTEGER NOT NULL CHECK (remaining >= 0),
  losses INTEGER NOT NULL DEFAULT 0 CHECK (losses >= 0),
  unit_power REAL NOT NULL CHECK (unit_power > 0),
  added_at INTEGER NOT NULL,
  CHECK (remaining + losses <= original_quantity)
);
CREATE INDEX ix_blockade_forces ON naval_blockade_forces(nation_id,template_id,blockade_id);
CREATE VIEW active_blockade_reservations AS
  SELECT f.nation_id,f.template_id,SUM(f.remaining) AS quantity FROM naval_blockade_forces f
  JOIN naval_blockades b ON b.id=f.blockade_id
  WHERE b.status='active' AND b.ends_at>unixepoch() AND f.remaining>0
  GROUP BY f.nation_id,f.template_id;

-- Losses may consume deployed units, but deployments must never overlap the
-- surviving exercise/blockade reservations after the inventory shrinks.
DROP TRIGGER IF EXISTS trg_deployed_inventory_update;
CREATE TRIGGER trg_deployed_inventory_update AFTER UPDATE OF quantity ON nation_inventory
BEGIN
  UPDATE nation_deployed SET quantity = MIN(quantity, MAX(0, NEW.quantity
    - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=NEW.nation_id AND e.template_id=NEW.template_id AND e.ends_at>unixepoch()),0)
    - COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id),0)))
  WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id;
END;
UPDATE nation_deployed SET quantity = MIN(quantity, MAX(0,
  COALESCE((SELECT i.quantity FROM nation_inventory i WHERE i.nation_id=nation_deployed.nation_id AND i.template_id=nation_deployed.template_id),0)
  - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=nation_deployed.nation_id AND e.template_id=nation_deployed.template_id AND e.ends_at>unixepoch()),0)
  - COALESCE((SELECT quantity FROM active_blockade_reservations b WHERE b.nation_id=nation_deployed.nation_id AND b.template_id=nation_deployed.template_id),0)));

CREATE TABLE naval_blockade_aid_requests (
  id TEXT PRIMARY KEY,
  blockade_id TEXT NOT NULL REFERENCES naval_blockades(id) ON DELETE CASCADE,
  requester_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  ally_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  ally_user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','cancelled')),
  created_at INTEGER NOT NULL,
  handled_at INTEGER,
  action_key TEXT,
  response_token TEXT,
  CHECK (requester_nation_id <> ally_nation_id)
);
CREATE UNIQUE INDEX ux_blockade_aid_once ON naval_blockade_aid_requests(blockade_id,ally_nation_id);
CREATE UNIQUE INDEX ux_blockade_aid_token ON naval_blockade_aid_requests(ally_nation_id,response_token) WHERE response_token IS NOT NULL;

CREATE TABLE naval_blockade_negotiations (
  id TEXT PRIMARY KEY,
  blockade_id TEXT NOT NULL REFERENCES naval_blockades(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','cancelled')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  handled_by INTEGER REFERENCES users(id),
  handled_at INTEGER,
  action_key TEXT
);
CREATE UNIQUE INDEX ux_blockade_negotiation_once ON naval_blockade_negotiations(blockade_id);

CREATE TABLE naval_blockade_battles (
  id TEXT PRIMARY KEY,
  blockade_id TEXT NOT NULL REFERENCES naval_blockades(id) ON DELETE CASCADE,
  target_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  defense_kind TEXT NOT NULL CHECK (defense_kind IN ('fleet','air')),
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  attack_power REAL NOT NULL,
  defense_power REAL NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('lifted','held')),
  losses_json TEXT NOT NULL CHECK (json_valid(losses_json)),
  request_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (target_nation_id,request_token)
);

-- A common backstop protects all inventory consumers, including old admin,
-- disaster and combat paths. Actual blockade losses release their reservation
-- first, then subtract real inventory in the same D1 transaction.
CREATE TRIGGER trg_reserved_equipment_update BEFORE UPDATE OF quantity ON nation_inventory
WHEN NEW.quantity < COALESCE((SELECT SUM(quantity) FROM military_exercises WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id AND ends_at>unixepoch()),0)
                   + COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id),0)
  AND EXISTS (SELECT 1 FROM nations WHERE id=NEW.nation_id AND status <> 'dissolved')
BEGIN
  SELECT RAISE(ABORT, 'equipment_reserved');
END;
CREATE TRIGGER trg_reserved_equipment_delete BEFORE DELETE ON nation_inventory
WHEN (COALESCE((SELECT SUM(quantity) FROM military_exercises WHERE nation_id=OLD.nation_id AND template_id=OLD.template_id AND ends_at>unixepoch()),0)
      + COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=OLD.nation_id AND template_id=OLD.template_id),0)) > 0
  AND EXISTS (SELECT 1 FROM nations WHERE id=OLD.nation_id AND status <> 'dissolved')
BEGIN
  SELECT RAISE(ABORT, 'equipment_reserved');
END;
