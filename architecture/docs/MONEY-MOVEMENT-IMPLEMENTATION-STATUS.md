# Money-movement implementation status

## Implemented and tested in this package

- Transfer intent creation with request-payload-bound idempotency.
- GMM-owned payment engine that rejects processor-classified adapters and requires institution-rail classification.
- No-static-key provisioning checks and verified short-lived workload-token claim/lifetime validation.
- Single-dispatch claim before external I/O in the test store.
- Authorization and recipient-verification interfaces.
- Reserve-before-dispatch behavior.
- Ambiguous-outcome hold; no blind retry and no automatic release after possible dispatch.
- Institution status evidence verifier hook; a boolean `authoritative` flag is not enough.
- Verified settlement consumes the reservation and posts a balanced ledger entry to the configured rail-clearing account.
- Verified failure releases the reservation.
- Owner-recorded station imports remain outside spendable funds.
- Screenshot's $1,500 historical transfer remains held for reconciliation and cannot be resubmitted by its historical reference.

## Test results

`npm test`: 31 tests passed in the current package run.

`npm run check`: JavaScript syntax checks passed.

Tests use an in-memory store and a mock rail adapter. They do not contact an external institution and do not demonstrate real money movement.

## Still required for an operational production deployment

1. Integrate these modules into the exact Phone22 backend source revision while preserving its 15 station mappings and existing Superwoman API responsibilities.
2. Replace `MemoryLedgerStore` with a durable ACID database implementation and enforce database-level idempotency, transaction claiming, append-only journals, and atomic ledger/transfer updates.
3. Implement the institution-approved workload identity, mTLS transport, recipient-verification contract, signed webhook/status verification, statement ingestion, and reconciliation worker.
4. Provision the settlement-clearing account mapping and verify it against the sponsor institution's accounting model.
5. Run integration tests against the institution's authorized sandbox, then production certification and a controlled end-to-end transfer with authoritative receipt.
6. Build, sign, install, and device-test the Android APK in an Android SDK/Gradle environment.

No external endpoint, sponsor authorization, credential, settlement receipt, or bank-side delivery is claimed by this package.

The detailed architecture contracts are documented in `NO-PAYMENT-PROCESSOR-ARCHITECTURE.md` and `NO-STATIC-KEYS-ARCHITECTURE.md`.
