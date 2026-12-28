import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_PAYMENT_PROCESSOR, assertGmmDecision,
  validateWelcomeConfig, validateDestinationRecipient,
  bindWelcomeSettlementEvidence, WelcomeCapability, capabilitySourcesReport,
  validatePayPalConfig, validateIncreaseConfig,
  PayPalPayoutsAdapter, IncreaseCapabilityAdapter,
  PayPalCapability, IncreaseCapability,
  bindPayPalSettlementEvidence, bindIncreaseSettlementEvidence,
  reconcileAndStampReceipt,
} from '../src/capability-sources.js';

const decision = { decidedBy: 'gmm_superwoman', orchestration: 'inside_gmm',
  intentId: 't1', amountMinor: 500, authorizationState: 'authorized_reserved' };

test('Welcome is the external bank; destinations only; no third parties', () => {
  assert.equal(NO_PAYMENT_PROCESSOR.external_bank, 'welcome');
  assert.deepEqual(NO_PAYMENT_PROCESSOR.third_parties, []);
  assert.equal(NO_PAYMENT_PROCESSOR.destination_can_authorize, false);
  assert.equal(NO_PAYMENT_PROCESSOR.destination_can_settle_alone, false);
  const config = validateWelcomeConfig({});
  assert.equal(config.configured, true);
  assert.deepEqual(config.missing_env_names, []);
  assert.equal(validateWelcomeConfig(
    { GMM_WELCOME_EVIDENCE_APPROVER_URL: 'http://x.example' }).configured, false);
  assert.equal(validateWelcomeConfig(
    { GMM_WELCOME_EVIDENCE_APPROVER_URL: 'https://x.example/approve' }).configured, true);
});

test('any third-party/static name fails Welcome closed, names only', () => {
  const dirty = { PAYPAL_CLIENT_SECRET: 'never-real', UNIT_API_TOKEN: 'never-real',
    INCREASE_API_KEY: 'never-real', GMM_WORKLOAD_IDENTITY: 'never-real',
    GMM_CARD_ISSUER_API_BASE_URL: 'https://x.example' };
  const config = validateWelcomeConfig(dirty);
  assert.equal(config.configured, false);
  for (const n of Object.keys(dirty)) {
    assert.ok(config.forbidden_static_credentials_present.includes(n), n);
  }
  assert.equal(JSON.stringify(config).includes('never-real'), false);
});

test('destination recipient validation rejects provider/processor roles', () => {
  assert.equal(validateDestinationRecipient({ destinationKind: 'venmo',
    recipientReference: 'venmo:••1234', consentReference: 'c1' }).valid, true);
  assert.equal(validateDestinationRecipient({ destinationKind: 'bank',
    recipientReference: 'bank:••1234', consentReference: 'c1' }).valid, true);
  assert.equal(validateDestinationRecipient({ destinationKind: 'paypal',
    recipientReference: 'x', consentReference: 'c1' }).valid, false);
  assert.equal(validateDestinationRecipient({ destinationKind: 'venmo',
    recipientReference: 'venmo:••1234', consentReference: 'c1',
    processor: 'someone' }).valid, false);
  assert.equal(validateDestinationRecipient({ destinationKind: 'venmo',
    recipientReference: '', consentReference: '' }).valid, false);
});

test('GMM decision envelope required; destination cannot authorize', () => {
  assert.equal(assertGmmDecision(decision, { intentId: 't1', amountMinor: 500 }).intentId, 't1');
  assert.throws(() => assertGmmDecision(null, { intentId: 't1', amountMinor: 500 }),
    /GMM_DECISION_ENVELOPE_REQUIRED/);
  assert.throws(() => assertGmmDecision(
    { ...decision, decidedBy: 'destination' }, { intentId: 't1', amountMinor: 500 }),
    /GMM_DECISION_ENVELOPE_REQUIRED/);
});

test('only bound Welcome evidence settles; receipt after reconciliation', async () => {
  const evidence = { status: 'settled', transferId: 't1', amountMinor: 500,
    welcomeReference: 'W-1', evidenceReference: 'ev-1' };
  const bound = bindWelcomeSettlementEvidence(
    { intentId: 't1', welcomeReference: 'W-1', amountMinor: 500, evidence });
  assert.equal(bound.verified, true);
  assert.equal(bound.source, 'welcome_external_bank');
  assert.equal(bindWelcomeSettlementEvidence(
    { intentId: 't1', welcomeReference: 'W-1', amountMinor: 501, evidence }).verified, false);
  assert.equal(bindWelcomeSettlementEvidence(
    { intentId: 't1', welcomeReference: 'W-2', amountMinor: 500, evidence }).verified, false);
  assert.equal(bindWelcomeSettlementEvidence({ intentId: 't1',
    welcomeReference: 'W-1', amountMinor: 500,
    evidence: { ...evidence, status: 'processing' } }).status, 'processing');
  const noReconcile = await reconcileAndStampReceipt({ evidence: bound });
  assert.equal(noReconcile.receipt_stamped, null);
  let reconciled = false;
  const done = await reconcileAndStampReceipt({ evidence: bound,
    reconcile: async () => { reconciled = true; } });
  assert.equal(reconciled, true);
  assert.equal(done.receipt_stamped, 'last_after_reconciliation');
});

test('Welcome readiness: configured without env, activated only on bound evidence', () => {
  const cap = new WelcomeCapability({ env: {} });
  assert.equal(cap.readiness().configured, true);
  assert.equal(cap.readiness().activated, false);
  assert.equal(cap.readiness({ activationEvidence: { verified: true,
    evidenceReference: 'ev-w', source: 'welcome_external_bank' } }).activated, true);
  const report = capabilitySourcesReport({ env: {} });
  assert.equal(report.external_bank, 'welcome');
  assert.equal(report.destinations_only, true);
  assert.deepEqual(report.third_parties, []);
  assert.equal(report.any_sending_activated, false);
});

test('removed third parties fail closed and never dispatch', () => {
  assert.equal(validatePayPalConfig({}).configured, false);
  assert.equal(validatePayPalConfig({}).removed, true);
  assert.equal(validateIncreaseConfig({}).configured, false);
  assert.throws(() => new PayPalPayoutsAdapter({ env: {} }), /PAYPAL_REMOVED/);
  assert.throws(() => new IncreaseCapabilityAdapter({ env: {} }), /INCREASE_REMOVED/);
  assert.equal(new PayPalCapability({ env: {} }).readiness().activated, false);
  assert.equal(new IncreaseCapability({ env: {} }).readiness().card_activated, false);
  assert.equal(bindPayPalSettlementEvidence({}).verified, false);
  assert.equal(bindIncreaseSettlementEvidence({}).verified, false);
});
