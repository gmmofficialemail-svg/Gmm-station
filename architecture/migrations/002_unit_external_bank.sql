BEGIN;

CREATE TABLE IF NOT EXISTS external_bank_programs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL CHECK (provider='unit'),
  program_reference TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  approval_state TEXT NOT NULL DEFAULT 'not_configured',
  enabled_products JSONB NOT NULL DEFAULT '[]'::jsonb,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_bank_customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider='unit'),
  provider_customer_id TEXT NOT NULL UNIQUE,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  onboarding_state TEXT NOT NULL DEFAULT 'pending',
  compliance_state TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_bank_accounts (
  external_account_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id TEXT NOT NULL,
  customer_id UUID NOT NULL REFERENCES external_bank_customers(id),
  program_id UUID NOT NULL REFERENCES external_bank_programs(id),
  provider TEXT NOT NULL CHECK (provider='unit'),
  provider_account_id TEXT NOT NULL UNIQUE,
  provider_customer_id TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type='depositAccount'),
  provider_status TEXT NOT NULL DEFAULT 'unknown',
  environment TEXT NOT NULL CHECK (environment IN ('sandbox','production')),
  last_provider_check_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_bank_webhook_inbox (
  id BIGSERIAL PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  raw_payload JSONB NOT NULL,
  signature_verified_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  processing_error TEXT,
  UNIQUE(provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS external_bank_accounts_owner_idx
  ON external_bank_accounts(owner_user_id);
CREATE INDEX IF NOT EXISTS external_bank_webhook_pending_idx
  ON external_bank_webhook_inbox(received_at) WHERE processed_at IS NULL;

COMMIT;
