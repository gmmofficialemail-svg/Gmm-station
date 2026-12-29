# GMM Backend — Map Alignment Notes

Role model (Aligned Architecture, Slot & Blocker Map): GMM
originates/owns the account relationship; Superwoman authorizes,
orchestrates and executes; Welcome is the external banking/delivery
interface; the recipient institution/network receives and credits.
Internal references are labelled internal unless externally verified.
No banking authority, balance, routing/account verification, card
issuance/spendability, settlement or delivery evidence is claimed
without bound external evidence.

**No third parties:** Unit, PayPal and Stripe are replaced by GMM
architecture slots (slot 02 No payment processor; slots 08–14
payment intent/authorization/execution/webhooks/reconciliation;
slot 29 delivery assurance; slot 30 activation). They are not
providers, processors or rails in this build. PayPal/Venmo may only
be recipient destinations. Architecture replacement covers the
internal workflow/ledger/authorization; external credit still
requires recipient-institution evidence and remains not claimed
until that evidence exists.

## Public diagnostics (slots 13/20)

- `GET /healthz` and `GET /health` return `{ "ok": true }` only
  (Render `healthCheckPath: /healthz` unchanged).
- `GET /` unauthenticated returns only `service`, `status` and
  `build`. Detailed readiness/persistence/carrier/card/download
  diagnostics are served only to an authorized caller (workload
  identity bearer or owner PIN session token), the same auth the
  API routes already use.

## Persistence: exact configuration path

Station state (`server.js`) is a local data file. On the Render
free plan there is no persistent disk, so that file is **ephemeral**
and does not survive deploy/restart. Readiness reports
`persistence_mode: "ephemeral"` in that state and never claims a
disk is mounted.

Durable state via the existing encrypted state sync
(`welcome-state-sync.js`) requires exactly these env names set in
Render (values in Render only, never in code/chat):

- `GMM_STATE_SYNC_URL` — owner-configured HTTPS object/KV endpoint
  supporting `GET`/`PUT` with a bearer token.
- `GMM_STATE_SYNC_TOKEN` — bearer token for that endpoint.
- `GMM_STATE_ENCRYPTION_KEY` — 32-byte key, hex (64 chars) or
  base64. State is AES-256-GCM encrypted before upload.

Proof required: configuration alone is **not** persistence.
`survives_deploy_restart` / `free_encrypted_state_sync` is reported
only after a verified write + read-back round trip whose decrypted
SHA-256 matches the written state (`verified_round_trip: true` in
the authorized persistence view). Until then readiness stays
ephemeral/fail-closed.

`DATABASE_URL` does **not** make station state durable: `server.js`
does not use it for station persistence. It is used by the separate
`architecture/` host adapters (Postgres pool) and as an evidence
presence name. Setting it alone changes nothing for the station
data file. No new provider or paid service is added by this doc;
choosing/configuring the sync endpoint is Lilith's decision.

## Environment-variable inventory (render.yaml, 73 keys)

One authoritative outgoing route must be selected with
`GMM_WELCOME_RAIL_ADAPTER`. Everything else is supporting,
destination-only, legacy, or replaced-by-architecture. Adapters
were not deleted in this pass.

### Core station / owner session (slots 13/16/20)
`GMM_WORKLOAD_IDENTITY`, `GMM_TRUST_PROXY`, `GMM_OWNER_PIN_HASH`
(preferred) or `GMM_OWNER_PIN`, `GMM_PUBLIC_BASE_URL`,
`GMM_WELCOME_EVIDENCE_APPROVER_URL`

### Persistence / backup (slots 18/21/24)
`GMM_STATE_SYNC_URL`, `GMM_STATE_SYNC_TOKEN`,
`GMM_STATE_ENCRYPTION_KEY`, `GMM_STATION_BACKUP_KEEP`,
`GMM_STATION_BACKUP_INTERVAL_MS`
(`DATABASE_URL`: architecture host adapters only, see above.)

### ONE authoritative outgoing route — Lilith must choose one
Selection: `GMM_WELCOME_RAIL_ADAPTER` (unset =
`manual_nacha_download`, which submits nothing externally).

