import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { GmmCapabilityEngine } from '../src/capability-engine.js';
import {
  WorkloadSecretSession, validateNoStaticKeysConfig,
  staticCredentialEnvNamesPresent, noStaticKeysReport,
} from '../src/no-static-keys.js';
import {
  NO_PAYMENT_PROCESSOR, assertGmmDecision,
  validatePayPalConfig, validateIncreaseConfig,
  PayPalPayoutsAdapter, IncreaseCapabilityAdapter, capabilitySourcesReport,
} from '../src/capability-sources.js';
import { CAPABILITY_120_MAP, assertCapability120Coverage, capability120Report }
  from '../src/capability-map-120.js';

// TEST-ONLY doubles, labeled. No real credential, money, or card.
const retrievalEnv = {
  GMM_SECRET_RETRIEVAL_ENDPOINT: 'https://secrets.example.test/retrieve',
  GMM_SECRET_RETRIEVAL_IDENTITY: 'gmm-station-workload-test',
};
const paypalEnv = {
  ...retrievalEnv, PAYPAL_CREDENTIAL_REF: 'paypal-ref-test',
  PAYPAL_WEBHOOK_ID: 'wh-test', PAYPAL_SETTLEMENT_ACCOUNT_ID: 'clearing-test',
  PAYPAL_BUSINESS_ACCOUNT_REF: 'biz-test', PAYPAL_ENVIRONMENT: 'sandbox',
};
const increaseEnv = {
  ...retrievalEnv, INCREASE_CREDENTIAL_REF: 'increase-ref-test',
  INCREASE_ACCOUNT_ID: 'account_test_1', INCREASE_ENTITY_ID: 'entity_test_1',
  INCREASE_WEBHOOK_SECRET_REF: 'wh-ref-test', INCREASE_ENVIRONMENT: 'sandbox',
};
const decision = (intentId, amountMinor) => ({
  decidedBy: 'gmm_superwoman', orchestration: 'inside_gmm',
  intentId, amountMinor, authorizationState: 'authorized_reserved',
});

test('02: GMM decides/orchestrates; sources are pathways, never processors', () => {
  assert.equal(NO_PAYMENT_PROCESSOR.orchestration_owner, 'gmm_superwoman_capability_engine');
  assert.equal(NO_PAYMENT_PROCESSOR.balance_truth, 'gmm_ledger');
  assert.equal(NO_PAYMENT_PROCESSOR.source_is_processor, false);
  assert.equal(NO_PAYMENT_PROCESSOR.source_can_authorize, false);
  assert.equal(NO_PAYMENT_PROCESSOR.source_can_settle_alone, false);
  assert.equal(NO_PAYMENT_PROCESSOR.third_party_fallback_dependence, false);
  assert.throws(() => assertGmmDecision(null, { intentId: 'i1', amountMinor: 100 }),
    /GMM_DECISION_ENVELOPE_REQUIRED/);
  assert.throws(() => assertGmmDecision(
    { decidedBy: 'paypal', orchestration: 'inside_gmm', intentId: 'i1', amountMinor: 100, authorizationState: 'authorized_reserved' },
    { intentId: 'i1', amountMinor: 100 }), /GMM_DECISION_ENVELOPE_REQUIRED/);
  assert.ok(assertGmmDecision(decision('i1', 100), { intentId: 'i1', amountMinor: 100 }));
  const report = capabilitySourcesReport({ env: {} });
  assert.equal(report.no_payment_processor.orchestration_owner, 'gmm_superwoman_capability_engine');
});

test('02: source adapters reject submission without a GMM decision envelope', async () => {
  const session = { async getSourceCredential() { return { client_id: 't', client_secret: 's' }; } };
  const fetchImpl = async () => { throw new Error('must not be called'); };
  const pp = new PayPalPayoutsAdapter({ env: paypalEnv, fetchImpl, secretSession: session });
  await assert.rejects(() => pp.submitPayout({
    intentId: 'i1', amountMinor: 100, recipientType: 'EMAIL',
    receiver: 'a@b.co', purpose: 'SERVICES', consentReference: 'c1',
  }), /GMM_DECISION_ENVELOPE_REQUIRED/);
  const incSession = { async getSourceCredential() { return { api_key: 't' }; } };
  const inc = new IncreaseCapabilityAdapter({ env: increaseEnv, fetchImpl, secretSession: incSession });
  await assert.rejects(() => inc.submitAchTransfer({
    intentId: 'i2', amountMinor: 100, externalAccountId: 'ext-1',
  }), /GMM_DECISION_ENVELOPE_REQUIRED/);
  await assert.rejects(() => inc.createCard({ cardRef: 'c1', nameOnCard: 'L' }),
    /GMM_DECISION_ENVELOPE_REQUIRED/);
});

