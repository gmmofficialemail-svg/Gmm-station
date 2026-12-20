import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { GmmInboundPaymentService } from '../src/inbound-payments.js';

function fixture({clearingBalance=10000}={}) {
  const store=new MemoryLedgerStore();
  return (async()=>{
    await store.seedAccount('inbound-clearing',clearingBalance,{ownerId:'system',accountKind:'internal_clearing'});
    await store.seedAccount('owner-account',0,{ownerId:'owner-1',accountKind:'checking'});
    const ledger=new Ledger(store);
    const service=new GmmInboundPaymentService({store,clearingAccountId:'inbound-clearing',verifyInboundEvidence:async(evidence,payment)=>({verified:evidence?.valid===true,evidenceReference:evidence?.evidenceReference,sourceReference:evidence?.sourceReference,amountMinor:evidence?.amountMinor,currency:evidence?.currency})});
    return {store,ledger,service};
  })();
}

test('GMM inbound payment intent remains pending and does not credit before source evidence',async()=>{
  const {ledger,service}=await fixture();
  const intent=await service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:2500,sourceReference:'incoming-001',idempotencyKey:'inbound-request-0001'});
  assert.equal(intent.status,'pending_evidence');
  assert.equal((await ledger.balance('owner-account')).postedMinor,0);
});

test('verified inbound evidence posts one balanced credit and is idempotent',async()=>{
  const {ledger,service,store}=await fixture();
  const intent=await service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:2500,sourceReference:'incoming-002',idempotencyKey:'inbound-request-0002'});
  const evidence={valid:true,evidenceReference:'bank-credit-002',sourceReference:'incoming-002',amountMinor:2500,currency:'USD'};
  const posted=await service.applyVerifiedEvidence(intent.id,evidence);
  assert.equal(posted.status,'posted');
  assert.equal((await ledger.balance('owner-account')).postedMinor,2500);
  assert.equal((await ledger.balance('inbound-clearing')).postedMinor,7500);
  const duplicate=await service.applyVerifiedEvidence(intent.id,evidence);
  assert.equal(duplicate.status,'posted');
  assert.equal(store.journals.size,1);
});

test('inbound payment rejects mismatched evidence and does not credit the owner',async()=>{
  const {ledger,service}=await fixture();
  const intent=await service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:500,sourceReference:'incoming-003',idempotencyKey:'inbound-request-0003'});
  await assert.rejects(()=>service.applyVerifiedEvidence(intent.id,{valid:true,evidenceReference:'wrong',sourceReference:'other',amountMinor:500,currency:'USD'}),/EVIDENCE_INVALID/);
  assert.equal((await ledger.balance('owner-account')).postedMinor,0);
});

test('inbound payment refuses posting when the verified clearing balance is insufficient',async()=>{
  const {ledger,service}=await fixture({clearingBalance:100});
  const intent=await service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:500,sourceReference:'incoming-004',idempotencyKey:'inbound-request-0004'});
  const evidence={valid:true,evidenceReference:'bank-credit-004',sourceReference:'incoming-004',amountMinor:500,currency:'USD'};
  await assert.rejects(()=>service.applyVerifiedEvidence(intent.id,evidence),/CLEARING_FUNDS_NOT_AVAILABLE/);
  assert.equal((await ledger.balance('owner-account')).postedMinor,0);
});

test('inbound payment idempotency rejects payload reuse with different amount',async()=>{
  const {service}=await fixture();
  await service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:250,sourceReference:'incoming-005',idempotencyKey:'inbound-request-0005'});
  await assert.rejects(()=>service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:500,sourceReference:'incoming-005',idempotencyKey:'inbound-request-0005'}),/IDEMPOTENCY_CONFLICT/);
});


test('inbound source reference cannot be reused for a different credit',async()=>{
  const {service}=await fixture();
  await service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:250,sourceReference:'incoming-006',idempotencyKey:'inbound-request-0006'});
  await assert.rejects(()=>service.createIntent({ownerId:'owner-1',accountId:'owner-account',amountMinor:500,sourceReference:'incoming-006',idempotencyKey:'inbound-request-0007'}),/SOURCE_REFERENCE_CONFLICT/);
});
