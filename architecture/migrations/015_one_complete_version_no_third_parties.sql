-- One complete version: no third parties, no static keys, no payment
-- processor. Welcome to Any and Everything is the external bank.
-- Supersedes Unit external-bank tables (002/003). Owner-approved deploy
-- step only; take a DB snapshot first. Dropping is intentional removal
-- of third-party provider state, replaced by Welcome evidence records
-- in the existing ledger/transfer tables.
DROP TABLE IF EXISTS external_bank_webhook_inbox;
DROP TABLE IF EXISTS external_bank_accounts;
DROP TABLE IF EXISTS external_bank_customers;
DROP TABLE IF EXISTS external_bank_programs;

-- Executor truthful states: internal references are never external proof.
ALTER TABLE gmm_superwoman_executions
  DROP CONSTRAINT IF EXISTS gmm_superwoman_executions_status_check;
ALTER TABLE gmm_superwoman_executions
  ADD CONSTRAINT gmm_superwoman_executions_status_check
  CHECK (status IN ('awaiting_superwoman_execution','submitted',
    'outcome_unknown','delivered','failed','not_sent','cancelled'));
