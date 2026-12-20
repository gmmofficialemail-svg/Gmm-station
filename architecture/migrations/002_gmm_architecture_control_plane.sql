-- GMM architecture control-plane tables. Review and apply only with production DB owner.
BEGIN;
CREATE TABLE IF NOT EXISTS gmm_entities (
 entity_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, legal_name TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','verified','restricted','closed')),
 verification_reference TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gmm_owner_mandates (
 mandate_id UUID PRIMARY KEY, owner_id TEXT NOT NULL, entity_id TEXT NOT NULL REFERENCES gmm_entities(entity_id),
 capability TEXT NOT NULL, reference TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('active','revoked','expired')),
 expires_at TIMESTAMPTZ NOT NULL, evidence_reference TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS gmm_sponsor_approvals (
 approval_id UUID PRIMARY KEY, sponsor_id TEXT NOT NULL, program_id TEXT NOT NULL, capability TEXT NOT NULL,
 reference TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('pending','active','suspended','expired')),
 expires_at TIMESTAMPTZ NOT NULL, approval_evidence_reference TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(sponsor_id,program_id,capability)
);
CREATE TABLE IF NOT EXISTS gmm_external_accounts (
 external_account_id UUID PRIMARY KEY, owner_id TEXT NOT NULL, token_hash CHAR(64) NOT NULL,
 institution_id TEXT NOT NULL, account_fingerprint CHAR(64) NOT NULL,
 verification_evidence_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','verified','revoked')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(owner_id,token_hash)
);
CREATE TABLE IF NOT EXISTS gmm_reconciliation_exceptions (
 exception_id UUID PRIMARY KEY, account_id TEXT NOT NULL, reference TEXT NOT NULL, reason TEXT NOT NULL,
 detected_at TIMESTAMPTZ NOT NULL, resolved_at TIMESTAMPTZ, resolution_reference TEXT
);
CREATE INDEX IF NOT EXISTS gmm_reconciliation_open_idx ON gmm_reconciliation_exceptions(account_id,detected_at) WHERE resolved_at IS NULL;
COMMIT;
