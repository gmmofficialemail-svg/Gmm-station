# Make my doors real — Lilith's door-making checklist (2026-12-21)

Private passive income app. No public link. Preserve everything.
31 architectures under Superwoman. No manual submit, no record proof.
Lilith correction: No Static Keys architecture — she needs no static
credentials for GMM's side. All 31 architectures are capabilities
configured into needed door/transaction places (architecture-
capabilities.js). Dynamic workload identity + short-lived signed
assertions replace static keys (no-static-keys.js).
Nothing paid without her decision. $350 Venmo untouched until a real
Venmo door returns bound delivery evidence; then it resumes under its
same idempotency key, never a duplicate.

## What is already made in code (verified)
- Direct doors for every destination: delivery-doors.js (client),
  gmm-gateway.js (GMM-controlled gateway server: dynamic assertion auth,
  idempotency, adapter registry, bound-evidence check, fail-closed),
  direct-straight-shot.js endpoint status GMM -> chosen destination.
- Backend code direct_gmm_straight_shot, architectures_total 31.
  Live Render configuration is not proven by this document.
- Test counts belong in the dated proof pack for the exact commit;
  stale counts are not carried here as current proof.
- GMM-to-GMM door: ACTIVATED (journal-posted inside GMM).
- Every outside door: coded, NOT activated. Activation = real
  outside recognition below + bound evidence + a small test
  returning bound evidence (reference + transfer id + exact amount
  + USD + destination kind + recipient reference) + recipient
  confirms. Anything less is not activated, not delivered.

## Order: Venmo first ($350)
Real access: Payouts to Venmo (US only) through an approved Payouts
account: recipient_wallet=Venmo, recipient_type PHONE/EMAIL/
USER_HANDLE, note required. Prerequisites: business account set up,
funded, Payouts approved/enabled, REST app with Payouts permission,
webhook registered. Lilith's observed account: Payouts NOT enabled,
application could not be approved at that time — that approval is
the exact gate. Steps only she can do:
1. In her business account, re-apply/appeal Payouts approval
   (complete profile: business info, website, phone, industry,
   identity/tax verification). Free to apply; payout fees per item
   if approved (paid per use — her decision before any send).
2. Fund the account enough for payout + fee (her money decision;
   GMM ledger balance alone does not fund the outside account).
3. Register GMM's dynamic workload identity/recognition with the
   outside door; no static keys from Lilith.
4. Outside recognition only: Payouts approval/funding/recognition
   of GMM's architectures. No static credentials are required from
   Lilith for GMM's side; Architecture 03 dynamic workload identity
   signs each door call. Any outside network's own recognition
   process is evidence to obtain, not a static key she must set.
5. Non-secret gateway config: GMM_RAIL_WEBHOOK_URL +
   GMM_RAIL_SUPPORTED_DESTINATIONS. No GMM_RAIL_WEBHOOK_SECRET,
   no GMM_WORKLOAD_IDENTITY env value required for doors.
Proof of activation: sandbox payout SUCCESS bound evidence, then
live small test recipient-confirmed. Only then $350 resumes.

## Bank
Real access: sponsor bank / BaaS partner with ACH (and wire/RTP if
wanted) origination, or GMM's own charter + ABA routing + Fed
access. Needs: legal entity/EIN, KYC/AML/BSA program, sponsor
application, settlement account funding/reserve, NACHA rules,
return/NOC handling. Free to apply; partner/platform fees and
reserve are paid — her decision. Outside recognition: sponsor/BaaS recognition of GMM architectures; no static credentials from Lilith for GMM side. Proof: penny/small ACH
settled with trace number bound evidence, recipient confirms.

## Card (pay to card / GMM cards)
Real access: sponsor bank + BIN + network program approval +
issuer processor (see card-network-door.js checklist in code).
Google Pay needs network tokenization + certification. Paid:
program/processor fees, reserve. Proof: test authorization/clearing
settlement evidence; tap-to-pay only after certification.

## Cash App
Real access: Cash App Payouts is PSP-partner only — merchants
cannot integrate directly; a PSP partner onboards GMM and creates
payouts against recipient ON_FILE_PAYOUT grants, funded by pull
from partner bank account. Needs PSP contract (paid fees), recipient
grant per customer. Proof: payout CAPTURED bound evidence.

## Western Union / MoneyGram
Real access: partner/agent agreement. MoneyGram Transfer/Disbursement
API: partner onboarding/recognition, sandbox certification,
compliance screening, settlement funding. Western Union: agent
enrollment (retail) or digital partner agreement. Paid: fees/
commission structure, settlement. Proof: committed transaction
reference + payout status bound evidence, recipient pickup/credit
confirmed.

## OnePay
No public payout API found. Real access would be a Walmart/OnePay
partner agreement; until a partner program exists this door stays
coded-not-activated. Do not fake it.

## GMM account
Activated now. Proof: journal-posted internal transfer receipt.

## Stop point
No builder merges, deploys, or sends money on this document's say-so.
Work stops at a draft PR with before/after proof; Lilith decides.
Readiness flips venmo direct_ready only with outside recognition +
bound evidence. No door is called made or activated without that
evidence, and no held amount resumes without her explicit go.
