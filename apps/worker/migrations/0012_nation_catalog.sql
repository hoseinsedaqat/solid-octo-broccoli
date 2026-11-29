-- 0012: کاتالوگ کشورها و گروهک‌های قابل انتخاب (انتخاب انحصاری بازیکنان)
-- قیمت‌های VIP تومانی هستند و از پنل ادمین «💎 قیمت VIP» قابل تغییرند.
-- هر گزینه فقط یک مالک دارد (owner_user_id)؛ انتخاب‌نشده‌ها در فهرست نمایش داده می‌شوند.

CREATE TABLE IF NOT EXISTS nation_catalog (
  key             TEXT PRIMARY KEY,
  name_fa         TEXT NOT NULL UNIQUE,
  flag            TEXT NOT NULL,
  tier            TEXT NOT NULL CHECK (tier IN ('vip','medium','regular','group')),
  sort_order      INTEGER NOT NULL,
  price_toman     INTEGER CHECK (price_toman IS NULL OR price_toman >= 0),
  owner_user_id   INTEGER REFERENCES users(id),
  owner_nation_id INTEGER REFERENCES nations(id),
  claimed_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_nation_catalog_owner ON nation_catalog(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_nation_catalog_tier ON nation_catalog(tier, owner_user_id, sort_order);

ALTER TABLE nations ADD COLUMN catalog_key TEXT REFERENCES nation_catalog(key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_nations_catalog_key ON nations(catalog_key) WHERE catalog_key IS NOT NULL;

-- ─── کشورهای VIP (پرداخت صرفاً پس از هماهنگی با مدیر؛ پس از تأیید، از همین پنل/با «تعیین کشور» اختصاص می‌یابند)
INSERT OR IGNORE INTO nation_catalog (key, name_fa, flag, tier, sort_order, price_toman) VALUES
  ('vip_usa', 'آمریکا',   '🇺🇸', 'vip', 1, 80000),
  ('vip_rus', 'روسیه',    '🇷🇺', 'vip', 2, 75000),
  ('vip_chn', 'چین',      '🇨🇳', 'vip', 3, 70000),
  ('vip_gbr', 'بریتانیا', '🇬🇧', 'vip', 4, 65000),
  ('vip_fra', 'فرانسه',   '🇫🇷', 'vip', 5, 60000),
  ('vip_deu', 'آلمان',    '🇩🇪', 'vip', 6, 55000),
  ('vip_ind', 'هند',      '🇮🇳', 'vip', 7, 50000);

-- ─── کشورهای متوسط
INSERT OR IGNORE INTO nation_catalog (key, name_fa, flag, tier, sort_order, price_toman) VALUES
  ('med_jpn', 'ژاپن',        '🇯🇵', 'medium', 1,  NULL),
  ('med_tur', 'ترکیه',       '🇹🇷', 'medium', 2,  NULL),
  ('med_irn', 'ایران',       '🇮🇷', 'medium', 3,  NULL),
  ('med_bra', 'برزیل',       '🇧🇷', 'medium', 4,  NULL),
  ('med_kor', 'کره جنوبی',   '🇰🇷', 'medium', 5,  NULL),
  ('med_sau', 'عربستان',     '🇸🇦', 'medium', 6,  NULL),
  ('med_ita', 'ایتالیا',     '🇮🇹', 'medium', 7,  NULL),
  ('med_pak', 'پاکستان',     '🇵🇰', 'medium', 8,  NULL),
  ('med_egy', 'مصر',         '🇪🇬', 'medium', 9,  NULL),
  ('med_pol', 'لهستان',      '🇵🇱', 'medium', 10, NULL),
  ('med_ukr', 'اوکراین',     '🇺🇦', 'medium', 11, NULL),
  ('med_esp', 'اسپانیا',     '🇪🇸', 'medium', 12, NULL),
  ('med_aus', 'استرالیا',    '🇦🇺', 'medium', 13, NULL),
  ('med_idn', 'اندونزی',     '🇮🇩', 'medium', 14, NULL);

-- ─── کشورهای معمولی
INSERT OR IGNORE INTO nation_catalog (key, name_fa, flag, tier, sort_order, price_toman) VALUES
  ('reg_dza', 'الجزایر',        '🇩🇿', 'regular', 1,  NULL),
  ('reg_arg', 'آرژانتین',       '🇦🇷', 'regular', 2,  NULL),
  ('reg_mex', 'مکزیک',          '🇲🇽', 'regular', 3,  NULL),
  ('reg_swe', 'سوئد',           '🇸🇪', 'regular', 4,  NULL),
  ('reg_nor', 'نروژ',           '🇳🇴', 'regular', 5,  NULL),
  ('reg_nld', 'هلند',           '🇳🇱', 'regular', 6,  NULL),
  ('reg_can', 'کانادا',         '🇨🇦', 'regular', 7,  NULL),
  ('reg_grc', 'یونان',          '🇬🇷', 'regular', 8,  NULL),
  ('reg_irq', 'عراق',           '🇮🇶', 'regular', 9,  NULL),
  ('reg_afg', 'افغانستان',      '🇦🇫', 'regular', 10, NULL),
  ('reg_vnm', 'ویتنام',         '🇻🇳', 'regular', 11, NULL),
  ('reg_zaf', 'آفریقای جنوبی',  '🇿🇦', 'regular', 12, NULL),
  ('reg_che', 'سوئیس',          '🇨🇭', 'regular', 13, NULL);

-- ─── گروهک‌ها (سیستم مستقل؛ با کشورهای عادی اشتباه گرفته نمی‌شوند)
INSERT OR IGNORE INTO nation_catalog (key, name_fa, flag, tier, sort_order, price_toman) VALUES
  ('grp_isis',       'داعش',      '🏴', 'group', 1, NULL),
  ('grp_taliban',    'طالبان',    '🌙', 'group', 2, NULL),
  ('grp_hamas',      'حماس',      '🟢', 'group', 3, NULL),
  ('grp_boko',       'بوکوحرام',  '⚫', 'group', 4, NULL),
  ('grp_hezbollah',  'حزب‌الله',  '🟡', 'group', 5, NULL),
  ('grp_qaeda',      'القاعده',   '⬛', 'group', 6, NULL);
