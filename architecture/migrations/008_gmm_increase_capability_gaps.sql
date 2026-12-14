-- GMM internal Increase capability records: rail-specific transfers (ACH, wire,
-- RTP, FedNow), mailed checks, check deposits, debit cards and card
-- authorizations, lockboxes and lockbox payments, and onboarding entities.
--
-- Backs src/postgres-capability-record-store.js. REVIEW against the intended
-- GMM PostgreSQL database before applying; this file has NOT been applied to
-- any database. Requires migrations 001-007 (gmm_accounts).
--
-- Storage model: each table keeps typed columns for constraints, indexes and
-- checks, plus `record` (JSONB) holding the full canonical record written by
-- the application in the same statement.
-- No full card numbers, CVVs, raw bank account/routing numbers or government
-- ID numbers are stored: only tokens, references and last-four digits.
-- Onboarding entities use gmm_onboarding_entities so they never collide with
-- the control-plane gmm_entities table from migration 002.
BEGIN;

CREATE TABLE IF NOT EXISTS gmm_rail_transfers (
  transfer_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  rail TEXT NOT NULL CHECK (rail IN ('ach','wire','rtp','fednow')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency = 'USD'),
  recipient_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('created','authorizing','reserved','submitted','ambiguous','settled','failed','canceled')),
  idempotency_hash CHAR(64) NOT NULL,
  provider_reference TEXT UNIQUE,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (owner_id, idempotency_hash)
);

CREATE TABLE IF NOT EXISTS gmm_check_mailings (
  check_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency = 'USD'),
  state TEXT NOT NULL CHECK (state IN ('created','authorizing','reserved','submitted','ambiguous','settled','failed','canceled')),
  idempotency_hash CHAR(64) NOT NULL,
  provider_reference TEXT UNIQUE,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE (owner_id, idempotency_hash)
);

CREATE TABLE IF NOT EXISTS gmm_check_deposits (
  deposit_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency = 'USD'),
  source_reference TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('pending_evidence','posted','rejected')),
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS gmm_cards (
  card_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  status TEXT NOT NULL CHECK (status IN ('pending_issuance','active','closed')),
  card_token TEXT UNIQUE,
  last4 CHAR(4) CHECK (last4 IS NULL OR last4 ~ '^[0-9]{4}$'),
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS gmm_card_authorizations (
  authorization_id UUID PRIMARY KEY,
  card_id UUID REFERENCES gmm_cards(card_id),
  owner_id TEXT,
  account_id TEXT REFERENCES gmm_accounts(account_id),
  card_token TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency = 'USD'),
  merchant_category_code CHAR(4) NOT NULL CHECK (merchant_category_code ~ '^[0-9]{4}$'),
  network_authorization_reference TEXT NOT NULL UNIQUE,
  decision TEXT NOT NULL CHECK (decision IN ('approved','declined')),
  state TEXT NOT NULL CHECK (state IN ('declined','held','captured','reversed')),
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (decision = 'declined' OR (card_id IS NOT NULL AND account_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS gmm_lockboxes (
  lockbox_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  status TEXT NOT NULL CHECK (status IN ('pending_institution_address','active','disabled')),
  mailing_address_reference TEXT,
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CHECK (status <> 'active' OR mailing_address_reference IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS gmm_lockbox_payments (
  payment_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  lockbox_id UUID NOT NULL REFERENCES gmm_lockboxes(lockbox_id),
  account_id TEXT NOT NULL REFERENCES gmm_accounts(account_id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency = 'USD'),
  source_reference TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('pending_evidence','posted','rejected')),
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS gmm_onboarding_entities (
  entity_id UUID PRIMARY KEY,
  owner_id TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('person','business')),
  state TEXT NOT NULL CHECK (state IN ('pending_verification','verified','rejected','suspended')),
  record JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

-- Idempotency keys: scope + sha256(owner:key) -> record id. Insert-only.
CREATE TABLE IF NOT EXISTS gmm_capability_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  record_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Append-only lifecycle history for every capability record.
CREATE TABLE IF NOT EXISTS gmm_capability_state_history (
  history_id BIGSERIAL PRIMARY KEY,
  collection TEXT NOT NULL,
  record_id UUID NOT NULL,
  state TEXT,
  recorded_at TIMESTAMPTZ NOT NULL,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS gmm_rail_transfers_owner_idx ON gmm_rail_transfers(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS gmm_check_mailings_owner_idx ON gmm_check_mailings(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS gmm_check_deposits_owner_idx ON gmm_check_deposits(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS gmm_cards_owner_idx ON gmm_cards(owner_id);
CREATE INDEX IF NOT EXISTS gmm_card_authorizations_card_day_idx ON gmm_card_authorizations(card_id, created_at);
CREATE INDEX IF NOT EXISTS gmm_lockboxes_owner_idx ON gmm_lockboxes(owner_id);
CREATE INDEX IF NOT EXISTS gmm_lockbox_payments_lockbox_idx ON gmm_lockbox_payments(lockbox_id, created_at);
CREATE INDEX IF NOT EXISTS gmm_onboarding_entities_owner_idx ON gmm_onboarding_entities(owner_id);
CREATE INDEX IF NOT EXISTS gmm_capability_state_history_record_idx ON gmm_capability_state_history(collection, record_id, history_id);

-- Records are never deleted; owner, amount and creation time never change.
CREATE OR REPLACE FUNCTION gmm_guard_capability_record() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'GMM_CAPABILITY_RECORDS_ARE_NEVER_DELETED';
  END IF;
  IF to_jsonb(NEW)->'owner_id' IS DISTINCT FROM to_jsonb(OLD)->'owner_id'
     OR to_jsonb(NEW)->'amount_minor' IS DISTINCT FROM to_jsonb(OLD)->'amount_minor'
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'GMM_CAPABILITY_RECORD_IDENTITY_IS_IMMUTABLE';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION gmm_reject_capability_append_only_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'GMM_CAPABILITY_TABLE_IS_APPEND_ONLY';
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['gmm_rail_transfers','gmm_check_mailings','gmm_check_deposits','gmm_cards','gmm_card_authorizations','gmm_lockboxes','gmm_lockbox_payments','gmm_onboarding_entities'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_guard', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION gmm_guard_capability_record()', t || '_guard', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['gmm_capability_idempotency','gmm_capability_state_history'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', t || '_append_only', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION gmm_reject_capability_append_only_mutation()', t || '_append_only', t);
  END LOOP;
END;
$$;

COMMIT;
