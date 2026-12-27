'use strict';
/* Station app download serves latest 1051, not old 1049. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-dl-')), 'data.json');
const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());
test('authorized root advertises 1051 and download bytes match sha256', async () => {
  const root = await (await fetch(base + '/', { headers:
    { Authorization: 'Bearer test-identity-value' } })).json();
  assert.equal(root.app_download.version, 1051);
  assert.equal(root.app_download.url, '/download/superwoman-gmm-1051.apk');
  const r = await fetch(base + root.app_download.url);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-apk-version'), '1051');
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'),
    root.app_download.sha256);
  const alias = await fetch(base + '/download/gmm-app.apk',
    { method: 'HEAD' });
  assert.equal(alias.headers.get('x-apk-version'), '1051');
});
