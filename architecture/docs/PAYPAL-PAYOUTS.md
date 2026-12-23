# PayPal Payouts integration

PayPal is a capability source / destination pathway inside the existing
Superwoman delivery lifecycle. Architecture 02 No Payment Processor is a
capability inside the app: GMM/Superwoman owns intent, authorization,
reservation, orchestration, routing decision, ledger, reconciliation and
receipt; PayPal executes only a bound GMM decision and returns evidence.
It is not a processor for GMM and cannot authorize or settle alone.

## Configuration

The Render host adapter exposes PayPal only when all four required values are present:

| Environment variable | Purpose |
| --- | --- |
| `GMM_SECRET_RETRIEVAL_ENDPOINT` / `GMM_SECRET_RETRIEVAL_IDENTITY` | Architecture 03: workload-identity secret retrieval (names only) |
| `PAYPAL_CREDENTIAL_REF` | Reference only; credential pair released short-lived by secret retrieval. No static secret env value — rejected if present |
| `PAYPAL_WEBHOOK_ID` | Webhook ID issued when the listener URL is registered in the PayPal app |
| `PAYPAL_SETTLEMENT_ACCOUNT_ID` | ID of the dedicated system-owned USD payout settlement counter-account |

Optional:

- `PAYPAL_ENVIRONMENT=sandbox` (default). Set to `live` only after sandbox verification and a separate go-live approval.
- The app must have Payouts API permission. An OAuth token alone does not prove that the app has payout permission; PayPal can reject the payout request if the permission/scope is absent.

Architecture 03 No Static Keys: never set a long-lived client-secret env value. Store the credential in the secret-retrieval service under PAYPAL_CREDENTIAL_REF; GMM retrieves it short-lived with its dynamic workload identity, caches in memory only, and rotates on expiry.

Set `PAYPAL_SETTLEMENT_ACCOUNT_ID` to a dedicated account ID (for example, `gmm-paypal-payout-clearing`). The existing startup provisioning step creates it as a zero-balance, system-owned `paypal_payout_clearing` USD account if it does not exist; if an existing account with that ID has different ownership/type/currency/status, startup fails closed. It is checked before a payout intent is created and again by the ledger when settlement is posted. Provisioning does not add funds.

## Funding boundary

The GMM ledger reservation authorizes and holds the GMM source balance. **It does not fund the PayPal Business account.** PayPal Payouts draws on the PayPal Business account's available funding. The PayPal account must have sufficient available funds before payouts are sent. Keep the GMM PayPal settlement account reconciled to the PayPal funding/settlement records; do not treat a GMM ledger balance as proof that PayPal has cash.

The current GMM ledger schema is USD-only, so this first integration submits USD payouts. PayPal supports local-currency payouts in supported markets, but GMM multi-currency ledger accounting is not enabled by this change. Recipient availability and payout timing remain subject to PayPal country, account, and compliance requirements.

## API

All owner endpoints require the existing Superwoman bearer session.

### Create payout intent

`POST /v1/superwoman/paypal-payouts`

Headers:

- `Authorization: Bearer <owner-session>`
- `Idempotency-Key: <unique key, at least 16 characters>`

JSON body:

```json
{
  "source_account_id": "GMM_SOURCE_ACCOUNT_ID",
  "recipient_type": "EMAIL",
  "receiver": "recipient@example.com",
  "purpose": "REBATES",
  "recipient_consent_reference": "CONSENT_RECORD_OR_EVIDENCE_ID",
  "amount_minor": 1250,
  "currency": "USD"
}
```

`recipient_type` currently supports `EMAIL` and E.164 `PHONE`. PayPal Sandbox does not support the `PHONE` recipient type, so use an email recipient for sandbox tests. `purpose` is required and must be one of PayPal's purpose codes: `AWARDS`, `PRIZES`, `DONATIONS`, `GOODS`, `SERVICES`, `REBATES`, `CASHBACK`, `DISCOUNTS`, or `NON_GOODS_OR_SERVICES`; choose the code that accurately describes the actual payment. `recipient_consent_reference` is retained in the GMM transfer record as the operator-supplied reference to evidence that the recipient opted in. The app checks that a reference is supplied but does not independently authenticate the underlying consent document. Local validation checks the recipient identifier's shape; it does not claim that the PayPal account exists. PayPal's item status is authoritative for eligibility and completion.

