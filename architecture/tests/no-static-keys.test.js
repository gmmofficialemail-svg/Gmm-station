import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDynamicWorkloadIdentity, verifyDynamicAssertion,
  createAssertionReplayCache, registerGmmWorkloadFingerprint,
  deregisterGmmWorkloadFingerprint, trustedGmmWorkloadFingerprints,
  validateNoStaticKeysConfig, staticCredentialEnvNamesPresent,
  ASSERTION_MAX_TTL_SECONDS,
} from '../src/no-static-keys.js';
import { architectureCapabilities, architectureCapabilityReport } from '../src/architecture-capabilities.js';
import { createGmmGateway } from '../src/gmm-gateway.js';

test('architecture 03 dynamic identity: no static credentials, bound short-lived assertion', () => {
  const id = createDynamicWorkloadIdentity();
  assert.equal(id.staticCredentialsRequired, false);
  const payload = JSON.stringify({ transfer_id:'t1' });
  const a = id.signAssertion({ destinationKind:'venmo', transferId:'t1', idempotencyKey:'k1', payload });
  const ok = verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], destinationKind:'venmo',
    transferId:'t1', idempotencyKey:'k1', payload });
  assert.equal(ok.destination_kind, 'venmo');
  assert.equal(ok.iss, 'gmm-superwoman-workload');
  assert.equal(ok.sub, 'superwoman-workload');
  assert.ok(ok.jti);
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[], destinationKind:'venmo', payload }), null);
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], destinationKind:'bank', payload }), null);
  const old = id.fingerprint; id.rotate(); assert.notEqual(id.fingerprint, old);
});

test('issuer/subject are fixed and enforced; max TTL capped and enforced', () => {
  assert.throws(() => createDynamicWorkloadIdentity({ issuer:'someone-else' }),
    /GMM_WORKLOAD_ISSUER_SUBJECT_FIXED/);
  assert.throws(() => createDynamicWorkloadIdentity({ subject:'someone-else' }),
    /GMM_WORKLOAD_ISSUER_SUBJECT_FIXED/);
  const id = createDynamicWorkloadIdentity({ ttlSeconds: 99999 });
  assert.equal(id.ttlSeconds, ASSERTION_MAX_TTL_SECONDS);
  const a = id.signAssertion({ payload:'x' });
  assert.equal(a.claims.exp - a.claims.iat, ASSERTION_MAX_TTL_SECONDS);
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], payload:'x',
    issuer:'someone-else' }), null);
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], payload:'x',
    subject:'someone-else' }), null);
  // Expired (exp == now counts as expired) and over-long lifetimes refuse.
  const later = () => (a.claims.exp) * 1000;
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], payload:'x', clock: later }), null);
});

test('single-use jti replay cache: replay refused, failed attempt does not burn jti', () => {
  const id = createDynamicWorkloadIdentity();
  const cache = createAssertionReplayCache();
  const a = id.signAssertion({ destinationKind:'venmo', transferId:'t9', payload:'p' });
  const args = { assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], destinationKind:'venmo',
    transferId:'t9', payload:'p', replayCache: cache };
  assert.equal(verifyDynamicAssertion({ ...args, payload:'wrong' }), null);
  assert.ok(verifyDynamicAssertion(args));
  assert.equal(verifyDynamicAssertion(args), null); // replay
  const b = id.signAssertion({ destinationKind:'venmo', transferId:'t9', payload:'p' });
  assert.ok(verifyDynamicAssertion({ ...args, assertion:b.assertion })); // fresh jti
});

