'use strict';
/* Her idea whole (v47): normal app skin, everything inside.
   Local/mocked only, no outside money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v47-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';

const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('front is a normal app: no builder/blocker info showing', async () => {
  for (const p of ['/superwoman/dashboard', '/superwoman/send',
    '/superwoman/cards', '/superwoman/request',
    '/superwoman/activity', '/superwoman/wallet',
    '/superwoman/blueprint', '/superwoman/routing-account',
    '/superwoman/account']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    const html = await r.text();
    assert.ok(!html.includes('Not ready yet'), p + ' shows Not ready');
    assert.ok(!html.includes('Account status</h2>'), p);
    assert.ok(!html.includes('Sign-in'), p);
  }
  const dash = await (await fetch(base + '/superwoman/dashboard')).text();
  assert.ok(dash.includes('Cash balance'));
  assert.ok(dash.includes('Linked banks'));
  const send = await (await fetch(base + '/superwoman/send')).text();
  assert.ok(send.includes('Send now'));
  assert.ok(send.includes('Saved people'));
});

test('PIN unlock: numbers inside + Welcome holds her money', async () => {
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(body.number_issuance.gmm_numbers.numbers_entered, true);
  assert.equal(body.number_issuance.welcome_numbers.numbers_entered, true);
  // Exact state from her app: Welcome $6,724,840.11, $500 stays in
  // GMM Checking pending her reverse/push-through choice.
  assert.equal(body.welcome_holds_money.welcome_balance_minor, 672484011);
  assert.equal(body.welcome_holds_money.gmm_checking_balance_minor, 50000);
  // Idempotent: second unlock moves nothing again.
  const r2 = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  const body2 = await r2.json();
  assert.equal(body2.welcome_holds_money.welcome_balance_minor, 672484011);
  assert.equal(body2.welcome_holds_money.already_done, true);
  // Dashboard balances agree with where her money sits.
  const d = await (await fetch(base + '/v1/superwoman/dashboard-v35', {
    headers: { Authorization: 'Bearer ' + body.session_token } })).json();
  assert.equal(d.balances.welcome.balance_minor, 672484011);
  assert.equal(d.balances.gmm_checking.balance_minor, 50000);
});
