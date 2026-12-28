import test from 'node:test';
import assert from 'node:assert/strict';
import { CAPABILITY_120_MAP, assertCapability120Coverage, capability120Report }
  from '../src/capability-map-120.js';

test('120 map: multiple placements, GMM/Superwoman/Welcome/destination sources only', () => {
  const coverage = assertCapability120Coverage();
  assert.equal(coverage.total, 120);
  assert.ok(coverage.multi_placement >= 100);
  for (const c of CAPABILITY_120_MAP) {
    assert.ok(c.placements.length >= 2, `#${c.id}`);
    assert.ok(c.sources.every(s => ['gmm', 'superwoman', 'welcome', 'destination'].includes(s)), `#${c.id}`);
    assert.equal(c.activated, false, `#${c.id}`);
    assert.equal(c.recognized, false, `#${c.id}`);
    assert.ok(!/paypal|increase/i.test(JSON.stringify(c.placements)), `#${c.id}`);
  }
});

test('120 report honest by default; env and legacy third-party inputs activate nothing', () => {
  const report = capability120Report({ env: { PAYPAL_CLIENT_ID: 'x' }, paypalActivated: true, increaseActivated: true });
  assert.equal(report.total, 120);
  assert.equal(report.architectures_total, 31);
  assert.equal(report.activated_bound_evidence, 0);
  assert.equal(report.legacy_third_party_inputs_ignored, true);
  assert.equal(report.architecture_15_workers_money_in.workers_remaining, 14);
  assert.equal(report.architecture_15_workers_money_in.converted_to_welcome, 1);
  assert.ok(report.architecture_02_no_payment_processor.placements >= 50);
  assert.ok(report.architecture_03_no_static_keys.placements >= 50);
  const dest = Object.fromEntries(report.destinations_36_43.map(d => [d.id, d]));
  for (const id of [36, 37, 38, 39, 40, 41, 42]) {
    assert.equal(dest[id].state, 'represented_not_operational', `#${id}`);
    assert.equal(dest[id].activated, false, `#${id}`);
  }
  assert.equal(dest[43].state, 'represented_internal_gmm_account');
});

test('120 report activates destination only on bound recognition door evidence', () => {
  const report = capability120Report({ doors: {
    venmo: { configured: true, activated: true, recognition_verified: true, missing: [] },
  } });
  const venmo = report.capabilities.find(c => c.id === 37);
  assert.equal(venmo.activated, true);
  assert.equal(venmo.state, 'activated_bound_evidence');
});
