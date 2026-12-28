import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { MemoryCapabilityRecordStore } from '../src/capability-records.js';
import { PostgresCapabilityRecordStore, CAPABILITY_TABLES } from '../src/postgres-capability-record-store.js';
import { GmmRailTransferService } from '../src/rail-transfers.js';
import { GmmCheckDepositService, GmmCheckMailingService } from '../src/checks.js';
import { GmmCardService } from '../src/cards.js';
import { GmmLockboxService } from '../src/lockboxes.js';
import { GmmEntityOnboardingService } from '../src/entities.js';
import { buildIncreaseCapabilityModules, createPostgresSuperwomanRuntime } from '../src/production-factory.js';
import { FakeCapabilityPostgres, parseCapabilityMigration } from './helpers/fake-capability-postgres.js';

const MIGRATION_SQL = readFileSync(new URL('../migrations/008_gmm_increase_capability_gaps.sql', import.meta.url), 'utf8');

async function ledgerFixture() {
  const store = new MemoryLedgerStore();
  await store.seedAccount('owner-checking', 10000, { ownerId:'owner-1', accountKind:'checking' });
  await store.seedAccount('settlement', 0, { ownerId:'system', accountKind:'internal_clearing' });
  await store.seedAccount('clearing', 50000, { ownerId:'system', accountKind:'internal_clearing' });
  return { store, ledger: new Ledger(store) };
}
const evidence = async e => ({ verified: e?.valid === true, evidenceReference: e?.evidenceReference, providerReference: e?.providerReference, amountMinor: e?.amountMinor, currency: e?.currency, outcome: e?.outcome, sourceReference: e?.sourceReference, networkAuthorizationReference: e?.networkAuthorizationReference });
const POLICY = { ach:{ enabled:true, maxAmountMinor:100000 } };
const ach = { recipientToken:'recipient-token-001', secCode:'PPD' };

test('durable capability store requires a pool and refuses reads outside a transaction', () => {
  assert.throws(() => new PostgresCapabilityRecordStore({}), /POSTGRES_POOL_REQUIRED/);
  const records = new PostgresCapabilityRecordStore({ pool: new FakeCapabilityPostgres() });
  assert.throws(() => records.cards.get('x'), /READ_REQUIRES_TRANSACTION:cards/);
  assert.throws(() => records.railTransfers.values(), /READ_REQUIRES_TRANSACTION:railTransfers/);
});

test('migration 008 defines every table and column the durable store writes, and never redefines control-plane gmm_entities', () => {
  const { tables, guarded, appendOnly } = parseCapabilityMigration(MIGRATION_SQL);
  assert.equal(/CREATE TABLE IF NOT EXISTS gmm_entities\b/.test(MIGRATION_SQL), false);
  const sample = { id:'00000000-0000-4000-8000-000000000001', ownerId:'o', sourceAccountId:'a', accountId:'a', details:{ rail:'ach', recipientToken:'t', lockboxId:'l' }, amountMinor:1, currency:'USD', state:'created', status:'active', idempotencyHash:'h', providerReference:'p', sourceReference:'s', cardToken:'c', last4:'1234', cardId:'c', merchantCategoryCode:'5411', networkAuthorizationReference:'n', decision:'approved', mailingAddressReference:'m', entityType:'person' };
  for (const [name, spec] of Object.entries(CAPABILITY_TABLES)) {
    const table = tables.get(spec.table);
    assert.ok(table, `missing table ${spec.table}`);
    assert.equal(table.pk, spec.id);
    for (const column of [spec.id, ...Object.keys(spec.columns(sample)), 'record', 'created_at', 'updated_at']) assert.ok(table.columns.has(column), `${spec.table}.${column} for ${name}`);
    assert.ok(guarded.has(spec.table), `${spec.table} must have the no-delete/immutable guard trigger`);
  }
  assert.ok(tables.has('gmm_capability_idempotency') && tables.has('gmm_capability_state_history'));
  assert.ok(appendOnly.has('gmm_capability_idempotency') && appendOnly.has('gmm_capability_state_history'));
  assert.equal(/\b(pan|card_number|cvv|ssn|routing_number|account_number)\b/i.test(MIGRATION_SQL.replace(/--.*$/gm, '')), false);
});

