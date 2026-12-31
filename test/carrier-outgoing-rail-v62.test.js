'use strict';
/* v62: GMM Carrier outgoing rail access architecture.
 * Authenticate -> verify outgoing permission -> activate ->
 * notify, in order, institution-confirmed only. No payment. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { GMMCarrierOutgoingRail, OUTGOING_STATUS,
  outgoingRailReadiness, establishOutgoingRail } =
  require('../gmm-carrier-outgoing-rail.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v62-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_STATE_SYNC_') ||
      n.startsWith('GMM_CARRIER_'))
    delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base, token;
const auth = () => ({ Authorization: 'Bearer ' + token,
  'Content-Type': 'application/json' });
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const un = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  const uj = await un.json();
  assert.equal(uj.build, 'gmm-carrier-auto-establish-v63');
  token = uj.token || uj.session_token || uj.access_token;
});
test.after(() => server.close());

function mockConnector(calls, overrides = {}) {
  return {
    authenticate: async () => { calls.push('authenticate');
      return overrides.session !== undefined
        ? overrides.session : { authenticated: true }; },
    getPermissions: async () => { calls.push('permissions');
      return overrides.permissions !== undefined
        ? overrides.permissions : { outgoingTransfers: true }; },
    activateOutgoingRail: async () => { calls.push('activate');
      return overrides.rail !== undefined
        ? overrides.rail
        : { active: true, railReference: 'rail-1' }; },
    sendActivationNotice: async ({ message }) => {
      calls.push('notice');
      assert.ok(message.includes('connectivity is established'));
      return { reference: 'notice-1' }; },
  };
}
const cfg = (connector) => ({
  institution: 'Example Receiving Bank',
  endpoint: 'https://institution.example/rail',
  credentials: { env_issued: true }, connector });

test('sequence in order; failures stop before notice',
  async () => {
    await assert.rejects(
      () => GMMCarrierOutgoingRail.establish({}),
      /configuration incomplete/);
    let calls = [];
    const ok = await GMMCarrierOutgoingRail.establish(
      cfg(mockConnector(calls)));
    assert.deepEqual(calls,
      ['authenticate', 'permissions', 'activate', 'notice']);
    assert.equal(ok.outgoingAccess, 'ESTABLISHED');
    assert.equal(ok.railReference, 'rail-1');
    assert.equal(ok.transferStatus, 'READY_FOR_AUTHORIZED_USE');
    assert.equal(ok.payment_initiated, false);
    assert.equal(ok.money_moved, false);

    calls = [];
    await assert.rejects(() => GMMCarrierOutgoingRail.establish(
      cfg(mockConnector(calls,
        { session: { authenticated: false } }))),
      /authentication failed/);
    assert.deepEqual(calls, ['authenticate']);

    calls = [];
    await assert.rejects(() => GMMCarrierOutgoingRail.establish(
      cfg(mockConnector(calls,
        { permissions: { outgoingTransfers: false } }))),
      /permission is not enabled/);
    assert.deepEqual(calls, ['authenticate', 'permissions']);

    calls = [];
    await assert.rejects(() => GMMCarrierOutgoingRail.establish(
      cfg(mockConnector(calls, { rail: { active: false } }))),
      /activation not confirmed/);
    // Notice never sent before confirmed activation.
    assert.deepEqual(calls,
      ['authenticate', 'permissions', 'activate']);
  });

test('records replay-safe; readiness only on established',
  async () => {
    const entries = [];
    assert.equal(outgoingRailReadiness(entries).established,
      false);
    const calls = [];
    const first = await establishOutgoingRail({
      entries, ...cfg(mockConnector(calls)),
      idempotencyKey: 'est-1' });
    assert.equal(first.record.status, OUTGOING_STATUS.ESTABLISHED);
    assert.equal(first.record.endpoint_host,
      'institution.example');
    assert.equal(outgoingRailReadiness(entries).established,
      true);
    // Same key: duplicate, connector not called again.
    const again = await establishOutgoingRail({
      entries, ...cfg(mockConnector(calls)),
      idempotencyKey: 'est-1' });
    assert.equal(again.duplicate, true);
    assert.equal(calls.length, 4);
    // Same key, different institution: conflict.
    await assert.rejects(() => establishOutgoingRail({
      entries, ...cfg(mockConnector([])),
      institution: 'Other Bank', idempotencyKey: 'est-1' }),
      /different institution/);
    // Failed attempt recorded, never established.
    const bad = [];
    await assert.rejects(() => establishOutgoingRail({
      entries: bad, ...cfg(mockConnector([],
        { permissions: { outgoingTransfers: false } })),
      idempotencyKey: 'est-2' }), /permission/);
    assert.equal(bad[0].status, OUTGOING_STATUS.FAILED);
    assert.equal(outgoingRailReadiness(bad).established, false);
    assert.equal(JSON.stringify(entries).includes('env_issued'),
      false);
  });

test('endpoints inside only; gate named; no money',
  async () => {
    const root = await (await fetch(base + '/',
      { headers: auth() })).json();
    assert.equal(root.build,
      'gmm-carrier-auto-establish-v63');
    assert.ok(root.readiness.blocker_gates.includes(
      'carrier_outgoing_rail_access_not_established'));
    assert.ok(root.readiness.blocker_gates.includes(
      'carrier_destination_access_not_verified'));
    assert.equal(
      root.readiness.carrier_outgoing_rail_access.established,
      false);
    assert.equal(root.readiness.ready_to_send_outside, false);

    const before = await (await fetch(
      base + '/v1/superwoman/dashboard-v35',
      { headers: auth() })).json();

    // No Superwoman authorization: blocked.
    let res = await fetch(base +
      '/v1/superwoman/carrier-outgoing-rail/establish', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          institution: 'Example Receiving Bank',
          idempotency_key: 'http-1' }) });
    assert.equal(res.status, 422);

    // Credentials in body: refused, env only.
    res = await fetch(base +
      '/v1/superwoman/carrier-outgoing-rail/establish', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true,
          institution: 'Example Receiving Bank',
          idempotency_key: 'http-1',
          credentials: 'never-in-body' }) });
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error,
      'CREDENTIALS_ENV_ONLY');

    // No institution connector configured: fail closed 409,
    // exact missing env names, nothing claimed or announced.
    res = await fetch(base +
      '/v1/superwoman/carrier-outgoing-rail/establish', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true,
          institution: 'Example Receiving Bank',
          idempotency_key: 'http-1' }) });
    assert.equal(res.status, 409);
    const j = await res.json();
    assert.equal(j.error, 'NO_AUTHORIZED_INSTITUTION_CONNECTOR');
    assert.ok(j.missing_env_names.includes(
      'GMM_CARRIER_OUTGOING_RAIL_ENDPOINT_URL'));
    assert.equal(j.outgoing_access_claimed, false);
    assert.equal(j.payment_initiated, false);
    assert.equal(j.money_moved, false);

    // When neither setting is present, report both exact missing
    // configuration names rather than hiding the institution gap.
    res = await fetch(base +
      '/v1/superwoman/carrier-outgoing-rail/establish', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true,
          idempotency_key: 'http-2' }) });
    assert.equal(res.status, 409);
    const missingBoth = await res.json();
    assert.deepEqual(missingBoth.missing_env_names, [
      'GMM_CARRIER_OUTGOING_RAIL_ENDPOINT_URL',
      'GMM_CARRIER_OUTGOING_RAIL_INSTITUTION']);

    const list = await (await fetch(base +
      '/v1/superwoman/carrier-outgoing-rail',
      { headers: auth() })).json();
    assert.equal(list.outgoing_rail_access.established, false);
    assert.equal(list.records.length, 0);

    const after = await (await fetch(
      base + '/v1/superwoman/dashboard-v35',
      { headers: auth() })).json();
    assert.equal(after.balances.welcome.balance_minor,
      before.balances.welcome.balance_minor);

    // Front unchanged: PIN pad, no builder/carrier words.
    const html = await (await fetch(
      base + '/superwoman/dashboard')).text();
    assert.ok(html.includes('Enter your PIN'));
    assert.ok(!html.includes('carrier-outgoing-rail'));
    assert.ok(!html.includes('GMM Carrier'));
  });
