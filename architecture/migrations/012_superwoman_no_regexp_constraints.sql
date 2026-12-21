-- Superwoman outside processor: remove regexp CHECK constraints that
-- raised "syntax error in regexp pattern near index 8" on card send
-- confirm. Same formats, checked with length/translate, no regexp.
BEGIN;
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.conname, t.relname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname IN ('gmm_accounts','gmm_cards','gmm_card_authorizations')
      AND pg_get_constraintdef(c.oid) LIKE '%~%'
  LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.relname, r.conname);
  END LOOP;
END $$;
ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_account_number_format
  CHECK (account_number IS NULL OR (length(account_number)=10 AND translate(account_number,'0123456789','')=''));
ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_internal_routing_code_format
  CHECK (internal_routing_code IS NULL OR (length(internal_routing_code)=11 AND left(internal_routing_code,3)='GMM' AND translate(substr(internal_routing_code,4),'0123456789','')=''));
ALTER TABLE gmm_accounts ADD CONSTRAINT gmm_accounts_creation_idempotency_pair
  CHECK ((account_creation_idempotency_hash IS NULL AND account_creation_fingerprint IS NULL)
    OR (length(account_creation_idempotency_hash)=64 AND translate(account_creation_idempotency_hash,'0123456789abcdef','')=''
    AND length(account_creation_fingerprint)=64 AND translate(account_creation_fingerprint,'0123456789abcdef','')=''));
DO $$ BEGIN
  IF to_regclass('gmm_cards') IS NOT NULL THEN
    ALTER TABLE gmm_cards ADD CONSTRAINT gmm_cards_last4_format
      CHECK (last4 IS NULL OR (length(last4)=4 AND translate(last4,'0123456789','')=''));
  END IF;
  IF to_regclass('gmm_card_authorizations') IS NOT NULL THEN
    ALTER TABLE gmm_card_authorizations ADD CONSTRAINT gmm_card_authorizations_mcc_format
      CHECK (length(merchant_category_code)=4 AND translate(merchant_category_code,'0123456789','')='');
  END IF;
END $$;
COMMIT;
