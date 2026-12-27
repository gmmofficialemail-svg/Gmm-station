'use strict';
const test = require('node:test');
const assert = require('node:assert');

const { cardIssuingConfig, issueVirtualCard, setCardStatus,
  setCardLimits, googlePayProvision, authorizeCard, visaCardGate } =
  require('../card-issuing.js');

function luhnOk(pan) {
  let sum = 0;
  for (let i = 0; i < pan.length; i++) {
    let d = Number(pan[pan.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

test('stand-in BIN is sample, never claimed assigned', () => {
  const cfg = cardIssuingConfig({});
  assert.strictEqual(cfg.bin, '00000000');
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.mode, 'stand_in_until_production');
  assert.strictEqual(cfg.spendable_on_network, false);
  assert.strictEqual(cfg.production_swap.rebuild_required, false);
  assert.ok(cfg.production_swap.set_environment
    .includes('GMM_CARD_BIN'));
  assert.strictEqual(cfg.secrets_in_code, false);
});

test('production swap is config only', () => {
  const cfg = cardIssuingConfig({
    GMM_CARD_BIN: '41234567',
    GMM_BIN_ASSIGNMENT_REF: 'visa-assignment-ref',
    GMM_VISA_BID: 'bid',
    GMM_VISA_MLE_KEY_ID: 'k', GMM_VISA_MLE_PRIVATE_KEY_PEM: 'p',
    GMM_VISA_TWO_WAY_SSL_CERT_PEM: 'c',
    GMM_VISA_TWO_WAY_SSL_KEY_PEM: 'k2',
    GMM_GOOGLE_PAY_ISSUER_ID: 'issuer',
  });
  assert.strictEqual(cfg.bin_assigned, true);
  assert.strictEqual(cfg.mode, 'production_configured');
  assert.strictEqual(cfg.spendable_on_network, true);
  assert.strictEqual(cfg.google_pay.issuer_id_configured, true);
});

test('issue virtual card: PAN once, never persisted', () => {
  const store = [];
  const r = issueVirtualCard({ store, env: {},
    body: { cardholder_name: 'Valerica Treadway' } });
  assert.strictEqual(r.http, 201);
  assert.ok(luhnOk(r.payload.pan_once));
  assert.ok(r.payload.pan_once.startsWith('00000000'));
  assert.strictEqual(r.payload.bin_assigned, false);
  assert.strictEqual(r.payload.spendable_on_network, false);
  assert.strictEqual(store.length, 1);
  const persisted = JSON.stringify(store);
  assert.ok(!persisted.includes(r.payload.pan_once));
  assert.ok(!persisted.includes('"' + r.payload.cvv_once + '"'));
  assert.strictEqual(r.payload.card.status, 'active');
  assert.strictEqual(r.payload.card.google_pay.token_reference, null);
});

test('freeze, limits, google pay slot', () => {
  const store = [];
  const issued = issueVirtualCard({ store, env: {},
    body: { cardholder_name: 'Valerica Treadway' } });
  const id = issued.payload.card.id;
  let r = setCardLimits({ store, id, env: {},
    body: { per_transaction_limit_minor: 5000 } });
  assert.strictEqual(r.payload.card.limits.per_transaction_minor, 5000);
  r = googlePayProvision({ store, id, env: {} });
  assert.strictEqual(r.payload.google_pay.status,
    'slot_ready_issuer_id_pending');
  assert.strictEqual(r.payload.google_pay.provisioned, false);
  assert.strictEqual(r.payload.google_pay.token_reference, null);
  r = setCardStatus({ store, id, status: 'frozen', env: {} });
  assert.strictEqual(r.payload.card.status, 'frozen');
});

test('Superwoman authorization debits once, declines plain', () => {
  const cards = []; const authorizations = [];
  const issued = issueVirtualCard({ store: cards, env: {},
    body: { cardholder_name: 'Valerica Treadway',
      per_transaction_limit_minor: 200000,
      daily_limit_minor: 160000 } });
  const id = issued.payload.card.id;
  const checking = { id: 'checking', balance_minor: 200000 };
  const clearing = { id: 'visa-clearing', balance_minor: 0 };
  const args = { cards, authorizations, checking, clearing, env: {} };
  let r = authorizeCard({ ...args,
    body: { card_id: id, amount_minor: 150000, reference: 'rent-1' } });
  assert.strictEqual(r.payload.approved, true);
  assert.strictEqual(r.payload.response_code, '00');
  assert.strictEqual(checking.balance_minor, 50000);
  assert.strictEqual(clearing.balance_minor, 150000);
  r = authorizeCard({ ...args,
    body: { card_id: id, amount_minor: 150000, reference: 'rent-1' } });
  assert.strictEqual(r.payload.duplicate, true);
  assert.strictEqual(checking.balance_minor, 50000);
  // Daily limit: 150000 already approved today is over 120000 cap
  // for any further amount.
  r = authorizeCard({ ...args,
    body: { card_id: id, amount_minor: 20000, reference: 'rent-2' } });
  assert.strictEqual(r.payload.approved, false);
  assert.strictEqual(r.payload.decline_reason, 'daily_limit');
  setCardStatus({ store: cards, id, status: 'frozen', env: {} });
  r = authorizeCard({ ...args,
    body: { card_id: id, amount_minor: 1000, reference: 'rent-3' } });
  assert.strictEqual(r.payload.decline_reason, 'card_frozen');
  assert.strictEqual(checking.balance_minor, 50000);
});

test('insufficient funds decline 51, no debit', () => {
  const cards = []; const authorizations = [];
  const issued = issueVirtualCard({ store: cards, env: {},
    body: { cardholder_name: 'Valerica Treadway' } });
  const checking = { id: 'checking', balance_minor: 100 };
  const clearing = { id: 'visa-clearing', balance_minor: 0 };
  const r = authorizeCard({ cards, authorizations, checking,
    clearing, env: {}, body: { card_id: issued.payload.card.id,
      amount_minor: 5000, reference: 'low-1' } });
  assert.strictEqual(r.payload.response_code, '51');
  assert.strictEqual(checking.balance_minor, 100);
});

test('visa callback gate: frozen issued card declines', () => {
  const cards = [];
  const issued = issueVirtualCard({ store: cards, env: {},
    body: { cardholder_name: 'Valerica Treadway' } });
  const binding = { card_last4: issued.payload.card.card_last4,
    card_fingerprint: cards[0].card_fingerprint };
  assert.strictEqual(visaCardGate(cards, binding, 1000), null);
  setCardStatus({ store: cards, id: issued.payload.card.id,
    status: 'frozen', env: {} });
  assert.strictEqual(visaCardGate(cards, binding, 1000)
    .decline_reason, 'card_frozen');
  assert.strictEqual(visaCardGate(cards,
    { card_last4: '9999', card_fingerprint: 'x' }, 1000), null);
});