test('fingerprint registration, deregistration, and rotation deregisters old', () => {
  const id = createDynamicWorkloadIdentity();
  id.register();
  assert.ok(trustedGmmWorkloadFingerprints({}).includes(id.fingerprint));
  const old = id.fingerprint;
  id.rotate();
  assert.equal(trustedGmmWorkloadFingerprints({}).includes(old), false);
  assert.ok(trustedGmmWorkloadFingerprints({}).includes(id.fingerprint));
  assert.equal(id.deregister(), true);
  assert.equal(trustedGmmWorkloadFingerprints({}).includes(id.fingerprint), false);
  // Rotating an unregistered identity never grants trust.
  const stranger = createDynamicWorkloadIdentity();
  stranger.rotate();
  assert.equal(trustedGmmWorkloadFingerprints({}).includes(stranger.fingerprint), false);
  registerGmmWorkloadFingerprint('not-a-fingerprint');
  assert.equal(trustedGmmWorkloadFingerprints({}).includes('not-a-fingerprint'), false);
  assert.equal(deregisterGmmWorkloadFingerprint('0'.repeat(64)), false);
  // Only the honest public-fingerprint name is read from env.
  const named = 'a'.repeat(64);
  assert.ok(trustedGmmWorkloadFingerprints(
    { GMM_WORKLOAD_TRUSTED_FINGERPRINTS: named }).includes(named));
  assert.equal(trustedGmmWorkloadFingerprints(
    { GMM_SECRET_RETRIEVAL_TRUSTED_FINGERPRINTS: named }).includes(named), false);
});

test('forbidden third-party/static env names fail closed, names only', () => {
  assert.equal(validateNoStaticKeysConfig({}).configured, true);
  const dirty = { PAYPAL_CREDENTIAL_REF:'x', INCREASE_ACCOUNT_ID:'x',
    UNIT_API_TOKEN:'never-real', STRIPE_SECRET_KEY:'never-real',
    GMM_WORKLOAD_IDENTITY:'never-real', GMM_SECRET_RETRIEVAL_ENDPOINT:'https://x.example',
    GMM_WELCOME_RTP_BEARER_TOKEN:'never-real', GMM_CARD_ISSUER_NAME:'x',
    GMM_GOOGLE_PAY_ISSUER_ID:'x' };
  const config = validateNoStaticKeysConfig(dirty);
  assert.equal(config.configured, false);
  assert.equal(config.secret_retrieval, false);
  assert.deepEqual(config.third_parties, []);
  for (const n of Object.keys(dirty)) {
    assert.ok(staticCredentialEnvNamesPresent(dirty).includes(n), n);
  }
  assert.equal(JSON.stringify(config).includes('never-real'), false);
  // Internal infrastructure names are not third-party credentials.
  assert.equal(validateNoStaticKeysConfig(
    { DATABASE_URL:'postgres://x', GMM_OWNER_PIN_HASH:'x' }).configured, true);
});

test('all 31 architectures are capabilities mapped to door/transaction code places', () => {
  const caps = architectureCapabilities();
  assert.equal(caps.length, 31);
  assert.equal(new Set(caps.map(c=>c.id)).size, 31);
  for (const c of caps) {
    assert.equal(c.under, 'Superwoman', c.id);
    assert.ok(c.door_transaction_place && c.code_place, c.id);
  }
  assert.match(caps.find(c=>c.id==='03').code_place, /no-static-keys/);
  const r = architectureCapabilityReport();
  assert.equal(r.all_architectures_are_capabilities, true);
  assert.equal(r.model.bank_level.name, 'GMM');
  assert.equal(r.model.bank_level.role, 'bank');
  assert.equal(r.model.bank_level.holds_balance, true);
  assert.equal(r.model.inside_bank_level.name, 'Superwoman');
  assert.equal(r.model.inside_bank_level.works_inside_bank, true);
  assert.equal(r.model.inside_bank_level.sends_bank_money, true);
  assert.equal(r.model.inside_bank_level.gets_money_to_store_in_bank, true);
  assert.equal(r.static_credentials_required, false);
});

test('gateway verifies dynamic assertion, fails closed without adapter', async () => {
  const id = createDynamicWorkloadIdentity();
  const payload = JSON.stringify({ transfer_id:'t1', idempotency_key:'k1',
    amount_minor:35000, currency:'USD', destination_kind:'venmo',
    recipient_reference:'venmo:••1234', destination_last4:'1234' });
  const a = id.signAssertion({ destinationKind:'venmo', transferId:'t1',
    idempotencyKey:'k1', payload });
  const gw = createGmmGateway({ trustedFingerprints:[id.fingerprint], adapters:{} });
  const r = await gw.handleDeliver(payload, a.assertion, a.publicKey);
  assert.equal(r.httpStatus, 503);
  assert.equal(r.body.status, 'not_sent');
  assert.equal(gw.doorReport().venmo.static_credentials_required, false);
  const bad = await gw.handleDeliver(payload, 'bad', a.publicKey);
  assert.equal(bad.httpStatus, 401);
});
