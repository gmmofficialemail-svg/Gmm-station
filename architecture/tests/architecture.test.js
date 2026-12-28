import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger, TransferService, createSuperwomanGMM, validateRailProvisioning, StationImportRegister, LegacyTransferCaseRegister, KNOWN_LEGACY_TRANSFER_CASES } from '../src/index.js';

test('double-entry posting balances both sides and is idempotent', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('owner', 5000); await store.seedAccount('clearing', 0);
  const ledger = new Ledger(store);
  const a = await ledger.postDoubleEntry({ debitAccountId: 'owner', creditAccountId: 'clearing', amountMinor: 1200, reference: 'journal-1' });
  const b = await ledger.postDoubleEntry({ debitAccountId: 'owner', creditAccountId: 'clearing', amountMinor: 1200, reference: 'journal-1' });
  assert.equal(a.id, b.id); assert.equal((await ledger.balance('owner')).postedMinor, 3800); assert.equal((await ledger.balance('clearing')).postedMinor, 1200);
});
test('reservation prevents spending reserved funds', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('a', 1000); const ledger = new Ledger(store);
  await ledger.reserve({ accountId: 'a', amountMinor: 800, transferId: 't1' });
  assert.equal((await ledger.balance('a')).availableMinor, 200);
  await assert.rejects(() => ledger.reserve({ accountId: 'a', amountMinor: 300, transferId: 't2' }), /INSUFFICIENT_AVAILABLE_FUNDS/);
});
test('duplicate transfer request returns same transfer', async () => {
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store); const transfers = new TransferService({ ledger, store, recipientVerifier: async()=>({verified:true,institutionReference:'r'}), authorizationPolicy: async()=>({approved:true,mandateReference:'mandate-test'}) });
  const req = { ownerId:'o', sourceAccountId:'a', destinationToken:'alias', amountMinor:100, idempotencyKey:'client-1' };
  const a = await transfers.create(req), b = await transfers.create(req); assert.equal(a.id, b.id);
});
test('no rail provisioning fails closed; no local success is fabricated', async () => {
  assert.equal(validateRailProvisioning({}).ready, false);
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store); const transfers = new TransferService({ ledger, store, recipientVerifier: async()=>({verified:true,institutionReference:'r'}), authorizationPolicy: async()=>({approved:true,mandateReference:'mandate-test'}) });
  const t = await transfers.create({ownerId:'o',sourceAccountId:'a',destinationToken:'alias',amountMinor:100,idempotencyKey:'x'});
  await assert.rejects(() => transfers.move(t.id), /DELIVERY_DOOR_UNAVAILABLE/);
});
test('GMM source account dispatches: GMM is originating provider, no institution binding gate', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('gmm-internal-account', 1000);
  const ledger = new Ledger(store); let submitCount = 0;
  const railAdapter = { railType:'institution', providerId:'test-bank-rail', submit:async()=>{submitCount++;return {accepted:true,providerReference:'must-not-submit'};} };
  const transfers = new TransferService({
    ledger, store, railAdapter, requireInstitutionSourceAccountId:true,
    recipientVerifier:async()=>({verified:true,institutionReference:'recipient-ref'}),
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'})
  });
  const created=await transfers.create({ownerId:'owner',sourceAccountId:'gmm-internal-account',destinationToken:'recipient',amountMinor:100,idempotencyKey:'missing-bank-binding-0001'});
  const moved=await transfers.move(created.id);
  assert.equal(moved.state,'submitted');
  assert.equal(submitCount,1);
});

test('insufficient funds fail the transfer before the institution rail is called', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('source', 0);
  const ledger = new Ledger(store); let submitCount = 0;
  const railAdapter = { railType:'institution', providerId:'test-bank-rail', submit:async()=>{submitCount++;return {accepted:true,providerReference:'must-not-submit'};} };
  const transfers = new TransferService({
    ledger, store, railAdapter,
    recipientVerifier:async()=>({verified:true,institutionReference:'recipient-ref'}),
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'})
  });
  const created=await transfers.create({ownerId:'owner',sourceAccountId:'source',destinationToken:'recipient',amountMinor:100,idempotencyKey:'insufficient-funds-0001'});
  const result=await transfers.move(created.id);
  assert.equal(result.state,'failed');
  assert.equal(result.lastErrorCode,'INSUFFICIENT_AVAILABLE_FUNDS');
  assert.equal(submitCount,0);
  const balance=await ledger.balance('source');
  assert.equal(balance.postedMinor,0);
  assert.equal(balance.reservedMinor,0);
});

