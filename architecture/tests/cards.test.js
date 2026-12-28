import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { MemoryCapabilityRecordStore } from '../src/capability-records.js';
import { GmmCardService } from '../src/cards.js';

async function fixture({ issuer = true, network = true } = {}) {
  const store = new MemoryLedgerStore();
  await store.seedAccount('owner-checking', 10000, { ownerId:'owner-1', accountKind:'checking' });
  await store.seedAccount('card-settlement', 0, { ownerId:'system', accountKind:'internal_clearing' });
  const ledger = new Ledger(store);
  const records = new MemoryCapabilityRecordStore();
  const cards = new GmmCardService({
    records, accountStore:store, ledger,
    verifyCardIssuance: issuer ? async (evidence, card) => ({ verified: evidence?.valid === true, cardId: card.id, evidenceReference: evidence?.evidenceReference, cardToken: evidence?.cardToken, last4: evidence?.last4, expirationMonth: evidence?.expirationMonth, expirationYear: evidence?.expirationYear }) : null,
    verifyAuthorizationRequest: network ? async request => ({ verified: request.networkSignatureValid === true, networkAuthorizationReference: request.networkAuthorizationReference, amountMinor: request.amountMinor, cardToken: request.cardToken }) : null,
    verifySettlementEvidence: async evidence => ({ verified: evidence?.valid === true, evidenceReference: evidence?.evidenceReference, networkAuthorizationReference: evidence?.networkAuthorizationReference, amountMinor: evidence?.amountMinor, currency: evidence?.currency, outcome: evidence?.outcome }),
    settlementAccountId:'card-settlement'
  });
  return { store, ledger, records, cards };
}

async function slotCard(cards, controls = {}) {
  return cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'LILITH OWNER', controls, idempotencyKey:'card-request-000001' });
}

const auth = (over = {}) => ({ cardToken:'card-token-000001', amountMinor:1000, currency:'USD', merchantCategoryCode:'5411', merchantReference:'Grocery', networkAuthorizationReference:`net-auth-${Math.random().toString(36).slice(2)}`, networkSignatureValid:true, ...over });


test('slot stays blocked pending Visa decision; no token/last4/active', async () => {
  const { cards } = await fixture();
  const card = await slotCard(cards);
  assert.equal(card.status, 'pending_issuance');
  assert.equal(card.visaApplicationStatus, 'waiting_decision');
  assert.equal(card.cardToken, null); assert.equal(card.last4, null);
  assert.equal(card.balanceMinor, null);
  assert.equal(card.sponsorCreditLimitStatus, 'NOT_ACTIVE');
  await assert.rejects(() => cards.applyIssuanceEvidence(card.id,
    { valid:true, evidenceReference:'issued-1', cardToken:'card-token-000001', last4:'4242', expirationMonth:12, expirationYear:2030 }),
    /ISSUANCE_NOT_PROVISIONED_PENDING_VISA_DECISION/);
  assert.equal((await cards.getCard('owner-1', card.id)).status,
    'pending_issuance');
});

test('full card numbers and CVV are rejected everywhere', async () => {
  const { cards } = await fixture();
  await slotCard(cards);
  await assert.rejects(() => cards.applyIssuanceEvidence('x', { pan:'x' }), /FULL_CARD_NUMBER_FORBIDDEN/);
  await assert.rejects(() => cards.authorize(auth({ cvv:'123' })), /FULL_CARD_NUMBER_FORBIDDEN/);
});

test('injected verifier cannot activate; inspect is blocked', async () => {
  const { cards } = await fixture({ issuer:true, network:true });
  const card = await slotCard(cards);
  await assert.rejects(() => cards.applyIssuanceEvidence(card.id, { valid:true }),
    /ISSUANCE_NOT_PROVISIONED_PENDING_VISA_DECISION/);
  assert.equal(cards.inspect().card_issuance, 'not_provisioned');
  assert.equal(cards.inspect().external_issuer_api, false);
});

test('authorization always declines, no hold, clearing never touched', async () => {
  const { cards, ledger, store } = await fixture();
  await slotCard(cards);
  const a = await cards.authorize(auth({ networkAuthorizationReference:'net-auth-0001' }));
  assert.equal(a.decision, 'declined');
  assert.equal(a.declineReason, 'UNKNOWN_CARD_BLOCKED');
  assert.equal(a.holdPlaced, false); assert.equal(a.clearingTouched, false);
  assert.equal((await ledger.balance('owner-checking')).availableMinor, 10000);
  assert.equal((await ledger.balance('card-settlement')).postedMinor, 0);
  assert.equal(store.journals.size, 0);
  await assert.rejects(() => cards.applyAuthorizationEvidence(a.id,
    { valid:true, outcome:'captured' }), /CLEARING_BLOCKED/);
});

test('controls are restrictions only; unfreeze and over-limit blocked', async () => {
  const { cards } = await fixture();
  const card = await slotCard(cards, { perAuthorizationLimitMinor:2000, dailyLimitMinor:2500, blockedMerchantCategoryCodes:['7995'] });
  await cards.freeze('owner-1', card.id);
  await assert.rejects(() => cards.unfreeze('owner-1', card.id), /UNFREEZE_BLOCKED/);
  const updated = await cards.updateControls('owner-1', card.id, { blockedMerchantCategoryCodes:['5411'] });
  assert.deepEqual(updated.controls.blockedMerchantCategoryCodes, ['5411']);
  await assert.rejects(() => cards.updateControls('owner-1', card.id, { dailyLimitMinor:15000001 }), /LIMIT_INVALID/);
  await assert.rejects(() => cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'OWNER', controls:{ perAuthorizationLimitMinor:15000001 }, idempotencyKey:'card-request-000009' }), /LIMIT_INVALID/);
});
