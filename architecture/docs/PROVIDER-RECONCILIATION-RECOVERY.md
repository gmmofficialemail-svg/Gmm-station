# GMM institution reconciliation and recovery

## Purpose

Recover transfer knowledge by querying the original GMM institution-gateway reference. This path is query-only and must never submit or replay a payment.

## Flow

1. Load the existing transfer from the durable GMM store.
2. Require an existing provider reference and stored, verified recipient binding.
3. Permit only `submitted`, `processing`, or `ambiguous` transfers.
4. Query `rail.status(providerReference, { sourceAccountId, recipientReference, amountMinor })`.
5. Require the response source and provider reference to match the stored transfer.
6. Pass the response through the configured authoritative evidence verifier before applying a state transition.
7. Preserve `processing` unless authoritative evidence establishes a permitted terminal outcome. A network-level settlement marker is not proof that the destination account received the funds.

## Important limitation

If a submit attempt timed out before a provider reference was returned, the transfer remains ambiguous and cannot be reconciled through this method. Do not retry it. An authorized operator must locate the original request using institution-side idempotency/audit records and attach the verified reference through a controlled recovery procedure. Never create a replacement transfer to resolve ambiguity.

## Deployment requirement

This implementation is tested against mocked institution rail adapters. It is not a deployed worker, does not prove institution authorization, and does not establish live recipient delivery. The production store must persist provider references and recipient bindings atomically.
