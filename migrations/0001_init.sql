-- MailLess schema
-- Instance-level key/value settings (e.g. the generated session signing secret).
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One mapping = one ingest workflow (contact form, support request, ...).
CREATE TABLE IF NOT EXISTS mappings (
  id                 TEXT PRIMARY KEY,
  slug               TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  mode               TEXT NOT NULL CHECK (mode IN ('server','browser')),

  sender_email       TEXT NOT NULL,
  sender_name        TEXT NOT NULL DEFAULT '',
  sender_domain      TEXT NOT NULL,
  receiver_email     TEXT NOT NULL,

  subject_template   TEXT NOT NULL DEFAULT '[{{mapping}}] New message from {{name}}',
  reply_to_field     TEXT NOT NULL DEFAULT 'email',

  allowed_origins    TEXT NOT NULL DEFAULT '[]',   -- JSON string[]
  honeypot_field     TEXT NOT NULL DEFAULT '',
  turnstile_secret   TEXT NOT NULL DEFAULT '',
  filters            TEXT NOT NULL DEFAULT '{}',   -- JSON Filters

  rate_limit_max     INTEGER NOT NULL DEFAULT 5,
  rate_limit_window  INTEGER NOT NULL DEFAULT 60,  -- seconds
  daily_limit        INTEGER NOT NULL DEFAULT 200, -- 0 = unlimited
  retention_days     INTEGER,                      -- NULL = instance default

  verified_at        INTEGER NOT NULL,             -- when the delivery target was confirmed by test code
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

-- Per-mapping API keys for server-to-server calls. Only the SHA-256 hash is stored.
CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  mapping_id   TEXT NOT NULL REFERENCES mappings(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_mapping ON api_keys(mapping_id);

-- Every submission that reached the pipeline (after auth + rate limiting).
CREATE TABLE IF NOT EXISTS messages (
  id             TEXT PRIMARY KEY,
  mapping_id     TEXT NOT NULL REFERENCES mappings(id) ON DELETE CASCADE,
  status         TEXT NOT NULL CHECK (status IN ('sent','failed','filtered','honeypot')),
  is_test        INTEGER NOT NULL DEFAULT 0,
  error_code     TEXT,
  error_message  TEXT,
  sender_email   TEXT NOT NULL,
  receiver_email TEXT NOT NULL,
  subject        TEXT NOT NULL DEFAULT '',
  reply_to       TEXT,
  payload        TEXT NOT NULL DEFAULT '{}',      -- JSON [[key, value], ...] (sanitized)
  email_id       TEXT,                            -- Cloudflare Email Service message id
  visitor_hash   TEXT,
  country        TEXT,
  origin         TEXT,
  user_agent     TEXT,
  auth_via       TEXT,                            -- 'api_key' | 'origin' | 'dashboard'
  duration_ms    INTEGER,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_mapping_created ON messages(mapping_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status, created_at DESC);

-- Delivery-target confirmation: a code is emailed to the receiver; the mapping can only be
-- saved once the code has been entered.
CREATE TABLE IF NOT EXISTS email_tests (
  id             TEXT PRIMARY KEY,
  sender_email   TEXT NOT NULL,
  receiver_email TEXT NOT NULL,
  code_hash      TEXT NOT NULL,
  attempts       INTEGER NOT NULL DEFAULT 0,
  expires_at     INTEGER NOT NULL,
  confirmed_at   INTEGER,
  consumed_at    INTEGER,
  created_at     INTEGER NOT NULL
);

-- Fixed-window counters for rate limiting (ingest + dashboard login).
CREATE TABLE IF NOT EXISTS rate_counters (
  key         TEXT PRIMARY KEY,
  count       INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_counters_expires ON rate_counters(expires_at);
