-- Snapshot catalogue values for inspection. Migration 0021 already installed
-- the requested 25 defaults; do not overwrite any later admin customisations.
-- Existing inventory, transactions and media contracts are untouched.
CREATE TABLE industry_catalog_before_0034 (
  template_id INTEGER PRIMARY KEY,
  code TEXT NOT NULL,
  old_price INTEGER,
  old_income INTEGER,
  old_active INTEGER NOT NULL,
  old_for_sale INTEGER NOT NULL,
  captured_at INTEGER NOT NULL
);
INSERT INTO industry_catalog_before_0034
SELECT id,code,price,income_per_cycle,is_active,is_for_sale,unixepoch() FROM equipment_templates
WHERE code IN ('iron_mine','gold_mine','oil_field','copper_mine','coal_mine','uranium_mine','silver_mine','diamond_mine','lithium_mine','bauxite_mine',
  'steel_plant','car_factory','weapons_factory','aircraft_plant','shipyard_factory','food_factory','military_factory','textile_factory',
  'pharma_factory','cement_factory','electronics_factory','petrochemical_factory','glass_factory','rubber_factory','machinery_factory');
-- Histories begin at deployment. We cannot invent the state of old cycles;
-- they keep the previous calculation, while future cycles use these snapshots.
-- Use one activation timestamp for every backfill, even across a slow migration.
CREATE TABLE industry_income_policy (id INTEGER PRIMARY KEY CHECK (id=1), activated_at INTEGER NOT NULL);
INSERT INTO industry_income_policy VALUES (1,unixepoch());
CREATE TABLE industry_income_inventory_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
 template_id INTEGER NOT NULL REFERENCES equipment_templates(id), quantity INTEGER NOT NULL CHECK (quantity>=0), effective_at INTEGER NOT NULL
);
CREATE INDEX ix_industry_income_inventory ON industry_income_inventory_history(nation_id,template_id,effective_at DESC,id DESC);
INSERT INTO industry_income_inventory_history(nation_id,template_id,quantity,effective_at)
SELECT i.nation_id,i.template_id,i.quantity,(SELECT activated_at FROM industry_income_policy WHERE id=1) FROM nation_inventory i JOIN equipment_templates t ON t.id=i.template_id
JOIN equipment_categories c ON c.id=t.category_id WHERE c.key IN ('factories','mines');
CREATE TRIGGER trg_industry_income_inventory_insert AFTER INSERT ON nation_inventory
WHEN EXISTS(SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=NEW.template_id AND c.key IN ('factories','mines'))
BEGIN INSERT INTO industry_income_inventory_history(nation_id,template_id,quantity,effective_at) VALUES (NEW.nation_id,NEW.template_id,NEW.quantity,unixepoch()); END;
CREATE TRIGGER trg_industry_income_inventory_update AFTER UPDATE OF quantity ON nation_inventory
WHEN NEW.quantity<>OLD.quantity AND EXISTS(SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=NEW.template_id AND c.key IN ('factories','mines'))
BEGIN INSERT INTO industry_income_inventory_history(nation_id,template_id,quantity,effective_at) VALUES (NEW.nation_id,NEW.template_id,NEW.quantity,unixepoch()); END;
CREATE TRIGGER trg_industry_income_inventory_delete AFTER DELETE ON nation_inventory
WHEN EXISTS(SELECT 1 FROM nations WHERE id=OLD.nation_id) AND EXISTS(SELECT 1 FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE t.id=OLD.template_id AND c.key IN ('factories','mines'))
BEGIN INSERT INTO industry_income_inventory_history(nation_id,template_id,quantity,effective_at) VALUES (OLD.nation_id,OLD.template_id,0,unixepoch()); END;

