# Superwoman Strong Delivery Endpoint — 2026-12-17

Prepared locally. **Not deployed.** Nothing live was changed.

## What this is
A dependency-free Node endpoint (`endpoint/superwoman-delivery-endpoint.js`)
that does the whole delivery in one request, in this order:

authenticate → accept complete recipient whole → validate →
idempotent intent + execution command id (app-supplied or generated at
authorize/dispatch, never awaited) → Sponsorship Integration
authorization → dispatch once to the connected Superwoman API/rail →
capture provider response/reference → verify bound provider settlement →
reconcile ledger → receipt final record stamped last. The receipt is
never awaited and never gates dispatch, settlement, or completion;
API/rail acceptance alone is not delivered.

## Why it is faster / stronger than the current station path
Evidence from the station code and Dec 16 commit notes:

1. **No login per send.** The current station logs in to the Superwoman API
   on every send (`forwardToSuperwomanDelivery`). This endpoint caches the
   owner access token and refreshes only on expiry/401.
2. **Keep-alive + timeouts.** Upstream calls reuse connections and time out
   at 8s (configurable) instead of hanging a send.
3. **Identity probe.** `GET /v1/identity/probe` lets the app prove identity
   before reserving money (the v1033 HTTP 401 lesson). `GET /v1/readiness`
   reports identity, API configuration, and rail mode in one call.
4. **Complete recipient, whole.** `destination` + `recipient` + nested
   address are merged and passed whole to the API/rail. Only a truly
   missing name or destination identifier is refused (422 with the missing
   list), before any record exists — never after a hold.
5. **Idempotent resume.** Same Idempotency-Key + same payload returns the
   same intent; if it is still `processing`, the unfinished step re-runs.
   Same key + different payload is a 409. Concurrent retries join one
   in-flight execution. `POST /v1/settlements/{id}/resume` resumes by id.
6. **Execution command id at dispatch.** `POST /v1/settlements` accepts an
   app-supplied `execution_command_id`/`command_id` or generates one,
   persists it before submission, returns it on every record, and sends
   it to the API/rail. Status also resolves by command id.
7. **Bound settlement completes.** Capture the provider response/reference;
   status/verify poll the provider. Only bound provider settlement
   confirmation (provider reference + exact amount + USD + destination
   kind/last4) completes a send: status `delivered`, ledger reconciled
   (`reconciled_at`), then the receipt record stamped last
   (`receipt`, `receipt_stamped_at`, `external_receipt_verified: true` as
   the final-record flag). Acceptance alone stays `processing`.
8. **Card safety.** Full card/account numbers and CVV are in-memory only
   for that request's rail submission; storage keeps masked last4 and a
   SHA-256 destination fingerprint. Tests assert the full number never
   reaches disk or responses.
9. **Durable store.** Atomic tmp-write + fsync + rename; corrupt state is
   preserved aside, never silently wiped.

