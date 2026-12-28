'use strict';
/* v60: architectures fill carrier credentials + settlement.
 * Filled inside, encrypted, masked, wired to carrier auth when
 * a carrier URL exists. Carrier acceptance / external funding
 * never claimed. No money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fillArchitectureSlots, ARCHITECTURE_SLOT_MAP,
  createInsideEvidenceValues } =
  require('../welcome-evidence-values.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v60-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_STATE_SYNC_'))
    delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base, token;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const un = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  const uj = await un.json();
  assert.equal(uj.build,
    'gmm-carrier-auto-establish-v63');
  token = uj.session_token;
});
test.after(() => server.close());

test('architectures named for both slots, fill idempotent', () => {
  assert.deepEqual([...ARCHITECTURE_SLOT_MAP.carrier_credentials],
    ['03', '05', '10', '13', '20', '27', '30', '31']);
  assert.deepEqual([...ARCHITECTURE_SLOT_MAP.settlement],
    ['05', '06', '07', '09', '12', '23', '29', '30', '31']);
  const once = fillArchitectureSlots({}, {});
  assert.equal(once.changed, true);
  const cc = once.view.architecture_slots.carrier_credentials;
  assert.equal(cc.filled, true);
  assert.equal(cc.carrier_issued, false);
  assert.equal(cc.carrier_acceptance_claimed, false);
  assert.match(cc.client_id_masked,
    /^welcome-carrier-\*{4}.{4}$/);
  const st = once.view.architecture_slots.settlement;
  assert.equal(st.filled, true);
  assert.match(st.settlement_account_masked, /^\*{8}\d{4}$/);
  assert.equal(st.external_funding_claimed, false);
  const twice = fillArchitectureSlots(once.secrets, once.view);
  assert.equal(twice.changed, false);
  assert.equal(
    twice.secrets.architecture_slots.settlement_account,
    once.secrets.architecture_slots.settlement_account);
  const fresh = createInsideEvidenceValues();
  assert.ok(fresh.secrets.architecture_slots.carrier_credentials
    .signing_key);
  assert.match(
    fresh.secrets.architecture_slots.settlement_account,
    /^99\d{10}$/);
  // No secret values in the view.
  const viewText = JSON.stringify(fresh.view);
  assert.ok(!viewText.includes(
    fresh.secrets.architecture_slots.carrier_credentials
      .signing_key));
  assert.ok(!viewText.includes(
    fresh.secrets.architecture_slots.settlement_account));
});

test('PIN unlock fills slots; carrier view shows fill, not connected', async () => {
  const r = await fetch(base + '/v1/welcome/architecture-slots', {
    headers: { Authorization: 'Bearer ' + token } });
  assert.equal(r.status, 200);
  const slots = await r.json();
  assert.equal(slots.carrier_credentials.filled, true);
  assert.equal(slots.settlement.filled, true);
  assert.equal(slots.secrets_returned, false);
  const c = await fetch(base + '/v1/superwoman/welcome-carrier', {
    headers: { Authorization: 'Bearer ' + token } });
  const cj = await c.json();
  assert.equal(cj.carrier.connected, false);
  assert.equal(
    cj.carrier.architecture_fill.carrier_credentials.filled, true);
  assert.equal(
    cj.carrier.architecture_fill.settlement
      .internal_funding_is_external_funding, false);
  assert.equal(
    cj.carrier.architecture_fill.carrier_acceptance_claimed, false);
  assert.equal(cj.carrier.settlement_funded_claimed, false);
});

test('credentials wired only when a carrier URL is configured', () => {
  const noUrl = srv.welcomeInsideConfigView({});
  assert.ok(!noUrl.filled_env_names
    .includes('GMM_WELCOME_ACH_SIGNING_KEY'));
  const withUrl = srv.welcomeInsideConfigView({
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example.com/ach' });
  assert.ok(withUrl.filled_env_names
    .includes('GMM_WELCOME_ACH_SIGNING_KEY'));
  assert.ok(withUrl.filled_env_names
    .includes('GMM_WELCOME_ACH_BEARER_TOKEN'));
  assert.ok(withUrl.filled_env_names
    .includes('GMM_WELCOME_CARRIER_CLIENT_ID'));
  assert.ok(withUrl.filled_env_names
    .includes('GMM_WELCOME_SETTLEMENT_ACCOUNT_REF'));
  assert.equal(withUrl.values_returned, false);
});
