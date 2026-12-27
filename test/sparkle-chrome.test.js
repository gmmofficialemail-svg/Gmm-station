'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v44-')), 'data.json');
const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());
test('v44 sparkle chrome, saved people, PIN not sign-in', async () => {
  const root = await (await fetch(base + '/')).json();
  assert.equal(root.build, 'gmm-architecture-carrier-settlement-v60');
  for (const page of ['/superwoman/dashboard', '/superwoman/send']) {
    const html = await (await fetch(base + page)).text();
    assert.match(html, /chromeshine/);
    assert.match(html, /Enter PIN/);
    assert.doesNotMatch(html, /Sign-in/i);
  }
  const dash = await (await fetch(base + '/superwoman/dashboard')).text();
  assert.match(dash, /Cash balance/);
  assert.match(dash, /Save this person/);
  const send = await (await fetch(base + '/superwoman/send')).text();
  assert.match(send, /Save this person/);
  assert.match(send, /Send now/);
});
