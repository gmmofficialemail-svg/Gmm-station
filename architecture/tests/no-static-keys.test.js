import test from 'node:test';
import assert from 'node:assert/strict';
import { createDynamicWorkloadIdentity, verifyDynamicAssertion } from '../src/no-static-keys.js';
import { architectureCapabilities, architectureCapabilityReport } from '../src/architecture-capabilities.js';
import { createGmmGateway } from '../src/gmm-gateway.js';

test('architecture 03 dynamic identity: no static credentials, bound short-lived assertion', () => {
  const id = createDynamicWorkloadIdentity();
  assert.equal(id.staticCredentialsRequired, false);
  const payload = JSON.stringify({ transfer_id:'t1' });
  const a = id.signAssertion({ destinationKind:'venmo', transferId:'t1', idempotencyKey:'k1', payload });
  const ok = verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], destinationKind:'venmo',
    transferId:'t1', idempotencyKey:'k1', payload });
  assert.equal(ok.destination_kind, 'venmo');
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[], destinationKind:'venmo', payload }), null);
  assert.equal(verifyDynamicAssertion({ assertion:a.assertion, publicKey:a.publicKey,
    trustedFingerprints:[id.fingerprint], destinationKind:'bank', payload }), null);
  const old = id.fingerprint; id.rotate(); assert.notEqual(id.fingerprint, old);
});

test('all 31 architectures are capabilities mapped to door/transaction code places', () => {
  const caps = architectureCapabilities();
  assert.equal(caps.length, 31);
  assert.equal(new Set(caps.map(c=>c.id)).size, 31);
  for (const c of caps) {
    assert.equal(c.under, 'Superwoman', c.id);
    assert.ok(c.door_transaction_place && c.code_place, c.id);
  }
  assert.match(caps.find(c=>c.id==='03').code_place, /no-static-keys/);
  const r = architectureCapabilityReport();
  assert.equal(r.all_architectures_are_capabilities, true);
  assert.equal(r.model.bank_level.name, 'GMM');
  assert.equal(r.model.bank_level.role, 'bank');
  assert.equal(r.model.bank_level.holds_balance, true);
  assert.equal(r.model.inside_bank_level.name, 'Superwoman');
  assert.equal(r.model.inside_bank_level.works_inside_bank, true);
  assert.equal(r.model.inside_bank_level.sends_bank_money, true);
  assert.equal(r.model.inside_bank_level.gets_money_to_store_in_bank, true);
  assert.equal(r.static_credentials_required, false);
});

test('gateway verifies dynamic assertion, fails closed without adapter', async () => {
  const id = createDynamicWorkloadIdentity();
  const payload = JSON.stringify({ transfer_id:'t1', idempotency_key:'k1',
    amount_minor:35000, currency:'USD', destination_kind:'venmo',
    recipient_reference:'venmo:••1234', destination_last4:'1234' });
  const a = id.signAssertion({ destinationKind:'venmo', transferId:'t1',
    idempotencyKey:'k1', payload });
  const gw = createGmmGateway({ trustedFingerprints:[id.fingerprint], adapters:{} });
  const r = await gw.handleDeliver(payload, a.assertion, a.publicKey);
  assert.equal(r.httpStatus, 503);
  assert.equal(r.body.status, 'not_sent');
  assert.equal(gw.doorReport().venmo.static_credentials_required, false);
  const bad = await gw.handleDeliver(payload, 'bad', a.publicKey);
  assert.equal(bad.httpStatus, 401);
});
