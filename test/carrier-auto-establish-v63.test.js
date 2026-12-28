'use strict';
/* v63: auto-establish outgoing rail on PIN unlock / worker.
 * No institution configured = attempts nothing, claims
 * nothing, names exact missing env names. Failed attempt
 * may retry on the same record/key. No payment. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { establishOutgoingRail, outgoingRailReadiness } =
  require('../gmm-carrier-outgoing-rail.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v63-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_STATE_SYNC_') ||
      n.startsWith('GMM_CARRIER_'))
    delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('unlock attempts nothing without institution, names missing',
  async () => {
    const un = await fetch(base + '/v1/superwoman/pin-unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '2468' }) });
    const uj = await un.json();
    assert.equal(un.status, 200);
    assert.equal(uj.build, 'gmm-carrier-auto-establish-v63');
    assert.equal(uj.carrier_outgoing_rail.attempted, false);
    assert.equal(uj.carrier_outgoing_rail.error,
      'NO_AUTHORIZED_INSTITUTION_CONNECTOR');
    assert.deepEqual(
      uj.carrier_outgoing_rail.missing_env_names, [
        'GMM_CARRIER_OUTGOING_RAIL_ENDPOINT_URL',
        'GMM_CARRIER_OUTGOING_RAIL_BEARER_TOKEN',
        'GMM_CARRIER_OUTGOING_RAIL_SIGNING_KEY',
        'GMM_CARRIER_OUTGOING_RAIL_INSTITUTION']);
    assert.equal(uj.carrier_outgoing_rail
      .outgoing_rail_access.established, false);
    assert.equal(uj.carrier_outgoing_rail.payment_initiated,
      false);
    assert.equal(uj.carrier_outgoing_rail.money_moved, false);
    // No institution named: no package fabricated.
    assert.equal(uj.carrier_destination_access.requests_total,
      0);
    const root = await (await fetch(base + '/', { headers:
      { Authorization: 'Bearer test-identity-value' } })).json();
    assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
    assert.equal(root.readiness.carrier_outgoing_rail_access
      .established, false);
    assert.ok(!root.readiness.blocker_gates.includes(
      'carrier_outgoing_rail_access_not_established'));
  });

test('failed attempt retries same key/record, then establishes',
  async () => {
    const entries = [];
    const cfg = (connector) => ({
      entries, institution: 'Example Receiving Bank',
      endpoint: 'https://institution.example/rail',
      credentials: { env_issued: true }, connector,
      idempotencyKey: 'auto-establish-test' });
    const denied = {
      authenticate: async () => ({ authenticated: true }),
      getPermissions: async () =>
        ({ outgoingTransfers: false }),
      activateOutgoingRail: async () => {
        throw new Error('must not activate'); },
      sendActivationNotice: async () => {
        throw new Error('must not notify'); } };
    await assert.rejects(
      () => establishOutgoingRail(cfg(denied)),
      /permission is not enabled/);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'establishment_failed');
    assert.equal(outgoingRailReadiness(entries).established,
      false);
    const calls = [];
    const granted = {
      authenticate: async () => { calls.push('authenticate');
        return { authenticated: true }; },
      getPermissions: async () => { calls.push('permissions');
        return { outgoingTransfers: true }; },
      activateOutgoingRail: async () => {
        calls.push('activate');
        return { active: true, railReference: 'rail-63' }; },
      sendActivationNotice: async () => {
        calls.push('notice'); return { reference: 'n-63' }; } };
    const retry = await establishOutgoingRail(cfg(granted));
    assert.equal(retry.duplicate, false);
    assert.equal(entries.length, 1);
    assert.equal(retry.record.status, 'established');
    assert.equal(retry.record.rail_reference, 'rail-63');
    assert.deepEqual(calls,
      ['authenticate', 'permissions', 'activate', 'notice']);
    assert.equal(outgoingRailReadiness(entries).established,
      true);
    // Established stays replay-safe: no re-activation.
    const again = await establishOutgoingRail(cfg(granted));
    assert.equal(again.duplicate, true);
    assert.equal(calls.length, 4);
  });
