import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDestinationAdapters, destinationAdapterConfig } from '../src/destination-adapters.js';
import { EXTERNAL_DESTINATION_KINDS } from '../src/delivery-doors.js';

test('all destination adapters built, venmo first', () => {
  assert.equal(EXTERNAL_DESTINATION_KINDS.includes('venmo'), true);
  const adapters = buildDestinationAdapters({});
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    assert.equal(adapters[kind].adapterId, `gmm-${kind}-adapter`);
    assert.equal(typeof adapters[kind].submit, 'function');
    assert.equal(typeof adapters[kind].status, 'function');
    assert.equal(adapters[kind].configured, false);
  }
  assert.deepEqual(destinationAdapterConfig({}).venmo.missing_env, ['GMM_DESTINATION_VENMO_URL']);
});

test('unconfigured adapter fails closed, nothing sent', async () => {
  const adapters = buildDestinationAdapters({});
  await assert.rejects(() => adapters.venmo.submit({
    transferId: 't1', idempotencyKey: 'k1', amountMinor: 35000,
    destinationKind: 'venmo', recipientReference: 'r1',
  }), /VENMO_ADAPTER_NOT_CONFIGURED/);
});

test('configured adapter returns only bound confirmation', async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({
      provider_reference: 'dest-1', transfer_id: 't1', amount_minor: 35000,
      currency: 'USD', destination_kind: 'venmo', recipient_reference: 'r1',
      evidence_id: 'ev-1', status: 'delivered',
    }) };
  };
  const adapters = buildDestinationAdapters(
    { GMM_DESTINATION_VENMO_URL: 'https://destination.example/deliver' }, { fetchImpl });
  const out = await adapters.venmo.submit({
    transferId: 't1', idempotencyKey: 'k1', amountMinor: 35000,
    destinationKind: 'venmo', recipientReference: 'r1',
  });
  assert.equal(out.status, 'delivered');
  assert.equal(out.providerReference, 'dest-1');
  assert.equal(calls[0].opts.headers['Idempotency-Key'], 'k1');
  assert.ok(calls[0].opts.headers['X-GMM-Assertion']);
});

test('unbound confirmation rejected', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({
    provider_reference: 'dest-1', transfer_id: 'other', amount_minor: 35000,
    currency: 'USD', destination_kind: 'venmo', recipient_reference: 'r1', status: 'delivered',
  }) });
  const adapters = buildDestinationAdapters(
    { GMM_DESTINATION_VENMO_URL: 'https://destination.example/deliver' }, { fetchImpl });
  await assert.rejects(() => adapters.venmo.submit({
    transferId: 't1', idempotencyKey: 'k1', amountMinor: 35000,
    destinationKind: 'venmo', recipientReference: 'r1',
  }), /VENMO_ADAPTER_UNBOUND_CONFIRMATION/);
});
