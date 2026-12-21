-- Manual external submit outgoing path (2026-12-21).
-- GMM authorizes and reserves inside its 31 architectures; Lilith submits
-- through her outside bank/Venmo and records bound outside proof before
-- settlement. No third-party payment processor is added.
-- Expand transfer states for the prepared/submitted/returned lifecycle.
-- The original CHECK constraint from migration 001 is unnamed in some
-- deployments and named gmm_transfers_state_check in others; drop by
-- discovering constraints on gmm_transfers that mention state.
DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'gmm_transfers'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%state%'
  LOOP
    EXECUTE format('ALTER TABLE gmm_transfers DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE gmm_transfers
  ADD CONSTRAINT gmm_transfers_state_check
  CHECK (state IN (
    'created','authorizing','verified','authorized','reserved',
    'prepared_for_external_submit','submitted_externally',
    'submitted','processing','settled','failed','ambiguous',
    'cancelled','returned','reversed'
  ));
