# Increase capability architecture — internal GMM implementation

## Definition

Increase is an internal GMM architecture that supplies GMM with financial-infrastructure capabilities. It is not an external Increase account, API, payment processor, credential, endpoint, or authentication dependency. All owner access is handled by the GMM-owned Superwoman API.

Superwoman API is a separate GMM security layer that authenticates the owner before access to this architecture. Increase capabilities themselves do not perform authentication or depend on an external identity service.

## Current GMM capability composition

| Capability | GMM-owned implementation | Source state |
|---|---|---|
| Internal account opening and directory | `gmm-account-infrastructure.js`, `postgres-ledger-store.js` | Implemented in source; migration 006 pending |
| Internal account numbers | GMM-generated unique 10-digit account numbers, idempotent account opening and routing-code resolution | Implemented in source |
| Internal routing codes and resolution | GMM-generated `GMM`-prefixed routing codes with owner-scoped code resolution | Implemented in source; internal-only, not ABA |
| Internal account transfers | `internal-transfers.js`; owner-scoped, limit/consent-authorized, idempotent double-entry movement | Implemented and tested in source; internal ledger movement only |
| Ledger and balances | `ledger.js`, `postgres-ledger-store.js` | Implemented in source; production database activation pending |
| Outbound payment intents and controls | `transfers.js`, `authorization.js`, `payment-engine.js` | Implemented in source; external gateway activation pending |
| Inbound payment crediting | `inbound-payments.js`; pending intent, idempotency, evidence verifier, pre-funded clearing check and balanced GMM ledger post | Implemented in source; production requires the approved clearing account and trusted source-evidence verifier |
| Webhook/event intake | `webhooks.js`, `PostgresControlPlaneRepository` | Generic GMM signature verification and durable inbox source present |
| Reconciliation | `reconciliation.js` | Source implementation present; trusted live statement source pending |
| Recovery | `recovery-worker.js` | Source implementation present; production worker activation pending |

## API surface

- `GET /v1/superwoman/capabilities` returns the internal GMM capability composition to the authenticated owner.
- `POST /v1/superwoman/accounts` opens a zero-balance GMM account and allocates internal numbering.
- `POST /v1/superwoman/accounts/resolve-routing-code` resolves an internal routing code only within the authenticated owner's accounts.
- `POST /v1/superwoman/internal-transfers` moves ledger value between two active accounts owned by the same owner after limits/consent authorization.
- `GET /v1/superwoman/accounts` lists only accounts belonging to the authenticated owner.
- `POST /v1/superwoman/inbound-payments` creates a pending inbound intent; it never credits the ledger by itself.
- `GET /v1/superwoman/inbound-payments?payment_id=...` returns owner-scoped inbound status.
- Balance, ledger, transfer, reconciliation and recovery responsibilities remain owned by their respective GMM modules and Superwoman API routes.

## Explicit exclusions

No external Increase API-reference coverage, API calls, API keys, account, endpoint, or authentication is used. No ABA routing number is generated or claimed. The GMM-internal routing code is for GMM account identification and internal routing only. External bank-network authorization and settlement evidence remain distinct activation requirements.