## Honest external limits (read before promising instant Venmo money)
Code alone cannot put money into Venmo, Cash App, a debit card, or a bank
account. That requires a funded external rail with credentials/network
access to that network (card-network push-to-card, ACH/RTP/FedNow through
a sponsor bank, or the wallet's own API). No such adapter or credentials
exist in the evidence inspected.

So this endpoint has two rail modes, chosen by environment only:

- **Superwoman API mode (outgoing path required; no silent internal
  settle):** owner credentials configured server-side; the delivery is
  created and executed through the recovered API endpoints once, provider
  reference/status captured, and status/verify poll the settlement
  gateway. Bound settlement (including provider status `settled`)
  delivers + reconciles + stamps the receipt last; unbound or merely
  accepted stays `processing`/`provider_settlement_pending`.
- **External rail mode:** set `GMM_RAIL_WEBHOOK_URL` (+
  `GMM_RAIL_WEBHOOK_SECRET`, optional `GMM_RAIL_STATUS_URL` template with
  `{reference}`/`{transfer_id}`). The endpoint POSTs the complete
  recipient, HMAC-signed, with the idempotency key and execution command
  id; a bound delivered/settled reply, or later bound status/webhook/
  evidence confirmation, completes the record (`delivered`, reconciled,
  receipt stamped last). The moment a funded rail exists, this endpoint
  uses it with no app change.

When `GMM_API_BASE_URL` + owner credentials are set, each delivery is
also created and executed in the Superwoman API/ledger in the same
request (deliveries → payouts/deliver), with the complete recipient
passed whole.

## Routes
- `GET /healthz`, `GET /` — public health
- `GET /v1/identity/probe` — authenticated identity proof
- `GET /v1/readiness` — authenticated readiness
- `POST /v1/settlements` — create + deliver + settle (aliases:
  `/settlements`, `/v1/transfers`, `/v1/payouts`, `/v1/send`,
  `/api/v1/settlements`)
- `GET /v1/settlements/{id}` — status (id, idempotency key, or execution
  command id); polls the provider for a submitted, non-terminal send
- `GET /v1/verify/{id}` — poll provider settlement, then status
- `POST /v1/settlements/{id}/resume` — resume a processing intent
- `POST /v1/settlements/{id}/evidence` — signed bound-settlement evidence
  (completes + reconciles + stamps receipt last; never awaited)

## Tests
`node --test test/endpoint.test.js` (`npm test`) — 69/69 passing.

## Recovered production configuration (verified 2026-12-17)
- Station: `https://gmm-station.onrender.com` (`/healthz` → 200 `{"ok":true}`;
  unauthenticated `/v1/readiness` → 401).
- Superwoman API: `https://superwoman-gmm-api.onrender.com` — this is the
  default `GMM_API_BASE_URL` in code; the env var may override it.
  Unauthenticated probes: `/` and `/healthz` → 404 `ROUTE_NOT_FOUND`;
  `/api/source/v1/superwoman/deliveries`,
  `/api/source/v1/superwoman/payouts/deliver`, and
  `/api/source/v1/superwoman/settlement-gateway/transfers` → 401
  `OWNER_AUTHENTICATION_REQUIRED`, proving the routes exist behind owner auth.
- `https://superwoman-gmm.onrender.com` → 404 `x-render-routing: no-server`.
  That host does not exist as a service and is never configured.
- Owner credentials (`GMM_OWNER_ID` / `GMM_OWNER_PASSWORD`) remain
  server-side env only, never in the APK. The $1,500 live acceptance gate
  stays BLOCK_TEST until external bank/rail authorization, a funded
  provider bound settlement is verified; no simulated success. Receipt
  evidence is not part of that gate — the receipt is stamped last after
  bound settlement + ledger reconciliation.

## Sponsor-funded virtual credit card readiness

`GET /v1/credit-card/readiness` (authenticated) and
`POST /v1/credit-card/activation-check` (authenticated, evaluation only;
409 until active) report the $150,000.00 Sponsorship Integration allocation / credit limit
and ten activation gates: issuer program approval, sponsor credit
approval, verified funding facility, verified issuer API contract +
credential reference, real issuer card issued, issuer activation
confirmation, Google Wallet provisioning, verified external-bank linking,
verified merchant authorization/settlement, and available-credit ledger
synchronization. Registry values come only from server-side env set after
real evidence exists (`GMM_CARD_ISSUER_NAME`, `GMM_CARD_ISSUER_PROGRAM_ID`,
`GMM_CARD_NETWORK`, `GMM_CARD_ISSUER_PROGRAM_APPROVED`,
`GMM_SPONSOR_CREDIT_APPROVED`, `GMM_SPONSOR_CREDIT_APPROVED_LIMIT_MINOR`,
`GMM_SPONSOR_FUNDING_VERIFIED`, `GMM_SPONSOR_FUNDING_FACILITY_REF`,
`GMM_CARD_ISSUER_API_BASE_URL`, `GMM_CARD_ISSUER_CREDENTIAL_REF`,
`GMM_CARD_ISSUER_CONTRACT_VERIFIED`, `GMM_CARD_ISSUER_CARD_ID`,
`GMM_CARD_LAST4`, `GMM_CARD_EXPIRY`, `GMM_CARDHOLDER_NAME`,
`GMM_CARD_ISSUER_ACTIVATION_CONFIRMED`, `GMM_GOOGLE_WALLET_PROVISIONED`,
`GMM_GOOGLE_WALLET_TOKEN_REF`, `GMM_EXTERNAL_BANK_LINKED`,
`GMM_EXTERNAL_BANK_VERIFIED`, `GMM_EXTERNAL_BANK_LINK_REF`,
`GMM_CARD_AUTH_SETTLEMENT_VERIFIED`,
`GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF`, `GMM_CARD_AVAILABLE_CREDIT_MINOR`,
`GMM_CARD_LEDGER_SYNC_VERIFIED`). Secret values are never returned; full
PAN/security code are never read or stored. With no such evidence the
status is NOT_ACTIVE and every gate is listed unmet.

## Upgrade architectures (station side)
Four upgrade architectures join the existing 17 (21 total, registry at
authenticated `GET /v1/architectures`, detail + component status in
`GET /v1/readiness` as `architectures_detail` / `component_status`;
`architectures: 17` is kept for compatibility):
`FULL_SERVICE_BANKING_OPERATING_PLATFORM`, `OUTBOUND_MONEY_MOVEMENT_ENGINE`,
`OUTBOUND_TRANSFER_RELIABILITY`, `REAL_WORLD_MONEY_INFRASTRUCTURE`.
Status is derived from real configuration — machinery that runs on the
station is active; issuer/sponsor/custody/funded-rail dependencies are
named as external gates, never reported active on code alone. The ledger
records money; it does not create money (`ledger_creates_money: false`).

Banking families (authenticated; bare, `/v1`, `/api/v1`, and
`/api/v1/banking` prefixes): customers (+verify), accounts (seeded
checking + 15 stations, balance `null`/`app_ledger` — the station does not
invent app balances; created accounts carry their recorded balance),
cards (+activate: debit record activates, credit is 409 until every
credit gate is met; +transactions), transfers (POST delegates to the
settlement create machinery), deposits (recorded
`pending_verification`, never fake-available), recipients (+verify:
`format_valid` vs `provider_verified`), sponsors, funding, credit
facilities, settlements list, reconciliation (+`POST /reconciliation/run`),
compliance, admin, health. Collections persist in the state file masked
only; PAN/CVV/password/secret fields are stripped and never stored.

Outbound engine (`/api/v1/outbound`, authenticated except health and the
HMAC provider webhook): transfers, debit-card-payouts, bank-payouts,
wires, merchant-payouts (all delegate to the same idempotent create with
rail/destination-kind defaults and kind-mismatch 422), list/get,
`POST transfers/{id}/cancel` (only processing + not yet submitted
outside, else 409), recipients + verify, limits/fees from
`GMM_OUTBOUND_LIMIT_MINOR` / `GMM_OUTBOUND_FEE_BPS` /
`GMM_OUTBOUND_FEE_FLAT_MINOR` (unconfigured limits say so; `fee_minor`
is computed and disclosed on every record, 0 when unconfigured),
`POST webhooks/provider` (HMAC `GMM_RAIL_WEBHOOK_SECRET` or
`GMM_EVIDENCE_SECRET`; delivered requires reference + amount match +
prior outgoing submission).

Reliability: transient network/429/5xx failures retry up to
`GMM_DELIVERY_MAX_ATTEMPTS` (default 3) with the same idempotency key and
small backoff; a configured alternate rail
(`GMM_RAIL_WEBHOOK_URL_2` / `GMM_RAIL_WEBHOOK_SECRET_2`) takes over after
primary transient failure; fastest configured rail is selected and
reported (`rail_selected`, `provider`); stale processing records carry
`stale` / `resumable` / `next_action` (threshold
`GMM_STALE_PROCESSING_MS`); reconciliation verifies processing/settled
records. Records also carry `fee_minor` and `money_state`
(authorized/reserved/submitted/settled/reconciled/returned/reversed).

Real-world money: `GET /api/v1/money/sources|custody|availability|states`
(authenticated) report sponsor/bank/issuer/processor/funding refs from
server env with verified flags only when evidence env is set. General
per-IP rate limiting (`GMM_RATE_LIMIT_PER_MIN`, default 600) and
structured `{error, code}` errors apply station-wide.

External dependencies still required for real money movement: a funded
rail webhook or Superwoman API owner credentials, issuer/sponsor-bank
evidence for the credit card, custody verification refs, and provider
verifiers (KYC/recipient/deposit) — all env-gated, none faked.

## Wallet compatibility and card linking evidence

`GET /v1/wallet/readiness` (authenticated; also included as `wallet` in
`GET /v1/readiness`) reports virtual-debit and sponsor-credit issuer
evidence from server-side environment configuration only: issuer/program/
network names, non-secret card and verification references, credential
verification, activation confirmation, tokenization status, Google Wallet
provisioning, and masked display fields. A card is provisioned/instant-use
ready only with verified credentials, confirmed activation, and issuer
tokenization evidence; sponsor credit additionally requires every
$150,000 activation gate. Full PAN, security code, and wallet tokens are
never read, stored, returned, or logged, and no credentials are generated.

## Architecture-supplied routing/account identity

Authenticated `POST /v1/account-identity/register` registers the permanent
identity issued by GMM-owned Increase capability, Sponsorship Integration,
and GMM internal accounts/numbering. Only masked account last4, GMM routing
code, issuers, and verification reference are stored. Authenticated
`GET /v1/account-identity/readiness` and `/v1/readiness` report the registry.
External ABA routing requires `GMM_EXTERNAL_ABA_ROUTING_NUMBER` plus
`GMM_EXTERNAL_ABA_VERIFIED=true` and a valid ABA checksum. External Increase
confirmation requires `GMM_INCREASE_ACCOUNT_REF` plus
`GMM_INCREASE_EXTERNAL_VERIFIED=true`. Internal issuance never fakes either.

## Audit hardening (2026-12-18, inside 1040)

- Delivered/settled is stamped only with bound provider evidence: an outside
  provider reference (never a station `SW-` reference), exact amount, USD,
  destination last four, and destination kind matching the reserved recipient.
  Unbound delivered/settled stays processing/reconciliation-required with no
  receipt stamp. The station never generates its own settled reference.
  Bound settled/delivered evidence reconciles the ledger and stamps the
  receipt last; no receipt evidence is awaited.
- Unknown outgoing outcomes never fail over, retry, or resubmit: failover to an
  alternate rail happens only on definite non-acceptance (connection refused /
  DNS failure / explicit provider 4xx other than 408/409/425/429). Timeouts,
  5xx, and ambiguous answers reconcile with the provider; resending could
  double-pay.
- Provider webhook and evidence calls require a unique `event_id` and a fresh
  `timestamp` (within 5 minutes). Replays return 409 `EVENT_REPLAY`; terminal
  states cannot regress.
- Recipient validation enforces card Luhn (13-19 digits), expiry, ABA checksum,
  kind consistency, and complete address/phone/email. Collection records are
  stored through an allowlist; `*_last4` values are exact-four or null, and a
  client-supplied account balance is never recorded as station truth.
- Outgoing URLs must be public HTTPS: private/reserved IP ranges (including
  metadata and CGNAT), localhost/intranet names, URL credentials, and
  non-443 ports are rejected, and DNS answers are checked for private
  addresses. Residual risk: plain `fetch` cannot pin the resolved address, so
  DNS-rebinding TOCTOU remains possible; redirects are manual.
- Rate limiting trusts `X-Forwarded-For` only with `GMM_TRUST_PROXY=true`;
  429 responses carry `Retry-After: 60`. Responses carry HSTS; server
  request/header/keep-alive timeouts are set.
- Architecture/readiness statuses are truthful: implemented machinery or
  configured-self-attested pending external verification, with
  `evidence_basis` and `externally_verified: false`. Env flags alone never
  make credit, Wallet, ABA/Increase, custody, or funding "verified" — evidence
  references (and verified-at timestamps where applicable) are required, and
  even then the basis is self-attested pending external verification.
- The collect cycle (collect 90 minutes, rest 90, repeat) is app-side; the
  station reports balances only and configures no per-cycle earning rate.
  Fees/limits are explicitly unconfigured unless the operator sets them;
  operator fees are not a provider schedule.
- A registered account identity cannot be overwritten by a different one;
  rotation requires operator verification.
- The prefilled station identity shipped in the app build is exposed to anyone
  with the build/source and should be rotated by the owner/operator; it is
  kept only at the owner's direction.

## Outgoing-money audit (2026-12-18, station only)
Preflight endpoint (`POST /v1/settlements/preflight`), cancel-while-submitting
guard, webhook/verify before-submission guards, terminal monotonicity,
resume without re-exposing full credentials, API transfer reuse, duplicate
warning, and error redaction. Full list, tests (38/38 after audit3), and external blockers:
`OUTGOING_AUDIT_2026-12-18.md`.

## Outgoing-money audit3 (2026-12-18, station only)
Verify polling now upgrades bound `settled` and bound returned/reversed/
failed (previously only delivered-like, so async settlement/returns polled
forever); provider 2xx terminal failure at rail/API submit is terminal when
bound by reference/amount instead of processing forever; rail/alternate
secret equal to the station identity is refused on the create path (not
only preflight/webhook) and in readiness/outgoing-configured; sponsorship
authorization is not reset on resume; accepted-without-reference reconciles;
API create/deliver ambiguous HTTP (408/409/425/429/5xx) is outcome-unknown,
never blind re-create; API routing-code resolve failure is definite
non-acceptance; resume of an API-created send needs no full card again;
idempotency fingerprint is normalized (formatting-only retries resume,
legacy fingerprints still match); preflight validates idempotency-key format
and callback URL; settled cannot regress to failed/cancelled; late verify
upgrades fire the status callback. Tests 38/38. No fake funded rail:
delivered/settled still require bound provider evidence.

## Steel + Growth Mastery Minds endpoints (2026-12-18)
Architecture count default 31: original 17 + 13 steel +
GMM_IMPLEMENTATION_ARCHITECTURE (Growth Mastery Minds). December 17 packs
are upgrade components mapped under originals. Authenticated endpoints:
`/v1/steel/architectures`, `integrity`, `enforcer`, `dependencies`,
`self-healing`, `synchronization`, `transactions`, `delivery-assurance`,
`integration-report`, `performance`, `version-rollback`, `testing`,
`security`, `completion-fit`, `feedback-loops`,
`institutional-implementation`, and
`institutional-implementation/completion`. Internal-active is separated
from provider-pending; no secret/evidence-ref/CVV values are returned.
Feedback loops are exercised with separated test data and measured
durations; no performance target is claimed.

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
adds `execution_command_layer` (verified internal, prevents nothing;
per-send evidence decides completion). Orchestrator ten-step sequence,
seven-step chain, seven completion states, required-evidence proof
(execution command id, provider identity/reference/status, settlement
evidence, ledger reconciliation — no receipt evidence),
zero-duplicate/conflicting-reuse, persistent recovery/uncertain-outcome
query, repair/compensation, and parallel/priority account-lock machinery
are exercised in tests. Her own connections are the connected
source/provider path; no invented evidence gates. Submission/acceptance
alone is not execution or delivery; bound settlement + reconciliation
complete, receipt stamped last; nothing is simulated.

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
  prevents nothing). Her own connections are the connected source/provider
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
`builder_implementation_transparency` (verified internal, prevents
nothing, never blocks outgoing money). Counted as architecture: false;
total stays 31. Exact completion for the current build: 51.19% over a
denominator of 12 requirements (100 * sum(state_index / 7) / 12); 0 of 12
production verified; false completion is blocked. Full manifest and
traceability: `CHANGE_MANIFEST_2026-12-18.md`. Station tests 69/69.

