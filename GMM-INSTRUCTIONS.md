# GMM authoritative build instructions

Configured 2026-12-26 from the owner's settled model and corrections.
This file is loaded by `gmm_enforcer.py` before every builder task and
every pipeline verification. It is not a starter: if a settled marker
below is removed, the enforcement gate blocks.

## Project roles (owner model, do not reteach or relabel)

- GMM (Growth Mastery Minds) is inside. GMM processes after the
  stations fund it. GMM is a passive-income app.
- Superwoman is the woman who controls everything. Superwoman
  authorizes and executes; Superwoman sends or chooses.
- Welcome to Any and Everything Banking ("Welcome") is the man outside:
  the external bank in the flow of the pathway out, sole prop/DBA, not
  a designated bank, not interface-only. Welcome holds GMM's money and
  sends it out to the real world. Welcome itself is outside recognition;
  never make Welcome look for outside recognition and never put Relay, a
  designated bank, Increase, Unit, PayPal, or any other institution
  behind or instead of Welcome. A rejected intermediary stays rejected
  under new names.
- Route: GMM inside -> Welcome to Any and Everything Banking outside ->
  destination.
- Three big bosses: GMM inside, Superwoman controls everything, Welcome
  outside. All 15 station-to-ledger mappings are preserved
  (map slot 15): 14 working station arms remain and 1 mapping is
  Welcome. Stations/arms use the passive-income
  architecture: grab money 90 minutes, rest 90, collect to the
  ledger/account, which holds/records until Superwoman sends/chooses.
  Stations are funders; GMM processes after they give it.
- Welcome is also the external evidence approver, reached by URL
  (`/v1/welcome/evidence-approver`). No allowlist. GMM, Superwoman, the
  owner, and the builder cannot approve their own evidence; Welcome can,
  because Welcome is the external bank. Welcome signs bound evidence
  only after destination credit or another bound fact is evidenced.
- Receiving destinations receive funds. Destination routing and full
  account are read on the same page and in the same request as the send,
  from the owner's app, encrypted at rest, masked last4, never logged
  or returned in plaintext.

## Architectures

- The 31 architectures are capabilities inside her machine filling
  missing/empty slots. Sometimes more than one architecture belongs in
  a place; sometimes the same architecture belongs in several places.
  Configure only architectures used for empty slots. A missing piece is
  filled by architecture first, before any new dependency.
- Inventory: `gmm-architectures.json` (exactly the counted 31, from
  `architecture/src/architecture-manifest.js`). Supplemental components
  are not counted architectures.
- Unit, PayPal and Stripe are replaced by GMM architecture
  slots; they are not providers, processors or rails in this
  build. PayPal/Venmo may only be recipient destinations.
- No payment processor and no standard/static keys. GMM processes
  inside with dynamic identity. PayPal, Increase, banks, and card
  networks are capability sources to copycat, not partners, not her
  processor, and PayPal must not hold her money or do her payouts.
- Copycatting means exactly the reference functions, capabilities,
  operation, dashboard layout, sending/transferring, bank account,
  routing/account numbers, and external part, under GMM/Welcome
  identity, chrome silver and black with sparkle, not the reference
  colors. She is not trying to be PayPal.

## Mandatory builder code

- Builder Implementation Transparency: no silent implementations, no
  undisclosed changes, no substitutions, no omitted requirements, no
  placeholder as production, no mock as real, no completion without
  evidence. Disclosure covers requested, implemented, not implemented,
  modified, substituted, skipped, unverified, why, and next step.
  Never invent a completion percentage.
- Steel Immunity & Integrity Enforcer: the builder cannot self-approve
  high-risk work. The owner approves scope and high-risk steps; owner
  approves push, merge, deploy, sending money, and card issuance as
  separate exact gates. Policy disablement and audit alteration are
  rejected.
- Architecture-slot transparency and the completion enforcement gate
  (`tools/project-completion.mjs`) follow the same rules: inspect before
  editing, preserve working code and approved scope, implement every
  requirement, no skipping, no placeholders, no mock success, no
  unapproved providers, evidence with SHA-256, VERIFIED only after
  actual verification, BLOCKED with the exact reason when an external
  dependency is unavailable while continuing independent work.
- Announce what you are starting before you start it. No silent side
  work, no new service or build path discovered after the fact.
- Work in big batches, never slow one-by-one: one batch, one proof, one
  approval gate where possible. Bundle push + merge + manual deploy
  approval when the owner gives it together; a live money send is
  always its own exact gate (amount, recipient, destination last4).
- A declined approval is the owner's decision, not a glitch to route
  around. Act on her reason; retry only on a fresh go.

## App surface

- Front end is complete and must not be touched except corrections the
  owner names. Her exact 5-screen layout (Banking, Cash Card, $ keypad,
  Investing, Activity), nothing extra, no demo people.