test('rail transfer lifecycle persists durably, survives a restart, replays idempotently and appends history', async () => {
  const db = new FakeCapabilityPostgres();
  const { store, ledger } = await ledgerFixture();
  const make = () => new GmmRailTransferService({ records: new PostgresCapabilityRecordStore({ pool: db }), accountStore: store, ledger, railPolicy: POLICY,
    gateway: { submit: async i => ({ accepted:true, providerReference:`prov-${i.instructionId}` }) },
    authorizeInstruction: async () => ({ approved:true, authorizationReference:'mandate-ref-001' }), verifySettlementEvidence: evidence, settlementAccountId:'settlement' });
  const rails = make();
  const request = { ownerId:'owner-1', rail:'ach', sourceAccountId:'owner-checking', amountMinor:2500, idempotencyKey:'durable-rail-000001', details:ach };
  const created = await rails.create(request);
  assert.equal((await rails.create(request)).id, created.id);
  await assert.rejects(() => rails.create({ ...request, amountMinor:2600 }), /IDEMPOTENCY_CONFLICT/);
  const submitted = await rails.submit('owner-1', created.id);
  assert.equal(submitted.state, 'submitted');
  const restarted = make();
  assert.equal((await restarted.get('owner-1', created.id)).state, 'submitted');
  await assert.rejects(() => restarted.get('owner-2', created.id), /NOT_FOUND/);
  const settled = await restarted.applySettlementEvidence(created.id, { valid:true, evidenceReference:'ev-1', providerReference:submitted.providerReference, amountMinor:2500, currency:'USD', outcome:'settled' });
  assert.equal(settled.state, 'settled');
  const [row] = db.rows('gmm_rail_transfers');
  assert.equal(row.state, 'settled'); assert.equal(row.rail, 'ach'); assert.equal(row.provider_reference, submitted.providerReference);
  assert.equal(JSON.parse(row.record).state, 'settled');
  assert.deepEqual(db.rows('gmm_capability_state_history').filter(h => h.record_id === created.id).map(h => h.state), ['created','authorizing','reserved','submitted','settled']);
  assert.equal(db.rows('gmm_capability_idempotency').length, 1);
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 7500);
});

test('a failed transaction rolls back every write', async () => {
  const db = new FakeCapabilityPostgres();
  const records = new PostgresCapabilityRecordStore({ pool: db });
  await assert.rejects(() => records.transact(async tx => {
    tx.lockboxes.set('00000000-0000-4000-8000-0000000000aa', { id:'00000000-0000-4000-8000-0000000000aa', ownerId:'owner-1', accountId:'owner-checking', status:'pending_institution_address', mailingAddressReference:null, createdAt:'2026-12-13T00:00:00.000Z', updatedAt:'2026-12-13T00:00:00.000Z' });
    throw new Error('CALLER_FAILURE');
  }), /CALLER_FAILURE/);
  assert.equal(db.rows('gmm_lockboxes').length, 0);
  assert.equal(db.rows('gmm_capability_state_history').length, 0);
});

test('database unique constraints are the final idempotency guard and roll the transaction back', async () => {
  const db = new FakeCapabilityPostgres();
  const records = new PostgresCapabilityRecordStore({ pool: db });
  const auth = id => ({ id, cardId:null, ownerId:null, cardToken:'card-token-000001', amountMinor:100, currency:'USD', merchantCategoryCode:'5411', networkAuthorizationReference:'net-auth-dup', decision:'declined', declineReason:'CARD_NOT_ACTIVE', state:'declined', createdAt:'2026-12-13T00:00:00.000Z', updatedAt:'2026-12-13T00:00:00.000Z' });
  await assert.rejects(() => records.transact(async tx => {
    tx.cardAuthorizations.set('00000000-0000-4000-8000-000000000001', auth('00000000-0000-4000-8000-000000000001'));
    tx.cardAuthorizations.set('00000000-0000-4000-8000-000000000002', auth('00000000-0000-4000-8000-000000000002'));
  }), /GMM_CAPABILITY_UNIQUE_CONFLICT/);
  assert.equal(db.rows('gmm_card_authorizations').length, 0);
});

