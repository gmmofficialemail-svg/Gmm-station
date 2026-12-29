'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
// Owner PIN unlock (hash only): high-risk issuance requires her
// PIN session; a workload bearer + body flag never approves.
process.env.GMM_OWNER_PIN_HASH =
  'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$' +
  '3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-issue-')), 'data.json');

const { abaRoutingValid, luhnValid, routingNumberFor, issueNumbers,
  issuanceView } = require('../welcome-number-issuance.js');
const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());
const auth = { 'Authorization': 'Bearer ' + process.env.GMM_WORKLOAD_IDENTITY,
  'Content-Type': 'application/json' };
let ownerAuth = null;
async function unlockOwner() {
  if (ownerAuth) return ownerAuth;
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.session_token);
  ownerAuth = { Authorization: 'Bearer ' + j.session_token,
    'Content-Type': 'application/json' };
  return ownerAuth;
}

test('issued routing is checksum-valid, unassigned 99 prefix', () => {
  for (const which of ['gmm', 'welcome']) {
    const routing = routingNumberFor(which);
    assert.match(routing, /^99\d{7}$/);
    assert.equal(abaRoutingValid(routing), true);
  }
  assert.notEqual(routingNumberFor('gmm'), routingNumberFor('welcome'));
});

test('issued account is 12 digits with Luhn check digit', () => {
  const issued = issueNumbers('welcome');
  assert.match(issued.account_number, /^\d{12}$/);
  assert.equal(luhnValid(issued.account_number), true);
  assert.equal(issued.outside_network_registered, false);
  assert.equal(issued.outside_acceptance_claimed, false);
  assert.equal(issuanceView('welcome', null).status, 'not_issued_yet');
});

test('issue both inside app clears numbers gates, masked only', async () => {
  // Workload identity + body flag alone is builder self-approval:
  // refused. Her PIN unlock is the approval, and it issues both
  // numbers inside the app automatically.
  let res = await fetch(base + '/v1/superwoman/number-issuance/issue', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ superwoman_authorized: true,
      institution: 'both' }) });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'STEEL_ENFORCER_BLOCKED');
  const owner = await unlockOwner();
  res = await fetch(base + '/v1/superwoman/number-issuance/issue', {
    method: 'POST', headers: owner,
    body: JSON.stringify({ superwoman_authorized: true,
      institution: 'both' }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.gmm_numbers.numbers_entered, true);
  assert.equal(j.welcome_numbers.numbers_entered, true);
  assert.equal(j.gmm_numbers.issued_inside_app, true);
  assert.equal(j.welcome_numbers.issued_inside_app, true);
  assert.equal(j.outside_network_registered, false);
  assert.equal(j.outside_acceptance_claimed, false);
  // Masked only: no 9+ digit runs anywhere in the response.
  assert.ok(!/\d{9,}/.test(JSON.stringify(j)));
  assert.match(j.welcome_numbers.account_last4, /^\d{4}$/);

  // Idempotent: second issue returns same last4, no silent replace.
  res = await fetch(base + '/v1/superwoman/number-issuance/issue', {
    method: 'POST', headers: owner,
    body: JSON.stringify({ superwoman_authorized: true,
      institution: 'both' }) });
  const j2 = await res.json();
  assert.equal(j2.welcome_numbers.account_last4,
    j.welcome_numbers.account_last4);
  assert.equal(j2.gmm_numbers.account_last4,
    j.gmm_numbers.account_last4);

  // Preflight: numbers gates gone, outside gates remain truthful.
  res = await fetch(base + '/', { headers: auth });
  const root = await res.json();
  assert.ok(!root.readiness.blocker_gates.includes('gmm_numbers_not_entered'));
  assert.ok(!root.readiness.blocker_gates.includes('welcome_numbers_not_entered'));
  assert.equal(root.readiness.ready_to_send_outside, false);
});

test('issuance requires auth and Superwoman authorization', async () => {
  let res = await fetch(base + '/v1/superwoman/number-issuance/issue', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ superwoman_authorized: true,
      institution: 'both' }) });
  assert.equal(res.status, 401);
  const owner = await unlockOwner();
  res = await fetch(base + '/v1/superwoman/number-issuance/issue', {
    method: 'POST', headers: owner,
    body: JSON.stringify({ institution: 'both' }) });
  assert.equal(res.status, 422);
});
