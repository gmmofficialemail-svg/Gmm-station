BEGIN;
ALTER TABLE external_bank_customers
  ADD COLUMN IF NOT EXISTS provider_customer_type TEXT NOT NULL DEFAULT 'customer';
COMMIT;
