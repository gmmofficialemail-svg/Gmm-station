import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeliveryDoors, EXTERNAL_DESTINATION_KINDS } from '../src/delivery-doors.js';
import { buildVenmoDeliveryDoor } from '../src/venmo-delivery-door.js';
import { buildFailClosedHostAdapters } from '../src/render-host-adapters.js';

const ALL = 'card,bank,venmo,western_union,moneygram,cash_app,onepay';
const envAll = {
  GMM_RAIL_WEBHOOK_URL: 'https://gateway.example.test/gmm/rail',
  GMM_RAIL_SUPPORTED_DESTINATIONS: ALL,
  GMM_RAIL_STATUS_URL: 'https://gateway.example.test/gmm/rail/status/{reference}',
};
const fakeFetch = async (url, opts = {}) => {
  const body = opts.body ? JSON.parse(opts.body) : null;
  const kind = body?.destination_kind ?? opts.headers?.['X-GMM-Destination-Kind'] ?? 'venmo';
  return { ok: true, status: 200, json: async () => ({
    status: opts.method === 'GET' ? 'settled' : 'accepted',
    provider_reference: 'REF-1234',
    transfer_id: body?.transfer_id ?? 't-350',
    amount_minor: body?.amount_minor ?? 35000,
    currency: 'USD', destination_kind: kind,
    recipient_reference: body?.recipient_reference ?? 'rcpt-token',
    evidence_id: 'EV-1',
  }) };
};

test('all doors coded, no static keys, closed without gateway config, gmm_account ready', async () => {
  const doors = buildDeliveryDoors({});
  const report = doors.doorReport();
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    assert.equal(report[kind].code_open, true, kind);
    assert.equal(report[kind].configured, false, kind);
    assert.equal(report[kind].direct_ready, false, kind);
    assert.deepEqual(report[kind].missing, [`${kind}_delivery_door_not_configured`]);
    assert.ok(report[kind].missing_env.includes('GMM_RAIL_WEBHOOK_URL'));
    assert.ok(!report[kind].missing_env.includes('GMM_RAIL_SUPPORTED_DESTINATIONS'));
    assert.equal(report[kind].static_credentials_required, false);
    assert.equal(report[kind].authentication, 'dynamic_workload_identity_no_static_keys');
    const r = await doors.submit({ transferId: 't-350', amountMinor: 35000,
      recipientReference: 'rcpt-token', idempotencyKey: 'k1', destinationKind: kind });
    assert.equal(r.accepted, false); assert.equal(r.state, 'incomplete');
  }
  assert.equal(report.gmm_account.direct_ready, true);
  assert.equal(doors.gatewayReady, false);
});

test('gateway config without registered adapters does not activate outside doors', async () => {
  const doors = buildDeliveryDoors(envAll, { fetchImpl: fakeFetch });
  assert.equal(doors.gatewayReady, true);
  assert.deepEqual([...doors.readyKinds], []);
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const d = doors.doorReport()[kind];
    assert.equal(d.configured, true, kind);
    assert.equal(d.gateway_wired, true, kind);
    assert.equal(d.adapter_registered, false, kind);
    assert.equal(d.activated, false, kind);
    assert.equal(d.direct_ready, false, kind);
    assert.deepEqual(d.missing, [`${kind}_delivery_door_not_configured`]);
    const r = await doors.submit({ transferId: 't-350', amountMinor: 35000,
      recipientReference: 'rcpt-token', idempotencyKey: 'k-' + kind,
      destinationKind: kind });
    assert.equal(r.accepted, false, kind);
  }
});

