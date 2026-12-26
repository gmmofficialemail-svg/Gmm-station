import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  signEvidenceObject, verifyEvidenceObject,
  welcomeEvidenceApproverUrl, evidenceObjectGateReport,
} from '../src/evidence-object.js';

const approver = 'welcome-to-any-and-everything-banking';
const fields = {
  gate: 'welcome_recognized_settlement_access',
  subject_id: 'welcome_to_any_and_everything_banking',
  amount_minor: null, account_last4: '4321', routing_last4: '0015',
  evidence_reference: 'odfi-agreement-1', settlement_kind: 'odfi_agreement',
};
const expected = { gate: fields.gate, subject_id: fields.subject_id,
  account_last4: '4321', routing_last4: '0015',
  settlement_kind: 'odfi_agreement' };

test('v48 Welcome approver signed evidence verifies, binding enforced', () => {
  const keyPair = generateKeyPairSync('ed25519');
  const obj = signEvidenceObject(fields, { approverId: approver, keyPair });
  const trusted = obj.signer_fingerprint;
  const v = verifyEvidenceObject(obj, expected,
    { welcomeApproverFingerprint: trusted });
  assert.equal(v.signed_evidence_verified, true);
  assert.equal(v.evidence_reference, 'odfi-agreement-1');
  // Wrong gate / subject / last4 / amount never verify.
  assert.equal(verifyEvidenceObject(obj, { ...expected, gate: 'x' },
    { welcomeApproverFingerprint: trusted }), null);
  assert.equal(verifyEvidenceObject(obj, { ...expected, account_last4: '9999' },
    { welcomeApproverFingerprint: trusted }), null);
  assert.equal(verifyEvidenceObject(obj, { ...expected, amount_minor: 100 },
    { welcomeApproverFingerprint: trusted }), null);
  // Tampered payload breaks the hash binding.
  assert.equal(verifyEvidenceObject(
    { ...obj, evidence_reference: 'invented-2' }, expected,
    { welcomeApproverFingerprint: trusted }), null);
});

test('v48 no Welcome approver URL/key and wrong fingerprint fail closed', () => {
  const obj = signEvidenceObject(fields, { approverId: approver });
  assert.equal(verifyEvidenceObject(obj, expected, {}), null);
  assert.equal(verifyEvidenceObject(obj, expected,
    { welcomeApproverFingerprint: '0'.repeat(64) }), null);
  assert.equal(evidenceObjectGateReport({}).status,
    'pending_welcome_evidence_approver_url');
  assert.equal(evidenceObjectGateReport({}).allowlist_used, false);
  assert.equal(welcomeEvidenceApproverUrl({}).url_path,
    '/v1/welcome/evidence-approver');
  assert.equal(welcomeEvidenceApproverUrl({
    GMM_WELCOME_EVIDENCE_APPROVER_URL:
      'https://welcome.example/evidence-approver' }).url_valid, true);
});

test('v48 self-approval and expired evidence rejected; string ref is not evidence', () => {
  for (const bad of ['gmm', 'superwoman', 'lilith', 'builder',
      'external-approver-1']) {
    const obj = signEvidenceObject(fields, { approverId: bad });
    assert.equal(verifyEvidenceObject(obj, expected,
      { welcomeApproverFingerprint: obj.signer_fingerprint }), null, bad);
  }
  const expired = signEvidenceObject(fields, {
    approverId: approver, clock: () => Date.now() - 2 * 60 * 60 * 1000,
    ttlMs: 60 * 60 * 1000 });
  assert.equal(verifyEvidenceObject(expired, expected,
    { welcomeApproverFingerprint: expired.signer_fingerprint }), null);
  assert.equal(verifyEvidenceObject('odfi-agreement-1', expected,
    { welcomeApproverFingerprint: 'a'.repeat(64) }), null);
  assert.equal(verifyEvidenceObject(
    { evidence_reference: 'odfi-agreement-1' }, expected,
    { welcomeApproverFingerprint: 'a'.repeat(64) }), null);
});
