'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-visa-')), 'data.json');
delete process.env.GMM_VISA_CALLBACK_SECRET;
delete process.env.GMM_VISA_MLE_PRIVATE_KEY_PEM;

const { visaConfig, handleVisaCallback } = require('../visa-callbacks.js');
const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); server.closeAllConnections?.(); });

async function post(event, body, headers = {}) {
  const res = await fetch(base + '/visa/' + event, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('Visa config exposes only readiness flags and endpoints', () => {
  const cfg = visaConfig({});
  assert.strictEqual(cfg.secrets_in_code, false);
  assert.strictEqual(cfg.mle.key_id_configured, false);
  assert.strictEqual(cfg.endpoints.length, 7);
});

test('unsigned Visa callbacks fail closed and never debit local balances', async () => {
  for (const event of ['authorizations', 'purchases', 'completions',
    'returns', 'atm', 'inquiries', 'adjustments']) {
    const r = await post(event, {
      transaction_id: 'unsigned-' + event,
      amount_minor: 2500,
      card_last4: '2031',
      currency: 'USD'
    });
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.json.error, 'VISA_CALLBACK_SECRET_NOT_CONFIGURED');
    assert.strictEqual(r.json.approved, false);
    assert.strictEqual(r.json.debited_minor, 0);
  }
});

test('authenticated callback still fails closed without live issuer adapter', () => {
  const checking = { id: 'checking', balance_minor: 100000 };
  const clearing = { id: 'visa-clearing', balance_minor: 0 };
  const r = handleVisaCallback('authorizations', {
    transaction_id: 'visa-auth-1', amount_minor: 2500,
    card_last4: '2031', currency: 'USD'
  }, { 'x-visa-callback-secret': 'configured-secret' }, {
    checking: () => checking,
    clearing: () => clearing,
    store: [],
    save: () => {},
    env: { GMM_VISA_CALLBACK_SECRET: 'configured-secret' }
  });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(r.payload.error,
    'LIVE_VISA_ISSUER_AUTHORIZATION_NOT_CONNECTED');
  assert.strictEqual(r.payload.approved, false);
  assert.strictEqual(r.payload.debited_minor, 0);
  assert.strictEqual(checking.balance_minor, 100000);
  assert.strictEqual(clearing.balance_minor, 0);
});

test('encrypted payload without MLE key fails plain', () => {
  const r = handleVisaCallback('authorizations',
    { encryptedData: 'x' }, {}, {
      checking: () => ({ id: 'checking', balance_minor: 100 }),
      clearing: () => ({ id: 'visa-clearing', balance_minor: 0 }),
      store: [], save: () => {}, env: {},
    });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(r.payload.error, 'VISA_CALLBACK_SECRET_NOT_CONFIGURED');
});

test('readiness requires station auth, shows config slots', async () => {
  const denied = await fetch(base + '/visa/readiness');
  assert.strictEqual(denied.status, 401);
  const ok = await fetch(base + '/visa/readiness', {
    headers: { Authorization: 'Bearer ' + process.env.GMM_WORKLOAD_IDENTITY } });
  assert.strictEqual(ok.status, 200);
  const json = await ok.json();
  assert.strictEqual(json.visa.product, 'Welcome/GMM card slots (Visa application waiting)');
  assert.strictEqual(json.visa.visa_application_status, 'waiting_decision');
  assert.strictEqual(json.visa.secrets_in_code, false);
});

test('returns/unknown cards never credit or drive clearing negative', () => {
  const checking = { id: 'checking', balance_minor: 1000 };
  const clearing = { id: 'visa-clearing', balance_minor: 0 };
  const store = [];
  for (const event of ['returns', 'completions', 'inquiries',
    'adjustments', 'authorizations']) {
    const r = handleVisaCallback(event, {
      transaction_id: 'unknown-' + event, amount_minor: 999999,
      card_last4: '9999', currency: 'USD'
    }, { 'x-visa-callback-secret': 's' }, {
      checking: () => checking, clearing: () => clearing,
      store, save: () => {}, env: { GMM_VISA_CALLBACK_SECRET: 's' }
    });
    assert.strictEqual(r.payload.approved, false);
    assert.strictEqual(r.payload.credited_minor, 0);
    assert.strictEqual(r.payload.clearing_touched, false);
  }
  assert.strictEqual(checking.balance_minor, 1000);
  assert.strictEqual(clearing.balance_minor, 0);
  assert.strictEqual(store.length, 0);
});