| Route value | Env names | External evidence still required |
|---|---|---|
| `manual_nacha_download` | none | Manual submission through an authorized channel; server submits nothing |
| `ach_nacha_https` | `GMM_WELCOME_ACH_FILE_URL`, `GMM_WELCOME_NACHA_COMPANY_ID` (dynamic Ed25519 workload assertion; no static credentials) (+ optional `GMM_WELCOME_NACHA_COMPANY_NAME`, `GMM_WELCOME_NACHA_SEC_CODE`, `GMM_WELCOME_NACHA_ENTRY_DESCRIPTION`, `GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS`) | ODFI-issued company ID, origination approval, funded settlement account, bound ack, destination credit |
| `ach_nacha_sftp` | `GMM_WELCOME_ACH_SFTP_HOST`, `GMM_WELCOME_ACH_SFTP_PORT`, `GMM_WELCOME_ACH_SFTP_USERNAME`, `GMM_WELCOME_ACH_SFTP_REMOTE_DIR`, `GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256`, `GMM_WELCOME_ACH_SFTP_KNOWN_HOSTS_PATH`, `GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_PATH`, `GMM_WELCOME_NACHA_COMPANY_ID` | Same ODFI evidence as above |
| `generic_bank_api` | `GMM_WELCOME_BANK_API_URL` (dynamic Ed25519 workload assertion; legacy endpoint alias `GMM_OUTSIDE_DISPATCH_URL`; no static credentials) | Institution-issued endpoint/auth, bound ack, destination credit |
| `venmo_ach_direct_deposit` | rides ACH/generic transport above | Recipient Venmo direct-deposit routing+account (destination only); credit evidence in Venmo |
| `rtp_https` | `GMM_WELCOME_RTP_URL` (dynamic Ed25519 workload assertion; no static credentials) | Participant institution endpoint/auth, bound ack, destination credit |
| `fednow_https` | `GMM_WELCOME_FEDNOW_URL` (dynamic Ed25519 workload assertion; no static credentials) | Same as RTP |
| `wire_https` | `GMM_WELCOME_WIRE_URL` (dynamic Ed25519 workload assertion; no static credentials) | Institution endpoint/auth, IMAD/OMAD ack, destination credit |

Shared: `GMM_WELCOME_RAIL_TIMEOUT_MS`,
`GMM_WELCOME_RAIL_STATUS_URL` (status polling/reconciliation).

### Carrier connection / destination access (slots 10/11/30)
`GMM_WELCOME_CARRIER_PROBE_URL`, `GMM_WELCOME_CARRIER_POLL_MS`,
`GMM_WELCOME_CARRIER_WORKER`,
`GMM_CARRIER_DESTINATION_CONNECTOR_URL`,
`GMM_CARRIER_DESTINATION_CONNECTOR_SIGNING_KEY`,
`GMM_CARRIER_DESTINATION_CONNECTOR_BEARER_TOKEN`,
`GMM_CARRIER_DESTINATION_WEBHOOK_SIGNING_KEY`,
`GMM_CARRIER_DESTINATION_WEBHOOK_BEARER_TOKEN`,
`GMM_CARRIER_OUTGOING_RAIL_ENDPOINT_URL`,
`GMM_CARRIER_OUTGOING_RAIL_INSTITUTION`
The Carrier connector uses the existing short-lived Ed25519 dynamic
workload assertion; static bearer tokens and signing keys are not
accepted or required. Configure the receiving institution's public
HTTPS endpoint and institution name. The institution must trust the
GMM workload public-key fingerprint and confirm authentication,
outgoing permission, rail activation, and notice. These confirmations
are not fabricated by GMM.

### Destination-service URLs — not authorized, removal candidates
`GMM_DESTINATION_BANK_URL`, `GMM_DESTINATION_CARD_URL`,
`GMM_DESTINATION_CASH_APP_URL`, `GMM_DESTINATION_MONEYGRAM_URL`,
`GMM_DESTINATION_ONEPAY_URL`, `GMM_DESTINATION_VENMO_URL`,
`GMM_DESTINATION_WESTERN_UNION_URL`
Under "no third parties" these must not be wired as providers.
Venmo/PayPal are recipient destinations only. Flagged for
removal/disablement decision; not deleted in this pass.

### Card issuer — not authorized, removal candidate
`GMM_CARD_ISSUER_NAME`, `GMM_CARD_ISSUER_PROGRAM_ID`,
`GMM_CARD_ISSUER_API_BASE_URL`
Internal card records are not externally issued or spendable
without issuer/BIN/network evidence, which does not exist here.

### Evidence registry
`GMM_EVIDENCE_REGISTRY_JSON`

### Replaced by architecture — do not set, remove from Render
`UNIT_ENVIRONMENT`, `UNIT_API_TOKEN`, `UNIT_CUSTOMER_ID`,
`UNIT_DEPOSIT_ACCOUNT_ID`, `UNIT_WEBHOOK_SECRET`, and any
PayPal/Stripe provider keys. Selecting `unit_ach` or
`paypal_capability_only` is invalid and fails closed before any
reserve; legacy `UNIT_*` env with no explicit selectable adapter
also fails closed. The legacy Unit webhook endpoint remains only
so in-flight legacy records can reconcile; full removal steps:
delete Unit submit/status/webhook code paths in `server.js` and
`welcome-rail-adapters.js`, the `UNIT_*` declarations in
`render.yaml`/`.env.example`, and their tests, in a dedicated
reviewed change after confirming no in-flight Unit records exist.

## Station mappings and slot 01

Map slot 15 preserves all 15 station-to-ledger mappings: 14 working
arms (90 collect / 90 rest) plus the Welcome mapping. API views now
report `station_mappings_preserved: 15` alongside
`workers_remaining: 14`; mappings themselves were not changed.
Slot 01 "Increase" is a legacy registry label only, not a provider
or authority to substitute one.
