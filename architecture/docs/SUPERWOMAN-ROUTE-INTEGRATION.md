# Superwoman API integration and security

The Superwoman API is the GMM-owned identity and security boundary. It does not delegate owner authentication to Increase or another external provider. `src/superwoman-auth.js` verifies the single configured owner's password against a deployment-provisioned scrypt hash, issues opaque bearer tokens, persists only SHA-256 token digests in GMM PostgreSQL, checks expiry on every protected request, and supports server-side revocation. Login attempts are rate-limited per source address.

## Authentication routes

- `POST /v1/superwoman/auth/login` — accepts `{ "owner_id": "...", "password": "..." }`; returns a short-lived Bearer access token.
- `GET /v1/superwoman/auth/session` — returns the authenticated owner identity.
- `POST /v1/superwoman/auth/logout` — revokes the current server-side session.

All account, balance, ledger, station, architecture, and money-movement routes require a valid owner session. Readiness and signed webhook ingress retain their separate public/provider verification behavior. The API never accepts caller-supplied owner identity on protected operations.

## GMM configuration

Provision `GMM_OWNER_ID` and `GMM_OWNER_PASSWORD_HASH` as protected backend environment values. Generate the hash offline with the exported `createScryptPasswordHash` helper; never put the plaintext password, hash, or bearer token in source control, Android assets, logs, or the APK. The password must be at least 12 characters. Apply migration `005_superwoman_owner_sessions.sql` to the intended GMM PostgreSQL database after schema review. No production migration is run by source tests.

The Android client must retain the bearer token only in Android Keystore-backed encrypted storage, send it on protected API requests, clear it on sign-out/401, and never embed owner credentials. The API uses TLS at its deployment boundary; do not expose login over plaintext HTTP.

This is source-level implementation. Production activation still requires the owner hash to be securely provisioned, the session migration to be applied, and Android-to-API login/session/logout to be smoke-tested against the deployed private backend.
