-- Durable, attempt-scoped completion records: they gate grants and queue one
-- private notification in the same transaction that completes a project.
ALTER TABLE nation_cities ADD COLUMN completion_key TEXT;
CREATE TABLE construction_notices (
  event_id TEXT PRIMARY KEY,
  nation_id INTEGER NOT NULL REFERENCES nations(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  telegram_id INTEGER,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  attempt_key TEXT NOT NULL,
  completed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','delivered','unknown','none')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at INTEGER,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  message_id INTEGER
);
CREATE INDEX ix_construction_notice ON construction_notices(status, next_attempt_at, created_at);
