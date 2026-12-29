import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeliveryDoors, deliveryDoorConfig, EXTERNAL_DESTINATION_KINDS }
  from '../src/delivery-doors.js';
import { directDestinations, directStraightShotReadiness } from '../src/direct-straight-shot.js';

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
    status: 'delivered',
    provider_reference: 'REF-1234',
    transfer_id: body?.transfer_id ?? 't-350',
    amount_minor: body?.amount_minor ?? 35000,
    currency: 'USD', destination_kind: kind,
    recipient_reference: body?.recipient_reference ?? 'rcpt-token',
    evidence_id: 'EV-1',
  }) };
};

test('no env: doors represented only, not configured/recognized/activated, submit fails closed', async () => {
  const doors = buildDeliveryDoors({}, { fetchImpl: fakeFetch });
  const report = doors.doorReport();
  assert.equal(doors.gatewayReady, false);
  assert.deepEqual([...doors.readyKinds], []);
  assert.deepEqual([...doors.dispatchConfiguredKinds], []);
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    assert.equal(report[kind].code_open, true, kind);
    assert.equal(report[kind].configured, false, kind);
    assert.equal(report[kind].recognized, false, kind);
    assert.equal(report[kind].recognition_status, 'not_recognized', kind);
    assert.equal(report[kind].activated, false, kind);
    assert.equal(report[kind].direct_ready, false, kind);
    assert.equal(report[kind].welcome_in_path, true, kind);
    assert.equal(report[kind].destination_only, true, kind);
    assert.equal(report[kind].third_party_wired, false, kind);
    assert.ok(report[kind].missing_env.includes('GMM_RAIL_WEBHOOK_URL'), kind);
    assert.equal(report[kind].static_credentials_required, false);
    assert.equal(report[kind].authentication, 'dynamic_workload_identity_no_static_keys');
    const r = await doors.submit({ transferId: 't-350', amountMinor: 35000,
      recipientReference: 'rcpt-token', idempotencyKey: 'k1', destinationKind: kind });
    assert.equal(r.accepted, false, kind);
    assert.equal(r.providerReference, null, kind);
  }
  // Internal GMM journal door is scoped internal only, not external activation.
  assert.equal(report.gmm_account.direct_ready, true);
  assert.equal(report.gmm_account.direct_ready_scope, 'internal_ledger_only');
  assert.equal(report.gmm_account.activated, false);
  assert.equal(deliveryDoorConfig({}).url, null);
});

test('gateway env alone configures but does not recognize/activate; no adapter = no dispatch', async () => {
  const doors = buildDeliveryDoors(envAll, { fetchImpl: fakeFetch });
  assert.equal(doors.gatewayReady, true);
  assert.deepEqual([...doors.readyKinds], []);
  assert.deepEqual([...doors.dispatchConfiguredKinds], []);
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const d = doors.doorReport()[kind];
    assert.equal(d.configured, true, kind);
    assert.equal(d.adapter_registered, false, kind);
    assert.equal(d.dispatch_configured, false, kind);
    assert.equal(d.activated, false, kind);
    assert.equal(d.direct_ready, false, kind);
    const r = await doors.submit({ transferId: 't-350', amountMinor: 35000,
      recipientReference: 'rcpt-token', idempotencyKey: 'k-' + kind,
      destinationKind: kind });
    assert.equal(r.accepted, false, kind);
  }
});

test('supported-destinations list narrows configuration to listed kinds only', () => {
  const doors = buildDeliveryDoors(
    { ...envAll, GMM_RAIL_SUPPORTED_DESTINATIONS: 'venmo' },
    { fetchImpl: fakeFetch, adapterKinds: ['venmo', 'bank'] });
  assert.equal(doors.doorReport().venmo.configured, true);
  assert.equal(doors.doorReport().bank.configured, false);
  assert.equal(doors.directDeliveryReady('venmo'), false); // not recognized yet
  assert.equal(doors.directDeliveryReady('bank'), false);
});

test('configured + adapter dispatch-configured; activated only with bound recognition kinds', async () => {
  const doors = buildDeliveryDoors(envAll, { fetchImpl: fakeFetch,
    adapterKinds: EXTERNAL_DESTINATION_KINDS });
  assert.deepEqual([...doors.dispatchConfiguredKinds].sort(),
    [...EXTERNAL_DESTINATION_KINDS].sort());
  assert.deepEqual([...doors.readyKinds], []);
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
    assert.equal(r.state, 'settled', kind);
    assert.equal(r.providerReference, 'REF-1234');
    const st = await doors.status('REF-1234', { transferId: 't-350',
      amountMinor: 35000, currency: 'USD', recipientReference: 'rcpt-token',
      destinationKind: kind });
    assert.equal(st.state, 'settled', kind);
    assert.equal(st.providerVerified, true, kind);
    assert.equal(await doors.verifyStatusEvidence(st,
      { id: 't-350', amountMinor: 35000, providerReference: 'REF-1234',
        recipientReference: 'rcpt-token', destination: { kind } }), true, kind);
    assert.equal(await doors.verifyStatusEvidence({ ...st, amountMinor: 1 },
      { id: 't-350', amountMinor: 35000, providerReference: 'REF-1234',
        destination: { kind } }), false, kind);
    assert.equal(await doors.verifyStatusEvidence({ ...st, providerVerified: false },
      { id: 't-350', amountMinor: 35000, providerReference: 'REF-1234',
        destination: { kind } }), false, kind);
  }
});

test('unbound dispatch confirmation never settles', async () => {
  const doors = buildDeliveryDoors(envAll, {
    adapterKinds: ['venmo'],
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({
      status: 'delivered', provider_reference: 'REF-9', transfer_id: 'other',
      amount_minor: 35000, currency: 'USD', destination_kind: 'venmo',
      recipient_reference: 'rcpt-token',
    }) }),
  });
  const r = await doors.submit({ transferId: 't-350', amountMinor: 35000,
    recipientReference: 'rcpt-token', idempotencyKey: 'k-unbound',
    destinationKind: 'venmo' });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'DELIVERY_DOOR_UNBOUND_CONFIRMATION');
  assert.equal(r.providerReference, null);
});


test('direct readiness requires an explicitly ready external destination door', () => {
  const closed = directDestinations([]);
  assert.equal(closed.gmm_account.direct_ready, true);
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    assert.equal(closed[kind].direct_ready, false, kind);
    assert.ok(closed[kind].missing.length > 0, kind);
  }
  const summary = directStraightShotReadiness([]);
  assert.equal(summary.direct_ready, false);
  assert.equal(summary.venmo_direct_ready, false);
  const opened = directStraightShotReadiness(['venmo']);
  assert.equal(opened.direct_ready, true);
  assert.equal(opened.venmo_direct_ready, true);
  assert.equal(opened.destinations.bank.direct_ready, false);
});
