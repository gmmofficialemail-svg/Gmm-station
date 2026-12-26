'use strict';
/* Backend-ops tests: evidence producer, rail status polling /
 * reconciliation, setup readiness, backup rotation, import guard.
 * Mocked loopback rail only; no real credentials, no money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-ops-'));
process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(tmpDir, 'data.json');
process.env.GMM_STATION_BACKUP_INTERVAL_MS = '0';
process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST = '1';
for (const n of ['GMM_WELCOME_RAIL_ADAPTER',
  'GMM_OUTSIDE_DISPATCH_URL', 'GMM_OUTSIDE_DISPATCH_SIGNING_KEY',
  'GMM_WELCOME_ACH_FILE_URL', 'UNIT_ENVIRONMENT', 'UNIT_API_TOKEN',
  'UNIT_CUSTOMER_ID', 'UNIT_DEPOSIT_ACCOUNT_ID',
  'UNIT_WEBHOOK_SECRET', 'GMM_WELCOME_EVIDENCE_APPROVER_URL',
  'GMM_WELCOME_RAIL_STATUS_URL', 'GMM_PUBLIC_BASE_URL'])
  delete process.env[n];

const ops = require('../welcome-backend-ops.js');
const srv = require('../server.js');
const { server } = srv;
let base;
const auth = { Authorization: 'Bearer test-identity-value',
  'Content-Type': 'application/json' };
async function req(method, p, body, headers = auth) {
  const r = await fetch(base + p, { method, headers,
    body: body == null ? undefined : JSON.stringify(body) });
  return [r.status, await r.json()];
}

test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('Welcome approver evidence passes station verifier; self-approval refused', () => {
  const pair = ops.createEvidenceKeypair();
  assert.match(pair.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(pair.approver_id,
    'welcome-to-any-and-everything-banking');
  assert.equal(pair.approver_url_path,
    '/v1/welcome/evidence-approver');
  // Welcome may sign; GMM/Superwoman/Lilith/builder may not.
  const offline = ops.signEvidenceObject({
    gate: 'v34_destination_credit', subject_id: 'gmm_test1',
    amount_minor: 5000, account_last4: '6789',
    routing_last4: '0210', evidence_reference: 'dest-credit-1',
    approver_id: 'welcome-to-any-and-everything-banking' },
    pair.private_key_pem);
  assert.equal(offline.approver_id,
    'welcome-to-any-and-everything-banking');
  for (const bad of ['gmm', 'superwoman', 'lilith', 'builder']) {
    assert.throws(() => ops.signEvidenceObject({
      gate: 'g', subject_id: 's', evidence_reference: 'r',
      approver_id: bad }, pair.private_key_pem),
      /EXTERNAL_NOT_SELF/, bad);
  }
  // Station verifier trusts Welcome's approver-URL fingerprint:
  // Welcome-signed bound evidence verifies, tampered does not.
  const obj = srv.signWelcomeEvidenceObject({
    gate: 'v34_destination_credit', subject_id: 'gmm_test1',
    amount_minor: 5000, account_last4: '6789',
    routing_last4: '0210', evidence_reference: 'dest-credit-1' },
    { destination_credit_evidenced: true });
  const verified = srv.verifyEvidenceObject(obj, {
    gate: 'v34_destination_credit', subject_id: 'gmm_test1',
    amount_minor: 5000, account_last4: '6789' });
  assert.equal(verified.signed_evidence_verified, true);
  assert.equal(verified.approver_id,
    'welcome-to-any-and-everything-banking');
  assert.equal(srv.verifyEvidenceObject(
    { ...obj, evidence_reference: 'tampered-1' }, {}), null);
  assert.equal(srv.evidenceObjectGateView().allowlist_used, false);
  assert.equal(srv.evidenceObjectGateView()
    .welcome_evidence_approver_url_configured, true);
});

test('rail status contract: bound only, poll never settles', () => {
  const env = { GMM_WELCOME_RAIL_STATUS_URL:
      'https://bank.example/status/{reference}',
    GMM_WELCOME_BANK_API_SIGNING_KEY: 'k' };
  const request = ops.buildRailStatusRequest(env,
    { reference: 'WELCOME-OUT-1', ackReference: 'ack1' });
  assert.equal(request.method, 'GET');
  assert.match(request.headers['X-GMM-Dispatch-Signature'],
    /^sha256=[0-9a-f]{64}$/);
  const ok = ops.validateRailStatusResponse(
    { reference: 'WELCOME-OUT-1', amount_minor: 5000,
      status: 'destination_credited', ack_reference: 'ack1' },
    { reference: 'WELCOME-OUT-1', ack_reference: 'ack1',
      amount_minor: 5000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.settled_claimed, false);
  assert.equal(ok.destination_credited_claimed, false);
  assert.equal(ops.validateRailStatusResponse(
    { reference: 'OTHER', amount_minor: 5000, status: 'accepted' },
    { reference: 'WELCOME-OUT-1', amount_minor: 5000 }).ok, false);
  assert.equal(ops.validateRailStatusResponse(
    { reference: 'WELCOME-OUT-1', amount_minor: 1,
      status: 'accepted' },
    { reference: 'WELCOME-OUT-1', amount_minor: 5000 }).ok, false);
  assert.equal(ops.railStatusView({}).configured, false);
  assert.deepEqual(ops.railStatusView({}).missing_env_names,
    ['GMM_WELCOME_RAIL_STATUS_URL']);
});

test('setup readiness: NOT_READY exact checklist, names only', async () => {
  const [code, body] = await req('GET',
    '/v1/superwoman/welcome-setup-readiness');
  assert.equal(code, 200);
  assert.equal(body.status, 'NOT_READY');
  assert.equal(body.paypal_authority, false);
  assert.equal(body.manual_default_submits_nothing, true);
  for (const id of ['welcome_numbers_entered',
    'rail_transport_configured', 'persistence_disk_mounted'])
    assert.ok(body.blocker_ids.includes(id), id);
  const ids = body.checklist.map((c) => c.id);
  for (const id of ['workload_identity', 'gmm_numbers_entered',
    'rail_status_polling_configured', 'unit_webhook_registered',
    'welcome_evidence_approver_url_configured',
    'cards_spendable_retail_online'])
    assert.ok(ids.includes(id), id);
  assert.ok(!JSON.stringify(body).includes('test-identity-value'));
  const [unauth] = await req('GET',
    '/v1/superwoman/welcome-setup-readiness', null,
    { 'Content-Type': 'application/json' });
  assert.equal(unauth, 401);
});

test('reconciliation polls generic rail, releases on return, never settles on credit report', async () => {
  let railStatus = 'destination_credited';
  const rail = http.createServer((rq, rs) => {
    rs.writeHead(200, { 'Content-Type': 'application/json' });
    rs.end(JSON.stringify({ reference: 'WELCOME-OUT-OPS1',
      ack_reference: 'ack-ops1', amount_minor: 5000,
      status: railStatus,
      return_code: railStatus === 'returned' ? 'R01' : null }));
  });
  await new Promise((r) => rail.listen(0, '127.0.0.1', r));
  process.env.GMM_WELCOME_RAIL_STATUS_URL =
    'http://127.0.0.1:' + rail.address().port +
    '/status/{reference}';
  try {
    // Seed a reserved, acked generic dispatch (mock state only).
    const accounts = srv._collections().accounts;
    const welcome = accounts.find((a) =>
      a.id === 'welcome-any-and-everything-banking-account') ||
      (() => { const a = { id:
        'welcome-any-and-everything-banking-account',
        balance_minor: 100000 }; accounts.push(a); return a; })();
    welcome.balance_minor = 100000;
    let clearing = accounts.find((a) =>
      a.id === 'welcome-destination-clearing');
    if (!clearing) { clearing = { id:
      'welcome-destination-clearing', balance_minor: 0 };
      accounts.push(clearing); }
    clearing.balance_minor = 5000;
    const record = { id: 'gmm_ops1', reference: 'WELCOME-OUT-OPS1',
      idempotency_key: 'ops-key-1', rail: 'gmm_welcome_institution',
      status: 'submitted_pending_destination_credit',
      amount_minor: 5000, currency: 'USD',
      external_settled: false, destination_credited_minor: 0,
      clearing_account_id: 'welcome-destination-clearing',
      destination: { kind: 'external_bank_account', name: 'Test',
        routing_last4: '0210', account_last4: '6789' },
      journal: [], created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      welcome_dispatch: { status:
          'welcome_dispatched_rail_submitted_pending_destination_credit',
        submitted: true, submitted_to_rail: true,
        rail_accepted: true, outcome_unknown: false,
        ack_reference: 'ack-ops1', rail_adapter: 'generic_bank_api',
        nacha_sha256: 'a'.repeat(64),
        entry_trace_number: '021000010000001' } };
    record.v34_dispatch = record.welcome_dispatch;
    srv._records().push(record);

    let [code, body] = await req('POST',
      '/v1/superwoman/welcome-reconciliation/run',
      { superwoman_authorized: true });
    assert.equal(code, 200);
    assert.equal(body.checked, 1);
    // Rail says credited: still NOT settled without signed evidence.
    assert.equal(record.external_settled, false);
    assert.equal(record.destination_credited_minor, 0);
    assert.equal(record.welcome_dispatch.rail_state,
      'destination_credited_pending_signed_evidence');

    railStatus = 'returned';
    [code, body] = await req('POST',
      '/v1/superwoman/welcome-reconciliation/run',
      { superwoman_authorized: true });
    assert.equal(code, 200);
    assert.equal(record.status, 'returned_reserve_released');
    assert.equal(welcome.balance_minor, 105000);
    assert.equal(clearing.balance_minor, 0);
  } finally {
    delete process.env.GMM_WELCOME_RAIL_STATUS_URL;
    rail.close();
  }
});

test('backup rotation + import full-number guard', async () => {
  const dataFile = path.join(tmpDir, 'rotate.json');
  fs.writeFileSync(dataFile, '{"v":1}');
  assert.deepEqual(ops.rotateDataBackups(dataFile, 2),
    ['rotate.json.bak.1']);
  fs.writeFileSync(dataFile, '{"v":2}');
  assert.deepEqual(ops.rotateDataBackups(dataFile, 2),
    ['rotate.json.bak.1', 'rotate.json.bak.2']);
  assert.equal(fs.readFileSync(dataFile + '.bak.2', 'utf8'),
    '{"v":1}');
  assert.deepEqual(ops.scanForFullNumbers(
    { records: [{ destination: { account_number: '123456789' } }] }),
    ['state.records[0].destination.account_number']);
  assert.deepEqual(ops.scanForFullNumbers(
    { records: [{ destination: { account_last4: '6789' } }] }), []);

  const [code, backupBody] = await req('GET',
    '/v1/superwoman/complete-out-v34/backup');
  assert.equal(code, 200);
  const backup = backupBody.backup;
  backup.state.records.push({ id: 'bad',
    destination: { account_number: '123456789' } });
  backup.sha256 = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(backup.state)).digest('hex');
  const [importCode, importBody] = await req('POST',
    '/v1/superwoman/complete-out-v34/import',
    { superwoman_authorized: true, backup });
  assert.equal(importCode, 422);
  assert.equal(importBody.error, 'BACKUP_FULL_NUMBERS_FORBIDDEN');
  assert.equal(importBody.applied, false);
});
