# Removed: no third-party payouts — Welcome only

Lilith's rule is straight: **no third parties, no static keys, no payment
processor.** Welcome is her external bank. Recipient destinations are
destinations only.

The former PayPal Payouts integration is removed, along with the external
Increase adapter, the Unit external-bank handler, external-issuer
configuration, and static secret retrieval:

- `architecture/src/capability-sources.js` now contains Welcome /
  destination-only code. The old PayPal/Increase export names remain only
  as fail-closed stubs that refuse; they make no network call, hold no
  credential, and never dispatch or settle.
- `architecture/src/unit-external-bank.js` is a Welcome-only stub: legacy
  Unit / external-bank-provider routes answer `410`, everything else falls
  through to normal GMM/Welcome routing.
- `architecture/src/no-static-keys.js` is dynamic workload identity only
  (ephemeral Ed25519, registered fingerprints, single-use `jti` replay
  cache, issuer/subject binding, max assertion TTL, rotation that
  deregisters the old fingerprint). There is no secret-retrieval endpoint
  and no credential is released to anybody.
- Architecture 02 remains performed inside GMM: intent, authorization,
  reservation, orchestration, routing, ledger, reconciliation and receipt
  are GMM/Superwoman's. A destination receives only a bound GMM decision
  and returns evidence; it cannot authorize, orchestrate, or settle alone.
- Settlement counts only on bound Welcome evidence (exact intent, amount,
  and Welcome reference), reconciled before any receipt is stamped.

## Configuration

No env name configures a third party and no credential name exists for
Welcome. Do not set any `PAYPAL_*`, `INCREASE_*`, `UNIT_*`, `STRIPE_*`,
`*_API_KEY`, `*_CLIENT_SECRET`, `*_BEARER_TOKEN`, `*_SIGNING_KEY`,
secret-retrieval, external-issuer, or static workload-identity name:
presence of any of them fails closed and is reported by name only.

The one optional honest name in this slice is
`GMM_WELCOME_EVIDENCE_APPROVER_URL` (HTTPS endpoint only, no credential).
