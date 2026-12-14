import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryCapabilityRecordStore } from '../src/capability-records.js';
import { GmmEntityOnboardingService } from '../src/entities.js';
import { IncreaseCapabilityArchitecture } from '../src/increase-capabilities.js';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { GmmRailTransferService } from '../src/rail-transfers.js';
import { GmmCheckDepositService, GmmCheckMailingService } from '../src/checks.js';
import { GmmCardService } from '../src/cards.js';
import { GmmLockboxService } from '../src/lockboxes.js';

const verifier = async (evidence, entity) => ({ verified: evidence?.valid === true, entityId: entity.id, evidenceReference: evidence?.evidenceReference, decision: evidence?.decision, reasonCode: evidence?.reasonCode });
const person = { ownerId:'owner-1', entityType:'person', profile:{ legalName:'Lilith Owner', addressReference:'address-ref-0001', taxIdLast4:'1234' }, documentReferences:['id-document-0001'], idempotencyKey:'entity-request-0001' };

test('person entity starts pending and only the verifier can verify it', async () => {
  const entities = new GmmEntityOnboardingService({ records:new MemoryCapabilityRecordStore(), verifyIdentityEvidence:verifier });
  const e = await entities.createEntity(person);
  assert.equal(e.state, 'pending_verification');
  await assert.rejects(() => entities.requireVerified('owner-1', e.id), /NOT_VERIFIED/);
  await assert.rejects(() => entities.applyVerificationEvidence(e.id, { valid:false, evidenceReference:'self', decision:'verified' }), /VERIFICATION_EVIDENCE_INVALID/);
  const v = await entities.applyVerificationEvidence(e.id, { valid:true, evidenceReference:'kyc-pass-1', decision:'verified' });
  assert.equal(v.state, 'verified');
  assert.equal((await entities.requireVerified('owner-1', e.id)).id, e.id);
});

test('raw government ID numbers are refused; only last four and references are kept', async () => {
  const entities = new GmmEntityOnboardingService({ records:new MemoryCapabilityRecordStore(), verifyIdentityEvidence:verifier });
  await assert.rejects(() => entities.createEntity({ ...person, profile:{ ...person.profile, ssn:'000000000' } }), /RAW_GOVERNMENT_ID_FORBIDDEN/);
  await assert.rejects(() => entities.createEntity({ ...person, profile:{ ...person.profile, taxIdLast4:'12345' } }), /TAX_ID_LAST4_INVALID/);
});

test('rejected entity can resubmit new documents and be re-reviewed', async () => {
  const entities = new GmmEntityOnboardingService({ records:new MemoryCapabilityRecordStore(), verifyIdentityEvidence:verifier });
  const e = await entities.createEntity(person);
  const r = await entities.applyVerificationEvidence(e.id, { valid:true, evidenceReference:'kyc-fail-1', decision:'rejected', reasonCode:'DOCUMENT_UNREADABLE' });
  assert.equal(r.state, 'rejected'); assert.equal(r.rejectionCode, 'DOCUMENT_UNREADABLE');
  const again = await entities.resubmit('owner-1', e.id, { documentReferences:['id-document-0002'] });
  assert.equal(again.state, 'pending_verification');
  assert.equal((await entities.applyVerificationEvidence(e.id, { valid:true, evidenceReference:'kyc-pass-2', decision:'verified' })).state, 'verified');
});

test('business entity requires owner-scoped person beneficial owners; suspension needs a review reference', async () => {
  const entities = new GmmEntityOnboardingService({ records:new MemoryCapabilityRecordStore(), verifyIdentityEvidence:verifier });
  const p = await entities.createEntity(person);
  await assert.rejects(() => entities.createEntity({ ownerId:'owner-1', entityType:'business', profile:{ legalBusinessName:'Superwoman LLC', businessStructure:'llc', addressReference:'address-ref-0002', beneficialOwnerEntityIds:['missing'] }, idempotencyKey:'entity-request-0002' }), /BENEFICIAL_OWNER_NOT_FOUND/);
  const b = await entities.createEntity({ ownerId:'owner-1', entityType:'business', profile:{ legalBusinessName:'Superwoman LLC', businessStructure:'llc', addressReference:'address-ref-0002', beneficialOwnerEntityIds:[p.id] }, idempotencyKey:'entity-request-0003' });
  assert.equal(b.entityType, 'business');
  await entities.applyVerificationEvidence(b.id, { valid:true, evidenceReference:'kyb-pass-1', decision:'verified' });
  await assert.rejects(() => entities.suspend(b.id, { reviewReference:'x' }), /REVIEW_REFERENCE_REQUIRED/);
  assert.equal((await entities.suspend(b.id, { reviewReference:'review-ref-0001' })).state, 'suspended');
  assert.equal((await entities.reinstate(b.id, { reviewReference:'review-ref-0002' })).state, 'verified');
  await assert.rejects(() => entities.get('owner-2', b.id), /NOT_FOUND/);
});

