-- 0021: خسارت کشور (۰–۱۰۰) + هم‌ترازی قطعی ۲۵ ساختمان اقتصادی (۱۰ معدن + ۱۵ کارخانه) طبق مشخصات
--
-- بخش ۱ (خسارت): ستون‌های جدید روی nations — وضعیت «فتح شده» به‌صورت مشتق نمایش داده می‌شود
--   (سالم ۰٪ · پایدار ۱–۵۰٪ · در حال مقاومت ۵۱–۹۹٪ · فتح شده ۱۰۰٪)؛ nations.status دست نمی‌خورد.
--   در ۱۰۰٪، conquered_at ثبت می‌شود و پیام «کشور … به ۱۰۰٪ خسارت رسید!» منتشر می‌شود.
-- بخش ۲ (صنعت): قیمت‌ها و درآمدهای دقیق طبق مشخصات + ۴ قالب تازه + خروج بقیه از فروش
--   (موجودی صاحبان قبلی حفظ می‌شود؛ فقط از فروش خارج می‌شوند).

-- ─── 1) خسارت کشور ──────────────────────────────────────────────────────────
ALTER TABLE nations ADD COLUMN damage_percent INTEGER NOT NULL DEFAULT 0 CHECK (damage_percent BETWEEN 0 AND 100);
ALTER TABLE nations ADD COLUMN conquered_at INTEGER;
CREATE INDEX IF NOT EXISTS ix_nations_damage ON nations (damage_percent);

-- هر حمله یک شناسهٔ داخلی دارد تا کسر مهمات فقط در صورت ثبت همان حمله،
-- در همان تراکنش انجام شود؛ ردیف‌های قبلی NULL باقی می‌مانند.
ALTER TABLE missile_strikes ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ix_strikes_request_key ON missile_strikes (request_key) WHERE request_key IS NOT NULL;

-- ثبت جنگ وب و تمام عملیات آغاز آن هم در یک تراکنش به شناسهٔ یکتا متصل‌اند.
ALTER TABLE wars ADD COLUMN request_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ix_wars_request_key ON wars (request_key) WHERE request_key IS NOT NULL;

-- تصمیم‌های هم‌زمان بررسی بیانیه با شناسهٔ هر تصمیم از هم جدا می‌شوند.
ALTER TABLE statements ADD COLUMN review_token TEXT;

-- مبلغ اولیهٔ وام ثابت می‌ماند؛ ماندهٔ بدهی جداگانه نگه داشته می‌شود.
-- در نسخهٔ قبلی repay_amount پس از پرداخت جزئی کم می‌شد و CHECK قدیمی
-- اجازهٔ ماندهٔ کمتر از اصل وام را نمی‌داد. ماندهٔ وام‌های قبلی حفظ می‌شود.
ALTER TABLE nation_loans ADD COLUMN remaining_amount INTEGER CHECK (remaining_amount IS NULL OR remaining_amount >= 0);
UPDATE nation_loans
   SET remaining_amount = CASE WHEN status = 'active' THEN repay_amount ELSE 0 END,
       repay_amount = MAX(repay_amount, principal + CAST(ROUND(principal * interest_rate) AS INTEGER));

