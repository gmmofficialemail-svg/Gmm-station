'use strict';
/* Mocked five-step wiring tests. No real rail, no real money:
 * loopback mock rail + mocked Unit fetch only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-five-')), 'data.json');
for (const n of ['GMM_WELCOME_RAIL_ADAPTER', 'GMM_OUTSIDE_DISPATCH_URL',
  'GMM_OUTSIDE_DISPATCH_SIGNING_KEY', 'GMM_WELCOME_ACH_FILE_URL',
  'GMM_WELCOME_ACH_SIGNING_KEY', 'GMM_WELCOME_NACHA_COMPANY_ID',
  'UNIT_ENVIRONMENT', 'UNIT_API_TOKEN', 'UNIT_CUSTOMER_ID',
  'UNIT_DEPOSIT_ACCOUNT_ID', 'UNIT_WEBHOOK_SECRET',
  'GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST'])
  delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base;
const auth = { Authorization: 'Bearer test-identity-value',
  'Content-Type': 'application/json' };
const realFetch = global.fetch;
let unitPaymentStatus = 'Pending';
let unitHits = [];
function mockUnitFetch(url, opts = {}) {
  const u = String(url);
  if (!u.includes('api.s.unit.sh') && !u.includes('api.unit.co'))
    return realFetch(url, opts);
  unitHits.push({ url: u, method: opts.method || 'GET',
    body: opts.body || null });
  const json = (obj, status = 200) => Promise.resolve({
    ok: status < 300, status,
    text: async () => JSON.stringify(obj) });
  if (u.endsWith('/counterparties'))
    return json({ data: { id: 'cp-mock-1', type: 'counterparty' } });
  if (u.endsWith('/payments') && opts.method === 'POST') {
    const amount = JSON.parse(opts.body).data.attributes.amount;
    return json({ data: { id: 'pay-mock-1', type: 'achPayment',
      attributes: { status: unitPaymentStatus, amount,
        direction: 'Credit', traceNumber: 'trace-mock-1' },
      relationships: { counterparty: { data: { id: 'cp-mock-1' } },
        account: { data: { id: 'dep-mock' } } } } });
  }
  if (u.includes('/payments/'))
    return json({ data: { id: 'pay-mock-1', type: 'achPayment',
      attributes: { status: unitPaymentStatus, amount: 7000,
        direction: 'Credit', traceNumber: 'trace-mock-1' },
      relationships: { counterparty: { data: { id: 'cp-mock-1' } },
        account: { data: { id: 'dep-mock' } } } } });
  return json({ error: 'mock_not_found' }, 404);
}
global.fetch = mockUnitFetch;

const evPair = crypto.generateKeyPairSync('ed25519');
function signEvidence(fields) {
  const now = Date.now();
  const obj = { object_type: 'GMM_EVIDENCE_OBJECT', version: 1,
    gate: fields.gate, subject_id: fields.subject_id,
    amount_minor: fields.amount_minor ?? null, currency: 'USD',
    account_last4: fields.account_last4 ?? null,
    routing_last4: fields.routing_last4 ?? null,
    evidence_reference: fields.evidence_reference,
    settlement_kind: null, approver_id: 'external-approver-1',
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + 3600000).toISOString(),
    event_id: null };
  const canonical = JSON.stringify({ object_type: obj.object_type,
    version: 1, gate: obj.gate, subject_id: obj.subject_id,
    amount_minor: obj.amount_minor, currency: obj.currency,
    account_last4: obj.account_last4,
    routing_last4: obj.routing_last4,
    evidence_reference: obj.evidence_reference,
    settlement_kind: null, approver_id: obj.approver_id,
    issued_at: obj.issued_at, expires_at: obj.expires_at,
    event_id: null });
  const claims = { iss: 'gmm-evidence-approver',
    aud: 'gmm-evidence-object-v1', sub: obj.approver_id,
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + 3600000) / 1000),
    jti: crypto.randomUUID(), architecture: 3, gate: obj.gate,
    subject_id: obj.subject_id,
    payload_sha256: crypto.createHash('sha256')
      .update(canonical).digest('hex') };
  const encoded = Buffer.from(JSON.stringify(claims))
    .toString('base64url');
  const pub = evPair.publicKey.export({ type: 'spki', format: 'der' });
  obj.assertion = encoded + '.' + crypto.sign(null,
    Buffer.from(encoded), evPair.privateKey).toString('base64url');
  obj.public_key = pub.toString('base64url');
  process.env.GMM_EVIDENCE_TRUSTED_FINGERPRINTS =
    crypto.createHash('sha256').update(pub).digest('hex');
  return obj;
}
async function post(p, body, headers = auth) {
  const r = await realFetch(base + p, { method: 'POST', headers,
    body: JSON.stringify(body) });
  return [r.status, await r.json()];
}
function welcomeAcct() {
  return srv._collections().accounts.find((a) =>
    a.id === 'welcome-any-and-everything-banking-account');
}
function clearRailEnv() {
  for (const n of ['GMM_WELCOME_RAIL_ADAPTER',
    'GMM_OUTSIDE_DISPATCH_URL', 'GMM_OUTSIDE_DISPATCH_SIGNING_KEY',
    'GMM_WELCOME_ACH_FILE_URL', 'GMM_WELCOME_ACH_SIGNING_KEY',
    'GMM_WELCOME_NACHA_COMPANY_ID', 'UNIT_ENVIRONMENT',
    'UNIT_API_TOKEN', 'UNIT_CUSTOMER_ID', 'UNIT_DEPOSIT_ACCOUNT_ID',
    'UNIT_WEBHOOK_SECRET', 'GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST'])
    delete process.env[n];
}
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  const [st] = await post(
    '/v1/superwoman/welcome-routing-account/bind-real-numbers', {
      superwoman_authorized: true, routing_number: '011000015',
      account_number: '123456789012' });
  assert.equal(st, 200);
  welcomeAcct().balance_minor = 1000000;
});
test.after(() => { global.fetch = realFetch; server.close(); });

test('step1-2 manual default: packet-ready not submitted, authorization bound, evidence before submission refused', async () => {
  clearRailEnv();
  const before = welcomeAcct().balance_minor;
  const [st, j] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 10000,
    recipient_name: 'Dest Person', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-manual-001' });
  assert.equal(st, 200);
  assert.equal(j.submitted, false);
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(welcomeAcct().balance_minor, before - 10000);
  assert.equal(j.superwoman_authorization.authorizer, 'superwoman');
  assert.equal(j.superwoman_authorization.amount_minor, 10000);
  assert.equal(j.superwoman_authorization
    .destination_account_last4, '6777');
  const five = j.welcome_five_steps;
  assert.equal(five.step_1_outgoing_endpoint_connected.state,
    'manual_packet_only_not_submitted');
  assert.equal(five.step_2_superwoman_authorizes_executes.state,
    'authorized_bound');
  assert.equal(five.step_3_welcome_communicates_external_destination
    .state, 'packet_ready_not_submitted');
  assert.equal(five.step_4_receiving_accepts.state,
    'not_submitted_not_accepted');
  assert.equal(five.step_5_external_evidence_confirms.state,
    'pending_bound_destination_evidence');
  // Welcome role reconciliation: external bank in pathway out,
  // never a designated bank and never interface-only.
  for (const identity of [j.welcome_identity,
      srv.WELCOME_EXTERNAL_ACCOUNT_IDENTITY,
      srv.WELCOME_OUTSIDE_RECOGNITION,
      srv.SYSTEM_IDENTITY.bosses.welcome]) {
    assert.equal(identity.bank_kind, 'external_bank');
    assert.equal(identity.is_external_bank, true);
    assert.equal(identity.designated_bank, false);
    assert.equal(identity.interface_only, false);
    assert.equal(identity.pathway, 'pathway_out');
    assert.equal(identity.pathway_out, true);
    assert.equal(identity.in_pathway_out, true);
    assert.equal(identity.holds_gmm_money, true);
    assert.equal(identity.sends_to_real_world, true);
    assert.equal(identity.dispatch_authority, true);
  }
  assert.equal(srv.SYSTEM_IDENTITY.welcome_designated_bank, false);
  assert.equal(srv.SYSTEM_IDENTITY.welcome_interface_only, false);
  assert.equal(srv.SYSTEM_IDENTITY.welcome_in_pathway_out, true);
  const dispatch = srv.welcomeDispatchView({});
  assert.equal(dispatch.bank_kind, 'external_bank');
  assert.equal(dispatch.designated_bank, false);
  assert.equal(dispatch.interface_only, false);
  assert.equal(dispatch.in_pathway_out, true);
  const [est, ej] = await post(
    '/v1/superwoman/complete-out-v34/evidence', {
      superwoman_authorized: true, type: 'destination_credit',
      event_id: 'five-ev-early', record_id: j.id,
      amount_minor: 10000, account_last4: '6777',
      routing_last4: '0021',
      evidence_object: signEvidence({
        gate: 'v34_destination_credit', subject_id: j.id,
        amount_minor: 10000, account_last4: '6777',
        routing_last4: '0021', evidence_reference: 'early-1' }) });
  assert.equal(est, 409);
  assert.equal(ej.error, 'EVIDENCE_BEFORE_RAIL_SUBMISSION');
  // Conflict replay: different amount never rebinds.
  const [cst, cj] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 9999,
    recipient_name: 'Dest Person', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-manual-001' });
  assert.equal(cst, 409);
  assert.equal(cj.error, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal(welcomeAcct().balance_minor, before - 10000);
});

test('step1 explicit unit partial config blocks before reserve with exact missing names', async () => {
  clearRailEnv();
  process.env.UNIT_API_TOKEN = 'mock-token';
  const before = welcomeAcct().balance_minor;
  const recordsBefore = srv._records().length;
  const [st, j] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 5000,
    recipient_name: 'Dest Person', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-unit-partial-001' });
  assert.equal(st, 409);
  assert.equal(j.error, 'UNIT_RAIL_NOT_CONFIGURED');
  assert.ok(JSON.stringify(j).includes('UNIT_ENVIRONMENT'));
  assert.ok(!JSON.stringify(j).includes('mock-token'));
  assert.equal(welcomeAcct().balance_minor, before);
  assert.equal(srv._records().length, recordsBefore);
  clearRailEnv();
});

test('steps 3-5 generic loopback rail: bound ack accepted, bound evidence settles, journal balanced', async () => {
  clearRailEnv();
  let hits = 0;
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits++;
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ acknowledged: true,
        status: 'accepted', ack_reference: 'mock-ack-five-1',
        reference: payload.reference,
        idempotency_key: payload.idempotency_key,
        amount_minor: payload.amount_minor, currency: 'USD',
        nacha_sha256: payload.nacha_sha256 }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.GMM_OUTSIDE_DISPATCH_URL =
    'http://127.0.0.1:' + mock.address().port + '/rail';
  process.env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY = 'mock-key';
  process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST = '1';
  try {
    const [st, j] = await post('/v1/superwoman/welcome-dispatch', {
      superwoman_authorized: true, amount_minor: 20000,
      recipient_name: 'Dest Person', routing_number: '021000021',
      account_number: '444555666777',
      idempotency_key: 'five-generic-001' });
    assert.equal(st, 200);
    assert.equal(j.status, 'submitted_pending_destination_credit');
    assert.equal(j.submitted, true);
    assert.equal(j.welcome_dispatch.rail_accepted, true);
    assert.equal(j.external_settled, false);
    assert.equal(j.destination_credited_minor, 0);
    assert.equal(j.welcome_five_steps.step_4_receiving_accepts
      .state, 'rail_accepted_pending_destination_credit');
    // Unbound evidence (no trace/ack) refused.
    const [ust, uj] = await post(
      '/v1/superwoman/complete-out-v34/evidence', {
        superwoman_authorized: true, type: 'destination_credit',
        event_id: 'five-ev-unbound', record_id: j.id,
        amount_minor: 20000, account_last4: '6777',
        routing_last4: '0021',
        evidence_object: signEvidence({
          gate: 'v34_destination_credit', subject_id: j.id,
          amount_minor: 20000, account_last4: '6777',
          routing_last4: '0021', evidence_reference: 'x-1' }) });
    assert.equal(ust, 422);
    assert.match(uj.error, /EVIDENCE_NOT_BOUND/);
    const [est, ej] = await post(
      '/v1/superwoman/complete-out-v34/evidence', {
        superwoman_authorized: true, type: 'destination_credit',
        event_id: 'five-ev-bound', record_id: j.id,
        amount_minor: 20000, account_last4: '6777',
        routing_last4: '0021',
        ack_reference: 'mock-ack-five-1',
        trace_number: j.welcome_dispatch.entry_trace_number,
        nacha_sha256: j.welcome_dispatch.nacha_sha256,
        evidence_object: signEvidence({
          gate: 'v34_destination_credit', subject_id: j.id,
          amount_minor: 20000, account_last4: '6777',
          routing_last4: '0021',
          evidence_reference: 'dest-credit-five-1' }) });
    assert.equal(est, 200);
    assert.equal(ej.status, 'settled');
    assert.equal(ej.destination_credited_minor, 20000);
    assert.equal(ej.welcome_five_steps
      .step_5_external_evidence_confirms.state,
      'destination_credited_settled_bound_evidence');
    const debits = ej.journal.reduce((n, e) => n + e.debit_minor, 0);
    const credits = ej.journal.reduce(
      (n, e) => n + e.credit_minor, 0);
    assert.equal(debits, credits);
    assert.equal(hits, 1);
  } finally { mock.close(); clearRailEnv(); }
});

test('unit rail under Welcome: Pending not accepted, status Sent accepted, webhook Returned releases reserve', async () => {
  clearRailEnv();
  Object.assign(process.env, { GMM_WELCOME_RAIL_ADAPTER: 'unit_ach',
    UNIT_ENVIRONMENT: 'sandbox', UNIT_API_TOKEN: 'mock-token',
    UNIT_CUSTOMER_ID: 'cust-mock',
    UNIT_DEPOSIT_ACCOUNT_ID: 'dep-mock',
    UNIT_WEBHOOK_SECRET: 'mock-webhook-secret' });
  unitPaymentStatus = 'Pending'; unitHits = [];
  const before = welcomeAcct().balance_minor;
  const [st, j] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 7000,
    recipient_name: 'Dest Person', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-unit-001' });
  assert.equal(st, 200);
  assert.equal(j.status, 'submitted_pending_rail_acceptance');
  assert.equal(j.welcome_dispatch.rail_adapter, 'unit_ach');
  assert.equal(j.welcome_dispatch.rail_under_welcome, true);
  assert.equal(j.welcome_dispatch.rail_accepted, false);
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(welcomeAcct().balance_minor, before - 7000);
  assert.ok(!JSON.stringify(j).includes('mock-token'));
  unitPaymentStatus = 'Sent';
  const [sst, sj] = await post(
    '/v1/superwoman/welcome-send-out/status',
    { idempotency_key: 'five-unit-001' });
  assert.equal(sst, 200);
  assert.equal(sj.status, 'submitted_pending_destination_credit');
  assert.equal(sj.welcome_dispatch.rail_accepted, true);
  assert.equal(sj.external_settled, false);
  // Webhook: bad signature refused, signed Returned releases exact.
  const payload = JSON.stringify({ data: [{ id: 'evt-unit-1',
    type: 'event', attributes: { eventType: 'payment.returned',
      status: 'Returned', amount: 7000 },
    relationships: { payment: { data: { id: 'pay-mock-1' } } } }] });
  let r = await realFetch(base +
    '/v1/superwoman/welcome-unit-webhook', { method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'x-unit-signature': 'bad' }, body: payload });
  assert.equal(r.status, 401);
  const sig = crypto.createHmac('sha1', 'mock-webhook-secret')
    .update(payload).digest('base64');
  r = await realFetch(base + '/v1/superwoman/welcome-unit-webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
        'x-unit-signature': sig }, body: payload });
  assert.equal(r.status, 200);
  const wj = await r.json();
  assert.equal(wj.applied, true);
  assert.equal(wj.results[0].status, 'returned_reserve_released');
  assert.equal(welcomeAcct().balance_minor, before);
  r = await realFetch(base + '/v1/superwoman/welcome-unit-webhook',
    { method: 'POST', headers: { 'Content-Type': 'application/json',
        'x-unit-signature': sig }, body: payload });
  const dup = await r.json();
  assert.equal(dup.results[0].duplicate, true);
  assert.equal(welcomeAcct().balance_minor, before);
  clearRailEnv();
});

test('ach_nacha_https placeholder company ID blocks before reserve; real ID + loopback file ack accepted', async () => {
  clearRailEnv();
  process.env.GMM_WELCOME_RAIL_ADAPTER = 'ach_nacha_https';
  process.env.GMM_WELCOME_ACH_FILE_URL =
    'https://odfi.example/nacha';
  process.env.GMM_WELCOME_ACH_SIGNING_KEY = 'mock-key';
  const before = welcomeAcct().balance_minor;
  const recordsBefore = srv._records().length;
  let [st, j] = await post('/v1/superwoman/welcome-send-out', {
    superwoman_authorized: true, amount_minor: 3000,
    recipient_name: 'Dest Person', routing_number: '021000021',
    account_number: '444555666777',
    idempotency_key: 'five-ach-placeholder-001' });
  assert.equal(st, 409);
  assert.equal(j.error,
    'GMM_WELCOME_NACHA_COMPANY_ID_NOT_CONFIGURED_OR_PLACEHOLDER');
  assert.equal(welcomeAcct().balance_minor, before);
  assert.equal(srv._records().length, recordsBefore);
  let fileBody = '';
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      fileBody = Buffer.concat(chunks).toString();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ acknowledged: true,
        status: 'accepted', ack_reference: 'mock-ach-ack-1',
        reference: req.headers['x-gmm-dispatch-reference'],
        amount_minor: Number(
          req.headers['x-gmm-dispatch-amount-minor']),
        currency: 'USD',
        nacha_sha256: req.headers['x-gmm-dispatch-nacha-sha256'] }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.GMM_WELCOME_ACH_FILE_URL =
    'http://127.0.0.1:' + mock.address().port + '/nacha';
  process.env.GMM_WELCOME_NACHA_COMPANY_ID = '123456789';
  process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST = '1';
  try {
    [st, j] = await post('/v1/superwoman/welcome-send-out', {
      superwoman_authorized: true, amount_minor: 3000,
      recipient_name: 'Dest Person', routing_number: '021000021',
      account_number: '444555666777',
      idempotency_key: 'five-ach-file-001' });
    assert.equal(st, 200);
    assert.equal(j.welcome_dispatch.rail_accepted, true);
    assert.equal(j.external_settled, false);
    assert.ok(fileBody.split('\n').every(
      (l) => !l || l.length === 94));
    assert.ok(fileBody.includes('123456789'));
  } finally { mock.close(); clearRailEnv(); }
});

test('outcome unknown holds exact, replay never blind-reposts', async () => {
  clearRailEnv();
  let hits = 0;
  const mock = http.createServer((req) => {
    hits++;
    req.socket.destroy();
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.GMM_OUTSIDE_DISPATCH_URL =
    'http://127.0.0.1:' + mock.address().port + '/rail';
  process.env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY = 'mock-key';
  process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST = '1';
  try {
    const body = { superwoman_authorized: true, amount_minor: 4000,
      recipient_name: 'Dest Person', routing_number: '021000021',
      account_number: '444555666777',
      idempotency_key: 'five-unknown-001' };
    const [st, j] = await post(
      '/v1/superwoman/welcome-dispatch', body);
    assert.equal(st, 409);
    assert.equal(j.error, 'DISPATCH_NETWORK_OUTCOME_UNKNOWN');
    assert.equal(j.submitted, false);
    assert.equal(j.external_settled, false);
    assert.equal(j.destination_credited_minor, 0);
    const [st2, j2] = await post(
      '/v1/superwoman/welcome-dispatch', body);
    assert.equal(st2, 409);
    assert.equal(j2.error,
      'WELCOME_DISPATCH_OUTCOME_UNKNOWN_HOLD_EXACT');
    assert.equal(hits, 1);
  } finally { mock.close(); clearRailEnv(); }
});
