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

test('config slots present, no secrets in code', () => {
  const cfg = visaConfig({});
  assert.strictEqual(cfg.secrets_in_code, false);
  assert.strictEqual(cfg.mle.key_id_configured, false);
  assert.strictEqual(cfg.endpoints.length, 7);
});

test('authorization approves bound amount/card and debits once', async () => {
  const body = { transaction_id: 'visa-auth-1', amount_minor: 2500,
    card_last4: '2031', currency: 'USD' };
  const first = await post('authorizations', body);
  assert.strictEqual(first.status, 200);
  assert.strictEqual(first.json.approved, true);
  assert.strictEqual(first.json.response_code, '00');
  assert.strictEqual(first.json.debited_minor, 2500);
  assert.ok(first.json.authorization_code);
  const replay = await post('authorizations', body);
  assert.strictEqual(replay.json.duplicate, true);
  assert.strictEqual(replay.json.balance_after_minor,
    first.json.balance_after_minor);
});

test('completion of same reference does not debit twice', async () => {
  const auth = await post('purchases', {
    transaction_id: 'visa-buy-1', amount: '10.00',
    card_number: '4111110000052031' });
  assert.strictEqual(auth.json.approved, true);
  assert.strictEqual(auth.json.card_last4, '2031');
  const done = await post('completions', {
    transaction_id: 'visa-buy-1', amount_minor: 1000,
    card_last4: '2031' });
  assert.strictEqual(done.json.approved, true);
  assert.strictEqual(done.json.already_debited, true);
  assert.strictEqual(done.json.debited_minor, 0);
  assert.strictEqual(done.json.balance_after_minor,
    auth.json.balance_after_minor);
});

test('declines only insufficient funds, code 51, no debit', async () => {
  const r = await post('atm', {
    transaction_id: 'visa-atm-big', amount_minor: 999999999999,
    card_last4: '2031' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.approved, false);
  assert.strictEqual(r.json.response_code, '51');
  assert.strictEqual(r.json.decline_reason, 'insufficient_funds');
  assert.strictEqual(r.json.debited_minor, 0);
});

test('return credits, inquiry reports balance without debit', async () => {
  const before = await post('inquiries', {
    transaction_id: 'visa-inq-1', card_last4: '2031' });
  assert.strictEqual(before.json.approved, true);
  assert.strictEqual(before.json.debited_minor, 0);
  const ret = await post('returns', {
    transaction_id: 'visa-ret-1', amount_minor: 500,
    card_last4: '2031' });
  assert.strictEqual(ret.json.approved, true);
  assert.strictEqual(ret.json.credited_minor, 500);
  assert.strictEqual(ret.json.balance_after_minor,
    before.json.balance_minor + 500);
  const adj = await post('adjustments', {
    transaction_id: 'visa-adj-1', amount_minor: 500,
    direction: 'debit', card_last4: '2031' });
  assert.strictEqual(adj.json.balance_after_minor,
    before.json.balance_minor);
});

test('unbound amount/card/reference fail plain, nothing debited', async () => {
  for (const [body, error] of [
    [{ amount_minor: 100, card_last4: '2031' },
      'TRANSACTION_REFERENCE_REQUIRED'],
    [{ transaction_id: 'visa-x-1', amount_minor: 100 },
      'CARD_NOT_BOUND'],
    [{ transaction_id: 'visa-x-2', card_last4: '2031' },
      'AMOUNT_NOT_BOUND'],
  ]) {
    const r = await post('authorizations', body);
    assert.strictEqual(r.status, 422);
    assert.strictEqual(r.json.error, error);
  }
});

test('encrypted payload without MLE key fails plain', () => {
  const r = handleVisaCallback('authorizations',
    { encryptedData: 'x' }, {}, {
      checking: () => ({ id: 'checking', balance_minor: 100 }),
      clearing: () => ({ id: 'visa-clearing', balance_minor: 0 }),
      store: [], save: () => {}, env: {},
    });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(r.payload.error, 'MLE_NOT_CONFIGURED');
});

test('readiness requires station auth, shows config slots', async () => {
  const denied = await fetch(base + '/visa/readiness');
  assert.strictEqual(denied.status, 401);
  const ok = await fetch(base + '/visa/readiness', {
    headers: { Authorization: 'Bearer ' + process.env.GMM_WORKLOAD_IDENTITY } });
  assert.strictEqual(ok.status, 200);
  const json = await ok.json();
  assert.strictEqual(json.visa.product, 'VisaNet Connect - Issuing');
  assert.strictEqual(json.visa.secrets_in_code, false);
});
