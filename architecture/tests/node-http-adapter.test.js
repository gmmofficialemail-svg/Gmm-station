import test from 'node:test';
import assert from 'node:assert/strict';
import { createSuperwomanHttpServer } from '../src/node-http-adapter.js';

test('Node HTTP adapter separates process liveness from external dependency readiness', async t => {
  const server = createSuperwomanHttpServer({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    pool: { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
    authenticateOwner: async () => ({ authenticated: false }),
    getReadiness: async () => ({ ready: false, bankingRailAuthorized: false, settlementFeedAvailable: false, detail: 'External rail not provisioned.' })
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'superwoman-gmm-api' });

  const ready = await fetch(`${base}/readyz`);
  assert.equal(ready.status, 503);
  assert.equal((await ready.json()).banking_rail_authorized, false);

  const routeReadiness = await fetch(`${base}/v1/superwoman/readiness`);
  assert.equal(routeReadiness.status, 200); // API is reachable even when no external rail is ready.
  const routeReadinessBody = await routeReadiness.json();
  assert.equal(routeReadinessBody.api_reachable, true);
  assert.equal(routeReadinessBody.banking_rail_authorized, false);

  const malformed = await fetch(`${base}/api/source/v1/superwoman/deliveries`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{'
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error, 'INVALID_JSON_BODY');
});

test('Institution webhook route preserves exact raw JSON body for signature verification', async t => {
  let captured;
  const server = createSuperwomanHttpServer({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    pool: { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
    authenticateOwner: async () => ({ authenticated:false }),
    webhookInbox: { acceptInstitution: async input => { captured=input; return { inserted:true, eventId:'evt-123' }; } }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const raw = '{"id":"evt-123","type":"event","data":{"id":"ach_123"}}';
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/superwoman/webhooks/institution`, {
    method:'POST', headers:{'content-type':'application/json','webhook-id':'evt-123','webhook-timestamp':'1760000000','webhook-signature':'test'}, body:raw
  });
  assert.equal(response.status, 202);
  assert.equal(captured.rawBody, raw);
  assert.equal(captured.headers['webhook-id'], 'evt-123');
});

test('Superwoman API accepts bodies up to 256 KiB and 413s beyond, never truncating', async t => {
  const logs = [];
  const server = createSuperwomanHttpServer({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    pool: { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
    authenticateOwner: async () => ({ authenticated: false }),
    logger: entry => logs.push(entry),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  // ~100 KiB valid JSON: over the old 64 KiB cap, under the aligned limit.
  // It must reach routing/auth (not 413); unauthenticated here, so not 200.
  const medium = JSON.stringify({ padding: 'x'.repeat(100 * 1024) });
  const mediumRes = await fetch(`${base}/api/source/v1/superwoman/deliveries`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: medium
  });
  assert.notEqual(mediumRes.status, 413);
  await mediumRes.text();

  const large = JSON.stringify({ padding: 'x'.repeat(300 * 1024) });
  const largeRes = await fetch(`${base}/api/source/v1/superwoman/deliveries`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: large
  });
  assert.equal(largeRes.status, 413);
  const largeBody = await largeRes.json();
  assert.equal(largeBody.error, 'REQUEST_BODY_TOO_LARGE');
  assert.equal(largeBody.max_body_bytes, 256 * 1024);
  assert.ok(logs.some(e => e.code === 'REQUEST_BODY_TOO_LARGE' && e.max_body_bytes === 256 * 1024 && e.path === '/api/source/v1/superwoman/deliveries'));
});
