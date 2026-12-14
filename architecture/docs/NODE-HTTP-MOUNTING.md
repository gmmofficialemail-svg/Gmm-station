# Node HTTP mounting and readiness endpoint

`src/node-http-adapter.js` exports `createSuperwomanHttpServer({ gmm, authenticateOwner, getReadiness, logger })`. In the production composition root, `authenticateOwner` is created internally by the GMM-native `superwoman-auth.js` module; it is not supplied by Increase or an external identity provider.

The returned Node HTTP server mounts the Superwoman API, enforces JSON bodies and a 64 KiB request-body ceiling, emits `no-store` responses, and returns generic internal errors rather than leaking exception details.

## Owner authentication

- `POST /v1/superwoman/auth/login` verifies the configured owner's password against a scrypt hash and issues an opaque 12-hour bearer token.
- `GET /v1/superwoman/auth/session` validates the current session.
- `POST /v1/superwoman/auth/logout` revokes the current session in PostgreSQL.
- All owner account, balance, ledger, station, architecture and money-movement routes require a valid session.
- PostgreSQL stores only SHA-256 digests of bearer tokens. Plaintext passwords are never stored.

The runtime reads `GMM_OWNER_ID` and `GMM_OWNER_PASSWORD_HASH` from protected backend environment variables. Apply `migrations/005_superwoman_owner_sessions.sql` after reviewing the intended GMM database schema. Do not run production migrations from a build/test task.

## Android contract

The Android app signs in through the Superwoman API, keeps the returned short-lived token in memory, sends it on protected requests, and calls logout to revoke it. No owner password, bearer token, bank credential or rail secret is compiled into the APK. A process restart requires the owner to sign in again.

The readiness endpoint remains informational and must not disclose secrets or account numbers. HTTP 503 is expected until production authorization and settlement checks are actually satisfied.

## Production activation

Source-level implementation is complete and tested. Production activation still requires securely provisioning the owner password hash, applying migration 005 to the intended PostgreSQL database, deploying the backend, and verifying Android sign-in/session/logout over HTTPS. This is not proof of a live backend deployment or financial settlement.
