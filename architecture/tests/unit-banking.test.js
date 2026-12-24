import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  UnitApiClient,
  UnitWebhookInbox,
  UnitBankingService,
  verifyUnitWebhookSignature
} from '../src/unit-banking.js';

const sign = (body, secret) =>
  createHmac('sha1', secret).update(Buffer.from(body)).digest('base64');

test('Unit webhook signature uses HMAC-SHA1 Base64 over the exact raw body', () => {
  const body = Buffer.from('{"data":[]}');
  const signature = sign(body, 'unit-test-secret');
  assert.equal(verifyUnitWebhookSignature({ rawBody:body, signature, secret:'unit-test-secret' }), true);
  assert.equal(verifyUnitWebhookSignature({ rawBody:body, signature, secret:'wrong-secret' }), false);
  assert.equal(verifyUnitWebhookSignature({ rawBody:body, signature:'bad', secret:'unit-test-secret' }), false);
});

test('Unit webhook inbox stores each batch event once using Unit event IDs', async () => {
  const rows = new Map();
  const repository = {
    async insertIfAbsent(item) {
      const key = item.provider + ':' + item.eventId;
      if (rows.has(key)) return { inserted:false, eventId:item.eventId };
      rows.set(key, item);
      return { inserted:true, eventId:item.eventId };
    }
  };
  const secret = 'unit-test-secret';
  const rawBody = JSON.stringify({ data:[
    { id:'evt-1', type:'customer.created', attributes:{ userIds:['owner-1'] }, relationships:{ customer:{ data:{ id:'cust-1', type:'customer' } } } },
    { id:'evt-2', type:'account.created', attributes:{ routingNumber:'123456789', accountNumber:'123456789012' }, relationships:{ account:{ data:{ id:'acct-1', type:'account' } } } }
  ]});
  const inbox = new UnitWebhookInbox({ repository, secretProvider:async()=>secret });
  const headers = { 'X-Unit-Signature':sign(rawBody, secret) };
  const first = await inbox.accept({ headers, rawBody });
  const second = await inbox.accept({ headers, rawBody });
  const storedAccountEvent = rows.get('unit:evt-2');
  assert.equal(storedAccountEvent.rawPayload.attributes.accountNumber, undefined);
  assert.equal(storedAccountEvent.rawPayload.attributes.accountNumberLast4, '9012');
  assert.deepEqual([first.received, first.inserted, first.duplicates], [2,2,0]);
  assert.deepEqual([second.received, second.inserted, second.duplicates], [2,0,2]);
});

test('Unit API client sends the documented deposit-account JSON:API request', async () => {
  let seen;
  const client = new UnitApiClient({
    token:'unit-test-token',
    baseUrl:'https://api.s.unit.sh',
    fetchImpl:async (url, init) => {
      seen = { url:String(url), init };
      return {
        ok:true,
        status:201,
        json:async()=>({ data:{ id:'acct-42', type:'depositAccount', attributes:{
          status:'Open', depositProduct:'checking', routingNumber:'123456789',
          accountNumber:'12345678901234567', currency:'USD'
        }}})
      };
    }
  });
  const account = await client.createDepositAccount({
    customerId:'customer-7',
    customerType:'individualCustomer',
    depositProduct:'checking',
    idempotencyKey:'idempotency-key-123456'
  });
  assert.equal(seen.url, 'https://api.s.unit.sh/accounts');
  assert.equal(seen.init.headers.Authorization, 'Bearer unit-test-token');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.data.type, 'depositAccount');
  assert.equal(body.data.attributes.idempotencyKey, 'idempotency-key-123456');
  assert.deepEqual(body.data.relationships.customer.data, { type:'individualCustomer', id:'customer-7' });
  assert.equal(account.routingNumber, '123456789');
  assert.equal(account.accountNumber, '12345678901234567');
});

test('Unit lifecycle events map the configured owner and retain only account last four digits', async () => {
  const customers = [];
  const accounts = [];
  const repository = {
    async insertUnitCustomer(input) { customers.push(input); },
    async findUnitCustomer(ownerId, customerId) {
      return customers.find(x => x.ownerId === ownerId && x.unitCustomerId === customerId) ?? null;
    },
    async insertUnitAccountLink(input) { accounts.push(input); },
    async findUnitAccountLink() { return null; },
    async updateUnitAccountStatus() {}
  };
  const service = new UnitBankingService({
    api:{ async createDepositAccount(){ throw new Error('not used'); }, async getDepositAccount(){ throw new Error('not used'); } },
    repository,
    sponsorship:{ async requireActive(){ return { approvalReference:'approval-1' }; } },
    sponsorId:'bank-1', programId:'program-1',
    approvalReference:'approval-1', ownerId:'owner-1'
  });
  await service.processWebhookEvent({
    provider:'unit',
    rawPayload:{
      type:'customer.created',
      attributes:{ userIds:['owner-1'] },
      relationships:{ customer:{ data:{ id:'cust-1', type:'individualCustomer' } } }
    }
  });
  await service.processWebhookEvent({
    provider:'unit',
    rawPayload:{
      type:'account.created',
      attributes:{ routingNumber:'123456789', accountNumberLast4:'9012', status:'Open' },
      relationships:{
        account:{ data:{ id:'acct-1', type:'depositAccount' } },
        customer:{ data:{ id:'cust-1', type:'individualCustomer' } }
      }
    }
  });
  assert.equal(customers[0].customerType,'individualCustomer');
  assert.equal(accounts[0].accountLast4,'9012');
  assert.equal(accounts[0].status,'open');
});

test('Unit account issuance requires separate active sponsor approval and a mapped Unit customer', async () => {
  let createCalls = 0;
  const api = {
    async createDepositAccount() {
      createCalls++;
      return {
        unitAccountId:'acct-1', status:'open', routingNumber:'123456789',
        accountNumber:'1234567890', accountLast4:'7890'
      };
    },
    async getDepositAccount() { throw new Error('not used'); }
  };
  const repository = {
    async findUnitCustomer(ownerId, customerId) {
      return ownerId === 'owner-1' && customerId === 'cust-1'
        ? { ownerId, unitCustomerId:customerId, customerType:'individualCustomer', status:'active' } : null;
    },
    async insertUnitAccountLink() {},
    async findUnitAccountLink() { return null; },
    async updateUnitAccountStatus() {},
    async insertUnitCustomer() {}
  };
  const sponsorship = {
    async requireActive(input) {
      assert.deepEqual(input, {
        sponsorId:'bank-sponsor-1',
        programId:'unit-program-1',
        capability:'deposit_account_issuance'
      });
      return { approvalReference:'signed-bank-approval-1' };
    }
  };
  const service = new UnitBankingService({
    api, repository, sponsorship, sponsorId:'bank-sponsor-1',
    programId:'unit-program-1', approvalReference:'signed-bank-approval-1',
    ownerId:'owner-1'
  });
  const account = await service.createDepositAccount({
    ownerId:'owner-1', customerId:'cust-1', idempotencyKey:'idempotency-key-123456'
  });
  assert.equal(account.routingNumber, '123456789');
  assert.equal(createCalls, 1);
  await assert.rejects(() => service.createDepositAccount({
    ownerId:'owner-1', customerId:'unknown', idempotencyKey:'idempotency-key-654321'
  }), /UNIT_CUSTOMER_NOT_VERIFIED/);
  assert.equal(createCalls, 1);
});
