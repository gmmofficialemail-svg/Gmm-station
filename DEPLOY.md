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
