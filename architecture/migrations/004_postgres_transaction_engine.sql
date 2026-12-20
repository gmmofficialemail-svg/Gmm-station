-- Durable transaction-engine additions required by PostgresLedgerStore.
-- Review the existing database and take a recoverable backup before applying.
BEGIN;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS entity_id TEXT;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS sponsor_id TEXT;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS program_id TEXT;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS mandate_reference TEXT;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS institution_source_account_id TEXT;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS history JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS provider_recipient_reference TEXT;
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE gmm_transfers ADD COLUMN IF NOT EXISTS provider_name TEXT;

CREATE TABLE IF NOT EXISTS gmm_idempotency_records (
  idempotency_key TEXT PRIMARY KEY,
  request_fingerprint CHAR(64),
  transfer_id UUID REFERENCES gmm_transfers(transfer_id),
  account_id TEXT REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT CHECK (amount_minor IS NULL OR amount_minor > 0),
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS gmm_transfer_owner_idempotency_uq
  ON gmm_transfers(owner_id,idempotency_hash);
CREATE INDEX IF NOT EXISTS gmm_idempotency_transfer_idx
  ON gmm_idempotency_records(transfer_id);

-- Prevent negative available balances even if another writer bypasses the app.
ALTER TABLE gmm_accounts DROP CONSTRAINT IF EXISTS gmm_accounts_reserved_le_posted;
ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_reserved_le_posted
  CHECK (reserved_minor >= 0 AND reserved_minor <= posted_minor);
COMMIT;
