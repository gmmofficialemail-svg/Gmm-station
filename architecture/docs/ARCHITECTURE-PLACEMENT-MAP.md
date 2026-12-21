# GMM Architecture Placement Map — 2026-12-21

Lilith's 31 architectures, each created for its capability, spread around the
machine where each is needed, all under **Superwoman** (master control, the API
inside GMM). GMM is her institution internally; cash sits inside GMM as an
account. This map states where each architecture must sit, where it actually
sits in code today, whether it is wired into the outgoing/inbound path, the
gap, and the fix. It does not fabricate external institution recognition,
charter, ABA routing, sponsor bank, or a funded external account.
`banking_rail_authorized` stays **false** until external authority evidence
exists. No third party in code; no-payment-processor architecture preserved;
Sponsorship Integration is the internal sponsor.

Count: owner 01–13 + video 14–17 + steel 18–30 + Growth Mastery Minds (GMM)
31 = **31**. The six supplemental slots (internal routing code, internal
rail/settlement account, status registry, link/statement feed, webhook secret,
endpoint callback) are components under the counted architectures, not counted
architectures themselves.

Places: **P** phone app · **S** gmm-station · **A** Superwoman API ·
**L** ledger DB (Postgres).

## Headline findings before this branch

1. Two incompatible registries: station counted 31, Superwoman API manifest
   counted 23, while readiness hardcoded 31. Steel/GMM lived only in station
   `server.js`; Superwoman master control did not carry them.
2. Manual outgoing is the one genuinely acting external path: phone → station
   → Superwoman authorizes/reserves in ledger → `prepared_for_external_submit`
   → Lilith submits outside → bound proof → ledger settles → receipt last.
3. Inbound routes/master/service exist, but production supplies no bound-proof
   verifier or funded clearing account, so inbound is not wired and readiness
   did not say so.
4. Steel architectures are mostly report-only GET handlers in station; acting
   fragments (auth, continuity, delivery assurance, recovery) live elsewhere.
5. Phone app source is not in Gmm-station; it lives in zips in
   Superwoman-GMM-v1028, with queue/proof screens in draft PR #1 overlay
   (tests not run locally, no Android SDK here).

## Placement table

