-- PostgreSQL production schema foundation for Superwoman GMM.
-- Apply only after review against the actual Phone22 backend schema.
-- This migration does not configure external institution credentials or move funds.

BEGIN;

CREATE TABLE IF NOT EXISTS gmm_accounts (
  account_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  posted_minor BIGINT NOT NULL DEFAULT 0 CHECK (posted_minor >= 0),
  reserved_minor BIGINT NOT NULL DEFAULT 0 CHECK (reserved_minor >= 0 AND reserved_minor <= posted_minor),
  account_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','restricted','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gmm_transfers (
  transfer_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  destination_token TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  state TEXT NOT NULL CHECK (state IN ('created','authorizing','verified','authorized','reserved','submitted','processing','settled','failed','ambiguous')),
  provider_name TEXT,
  provider_reference TEXT,
  authorization_reference TEXT,
  recipient_verification_reference TEXT,
  request_fingerprint CHAR(64) NOT NULL,
  idempotency_hash CHAR(64) NOT NULL,
  last_error_code TEXT,
  status_evidence JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, idempotency_hash),
  UNIQUE (provider_name, provider_reference)
);

CREATE TABLE IF NOT EXISTS gmm_ledger_journals (
  journal_id UUID PRIMARY KEY,
  journal_reference TEXT NOT NULL UNIQUE,
  journal_kind TEXT NOT NULL,
  debit_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  credit_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  transfer_id UUID REFERENCES gmm_transfers(transfer_id),
  evidence_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (debit_account_id <> credit_account_id)
);

CREATE TABLE IF NOT EXISTS gmm_transfer_reservations (
  transfer_id UUID PRIMARY KEY REFERENCES gmm_transfers(transfer_id),
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  status TEXT NOT NULL CHECK (status IN ('reserved','released','settled')),
  settlement_journal_reference TEXT UNIQUE REFERENCES gmm_ledger_journals(journal_reference),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gmm_webhook_inbox (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  provider_object_id TEXT,
  raw_payload JSONB NOT NULL,
  signature_verified_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  processing_error TEXT,
  PRIMARY KEY (provider, event_id)
);

CREATE TABLE IF NOT EXISTS gmm_outbox (
  outbox_id UUID PRIMARY KEY,
  event_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)
);

CREATE INDEX IF NOT EXISTS gmm_transfers_state_created_idx ON gmm_transfers(state, created_at);
CREATE INDEX IF NOT EXISTS gmm_transfers_provider_reference_idx ON gmm_transfers(provider_name, provider_reference);
CREATE INDEX IF NOT EXISTS gmm_webhook_inbox_unprocessed_idx ON gmm_webhook_inbox(received_at) WHERE processed_at IS NULL;
CREATE INDEX IF NOT EXISTS gmm_outbox_undelivered_idx ON gmm_outbox(created_at) WHERE delivered_at IS NULL;

CREATE OR REPLACE FUNCTION gmm_reject_journal_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'GMM_LEDGER_JOURNALS_ARE_APPEND_ONLY';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS gmm_ledger_journals_no_update ON gmm_ledger_journals;
CREATE TRIGGER gmm_ledger_journals_no_update
BEFORE UPDATE OR DELETE ON gmm_ledger_journals
FOR EACH ROW EXECUTE FUNCTION gmm_reject_journal_mutation();

COMMIT;
