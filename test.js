'use strict';
/* Self-contained tests: boots the station on an ephemeral port with a temp
 * data file and a throwaway test token, then exercises the real HTTP routes. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const crypto = require('node:crypto');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-station-test-'));
const dataFile = path.join(tmpDir, 'data.json');
process.env.GMM_STATION_DATA_FILE = dataFile;
process.env.GMM_WORKLOAD_IDENTITY = 'test-token-not-a-real-secret';

const { server } = require('./server.js');

const CARD = '4242424242424242';
let base;

async function call(method, p, { token, key, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['Idempotency-Key'] = key;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  let passed = 0;
  const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

  const health = await call('GET', '/healthz');
  check('healthz 200 ok', () => {
    assert.strictEqual(health.status, 200);
    assert.deepStrictEqual(health.json, { ok: true });
  });

  const noAuth = await call('POST', '/v1/settlements', { key: 'key-12345678', body: {} });
  check('create without token -> 401 UNAUTHORIZED', () => {
    assert.strictEqual(noAuth.status, 401);
    assert.strictEqual(noAuth.json.error, 'UNAUTHORIZED');
  });

  const wrongAuth = await call('POST', '/v1/settlements', { token: 'wrong', key: 'key-12345678', body: {} });
  check('create with wrong token -> 401', () => assert.strictEqual(wrongAuth.status, 401));

  const payload = {
    idempotency_key: 'test-key-0001-abcd',
    amount_minor: 250000,
    currency: 'USD',
    rail: 'card',
    source: { account_number: '1234567890', routing_code: 'GMM12345678' },
    destination: {
      kind: 'card', name: 'Test Person', card_number: CARD,
      exp_month: 12, exp_year: 2031, cardholder_name: 'Test Person', postal_code: '00000',
    },
  };
  const created = await call('POST', '/v1/settlements', {
    token: process.env.GMM_WORKLOAD_IDENTITY, key: payload.idempotency_key, body: payload,
  });
  check('create -> 201 processing, not delivered, no reference/settled_at', () => {
    assert.strictEqual(created.status, 201);
    assert.strictEqual(created.json.status, 'processing');
    assert.strictEqual(created.json.reference, null);
    assert.strictEqual(created.json.settled_at, null);
    assert.ok(created.json.id);
    assert.strictEqual(created.json.destination.card_last4, '4242');
  });

  const replay = await call('POST', '/v1/settlements', {
    token: process.env.GMM_WORKLOAD_IDENTITY, key: payload.idempotency_key, body: payload,
  });
  check('idempotent replay -> same record id', () => {
    assert.strictEqual(replay.status, 200);
    assert.strictEqual(replay.json.id, created.json.id);
  });

  const status = await call('GET', `/v1/settlements/${created.json.id}`, {
    token: process.env.GMM_WORKLOAD_IDENTITY,
  });
  check('status fetch -> processing record', () => {
    assert.strictEqual(status.status, 200);
    assert.strictEqual(status.json.id, created.json.id);
    assert.strictEqual(status.json.status, 'processing');
  });

  const missing = await call('GET', '/v1/settlements/gmm_doesnotexist', {
    token: process.env.GMM_WORKLOAD_IDENTITY,
  });
  check('status unknown id -> 404', () => assert.strictEqual(missing.status, 404));

  const badAmount = await call('POST', '/v1/settlements', {
    token: process.env.GMM_WORKLOAD_IDENTITY, key: 'test-key-0002-abcd',
    body: { ...payload, idempotency_key: 'test-key-0002-abcd', amount_minor: -5 },
  });
  check('invalid amount -> 400', () => assert.strictEqual(badAmount.status, 400));


  // Simulated evidence only (local test): signed callback joins external->internal
  const evBody = { status:'delivered', reference:'SIMULATED-EVIDENCE-001', settled_at:'2026-12-14T18:00:00Z',
    amount_minor:250000, currency:'USD', card_last4:'4242', source:'simulated-test' };
  const raw = JSON.stringify(evBody);
  const sig = crypto.createHmac('sha256','test-token-not-a-real-secret').update(raw).digest('hex');
  const badSig = await fetch(`${base}/v1/settlements/${created.json.id}/evidence`,{method:'POST',headers:{'Content-Type':'application/json','X-GMM-Signature':'bad'},body:raw});
  check('evidence bad signature -> 401', () => assert.strictEqual(badSig.status,401));
  const mismatchRaw = JSON.stringify({...evBody, amount_minor:1});
  const mismatch = await fetch(`${base}/v1/settlements/${created.json.id}/evidence`,{method:'POST',headers:{'Content-Type':'application/json','X-GMM-Signature':crypto.createHmac('sha256','test-token-not-a-real-secret').update(mismatchRaw).digest('hex')},body:mismatchRaw});
  check('evidence amount mismatch -> 409, still processing', () => assert.strictEqual(mismatch.status,409));
  const ev = await fetch(`${base}/v1/settlements/${created.json.id}/evidence`,{method:'POST',headers:{'Content-Type':'application/json','X-GMM-Signature':sig},body:raw});
  const evJson = await ev.json();
  check('signed simulated evidence -> delivered with reference/settled_at', () => {
    assert.strictEqual(ev.status,200); assert.strictEqual(evJson.status,'delivered');
    assert.strictEqual(evJson.reference,'SIMULATED-EVIDENCE-001'); assert.ok(evJson.settled_at);
    assert.strictEqual(evJson.evidence.destination_last4,'4242'); });
  const after = await call('GET', `/v1/settlements/${created.json.id}`, { token:'test-token-not-a-real-secret' });
  check('status refresh shows delivered (app SETTLED)', () => assert.strictEqual(after.json.status,'delivered'));
  const replayEv = await fetch(`${base}/v1/evidence-callback`,{method:'POST',headers:{'Content-Type':'application/json','X-GMM-Signature':crypto.createHmac('sha256','test-token-not-a-real-secret').update(JSON.stringify({settlement_id:created.json.id,...evBody})).digest('hex')},body:JSON.stringify({settlement_id:created.json.id,...evBody})});
  check('evidence replay idempotent 200', () => assert.strictEqual(replayEv.status,200));

  const stored = fs.readFileSync(dataFile, 'utf8');
  check('stored file has no full card number or expiry', () => {
    assert.ok(!stored.includes(CARD), 'full card number must never be persisted');
    assert.ok(!stored.includes('2031'), 'expiry must never be persisted');
    assert.ok(stored.includes('"card_last4": "4242"'));
  });

  console.log(`\n${passed}/14 tests passed`);
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((err) => { console.error(err); process.exit(1); });
