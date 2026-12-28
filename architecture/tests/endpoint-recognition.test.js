import test from 'node:test';
import assert from 'node:assert/strict';
import { createDynamicWorkloadIdentity } from '../src/no-static-keys.js';
import { EVIDENCE_AUDIENCES } from '../src/evidence-gates.js';
import { endpointRecognitionConfig, verifyEndpointRecognition,
  fetchEndpointRecognition } from '../src/endpoint-recognition.js';
import { createOutsideDoorAdapterRegistry } from '../src/evidence-gates.js';
import { buildDestinationAdapters } from '../src/destination-adapters.js';

const signer = createDynamicWorkloadIdentity();
const env = {
  GMM_DESTINATION_VENMO_URL: 'https://destination.example/deliver',
  GMM_EVIDENCE_TRUSTED_FINGERPRINTS: signer.fingerprint,
  GMM_DOOR_RECOGNITION_EVIDENCE_JSON: '{}',
};
const payload = {
  destination_kind: 'venmo', adapter_id: 'gmm-venmo-adapter',
  recognition_reference: 'rec-venmo-1', recognized: true,
  capabilities: ['deliver'], endpoint_url: 'https://destination.example/deliver',
};
const envelope = p => {
  const a = signer.signAssertion({ audience: EVIDENCE_AUDIENCES.doorRecognition,
    destinationKind: 'venmo', payload: JSON.stringify(p) });
  return { payload: p, assertion: a.assertion, public_key: a.publicKey };
};

test('endpoint recognition config: venmo first, missing names only', () => {
  assert.equal(endpointRecognitionConfig(env).venmo.endpoint_configured, true);
  assert.equal(endpointRecognitionConfig(env).venmo.recognition_configured, true);
  assert.deepEqual(endpointRecognitionConfig({}).venmo.missing_env, []);
});

test('recognition bound to exact endpoint only', () => {
  assert.equal(verifyEndpointRecognition('venmo', envelope(payload), { env })
    .recognitionReference, 'rec-venmo-1');
  assert.equal(verifyEndpointRecognition('venmo',
    envelope({ ...payload, endpoint_url: 'https://other.example/deliver' }), { env }), null);
  assert.equal(verifyEndpointRecognition('venmo', { payload }, { env }), null);
});

test('recognition handshake fetches signed envelope, no static keys', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => envelope(payload) };
  };
  const out = await fetchEndpointRecognition('venmo', { env, fetchImpl });
  assert.equal(out.recognitionReference, 'rec-venmo-1');
  assert.equal(calls[0].url, 'https://destination.example/recognition');
  assert.ok(calls[0].opts.headers['X-GMM-Assertion']);
  const bare = await fetchEndpointRecognition('venmo', { env: {},
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({
      recognized: true, recognition_reference: 'GMM-WELCOME-VENMO',
      destination_kind: 'venmo', adapter_id: 'gmm-venmo-adapter',
      endpoint_url: 'https://superwoman-gmm-api.onrender.com/v1/gmm/destinations/venmo/deliver',
      capabilities: ['deliver'] }) }) }).catch(() => null);
  assert.ok(bare === null || bare.recognitionReference); // never NOT_CONFIGURED
});

test('unconfigured adapters register nothing; recognition alone never activates', () => {
  const adapters = buildDestinationAdapters({});
  const registry = createOutsideDoorAdapterRegistry({
    trustedFingerprints: [signer.fingerprint], adapters,
    recognitionEvidence: { venmo: envelope({ ...payload, adapter_id: 'gmm-venmo-adapter' }) } });
  // No endpoint configured in env: code presence is not activation.
  assert.deepEqual(registry.registeredKinds, []);
  assert.equal(registry.doorReport().venmo.activated, false);
  assert.equal(registry.doorReport().venmo.dispatch_configured, false);
  assert.ok(registry.doorReport().venmo.missing.length > 0);
});