| # | Architecture — capability | Needed | Actual today | Wired out/in | Gap | Fix |
|---|---|---|---|---|---|---|
| 01 | GMM-owned Increase capability — accounts, ledger, payments, controls, reconciliation, recovery internally | S+A+L+P | `architecture/src/increase-capabilities.js` facade composed in production factory; station account-identity/wallet reports | Partial / No | Main transfer bypasses facade; rail/check/lockbox/entity modules instantiated but unreachable; empty config fail-closed | Route capability modules through master control in a follow-up; keep fail-closed |
| 02 | No payment processor — GMM-owned intent/transfer orchestration, no processor fallback | A+S | `payment-engine.js` validator runs in `transfers.js`; manual mode in station + render adapters | Partial / No | `GmmPaymentEngine` never instantiated; conditional PayPal adapter/routes exist in code (unconfigured) contrary to rule | Owner decision: remove/hard-disable PayPal path; instantiate payment engine under master control |
| 03 | No static keys — GMM-owned identity/session, no static keys in client/source | A+S+L+P | `superwoman-auth.js` scrypt + hashed sessions in DB; station workload-identity gate | Partial / No | Station uses static workload bearer + owner password env; prefilled identity was in app build | Rotate identity/secrets (owner enters values); move station to session/workload identity |
| 04 | Sponsorship Integration — internal sponsor, approval, permissions, trust | A+L+S | `sponsorship.js` + `authorization.js`; sponsor provisioned as GMM itself; station sponsorship block | Yes / No | Approval verifier matches owner JSON; no inbound sponsorship | Keep internal sponsor; bind evidence repository; inbound sponsorship with bound proof |
| 05 | Entity and account ownership — owner/entity/account/mandate checks | A+L | `ownership.js` in authorization; `entities.js` instantiated | Partial / No | Entity onboarding has no master method/route | Add master/route pass-through, fail-closed |
| 06 | GMM internal accounts and numbering — account numbers, internal routing codes | A+L+S+P | `gmm-account-infrastructure.js`, account routes, resolve-routing-code; station seeded checking+15 in data file | Partial / Partial | Two account systems (station file vs API DB) unreconciled; internal routing is not ABA (correctly labeled) | Reconcile station accounts into API ledger; keep internal labeling |
| 07 | Immutable double-entry ledger — balanced journal, holds, reservations | A+L | `ledger.js` + `postgres-ledger-store.js` reserve/settle/release/reverse | Yes / Partial | Station records are not double-entry; closed-loop ledger unused | Station becomes view/queue only; API ledger authoritative |
| 08 | Payment intents and idempotency — durable request identity, duplicate suppression | S+A+L+P | Station create records; `transfers.js` DB idempotency; phone idempotency keys | Yes / Partial | Two idempotency domains; inbound intent service null in production | Single idempotency domain under Superwoman; wire inbound when funded/verifier exists |
| 09 | Atomic authorization, reservations and holds — mandate/limits/consent, reserve before dispatch | A+L+S | `authorization.js` + ledger reserve in transfer move; station preflight | Yes / No | Render limits/consent are balance/mandate checks only | Bind production policy/consent evidence |
| 10 | GMM-controlled outbound execution and rail gateway — connect authorized instructions to approved outside path | S+A+P | Station submit; manual adapter returns prepared; rail-transfers instantiated, no route | Partial / No | No external execution in code by design; generic rail adapter unused | Manual submit is the honest gateway until funded external door/authority exists |
| 11 | Settlement, webhooks and lifecycle — state machine, signed intake, verified evidence | A+L+S | Transfer state machine incl. manual states; webhook inbox + institution route; station webhook/evidence handlers | Partial / No | Manual status feed throws; recovery institution-only, env-gated | Bound outside proof is settlement evidence for manual path; keep no self-certification |
| 12 | Reconciliation and balance verification — compare outside evidence to ledger | A+L+S | `reconciliation.js` instantiated; station reconciliation summary | Partial / No | Statement fetch throws, master reconcile had no route | **This branch:** owner-auth `POST /v1/superwoman/reconciliation/run`, fail-closed `STATEMENT_FEED_NOT_CONFIGURED` |
| 13 | Money-delivery endpoint and API security — Superwoman facade into lifecycle | S+A+P | Station settlements/external-*; API deliveries/payouts/external-* + auth; phone queue/proof overlay draft | Yes / Partial | Phone screens not installed; station auth ≠ owner session | Build/install phone screens with owner approval; unify auth |
| 14 | Ledger and webhook evidence pipeline — evidence-gated crediting/settlement | A+L+S | Webhook inbox → recovery → reconcile-from-provider; station bound evidence + receipt-last | Partial / No | API webhook never credits inbound or settles manual; pipeline split | Manual bound proof pipeline in transfers; inbound evidence pipeline when verifier funded |
| 15 | Fifteen station-to-ledger mapping preservation — original 15 stations mapped to ledger | S+A+L+P | Station seeded checking+15; API station catalog list route | No / No | Import register unused; no sweep/posting into API ledger accounts | Map station accounts to API ledger accounts, preserve order/IDs |
| 16 | Superwoman API, owner auth and session security | A+L+S+P | `superwoman-auth.js` + routes; station login cache | Yes / Partial | Phone login/session against API not proven; station holds owner password | Phone session flow + rotation |
| 17 | Superwoman Android dashboard and UI integration | P+A+S | App source in zips; queue/proof/readiness overlay draft PR #1 | Partial / No | Not in Gmm-station repo; tests/APK not built locally | CI build, owner-approved install |
| 18 | Steel: Self-Healing & Recovery — health, stalled jobs, backoff, checkpoints | S+A+L+P | Station self-healing report; API recovery worker separate | Partial / No | Report restarts nothing; recovery had no master route | **This branch:** owner-auth `POST /v1/superwoman/recovery/run`, never dispatches payment |
| 19 | Steel: Dependency Intelligence — graph of 31, missing/duplicate/orphan/circular | S+A | Station dependency graph GET | No / No | Static definitions; conflicted with 23-manifest | **This branch:** API manifest now carries all 31 with placement |
| 20 | Steel: Security & Threat Defense — auth, authorization, redaction, rate limits | S+A+L+P | Station authorize/rate limits/SSRF guards; API auth/sessions | Partial / No | Audit chain on demand, not persisted; enforcer not in request path | Persist audit chain; gate high-risk changes |
| 21 | Steel: Data Synchronization — authoritative source, idempotent events, conflict quarantine | S+A+L | Station synchronization report; API webhook inbox DB | No / No | No sync job; station file vs Postgres divergence | Sync job with quarantine under Superwoman |
| 22 | Steel: Autonomous Testing & Verification — test gates, release block | S+A+P | Station testing report; root+architecture test suites | No / No | Runs no tests in production; phone CI blocked | CI gates for backend + phone; release block on critical defects |
| 23 | Steel: Transaction Continuity — full lifecycle, stable ids, durable transitions | S+A+L+P | Station continuity per record; API transfer history/state machine | Partial / No | Two state machines, manual mapping ad hoc | Single lifecycle owned by Superwoman, station mirrors |
| 24 | Steel: Version & Rollback — versioning, rollback points, backup verify | S+A+L+P | Station version-rollback report; DB migrations | No / No | No rollback action; free DB expires Dec 30 2026, backups locked | Backup/upgrade DB before expiry; rollback runbook |
| 25 | Steel: Integrity Guard — baseline, 15-station preservation, change block | S+P+A | Station integrity report | No / No | Blocked flag blocks nothing; phone baseline in zips | Enforce in CI/release process |
| 26 | Steel: Immunity & Integrity Enforcer — no builder self-approval, access separation | S+A | Station enforcer report | No / No | Never invoked on changes/sends | Owner-approval gate for merge/deploy/high-risk |
| 27 | Steel: Completion & Fit Engine — inventory, misplaced/duplicate detection, wiring | S+A | Station completion-fit report | No / No | Misplaced/duplicates hardcoded empty | This placement map + manifest placement fields |
| 28 | Steel: Performance Engine — measurement and optimization evidence | S+A+L+P | Station performance report, steel GET samples only | No / No | No phone/API/DB metrics | Instrument API/DB/phone, benchmark before/after |
| 29 | Steel: Delivery Assurance — recipient/authorization validation, bound proof, reconcile, receipt last | S+A+L+P | Station delivery per record; bound-proof acting in confirmExternal + receipt-last | Partial / No | Assurance derived, not independent gate | Keep bound proof gate; phone proof screens |
| 30 | Steel: Integrate, Connect, Wire & Activate — inventory, slot matching, wiring, verified activation | S+A+L+P | Station integration report; production factory composition | No / No | Report-only; external activation evidence pending | This branch wires registry/master/routes; external activation stays evidence-gated |
| 31 | Growth Mastery Minds (GMM) Implementation Architecture — governance, mapping, evidence gates, never simulate success | S+A+L+P | Station institutional report; de facto coordinator is Superwoman master control | Partial / No | Governance roof absent from API manifest/master | **This branch:** GMM 31 in API manifest + master placement; external recognition outside code |

