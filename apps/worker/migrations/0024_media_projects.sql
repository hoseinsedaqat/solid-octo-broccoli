-- Timed film and game projects. Each instance records its agreed price and
-- income, so adding an unlimited project does not overwrite previous ones.
CREATE TABLE media_projects (
  id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  project_key TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('game', 'film')),
  name_fa TEXT NOT NULL,
  emoji TEXT NOT NULL,
  cost INTEGER NOT NULL CHECK (cost > 0),
  daily_income INTEGER NOT NULL CHECK (daily_income > 0),
  unique_limit INTEGER NOT NULL CHECK (unique_limit IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'building' CHECK (status IN ('building','active')),
  started_at INTEGER NOT NULL,
  completes_at INTEGER NOT NULL,
  activated_at INTEGER,
  completion_key TEXT UNIQUE,
  delivery_telegram_id INTEGER,
  delivery_status TEXT CHECK (delivery_status IS NULL OR delivery_status IN ('pending','sending','delivered','unknown')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivery_claim TEXT,
  delivery_claimed_at INTEGER,
  delivery_next_at INTEGER,
  delivery_error TEXT,
  delivery_message_id INTEGER
);
CREATE UNIQUE INDEX ux_media_project_one_per_nation ON media_projects (nation_id, project_key) WHERE unique_limit = 1;
CREATE INDEX ix_media_project_due ON media_projects (status, completes_at, nation_id);
CREATE INDEX ix_media_project_nation ON media_projects (nation_id, category, status);
CREATE INDEX ix_media_project_delivery ON media_projects (delivery_status, delivery_next_at);

-- A per-attempt marker ensures a retried/simultaneous income credit cannot
-- advance a stale cycle or mutate treasury using somebody else's pending row.
ALTER TABLE revenue_cycles ADD COLUMN attempt_key TEXT;
