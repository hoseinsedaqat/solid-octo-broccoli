-- 0016: بلایای طبیعی — خسارت واقعی ۴ تا ۷٪ از دارایی‌های کشور
-- population_lost_total: مجموع تلفات جمعیتی (از عدد مشتق‌شدهٔ جمعیت کم می‌شود)
-- منابع کامل به‌صورت JSON برای ثبت دقیق هر منبع؛ تجهیزات تخریب‌شده برای زیرساخت
ALTER TABLE nation_state_ext ADD COLUMN population_lost_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE disasters ADD COLUMN gas_lost REAL NOT NULL DEFAULT 0;
ALTER TABLE disasters ADD COLUMN uranium_lost REAL NOT NULL DEFAULT 0;
ALTER TABLE disasters ADD COLUMN diamond_lost REAL NOT NULL DEFAULT 0;
ALTER TABLE disasters ADD COLUMN resources_json TEXT;
ALTER TABLE disasters ADD COLUMN equipment_lost_json TEXT;
