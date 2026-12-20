# GMM architecture cross-match and dependency graph

## Controlling rule

Increase is the internal GMM capability architecture. It is not an external account, API, payment processor, key, or authentication provider. The No Payment Processor and No Static Keys architectures remain active. Superwoman API owns owner authentication and security inside GMM.

## Cross-match

| Owner architecture | GMM implementation | Connected responsibilities |
|---|---|---|
| 1. Increase capability architecture | `increase-capabilities.js` | GMM accounts, account numbering, ledger, inbound/outbound payment workflows, authorization, event intake, reconciliation and recovery |
| 2. No payment processor | `payment-engine.js`, `transfers.js` | GMM-owned intents, idempotency, lifecycle and orchestration; no processor fallback |
| 3. No static keys | `superwoman-auth.js`, `rail-adapter.js` | Owner identity/session enforcement inside Superwoman API; workload identity for separately approved institution gateway; static API keys forbidden |
| 4. Sponsorship integration | `sponsorship.js` | Program authority, sponsor approval and permitted capabilities |
| 5. Entity and account ownership | `ownership.js` | Owner/entity/account/mandate binding |
| 6. Accounts and account numbers | `gmm-account-infrastructure.js`, `accounts.js` | GMM internal accounts, internal account numbers and routing codes; tokenized external account references |
| 7. Immutable ledger | `ledger.js`, `postgres-ledger-store.js` | Balanced journal, holds, reservations and append-only history |
| 8. Payment intents and idempotency | `transfers.js` | Payload-bound idempotency and duplicate suppression |
| 9. Atomic authorization and holds | `authorization.js`, `ledger.js` | Mandates, ownership, sponsor approval, limits, consent and reservations |
| 10. GMM-controlled execution gateway | `rail-adapter.js`, `transfers.js` | Generic institution boundary for an actually authorized external network; no Increase API dependency |
| 11. Settlement, webhooks and lifecycle | `webhooks.js`, `transfers.js` | GMM signature verification, durable dedupe, state machine and evidence checks |
| 12. Reconciliation and balance verification | `reconciliation.js` | Trusted statement matching, exceptions and recovery |
| 13. Money-delivery endpoint | `superwoman-routes.js`, `superwoman-auth.js` | Owner-authenticated API into GMM capabilities |

## End-to-end request flow

1. Superwoman API authenticates the owner and derives the owner identity from the durable session.
2. GMM account infrastructure resolves owner-scoped accounts and GMM-internal account/routing identifiers.
3. GMM creates an idempotent payment intent and runs ownership, sponsorship, limit and consent controls.
4. The GMM ledger reserves funds atomically before any external dispatch.
5. If an external institution network is actually provisioned, the generic GMM gateway obtains approved short-lived workload identity and dispatches once.
6. GMM verifies signed events, stores them durably, and queries the original transfer reference for status.
7. Reconciliation compares authoritative statement evidence against GMM's append-only ledger. External settlement alone is not destination receipt.
8. Recovery processes ambiguous events without blindly resubmitting transfers.

## Numbering boundary

GMM-generated 10-digit account numbers and `GMM`-prefixed routing codes identify accounts inside GMM. They are not ABA routing numbers. An externally assigned routing number must never be invented or inferred by code.

## Production activation boundaries

The architecture source does not itself grant bank membership, sponsor approval, an externally assigned routing number, external settlement, or legal authority. Migrations 005 and 006 require schema review and owner-approved application to the intended GMM database. Live external movement remains blocked until the authorized institution gateway, source-of-funds evidence, destination receipt verifier and production database are actually configured and independently verified.
