'use strict';
/* v54: Welcome rail created inside her system and given to
 * Welcome: signed submit -> bound ack -> signed status ->
 * signed credit evidence. Ack never landed. No money sent. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const rail = require('../welcome-rail.js');
const { validateRailAck, signWorkloadAssertion } =
  require('../welcome-rail-adapters.js');
const { validateRailStatusResponse } =
  require('../welcome-backend-ops.js');
const { fillArchitectureSlots, createInsideEvidenceValues,
  WELCOME_RAIL_SUBMIT_URL } = require('../welcome-evidence-values.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v54-')), 'data.json');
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

// Dynamic workload assertion only: no static signing key.
function sign(material, isPath = false) {
  return signWorkloadAssertion(isPath
    ? { path: material } : { payload: material });
}
const packet = { reference: 'WELCOME-RAIL-TEST-1',
  idempotency_key: 'welcome-dispatch:test-1', amount_minor: 2500,
  currency: 'USD',
  destination: { kind: 'venmo_direct_deposit', name: 'Test',
    routing_number: '021000021', account_number: '1234567890' } };

test('rail module: validation, ack binding, events', () => {
  assert.equal(rail.abaChecksumOk('021000021'), true);
  assert.equal(rail.abaChecksumOk('021000022'), false);
  const v = rail.validateRailSubmission(packet);
  assert.equal(v.ok, true);
  assert.equal(v.destination_account_last4, '7890');
  assert.equal(JSON.stringify(v).includes('1234567890'), false);
  const entries = [];
  const a = rail.acceptRailSubmission(entries, v);
  assert.equal(a.ok, true);
  const ack = rail.railAckView(a.entry);
  assert.equal(validateRailAck(ack, { reference: packet.reference,
    idempotency_key: packet.idempotency_key,
    amount_minor: 2500, currency: 'USD',
    nacha_sha256: null }).ok, true);
  assert.equal(ack.destination_credited, false);
  assert.equal(ack.settled, false);
  const dup = rail.acceptRailSubmission(entries, v);
  assert.equal(dup.duplicate, true);
  assert.equal(entries.length, 1);
  const conflict = rail.acceptRailSubmission(entries,
    { ...v, amount_minor: 9999 });
  assert.equal(conflict.ok, false);
  const st = rail.railStatusView(a.entry);
  assert.equal(validateRailStatusResponse(st, {
    reference: packet.reference, ack_reference: ack.ack_reference,
    amount_minor: 2500 }).ok, true);
  const badCredit = rail.applyRailEvent(entries, {
    type: 'destination_credited', reference: packet.reference,
    amount_minor: 2500, destination_account_last4: '0000',
    evidence_reference: 'ev-1' });
  assert.equal(badCredit.ok, false);
  const credit = rail.applyRailEvent(entries, {
    type: 'destination_credited', reference: packet.reference,
    amount_minor: 2500, destination_account_last4: '7890',
    evidence_reference: 'ev-1', event_id: 'evt-1' });
  assert.equal(credit.ok, true);
  assert.equal(credit.entry.settled, false);
  assert.equal(rail.railStatusView(credit.entry).status,
    'destination_credited');
});

test('old inside config migrates to Welcome rail, keys kept', () => {
  const { secrets, view } = createInsideEvidenceValues();
  const old = { ...secrets, rail: { ...secrets.rail,
    bank_api_url: 'https://superwoman-gmm-api.onrender.com' +
      '/api/source/v1/superwoman/payouts/deliver',
    status_url_template: 'https://superwoman-gmm-api.onrender.com' +
      '/api/source/v1/superwoman/payouts/status/{reference}' } };
  const filled = fillArchitectureSlots(old, view);
  assert.equal(filled.changed, true);
  assert.equal(filled.secrets.rail.bank_api_url,
    WELCOME_RAIL_SUBMIT_URL);
  assert.equal(filled.secrets.rail.signing_key,
    secrets.rail.signing_key);
  assert.match(filled.secrets.rail.status_url_template,
    /gmm-station\.onrender\.com\/v1\/welcome\/rail\/status/);
});

test('live walk: PIN unlock, dynamic-assertion submit/status/events',
  async () => {
    const unlock = await fetch(base + '/v1/superwoman/pin-unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '2468' }) });
    assert.equal(unlock.status, 200);
    const ub = await unlock.json();
    assert.equal(ub.build, 'gmm-carrier-auto-establish-v63');
    const slot = ub.evidence_values.architecture_slots.rail;
    assert.equal(slot.rail_created_inside_app, true);
    assert.equal(slot.bank_api_url, WELCOME_RAIL_SUBMIT_URL);
    const env = srv.welcomeInsideConfigEnv();
    assert.equal(env.GMM_WELCOME_BANK_API_URL,
      WELCOME_RAIL_SUBMIT_URL);
    assert.match(env.GMM_WELCOME_RAIL_STATUS_URL,
      /\/v1\/welcome\/rail\/status\/\{reference\}$/);
    const readiness = srv.welcomeRailReadiness();
    assert.equal(readiness.working, false);
    assert.equal(readiness.configured, true);
    assert.equal(readiness.recognized, false);
    assert.equal(readiness.activated, false);
    assert.equal(readiness.static_credentials_present, false);
    assert.equal(readiness.static_credentials_accepted, false);
    assert.equal(readiness.no_static_keys_compliant, true);
    assert.equal(readiness.authentication,
      'dynamic_workload_identity_ed25519_assertion');

    const body = JSON.stringify(packet);
    const unsigned = await fetch(base + '/v1/welcome/rail/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body });
    assert.equal(unsigned.status, 401);

    // A static HMAC signature is not accepted anymore.
    const ts = new Date().toISOString();
    const legacy = await fetch(base + '/v1/welcome/rail/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'X-GMM-Dispatch-Timestamp': ts,
        'X-GMM-Dispatch-Signature': 'sha256=' +
          crypto.createHmac('sha256', 'any-static-key')
            .update(ts + '.' + body).digest('hex') }, body });
    assert.equal(legacy.status, 401);
    const submit = await fetch(base + '/v1/welcome/rail/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        ...sign(body) }, body });
    assert.equal(submit.status, 200);
    const ack = await submit.json();
    assert.equal(ack.acknowledged, true);
    assert.equal(ack.reference, packet.reference);
    assert.equal(ack.amount_minor, 2500);
    assert.ok(ack.ack_reference);
    assert.ok(ack.trace_number);
    assert.equal(ack.destination_credited, false);
    assert.equal(ack.settled, false);
    assert.equal(JSON.stringify(ack).includes('1234567890'),
      false);

    const again = await fetch(base + '/v1/welcome/rail/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        ...sign(body) }, body });
    assert.equal((await again.json()).duplicate, true);

    const statusPath = '/v1/welcome/rail/status/' +
      packet.reference;
    const status = await fetch(base + statusPath, {
      headers: sign(statusPath, true) });
    assert.equal(status.status, 200, await status.clone().text());
    const st = await status.json();
    assert.equal(st.status, 'accepted');
    assert.equal(st.amount_minor, 2500);
    assert.equal(validateRailStatusResponse(st, {
      reference: packet.reference,
      ack_reference: ack.ack_reference,
      amount_minor: 2500 }).ok, true);

    const evBody = JSON.stringify({
      type: 'destination_credited', reference: packet.reference,
      amount_minor: 2500, destination_account_last4: '7890',
      evidence_reference: 'destination-evidence-1',
      event_id: 'evt-live-1' });
    const ev = await fetch(base + '/v1/welcome/rail/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        ...sign(evBody) }, body: evBody });
    assert.equal(ev.status, 200);
    const evj = await ev.json();
    assert.equal(evj.status, 'destination_credited');
    assert.equal(evj.settled_claimed, false);

    const root = await (await fetch(base + '/')).json();
    assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
    const dash = await (await fetch(
      base + '/superwoman/dashboard')).text();
    assert.match(dash, /Enter PIN|Dashboard PIN/);
    assert.doesNotMatch(dash, /welcome-rail|rail\/submit/i);
  });
