'use strict';
/* v52: real rail acknowledgement architecture configured inside.
 * Three acquisition paths (sync bound ack, signed status polling
 * with inside-filled status URL, signed inbound webhook), bound
 * reference+amount, ack never destination credit. No money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { ARCHITECTURE_SLOT_MAP, RAIL_ACK_STATUS_URL_TEMPLATE } =
  require('../welcome-evidence-values.js');
const { railStatusConfig } = require('../welcome-backend-ops.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v52-')), 'data.json');
const salt = crypto.randomBytes(16);
process.env.GMM_OWNER_PIN_HASH = 'scrypt$' +
  salt.toString('base64') + '$' +
  crypto.scryptSync('2468', salt, 32).toString('base64');
delete process.env.GMM_OWNER_PIN;
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_STATE_SYNC_') ||
      n === 'GMM_OUTSIDE_DISPATCH_URL')
    delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('ack slot has architectures and inside status URL', () => {
  assert.ok(ARCHITECTURE_SLOT_MAP.rail_acknowledgement.length >= 3);
  assert.match(RAIL_ACK_STATUS_URL_TEMPLATE,
    /^https:\/\/gmm-station\.onrender\.com\/v1\/welcome\/rail\/status\/\{reference\}$/);
});

test('PIN unlock configures ack inside; polling uses it', async () => {
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.build, 'gmm-architecture-carrier-settlement-v60');
  const ack = body.evidence_values.architecture_slots
    .rail_acknowledgement;
  assert.equal(ack.configured_inside_app, true);
  assert.equal(ack.ack_claimed, false);
  assert.equal(ack.ack_is_destination_credit, false);
  assert.equal(ack.acquisition_paths.length, 3);
  assert.match(ack.webhook_endpoint, /welcome-rail-acknowledgement/);
  // Status polling now resolves from inside values, not env only.
  const env = srv.welcomeInsideConfigEnv();
  assert.equal(env.GMM_WELCOME_RAIL_STATUS_URL,
    RAIL_ACK_STATUS_URL_TEMPLATE);
  assert.equal(railStatusConfig(env).configured, true);
  assert.ok(srv.welcomeInsideConfigView().filled_env_names
    .includes('GMM_WELCOME_RAIL_STATUS_URL'));
});

test('signed ack webhook: unsigned rejected, signed bound only',
  async () => {
    const payload = JSON.stringify({ acknowledged: true,
      status: 'accepted', ack_reference: 'ack-v52-1',
      reference: 'NOPE-1', amount_minor: 100 });
    const unsigned = await fetch(base +
      '/v1/superwoman/welcome-rail-acknowledgement', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload });
    assert.equal(unsigned.status, 401);
    // Bound-apply logic: exact reference+amount applies once,
    // duplicate idempotent, wrong amount rejected, never settled.
    const record = { reference: 'REF-V52', idempotency_key: 'k52',
      amount_minor: 100, status: 'pending',
      welcome_dispatch: {} };
    const bad = srv.applyWelcomeRailAcknowledgement(record, {
      acknowledged: true, ack_reference: 'a1',
      reference: 'REF-V52', amount_minor: 999 });
    assert.equal(bad.ok, false);
    assert.equal(record.welcome_dispatch.rail_accepted, undefined);
    const ok = srv.applyWelcomeRailAcknowledgement(record, {
      acknowledged: true, ack_reference: 'ack-v52-1',
      reference: 'REF-V52', amount_minor: 100, currency: 'USD' });
    assert.equal(ok.applied, true);
    assert.equal(record.status,
      'submitted_pending_destination_credit');
    assert.equal(record.external_settled, false);
    assert.equal(record.destination_credited_minor, 0);
    const dup = srv.applyWelcomeRailAcknowledgement(record, {
      acknowledged: true, ack_reference: 'ack-v52-1',
      reference: 'REF-V52', amount_minor: 100 });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.applied, false);
  });
