-- 0020 — شهر اختصاصی («🏙️ ساخت شهر اختصاصی») + پروژه‌های درآمدزا + گزارش‌های چندرسانه‌ای حمله
-- cities: نام آزاد به انتخاب بازیکن؛ نام برای هر کشور یکتا (بدون تکرار در یک کشور).
-- وضعیت building تا سررسید completes_at؛ sweepCities آن را active می‌کند.
-- شهرها به ملت گره می‌خورند (nation_id) — اگر مالکیت کشور تغییر کند، شهرها خودکار منتقل می‌شوند.
CREATE TABLE IF NOT EXISTS nation_cities (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  nation_id     INTEGER NOT NULL REFERENCES nations (id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'active')),
  created_at    INTEGER NOT NULL,
  completes_at  INTEGER NOT NULL,
  built_at      INTEGER,
  updated_at    INTEGER NOT NULL DEFAULT (strftime('%s', 'now')),
  UNIQUE (nation_id, name COLLATE NOCASE)
);
CREATE INDEX IF NOT EXISTS ix_nation_cities_nation ON nation_cities (nation_id);
CREATE INDEX IF NOT EXISTS ix_nation_cities_due ON nation_cities (status, completes_at);
