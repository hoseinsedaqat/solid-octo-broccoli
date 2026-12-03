-- Version all mutable inputs used by an income snapshot. A settlement reads
-- the versions before calculation and compares them inside its D1 transaction.
-- Existing nations receive version zero; no balances or histories are changed.
CREATE TABLE nation_income_revisions (
  nation_id INTEGER PRIMARY KEY REFERENCES nations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL DEFAULT 0
);
INSERT INTO nation_income_revisions(nation_id) SELECT id FROM nations;
CREATE TRIGGER trg_income_revision_nation_insert AFTER INSERT ON nations
BEGIN INSERT OR IGNORE INTO nation_income_revisions(nation_id) VALUES(NEW.id); END;
CREATE TABLE income_global_revision (id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL DEFAULT 0);
INSERT INTO income_global_revision(id,version) VALUES(1,0);

-- nation_inventory
CREATE TRIGGER trg_inc_rev_1_ins AFTER INSERT ON nation_inventory
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_1_del AFTER DELETE ON nation_inventory
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_1_upd AFTER UPDATE OF nation_id,template_id,quantity ON nation_inventory
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.template_id IS NOT OLD.template_id OR NEW.quantity IS NOT OLD.quantity
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_factory_levels
CREATE TRIGGER trg_inc_rev_2_ins AFTER INSERT ON nation_factory_levels
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_2_del AFTER DELETE ON nation_factory_levels
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_2_upd AFTER UPDATE OF nation_id,template_id,level ON nation_factory_levels
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.template_id IS NOT OLD.template_id OR NEW.level IS NOT OLD.level
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_starter_industries
CREATE TRIGGER trg_inc_rev_3_ins AFTER INSERT ON nation_starter_industries
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_3_del AFTER DELETE ON nation_starter_industries
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_3_upd AFTER UPDATE OF nation_id,template_id,quantity ON nation_starter_industries
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.template_id IS NOT OLD.template_id OR NEW.quantity IS NOT OLD.quantity
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_settings
CREATE TRIGGER trg_inc_rev_4_ins AFTER INSERT ON nation_settings
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_4_del AFTER DELETE ON nation_settings
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_4_upd AFTER UPDATE OF nation_id,income_cycle_seconds,tax_rate_override ON nation_settings
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.income_cycle_seconds IS NOT OLD.income_cycle_seconds OR NEW.tax_rate_override IS NOT OLD.tax_rate_override
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_economy
CREATE TRIGGER trg_inc_rev_5_ins AFTER INSERT ON nation_economy
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_5_del AFTER DELETE ON nation_economy
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_5_upd AFTER UPDATE OF nation_id,factory_income,mine_income,starter_factory_count,starter_mine_count,upkeep_base,starter_factory_template_income,starter_mine_template_income,starter_flat_factories,starter_flat_mines ON nation_economy
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.factory_income IS NOT OLD.factory_income OR NEW.mine_income IS NOT OLD.mine_income OR NEW.starter_factory_count IS NOT OLD.starter_factory_count OR NEW.starter_mine_count IS NOT OLD.starter_mine_count OR NEW.upkeep_base IS NOT OLD.upkeep_base OR NEW.starter_factory_template_income IS NOT OLD.starter_factory_template_income OR NEW.starter_mine_template_income IS NOT OLD.starter_mine_template_income OR NEW.starter_flat_factories IS NOT OLD.starter_flat_factories OR NEW.starter_flat_mines IS NOT OLD.starter_flat_mines
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_state_ext
CREATE TRIGGER trg_inc_rev_6_ins AFTER INSERT ON nation_state_ext
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_6_del AFTER DELETE ON nation_state_ext
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_6_upd AFTER UPDATE OF nation_id,police ON nation_state_ext
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.police IS NOT OLD.police
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_damage_sites
CREATE TRIGGER trg_inc_rev_7_ins AFTER INSERT ON nation_damage_sites
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_7_del AFTER DELETE ON nation_damage_sites
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_7_upd AFTER UPDATE OF nation_id,category,damage_percent ON nation_damage_sites
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.category IS NOT OLD.category OR NEW.damage_percent IS NOT OLD.damage_percent
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_buildings
CREATE TRIGGER trg_inc_rev_8_ins AFTER INSERT ON nation_buildings
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_8_del AFTER DELETE ON nation_buildings
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_8_upd AFTER UPDATE OF nation_id,building_key,built_at,level ON nation_buildings
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.building_key IS NOT OLD.building_key OR NEW.built_at IS NOT OLD.built_at OR NEW.level IS NOT OLD.level
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_cities
CREATE TRIGGER trg_inc_rev_9_ins AFTER INSERT ON nation_cities
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_9_del AFTER DELETE ON nation_cities
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_9_upd AFTER UPDATE OF nation_id,status,built_at,completes_at ON nation_cities
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.status IS NOT OLD.status OR NEW.built_at IS NOT OLD.built_at OR NEW.completes_at IS NOT OLD.completes_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- media_projects
CREATE TRIGGER trg_inc_rev_10_ins AFTER INSERT ON media_projects
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_10_del AFTER DELETE ON media_projects
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_10_upd AFTER UPDATE OF nation_id,status,daily_income,activated_at,completes_at ON media_projects
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.status IS NOT OLD.status OR NEW.daily_income IS NOT OLD.daily_income OR NEW.activated_at IS NOT OLD.activated_at OR NEW.completes_at IS NOT OLD.completes_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- nation_building_level_history
CREATE TRIGGER trg_inc_rev_11_ins AFTER INSERT ON nation_building_level_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_11_del AFTER DELETE ON nation_building_level_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_11_upd AFTER UPDATE OF nation_id,building_key,level,effective_at ON nation_building_level_history
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.building_key IS NOT OLD.building_key OR NEW.level IS NOT OLD.level OR NEW.effective_at IS NOT OLD.effective_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- industry_income_inventory_history
CREATE TRIGGER trg_inc_rev_12_ins AFTER INSERT ON industry_income_inventory_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_12_del AFTER DELETE ON industry_income_inventory_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_12_upd AFTER UPDATE OF nation_id,template_id,quantity,effective_at ON industry_income_inventory_history
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.template_id IS NOT OLD.template_id OR NEW.quantity IS NOT OLD.quantity OR NEW.effective_at IS NOT OLD.effective_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- industry_income_level_history
CREATE TRIGGER trg_inc_rev_13_ins AFTER INSERT ON industry_income_level_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_13_del AFTER DELETE ON industry_income_level_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_13_upd AFTER UPDATE OF nation_id,template_id,level,effective_at ON industry_income_level_history
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.template_id IS NOT OLD.template_id OR NEW.level IS NOT OLD.level OR NEW.effective_at IS NOT OLD.effective_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- industry_income_starter_history
CREATE TRIGGER trg_inc_rev_14_ins AFTER INSERT ON industry_income_starter_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_14_del AFTER DELETE ON industry_income_starter_history
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_14_upd AFTER UPDATE OF nation_id,template_id,quantity,effective_at ON industry_income_starter_history
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.template_id IS NOT OLD.template_id OR NEW.quantity IS NOT OLD.quantity OR NEW.effective_at IS NOT OLD.effective_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- Global equipment_templates
CREATE TRIGGER trg_inc_global_1_ins AFTER INSERT ON equipment_templates
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_1_del AFTER DELETE ON equipment_templates
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_1_upd AFTER UPDATE OF category_id,code,is_active,income_per_cycle,maintenance_per_unit ON equipment_templates
WHEN NEW.category_id IS NOT OLD.category_id OR NEW.code IS NOT OLD.code OR NEW.is_active IS NOT OLD.is_active OR NEW.income_per_cycle IS NOT OLD.income_per_cycle OR NEW.maintenance_per_unit IS NOT OLD.maintenance_per_unit
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;

