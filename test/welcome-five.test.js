'use strict';
/* Fail-closed external account tests. No real rail, provider, or money movement. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_OWNER_PIN_HASH =
  'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$' +
  '3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-five-')), 'data.json');
for (const n of ['GMM_WELCOME_RAIL_ADAPTER', 'GMM_OUTSIDE_DISPATCH_URL',
  'GMM_OUTSIDE_DISPATCH_SIGNING_KEY', 'GMM_WELCOME_ACH_FILE_URL',
  'GMM_WELCOME_ACH_SIGNING_KEY', 'GMM_WELCOME_NACHA_COMPANY_ID',
  'UNIT_ENVIRONMENT', 'UNIT_API_TOKEN', 'UNIT_CUSTOMER_ID',
  'UNIT_DEPOSIT_ACCOUNT_ID', 'UNIT_WEBHOOK_SECRET',
  'GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST'])
  delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base;
let auth = { Authorization: 'Bearer test-identity-value',
  'Content-Type': 'application/json' };
const realFetch = global.fetch;
let unitHits = [];
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes('api.s.unit.sh') || u.includes('api.unit.co'))
    unitHits.push({ url: u, method: opts.method || 'GET' });
  return realFetch(url, opts);
};

async function post(pathname, body, headers = auth) {
  const r = await realFetch(base + pathname, { method: 'POST', headers,
    body: JSON.stringify(body) });
  return [r.status, await r.json()];
}
function welcomeAcct() {
  return srv._collections().accounts.find((a) =>
    a.id === 'welcome-any-and-everything-banking-account');
}
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const unlock = await realFetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(unlock.status, 200);
  const body = await unlock.json();
  auth = { Authorization: 'Bearer ' + body.session_token,
    'Content-Type': 'application/json' };
  const [status] = await post(
    '/v1/superwoman/welcome-routing-account/bind-real-numbers', {
      superwoman_authorized: true, routing_number: '011000015',
      account_number: '123456789012',
      confirm_replace_old_account_last4:
        body.number_issuance.welcome_numbers.account_last4 });
  assert.equal(status, 200);
  welcomeAcct().balance_minor = 1000000;
});
test.after(() => { global.fetch = realFetch; server.closeAllConnections?.(); server.close(); });

test('no configured external executor: send blocked before reserve', async () => {
  const before = welcomeAcct().balance_minor;
  const recordsBefore = srv._records().length;
  const [status, body] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 10000,
    recipient_name: 'Destination', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-no-executor-001' });
  assert.equal(status, 409);
  assert.equal(body.error, 'EXTERNAL_DISPATCH_NOT_CONFIGURED');
  assert.equal(body.settled_claimed, false);
  assert.equal(body.credited_minor_claimed, 0);
  assert.equal(welcomeAcct().balance_minor, before);
  assert.equal(srv._records().length, recordsBefore);
  const door = srv.welcomeDispatchView({});
  assert.equal(door.configured_in_code, false);
  assert.equal(door.direct_ready, false);
  assert.ok(door.direct_missing.includes('external_dispatch_executor_not_configured'));
});

test('Unit environment variables do not activate a provider or send money', async () => {
  Object.assign(process.env, { UNIT_ENVIRONMENT: 'sandbox',
    UNIT_API_TOKEN: 'must-not-be-used', UNIT_CUSTOMER_ID: 'cust-mock',
    UNIT_DEPOSIT_ACCOUNT_ID: 'dep-mock', UNIT_WEBHOOK_SECRET: 'mock-secret' });
  unitHits = [];
  const before = welcomeAcct().balance_minor;
  const recordsBefore = srv._records().length;
  const [status, body] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 5000,
    recipient_name: 'Destination', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-no-unit-001' });
  assert.equal(status, 409);
  assert.equal(body.error, 'EXTERNAL_DISPATCH_NOT_CONFIGURED');
  assert.equal(welcomeAcct().balance_minor, before);
  assert.equal(srv._records().length, recordsBefore);
  assert.equal(unitHits.length, 0);
  assert.ok(!JSON.stringify(body).includes('must-not-be-used'));
  for (const n of ['UNIT_ENVIRONMENT', 'UNIT_API_TOKEN',
    'UNIT_CUSTOMER_ID', 'UNIT_DEPOSIT_ACCOUNT_ID', 'UNIT_WEBHOOK_SECRET'])
    delete process.env[n];
});

test('ACH origination and V27 external capability paths also fail before reserve', async () => {
  const before = welcomeAcct().balance_minor;
  const [achStatus, ach] = await post(
    '/v1/superwoman/welcome-routing-account/ach-originate', {
      superwoman_authorized: true, amount_minor: 7000,
      recipient_name: 'Destination', routing_number: '021000021',
      account_number: '444555666777', idempotency_key: 'five-ach-no-executor' });
  assert.equal(achStatus, 409);
  assert.equal(ach.error, 'EXTERNAL_DISPATCH_NOT_CONFIGURED');
  const [v27Status, v27] = await post(
    '/v1/superwoman/capabilities-v27/initiate', {
      superwoman_authorized: true, capability: 'rtp',
      amount_minor: 7000, recipient_name: 'Destination',
      routing_number: '021000021', account_number: '444555666777',
      idempotency_key: 'five-v27-no-executor' });
  assert.equal(v27Status, 409);
  assert.equal(v27.error, 'EXTERNAL_DISPATCH_NOT_CONFIGURED');
  assert.equal(welcomeAcct().balance_minor, before);
});
