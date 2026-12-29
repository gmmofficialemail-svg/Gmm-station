import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { GmmInternalTransferService } from '../src/internal-transfers.js';
import { GmmAccountInfrastructure } from '../src/gmm-account-infrastructure.js';

async function fixture() {
  const store=new MemoryLedgerStore();
  await store.seedAccount('source',1000,{ownerId:'owner-1',accountKind:'checking',internalRoutingCode:'GMM00000001'});
  await store.seedAccount('destination',0,{ownerId:'owner-1',accountKind:'savings',internalRoutingCode:'GMM00000002'});
  await store.seedAccount('foreign',0,{ownerId:'owner-2',accountKind:'checking',internalRoutingCode:'GMM00000003'});
  const ledger=new Ledger(store);
  const authorizationPolicy={authorizeInternalTransfer:async()=>({approved:true,consentReference:'consent-1'})};
  return {store,ledger,service:new GmmInternalTransferService({store,ledger,authorizationPolicy})};
}

test('GMM internal transfer posts a balanced ledger movement and is idempotent',async()=>{
  const {ledger,service,store}=await fixture();
  const request={ownerId:'owner-1',sourceAccountId:'source',destinationAccountId:'destination',amountMinor:250,currency:'USD',idempotencyKey:'internal-transfer-0001'};
  const first=await service.transfer(request);
  const duplicate=await service.transfer(request);
  assert.equal(first.status,'posted');
  assert.equal(first.transferId,duplicate.transferId);
  assert.equal((await ledger.balance('source')).postedMinor,750);
  assert.equal((await ledger.balance('destination')).postedMinor,250);
  assert.equal(store.journals.size,1);
});

test('GMM internal transfer rejects foreign accounts, same account and insufficient funds',async()=>{
  const {service}=await fixture();
  await assert.rejects(()=>service.transfer({ownerId:'owner-1',sourceAccountId:'source',destinationAccountId:'foreign',amountMinor:100,idempotencyKey:'internal-transfer-0002'}),/ACCOUNT_NOT_FOUND/);
  await assert.rejects(()=>service.transfer({ownerId:'owner-1',sourceAccountId:'source',destinationAccountId:'source',amountMinor:100,idempotencyKey:'internal-transfer-0003'}),/AMOUNT_OR_ACCOUNT_INVALID/);
  await assert.rejects(()=>service.transfer({ownerId:'owner-1',sourceAccountId:'source',destinationAccountId:'destination',amountMinor:5000,idempotencyKey:'internal-transfer-0004'}),/INSUFFICIENT_AVAILABLE_FUNDS/);
});

test('ledger rechecks owner and account state atomically for internal transfers', async () => {
  const {ledger,store}=await fixture();
  await assert.rejects(
    () => ledger.postOwnerTransfer({
      ownerId:'owner-1', debitAccountId:'source', creditAccountId:'foreign',
      amountMinor:100, currency:'USD', reference:'direct-owner-check-1'
    }),
    /GMM_INTERNAL_TRANSFER_ACCOUNT_NOT_FOUND/
  );
  await store.seedAccount('restricted',0,{ownerId:'owner-1',status:'restricted'});
  await assert.rejects(
    () => ledger.postOwnerTransfer({
      ownerId:'owner-1', debitAccountId:'source', creditAccountId:'restricted',
      amountMinor:100, currency:'USD', reference:'direct-owner-check-2'
    }),
    /GMM_INTERNAL_TRANSFER_ACCOUNT_NOT_FOUND/
  );
  assert.equal((await ledger.balance('source')).postedMinor,1000);
});

test('simultaneous GMM internal transfers cannot spend the same available balance twice', async () => {
  const {ledger,service,store}=await fixture();
  const request=(idempotencyKey)=>service.transfer({
    ownerId:'owner-1',sourceAccountId:'source',destinationAccountId:'destination',
    amountMinor:750,currency:'USD',idempotencyKey
  });
  const results=await Promise.allSettled([request('concurrent-transfer-0001'),request('concurrent-transfer-0002')]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(results.filter(x=>x.status==='rejected').length,1);
  assert.equal((await ledger.balance('source')).postedMinor,250);
  assert.equal((await ledger.balance('destination')).postedMinor,750);
  assert.equal(store.journals.size,1);
});

test('GMM internal routing code resolves only accounts belonging to the owner',async()=>{
  const {store}=await fixture();
  const accounts=new GmmAccountInfrastructure({store:{createAccount:async()=>{},findAccountByCreationIdempotency:async()=>null,listAccountsForOwner:ownerId=>store.listAccountsForOwner(ownerId),getAccount:id=>store.getAccount(id),findAccountByInternalRoutingCode:code=>store.findAccountByInternalRoutingCode(code)}});
  assert.equal((await accounts.resolveOwnerRoutingCode('owner-1','GMM00000002')).id,'destination');
  await assert.rejects(()=>accounts.resolveOwnerRoutingCode('owner-2','GMM00000002'),/ROUTING_DESTINATION_NOT_FOUND/);
});

test('GMM internal transfer requires internal-transfer authorization and consent',async()=>{
  const {store,ledger}=await fixture();
  const denied=new GmmInternalTransferService({store,ledger,authorizationPolicy:{authorizeInternalTransfer:async()=>({approved:false})}});
  await assert.rejects(()=>denied.transfer({ownerId:'owner-1',sourceAccountId:'source',destinationAccountId:'destination',amountMinor:100,idempotencyKey:'internal-transfer-0008'}),/NOT_AUTHORIZED/);
  assert.equal((await ledger.balance('source')).postedMinor,1000);
});
