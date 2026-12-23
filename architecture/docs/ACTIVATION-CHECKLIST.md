# GMM activation checklist — sending first, card second (2026-12-23)

Implemented in code != configured (env names present) != activated
(bound external evidence). Code never fakes configured/activated.
Env values go on Render only, never in chat or git. Names in .env.example.

## 1. Sending / payout
Code: architecture/src/sending-readiness.js (HttpSendingProviderAdapter,
SendingCapability), wired into Superwoman master control inspect() as
sendingReadiness. Architectures 01,03,04,05,07,08,09,10,11,12,13,29,30,31.

External steps only Lilith/provider can do:
1. Open/fund the institution source account; set GMM_FUNDING_SOURCE_ACCOUNT_REF.
2. Sign authorized rail/gateway agreement (e.g. Increase ACH or sponsor
   gateway); set GMM_STATION_API_BASE_URL, GMM_STATION_VERIFY_PATH,
   GMM_STATION_TRANSFER_PATH, GMM_STATION_STATUS_PATH,
   GMM_RECIPIENT_ENROLLMENT_PATH, SETTLEMENT_RAIL_BASE_URL, RAIL_GATEWAY_URL.
3. Confirm workload-identity contract; set RAIL_WORKLOAD_IDENTITY.
   No static API key (architecture 03).
4. Sponsor bank / BaaS authorization; set GMM_SPONSOR_AUTHORIZATION_REF,
   supply bound sponsor evidence.
5. Enroll one external recipient through the provider; keep bound evidence.
6. Destination recognition evidence for the first destination kind.
7. Provider funding verification so externally verified balance > 0.
8. Merge/deploy only on Lilith go. One small recipient-verified test send
   only on Lilith go. Settlement by provider evidence after dispatch,
   reconciliation, receipt last. Settlement is never a pre-dispatch gate.

## 2. Credit/debit card
Code: architecture/src/card-readiness.js (HttpCardIssuerAdapter,
CardCapability), wired into inspect() as cardReadiness.
Architectures 03,07,09,12,13,20,25,29,30,31. Token + last4 only; PAN/CVV rejected.

External steps only Lilith/provider can do:
1. Sign issuer program: BIN sponsor bank + processor agreement.
2. Set GMM_CARD_PROGRAM_REF, GMM_CARD_BIN_SPONSOR_REF.
3. Set GMM_CARD_ISSUER_BASE_URL, GMM_CARD_ISSUER_CREATE_PATH,
   GMM_CARD_ISSUER_ACTIVATE_PATH, GMM_CARD_ISSUER_FREEZE_PATH,
   GMM_CARD_ISSUER_STATUS_PATH from issuer docs.
4. Confirm issuer workload identity; set GMM_CARD_ISSUER_WORKLOAD_IDENTITY.
5. Fund settlement account; authorizations approve only against
   externally verified funds within limits.
6. Create one card through issuer; bound card-network confirmation
   required before usable/active.
7. Google Pay/wallet certification separately after issuer is live.
8. Merge/deploy and real issuance only on Lilith go.