test('dispatch confirmation completes without a pre-existing clearing account', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('source', 1000);
  const ledger = new Ledger(store);
  const railAdapter = { railType:'institution', providerId:'test-bank-rail',
    submit:async()=>({accepted:true,providerReference:'provider-settle-no-clearing'}) };
  const transfers = new TransferService({
    ledger, store, railAdapter,
    recipientVerifier:async()=>({verified:true,institutionReference:'recipient-ref'}),
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'}),
    verifyStatusEvidence:async()=>true
  });
  const created=await transfers.create({ownerId:'owner',sourceAccountId:'source',destinationToken:'external-recipient',amountMinor:250,idempotencyKey:'settle-without-clearing-0001'});
  const submitted=await transfers.move(created.id);
  assert.equal(submitted.state,'submitted');
  const evidence={source:'test-bank-rail',providerReference:'provider-settle-no-clearing',state:'settled',
    evidenceId:'provider-event-1',transferId:created.id,sourceAccountId:'source',
    recipientReference:'recipient-ref',amountMinor:250,currency:'USD'};
  const done=await transfers.applyAuthoritativeStatus(created.id,evidence);
  assert.equal(done.state,'settled');
  const balance=await ledger.balance('source');
  assert.equal(balance.postedMinor,750);
  assert.equal(balance.reservedMinor,0);
  assert.equal(store.journals.size,1);
});

test('settled confirmation without a reservation cannot capture funds', async () => {
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store); const transfers = new TransferService({ ledger, store, recipientVerifier: async()=>({verified:true,institutionReference:'r'}), authorizationPolicy: async()=>({approved:true,mandateReference:'mandate-test'}) });
  const t = await transfers.create({ownerId:'o',sourceAccountId:'a',destinationToken:'alias',amountMinor:100,idempotencyKey:'x'});
  await assert.rejects(() => transfers.applyAuthoritativeStatus(t.id,{authoritative:true,providerReference:'wrong',state:'settled'}), /RESERVATION_REQUIRED_FOR_SETTLEMENT/);
});
test('Superwoman facade delegates to the architecture modules', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('a', 1000); const ledger = new Ledger(store); const transfers = new TransferService({ledger,store,recipientVerifier:async()=>({verified:true,institutionReference:'r'}),authorizationPolicy:async()=>({approved:true,mandateReference:'mandate-test'})});
  const gmm = createSuperwomanGMM({ledger,transfers}); assert.equal((await gmm.getBalance('a')).availableMinor,1000);
});


test('owner-recorded station imports do not increase spendable or provider-confirmed funds', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('station-clearing', 0);
  const ledger = new Ledger(store); const imports = new StationImportRegister();
  const entry = imports.record({ stationId: 'Reinvestment Station', amountMinor: 70000, reference: 'GMM-RESTORED-STATION-FUNDING-2026-15', recordedAt: '2026-12-06T19:55:30' });
  assert.equal(entry.classification, 'owner_recorded');
  assert.equal(entry.externalTransferable, false);
  assert.equal((await ledger.balance('station-clearing')).availableMinor, 0);
  assert.deepEqual(imports.summary(), { entryCount: 1, ownerRecordedMinor: 70000, providerConfirmedMinor: 0, externallyTransferableMinor: 0 });
});

test('station import reference is idempotent and conflicting reuse is rejected', () => {
  const imports = new StationImportRegister();
  const data = { stationId: 'Revenue Opportunity Station', amountMinor: 384345, reference: 'GMM-RESTORED-STATION-FUNDING-2026-14' };
  const a = imports.record(data), b = imports.record(data);
  assert.deepEqual(a, b);
  assert.throws(() => imports.record({ ...data, amountMinor: 1 }), /STATION_IMPORT_REFERENCE_CONFLICT/);
});

