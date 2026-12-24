# Unit bank-issued deposit account integration

This integration calls Unit's Platform API to create deposit accounts and
returns the routing and account numbers supplied by Unit. It does not generate
bank credentials.

## Existing sponsorship architecture

The existing GMM sponsorship module is preserved. The current
`provision-sponsorship.mjs` script provisions an internal GMM sponsor record;
that record is not evidence of an external sponsor-bank agreement. Unit account
issuance additionally requires a separate active row in
`gmm_sponsor_approvals` for the actual sponsor/program and the
`deposit_account_issuance` capability.

Only after an executed sponsor-bank/program agreement and Unit approval have
been verified by an authorized operator should the corresponding approval
record be activated. Do not create or activate this row merely to make the
endpoint pass.

## Required Render environment variables

- `UNIT_API_BASE_URL`: exact HTTPS API base URL supplied for this Unit org and
  environment. Do not guess the production URL. Unit sandbox documentation
  uses `https://api.s.unit.sh`.
- `UNIT_API_TOKEN`: server-side Unit API token with `accounts-write` and
  `accounts` scopes. Never put it in the mobile app or Git.
- `UNIT_WEBHOOK_SECRET`: same secret token configured on the Unit webhook.
- `UNIT_SPONSOR_ID`: sponsor-bank identifier recorded in the approval row.
- `UNIT_PROGRAM_ID`: approved Unit program identifier.
- `UNIT_SPONSOR_APPROVAL_REFERENCE`: exact sponsor approval reference.
- `UNIT_SPONSOR_APPROVAL_EVIDENCE_REFERENCE`: reference to the verified
  agreement/approval evidence.
- `GMM_OWNER_ID`: the GMM owner/user ID that Unit includes in the
  `customer.created` event's `userIds` array.

## Sponsor approval record

After verifying the executed agreement and Unit program approval, an
authorized database operator records the external sponsor approval. This is
an operational/legal approval step, not an application self-approval.

The row must have:
- `sponsor_id = UNIT_SPONSOR_ID`
- `program_id = UNIT_PROGRAM_ID`
- `capability = 'deposit_account_issuance'`
- `reference = UNIT_SPONSOR_APPROVAL_REFERENCE`
- `approval_evidence_reference = UNIT_SPONSOR_APPROVAL_EVIDENCE_REFERENCE`
- `status = 'active'`
- an accurate future `expires_at`

The API refuses issuance when the row is missing, expired, suspended, or does
not match the configured evidence references. Set `GMM_RECOVERY_WORKER_ENABLED=true`
so verified customer/account lifecycle events are processed from the durable inbox.

## Endpoints

- `POST /v1/superwoman/unit/accounts` — authenticated owner request.
  Requires `customer_id`, optional `deposit_product` (default `checking`),
  and an `Idempotency-Key` header of 16–128 characters. The customer must
  already have been mapped from a verified Unit `customer.created` webhook. The
  actual Unit customer resource type (`individualCustomer` or `businessCustomer`)
  is retained and reused in the account-creation relationship.
- `GET /v1/superwoman/unit/accounts?account_id=<Unit account id>` —
  authenticated owner retrieval. Full account details are fetched from Unit;
  the application database stores only the Unit account ID, routing number,
  and account-number last four digits.
- `POST /v1/superwoman/webhooks/unit` — public Unit webhook receiver.
  It verifies `X-Unit-Signature` using HMAC-SHA1/Base64 over the exact raw
  request body, then durably deduplicates events by Unit event ID.

## Webhook setup

Use Unit's documented webhook configuration:
- content type: `Json`
- delivery mode: `AtLeastOnce`
- include resources: disabled unless specifically required and reviewed for PII
- subscription: `All` (or a narrower subscription approved for the program)
- URL: the deployed `/v1/superwoman/webhooks/unit` endpoint
- token: same value as `UNIT_WEBHOOK_SECRET`

Unit requires production webhook subscriptions to be coordinated with its
solution engineer. Configure the production webhook only after the endpoint
is deployed and tested.

## Safety and operational boundaries

- A Unit customer must exist and have passed the bank/Unit onboarding process.
- Unit's account-creation response is the only source of routing/account
  numbers. No local number generation exists.
- Full account numbers are not persisted in GMM Postgres or the webhook inbox; Unit webhook payloads are redacted to last four digits before durable storage.
- Webhook transaction events are retained but do not directly post money to
  the GMM ledger. Reconcile against authoritative Unit account/transaction
  records before any ledger posting.
- Deploying this code does not create a Unit API token, sponsor agreement,
  bank approval, Unit program approval, or production account.