### Deliver payout

`POST /v1/superwoman/paypal-payouts/deliver`

```json
{ "transfer_id": "GMM_TRANSFER_ID" }
```

This executes the existing GMM authorization and reservation flow, then submits one PayPal payout item. Repeating the call does not blindly resubmit a transfer. If the submission outcome is ambiguous, the adapter recovers the original PayPal batch using the stable sender batch ID and PayPal idempotency key. That recovery is limited to 29 days, inside PayPal's 30-day duplicate-protection window; older ambiguous transfers remain held for manual review and are never blindly resubmitted.

### Read payout

`GET /v1/superwoman/paypal-payouts?transfer_id=<GMM_TRANSFER_ID>`

### PayPal webhook listener

Register this HTTPS listener URL in the PayPal REST app:

`https://superwoman-gmm-api.onrender.com/v1/superwoman/webhooks/paypal`

Subscribe to these payout events:

- `PAYMENT.PAYOUTSBATCH.DENIED`
- `PAYMENT.PAYOUTSBATCH.PROCESSING`
- `PAYMENT.PAYOUTSBATCH.SUCCESS`
- `PAYMENT.PAYOUTS-ITEM.BLOCKED`
- `PAYMENT.PAYOUTS-ITEM.CANCELED`
- `PAYMENT.PAYOUTS-ITEM.FAILED`
- `PAYMENT.PAYOUTS-ITEM.HELD`
- `PAYMENT.PAYOUTS-ITEM.REFUNDED`
- `PAYMENT.PAYOUTS-ITEM.RETURNED`
- `PAYMENT.PAYOUTS-ITEM.SUCCEEDED`
- `PAYMENT.PAYOUTS-ITEM.UNCLAIMED`

The listener verifies PayPal's transmission signature against the original raw request body, records the event ID in the durable webhook inbox, and queries PayPal for the bound batch/item status before changing the ledger. Webhook content alone never settles a payout. The current Render web service is on the Free compute plan, which spins down after 15 minutes idle and can take about a minute to wake. Move the API to an always-on paid instance before live payouts so webhook delivery and reconciliation do not depend on cold starts.

## Ledger and status rules

- GMM authorizes the transfer and reserves funds before provider submission.
- A provider timeout or uncertain response remains `ambiguous`; the reservation is not released.
- `PENDING`, `PROCESSING`, `ONHOLD`, and `UNCLAIMED` remain processing; funds remain reserved.
- A matching PayPal item `SUCCESS` is the only payout-item state that settles the GMM transfer. PayPal item fees are retained in the verified status evidence; this first version does not automatically post a separate GMM fee-expense journal, so reconcile those fees to the PayPal account before live operations.
- A definitive pre-settlement `FAILED`, `BLOCKED`, `CANCELED`, `RETURNED`, or `REFUNDED` result releases the reservation.
- A return/refund/reversal reported after GMM already marked a payout settled is recorded as a terminal-status conflict for manual ledger review. This version does not automatically reverse a previously posted settlement.

The PayPal UK terms describe Payouts as a service for large-scale, multiple, bulk, or recurring business payouts; they direct one-off payments to other PayPal services. This GMM endpoint creates one PayPal item per GMM transfer, so use it only as part of an approved bulk/recurring payout programme—not for isolated one-off transfers. The terms also require each recipient to have opted in to receive the payout and related email/text contact, and require the sender's recipient details to have been provided by that recipient. The UK terms restrict certain uses (including payroll, family/friends transfers, and merchant purchases). Confirm that the actual GMM payout purpose and recipient-consent process fit PayPal's current terms before going live.

## Official PayPal references

- [Send payouts with the Payouts API](https://developer.paypal.com/api/payouts)
- [Payouts webhook event names](https://developer.paypal.com/payouts/webhooks/)
- [Integrate PayPal webhooks and verify signatures](https://developer.paypal.com/api/rest/webhooks/rest/)
- [PayPal Payouts Terms and Conditions (UK)](https://www.paypal.com/uk/legalhub/paypal/paypal-payouts-agreement)
