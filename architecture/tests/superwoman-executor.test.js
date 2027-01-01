import test from 'node:test';
import assert from 'node:assert/strict';
import { createSuperwomanExecutor } from '../src/superwoman-executor.js';
import { createDestinationEndpoints } from '../src/destination-endpoints.js';
import { createDynamicWorkloadIdentity } from '../src/no-static-keys.js';
import { createSuperwomanRouteHandler } from '../src/superwoman-routes.js';
import { validProviderReference } from '../src/dispatch-status.js';

const KINDS = ['bank', 'venmo', 'card', 'western_union', 'moneygram', 'cash_app', 'onepay'];
const destinationFor = kind => kind === 'card'
  ? { kind, name: 'Valerica Treadway', cardholder_name: 'Valerica Treadway',
      card_number: '4242424242424242', expiration_month: 12,
      expiration_year: 2030, billing_postal_code: '60601' }
  : (kind === 'bank' || kind === 'venmo')
    ? { kind, name: 'Valerica Treadway', routing_number: '021000021',
        account_number: '123456789', account_type: 'checking' }
    : { kind, name: 'Valerica Treadway', handle: 'valerica-1234' };
const bodyFor = kind => ({
  transfer_id: `t-${kind}`, idempotency_key: `idem-exec-${kind}-1234`,
  amount_minor: 35000, currency: 'USD', destination_kind: kind,
  recipient_reference: `${kind}:••1234`, destination_last4: '1234',
  destination: destinationFor(kind),
  source_account_id: 'acct-1', adapter_id: `gmm-${kind}-adapter`,
});
// Bound verified evidence: verifier echoes the exact binding it checked.
const boundVerifier = async proof => ({
  verified: true, settled: true, status: 'settled',
  externalReference: proof.externalReference,
  transferId: proof.transferId, amountMinor: proof.amountMinor,
  currency: proof.currency, recipientReference: proof.recipientReference,
  destinationKind: proof.destinationKind,
  destinationLast4: proof.destinationLast4,
  evidenceReference: `EV-${proof.externalReference}`,
});

test('no dispatch configured: not_sent for all seven doors, never delivered', async () => {
  const executor = createSuperwomanExecutor();
  assert.equal(executor.report().dispatch_configured, false);
  assert.equal(executor.report().authorized, false);
  assert.equal(executor.report().money_route,
    'gmm_superwoman_welcome_to_destination');
  assert.equal(executor.report().dispatch_path,
    'gmm_superwoman_welcome_to_destination');
  assert.equal(executor.report().welcome_in_path, true);
  assert.equal(executor.money_route,
    'gmm_superwoman_welcome_to_destination');
  assert.equal(executor.dispatch_path,
    'gmm_superwoman_welcome_to_destination');
  assert.equal(executor.welcome_in_path, true);
  for (const kind of KINDS) {
    const r = await executor.execute(kind, bodyFor(kind));
    assert.equal(r.status, 'not_sent', kind);
    assert.equal(r.failure_reason, 'DISPATCH_NOT_CONFIGURED', kind);
    assert.equal(r.provider_reference, null, kind);
    assert.equal(r.external_reference, null, kind);
    assert.equal(r.provider_reference_is_external, false, kind);
    assert.match(r.internal_reference, new RegExp(`^GMM-EXEC-${kind.toUpperCase()}-`));
    assert.equal(await executor.deliveredProof(kind), null, kind);
    // Internal reference is not proof; external reference without a
    // verifier / after not_sent is not proof either.
    await assert.rejects(
      () => executor.confirm(r.execution_reference,
        { externalReference: r.internal_reference }),
      /REFERENCE_REQUIRED/);
    await assert.rejects(
      () => executor.confirm(r.execution_reference,
        { externalReference: 'EXT-FAKE-1' }),
      /ALREADY_FAILED/);
  }
  assert.equal((await executor.list({ status: 'delivered' })).length, 0);
  assert.equal((await executor.list({ status: 'not_sent' })).length, 7);
});

