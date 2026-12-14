# GMM Unified Superwoman Architecture

## Single application architecture

`createPostgresSuperwomanRuntime()` in `src/production-factory.js` is the production composition root. It constructs the PostgreSQL ledger and control plane, owner authentication, ownership and sponsorship controls, account directory, authorization policy, GMM internal accounts, external-institution boundary, verified webhook inbox, reconciliation, recovery worker, inbound payment evidence service, internal transfers, and GMM-owned Increase capability layer.

`SuperwomanMasterControl` is the single application-facing orchestrator. The runtime exposes it as both `masterControl` and `unifiedArchitecture`; these are the same object, not separate control planes. HTTP routes are mounted against this orchestrator and authenticated by the Superwoman owner-session boundary.

## Three architecture rules composed together

1. **GMM-owned Increase capabilities:** `IncreaseCapabilityArchitecture` composes GMM accounts, ledger, transfers, authorization, webhook intake, reconciliation, recovery, inbound evidence and internal transfers. It has no external Increase account, API, authentication or key dependency.
2. **No Payment Processor:** GMM owns payment intents, authorization, reservations, ledger lifecycle and recovery. There is no processor-specific adapter or fallback. The generic institution rail is a separately provisioned external-network boundary, not a processor dependency.
3. **No Static Keys:** owner access uses Superwoman's password-hash verification and revocable opaque sessions. Any separately approved institution connection must use deployment-owned short-lived workload identity; static API keys are rejected.

The unified status endpoint reports these three rules explicitly (`paymentProcessor`, `staticKeyPolicy`, and `capabilityArchitecture`) while keeping external movement and settlement readiness blocked until independently verified production adapters are present.

## Safety and activation boundaries

- GMM internal account numbers and `GMM` routing codes are not ABA routing numbers.
- Internal transfers are balanced GMM ledger postings, not bank-network transfers.
- Inbound credits require independently verified source evidence and sufficient funded clearing balance.
- External settlement requires authoritative evidence bound to the exact transfer, source, recipient, amount, currency and provider identity.
- No production database migration, real-money movement, or external settlement is implied by source composition or passing tests.