CREATE TABLE industry_income_template_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, template_id INTEGER NOT NULL REFERENCES equipment_templates(id) ON DELETE CASCADE,
 active INTEGER NOT NULL, income INTEGER, effective_at INTEGER NOT NULL
);
CREATE INDEX ix_industry_income_template ON industry_income_template_history(template_id,effective_at DESC,id DESC);
INSERT INTO industry_income_template_history(template_id,active,income,effective_at)
SELECT t.id,t.is_active,t.income_per_cycle,(SELECT activated_at FROM industry_income_policy WHERE id=1) FROM equipment_templates t JOIN equipment_categories c ON c.id=t.category_id WHERE c.key IN ('factories','mines');
CREATE TRIGGER trg_industry_income_template_insert AFTER INSERT ON equipment_templates
WHEN EXISTS(SELECT 1 FROM equipment_categories WHERE id=NEW.category_id AND key IN ('factories','mines'))
BEGIN INSERT INTO industry_income_template_history(template_id,active,income,effective_at) VALUES(NEW.id,NEW.is_active,NEW.income_per_cycle,unixepoch()); END;
CREATE TRIGGER trg_industry_income_template_update AFTER UPDATE OF is_active,income_per_cycle ON equipment_templates
WHEN (NEW.is_active<>OLD.is_active OR NEW.income_per_cycle IS NOT OLD.income_per_cycle)
 AND EXISTS(SELECT 1 FROM equipment_categories WHERE id=NEW.category_id AND key IN ('factories','mines'))
BEGIN INSERT INTO industry_income_template_history(template_id,active,income,effective_at) VALUES(NEW.id,NEW.is_active,NEW.income_per_cycle,unixepoch()); END;

CREATE TABLE industry_income_level_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
 template_id INTEGER NOT NULL REFERENCES equipment_templates(id), level INTEGER NOT NULL CHECK (level>=1), effective_at INTEGER NOT NULL
);
CREATE INDEX ix_industry_income_level ON industry_income_level_history(nation_id,template_id,effective_at DESC,id DESC);
INSERT INTO industry_income_level_history(nation_id,template_id,level,effective_at)
SELECT nation_id,template_id,level,(SELECT activated_at FROM industry_income_policy WHERE id=1) FROM nation_factory_levels;
CREATE TRIGGER trg_industry_income_level_insert AFTER INSERT ON nation_factory_levels
BEGIN INSERT INTO industry_income_level_history(nation_id,template_id,level,effective_at) VALUES(NEW.nation_id,NEW.template_id,NEW.level,unixepoch()); END;
CREATE TRIGGER trg_industry_income_level_update AFTER UPDATE OF level ON nation_factory_levels WHEN NEW.level<>OLD.level
BEGIN INSERT INTO industry_income_level_history(nation_id,template_id,level,effective_at) VALUES(NEW.nation_id,NEW.template_id,NEW.level,unixepoch()); END;
CREATE TRIGGER trg_industry_income_level_delete AFTER DELETE ON nation_factory_levels WHEN EXISTS(SELECT 1 FROM nations WHERE id=OLD.nation_id)
BEGIN INSERT INTO industry_income_level_history(nation_id,template_id,level,effective_at) VALUES(OLD.nation_id,OLD.template_id,1,unixepoch()); END;

CREATE TABLE industry_income_starter_history (
 id INTEGER PRIMARY KEY AUTOINCREMENT, nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
 template_id INTEGER NOT NULL REFERENCES equipment_templates(id), quantity INTEGER NOT NULL CHECK (quantity>=0), effective_at INTEGER NOT NULL
);
CREATE INDEX ix_industry_income_starter ON industry_income_starter_history(nation_id,template_id,effective_at DESC,id DESC);
INSERT INTO industry_income_starter_history(nation_id,template_id,quantity,effective_at)
SELECT nation_id,template_id,quantity,(SELECT activated_at FROM industry_income_policy WHERE id=1) FROM nation_starter_industries;
CREATE TRIGGER trg_industry_income_starter_insert AFTER INSERT ON nation_starter_industries
BEGIN INSERT INTO industry_income_starter_history(nation_id,template_id,quantity,effective_at) VALUES(NEW.nation_id,NEW.template_id,NEW.quantity,unixepoch()); END;
CREATE TRIGGER trg_industry_income_starter_update AFTER UPDATE OF quantity ON nation_starter_industries WHEN NEW.quantity<>OLD.quantity
BEGIN INSERT INTO industry_income_starter_history(nation_id,template_id,quantity,effective_at) VALUES(NEW.nation_id,NEW.template_id,NEW.quantity,unixepoch()); END;
CREATE TRIGGER trg_industry_income_starter_delete AFTER DELETE ON nation_starter_industries WHEN EXISTS(SELECT 1 FROM nations WHERE id=OLD.nation_id)
BEGIN INSERT INTO industry_income_starter_history(nation_id,template_id,quantity,effective_at) VALUES(OLD.nation_id,OLD.template_id,0,unixepoch()); END;
