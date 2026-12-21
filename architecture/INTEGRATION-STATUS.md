
## 2026-12-13 master-control integration update

- Added `backend/gmm-architecture/src/superwoman-master-control.js` as the single application-facing coordinator for the five GMM systems.
- Production composition now instantiates this coordinator and mounts the Superwoman HTTP routes against it. The coordinator delegates authorization-gated transfer creation, external dispatch, provider reconciliation, ledger balance reads, verified evidence application, statement reconciliation, and webhook recovery to their owning modules.
- Added tests for cross-system orchestration and fail-closed construction.
- Verification: 58 backend tests pass; syntax checks pass; static security preflight passes.
- This is source-level integration only. It does not establish institution authorization, deploy PostgreSQL migrations, provision real host adapters, or prove live settlement.


## Original 15-station directory integration

- Restored the original fifteen station names and descriptions from the owner's supplied GMM source, preserving their order and station IDs 1–15.
- Added an owner-authenticated read-only `GET /v1/superwoman/stations` endpoint and Android Stations screen.
- Catalogue responses explicitly label connectors `not_connected` and earnings `not_verified`; no scan, earnings, or spendable balance is fabricated.
- This is a directory integration only. Original per-station connector credentials/configuration and actual earnings evidence still require secure owner/provider configuration.


## Superwoman API authentication implementation

GMM now owns owner sign-in and session enforcement in `src/superwoman-auth.js`; it no longer requires a host-supplied `authenticateOwner` adapter. The implementation verifies an owner password using a deployment-provisioned scrypt hash, issues opaque bearer tokens, stores only token digests in PostgreSQL, enforces 12-hour expiry, rate-limits login attempts, and revokes sessions on logout. Migration `005_superwoman_owner_sessions.sql` adds the durable session table. Source tests cover valid/invalid credentials, rate limiting, digest-only persistence, session validation and revocation. Production activation is still blocked until the owner hash is provisioned securely, the migration is applied, and Android end-to-end authentication is verified.

## Cards and Google Pay capability (2026-12-21, draft)

- Added explicit `cards_and_google_pay` to `src/gmm-account-capabilities.js`
  from the phone Wallet Cards & Google Pay code: virtual debit linked to
  Checking, sponsor credit NOT_ACTIVE, RealCardIssuer, CardUsability,
  WalletCompatibility, tap-to-pay Certification.
- Carried by existing architectures 02, 03, 04, 05, 06, 07, 09, 12, 16, 17,
  20, 23, 30, 31 in phone app, gmm-station, Superwoman API and ledger DB,
  under Superwoman. Count stays 31; no third party in code.
- Provisioned only after issuer verification plus Google Pay tokenization
  evidence; tap-to-pay disabled until certification; external recognition
  pending issuer program / Google tokenization / tap-to-pay certification.
  No PAN/CVV generated, recorded, or stored. Draft only: not merged/deployed.
