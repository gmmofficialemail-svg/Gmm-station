# No Static Keys architecture — active GMM security system

## Ownership

Superwoman API is GMM's identity and security layer. It authenticates the single owner and protects GMM accounts, balances, ledger, stations, capability architecture, and money-movement routes. Increase is an internal GMM capability architecture and has no separate authentication, account, API key, or external identity dependency.

## Implemented source controls

- `superwoman-auth.js` verifies the configured owner's password against a scrypt hash provisioned in the backend secret manager.
- The API issues opaque short-lived bearer sessions and stores only SHA-256 token digests in PostgreSQL.
- Sessions expire, are validated on protected requests, and can be revoked through sign-out.
- Login attempts are durably rate-limited using hashed source identifiers.
- The Android app signs in through Superwoman API, keeps the token in memory only, sends it on protected calls, and calls logout to revoke it.
- No owner password, bearer token, bank credential, or API key is embedded in the APK or source tree.
- Generic institution gateway identity remains separate from owner authentication and must not use static client credentials.

## Configuration

Provision `GMM_OWNER_ID` and `GMM_OWNER_PASSWORD_HASH` only as protected backend environment values. Apply migration `005_superwoman_owner_sessions.sql` after schema review. The password hash is generated offline using the exported `createScryptPasswordHash` helper. Never put plaintext passwords or hashes in source control, logs, or Android assets.

## Explicit exclusions

There is no Increase authentication flow, no Increase API key, no external Increase account, and no Increase API integration. This architecture does not authorize an external bank network or create externally assigned routing numbers.