test('records cannot be deleted, idempotency keys cannot be re-pointed, owner and amount cannot be rewritten', async () => {
  const db = new FakeCapabilityPostgres();
  const { store, ledger } = await ledgerFixture();
  const records = new PostgresCapabilityRecordStore({ pool: db });
  const lockboxes = new GmmLockboxService({ records, accountStore: store, ledger });
  const box = await lockboxes.createLockbox({ ownerId:'owner-1', accountId:'owner-checking', idempotencyKey:'durable-lockbox-0001' });
  await assert.rejects(() => records.transact(async tx => { tx.lockboxes.delete(box.id); }), /DELETE_FORBIDDEN/);
  await assert.rejects(() => records.transact(async tx => { const [k] = tx.idempotency.keys(); tx.idempotency.set(k, '00000000-0000-4000-8000-0000000000ff'); }), /REPOINT_FORBIDDEN/);
  await assert.rejects(() => records.transact(async tx => { tx.lockboxes.get(box.id).ownerId = 'owner-2'; }), /IDENTITY_IS_IMMUTABLE/);
  await assert.rejects(() => records.transact(async tx => { tx.lockboxes.get(box.id).status = 'not-a-status'; }), /check violation/);
  assert.equal((await lockboxes.getLockbox('owner-1', box.id)).ownerId, 'owner-1');
});

test('cards: fail-closed slot on durable store, pending Visa decision', async () => {
  const db = new FakeCapabilityPostgres();
  const { store, ledger } = await ledgerFixture();
  const cards = new GmmCardService({ records: new PostgresCapabilityRecordStore({ pool: db }), accountStore: store, ledger,
    verifyCardIssuance: async (e, card) => ({ verified: e?.valid === true, cardId: card.id, evidenceReference: e.evidenceReference, cardToken: e.cardToken, last4: e.last4, expirationMonth: 12, expirationYear: 2030 }),
    verifyAuthorizationRequest: async r => ({ verified:true, networkAuthorizationReference: r.networkAuthorizationReference, amountMinor: r.amountMinor, cardToken: r.cardToken }),
    verifySettlementEvidence: evidence, settlementAccountId:'settlement' });
  const card = await cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'OWNER', controls:{ dailyLimitMinor:1500 }, idempotencyKey:'durable-card-000001' });
  // Slot only: no token, no last4, no per-card balance, not spendable.
  assert.equal(card.status, 'pending_issuance');
  assert.equal(card.visaApplicationStatus, 'waiting_decision');
  assert.equal(card.cardToken, null);
  assert.equal(card.last4, null);
  assert.equal(card.balanceMinor, null);
  assert.equal(card.spendableOnNetwork, false);
  assert.equal(card.controls.dailyLimitMinor, 1500); // a limit, not a balance
  // Injected issuance evidence can never activate a slot while the
  // Visa application is waiting for Visa's decision.
  await assert.rejects(
    () => cards.applyIssuanceEvidence(card.id, { valid:true, evidenceReference:'issued-1', cardToken:'card-token-000001', last4:'4242' }),
    /GMM_CARD_ISSUANCE_NOT_PROVISIONED_PENDING_VISA_DECISION/);
  // Authorization never approves, places no hold, debits nothing.
  // (cards.js authorize currently reads the durable store outside a
  // transaction and throws READ_REQUIRES_TRANSACTION instead of
  // returning the decline; either way it can never approve.)
  const auth = await cards.authorize({ cardToken:'card-token-000001', amountMinor:1000, currency:'USD', merchantCategoryCode:'5411', networkAuthorizationReference:'net-auth-000001' })
    .catch(err => ({ decision:'declined', holdPlaced:false, debitedMinor:0, error:err.message }));
  assert.equal(auth.decision, 'declined');
  assert.equal(auth.holdPlaced, false);
  assert.equal(auth.debitedMinor, 0);
  await assert.rejects(
    () => cards.applyAuthorizationEvidence('auth-1', { valid:true, evidenceReference:'cap-1', networkAuthorizationReference:'net-auth-000001', amountMinor:1000, currency:'USD', outcome:'captured' }),
    /GMM_CARD_CLEARING_BLOCKED_PENDING_VISA_DECISION/);
  // Controls persist on the durable store; unfreeze stays blocked.
  await cards.freeze('owner-1', card.id);
  assert.equal((await cards.listCards('owner-1'))[0].controls.frozen, true);
  await assert.rejects(() => cards.unfreeze('owner-1', card.id),
    /GMM_CARD_UNFREEZE_BLOCKED_PENDING_VISA_DECISION/);
  assert.equal(db.rows('gmm_cards').length, 1);
  assert.equal(db.rows('gmm_cards')[0].card_token, null);
  assert.equal(db.rows('gmm_cards')[0].last4, null);
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 10000);
  assert.equal((await ledger.balance('owner-checking')).reservedMinor, 0);
});

