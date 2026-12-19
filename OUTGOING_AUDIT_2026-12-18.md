# Outgoing-money audit fixes — station only (2026-12-18)

Worked in `/tmp/sw_station_fix` from
`Superwoman_station_deploy_2026-12-17.zip`
(SHA-256 `4887a5ea46fc810e6ceb2698f386c98dd2528c04080208c9fb1a9a280c2ab59a`).
Zip not overwritten. No fake delivery: `delivered`/`settled` still require
bound provider evidence (outside provider reference — never `SW-` — exact
`amount_minor`, USD, destination last4, destination kind, and now also the
already-known provider reference when one exists).

## Gaps found and fixed in `server.js`

1. **Preflight (new):** `POST /v1/settlements/preflight` (aliases
   `/v1/preflight`, `/v1/transfers/preflight`, `/api/v1/outbound/preflight`).
   Identity proven by bearer first; validates amount/currency/limit,
   complete recipient, outgoing mode (rail public-HTTPS + secret distinct
   from station identity, or API base + source routing/account),
   idempotency-key conflict, and possible-duplicate warning. Creates no
   record, reserves nothing, submits nothing. `verify_api_identity:true`
   additionally proves Superwoman API owner login before any intent.
2. **Cancel double-pay race:** cancel now refused while submitting,
   outcome-unknown, API-created/create-unknown, or in-flight — previously
   only `stage_rail_submitted`/`stage_api_delivered` were checked, so a
   send could be "cancelled, no money sent" while actually submitting.
3. **Webhook before submission:** `settled`/`returned`/`reversed`/`failed`/
   `cancelled`/`accepted` provider events for a never-submitted send now
   409 `WEBHOOK_BEFORE_OUTGOING_SUBMISSION` (previously only delivered-like
   was guarded; a signed webhook could settle or terminally kill a send
   that never went out). Terminal events require a provider reference.
   Webhook secret must differ from the station identity. Amount required
   only for money-moving statuses. Epoch-seconds timestamps accepted.
   Unknown signed statuses ack `200 {ignored:true}` with no state change.
4. **Verify-after-delivery guard:** verify never stamps a never-submitted,
   cancelled, failed, or returned send (previously a configured status URL
   could stamp any record, and terminal records could resurrect to
   delivered). Bound evidence must match the known provider reference.
5. **Terminal-state monotonicity:** `stampDelivered`, submit finalization,
   and the execute error path can no longer overwrite
   returned/reversed/failed/cancelled; a concurrent webhook terminal state
   survives an in-flight execution error. `delivered -> returned/reversed`
   is now allowed (real returns after credit); other regressions refused.
6. **Resume without re-exposing credentials:** whole recipient (full
   card/account) demanded again only when resume may actually submit.
   Already-submitted/outcome-unknown resumes need no card. Amount mismatch
   checked always; invalid JSON is 400, not silently `{}`.
7. **Superwoman API path:** existing `superwoman_transfer_id` is reused
   instead of re-creating the delivery on every resume; already-delivered
   stage goes to verify instead of re-delivering or evaluating bound
   evidence against an empty body. Login/config/connection-refused
   failures are definite non-acceptance (safe resume), not outcome-unknown
   (previously a login failure permanently stranded the intent as
   reconcile-only). Payload now also carries `transfer_id`, `recipient`
   alias, `source_gmm_routing_code`, `fee_minor`.
8. **Rail path:** DNS/SSRF pre-check failure is definite non-acceptance
   (retry/failover safe; nothing was sent). Payload now carries
   `transfer_id`, `source_gmm_routing_code`, and `destination` alias
   alongside whole `recipient`. Sponsorship block flips to authorized on
   outgoing acceptance, not only after settlement evidence.
9. **Recipient completeness:** Venmo kind requires a handle or
   routing+account — email/phone alone previously passed (dead branch) and
   could never be paid or evidence-bound.
10. **Idempotency/duplicate:** key must be 8–200 non-whitespace chars.
    Same amount+recipient under a *different* key within
    `GMM_DUPLICATE_WINDOW_MS` (default 10 min) sets `duplicate_warning_of`
    on the record and warns in preflight; it still executes (a legit
    repeat must not be blocked, a double-tap must be visible).
    `rail_selected` now reports the actual execution path, not the
    fastest-on-paper rail.
11. **Masked storage / errors:** provider/API error strings and webhook
    reasons are redacted (long digit runs) before storage/return;
    provider references validated (length/charset, never a bare PAN);
    data file written `0600`; masked last4 (`****6403`) and lowercase
    currency / `venmo` kind for a Venmo card accepted in bound evidence;
    fee math via BigInt; non-object JSON bodies are 400 (was 500);
    oversized bodies 413; `sendJson` safe on destroyed sockets.
12. **Receipt callback:** status callback now also fires when
    verify-after-delivery upgrades a record (create-existing, status,
    resume), not only at execute time.

## Tests

`node --test test/endpoint.test.js` — **34/34 pass** (was 26). One existing
test changed: provider `returned` before submission now expects 409 (the
old expectation encoded the gap). New `audit2:` tests cover preflight
(no record created), Venmo handle requirement, null-body/key validation,
cancel-while-unknown, resume-submitted without card, bound-evidence
normalization/known-ref, redaction, monotonicity, verify guards, webhook
settled→delivered→returned lifecycle, duplicate warning, and concurrent
same-key creates joining one intent.

## External blockers (unchanged, not code-fixable here)

- No funded external rail credentials/contract (`GMM_RAIL_WEBHOOK_URL` +
  secret, status URL) and/or Superwoman API owner credentials + source
  account with real funds: without one, sends correctly stay
  `processing`/resumable and nothing settles. The station has no balance
  of its own (`app_ledger`); funds debit-checking is the rail/API's job.
- Provider contract must return bound evidence fields
  (`provider_reference`, `amount_minor`, `currency`, `destination_last4`,
  `destination_kind`) and honor the `Idempotency-Key` header; fee
  netting (who pays `fee_minor`) is a provider-contract decision.
- Outcome-unknown submissions reconcile with the provider; they are never
  auto-resent (double-pay protection), so a provider status/reconciliation
  channel is required to clear them.
- DNS-rebinding TOCTOU on outbound URLs remains (plain `fetch` cannot pin
  resolved addresses); redirects are manual and private ranges rejected.
- Rotate the prefilled station identity externally (exposed in the app
  build); evidence/rail secrets must differ from it (now enforced).

## Audit3 follow-up (same day, station only)
Traced preflight/settlements/rail/API/sponsor/settlement/verify/receipt/
webhook/idempotency again from the repackaged zip. Fixed: verify polling
settled + bound terminal states; provider 2xx terminal failure at submit;
rail secret == station identity refused on create/readiness/outgoing-configured
(alternate too); sponsorship authorization preserved on resume;
accepted-without-reference -> reconciliation_required; API ambiguous HTTP
create/deliver -> outcome-unknown (no blind re-create); resolve-routing
failure -> definite non-acceptance; API-created resume needs no full card;
normalized idempotency fingerprint with legacy acceptance; preflight key/
callback validation + fee>=amount warning; settled -/-> failed/cancelled;
late-verify callback; outer retry no longer multiplies rail definite
non-acceptance attempts. Tests: 38/38 (`node --test test/endpoint.test.js`).
External blockers unchanged: funded rail/API credentials + source funds,
provider bound-evidence + idempotency contract, status/reconciliation
channel for outcome-unknown, DNS-rebinding TOCTOU, rotate prefilled identity.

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