## Receipt-waiting correction (2026-12-18, station)
Waiting for receipt is out; the receipt itself stays as the final record
stamped last. Encoded order: validate → authorize → dispatch (execution
command id app-supplied or generated at authorize/dispatch, persisted and
returned, sent to the API/rail) → capture provider response/reference →
verify bound provider settlement (reference + exact amount + USD +
destination kind/last4) → reconcile ledger → receipt stamped last.
API/rail acceptance alone is not delivered. No receipt requirement,
blocker (`RECEIPT_NOT_CONFIRMED` / `RECIPIENT_RECEIPT_NOT_CONFIRMED`
removed), required-evidence entry, or completion stage remains in the
external/outbound/execution/function registries; architecture IDs
(`GMM_RECIPIENT_RECEIPT_VERIFICATION`,
`GMM_RECIPIENT_RECEIPT_CONFIRMATION`, `confirm_receipt`) are kept
compatible. Status/verify poll the provider for submitted non-terminal
sends. Station tests: 69/69 (`npm test`).


## Credit gates + whole-machine activation (2026-12-19)
- Credit funding_verified = fundingRailVerification verified from her own connections.
- Sponsor approval internal through Sponsorship Integration at Corvette direction, exactly $150,000.00; sequence sponsor + funding before issuer.
- ACTIVE/credited after sponsor + funding + issuer program + contract + issued + activated + available-credit sync. Google Wallet = tap gate only, external bank = link gate only, merchant authorization/settlement = post-first-spend (both cards, no first-spend deadlock).
- No fake issuer/CVV/credit: with her connections status remains NOT_ACTIVE, sponsor gates met 2/10, next gate issuer_program_approved.
- Whole-machine sweep: all 31 architectures + 30 layer components implemented, configured from her connections, connected/wired into credit/wallet/outgoing/ledger/stations/recovery paths, activated internally, feedback loops exercised. Station GET /v1/architectures/activation; app ArchitectureActivation in System. Exact blockers only genuine external evidence.

