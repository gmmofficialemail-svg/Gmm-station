-- Omnibus mapping / outside door / receiver receipts / merged accounts.
-- BIGINT minor units. Receipts immutable; journal lines balanced.
BEGIN;

INSERT INTO gmm_accounts (account_id, owner_id, currency, posted_minor, reserved_minor, account_kind, status)
VALUES ('gmm-suspense', 'superwoman-owner', 'USD', 0, 0, 'suspense', 'active')
ON CONFLICT (account_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS omnibus_accounts (
  omnibus_id TEXT PRIMARY KEY,
  institution_code TEXT NOT NULL,
  external_acct_ref TEXT NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  control_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (institution_code, external_acct_ref)
);

-- ledger_accounts: internal customer/control accounts (view over gmm_accounts).
DROP VIEW IF EXISTS ledger_accounts;
CREATE VIEW ledger_accounts AS
SELECT account_id, account_id AS id, owner_id,
  CASE WHEN account_kind IN ('omnibus_cash','internal_clearing') THEN 'ASSET' ELSE 'LIABILITY' END AS account_type,
  currency, status,
  CASE WHEN account_kind = 'omnibus_cash' THEN 'OMNIBUS_CASH'
       WHEN account_kind = 'suspense' THEN 'SUSPENSE' ELSE 'USER_AVAILABLE' END AS purpose,
  posted_minor, reserved_minor, created_at
FROM gmm_accounts;

CREATE TABLE IF NOT EXISTS omnibus_mappings (
  mapping_id UUID PRIMARY KEY,
  omnibus_id TEXT NOT NULL REFERENCES omnibus_accounts(omnibus_id),
  control_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  virtual_acct_ref TEXT,
  target_account_id TEXT REFERENCES gmm_accounts(account_id),
  effective_from TIMESTAMPTZ NOT NULL,
  effective_to TIMESTAMPTZ,
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);
CREATE INDEX IF NOT EXISTS idx_omnibus_mappings_resolve
  ON omnibus_mappings (omnibus_id, virtual_acct_ref, effective_from, effective_to);

CREATE TABLE IF NOT EXISTS account_merges (
  merge_id UUID PRIMARY KEY,
  source_account_id TEXT NOT NULL UNIQUE REFERENCES gmm_accounts(account_id),
  surviving_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  merged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_account_id <> surviving_account_id)
);

CREATE TABLE IF NOT EXISTS receiver_receipts (
  receipt_id UUID PRIMARY KEY,
  omnibus_id TEXT NOT NULL REFERENCES omnibus_accounts(omnibus_id),
  provider_event_id TEXT NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  raw_payload JSONB NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  external_target_ref TEXT,
  resolved_account_id TEXT REFERENCES gmm_accounts(account_id),
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','posted','suspense')),
  received_at TIMESTAMPTZ NOT NULL,
  UNIQUE (omnibus_id, provider_event_id)
);

-- Immutable raw receipt: only status/resolved_account_id may transition once.
CREATE OR REPLACE FUNCTION receiver_receipts_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.omnibus_id <> OLD.omnibus_id OR NEW.provider_event_id <> OLD.provider_event_id
     OR NEW.payload_sha256 <> OLD.payload_sha256 OR NEW.raw_payload <> OLD.raw_payload
     OR NEW.amount_minor <> OLD.amount_minor OR NEW.currency <> OLD.currency
     OR NEW.external_target_ref IS DISTINCT FROM OLD.external_target_ref
     OR NEW.received_at <> OLD.received_at THEN
    RAISE EXCEPTION 'RECEIVER_RECEIPT_IMMUTABLE';
  END IF;
  IF OLD.status <> 'received' AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'RECEIVER_RECEIPT_STATUS_FINAL';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS receiver_receipts_no_mutate ON receiver_receipts;
CREATE TRIGGER receiver_receipts_no_mutate BEFORE UPDATE OR DELETE ON receiver_receipts
  FOR EACH ROW EXECUTE FUNCTION receiver_receipts_immutable();

CREATE TABLE IF NOT EXISTS journal_entries (
  journal_id UUID PRIMARY KEY,
  receipt_id UUID REFERENCES receiver_receipts(receipt_id),
  merge_id UUID REFERENCES account_merges(merge_id),
  description TEXT NOT NULL,
  posted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS journal_lines (
  line_id BIGSERIAL PRIMARY KEY,
  journal_id UUID NOT NULL REFERENCES journal_entries(journal_id),
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  direction TEXT NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0)
);
CREATE INDEX IF NOT EXISTS idx_journal_lines_journal ON journal_lines (journal_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_account ON journal_lines (account_id);

-- Recursive merge redirect resolution.
CREATE OR REPLACE FUNCTION resolve_surviving_account(start_account_id TEXT)
RETURNS TEXT AS $$
  WITH RECURSIVE chain(account_id, depth) AS (
    SELECT start_account_id, 0
    UNION ALL
    SELECT m.surviving_account_id, c.depth + 1
    FROM chain c JOIN account_merges m ON m.source_account_id = c.account_id
    WHERE c.depth < 100
  )
  SELECT account_id FROM chain ORDER BY depth DESC LIMIT 1;
$$ LANGUAGE sql STABLE;

-- Daily reconcile: omnibus cash vs liabilities + receipt totals + suspense.
CREATE OR REPLACE VIEW gmm_daily_reconcile AS
SELECT i.*,
  (SELECT COALESCE(SUM(amount_minor),0) FROM receiver_receipts WHERE status='posted') AS receipts_posted_minor,
  (SELECT COALESCE(SUM(amount_minor),0) FROM receiver_receipts WHERE status='suspense') AS receipts_suspense_minor,
  (SELECT COALESCE(posted_minor,0) FROM gmm_accounts WHERE account_id='gmm-suspense') AS suspense_minor
FROM gmm_daily_invariant i;

COMMIT;
