import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_GMM_ARCHITECTURES, GMM_SUPPLEMENTAL_ARCHITECTURES,
  assertAllArchitectureCoverage, architecturePlacement,
  architectureRegistryReport, SLOT_CATEGORIES,
} from '../src/architecture-manifest.js';

test('31 counted architectures, supplemental components distinct and uncounted', () => {
  assert.equal(assertAllArchitectureCoverage().length, 31);
  assert.deepEqual(ALL_GMM_ARCHITECTURES.map(a => a.id),
    Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0')));
  const counted = new Set(ALL_GMM_ARCHITECTURES.map(a => a.id));
  for (const c of GMM_SUPPLEMENTAL_ARCHITECTURES) {
    assert.equal(c.counted_as_architecture, false);
    assert.ok(!counted.has(c.id), `collision ${c.id}`);
  }
  assert.equal(Object.keys(SLOT_CATEGORIES).length, 31);
});

test('registry entries are represented, never configured/recognized/activated', () => {
  for (const a of ALL_GMM_ARCHITECTURES) {
    assert.equal(a.configured, false, a.id);
    assert.equal(a.recognized, false, a.id);
    assert.equal(a.activated, false, a.id);
    assert.equal(a.evidence_state, 'registered_not_externally_verified', a.id);
    assert.ok(!/\b(increase|paypal|unit|stripe)\b/i.test(`${a.name} ${a.module} ${a.category}`), a.id);
  }
  const placement = architecturePlacement();
  assert.equal(placement.length, 31);
  assert.ok(placement.every(x => x.activated === false && x.recognized === false));
  const report = architectureRegistryReport();
  assert.equal(report.architectures_total, 31);
  assert.deepEqual([...report.rails], ['gmm', 'superwoman', 'welcome']);
  assert.equal(report.third_parties, false);
  assert.equal(report.activated, 0);
  const arch15 = ALL_GMM_ARCHITECTURES.find(a => a.id === '15');
  assert.match(arch15.name, /14 arms/);
  assert.match(arch15.name, /1 converted to Welcome/);
});
