import test from 'node:test';
import assert from 'node:assert/strict';
import { createDestinationEndpoints, destinationEndpointPaths }
  from '../src/destination-endpoints.js';
import { createDynamicWorkloadIdentity } from '../src/no-static-keys.js';
import { buildDestinationAdapters } from '../src/destination-adapters.js';
import { EXTERNAL_DESTINATION_KINDS } from '../src/delivery-doors.js';

const KINDS = ['bank', 'venmo', 'card', 'western_union', 'moneygram', 'cash_app', 'onepay'];

function signed(identity, kind, payload, extra = {}) {
  const a = identity.signAssertion({
    destinationKind: kind,
    transferId: extra.transferId,
    idempotencyKey: extra.idempotencyKey,
    payload,
  });
  return {
    'x-gmm-assertion': a.assertion,
    'x-gmm-workload-public-key': a.publicKey,
    'x-gmm-workload-fingerprint': a.fingerprint,
    'x-gmm-destination-kind': kind,
    'x-gmm-adapter-id': `gmm-${kind}-adapter`,
  };
}

test('seven destination endpoint routes exist with adapter-derived URLs', async () => {
  assert.deepEqual([...EXTERNAL_DESTINATION_KINDS].sort(), [...KINDS].sort());
  const endpoints = createDestinationEndpoints();
  const list = await endpoints.handle({ method: 'GET', path: '/v1/gmm/destinations' });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.kinds.sort(), [...KINDS].sort());
  for (const kind of KINDS) {
    const paths = destinationEndpointPaths(kind);
    assert.equal(paths.deliver, `/v1/gmm/destinations/${kind}/deliver`);
    assert.equal(paths.status, `/v1/gmm/destinations/${kind}/status/{reference}`);
    assert.equal(paths.recognition, `/v1/gmm/destinations/${kind}/recognition`);
    const info = await endpoints.handle({ method: 'GET', path: paths.info });
    assert.equal(info.status, 200);
    assert.equal(info.body.endpoint_in_code, true);
    assert.equal(info.body.configured, false, kind);
    assert.equal(info.body.recognized, false, kind);
    assert.equal(info.body.activated, false, kind);
    assert.equal(info.body.direct_ready, false, kind);
  }
  const unknown = await endpoints.handle({ method: 'GET', path: '/v1/gmm/destinations/paypal' });
  assert.equal(unknown.status, 404);
});

test('deliver without a trusted assertion never accepts', async () => {
  const endpoints = createDestinationEndpoints({ trustedFingerprints: ['0'.repeat(64)] });
  const body = {
    transfer_id: 't-1', idempotency_key: 'idem-1234567890',
    amount_minor: 35000, currency: 'USD', destination_kind: 'venmo',
    recipient_reference: 'venmo:••1234', adapter_id: 'gmm-venmo-adapter',
  };
  const r = await endpoints.handle({
    method: 'POST', path: '/v1/gmm/destinations/venmo/deliver',
    headers: {}, body, rawBody: JSON.stringify(body),
  });
  assert.equal(r.status, 401);
  assert.equal(r.body.accepted, false);
});

test('signed deliver with no external executor is bound failed/not_sent, idempotent, status-readable', async () => {
  const identity = createDynamicWorkloadIdentity();
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
  });
  for (const kind of KINDS) {
    const body = {
      transfer_id: `t-${kind}`, idempotency_key: `idem-${kind}-123456`,
      amount_minor: 12345, currency: 'USD', destination_kind: kind,
      recipient_reference: `${kind}:••9999`, destination_last4: '9999',
      source_account_id: 'acct-1', adapter_id: `gmm-${kind}-adapter`,
      endpoint_status: `direct_gmm_to_${kind}`,
    };
    const rawBody = JSON.stringify(body);
    const headers = {
      ...signed(identity, kind, rawBody, {
        transferId: body.transfer_id, idempotencyKey: body.idempotency_key,
      }),
      'idempotency-key': body.idempotency_key,
    };
    const r = await endpoints.handle({
      method: 'POST', path: `/v1/gmm/destinations/${kind}/deliver`,
      headers, body, rawBody,
    });
    assert.equal(r.status, 200, kind);
    assert.equal(r.body.accepted, false, kind);
    assert.equal(r.body.status, 'failed', kind);
    assert.equal(r.body.external_delivery, false, kind);
    assert.equal(r.body.transfer_id, body.transfer_id);
    assert.equal(r.body.amount_minor, body.amount_minor);
    assert.equal(r.body.destination_kind, kind);
    assert.equal(r.body.recipient_reference, body.recipient_reference);
    assert.equal(r.body.provider_reference, null, kind); // no internal stamp as provider reference
    assert.ok(r.body.internal_reference, kind);

    const dup = await endpoints.handle({
      method: 'POST', path: `/v1/gmm/destinations/${kind}/deliver`,
      headers, body, rawBody,
    });
    assert.equal(dup.body.internal_reference, r.body.internal_reference);
    assert.equal(dup.body.status, 'failed'); // not-delivered retry re-executes, never replays stranded failed

    const statusPayload = JSON.stringify({
      provider_reference: r.body.internal_reference,
      transfer_id: body.transfer_id, amount_minor: body.amount_minor,
      currency: 'USD', destination_kind: kind,
      recipient_reference: body.recipient_reference,
      adapter_id: `gmm-${kind}-adapter`,
    });
    const st = await endpoints.handle({
      method: 'GET',
      path: `/v1/gmm/destinations/${kind}/status/${r.body.internal_reference}`,
      headers: {
        ...signed(identity, kind, statusPayload, { transferId: body.transfer_id }),
        'x-gmm-transfer-id': body.transfer_id,
      },
    });
    assert.equal(st.status, 200, kind);
    assert.equal(st.body.status, 'failed');
    assert.equal(st.body.internal_reference, r.body.internal_reference);
  }
});

