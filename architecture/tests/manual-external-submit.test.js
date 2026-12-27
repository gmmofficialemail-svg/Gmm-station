import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { TransferService } from '../src/transfers.js';
import { buildFailClosedHostAdapters } from '../src/render-host-adapters.js';
import { displayStatus, endpointStatus, directStraightShotReadiness } from '../src/direct-straight-shot.js';
import { createSuperwomanRouteHandler, SUPERWOMAN_ROUTE_PATHS } from '../src/superwoman-routes.js';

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
    GMM_SETTLEMENT_ACCOUNT_ID: 'settlement', GMM_WEBHOOK_SECRET: 'test-secret' },
    fetchImpl: async (url, opts={}) => { const b=JSON.parse(opts.body);
      return { ok:true, status:200, json: async () => ({ status:'submitted',
        provider_reference:'WELCOME-'+b.destination_kind, transfer_id:b.transfer_id,
        amount_minor:b.amount_minor, currency:'USD', destination_kind:b.destination_kind,
        recipient_reference:b.recipient_reference, evidence_id:'EV-'+b.transfer_id }) }; } });
  const transfers = new TransferService({
    ledger, store, railAdapter: adapters.railAdapter,
    recipientVerifier: adapters.recipientVerifier,
    authorizationPolicy: async () => ({ approved:true, mandateReference:'mandate' }),
    settlementAccountId: 'settlement',
    verifyStatusEvidence: adapters.verifyStatusEvidence
  });
  return { store, ledger, transfers, adapters };
}

test('direct straight shot: every destination dispatches through Welcome, submitted not settled', async () => {
  const kinds = ['bank','venmo','card','western_union','moneygram','cash_app','onepay'];
  for (const kind of kinds) {
    const { ledger, transfers } = await setup();
    const destination = kind === 'bank'
      ? { kind, name:'Recipient', routing_number:'021000021', account_number:'123456789' }
      : kind === 'card'
        ? { kind, name:'Recipient', card_number:'4111111111111111' }
        : { kind, name:'Recipient', handle:'recipient-handle' };
    const created = await transfers.create({ ownerId:'owner', sourceAccountId:'source',
      destinationToken:'fp-' + kind, destination, amountMinor:2500,
      idempotencyKey:'direct-' + kind });
    assert.ok(!JSON.stringify(created).includes('123456789'));
    const result = await transfers.move(created.id);
    assert.equal(result.state, 'submitted', kind);
    assert.ok(result.providerReference, kind);
    const balance = await ledger.balance('source');
    assert.equal(balance.postedMinor, 10000, kind);
    assert.equal(balance.reservedMinor, 2500, kind);
    assert.equal(endpointStatus({ kind, state:'failed' }), 'direct_gmm_to_' + kind);
  }
  const readiness = directStraightShotReadiness();
  assert.equal(readiness.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(readiness.direct_ready, true);
  assert.equal(readiness.venmo_direct_ready, true);
  const oneDoorReady = directStraightShotReadiness(['venmo']);
  assert.equal(oneDoorReady.direct_ready, true);
  assert.equal(oneDoorReady.venmo_direct_ready, true);
  assert.equal(oneDoorReady.destinations.bank.direct_ready, true);
  assert.deepEqual(oneDoorReady.missing, []);
  assert.equal(readiness.destinations.gmm_account.direct_ready, true);
  assert.equal(readiness.architectures_total, 31);
  assert.equal(readiness.external_provider_in_code, true);
});

test('direct straight shot: endpoint status never delivered without evidence', () => {
  assert.equal(endpointStatus({ kind:'venmo', state:'settled' }), 'direct_gmm_to_venmo');
  assert.equal(endpointStatus({ kind:'venmo', state:'settled', evidence:true }), 'delivered');
  assert.equal(endpointStatus({ kind:'bank', state:'submitted' }), 'direct_pending_evidence');
  assert.equal(displayStatus('prepared_for_external_submit'), 'in_progress_in_gmm_not_delivered');
  assert.equal(endpointStatus({ kind:'venmo', state:'prepared_for_external_submit' }),
    'in_progress_in_gmm_not_delivered');
});

test('legacy in-flight record preserved, display-mapped, never auto-submitted', async () => {
  const { store, ledger, transfers } = await setup(100000);
  const created = await transfers.create({ ownerId:'owner', sourceAccountId:'source',
    destinationToken:'fp-legacy', destination:{ kind:'venmo', name:'Recipient', handle:'someone' },
    amountMinor:35000, idempotencyKey:'direct-legacy' });
  // Simulate the pre-existing stored record + reservation exactly as-is.
  await ledger.reserve({ accountId:'source', amountMinor:35000, transferId:created.id });
  await store.transact(async tx => {
    const t = tx.transfers.get(created.id);
    t.state = 'prepared_for_external_submit';
    t.history.push({ state:'prepared_for_external_submit', at:new Date().toISOString() });
  });
  const stored = await transfers.get(created.id);
  assert.equal(stored.state, 'prepared_for_external_submit'); // untouched in storage
  assert.equal(displayStatus(stored.state), 'in_progress_in_gmm_not_delivered');
  await assert.rejects(() => transfers.reconcileFromProvider(created.id),
    /IN_PROGRESS_IN_GMM_NOT_DELIVERED/);
  assert.equal((await ledger.balance('source')).reservedMinor, 35000);
  // Owner-decision cancel is the only release path; nothing auto-runs.
  const cancelled = await transfers.cancelPrepared(created.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal((await ledger.balance('source')).reservedMinor, 0);
  assert.equal((await ledger.balance('source')).postedMinor, 100000);
});

test('removed manual endpoints answer 410, direct readiness honest', async () => {
  const handler = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, getTransfer: async () => ({ ownerId:'owner' }),
      executeTransfer(){}, reconcileTransfer(){} },
    authenticateOwner: async () => ({ authenticated:true, ownerId:'owner' }),
    getReadiness: async () => ({ ready:false, outgoingMode:'direct_gmm_straight_shot',
      directReady:false, venmoDirectReady:false,
      destinations:directStraightShotReadiness().destinations,
      directMissing:directStraightShotReadiness().missing, detail:'door not configured' })
  });
  for (const path of [SUPERWOMAN_ROUTE_PATHS.externalSubmit,
      SUPERWOMAN_ROUTE_PATHS.externalConfirm, SUPERWOMAN_ROUTE_PATHS.externalFail]) {
    const res = await handler({ method:'POST', path, headers:{}, body:{ transfer_id:'x' } });
    assert.equal(res.status, 410, path);
    assert.equal(res.body.outgoing_mode, 'direct_gmm_straight_shot');
    assert.ok(!JSON.stringify(res.body).includes('prepared_for'));
  }
  const readiness = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.readiness });
  assert.equal(readiness.body.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(readiness.body.direct_ready, true);
  assert.deepEqual(readiness.body.destinations.cash_app.missing, []);
  assert.equal(readiness.body.architectures_total, 31);
});
