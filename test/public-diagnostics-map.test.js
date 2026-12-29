'use strict';
/* Map slots 13/20: public health minimal, private diagnostics
 * authorized. Root unauthenticated = service/status/build only;
 * detailed readiness requires workload identity or PIN session.
 * /healthz stays { ok: true } for Render healthCheckPath. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-pub-')), 'data.json');
const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('public root and healthz are minimal', async () => {
  const health = await (await fetch(base + '/healthz')).json();
  assert.deepEqual(health, { ok: true });
  for (const headers of [{},
      { Authorization: 'Bearer wrong-value' }]) {
    const root = await (await fetch(base + '/', { headers })).json();
    assert.deepEqual(Object.keys(root).sort(),
      ['build', 'service', 'status']);
    assert.equal(root.status, 'ok');
    const text = JSON.stringify(root);
    for (const leak of ['readiness', 'persistence', 'blocker',
        'app_download', 'NOT_READY', 'missing_env'])
      assert.ok(!text.includes(leak), leak);
  }
});

test('authorized root keeps detailed readiness', async () => {
  const root = await (await fetch(base + '/', { headers:
    { Authorization: 'Bearer test-identity-value' } })).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  assert.ok(root.readiness);
  assert.equal(root.readiness.ready_to_send_outside, false);
  assert.ok(root.persistence);
  assert.equal(root.circulation.station_mappings_preserved, 15);
  assert.equal(root.circulation.arms_workers_remaining, 14);
});
