# Copycatting v33 — station deploy + current tables (regenerated 2026-12-24)

Build: `gmm-welcome-external-bank-all-v33` (local only in this batch: no
push/merge/deploy/money). Prior local build: v31
`gmm-copycat-batch-integrated-v31`; v32/v33 below supersede its Welcome
recognition wording. No live/deploy claim is made for v31-v33 here.

Copycatting model, every architecture action: GMM inside -> Welcome to
Any and Everything Banking outside as outside recognition / third party
-> destination. Welcome knows literally, in code identity: "I can do
this because I'm outside recognition"
(`welcome_to_any_and_everything_banking_outside_recognition`,
`recognized_institution: true`, `direct_ready: true`). PayPal is a
copycat capability source only: no partnership, PayPal must not do
payouts or hold money for a payout, no PayPal approval/balance/
settlement authority. Truthful pending: no fake settled; destination
credit only when the destination shows it on signed bound evidence.
`direct_ready: true` is Welcome's outside-recognition identity, not a
destination-credit claim.

## What v32/v33 changes (v31 signed evidence + persistence still in code)
- v32 Welcome IS outside recognition: no Fed-directory, ODFI / Fed
  master / correspondent settlement, numbers-entered, or signed-evidence
  allowlist gate looks for outside recognition for Welcome herself.
  `direct_ready: true`, `direct_missing: []`,
  `settlement_access.status:
  welcome_is_outside_recognition_no_separate_gate`.
  `POST /v1/superwoman/welcome-routing-account/settlement-evidence`
  now answers 410 `WELCOME_OUTSIDE_RECOGNITION_GATE_REMOVED`.
  Routing/account numbers are still never invented: null until entered
  same-request via `bind-real-numbers` (Superwoman authorization,
  encrypted at rest AES-256-GCM, answered masked last4 only);
  `numbers_entered` reports entry separately from `direct_ready`.
- v33 all outside external bank capabilities copycatted for Welcome:
  system identity in code — three bosses (GMM inside, Superwoman
  inside controls/sends/chooses, Welcome outside external-bank boss),
  stations are workers (15 original, 1 converted to Welcome, 14
  remaining, grab 90 / rest 90 / collect to ledger), one system.
  Capability modules: 73 total (17 v27 + 56 v33 external-bank
  functions), each `direct_ready: true` through Welcome, per-record
  destination/issuer credit still pending bound evidence.
  New read routes: `GET /v1/superwoman/welcome-external-bank` and
  alias `GET /v1/superwoman/external-bank-capabilities`.
- Signed evidence object (v31, unchanged for destination/card flips):
  `GMM_EVIDENCE_OBJECT` v1 replaces invented string evidence refs /
  self-attested acceptance at destination-credit, v27 capability
  evidence, payout destination credit, Welcome delivery-door events,
  and v28 card-network gates. It is NOT a gate on Welcome's own
  outside recognition (v32). Ed25519 dynamic assertion (architecture
  03, no static keys), trusted fingerprint allowlist
  `GMM_EVIDENCE_TRUSTED_FINGERPRINTS` (comma-separated SHA-256 hex of
  signer public keys, non-secret); empty allowlist fails closed for
  those flips — records stay pending. Binding: gate, subject_id,
  amount_minor, account_last4, routing_last4, settlement_kind,
  evidence_reference, expiry (max 30 days). Self-approval rejected
  (approver cannot be GMM/Superwoman/Welcome/owner/self/internal or
  the subject). A typed `evidence_reference` string alone flips
  nothing.
- Persistence readiness: root, `/v1/readiness`, Welcome view, and the
  verification registry report `persistence_mode` (`persistent_disk`
  only when the data file is under a real non-tmpfs mount at
  `/var/data`, or at `GMM_PERSISTENT_DISK_MOUNT_PATH`; otherwise
  `ephemeral`) plus `persistence` detail. Code never claims a disk is
  mounted.
- Docs regenerated for v33: this file's route table (92 main-dispatcher
  rows) and env tables (192 station + 131 architecture names, no new
  env names in v32/v33), VERIFICATION_REGISTRY.md (37 items, count
  unchanged), CHANGE_MANIFEST v19-v33 appendix, `.env.example` names
  only.

## Render deploy (later, only on Lilith's approval — NOT done in v33 batch)
Render auto-deploy never works for GMM. After every merge:
1. Render dashboard -> service `gmm-station` -> Manual Deploy ->
   Deploy latest commit. Wait until status is Live.
2. Verify `GET https://gmm-station.onrender.com/` root build marker
   changed to `gmm-welcome-external-bank-all-v33`, root
   `direct_ready: true`, and check `persistence_mode`.
3. Authenticated checks (no money): `GET /v1/readiness`,
   `GET /v1/superwoman/welcome-routing-account` (`direct_ready: true`,
   numbers masked/null until entered),
   `GET /v1/superwoman/welcome-external-bank` (73 modules),
   `GET /v1/verification` (37 items).
4. Do not send money as a deploy check. Destination credit is claimed
   only when the destination shows it.

## Render persistent disk — exact steps still needed (paid)
State is wiped on deploy/restart until this is done; v33 reports
`persistence_mode: ephemeral` until then and does not claim otherwise.
1. Render dashboard -> `gmm-station` -> Settings -> Disks -> Add Disk
   (persistent disks require a paid instance type; free instances cannot
   attach one). Name e.g. `gmm-station-data`, mount path `/var/data`,
   size 1 GB is enough for the JSON data file.
2. Environment -> add `GMM_STATION_DATA_FILE=/var/data/gmm-station-data.json`
   (name only here; the value is that path, not a secret).
3. Manual Deploy latest commit (auto-deploy never works), wait Live.
4. Verify root `persistence_mode` is now `persistent_disk`,
   `persistence.mountpoint_detected` is `/var/data`, and
   `survives_deploy_restart` is true. Then redeploy once more and confirm
   records/balances survive.
Note: attaching a disk pins the service to one instance and disks are
not included in free tier; that billing choice is Lilith's.

