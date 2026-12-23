import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  ARCHITECTURE_03_DEFAULTS, resolveArchitecture03Env,
  validateNoStaticKeysConfig, InternalSecretRetrievalService,
  WorkloadSecretSession, createDynamicWorkloadIdentity,
} from '../src/no-static-keys.js';
import { validatePayPalConfig } from '../src/capability-sources.js';
import { validateSendingConfig } from '../src/sending-readiness.js';

// TEST-ONLY: vault values are random per run, never real credentials.
const vaultEnv = () => ({
  GMM_PAYPAL_LIVE_CLIENT_ID: randomUUID(),
  GMM_PAYPAL_LIVE_CLIENT_SECRET: randomUUID(),
});

test('03 internal: three names default inside station, no Render entry needed', () => {
  const resolved = resolveArchitecture03Env({});
  assert.equal(resolved.GMM_SECRET_RETRIEVAL_ENDPOINT,
    'https://gmm-station.onrender.com/internal/secret-retrieval');
  assert.equal(resolved.GMM_SECRET_RETRIEVAL_IDENTITY, 'gmm-station-live');
  assert.equal(resolved.RAIL_WORKLOAD_IDENTITY, 'gmm-station-live');
  const config = validateNoStaticKeysConfig({});
  assert.equal(config.configured, true);
  assert.deepEqual(config.missing_env_names, []);
  assert.deepEqual([...config.defaults_applied].sort(),
    Object.keys(ARCHITECTURE_03_DEFAULTS).sort());
  assert.equal(validateSendingConfig({}).missing_env_names
    .includes('RAIL_WORKLOAD_IDENTITY'), false);
});

test('03 internal: endpoint releases nothing without GMM workload assertion', () => {
  const env = vaultEnv();
  const service = new InternalSecretRetrievalService({ env });
  const body = JSON.stringify({
    source: 'paypal_business_account', credential_ref: 'gmm-paypal-live',
    identity_ref: 'gmm-station-live', audience: 'paypal-oauth',
  });
  // Knowing the identity reference alone releases nothing.
  const denied = service.handle({ headers: {}, rawBody: body });
  assert.equal(denied.status, 401);
  assert.equal(JSON.stringify(denied).includes(env.GMM_PAYPAL_LIVE_CLIENT_SECRET), false);
  // An unregistered workload identity is not GMM identity.
  const stranger = createDynamicWorkloadIdentity();
  const signed = stranger.signAssertion({
    audience: 'gmm-secret-retrieval', destinationKind: 'paypal_business_account',
    transferId: 'gmm-paypal-live', payload: body,
  });
  const denied2 = service.handle({
    headers: {
      'x-gmm-workload-assertion': signed.assertion,
      'x-gmm-workload-public-key': signed.publicKey,
    },
    rawBody: body,
  });
  assert.equal(denied2.status, 401);
  assert.equal(service.releases, 0);
});

test('03 internal: session retrieves in-process, caches, expires, rotates', async () => {
  const env = vaultEnv();
  let now = Date.now();
  const session = new WorkloadSecretSession({
    env, clock: () => now,
    fetchImpl: async () => { throw new Error('network must not be used'); },
  });
  const first = await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'gmm-paypal-live',
    audience: 'paypal-oauth',
  });
  assert.equal(first.client_id, env.GMM_PAYPAL_LIVE_CLIENT_ID);
  assert.equal(first.client_secret, env.GMM_PAYPAL_LIVE_CLIENT_SECRET);
  assert.equal(session.internalRetrieval.releases, 1);
  await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'gmm-paypal-live',
    audience: 'paypal-oauth',
  });
  assert.equal(session.internalRetrieval.releases, 1); // in-memory cache
  now += 601_000; // past the 600s short-lived payload expiry
  await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'gmm-paypal-live',
    audience: 'paypal-oauth',
  });
  assert.equal(session.internalRetrieval.releases, 2); // re-retrieved
  session.rotate(); // clears cache + rotates workload identity
  assert.equal(session.inspect().cached_credentials, 0);
  await session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'gmm-paypal-live',
    audience: 'paypal-oauth',
  });
  assert.equal(session.internalRetrieval.releases, 3);
  const report = JSON.stringify(session.inspect())
    + JSON.stringify(session.internalRetrieval.inspect());
  assert.equal(report.includes(env.GMM_PAYPAL_LIVE_CLIENT_SECRET), false);
  assert.equal(report.includes(env.GMM_PAYPAL_LIVE_CLIENT_ID), false);
});

test('03 internal: missing vault names fail closed, names only', async () => {
  const session = new WorkloadSecretSession({
    env: {}, fetchImpl: async () => { throw new Error('no network'); },
  });
  await assert.rejects(() => session.getSourceCredential({
    source: 'paypal_business_account', credentialRef: 'gmm-paypal-live',
  }), /SECRET_RETRIEVAL_HTTP_503/);
  const entered = {
    PAYPAL_CREDENTIAL_REF: 'gmm-paypal-live', PAYPAL_WEBHOOK_ID: 'wh-entered',
    PAYPAL_SETTLEMENT_ACCOUNT_ID: 'gmm-paypal-payout-clearing',
    PAYPAL_BUSINESS_ACCOUNT_REF: 'biz-entered', PAYPAL_ENVIRONMENT: 'live',
  };
  const before = validatePayPalConfig(entered);
  assert.equal(before.configured, false);
  assert.deepEqual([...before.missing_env_names],
    ['GMM_PAYPAL_LIVE_CLIENT_ID', 'GMM_PAYPAL_LIVE_CLIENT_SECRET']);
  const env = { ...entered, ...vaultEnv() };
  const after = validatePayPalConfig(env);
  assert.equal(after.configured, true);
  assert.deepEqual([...after.missing_env_names], []);
  assert.equal(JSON.stringify(after)
    .includes(env.GMM_PAYPAL_LIVE_CLIENT_SECRET), false);
});
