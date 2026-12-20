import test from 'node:test';
import assert from 'node:assert/strict';
import { GmmAccountInfrastructure } from '../src/gmm-account-infrastructure.js';

function fixture() {
  const accounts=new Map();
  return { accounts, store:{
    async findAccountByCreationIdempotency(ownerId,hash) { return [...accounts.values()].find(x=>x.ownerId===ownerId && x.accountCreationIdempotencyHash===hash) ?? null; },
    async createAccount(account) { if ([...accounts.values()].some(x=>x.accountNumber===account.accountNumber || x.internalRoutingCode===account.internalRoutingCode)) { const e=new Error('duplicate'); e.code='23505'; throw e; } const result={id:account.accountId,ownerId:account.ownerId,accountKind:account.accountKind,currency:account.currency,status:'active',balanceMinor:0,reservedMinor:0,accountNumber:account.accountNumber,internalRoutingCode:account.internalRoutingCode,accountCreationIdempotencyHash:account.accountCreationIdempotencyHash,accountCreationFingerprint:account.accountCreationFingerprint}; accounts.set(account.accountId,result); return result; },
    async listAccountsForOwner(ownerId) { return [...accounts.values()].filter(x=>x.ownerId===ownerId); },
    async getAccount(id) { return accounts.get(id) ?? null; }
  }};
}

test('GMM opens owner-scoped zero-balance accounts with unique internal account and routing identifiers', async()=>{
  const {store}=fixture();
  const infra=new GmmAccountInfrastructure({store,accountNumberGenerator:()=> '1234567890',routingCodeGenerator:()=> 'GMM12345678'});
  const account=await infra.openOwnerAccount({ownerId:'owner-1',idempotencyKey:'account-open-request-0002'});
  assert.equal(account.ownerId,'owner-1');
  assert.equal(account.balanceMinor,0);
  assert.equal(account.accountNumber,'1234567890');
  assert.equal(account.internalRoutingCode,'GMM12345678');
  assert.equal((await infra.listOwnerAccounts('owner-1')).length,1);
  assert.equal((await infra.getOwnerAccount('owner-1',account.id)).id,account.id);
});

test('GMM account infrastructure rejects foreign owner reads and invalid account details', async()=>{
  const {store}=fixture();
  const infra=new GmmAccountInfrastructure({store,accountNumberGenerator:()=> '1234567890',routingCodeGenerator:()=> 'GMM12345678'});
  const account=await infra.openOwnerAccount({ownerId:'owner-1',idempotencyKey:'account-open-request-0008'});
  await assert.rejects(()=>infra.getOwnerAccount('owner-2',account.id),/ACCOUNT_NOT_FOUND/);
  await assert.rejects(()=>infra.openOwnerAccount({ownerId:'owner-1',currency:'EUR',idempotencyKey:'account-open-request-0003'}),/CURRENCY_UNSUPPORTED/);
  await assert.rejects(()=>infra.openOwnerAccount({ownerId:'owner-1',accountKind:'credit',idempotencyKey:'account-open-request-0004'}),/ACCOUNT_KIND_INVALID/);
});

test('GMM retries a unique-number collision without overwriting an existing account', async()=>{
  const {store}=fixture();
  let accountCalls=0, routingCalls=0;
  const infra=new GmmAccountInfrastructure({store,accountNumberGenerator:()=> ['1234567890','1234567890','1234567891'][Math.min(accountCalls++,2)],routingCodeGenerator:()=> ['GMM12345678','GMM12345678','GMM12345679'][Math.min(routingCalls++,2)]});
  await infra.openOwnerAccount({ownerId:'owner-1',idempotencyKey:'account-open-request-0005'});
  const next=await infra.openOwnerAccount({ownerId:'owner-1',idempotencyKey:'account-open-request-0006'});
  assert.equal(next.accountNumber,'1234567891');
});


test('GMM account opening is idempotent and rejects key reuse with changed account kind',async()=>{
  const {store}=fixture();
  const infra=new GmmAccountInfrastructure({store,accountNumberGenerator:()=> '9876543210',routingCodeGenerator:()=> 'GMM87654321'});
  const request={ownerId:'owner-1',accountKind:'checking',idempotencyKey:'account-open-request-0007'};
  const first=await infra.openOwnerAccount(request);
  const duplicate=await infra.openOwnerAccount(request);
  assert.equal(first.id,duplicate.id);
  await assert.rejects(()=>infra.openOwnerAccount({...request,accountKind:'savings'}),/IDEMPOTENCY_CONFLICT/);
});
