-- Unit bank-issued deposit-account mappings.
-- Full account numbers are never stored in this application database.
BEGIN;

CREATE TABLE IF NOT EXISTS gmm_unit_customers (
  owner_id TEXT NOT NULL,
  unit_customer_id TEXT NOT NULL,
  customer_type TEXT NOT NULL CHECK (customer_type IN ('customer','individualCustomer','businessCustomer')),
  status TEXT NOT NULL CHECK (status IN ('active','restricted','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, unit_customer_id),
  UNIQUE (unit_customer_id)
);

CREATE TABLE IF NOT EXISTS gmm_unit_accounts (
  unit_account_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  unit_customer_id TEXT NOT NULL,
  routing_number CHAR(9) NOT NULL CHECK (routing_number ~ '^[0-9]{9}$'),
  account_last4 CHAR(4) NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'),
  status TEXT NOT NULL CHECK (status IN ('open','frozen','closed','unknown')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id, unit_customer_id)
    REFERENCES gmm_unit_customers(owner_id, unit_customer_id)
);

CREATE INDEX IF NOT EXISTS gmm_unit_accounts_owner_created_idx
  ON gmm_unit_accounts(owner_id, created_at DESC);

COMMIT;
