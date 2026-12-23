import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePayPalConfig, validatePayPalRecipient, PayPalPayoutsAdapter,
  PayPalCapability, bindPayPalSettlementEvidence,
  validateIncreaseConfig, IncreaseCapabilityAdapter, IncreaseCapability,
  bindIncreaseSettlementEvidence, capabilitySourcesReport,
  reconcileAndStampReceipt, PAYPAL_ENV_REQUIREMENTS, INCREASE_ENV_REQUIREMENTS,
} from '../src/capability-sources.js';
import {
  CAPABILITY_120_MAP, assertCapability120Coverage, capability120Report,
} from '../src/capability-map-120.js';

// TEST-ONLY doubles, labeled. Never production, never a real integration.
// Architecture 03: no static secret/API-key env values. Credential
// REFERENCES only; short-lived payloads come from a labeled test-double
// secret session (workload-identity retrieval in production).
const retrievalEnv = {
  GMM_SECRET_RETRIEVAL_ENDPOINT: 'https://secrets.example.test/retrieve',
  GMM_SECRET_RETRIEVAL_IDENTITY: 'gmm-station-workload-test',
};
const paypalEnv = {
  ...retrievalEnv, PAYPAL_CREDENTIAL_REF: 'paypal-credential-ref-test',
  PAYPAL_WEBHOOK_ID: 'wh-test', PAYPAL_SETTLEMENT_ACCOUNT_ID: 'gmm-paypal-clearing',
  PAYPAL_BUSINESS_ACCOUNT_REF: 'paypal-biz-test', PAYPAL_ENVIRONMENT: 'sandbox',
};
const increaseEnv = {
  ...retrievalEnv, INCREASE_CREDENTIAL_REF: 'increase-credential-ref-test',
  INCREASE_ACCOUNT_ID: 'account_test_1',
  INCREASE_ENTITY_ID: 'entity_test_1', INCREASE_WEBHOOK_SECRET_REF: 'wh-secret-ref-test',
  INCREASE_ENVIRONMENT: 'sandbox',
};
// TEST-ONLY secret session double: returns short-lived payloads in memory.
function testSecretSession() {
  const calls = [];
  return { calls, async getSourceCredential({ source }) {
    calls.push(source);
    if (source === 'paypal_business_account') {
      return { client_id: 'test-client', client_secret: 'test-secret-never-real' };
    }
    return { api_key: 'test-key-never-real' };
  } };
}
const gmmDecision = (intentId, amountMinor) => ({
  decidedBy: 'gmm_superwoman', orchestration: 'inside_gmm',
  intentId, amountMinor, authorizationState: 'authorized_reserved',
});
function jsonFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url: String(url), opts });
    const data = handler(String(url), opts);
    return { ok: true, status: 200, json: async () => data };
  };
  fn.calls = calls; return fn;
}

test('PayPal: implemented, not configured/activated without env; fail closed', () => {
  const cap = new PayPalCapability({ env: {} });
  const r = cap.readiness();
  assert.equal(r.implemented, true); assert.equal(r.configured, false); assert.equal(r.activated, false);
  assert.ok(r.missing.some(m => m.startsWith('env:PAYPAL_CREDENTIAL_REF')));
  assert.throws(() => new PayPalPayoutsAdapter({ env: {} }), /PAYPAL_NOT_CONFIGURED/);
  assert.equal(validatePayPalConfig(paypalEnv).configured, true);
  assert.equal(validatePayPalConfig({ ...paypalEnv, PAYPAL_ENVIRONMENT: 'prod' }).configured, false);
  // Secret value never exposed in config report.
  assert.equal(JSON.stringify(validatePayPalConfig(paypalEnv)).includes('test-secret'), false);
});

test('PayPal recipient validation: shape + consent, no eligibility claim', () => {
  assert.equal(validatePayPalRecipient({ recipientType: 'EMAIL', receiver: 'a@b.co', purpose: 'SERVICES', consentReference: 'c1' }).valid, true);
  assert.equal(validatePayPalRecipient({ recipientType: 'EMAIL', receiver: 'nope', purpose: 'SERVICES', consentReference: 'c1' }).valid, false);
  assert.equal(validatePayPalRecipient({ recipientType: 'PHONE', receiver: '+15551234567', purpose: 'REBATES', consentReference: 'c1' }).valid, true);
  assert.equal(validatePayPalRecipient({ recipientType: 'EMAIL', receiver: 'a@b.co', purpose: 'X', consentReference: '' }).valid, false);
});