test('dispatch delivered + bound verified evidence: delivered with external reference', async () => {
  let dispatches = 0;
  const executor = createSuperwomanExecutor({
    dispatch: async kind => {
      dispatches++;
      return { status: 'delivered', external_reference: `EXT-${kind}-1` };
    },
    verifyExternalDelivery: boundVerifier,
  });
  for (const kind of KINDS) {
    const r = await executor.execute(kind, bodyFor(kind));
    assert.equal(r.status, 'delivered', kind);
    assert.equal(r.provider_reference, `EXT-${kind}-1`, kind);
    assert.equal(r.external_reference, `EXT-${kind}-1`, kind);
    assert.equal(r.evidence_reference, `EV-EXT-${kind}-1`, kind);
    assert.equal(r.provider_reference_is_external, true, kind);
    const dup = await executor.execute(kind, bodyFor(kind));
    assert.equal(dup.provider_reference, r.provider_reference, kind);
    const st = await executor.status(r.execution_reference, {
      transferId: `t-${kind}`, amountMinor: 35000,
      recipientReference: `${kind}:••1234`, destinationKind: kind,
    });
    assert.equal(st.status, 'delivered', kind);
    assert.equal((await executor.deliveredProof(kind)).recognitionReference,
      `EXT-${kind}-1`, kind);
  }
  assert.equal(dispatches, 7); // duplicates never re-dispatch
  assert.equal((await executor.list({ status: 'delivered' })).length, 7);
});

test('delivered claim with internal GMM-EXEC reference: outcome_unknown, no blind retry', async () => {
  let dispatches = 0;
  const executor = createSuperwomanExecutor({
    dispatch: async (kind, body) => {
      dispatches++;
      return { status: 'delivered', external_reference: body.execution_reference };
    },
    verifyExternalDelivery: boundVerifier,
  });
  const r = await executor.execute('venmo', bodyFor('venmo'));
  assert.equal(r.status, 'outcome_unknown');
  assert.equal(r.failure_reason, 'DELIVERED_REFERENCE_MISSING_OR_INTERNAL');
  assert.equal(r.provider_reference, null);
  assert.equal(await executor.deliveredProof('venmo'), null);
  const retry = await executor.execute('venmo', bodyFor('venmo'));
  assert.equal(retry.status, 'outcome_unknown');
  assert.equal(dispatches, 1); // may have sent: never re-dispatch blind
  // Bound verified external proof resolves it.
  const confirmed = await executor.confirm(r.execution_reference,
    { externalReference: 'VENMO-EXT-9' });
  assert.equal(confirmed.status, 'delivered');
  assert.equal(confirmed.provider_reference, 'VENMO-EXT-9');
  await assert.rejects(
    () => executor.fail(r.execution_reference, { reason: 'x' }),
    /ALREADY_DELIVERED/);
});

test('delivered claim without bound verified evidence: outcome_unknown', async () => {
  // No verifier at all.
  const noVerifier = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'delivered', external_reference: 'EXT-1' }),
  });
  const a = await noVerifier.execute('bank', bodyFor('bank'));
  assert.equal(a.status, 'outcome_unknown');
  assert.equal(a.failure_reason, 'EXTERNAL_VERIFIER_NOT_CONFIGURED');
  await assert.rejects(
    () => noVerifier.confirm(a.execution_reference,
      { externalReference: 'EXT-1' }),
    /PROOF_NOT_VERIFIED:EXTERNAL_VERIFIER_NOT_CONFIGURED/);

  // Verifier reports a different amount: unbound, not delivered.
  const mismatch = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'settled', external_reference: 'EXT-2' }),
    verifyExternalDelivery: async proof => ({
      ...(await boundVerifier(proof)), amountMinor: proof.amountMinor + 1,
    }),
  });
  const b = await mismatch.execute('bank', bodyFor('bank'));
  assert.equal(b.status, 'outcome_unknown');
  assert.equal(b.failure_reason, 'EXTERNAL_EVIDENCE_AMOUNT_MISMATCH');
  assert.equal(await mismatch.deliveredProof('bank'), null);

  // Verifier says verified but omits binding fields: incomplete.
  const thin = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'delivered', external_reference: 'EXT-3' }),
    verifyExternalDelivery: async () => ({ verified: true }),
  });
  const c = await thin.execute('bank', bodyFor('bank'));
  assert.equal(c.status, 'outcome_unknown');
  assert.equal(c.failure_reason, 'EXTERNAL_EVIDENCE_BINDING_INCOMPLETE');
});

