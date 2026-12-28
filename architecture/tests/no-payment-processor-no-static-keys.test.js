import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  validateNoStaticKeysConfig, noStaticKeysReport,
  WorkloadSecretSession, InternalSecretRetrievalService,
  createInternalSecretRetrievalService, CREDENTIAL_REFERENCE_MAP,
  SECRET_RETRIEVAL_ENV_REQUIREMENTS,
} from '../src/no-static-keys.js';
import {
  NO_PAYMENT_PROCESSOR, capabilitySourcesReport,
  validateWelcomeConfig, validatePayPalConfig, validateIncreaseConfig,
  PayPalPayoutsAdapter, IncreaseCapabilityAdapter,
} from '../src/capability-sources.js';
import { GmmInternalCapabilityArchitecture, IncreaseCapabilityArchitecture }
  from '../src/increase-capabilities.js';

test('no payment processor, no third parties: Welcome external bank, destinations only', () => {
  assert.equal(NO_PAYMENT_PROCESSOR.performed_inside_gmm, true);
  assert.equal(NO_PAYMENT_PROCESSOR.external_bank, 'welcome');
  assert.deepEqual(NO_PAYMENT_PROCESSOR.third_parties, []);
  assert.equal(NO_PAYMENT_PROCESSOR.destination_is_processor, false);
  const report = capabilitySourcesReport({ env: {} });
  assert.equal(report.external_bank, 'welcome');
  assert.equal(report.destinations_only, true);
  assert.equal(report.no_static_keys.secret_retrieval, false);
  assert.equal(report.no_static_keys.configured, true);
});

test('secret retrieval is removed: stubs refuse, hold nothing, call nothing', () => {
  assert.throws(() => new WorkloadSecretSession({ env: {} }),
    /SECRET_RETRIEVAL_REMOVED/);
  const service = createInternalSecretRetrievalService({ env: {
    GMM_PAYPAL_LIVE_CLIENT_SECRET: 'never-released' } });
  assert.ok(service instanceof InternalSecretRetrievalService);
  const r = service.handle({ headers: {}, rawBody: JSON.stringify({
    source: 'paypal_business_account', credential_ref: 'gmm-paypal-live',
    identity_ref: 'gmm-station-live' }) });
  assert.equal(r.status, 410);
  assert.equal(JSON.stringify(r).includes('never-released'), false);
  assert.equal(service.inspect().releases, 0);
  assert.deepEqual(CREDENTIAL_REFERENCE_MAP, {});
  assert.deepEqual(SECRET_RETRIEVAL_ENV_REQUIREMENTS, []);
});

test('removed adapters cannot be constructed; configs never configured', () => {
  assert.throws(() => new PayPalPayoutsAdapter({ env: {} }), /PAYPAL_REMOVED/);
  assert.throws(() => new IncreaseCapabilityAdapter({ env: {} }), /INCREASE_REMOVED/);
  for (const validate of [validatePayPalConfig, validateIncreaseConfig]) {
    const c = validate({ PAYPAL_CREDENTIAL_REF: 'x', INCREASE_CREDENTIAL_REF: 'x' });
    assert.equal(c.configured, false);
    assert.equal(c.removed, true);
  }
});

test('static/third-party env presence fails closed everywhere, values never shown', () => {
  const dirty = { GMM_WORKLOAD_IDENTITY: 'never-real-value',
    UNIT_WEBHOOK_SECRET: 'never-real-value',
    GMM_WELCOME_WIRE_SIGNING_KEY: 'never-real-value' };
  for (const report of [validateNoStaticKeysConfig(dirty),
    noStaticKeysReport(dirty), validateWelcomeConfig(dirty),
    capabilitySourcesReport({ env: dirty })]) {
    assert.equal(JSON.stringify(report).includes('never-real-value'), false);
  }
  assert.equal(validateNoStaticKeysConfig(dirty).configured, false);
  assert.equal(validateWelcomeConfig(dirty).configured, false);
});

test('internal capability architecture is GMM-only, legacy name is an alias', () => {
  assert.equal(IncreaseCapabilityArchitecture, GmmInternalCapabilityArchitecture);
  const dep = {};
  const arch = new GmmInternalCapabilityArchitecture({
    accounts: dep, ledger: dep, transfers: dep, authorization: dep,
    webhooks: dep, reconciliation: dep, recovery: dep });
  const info = arch.inspect();
  assert.equal(info.architecture, 'GMM_INTERNAL_CAPABILITIES');
  assert.equal(info.external_bank, 'welcome');
  assert.equal(info.third_party_dependency, false);
  assert.equal(info.destinations_only, true);
  assert.throws(() => new GmmInternalCapabilityArchitecture({}),
    /GMM_INTERNAL_CAPABILITY_ACCOUNTS_REQUIRED/);
});

test('env contract and render blueprint carry no third-party/static names', () => {
  const envExample = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
  const render = readFileSync(new URL('../../render.yaml', import.meta.url), 'utf8');
  const envNames = [...envExample.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(m => m[1]);
  const renderNames = [...render.matchAll(/- key: ([A-Z][A-Z0-9_]*)/g)].map(m => m[1]);
  const forbidden = /^(PAYPAL|INCREASE|UNIT|STRIPE)_|_API_KEY$|_CLIENT_SECRET$|_BEARER_TOKEN$|_SIGNING_KEY$|SECRET_RETRIEVAL|_ISSUER(_|$)|^GMM_WORKLOAD_IDENTITY$|^GMM_PROCESSOR_|^GMM_SPONSOR_/;
  for (const n of [...envNames, ...renderNames]) {
    assert.equal(forbidden.test(n), false, n);
  }
  assert.ok(envNames.includes('GMM_WORKLOAD_TRUSTED_FINGERPRINTS'));
  assert.ok(renderNames.includes('GMM_WORKLOAD_TRUSTED_FINGERPRINTS'));
  assert.ok(envNames.includes('GMM_WELCOME_EVIDENCE_APPROVER_URL'));
});
