'use strict';
/* PIN first-set (register) and change, as the Android app calls them.
 * Local only, no money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-pinreg-')), 'data.json');
delete process.env.GMM_OWNER_PIN_HASH;
delete process.env.GMM_OWNER_PIN;

const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

async function post(p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(base + p, { method: 'POST', headers,
    body: JSON.stringify(body) });
  return [r.status, await r.json()];
}

test('app flow: unlock says PIN_NOT_SET, register, then unlock and change', async () => {
  let [s, b] = await post('/v1/superwoman/pin-unlock', { pin: '1357' });
  assert.equal(s, 503); assert.equal(b.error, 'PIN_NOT_SET');

  [s, b] = await post('/v1/superwoman/pin-register', { pin: '12' });
  assert.equal(s, 422); assert.equal(b.error, 'PIN_INVALID');

  [s, b] = await post('/v1/superwoman/pin-register', { pin: '1357' });
  assert.equal(s, 201); assert.equal(b.registered, true);
  assert.ok(b.session_token);
  const saved = JSON.parse(fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8'));
  assert.ok(saved.owner_pin.pin_hash.startsWith('scrypt$'));
  assert.ok(!JSON.stringify(saved).includes('"1357"'));

  [s, b] = await post('/v1/superwoman/pin-register', { pin: '2468' });
  assert.equal(s, 409); assert.equal(b.error, 'PIN_ALREADY_SET');

  [s, b] = await post('/v1/superwoman/pin-unlock', { pin: '1357' });
  assert.equal(s, 200); assert.ok(b.session_token);
  const token = b.session_token;

  [s, b] = await post('/v1/superwoman/pin-change',
    { current_pin: '1357', new_pin: '8642' });
  assert.equal(s, 401);

  [s, b] = await post('/v1/superwoman/pin-change',
    { current_pin: '0000', new_pin: '8642' }, token);
  assert.equal(s, 401); assert.equal(b.error, 'PIN_NOT_ACCEPTED');

  [s, b] = await post('/v1/superwoman/pin-change',
    { current_pin: '1357', new_pin: '8642' }, token);
  assert.equal(s, 200); assert.equal(b.changed, true); assert.ok(b.session_token);

  [s, b] = await post('/v1/superwoman/pin-unlock', { pin: '1357' });
  assert.equal(s, 401);
  [s, b] = await post('/v1/superwoman/pin-unlock', { pin: '8642' });
  assert.equal(s, 200);
});