-- خبر و صف ارسال با خود وام در یک تراکنش ثبت می‌شوند؛ هر وام فقط یک ردیف
-- دارد. پاسخ مبهم شبکه بدون بررسی مدیر بازفرستاده نمی‌شود تا خبر تکراری نگردد.
ALTER TABLE announcements ADD COLUMN loan_id INTEGER REFERENCES nation_loans(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ix_announcements_loan ON announcements (loan_id) WHERE loan_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS loan_announcement_outbox (
  loan_id INTEGER PRIMARY KEY REFERENCES nation_loans(id) ON DELETE CASCADE,
  announcement_id INTEGER NOT NULL UNIQUE REFERENCES announcements(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'delivered', 'unknown')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  claimed_at INTEGER,
  claim_token TEXT,
  message_id INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_loan_announcement_queue ON loan_announcement_outbox (status, next_attempt_at);

-- سهم اولیهٔ هر قالب را جدا نگه می‌داریم تا تغییر قیمت یا غیرفعال‌کردن یک
-- کارخانه درآمد خریدهای دیگر را اشتباه کم/زیاد نکند. برای کشورهای موجود از
-- بستهٔ اولیهٔ ثبت‌شدهٔ آن کشور و موجودی فعلی استفاده می‌شود؛ نسخهٔ قدیمی
-- بسته‌ها سابقهٔ ریز نداشت، پس در صورت ویرایش قدیمیِ بسته نیاز به بررسی مدیر است.
-- کشورهای جدید سهم دقیق را هنگام ساخت ثبت می‌کنند.
CREATE TABLE IF NOT EXISTS nation_starter_industries (
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  template_id INTEGER NOT NULL REFERENCES equipment_templates(id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL CHECK (quantity >= 0),
  PRIMARY KEY (nation_id, template_id)
);
INSERT OR IGNORE INTO nation_starter_industries (nation_id, template_id, quantity)
SELECT n.id, ti.equipment_template_id,
       MIN(ti.quantity, CASE WHEN i.created_at <= n.created_at THEN COALESCE(i.quantity, 0) ELSE 0 END)
  FROM nations n
  JOIN starter_template_items ti ON ti.starter_template_id = n.starter_template_id
  LEFT JOIN nation_inventory i ON i.nation_id = n.id AND i.template_id = ti.equipment_template_id
  JOIN equipment_templates t ON t.id = ti.equipment_template_id
  JOIN equipment_categories c ON c.id = t.category_id
 WHERE c.key IN ('factories', 'mines') AND ti.quantity > 0;

-- در حذف یا خسارت، ابتدا واحدهای اضافه از بین می‌روند. وقتی موجودی از تعداد
-- اولیه هم کمتر شد، معافیت اولیه کاهش می‌یابد و خرید بعدی واقعاً «جدید» است.
-- مقدار معافیت با خرید مجدد دوباره رشد نمی‌کند.
CREATE TRIGGER IF NOT EXISTS trg_starter_industry_inventory_update
AFTER UPDATE OF quantity ON nation_inventory
BEGIN
  UPDATE nation_starter_industries SET quantity = MIN(quantity, MAX(NEW.quantity, 0))
   WHERE nation_id = NEW.nation_id AND template_id = NEW.template_id AND quantity > MAX(NEW.quantity, 0);
END;
CREATE TRIGGER IF NOT EXISTS trg_starter_industry_inventory_delete
AFTER DELETE ON nation_inventory
BEGIN
  UPDATE nation_starter_industries SET quantity = 0
   WHERE nation_id = OLD.nation_id AND template_id = OLD.template_id AND quantity > 0;
END;

-- اگر دیتابیس قدیمی کاتالوگ ناقص داشته باشد، هر قالب گمشده ابتدا ساخته
-- می‌شود. نصب تازه پس از مایگریشن seed را اجرا می‌کند و همین مقادیر را می‌گیرد.
WITH desired(category_key, code, name_fa, price, income) AS (VALUES
  ('mines', 'iron_mine', 'معدن آهن', 7000000, 9000000),
  ('mines', 'gold_mine', 'معدن طلا', 9000000, 13000000),
  ('mines', 'oil_field', 'معدن نفت', 9000000, 13000000),
  ('mines', 'copper_mine', 'معدن مس', 8000000, 10000000),
  ('mines', 'coal_mine', 'معدن زغال‌سنگ', 7000000, 8000000),
  ('mines', 'uranium_mine', 'معدن اورانیوم', 9000000, 12000000),
  ('mines', 'silver_mine', 'معدن نقره', 8000000, 10000000),
  ('mines', 'diamond_mine', 'معدن الماس', 9000000, 13000000),
  ('mines', 'lithium_mine', 'معدن لیتیوم', 8000000, 11000000),
  ('mines', 'bauxite_mine', 'معدن بوکسیت', 7000000, 8000000),
  ('factories', 'steel_plant', 'کارخانه فولاد', 9000000, 12000000),
  ('factories', 'car_factory', 'کارخانه خودروسازی', 10000000, 13000000),
  ('factories', 'weapons_factory', 'کارخانه اسلحه‌سازی', 9000000, 12000000),
  ('factories', 'aircraft_plant', 'کارخانه هواپیماسازی', 10000000, 13000000),
  ('factories', 'shipyard_factory', 'کارخانه کشتی‌سازی', 10000000, 12000000),
  ('factories', 'food_factory', 'کارخانه مواد غذایی', 8000000, 9000000),
  ('factories', 'military_factory', 'کارخانه تجهیزات نظامی', 9000000, 13000000),
  ('factories', 'textile_factory', 'کارخانه پوشاک', 8000000, 8000000),
  ('factories', 'pharma_factory', 'کارخانه داروسازی', 9000000, 11000000),
  ('factories', 'cement_factory', 'کارخانه سیمان', 8000000, 10000000),
  ('factories', 'electronics_factory', 'کارخانه الکترونیک', 10000000, 13000000),
  ('factories', 'petrochemical_factory', 'کارخانه پتروشیمی', 9000000, 12000000),
  ('factories', 'glass_factory', 'کارخانه شیشه‌سازی', 8000000, 9000000),
  ('factories', 'rubber_factory', 'کارخانه لاستیک‌سازی', 8000000, 10000000),
  ('factories', 'machinery_factory', 'کارخانه ماشین‌آلات صنعتی', 10000000, 13000000)
)
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, income_per_cycle, description, is_active, is_for_sale)
SELECT c.id, d.code, d.name_fa, 'عدد', d.price, d.income, 'تولید درآمد روزانه', 1, 1
  FROM desired d JOIN equipment_categories c ON c.key = d.category_key;

-- ─── 2) معادن (دستهٔ 6) — قیمت دقیق طبق مشخصات ─────────────────────────────
UPDATE equipment_templates SET name_fa='معدن آهن',       price=7000000, income_per_cycle=9000000,  description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='iron_mine';
UPDATE equipment_templates SET name_fa='معدن طلا',       price=9000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='gold_mine';
UPDATE equipment_templates SET name_fa='معدن مس',        price=8000000, income_per_cycle=10000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='copper_mine';
UPDATE equipment_templates SET name_fa='معدن زغال‌سنگ',  price=7000000, income_per_cycle=8000000,  description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='coal_mine';
UPDATE equipment_templates SET name_fa='معدن اورانیوم',  price=9000000, income_per_cycle=12000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='uranium_mine';
UPDATE equipment_templates SET name_fa='معدن نقره',      price=8000000, income_per_cycle=10000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='silver_mine';
UPDATE equipment_templates SET name_fa='معدن الماس',     price=9000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='diamond_mine';
UPDATE equipment_templates SET name_fa='معدن لیتیوم',    price=8000000, income_per_cycle=11000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='lithium_mine';
UPDATE equipment_templates SET name_fa='معدن بوکسیت',    price=7000000, income_per_cycle=8000000,  description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='bauxite_mine';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, income_per_cycle, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'oil_field', 'معدن نفت', 'عدد', 9000000, 13000000, NULL, NULL, 'تولید درآمد روزانه', 1, 1 FROM equipment_categories WHERE key='mines';
-- اگر ردیف نفت قبلاً با مقادیر دیگر وجود داشته باشد، مقادیر دقیق اعمال شود
UPDATE equipment_templates SET name_fa='معدن نفت', price=9000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1 WHERE code='oil_field';

-- ─── 3) کارخانه‌ها (دستهٔ 5) — قیمت دقیق طبق مشخصات ────────────────────────
UPDATE equipment_templates SET name_fa='کارخانه فولاد',          price=9000000,  income_per_cycle=12000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='steel_plant';
UPDATE equipment_templates SET name_fa='کارخانه خودروسازی',      price=10000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='car_factory';
UPDATE equipment_templates SET name_fa='کارخانه هواپیماسازی',    price=10000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='aircraft_plant';
UPDATE equipment_templates SET name_fa='کارخانه کشتی‌سازی',      price=10000000, income_per_cycle=12000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='shipyard_factory';
UPDATE equipment_templates SET name_fa='کارخانه مواد غذایی',     price=8000000,  income_per_cycle=9000000,  description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='food_factory';
UPDATE equipment_templates SET name_fa='کارخانه داروسازی',       price=9000000,  income_per_cycle=11000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='pharma_factory';
UPDATE equipment_templates SET name_fa='کارخانه سیمان',          price=8000000,  income_per_cycle=10000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='cement_factory';
UPDATE equipment_templates SET name_fa='کارخانه الکترونیک',      price=10000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='electronics_factory';
UPDATE equipment_templates SET name_fa='کارخانه شیشه‌سازی',      price=8000000,  income_per_cycle=9000000,  description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='glass_factory';
UPDATE equipment_templates SET name_fa='کارخانه لاستیک‌سازی',    price=8000000,  income_per_cycle=10000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='rubber_factory';
UPDATE equipment_templates SET name_fa='کارخانه ماشین‌آلات صنعتی', price=10000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='machinery_factory';
UPDATE equipment_templates SET name_fa='کارخانه پوشاک',          price=8000000,  income_per_cycle=8000000,  description='تولید درآمد روزانه', is_for_sale=1, is_active=1, unit_fa='عدد' WHERE code='textile_factory';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, income_per_cycle, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'weapons_factory', 'کارخانه اسلحه‌سازی', 'عدد', 9000000, 12000000, NULL, NULL, 'تولید درآمد روزانه', 1, 1 FROM equipment_categories WHERE key='factories';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, income_per_cycle, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'military_factory', 'کارخانه تجهیزات نظامی', 'عدد', 9000000, 13000000, NULL, NULL, 'تولید درآمد روزانه', 1, 1 FROM equipment_categories WHERE key='factories';
INSERT OR IGNORE INTO equipment_templates (category_id, code, name_fa, unit_fa, price, income_per_cycle, attack_points, defense_points, description, is_active, is_for_sale)
SELECT id, 'petrochemical_factory', 'کارخانه پتروشیمی', 'عدد', 9000000, 12000000, NULL, NULL, 'تولید درآمد روزانه', 1, 1 FROM equipment_categories WHERE key='factories';
UPDATE equipment_templates SET name_fa='کارخانه اسلحه‌سازی',    price=9000000, income_per_cycle=12000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1 WHERE code='weapons_factory';
UPDATE equipment_templates SET name_fa='کارخانه تجهیزات نظامی', price=9000000, income_per_cycle=13000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1 WHERE code='military_factory';
UPDATE equipment_templates SET name_fa='کارخانه پتروشیمی',      price=9000000, income_per_cycle=12000000, description='تولید درآمد روزانه', is_for_sale=1, is_active=1 WHERE code='petrochemical_factory';

-- ─── 4) بقیهٔ معادن/کارخانه‌ها از فروش خارج می‌شوند (موجودی صاحبان حفظ می‌شود) ──
UPDATE equipment_templates
   SET is_for_sale = 0
 WHERE category_id IN (SELECT id FROM equipment_categories WHERE key IN ('factories','mines'))
   AND code NOT IN (
     'iron_mine','gold_mine','oil_field','copper_mine','coal_mine','uranium_mine','silver_mine','diamond_mine','lithium_mine','bauxite_mine',
     'steel_plant','car_factory','weapons_factory','aircraft_plant','shipyard_factory','food_factory','military_factory','textile_factory','pharma_factory',
     'cement_factory','electronics_factory','petrochemical_factory','glass_factory','rubber_factory','machinery_factory'
   );
