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

async function activeCard(cards, controls = {}) {
  const card = await cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'LILITH OWNER', controls, idempotencyKey:'card-request-000001' });
  return cards.applyIssuanceEvidence(card.id, { valid:true, evidenceReference:'issued-1', cardToken:'card-token-000001', last4:'4242', expirationMonth:12, expirationYear:2030 });
}

const auth = (over = {}) => ({ cardToken:'card-token-000001', amountMinor:1000, currency:'USD', merchantCategoryCode:'5411', merchantReference:'Grocery', networkAuthorizationReference:`net-auth-${Math.random().toString(36).slice(2)}`, networkSignatureValid:true, ...over });

test('card stays pending until verified issuance; stores only token and last four', async () => {
  const { cards } = await fixture();
  const card = await cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'LILITH OWNER', idempotencyKey:'card-request-000001' });
  assert.equal(card.status, 'pending_issuance');
  const active = await cards.applyIssuanceEvidence(card.id, { valid:true, evidenceReference:'issued-1', cardToken:'card-token-000001', last4:'4242', expirationMonth:12, expirationYear:2030 });
  assert.equal(active.status, 'active'); assert.equal(active.last4, '4242');
  assert.equal(JSON.stringify(active).includes('pan'), false);
});

test('full card numbers and CVV are rejected everywhere', async () => {
  const { cards } = await fixture();
  const card = await cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'OWNER', idempotencyKey:'card-request-000002' });
  await assert.rejects(() => cards.applyIssuanceEvidence(card.id, { valid:true, evidenceReference:'i', cardToken:'4111111111111111', last4:'1111', expirationMonth:1, expirationYear:2030 }), /FULL_CARD_NUMBER_FORBIDDEN/);
  await assert.rejects(() => cards.applyIssuanceEvidence(card.id, { valid:true, pan:'x' }), /FULL_CARD_NUMBER_FORBIDDEN/);
  await assert.rejects(() => cards.authorize(auth({ cvv:'123' })), /FULL_CARD_NUMBER_FORBIDDEN/);
});

test('card cannot be self-activated without the issuer verifier', async () => {
  const { cards } = await fixture({ issuer:false });
  const card = await cards.requestCard({ ownerId:'owner-1', accountId:'owner-checking', nameOnCard:'OWNER', idempotencyKey:'card-request-000003' });
  await assert.rejects(() => cards.applyIssuanceEvidence(card.id, { valid:true }), /ISSUANCE_NOT_PROVISIONED/);
  assert.equal(cards.inspect().card_issuance, 'not_provisioned');
});

test('approved authorization places a ledger hold; capture settles on verified evidence', async () => {
  const { cards, ledger, store } = await fixture();
  await activeCard(cards);
  const a = await cards.authorize(auth({ networkAuthorizationReference:'net-auth-0001' }));
  assert.equal(a.decision, 'approved'); assert.equal(a.state, 'held');
  assert.equal((await ledger.balance('owner-checking')).availableMinor, 9000);
  const captured = await cards.applyAuthorizationEvidence(a.id, { valid:true, evidenceReference:'clearing-1', networkAuthorizationReference:'net-auth-0001', amountMinor:1000, currency:'USD', outcome:'captured' });
  assert.equal(captured.state, 'captured');
  assert.equal((await ledger.balance('owner-checking')).postedMinor, 9000);
  assert.equal((await ledger.balance('card-settlement')).postedMinor, 1000);
  assert.equal(store.journals.size, 1);
});

test('reversal releases the hold; duplicate network references are idempotent', async () => {
  const { cards, ledger } = await fixture();
  await activeCard(cards);
  const a = await cards.authorize(auth({ networkAuthorizationReference:'net-auth-0002', amountMinor:700 }));
  const dup = await cards.authorize(auth({ networkAuthorizationReference:'net-auth-0002', amountMinor:700 }));
  assert.equal(dup.id, a.id);
  await assert.rejects(() => cards.authorize(auth({ networkAuthorizationReference:'net-auth-0002', amountMinor:701 })), /REFERENCE_CONFLICT/);
  await cards.applyAuthorizationEvidence(a.id, { valid:true, evidenceReference:'rev-1', networkAuthorizationReference:'net-auth-0002', amountMinor:700, currency:'USD', outcome:'reversed' });
  assert.equal((await ledger.balance('owner-checking')).availableMinor, 10000);
});

test('controls: freeze, blocked merchant category, per-authorization and daily limits', async () => {
  const { cards } = await fixture();
  const card = await activeCard(cards, { perAuthorizationLimitMinor:2000, dailyLimitMinor:2500, blockedMerchantCategoryCodes:['7995'] });
  assert.equal((await cards.authorize(auth({ merchantCategoryCode:'7995' }))).declineReason, 'MERCHANT_CATEGORY_BLOCKED');
  assert.equal((await cards.authorize(auth({ amountMinor:2001 }))).declineReason, 'PER_AUTHORIZATION_LIMIT_EXCEEDED');
  assert.equal((await cards.authorize(auth({ amountMinor:2000 }))).decision, 'approved');
  assert.equal((await cards.authorize(auth({ amountMinor:600 }))).declineReason, 'DAILY_LIMIT_EXCEEDED');
  await cards.freeze('owner-1', card.id);
  assert.equal((await cards.authorize(auth({ amountMinor:100 }))).declineReason, 'CARD_FROZEN');
  await cards.unfreeze('owner-1', card.id);
  assert.equal((await cards.authorize(auth({ amountMinor:100 }))).decision, 'approved');
  const updated = await cards.updateControls('owner-1', card.id, { blockedMerchantCategoryCodes:['5411'] });
  assert.deepEqual(updated.controls.blockedMerchantCategoryCodes, ['5411']);
  await assert.rejects(() => cards.updateControls('owner-1', card.id, { dailyLimitMinor:-5 }), /LIMIT_INVALID/);
});

test('insufficient funds, unknown or closed card are declined; unverified network requests are refused', async () => {
  const { cards } = await fixture();
  const card = await activeCard(cards);
  assert.equal((await cards.authorize(auth({ amountMinor:20000 }))).declineReason, 'INSUFFICIENT_AVAILABLE_FUNDS');
  assert.equal((await cards.authorize(auth({ cardToken:'card-token-unknown' }))).declineReason, 'CARD_NOT_ACTIVE');
  await assert.rejects(() => cards.authorize(auth({ networkSignatureValid:false })), /REQUEST_NOT_VERIFIED/);
  await cards.close('owner-1', card.id);
  assert.equal((await cards.authorize(auth())).declineReason, 'CARD_NOT_ACTIVE');
});

test('card network not provisioned means no authorizations at all', async () => {
  const { cards } = await fixture({ network:false });
  await activeCard(cards);
  await assert.rejects(() => cards.authorize(auth()), /CARD_NETWORK_NOT_PROVISIONED/);
});
