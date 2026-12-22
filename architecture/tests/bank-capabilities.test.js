import test from 'node:test';
import assert from 'node:assert/strict';
import { GMM_BANK_CAPABILITIES, bankCapabilityReport } from '../src/bank-capabilities.js';

test('120 bank capabilities coded under 31, outside doors not fake-activated', () => {
  assert.equal(GMM_BANK_CAPABILITIES.length, 120);
  assert.equal(GMM_BANK_CAPABILITIES[28].name, 'Manual external payment submission');
  const r = bankCapabilityReport({ gatewayWired: true, deployed: true, doors: {
    venmo: { configured: true, activated: false, missing: ['venmo_destination_endpoint_not_configured'] } } });
  assert.equal(r.capabilities_total, 120);
  assert.equal(r.coded, 120);
  assert.equal(r.deployed, 120);
  assert.equal(r.sections.length, 9);
  assert.equal(r.capabilities.find(c => c.id === 43).activated, true);
  assert.equal(r.capabilities.find(c => c.id === 37).activated, false);
  assert.equal(r.capabilities.find(c => c.id === 29).activated, false);
  assert.ok(r.activated < 120);
});
