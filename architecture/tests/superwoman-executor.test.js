import test from 'node:test';
import assert from 'node:assert/strict';
import { createSuperwomanExecutor } from '../src/superwoman-executor.js';
import { createDestinationEndpoints } from '../src/destination-endpoints.js';
import { createDynamicWorkloadIdentity } from '../src/no-static-keys.js';
import { createSuperwomanRouteHandler } from '../src/superwoman-routes.js';

const KINDS = ['bank', 'venmo', 'card', 'western_union', 'moneygram', 'cash_app', 'onepay'];
const bodyFor = kind => ({
  transfer_id: `t-${kind}`, idempotency_key: `idem-exec-${kind}-1234`,
  amount_minor: 35000, currency: 'USD', destination_kind: kind,
  recipient_reference: `${kind}:••1234`, destination_last4: '1234',
  source_account_id: 'acct-1', adapter_id: `gmm-${kind}-adapter`,
});

test('Superwoman executor queues all seven, proof after execution delivers', async () => {
  const executor = createSuperwomanExecutor({
    verifyExternalDelivery: async proof => ({
      verified: proof.externalReference === `EXT-${proof.destinationKind}-1` &&
        proof.transferId === `t-${proof.destinationKind}` &&
        proof.amountMinor === 35000 && proof.currency === 'USD' &&
        proof.recipientReference === `${proof.destinationKind}:••1234`,
      evidenceReference: `VERIFIED-${proof.destinationKind}-1`,
    }),
  });
  assert.equal(executor.executor, 'Superwoman');
  assert.equal(executor.report().executor_present, true);
  for (const kind of KINDS) {
    const queued = await executor.execute(kind, bodyFor(kind));
    assert.equal(queued.status, 'submitted', kind);
    assert.equal(queued.provider_reference_is_external, false, kind);
    assert.equal(queued.execution_status, 'awaiting_superwoman_execution');
    assert.equal(queued.executor, 'Superwoman');
    assert.match(queued.provider_reference, new RegExp(`^GMM-EXEC-${kind.toUpperCase()}-`));
    const dup = await executor.execute(kind, bodyFor(kind));
    assert.equal(dup.provider_reference, queued.provider_reference);
    const processing = await executor.status(queued.provider_reference, {
      transferId: `t-${kind}`, amountMinor: 35000,
      recipientReference: `${kind}:••1234`, destinationKind: kind,
    });
    assert.equal(processing.status, 'submitted');
    assert.equal(await executor.deliveredProof(kind), null);
    const delivered = await executor.confirm(queued.provider_reference, {
      externalReference: `EXT-${kind}-1`,
      evidenceReference: 'OWNER_SUPPLIED_UNVERIFIED_STRING',
    });
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.external_reference, `EXT-${kind}-1`);
    assert.equal(delivered.evidence_reference, `VERIFIED-${kind}-1`);
    const proof = await executor.deliveredProof(kind);
    assert.equal(proof.recognitionReference, `EXT-${kind}-1`);
    const settled = await executor.status(queued.provider_reference, {
      transferId: `t-${kind}`,
    });
    assert.equal(settled.status, 'delivered');
  }
  assert.deepEqual(await executor.list({ status: 'awaiting_superwoman_execution' }), []);
  assert.equal((await executor.list({ status: 'delivered' })).length, 7);
});

