'use strict';
const test = require('node:test');
const assert = require('node:assert');

const { cardIssuingConfig, issueVirtualCard, setCardStatus,
  setCardLimits, googlePayProvision, authorizeCard, visaCardGate } =
  require('../card-issuing.js');

test('stand-in BIN is never assigned or spendable', () => {
  const cfg = cardIssuingConfig({});
  assert.strictEqual(cfg.bin, '00000000');
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.spendable_on_network, false);
  assert.strictEqual(cfg.issuer_adapter_connected, false);
  assert.ok(cfg.production_readiness.missing.includes('visa_application_decision'));
  assert.strictEqual(cfg.visa_application_status, 'waiting_decision');
  assert.strictEqual(cfg.card_program.slot_count, 4);
  assert.strictEqual(cfg.card_program.per_card_per_transaction_limit_minor, 15000000);
  assert.strictEqual(cfg.card_program.sponsor_credit_limit_status, 'NOT_ACTIVE');
  assert.strictEqual(cfg.card_program.per_card_balance_minor, null);
});

test('BIN and credential-shaped env values do not establish live issuer connectivity', () => {
  const cfg = cardIssuingConfig({
    GMM_CARD_BIN: '41234567',
    GMM_BIN_ASSIGNMENT_REF: 'unverified-reference',
    GMM_VISA_BID: 'configured',
    GMM_VISA_MLE_KEY_ID: 'configured',
    GMM_VISA_MLE_PRIVATE_KEY_PEM: 'configured',
    GMM_VISA_TWO_WAY_SSL_CERT_PEM: 'configured',
    GMM_VISA_TWO_WAY_SSL_KEY_PEM: 'configured',
    GMM_GOOGLE_PAY_ISSUER_ID: 'configured',
  });
  assert.strictEqual(cfg.spendable_on_network, false);
  assert.strictEqual(cfg.issuer_adapter_connected, false);
  assert.strictEqual(cfg.production_readiness.ready, false);
  assert.strictEqual(cfg.production_readiness.spendable_on_network, false);
  assert.strictEqual(cfg.mode, 'stand_in_until_production');
});

test('local virtual card creation is blocked and creates no PAN, CVV, or record', () => {
  const store = [];
  const r = issueVirtualCard({ store, env: {},
    body: { cardholder_name: 'GMM Cardholder' } });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(r.payload.error, 'REAL_CARD_ISSUER_NOT_CONNECTED');
  assert.strictEqual(r.payload.card_created, false);
  assert.strictEqual(r.payload.pan_returned, false);
  assert.strictEqual(r.payload.cvv_returned, false);
  assert.strictEqual(r.payload.card_usable, false);
  assert.strictEqual(store.length, 0);
});

test('local status cannot activate or unfreeze a card; freeze remains allowed', () => {
  const store = [{ id: 'card-1', status: 'pending', card_last4: '1234',
    limits: {}, google_pay: {}, updated_at: null }];
  let r = setCardStatus({ store, id: 'card-1', status: 'active', env: {} });
  assert.strictEqual(r.http, 409);
  assert.strictEqual(store[0].status, 'pending');
  r = setCardStatus({ store, id: 'card-1', status: 'frozen', env: {} });
  assert.strictEqual(r.http, 200);
  assert.strictEqual(store[0].status, 'frozen');
});

test('Google Pay tokenization remains blocked without issuer network service', () => {
  const store = [{ id: 'card-1', status: 'pending', card_last4: '1234',
    limits: {}, google_pay: {}, updated_at: null }];
  const r = googlePayProvision({ store, id: 'card-1', env: {} });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(r.payload.error, 'ISSUER_NETWORK_TOKENIZATION_NOT_CONNECTED');
  assert.strictEqual(r.payload.google_pay.provisioned, false);
  assert.strictEqual(r.payload.google_pay.token_reference, null);
});

test('local card authorization never approves or debits internal balances', () => {
  const checking = { id: 'checking', balance_minor: 200000 };
  const clearing = { id: 'clearing', balance_minor: 0 };
  const authorizations = [];
  const r = authorizeCard({ cards: [], authorizations, checking, clearing,
    body: { reference: 'rent-1', amount_minor: 10000 } });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(r.payload.approved, false);
  assert.strictEqual(r.payload.hold_placed, false);
  assert.strictEqual(r.payload.debited_minor, 0);
  assert.strictEqual(checking.balance_minor, 200000);
  assert.strictEqual(clearing.balance_minor, 0);
  assert.strictEqual(authorizations.length, 0);
});

test('local card limit controls remain bounded and do not activate a card', () => {
  const store = [{ id: 'card-1', status: 'frozen', card_last4: '1234',
    limits: { per_transaction_minor: 10000, daily_minor: 20000 },
    google_pay: {}, updated_at: null }];
  const r = setCardLimits({ store, id: 'card-1', env: {},
    body: { per_transaction_limit_minor: 5000 } });
  assert.strictEqual(r.http, 200);
  assert.strictEqual(r.payload.card.limits.per_transaction_minor, 5000);
  assert.strictEqual(store[0].status, 'frozen');
});

test('Visa callback gate still declines a known frozen card', () => {
  const card = { id: 'card-1', status: 'frozen', card_last4: '1234',
    card_fingerprint: 'fingerprint-1',
    limits: { per_transaction_minor: 10000 } };
  const binding = { card_last4: '1234', card_fingerprint: 'fingerprint-1' };
  assert.strictEqual(visaCardGate([card], binding, 1000).decline_reason,
    'card_frozen');
});

test('unknown, ambiguous and stored-active cards are declined', () => {
  assert.strictEqual(visaCardGate([], { card_last4: '9999' }, 100)
    .decline_reason, 'unknown_card');
  assert.strictEqual(visaCardGate([], null, 100).response_code, '14');
  const dup = [{ card_last4: '1234', status: 'active' },
    { card_last4: '1234', status: 'active' }];
  assert.strictEqual(visaCardGate(dup, { card_last4: '1234' }, 100)
    .decline_reason, 'unknown_card');
  const stored = [{ card_last4: '1234', status: 'active',
    bin_assigned: true, limits: { per_transaction_minor: 99999999 } }];
  assert.strictEqual(visaCardGate(stored, { card_last4: '1234' }, 100)
    .decline_reason, 'visa_application_waiting');
  assert.strictEqual(visaCardGate(stored, { card_last4: '1234' },
    15000001).decline_reason, 'per_transaction_limit');
});