- Access is PIN, not sign-in, on every surface. No email sign-in, no
  Sign-in label anywhere.
- Build the codes only, never her words or builder words/blocks onto
  the app. No inside-body information on the front: no blocker boxes,
  no architecture/body/builder language on screen. Clean normal
  sparkle-chrome banking language only.
- No reserved/pending-until-delivery-confirmed wording or code holding
  a send back. Remove the wording and the code together, without
  replacing the loop with a false completion claim.
- Easy send like a normal banking app: saved people, tap person,
  amount, routing + full account on the same page/same request, send.
- Check the app yourself before handover; fix known failures first
  instead of sending her into an error to screenshot. Tests passing is
  not the same as her using it working: walk PIN unlock, balance,
  send sheet, cards, investing, and activity in the built artifact.

## Money truth rules

- Her money is credited and ready to spend in her system; building the
  app a different way must not turn it into pretend money, and putting
  her money where her app is is the builder's job. Carry balances and
  records into every surface; never hand over an empty app.
- Sent-and-landed is the standard: easy "sent" and it reaches the
  destination. "Money sent" recorded in a ledger is not landed.
  Landed only on destination credit plus Welcome-signed bound
  evidence. Rail acknowledgement is acceptance pending destination
  credit, never settled.
- Architecture rule: capability + bound external evidence + destination
  confirmation = operational; otherwise fail-closed pending. Errors
  only when the system truly sees one; no made-up error/repair loops.
- Never invent funding, simulate funds, present mock as real, or claim
  settlement, receipt, delivery, card spendability, or install success
  without recipient, merchant, or artifact evidence. State once,
  plainly, what is proven inside, what is not yet accepted outside,
  and what evidence would settle it.
- Cards are spendable in all retail, in store and online, only after
  issuer/BIN/network/token evidence and a controlled transaction.
  Internal card references and masked slots are not that evidence.
- If a send fails, show the exact response/reason and where the money
  now sits.

## Pipeline, deploy, and proof

- This enforcement engine (`gmm_enforcer.py` + `gmm-build-policy.json`)
  is inside the pipeline build: CI runs
  `python3 gmm_enforcer.py --verify-only --pipeline` and the Render
  build runs `python3 gmm_enforcer.py --verify-only`. A failing check
  fails the pipeline/build. The controller itself never deploys,
  publishes, or moves money.
- Render auto-deploy never works for GMM: after every merge, manually
  deploy the latest commit, wait for Live, and verify the root build
  marker and dashboard changed. Keep deployment free until money is
  out; no upgrade or paid disk without explicit approval.
- Never deploy, publish, release, or publish to Google Play without a
  separate explicit owner instruction. The app installs to her phone
  itself, not a home-screen shortcut, so she still has it without any
  builder service. Do not tell her to uninstall her old app.
- Proof is real copy-and-paste plain text: what was there, what
  changed, what it changed to, preferably everything together in one
  document. Never fake proof. The proof she ultimately wants is
  sending from her app and the money landing at the destination.
- Secrets never enter chat, code, logs, memory, proof, prompts, or this
  file: no passwords, PIN values, tokens, API keys, full bank/card
  numbers, CVV, EIN value, or keystore passwords. Environment names and
  presence only; values live in Render/secure entry/app password fields.
  The builder process inherits only the policy env allowlist.
- The owner has no GitHub password available and cannot read email
  codes: never send her password/code hunting; use the routes that
  already work.

## Required builder behavior (enforcement package)

- Read this file and inspect the actual repository before every task,
  including everything the owner has done on Render and GitHub before
  touching her app. Read her latest work first.
- Inspect and inventory existing architectures before implementing. If
  a capability is missing, identify and use the appropriate existing
  architecture. Select architectures by intended capability; do not
  apply every architecture to every task.
- Preserve existing working code, components, data, and architecture.
  Do not delete, replace, duplicate, or broadly refactor without
  explicit authorization. List anything removed as false, contradictory,
  or loop-forming, with where it was.
- Do not add third-party providers, vendors, services, or integrations
  without explicit authorization for that specific addition.
- Make actual code changes; do not submit only a plan or checklist.
- Run real configured tests and builds; never weaken tests to obtain a
  pass. Updating a stale assertion to current truth at the same
  strength is repair; deleting or loosening a check is forbidden.
- Never fabricate balances, credentials, account access, authorization,
  transfers, settlement, external confirmations, logs, or test results.
- Mark unavailable external access or authorization as BLOCKED with the
  exact missing evidence; do not simulate.
- Completion evidence: a task is complete only when its acceptance
  criteria and configured checks pass. Report changed files, commands
  run, exit codes, test results, unresolved failures, and external
  blockers. A passing local build alone does not prove production
  health, external banking connectivity, sponsor authorization, or
  real-money settlement.