test('PayPal payout submit/status/webhook-verify via labeled test double; settlement bound only', async () => {
  const fetchImpl = jsonFetch((url, opts) => {
    if (url.endsWith('/v1/oauth2/token')) return { access_token: 'test-token', expires_in: 3600 };
    if (url.endsWith('/v1/payments/payouts')) {
      const body = JSON.parse(opts.body);
      assert.equal(body.sender_batch_header.sender_batch_id, 'gmm-intent-1');
      assert.equal(body.items[0].sender_item_id, 'intent-1');
      assert.equal(body.items[0].amount.value, '1.00');
      assert.equal(opts.headers['PayPal-Request-Id'], 'gmm-payout-intent-1');
      return { batch_header: { payout_batch_id: 'batch-test-1', batch_status: 'PENDING' } };
    }
    if (url.includes('/v1/payments/payouts/batch-test-1')) return {
      batch_header: { payout_batch_id: 'batch-test-1', batch_status: 'SUCCESS' },
      items: [{ payout_item_id: 'item-test-1', transaction_status: 'SUCCESS',
        payout_item: { sender_item_id: 'intent-1', amount: { value: '1.00', currency: 'USD' } } }],
    };
    if (url.endsWith('/v1/notifications/verify-webhook-signature')) return { verification_status: 'SUCCESS' };
    throw new Error(`unexpected ${url}`);
  });
  const adapter = new PayPalPayoutsAdapter({ env: paypalEnv, fetchImpl, secretSession: testSecretSession() });
  const submitted = await adapter.submit({
    intentId: 'intent-1', amountMinor: 100, decision: gmmDecision('intent-1', 100),
    destination: { recipientType: 'EMAIL', receiver: 'a@b.co', purpose: 'SERVICES', consentReference: 'c1' },
  });
  assert.equal(submitted.providerReference, 'batch-test-1');
  assert.equal(submitted.settlement_confirmed, false);
  const batch = await adapter.getPayoutBatch('batch-test-1');
  const evidence = bindPayPalSettlementEvidence({
    intentId: 'intent-1', payoutBatchId: 'batch-test-1', amountMinor: 100, item: batch.items[0],
  });
  assert.equal(evidence.verified, true); assert.equal(evidence.status, 'settled');
  const unbound = bindPayPalSettlementEvidence({
    intentId: 'other', payoutBatchId: 'batch-test-1', amountMinor: 100, item: batch.items[0],
  });
  assert.equal(unbound.verified, false);
  const wh = await adapter.verifyWebhookSignature({ headers: {}, event: { id: 'ev1' } });
  assert.equal(wh.verified, true);
  const receipt = await reconcileAndStampReceipt({ evidence, reconcile: async () => {} });
  assert.equal(receipt.receipt_stamped, 'last_after_reconciliation');
  const cap = new PayPalCapability({ env: paypalEnv, adapter });
  assert.equal(cap.readiness().configured, true);
  assert.equal(cap.readiness().activated, false);
  assert.equal(cap.readiness({
    activationEvidence: { verified: true, evidenceReference: 'ev-pp', source: 'paypal_business_account' },
  }).activated, true);
});

test('Increase: implemented, not configured/activated without env; fail closed', () => {
  const cap = new IncreaseCapability({ env: {} });
  const r = cap.readiness();
  assert.equal(r.implemented, true); assert.equal(r.configured, false);
  assert.equal(r.activated, false); assert.equal(r.card_activated, false);
  assert.throws(() => new IncreaseCapabilityAdapter({ env: {} }), /INCREASE_NOT_CONFIGURED/);
  assert.equal(validateIncreaseConfig(increaseEnv).configured, true);
  assert.equal(JSON.stringify(validateIncreaseConfig(increaseEnv)).includes('test-key'), false);
});

