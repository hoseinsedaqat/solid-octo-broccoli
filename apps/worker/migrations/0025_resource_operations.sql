-- Resource operations use an idempotency key supplied by the confirming client.
CREATE TABLE resource_actions (
  id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('extract','sell','refine','import')),
  item_key TEXT NOT NULL,
  partner_key TEXT,
  unit_price INTEGER,
  quantity REAL NOT NULL CHECK (quantity > 0),
  amount INTEGER NOT NULL CHECK (amount >= 0),
  created_at INTEGER NOT NULL,
  UNIQUE (nation_id, request_id)
);
CREATE TABLE nation_resource_facilities (
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL CHECK (resource_key IN ('oil','gas')),
  active_wells INTEGER NOT NULL CHECK (active_wells >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (nation_id, resource_key)
);
-- Existing wells were previously represented only by these default constants.
INSERT OR IGNORE INTO nation_resource_facilities (nation_id, resource_key, active_wells, updated_at)
SELECT id, 'oil', 5, strftime('%s','now') FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resource_facilities (nation_id, resource_key, active_wells, updated_at)
SELECT id, 'gas', 6, strftime('%s','now') FROM nations WHERE status <> 'dissolved';

CREATE TABLE nation_extraction_ops (
  id TEXT PRIMARY KEY REFERENCES resource_actions(id) ON DELETE CASCADE,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  resource_key TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  started_at INTEGER NOT NULL,
  completes_at INTEGER NOT NULL,
  settled_at INTEGER,
  completion_key TEXT UNIQUE
);
CREATE INDEX ix_extraction_due ON nation_extraction_ops (settled_at, completes_at, nation_id);
CREATE UNIQUE INDEX ux_extraction_running ON nation_extraction_ops (nation_id, resource_key) WHERE settled_at IS NULL;

ALTER TABLE nation_refinery_ops ADD COLUMN action_id TEXT REFERENCES resource_actions(id);
ALTER TABLE nation_refinery_ops ADD COLUMN completion_key TEXT;
CREATE UNIQUE INDEX ux_refinery_action ON nation_refinery_ops (action_id) WHERE action_id IS NOT NULL;
CREATE INDEX ix_refinery_due ON nation_refinery_ops (settled_at, completes_at, nation_id);

-- Countries founded after the old resource migration may not have received the
-- standard rows. Preserve every existing quantity; only absent keys are added.
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'oil', 500000, 500000 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'gas', 800000, 800000 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'iron', 300000, 300000 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'gold', 50000, 50000 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'uranium', 2000, 2000 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'diamond', 1000, 1000 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'fuel', 0, 0 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'steel', 0, 0 FROM nations WHERE status <> 'dissolved';
INSERT OR IGNORE INTO nation_resources (nation_id, resource_key, reserves, stock) SELECT id, 'energy', 0, 0 FROM nations WHERE status <> 'dissolved';

ALTER TABLE nation_contracts ADD COLUMN completion_key TEXT;
-- Existing contracts have no request key; new client requests can be retried
-- safely without reserving the same stock or cash twice.
ALTER TABLE nation_contracts ADD COLUMN request_id TEXT;
CREATE UNIQUE INDEX ux_contract_request ON nation_contracts(nation_id, request_id) WHERE request_id IS NOT NULL;

-- Attempt markers for atomic player-to-player offer and recurring deal settlement.
ALTER TABLE trade_offers ADD COLUMN response_key TEXT;
ALTER TABLE nation_trade_deals ADD COLUMN settlement_key TEXT;