test('dispatch throws or answers submitted: outcome_unknown until bound confirm', async () => {
  let dispatches = 0;
  const throwing = createSuperwomanExecutor({
    dispatch: async () => { dispatches++; throw new Error('timeout'); },
    verifyExternalDelivery: boundVerifier,
  });
  const a = await throwing.execute('card', bodyFor('card'));
  assert.equal(a.status, 'outcome_unknown');
  assert.equal(a.failure_reason, 'GMM_DISPATCH_OUTCOME_UNKNOWN');
  await throwing.execute('card', bodyFor('card'));
  assert.equal(dispatches, 1);

  const submitted = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'submitted', external_reference: 'EXT-SUB-1' }),
    verifyExternalDelivery: async proof => proof.externalReference === 'EXT-SUB-1'
      ? boundVerifier(proof)
      : { verified: false },
  });
  const b = await submitted.execute('venmo', bodyFor('venmo'));
  assert.equal(b.status, 'outcome_unknown');
  await assert.rejects(
    () => submitted.confirm(b.execution_reference,
      { externalReference: 'GMM-EXEC-VENMO-ABC' }),
    /REFERENCE_REQUIRED/);
  await assert.rejects(
    () => submitted.confirm(b.execution_reference,
      { externalReference: 'EXT-OTHER-1' }),
    /PROOF_NOT_VERIFIED/);
  const confirmed = await submitted.confirm(b.execution_reference,
    { externalReference: 'EXT-SUB-1' });
  assert.equal(confirmed.status, 'delivered');
});

test('explicit dispatch rejection: failed, retry may re-dispatch', async () => {
  let dispatches = 0;
  const executor = createSuperwomanExecutor({
    dispatch: async () => {
      dispatches++;
      return dispatches === 1
        ? { status: 'rejected', reason: 'DESTINATION_REJECTED' }
        : { status: 'delivered', external_reference: 'EXT-RETRY-1' };
    },
    verifyExternalDelivery: boundVerifier,
  });
  const a = await executor.execute('cash_app', bodyFor('cash_app'));
  assert.equal(a.status, 'failed');
  assert.equal(a.failure_reason, 'DESTINATION_REJECTED');
  const b = await executor.execute('cash_app', bodyFor('cash_app'));
  assert.equal(b.status, 'delivered');
  assert.equal(dispatches, 2);
  await assert.rejects(
    () => executor.execute('cash_app', { ...bodyFor('cash_app'), amount_minor: 1 }),
    /IDEMPOTENCY_CONFLICT/);
});

test('executor without bound full destination is not_sent, never delivered', async () => {
  const executor = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'delivered', external_reference: 'EXT-X-1' }),
    verifyExternalDelivery: boundVerifier,
  });
  const { destination, ...noDestination } = bodyFor('card');
  const r = await executor.execute('card', noDestination);
  assert.equal(r.status, 'not_sent');
  assert.equal(r.failure_reason, 'DESTINATION_FULL_DETAILS_MISSING');
  const masked = await executor.execute('card', {
    ...bodyFor('card'), idempotency_key: 'idem-exec-masked-1234',
    destination: { kind: 'card', card_last4: '4242' },
  });
  assert.equal(masked.status, 'not_sent');
});

test('internal prefixes are never provider proof', () => {
  for (const ref of ['GMM-EXEC-VENMO-ABC123', 'GMM-DOOR-1', 'GMM-WELCOME-1',
    'SW-1234', 'superwoman-1', 'internal-1', 'gmm_account_1',
    '4242424242424242']) {
    assert.equal(validProviderReference(ref), null, ref);
  }
  assert.equal(validProviderReference('EXT-1234'), 'EXT-1234');
});

