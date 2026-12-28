import test from 'node:test';
import assert from 'node:assert/strict';
import { GMM_BANK_CAPABILITIES, bankCapabilityReport } from '../src/bank-capabilities.js';

test('120 bank capabilities represented under 31, nothing fake-configured/activated', () => {
  assert.equal(GMM_BANK_CAPABILITIES.length, 120);
  assert.equal(GMM_BANK_CAPABILITIES[28].name, 'Manual external payment submission');
  // Caller assertions (gateway wired / deployed) never configure or activate.
  const r = bankCapabilityReport({ gatewayWired: true, deployed: true, doors: {
    venmo: { configured: true, activated: false, missing: ['venmo_destination_endpoint_not_configured'] } } });
  assert.equal(r.capabilities_total, 120);
  assert.equal(r.architectures_total, 31);
  assert.deepEqual([...r.rails], ['gmm', 'superwoman', 'welcome']);
  assert.equal(r.third_parties, false);
  assert.equal(r.coded, 120);
  assert.equal(r.deployed, 0);
  assert.equal(r.deployed_asserted_by_caller, true);
  assert.equal(r.activated, 0);
  assert.equal(r.recognized, 0);
  assert.equal(r.capabilities.find(c => c.id === 43).activated, false);
  assert.equal(r.capabilities.find(c => c.id === 37).configured, true);
  assert.equal(r.capabilities.find(c => c.id === 37).activated, false);
  assert.equal(r.capabilities.find(c => c.id === 29).activated, false);
  assert.equal(r.sections.length, 9);
});

test('activation only on bound recognition evidence in door report', () => {
  const r = bankCapabilityReport({ doors: {
    venmo: { configured: true, activated: true, recognition_verified: true, missing: [] },
    bank: { configured: true, activated: true, recognition_verified: false, missing: [] },
  } });
  assert.equal(r.capabilities.find(c => c.id === 37).activated, true);
  assert.equal(r.capabilities.find(c => c.id === 36).activated, false);
});