## What this branch changes in code

- `architecture/src/architecture-manifest.js`: steel 13 + GMM 31 placed in the
  Superwoman API manifest with capability, spaces, module, wired status;
  `ALL_GMM_ARCHITECTURES` is now exactly 31; supplemental slots are components,
  not counted; `architecturePlacement()` reports all 31 under Superwoman.
- `architecture/src/superwoman-routes.js`: `GET /v1/superwoman/architectures`
  returns all 31 grouped (13+4+13+1) plus placement; readiness derives
  `architectures_total` from registry and surfaces `inbound_ready:false` with
  exact missing inputs; new owner-auth reconciliation/recovery run routes,
  fail-closed, recovery never dispatches a payment.
- `architecture/src/superwoman-master-control.js`: `inspect()` carries
  architecture placement for all 31 under Superwoman.
- `architecture/src/production-factory.js`: readiness reports inbound
  ready/missing from actual activation inputs.
- Tests updated/added for 31 coverage, architectures endpoint, readiness
  inbound fields, reconciliation/recovery routes.

## What remains outside code

- Funded external door in GMM's name (business bank / sponsor-bank /
  PayPal Business if owner reverses no-third-party rule) so outside
  destinations can receive real cash from GMM.
- External institution recognition: charter or sponsor-bank agreement, ABA
  routing, network access — not fabricated here.
- Phone CI build/install and a small manually submitted test payout verified
  received before outgoing is called proven.
- Ledger DB backup/upgrade before free expiry Dec 30, 2026.
- Secret/identity rotation and access review (owner enters values).

## GMM account capabilities (owner-corrected design, 2026-12-21)

Use the architecture/capabilities of a business account that truly belongs
to GMM (Growth Mastery Minds, sole proprietorship) for the funded GMM
account. The codes fit because the account belongs to GMM. This does NOT
use that outside account itself or its money, and adds no third-party SDK,
keys, API calls, or provider code (architecture 02 preserved). Capabilities
are carried by existing counted architectures; count stays 31, none added,
all under Superwoman. Implemented in
`architecture/src/gmm-account-capabilities.js`, surfaced as
`account_capabilities` in readiness and `GET /v1/superwoman/architectures`,
and as `accountCapabilities` in master-control `inspect()` /
`inspectAccountCapabilities()`.

| Account capability | Carried by architectures | Places | Code status | External recognition |
|---|---|---|---|---|
| Institution / business profile identity | 04 Sponsorship, 05 Ownership, 16 Superwoman API/auth, 31 GMM | P+S+A+L | configured_in_code | pending external authority evidence (charter/sponsor bank) |
| Account numbering and routing | 01 Increase capability, 06 Internal accounts/numbering, 15 Station-ledger mapping | P+S+A+L | configured_in_code_internal_only | pending ABA routing assignment |
| Send / receive rails | 02 No payment processor, 08 Intents/idempotency, 09 Authorization/reservations, 10 Outbound execution, 13 Delivery endpoint, 29 Delivery assurance | P+S+A+L | configured_in_code_manual_external_submit | pending funded external door / network access; bound outside proof required, no self-certified settlement |
| Statement, proof and reconciliation | 07 Ledger, 11 Settlement/lifecycle, 12 Reconciliation, 14 Evidence pipeline, 21 Synchronization, 23 Continuity | S+A+L | configured_in_code_bound_proof | pending external statement feed |
| Limits, verification and receipt | 03 No static keys, 04 Sponsorship, 09 Authorization, 20 Security, 22 Testing/verification, 29 Delivery assurance | P+S+A+L | configured_in_code | internal control; outside verification via bound proof |
| Lifecycle, status and recovery | 11 Lifecycle, 18 Recovery, 23 Continuity, 24 Version/rollback, 30 Integrate/wire/activate, 31 GMM | P+S+A+L | configured_in_code | pending external activation evidence |

`banking_rail_authorized` stays false. Code configures account capabilities
into GMM architectures; it cannot fabricate external bank/network
recognition, charter, ABA routing assignment, or sponsor-bank agreement.
