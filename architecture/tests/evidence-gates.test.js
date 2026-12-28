import test from 'node:test';
import assert from 'node:assert/strict';
import { createDynamicWorkloadIdentity } from '../src/no-static-keys.js';
import { EVIDENCE_AUDIENCES, parseTrustedFingerprints,
  createInboundEvidenceVerifier, createSettlementFeed, createBankingRailGate,
  createCardEvidenceVerifiers, createOutsideDoorAdapterRegistry } from '../src/evidence-gates.js';
import { createGmmGateway } from '../src/gmm-gateway.js';
import { buildFailClosedHostAdapters } from '../src/render-host-adapters.js';

const signer = createDynamicWorkloadIdentity();
const trusted = [signer.fingerprint];
const envelope = (audience, payload, destinationKind) => {
  const a = signer.signAssertion({ audience, destinationKind, payload: JSON.stringify(payload) });
  return { payload, assertion: a.assertion, public_key: a.publicKey };
};

test('trusted fingerprints parse only non-secret sha256 registry entries', () => {
  assert.deepEqual(parseTrustedFingerprints({ GMM_EVIDENCE_TRUSTED_FINGERPRINTS: `${signer.fingerprint},junk,${signer.fingerprint}` }), [signer.fingerprint]);
  assert.deepEqual(parseTrustedFingerprints({}), []);
});

test('inbound verifier: bound funded clearing evidence only', async () => {
  const verify = createInboundEvidenceVerifier({ trustedFingerprints: trusted, clearingAccountId: 'clearing-1' });
  const payment = { sourceReference: 'src-1', amountMinor: 2500, currency: 'USD', accountId: 'acct-1', ownerId: 'owner-1' };
  const payload = { evidence_reference: 'ev-1', source_reference: 'src-1', amount_minor: 2500,
    currency: 'USD', account_id: 'acct-1', owner_id: 'owner-1', clearing_account_id: 'clearing-1',
    funded_amount_minor: 2500, funded_status: 'settled' };
  const ok = await verify(envelope(EVIDENCE_AUDIENCES.inbound, payload), payment);
  assert.equal(ok.verified, true); assert.equal(ok.fundedClearing, true);
  // Underfunded, mismatched, self-attested and untrusted all fail closed.
  assert.equal((await verify(envelope(EVIDENCE_AUDIENCES.inbound, { ...payload, funded_amount_minor: 100 }), payment)).verified, false);
  assert.equal((await verify(envelope(EVIDENCE_AUDIENCES.inbound, { ...payload, amount_minor: 999 }), payment)).verified, false);
  assert.equal((await verify({ payload }, payment)).verified, false);
  const noTrust = createInboundEvidenceVerifier({ trustedFingerprints: [], clearingAccountId: 'clearing-1' });
  assert.equal((await noTrust(envelope(EVIDENCE_AUDIENCES.inbound, payload), payment)).verified, false);
});

test('settlement feed: ingestion and verification bound to account/range', async () => {
  const feed = createSettlementFeed({ env: {}, trustedFingerprints: trusted });
  assert.equal(feed.configured, false);
  await assert.rejects(() => feed.providerStatement.fetch({ from: 'a', to: 'b', accountId: 'acct-1' }), /DELIVERY_DOOR_UNAVAILABLE/);
  const payload = { account_id: 'acct-1', from: '2026-12-01', to: '2026-12-02',
    feed_reference: 'feed-1', entries: [{ reference: 'r1', amountMinor: 100, currency: 'USD' }] };
  const stmt = envelope(EVIDENCE_AUDIENCES.settlementFeed, payload);
  assert.equal(await feed.verifyStatement(stmt, { from: payload.from, to: payload.to, accountId: 'acct-1' }), true);
  assert.equal(await feed.verifyStatement(stmt, { from: payload.from, to: payload.to, accountId: 'other' }), false);
  assert.equal(feed.ingest(stmt, { from: payload.from, to: payload.to, accountId: 'acct-1' }).entries.length, 1);
  assert.throws(() => feed.ingest({ payload }, { from: payload.from, to: payload.to, accountId: 'acct-1' }), /SETTLEMENT_FEED_EVIDENCE_INVALID/);
});

test('banking rail gate: authorized only with signed bound evidence', () => {
  const gate = createBankingRailGate({ trustedFingerprints: trusted });
  assert.equal(gate.report().authorized, false);
  const payload = { authorized: true, status: 'active', rail: 'ach',
    authorization_reference: 'auth-1', sponsor_reference: 'sponsor-1',
    routing_reference: 'routing-evidence-1', account_id: 'acct-1' };
  assert.equal(gate.verify(envelope(EVIDENCE_AUDIENCES.bankingRail, payload), { accountId: 'acct-1' }).authorized, true);
  assert.equal(gate.verify({ payload }, { accountId: 'acct-1' }).verified, false);
  assert.equal(gate.verify(envelope(EVIDENCE_AUDIENCES.bankingRail, payload), { accountId: 'other' }).verified, false);
});

