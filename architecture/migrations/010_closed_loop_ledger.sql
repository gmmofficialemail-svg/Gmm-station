-- Closed-loop double-entry ledger (video code tweaked for Superwoman GMM).
-- Omnibus custody layer + ledger_accounts/journal_transactions/ledger_entries
-- views over the append-only GMM journal. BIGINT minor units throughout.
BEGIN;

INSERT INTO gmm_accounts (account_id, owner_id, currency, posted_minor, reserved_minor, account_kind, status)
VALUES ('gmm-omnibus-cash', 'superwoman-owner', 'USD', 0, 0, 'omnibus_cash', 'active')
ON CONFLICT (account_id) DO NOTHING;

CREATE OR REPLACE VIEW ledger_accounts AS
SELECT account_id AS id, owner_id,
  CASE WHEN account_kind = 'omnibus_cash' THEN 'ASSET' ELSE 'LIABILITY' END AS account_type,
  currency,
  CASE WHEN account_kind = 'omnibus_cash' THEN 'OMNIBUS_CASH' ELSE 'USER_AVAILABLE' END AS purpose,
  posted_minor, reserved_minor, created_at
FROM gmm_accounts;

CREATE OR REPLACE VIEW journal_transactions AS
SELECT journal_id AS id, journal_reference AS idempotency_key, journal_kind AS kind,
  'posted'::text AS status, amount_minor, currency, created_at
FROM gmm_ledger_journals;

CREATE OR REPLACE VIEW ledger_entries AS
SELECT journal_id AS transaction_id, debit_account_id AS account_id,
  'DEBIT'::text AS direction, amount_minor, created_at FROM gmm_ledger_journals
UNION ALL
SELECT journal_id, credit_account_id, 'CREDIT', amount_minor, created_at FROM gmm_ledger_journals;

CREATE INDEX IF NOT EXISTS idx_entries_account ON gmm_ledger_journals (debit_account_id);
CREATE INDEX IF NOT EXISTS idx_entries_tx ON gmm_ledger_journals (journal_id);

-- Daily invariant: customer LIABILITY posted total must equal OMNIBUS_CASH.
CREATE OR REPLACE VIEW gmm_daily_invariant AS
SELECT
  (SELECT COALESCE(SUM(posted_minor),0) FROM gmm_accounts WHERE account_kind <> 'omnibus_cash') AS liability_minor,
  (SELECT COALESCE(SUM(reserved_minor),0) FROM gmm_accounts WHERE account_kind <> 'omnibus_cash') AS hold_minor,
  (SELECT COALESCE(posted_minor,0) FROM gmm_accounts WHERE account_id = 'gmm-omnibus-cash') AS omnibus_cash_minor,
  ((SELECT COALESCE(SUM(posted_minor),0) FROM gmm_accounts WHERE account_kind <> 'omnibus_cash')
   = (SELECT COALESCE(posted_minor,0) FROM gmm_accounts WHERE account_id = 'gmm-omnibus-cash')) AS ok;

COMMIT;