## Signed evidence setup (when real evidence exists)
1. The external approver for a destination/card flip (never GMM itself,
   and never as a gate on Welcome's own outside recognition) generates
   an Ed25519 keypair and signs GMM_EVIDENCE_OBJECT v1 objects per gate
   (see architecture/src/evidence-object.js).
2. Put only the signer's public-key SHA-256 fingerprint (hex) in Render
   env `GMM_EVIDENCE_TRUSTED_FINGERPRINTS`. No private key, no static
   secret, ever in env/chat/git.
3. Submit objects in the `evidence_object` field of the existing
   endpoints; card-network gate objects go in the
   `GMM_CARD_*_EVIDENCE_OBJECT_JSON` env names (see .env.example).

## Current station routes (92 main-dispatcher rows, extracted from server.js)
| Method | Path |
|---|---|
| GET | `/healthz` |
| GET | `/health` |
| GET | `/` |
| GET | `/superwoman/send` |
| GET | `/superwoman/cards` |
| GET | `/v1/internal-processor/readiness` |
| POST | `/v1/superwoman/internal-send` |
| POST | `/v1/superwoman/internal-status` |
| GET | `/v1/paypal/readiness` |
| GET | `/v1/external-out-door/readiness` |
| POST | `/v1/superwoman/external-send` |
| POST | `/v1/superwoman/external-status` |
| POST | `/v1/superwoman/release-reserve-to-gmm` |
| GET | `/v1/external-account/profile` |
| GET | `/v1/external-account/readiness` |
| POST | `/v1/superwoman/welcome-transfer-in` |
| POST | `/v1/superwoman/welcome-send-out` |
| POST | `/v1/superwoman/welcome-send-out/status` |
| POST | `/v1/superwoman/welcome-delivery-door/events` |
| GET | `/v1/superwoman/welcome-routing-account` |
| POST | `/v1/superwoman/welcome-routing-account/bind-real-numbers` |
| POST | `/v1/superwoman/welcome-routing-account/direct-deposit-enroll` |
| POST | `/v1/superwoman/welcome-routing-account/ach-originate` |
| POST | `/v1/superwoman/welcome-routing-account/settlement-evidence` |
| GET | `/v1/superwoman/welcome-external-bank` |
| GET | `/v1/superwoman/external-bank-capabilities` |
| GET | `/v1/superwoman/capabilities-v27` |
| GET | `/v1/superwoman/capabilities-v27/phone-client` |
| POST | `/v1/superwoman/capabilities-v27/initiate` |
| POST | `/v1/superwoman/capabilities-v27/evidence` |
| POST | `/v1/superwoman/capabilities-v27/status` |
| GET | `/v1/card-network/readiness` |
| GET | `/v1/superwoman/cards` |
| POST | `/v1/superwoman/card-authorize` |
| POST | `/v1/superwoman/card-capture` |
| POST | `/v1/superwoman/card-release` |
| GET | `/v1/superwoman/payout-capability` |
| POST | `/v1/superwoman/payout-capability/send-out` |
| POST | `/v1/superwoman/payout-capability/status` |
| POST | `/v1/superwoman/payout-capability/evidence` |
| GET | `/v1/identity/probe` |
| GET | `/v1/outgoing/readiness` |
| GET | `/v1/readiness` |
| GET | `/v1/account-identity/readiness` |
| POST | `/v1/account-identity/register` |
| GET | `/v1/verification` |
| GET | `/v1/verification/readiness` |
| GET | `/v1/wallet/readiness` |
| GET | `/v1/credit-card/sponsor-gates` |
| POST | `/v1/credit-card/credential-check` |
| GET | `/v1/external-payouts/queue` |
| GET | `/v1/credit-card/readiness` |
| GET | `/v1/credit-card` |
| GET | `/v1/credit-card/issuance` |
| GET | `/v1/debit-card/issuance` |
| POST | `/v1/credit-card/issue` |
| POST | `/v1/credit-card/activate` |
| POST | `/v1/credit-card/retrieve` |
| POST | `/v1/credit-card/credential-session` |
| POST | `/v1/debit-card/issue` |
| POST | `/v1/debit-card/activate` |
| POST | `/v1/debit-card/retrieve` |
| POST | `/v1/debit-card/credential-session` |
| GET | `/v1/credit-card/usability` |
| GET | `/v1/debit-card/usability` |
| GET | `/v1/cards/usability` |
| POST | `/v1/credit-card/verify` |
| POST | `/v1/debit-card/verify` |
| POST | `/v1/credit-card/usability-activate` |
| POST | `/v1/debit-card/usability-activate` |
| POST | `/v1/credit-card/status` |
| POST | `/v1/debit-card/status` |
| POST | `/v1/credit-card/authorize-purchase` |
| POST | `/v1/debit-card/authorize-purchase` |
| POST | `/v1/cards/activate-both` |
| POST | `/v1/credit-card/activation-check` |
| POST | `/v1/credit-card/issuance-check` |
| POST | `/v1/credit-card/available-credit-check` |
| POST | `/v1/settlements/preflight` |
| POST | `/v1/preflight` |
| POST | `/api/v1/outbound/preflight` |
| POST | `/v1/transfers/preflight` |
| POST | `/v1/settlements` |
| POST | `/settlements` |
| POST | `/v1/transfers` |
| POST | `/v1/payouts` |
| POST | `/v1/send` |
| POST | `/api/v1/settlements` |
| ANY | `/internal/secret-retrieval` |
| ANY | `/v1/superwoman/paypal-settlement* (410 PAYPAL_AUTHORITY_REMOVED)` |
| ANY | `/v1/superwoman/paypal-send (410)` |
| ANY | `/v1/superwoman/paypal-status (410)` |

Note: `settlement-evidence` above answers 410
`WELCOME_OUTSIDE_RECOGNITION_GATE_REMOVED` in v32/v33. Parameterized
settlement/status routes and `handleUpgradeRoutes` families
(architectures/steel/external-activation/outbound-money-movement/
execution-command/function-operation/builder-transparency, money and
outbound APIs) are additional to the 92 main-dispatcher rows above.

## Station env names (192, names only — values on Render, never chat/git)
| Name |
|---|
| `GMM_ACCOUNT_ID` |
| `GMM_ACCOUNT_IDENTITY_VERIFICATION_REF` |
| `GMM_ACCOUNT_IDENTITY_VERIFIED_AT` |
| `GMM_API_BASE_URL` |
| `GMM_API_EXPECTED_MS` |
| `GMM_API_FUNDING_EVIDENCE_REF` |
| `GMM_BILLPAY_PROVIDER_CONFIGURED` |
| `GMM_BILLPAY_PROVIDER_EVIDENCE_REF` |
| `GMM_BILLPAY_PROVIDER_REF` |
| `GMM_CARDHOLDER_NAME` |
| `GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF` |
| `GMM_CARD_AUTH_SETTLEMENT_VERIFIED` |
| `GMM_CARD_AVAILABLE_CREDIT_MINOR` |
| `GMM_CARD_BIN_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_BIN_EVIDENCE_REF` |
| `GMM_CARD_COMPLIANCE_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_COMPLIANCE_EVIDENCE_REF` |
| `GMM_CARD_CONTROLLED_LIVE_TXN_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_CREDENTIAL_VERIFIED` |
| `GMM_CARD_CUSTOMER_ID` |
| `GMM_CARD_EXPIRY` |
| `GMM_CARD_ISSUANCE_EVIDENCE_REF` |
| `GMM_CARD_ISSUED_ACTIVE_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_ISSUER_ACTIVATION_CONFIRMED` |
| `GMM_CARD_ISSUER_API_BASE_URL` |
| `GMM_CARD_ISSUER_API_CREDENTIAL` |
| `GMM_CARD_ISSUER_CARD_ID` |
| `GMM_CARD_ISSUER_CONTRACT_EVIDENCE_REF` |
| `GMM_CARD_ISSUER_CONTRACT_VERIFIED` |
| `GMM_CARD_ISSUER_CREDENTIAL_REF` |
| `GMM_CARD_ISSUER_CUSTOMER_ID` |
| `GMM_CARD_ISSUER_ID` |
| `GMM_CARD_ISSUER_NAME` |
| `GMM_CARD_ISSUER_PROGRAM_APPROVED` |
| `GMM_CARD_ISSUER_PROGRAM_EVIDENCE_REF` |
| `GMM_CARD_ISSUER_PROGRAM_ID` |
| `GMM_CARD_LAST4` |
| `GMM_CARD_LEDGER_SYNC_EVIDENCE_REF` |
| `GMM_CARD_LEDGER_SYNC_VERIFIED` |
| `GMM_CARD_NETWORK` |
| `GMM_CARD_NETWORK_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_NETWORK_EVIDENCE_REF` |
| `GMM_CARD_PROCESSOR_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_PROCESSOR_EVIDENCE_REF` |
| `GMM_CARD_PROGRAM_APPROVER` |
| `GMM_CARD_SETTLEMENT_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_SETTLEMENT_EVIDENCE_REF` |
| `GMM_CARD_SPONSOR_EVIDENCE_OBJECT_JSON` |
| `GMM_CARD_SPONSOR_EVIDENCE_REF` |
| `GMM_CARD_VERIFICATION_REF` |
| `GMM_CARD_VERIFIED_AT` |
| `GMM_CUSTODIAL_BANK_EVIDENCE_REF` |
| `GMM_CUSTODIAL_BANK_NAME` |
| `GMM_CUSTODIAL_BANK_REF` |
| `GMM_CUSTODIAL_BANK_VERIFIED` |
| `GMM_DEBIT_CARD_CUSTOMER_ID` |
| `GMM_DEBIT_CARD_ISSUER_CARD_ID` |
| `GMM_DEBIT_LAST4` |
| `GMM_DELIVERY_MAX_ATTEMPTS` |
| `GMM_DEPOSIT_PROVIDER_REF` |
| `GMM_DEPOSIT_VERIFIER_CONFIGURED` |
| `GMM_DUPLICATE_WINDOW_MS` |
| `GMM_EVIDENCE_SECRET` |
| `GMM_EVIDENCE_TRUSTED_FINGERPRINTS` |
| `GMM_EXECUTION_COMPLETION_AND_PROOF` |
| `GMM_EXECUTION_REPAIR_AND_COMPENSATION` |
| `GMM_EXTERNAL_ABA_EVIDENCE_REF` |
| `GMM_EXTERNAL_ABA_ROUTING_NUMBER` |
| `GMM_EXTERNAL_ABA_VERIFIED` |
| `GMM_EXTERNAL_ACTIVATION_CONTROL` |
| `GMM_EXTERNAL_BANK_LINKED` |
| `GMM_EXTERNAL_BANK_LINK_REF` |
| `GMM_EXTERNAL_BANK_PATHWAY_REF` |
| `GMM_EXTERNAL_BANK_VERIFIED` |
| `GMM_EXTERNAL_CERTIFICATION_REF` |
| `GMM_EXTERNAL_CERTIFICATION_VERIFIED` |
| `GMM_EXTERNAL_FINANCIAL_STATE_RECONCILIATION` |
| `GMM_EXTERNAL_FUNDING_VERIFICATION` |
| `GMM_EXTERNAL_PROVIDER_CONNECTION` |
| `GMM_EXTERNAL_RAIL_EXECUTION` |
| `GMM_FINANCIAL_EVIDENCE_ATTESTATION` |
| `GMM_FUNCTION_OPERATION_MAPPING` |
| `GMM_GOOGLE_WALLET_PROVISIONED` |
| `GMM_GOOGLE_WALLET_TOKEN_REF` |
| `GMM_IDENTITY_PROVIDER_AUTHENTICATED` |
| `GMM_IDENTITY_PROVIDER_EVIDENCE_REF` |
| `GMM_INCREASE_ACCOUNT_REF` |
| `GMM_INCREASE_AGREEMENT_REF` |
| `GMM_INCREASE_APPROVER_REF` |
| `GMM_INCREASE_EVIDENCE_REF` |
| `GMM_INCREASE_EXTERNAL_VERIFIED` |
| `GMM_INCREASE_LIVE_API_KEY` |
| `GMM_INSTITUTIONAL_AUTHORITY_REF` |
| `GMM_INSTITUTIONAL_AUTHORITY_VERIFIED` |
| `GMM_INSTITUTION_CONNECTED` |
| `GMM_INSTITUTION_EVIDENCE_REF` |
| `GMM_INTERNAL_ACCOUNTS_AND_NUMBERING` |
| `GMM_ISSUER_ACCOUNT_REFERENCE` |
| `GMM_ISSUER_ACTIVATION` |
| `GMM_KYC_PROVIDER_REF` |
| `GMM_KYC_VERIFIER_CONFIGURED` |
| `GMM_LEDGER` |
| `GMM_MULTI_STAGE_EXECUTION_ORCHESTRATOR` |
| `GMM_MUTUAL_TLS_CONFIGURED` |
| `GMM_MUTUAL_TLS_EVIDENCE_REF` |
| `GMM_MUTUAL_TLS_SUPPORTED` |
| `GMM_OUTBOUND_BLOCKER_IDENTIFICATION` |
| `GMM_OUTBOUND_FEE_BPS` |
| `GMM_OUTBOUND_FEE_FLAT_MINOR` |
| `GMM_OUTBOUND_FUNDING_SOURCE` |
| `GMM_OUTBOUND_LIMIT_MINOR` |
| `GMM_OUTBOUND_PAYMENT_AUTHORIZATION` |
| `GMM_OUTBOUND_RECIPIENT_VERIFICATION` |
| `GMM_OUTBOUND_TRANSACTION_RECONCILIATION` |
| `GMM_OWNED_INCREASE_CAPABILITY` |
| `GMM_OWNER_ID` |
| `GMM_OWNER_PASSWORD` |
| `GMM_PARALLEL_EXECUTION_PRIORITY_CONTROL` |
| `GMM_PERSISTENT_DISK_MOUNT_PATH` |
| `GMM_PERSISTENT_EXECUTION_RECOVERY` |
| `GMM_PROCESSOR_EVIDENCE_REF` |
| `GMM_PROCESSOR_NAME` |
| `GMM_PROCESSOR_REF` |
| `GMM_PROCESSOR_VERIFIED` |
| `GMM_PRODUCTION_TESTS_PASSED` |
| `GMM_PRODUCTION_TEST_EVIDENCE_REF` |
| `GMM_PROVIDER_MTLS_CONFIGURED` |
| `GMM_PROVIDER_MTLS_SUPPORTED` |
| `GMM_RAIL_2_EXPECTED_MS` |
| `GMM_RAIL_2_FUNDING_VERIFIED` |
| `GMM_RAIL_2_PROVIDER_EVIDENCE_REF` |
| `GMM_RAIL_2_PROVIDER_REF` |
| `GMM_RAIL_EXPECTED_MS` |
| `GMM_RAIL_FUNDING_VERIFIED` |
| `GMM_RAIL_NOT_SECURELY_CONFIGURED` |
| `GMM_RAIL_PROVIDER_EVIDENCE_REF` |
| `GMM_RAIL_PROVIDER_REF` |
| `GMM_RAIL_STATUS_URL` |
| `GMM_RAIL_SUPPORTED_DESTINATIONS` |
| `GMM_RAIL_WEBHOOK_SECRET` |
| `GMM_RAIL_WEBHOOK_SECRET_2` |
| `GMM_RAIL_WEBHOOK_URL` |
| `GMM_RAIL_WEBHOOK_URL_2` |
| `GMM_RATE_LIMIT_PER_MIN` |
| `GMM_RECIPIENT_PROVIDER_REF` |
| `GMM_RECIPIENT_RECEIPT_CONFIRMATION` |
| `GMM_RECIPIENT_RECEIPT_VERIFICATION` |
| `GMM_RECIPIENT_VERIFIER_CONFIGURED` |
| `GMM_RETRY_BACKOFF_MS` |
| `GMM_SOURCE_ROUTING_CODE` |
| `GMM_SPONSOR_AGREEMENT_REF` |
| `GMM_SPONSOR_APPROVED_CAPABILITIES` |
| `GMM_SPONSOR_APPROVER_REF` |
| `GMM_SPONSOR_BANK_EVIDENCE_REF` |
| `GMM_SPONSOR_BANK_NAME` |
| `GMM_SPONSOR_BANK_REF` |
| `GMM_SPONSOR_BANK_VERIFIED` |
| `GMM_SPONSOR_CREDIT_APPROVAL_REF` |
| `GMM_SPONSOR_CREDIT_APPROVED` |
| `GMM_SPONSOR_CREDIT_APPROVED_LIMIT_MINOR` |
| `GMM_SPONSOR_EVIDENCE_REF` |
| `GMM_SPONSOR_FUNDING_EVIDENCE_REF` |
| `GMM_SPONSOR_FUNDING_FACILITY_REF` |
| `GMM_SPONSOR_FUNDING_LIMIT_MINOR` |
| `GMM_SPONSOR_FUNDING_VERIFIED` |
| `GMM_SPONSOR_NAME` |
| `GMM_SPONSOR_PROGRAM_STATUS` |
| `GMM_SPONSOR_REF` |
| `GMM_SPONSOR_REQUESTED_CAPABILITIES` |
| `GMM_SPONSOR_VERIFIED` |
| `GMM_STALE_PROCESSING_MS` |
| `GMM_STATION_BACKUP_EVIDENCE_REF` |
| `GMM_STATION_BACKUP_VERIFIED` |
| `GMM_STATION_DATA_FILE` |
| `GMM_STATION_DATA_UNREADABLE_PRESERVED_ASIDE` |
| `GMM_TRUST_PROXY` |
| `GMM_UPSTREAM_TIMEOUT_MS` |
| `GMM_WAKE_TIMEOUT_MS` |
| `GMM_WORKLOAD_IDENTITY` |
| `GMM_WORKLOAD_IDENTITY_ROTATED_VERIFIED` |
| `GMM_WORKLOAD_IDENTITY_ROTATION_REF` |
| `GMM_ZERO_DUPLICATE_EXECUTION` |
| `INCREASE_ACCOUNT_ID` |
| `INCREASE_CREDENTIAL_REF` |
| `INCREASE_ENTITY_ID` |
| `INCREASE_ENVIRONMENT` |
| `PAYPAL_AUTHORITY_REMOVED` |
| `PAYPAL_PAYOUTS_NOT_APPROVED` |
| `PORT` |
| `SETTLEMENT_NOT_CONFIRMED` |
| `SETTLEMENT_VERIFICATION` |
| `SETTLEMENT_WEBHOOKS_AND_LIFECYCLE` |

## Architecture env names (131, names only)
| Name |
|---|
| `DATABASE_URL` |
| `GMM_ACCOUNT_CURRENCY_UNSUPPORTED` |
| `GMM_ACCOUNT_IDEMPOTENCY_CONFLICT` |
| `GMM_ACCOUNT_NUMBER_CONFLICT` |
| `GMM_API_KEY` |
| `GMM_BANKING_RAIL_EVIDENCE_JSON` |
| `GMM_CAPABILITY_IDEMPOTENCY_DELETE_FORBIDDEN` |
| `GMM_CAPABILITY_IDEMPOTENCY_REPOINT_FORBIDDEN` |
| `GMM_CARD_AUTHORIZATION_NOT_HELD` |
| `GMM_CARD_AUTHORIZATION_REFERENCE_CONFLICT` |
| `GMM_CARD_AUTHORIZATION_REQUEST_NOT_VERIFIED` |
| `GMM_CARD_BIN_SPONSOR_REF` |
| `GMM_CARD_CLOSED` |
| `GMM_CARD_EVIDENCE_CONFLICT` |
| `GMM_CARD_FULL_CARD_NUMBER_FORBIDDEN` |
| `GMM_CARD_IDEMPOTENCY_CONFLICT` |
| `GMM_CARD_ISSUANCE_CONFLICT` |
| `GMM_CARD_ISSUANCE_NOT_PROVISIONED` |
| `GMM_CARD_ISSUER_ACTIVATE_PATH` |
| `GMM_CARD_ISSUER_BASE_URL` |
| `GMM_CARD_ISSUER_BASE_URL_INVALID_URL` |
| `GMM_CARD_ISSUER_BASE_URL_MUST_USE_HTTPS` |
| `GMM_CARD_ISSUER_CREATE_PATH` |
| `GMM_CARD_ISSUER_FREEZE_PATH` |
| `GMM_CARD_ISSUER_STATUS_PATH` |
| `GMM_CARD_ISSUER_WORKLOAD_IDENTITY` |
| `GMM_CARD_NETWORK_DOOR_CLOSED` |
| `GMM_CARD_NETWORK_JSON` |
| `GMM_CARD_NETWORK_NOT_PROVISIONED` |
| `GMM_CARD_PROGRAM_REF` |
| `GMM_CARD_TOKEN_ALREADY_BOUND` |
| `GMM_CHECK_DEPOSIT` |
| `GMM_CHECK_MAILING` |
| `GMM_DATABASE_CA_CERT` |
| `GMM_DATABASE_CERTIFICATE_VERIFICATION_REQUIRED_FOR_PUBLIC_HOST` |
| `GMM_DATABASE_SSL` |
| `GMM_DATABASE_SSL_REJECT_UNAUTHORIZED` |
| `GMM_DATABASE_TLS_REQUIRED_FOR_PUBLIC_HOST` |
| `GMM_DECISION_ENVELOPE_REQUIRED_SOURCE_CANNOT_AUTHORIZE` |
| `GMM_DOOR_RECOGNITION_EVIDENCE_JSON` |
| `GMM_ENTITY_IDEMPOTENCY_CONFLICT` |
| `GMM_ENTITY_IDENTITY_VERIFIER_NOT_PROVISIONED` |
| `GMM_ENTITY_NOT_PENDING_VERIFICATION` |
| `GMM_ENTITY_NOT_VERIFIED` |
| `GMM_ENTITY_RAW_GOVERNMENT_ID_FORBIDDEN` |
| `GMM_EVIDENCE_TRUSTED_FINGERPRINTS` |
| `GMM_FUNDING_SOURCE_ACCOUNT_REF` |
| `GMM_HOST_ADAPTER_MODULE` |
| `GMM_INBOUND_ACTIVATION_INPUTS_INCOMPLETE` |
| `GMM_INBOUND_CLEARING_ACCOUNT_ID` |
| `GMM_INBOUND_CLEARING_FUNDS_NOT_AVAILABLE` |
| `GMM_INBOUND_EVIDENCE_CONFLICT` |
| `GMM_INBOUND_IDEMPOTENCY_CONFLICT` |
| `GMM_INBOUND_JOURNAL_ALREADY_EXISTS` |
| `GMM_INBOUND_SOURCE_REFERENCE_CONFLICT` |
| `GMM_INBOUND_STATE_NOT_POSTABLE` |
| `GMM_INCREASE_LIVE_API_KEY` |
| `GMM_INSTITUTION_NOT_PROVISIONED` |
| `GMM_INTERNAL_INCREASE_CAPABILITIES` |
| `GMM_INTERNAL_TRANSFER_CURRENCY_MISMATCH` |
| `GMM_INTERNAL_TRANSFER_NOT_AUTHORIZED` |
| `GMM_INVALID_PORT` |
| `GMM_LOCKBOX_ADDRESS_CONFLICT` |
| `GMM_LOCKBOX_IDEMPOTENCY_CONFLICT` |
| `GMM_LOCKBOX_NOT_ACTIVE` |
| `GMM_LOCKBOX_PAYMENT` |
| `GMM_OWNER_ID` |
| `GMM_OWNER_PASSWORD_HASH` |
| `GMM_PAYPAL_LIVE_CLIENT_ID` |
| `GMM_PAYPAL_LIVE_CLIENT_SECRET` |
| `GMM_RAIL_AMOUNT_EXCEEDS_POLICY_LIMIT` |
| `GMM_RAIL_NOT_ENABLED_BY_INSTITUTION_POLICY` |
| `GMM_RAIL_RAW_BANK_DETAILS_FORBIDDEN` |
| `GMM_RAIL_STATUS_URL` |
| `GMM_RAIL_SUPPORTED_DESTINATIONS` |
| `GMM_RAIL_TRANSFER` |
| `GMM_RAIL_TYPE_UNSUPPORTED` |
| `GMM_RAIL_WEBHOOK_SECRET` |
| `GMM_RAIL_WEBHOOK_URL` |
| `GMM_RECIPIENT_ENROLLMENT_PATH` |
| `GMM_RECOVERY_WORKER_ENABLED` |
| `GMM_RECOVERY_WORKER_INTERVAL_MS` |
| `GMM_SECRET_RETRIEVAL_ENDPOINT` |
| `GMM_SECRET_RETRIEVAL_ENDPOINT_INVALID_URL` |
| `GMM_SECRET_RETRIEVAL_ENDPOINT_MUST_USE_HTTPS` |
| `GMM_SECRET_RETRIEVAL_IDENTITY` |
| `GMM_SECRET_RETRIEVAL_TRUSTED_FINGERPRINTS` |
| `GMM_SETTLEMENT_ACCOUNT_ID` |
| `GMM_SETTLEMENT_FEED_URL` |
| `GMM_SPONSORSHIP_JSON` |
| `GMM_SPONSOR_AUTHORIZATION_REF` |
| `GMM_STATIC_API_KEY` |
| `GMM_STATION_API_BASE_URL` |
| `GMM_STATION_STATUS_PATH` |
| `GMM_STATION_TRANSFER_PATH` |
| `GMM_STATION_VERIFY_PATH` |
| `GMM_UNIFIED_SUPERWOMAN` |
| `GMM_WEBHOOK_EVENT_MISMATCH` |
| `GMM_WEBHOOK_SECRET` |
| `GMM_WEBHOOK_TIMESTAMP_OUT_OF_RANGE` |
| `GMM_WORKLOAD_IDENTITY` |
| `INCREASE_ACCOUNTS_PATH` |
| `INCREASE_ACCOUNT_ID` |
| `INCREASE_ACH_REFERENCE_MISSING` |
| `INCREASE_ACH_TRANSFERS_PATH` |
| `INCREASE_API_KEY` |
| `INCREASE_BASE_URL` |
| `INCREASE_CARDS_PATH` |
| `INCREASE_CREDENTIAL_REF` |
| `INCREASE_ENTITY_ID` |
| `INCREASE_ENVIRONMENT` |
| `INCREASE_ENVIRONMENT_MUST_BE_SANDBOX_OR_PRODUCTION` |
| `INCREASE_WEBHOOK_SECRET_REF` |
| `PAYPAL_BATCH_REFERENCE_MISSING` |
| `PAYPAL_BUSINESS_ACCOUNT_REF` |
| `PAYPAL_CLIENT_SECRET` |
| `PAYPAL_CREDENTIAL_REF` |
| `PAYPAL_ENVIRONMENT` |
| `PAYPAL_ENVIRONMENT_MUST_BE_SANDBOX_OR_LIVE` |
| `PAYPAL_SETTLEMENT_ACCOUNT_ID` |
| `PAYPAL_WEBHOOK_ID` |
| `PORT` |
| `RAIL_ACCEPTANCE_UNCONFIRMED` |
| `RAIL_API_KEY` |
| `RAIL_GATEWAY_URL` |
| `RAIL_WORKLOAD_IDENTITY` |
| `SETTLEMENT_ACCOUNT_MUST_DIFFER_FROM_SOURCE` |
| `SETTLEMENT_EVIDENCE_NOT_VERIFIED` |
| `SETTLEMENT_JOURNAL_CONFLICT` |
| `SETTLEMENT_JOURNAL_MISSING` |
| `SETTLEMENT_RAIL_BASE_URL` |

---
# Historical deploy notes (pre-v31, kept for traceability; v31-v33 above)

# Exact diff vs current station + deploy steps

## Basis of comparison
Local station clone (plain-text read only) predates the Dec 16 live
commits; live behavior per commit notes through `44ccf79`: rail submit
accepted with SW- reference, payoutDeliver reconciles, receipt/evidence
non-gating, complete recipient passed whole, both Render services
manually deployed Live. The diff below is against that behavior.

## Behavioral diff
| Area | Current live station | This endpoint |
|---|---|---|
| API login | Every send | Cached token, refresh on expiry/401 |
| Identity proof | None (401 discovered after hold in v1033) | `GET /v1/identity/probe` + `/v1/readiness` |
| Recipient | Passed whole after `44ccf79` | Merged whole; 422 pre-record only if name/destination truly missing |
| Idempotency | Key dedupe; stranded intent possible | Same key resumes unfinished step; concurrent retries join one execution; `/resume` by id |
| Settlement | Record after forward; status reconciled on refresh | Settled synchronously in the POST response, SW- reference + settled_at + evidence |
| Status wording | `delivered` from own system | Acceptance alone `processing`; bound provider settlement → `delivered` + ledger reconciled + receipt stamped last (`external_receipt_verified:true` final-record flag, never awaited) |
| Verify | Status GET refresh | Status/verify poll provider settlement; bound settlement completes, receipt stamped last, never gates |
| External rail | Internal rail only | Pluggable signed rail webhook + status template; no app change when funded rail arrives |
| Storage | JSON tmp+rename | Atomic write + fsync; fingerprint instead of sensitive destination data |
| Callbacks | Signed, SSRF-guarded | Same, kept |

## Integration into `gmmofficialemail-svg/Gmm-station`
Option A (smallest, recommended): replace station `server.js` with
`endpoint/superwoman-delivery-endpoint.js` renamed to `server.js`.
It is dependency-free and keeps the same env contract:
`PORT`, `GMM_STATION_DATA_FILE`, `GMM_WORKLOAD_IDENTITY`,
`GMM_API_BASE_URL`, `GMM_OWNER_ID`, `GMM_OWNER_PASSWORD`,
`GMM_ACCOUNT_ID`, `GMM_SOURCE_ROUTING_CODE`.
Note: notification-inbox and `/v1/increase/*` proxy routes from the old
station are not in this file; if they are still wanted, mount this
endpoint's routes alongside them instead of replacing wholesale.

Option B: keep `server.js`, mount the new handlers for
`/v1/settlements`, `/v1/verify/*`, `/v1/identity/probe`,
`/v1/readiness` ahead of the old aliases.

## New optional env (external rail, when funded)
- `GMM_RAIL_WEBHOOK_URL` — funded rail submit endpoint
- `GMM_RAIL_WEBHOOK_SECRET` — HMAC signing secret
- `GMM_RAIL_STATUS_URL` — template with `{reference}` / `{transfer_id}`
- `GMM_EVIDENCE_SECRET` — evidence/callback HMAC (falls back to workload identity)
- `GMM_UPSTREAM_TIMEOUT_MS` — default 8000

## Deploy steps (only with Corvette's approval; not done here)
1. Commit the endpoint to `Gmm-station` main (Option A or B above).
2. Render: manually deploy `gmm-station` (auto-deploy has not started on
   its own before); confirm Live on the new commit, logs clean.
3. `superwoman-gmm-api` needs no change for sponsorship mode; deploy it
   too only if its code changed.
4. Verify without sending money:
   - `GET https://gmm-station.onrender.com/healthz` → `{"ok":true}`
   - Authenticated `GET /v1/identity/probe` → identity proven
   - Authenticated `GET /v1/readiness` → rail_mode as expected
5. One small send from the app; confirm response is the settled record
   with SW- reference; recipient verifies their own card/account.
   Do not call it delivered to Venmo until Venmo shows it.
6. Rollback: redeploy previous commit on `gmm-station`; records file
   format is compatible (records array; extra fields ignored by old code).

## Removal note
Temporary `SUPERWOMAN_DELIVERY` diagnostic logging added Dec 16 is not
in this endpoint; adopting it removes that logging as promised.

## Upgrade-architecture env (all optional, server-side only)
- Outbound: `GMM_OUTBOUND_LIMIT_MINOR`, `GMM_OUTBOUND_FEE_BPS`,
  `GMM_OUTBOUND_FEE_FLAT_MINOR`, `GMM_RAIL_WEBHOOK_URL_2`,
  `GMM_RAIL_WEBHOOK_SECRET_2`, `GMM_RAIL_EXPECTED_MS`,
  `GMM_RAIL_2_EXPECTED_MS`, `GMM_API_EXPECTED_MS`,
  `GMM_DELIVERY_MAX_ATTEMPTS` (default 3), `GMM_RETRY_BACKOFF_MS`,
  `GMM_STALE_PROCESSING_MS`, `GMM_RATE_LIMIT_PER_MIN` (default 600).
- Money/custody refs (names/refs + verified flags, set only with real
  evidence): `GMM_SPONSOR_NAME/REF/VERIFIED`,
  `GMM_CUSTODIAL_BANK_NAME/REF/VERIFIED`,
  `GMM_SPONSOR_BANK_NAME/REF/VERIFIED`, `GMM_PROCESSOR_NAME/REF/VERIFIED`,
  `GMM_RAIL_PROVIDER_REF`.
- Provider verifiers: `GMM_KYC_VERIFIER_CONFIGURED`,
  `GMM_RECIPIENT_VERIFIER_CONFIGURED`, `GMM_DEPOSIT_VERIFIER_CONFIGURED`
  (verification still requires an evidence ref per request).

Account identity registry routes are authenticated. Do not set external ABA
or Increase verification environment values until real external evidence
exists.

## Audit hardening deploy notes (2026-12-18)

Set `GMM_TRUST_PROXY=true` only behind a trusted proxy that sets
`X-Forwarded-For`. Evidence-gated features need their evidence-ref env vars
(sponsor credit approval, card verification, ledger-sync, account-identity
verification + verified-at, sponsor/custody/funding evidence) before they can
report configured; they still report self-attested pending external
verification. Rotate the prefilled station identity externally — it is exposed
in the distributed app build/source and kept only at the owner's direction.

## Her source connection (Sponsorship Integration)
Her architectures provide the source: GMM Ledger + 15 station accounts,
Sponsorship Integration as sponsor, Superwoman as authorizer, GMM-owned
Increase capability, and her recovered Superwoman API endpoints.
`outgoing_configured` reports configuration presence. `funding_verified`
additionally requires a funding evidence reference; configuration alone is
not verification. Provider confirmation is obtained from the API/rail
response at execution, and settlement evidence remains post-dispatch.
- API mode: `GMM_OWNER_ID`, `GMM_OWNER_PASSWORD`, `GMM_API_BASE_URL`
  (default her API host), `GMM_ACCOUNT_ID` or `GMM_SOURCE_ROUTING_CODE`,
  `GMM_WORKLOAD_IDENTITY`.
- Rail mode: `GMM_RAIL_WEBHOOK_URL`, `GMM_RAIL_WEBHOOK_SECRET` (distinct from
  station identity), `GMM_WORKLOAD_IDENTITY`.
Completion requires bound provider settlement evidence + ledger
reconciliation; the receipt is then stamped last and is never awaited or
a gate. `POST /v1/settlements` accepts an app-supplied
`execution_command_id`/`command_id` or generates one at authorize/dispatch
and returns it on the record. A missing connection names exactly that gate.

## Verification registry (2026-12-18)
Authenticated `GET /v1/verification` and readiness `verification_registry`
name all 25 money gates, money blockers, and external evidence needed.
See VERIFICATION_REGISTRY.md. Bill-pay family: `GET/POST /v1/bill-pay`,
`POST /v1/bill-pay/:id/verify` (pending_provider until provider evidence).

## Sponsor credit card $150,000 (Sponsorship Integration)
Sequential lifecycle: issuer program → sponsor approval (exactly
`GMM_SPONSOR_CREDIT_APPROVED_LIMIT_MINOR=15000000`) → funding → issuer
contract → issuance → activation → Google Wallet → external bank →
authorization/settlement → available-credit sync. Later gates never count
while earlier gates are unmet; every evidence ref must be distinct.
Set only from real issuer/sponsor evidence: `GMM_CARD_ISSUER_NAME`,
`GMM_CARD_ISSUER_PROGRAM_ID`, `GMM_CARD_NETWORK`,
`GMM_CARD_ISSUER_PROGRAM_APPROVED`, `GMM_CARD_ISSUER_PROGRAM_EVIDENCE_REF`,
`GMM_SPONSOR_CREDIT_APPROVED`, `GMM_SPONSOR_CREDIT_APPROVAL_REF`,
`GMM_SPONSOR_FUNDING_VERIFIED`, `GMM_SPONSOR_FUNDING_FACILITY_REF`,
`GMM_SPONSOR_FUNDING_EVIDENCE_REF`, `GMM_CARD_ISSUER_API_BASE_URL` (public
HTTPS), `GMM_CARD_ISSUER_CREDENTIAL_REF`, `GMM_CARD_ISSUER_CONTRACT_VERIFIED`,
`GMM_CARD_ISSUER_CONTRACT_EVIDENCE_REF`, `GMM_CARD_ISSUER_CARD_ID`,
`GMM_CARD_LAST4`, `GMM_CARD_EXPIRY`, `GMM_CARDHOLDER_NAME`,
`GMM_CARD_ISSUANCE_EVIDENCE_REF`, `GMM_CARD_ISSUER_ACTIVATION_CONFIRMED`,
`GMM_CARD_CREDENTIAL_VERIFIED`, `GMM_CARD_VERIFICATION_REF`,
`GMM_CARD_VERIFIED_AT`, `GMM_GOOGLE_WALLET_PROVISIONED`,
`GMM_GOOGLE_WALLET_TOKEN_REF`, `GMM_EXTERNAL_BANK_LINKED`,
`GMM_EXTERNAL_BANK_VERIFIED`, `GMM_EXTERNAL_BANK_LINK_REF`,
`GMM_CARD_AUTH_SETTLEMENT_VERIFIED`,
`GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF`, `GMM_CARD_AVAILABLE_CREDIT_MINOR`,
`GMM_CARD_LEDGER_SYNC_VERIFIED`, `GMM_CARD_LEDGER_SYNC_EVIDENCE_REF`.
Available credit is credited/reported when activation gates through available-credit sync are met; Wallet/bank/settlement are side gates.
Full PAN/security code are never stored or returned. Evidence remains
self-attested pending external verification.

Sponsor-gate evidence is reported per gate at
`GET /v1/credit-card/sponsor-gates` (architecture, sequence, required
evidence, evidence-ref configured/valid-and-distinct booleans, source env
name; ref values never returned). CVV readiness is reported in
`credential_readiness` and checked at `POST /v1/credit-card/credential-check`
(409 until issued + issuer-activated): `cvv_not_issued` →
`cvv_issued_pending_activation` → `cvv_ready_issuer_held`. The CVV is
issuer-held only — never generated, stored, returned, or logged by the
station; reveal is through the issuer's secure channel only. Do not set
any CVV/PAN env value; none is read.

## Wallet spend readiness — everything active, nothing left out
`GET /v1/wallet/readiness` reports every card item she can spend with:
virtual debit card, debit security code (CVV), sponsor credit card,
credit security code (CVV), debit tap to pay, and credit tap to pay —
with `wallet_items`, `everything_active`, `missing_security_codes`, and
`missing_tap_to_pay`. Each card carries sequential `spend_gates`
(issuer program → real card issued → activation/credentials → CVV ready
issuer-held → merchant authorization/settlement → Google Wallet),
`spendable_online`, and `spendable_tap_to_pay_station_ready` (tap to pay
also needs Google Wallet + NFC on her phone, checked in the app).
Debit evidence, set only from real issuer evidence:
`GMM_DEBIT_CARD_ISSUER_NAME`, `GMM_DEBIT_CARD_ISSUER_PROGRAM_ID`,
`GMM_DEBIT_CARD_NETWORK`, `GMM_DEBIT_CARD_ISSUER_CARD_ID`,
`GMM_DEBIT_CARD_LAST4`, `GMM_DEBIT_CARD_EXPIRY`,
`GMM_DEBIT_CARD_CARDHOLDER_NAME`, `GMM_DEBIT_CARD_CREDENTIAL_VERIFIED`,
`GMM_DEBIT_CARD_VERIFICATION_REF`, `GMM_DEBIT_CARD_VERIFIED_AT`,
`GMM_DEBIT_CARD_ISSUER_ACTIVATION_CONFIRMED`,
`GMM_DEBIT_CARD_AUTH_SETTLEMENT_VERIFIED`,
`GMM_DEBIT_CARD_AUTH_SETTLEMENT_EVIDENCE_REF` (distinct from the
verification and token refs), `GMM_DEBIT_CARD_GOOGLE_WALLET_PROVISIONED`,
`GMM_DEBIT_CARD_GOOGLE_WALLET_TOKEN_REF`. Neither security code is ever
generated, read, stored, returned, or logged; both stay issuer-held.

## Steel/GMM deploy verification
After deploy verify `/healthz`, `/`, authenticated `/v1/readiness`
(architectures_total 31), `/v1/steel/architectures`,
`/v1/steel/institutional-implementation/completion`, and
`/v1/steel/feedback-loops`. No money moves in these checks.

## External Financial Activation + Outbound endpoints (2026-12-18)
Layers/components under GMM_IMPLEMENTATION_ARCHITECTURE; architectures_total
stays 31. Authenticated: `GET /v1/external-activation`,
`GET /v1/external-activation/blockers`, `GET /v1/outbound-money-movement`,
`GET /v1/outbound-money-movement/engine`, `GET /v1/blockers`. Included in
`/v1/readiness` and `/v1/verification`; verification registry adds
`external_financial_activation_layer` and `outbound_money_movement_layer`.
Common blocker contract names what is not connected, responsible
institution, missing authorization, evidence not arrived, already verified,
remains unverified, and next authorized action. Internal implementation is
tracked separately from external activation; API acceptance alone is not
delivery; bound settlement + reconciliation complete, receipt stamped
last and never awaited; nothing external is simulated.

## GMM Execution Command Layer endpoints (2026-12-18)
Eight separate execution architectures plus master
`GMM_SUPERWOMAN_EXECUTION_COMMAND_LAYER` v1.0.0 above the outbound
money-movement engine, as execution layer/components under
GMM_IMPLEMENTATION_ARCHITECTURE; architectures_total stays 31.
Authenticated: `GET /v1/execution-command`,
`GET /v1/execution-command/master`, `GET /v1/execution-command/chain`.
Included in `/v1/readiness` and `/v1/verification`; verification registry
adds `execution_command_layer` (verified internal machinery only;
per-send evidence decides completion). Orchestrator ten-step sequence,
seven-step chain, eight completion states, required-evidence proof,
zero-duplicate/conflicting-reuse, persistent recovery/uncertain-outcome
query, repair/compensation, and parallel/priority account-lock machinery
are exercised in tests. Her own connections are the connected
source/provider path; no invented evidence gates. Submission/acceptance
alone is not execution or delivery; bound settlement + reconciliation
complete, receipt stamped last; nothing is simulated. Station tests 69/69.

## GMM Function and Operation Control Layer (2026-12-18)

Integrated with everything else in the same system — same Growth Mastery
Minds registry, System/readiness/verification as the steel, external
activation, outbound, and execution layers; not a separate silo. Distinct
definitions/contracts internally for correctness. Layer/components under
Growth Mastery Minds (`GMM_IMPLEMENTATION_ARCHITECTURE`),
`counted_as_architecture: false`; her total stays 31.

- `GMM_FUNCTION_ARCHITECTURE`: 31 functions (account 5, funding 4,
  outbound_payment 6, recipient 4, ledger 4, station 4, recovery 4), each
  with owner, input contract, output contract, responsible system,
  implemented status from actual machinery, and authorization required for
  financial actions. No unimplemented function claims.
- `GMM_OPERATION_ARCHITECTURE`: exact 10-step lifecycle RECEIVE_COMMAND ->
  IDENTIFY_OPERATION -> VALIDATE_INPUTS -> CHECK_PERMISSIONS ->
  RESOLVE_DEPENDENCIES -> EXECUTE_OPERATION -> CAPTURE_PROVIDER_RESPONSE ->
  VERIFY_RESULT -> UPDATE_GMM_LEDGER -> RETURN_OPERATION_RESULT, with
  unique operation id, idempotency, durable state, dependency resolution,
  provider response validation, traceability, and result verification.
- `GMM_FUNCTION_OPERATION_MAPPING`: every function maps to an operation,
  every operation to an execution engine, a defined provider, and a
  verification method; unmapped functions/operations are reported (none
  unmapped). Dispatch correct engine, authorized provider, capture actual
  result, ledger only after a verified event.
- Master `GMM_FUNCTION_AND_OPERATION_CONTROL_LAYER` v1.0.0 integrates
  superwoman execution, Growth Mastery Minds, GMM Ledger, 15 station
  accounts, outbound engine, execution command layer, external provider
  gateway, and Integrity Guard; Phone 22/UI/architectures preserved, no
  duplicates or unauthorized replacements, never simulate execution.
- Layer path FUNCTION -> OPERATION -> EXECUTION ENGINE -> PROVIDER
  VERIFICATION -> GMM LEDGER in app System panel (Send/Review/Activity
  stage lines) and station `GET /v1/function-operation` (+ `/master`,
  `/functions`, `/operations`, `/mapping`, `/path`), readiness, and
  verification (`function_operation_control_layer`, verified internal,
  internal machinery only). Owner-configured connections are configuration, not external verification; the connected source/provider
  path; no invented gates.
- Blocker-removal enforcement: Universal Architecture Completion & Fit
  Engine, Integrity Guard, Immunity & Integrity Enforcer, Exact Blocker
  Identification, and Function-to-Operation Mapping scan outgoing blockers
  for invented gates not named in her specifications, remove/flag them,
  and report exact genuine missing dependencies only. With her connections
  present, money blockers stay empty and no unmapped function/operation
  silently blocks.
- Account update/status and compensation-request machinery implemented in
  app engine and station banking/outbound routes; compensation is
  provider-supported only, original preserved, no reversal claimed without
  provider confirmation.
- App core tests in package: 110. Station tests: 64/64.

## Builder Implementation Transparency (2026-12-18 audit pass)

`GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY` v1.0.0 is integrated in the same
Growth Mastery Minds system as everything else. Authenticated routes:
`GET /v1/builder-transparency` (+ `/manifest`, `/requirements`,
`/traceability`, `/report`, `/final-report`); included in `/v1/readiness`
and `/v1/verification`; verification registry gate
`builder_implementation_transparency` (verified internal machinery only; external gates remain named blockers). Counted as architecture: false;
total stays 31. Exact completion for the current build: 51.19% over a
denominator of 12 requirements (100 * sum(state_index / 7) / 12); 0 of 12
production verified; false completion is blocked. Full manifest and
traceability: `CHANGE_MANIFEST_2026-12-18.md`. Station tests 67/67.


## Credit gates + whole-machine activation (2026-12-19)
- Credit funding_verified requires funding evidence; owner-configured connections alone are configuration, not verification.
- Sponsor approval internal through Sponsorship Integration at Corvette direction, exactly $150,000.00; sequence sponsor + funding before issuer.
- ACTIVE/credited after sponsor + funding + issuer program + contract + issued + activated + available-credit sync. Google Wallet = tap gate only, external bank = link gate only, merchant authorization/settlement = post-first-spend (both cards, no first-spend deadlock).
- No fake issuer/CVV/credit: with her connections status remains NOT_ACTIVE, sponsor gates met 2/10, next gate issuer_program_approved.
- Whole-machine sweep: all 31 architectures + 30 layer components are represented in code and mapped to credit/wallet/outgoing/ledger/stations/recovery paths; represented/mapped is not configured, wired, activated, or externally verified without the evidence named per gate. Station GET /v1/architectures/activation; app ArchitectureActivation in System. Exact blockers only genuine external evidence.


## v34 complete-out (`gmm-complete-out-v34`, local until Lilith approves push/merge/manual deploy)

Copycatting: GMM inside -> Welcome to Any and Everything Banking
outside recognition/third party -> destination. PayPal has no
authority. Numbers are never invented; full routing/account/PAN/CVV
are never stored or logged (AES-256-GCM at rest, masked last4 views).

- Numbers: `POST /v1/superwoman/gmm-routing-account/bind-real-numbers`
  and `POST /v1/superwoman/welcome-routing-account/bind-real-numbers`
  (same-request routing + full account), status entered/not at
  `GET /v1/superwoman/complete-out-v34/status`. Send page
  `/superwoman/send` has both bind forms. Nacha originator routing is
  the bound Welcome routing; unentered = `WELCOME_NUMBERS_NOT_ENTERED`,
  never `000000000`.
- Outside dispatch: `POST /v1/superwoman/complete-out-v34/dispatch`.
  Env names only: `GMM_OUTSIDE_DISPATCH_URL` (public HTTPS),
  `GMM_OUTSIDE_DISPATCH_SIGNING_KEY` (HMAC-SHA256 over raw body,
  header `X-GMM-Dispatch-Signature`), optional
  `GMM_OUTSIDE_DISPATCH_TIMEOUT_MS`. Unconfigured =
  `OUTSIDE_DISPATCH_NOT_CONFIGURED` naming the missing env names,
  nothing reserved/submitted. Submitted only on an acknowledgement
  with a reference; destination credit/settled only on bound signed
  evidence at `POST /v1/superwoman/complete-out-v34/evidence`.
  Same idempotency key = same record, no second reserve, no re-POST
  after ack.
- Persistence: `render.yaml` declares a 1 GB disk at `/var/data` and
  `GMM_STATION_DATA_FILE=/var/data/gmm-station-data.json`. Paid gate,
  exact: Render persistent disks require a paid instance type; free
  instances cannot attach one, and declaring the blueprint does not
  attach or pay for a disk. Backup/export
  `GET /v1/superwoman/complete-out-v34/backup`, restore
  `POST /v1/superwoman/complete-out-v34/import` (hash-checked;
  encrypted numbers need the same workload identity to decrypt).
- Cards: 4 slots at `GET /v1/superwoman/complete-out-v34/cards`,
  bind issuer/network/BIN/expiry/token (+ Google Pay token) masked
  and encrypted at `POST /v1/superwoman/complete-out-v34/cards/bind`.
  PAN/CVV are refused. No fake issued/spendable: readiness lists the
  exact missing gates per slot.

## v35 PayPal-copycat dashboard (`gmm-paypal-copycat-dashboard-v35`, local prep only until Lilith approves push/merge/manual deploy)

Copycatting PayPal dashboard layout/function/capabilities/operation
patterns, GMM/Welcome identity only. PayPal authority false, no
partnership, PayPal does no payouts and holds no money. GMM is the
inside man, Superwoman is the woman who controls everything, Welcome
to Any and Everything Banking is the outside man / third party /
outside recognition, 14 station workers. v34 complete-out endpoints
remain; only the build marker moved to v35.

- Page: `GET /superwoman/dashboard` — top nav (Home/Send/Request/
  Wallet/Activity/Capabilities), GMM balance + Welcome cards, Send/
  Request quick actions linking the existing `/superwoman/send` page,
  recent activity, wallet banks/cards masked, all 73 v27 capabilities
  by category, exact pending gates. Same shell pattern as send/cards:
  no balance/activity data is server-rendered unauthenticated;
  Superwoman enters the workload identity in her browser only and the
  page reads the authorized JSON.
- JSON: `GET /v1/superwoman/dashboard-v35` (authorized) — aggregates
  `v34StatusView()`, v27 modules/categories (73), recent activity from
  the records store (masked last4, settled claimed only on bound
  evidence/provider reference), wallet banks/cards masked/not invented,
  quick_actions mapping existing endpoints, exact pending gates
  (numbers not entered, dispatch env names, persistence paid-disk gate,
  evidence fingerprint allowlist, card-slot/network gates, request
  endpoint, destination-credit pending). Request has no dedicated
  endpoint yet: it links the send page and maps to
  `POST /v1/superwoman/capabilities-v27/initiate` (p2p_payments record
  only, no credit claimed).
- Root `GET /` advertises `dashboard.page` / `dashboard.json`.
- No new env names. Existing names only: `GMM_WORKLOAD_IDENTITY`
  (dashboard JSON auth), `GMM_OUTSIDE_DISPATCH_URL`,
  `GMM_OUTSIDE_DISPATCH_SIGNING_KEY`, `GMM_STATION_DATA_FILE`,
  `GMM_PERSISTENT_DISK_MOUNT_PATH`, `GMM_EVIDENCE_TRUSTED_FINGERPRINTS`.
- Deploy prep (not done here): push, merge, then manually deploy the
  latest commit on Render service gmm-station (auto-deploy never
  works), wait Live, verify root build marker is
  `gmm-paypal-copycat-dashboard-v35` and root advertises the dashboard.

## v36 whole blueprint (`gmm-paypal-blueprint-v36`, local prep only until approval to push/merge/manual deploy)

Complete function set inside GMM/Welcome identity only. PayPal authority
false, no partnership, PayPal does no payouts and holds no money. GMM
inside, Superwoman controls, Welcome to Any and Everything Banking
outside recognition/third party, 14 station workers remain. UI uses
clean product labels only (Home, Balance, Send, Request, Wallet,
Activity, Cards, More).

- Pages: `/superwoman/dashboard`, `/superwoman/send`,
  `/superwoman/request` (dedicated request flow), `/superwoman/wallet`,
  `/superwoman/activity`, `/superwoman/cards`, `/superwoman/blueprint`
  (Receive, Invoices, Payment links, Pay bill, Checkout, Disputes,
  Refunds, Recurring, Savings goals, Contacts, Notifications,
  Statements, Crypto, Settings, Help), public `/pay/:token` payment
  link page (truthful payment-setup-pending, takes no payment).
- JSON: `GET /v1/superwoman/blueprint-v36` (authorized) — 26 functions
  with pages/endpoints/operation status, counts, balances, wallet,
  activity, 73 capabilities, exact pending gates, receive, crypto
  (pending setup, not held), settings/profile/security/help,
  statements, notifications. `GET /v1/superwoman/dashboard-v35` remains
  for existing clients; its Request quick action now points at the
  dedicated request endpoint.
- Flows: `POST/GET /v1/superwoman/blueprint/{requests,invoices,
  payment-links,disputes,refunds,recurring,contacts,savings-goals,
  checkout-orders,bill-payments}` plus `/:id` and actions
  (cancel/disable/delete, remind/send, dispute evidence, recurring
  pause/resume, savings-goal contribute inside GMM). Records are
  ledger-backed (collection + balanced memo journal + activity +
  in-app notification), idempotent, contacts masked/hash-only, payment
  link token hash-only with QR payload returned once. No balance moves
  and no settled/credited/spendable claim for pending records; external
  completion needs bound evidence. Savings-goal contributions move
  inside GMM only.
- Also: blueprint activity list/detail, balance, wallet, receive,
  transfer map, statements list/detail (hash, delivery pending),
  notifications list/read, settings read/update, profile, security,
  help, crypto read + buy/sell/convert fail-closed 422.
- Exact pending gates: GMM/Welcome numbers not entered, outside
  dispatch env names missing (`GMM_OUTSIDE_DISPATCH_URL`,
  `GMM_OUTSIDE_DISPATCH_SIGNING_KEY`), persistence disk not mounted
  (paid Render disk), evidence fingerprint allowlist empty, card slots
  1-4 not spendable, crypto not held pending setup, notification
  channel delivery pending, public payment-link payer payment pending evidence, merchant checkout acceptance pending evidence, destination
  credit pending bound evidence when pending sends exist.
- Phone 1047 alignment: `GET/POST
  /v1/superwoman/blueprint-v36/{section}` for all 21 phone sections
  (dashboard, send, request, receive, activity, wallet, transfer,
  bill-pay, checkout, invoices, payment-links, contacts,
  notifications, statements, disputes, refunds, recurring, savings,
  settings, security, help), authorized, dispatching to the existing
  blueprint/welcome handlers with the phone body shape
  (superwoman_authorized, action, amount_minor, recipient_name/contact,
  note, reference_id, routing+account same-request, idempotency_key).
  Send/transfer reuse the welcome-send-out core (pending destination
  recognition); wallet add-bank enrolls encrypted/masked only and
  never binds GMM/Welcome numbers; no fake settled/credited/spendable.
- Preflight truth (phone 1048 batch): dashboard/send/blueprint/cards
  and every phone-section answer carry preflight NOT_READY with exact
  blocker gates in API and clean banking display items for app/pages
  ("Not ready yet", "Add your GMM bank account", "Verification
  needed", "Processing"). Send/transfer/dispatch/external-send collect
  all hard blockers before any reserve or enrollment; no
  reserve-then-fail. Stale send amount/idempotency prefills removed,
  handle field accepts email or Venmo handle. Public payment-link
  checkout order creation wired (POST /pay/:token/checkout, no payment
  taken), support requests recorded in-app, profile email/phone stored
  masked+hash via settings, security session identity proven.
  Professional page design system (navy/blue, cards, sticky nav,
  responsive) on dashboard/send/request/wallet/activity/blueprint/
  cards/pay pages; clean banking language on pages, exact gates in API.
- No new env names. Deploy prep (not done here): push, merge, then
  manually deploy the latest commit on Render service gmm-station
  (auto-deploy never works), wait Live, verify root build marker is
  `gmm-paypal-blueprint-v36` and root advertises `blueprint`.