test('cards/Google Pay gates: issuance, tokenization, tap-to-pay separately evidenced', async () => {
  const v = createCardEvidenceVerifiers({ trustedFingerprints: trusted });
  assert.equal(v.report().provisioned, false);
  assert.equal(v.report().tap_to_pay_enabled, false);
  const card = { id: 'card-1', accountId: 'acct-1' };
  const issuance = { card_id: 'card-1', account_id: 'acct-1', evidence_reference: 'ev-card',
    issuer_reference: 'issuer-1', card_token: 'tok_12345678', last4: '4242',
    expiration_month: 12, expiration_year: 2030, status: 'issued' };
  assert.equal((await v.verifyCardIssuance(envelope(EVIDENCE_AUDIENCES.cardIssuance, issuance), card)).verified, true);
  assert.equal((await v.verifyCardIssuance({ payload: issuance }, card)).verified, false);
  const gpay = { card_id: 'card-1', evidence_reference: 'ev-gp', token_reference: 'gtok-1',
    provisioning_status: 'provisioned' };
  const provisioned = await v.verifyGooglePayTokenization(envelope(EVIDENCE_AUDIENCES.googlePay, gpay), { cardId: 'card-1' });
  assert.equal(provisioned.provisioned, true);
  assert.equal(provisioned.tapToPayEnabled, false); // no certification evidence
  const certified = await v.verifyGooglePayTokenization(
    envelope(EVIDENCE_AUDIENCES.googlePay, { ...gpay, tap_to_pay_certified: true, certification_reference: 'cert-1' }),
    { cardId: 'card-1' });
  assert.equal(certified.tapToPayEnabled, true);
});

test('outside door registry: configured adapter registers and activates', () => {
  const kinds = ['venmo', 'bank', 'card', 'western_union', 'moneygram', 'cash_app', 'onepay'];
  const empty = createOutsideDoorAdapterRegistry({ trustedFingerprints: trusted });
  for (const kind of kinds) {
    assert.equal(empty.doorReport()[kind].activated, false);
    assert.ok(empty.doorReport()[kind].missing.includes(`${kind}_adapter_code_missing`));
    assert.equal(empty.doorReport()[kind].recognition_status, 'not_registered');
  }
  // Configured adapter code registers for dispatch; activation waits
  // for recognition evidence.
  const bare = createOutsideDoorAdapterRegistry({ trustedFingerprints: trusted,
    adapters: { venmo: { adapterId: 'venmo-adapter', submit: async () => ({}) } } });
  assert.deepEqual(bare.registeredKinds, ['venmo']);
  assert.equal(bare.doorReport().venmo.activated, true);
  assert.equal(bare.doorReport().venmo.adapter_registered, true);
  assert.equal(bare.doorReport().venmo.recognition_verified, false);
  assert.equal(bare.doorReport().venmo.recognition_status, 'ready');
  assert.deepEqual(bare.doorReport().venmo.missing, []);
  // Unconfigured adapter never activates.
  const unconfigured = createOutsideDoorAdapterRegistry({ trustedFingerprints: trusted,
    adapters: { venmo: { adapterId: 'venmo-adapter', configured: false,
      submit: async () => ({}) } } });
  assert.deepEqual(unconfigured.registeredKinds, []);
  assert.deepEqual(unconfigured.doorReport().venmo.missing, ['venmo_adapter_code_missing']);
  // Recognition without adapter code never activates.
  const recPayload = { destination_kind: 'venmo', adapter_id: 'venmo-adapter',
    recognition_reference: 'rec-venmo-1', recognized: true, capabilities: ['deliver'] };
  const recOnly = createOutsideDoorAdapterRegistry({ trustedFingerprints: trusted,
    recognitionEvidence: { venmo: envelope(EVIDENCE_AUDIENCES.doorRecognition, recPayload, 'venmo') } });
  assert.equal(recOnly.doorReport().venmo.recognition_verified, true);
  assert.equal(recOnly.doorReport().venmo.activated, false);
  // Both together register, stamped for the gateway.
  const both = createOutsideDoorAdapterRegistry({ trustedFingerprints: trusted,
    adapters: { venmo: { adapterId: 'venmo-adapter', submit: async () => ({}) } },
    recognitionEvidence: { venmo: envelope(EVIDENCE_AUDIENCES.doorRecognition, recPayload, 'venmo') } });
  assert.deepEqual(both.registeredKinds, ['venmo']);
  assert.equal(both.adapters.venmo.recognitionVerified, true);
});