test('02: engine routing decision inside GMM; processor pathway refused; source evidence alone cannot settle', async () => {
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store);
  assert.throws(() => new GmmCapabilityEngine({
    ledger, store, deliveryPathway: { role: 'payment_processor', submit: async () => ({}) },
  }), /PAYMENT_PROCESSOR_PATHWAY_FORBIDDEN/);
  const seen = [];
  const pathway = { // TEST-ONLY pathway double
    role: 'capability_source_destination_pathway_execute_bound_instruction_return_evidence_only',
    orchestration_owner: 'gmm_superwoman_capability_engine',
    async submit(instruction) { seen.push(instruction); return { providerReference: 'ref-test-1' }; },
  };
  const e = new GmmCapabilityEngine({ ledger, store, deliveryPathway: pathway });
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-0203-0001' });
  // Source evidence alone, before any GMM dispatch, settles nothing.
  await assert.rejects(() => e.applyDeliveryEvidence({
    intentId: 'nope',
    evidence: { verified: true, evidenceReference: 'ev', transferId: 'nope', providerReference: 'r', amountMinor: 1, status: 'settled' },
  }), /INTENT_NOT_FOUND/);
  await e.fundFromStation({
    stationId: 1, accountId: a.accountId, amountMinor: 5000, reference: 'arm-0203',
    evidence: { verified: true, evidenceReference: 'ev-arm', stationId: 1, amountMinor: 5000, reference: 'arm-0203' },
    idempotencyKey: 'fund-0203-0001',
  });
  const intent = await e.authorizeSend({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 1000,
    consentReference: 'consent-0203', idempotencyKey: 'send-0203-0001',
  });
  assert.equal(intent.orchestration_owner, 'gmm_superwoman_capability_engine');
  const submitted = await e.executeSend({
    intentId: intent.intentId,
    destination: { kind: 'external_bank', source: 'increase', externalAccountId: 'ext-1' },
  });
  assert.equal(submitted.routingDecision.decidedBy, 'gmm_superwoman');
  assert.equal(submitted.routingDecision.balanceTruth, 'gmm_ledger');
  assert.equal(seen[0].decision.decidedBy, 'gmm_superwoman');
  assert.equal(seen[0].decision.authorizationState, 'authorized_reserved');
  assert.equal(submitted.settlement_confirmed, false);
  const inspect = e.inspect();
  assert.equal(inspect.no_payment_processor.source_can_settle_alone, false);
  assert.equal(inspect.no_static_keys.static_credential_config, 'rejected');
});

test('03: static credential config rejected everywhere; names only in reports', () => {
  const dirty = { ...paypalEnv, PAYPAL_CLIENT_SECRET: 'never-real-value' };
  assert.deepEqual(staticCredentialEnvNamesPresent(dirty), ['PAYPAL_CLIENT_SECRET']);
  assert.equal(validatePayPalConfig(dirty).configured, false);
  assert.ok(validatePayPalConfig(dirty).invalid.includes('STATIC_CREDENTIAL_FORBIDDEN:PAYPAL_CLIENT_SECRET'));
  assert.equal(JSON.stringify(validatePayPalConfig(dirty)).includes('never-real-value'), false);
  const dirtyInc = { ...increaseEnv, INCREASE_API_KEY: 'never-real-key' };
  assert.equal(validateIncreaseConfig(dirtyInc).configured, false);
  assert.equal(JSON.stringify(validateIncreaseConfig(dirtyInc)).includes('never-real-key'), false);
  assert.equal(validateNoStaticKeysConfig(retrievalEnv).configured, true);
  assert.equal(validateNoStaticKeysConfig(dirty).configured, false);
  assert.equal(JSON.stringify(noStaticKeysReport(dirty)).includes('never-real-value'), false);
  assert.throws(() => new WorkloadSecretSession({ env: dirty, fetchImpl: async () => {} }),
    /STATIC_CREDENTIAL_CONFIG_FORBIDDEN/);
  assert.throws(() => new PayPalPayoutsAdapter({ env: dirty, fetchImpl: async () => {} }),
    /PAYPAL_NOT_CONFIGURED/);
});

