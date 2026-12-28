'use strict';
/* v59: Welcome carrier connection. Welcome is outside; the
 * carrier is the outside connection to the receiving bank.
 * Configured is not connected; her own services are never a
 * carrier; handshake moves no money. Local only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v59-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_OUTSIDE_DISPATCH_'))
    delete process.env[n];

const { carrierConnectionView, buildCarrierProbe,
  validateCarrierHandshake, parseUnitCarrierAccount,
  probeSftpCarrier } =
  require('../welcome-carrier-connection.js');
const { server } = require('../server.js');
let base, token;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const un = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  const uj = await un.json();
  assert.equal(uj.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(uj.welcome_carrier.connected, false);
  token = uj.session_token;
});
test.after(() => server.close());
const auth = () => ({ Authorization: 'Bearer ' + token,
  'Content-Type': 'application/json' });

test('own service is never a carrier, configured is not connected', () => {
  const own = carrierConnectionView({
    GMM_WELCOME_RAIL_ADAPTER: 'generic_bank_api',
    GMM_WELCOME_BANK_API_URL:
      'https://gmm-station.onrender.com/v1/welcome/rail/submit',
    GMM_WELCOME_BANK_API_BEARER_TOKEN: 'x' });
  assert.equal(own.connected, false);
  assert.equal(own.selected_is_external_carrier, false);
  assert.equal(own.own_service_is_carrier, false);
  const ext = carrierConnectionView({
    GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_https',
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example.com/ach',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789' });
  assert.equal(ext.selected_is_external_carrier, true);
  assert.equal(ext.connected, false);
  assert.equal(ext.state, 'configured_not_handshaked');
  assert.equal(ext.configured_is_connected, false);
  assert.equal(ext.settlement_funded_claimed, false);
  assert.ok(ext.options.length >= 7);
});

test('probe is no-money, no static credential, handshake must be bound', () => {
  const env = { GMM_WELCOME_RAIL_ADAPTER: 'generic_bank_api',
    GMM_WELCOME_BANK_API_URL: 'https://bank.example.com/api' };
  const probe = buildCarrierProbe(env,
    { probeReference: 'WELCOME-CARRIER-TEST1' });
  const body = JSON.parse(probe.body);
  assert.equal(body.amount_minor, 0);
  assert.equal(body.money_moved, false);
  // No static keys: no HMAC signature, no bearer token on probe.
  assert.equal(probe.headers['X-GMM-Carrier-Signature'], undefined);
  assert.equal(probe.headers.Authorization, undefined);
  assert.equal(validateCarrierHandshake(
    { status: 'connected', carrier_reference: 'c1' },
    { probe_reference: 'WELCOME-CARRIER-TEST1' }).ok, false);
  const ok = validateCarrierHandshake(
    { status: 'connected', carrier_reference: 'c1',
      probe_reference: 'WELCOME-CARRIER-TEST1',
      adapter: 'generic_bank_api',
      settlement_account_last4: '1234',
      settlement_available_minor: 500000,
      capabilities: ['ach_credit'] },
    { probe_reference: 'WELCOME-CARRIER-TEST1',
      adapter: 'generic_bank_api' });
  assert.equal(ok.ok, true);
  assert.equal(ok.settlement_available_minor, 500000);
  assert.throws(() => buildCarrierProbe({
    GMM_WELCOME_RAIL_ADAPTER: 'generic_bank_api',
    GMM_WELCOME_BANK_API_URL:
      'https://superwoman-gmm-api.onrender.com/deliver',
    GMM_WELCOME_BANK_API_BEARER_TOKEN: 'x' }),
    /CARRIER_NOT_CONFIGURED_EXTERNAL/);
});

test('unit and sftp carrier checks bind to issued ids/host', async () => {
  const config = { customer_id: 'cust1',
    deposit_account_id: 'acct1' };
  const ok = parseUnitCarrierAccount(
    { data: { id: 'cust1' } },
    { data: { id: 'acct1',
        attributes: { balance: 12345, status: 'Open' },
        relationships: { customer: { data: { id: 'cust1' } } } } },
    config);
  assert.equal(ok.ok, true);
  assert.equal(ok.settlement_available_minor, 12345);
  assert.equal(parseUnitCarrierAccount(
    { data: { id: 'other' } },
    { data: { id: 'acct1', attributes: {} } }, config).ok, false);
  const sftp = await probeSftpCarrier({
    GMM_WELCOME_ACH_SFTP_HOST: 'sftp.bank.example.com',
    GMM_WELCOME_ACH_SFTP_USERNAME: 'welcome',
    GMM_WELCOME_ACH_SFTP_REMOTE_DIR: '/incoming',
    GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256: 'SHA256:abc123abc123abc123abc123',
    GMM_WELCOME_ACH_SFTP_KNOWN_HOSTS_PATH: '/tmp/kh',
    GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_PATH: '/tmp/key',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789' },
    (cmd, args, opts, cb) => { cb(null); return {}; });
  assert.equal(sftp.ok, true);
  assert.equal(sftp.settlement_available_minor, null);
});

test('carrier endpoints truthful; connect blocks, no money', async () => {
  const root = await (await fetch(base + '/',
    { headers: auth() })).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  assert.ok(!root.readiness.blocker_gates
    .includes('welcome_carrier_not_connected'));
  assert.equal(root.readiness.welcome_carrier.connected, false);
  const st = await (await fetch(
    base + '/v1/superwoman/welcome-carrier',
    { headers: auth() })).json();
  assert.equal(st.carrier.connected, false);
  assert.equal(st.carrier.money_moved_by_handshake, false);
  assert.ok(st.carrier.missing_env_names.length);
  const before = await (await fetch(
    base + '/v1/superwoman/dashboard-v35',
    { headers: auth() })).json();
  const res = await fetch(
    base + '/v1/superwoman/welcome-carrier/connect', {
      method: 'POST', headers: auth(),
      body: JSON.stringify({ superwoman_authorized: true }) });
  assert.equal(res.status, 409);
  const j = await res.json();
  assert.equal(j.error, 'NO_EXTERNAL_CARRIER_CONNECTED');
  assert.equal(j.connected, false);
  const after = await (await fetch(
    base + '/v1/superwoman/dashboard-v35',
    { headers: auth() })).json();
  assert.equal(after.balances.welcome.balance_minor,
    before.balances.welcome.balance_minor);
});

test('side doors dispatch automatically, never fake submitted; front fixes present', async () => {
  // No rail/carrier verification gate blocks before reserve:
  // dispatch is attempted, packet-ready honesty preserved.
  const res = await fetch(
    base + '/v1/superwoman/capabilities-v27/initiate', {
      method: 'POST', headers: auth(),
      body: JSON.stringify({ superwoman_authorized: true,
        capability: 'ach', amount_minor: 70000,
        idempotency_key: 'v59-v27-block-1',
        recipient_name: 'Venmo',
        routing_number: '021000021',
        account_number: '123456789' }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.notEqual(j.external_settled, true);
  assert.equal(j.submitted, false);
  // Payout email door: same pre-reserve block, no crash.
  const res2 = await fetch(
    base + '/v1/superwoman/payout-capability/send-out', {
      method: 'POST', headers: auth(),
      body: JSON.stringify({ superwoman_authorized: true,
        amount_minor: 70000,
        idempotency_key: 'v59-email-block-1',
        recipient_name: 'Someone',
        receiver_email: 'someone@example.com' }) });
  const j2 = await res2.json();
  assert.notEqual(j2.external_settled, true);
  assert.notEqual(j2.submitted, true);

  const html = await (await fetch(
    base + '/superwoman/dashboard')).text();
  for (const needle of ['payFingerprint',
    'destination_kind:destKind', "account_type:'checking'",
    '$1M/send', '$1,000,000 per send'])
    assert.ok(html.includes(needle), 'front missing ' + needle);
  assert.ok(!html.includes('$2.5k/day'));

  const yaml = fs.readFileSync(
    path.join(__dirname, '..', 'render.yaml'), 'utf8');
  assert.ok(yaml.includes('plan: free'));
  assert.ok(!yaml.includes('plan: starter'));
  assert.ok(!yaml.includes('mountPath: /var/data'));
  assert.ok(yaml.includes('GMM_WELCOME_CARRIER_PROBE_URL'));
});