test('dispatch-configured doors submit and are ready; recognition never gates; bound evidence only', async () => {
  const doors = buildDeliveryDoors(envAll, { fetchImpl: fakeFetch,
    adapterKinds: EXTERNAL_DESTINATION_KINDS });
  assert.equal(doors.gatewayReady, true);
  assert.deepEqual([...doors.readyKinds].sort(),
    [...EXTERNAL_DESTINATION_KINDS].sort());
  assert.deepEqual([...doors.dispatchConfiguredKinds].sort(),
    [...EXTERNAL_DESTINATION_KINDS].sort());
  const recognized = buildDeliveryDoors(envAll, { fetchImpl: fakeFetch,
    adapterKinds: EXTERNAL_DESTINATION_KINDS,
    recognitionKinds: EXTERNAL_DESTINATION_KINDS });
  assert.deepEqual([...recognized.readyKinds].sort(),
    [...EXTERNAL_DESTINATION_KINDS].sort());
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const r = await doors.submit({ transferId: 't-350', amountMinor: 35000,
      recipientReference: 'rcpt-token', idempotencyKey: 'k-' + kind,
      destinationKind: kind, destinationLast4: '1234' });
    assert.equal(r.accepted, true, kind);
    assert.equal(r.state, 'submitted', kind); // accepted is not settled
    assert.equal(r.providerReference, 'REF-1234');
    const st = await doors.status('REF-1234', { transferId: 't-350',
      amountMinor: 35000, currency: 'USD', recipientReference: 'rcpt-token',
      destinationKind: kind });
    assert.equal(st.state, 'settled', kind);
    assert.equal(await doors.verifyStatusEvidence(st,
      { id: 't-350', amountMinor: 35000, providerReference: 'REF-1234',
        destination: { kind } }), true, kind);
    // Unbound amount never verifies.
    assert.equal(await doors.verifyStatusEvidence({ ...st, amountMinor: 1 },
      { id: 't-350', amountMinor: 35000, providerReference: 'REF-1234',
        destination: { kind } }), false, kind);
  }
});

test('supported-destinations list never narrows a send', async () => {
  const doors = buildDeliveryDoors(
    { ...envAll, GMM_RAIL_SUPPORTED_DESTINATIONS: 'venmo' },
    { fetchImpl: fakeFetch, adapterKinds: ['venmo', 'bank'] });
  assert.equal(doors.directDeliveryReady('venmo'), true);
  assert.equal(doors.directDeliveryReady('bank'), true);
  assert.deepEqual(doors.doorReport().bank.missing_env, []);
  const venmo = buildVenmoDeliveryDoor(
    { ...envAll, GMM_RAIL_SUPPORTED_DESTINATIONS: 'venmo' },
    { fetchImpl: fakeFetch, adapterKinds: ['venmo'] });
  assert.equal(venmo.ready, true);
});

test('host adapters readiness reports every door, venmo first-class', async () => {
  const pool = { connect: async () => ({}), query: async () => ({ rows: [] }) };
  const closed = buildFailClosedHostAdapters({ pool, env: {} });
  let r = await closed.getReadiness();
  assert.equal(r.venmoDirectReady, false);
  assert.equal(r.deliveryDoors.venmo.code_open, true);
  assert.equal(r.deliveryDoors.card.configured, false);
  assert.equal(r.deliveryDoors.gmm_account.direct_ready, true);
  assert.equal(r.architecturesTotal, 31);
  const open = buildFailClosedHostAdapters({ pool, env: envAll });
  r = await open.getReadiness();
  // Gateway wired/configured, no outside adapter registered: not activated.
  assert.equal(r.gatewayWired, true);
  assert.deepEqual([...r.registeredAdapterKinds], []);
  assert.equal(r.venmoDirectReady, false);
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    assert.equal(r.destinations[kind].direct_ready, false, kind);
    assert.equal(r.deliveryDoors[kind].configured, true, kind);
    assert.equal(r.deliveryDoors[kind].activated, false, kind);
  }
  assert.equal(r.directReady, false);
  assert.equal(typeof open.gmmGateway.handleDeliver, 'function');
  assert.deepEqual([...open.gmmGateway.registeredKinds], []);
});