test('executor idempotency conflict and proof requirements are enforced', async () => {
  const executor = createSuperwomanExecutor();
  const queued = await executor.execute('venmo', bodyFor('venmo'));
  await assert.rejects(
    () => executor.execute('venmo', { ...bodyFor('venmo'), amount_minor: 1 }),
    /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(
    () => executor.confirm(queued.provider_reference, {
      externalReference: 'EXT-VENMO-UNVERIFIED',
    }),
    /SUPERWOMAN_EXTERNAL_DELIVERY_NOT_VERIFIED/);
  const failed = await executor.fail(queued.provider_reference, {
    reason: 'recipient_account_closed',
  });
  assert.equal(failed.status, 'failed');
  await assert.rejects(
    () => executor.confirm(queued.provider_reference, { externalReference: 'X' }),
    /ALREADY_FAILED/);
});

test('destination endpoint with Superwoman executor: submitted, then delivered on confirm', async () => {
  const identity = createDynamicWorkloadIdentity();
  const executor = createSuperwomanExecutor({
    verifyExternalDelivery: async proof => ({
      verified: proof.externalReference === 'VENMO-EXT-350' &&
        proof.transferId === bodyFor('venmo').transfer_id &&
        proof.amountMinor === 35000 && proof.currency === 'USD' &&
        proof.destinationKind === 'venmo',
      evidenceReference: 'VENMO-STATUS-EVIDENCE-350',
    }),
  });
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
    executor,
    configuredKinds: KINDS,
  });
  const report = endpoints.report();
  for (const kind of KINDS) {
    assert.equal(report[kind].activated, false, kind);
    assert.equal(report[kind].executor_present, true, kind);
    assert.equal(report[kind].executor, 'Superwoman', kind);
  }
  const body = bodyFor('venmo');
  const rawBody = JSON.stringify(body);
  const a = identity.signAssertion({
    destinationKind: 'venmo', transferId: body.transfer_id,
    idempotencyKey: body.idempotency_key, payload: rawBody,
  });
  const headers = {
    'x-gmm-assertion': a.assertion,
    'x-gmm-workload-public-key': a.publicKey,
    'x-gmm-destination-kind': 'venmo',
    'idempotency-key': body.idempotency_key,
  };
  const r = await endpoints.handle({
    method: 'POST', path: '/v1/gmm/destinations/venmo/deliver',
    headers, body, rawBody,
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, true);
  assert.equal(r.body.status, 'submitted');
  assert.equal(r.body.external_delivery, false);

  const statusHeaders = {
    ...headers, 'x-gmm-transfer-id': body.transfer_id,
  };
  const processing = await endpoints.handle({
    method: 'GET',
    path: `/v1/gmm/destinations/venmo/status/${r.body.provider_reference}`,
    headers: statusHeaders,
  });
  assert.equal(processing.body.status, 'submitted');

  await executor.confirm(r.body.provider_reference, {
    externalReference: 'VENMO-EXT-350',
  });
  const delivered = await endpoints.handle({
    method: 'GET',
    path: `/v1/gmm/destinations/venmo/status/${r.body.provider_reference}`,
    headers: statusHeaders,
  });
  assert.equal(delivered.body.status, 'delivered');
  assert.equal(delivered.body.external_delivery, true);
  assert.equal(delivered.body.external_reference, 'VENMO-EXT-350');
});

test('owner execution routes list and confirm Superwoman executions', async () => {
  const executor = createSuperwomanExecutor({
    verifyExternalDelivery: async proof => ({
      verified: proof.externalReference === 'CASHAPP-EXT-1',
      evidenceReference: 'CASHAPP-STATUS-EVIDENCE-1',
    }),
  });
  const queued = await executor.execute('cash_app', bodyFor('cash_app'));
  const handle = createSuperwomanRouteHandler({
    gmm: {
      createTransfer() {}, executeTransfer() {},
      reconcileTransfer() {}, getTransfer() {},
    },
    authenticateOwner: async () => ({ authenticated: true, ownerId: 'owner-1' }),
    superwomanExecutor: executor,
  });
  const list = await handle({
    method: 'GET', path: '/v1/superwoman/executions', headers: {}, query: {},
  });
  assert.equal(list.status, 200);
  assert.equal(list.body.executor, 'Superwoman');
  assert.equal(list.body.executions.length, 1);
  assert.equal(list.body.executions[0].execution_reference, queued.provider_reference);

  const confirm = await handle({
    method: 'POST', path: '/v1/superwoman/executions/confirm', headers: {},
    body: {
      execution_reference: queued.provider_reference,
      external_reference: 'CASHAPP-EXT-1',
    },
  });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.execution.status, 'delivered');

  const unauthenticated = createSuperwomanRouteHandler({
    gmm: {
      createTransfer() {}, executeTransfer() {},
      reconcileTransfer() {}, getTransfer() {},
    },
    authenticateOwner: async () => ({ authenticated: false }),
    superwomanExecutor: executor,
  });
  const denied = await unauthenticated({
    method: 'GET', path: '/v1/superwoman/executions', headers: {}, query: {},
  });
  assert.equal(denied.status, 401);
});
