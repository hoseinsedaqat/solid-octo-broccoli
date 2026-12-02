-- Legacy production now reserves cash and creates the order in one D1 batch.
-- Nullable keys leave all existing, already-created orders unchanged.
ALTER TABLE nation_production_orders ADD COLUMN request_id TEXT;
ALTER TABLE nation_production_orders ADD COLUMN claim_key TEXT;
CREATE UNIQUE INDEX ux_production_request ON nation_production_orders(nation_id, request_id) WHERE request_id IS NOT NULL;

-- One immutable record per factory upgrade and client request.
CREATE TABLE industry_factory_upgrades (
  id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id),
  request_id TEXT NOT NULL,
  from_level INTEGER NOT NULL CHECK (from_level BETWEEN 1 AND 9),
  to_level INTEGER NOT NULL CHECK (to_level = from_level + 1),
  cost INTEGER NOT NULL CHECK (cost > 0),
  created_at INTEGER NOT NULL,
  UNIQUE (nation_id, request_id)
);

-- Durable round/finalization markers make a failed battle retryable without
-- leaving a report, loss or indemnity partially committed.
ALTER TABLE wars ADD COLUMN round_key TEXT;
ALTER TABLE wars ADD COLUMN finalize_pending INTEGER NOT NULL DEFAULT 0 CHECK (finalize_pending IN (0,1));
ALTER TABLE wars ADD COLUMN finalize_key TEXT;
ALTER TABLE missile_strikes ADD COLUMN settlement_key TEXT;
-- Tie a sanction settlement and both sides of its compensation to one claim.
ALTER TABLE sanction_contracts ADD COLUMN settlement_key TEXT;

-- Active attacking plans must not also be allocated to a blockade defense,
-- deployment or sale. Legacy wars without a plan commit the whole inventory.
CREATE VIEW active_war_commitment_rows AS
  SELECT w.id AS war_id, w.attacker_nation_id AS nation_id,
    CAST(CASE WHEN json_valid(p.value) THEN json_extract(p.value, '$.templateId') END AS INTEGER) AS template_id,
    MAX(0, CAST(CASE WHEN json_valid(p.value) THEN json_extract(p.value, '$.quantity') END AS INTEGER)) AS quantity
  FROM wars w, json_each(CASE WHEN json_valid(COALESCE(w.attack_plan_remaining,w.attack_plan))
    THEN COALESCE(w.attack_plan_remaining,w.attack_plan) ELSE '[]' END) p
  WHERE w.status IN ('accepted','active','peace_requested')
    AND json_type(CASE WHEN json_valid(COALESCE(w.attack_plan_remaining,w.attack_plan))
      THEN COALESCE(w.attack_plan_remaining,w.attack_plan) ELSE '[]' END) = 'array'
  UNION ALL
  SELECT w.id, w.attacker_nation_id, i.template_id, i.quantity
  FROM wars w JOIN nation_inventory i ON i.nation_id = w.attacker_nation_id
  WHERE w.status IN ('accepted','active','peace_requested')
    AND (COALESCE(w.attack_plan_remaining,w.attack_plan) IS NULL
      OR NOT json_valid(COALESCE(w.attack_plan_remaining,w.attack_plan))
      OR json_type(CASE WHEN json_valid(COALESCE(w.attack_plan_remaining,w.attack_plan))
        THEN COALESCE(w.attack_plan_remaining,w.attack_plan) ELSE '[]' END) <> 'array')
;

CREATE VIEW active_war_commitments AS
  SELECT nation_id, template_id, SUM(quantity) AS quantity FROM active_war_commitment_rows
  WHERE template_id IS NOT NULL AND quantity > 0 GROUP BY nation_id, template_id;

-- Last line of defence for every older inventory consumer. War rounds first
-- reduce their committed plan in the same batch; finalization first ends the
-- war. Deletion of a dissolved/deleted nation remains possible.
DROP TRIGGER IF EXISTS trg_reserved_equipment_update;
CREATE TRIGGER trg_reserved_equipment_update BEFORE UPDATE OF quantity ON nation_inventory
WHEN NEW.quantity < COALESCE((SELECT SUM(quantity) FROM military_exercises WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id AND ends_at>unixepoch()),0)
  + COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id),0)
  + COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id),0)
  AND NEW.quantity < OLD.quantity
  AND EXISTS (SELECT 1 FROM nations WHERE id=NEW.nation_id AND status <> 'dissolved')
BEGIN
  SELECT RAISE(ABORT, 'equipment_reserved');
END;
DROP TRIGGER IF EXISTS trg_reserved_equipment_delete;
CREATE TRIGGER trg_reserved_equipment_delete BEFORE DELETE ON nation_inventory
WHEN (COALESCE((SELECT SUM(quantity) FROM military_exercises WHERE nation_id=OLD.nation_id AND template_id=OLD.template_id AND ends_at>unixepoch()),0)
  + COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=OLD.nation_id AND template_id=OLD.template_id),0)
  + COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=OLD.nation_id AND template_id=OLD.template_id),0)) > 0
  AND EXISTS (SELECT 1 FROM nations WHERE id=OLD.nation_id AND status <> 'dissolved')
BEGIN
  SELECT RAISE(ABORT, 'equipment_reserved');
END;
DROP TRIGGER IF EXISTS trg_deployed_inventory_update;
CREATE TRIGGER trg_deployed_inventory_update AFTER UPDATE OF quantity ON nation_inventory
BEGIN
  UPDATE nation_deployed SET quantity = MIN(quantity, MAX(0, NEW.quantity
    - COALESCE((SELECT SUM(e.quantity) FROM military_exercises e WHERE e.nation_id=NEW.nation_id AND e.template_id=NEW.template_id AND e.ends_at>unixepoch()),0)
    - COALESCE((SELECT quantity FROM active_blockade_reservations WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id),0)
    - COALESCE((SELECT quantity FROM active_war_commitments WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id),0)))
  WHERE nation_id=NEW.nation_id AND template_id=NEW.template_id;
END;
