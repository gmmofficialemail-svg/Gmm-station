import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { MemoryCapabilityRecordStore } from '../src/capability-records.js';
import { GmmRailTransferService, validateRailDetails } from '../src/rail-transfers.js';
import { GmmCheckMailingService } from '../src/checks.js';

const POLICY = { ach:{enabled:true,maxAmountMinor:100000,cutoffLabel:'institution-cutoff-label'}, wire:{enabled:true,maxAmountMinor:500000}, rtp:{enabled:true,maxAmountMinor:50000}, fednow:{enabled:true,maxAmountMinor:50000} };

async function fixture({ gateway = { submit: async i => ({ accepted:true, providerReference:`prov-${i.instructionId}` }) }, railPolicy = POLICY, withEvidence = true } = {}) {
  const store = new MemoryLedgerStore();
  await store.seedAccount('owner-checking', 10000, { ownerId:'owner-1', accountKind:'checking' });
  await store.seedAccount('owner2-checking', 10000, { ownerId:'owner-2', accountKind:'checking' });
  await store.seedAccount('settlement', 0, { ownerId:'system', accountKind:'internal_clearing' });
  const ledger = new Ledger(store);
  const records = new MemoryCapabilityRecordStore();
  const verifySettlementEvidence = async (evidence) => ({ verified: evidence?.valid === true, evidenceReference: evidence?.evidenceReference, providerReference: evidence?.providerReference, amountMinor: evidence?.amountMinor, currency: evidence?.currency, outcome: evidence?.outcome, reasonCode: evidence?.reasonCode });
  const common = { records, accountStore: store, ledger, gateway, authorizeInstruction: async () => ({ approved:true, authorizationReference:'mandate-ref-001' }), verifySettlementEvidence: withEvidence ? verifySettlementEvidence : null, settlementAccountId: withEvidence ? 'settlement' : null };
  return { store, ledger, records, rails: new GmmRailTransferService({ ...common, railPolicy }), checks: new GmmCheckMailingService(common) };
}

const ach = { recipientToken:'recipient-token-001', secCode:'PPD', sameDay:true, companyEntryDescription:'PAYROLL' };

test('each rail has its own validation: ACH SEC code, wire beneficiary, instant remittance', () => {
  assert.throws(() => validateRailDetails('ach', { recipientToken:'recipient-token-001', secCode:'XYZ' }), /ACH_SEC_CODE_INVALID/);
  assert.throws(() => validateRailDetails('wire', { recipientToken:'recipient-token-001' }), /WIRE_BENEFICIARY_NAME_REQUIRED/);
  assert.throws(() => validateRailDetails('rtp', { recipientToken:'recipient-token-001', remittanceInformation:'x'.repeat(141) }), /INSTANT_REMITTANCE_INVALID/);
  assert.equal(validateRailDetails('fednow', { recipientToken:'recipient-token-001' }).remittanceInformation, null);
  assert.throws(() => validateRailDetails('zelle', { recipientToken:'recipient-token-001' }), /RAIL_TYPE_UNSUPPORTED/);
});

test('raw account or routing numbers are rejected; recipients are tokens only', () => {
  assert.throws(() => validateRailDetails('ach', { ...ach, routingNumber:'000000000' }), /RAW_BANK_DETAILS_FORBIDDEN/);
  assert.throws(() => validateRailDetails('wire', { recipientToken:'short', beneficiaryName:'A' }), /RECIPIENT_TOKEN_INVALID/);
});

test('rails stay disabled until an institution policy enables them and limits are enforced', async () => {
  const { rails } = await fixture({ railPolicy: {} });
  await assert.rejects(() => rails.create({ ownerId:'owner-1', rail:'ach', sourceAccountId:'owner-checking', amountMinor:100, idempotencyKey:'rail-request-000001', details:ach }), /NOT_ENABLED_BY_INSTITUTION_POLICY/);
  assert.equal(rails.inspect().rails.ach, 'disabled_until_institution_policy');
  const enabled = (await fixture()).rails;
  await assert.rejects(() => enabled.create({ ownerId:'owner-1', rail:'rtp', sourceAccountId:'owner-checking', amountMinor:50001, idempotencyKey:'rail-request-000002', details:{ recipientToken:'recipient-token-001' } }), /EXCEEDS_POLICY_LIMIT/);
});