test('known $1,500 transfer is held for reconciliation and cannot be resubmitted by its reference', () => {
  const cases = new LegacyTransferCaseRegister();
  const reference = KNOWN_LEGACY_TRANSFER_CASES[0].reference;
  const item = cases.get(reference);
  assert.equal(item.appDisplayedStatus, 'COMPLETED');
  assert.equal(item.verificationStatus, 'NOT_INDEPENDENTLY_VERIFIED');
  assert.equal(item.reconciliationStatus, 'RECONCILIATION_REQUIRED');
  assert.throws(() => cases.assertResubmissionAllowed(reference), /LEGACY_TRANSFER_RECONCILIATION_REQUIRED/);
});

test('idempotency key cannot be reused with a different transfer payload', async () => {
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store);
  const transfers = new TransferService({ ledger, store, recipientVerifier:async()=>({verified:true,institutionReference:'r'}), authorizationPolicy:async()=>({approved:true,mandateReference:'mandate-test'}) });
  const base = { ownerId:'o', sourceAccountId:'a', destinationToken:'alias-A', amountMinor:100, idempotencyKey:'same-key' };
  await transfers.create(base);
  await assert.rejects(() => transfers.create({ ...base, amountMinor:200 }), /IDEMPOTENCY_KEY_PAYLOAD_CONFLICT/);
});

test('verified settlement consumes the hold and posts a balanced settlement journal', async () => {
  const store = new MemoryLedgerStore();
  await store.seedAccount('owner-funds', 5000); await store.seedAccount('rail-clearing', 0);
  const ledger = new Ledger(store); let submitCount = 0;
  const railAdapter = { railType:'institution', providerId:'test-bank-rail', submit: async req => { submitCount++; return { accepted:true, providerReference:'provider-123', echoedIdempotencyKey:req.idempotencyKey }; } };
  const transfers = new TransferService({
    ledger, store, railAdapter, settlementAccountId:'rail-clearing',
    recipientVerifier: async()=>({verified:true,institutionReference:'recipient-token-ref'}),
    authorizationPolicy: async()=>({approved:true,mandateReference:'owner-mandate-1'}),
    verifyStatusEvidence: async evidence => evidence.signatureValid === true
  });
  const t = await transfers.create({ ownerId:'owner', sourceAccountId:'owner-funds', destinationToken:'alias', amountMinor:1250, idempotencyKey:'settle-1' });
  const submitted = await transfers.move(t.id);
  assert.equal(submitted.state, 'submitted'); assert.equal(submitCount, 1);
  assert.equal((await ledger.balance('owner-funds')).availableMinor, 3750);
  const settled = await transfers.applyAuthoritativeStatus(t.id, { authoritative:true, signatureValid:true, providerReference:'provider-123', state:'settled', source:'test-bank-rail', evidenceId:'evt-123', transferId:t.id, sourceAccountId:'owner-funds', recipientReference:'recipient-token-ref', amountMinor:1250, currency:'USD' });
  assert.equal(settled.state, 'settled');
  assert.equal((await ledger.balance('owner-funds')).postedMinor, 3750);
  assert.equal((await ledger.balance('owner-funds')).reservedMinor, 0);
  assert.equal((await ledger.balance('rail-clearing')).postedMinor, 1250);
});

