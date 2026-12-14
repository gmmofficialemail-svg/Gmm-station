-- GMM-owned internal account numbers and internal routing codes.
-- These identifiers route within GMM; they are not ABA routing numbers or
-- representations of external bank-network membership.
BEGIN;
ALTER TABLE gmm_accounts ADD COLUMN IF NOT EXISTS account_number VARCHAR(10);
ALTER TABLE gmm_accounts ADD COLUMN IF NOT EXISTS internal_routing_code TEXT;
ALTER TABLE gmm_accounts ADD COLUMN IF NOT EXISTS account_creation_idempotency_hash CHAR(64);
ALTER TABLE gmm_accounts ADD COLUMN IF NOT EXISTS account_creation_fingerprint CHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS gmm_accounts_account_number_unique ON gmm_accounts(account_number) WHERE account_number IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS gmm_accounts_internal_routing_code_unique ON gmm_accounts(internal_routing_code) WHERE internal_routing_code IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS gmm_accounts_owner_creation_idempotency_unique ON gmm_accounts(owner_id,account_creation_idempotency_hash) WHERE account_creation_idempotency_hash IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='gmm_accounts_account_number_format') THEN
    ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_account_number_format CHECK (account_number IS NULL OR account_number ~ '^[0-9]{10}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='gmm_accounts_internal_routing_code_format') THEN
    ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_internal_routing_code_format CHECK (internal_routing_code IS NULL OR internal_routing_code ~ '^GMM[0-9]{8}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='gmm_accounts_creation_idempotency_pair') THEN
    ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_creation_idempotency_pair CHECK ((account_creation_idempotency_hash IS NULL AND account_creation_fingerprint IS NULL) OR (account_creation_idempotency_hash ~ '^[0-9a-f]{64}$' AND account_creation_fingerprint ~ '^[0-9a-f]{64}$'));
  END IF;
END $$;
COMMIT;