test('ACH transfer: hold, submit, settle only on verified evidence (one balanced journal)', async () => {
  const { rails, ledger, store } = await fixture();
  const t = await rails.create({ ownerId:'owner-1', rail:'ach', sourceAccountId:'owner-checking', amountMinor:2500, idempotencyKey:'rail-request-000003', details:ach });
  assert.equal(t.state, 'created'); assert.equal(t.details.rail, 'ach'); assert.equal(t.details.settlementModel, 'batch');
  const submitted = await rails.submit('owner-1', t.id);
  assert.equal(submitted.state, 'submitted');
  assert.deepEqual(await ledger.balance('owner-checking'), { accountId:'owner-checking', postedMinor:10000, reservedMinor:2500, availableMinor:7500 });
  await assert.rejects(() => rails.applySettlementEvidence(t.id, { valid:true, evidenceReference:'ev-1', providerReference:submitted.providerReference, amountMinor:999, currency:'USD', outcome:'settled' }), /EVIDENCE_INVALID/);
  const settled = await rails.applySettlementEvidence(t.id, { valid:true, evidenceReference:'ev-1', providerReference:submitted.providerReference, amountMinor:2500, currency:'USD', outcome:'settled' });
  assert.equal(settled.state, 'settled');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 7500);
  assert.equal((await ledger.balance('settlement')).postedMinor, 2500);
  const again = await rails.applySettlementEvidence(t.id, { valid:true, evidenceReference:'ev-1', providerReference:submitted.providerReference, amountMinor:2500, currency:'USD', outcome:'settled' });
  assert.equal(again.state, 'settled'); assert.equal(store.journals.size, 1);
});

test('wire failure evidence releases the hold and records the reason', async () => {
  const { rails, ledger } = await fixture();
  const t = await rails.create({ ownerId:'owner-1', rail:'wire', sourceAccountId:'owner-checking', amountMinor:4000, idempotencyKey:'rail-request-000004', details:{ recipientToken:'recipient-token-001', beneficiaryName:'Recipient Name' } });
  const s = await rails.submit('owner-1', t.id);
  const failed = await rails.applySettlementEvidence(t.id, { valid:true, evidenceReference:'ev-2', providerReference:s.providerReference, amountMinor:4000, currency:'USD', outcome:'failed', reasonCode:'BENEFICIARY_REJECTED' });
  assert.equal(failed.state, 'failed'); assert.equal(failed.lastErrorCode, 'BENEFICIARY_REJECTED');
  assert.equal((await ledger.balance('owner-checking')).availableMinor, 10000);
});

test('no gateway means fail closed before any hold; RTP/FedNow never self-settle', async () => {
  const { rails, ledger } = await fixture({ gateway:null });
  const t = await rails.create({ ownerId:'owner-1', rail:'fednow', sourceAccountId:'owner-checking', amountMinor:100, idempotencyKey:'rail-request-000005', details:{ recipientToken:'recipient-token-001' } });
  await assert.rejects(() => rails.submit('owner-1', t.id), /EXTERNAL_INSTITUTION_GATEWAY_NOT_PROVISIONED/);
  assert.equal((await rails.get('owner-1', t.id)).state, 'failed');
  assert.equal((await ledger.balance('owner-checking')).reservedMinor, 0);
});

test('unconfirmed gateway acceptance becomes ambiguous and keeps the hold (no blind retry or release)', async () => {
  const { rails, ledger } = await fixture({ gateway:{ submit: async () => { throw new Error('timeout'); } } });
  const t = await rails.create({ ownerId:'owner-1', rail:'rtp', sourceAccountId:'owner-checking', amountMinor:300, idempotencyKey:'rail-request-000006', details:{ recipientToken:'recipient-token-001' } });
  const r = await rails.submit('owner-1', t.id);
  assert.equal(r.state, 'ambiguous'); assert.equal(r.lastErrorCode, 'INSTITUTION_DISPATCH_OUTCOME_UNKNOWN');
  assert.equal((await ledger.balance('owner-checking')).reservedMinor, 300);
  assert.equal((await rails.submit('owner-1', t.id)).state, 'ambiguous');
});

