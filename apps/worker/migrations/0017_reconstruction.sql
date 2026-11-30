-- 0017: بازسازی کشور — خسارت ساختاری واقعی (جنگ/فاجعه) + پروژه‌های بازسازی زمان‌دار
-- هر دسته از زیرساخت کشور یک ردیف در nation_damage_sites دارد؛ آسیب در درصد ثبت می‌شود (۰–۱۰۰).
-- بازسازی فقط برای بخش‌های دارای خسارت واقعی > ۰ ممکن است؛ تا تکمیل پروژه، درآمد ملی افت می‌کند.
-- nation_repair_projects: پروژهٔ بازسازی پرداخت‌شده و زمان‌دار — مانند nation_build_projects توسط cron یا sweep مسیر تکمیل می‌شود.

CREATE TABLE IF NOT EXISTS nation_damage_sites (
  nation_id      INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  category       TEXT NOT NULL CHECK (category IN ('cities','hospitals','factories','roads','power_plants','farmland','infrastructure')),
  damage_percent REAL NOT NULL DEFAULT 0 CHECK (damage_percent >= 0 AND damage_percent <= 100),
  source         TEXT,               -- 'war' | 'disaster'
  source_ref     TEXT,               -- شناسهٔ جنگ یا فاجعه برای پیگیری
  damaged_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (nation_id, category)
);

CREATE TABLE IF NOT EXISTS nation_repair_projects (
  id             TEXT PRIMARY KEY,
  nation_id      INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  category       TEXT NOT NULL CHECK (category IN ('cities','hospitals','factories','roads','power_plants','farmland','infrastructure')),
  damage_percent REAL NOT NULL CHECK (damage_percent > 0 AND damage_percent <= 100),
  cost           INTEGER NOT NULL CHECK (cost >= 0),
  status         TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed')),
  started_at     INTEGER NOT NULL,
  completes_at   INTEGER NOT NULL,
  created_at     INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX IF NOT EXISTS ix_repair_projects_nation ON nation_repair_projects (nation_id, status, completes_at);
CREATE INDEX IF NOT EXISTS ix_repair_projects_due ON nation_repair_projects (status, completes_at);
