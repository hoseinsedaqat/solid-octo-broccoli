-- A single durable event covers one atomic rate change and its channel report.
-- Automatic events use a unique 30-minute UTC slot; slots are absolute instants,
-- independent of how the date is displayed to players.
ALTER TABLE currency_history ADD COLUMN event_id TEXT;
CREATE UNIQUE INDEX ix_currency_history_event_currency
  ON currency_history (event_id, currency_key) WHERE event_id IS NOT NULL;

CREATE TABLE currency_market_events (
  event_id TEXT PRIMARY KEY,
  cycle_slot INTEGER UNIQUE,
  source TEXT NOT NULL CHECK (source IN ('auto','admin')),
  expected_count INTEGER NOT NULL CHECK (expected_count >= 0),
  stored_count INTEGER NOT NULL CHECK (stored_count = expected_count),
  body TEXT NOT NULL,
  factors_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','delivered','unknown','empty')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claimed_at INTEGER,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  message_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ix_currency_market_delivery ON currency_market_events (status, next_attempt_at, created_at);