test('recognition without bound outside evidence never self-certifies', async () => {
  const identity = createDynamicWorkloadIdentity();
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
  });
  const body = {
    destination_kind: 'venmo', adapter_id: 'gmm-venmo-adapter',
    endpoint_url: 'https://superwoman-gmm-api.onrender.com/v1/gmm/destinations/venmo/deliver',
  };
  const rawBody = JSON.stringify(body);
  const r = await endpoints.handle({
    method: 'POST', path: '/v1/gmm/destinations/venmo/recognition',
    headers: signed(identity, 'venmo', rawBody), body, rawBody,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.recognized, false);
  assert.equal(r.body.recognition_status, 'not_recognized');
  assert.equal(r.body.recognition_reference, null);
  assert.equal(r.body.activated, false);
  assert.equal(r.body.direct_ready, false);
  assert.deepEqual(r.body.missing, ['venmo_outside_recognition_evidence_missing']);
});

test('destination adapter contract round-trips against the endpoint handler', async () => {
  const identity = createDynamicWorkloadIdentity();
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
  });
  const env = Object.fromEntries(KINDS.map(kind => [
    `GMM_DESTINATION_${kind.toUpperCase()}_URL`,
    `https://superwoman-gmm-api.onrender.com/v1/gmm/destinations/${kind}/deliver`,
  ]));
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const rawBody = options.body ?? '';
    const result = await endpoints.handle({
      method: options.method ?? 'GET', path,
      headers: options.headers ?? {},
      body: rawBody ? JSON.parse(rawBody) : {},
      rawBody,
    });
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      json: async () => result.body,
    };
  };
  const adapters = buildDestinationAdapters(env, { fetchImpl, identity });
  for (const kind of KINDS) {
    assert.equal(adapters[kind].configured, true, kind);
    const evidence = await adapters[kind].submit({
      transferId: `rt-${kind}`, idempotencyKey: `rt-idem-${kind}-1234`,
      amountMinor: 500, destinationKind: kind,
      recipientReference: `${kind}:••1111`, destinationLast4: '1111',
    });
    assert.equal(evidence.status, 'failed', kind);
    assert.equal(evidence.destinationKind, kind);
    const status = await adapters[kind].status(evidence.evidenceId, {
      transferId: `rt-${kind}`, amountMinor: 500,
      recipientReference: `${kind}:••1111`,
    });
    assert.equal(status.status, 'failed', kind);
    assert.equal(status.providerReference, evidence.evidenceId);
  }
});

test('injected executor evidence passes through only when bound', async () => {
  const identity = createDynamicWorkloadIdentity();
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
    executor: async (kind, body) => ({
      provider_reference: 'EXT-REF-1', transfer_id: body.transfer_id,
      amount_minor: body.amount_minor, currency: 'USD',
      destination_kind: kind, recipient_reference: body.recipient_reference,
      status: 'delivered',
    }),
  });
  const body = {
    transfer_id: 't-exec', idempotency_key: 'idem-exec-123456',
    amount_minor: 100, currency: 'USD', destination_kind: 'bank',
    recipient_reference: 'bank:••2222', adapter_id: 'gmm-bank-adapter',
  };
  const rawBody = JSON.stringify(body);
  const r = await endpoints.handle({
    method: 'POST', path: '/v1/gmm/destinations/bank/deliver',
    headers: signed(identity, 'bank', rawBody, {
      transferId: body.transfer_id, idempotencyKey: body.idempotency_key,
    }),
    body, rawBody,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'delivered');
  assert.equal(r.body.external_delivery, true);
  assert.equal(r.body.provider_reference, 'EXT-REF-1');
});

test('recognition only on bound provider evidence; report activated only with executor+proof', async () => {
  const identity = createDynamicWorkloadIdentity();
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
    executor: async () => ({ status: 'failed' }),
    configuredKinds: ['venmo'],
    deliveredProofKinds: () => ['venmo'],
    recognitionProvider: async (kind, body) => ({
      recognized: true, recognition_reference: 'TEST-ONLY-RECOGNITION-REF',
      adapter_id: 'gmm-venmo-adapter', destination_kind: kind,
      endpoint_url: body.endpoint_url,
    }),
  });
  const info = await endpoints.handle({ method: 'GET', path: '/v1/gmm/destinations/venmo' });
  assert.equal(info.body.configured, true);
  assert.equal(info.body.recognized, true);
  assert.equal(info.body.activated, true);
  const bank = await endpoints.handle({ method: 'GET', path: '/v1/gmm/destinations/bank' });
  assert.equal(bank.body.activated, false);
  const body = {
    destination_kind: 'venmo', adapter_id: 'gmm-venmo-adapter',
    endpoint_url: 'https://gateway.example.test/v1/gmm/destinations/venmo/deliver',
  };
  const rawBody = JSON.stringify(body);
  const r = await endpoints.handle({
    method: 'POST', path: '/v1/gmm/destinations/venmo/recognition',
    headers: signed(identity, 'venmo', rawBody), body, rawBody,
  });
  assert.equal(r.body.recognized, true);
  assert.equal(r.body.recognition_status, 'bound_evidence_verified');
});
