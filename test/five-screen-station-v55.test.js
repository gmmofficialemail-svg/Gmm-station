'use strict';
/* v55: her exact 5-screen app inside the station, wired to her
 * money, PIN pad sheet on launch. Local only, no money sent. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v55-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';

const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('dashboard and /superwoman/app are her exact 5 screens', async () => {
  const root = await (await fetch(base + '/')).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  for (const p of ['/superwoman/dashboard', '/superwoman/app']) {
    const html = await (await fetch(base + p)).text();
    for (const needle of ['Banking', 'Cash Card', 'Cash balance',
      'Add cash', 'Cash out', 'Deposits &amp; transfers', 'Limits',
      'Linked banks', 'Obsidian Glow', 'Lock card', 'Show details',
      'Set limit', 'Meet the Cash Card', 'Cycle Card Style',
      'Add a note (optional)', 'Outgoing money path', 'GMM', 'Superwoman', 'Welcome / Sterling Bank', 'Receiving destination', 'Request', 'Pay', 'Investing',
      'Collecting', 'Resting', 'Activity', 'RST', 'chromeshine'])
      assert.ok(html.includes(needle), p + ' missing ' + needle);
    // Nothing extra, no demo people, no sign-in, no builder words.
    for (const banned of ['@alex', '@maya', '@sam', 'Hi, Superwoman',
      'Show balance', 'All services', 'Sign-in', 'Passive income',
      'Saved people will be here', 'Not ready yet'])
      assert.ok(!html.includes(banned), p + ' shows ' + banned);
    // No balance server-rendered before PIN.
    assert.ok(html.includes('Load to show'));
    assert.ok(!html.includes('6,724,840'));
    // Script parses so PIN pad and buttons actually bind.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map((m) => m[1]);
    assert.ok(scripts.length);
    for (const s of scripts) assert.doesNotThrow(() => new Function(s));
  }
});

test('PIN pad sheet wired: pin-unlock, money, rail, people', async () => {
  const html = await (await fetch(base + '/superwoman/dashboard')).text();
  for (const needle of ['>PIN<', 'Enter PIN', 'pin-unlock',
    'data-pin', '/v1/superwoman/dashboard-v35',
    '/v1/superwoman/blueprint/contacts',
    '/v1/superwoman/blueprint/requests',
    '/v1/superwoman/welcome-send-out',
    'Receiving station', 'Venmo receiving station — Venmo balance', 'venmo_direct_deposit', 'use the Direct Deposit routing and account details provided inside Venmo', 'Routing number', 'Account number', 'Save this person',
    'Send now', 'Outgoing route: GMM → Superwoman → Welcome / Sterling Bank → receiving destination.', 'superwoman_authorized:true',
    'not landed outside until the destination credits it'])
    assert.ok(html.includes(needle), 'missing ' + needle);

  const un = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(un.status, 200);
  const uj = await un.json();
  assert.equal(uj.build, 'gmm-carrier-auto-establish-v63');
  assert.ok(uj.session_token);

  const d = await (await fetch(base + '/v1/superwoman/dashboard-v35', {
    headers: { Authorization: 'Bearer ' + uj.session_token } })).json();
  assert.equal(d.balances.welcome.balance_minor, 672484011);
  assert.equal(d.balances.gmm_checking.balance_minor, 50000);
  assert.ok(d.balances.welcome.numbers.account_last4);
  assert.equal(d.wallet.cards.slots.length, 4);
  assert.equal(d.investing.arms.length, 14);
  assert.equal(d.investing.names.length, 14);
  assert.ok(d.investing.collecting_now >= 5);
  assert.ok(Array.isArray(d.activity.recent));

  const c = await (await fetch(base +
    '/v1/superwoman/blueprint/contacts', {
    headers: { Authorization: 'Bearer ' + uj.session_token } })).json();
  assert.deepEqual(c.records, []);
});