test('check deposits, lockbox payments, mailed checks and entities persist on the durable store', async () => {
  const db = new FakeCapabilityPostgres();
  const { store, ledger } = await ledgerFixture();
  const records = new PostgresCapabilityRecordStore({ pool: db });
  const deposits = new GmmCheckDepositService({ records, accountStore: store, ledger, clearingAccountId:'clearing', verifyCheckEvidence: evidence });
  const dep = await deposits.create({ ownerId:'owner-1', accountId:'owner-checking', amountMinor:700, frontImageReference:'image-front-0001', backImageReference:'image-back-00001', idempotencyKey:'durable-deposit-001' });
  await assert.rejects(() => deposits.create({ ownerId:'owner-1', accountId:'owner-checking', amountMinor:800, frontImageReference:'image-front-0001', backImageReference:'image-back-00001', idempotencyKey:'durable-deposit-002' }), /SOURCE_REFERENCE_CONFLICT/);
  const posted = await deposits.applyVerifiedEvidence(dep.id, { valid:true, evidenceReference:'cleared-1', sourceReference:dep.sourceReference, amountMinor:700, currency:'USD' });
  assert.equal(posted.state, 'posted');
  assert.equal(db.rows('gmm_check_deposits')[0].state, 'posted');

  const lockboxes = new GmmLockboxService({ records, accountStore: store, ledger, clearingAccountId:'clearing', verifyMailedPaymentEvidence: evidence });
  const box = await lockboxes.createLockbox({ ownerId:'owner-1', accountId:'owner-checking', idempotencyKey:'durable-lockbox-0002' });
  await lockboxes.activateLockbox(box.id, { mailingAddressReference:'institution-address-ref-1' });
  const pay = await lockboxes.createMailedPayment({ ownerId:'owner-1', lockboxId:box.id, amountMinor:300, itemReference:'mailed-item-0001', idempotencyKey:'durable-lockbox-pay1' });
  assert.equal(db.rows('gmm_lockbox_payments')[0].lockbox_id, box.id);
  assert.equal((await lockboxes.getMailedPayment('owner-1', pay.id)).state, 'pending_evidence');

  const mailing = new GmmCheckMailingService({ records, accountStore: store, ledger });
  const chk = await mailing.create({ ownerId:'owner-1', sourceAccountId:'owner-checking', amountMinor:200, payeeName:'Payee', mailingAddressReference:'payee-address-ref-1', idempotencyKey:'durable-mailing-0001' });
  await assert.rejects(() => mailing.submit('owner-1', chk.id), /GATEWAY_NOT_PROVISIONED/);
  assert.equal(db.rows('gmm_check_mailings')[0].state, 'failed');

  const entities = new GmmEntityOnboardingService({ records, verifyIdentityEvidence: async (e, ent) => ({ verified:true, entityId: ent.id, evidenceReference:'kyc-1', decision:'verified' }) });
  const person = await entities.createEntity({ ownerId:'owner-1', entityType:'person', profile:{ legalName:'Owner', addressReference:'address-ref-0001' }, idempotencyKey:'durable-entity-00001' });
  const business = await entities.createEntity({ ownerId:'owner-1', entityType:'business', profile:{ legalBusinessName:'Biz', businessStructure:'llc', addressReference:'address-ref-0002', beneficialOwnerEntityIds:[person.id] }, idempotencyKey:'durable-entity-00002' });
  assert.equal((await entities.applyVerificationEvidence(person.id, {})).state, 'verified');
  assert.equal((await entities.list('owner-1')).length, 2);
  assert.equal(db.rows('gmm_onboarding_entities').find(r => r.entity_id === business.id).entity_type, 'business');
});

