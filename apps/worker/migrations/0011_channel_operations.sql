-- 0011: کانال رسمی اخبار + عملیات نظامی پیشرفته (حمله موشکی با واکنش مدافع)،
-- بلایای طبیعی، بازار ارز، دین/حکومت کشور و رضایت مردم.

-- ۱) مشخصات سیاسی/مذهبی کشور
ALTER TABLE nations ADD COLUMN government TEXT NOT NULL DEFAULT 'جمهوری';
ALTER TABLE nations ADD COLUMN religion TEXT NOT NULL DEFAULT 'اسلام';
ALTER TABLE nations ADD COLUMN at_war_since INTEGER;

-- ۲) کشش اجتماعی کشور (رضایت/ثبات) روی وضعیت موجود
ALTER TABLE nation_state_ext ADD COLUMN satisfaction REAL NOT NULL DEFAULT 85;
ALTER TABLE nation_state_ext ADD COLUMN stability REAL NOT NULL DEFAULT 85;
ALTER TABLE nation_state_ext ADD COLUMN last_disaster_at INTEGER;
ALTER TABLE nation_state_ext ADD COLUMN last_disaster_type TEXT;

-- ۳) بازار ارز جهانی
CREATE TABLE IF NOT EXISTS currency_rates (
  currency_key TEXT PRIMARY KEY,
  name_fa      TEXT NOT NULL,
  emoji        TEXT NOT NULL,
  buy_rate     REAL NOT NULL CHECK (buy_rate > 0),   -- سکهٔ مورد نیاز برای خرید ۱ واحد
  sell_rate    REAL NOT NULL CHECK (sell_rate > 0),  -- سکهٔ دریافتی بابت فروش ۱ واحد
  updated_at   INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
INSERT OR IGNORE INTO currency_rates (currency_key, name_fa, emoji, buy_rate, sell_rate) VALUES
  ('usd', 'دلار آمریکا', '🇺🇸', 95000, 92000),
  ('eur', 'یورو', '🇪🇺', 103000, 100000),
  ('gbp', 'پوند انگلیس', '🇬🇧', 121000, 117500),
  ('cny', 'یوان چین', '🇨🇳', 13500, 13000),
  ('jpy', 'ین ژاپن', '🇯🇵', 620, 600),
  ('rub', 'روبل روسیه', '🇷🇺', 1100, 1050);

CREATE TABLE IF NOT EXISTS nation_currencies (
  nation_id    INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  currency_key TEXT NOT NULL REFERENCES currency_rates (currency_key) ON DELETE CASCADE,
  amount       REAL NOT NULL DEFAULT 0 CHECK (amount >= 0),
  updated_at   INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  PRIMARY KEY (nation_id, currency_key)
);
CREATE INDEX IF NOT EXISTS ix_nation_currencies_nation ON nation_currencies (nation_id);

-- ۴) عملیات حملهٔ موشکی (حمله → هشدار مدافع → واکنش یا انقضا → گزارش نهایی کانال)
CREATE TABLE IF NOT EXISTS missile_strikes (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  attacker_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  defender_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  war_id               INTEGER REFERENCES wars (id) ON DELETE SET NULL,
  attacker_name        TEXT NOT NULL,
  attacker_flag        TEXT NOT NULL,
  defender_name        TEXT NOT NULL,
  defender_flag        TEXT NOT NULL,
  equipment_json       TEXT NOT NULL,
  missiles_fired       INTEGER NOT NULL CHECK (missiles_fired > 0),
  reaction             TEXT CHECK (reaction IN ('air_defense','intercept','jets','radar','counter','none')),
  reaction_deadline    INTEGER NOT NULL,
  intercept_chance     REAL,
  intercepted          INTEGER NOT NULL DEFAULT 0,
  hit                  INTEGER NOT NULL DEFAULT 0,
  damage_json          TEXT,
  defense_report       TEXT,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','resolved','auto_resolved')),
  seed                 INTEGER NOT NULL,
  channel_message_id   INTEGER,
  created_at           INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  resolved_at          INTEGER
);
CREATE INDEX IF NOT EXISTS ix_strikes_defender_status ON missile_strikes (defender_nation_id, status);
CREATE INDEX IF NOT EXISTS ix_strikes_status_deadline ON missile_strikes (status, reaction_deadline);

-- ۵) بلایای طبیعی و حوادث ملی (خودکار و دستی توسط ادمین)
CREATE TABLE IF NOT EXISTS disasters (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  nation_id         INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  type              TEXT NOT NULL,
  name_fa           TEXT NOT NULL,
  emoji             TEXT NOT NULL,
  severity_percent  REAL NOT NULL CHECK (severity_percent > 0 AND severity_percent <= 100),
  severity_label    TEXT NOT NULL,
  cash_lost         INTEGER NOT NULL DEFAULT 0,
  oil_lost          REAL NOT NULL DEFAULT 0,
  iron_lost         REAL NOT NULL DEFAULT 0,
  gold_lost         REAL NOT NULL DEFAULT 0,
  industry_lost     REAL NOT NULL DEFAULT 0,
  population_lost   INTEGER NOT NULL DEFAULT 0,
  income_cut        REAL NOT NULL DEFAULT 0,
  is_manual         INTEGER NOT NULL DEFAULT 0 CHECK (is_manual IN (0,1)),
  created_by_user_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX IF NOT EXISTS ix_disasters_nation_time ON disasters (nation_id, created_at DESC);

-- ۶) بیانیه‌های جنگ (اعلام جنگ بدون ورود به نبرد؛ وضعیت جنگ میان دو کشور ثبت می‌شود)
CREATE TABLE IF NOT EXISTS war_declarations (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  attacker_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  target_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  attacker_name      TEXT NOT NULL,
  attacker_flag      TEXT NOT NULL,
  target_name        TEXT NOT NULL,
  target_flag        TEXT NOT NULL,
  description        TEXT NOT NULL,
  channel_message_id INTEGER,
  created_at         INTEGER NOT NULL DEFAULT (strftime('%s','now'))
);
CREATE INDEX IF NOT EXISTS ix_war_decl_pair ON war_declarations (attacker_nation_id, target_nation_id, created_at DESC);
