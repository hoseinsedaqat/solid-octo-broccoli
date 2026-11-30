-- 0013: بستهٔ توسعه — تحریم‌های اقتصادی، کمک مالی خارجی، بازار تجاری بازیکن‌به‌بازیکن،
-- تاریخچهٔ نوسان ارز، نوع حمله، رشد جمعیت، دین/حکومت از قبل در 0011 هستند.

-- ─── ۱) تحریم‌های اقتصادی
CREATE TABLE IF NOT EXISTS nation_sanctions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  type           TEXT NOT NULL CHECK (type IN ('oil','financial','trade','full')),
  reason         TEXT NOT NULL DEFAULT '',
  starts_at      INTEGER NOT NULL,
  ends_at        INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','lifted','expired')),
  lifted_at      INTEGER,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sanctions_pair ON nation_sanctions (from_nation_id, to_nation_id, status);
CREATE INDEX IF NOT EXISTS ix_sanctions_target ON nation_sanctions (to_nation_id, status);

CREATE TABLE IF NOT EXISTS sanction_lift_requests (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  sanction_id    INTEGER NOT NULL REFERENCES nation_sanctions (id) ON DELETE CASCADE,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE, -- تحریم‌کننده
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE, -- تحریمی (درخواست‌دهنده)
  message        TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  created_at     INTEGER NOT NULL,
  responded_at   INTEGER
);
CREATE INDEX IF NOT EXISTS ix_lift_requests_pair ON sanction_lift_requests (from_nation_id, to_nation_id, status);

CREATE TABLE IF NOT EXISTS sanction_contracts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  sanction_id    INTEGER NOT NULL REFERENCES nation_sanctions (id) ON DELETE CASCADE,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('full_lift','oil_resume','goods_resume','financial_resume','compensation','term')),
  compensation   INTEGER NOT NULL DEFAULT 0,
  duration_days  INTEGER NOT NULL DEFAULT 7,
  starts_at      INTEGER,
  ends_at        INTEGER,
  status         TEXT NOT NULL DEFAULT 'negotiating' CHECK (status IN ('negotiating','accepted','active','completed','cancelled')),
  created_at     INTEGER NOT NULL,
  responded_at   INTEGER
);
CREATE INDEX IF NOT EXISTS ix_sanction_contracts_pair ON sanction_contracts (from_nation_id, to_nation_id, status);

-- ─── ۲) کمک مالی خارجی
CREATE TABLE IF NOT EXISTS nation_aids (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  amount         INTEGER NOT NULL CHECK (amount > 0),
  reason         TEXT NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_nation_aids_to ON nation_aids (to_nation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_nation_aids_from ON nation_aids (from_nation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS aid_requests (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  from_nation_id  INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE, -- درخواست‌کننده
  to_nation_id    INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE, -- از چه کشوری
  amount          INTEGER NOT NULL CHECK (amount > 0),
  reason          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  accepted_amount INTEGER,
  created_at      INTEGER NOT NULL,
  responded_at    INTEGER
);
CREATE INDEX IF NOT EXISTS ix_aid_requests_to ON aid_requests (to_nation_id, status);

-- ─── ۳) بازار تجاری بازیکن‌به‌بازیکن
CREATE TABLE IF NOT EXISTS trade_offers (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  give_kind      TEXT NOT NULL DEFAULT 'resource' CHECK (give_kind IN ('coin','resource')),
  give_resource  TEXT NOT NULL DEFAULT '',
  give_qty       INTEGER NOT NULL CHECK (give_qty > 0),
  want_kind      TEXT NOT NULL CHECK (want_kind IN ('coin','resource')),
  want_resource  TEXT,
  want_qty       INTEGER,
  want_amount    INTEGER,
  message        TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','cancelled','expired')),
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  responded_at   INTEGER
);
CREATE INDEX IF NOT EXISTS ix_trade_offers_to ON trade_offers (to_nation_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_trade_offers_from ON trade_offers (from_nation_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS nation_trade_deals (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE, -- فروشنده روزانه
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE, -- خریدار روزانه
  resource_key   TEXT NOT NULL,
  qty_per_day    INTEGER NOT NULL CHECK (qty_per_day > 0),
  unit_price     INTEGER NOT NULL CHECK (unit_price >= 0),
  days           INTEGER NOT NULL CHECK (days BETWEEN 1 AND 30),
  runs_done      INTEGER NOT NULL DEFAULT 0,
  total_settled  INTEGER NOT NULL DEFAULT 0,
  fail_streak    INTEGER NOT NULL DEFAULT 0,
  next_run_at    INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'negotiating' CHECK (status IN ('negotiating','active','completed','cancelled','failed')),
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_trade_deals_due ON nation_trade_deals (status, next_run_at);

CREATE TABLE IF NOT EXISTS trade_routes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  from_nation_id INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  to_nation_id   INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  opened_at      INTEGER NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  UNIQUE (from_nation_id, to_nation_id)
);

-- ─── ۴) تاریخچهٔ نوسان ارز
CREATE TABLE IF NOT EXISTS currency_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  currency_key TEXT NOT NULL REFERENCES currency_rates (currency_key) ON DELETE CASCADE,
  old_buy     REAL NOT NULL,
  old_sell    REAL NOT NULL,
  new_buy     REAL NOT NULL,
  new_sell    REAL NOT NULL,
  source      TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto','admin','transactions')),
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_currency_history_key ON currency_history (currency_key, id DESC);

INSERT OR IGNORE INTO currency_rates (currency_key, name_fa, emoji, buy_rate, sell_rate) VALUES
  ('cad', 'دلار کانادا', '🇨🇦', 70000, 68000),
  ('aud', 'دلار استرالیا', '🇦🇺', 62000, 60000),
  ('chf', 'فرانک سوئیس', '🇨🇭', 108000, 105000),
  ('try', 'لیر ترکیه', '🇹🇷', 2800, 2700),
  ('sar', 'ریال سعودی', '🇸🇦', 25300, 24600),
  ('aed', 'درهم امارات', '🇦🇪', 25900, 25200),
  ('inr', 'روپیهٔ هند', '🇮🇳', 1140, 1100),
  ('brl', 'رئال برزیل', '🇧🇷', 17200, 16700),
  ('krw', 'وون کرهٔ جنوبی', '🇰🇷', 68, 66),
  ('zar', 'رند آفریقای جنوبی', '🇿🇦', 5300, 5100);

-- ─── ۵) نوع حمله (زمینی/هوایی/دریایی)
ALTER TABLE wars ADD COLUMN attack_type TEXT NOT NULL DEFAULT 'land';
ALTER TABLE missile_strikes ADD COLUMN attack_type TEXT NOT NULL DEFAULT 'land';

-- ─── ۶) رشد خودکار جمعیت (متغیر روزانه، در دیتابیس، بدون پیام کانال)
ALTER TABLE nation_state_ext ADD COLUMN population_bonus INTEGER NOT NULL DEFAULT 0;
ALTER TABLE nation_state_ext ADD COLUMN last_population_growth_at INTEGER;

-- ─── ۷) حذف کشور: کاتالوگ را هنگام حذف آزاد می‌کنیم (کد اپلیکیشن) — فقط ایندکس‌ها
CREATE INDEX IF NOT EXISTS ix_catalog_release ON nation_catalog (owner_nation_id);
