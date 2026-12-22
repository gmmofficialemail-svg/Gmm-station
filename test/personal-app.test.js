'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const app = require('../personal-app');

// Test-only PIN, set in test env. Lilith's real PIN is set by her in
// Render and never appears in code, chat, or logs.
const TEST_ENV = {
  GMM_APP_PIN: '135790',
  GMM_APP_SESSION_SECRET: 'test-session-secret-not-a-real-secret',
};

function startServer(env = TEST_ENV) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const readBody = () => new Promise((resolve) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => resolve(data));
    });
    const handled = await app.handlePersonalApp(req, res,
      url.pathname.toLowerCase(), {
        env, readBody,
        clientIp: () => '127.0.0.1',
        getRecords: () => [{
          status: 'prepared_for_external_submit', amount_minor: 2500,
          currency: 'USD',
          destination: { name: 'Test Person', kind: 'venmo',
            last4: '4321', account_number: '123456789012' },
        }],
        walletReadiness: () => ({ wallet_items: [
          { label: 'Virtual debit card', active: false },
          { label: 'Debit tap to pay (Google Pay)', active: false },
        ] }),
        outgoingMode: () => 'manual_external_submit',
      });
    if (!handled) { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, base: 'http://127.0.0.1:' + server.address().port }));
  });
}

test('manifest is standalone home-screen app with crown icons', () => {
  assert.equal(app.MANIFEST.display, 'standalone');
  assert.equal(app.MANIFEST.start_url, '/app');
  assert.equal(app.MANIFEST.scope, '/app');
  assert.ok(app.MANIFEST.icons.some((i) => i.sizes === '192x192'));
  assert.ok(app.MANIFEST.icons.some((i) =>
    i.sizes === '512x512' && i.purpose.includes('maskable')));
});

test('PIN verify: correct accepted, wrong and malformed denied', () => {
  assert.equal(app.verifyPin('135790', TEST_ENV), true);
  assert.equal(app.verifyPin('000000', TEST_ENV), false);
  assert.equal(app.verifyPin('abc', TEST_ENV), false);
  assert.equal(app.verifyPin('', TEST_ENV), false);
  assert.equal(app.verifyPin('135790', {}), false);
});

test('scrypt PIN hash form verifies without plaintext PIN env', () => {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync('135790', salt, 64);
  const env = { GMM_APP_PIN_HASH:
    'scrypt:' + salt.toString('hex') + ':' + hash.toString('hex') };
  assert.equal(app.pinConfigured(env), true);
  assert.equal(app.verifyPin('135790', env), true);
  assert.equal(app.verifyPin('999999', env), false);
});

test('session token expires and tampering is denied', () => {
  const token = app.signSession(TEST_ENV, 1000);
  assert.equal(app.sessionValid(token, TEST_ENV, 2000), true);
  assert.equal(app.sessionValid(token, TEST_ENV, 1000 + 13 * 3600 * 1000),
    false);
  assert.equal(app.sessionValid(token + 'x', TEST_ENV, 2000), false);
  assert.equal(app.sessionValid(token,
    { GMM_APP_SESSION_SECRET: 'other' }, 2000), false);
});

test('link alone shows PIN pad only; data requires PIN; wrong PIN denied',
  async () => {
    app._pinFailures.clear();
    const { server, base } = await startServer();
    try {
      const shell = await fetch(base + '/app');
      assert.equal(shell.status, 200);
      const html = await shell.text();
      assert.match(html, /Enter your PIN/);
      assert.match(html, /manifest\.webmanifest/);
      assert.doesNotMatch(html, /Test Person/);

      const manifest = await (await fetch(
        base + '/app/manifest.webmanifest')).json();
      assert.equal(manifest.display, 'standalone');

      const icon = await fetch(base + '/app/icon-192.png');
      assert.equal(icon.status, 200);
      assert.equal(icon.headers.get('content-type'), 'image/png');
      assert.ok((await icon.arrayBuffer()).byteLength > 1000);

      const sw = await (await fetch(base + '/app/sw.js')).text();
      assert.match(sw, /Never cache PIN/);

      const locked = await fetch(base + '/app/home-data');
      assert.equal(locked.status, 401);

      const wrong = await fetch(base + '/app/unlock', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: '000000' }) });
      assert.equal(wrong.status, 401);

      const right = await fetch(base + '/app/unlock', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: '135790' }) });
      assert.equal(right.status, 200);
      const cookie = right.headers.get('set-cookie');
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /SameSite=Strict/);

      const dataRes = await fetch(base + '/app/home-data',
        { headers: { cookie: cookie.split(';')[0] } });
      assert.equal(dataRes.status, 200);
      const data = await dataRes.json();
      assert.equal(data.architectures_total, 31);
      assert.equal(data.controller, 'Superwoman');
      assert.equal(data.banking_rail_authorized, false);
      assert.equal(data.external_provider_in_code, false);
      assert.equal(data.payout_queue.length, 1);
      assert.equal(data.payout_queue[0].destination_last4, '4321');
      assert.doesNotMatch(JSON.stringify(data), /123456789012/);
      assert.ok(data.cards.some((c) =>
        c.label.includes('Google Pay') && c.active === false));
    } finally { server.close(); }
  });

test('no PIN set by owner means unlock fails closed', async () => {
  const { server, base } = await startServer(
    { GMM_APP_SESSION_SECRET: 'x' });
  try {
    const status = await (await fetch(base + '/app/status')).json();
    assert.equal(status.pin_configured, false);
    const res = await fetch(base + '/app/unlock', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '135790' }) });
    assert.equal(res.status, 503);
  } finally { server.close(); }
});

test('repeated wrong PINs lock out', async () => {
  app._pinFailures.clear();
  const { server, base } = await startServer();
  try {
    for (let i = 0; i < 5; i++) {
      const res = await fetch(base + '/app/unlock', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: '000000' }) });
      assert.equal(res.status, 401);
    }
    const locked = await fetch(base + '/app/unlock', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pin: '135790' }) });
    assert.equal(locked.status, 429);
  } finally { server.close(); app._pinFailures.clear(); }
});
