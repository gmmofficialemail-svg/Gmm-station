'use strict';
/* PIN, not sign-in: mocked/local only, no money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-pin-')), 'data.json');
const salt = crypto.randomBytes(16);
process.env.GMM_OWNER_PIN_HASH = 'scrypt$' + salt.toString('base64') +
  '$' + crypto.scryptSync('2468', salt, 32).toString('base64');
delete process.env.GMM_OWNER_PIN;

const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

async function unlock(pin) {
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin }) });
  return [r.status, await r.json()];
}

test('pages ask PIN, never Sign-in', async () => {
  for (const p of ['/superwoman/dashboard', '/superwoman/send',
    '/superwoman/cards', '/superwoman/request',
    '/superwoman/activity', '/superwoman/wallet',
    '/superwoman/blueprint', '/superwoman/routing-account']) {
    const html = await (await fetch(base + p)).text();
    assert.ok(!html.includes('Sign-in'), p + ' still says Sign-in');
    assert.ok(html.includes('>PIN<') || html.includes('<b>PIN</b>'),
      p + ' missing PIN label');
    assert.ok(html.includes('pin-unlock'), p + ' missing PIN unlock');
  }
});

test('correct PIN unlocks a session that authorizes reads', async () => {
  const [status, body] = await unlock('2468');
  assert.equal(status, 200);
  assert.equal(body.unlocked, true);
  assert.ok(body.session_token);
  const r = await fetch(base + '/v1/superwoman/dashboard-v35', {
    headers: { Authorization: 'Bearer ' + body.session_token } });
  assert.equal(r.status, 200);
});

test('wrong PIN and forged session are refused', async () => {
  const [status, body] = await unlock('9999');
  assert.equal(status, 401);
  assert.equal(body.error, 'PIN_NOT_ACCEPTED');
  const r = await fetch(base + '/v1/superwoman/dashboard-v35', {
    headers: { Authorization: 'Bearer pin1.9999999999.x.forged' } });
  assert.equal(r.status, 401);
});

test('workload identity still works for phone/machine', async () => {
  const r = await fetch(base + '/v1/superwoman/dashboard-v35', {
    headers: { Authorization: 'Bearer test-identity-value' } });
  assert.equal(r.status, 200);
});

test('PIN unlock issues GMM + Welcome numbers inside app, masked', async () => {
  const [status, body] = await unlock('2468');
  assert.equal(status, 200);
  assert.equal(body.build, 'gmm-architecture-carrier-settlement-v60');
  const ni = body.number_issuance;
  assert.ok(ni && ni.issued_inside_app_on_unlock);
  assert.equal(ni.gmm_numbers.numbers_entered, true);
  assert.equal(ni.welcome_numbers.numbers_entered, true);
  assert.ok(ni.gmm_numbers.account_last4);
  assert.ok(ni.welcome_numbers.account_last4);
  assert.equal(ni.outside_acceptance_claimed, false);
  assert.ok(!/\d{9,}/.test(JSON.stringify(ni)),
    'full numbers must never appear, masked last4 only');
  // Idempotent: second unlock returns same last4, never replaces.
  const [, again] = await unlock('2468');
  assert.equal(again.number_issuance.gmm_numbers.account_last4,
    ni.gmm_numbers.account_last4);
  assert.equal(again.number_issuance.welcome_numbers.account_last4,
    ni.welcome_numbers.account_last4);
  assert.equal(again.number_issuance.gmm_already_issued_or_bound, true);
});

test('every page script parses so PIN buttons actually bind (v53)', async () => {
  for (const p of ['/superwoman/dashboard', '/superwoman/send',
    '/superwoman/cards', '/superwoman/request',
    '/superwoman/activity', '/superwoman/wallet',
    '/superwoman/blueprint', '/superwoman/routing-account']) {
    const html = await (await fetch(base + p)).text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1]);
    assert.ok(scripts.length, p + ' has no script');
    for (const s of scripts) {
      assert.doesNotThrow(() => new Function(s),
        p + ' script must parse or its PIN button does nothing');
    }
  }
});