test('venmo $350 straight shot: activated door attempts, delivered only on bound evidence', async () => {
  const payload = JSON.stringify({ transfer_id: 'legacy-350', idempotency_key: 'k-350',
    amount_minor: 35000, currency: 'USD', destination_kind: 'venmo',
    recipient_reference: 'venmo:••1234', destination_last4: '1234' });
  const a = signer.signAssertion({ destinationKind: 'venmo', transferId: 'legacy-350',
    idempotencyKey: 'k-350', payload });
  // No configured adapter: not sent, nothing debited by this path.
  const closed = createGmmGateway({ trustedFingerprints: trusted, adapters: {} });
  const r0 = await closed.handleDeliver(payload, a.assertion, a.publicKey);
  assert.equal(r0.httpStatus, 503); assert.equal(r0.body.status, 'not_sent');
  // Unconfigured adapter code is never called.
  let called = false;
  const bare = createGmmGateway({ trustedFingerprints: trusted,
    adapters: { venmo: { configured: false,
      submit: async () => { called = true; return {}; } } } });
  assert.equal((await bare.handleDeliver(payload, a.assertion, a.publicKey)).body.status, 'not_sent');
  assert.equal(called, false);
  assert.equal(bare.doorReport().venmo.activated, false);
  // Recognized adapter returning bound evidence: delivered, exact $350.
  const registry = createOutsideDoorAdapterRegistry({ trustedFingerprints: trusted,
    adapters: { venmo: { adapterId: 'venmo-adapter', submit: async () => ({
      provider_reference: 'VENMO-350-REF', transfer_id: 'legacy-350', amount_minor: 35000,
      currency: 'USD', destination_kind: 'venmo', recipient_reference: 'venmo:••1234',
      status: 'SUCCESS', evidence_id: 'ev-350' }) } },
    recognitionEvidence: { venmo: envelope(EVIDENCE_AUDIENCES.doorRecognition,
      { destination_kind: 'venmo', adapter_id: 'venmo-adapter',
        recognition_reference: 'rec-venmo-1', recognized: true, capabilities: ['deliver'] }, 'venmo') } });
  const open = createGmmGateway({ trustedFingerprints: trusted, adapters: registry.adapters });
  const r1 = await open.handleDeliver(payload, a.assertion, a.publicKey);
  assert.equal(r1.body.status, 'delivered');
  assert.equal(r1.body.amount_minor, 35000);
  assert.equal(r1.body.provider_reference, 'VENMO-350-REF');
});

test('host wiring: gates code-open, doors NOT activated without evidence', async () => {
  const pool = { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    query: async () => ({ rows: [] }) };
  const adapters = buildFailClosedHostAdapters({ pool, env: {} });
  assert.equal(adapters.verifyInboundEvidence, undefined);
  assert.equal(adapters.evidenceGates.bankingRail.authorized, false);
  assert.equal(adapters.evidenceGates.cardsGooglePay.provisioned, false);
  assert.equal(adapters.evidenceGates.outsideDoors.venmo.activated, false);
  assert.equal(adapters.evidenceGates.outsideDoors.venmo.dispatch_configured, false);
  assert.equal(adapters.evidenceGates.outsideDoors.venmo.recognition_verified, false);
  const readiness = await adapters.getReadiness();
  assert.equal(readiness.bankingRailAuthorized, false);
  assert.equal(readiness.settlementFeedAvailable, false);
  assert.equal(readiness.venmoDirectReady, false);
  assert.deepEqual(readiness.registeredAdapterKinds, []);
  for (const kind of ['bank','venmo','card','western_union','moneygram','cash_app','onepay']) {
    assert.equal(readiness.deliveryDoors[kind].activated, false, kind);
    assert.equal(readiness.deliveryDoors[kind].direct_ready, false, kind);
  }
  // With clearing id + trusted registry, inbound verifier wires (still
  // per-payment funded evidence required before any credit).
  const wired = buildFailClosedHostAdapters({ pool, env: {
    GMM_INBOUND_CLEARING_ACCOUNT_ID: 'clearing-1',
    GMM_EVIDENCE_TRUSTED_FINGERPRINTS: signer.fingerprint } });
  assert.equal(typeof wired.verifyInboundEvidence, 'function');
  assert.equal(wired.inboundClearingAccountId, 'clearing-1');
});
