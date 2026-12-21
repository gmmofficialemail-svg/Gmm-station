import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { TransferService } from '../src/transfers.js';
import { buildFailClosedHostAdapters } from '../src/render-host-adapters.js';

const cfg = { owner_id:'owner', entity_id:'entity', sponsor_id:'gmm', program_id:'program',
  account_id:'source', account_number:'1234567890', internal_routing_code:'GMM00000001',
  mandate_reference:'mandate', approval_reference:'approval' };

async function setup(balance = 10000) {
  const store = new MemoryLedgerStore();
  await store.seedAccount('source', balance);
  await store.seedAccount('settlement', 0);
  const ledger = new Ledger(store);
  const pool = { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    query: async () => ({ rows: [{ account_id:'source', owner_id:'owner', entity_id:'entity',
      status:'active', currency:'USD', account_number:cfg.account_number,
      internal_routing_code:cfg.internal_routing_code, posted_minor:balance, reserved_minor:0 }] }) };
  const adapters = buildFailClosedHostAdapters({ pool, env: {
    GMM_SPONSORSHIP_JSON: JSON.stringify(cfg),
    GMM_SETTLEMENT_ACCOUNT_ID: 'settlement', GMM_WEBHOOK_SECRET: 'test-secret' } });
  const transfers = new TransferService({
    ledger, store, railAdapter: adapters.railAdapter,
    recipientVerifier: adapters.recipientVerifier,
    authorizationPolicy: async () => ({ approved:true, mandateReference:'mandate' }),
    settlementAccountId: 'settlement',
    verifyStatusEvidence: adapters.verifyStatusEvidence
  });
  return { store, ledger, transfers, adapters };
}

const bankDestination = { kind:'bank', name:'Recipient', routing_number:'021000021',
  account_number:'123456789', address:{ city:'Chicago', state:'IL', country:'US' } };

test('manual submit: prepared queue reserves once, masked, no SW- settlement', async () => {
  const { ledger, transfers } = await setup();
  const req = { ownerId:'owner', sourceAccountId:'source', destinationToken:'fp-1',
    destination: bankDestination, amountMinor:2500, idempotencyKey:'manual-1' };
  const created = await transfers.create(req);
  const again = await transfers.create(req);
  assert.equal(again.id, created.id);
  assert.equal(created.destination.bank_last4, '6789');
  assert.ok(!JSON.stringify(created).includes('123456789'));
  const prepared = await transfers.move(created.id);
  assert.equal(prepared.state, 'prepared_for_external_submit');
  assert.equal(prepared.providerReference, null);
  assert.equal(prepared.destinationKind, 'bank');
  assert.equal(prepared.destinationLast4, '6789');
  assert.equal((await ledger.balance('source')).reservedMinor, 2500);
  assert.equal((await ledger.balance('source')).postedMinor, 10000);
  // Moving again does not reserve or dispatch twice.
  const againMove = await transfers.move(created.id);
  assert.equal(againMove.state, 'prepared_for_external_submit');
  assert.equal((await ledger.balance('source')).reservedMinor, 2500);
  await assert.rejects(() => transfers.reconcileFromProvider(created.id),
    /MANUAL_EXTERNAL_SUBMIT_PENDING/);
});

test('manual submit: SW- proof rejected, exact bound proof settles, return reverses', async () => {
  const { ledger, transfers } = await setup();
  const created = await transfers.create({ ownerId:'owner', sourceAccountId:'source',
    destinationToken:'fp-2', destination: bankDestination, amountMinor:1000,
    idempotencyKey:'manual-2' });
  await transfers.move(created.id);
  await assert.rejects(() => transfers.markExternalSubmitted(created.id,
    { externalReference:'SW-internal', channel:'bank' }), /EXTERNAL_REFERENCE_INVALID/);
  const submitted = await transfers.markExternalSubmitted(created.id,
    { externalReference:'BANK-REF-2', channel:'bank' });
  assert.equal(submitted.state, 'submitted_externally');
  await assert.rejects(() => transfers.cancelPrepared(created.id),
    /TRANSFER_NOT_CANCELLABLE_AFTER_EXTERNAL_SUBMIT/);
  await assert.rejects(() => transfers.confirmExternal(created.id,
    { externalReference:'BANK-REF-2', amountMinor:999, currency:'USD',
      destinationKind:'bank', destinationLast4:'6789' }), /AMOUNT_MISMATCH/);
  await assert.rejects(() => transfers.confirmExternal(created.id,
    { externalReference:'BANK-REF-2', amountMinor:1000, currency:'USD',
      destinationKind:'venmo', destinationLast4:'6789' }), /KIND_MISMATCH/);
  await assert.rejects(() => transfers.confirmExternal(created.id,
    { externalReference:'BANK-REF-2', amountMinor:1000, currency:'USD',
      destinationKind:'bank', destinationLast4:'0000' }), /LAST4_MISMATCH/);
  const settled = await transfers.confirmExternal(created.id,
    { externalReference:'BANK-REF-2', amountMinor:1000, currency:'USD',
      destinationKind:'bank', destinationLast4:'6789' });
  assert.equal(settled.state, 'settled');
  assert.equal((await ledger.balance('source')).postedMinor, 9000);
  assert.equal((await ledger.balance('settlement')).postedMinor, 1000);
  const returned = await transfers.failExternal(created.id,
    { externalReference:'BANK-REF-2', status:'returned', reason:'account_closed' });
  assert.equal(returned.state, 'returned');
  assert.equal((await ledger.balance('source')).postedMinor, 10000);
  assert.equal((await ledger.balance('settlement')).postedMinor, 0);
});

test('manual submit: cancel before submit and fail after submit release reservation', async () => {
  const { ledger, transfers } = await setup();
  const a = await transfers.create({ ownerId:'owner', sourceAccountId:'source',
    destinationToken:'fp-3', destination: bankDestination, amountMinor:500,
    idempotencyKey:'manual-3' });
  await transfers.move(a.id);
  const cancelled = await transfers.cancelPrepared(a.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal((await ledger.balance('source')).reservedMinor, 0);

  const b = await transfers.create({ ownerId:'owner', sourceAccountId:'source',
    destinationToken:'fp-4', destination: bankDestination, amountMinor:700,
    idempotencyKey:'manual-4' });
  await transfers.move(b.id);
  await transfers.markExternalSubmitted(b.id,
    { externalReference:'BANK-REF-4', channel:'bank' });
  const failed = await transfers.failExternal(b.id,
    { externalReference:'BANK-REF-4', status:'failed', reason:'bank_rejected' });
  assert.equal(failed.state, 'failed');
  assert.equal((await ledger.balance('source')).reservedMinor, 0);
  assert.equal((await ledger.balance('source')).postedMinor, 10000);
});
