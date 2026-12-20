# Superwoman GMM — architecture implementation register

This is the source-of-truth register for the owner's 13-architecture specification. Increase is the internal capability architecture inside GMM. It is not an external account, payment processor, API, credential, or authentication dependency. The No Payment Processor and No Static Keys architectures are active and must remain in the system.

## Source implementation inventory

| # | Architecture | Source implementation | Remaining activation / verification |
|---|---|---|---|
| 01 | Increase capability architecture | `increase-capabilities.js` composes GMM account infrastructure, internal routing, internal transfers, inbound/outbound payments, ledger, authorization, webhook inbox, reconciliation and recovery | Continue closing the remaining GMM capability gaps and verify each integrated module without adding an external Increase API workstream |
| 02 | No payment processor | `payment-engine.js`; rejects processor adapter classifications | Preserve this architecture and its no-fallback tests |
| 03 | No static keys | `superwoman-auth.js`, `rail-adapter.js`; GMM-owned owner sessions and non-static gateway identity boundary | Securely provision owner hash and verify production session controls; no Increase authentication or API keys |
| 04 | Sponsorship integration | `sponsorship.js`; active/unexpired approval and evidence verifier | Bind actual sponsor approval and evidence repository |
| 05 | Entity and account ownership | `ownership.js`; owner/entity/account/mandate cross-check | Bind production identity, entity and mandate records |
| 06 | Accounts and account numbers | `gmm-account-infrastructure.js`; unique GMM account numbers and internal routing codes; PostgreSQL persistence | Review and apply migration 006; verify production account rows read-only |
| 07 | Immutable double-entry ledger | `ledger.js`, `postgres-ledger-store.js`; balanced posting, holds, append-only journal guard, and verified inbound credit postings | Review and apply ledger migrations 001–007 to intended PostgreSQL database; verify ACID transactions |
| 08 | Payment intents/idempotency | `transfers.js`; stable request fingerprint and duplicate suppression | Verify durable unique constraints and transaction isolation against production schema |
| 09 | Atomic authorization/reservations/holds | `authorization.js` plus ledger reservation; owner, sponsor, limit and consent gates | Bind production policy and consent evidence providers |
| 10 | GMM-controlled execution gateway | `rail-adapter.js`, `transfers.js`; generic institution boundary and response binding | Connect only an institution/network path actually authorized for GMM; no Increase API or authentication dependency |
| 11 | Settlement, webhooks and lifecycle | `transfers.js`, generic GMM webhook verifier and durable inbox | Connect an authorized event source and independent destination-receipt evidence |
| 12 | Reconciliation and balance verification | `reconciliation.js`; statement verification, matching and exception reporting | Connect trusted statements and scheduled reconciliation worker |
| 13 | Money-delivery endpoint | `superwoman-routes.js`, `superwoman-auth.js`; owner-only Superwoman API and idempotent delivery routes | Apply migration 005, provision owner password hash, deploy private HTTPS backend, and verify Android sign-in/session/logout |

## Separate video inventory slots 14–17

The four supplemental video-derived slots remain separate from owner architectures 01–13. They cover ledger/webhook evidence, preservation of all 15 station mappings, Superwoman API integration, and Android dashboard integration.

## Architecture cross-connections

- Superwoman API authenticates the owner and protects access to GMM capabilities.
- Increase capability architecture composes GMM's own accounts, ledger, payments, controls, webhooks, reconciliation and recovery.
- No Payment Processor ensures payment intent and transfer orchestration stay inside GMM.
- No Static Keys ensures GMM credentials and owner sessions are never embedded in source or APK.
- GMM account numbers and internal routing codes are allocated by GMM and remain internal identifiers.
- The ledger is authoritative for GMM accounting; external settlement requires independent evidence before final settlement state.
- Signed webhooks are verified over exact raw bodies before durable idempotent inbox insertion.
- Reconciliation records mismatches as exceptions; it does not silently rewrite the immutable journal.

## Explicit exclusions

No external Increase API-reference coverage, Increase API integration, Increase API keys, Increase account, or Increase authentication is part of this architecture. The existing Increase-branded external adapter path has been removed from the active GMM source. No live bank authorization, external routing-number assignment, settlement, or production deployment is inferred from source tests.
