# Superwoman GMM™ — Verification Registry (every money gate, named)

One registry inside her architectures names every verification gate that can
prevent money moving. Station: authenticated `GET /v1/verification` and
`verification_registry` inside `GET /v1/readiness`. App: parsed by
`VerificationRegistry`, shown in System readiness and Certification.
Internal machinery, self-attested env evidence, and external confirmation
are separate. `externally_verified` is never claimed from env alone.
Nothing is hidden: blockers are named before any reserve.

## Gates (25)
Identity: station_identity, station_identity_rotation.
API: api_owner_auth, api_routes.
Funding/outgoing/payout: funding_rail, outgoing_payout,
payout_evidence_pipeline, alternate_rail_failover,
limits_fees_provider_schedule, collect_earning_rate.
Recipient/customer: recipient_provider_verification, kyc_identity_verification.
Custody/sponsor: custody, sponsor_external_confirmation.
Routing: account_identity_internal, external_aba_routing,
increase_external_account.
Cards/Google Pay/credit: virtual_debit_issuer, virtual_debit_google_wallet,
sponsor_credit_150k (10 sub-gates), sponsor_credit_google_wallet.
Bill pay/deposit: billpay_provider, check_deposit_verifier.
Operations: station_backup, outside_certification.

## External evidence still needed (set only from real confirmation)
- Her source (already her architecture): API mode GMM_OWNER_ID/PASSWORD,
  GMM_API_BASE_URL, GMM_ACCOUNT_ID or GMM_SOURCE_ROUTING_CODE,
  GMM_WORKLOAD_IDENTITY; or rail mode GMM_RAIL_WEBHOOK_URL/SECRET (distinct)
  + GMM_WORKLOAD_IDENTITY. Sponsorship Integration and the bound-evidence
  pipeline are wired in code. Evidence-ref env flags are optional extra
  evidence only, never a source gate. Provider confirmation comes from the
  API/rail response at execution; delivered requires bound evidence +
  recipient receipt.
- Recipient/KYC/deposit/billpay providers: *_VERIFIER_CONFIGURED or
  GMM_BILLPAY_PROVIDER_CONFIGURED plus *_PROVIDER_REF; per-item evidence ref.
  Bill pay: GMM_BILLPAY_PROVIDER_REF, GMM_BILLPAY_PROVIDER_EVIDENCE_REF.
- Custody/sponsor: GMM_SPONSOR_*, GMM_CUSTODIAL_BANK_*, GMM_SPONSOR_BANK_*,
  GMM_PROCESSOR_* (name/ref/verified/evidence).
- ABA/Increase: GMM_EXTERNAL_ABA_ROUTING_NUMBER (checksum),
  GMM_EXTERNAL_ABA_VERIFIED, GMM_EXTERNAL_ABA_EVIDENCE_REF;
  GMM_INCREASE_ACCOUNT_REF, GMM_INCREASE_EXTERNAL_VERIFIED,
  GMM_INCREASE_EVIDENCE_REF; plus identity verification ref + verified-at.
- Debit/credit/Wallet: issuer program/card/activation/credential evidence,
  Google Wallet tokenization token refs (tokens never stored), credit
  sponsor approval/funding/bank/settlement/sync evidence. Sponsor gates
  are reported per gate with evidence configured/valid-distinct state
  (ref values never returned); CVV readiness is issuer-held only
  (cvv_not_issued / cvv_issued_pending_activation /
  cvv_ready_issuer_held), never generated, stored, or returned. See
  DEPLOY.md.
- Identity rotation: GMM_WORKLOAD_IDENTITY_ROTATED_VERIFIED,
  GMM_WORKLOAD_IDENTITY_ROTATION_REF.
- Backup: GMM_STATION_BACKUP_VERIFIED, GMM_STATION_BACKUP_EVIDENCE_REF.
- Outside certification: GMM_EXTERNAL_CERTIFICATION_VERIFIED,
  GMM_EXTERNAL_CERTIFICATION_REF.
- Collect earning: owner-named per-cycle amount (not configured; sweeps move
  station balances only).

Delivery still proves only by bound provider evidence (outside reference,
exact amount/USD, destination last4/kind, unique provider reference) and
recipient-side receipt (Venmo/card/account). Bill pay paid and deposit
available likewise need per-item provider confirmation evidence.

## Steel + Growth Mastery Minds (2026-12-18)
Registry architectures_total is 31. Added gates: steel_internal_machinery,
growth_mastery_minds_activation, delivery_receipt_evidence. Institution,
identity provider, external rail, production tests/activation, and
recipient receipt remain evidence gates.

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
tracked separately from external activation; API acceptance is not receipt;
nothing external is simulated. Tests 53/53.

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
seven-step chain, eight completion states, required-evidence proof,
zero-duplicate/conflicting-reuse, persistent recovery/uncertain-outcome
query, repair/compensation, and parallel/priority account-lock machinery
are exercised in tests. Her own connections are the connected
source/provider path; no invented evidence gates. Submission is not
execution; execution is not receipt; nothing is simulated. Tests 58/58.
