import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateNoStaticKeysConfig, InternalSecretRetrievalService,
  createInternalSecretRetrievalService, WorkloadSecretSession,
  createDynamicWorkloadIdentity, isInternalSecretRetrievalEndpoint,
  resolveArchitecture03Env, ARCHITECTURE_03_DEFAULTS,
} from '../src/no-static-keys.js';
import { validateWelcomeConfig } from '../src/capability-sources.js';

// This file formerly tested internal secret retrieval. Retrieval is
// removed under Lilith's rule (no third parties, no static keys, no
// payment processor; Welcome is the external bank). These tests pin the
// removal: nothing is released to anybody, however well-formed the ask.
test('internal secret retrieval endpoint no longer exists', () => {
  assert.equal(isInternalSecretRetrievalEndpoint(
    'https://gmm-station.onrender.com/internal/secret-retrieval'), false);
  assert.deepEqual(ARCHITECTURE_03_DEFAULTS, {});
  assert.deepEqual(resolveArchitecture03Env({ A: '1' }), { A: '1' });
});

test('retrieval service refuses every request and releases nothing', () => {
  const id = createDynamicWorkloadIdentity();
  id.register();
  const service = new InternalSecretRetrievalService({ env: {
    GMM_PAYPAL_LIVE_CLIENT_ID: 'never-released',
    GMM_PAYPAL_LIVE_CLIENT_SECRET: 'never-released',
    GMM_SECRET_RETRIEVAL_IDENTITY: 'gmm-station-live' } });
  const body = JSON.stringify({ source: 'paypal_business_account',
    credential_ref: 'gmm-paypal-live', identity_ref: 'gmm-station-live' });
  const signed = id.signAssertion({ audience: 'gmm-secret-retrieval',
    destinationKind: 'paypal_business_account',
    transferId: 'gmm-paypal-live', payload: body });
  const r = service.handle({ rawBody: body, headers: {
    'x-gmm-workload-assertion': signed.assertion,
    'x-gmm-workload-public-key': signed.publicKey } });
  assert.equal(r.status, 410);
  assert.equal(r.body.error,
    'SECRET_RETRIEVAL_REMOVED_NO_THIRD_PARTIES_NO_STATIC_KEYS');
  assert.equal(JSON.stringify(r).includes('never-released'), false);
  assert.equal(service.inspect().releases, 0);
  id.deregister();
});

test('workload secret session cannot be constructed', () => {
  assert.throws(() => new WorkloadSecretSession({ env: {},
    fetchImpl: async () => { throw new Error('must not be called'); } }),
    /SECRET_RETRIEVAL_REMOVED/);
  assert.ok(createInternalSecretRetrievalService({}) instanceof InternalSecretRetrievalService);
});

test('architecture 03 needs no env; retrieval/static names fail closed', () => {
  assert.equal(validateNoStaticKeysConfig({}).configured, true);
  assert.deepEqual(validateNoStaticKeysConfig({}).missing_env_names, []);
  const dirty = { GMM_SECRET_RETRIEVAL_ENDPOINT: 'https://x.example/internal/secret-retrieval',
    GMM_SECRET_RETRIEVAL_IDENTITY: 'gmm-station-live',
    GMM_WORKLOAD_IDENTITY: 'never-real' };
  assert.equal(validateNoStaticKeysConfig(dirty).configured, false);
  assert.equal(validateWelcomeConfig(dirty).configured, false);
  assert.equal(JSON.stringify(validateNoStaticKeysConfig(dirty))
    .includes('never-real'), false);
});
