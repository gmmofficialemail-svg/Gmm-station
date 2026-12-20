# GMM dependency integration

The production composition root is `src/production-factory.js`. It connects the GMM-owned architecture modules in one fail-closed runtime:

- `PostgresControlPlaneRepository` backs entity ownership, mandates, sponsor approvals, tokenized external-account records, webhook inbox and reconciliation exceptions.
- `EntityOwnershipRegistry` and `SponsorshipRegistry` are composed into `TransferAuthorizationPolicy`, together with injected transaction limits and consent verifiers.
- `AccountDirectory` handles verified external-account references; `GmmAccountInfrastructure` creates GMM-owned internal accounts, account numbers and internal routing codes.
- `PostgresLedgerStore` backs `Ledger`, `TransferService`, inbound payment intents and their balanced ledger postings. No production memory-store fallback exists.
- `IncreaseCapabilityArchitecture` composes GMM accounts, ledger, inbound/outbound payment workflows, authorization, webhook intake, reconciliation and recovery. It has no owner-authentication responsibility and no external Increase API or authentication dependency.
- The injected generic institution rail, recipient verifier and destination-settlement evidence verifier are attached to the outbound transfer service only when an authorized institution network is actually configured.
- `VerifiedWebhookInbox` is mounted at `POST /v1/superwoman/webhooks/institution`. The HTTP adapter preserves the exact raw body for GMM signature verification before durable event insertion.
- `ReconciliationService` reads journal entries from the PostgreSQL ledger store and records exceptions through the control-plane repository.
- Superwoman API owns owner sign-in and protects the account, capability, inbound/outbound payment, ledger, station and reconciliation routes.

## Required runtime injections

The host supplies real PostgreSQL, mandate verification, sponsor approval verification, institution-account verification, source-account resolution, recipient verification, transaction limits, customer consent, generic workload identity/institution rail, webhook secret retrieval and provider statement verification. When inbound credits are activated, it also supplies `GMM_INBOUND_CLEARING_ACCOUNT_ID` and a trusted `verifyInboundEvidence` implementation. Missing optional inbound inputs keep inbound posting unavailable; incomplete required production adapters fail startup. These are integration contracts, not fabricated approvals.

## Android connection

The Android app signs in through GMM-native Superwoman API owner authentication. It holds the short-lived token in memory, sends it on protected requests, and revokes it through the sign-out route. It can open GMM internal accounts and display their internal account numbers and routing codes. No bank credentials or API keys are compiled into the APK.

## Validation boundary

Unit and static checks validate source composition and contracts only. They do not prove a real PostgreSQL deployment, migration compatibility, external institution authorization, sponsor approval, external routing-number assignment, destination credit, or live-money readiness. The fifteen original station-to-ledger mappings must remain unchanged.