test('rail transfer idempotency, owner scoping, insufficient funds and cancel-before-submit', async () => {
  const { rails } = await fixture();
  const req = { ownerId:'owner-1', rail:'ach', sourceAccountId:'owner-checking', amountMinor:100, idempotencyKey:'rail-request-000007', details:ach };
  const a = await rails.create(req); const b = await rails.create(req);
  assert.equal(a.id, b.id);
  await assert.rejects(() => rails.create({ ...req, amountMinor:200 }), /IDEMPOTENCY_CONFLICT/);
  await assert.rejects(() => rails.create({ ...req, ownerId:'owner-2', idempotencyKey:'rail-request-000008' }), /SOURCE_ACCOUNT_INVALID/);
  await assert.rejects(() => rails.get('owner-2', a.id), /NOT_FOUND/);
  assert.equal((await rails.cancel('owner-1', a.id)).state, 'canceled');
  const big = await rails.create({ ...req, rail:'wire', amountMinor:20000, idempotencyKey:'rail-request-000009', details:{ recipientToken:'recipient-token-001', beneficiaryName:'R' } });
  await assert.rejects(() => rails.submit('owner-1', big.id), /INSUFFICIENT_AVAILABLE_FUNDS/);
});

test('unauthorized instructions fail before funds are held', async () => {
  const { records, store, ledger } = await fixture();
  const rails = new GmmRailTransferService({ records, accountStore:store, ledger, gateway:{ submit: async () => ({ accepted:true, providerReference:'x-provider-ref' }) }, authorizeInstruction: async () => ({ approved:false }), railPolicy:POLICY });
  const t = await rails.create({ ownerId:'owner-1', rail:'ach', sourceAccountId:'owner-checking', amountMinor:100, idempotencyKey:'rail-request-000010', details:ach });
  await assert.rejects(() => rails.submit('owner-1', t.id), /NOT_AUTHORIZED/);
  assert.equal((await ledger.balance('owner-checking')).reservedMinor, 0);
});

test('mailed check: hold, dispatch through gateway, settle when paid', async () => {
  const { checks, ledger } = await fixture();
  await assert.rejects(() => checks.create({ ownerId:'owner-1', sourceAccountId:'owner-checking', amountMinor:100, payeeName:'', mailingAddressReference:'address-ref-0001', idempotencyKey:'check-mail-000001' }), /PAYEE_REQUIRED/);
  const c = await checks.create({ ownerId:'owner-1', sourceAccountId:'owner-checking', amountMinor:1500, payeeName:'Payee Name', mailingAddressReference:'address-ref-0001', memo:'Invoice 12', idempotencyKey:'check-mail-000002' });
  const s = await checks.submit('owner-1', c.id);
  assert.equal(s.state, 'submitted');
  const paid = await checks.applySettlementEvidence(c.id, { valid:true, evidenceReference:'check-paid-1', providerReference:s.providerReference, amountMinor:1500, currency:'USD', outcome:'settled' });
  assert.equal(paid.state, 'settled'); assert.equal((await ledger.balance('owner-checking')).postedMinor, 8500);
});

test('mailed check without settlement evidence configuration cannot be settled', async () => {
  const { checks } = await fixture({ withEvidence:false });
  const c = await checks.create({ ownerId:'owner-1', sourceAccountId:'owner-checking', amountMinor:100, payeeName:'Payee', mailingAddressReference:'address-ref-0002', idempotencyKey:'check-mail-000003' });
  await checks.submit('owner-1', c.id);
  await assert.rejects(() => checks.applySettlementEvidence(c.id, { valid:true }), /SETTLEMENT_EVIDENCE_NOT_CONFIGURED/);
});