-- Global equipment_categories
CREATE TRIGGER trg_inc_global_2_ins AFTER INSERT ON equipment_categories
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_2_del AFTER DELETE ON equipment_categories
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_2_upd AFTER UPDATE OF key ON equipment_categories
WHEN NEW.key IS NOT OLD.key
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;

-- Global economy_settings
CREATE TRIGGER trg_inc_global_3_ins AFTER INSERT ON economy_settings
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_3_del AFTER DELETE ON economy_settings
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_3_upd AFTER UPDATE OF key,value ON economy_settings
WHEN NEW.key IS NOT OLD.key OR NEW.value IS NOT OLD.value
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;

-- Global industry_income_policy
CREATE TRIGGER trg_inc_global_4_ins AFTER INSERT ON industry_income_policy
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_4_del AFTER DELETE ON industry_income_policy
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_4_upd AFTER UPDATE OF activated_at ON industry_income_policy
WHEN NEW.activated_at IS NOT OLD.activated_at
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;

-- Global industry_income_template_history
CREATE TRIGGER trg_inc_global_5_ins AFTER INSERT ON industry_income_template_history
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_5_del AFTER DELETE ON industry_income_template_history
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_5_upd AFTER UPDATE OF template_id,active,income,effective_at ON industry_income_template_history
WHEN NEW.template_id IS NOT OLD.template_id OR NEW.active IS NOT OLD.active OR NEW.income IS NOT OLD.income OR NEW.effective_at IS NOT OLD.effective_at
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;

-- An operation can create a due project between the sweep and settlement.
CREATE TRIGGER trg_inc_rev_15_ins AFTER INSERT ON nation_build_projects
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=NEW.nation_id; END;
CREATE TRIGGER trg_inc_rev_15_del AFTER DELETE ON nation_build_projects
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id=OLD.nation_id; END;
CREATE TRIGGER trg_inc_rev_15_upd AFTER UPDATE OF nation_id,building_key,level,completes_at ON nation_build_projects
WHEN NEW.nation_id IS NOT OLD.nation_id OR NEW.building_key IS NOT OLD.building_key OR NEW.level IS NOT OLD.level OR NEW.completes_at IS NOT OLD.completes_at
BEGIN UPDATE nation_income_revisions SET version=version+1 WHERE nation_id IN (OLD.nation_id,NEW.nation_id); END;

-- Old databases can still have economy_rules in game_settings; even when the
-- economy-scoped row is absent, changes must invalidate in-flight snapshots.
CREATE TRIGGER trg_inc_global_game_ins AFTER INSERT ON game_settings WHEN NEW.key='economy_rules'
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_game_del AFTER DELETE ON game_settings WHEN OLD.key='economy_rules'
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
CREATE TRIGGER trg_inc_global_game_upd AFTER UPDATE OF key,value ON game_settings
WHEN (NEW.key='economy_rules' OR OLD.key='economy_rules') AND (NEW.key IS NOT OLD.key OR NEW.value IS NOT OLD.value)
BEGIN UPDATE income_global_revision SET version=version+1 WHERE id=1; END;
