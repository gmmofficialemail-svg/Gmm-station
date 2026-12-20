-- Durable owner sessions for the GMM-native Superwoman API.
BEGIN;
CREATE TABLE IF NOT EXISTS gmm_owner_sessions (
  session_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS gmm_owner_sessions_owner_expiry_idx ON gmm_owner_sessions(owner_id,expires_at);
CREATE INDEX IF NOT EXISTS gmm_owner_sessions_active_idx ON gmm_owner_sessions(token_hash) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS gmm_owner_login_attempts (
  source_hash CHAR(64) PRIMARY KEY,
  attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0),
  window_started_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS gmm_owner_login_attempts_window_idx ON gmm_owner_login_attempts(window_started_at);
COMMIT;