Real Credit Card Issuance & Credential Provisioning: authenticated
GET /v1/credit-card/issuance, POST /v1/credit-card/issue,
/activate, /credential-session. Issuer supplies PAN/expiry/CVV/activation/
facility via configured issuer API (GMM_CARD_ISSUER_ID,
GMM_CARD_ISSUER_PROGRAM_ID, GMM_CARD_ISSUER_PROGRAM_APPROVED,
GMM_CARD_ISSUER_CUSTOMER_ID, GMM_CARD_ISSUER_API_BASE_URL,
GMM_CARD_ISSUER_API_CREDENTIAL server-side only). GMM manufactures no
credentials; PAN/CVV stripped, never stored/logged/returned plain; reveal
only through issuer secure credential session. Exact blocker when absent:
ISSUER_PROGRAM_REQUIRED, then CARD_PROGRAM_NOT_APPROVED, then
ISSUER_CUSTOMER_REQUIRED, then ISSUER_API_NOT_CONFIGURED.

- Real card issuance extended to virtual debit (v1040phoenixcards): same RealCardIssuer verify/issue/activate/retrieve/secure credential session; issuer supplies PAN/expiry/CVV/activation/Checking link; GMM manufactures nothing; CVV secure-session only, never stored/logged/plain; exact blocker ISSUER_PROGRAM_REQUIRED when debit issuer program absent; credit issuance preserved.

