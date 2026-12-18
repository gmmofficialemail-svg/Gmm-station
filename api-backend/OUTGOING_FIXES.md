# Superwoman API outgoing fixes (apply in Gmm-station architecture/)
1. superwoman-routes.js deliveries: forward destination/recipient whole + rail + source_gmm_routing_code into createTransfer; do not reduce to recipient_token only. Store masked recipient + fingerprint; pass whole recipient to rail submit.
2. superwoman-auth.js: enrich owner context with entityId/sponsorId/programId/mandateReference from control plane (arch 05/13/16); routes already expect them.
3. render-host-adapters.js: replace internal fail-closed verifiers with her architectures: mandate/sponsor approval registry (04/05), limits+consent owner policy (09), recipient verifier = completeness+fingerprint registry (08/10/13), source resolver = GMM account mapping (06). Keep external rail submit/status, institution source binding, evidence verifier, webhook secret, settlement account gated on real provider credentials — never self-certify.
4. authorization.js: capability by destination rail, not hardcoded ach_transfer only.
5. transfers.js: rail.submit receives recipient whole + recipientReference; evidence bound to provider reference/amount/recipient.
6. openapi.yaml: deliveries schema includes destination/recipient/rail/source routing; servers = https://superwoman-gmm-api.onrender.com.
External still required: funded institution/sponsor debit account + institutionAccountId, rail/gateway permission + endpoint contract + workload identity trust/mTLS/contract fingerprint, provider evidence/webhook secret/statement feed.
