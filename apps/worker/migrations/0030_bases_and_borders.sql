-- Border data is explicitly modelled: a direct land border, or an active base
-- in a host which borders the target, is required for a new ground attack.
-- The pairs below are land borders among the game's existing real countries.
-- Islands and groups intentionally have no fictional land neighbours.
CREATE TABLE catalog_land_borders (
  country_a TEXT NOT NULL REFERENCES nation_catalog(key),
  country_b TEXT NOT NULL REFERENCES nation_catalog(key),
  PRIMARY KEY (country_a, country_b),
  CHECK (country_a <> country_b)
);
INSERT INTO catalog_land_borders (country_a, country_b) VALUES
 ('vip_usa','reg_can'), ('vip_usa','reg_mex'),
 ('vip_rus','vip_chn'), ('vip_rus','med_ukr'), ('vip_rus','med_pol'), ('vip_rus','reg_nor'),
 ('vip_chn','vip_ind'), ('vip_chn','med_pak'), ('vip_chn','reg_afg'), ('vip_chn','reg_vnm'),
 ('vip_fra','vip_deu'), ('vip_fra','med_ita'), ('vip_fra','med_esp'), ('vip_fra','reg_che'), ('vip_fra','med_bra'),
 ('vip_deu','med_pol'), ('vip_deu','reg_nld'), ('vip_deu','reg_che'),
 ('vip_ind','med_pak'),
 ('med_tur','med_irn'), ('med_tur','reg_irq'), ('med_tur','reg_grc'),
 ('med_irn','reg_irq'), ('med_irn','reg_afg'), ('med_irn','med_pak'),
 ('med_bra','reg_arg'), ('med_sau','reg_irq'), ('med_ita','reg_che'),
 ('med_pak','reg_afg'), ('med_pol','med_ukr'), ('reg_swe','reg_nor');

-- Explicit admin-defined edges accommodate legacy/custom countries and other
-- game-specific boundaries without relying on mutable country display names.
CREATE TABLE nation_land_border_overrides (
  nation_a INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  nation_b INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (nation_a, nation_b),
  CHECK (nation_a < nation_b)
);
CREATE VIEW nation_land_borders AS
  SELECT a.id AS from_nation_id, b.id AS to_nation_id FROM catalog_land_borders e
    JOIN nations a ON a.catalog_key=e.country_a JOIN nations b ON b.catalog_key=e.country_b
  UNION SELECT b.id, a.id FROM catalog_land_borders e
    JOIN nations a ON a.catalog_key=e.country_a JOIN nations b ON b.catalog_key=e.country_b
  UNION SELECT nation_a, nation_b FROM nation_land_border_overrides
  UNION SELECT nation_b, nation_a FROM nation_land_border_overrides;

CREATE TABLE military_bases (
  id TEXT PRIMARY KEY,
  guest_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  host_nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  guest_user_id INTEGER NOT NULL REFERENCES users(id),
  host_user_id INTEGER NOT NULL REFERENCES users(id),
  request_token TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','active','rejected','cancelled')),
  created_at INTEGER NOT NULL,
  handled_at INTEGER,
  handled_by INTEGER REFERENCES users(id),
  action_key TEXT,
  CHECK (guest_nation_id <> host_nation_id),
  UNIQUE (guest_nation_id, request_token)
);
CREATE UNIQUE INDEX ux_military_base_live_pair ON military_bases(guest_nation_id,host_nation_id) WHERE status IN ('pending','active');
CREATE INDEX ix_military_base_guest ON military_bases(guest_nation_id,status);
CREATE INDEX ix_military_base_host ON military_bases(host_nation_id,status);

CREATE VIEW land_attack_routes AS
  SELECT e.from_nation_id AS attacker_nation_id, e.to_nation_id AS target_nation_id, NULL AS base_id
    FROM nation_land_borders e
  UNION ALL
  SELECT b.guest_nation_id, e.to_nation_id, b.id
    FROM military_bases b JOIN nations guest ON guest.id=b.guest_nation_id
    JOIN nations host ON host.id=b.host_nation_id JOIN nation_land_borders e ON e.from_nation_id=host.id
    WHERE b.status='active' AND guest.owner_user_id=b.guest_user_id AND host.owner_user_id=b.host_user_id
      AND guest.status NOT IN ('banned','dissolved') AND host.status NOT IN ('banned','dissolved')
      AND e.to_nation_id <> guest.id;
ALTER TABLE wars ADD COLUMN land_route_base_id TEXT REFERENCES military_bases(id) ON DELETE SET NULL;
-- Attempt marker makes accepting/rejecting old pending proposals atomic.
ALTER TABLE wars ADD COLUMN response_key TEXT;
ALTER TABLE missile_strikes ADD COLUMN land_route_base_id TEXT REFERENCES military_bases(id) ON DELETE SET NULL;

-- Private alerts and channel reports are queued with the game transaction.
-- Ambiguous Telegram responses are not automatically re-sent.
CREATE TABLE military_message_outbox (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  text TEXT NOT NULL,
  keyboard_json TEXT CHECK (keyboard_json IS NULL OR json_valid(keyboard_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','delivered','unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  message_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX ix_military_message_queue ON military_message_outbox(status,next_attempt_at,created_at);
