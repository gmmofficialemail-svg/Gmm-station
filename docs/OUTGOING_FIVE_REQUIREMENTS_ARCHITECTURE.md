# GMM outgoing path — five-requirement architecture integration

Status: implementation contract and gap register; **not a production activation certificate**.
Scope: existing GMM-native architecture only. No payment processor, no static payment keys, no replacement ledger, and no invented institution.

## Architecture boundary and count

The existing registry remains the source of truth: 31 architectures total. Preserve the original 17, the Steel 13, and the GMM implementation architecture exactly as already registered. External activation, outbound money movement, execution command, function/operation control, builder transparency, and verification are layers/components beneath the existing GMM implementation architecture; they do not create duplicate architecture IDs or change the count.

The five requirements below are end-to-end gates. The architecture chain is:

`GMM FUNCTION → GMM OPERATION → EXECUTION COMMAND → OUTBOUND ENGINE → GMM-NATIVE AUTHORIZED SOURCE/API → PROVIDER EVIDENCE → GMM LEDGER RECONCILIATION → RECEIPT`

An internal GMM account, station account, ledger balance, sponsor record, workload identity, or successful API login is not by itself proof of external funds or authority.

## Five requirements and architecture crosswalk

| Requirement | Existing architectures / components | Required runtime proof | Fail-closed rule |
|---|---|---|---|
| 1. Source ownership and available funds | GMM Ledger; GMM Internal Accounts and Numbering; GMM-owned Increase Capability; account identity issuance; external financial activation; funding-rail verification | The native Superwoman/GMM control plane resolves the exact source account, confirms it belongs to the authorized GMM owner/program, returns available—not merely ledger—funds and currency, and binds that result to this operation and amount. | Credentials, routing-code presence, an internal ledger row, or account resolution alone never mean funded. Missing ownership, balance, currency, or source evidence prevents dispatch. |
| 2. Sponsorship, mandate and limits | Sponsorship Integration; sponsor control plane; GMM Function and Operation Control; limits/fees/provider schedule; consent and authorization controls | An active sponsor approval and mandate are read from the authoritative GMM control plane; approval binds owner, source, recipient/payment purpose, amount, currency, expiry and operation/idempotency ID. Limits and consent are evaluated for this exact operation. | “Sponsorship wired” is not approval. No unconditional true verifier, inferred mandate, or app-only consent may authorize a payment. |
| 3. Recipient verification | Recipient/customer architecture; recipient provider verification; KYC identity verification; recipient registry/fingerprint; routing and destination controls | The intended recipient is resolved and verified by the authorized GMM-native destination service. The result is bound to the exact destination fingerprint, destination type, owner, amount/currency and operation. | Completeness checks and a locally generated fingerprint are not identity/ownership verification. Unknown or mismatched recipients are rejected before dispatch. |
| 4. Outgoing execution | GMM Controlled Outbound Execution and Rail Gateway; Outbound Money Movement Engine; GMM Superwoman Execution Command Layer; function-to-operation mapping; recovery/idempotency/Integrity Guard | One authorized native GMM execution route accepts the command with a stable idempotency key and returns an actual institution/provider reference. Persist dispatch state and distinguish definite rejection from uncertain outcome. | No synthetic `SW-` provider reference, internal-only success, second rail fallback after uncertain acceptance, or blind retry. API acceptance means accepted/processing—not delivered. |
| 5. Settlement and reconciliation | Settlement verification; immutable double-entry GMM Ledger; provider evidence pipeline; statement/reconciliation; receipt finalization | Independently obtained provider settlement evidence matches the actual provider reference, exact amount and currency, destination type/fingerprint or permitted masked binding, and final settlement state. Reconcile the ledger exactly once; stamp receipt last. | GMM's own ledger/status response is not independent settlement evidence. No “settled” state or receipt on HTTP 2xx, accepted/processing, or an unbound status response. |

## Current code observations that this contract must preserve or correct

