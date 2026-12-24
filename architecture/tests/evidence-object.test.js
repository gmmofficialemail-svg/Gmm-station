import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  signEvidenceObject, verifyEvidenceObject,
  parseTrustedEvidenceFingerprints, evidenceObjectGateReport,
} from '../src/evidence-object.js';

const approver = 'external-approver-1';
const fields = {
  gate: 'welcome_recognized_settlement_access',
  subject_id: 'welcome_to_any_and_everything_banking',
  amount_minor: null, account_last4: '4321', routing_last4: '0015',
  evidence_reference: 'odfi-agreement-1', settlement_kind: 'odfi_agreement',
};
const expected = { gate: fields.gate, subject_id: fields.subject_id,
  account_last4: '4321', routing_last4: '0015',
  settlement_kind: 'odfi_agreement' };

test('v31 signed evidence object: trusted signer verifies, binding enforced', () => {
  const keyPair = generateKeyPairSync('ed25519');
  const obj = signEvidenceObject(fields, { approverId: approver, keyPair });
  const trusted = [obj.signer_fingerprint];
  const v = verifyEvidenceObject(obj, expected, { trustedFingerprints: trusted });
  assert.equal(v.signed_evidence_verified, true);
  assert.equal(v.evidence_reference, 'odfi-agreement-1');
  // Wrong gate / subject / last4 / amount never verify.
  assert.equal(verifyEvidenceObject(obj, { ...expected, gate: 'x' },
    { trustedFingerprints: trusted }), null);
  assert.equal(verifyEvidenceObject(obj, { ...expected, account_last4: '9999' },
    { trustedFingerprints: trusted }), null);
  assert.equal(verifyEvidenceObject(obj, { ...expected, amount_minor: 100 },
    { trustedFingerprints: trusted }), null);
  // Tampered payload breaks the hash binding.
  assert.equal(verifyEvidenceObject(
    { ...obj, evidence_reference: 'invented-2' }, expected,
    { trustedFingerprints: trusted }), null);
});

test('v31 empty allowlist and untrusted signer fail closed (pending)', () => {
  const obj = signEvidenceObject(fields, { approverId: approver });
  assert.equal(verifyEvidenceObject(obj, expected,
    { trustedFingerprints: [] }), null);
  assert.equal(verifyEvidenceObject(obj, expected,
    { trustedFingerprints: ['0'.repeat(64)] }), null);
  assert.equal(evidenceObjectGateReport({}).status,
    'pending_trusted_fingerprint_allowlist_empty');
  assert.deepEqual(parseTrustedEvidenceFingerprints(
    { GMM_EVIDENCE_TRUSTED_FINGERPRINTS: 'zz,' + 'a'.repeat(64) }),
    ['a'.repeat(64)]);
});

test('v31 self-approval and expired evidence rejected; string ref is not evidence', () => {
  for (const bad of ['gmm', 'superwoman', 'welcome',
      'welcome_to_any_and_everything_banking']) {
    const obj = signEvidenceObject(fields, { approverId: bad });
    assert.equal(verifyEvidenceObject(obj, expected,
      { trustedFingerprints: [obj.signer_fingerprint] }), null, bad);
  }
  const expired = signEvidenceObject(fields, {
    approverId: approver, clock: () => Date.now() - 2 * 60 * 60 * 1000,
    ttlMs: 60 * 60 * 1000 });
  assert.equal(verifyEvidenceObject(expired, expected,
    { trustedFingerprints: [expired.signer_fingerprint] }), null);
  assert.equal(verifyEvidenceObject('odfi-agreement-1', expected,
    { trustedFingerprints: ['a'.repeat(64)] }), null);
  assert.equal(verifyEvidenceObject(
    { evidence_reference: 'odfi-agreement-1' }, expected,
    { trustedFingerprints: ['a'.repeat(64)] }), null);
});
