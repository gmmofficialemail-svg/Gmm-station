-- Complete account/entity linkage and durable webhook claim fields.
-- Apply only after reviewing existing production rows and taking a backup.
BEGIN;
ALTER TABLE gmm_accounts ADD COLUMN IF NOT EXISTS entity_id TEXT;
DO $$ BEGIN
  ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_entity_fk FOREIGN KEY (entity_id) REFERENCES gmm_entities(entity_id);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS gmm_accounts_owner_entity_idx ON gmm_accounts(owner_id,entity_id);
ALTER TABLE gmm_webhook_inbox ADD COLUMN IF NOT EXISTS attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0);
ALTER TABLE gmm_webhook_inbox ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE gmm_webhook_inbox ADD COLUMN IF NOT EXISTS claim_token UUID;
CREATE INDEX IF NOT EXISTS gmm_webhook_claimable_idx ON gmm_webhook_inbox(received_at) WHERE processed_at IS NULL AND claimed_at IS NULL;
COMMIT;