test('Increase account/funding/ACH/card via labeled test double; settlement bound only', async () => {
  const fetchImpl = jsonFetch((url, opts) => {
    if (url.endsWith('/accounts/account_test_1')) return {
      id: 'account_test_1', status: 'open', entity_id: 'entity_test_1',
      routing_number: '091311229', account_number: '1234567890', available_balance: 5000,
    };
    if (url.endsWith('/ach_transfers') && opts.method === 'POST') {
      const body = JSON.parse(opts.body);
      assert.equal(body.account_id, 'account_test_1'); assert.equal(body.amount, 100);
      return { id: 'ach_test_1', status: 'pending_approval', amount: 100 };
    }
    if (url.endsWith('/ach_transfers/ach_test_1')) return { id: 'ach_test_1', status: 'settled', amount: 100 };
    if (url.endsWith('/cards') && opts.method === 'POST') return { id: 'card_test_1', status: 'active', last4: '4242' };
    if (url.endsWith('/cards/card_test_1') && opts.method === 'PATCH') return { id: 'card_test_1', status: 'disabled' };
    if (url.endsWith('/cards/card_test_1')) return { id: 'card_test_1', status: 'active', last4: '4242' };
    throw new Error(`unexpected ${url} ${opts.method}`);
  });
  const adapter = new IncreaseCapabilityAdapter({ env: increaseEnv, fetchImpl, secretSession: testSecretSession() });
  const account = await adapter.getAccount();
  assert.equal(account.accountNumberLast4, '7890');
  const funding = await adapter.verifyFunding();
  assert.equal(funding.verified, true); assert.equal(funding.externallyVerifiedMinor, 5000);
  const submitted = await adapter.submit({
    intentId: 'intent-2', amountMinor: 100, decision: gmmDecision('intent-2', 100),
    destination: { externalAccountId: 'external_account_test_1' },
  });
  assert.equal(submitted.providerReference, 'ach_test_1');
  assert.equal(submitted.settlement_confirmed, false);
  const transfer = await adapter.getAchTransfer('ach_test_1');
  const evidence = bindIncreaseSettlementEvidence({
    intentId: 'intent-2', providerReference: 'ach_test_1', amountMinor: 100, transfer,
  });
  assert.equal(evidence.verified, true);
  assert.equal(bindIncreaseSettlementEvidence({
    intentId: 'intent-2', providerReference: 'ach_test_1', amountMinor: 999, transfer,
  }).verified, false);
  const card = await adapter.createCard({ cardRef: 'c1', nameOnCard: 'LILITH',
    decision: { decidedBy: 'gmm_superwoman', orchestration: 'inside_gmm', cardRef: 'c1' } });
  assert.equal(card.last4, '4242'); assert.equal(card.networkConfirmation, null);
  assert.equal((await adapter.setCardStatus({ cardToken: 'card_test_1', status: 'disabled' })).frozen, true);
  const cap = new IncreaseCapability({ env: increaseEnv, adapter });
  assert.equal(cap.readiness().configured, true);
  assert.equal(cap.readiness().activated, false);
  const ready = cap.readiness({
    activationEvidence: { verified: true, evidenceReference: 'ev-inc', source: 'increase' },
    cardNetworkConfirmation: { verified: true, evidenceReference: 'ev-net', cardRef: 'c1' },
    cardRef: 'c1',
  });
  assert.equal(ready.activated, true); assert.equal(ready.card_activated, true);
});

test('120 capabilities: coverage, multiple placements, sources, truthful destinations', () => {
  const coverage = assertCapability120Coverage();
  assert.equal(coverage.total, 120);
  assert.ok(coverage.multi_placement >= 100, `multi=${coverage.multi_placement}`);
  for (const c of CAPABILITY_120_MAP) assert.ok(c.placements.length >= 2, `#${c.id}`);
  const report = capability120Report({ env: {} });
  assert.equal(report.total, 120);
  const dest = Object.fromEntries(report.destinations_36_43.map(d => [d.id, d]));
  assert.ok(dest[36].sources.includes('increase') && dest[36].sources.includes('paypal'));
  assert.equal(dest[43].state, 'performed_inside_gmm');
  for (const id of [37, 39, 40, 41, 42]) assert.equal(dest[id].state, 'represented_not_operational', `#${id}`);
  const configured = capability120Report({ env: { ...paypalEnv, ...increaseEnv } });
  assert.ok(configured.configured_not_activated > 0);
  assert.equal(configured.activated_bound_evidence, 0);
  const sources = capabilitySourcesReport({ env: {} });
  assert.equal(sources.any_sending_activated, false);
  assert.equal(sources.sending.paypal.implemented, true);
  assert.equal(sources.sending.increase_ach.implemented, true);
  assert.ok(PAYPAL_ENV_REQUIREMENTS.length >= 5 && INCREASE_ENV_REQUIREMENTS.length >= 4);
});
