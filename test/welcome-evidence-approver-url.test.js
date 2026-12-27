'use strict';
/* v48: Welcome is the external approver. Evidence goes off the
 * URL, not an allowlist. Local/mocked only, no money. */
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
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

async function unlock() {
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  return [r.status, await r.json()];
}

test('approver URL pending before PIN unlock, no allowlist gate', async () => {
  const r = await fetch(base + '/v1/welcome/evidence-approver');
  assert.equal(r.status, 404);
  const j = await r.json();
  assert.equal(j.error, 'WELCOME_EVIDENCE_APPROVER_NOT_CONFIGURED');
  assert.equal(j.approver_id,
    'welcome-to-any-and-everything-banking');
  assert.equal(j.role, 'external_bank');
  assert.equal(j.allowlist_used, false);
  const gate = srv.evidenceObjectGateView();
  assert.equal(gate.status, 'pending_welcome_evidence_approver_url');
  assert.equal(gate.welcome_evidence_approver_url_configured, false);
  const pf = srv.v36Preflight();
  assert.ok(pf.blocker_gates.includes(
    'welcome_evidence_approver_url_not_configured'));
  assert.ok(!pf.blocker_gates.some((g) => g.includes('allowlist')));
});

test('PIN unlock generates Welcome approver inside, URL serves fingerprint, idempotent', async () => {
  const [status, body] = await unlock();
  assert.equal(status, 200);
  assert.equal(body.build, 'gmm-architecture-carrier-settlement-v60');
  const approver = body.welcome_evidence_approver;
  assert.equal(approver.configured, true);
  assert.equal(approver.approver_id,
    'welcome-to-any-and-everything-banking');
  assert.equal(approver.role, 'external_bank');
  assert.equal(approver.url_path, '/v1/welcome/evidence-approver');
  assert.match(approver.signer_fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(approver.private_key_returned, false);
  assert.ok(!JSON.stringify(body).includes('PRIVATE KEY'));

  const r = await fetch(base + '/v1/welcome/evidence-approver');
  assert.equal(r.status, 200);
  const served = await r.json();
  assert.equal(served.signer_fingerprint,
    approver.signer_fingerprint);
  assert.equal(served.public_key, approver.public_key);
  assert.equal(
    crypto.createHash('sha256')
      .update(Buffer.from(served.public_key, 'base64url'))
      .digest('hex'),
    served.signer_fingerprint);
  assert.ok(!JSON.stringify(served).includes('PRIVATE KEY'));

  // Second unlock: same fingerprint, never silently replaced.
  const [, again] = await unlock();
  assert.equal(again.welcome_evidence_approver.signer_fingerprint,
    approver.signer_fingerprint);

  // Private key encrypted at rest, never plaintext in state file.
  const stored = fs.readFileSync(
    process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes('PRIVATE KEY'));
  assert.ok(stored.includes('evidence_approver'));

  // Readiness: allowlist blocker gone, URL gate cleared.
  const pf = srv.v36Preflight();
  assert.ok(!pf.blocker_gates.includes(
    'welcome_evidence_approver_url_not_configured'));
  assert.ok(!pf.blocker_gates.some((g) => g.includes('allowlist')));
  assert.equal(pf.checks.welcome_evidence_approver_url_configured,
    true);
});

test('Welcome-signed bound evidence verifies; self/tampered rejected', () => {
  assert.throws(() => srv.signWelcomeEvidenceObject({
    gate: 'destination_credit', subject_id: 'rec-1',
    amount_minor: 5000, account_last4: '6789',
    evidence_reference: 'credit-1' }, {}),
    /REQUIRES_EVIDENCED_FACT/);
  const obj = srv.signWelcomeEvidenceObject({
    gate: 'destination_credit', subject_id: 'rec-1',
    amount_minor: 5000, account_last4: '6789',
    evidence_reference: 'credit-1' },
    { destination_credit_evidenced: true });
  const verified = srv.verifyEvidenceObject(obj, {
    gate: 'destination_credit', subject_id: 'rec-1',
    amount_minor: 5000, account_last4: '6789' });
  assert.equal(verified.signed_evidence_verified, true);
  assert.equal(verified.approver_id,
    'welcome-to-any-and-everything-banking');
  // Tampered bound field rejected.
  assert.equal(srv.verifyEvidenceObject(
    { ...obj, evidence_reference: 'invented-1' }, {}), null);
  assert.equal(srv.verifyEvidenceObject(
    { ...obj, amount_minor: 9999 }, {}), null);
  // GMM/Superwoman/Lilith/builder approver identity rejected even
  // carrying Welcome's signature material.
  for (const bad of ['gmm', 'superwoman', 'lilith', 'builder',
      'external-approver-1']) {
    assert.equal(srv.verifyEvidenceObject(
      { ...obj, approver_id: bad }, {}), null, bad);
  }
});