## Direct GMM straight-shot outgoing path (2026-12-21 correction)

GMM keeps its **31 architectures** and no-payment-processor architecture.
No third-party payment processor code, SDK, or keys are added. There is
no outside-app submit and no recording step: money goes straight from
GMM to whatever destination Lilith chooses — bank, Venmo, card,
Western Union, MoneyGram, Cash App, OnePay (station `RECIPIENT_KINDS`),
or a GMM account (`GmmInternalTransferService`, journal-posted).

Flow: phone app -> `gmm-station` -> Superwoman API authorizes ->
delivery-door check per destination -> ledger reserve -> direct
dispatch -> bound delivery evidence -> ledger reconciles -> receipt
stamped last. `endpoint_status` is `direct_gmm_to_<destination>`,
then `direct_pending_evidence`, and `delivered` only with bound
evidence. Readiness reports `outgoing_mode:
"direct_gmm_straight_shot"`, per-destination `direct_ready`/`missing`,
`external_provider_in_code: false`, `architectures_total: 31`.

Code evidence: no external destination delivery door is configured in
production wiring (`InstitutionRailAdapter` gateway not provisioned in
`render-host-adapters.js`, `card-network-door.js` closed pending
sponsor bank + BIN approval, `omnibus-outside-door.js` is inbound
only). Sends therefore fail closed **before any debit/reserve** with
the exact missing capability (e.g. `venmo_delivery_door_not_configured`).
The removed queue/submit/confirm/fail endpoints answer `410`.
A legacy in-flight record keeps its stored state untouched and displays
as `in_progress_in_gmm_not_delivered`; it is never auto-submitted.
Cancel remains only as Lilith's explicit owner-decision path.
An internal `SW-` reference is never delivery proof.

## Cards and Google Pay capability (2026-12-21, draft branch review)

Lilith's phone app already carries a Wallet Cards & Google Pay surface:
virtual debit linked to Checking, sponsor credit `NOT_ACTIVE` behind its
activation gates, `RealCardIssuer`, `CardUsability`,
`WalletCompatibility`, and tap-to-pay `Certification`. That capability is
now explicit in the Superwoman account-capability registry as
`cards_and_google_pay` (15 capabilities; the architecture count stays
**31**, none added, no third party in code), carried by existing
architectures 02, 03, 04, 05, 06, 07, 09, 12, 16, 17, 20, 23, 30 and 31
across the phone app, `gmm-station`, the Superwoman API and the ledger DB,
all under Superwoman.

Honest gates: a card is provisioned only after issuer verification plus
Google Pay tokenization evidence; tap-to-pay stays disabled until
certification. `external_recognition` is
`pending_issuer_program_google_tokenization_tap_to_pay_certification`,
`payouts_enabled: false`, `banking_rail_authorized: false`. No PAN or CVV
is generated, recorded, or stored in GMM code; credentials are
secure-session only. Code modeling does not fabricate issuer-program
approval, Google tokenization, or tap-to-pay certification.
