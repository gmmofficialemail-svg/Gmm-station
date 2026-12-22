-- Superwoman executor (2026-12-22, owner design).
-- Superwoman is the executor for the seven external outgoing doors:
-- an activated door creates a durable Superwoman execution instruction;
-- Superwoman executes through her app capabilities and confirms with
-- bound external proof after activation/execution. No outside provider
-- certifies GMM, and nothing is marked delivered before that proof.
CREATE TABLE IF NOT EXISTS gmm_superwoman_executions (
  execution_reference TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  transfer_id TEXT NOT NULL,
  destination_kind TEXT NOT NULL CHECK (destination_kind IN
    ('bank','venmo','card','western_union','moneygram','cash_app','onepay')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  recipient_reference TEXT NOT NULL,
  destination_last4 TEXT,
  source_account_id TEXT,
  status TEXT NOT NULL DEFAULT 'awaiting_superwoman_execution' CHECK (status IN
    ('awaiting_superwoman_execution','delivered','failed')),
  external_reference TEXT,
  evidence_reference TEXT,
  failure_reason TEXT,
  payload_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS gmm_superwoman_executions_status_idx
  ON gmm_superwoman_executions (status, created_at);
CREATE INDEX IF NOT EXISTS gmm_superwoman_executions_kind_status_idx
  ON gmm_superwoman_executions (destination_kind, status);
