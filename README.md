# Superwoman Strong Delivery Endpoint — 2026-12-17

Prepared locally. **Not deployed.** Nothing live was changed.

## What this is
A dependency-free Node endpoint (`endpoint/superwoman-delivery-endpoint.js`)
that does the whole delivery in one request, in this order:

authenticate → accept complete recipient whole → idempotent intent →
Sponsorship Integration authorization → deliver → settle instantly →
verify AFTER delivery → receipt stamped last.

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
6. **Instant settlement record.** The POST response is the settlement:
   `SW-` reference (deterministic from the idempotency key), `settled_at`,
   sponsorship block, evidence object. No polling needed to learn the
   outcome.
7. **Deliver first, verify after.** `GET /v1/verify/{id}` and the capped
   post-delivery check verify after settlement; verification never gates
   delivery. External evidence (`POST /v1/settlements/{id}/evidence`,
   HMAC or bearer) stamps `delivered` last.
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

- **Sponsorship Integration (outgoing path required; no silent internal settle; matches live behavior):** Superwoman's
  Sponsorship Integration settles instantly in her system and issues the
  SW- reference. Status is `settled`, `external_receipt_verified: false`,
  `verification: "recipient_verifies"`. This is instant and truthful; it
  is not proof Venmo received anything. The recipient checking their
  card/account remains the proof, exactly as Corvette directed.
- **External rail mode:** set `GMM_RAIL_WEBHOOK_URL` (+
  `GMM_RAIL_WEBHOOK_SECRET`, optional `GMM_RAIL_STATUS_URL` template with
  `{reference}`/`{transfer_id}`). The endpoint POSTs the complete
  recipient, HMAC-signed, with the idempotency key; a delivered-type
  reply or later status/evidence confirmation upgrades the record to
  `delivered` with `external_receipt_verified: true`. The moment a funded
  rail exists, this endpoint uses it with no app change.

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
- `GET /v1/settlements/{id}` — status (id or idempotency key)
- `GET /v1/verify/{id}` — verify after delivery, then status
- `POST /v1/settlements/{id}/resume` — resume a processing intent
- `POST /v1/settlements/{id}/evidence` — external receipt stamp

## Tests
`node --test test/endpoint.test.js` — 7 tests, all passing at packaging:
identity probe, unauthenticated creates nothing, instant sponsorship
settlement with honest fields, idempotent resume + conflict, incomplete
recipient refused pre-record, verify-after + evidence stamp, no full card
number on disk.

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
  provider, and recipient-side receipt are verified; no simulated success.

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
