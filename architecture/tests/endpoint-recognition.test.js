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
