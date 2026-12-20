# Durable database and deployment gates

## Added source artifact

`migrations/001_gmm_durable_money_movement.sql` is a PostgreSQL schema foundation for:

- durable transfer state and owner-scoped idempotency;
- account posted/reserved balances;
- append-only double-entry journal records;
- one reservation per transfer;
- unique provider webhook inbox event IDs;
- transactional outbox delivery records.

The journal trigger rejects UPDATE and DELETE. Application database roles should also be restricted so the runtime role cannot disable triggers, alter schema, or write arbitrary journal rows outside approved stored procedures/transactions.

## Required transaction boundaries

The production repository must perform each operation below in one serializable database transaction (or an equivalent correctly locked/constraint-protected transaction):

1. Create transfer + owner-scoped idempotency record.
2. Reserve available funds + advance transfer to `reserved`.
3. Persist provider submission result + provider reference + transfer state.
4. Insert verified webhook inbox row + enqueue outbox work; the unique `(provider,event_id)` key is the duplicate-delivery guard.
5. Apply trusted settlement/return evidence + update reservation + append journal entry + update transfer state.

Never hold a database transaction open while calling an external institution gateway. Claim the transfer before the call, persist a dispatch attempt, then reconcile the exact GMM idempotency key/reference after the network result. A timeout after dispatch is `ambiguous`, not a reason to create a second transfer.

## Not yet implemented or deployed

- This is a schema migration, not a production database adapter. `MemoryLedgerStore` remains test-only.
- The migration must be reconciled with the actual Phone22 schema before application; do not apply blindly to a live database.
- Runtime repository methods, row-locking/serializable behavior, database roles, backup/restore, monitoring and disaster recovery remain to be implemented and tested.
- Webhook HTTP endpoint, durable inbox worker, polling cursor and outbox worker remain deployment tasks.
- A destination-credit evidence source and verifier remain required before GMM may label a transfer `settled` as delivered to Venmo.
- The exact Phone22 backend revision and Android build pipeline remain unverified.
- External institution participation, originating account authorization, external-account enrollment, production permissions and destination receipt evidence remain unconfigured.

## Security alignment

No credentials, API keys, webhook secrets, bank account numbers, routing numbers, or signing keys belong in this migration, APK, mobile app, or source repository. No Increase API key or external Increase authentication is part of GMM. Superwoman API owns owner identity and sessions; the generic institution gateway must use its separately approved non-static workload identity contract.