test('03: short-lived retrieval session: workload assertion, cache, expiry, rotation, long-lived refused', async () => {
  let now = 1_700_000_000_000;
  let retrievals = 0;
  const fetchImpl = async (url, opts) => {
    retrievals += 1;
    assert.equal(url, retrievalEnv.GMM_SECRET_RETRIEVAL_ENDPOINT);
    assert.ok(opts.headers['x-gmm-workload-assertion']);
    assert.ok(opts.headers['x-gmm-workload-fingerprint']);
    const body = JSON.parse(opts.body);
    assert.equal(body.credential_ref, 'paypal-ref-test');
    assert.ok(body.requested_ttl_seconds <= 900);
    return { ok: true, status: 200, json: async () => ({
      credential: { client_id: 'test-client', client_secret: 'short-lived-test-value' },
      expires_in: 300, rotation_id: `rot-${retrievals}`,
    }) };
  };
  const session = new WorkloadSecretSession({
    env: retrievalEnv, fetchImpl, clock: () => now,
  });
  const first = await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'paypal-ref-test', audience: 'paypal-oauth',
  });
  assert.equal(first.client_id, 'test-client');
  await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'paypal-ref-test', audience: 'paypal-oauth',
  });
  assert.equal(retrievals, 1); // cached in memory only
  assert.equal(JSON.stringify(session.inspect()).includes('short-lived-test-value'), false);
  now += 280_000; // inside 30s pre-expiry window -> re-retrieve (rotation)
  await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'paypal-ref-test', audience: 'paypal-oauth',
  });
  assert.equal(retrievals, 2);
  const fp = session.inspect().workload_fingerprint;
  session.rotate();
  assert.notEqual(session.inspect().workload_fingerprint, fp);
  assert.equal(session.inspect().cached_credentials, 0);
  const longLived = new WorkloadSecretSession({
    env: retrievalEnv, clock: () => now,
    fetchImpl: async () => ({ ok: true, status: 200,
      json: async () => ({ credential: { api_key: 'x' }, expires_in: 86400 }) }),
  });
  await assert.rejects(() => longLived.getSourceCredential({
    source: 'increase', credentialRef: 'increase-ref-test',
  }), /TOO_LONG_LIVED/);
});

test('15: arms/stations are workers USING passive-income architecture: intake, Superwoman check, bound-evidence credit, per-arm report', async () => {
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store);
  const e = new GmmCapabilityEngine({ ledger, store });
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-arm-0001' });
  const intake = e.registerPassiveIncomeIntake({
    stationId: 5, accountId: a.accountId, amountMinor: 1234,
    reference: 'cashback-arm-1', sourceDescription: 'cashback opportunity',
    cadence: 'weekly', idempotencyKey: 'intake-arm-0001',
  });
  assert.equal(intake.armName, 'Cashback Station');
  assert.equal(intake.credited, false);
  assert.equal((await e.balance(a.accountId)).postedMinor, 0); // memorandum only
  const checkedNoEvidence = await e.superwomanCheckPassiveIncome({
    intakeId: intake.intakeId, checkedBy: 'superwoman',
  });
  assert.equal(checkedNoEvidence.credited, false);
  assert.equal((await e.balance(a.accountId)).postedMinor, 0);
  const credited = await e.superwomanCheckPassiveIncome({
    intakeId: intake.intakeId, checkedBy: 'superwoman',
    evidence: { verified: true, evidenceReference: 'ev-cashback-1',
      stationId: 5, amountMinor: 1234, reference: 'cashback-arm-1' },
  });
  assert.equal(credited.state, 'credited_inside_account');
  assert.equal(credited.reconciled, true);
  assert.equal((await e.balance(a.accountId)).availableMinor, 1234);
  const report = e.passiveIncomeReport();
  assert.equal(report.arms.length, 15);
  assert.equal(report.totals.creditedInsideAccountMinor, 1234);
  assert.equal(report.invented_income, false);
  assert.match(report.arms_model, /workers_using_passive_income_architecture_not_contained_in_a_slot/);
  assert.equal(report.arms[4].armName, 'Cashback Station');
  assert.equal(e.inspect().passiveIncome.totals.intakes, 1);
});

test('120 map: 02, 03 and 15 placed in multiple places', () => {
  const coverage = assertCapability120Coverage();
  assert.ok(coverage.architecture_02_placements >= 50, coverage.architecture_02_placements);
  assert.ok(coverage.architecture_03_placements >= 50, coverage.architecture_03_placements);
  for (const c of CAPABILITY_120_MAP) assert.ok(c.placements.length >= 2, `#${c.id}`);
  const report = capability120Report({ env: {} });
  assert.ok(report.architecture_02_no_payment_processor.placements >= 50);
  assert.ok(report.architecture_03_no_static_keys.placements >= 50);
  assert.ok(report.architecture_15_passive_income_arms.placements >= 30);
  assert.equal(report.architecture_15_passive_income_arms.invented_income, false);
  assert.equal(JSON.stringify(report).includes('test-secret'), false);
});
