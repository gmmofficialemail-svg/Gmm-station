import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { MemoryCapabilityRecordStore } from '../src/capability-records.js';
import { GmmCheckDepositService } from '../src/checks.js';
import { GmmLockboxService } from '../src/lockboxes.js';

const verify = async evidence => ({ verified: evidence?.valid === true, evidenceReference: evidence?.evidenceReference, sourceReference: evidence?.sourceReference, amountMinor: evidence?.amountMinor, currency: evidence?.currency, outcome: evidence?.outcome, reasonCode: evidence?.reasonCode });

async function fixture({ clearing = 10000, configured = true } = {}) {
  const store = new MemoryLedgerStore();
  await store.seedAccount('inbound-clearing', clearing, { ownerId:'system', accountKind:'internal_clearing' });
  await store.seedAccount('owner-checking', 0, { ownerId:'owner-1', accountKind:'checking' });
  const ledger = new Ledger(store);
  const records = new MemoryCapabilityRecordStore();
  const opts = configured ? { clearingAccountId:'inbound-clearing' } : {};
  return {
    store, ledger, records,
    deposits: new GmmCheckDepositService({ records, accountStore:store, ledger, ...opts, verifyCheckEvidence: configured ? verify : null }),
    lockboxes: new GmmLockboxService({ records, accountStore:store, ledger, ...opts, verifyMailedPaymentEvidence: configured ? verify : null })
  };
}

const deposit = { ownerId:'owner-1', accountId:'owner-checking', amountMinor:2000, frontImageReference:'image-front-0001', backImageReference:'image-back-0001', idempotencyKey:'check-deposit-0001' };

test('check deposit stays pending and does not credit before verified clearing evidence', async () => {
  const { deposits, ledger } = await fixture();
  const d = await deposits.create(deposit);
  assert.equal(d.state, 'pending_evidence');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 0);
  await assert.rejects(() => deposits.create({ ...deposit, backImageReference:'image-front-0001', idempotencyKey:'check-deposit-0002' }), /IMAGES_REQUIRED/);
});

test('verified check deposit posts one balanced credit; duplicates are idempotent', async () => {
  const { deposits, ledger, store } = await fixture();
  const d = await deposits.create(deposit);
  const ev = { valid:true, evidenceReference:'check-cleared-1', sourceReference:d.sourceReference, amountMinor:2000, currency:'USD' };
  assert.equal((await deposits.applyVerifiedEvidence(d.id, ev)).state, 'posted');
  assert.equal((await deposits.applyVerifiedEvidence(d.id, ev)).state, 'posted');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 2000);
  assert.equal((await ledger.balance('inbound-clearing')).postedMinor, 8000);
  assert.equal(store.journals.size, 1);
});

test('returned check is rejected without crediting; mismatched or self-asserted evidence is refused', async () => {
  const { deposits, ledger } = await fixture();
  const d = await deposits.create(deposit);
  await assert.rejects(() => deposits.applyVerifiedEvidence(d.id, { valid:false, evidenceReference:'self', sourceReference:d.sourceReference, amountMinor:2000, currency:'USD' }), /EVIDENCE_INVALID/);
  await assert.rejects(() => deposits.applyVerifiedEvidence(d.id, { valid:true, evidenceReference:'x', sourceReference:d.sourceReference, amountMinor:1, currency:'USD' }), /EVIDENCE_INVALID/);
  const r = await deposits.applyVerifiedEvidence(d.id, { valid:true, evidenceReference:'check-returned', sourceReference:d.sourceReference, amountMinor:2000, currency:'USD', outcome:'rejected', reasonCode:'NSF' });
  assert.equal(r.state, 'rejected'); assert.equal(r.rejectionCode, 'NSF');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 0);
});

test('check deposit refuses posting when clearing funds are insufficient, and the same check image cannot be reused', async () => {
  const { deposits, ledger } = await fixture({ clearing:100 });
  const d = await deposits.create(deposit);
  await assert.rejects(() => deposits.applyVerifiedEvidence(d.id, { valid:true, evidenceReference:'c', sourceReference:d.sourceReference, amountMinor:2000, currency:'USD' }), /CLEARING_FUNDS_NOT_AVAILABLE/);
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 0);
  await assert.rejects(() => deposits.create({ ...deposit, amountMinor:9999, idempotencyKey:'check-deposit-0003' }), /SOURCE_REFERENCE_CONFLICT/);
});

test('without evidence verifier the deposit capability cannot credit anything', async () => {
  const { deposits } = await fixture({ configured:false });
  const d = await deposits.create(deposit);
  await assert.rejects(() => deposits.applyVerifiedEvidence(d.id, {}), /EVIDENCE_NOT_CONFIGURED/);
  assert.equal(deposits.inspect().evidence_verifier, 'not_configured');
});

test('lockbox waits for an institution-issued address before accepting mailed payments', async () => {
  const { lockboxes } = await fixture();
  const box = await lockboxes.createLockbox({ ownerId:'owner-1', accountId:'owner-checking', description:'Rent', idempotencyKey:'lockbox-request-0001' });
  assert.equal(box.status, 'pending_institution_address');
  await assert.rejects(() => lockboxes.createMailedPayment({ ownerId:'owner-1', lockboxId:box.id, amountMinor:500, itemReference:'mail-item-0001', idempotencyKey:'lockbox-pay-000001' }), /NOT_ACTIVE/);
  const active = await lockboxes.activateLockbox(box.id, { mailingAddressReference:'institution-address-ref-1' });
  assert.equal(active.status, 'active');
  await assert.rejects(() => lockboxes.activateLockbox(box.id, { mailingAddressReference:'different-address-ref' }), /ADDRESS_CONFLICT/);
});

test('lockbox mailed payment credits the lockbox account only on verified evidence', async () => {
  const { lockboxes, ledger } = await fixture();
  const box = await lockboxes.createLockbox({ ownerId:'owner-1', accountId:'owner-checking', idempotencyKey:'lockbox-request-0002' });
  await lockboxes.activateLockbox(box.id, { mailingAddressReference:'institution-address-ref-2' });
  const p = await lockboxes.createMailedPayment({ ownerId:'owner-1', lockboxId:box.id, amountMinor:750, itemReference:'mail-item-0002', idempotencyKey:'lockbox-pay-000002' });
  assert.equal(p.state, 'pending_evidence');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 0);
  const posted = await lockboxes.applyVerifiedEvidence(p.id, { valid:true, evidenceReference:'lockbox-deposit-1', sourceReference:p.sourceReference, amountMinor:750, currency:'USD' });
  assert.equal(posted.state, 'posted');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 750);
});

test('lockboxes are owner-scoped and can be disabled', async () => {
  const { lockboxes } = await fixture();
  const box = await lockboxes.createLockbox({ ownerId:'owner-1', accountId:'owner-checking', idempotencyKey:'lockbox-request-0003' });
  await assert.rejects(() => lockboxes.createLockbox({ ownerId:'owner-2', accountId:'owner-checking', idempotencyKey:'lockbox-request-0004' }), /ACCOUNT_INVALID/);
  await assert.rejects(() => lockboxes.getLockbox('owner-2', box.id), /NOT_FOUND/);
  await assert.rejects(() => lockboxes.setLockboxStatus('owner-1', box.id, 'active'), /ADDRESS_REFERENCE_REQUIRED/);
  assert.equal((await lockboxes.setLockboxStatus('owner-1', box.id, 'disabled')).status, 'disabled');
  assert.equal((await lockboxes.listLockboxes('owner-1')).length, 1);
});
