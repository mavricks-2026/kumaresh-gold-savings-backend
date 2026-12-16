CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE,
  mpin TEXT, profile_reviewed INTEGER NOT NULL DEFAULT 0,
  kyc_status TEXT NOT NULL DEFAULT 'not_started',
  kyc_type TEXT, bank_status TEXT NOT NULL DEFAULT 'not_started'
);
CREATE TABLE IF NOT EXISTS otp_challenges (
  id TEXT PRIMARY KEY, phone TEXT NOT NULL, verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL, otp_verified INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mpin_attempts (
  phone TEXT PRIMARY KEY, attempts INTEGER NOT NULL, reset_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mpin_recovery_challenges (
  challenge_id TEXT PRIMARY KEY REFERENCES otp_challenges(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mpin_recovery_sessions (
  token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS purities (
  id TEXT PRIMARY KEY, metal TEXT NOT NULL CHECK (metal IN ('gold', 'silver')),
  label TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rates (
  id TEXT PRIMARY KEY, purity_id TEXT NOT NULL REFERENCES purities(id),
  paise_per_gram INTEGER NOT NULL CHECK (paise_per_gram > 0),
  effective_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schemes (
  id TEXT PRIMARY KEY, purity_id TEXT NOT NULL REFERENCES purities(id),
  name TEXT NOT NULL, cadence TEXT NOT NULL,
  minimum_paise INTEGER NOT NULL CHECK (minimum_paise > 0), duration INTEGER
);
CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  scheme_id TEXT NOT NULL REFERENCES schemes(id), contribution_paise INTEGER NOT NULL,
  status TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  rate_id TEXT NOT NULL REFERENCES rates(id), scheme_id TEXT REFERENCES schemes(id),
  plan_id TEXT REFERENCES plans(id),
  total_paise INTEGER NOT NULL CHECK (total_paise > 0),
  weight INTEGER NOT NULL CHECK (weight > 0), expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id),
  plan_id TEXT REFERENCES plans(id), status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payment_attempts (
  id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
  request_key TEXT NOT NULL, scenario TEXT NOT NULL, status TEXT NOT NULL,
  UNIQUE(order_id, request_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_attempt
  ON payment_attempts(order_id) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS wallet_entries (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  purity_id TEXT NOT NULL REFERENCES purities(id), order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  weight INTEGER NOT NULL CHECK (weight > 0)
);
CREATE TABLE IF NOT EXISTS shops (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inventory (
  id TEXT PRIMARY KEY, shop_id TEXT NOT NULL REFERENCES shops(id),
  purity_id TEXT NOT NULL REFERENCES purities(id), name TEXT NOT NULL,
  weight INTEGER NOT NULL CHECK (weight > 0)
);
CREATE TABLE IF NOT EXISTS pickup_quotes (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  item_id TEXT NOT NULL REFERENCES inventory(id),
  item_weight INTEGER NOT NULL, reserved INTEGER NOT NULL CHECK (reserved > 0),
  due INTEGER NOT NULL CHECK (due >= 0), expires_at INTEGER NOT NULL,
  CHECK (reserved + due = item_weight)
);
CREATE TABLE IF NOT EXISTS pickup_requests (
  id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE REFERENCES pickup_quotes(id),
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  purity_id TEXT NOT NULL REFERENCES purities(id),
  kind TEXT NOT NULL, source_id TEXT NOT NULL UNIQUE,
  amount_paise INTEGER, weight INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_by_user ON activity(user_id, created_at DESC, id);
CREATE INDEX IF NOT EXISTS wallet_by_user ON wallet_entries(user_id, purity_id);