test('destination endpoint: delivered only with dispatch + bound proof', async () => {
  const identity = createDynamicWorkloadIdentity();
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
  const call = endpoints => endpoints.handle({
    method: 'POST', path: '/v1/gmm/destinations/venmo/deliver',
    headers, body, rawBody,
  });

  const noDispatch = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
    executor: createSuperwomanExecutor(),
    configuredKinds: KINDS,
  });
  const denied = await call(noDispatch);
  assert.equal(denied.body.status, 'failed'); // endpoint maps not_sent family
  assert.equal(denied.body.external_delivery, false);
  assert.equal(denied.body.provider_reference, null);

  const executor = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'delivered', external_reference: 'VENMO-EXT-350' }),
    verifyExternalDelivery: boundVerifier,
  });
  const endpoints = createDestinationEndpoints({
    trustedFingerprints: [identity.fingerprint],
    executor,
    configuredKinds: KINDS,
  });
  const r = await call(endpoints);
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, true);
  assert.equal(r.body.status, 'delivered');
  assert.equal(r.body.external_delivery, true);
  assert.equal(r.body.provider_reference, 'VENMO-EXT-350');
  const st = await endpoints.handle({
    method: 'GET',
    path: `/v1/gmm/destinations/venmo/status/${r.body.provider_reference}`,
    headers: { ...headers, 'x-gmm-transfer-id': body.transfer_id },
  });
  assert.equal(st.body.status, 'delivered');
  assert.equal(st.body.external_delivery, true);
});

