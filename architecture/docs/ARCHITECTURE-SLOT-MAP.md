# Superwoman GMM — implementation slot map

The owner's 13-architecture specification controls the implementation. Increase is an internal GMM capability architecture, not an external provider or API integration. The No Payment Processor and No Static Keys architectures remain active and implemented as separate slots.

| Owner architecture | GMM responsibility | Implementation | Current source state |
|---|---|---|---|
| 1. Increase capability architecture | Provide GMM with account, ledger, payment, control, reconciliation and recovery capabilities internally | `increase-capabilities.js` | Composition facade wired into production runtime; account numbering, internal routing-code resolution, internal account transfers and inbound payment crediting implemented in source |
| 2. No payment processor | GMM-owned payment intent and transfer orchestration | `payment-engine.js`, `transfers.js` | Source implementation and tests present; no processor fallback |
| 3. No static keys | GMM-owned Superwoman API identity and session enforcement; no static API keys in client or source | `superwoman-auth.js`, `rail-adapter.js` | Owner sign-in, scrypt verification, hashed sessions, revocation and durable login throttling implemented |
| 4. Sponsorship integration | Sponsor relationship, permissions, trust and API contracts | `sponsorship.js` | Approval registry implemented; sponsor authorization evidence remains an activation input |
| 5. Entity and account ownership | Owner/mandate/permission checks and ownership binding | `ownership.js` | Source implementation present |
| 6. Accounts and account numbers | Internal GMM account creation, account numbering and internal routing codes | `gmm-account-infrastructure.js`, `postgres-ledger-store.js` | Source implementation present; migration 006 not yet applied |
| 7. Immutable double-entry ledger | Append-only balanced journal and reservations | `ledger.js`, `postgres-ledger-store.js` | Ledger logic and PostgreSQL store source present; production database activation remains pending |
| 8. Payment intents and idempotency | Durable request identity and duplicate suppression | `transfers.js` | Source implementation and tests present |
| 9. Atomic authorization, reservations and holds | Validate mandate/limits/consent and reserve funds before dispatch | `authorization.js`, `ledger.js` | Source implementation present |
| 10. GMM-controlled execution gateway | Connect GMM-authorized instructions to an approved external institution rail, without Increase API authentication | `rail-adapter.js`, `transfers.js` | Generic fail-closed boundary present; live institution network authorization is not established |
| 11. Settlement, webhooks and lifecycle | Strict state machine, signed event intake and verified settlement evidence | `webhooks.js`, `transfers.js` | Generic GMM webhook verification and durable inbox present; live event source not connected |
| 12. Reconciliation and balance verification | Compare external statement evidence against immutable GMM ledger | `reconciliation.js` | Source implementation present; live statement source not connected |
| 13. Money-delivery endpoint | Superwoman API facade into the GMM lifecycle | `superwoman-routes.js`, `superwoman-auth.js` | Owner-authenticated API routes present; live deployment not verified |

## Internal account-number boundary

GMM now generates unique 10-digit internal account numbers and `GMM`-prefixed internal routing codes for accounts it opens. These are GMM-internal identifiers, not ABA routing numbers and not proof of external bank-network reachability. The source does not invent or represent an externally assigned ABA routing number.

## Production activation

Source tests do not apply migrations, deploy the backend, create sponsor authority, establish external institution participation, or prove settlement. Migrations 005 and 006 require review against the intended GMM PostgreSQL database before application. Live external money movement remains unavailable until the actual GMM institution/network authorization and independent settlement evidence path are configured.
