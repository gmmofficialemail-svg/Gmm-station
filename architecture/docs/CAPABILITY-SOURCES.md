# Capability sources — PayPal, Increase, other (02 + 03 + 15)

Lilith, 2026-12-23: capabilities came from the architectures;
architectures give capabilities to the machine. "GMM the capability is
because of the business account with PayPal. Increase and then all the
other ones. CAPABILITIES." Each capability/architecture may be used in
multiple places; multiple capabilities may fill one place. The 120 map
(`src/capability-map-120.js`) shows multiple placements per capability.

## Architecture 02 — No Payment Processor (capability inside the app)
Payment intent, authorization, reservation, orchestration, routing
decision, ledger, reconciliation and receipt are owned and decided
inside GMM/Superwoman (`capability-engine.js`). PayPal and Increase are
capability sources / destination pathways Lilith owns accounts with.
They are NOT processors for GMM: a source executes only a bound GMM
decision envelope (`assertGmmDecision` in `capability-sources.js`) and
returns evidence. A source cannot authorize, orchestrate, hold balance
truth (GMM ledger is balance truth), or settle alone; settlement is
applied by the GMM capability engine on bound evidence, reconciliation
next, receipt last. No third-party fallback dependence.

## Architecture 03 — No Static Keys (capability inside the app)
Dynamic workload identity, owner authentication and secure sessions
inside GMM (`no-static-keys.js`, `superwoman-auth.js`). No long-lived
static secret/API-key env values: config presenting e.g.
PAYPAL_CLIENT_SECRET or INCREASE_API_KEY is REJECTED. Where an owned
source requires a credential at its API boundary, GMM retrieves it
short-lived through workload-identity-authenticated secret retrieval
(`WorkloadSecretSession`): env NAMES only for the retrieval endpoint and
identity reference, credential REFERENCES for each source, in-memory
cache only, 15-minute TTL hard cap, rotation clears cache and rotates
the workload keypair. Values never appear in code, chat, logs or reports.

Env NAMES only:
GMM_SECRET_RETRIEVAL_ENDPOINT, GMM_SECRET_RETRIEVAL_IDENTITY,
PAYPAL_CREDENTIAL_REF, PAYPAL_WEBHOOK_ID, PAYPAL_SETTLEMENT_ACCOUNT_ID,
PAYPAL_BUSINESS_ACCOUNT_REF, PAYPAL_ENVIRONMENT=sandbox|live,
INCREASE_CREDENTIAL_REF, INCREASE_ACCOUNT_ID, INCREASE_ENTITY_ID,
INCREASE_WEBHOOK_SECRET_REF, INCREASE_ENVIRONMENT=sandbox|production.

## Architecture 15 — passive income; the 15 arms/stations are workers USING it
The 15 arms/stations are workers/components that USE the passive-income
architecture's capabilities — they are not inside or contained by an
architecture slot. Each arm
intakes passive income (free money, unclaimed property, refunds,
rebates, cashback, rewards, bonuses, fee/overpayment recovery,
subscription credits, settlements & claims, business incentives,
public/revenue opportunities, reinvestment — catalogue in
`station-imports.js`). Flow inside the machine
(`capability-engine.js`): arm intake (memorandum accrual on a check
schedule; no income amount/source invented) -> Superwoman brings funds
back and checks them -> credit inside the GMM account only on bound
evidence -> reconciliation -> per-arm reporting
(`passiveIncomeReport`, all 15 arms). Architectures 01/07/12/15/29/31,
multiple places in the 120 map.

## Sending first, card second
PayPal pathway: payout submit under GMM decision, status, webhook
verification, settlement evidence bound to intent+amount.
Increase pathway (architecture 01): accounts/routing, funding evidence,
ACH outbound under GMM decision, settlement binding, card
create/activate-disable-close under GMM decision, token+last4 only.
Funding boundary: source-account funds are evidence input; GMM ledger
remains balance truth for GMM accounts.

## Truthful states
Implemented (code+tests) != configured (env names present, no static
credentials) != activated (bound evidence from that source).
Destinations 36-43: external bank via Increase ACH and/or PayPal; other
GMM accounts performed inside; Venmo, Western Union, MoneyGram, Cash
App, OnePay represented, not operational, until a source + recognition
evidence exist.

## Activation checklist (external steps only Lilith/source can do)
1. Secret retrieval: register GMM workload identity; store PayPal and
   Increase credentials there under their references; set only
   GMM_SECRET_RETRIEVAL_ENDPOINT / GMM_SECRET_RETRIEVAL_IDENTITY and the
   *_CREDENTIAL_REF names on Render. Never set a static secret env value.
2. PayPal: business account with Payouts permission; register webhook;
   set PAYPAL_WEBHOOK_ID / SETTLEMENT_ACCOUNT_ID / BUSINESS_ACCOUNT_REF;
   fund the business account; sandbox payout under GMM decision, then
   bound SUCCESS evidence; live only on Lilith go.
3. Increase: account/entity open and funded; set INCREASE_ACCOUNT_ID /
   ENTITY_ID / WEBHOOK_SECRET_REF; funding evidence; sandbox ACH under
   GMM decision, then bound settlement evidence; production on Lilith go.
4. Card: Increase card program active; create one card under GMM
   decision; bound network confirmation before usable.
5. Merge/deploy/send/issue only on Lilith explicit go. Local only;
   PR #26 push previously declined and not retried.

## Architecture 03 internal secret retrieval (2026-12-23)

The secret-retrieval capability is performed INSIDE this station at
`POST /internal/secret-retrieval`. No third-party processor, no external
secret service, no static keys in code/chat. GMM processes inside; money
comes from the GMM balance; PayPal is the business-account capability
source only. Defaults, so these names need no Render entry:
`GMM_SECRET_RETRIEVAL_ENDPOINT=https://gmm-station.onrender.com/internal/secret-retrieval`,
`GMM_SECRET_RETRIEVAL_IDENTITY=gmm-station-live`,
`RAIL_WORKLOAD_IDENTITY=gmm-station-live`.
Reference `gmm-paypal-live` maps to the Render secret vault names
`GMM_PAYPAL_LIVE_CLIENT_ID` / `GMM_PAYPAL_LIVE_CLIENT_SECRET` (values
entered directly on Render from the PayPal app, never in chat/code/git/
reports). Release is short-lived (600s), in-memory cached, rotated, and
only to GMM's dynamic workload identity (signed assertion, fingerprint
registered in-process). Knowing the identity reference alone releases
nothing.