test('no identity verifier means nobody can be verified', async () => {
  const entities = new GmmEntityOnboardingService({ records:new MemoryCapabilityRecordStore() });
  const e = await entities.createEntity(person);
  await assert.rejects(() => entities.applyVerificationEvidence(e.id, { valid:true }), /IDENTITY_VERIFIER_NOT_PROVISIONED/);
  assert.equal(entities.inspect().self_verification_allowed, false);
});

const noop = {};
const baseDeps = () => ({ accounts:{ openOwnerAccount(){}, listOwnerAccounts(){}, getOwnerAccount(){}, resolveOwnerRoutingCode(){} }, ledger:{ balance(){} }, transfers:{ create(){}, move(){}, get(){}, reconcileFromProvider(){} }, authorization:noop, webhooks:noop, reconciliation:{ run(){} }, recovery:{ runOnce(){} } });

test('Increase capability architecture reports the new capabilities as missing until wired', () => {
  const arch = new IncreaseCapabilityArchitecture(baseDeps());
  const info = arch.inspect();
  for (const key of ['rail_specific_transfers','check_deposits','check_mailing','debit_cards_and_controls','lockboxes','entity_onboarding']) assert.equal(info.capabilities[key], 'activation_inputs_missing');
  assert.throws(() => arch.createRailTransfer({}), /GMM_RAIL_TRANSFERS_CAPABILITY_NOT_CONFIGURED/);
  assert.throws(() => arch.requestCard({}), /GMM_CARDS_CAPABILITY_NOT_CONFIGURED/);
  assert.equal(info.external_increase_dependency, false);
});

test('Increase capability architecture composes all filled gaps end to end', async () => {
  const store = new MemoryLedgerStore();
  await store.seedAccount('owner-checking', 5000, { ownerId:'owner-1', accountKind:'checking' });
  await store.seedAccount('clearing', 5000, { ownerId:'system', accountKind:'internal_clearing' });
  await store.seedAccount('settlement', 0, { ownerId:'system', accountKind:'internal_clearing' });
  const ledger = new Ledger(store); const records = new MemoryCapabilityRecordStore();
  const common = { records, accountStore:store, ledger };
  const arch = new IncreaseCapabilityArchitecture({
    ...baseDeps(),
    railTransfers: new GmmRailTransferService({ ...common, railPolicy:{ ach:{ enabled:true, maxAmountMinor:10000 } } }),
    checkDeposits: new GmmCheckDepositService({ ...common, clearingAccountId:'clearing', verifyCheckEvidence: async e => e }),
    checkMailing: new GmmCheckMailingService(common),
    cards: new GmmCardService(common),
    lockboxes: new GmmLockboxService(common),
    entities: new GmmEntityOnboardingService({ records, verifyIdentityEvidence:verifier })
  });
  const info = arch.inspect();
  assert.equal(info.capabilities.rail_specific_transfers, 'implemented_source_fail_closed_until_institution');
  assert.equal(info.capability_activation.rail_transfers.institution_gateway, 'not_provisioned');
  assert.equal(info.capability_activation.cards.full_card_numbers_stored, false);
  const t = await arch.createRailTransfer({ ownerId:'owner-1', rail:'ach', sourceAccountId:'owner-checking', amountMinor:100, idempotencyKey:'arch-rail-0000001', details:{ recipientToken:'recipient-token-001', secCode:'CCD' } });
  await assert.rejects(() => arch.submitRailTransfer('owner-1', t.id), /EXTERNAL_INSTITUTION_GATEWAY_NOT_PROVISIONED/);
  const d = await arch.createCheckDeposit({ ownerId:'owner-1', accountId:'owner-checking', amountMinor:300, frontImageReference:'img-front-0001', backImageReference:'img-back-0001', idempotencyKey:'arch-check-0000001' });
  const posted = await arch.applyCheckDepositEvidence(d.id, { verified:true, evidenceReference:'cleared', sourceReference:d.sourceReference, amountMinor:300, currency:'USD' });
  assert.equal(posted.state, 'posted');
  const e = await arch.createEntity(person);
  assert.equal((await arch.getEntity('owner-1', e.id)).state, 'pending_verification');
  const box = await arch.createLockbox({ ownerId:'owner-1', accountId:'owner-checking', idempotencyKey:'arch-lockbox-00001' });
  assert.equal((await arch.listLockboxes('owner-1'))[0].id, box.id);
  const card = await arch.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'OWNER', idempotencyKey:'arch-card-0000001' });
  await assert.rejects(() => arch.applyCardIssuanceEvidence(card.id, {}), /ISSUANCE_NOT_PROVISIONED/);
});
