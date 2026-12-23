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
  assert.deepEqual(endpointRecognitionConfig({}).venmo.missing_env, [
    'GMM_DESTINATION_VENMO_URL', 'GMM_EVIDENCE_TRUSTED_FINGERPRINTS',
    'GMM_DOOR_RECOGNITION_EVIDENCE_JSON']);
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
  await assert.rejects(() => fetchEndpointRecognition('venmo', { env: {}, fetchImpl }),
    /VENMO_ENDPOINT_RECOGNITION_NOT_CONFIGURED/);
});

test('unconfigured endpoint adapter never registers', () => {
  const adapters = buildDestinationAdapters({});
  const registry = createOutsideDoorAdapterRegistry({
    trustedFingerprints: [signer.fingerprint], adapters,
    recognitionEvidence: { venmo: envelope({ ...payload, adapter_id: 'gmm-venmo-adapter' }) } });
  assert.deepEqual(registry.registeredKinds, []);
  assert.ok(registry.doorReport().venmo.missing
    .includes('venmo_destination_endpoint_not_configured'));
});

test('configured door is dispatch-configured only; recognition handshake activates', async () => {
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
  assert.deepEqual(registry.registeredKinds, ['venmo']);
  assert.equal(registry.doorReport().venmo.recognition_status,
    'pending_recognition_evidence');
  const doors = buildDeliveryDoors({
    GMM_RAIL_WEBHOOK_URL: 'https://gateway.example.test/v1/gmm/gateway/deliver',
    GMM_RAIL_SUPPORTED_DESTINATIONS: 'venmo,bank' },
    { adapterKinds: () => registry.registeredKinds });
  const gateway = createGmmGateway({
    trustedFingerprints: [doors.workloadFingerprint],
    adapters: () => registry.adapters });
  assert.equal(doors.directDeliveryReady('venmo'), true);
  assert.equal(await registry.refreshRecognition('venmo'), true);
  assert.equal(registry.doorReport().venmo.recognition_verified, true);
  assert.deepEqual(registry.registeredKinds, ['venmo']);
  assert.equal(doors.directDeliveryReady('venmo'), true);
  assert.equal(doors.directDeliveryReady('bank'), false);
  assert.deepEqual(gateway.registeredKinds, ['venmo']);
  assert.equal(gateway.doorReport().venmo.activated, true); // recognition verified above
  assert.equal(gateway.doorReport().venmo.dispatch_configured, true);
  assert.equal(gateway.doorReport().bank.activated, false);
});

test('unbound recognition evidence never verifies or activates', () => {
  const adapters = buildDestinationAdapters(env);
  const registry = createOutsideDoorAdapterRegistry({
    trustedFingerprints: [signer.fingerprint], adapters,
    recognitionEvidence: { venmo: envelope(
      { ...payload, endpoint_url: 'https://other.example/deliver' }) },
    recognitionVerifier: (kind, evidence) =>
      verifyEndpointRecognition(kind, evidence, { env }) });
  assert.deepEqual(registry.registeredKinds, ['venmo']);
  assert.equal(registry.doorReport().venmo.activated, false);
  assert.equal(registry.doorReport().venmo.recognition_verified, false);
  assert.equal(registry.doorReport().venmo.recognition_status,
    'pending_recognition_evidence');
});