test('incomplete delivery releases the reservation, money stays in balance', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('source', 1000);
  const ledger = new Ledger(store);
  const railAdapter = { railType:'institution', providerId:'gmm-internal-rail',
    submit: async () => ({ accepted:false, providerReference:null, state:'incomplete' }) };
  const transfers = new TransferService({ ledger, store, railAdapter,
    recipientVerifier:async()=>({verified:true,institutionReference:'recipient-token'}),
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'}) });
  const created = await transfers.create({ownerId:'owner',sourceAccountId:'source',destinationToken:'token',
    destination:{kind:'venmo',card_last4:'6403'},amountMinor:250,idempotencyKey:'incomplete-releases'});
  const moved = await transfers.move(created.id);
  assert.equal(moved.state, 'failed');
  assert.equal(moved.lastErrorCode, 'DELIVERY_INCOMPLETE');
  assert.equal(moved.destination.kind, 'venmo');
  const bal = await ledger.balance('source');
  assert.equal(bal.availableMinor, 1000);
  assert.equal(bal.reservedMinor, 0);
});

test('external status evidence must bind transfer, source, recipient, amount and currency exactly', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('source', 1000); const ledger = new Ledger(store);
  const railAdapter = { railType:'institution', providerId:'test-bank-rail', submit:async()=>({accepted:true,providerReference:'bound-ref'}) };
  const transfers = new TransferService({ ledger, store, railAdapter, settlementAccountId:'clearing', verifyStatusEvidence:async()=>true,
    recipientVerifier:async()=>({verified:true,institutionReference:'recipient-bound'}), authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'}) });
  const created = await transfers.create({ownerId:'owner',sourceAccountId:'source',destinationToken:'token',amountMinor:250,idempotencyKey:'bound-evidence'});
  await transfers.move(created.id);
  const wrong = {source:'test-bank-rail',providerReference:'bound-ref',state:'settled',evidenceId:'evt',transferId:created.id,sourceAccountId:'source',recipientReference:'recipient-bound',amountMinor:249,currency:'USD'};
  await assert.rejects(()=>transfers.applyAuthoritativeStatus(created.id,wrong),/PROVIDER_STATUS_BINDING_MISMATCH/);
  assert.equal((await ledger.balance('source')).reservedMinor,250);
});

test('concurrent execute calls submit a transfer only once', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('a', 1000);
  const ledger = new Ledger(store); let submitCount = 0;
  const railAdapter = { railType:'institution', providerId:'test-bank-rail', submit: async () => { submitCount++; await new Promise(r=>setTimeout(r,10)); return { accepted:true, providerReference:'provider-once' }; } };
  const transfers = new TransferService({ ledger, store, railAdapter,
    recipientVerifier:async()=>({verified:true,institutionReference:'recipient-ref'}),
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'}) });
  const t = await transfers.create({ownerId:'o',sourceAccountId:'a',destinationToken:'d',amountMinor:100,idempotencyKey:'concurrent'});
  await Promise.all([transfers.move(t.id), transfers.move(t.id)]);
  assert.equal(submitCount,1);
});

test('provider reconciliation queries status without resubmitting and preserves recipient binding', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('source', 1000);
  const ledger = new Ledger(store); let submits = 0; let statusQueries = 0; let expectedBinding;
  const railAdapter = {
    railType:'institution', providerId:'test-bank-rail',
    submit: async () => { submits++; return { accepted:true, providerReference:'ach_transfer_abc123' }; },
    status: async (reference, expected) => {
      statusQueries++; expectedBinding = expected;
      return { source:'test-bank-rail', providerReference:reference, state:'processing', evidenceId:'ach_transfer_abc123', providerStatus:'submitted', transferId:expected.transferId, sourceAccountId:expected.sourceAccountId, recipientReference:expected.recipientReference, amountMinor:expected.amountMinor, currency:expected.currency };
    }
  };
  const transfers = new TransferService({ ledger, store, railAdapter,
    recipientVerifier:async()=>({verified:true,institutionReference:'external_account_123'}),
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate-1'}),
    verifyStatusEvidence:async status => status.source === 'test-bank-rail' && status.state === 'processing'
  });
  const created = await transfers.create({ ownerId:'owner', sourceAccountId:'source', destinationToken:'venmo-token', amountMinor:250, idempotencyKey:'reconcile-query-only' });
  const submitted = await transfers.move(created.id);
  assert.equal(submitted.state, 'submitted');
  const reconciled = await transfers.reconcileFromProvider(created.id);
  assert.equal(reconciled.state, 'processing');
  assert.equal(submits, 1);
  assert.equal(statusQueries, 1);
  assert.deepEqual(expectedBinding, { transferId:created.id, sourceAccountId:'source', recipientReference:'external_account_123', amountMinor:250, currency:'USD' });
});

test('provider reconciliation refuses transfers without a provider reference and never retries them', async () => {
  const store = new MemoryLedgerStore(); await store.seedAccount('source', 1000); const ledger = new Ledger(store); let submits = 0;
  const transfers = new TransferService({ ledger, store, railAdapter:{
    railType:'institution', providerId:'test-bank-rail',
    submit:async()=>{ submits++; throw new Error('simulated timeout'); }, status:async()=>({})
  }, recipientVerifier:async()=>({verified:true,institutionReference:'external_account_123'}), authorizationPolicy:async()=>({approved:true,mandateReference:'mandate'}) });
  const created = await transfers.create({ ownerId:'owner', sourceAccountId:'source', destinationToken:'dest', amountMinor:100, idempotencyKey:'ambiguous-no-ref' });
  const result = await transfers.move(created.id);
  // Dispatch threw: outcome unknown, never plain failed. The
  // reservation stays held; releasing/retrying could send twice.
  assert.equal(result.state, 'ambiguous');
  assert.equal(result.providerReference, null);
  assert.equal((await ledger.balance('source')).reservedMinor, 100);
  const rec = await transfers.reconcileFromProvider(created.id);
  assert.equal(rec.state, 'ambiguous'); // nothing to reconcile, no retry
  assert.equal(rec.providerReference, null); // no fabricated reference
  assert.equal(submits, 1);
});


test('GMM payment engine rejects processor adapters and requires an institution rail identity', async () => {
  const { GmmPaymentEngine, validateInstitutionRailAdapter } = await import('../src/index.js');
  assert.throws(() => validateInstitutionRailAdapter({ railType:'payment_processor', providerId:'stripe', submit:async()=>({}) }), /PAYMENT_PROCESSOR_ADAPTER_FORBIDDEN/);
  assert.throws(() => validateInstitutionRailAdapter({ providerId:'unknown', submit:async()=>({}) }), /INSTITUTION_RAIL_CLASSIFICATION_REQUIRED/);
  const transferService = { create:async x=>x, move:async x=>x };
  const engine = new GmmPaymentEngine({ transferService, institutionRails:[{railType:'institution',providerId:'bank-rail',submit:async()=>({})}] });
  assert.deepEqual(engine.availableInstitutionRails(), ['bank-rail']);
});

test('generic rail provisioning rejects all static API keys', () => {
  assert.deepEqual(validateRailProvisioning({ RAIL_API_KEY:'do-not-use' }), { ready:false, missing:[], invalid:'STATIC_CREDENTIAL_FORBIDDEN:RAIL_API_KEY' });
  assert.equal(validateRailProvisioning({ INCREASE_API_KEY:'must-not-exist' }).invalid, 'STATIC_CREDENTIAL_FORBIDDEN:INCREASE_API_KEY');
});

test('TransferService fails closed without authorization policy or recipient verifier', () => {
  const store = new MemoryLedgerStore(); const ledger = new Ledger(store);
  assert.throws(() => new TransferService({ ledger, store }), /AUTHORIZATION_POLICY_NOT_CONFIGURED/);
  assert.throws(() => new TransferService({ ledger, store,
    authorizationPolicy: async()=>({approved:true,mandateReference:'m'}) }), /RECIPIENT_VERIFIER_NOT_CONFIGURED/);
  assert.throws(() => new TransferService({ ledger, store,
    recipientVerifier: async()=>({verified:true,institutionReference:'r'}) }), /AUTHORIZATION_POLICY_NOT_CONFIGURED/);
});

test('ambiguous authorization or recipient answers do not dispatch', async () => {
  for (const [authorizationPolicy, recipientVerifier, code] of [
    [async()=>({}), async()=>({verified:true,institutionReference:'r'}), 'TRANSFER_NOT_AUTHORIZED'],
    [async()=>({approved:true,mandateReference:'m'}), async()=>({}), 'RECIPIENT_NOT_VERIFIED'],
  ]) {
    const store = new MemoryLedgerStore(); await store.seedAccount('source', 1000);
    const ledger = new Ledger(store); let submits = 0;
    const railAdapter = { railType:'institution', providerId:'test-bank-rail',
      submit: async()=>{ submits++; return {accepted:true,providerReference:'must-not-submit'}; } };
    const transfers = new TransferService({ ledger, store, railAdapter, authorizationPolicy, recipientVerifier });
    const created = await transfers.create({ownerId:'owner',sourceAccountId:'source',destinationToken:'dest',amountMinor:100,idempotencyKey:`ambiguous-${code}`});
    const result = await transfers.move(created.id);
    assert.equal(result.state, 'failed');
    assert.equal(result.lastErrorCode, code);
    assert.equal(submits, 0);
    assert.equal((await ledger.balance('source')).availableMinor, 1000);
  }
});
