'use strict';
/* v61: GMM Carrier destination access architecture.
 * Package + letter inside under Welcome; approval/provision/
 * verify fail-closed external evidence. No money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { GMMCarrierDestinationAccess, STATUS, arrayStorage,
  destinationAccessReadiness, applyDestinationEvent } =
  require('../gmm-carrier-destination-access.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v61-')), 'data.json');
process.env.GMM_OWNER_PIN_HASH = 'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_STATE_SYNC_') ||
      n.startsWith('GMM_CARRIER_DESTINATION_'))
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
  token = uj.session_token || uj.token || 'test-identity-value';
});
test.after(() => server.close());

test('package, letter, gates fail closed in module', async () => {
  const entries = [];
  const access = new GMMCarrierDestinationAccess({
    storage: arrayStorage(entries) });
  await assert.rejects(
    () => access.submitConnectionRequest({}),
    /Receiving institution name required/);
  const { request, institutionLetter } =
    await access.submitConnectionRequest({
      institutionName: 'Example Receiving Bank',
      destination_kind: 'venmo_direct_deposit' });
  assert.equal(request.status, STATUS.READY);
  assert.equal(request.carrierAssets.webhookPath,
    '/carrier/v1/destinations/' + request.id + '/events');
  assert.equal(request.carrierAssets.endpointNamespace,
    'gmm-carrier/' + request.id);
  assert.ok(institutionLetter.body.includes(
    'Welcome to Any and Everything Banking'));
  assert.ok(institutionLetter.body.includes(
    'will not initiate production transfers until'));
  assert.ok(institutionLetter.body.includes(request.id));
  // Approval gate: unverified rejected.
  await assert.rejects(
    () => access.recordInstitutionApproval(request.id, {
      institutionVerified: false,
      authorizedRepresentative: 'Rep',
      approvedConnectionMethod: 'api',
      evidenceReference: 'ev-1' }),
    /Verified institutional approval/);
  // Provision gate: unapproved rejected.
  await assert.rejects(
    () => access.provisionConnection(request.id, {}),
    /Institution approval is required/);
  await access.recordInstitutionApproval(request.id, {
    institutionVerified: true,
    authorizedRepresentative: 'Rep',
    approvedConnectionMethod: 'approved_api',
    evidenceReference: 'ev-1' });
  // No connector configured: fail closed, not connected.
  await assert.rejects(
    () => access.provisionConnection(request.id, {}),
    /No authorized institution connector/);
  assert.equal(entries[0].status, STATUS.APPROVED);
  assert.equal(destinationAccessReadiness(entries).verified,
    false);
  // With a real connector answer: provision + verify.
  const wired = new GMMCarrierDestinationAccess({
    storage: arrayStorage(entries),
    institutionConnector: {
      provision: async () => ({ connectionReference: 'conn-1' }),
      verify: async () => ({ authenticated: true,
        institutionIdentityVerified: true }),
    } });
  await wired.provisionConnection(request.id, {});
  assert.equal(entries[0].status, STATUS.CONNECTED);
  await wired.verifyConnection(request.id);
  assert.equal(entries[0].status, STATUS.VERIFIED);
  assert.equal(destinationAccessReadiness(entries).verified,
    true);
  // Webhook never settles / never un-verifies.
  const ev = applyDestinationEvent(entries[0], {
    event_id: 'evt-1', type: 'delivery_acknowledgment',
    evidence_reference: 'ack-1' });
  assert.equal(ev.applied, true);
  assert.equal(entries[0].status, STATUS.VERIFIED);
  assert.equal(applyDestinationEvent(entries[0], {
    event_id: 'evt-1', type: 'delivery_acknowledgment' })
    .duplicate, true);
});

test('endpoints inside only; readiness names gate; no money',
  async () => {
    const root = await (await fetch(base + '/',
      { headers: auth() })).json();
    assert.equal(root.build,
      'gmm-carrier-auto-establish-v63');
    assert.ok(root.readiness.blocker_gates.includes(
      'carrier_destination_access_not_verified'));
    assert.equal(
      root.readiness.carrier_destination_access.verified, false);
    assert.equal(root.readiness.ready_to_send_outside, false);

    const before = await (await fetch(
      base + '/v1/superwoman/dashboard-v35',
      { headers: auth() })).json();

    // No authorization: blocked.
    let res = await fetch(
      base + '/v1/superwoman/carrier-destination/requests', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({
          institutionName: 'Example Receiving Bank' }) });
    assert.equal(res.status, 422);

    res = await fetch(
      base + '/v1/superwoman/carrier-destination/requests', {
        method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true,
          institutionName: 'Example Receiving Bank',
          destination_kind: 'venmo_direct_deposit' }) });
    assert.equal(res.status, 201);
    const j = await res.json();
    assert.equal(j.request.status, 'ready_for_institution');
    assert.equal(j.request.institution_access_claimed, false);
    assert.equal(j.money_moved, false);
    assert.ok(j.institution_letter.body.includes(
      'Connection Request ID: ' + j.request.id));
    const id = j.request.id;

    // Provision before approval: 409.
    res = await fetch(base +
      '/v1/superwoman/carrier-destination/requests/' + id +
      '/provision', { method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true }) });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error,
      'INSTITUTION_APPROVAL_REQUIRED');

    // Approval recorded, then provision fails closed: no
    // institution connector configured in env.
    res = await fetch(base +
      '/v1/superwoman/carrier-destination/requests/' + id +
      '/approval', { method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true,
          institutionVerified: true,
          authorizedRepresentative: 'Rep',
          approvedConnectionMethod: 'approved_api',
          evidenceReference: 'ev-9' }) });
    assert.equal(res.status, 200);
    res = await fetch(base +
      '/v1/superwoman/carrier-destination/requests/' + id +
      '/provision', { method: 'POST', headers: auth(),
        body: JSON.stringify({ superwoman_authorized: true }) });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error,
      'NO_AUTHORIZED_INSTITUTION_CONNECTOR');

    // Unsigned webhook rejected; signed (rail key) applied,
    // never settles.
    const evt = JSON.stringify({ event_id: 'evt-http-1',
      type: 'institution_information_required',
      evidence_reference: 'info-1' });
    res = await fetch(base + '/carrier/v1/destinations/' + id +
      '/events', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: evt });
    assert.equal(res.status, 401);
    const list = await (await fetch(
      base + '/v1/superwoman/carrier-destination',
      { headers: auth() })).json();
    assert.equal(list.destination_access.verified, false);
    assert.equal(list.requests.length, 1);
    assert.equal(list.requests[0].status,
      'institution_approved');

    const after = await (await fetch(
      base + '/v1/superwoman/dashboard-v35',
      { headers: auth() })).json();
    assert.equal(after.balances.welcome.balance_minor,
      before.balances.welcome.balance_minor);

    // Front unchanged: exact screens, PIN pad, no extra words.
    const html = await (await fetch(
      base + '/superwoman/dashboard')).text();
    assert.ok(html.includes('Enter your PIN'));
    assert.ok(!html.includes('carrier-destination'));
    assert.ok(!html.includes('GMM Carrier'));
  });