test('owner execution routes: confirm requires bound external proof', async () => {
  const executor = createSuperwomanExecutor({
    dispatch: async () => ({ status: 'submitted', external_reference: 'CASHAPP-EXT-1' }),
    verifyExternalDelivery: boundVerifier,
  });
  const queued = await executor.execute('cash_app', bodyFor('cash_app'));
  assert.equal(queued.status, 'outcome_unknown');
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
  assert.equal(list.body.executions[0].execution_reference, queued.execution_reference);
  assert.equal(list.body.executions[0].status, 'outcome_unknown');

  // Internal reference via the route: refused, still not delivered.
  const internal = await handle({
    method: 'POST', path: '/v1/superwoman/executions/confirm', headers: {},
    body: {
      execution_reference: queued.execution_reference,
      external_reference: queued.internal_reference,
    },
  });
  assert.notEqual(internal.status, 200);

  const confirm = await handle({
    method: 'POST', path: '/v1/superwoman/executions/confirm', headers: {},
    body: {
      execution_reference: queued.execution_reference,
      external_reference: 'CASHAPP-EXT-1',
    },
  });
  assert.equal(confirm.status, 200);
  assert.equal(confirm.body.execution.status, 'delivered');
  assert.equal(confirm.body.execution.provider_reference, 'CASHAPP-EXT-1');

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

import { TransferAuthorizationPolicy, MAX_EXTERNAL_SEND_MINOR }
  from '../src/authorization.js';
import { TransferService } from '../src/transfers.js';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';

const goodPolicy = (over = {}) => new TransferAuthorizationPolicy({
  ownership: { assertOwner: async () => ({ mandateReference: 'mandate-1' }) },
  sponsorship: { requireActive: async () => ({ approvalReference: 'approval-1' }) },
  limits: { check: async () => ({ approved: true, reference: 'limit-1' }) },
  consent: { verify: async () => ({ approved: true, reference: 'consent-1' }) },
  ...over,
});
const sendArgs = {
  ownerId: 'owner', entityId: 'entity', sourceAccountId: 'source',
  amountMinor: 35000, destinationToken: 'venmo-token',
  sponsorId: 'gmm', programId: 'program', mandateReference: 'mandate-1',
};

test('authorization: all gates pass with real references, no GMM-AUTHORIZED stamp', async () => {
  const r = await goodPolicy().authorize(sendArgs);
  assert.deepEqual(r, {
    approved: true, mandateReference: 'mandate-1',
    sponsorshipReference: 'approval-1', consentReference: 'consent-1',
    limitReference: 'limit-1',
  });
});

test('authorization: every gate fails closed', async () => {
  await assert.rejects(() => goodPolicy().authorize(
    { ...sendArgs, amountMinor: MAX_EXTERNAL_SEND_MINOR + 1 }),
    /TRANSFER_LIMIT_EXCEEDED/); // $150,000 ceiling
  await assert.rejects(() => goodPolicy().authorize(
    { ...sendArgs, mandateReference: 'body-flag-mandate' }),
    /MANDATE_REFERENCE_MISMATCH/);
  await assert.rejects(() => goodPolicy().authorize(
    { ...sendArgs, sponsorId: null }),
    /OWNER_ENTITY_SOURCE_RECIPIENT_AND_SPONSOR_REQUIRED/);
  await assert.rejects(() => goodPolicy({
    ownership: { assertOwner: async () => { throw new Error('ENTITY_ACCOUNT_OWNERSHIP_MISMATCH'); } },
  }).authorize(sendArgs), /OWNERSHIP_MISMATCH/);
  await assert.rejects(() => goodPolicy({
    sponsorship: { requireActive: async () => { throw new Error('SPONSORSHIP_NOT_AUTHORIZED'); } },
  }).authorize(sendArgs), /SPONSORSHIP_NOT_AUTHORIZED/);
  await assert.rejects(() => goodPolicy({
    limits: { check: async () => ({ approved: false, reference: null }) },
  }).authorize(sendArgs), /TRANSFER_LIMIT_EXCEEDED/);
  await assert.rejects(() => goodPolicy({
    consent: { verify: async () => ({ approved: true, reference: null }) },
  }).authorize(sendArgs), /TRANSFER_CONSENT_REQUIRED/);
  assert.throws(() => new TransferAuthorizationPolicy(
    { ownership: {}, sponsorship: {}, limits: {}, consent: {} }),
    /assertOwner required/);
});

test('transfer dispatch throw: ambiguous, reservation held, never released', async () => {
  const store = new MemoryLedgerStore();
  await store.seedAccount('source', 100000);
  const ledger = new Ledger(store);
  const transfers = new TransferService({
    ledger, store,
    railAdapter: { railType: 'institution', providerId: 'test-rail',
      submit: async () => { throw new Error('timeout'); },
      status: async () => ({}) },
    recipientVerifier: async () => ({ verified: true, recipientReference: 'rcpt-1' }),
    authorizationPolicy: async () => ({ approved: true, mandateReference: 'mandate-1' }),
    verifyStatusEvidence: async () => true,
  });
  const created = await transfers.create({
    ownerId: 'owner', sourceAccountId: 'source', destinationToken: 'tok',
    destination: { kind: 'venmo', handle_last4: '1234' },
    amountMinor: 35000, idempotencyKey: 'ambig-1',
  });
  const result = await transfers.move(created.id);
  assert.equal(result.state, 'ambiguous');
  assert.equal(result.lastErrorCode, 'DISPATCH_OUTCOME_UNKNOWN');
  const bal = await ledger.balance('source');
  assert.equal(bal.reservedMinor, 35000); // held, not released
  assert.equal(bal.postedMinor, 100000);
});

test('transfer delivered claim without bound verified evidence: ambiguous, not settled', async () => {
  const store = new MemoryLedgerStore();
  await store.seedAccount('source', 100000);
  await store.seedAccount('settlement', 0);
  const ledger = new Ledger(store);
  const transfers = new TransferService({
    ledger, store, settlementAccountId: 'settlement',
    railAdapter: { railType: 'institution', providerId: 'test-rail',
      submit: async () => ({ accepted: true, state: 'delivered',
        providerReference: 'GMM-EXEC-VENMO-ABC' }),
      status: async () => ({}) },
    recipientVerifier: async () => ({ verified: true, recipientReference: 'rcpt-1' }),
    authorizationPolicy: async () => ({ approved: true, mandateReference: 'mandate-1' }),
    verifyStatusEvidence: async () => true,
  });
  const created = await transfers.create({
    ownerId: 'owner', sourceAccountId: 'source', destinationToken: 'tok',
    destination: { kind: 'venmo', handle_last4: '1234' },
    amountMinor: 35000, idempotencyKey: 'ambig-2',
  });
  const result = await transfers.move(created.id);
  assert.equal(result.state, 'ambiguous');
  assert.equal(result.providerReference, null); // internal ref never stored as proof
  assert.equal((await ledger.balance('source')).reservedMinor, 35000);
  // Authoritative settled evidence with internal reference is refused.
  await assert.rejects(() => transfers.applyAuthoritativeStatus(created.id, {
    state: 'settled', source: 'test-rail', evidenceId: 'GMM-EXEC-1',
    providerReference: 'GMM-EXEC-VENMO-ABC', transferId: created.id,
    amountMinor: 35000, currency: 'USD', recipientReference: 'rcpt-1',
  }), /PROVIDER_STATUS_BINDING_MISMATCH/);
});
