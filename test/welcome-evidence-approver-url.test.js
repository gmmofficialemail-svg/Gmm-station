'use strict';
/* External evidence verifier is not provisioned; local keys cannot impersonate it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v48-')), 'data.json');
const salt = crypto.randomBytes(16);
process.env.GMM_OWNER_PIN_HASH = 'scrypt$' + salt.toString('base64') +
  '$' + crypto.scryptSync('2468', salt, 32).toString('base64');
delete process.env.GMM_OWNER_PIN;
delete process.env.GMM_WELCOME_EVIDENCE_APPROVER_URL;

const srv = require('../server.js');
const { server } = srv;
let base;
let auth;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(r.status, 200);
  const body = await r.json();
  auth = { Authorization: 'Bearer ' + body.session_token,
    'Content-Type': 'application/json' };
});
test.after(() => { server.closeAllConnections?.(); server.close(); });

test('no in-app key is represented as an independent external approver', async () => {
  const view = srv.welcomeEvidenceApproverView();
  assert.equal(view.configured, false);
  assert.equal(view.role, 'not_configured');
  assert.equal(view.public_key, null);
  assert.equal(view.signer_fingerprint, null);
  assert.equal(srv.evidenceObjectGateView()
    .welcome_evidence_approver_url_configured, false);
  assert.equal(srv.evidenceObjectGateView().status,
    'independent_external_evidence_verifier_not_configured');
  assert.throws(() => srv.signWelcomeEvidenceObject({
    gate: 'v34_destination_credit', subject_id: 'rec-1',
    amount_minor: 5000, account_last4: '6789',
    evidence_reference: 'credit-1' }),
    /INDEPENDENT_EXTERNAL_EVIDENCE_VERIFIER_NOT_CONFIGURED/);
  const r = await fetch(base + '/v1/welcome/evidence-approver');
  assert.equal(r.status, 410);
  assert.equal((await r.json()).error,
    'INDEPENDENT_EXTERNAL_EVIDENCE_VERIFIER_NOT_CONFIGURED');
});

test('external evidence endpoint refuses self-certification and never settles', async () => {
  const before = srv._records().map((r) => ({
    id: r.id, status: r.status,
    settled: r.external_settled,
    credited: r.destination_credited_minor
  }));
  const r = await fetch(base + '/v1/superwoman/complete-out-v34/evidence', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ superwoman_authorized: true,
      type: 'destination_credit', event_id: 'self-cert-1',
      record_id: 'missing', evidence_reference: 'typed-reference' }) });
  assert.equal(r.status, 409);
  const body = await r.json();
  assert.equal(body.error,
    'INDEPENDENT_EXTERNAL_EVIDENCE_VERIFIER_NOT_CONFIGURED');
  assert.equal(body.applied, false);
  assert.equal(body.external_settled, false);
  assert.equal(body.destination_credited_minor, 0);
  assert.deepEqual(srv._records().map((r) => ({
    id: r.id, status: r.status,
    settled: r.external_settled,
    credited: r.destination_credited_minor
  })), before);
});
