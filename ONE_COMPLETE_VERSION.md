# GMM Banking — One Complete Version

Lilith's rule: one version only, every component, architecture, and wire
connected. No third parties, no static keys, no payment processor.
Welcome to Any and Everything is her external bank. Nobody goes behind
her or instead of her. Recipient destinations are destinations only.

## Money (recorded in her app)
- Total recorded: $6,725,340.11
- Welcome to Any and Everything: $6,724,840.11
- GMM Checking: $500.00, pending her reverse/push-through choice
- $150,000 = per-card transaction/daily limit defaults and separately
  one sponsor credit limit, NOT_ACTIVE. Not loaded card balances.
- Four card slots. No per-worker or Superwoman dollar totals in code.

## Machine
14 revenue workers go around the world picking up revenue and bring it
back. Superwoman checks/brings back, GMM holds and decides: take it out
of the river or pass it to Superwoman. Superwoman is the API inside the
machine: in, out, around, cancel, execute. Three outgoing rails: GMM,
Superwoman, Welcome to Any and Everything. Hold it or take it all the
way out. Workers run 90 minutes, sleep 90 minutes.

## Bad code removed, good code in its place
- False delivery -> truthful delivery. No dispatch or no bound external
  proof means not sent / failed / outcome unknown, never delivered.
  Internal GMM-EXEC references are never provider proof.
- Auto-approve authorization -> real fail-closed gates: owner, limits,
  consent, mandate, sponsor, ownership, recipient, funding, outbound.
- PayPal Payouts / external Increase / Unit / external issuer API /
  Stripe residue -> removed. Welcome/GMM/Superwoman rails and
  destination-only handling in their place.
- Static keys -> dynamic workload assertions, hash-only owner PIN,
  no plaintext PIN, no raw owner-password transport, no secret vault
  release. Production secret rotation/re-encryption is an owner-approved
  deploy step, never done silently.
- Local PAN/CVV/active/internal network authorization -> fail-closed
  four card slots, Visa partner application waiting, network/Google
  activation gated on verified issuer/BIN/tokenization evidence.
- Hardcoded ready/internal_active registries -> evidence states.
  31 architectures; 120 bank capabilities; 92 Welcome modules.
  173 is not a code count and is not carried as a fake total.

## Card fields in the app
Four cards, each with 16-digit card number, CVV, expiry/full info, ZIP, address, and phone number fields. Activation is truthful: not activated until bound issuer/BIN/tokenization evidence, exact gate shown are in
the simple owner flow (`/v1/superwoman/my-money/card-details`).
Masked by default, authenticated owner reveal only, CVV never stored or
logged, full PAN never stored/displayed in plaintext records/logs,
fail-closed until issuer/BIN/tokenization evidence is real.

## External gates (never faked)
Live balance/state verification; Welcome carrier/ODFI acceptance and
funded settlement; bound destination credit per send; Visa model
decision (Welcome/GMM issuer with Visa as named network exception, or
no Visa/Google/issuer), issuer authorization, BIN/BID, credentials,
tokenization; Android source alignment; repository privatization.

## Approval and rollback
Branch/draft PR only. No merge or deploy without Lilith's later
explicit approval. Prior main: e844fcec. Pre-deploy DB/state snapshot
required. Rollback redeploys prior build and restores snapshot, with
outgoing sends paused because prior code contains false-delivery and
auto-approve behavior.
