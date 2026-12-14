# Host adapter connection contract

The backend production entrypoint is `gmm-architecture/src/server.js`. It loads a deployment-owned module named by `GMM_HOST_ADAPTER_MODULE`; that module exports `createGmmHostAdapters({ env })` and returns the non-identity operational dependencies consumed by `createPostgresSuperwomanRuntime`.

Required adapter properties:

- `pool`: real PostgreSQL pool, including `query`, `connect`, and `end`.
- `railAdapter`: GMM's configured external execution boundary, if and when the institution/network capability is actually authorized and available.
- `recipientVerifier`, `resolveSourceAccount`: verified recipient and institution-account binding.
- `verifyStatusEvidence`: independently verifies destination/settlement proof.
- `verifyMandate`, `verifySponsorApproval`, `verifyInstitutionLink`.
- `limits`, `consent`: enforce transaction limits and explicit consent.
- `webhookSecretProvider`: retrieves webhook verification material from protected backend custody.
- `providerStatement`, `verifyStatement`: statement retrieval and integrity verification.
- `getReadiness`: returns true only for independently confirmed production authorization, settlement feed, sponsor approval, and other operational gates.
- `verifyInboundEvidence` (when inbound credits are activated): verifies authoritative source-credit evidence and binds owner account, amount, currency and source reference. Pair it with `GMM_INBOUND_CLEARING_ACCOUNT_ID`, a pre-provisioned GMM clearing account.

Owner identity is not a host adapter. Superwoman API creates its own owner authenticator from `GMM_OWNER_ID` and `GMM_OWNER_PASSWORD_HASH`, verifies passwords using scrypt, stores only opaque token digests in GMM PostgreSQL, enforces session expiry, and revokes sessions on logout. Do not inject an external Increase authenticator.

Run with `PORT`, `GMM_HOST_ADAPTER_MODULE`, `GMM_OWNER_ID`, and `GMM_OWNER_PASSWORD_HASH`. The module path is deployment configuration, not a credential. Startup fails closed when required infrastructure or owner credentials are missing. The HTTP server may start while readiness reports unavailable; transfer operations remain guarded by route and transfer checks.

## Non-negotiable trust boundary

Do not put owner passwords, password hashes, bearer tokens, institution credentials or secrets in source control, logs, client traffic except the short-lived bearer header, or the APK. Use HTTPS at the deployment boundary. The Android app keeps the owner session token in memory and requires sign-in again after process restart.

This entrypoint wires the existing composition root; it does not create institution approvals, database schema, provider authorization, settlement evidence, or a deployed service.