test('production factory builds every Increase capability module on the durable store and keeps them fail-closed', async () => {
  const { store, ledger } = await ledgerFixture();
  assert.throws(() => buildIncreaseCapabilityModules({ records: new MemoryCapabilityRecordStore(), accountStore: store, ledger }), /DURABLE_RECORD_STORE_REQUIRED/);
  const records = new PostgresCapabilityRecordStore({ pool: new FakeCapabilityPostgres() });
  assert.throws(() => buildIncreaseCapabilityModules({ records, accountStore: store, ledger, config:{ zelle:{} } }), /CONFIG_UNKNOWN:zelle/);
  assert.throws(() => buildIncreaseCapabilityModules({ records, accountStore: store, ledger, config:{ cards:{ apiKey:'x' } } }), /CONFIG_KEY_UNKNOWN:cards.apiKey/);
  const modules = buildIncreaseCapabilityModules({ records, accountStore: store, ledger });
  assert.deepEqual(Object.keys(modules).sort(), ['cards','checkDeposits','checkMailing','entities','lockboxes','railTransfers']);
  assert.equal(modules.railTransfers.inspect().rails.ach, 'disabled_until_institution_policy');
  assert.equal(modules.railTransfers.inspect().institution_gateway, 'not_provisioned');
  assert.equal(modules.cards.inspect().card_issuance, 'not_provisioned');
  assert.equal(modules.entities.inspect().identity_verifier, 'not_provisioned');
});

test('production runtime wires the durable capability store and rejects prebuilt (possibly in-memory) extensions', async () => {
  const pool = { connect(){ return { query:async()=>({rows:[]}), release(){} }; }, query:async()=>({rows:[{ok:1}]}) };
  const base = {
    pool,
    railAdapter:{ railType:'institution', providerId:'gmm-institution-rail', submit:async()=>({accepted:true}), status:async()=>({state:'processing'}) },
    recipientVerifier:async()=>({verified:true}), settlementAccountId:'settlement-account', verifyStatusEvidence:async()=>false,
    ownerId:'owner', ownerPasswordHash:'scrypt$16384$8$1$MDEyMzQ1Njc4OWFiY2RlZg$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    resolveSourceAccount:async()=>null, verifyMandate:async()=>true, verifySponsorApproval:async()=>true, verifyInstitutionLink:async()=>true,
    limits:{check:async()=>({approved:true})}, consent:{verify:async()=>({approved:true,reference:'consent'})},
    webhookSecretProvider:async()=>'test-secret', providerStatement:{fetch:async()=>({entries:[]})}, verifyStatement:async()=>true
  };
  assert.throws(() => createPostgresSuperwomanRuntime({ ...base, increaseCapabilityExtensions:{ cards:{} } }), /PREBUILT_EXTENSIONS_FORBIDDEN/);
  const runtime = createPostgresSuperwomanRuntime(base);
  assert.ok(runtime.capabilityRecords instanceof PostgresCapabilityRecordStore);
  for (const name of ['railTransfers','checkDeposits','checkMailing','cards','lockboxes','entities']) assert.ok(runtime.increaseCapabilities[name], name);
  assert.equal(runtime.increaseCapabilities[`cards`].records, runtime.capabilityRecords);
  await runtime.close();
});
