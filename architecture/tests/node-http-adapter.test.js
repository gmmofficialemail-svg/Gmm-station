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
  assert.equal(routeReadiness.status, 503);
  assert.equal((await routeReadiness.json()).banking_rail_authorized, false);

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