1. The station `fundingRailVerification()` currently treats configured owner credentials, a configured source account/routing code, a public HTTPS API base, and workload identity as the native API connection gates. Those establish configuration/connectivity, **not** source ownership or available balance. Its `sponsorship_integration_wired: true` and `bound_evidence_pipeline_wired: true` entries describe internal wiring, not an active sponsor mandate or a per-send evidence result.
2. `recipientProblems()` checks destination structure and format. It does not, by itself, prove recipient identity, account ownership, or that the destination is eligible to receive this payment.
3. The native API execution path resolves a source account and creates a delivery idempotently. The resolved account ID and API response must not be promoted into proof of source funds, sponsor authority, or final settlement.
4. The station's documented outbound sequence is correct in shape: validate → authorize → dispatch → capture provider reference → verify bound settlement → reconcile ledger → receipt last. The implementation must keep those stages distinct and monotonic.
5. `OUTGOING_AUDIT_2026-12-18.md`, `VERIFICATION_REGISTRY.md`, `CHANGE_MANIFEST_2026-12-18.md`, and `api-backend/OUTGOING_FIXES.md` remain historical evidence and design inputs. Their stated test totals are not a substitute for rerunning tests against the exact candidate commit and the deployed API source.

## Required implementation interfaces

The GMM-native control plane must expose equivalent authenticated operations (names are contracts, not assumptions that these routes already exist):

- `verifySourceForOperation(operation)` → authoritative owner/program/source binding, currency, available balance, timestamp/expiry, evidence reference.
- `authorizeSponsoredOperation(operation, sourceProof)` → active sponsor approval + mandate + limits + consent, all bound to the same operation ID.
- `verifyRecipientForOperation(operation)` → authoritative recipient verification and destination binding.
- `executeGmmOperation(operation, authorization, recipientProof)` → one idempotent execution; actual provider reference and accepted/rejected/unknown outcome.
- `verifyGmmSettlement(providerReference)` → independently sourced final settlement evidence.
- `reconcileGmmLedger(operation, settlementEvidence)` → exactly-once ledger posting and reconciliation result.
- `stampReceipt(reconciledOperation)` → final record only after successful reconciliation.

These interfaces must be implemented by the existing GMM-native service/control plane. Do not create a pretend provider, processor adapter, test rail in production, hardcoded account, or static credential.

## State machine and recovery invariants

- Before dispatch: all five pre-dispatch proofs (source/funds, mandate/sponsor, recipient, limits/consent, authorized route) must bind to one immutable operation ID and idempotency key.
- During dispatch: persist `submitting` before network I/O. A timeout or ambiguous response becomes `outcome_unknown` / `reconciliation_required`; query the same provider reference/idempotency key. Never blindly resubmit.
- After acceptance: remain `processing` until independent final settlement evidence is verified.
- After settlement: reconcile the ledger once, then stamp the receipt last.
- Terminal states are monotonic. A legitimate later return/reversal is a new provider-confirmed event linked to the original transfer; it does not erase the original record.
- Retries with the same idempotency key resume the same operation. A different key must not bypass duplicate warnings or authorization binding.

## Acceptance tests required before any production activation

1. Missing or mismatched source owner/account, unavailable/insufficient funds, stale balance proof, or wrong currency → no dispatch and no ledger debit.
2. Missing/expired sponsor approval, mandate mismatch, over-limit amount, or absent consent → no dispatch.
3. Unknown recipient, destination fingerprint mismatch, or unsupported destination rail → no dispatch.
4. Duplicate same-key requests produce one provider operation; ambiguous timeout enters reconciliation and never creates a second operation.
5. HTTP 2xx / accepted / processing / synthetic local reference / GMM ledger entry alone never yields delivered or settled.
6. Wrong provider reference, amount, currency, destination binding, or non-final status fails settlement verification.
7. Exact independently verified settlement reconciles once; receipt is written only after reconciliation.
8. Webhook-before-dispatch, terminal-state resurrection, cancel-while-submitting, replay, and late return/reversal cases preserve monotonic state.
9. Every readiness and verification endpoint distinguishes internal implementation, configured connection, authenticated connection, tested behavior, and externally verified evidence. No self-attested environment flag may be reported as externally verified.

## Production boundary

This branch is documentation and architecture integration work only. It does not change Render environment variables, deploy services, submit a payment, or retry an existing pending operation. A real native GMM source/funds proof, active sponsor mandate, authoritative recipient verification, and independently verifiable settlement feed must exist before a live outgoing payment can be enabled. If the native GMM control plane does not expose those proofs, the correct state is blocked/pending—not simulated completion.
