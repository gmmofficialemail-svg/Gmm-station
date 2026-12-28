'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BODY_ARCHITECTURES, armsView, armCycleState,
  circulationStuck, circulationView } =
  require('../welcome-circulation.js');

test('all 31 architectures placed in the body, wired to brain and heart', () => {
  assert.equal(BODY_ARCHITECTURES.length, 31);
  assert.equal(new Set(BODY_ARCHITECTURES.map((a) => a.id)).size, 31);
  for (const a of BODY_ARCHITECTURES) {
    assert.ok(['brain', 'heart', 'organs', 'arms', 'skin']
      .includes(a.place), a.id);
    assert.ok(a.connected_to.length >= 2, a.id);
    assert.equal(a.under, 'Superwoman');
  }
  const view = circulationView({ records: [] });
  assert.equal(view.architectures_total, 31);
  assert.equal(view.brain.who, 'Superwoman');
  assert.equal(view.brain.access, 'pin_not_sign_in');
  assert.match(view.heart.outside, /external bank/);
  assert.deepEqual(view.rails, ['gmm', 'superwoman', 'welcome']);
  assert.equal(view.registries.counts_summed, false);
  assert.ok(BODY_ARCHITECTURES.every((a) => a.activated === false
    && a.recognized === false));
  assert.equal(view.skin.builder_words_on_app, false);
});

test('arms: 14 workers, 90 grab / 90 rest, staggered so circulation never stops', () => {
  for (const hour of [0, 3, 7, 12, 18, 23]) {
    const at = new Date(Date.UTC(2026, 11, 26, hour, 15));
    const arms = armsView(at);
    assert.equal(arms.workers_remaining, 14);
    assert.equal(arms.stations_original, 15);
    assert.equal(arms.station_mappings_preserved, 15);
    assert.equal(arms.converted_to_welcome, 1);
    assert.equal(arms.arms.length, 14);
    assert.ok(arms.collecting_now >= 5, 'some arms always collecting');
    assert.ok(arms.resting_now >= 5, 'some arms always resting');
    assert.equal(arms.collecting_now + arms.resting_now, 14);
  }
  const one = armCycleState(0, new Date(Date.UTC(2026, 11, 26, 0, 0)));
  assert.equal(one.collect_minutes, 90);
  assert.equal(one.rest_minutes, 90);
  assert.equal(one.collects_to, 'gmm');
  assert.match(one.credit_rule, /bound_evidence_only/);
});

test('nothing stuck silently: non-terminal records surfaced with exact next step', () => {
  const at = new Date(Date.UTC(2026, 11, 26, 12, 0));
  const stuck = circulationStuck([
    { id: 'a', status: 'processing', amount_minor: 50000,
      created_at: '2026-12-26T10:00:00Z' },
    { id: 'b', status: 'settled', amount_minor: 100,
      external_settled: true, bound_evidence: {} },
    { id: 'c', status: 'failed', amount_minor: 100 },
  ], at);
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].id, 'a');
  assert.equal(stuck[0].age_minutes, 120);
  assert.match(stuck[0].exact_next_step, /rail/);
});

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v45-')), 'data.json');
const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('v45 live wiring: root circulation summary, auth-gated endpoint, normal app', async () => {
  const root = await (await fetch(base + '/', { headers:
    { Authorization: 'Bearer test-identity-value' } })).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(root.circulation.architectures_placed, 31);
  assert.equal(root.circulation.station_mappings_preserved, 15);
  assert.equal(root.circulation.arms_workers_remaining, 14);
  assert.ok(root.circulation.arms_collecting_now >= 5);
  const unauth = await fetch(base + '/v1/superwoman/circulation');
  assert.ok([401, 403].includes(unauth.status));
  const dash = await (await fetch(base + '/superwoman/dashboard')).text();
  assert.match(dash, /Cash balance/);
  assert.doesNotMatch(dash, /Sign-in/i);
  assert.doesNotMatch(dash, /circulation|organs|guts/i);
});
