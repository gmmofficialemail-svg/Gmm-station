-- GMM evidence-gated inbound payment intents and idempotency.
BEGIN;
CREATE TABLE IF NOT EXISTS gmm_inbound_payments (
  payment_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency='USD'),
  source_reference TEXT NOT NULL,
  idempotency_hash CHAR(64) NOT NULL,
  request_fingerprint CHAR(64) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_evidence','posted')),
  evidence_reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(owner_id,idempotency_hash),
  UNIQUE(source_reference)
);
CREATE INDEX IF NOT EXISTS gmm_inbound_payments_owner_created_idx ON gmm_inbound_payments(owner_id,created_at DESC);
COMMIT;
