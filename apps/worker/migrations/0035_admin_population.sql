-- Admin grants are separate from growth and casualties: none are reset.
ALTER TABLE nation_state_ext ADD COLUMN admin_population_delta INTEGER NOT NULL DEFAULT 0 CHECK (admin_population_delta>=0);
ALTER TABLE nation_state_ext ADD COLUMN population_revision INTEGER NOT NULL DEFAULT 0;
-- Preserve the old pre-cap interpretation for all losses already recorded.
-- New losses are applied after the natural capacity cap so they remain visible.
ALTER TABLE nation_state_ext ADD COLUMN population_legacy_losses INTEGER NOT NULL DEFAULT 0 CHECK (population_legacy_losses>=0);
ALTER TABLE nation_state_ext ADD COLUMN population_admin_losses INTEGER NOT NULL DEFAULT 0 CHECK (population_admin_losses>=0);
UPDATE nation_state_ext SET population_legacy_losses=MAX(0,population_lost_total);


-- Optimistic revision covers every input used by the population preview.
CREATE TRIGGER trg_population_ext_revision AFTER UPDATE OF housing_level,hospital_level,education_level,population_bonus,population_lost_total,admin_population_delta,population_legacy_losses,population_admin_losses ON nation_state_ext
WHEN NEW.housing_level<>OLD.housing_level OR NEW.hospital_level<>OLD.hospital_level OR NEW.education_level<>OLD.education_level
 OR NEW.population_bonus<>OLD.population_bonus OR NEW.population_lost_total<>OLD.population_lost_total OR NEW.admin_population_delta<>OLD.admin_population_delta
 OR NEW.population_legacy_losses<>OLD.population_legacy_losses OR NEW.population_admin_losses<>OLD.population_admin_losses
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_population_inventory_insert AFTER INSERT ON nation_inventory
WHEN EXISTS(SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=NEW.template_id AND c.key IN ('factories','mines'))
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_population_inventory_update AFTER UPDATE OF quantity,template_id,nation_id ON nation_inventory
WHEN (NEW.quantity<>OLD.quantity OR NEW.template_id<>OLD.template_id OR NEW.nation_id<>OLD.nation_id)
 AND EXISTS(SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id IN (OLD.template_id,NEW.template_id) AND c.key IN ('factories','mines'))
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;
CREATE TRIGGER trg_population_inventory_delete AFTER DELETE ON nation_inventory
WHEN EXISTS(SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=OLD.template_id AND c.key IN ('factories','mines'))
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_population_factory_level_insert AFTER INSERT ON nation_factory_levels
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_population_factory_level_update AFTER UPDATE OF level,nation_id,template_id ON nation_factory_levels
WHEN NEW.level<>OLD.level OR NEW.nation_id<>OLD.nation_id OR NEW.template_id<>OLD.template_id
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;
CREATE TRIGGER trg_population_factory_level_delete AFTER DELETE ON nation_factory_levels
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_population_template_category AFTER UPDATE OF category_id ON equipment_templates WHEN NEW.category_id<>OLD.category_id
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id IN (SELECT nation_id FROM nation_inventory WHERE template_id=NEW.id); END;
CREATE TRIGGER trg_population_category_key AFTER UPDATE OF key ON equipment_categories WHEN NEW.key<>OLD.key
BEGIN UPDATE nation_state_ext SET population_revision=population_revision+1 WHERE nation_id IN (SELECT i.nation_id FROM nation_inventory i JOIN equipment_templates t ON t.id=i.template_id WHERE t.category_id=NEW.id); END;

CREATE TABLE admin_population_operations (
 id TEXT PRIMARY KEY,
 admin_user_id INTEGER NOT NULL REFERENCES users(id),
 admin_telegram_id INTEGER NOT NULL,
 request_token TEXT NOT NULL,
 nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
 population_before INTEGER NOT NULL,
 amount INTEGER NOT NULL CHECK(amount BETWEEN 2000 AND 10000),
 population_after INTEGER NOT NULL,
 revision_before INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 UNIQUE(admin_user_id,request_token)
);
CREATE INDEX ix_admin_population_history ON admin_population_operations(nation_id,created_at DESC);
