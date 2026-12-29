import test from 'node:test';
import assert from 'node:assert/strict';
import { createGmmGateway, verifyGatewayAssertion } from '../src/gmm-gateway.js';
import { createDynamicWorkloadIdentity } from '../src/no-static-keys.js';

const id = createDynamicWorkloadIdentity();
const payload = JSON.stringify({ transfer_id:'t1', idempotency_key:'k1',
  amount_minor:35000, currency:'USD', destination_kind:'venmo',
  recipient_reference:'venmo:••1234', destination_last4:'1234' });
const a = id.signAssertion({ destinationKind:'venmo', transferId:'t1',
  idempotencyKey:'k1', payload });
const gwOpts = adapters => ({ trustedFingerprints:[id.fingerprint], adapters });

test('dynamic assertion verifies only for trusted fingerprint/binding', () => {
  assert.ok(verifyGatewayAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], destinationKind:'venmo',
    transferId:'t1', idempotencyKey:'k1', payload }));
  assert.equal(verifyGatewayAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[], destinationKind:'venmo', payload }), null);
});
test('no adapter: fails closed, not sent, never delivered', async () => {
  const gw = createGmmGateway(gwOpts({}));
  const r = await gw.handleDeliver(payload, a.assertion, a.publicKey);
  assert.equal(r.httpStatus, 503); assert.equal(r.body.status, 'not_sent');
  assert.equal(gw.doorReport().venmo.activated, false);
  assert.equal(gw.doorReport().venmo.static_credentials_required, false);
});
test('bad assertion rejected before adapter', async () => {
  let called=false;
  const gw = createGmmGateway(gwOpts({ venmo:{ submit:async()=>{called=true;return{};} } }));
  const r = await gw.handleDeliver(payload, 'bad', a.publicKey);
  assert.equal(r.httpStatus,401); assert.equal(called,false);
});
test('bound adapter evidence delivers; idempotent replay', async () => {
  let calls=0;
  const gw = createGmmGateway(gwOpts({ venmo:{ recognitionVerified:true, recognitionReference:'rec-venmo-test', submit:async()=>{calls++;return{
    provider_reference:'VENMO-REF-1',transfer_id:'t1',amount_minor:35000,
    currency:'USD',destination_kind:'venmo',recipient_reference:'venmo:••1234',
    status:'SUCCESS',evidence_id:'ev1'};} } }));
  const r1=await gw.handleDeliver(payload,a.assertion,a.publicKey);
  assert.equal(r1.body.status,'delivered');
  const r2=await gw.handleDeliver(payload,a.assertion,a.publicKey);
  assert.equal(r2.body.provider_reference,'VENMO-REF-1'); assert.equal(calls,1);
});
test('contradictory adapter answer stays outcome_unknown, never delivered', async () => {
  const gw=createGmmGateway(gwOpts({venmo:{recognitionVerified:true,recognitionReference:'rec-venmo-test',submit:async()=>({
    provider_reference:'X',transfer_id:'other',amount_minor:1,currency:'USD',
    destination_kind:'venmo',recipient_reference:'venmo:••1234',status:'SUCCESS'})}}));
  const r=await gw.handleDeliver(payload,a.assertion,a.publicKey);
  assert.equal(r.httpStatus,502); assert.equal(r.body.status,'outcome_unknown');
});
import { createSuperwomanRouteHandler } from '../src/superwoman-routes.js';
test('gateway HTTP route wired: assertion auth, no adapter not_sent', async () => {
  const gw = createGmmGateway(gwOpts({}));
  const handle = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, executeTransfer(){}, reconcileTransfer(){}, getTransfer(){} },
    authenticateOwner: async () => ({ authenticated:false }),
    gmmGateway: gw });
  const r = await handle({ method:'POST', path:'/v1/gmm/gateway/deliver',
    headers:{ 'x-gmm-assertion':a.assertion, 'x-gmm-workload-public-key':a.publicKey },
    body: JSON.parse(payload), rawBody: payload });
  assert.equal(r.status, 503);
  assert.equal(r.body.status, 'not_sent');
  assert.equal(r.body.reason, 'venmo_delivery_door_not_configured');
  const bad = await handle({ method:'POST', path:'/v1/gmm/gateway/deliver',
    headers:{}, body: JSON.parse(payload), rawBody: payload });
  assert.equal(bad.status, 401);
});