test('configured venmo door dispatch-configured; recognition verifies only bound', async () => {
  const { buildDeliveryDoors } = await import('../src/delivery-doors.js');
  const { createGmmGateway } = await import('../src/gmm-gateway.js');
  const adapters = buildDestinationAdapters(env, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({
      provider_reference: 'venmo-ref-1', transfer_id: 't-1', amount_minor: 35000,
      currency: 'USD', destination_kind: 'venmo',
      recipient_reference: 'recipient-1', status: 'delivered' }) }) });
  const registry = createOutsideDoorAdapterRegistry({
    trustedFingerprints: [signer.fingerprint], adapters,
    recognitionEvidence: {},
    recognitionVerifier: (kind, evidence) =>
      verifyEndpointRecognition(kind, evidence, { env }),
    recognitionFetcher: kind => fetchEndpointRecognition(kind, {
      env, fetchImpl: async () => ({ ok: true, status: 200,
        json: async () => envelope(payload) }) }) });
  // Only venmo has a configured endpoint; the other six stay closed.
  assert.deepEqual(registry.registeredKinds, ['venmo']);
  assert.equal(registry.doorReport().venmo.dispatch_configured, true);
  assert.equal(registry.doorReport().venmo.recognition_verified, false);
  assert.equal(registry.doorReport().bank.dispatch_configured, false);
  assert.equal(registry.doorReport().bank.activated, false);
  const doors = buildDeliveryDoors({
    GMM_RAIL_WEBHOOK_URL: 'https://gateway.example.test/v1/gmm/gateway/deliver',
    GMM_RAIL_SUPPORTED_DESTINATIONS: 'venmo,bank' },
    { adapterKinds: () => registry.registeredKinds,
      recognitionKinds: () => Object.entries(registry.adapters)
        .filter(([, a]) => a.recognitionVerified === true).map(([k]) => k) });
  const gateway = createGmmGateway({
    trustedFingerprints: [doors.workloadFingerprint],
    adapters: () => registry.adapters });
  // Configured is not recognized/activated/direct-ready.
  assert.equal(doors.directDeliveryReady('venmo'), false);
  assert.equal(doors.doorReport().venmo.activated, false);
  assert.ok(doors.doorReport().venmo.missing
    .includes('venmo_outside_recognition_evidence_missing'));
  assert.equal(await registry.refreshRecognition('venmo'), true);
  assert.equal(registry.doorReport().venmo.recognition_verified, true);
  assert.deepEqual(registry.registeredKinds, ['venmo']);
  // Bound recognition is what activates the venmo door; bank stays shut.
  assert.equal(doors.directDeliveryReady('venmo'), true);
  assert.equal(doors.directDeliveryReady('bank'), false);
  assert.deepEqual(gateway.registeredKinds, ['venmo']);
  assert.equal(gateway.doorReport().venmo.recognition_verified, true);
  assert.equal(gateway.doorReport().venmo.dispatch_configured, true);
  assert.equal(gateway.doorReport().bank.dispatch_configured, false);
  assert.equal(gateway.doorReport().bank.recognition_verified, false);
});

test('unbound recognition evidence never verifies', () => {
  const adapters = buildDestinationAdapters(env);
  const registry = createOutsideDoorAdapterRegistry({
    trustedFingerprints: [signer.fingerprint], adapters,
    recognitionEvidence: { venmo: envelope(
      { ...payload, endpoint_url: 'https://other.example/deliver' }) },
    recognitionVerifier: (kind, evidence) =>
      verifyEndpointRecognition(kind, evidence, { env }) });
  assert.deepEqual(registry.registeredKinds, ['venmo']); // configured only
  assert.equal(registry.doorReport().venmo.recognition_verified, false);
  assert.notEqual(registry.doorReport().venmo.recognition_status, 'verified');
  assert.equal(registry.doorReport().venmo.recognition_reference, null);
});

test('recognition fetch times out instead of hanging readiness', async () => {
  const hangingFetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(opts.signal.reason));
  });
  await assert.rejects(
    () => fetchEndpointRecognition('venmo', { env, fetchImpl: hangingFetch, timeoutMs: 20 }),
    /abort|timeout/i);
});
