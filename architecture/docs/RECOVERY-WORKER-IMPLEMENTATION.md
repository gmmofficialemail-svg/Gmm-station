# GMM recovery worker implementation

## Implemented in source

- `src/recovery-worker.js` consumes one item at a time from the GMM signature-verified durable webhook inbox.
- The event's object ID is used only to locate the existing GMM transfer.
- The worker then calls the generic institution adapter's status operation through `gmm.reconcileTransfer`; it does not trust webhook status fields as settlement proof and never calls transfer submission.
- `PostgresLedgerStore.findTransferByProviderReference` reloads the durable transfer and its original recipient binding. The binding is persisted in `provider_recipient_reference`, so a restart does not break recipient-bound status reconciliation.
- `GMM_RECOVERY_WORKER_ENABLED=true` enables background polling in `src/server.js`; `GMM_RECOVERY_WORKER_INTERVAL_MS` controls a bounded interval (1,000–300,000 ms). Shutdown stops the worker before closing the server/database pool.
- Worker errors are logged as bounded error codes; failed inbox items retain their durable retry/error state.

## Verification

- Unit tests prove the webhook is a wake-up signal, institution status is independently queried, unknown references are not dispatched, and polling start/stop behavior is bounded.
- PostgreSQL lookup test proves recipient binding is restored from the durable transfer record.
- Current backend test suite: 77 passed, 0 failed.
- Syntax checks, static security preflight and project validator pass.

## Still not production-verified

- Migrations 001–007 have not been applied to a live database and no live PostgreSQL integration test was run.
- No sponsor authorization, external institution gateway, destination receipt verifier, inbound statement feed or private backend endpoint has been activated.
- The worker must remain disabled until the deployment host supplies verified production adapters and the database migrations are reviewed/applied. This worker does not initiate transfers and cannot independently establish bank settlement.
