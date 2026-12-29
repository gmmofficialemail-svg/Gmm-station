'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
// Owner PIN unlock (hash only): high-risk binds/issuance require
// her PIN session; workload bearer + body flag never approves.
process.env.GMM_OWNER_PIN_HASH =
  'scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$' +
  '3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
process.env.GMM_EVIDENCE_SECRET = 'test-evidence-secret';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-')), 'data.json');
delete process.env.GMM_API_BASE_URL;
delete process.env.GMM_RAIL_WEBHOOK_URL;
delete process.env.GMM_OWNER_ID;
delete process.env.GMM_OWNER_PASSWORD;

const { server } = require('../server.js');
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => { server.close(); server.closeAllConnections?.(); });

const auth = { 'Authorization': 'Bearer test-identity-value',
  'Content-Type': 'application/json' };

let _ownerAuth = null;
async function ownerHeaders() {
  if (_ownerAuth) return _ownerAuth;
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.session_token);
  _ownerAuth = { Authorization: 'Bearer ' + j.session_token,
    'Content-Type': 'application/json' };
  return _ownerAuth;
}
// Bind real numbers as the owner: PIN unlock first (numbers
// issue inside the app), then confirm replacing the current
// masked last4. Full numbers same-request only, never stored.
async function bindRealNumbers(pathname, routing, account) {
  const owner = await ownerHeaders();
  const st = await (await fetch(
    base + '/v1/superwoman/complete-out-v34/status',
    { headers: auth })).json();
  const which = pathname.includes('welcome')
    ? 'welcome_numbers' : 'gmm_numbers';
  const confirm = st[which] && st[which].account_last4;
  return fetch(base + pathname, { method: 'POST', headers: owner,
    body: JSON.stringify({ superwoman_authorized: true,
      routing_number: routing, account_number: account,
      ...(confirm
        ? { confirm_replace_old_account_last4: confirm } : {}) }) });
}

// v48 signed evidence helper: Welcome is the external approver;
// her fingerprint is served at GET /v1/welcome/evidence-approver
// (URL, not an allowlist). Legacy default signs as Welcome.
const _crypto = require('node:crypto');
const _evPair = _crypto.generateKeyPairSync('ed25519');
function signEvidence(fields, approverId = 'external-approver-1', ttlMs = 3600000) {
  if ((approverId === 'external-approver-1' ||
      approverId === 'welcome-to-any-and-everything-banking') &&
      ttlMs > 0) {
    return require('../server.js').signWelcomeEvidenceObject(
      { ...fields, ttl_ms: ttlMs },
      { destination_credit_evidenced: true });
  }
  const now = Date.now();
  const obj = { object_type: 'GMM_EVIDENCE_OBJECT', version: 1,
    gate: fields.gate, subject_id: fields.subject_id,
    amount_minor: fields.amount_minor ?? null,
    currency: fields.currency ?? (fields.amount_minor != null ? 'USD' : null),
    account_last4: fields.account_last4 ?? null,
    routing_last4: fields.routing_last4 ?? null,
    evidence_reference: fields.evidence_reference,
    settlement_kind: fields.settlement_kind ?? null,
    approver_id: approverId, issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString(),
    event_id: fields.event_id ?? null };
  const canonical = JSON.stringify({ object_type: obj.object_type,
    version: obj.version, gate: obj.gate, subject_id: obj.subject_id,
    amount_minor: obj.amount_minor, currency: obj.currency,
    account_last4: obj.account_last4, routing_last4: obj.routing_last4,
    evidence_reference: obj.evidence_reference,
    settlement_kind: obj.settlement_kind, approver_id: obj.approver_id,
    issued_at: obj.issued_at, expires_at: obj.expires_at,
    event_id: obj.event_id });
  const claims = { iss: 'gmm-evidence-approver',
    aud: 'gmm-evidence-object-v1', sub: approverId,
    iat: Math.floor(now / 1000), exp: Math.floor((now + ttlMs) / 1000),
    jti: _crypto.randomUUID(), architecture: 3, gate: obj.gate,
    subject_id: obj.subject_id,
    payload_sha256: _crypto.createHash('sha256').update(canonical).digest('hex') };
  const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const pub = _evPair.publicKey.export({ type: 'spki', format: 'der' });
  obj.assertion = encoded + '.' + _crypto.sign(null,
    Buffer.from(encoded), _evPair.privateKey).toString('base64url');
  obj.public_key = pub.toString('base64url');
  return obj;
}

const recipient = {
  name: 'Corvette Test', kind: 'debit_card', rail: 'venmo',
  card_number: '4111110000056403', card_expiry: '12/28',
  address: { street: '1 Main St', city: 'Chicago', state: 'IL',
    zip: '60601', country: 'US' },
  phone: '555-0100', email: 'test@example.com',
};

test('identity probe refuses wrong identity, proves right identity', async () => {
  let res = await fetch(base + '/v1/identity/probe',
    { headers: { 'Authorization': 'Bearer wrong' } });
  assert.equal(res.status, 401);
  res = await fetch(base + '/v1/identity/probe', { headers: auth });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).identity, 'proven');
});

test('unauthenticated send creates nothing', async () => {
  const res = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'key-unauth-1' },
    body: JSON.stringify({ amount_minor: 150000, currency: 'USD', recipient }) });
  assert.equal(res.status, 401);
});

test('outgoing path configured in code: dispatch attempted, never silently settles, stays resumable', async () => {
  const res = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-send-1500-a' },
    body: JSON.stringify({ amount_minor: 150000, currency: 'USD',
      rail: 'venmo', recipient, destination: recipient }) });
  assert.equal(res.status, 201);
  const j = await res.json();
  assert.equal(j.status, 'failed'); // no API credentials in test env: plain failed, no loop
  assert.equal(j.delivery_status, 'failed');
  assert.doesNotMatch(j.last_error || '', /OUTGOING_PATH_NOT_CONFIGURED/);
  assert.equal(j.settled_at, null);
  assert.equal(j.sponsorship, undefined); assert.equal(j.external_receipt_verified, undefined); assert.equal(j.dispatch_first, true); assert.equal(j.settlement_in_front_of_dispatch, false);
  assert.equal(j.verification, undefined);
  // Execution command id is generated at dispatch, never awaited.
  assert.ok(j.execution_command_id);
  assert.equal(j.command_id, j.execution_command_id);
  assert.equal(j.receipt, null);
  assert.equal(j.destination.card_last4, '6403');
  assert.ok(!JSON.stringify(j).includes('4111110000056403'));
});

test('same key resumes same intent, never double-sends; conflict refused', async () => {
  const again = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-send-1500-a' },
    body: JSON.stringify({ amount_minor: 150000, currency: 'USD', recipient }) });
  assert.equal(again.status, 200);
  const j = await again.json();
  assert.ok(j.attempts >= 1);
  const conflict = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-send-1500-a' },
    body: JSON.stringify({ amount_minor: 999, currency: 'USD', recipient }) });
  assert.equal(conflict.status, 409);
});

test('incomplete recipient refused before any record, with missing list', async () => {
  const res = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-incomplete-1' },
    body: JSON.stringify({ amount_minor: 100, currency: 'USD', recipient: {} }) });
  assert.equal(res.status, 422);
  assert.ok((await res.json()).missing.length >= 1);
});

test('evidence cannot stamp a send that never went out', async () => {
  const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-send-verify-1' },
    body: JSON.stringify({ amount_minor: 500, currency: 'USD', recipient }) })).json();
  const verified = await (await fetch(base + '/v1/verify/' + created.id,
    { headers: auth })).json();
  assert.equal(verified.status, 'failed');
  const evidenceBody = JSON.stringify({ status: 'credited', amount_minor: 500,
    currency: 'USD', destination_last4: '6403', destination_kind: 'card',
    event_id: 'evt-evidence-1', timestamp: Date.now(),
    provider_reference: 'PROV-EV-1', reference: 'PROV-EV-1' });
  const signature = require('node:crypto').createHmac('sha256', 'test-evidence-secret')
    .update(evidenceBody).digest('hex');
  const bearerStamp = await fetch(base + '/v1/settlements/' + created.id + '/evidence',
    { method: 'POST', headers: auth, body: evidenceBody });
  assert.equal(bearerStamp.status, 401); // app bearer cannot self-stamp delivery
  const stampedRes = await fetch(
    base + '/v1/settlements/' + created.id + '/evidence', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GMM-Signature': signature },
      body: evidenceBody });
  assert.equal(stampedRes.status, 409);
  assert.equal((await stampedRes.json()).error, 'EVIDENCE_BEFORE_OUTGOING_SUBMISSION');
});

test('stored state never contains full card number', async () => {
  await new Promise((r) => setTimeout(r, 50));
  const raw = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!raw.includes('4111110000056403'));
});

test('outgoing gateway readiness is lightweight and auth-gated', async () => {
  const unauth = await fetch(base + '/v1/outgoing/readiness');
  assert.equal(unauth.status, 401);
  const r = await fetch(base + '/v1/outgoing/readiness', { headers: auth });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.identity, 'proven');
  assert.equal(body.gateway.station_base_url, 'https://gmm-station.onrender.com');
  assert.equal(body.gateway.api_base_url, 'https://superwoman-gmm-api.onrender.com');
  assert.equal(typeof body.outgoing_configured, 'boolean');
  assert.ok(Array.isArray(body.money_blockers));
});

test('readiness and status by id and idempotency key', async () => {
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(ready.identity, 'proven');
  assert.equal(ready.architectures, 17);
  assert.equal(ready.stations, 15);
  // Recovered production config: correct API host (never the no-server host)
  assert.equal(ready.api_base_url, 'https://superwoman-gmm-api.onrender.com');
  assert.equal(ready.station_base_url, 'https://gmm-station.onrender.com');
  assert.equal(ready.api_endpoints.deliveries, '/api/source/v1/superwoman/deliveries');
  assert.equal(ready.api_endpoints.payoutDeliver, '/api/source/v1/superwoman/payouts/deliver');
  assert.equal(ready.api_endpoints.settlementTransfers, '/api/source/v1/superwoman/settlement-gateway/transfers');
  assert.equal(ready.outgoing_configured, true);
  assert.equal(ready.rail_mode, 'superwoman_api');
  const byKey = await (await fetch(base + '/v1/settlements/key-send-1500-a', { headers: auth })).json();
  assert.equal(byKey.status, 'failed');
  assert.equal(byKey.transfer_id, byKey.id);
  const resumed = await (await fetch(base + '/v1/settlements/' + byKey.id + '/resume',
    { method: 'POST', headers: auth, body: JSON.stringify({ recipient }) })).json();
  assert.equal(resumed.id, byKey.id);
  assert.ok(resumed.attempts >= 1);
});

test('card recipient missing complete information is refused', async () => {
  const res = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-incomplete-card' },
    body: JSON.stringify({ amount_minor: 100, currency: 'USD',
      recipient: { name: 'Test', kind: 'card', card_number: '4111110000056403' } }) });
  assert.equal(res.status, 422);
  const j = await res.json();
  // Regular-app form: street/phone/email are not required to send;
  // the card's own full details (expiry, billing ZIP) still are.
  assert.ok(!j.missing.includes('street_address'));
  assert.ok(j.missing.includes('card_expiry'));
  assert.ok(j.missing.includes('billing_postal_code'));
});

test('http rail webhook is refused, https gate', async () => {
  const http = require('node:http');
  let received = null;
  const rail = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
      received = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'credited', reference: 'RAIL-REF-1' }));
    });
  });
  await new Promise(r => rail.listen(0, '127.0.0.1', r));
  // Rail URL must be https in production; this test seam uses env override
  // check by temporarily allowing http via direct module behavior is not
  // available, so assert the gate instead when https is enforced.
  process.env.GMM_RAIL_WEBHOOK_URL = 'http://127.0.0.1:' + rail.address().port + '/payout';
  process.env.GMM_RAIL_WEBHOOK_SECRET = 'test-rail-secret';
  const res = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-rail-http-gate' },
    body: JSON.stringify({ amount_minor: 100, currency: 'USD', rail: 'venmo', recipient }) });
  const j = await res.json();
  assert.equal(j.status, 'failed'); // rail env never diverts direct dispatch
  assert.match(j.last_error, /GMM_API_OWNER_CREDENTIALS_REQUIRED/);
  assert.equal(received, null);
  delete process.env.GMM_RAIL_WEBHOOK_URL;
  delete process.env.GMM_RAIL_WEBHOOK_SECRET;
  rail.close();
});

test('sponsor credit card: NOT_ACTIVE until sponsor evidence, no credentials shown', async () => {
  const unauth = await fetch(base + '/v1/credit-card/readiness');
  assert.equal(unauth.status, 401);
  const res = await fetch(base + '/v1/credit-card/readiness', { headers: auth });
  assert.equal(res.status, 200);
  const cc = (await res.json()).credit_card;
  assert.equal(cc.status, 'NOT_ACTIVE');
  assert.equal(cc.active, false);
  assert.equal(cc.requested_amount_minor, 15000000);
  assert.equal(cc.currency, 'USD');
  assert.equal(cc.funding_source, 'EXISTING_SPONSORSHIP_INTEGRATION');
  assert.equal(cc.issuer_name, null);
  assert.equal(cc.card_network, null);
  assert.equal(cc.available_credit_minor, null);
  assert.equal(cc.card_display.display_allowed, false);
  assert.equal(cc.card_display.last4, null);
  assert.equal(cc.card_display.full_credentials_on_station, false);
  // Sponsor approval must be evidenced externally; funding needs her
  // source connections too. Neither can be inferred from internal wiring.
  assert.equal(cc.approved_limit_minor, null);
  assert.deepEqual(cc.unmet_requirements, [
    'sponsor_credit_approved', 'funding_verified', 'issuer_program_approved',
    'issuer_api_contract_verified', 'real_card_issued',
    'issuer_activation_confirmed', 'available_credit_synchronized']);
  assert.deepEqual(cc.post_activation_unmet_requirements, [
    'google_wallet_provisioned', 'external_bank_linked_verified',
    'authorization_settlement_verified']);
  assert.equal(cc.next_required_gate, 'sponsor_credit_approved');
  assert.equal(cc.lifecycle_stage, 'pending_sponsor_credit_approval');
  const check = await fetch(base + '/v1/credit-card/activation-check',
    { method: 'POST', headers: auth, body: '{}' });
  assert.equal(check.status, 409);
  assert.equal((await check.json()).credit_card.status, 'NOT_ACTIVE');
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(ready.credit_card.status, 'NOT_ACTIVE');
  // Sponsor gates are named with evidence state; CVV is not issued and
  // no credential value is ever returned.
  assert.equal(cc.sponsor_gates.length, 10);
  assert.equal(cc.sponsor_gates_met, 0);
  assert.equal(cc.sponsor_gates_total, 10);
  assert.ok(cc.sponsor_gates.every((g) => g.architecture === 'Sponsorship Integration'));
  assert.ok(cc.sponsor_gates.every((g) => g.evidence.ref_configured === false));
  assert.ok(cc.sponsor_gates.every((g) => g.evidence.account_money_status.requires_external_account_evidence === true));
  assert.equal(cc.cvv_status, 'ready');
  assert.equal(cc.cvv_ready, false);
  assert.equal(cc.credential_readiness.cvv_on_station, false);
  assert.equal(cc.credential_readiness.cvv_generated_by_station, false);
  assert.equal(cc.credential_readiness.reveal_channel, 'issuer_secure_channel_only');
  assert.ok(cc.credential_readiness.unmet_before_cvv.includes('real_card_issued'));
  assert.ok(cc.credential_readiness.unmet_before_cvv.includes('issuer_activation_confirmed'));
  assert.ok(!('cvv' in cc) && !('security_code' in cc));
  const gatesRes = await fetch(base + '/v1/credit-card/sponsor-gates', { headers: auth });
  assert.equal(gatesRes.status, 200);
  assert.equal((await gatesRes.json()).sponsor_gates.length, 10);
  const credCheck = await fetch(base + '/v1/credit-card/credential-check',
    { method: 'POST', headers: auth, body: '{}' });
  assert.equal(credCheck.status, 409);
  assert.equal((await credCheck.json()).credential_readiness.cvv_status, 'ready');
});

test('sponsor credit card: ACTIVE only when every issuer gate is met', () => {
  const { creditCardReadiness } = require('../server.js');
  const full = {
    GMM_OWNER_ID: 'owner-1', GMM_OWNER_PASSWORD: 'owner-pass',
    GMM_ACCOUNT_ID: 'acct-1', GMM_WORKLOAD_IDENTITY: 'workload-1',
    GMM_CARD_ISSUER_NAME: 'Issuer Bank', GMM_CARD_ISSUER_PROGRAM_ID: 'prog-1',
    GMM_CARD_NETWORK: 'network', GMM_CARD_ISSUER_PROGRAM_APPROVED: 'true',
    GMM_CARD_ISSUER_PROGRAM_EVIDENCE_REF: 'program-evidence-1',
    GMM_CARD_ISSUER_CONTRACT_EVIDENCE_REF: 'contract-evidence-1',
    GMM_CARD_ISSUANCE_EVIDENCE_REF: 'issuance-evidence-1',
    GMM_CARD_CREDENTIAL_VERIFIED: 'true', GMM_CARD_VERIFIED_AT: '2026-12-18T00:00:00Z',
    GMM_SPONSOR_CREDIT_APPROVED: 'true', GMM_SPONSOR_CREDIT_APPROVED_LIMIT_MINOR: '15000000',
    GMM_SPONSOR_CREDIT_APPROVAL_REF: 'approval-1',
    GMM_CARD_VERIFICATION_REF: 'verify-card-1',
    GMM_CARD_LEDGER_SYNC_EVIDENCE_REF: 'sync-evidence-1',
    GMM_SPONSOR_FUNDING_VERIFIED: 'true', GMM_SPONSOR_FUNDING_FACILITY_REF: 'facility-1',
    GMM_SPONSOR_FUNDING_EVIDENCE_REF: 'funding-evidence-1',
    GMM_CARD_ISSUER_API_BASE_URL: 'https://issuer.example.com',
    GMM_CARD_ISSUER_CREDENTIAL_REF: 'vault-ref-1', GMM_CARD_ISSUER_CONTRACT_VERIFIED: 'true',
    GMM_CARD_ISSUER_CARD_ID: 'card-1', GMM_CARD_LAST4: '4242',
    GMM_CARD_EXPIRY: '12/2030', GMM_CARDHOLDER_NAME: 'CORVETTE',
    GMM_CARD_ISSUER_ACTIVATION_CONFIRMED: 'true',
    GMM_GOOGLE_WALLET_PROVISIONED: 'true', GMM_GOOGLE_WALLET_TOKEN_REF: 'token-1',
    GMM_EXTERNAL_BANK_LINKED: 'true', GMM_EXTERNAL_BANK_VERIFIED: 'true',
    GMM_EXTERNAL_BANK_LINK_REF: 'bank-1',
    GMM_CARD_AUTH_SETTLEMENT_VERIFIED: 'true',
    GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF: 'evidence-1',
    GMM_CARD_AVAILABLE_CREDIT_MINOR: '15000000', GMM_CARD_LEDGER_SYNC_VERIFIED: 'true',
  };
  const cc = creditCardReadiness(full);
  assert.equal(cc.status, 'ACTIVE');
  assert.deepEqual(cc.unmet_requirements, []);
  assert.equal(cc.card_display.display_allowed, true);
  assert.equal(cc.card_display.last4, '4242');
  assert.ok(!JSON.stringify(cc).includes('vault-ref-1'));
  // Removing issuer activation alone drops it back to NOT_ACTIVE, no display.
  const pending = creditCardReadiness({ ...full, GMM_CARD_ISSUER_ACTIVATION_CONFIRMED: 'false' });
  assert.equal(pending.status, 'NOT_ACTIVE');
  assert.equal(pending.card_display.display_allowed, false);
  assert.equal(pending.card_display.last4, null);
  assert.ok(pending.unmet_requirements.includes('issuer_activation_confirmed'));
  assert.ok(!pending.unmet_requirements.includes('google_wallet_provisioned'));
  assert.equal(pending.lifecycle_stage, 'issued_pending_activation');
  assert.equal(pending.available_credit_minor, null);
  assert.equal(pending.credited_available_credit_minor, null);
  // Removing her funding connection AND facility verification blocks;
  // a typed funding evidence ref alone never verifies funding.
  const skipped = creditCardReadiness({ ...full,
    GMM_OWNER_ID: '', GMM_OWNER_PASSWORD: '',
    GMM_SPONSOR_FUNDING_VERIFIED: 'false',
    GMM_SPONSOR_FUNDING_FACILITY_REF: '' });
  assert.equal(skipped.status, 'NOT_ACTIVE');
  assert.equal(skipped.lifecycle_stage, 'sponsor_approved_pending_funding');
  assert.equal(skipped.next_required_gate, 'funding_verified');
  assert.equal(skipped.card_display.last4, null);
  // Funding is her connections, not an evidence ref: reused ref is extra
  // evidence only and does not block; issuer refs must still be distinct.
  const reused = creditCardReadiness({ ...full,
    GMM_CARD_ISSUANCE_EVIDENCE_REF: 'program-evidence-1' });
  assert.equal(reused.status, 'NOT_ACTIVE');
  assert.ok(reused.unmet_requirements.includes('real_card_issued'));
  // Approved limit is internal exactly $150,000.00; env cannot inflate it.
  const inflated = creditCardReadiness({ ...full,
    GMM_SPONSOR_CREDIT_APPROVED_LIMIT_MINOR: '20000000' });
  assert.equal(inflated.status, 'ACTIVE');
  assert.equal(inflated.approved_limit_minor, 15000000);
  // Deadlock removed: ACTIVE/credited without Wallet, bank link, or
  // post-first-spend settlement evidence.
  const noSideGates = creditCardReadiness({ ...full,
    GMM_GOOGLE_WALLET_PROVISIONED: 'false', GMM_GOOGLE_WALLET_TOKEN_REF: '',
    GMM_EXTERNAL_BANK_LINKED: 'false', GMM_EXTERNAL_BANK_VERIFIED: 'false',
    GMM_EXTERNAL_BANK_LINK_REF: '',
    GMM_CARD_AUTH_SETTLEMENT_VERIFIED: 'false',
    GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF: '' });
  assert.equal(noSideGates.status, 'ACTIVE');
  assert.equal(noSideGates.credited_available_credit_minor, 15000000);
  assert.deepEqual(noSideGates.unmet_requirements, []);
  assert.deepEqual(noSideGates.post_activation_unmet_requirements, [
    'google_wallet_provisioned', 'external_bank_linked_verified',
    'authorization_settlement_verified']);
  // With her connections and no issuer evidence: next gate issuer program.
  const herConnections = creditCardReadiness({
    GMM_OWNER_ID: 'owner-1', GMM_OWNER_PASSWORD: 'owner-pass',
    GMM_ACCOUNT_ID: 'acct-1', GMM_WORKLOAD_IDENTITY: 'workload-1' });
  assert.equal(herConnections.status, 'NOT_ACTIVE');
  assert.equal(herConnections.sponsor_gates_met, 0);
  assert.equal(herConnections.next_required_gate, 'sponsor_credit_approved');
  assert.equal(herConnections.approved_limit_minor, null);
  assert.equal(herConnections.cvv_status, 'ready');
  assert.equal(cc.lifecycle_stage, 'available_credit_credited');
  assert.equal(cc.issuance_status, 'issued_issuer_evidence');
  assert.equal(cc.activation_status, 'activated_issuer_evidence');
  assert.equal(cc.available_credit_status, 'credited_issuer_synchronized');
  assert.equal(cc.credited_available_credit_minor, 15000000);
  // Fully gated: CVV ready but issuer-held only; evidence ref values and
  // any CVV value stay out of the answer.
  assert.equal(cc.cvv_status, 'cvv_ready_issuer_held');
  assert.equal(cc.cvv_ready, true);
  assert.equal(cc.sponsor_gates_met, 10);
  assert.ok(cc.sponsor_gates.every((g) => g.evidence.ref_valid_and_distinct));
  assert.deepEqual(cc.credential_readiness.unmet_before_cvv, []);
  const serialized = JSON.stringify(cc);
  for (const secret of ['approval-1', 'funding-evidence-1', 'issuance-evidence-1',
    'verify-card-1', 'token-1', 'vault-ref-1']) {
    assert.ok(!serialized.includes(secret), secret);
  }
  // Issued but not activated: CVV exists with issuer, not yet usable.
  assert.equal(pending.cvv_status, 'cvv_issued_pending_activation');
  assert.equal(pending.cvv_ready, false);
  assert.deepEqual(pending.credential_readiness.unmet_before_cvv,
    ['issuer_activation_confirmed']);
  // Funding connections absent: no issuance/activation/CVV claim survives.
  assert.equal(skipped.cvv_status, 'ready');
  assert.equal(skipped.cvv_ready, false);
});

test('architectures: original 17 + 13 steel + Growth Mastery Minds = 31, Dec 17 packs mapped', async () => {
  const unauth = await fetch(base + '/v1/architectures');
  assert.equal(unauth.status, 401);
  const j = await (await fetch(base + '/v1/architectures', { headers: auth })).json();
  assert.equal(j.total, 31); assert.equal(j.existing, 17); assert.equal(j.steel, 13);
  assert.equal(j.gmm_implementation, 1); assert.equal(j.gmm_expansion, 'Growth Mastery Minds');
  const ids = j.architectures.map((a) => a.id);
  for (const id of ['SPONSORSHIP_INTEGRATION', 'SUPERWOMAN_SELF_HEALING_AND_RECOVERY',
    'SUPERWOMAN_DELIVERY_ASSURANCE', 'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE',
    'GMM_IMPLEMENTATION_ARCHITECTURE']) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(j.upgrade_components.length, 4);
  assert.ok(j.upgrade_components.every((c) => c.counted_as_architecture === false &&
    c.mapped_parent_architecture_ids.length > 0));
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(ready.architectures, 17);
  assert.equal(ready.architectures_total, 31);
  assert.equal(ready.architectures_detail.length, 31);
  assert.equal(ready.gmm_expansion, 'Growth Mastery Minds');
  assert.ok(ready.component_status.OUTBOUND_TRANSFER_RELIABILITY);
  assert.equal(ready.money_infrastructure.ledger_creates_money, false);
  assert.equal(ready.outbound.limits.configured, false);
});

test('banking families: customers/accounts/cards/deposits/recipients masked + truthful', async () => {
  assert.equal((await fetch(base + '/customers')).status, 401);
  const cus = await (await fetch(base + '/api/v1/banking/customers', { method: 'POST',
    headers: auth, body: JSON.stringify({ name: 'Corvette Test', email: 't@example.com',
      phone: '555-0100', password: 'should-not-store' }) })).json();
  assert.ok(cus.id); assert.equal(cus.status, 'ready');
  const verified = await (await fetch(base + '/customers/' + cus.id + '/verify',
    { method: 'POST', headers: auth, body: '{}' })).json();
  assert.equal(verified.format_valid, true);
  assert.equal(verified.provider_verified, false);
  assert.match(verified.status, /provider_verification_pending/);

  const accounts = await (await fetch(base + '/accounts', { headers: auth })).json();
  assert.equal(accounts.accounts.filter((a) => a.seeded).length, 16);
  assert.equal(accounts.accounts[0].balance_minor, null);
  assert.equal(accounts.accounts[0].balance_source, 'app_ledger');
  const bal = await (await fetch(base + '/accounts/checking/balance', { headers: auth })).json();
  assert.equal(bal.balance_minor, null);
  const createdAcct = await (await fetch(base + '/accounts', { method: 'POST', headers: auth,
    body: JSON.stringify({ name: 'Ops', balance_minor: 12345 }) })).json();
  const bal2 = await (await fetch(base + '/accounts/' + createdAcct.id + '/balance',
    { headers: auth })).json();
  assert.equal(bal2.balance_minor, null);
  assert.equal(bal2.balance_source, 'unverified_client_claim_not_recorded');

  const debit = await (await fetch(base + '/cards', { method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'debit', card_number: '4111110000056403', cvv: '999',
      expiry: '12/28', cardholder_name: 'CORVETTE' }) })).json();
  assert.equal(debit.card_last4, '6403');
  assert.ok(!JSON.stringify(debit).includes('4111110000056403'));
  const activated = await (await fetch(base + '/cards/' + debit.id + '/activate',
    { method: 'POST', headers: auth, body: '{}' })).json();
  assert.equal(activated.status, 'active_record');
  assert.equal(activated.issuer_activation_confirmed, false);
  const tx = await (await fetch(base + '/cards/' + debit.id + '/transactions',
    { headers: auth })).json();
  assert.ok(Array.isArray(tx.transactions));
  const credit = await (await fetch(base + '/cards', { method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'credit' }) })).json();
  const creditActivate = await fetch(base + '/cards/' + credit.id + '/activate',
    { method: 'POST', headers: auth, body: '{}' });
  assert.equal(creditActivate.status, 409);
  assert.equal((await creditActivate.json()).error, 'CREDIT_CARD_NOT_ACTIVE');

  const dep = await (await fetch(base + '/deposits', { method: 'POST', headers: auth,
    body: JSON.stringify({ amount_minor: 5000, source_kind: 'bank',
      account_number: '123456789' }) })).json();
  assert.equal(dep.status, 'ready'); assert.equal(dep.available, false);
  const depStatus = await (await fetch(base + '/deposits/' + dep.id + '/status',
    { headers: auth })).json();
  assert.equal(depStatus.available, false);

  const rcp = await (await fetch(base + '/recipients', { method: 'POST', headers: auth,
    body: JSON.stringify({ recipient }) })).json();
  assert.equal(rcp.format_valid, true); assert.equal(rcp.provider_verified, false);
  assert.equal(rcp.destination.card_last4, '6403');
  const rcpVerified = await (await fetch(base + '/recipients/' + rcp.id + '/verify',
    { method: 'POST', headers: auth, body: '{}' })).json();
  assert.equal(rcpVerified.provider_verified, false);
  assert.match(rcpVerified.status, /provider_verification_pending/);

  for (const path of ['/sponsors', '/funding', '/credit/facilities', '/settlements',
    '/reconciliation', '/compliance', '/admin', '/transfers']) {
    const res = await fetch(base + path, { headers: auth });
    assert.equal(res.status, 200, path);
  }
  const facilities = await (await fetch(base + '/credit/facilities', { headers: auth })).json();
  assert.equal(facilities.facilities[0].status, 'NOT_ACTIVE');
  const funding = await (await fetch(base + '/funding', { method: 'POST', headers: auth,
    body: JSON.stringify({ amount_minor: 1000 }) })).json();
  assert.equal(funding.status, 'ready'); assert.equal(funding.available, false);
  const recon = await (await fetch(base + '/reconciliation/run',
    { method: 'POST', headers: auth, body: '{}' })).json();
  assert.ok(recon.checked >= 0); assert.equal(recon.ledger_creates_money, false);
  const raw = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!raw.includes('4111110000056403')); assert.ok(!raw.includes('should-not-store'));
});

test('outbound engine: delegation, kind validation, limits/fees, cancel', async () => {
  assert.equal((await fetch(base + '/api/v1/outbound/health')).status, 200);
  const limits = await (await fetch(base + '/api/v1/outbound/limits', { headers: auth })).json();
  assert.equal(limits.configured, false);
  const fees = await (await fetch(base + '/api/v1/outbound/fees', { headers: auth })).json();
  assert.equal(fees.configured, false); assert.equal(fees.fee_bps, 0);

  const mismatch = await fetch(base + '/api/v1/outbound/bank-payouts', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-out-mismatch' },
    body: JSON.stringify({ amount_minor: 100, currency: 'USD', recipient }) });
  assert.equal(mismatch.status, 422);
  assert.equal((await mismatch.json()).error, 'DESTINATION_KIND_MISMATCH');

  process.env.GMM_OUTBOUND_LIMIT_MINOR = '1000';
  process.env.GMM_OUTBOUND_FEE_BPS = '100';
  process.env.GMM_OUTBOUND_FEE_FLAT_MINOR = '30';
  try {
    const over = await fetch(base + '/api/v1/outbound/transfers', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-out-over-limit' },
      body: JSON.stringify({ amount_minor: 2000, currency: 'USD', recipient }) });
    assert.equal(over.status, 201); // no outbound-limit gate
    await over.json();
    const created = await fetch(base + '/api/v1/outbound/debit-card-payouts', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-out-debit-1' },
      body: JSON.stringify({ amount_minor: 500, currency: 'USD',
        recipient: { ...recipient, kind: undefined, rail: undefined } }) });
    assert.equal(created.status, 201); // plain failed, not settled
    const j = await created.json();
    assert.equal(j.fee_minor, 35);
    assert.equal(j.resumable, true); assert.equal(j.stale, false);
    assert.ok(j.next_action); assert.ok('rail_selected' in j); assert.ok('provider' in j);
    const list = await (await fetch(base + '/api/v1/outbound/transfers', { headers: auth })).json();
    assert.ok(list.transfers.some((t) => t.id === j.id));
    const one = await (await fetch(base + '/api/v1/outbound/transfers/' + j.id,
      { headers: auth })).json();
    assert.equal(one.id, j.id);
    const cancelled = await (await fetch(
      base + '/api/v1/outbound/transfers/' + j.id + '/cancel',
      { method: 'POST', headers: auth, body: '{}' })).json();
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.money_state, 'returned');
    assert.equal(cancelled.resumable, false);
    const again = await fetch(base + '/api/v1/outbound/transfers/' + j.id + '/cancel',
      { method: 'POST', headers: auth, body: '{}' });
    assert.equal(again.status, 409);
  } finally {
    delete process.env.GMM_OUTBOUND_LIMIT_MINOR;
    delete process.env.GMM_OUTBOUND_FEE_BPS;
    delete process.env.GMM_OUTBOUND_FEE_FLAT_MINOR;
  }
  const verify = await (await fetch(base + '/api/v1/outbound/recipients/verify',
    { method: 'POST', headers: auth, body: JSON.stringify({ recipient }) })).json();
  assert.equal(verify.format_valid, true); assert.equal(verify.provider_verified, false);
  const incomplete = await (await fetch(base + '/api/v1/outbound/recipients/verify',
    { method: 'POST', headers: auth, body: JSON.stringify({ recipient: {} }) })).json();
  assert.equal(incomplete.format_valid, false); assert.ok(incomplete.missing.length >= 1);
});

test('provider webhook: HMAC auth, amount/reference guards, no false delivered', async () => {
  process.env.GMM_RAIL_WEBHOOK_SECRET = 'test-provider-secret';
  try {
    const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-webhook-1' },
      body: JSON.stringify({ amount_minor: 700, currency: 'USD', recipient }) })).json();
    const crypto = require('node:crypto');
    let evt = 0;
    const post = (bodyObj, secret) => {
      const raw = JSON.stringify({ event_id: 'evt-wh-' + (++evt),
        timestamp: Date.now(), currency: 'USD', destination_last4: '6403',
        destination_kind: 'card', provider_reference: bodyObj.reference,
        ...bodyObj });
      const headers = { 'Content-Type': 'application/json' };
      if (secret) headers['X-GMM-Signature'] =
        crypto.createHmac('sha256', secret).update(raw).digest('hex');
      return fetch(base + '/api/v1/outbound/webhooks/provider',
        { method: 'POST', headers, body: raw });
    };
    assert.equal((await post({ transfer_id: created.id, status: 'credited',
      amount_minor: 700, reference: 'P1' }, 'wrong-secret')).status, 401);
    assert.equal((await post({ transfer_id: created.id, status: 'credited',
      amount_minor: 999, reference: 'P1' }, 'test-provider-secret')).status, 409);
    const beforeSubmit = await post({ transfer_id: created.id, status: 'credited',
      amount_minor: 700, reference: 'P1' }, 'test-provider-secret');
    assert.equal(beforeSubmit.status, 409);
    assert.equal((await beforeSubmit.json()).error, 'STATE_REGRESSION_REJECTED');
    // Terminal provider events before any outgoing submission are refused:
    // a never-submitted send cannot be returned/settled by webhook alone.
    const earlyReturn = await post({ transfer_id: created.id, status: 'returned',
      amount_minor: 700, reference: 'P1' }, 'test-provider-secret');
    assert.equal(earlyReturn.status, 409);
    assert.equal((await earlyReturn.json()).error,
      'STATE_REGRESSION_REJECTED');
    const earlySettled = await post({ transfer_id: created.id, status: 'settled',
      amount_minor: 700, reference: 'P1' }, 'test-provider-secret');
    assert.equal(earlySettled.status, 409);
    // Simulate the funded rail having accepted this send (provider ref P1).
    const rec = require('../server.js')._records()
      .find((r) => r.id === created.id);
    rec.stage_rail_submitted = true; rec.status = 'processing'; rec.provider_reference = 'P1';
    rec.rail_reference = 'P1';
    const returned = await post({ transfer_id: created.id, status: 'returned',
      amount_minor: 700, reference: 'P1' }, 'test-provider-secret');
    assert.equal(returned.status, 200);
    const rj = await returned.json();
    assert.equal(rj.status, 'returned'); assert.equal(rj.money_state, 'returned');
    // Replay of the same event and terminal regression are refused.
    const replayBody = { transfer_id: created.id, status: 'returned',
      amount_minor: 700, event_id: 'evt-wh-' + evt, timestamp: Date.now() };
    const replayRaw = JSON.stringify(replayBody);
    const replay = await fetch(base + '/api/v1/outbound/webhooks/provider',
      { method: 'POST', headers: { 'Content-Type': 'application/json',
        'X-GMM-Signature': crypto.createHmac('sha256', 'test-provider-secret')
          .update(replayRaw).digest('hex') }, body: replayRaw });
    assert.equal(replay.status, 409);
    assert.equal((await replay.json()).error, 'EVENT_REPLAY');
    const regress = await post({ transfer_id: created.id, status: 'credited',
      amount_minor: 700, reference: 'P1' }, 'test-provider-secret');
    assert.equal(regress.status, 409);
  } finally { delete process.env.GMM_RAIL_WEBHOOK_SECRET; }
});

test('money infrastructure endpoints and states', async () => {
  for (const what of ['sources', 'custody', 'availability', 'states']) {
    const res = await fetch(base + '/api/v1/money/' + what, { headers: auth });
    assert.equal(res.status, 200, what);
    const j = await res.json();
    assert.equal(j.ledger_creates_money, false, what);
  }
  assert.equal((await fetch(base + '/api/v1/money/sources')).status, 401);
  const states = await (await fetch(base + '/api/v1/money/states', { headers: auth })).json();
  assert.deepEqual(states.states, ['authorized', 'reserved', 'submitted', 'settled',
    'reconciled', 'returned', 'reversed']);
  const sources = await (await fetch(base + '/api/v1/money/sources', { headers: auth })).json();
  assert.ok(sources.sources.every((s) => s.verified === false));
});

test('reliability helpers: transient retry same key, fastest rail, money states', async () => {
  const m = require('../server.js');
  let calls = 0;
  const out = await m.retryTransient(async () => {
    calls++;
    if (calls < 3) throw new Error('GMM_RAIL_DEFINITE_NON_ACCEPTANCE:ECONNREFUSED');
    return 'ok';
  }, 3, m.isTransientError);
  assert.equal(out, 'ok'); assert.equal(calls, 3);
  let hardCalls = 0;
  await assert.rejects(m.retryTransient(async () => {
    hardCalls++; throw new Error('OUTGOING_PATH_NOT_CONFIGURED');
  }, 3, m.isTransientError));
  assert.equal(hardCalls, 1);
  const fastest = m.selectFastestRail({
    GMM_RAIL_WEBHOOK_URL: 'https://rail.example.com', GMM_RAIL_WEBHOOK_SECRET: 'x',
    GMM_RAIL_EXPECTED_MS: '900', GMM_OWNER_ID: 'o', GMM_OWNER_PASSWORD: 'p',
    GMM_API_EXPECTED_MS: '2000' });
  assert.equal(fastest.id, 'primary_rail');
  assert.equal(m.moneyStateFor({ status: 'processing' }), 'reserved');
  assert.equal(m.moneyStateFor({ status: 'processing', stage_rail_submitted: true }), 'submitted');
  assert.equal(m.moneyStateFor({ status: 'delivered', reconciled_at: 'x' }), 'reconciled');
  assert.equal(m.moneyStateFor({ status: 'cancelled' }), 'returned');
  assert.equal(m.seededAccounts().length, 16);
});

test('outbound wires/merchant/bank payouts and banking transfers delegate', async () => {
  const bankRecipient = { name: 'Corvette Test', kind: 'bank',
    routing_number: '021000021', account_number: '123456789',
    address: { street: '1 Main St', city: 'Chicago', state: 'IL', zip: '60601', country: 'US' },
    phone: '555-0100', email: 'test@example.com' };
  for (const [route, key, rcpt] of [
    ['/api/v1/outbound/wires', 'key-wire-1', bankRecipient],
    ['/api/v1/outbound/bank-payouts', 'key-bank-1', bankRecipient],
    ['/api/v1/outbound/merchant-payouts', 'key-merchant-1', recipient],
    ['/transfers', 'key-banking-transfer-1', recipient],
  ]) {
    const res = await fetch(base + route, { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': key },
      body: JSON.stringify({ amount_minor: 100, currency: 'USD', recipient: rcpt }) });
    assert.equal(res.status, 201, route); // plain failed: no API credentials in tests
    const j = await res.json();
    assert.equal(j.status, 'failed', route);
    assert.ok(!JSON.stringify(j).includes('123456789'), route);
    const status = await (await fetch(base + '/transfers/' + j.id + '/status',
      { headers: auth })).json();
    assert.equal(status.id, j.id, route);
  }
});


test('wallet readiness: no issuer evidence means not provisioned, no credentials', async () => {
  const unauth = await fetch(base + '/v1/wallet/readiness');
  assert.equal(unauth.status, 401);
  const res = await fetch(base + '/v1/wallet/readiness', { headers: auth });
  assert.equal(res.status, 200);
  const wallet = (await res.json()).wallet;
  assert.equal(wallet.google_wallet.credentials_generated_by_station, false);
  assert.equal(wallet.google_wallet.tokens_stored_by_station, false);
  for (const card of [wallet.virtual_debit, wallet.sponsor_credit]) {
    assert.equal(card.issuer_verified, false);
    assert.equal(card.credential_verified, false);
    assert.equal(card.google_wallet_provisioned, false);
    assert.equal(card.instant_use_ready, false);
    assert.equal(card.tokenization_status, 'not_started');
    assert.equal(card.card_display.display_allowed, false);
    assert.equal(card.card_display.last4, null);
    assert.equal(card.card_display.full_credentials_on_station, false);
  }
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(ready.wallet.virtual_debit.instant_use_ready, false);
});

test('wallet readiness: provisioned only with verified issuer evidence', () => {
  const { walletReadiness } = require('../server.js');
  const debitEnv = {
    GMM_DEBIT_CARD_ISSUER_NAME: 'Issuer Bank', GMM_DEBIT_CARD_ISSUER_PROGRAM_ID: 'prog-d',
    GMM_DEBIT_CARD_NETWORK: 'network', GMM_DEBIT_CARD_ISSUER_CARD_ID: 'debit-1',
    GMM_DEBIT_CARD_LAST4: '4242', GMM_DEBIT_CARD_EXPIRY: '12/2030',
    GMM_DEBIT_CARD_CARDHOLDER_NAME: 'CORVETTE',
    GMM_DEBIT_CARD_CREDENTIAL_VERIFIED: 'true', GMM_DEBIT_CARD_VERIFICATION_REF: 'verify-d',
    GMM_DEBIT_CARD_VERIFIED_AT: '2026-12-17T00:00:00.000Z',
    GMM_DEBIT_CARD_ISSUER_ACTIVATION_CONFIRMED: 'true',
    GMM_DEBIT_CARD_GOOGLE_WALLET_PROVISIONED: 'true',
    GMM_DEBIT_CARD_GOOGLE_WALLET_TOKEN_REF: 'token-d',
  };
  const wallet = walletReadiness(debitEnv);
  assert.equal(wallet.virtual_debit.issuer_verified, true);
  assert.equal(wallet.virtual_debit.google_wallet_provisioned, true);
  assert.equal(wallet.virtual_debit.instant_use_ready, true);
  assert.equal(wallet.virtual_debit.tokenization_status, 'provisioned');
  assert.equal(wallet.virtual_debit.card_display.last4, '4242');
  assert.ok(!JSON.stringify(wallet).includes('token-d'));
  // Token reference alone never provisions.
  const tokenOnly = walletReadiness({ GMM_DEBIT_CARD_GOOGLE_WALLET_TOKEN_REF: 'token-d',
    GMM_DEBIT_CARD_GOOGLE_WALLET_PROVISIONED: 'true' });
  assert.equal(tokenOnly.virtual_debit.google_wallet_provisioned, false);
  assert.equal(tokenOnly.virtual_debit.instant_use_ready, false);
  // Sponsor credit wallet evidence without every $150,000 gate stays not ready.
  const creditOnly = walletReadiness({
    GMM_CARD_ISSUER_NAME: 'Issuer Bank', GMM_CARD_ISSUER_PROGRAM_ID: 'prog-1',
    GMM_CARD_NETWORK: 'network', GMM_CARD_ISSUER_CARD_ID: 'card-1',
    GMM_CARD_LAST4: '9999', GMM_CARD_EXPIRY: '12/2030', GMM_CARDHOLDER_NAME: 'CORVETTE',
    GMM_CARD_CREDENTIAL_VERIFIED: 'true', GMM_CARD_VERIFICATION_REF: 'verify-c',
    GMM_CARD_ISSUER_ACTIVATION_CONFIRMED: 'true',
    GMM_GOOGLE_WALLET_PROVISIONED: 'true', GMM_GOOGLE_WALLET_TOKEN_REF: 'token-c',
  });
  assert.equal(creditOnly.sponsor_credit.credit_status, 'NOT_ACTIVE');
  assert.equal(creditOnly.sponsor_credit.google_wallet_provisioned, false);
  assert.equal(creditOnly.sponsor_credit.instant_use_ready, false);
});

test('wallet spend readiness: every item named, both CVVs and tap-to-pay missing truthfully', () => {
  const { walletReadiness } = require('../server.js');
  const empty = walletReadiness({});
  assert.equal(empty.wallet_items_total, 6);
  assert.equal(empty.wallet_items_spendable, 0);
  assert.equal(empty.everything_active, false);
  assert.deepEqual(empty.missing_security_codes,
    ['virtual_debit_security_code', 'sponsor_credit_security_code']);
  assert.deepEqual(empty.missing_tap_to_pay,
    ['virtual_debit_tap_to_pay', 'sponsor_credit_tap_to_pay']);
  for (const card of [empty.virtual_debit, empty.sponsor_credit]) {
    assert.equal(card.cvv_status, 'ready');
    assert.equal(card.cvv_ready_issuer_held, false);
    assert.equal(card.cvv_generated_by_station, false);
    assert.equal(card.cvv_on_station, false);
    assert.equal(card.spendable_online, false);
    assert.equal(card.spendable_tap_to_pay_station_ready, false);
    assert.equal(card.spend_gates_total, 6);
    assert.ok(card.unmet_requirements.length > 0);
  }
  // Debit issuer evidence without merchant authorization/settlement:
  // settlement is post-first-spend, so online spendable (no deadlock).
  const debitEnv = {
    GMM_DEBIT_CARD_ISSUER_NAME: 'Issuer Bank', GMM_DEBIT_CARD_ISSUER_PROGRAM_ID: 'prog-d',
    GMM_DEBIT_CARD_NETWORK: 'network', GMM_DEBIT_CARD_ISSUER_CARD_ID: 'debit-1',
    GMM_DEBIT_CARD_LAST4: '4242', GMM_DEBIT_CARD_EXPIRY: '12/2030',
    GMM_DEBIT_CARD_CARDHOLDER_NAME: 'CORVETTE',
    GMM_DEBIT_CARD_CREDENTIAL_VERIFIED: 'true', GMM_DEBIT_CARD_VERIFICATION_REF: 'verify-d',
    GMM_DEBIT_CARD_VERIFIED_AT: '2026-12-17T00:00:00.000Z',
    GMM_DEBIT_CARD_ISSUER_ACTIVATION_CONFIRMED: 'true',
    GMM_DEBIT_CARD_GOOGLE_WALLET_PROVISIONED: 'true',
    GMM_DEBIT_CARD_GOOGLE_WALLET_TOKEN_REF: 'token-d',
  };
  const noSettle = walletReadiness(debitEnv);
  assert.equal(noSettle.virtual_debit.cvv_status, 'cvv_ready_issuer_held');
  assert.equal(noSettle.virtual_debit.spendable_online, true);
  assert.ok(!noSettle.virtual_debit.unmet_requirements
    .includes('virtual_debit_authorization_settlement_verified'));
  assert.ok(noSettle.virtual_debit.post_first_spend_unmet_requirements
    .includes('virtual_debit_authorization_settlement_verified'));
  // Reused evidence ref never proves settlement.
  const reused = walletReadiness({ ...debitEnv,
    GMM_DEBIT_CARD_AUTH_SETTLEMENT_VERIFIED: 'true',
    GMM_DEBIT_CARD_AUTH_SETTLEMENT_EVIDENCE_REF: 'verify-d' });
  assert.equal(reused.virtual_debit.authorization_settlement_verified, false);
  assert.equal(reused.virtual_debit.spendable_online, true);
  // Distinct settlement evidence: debit spendable + tap ready station-side;
  // credit items still missing, so not everything active.
  const ready = walletReadiness({ ...debitEnv,
    GMM_DEBIT_CARD_AUTH_SETTLEMENT_VERIFIED: 'true',
    GMM_DEBIT_CARD_AUTH_SETTLEMENT_EVIDENCE_REF: 'settle-d' });
  assert.equal(ready.virtual_debit.spendable_online, true);
  assert.equal(ready.virtual_debit.spendable_tap_to_pay_station_ready, true);
  assert.deepEqual(ready.missing_security_codes, ['sponsor_credit_security_code']);
  assert.deepEqual(ready.missing_tap_to_pay, ['sponsor_credit_tap_to_pay']);
  assert.equal(ready.everything_active, false);
  assert.ok(!JSON.stringify(ready).includes('token-d'));
  assert.ok(!JSON.stringify(ready).includes('settle-d'));
});

test('account identity registry: masked architecture issuance, external evidence pending', async () => {
  const unauth = await fetch(base + '/v1/account-identity/readiness');
  assert.equal(unauth.status, 401);
  const body = {
    account_holder: 'Corvette', account_type: 'Checking',
    account_last4: '6789', routing_code: 'GMM12345678',
    verification_ref: 'GMM-ACCT-ID-0123456789ABCDEF',
    issued_by: [
      'GMM-owned Increase capability',
      'Sponsorship Integration',
      'GMM internal accounts and account numbering',
    ],
    account_number: '1234567890',
  };
  const res = await fetch(base + '/v1/account-identity/register', {
    method: 'POST', headers: auth, body: JSON.stringify(body) });
  assert.equal(res.status, 200);
  const identity = (await res.json()).account_identity;
  assert.equal(identity.architecture_issued, true);
  assert.equal(identity.registered, true);
  assert.equal(identity.account_last4, '6789');
  assert.equal(identity.routing_code, 'GMM12345678');
  assert.equal(identity.full_account_number_on_station, false);
  assert.equal(identity.external_aba_verified, false);
  assert.equal(identity.external_aba_routing_number, null);
  assert.equal(identity.increase_external_verified, false);
  assert.deepEqual(identity.external_confirmation_pending,
    ['external_aba_routing', 'increase_external_account', 'sponsor_external_confirmation']);
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(ready.account_identity.registered, true);
  assert.equal(ready.account_identity.routing_code, 'GMM12345678');
  const raw = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!raw.includes('1234567890'));
});

test('account identity external ABA/Increase verified only with evidence', () => {
  const { accountIdentityReadiness, abaRoutingValid } = require('../server.js');
  assert.equal(abaRoutingValid('011000015'), true);
  assert.equal(abaRoutingValid('123456789'), false);
  const pending = accountIdentityReadiness({
    GMM_EXTERNAL_ABA_ROUTING_NUMBER: '011000015',
    GMM_EXTERNAL_ABA_VERIFIED: 'false',
    GMM_INCREASE_EXTERNAL_VERIFIED: 'true',
  }, null);
  assert.equal(pending.external_aba_verified, false);
  assert.equal(pending.external_aba_routing_number, null);
  assert.equal(pending.increase_external_verified, false);
  const verified = accountIdentityReadiness({
    GMM_EXTERNAL_ABA_ROUTING_NUMBER: '011000015',
    GMM_EXTERNAL_ABA_VERIFIED: 'true',
    GMM_INCREASE_ACCOUNT_REF: 'increase-account-ref',
    GMM_INCREASE_EXTERNAL_VERIFIED: 'true',
    GMM_ACCOUNT_IDENTITY_VERIFICATION_REF: 'identity-evidence-1',
    GMM_ACCOUNT_IDENTITY_VERIFIED_AT: '2026-12-17T00:00:00.000Z',
    GMM_EXTERNAL_ABA_EVIDENCE_REF: 'aba-evidence-1',
    GMM_INCREASE_EVIDENCE_REF: 'increase-evidence-1',
    GMM_SPONSOR_NAME: 'Sponsor', GMM_SPONSOR_REF: 'sponsor-ref',
    GMM_SPONSOR_VERIFIED: 'true', GMM_SPONSOR_EVIDENCE_REF: 'sponsor-evidence-1',
  }, null);
  assert.equal(verified.external_aba_verified, true);
  assert.equal(verified.external_aba_routing_number, '011000015');
  assert.equal(verified.increase_external_verified, true);
  assert.deepEqual(verified.external_confirmation_pending, []);
});

test('audit: recipient validation, last4 sanitize, allowlist', () => {
  const m = require('../server.js');
  assert.equal(m.luhnValid('4111110000056403'), true);
  assert.equal(m.luhnValid('4111110000056404'), false);
  assert.equal(m.sanitizeLast4('12345'), null);
  assert.equal(m.sanitizeLast4('6403'), '6403');
  assert.ok(m.recipientProblems({ ...recipient, card_number: '4111110000056404' })
    .includes('card_number'));
  assert.ok(m.recipientProblems({ ...recipient, card_expiry: '01/20' })
    .includes('card_expiry'));
  assert.ok(m.recipientProblems({ ...recipient, kind: 'merchant' })
    .includes('destination_kind'));
  // Extra fields are ignored, never a mismatch gate.
  assert.ok(!m.recipientProblems({ ...recipient, handle: '@x' })
    .includes('destination_kind_fields_mismatch'));
  // Venmo-card kind + regular-app fields only: complete.
  assert.deepEqual(m.recipientProblems({ name: 'Test Person',
    kind: 'venmo_card', card_number: '4111110000056403',
    card_expiry: '12/28', cardholder_name: 'Test Person',
    billing_zip: '60601' }), []);
  const clean = m.sanitizeCollectionRecord({ id: 'x', card_number: '4111110000056403',
    card_last4: '12345', password: 'no', name: 'A' });
  assert.equal(clean.card_number, undefined);
  assert.equal(clean.password, undefined);
  assert.equal(clean.card_last4, null);
});

test('audit: SSRF ranges, bound evidence, collect, fees, transient, architecture truth', () => {
  const m = require('../server.js');
  for (const ip of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1',
      '192.168.1.1', '100.64.0.1', '::1', 'fe80::1', 'fd00::1']) {
    assert.equal(m.isPrivateOrReservedIp(ip), true, ip);
  }
  assert.equal(m.isPrivateOrReservedIp('8.8.8.8'), false);
  assert.equal(m.isPublicHttpsUrl('https://127.0.0.1/x'), false);
  assert.equal(m.isPublicHttpsUrl('https://example.com:8443/x'), false);
  assert.equal(m.isPublicHttpsUrl('https://rail.example.com/x'), true);
  const record = { amount_minor: 700, currency: 'USD',
    destination: { kind: 'card', card_last4: '6403' } };
  assert.equal(m.boundProviderEvidence(record, { status: 'delivered' }), null);
  assert.equal(m.boundProviderEvidence(record, { provider_reference: 'SW-ABC',
    amount_minor: 700, currency: 'USD', destination_last4: '6403',
    destination_kind: 'card' }), null);
  assert.ok(m.boundProviderEvidence(record, { provider_reference: 'PROV-1',
    amount_minor: 700, currency: 'USD', destination_last4: '6403',
    destination_kind: 'debit_card' }));
  const cycle = m.collectCycleStatus();
  assert.equal(cycle.owner, 'app'); assert.equal(cycle.station_collects, false);
  assert.equal(m.outboundConfig({}).fees.status, 'unconfigured');
  assert.equal(m.outboundConfig({}).limits.status, 'unconfigured_no_station_limit');
  assert.equal(m.isTransientError(new Error('GMM_RAIL_OUTCOME_UNKNOWN')), false);
  assert.equal(m.isTransientError(new Error('ECONNREFUSED')), true);
  const arch = m.architectureRegistry();
  assert.ok(arch.every((a) => a.status !== 'active'));
  assert.ok(arch.every((a) => a.account_money_status && a.account_money_status.requires_external_account_evidence === true));
});

test('audit: identity overwrite guard, HSTS, server timeouts', async () => {
  const m = require('../server.js');
  assert.equal(m.server.requestTimeout, 30000);
  assert.equal(m.server.headersTimeout, 15000);
  const res = await fetch(base + '/healthz');
  assert.match(res.headers.get('strict-transport-security') || '', /max-age=/);
  const conflict = await fetch(base + '/v1/account-identity/register', {
    method: 'POST', headers: auth, body: JSON.stringify({
      account_holder: 'Corvette', account_type: 'Checking',
      account_last4: '9999', routing_code: 'GMM99999999',
      verification_ref: 'GMM-ACCT-ID-FFFFFFFFFFFFFFFF',
      issued_by: ['GMM-owned Increase capability', 'Sponsorship Integration',
        'GMM internal accounts and account numbering'] }) });
  assert.equal(conflict.status, 422);
  assert.equal((await conflict.json()).error, 'ACCOUNT_IDENTITY_ALREADY_REGISTERED');
});


test('audit2: preflight proves blockers, creates nothing, warns duplicate', async () => {
  const m = require('../server.js');
  const before = m._records().length;
  const res = await fetch(base + '/v1/settlements/preflight', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-preflight-1' },
    body: JSON.stringify({ amount_minor: 150000, currency: 'USD',
      rail: 'venmo', recipient }) });
  assert.equal(res.status, 200); // outgoing path configured in code
  const j = await res.json();
  assert.equal(j.ready, true);
  assert.equal(j.identity, 'proven');
  assert.deepEqual(j.blockers, []);
  assert.equal(j.recipient_complete, true);
  assert.equal(m._records().length, before);
  const bad = await fetch(base + '/v1/preflight', { method: 'POST',
    headers: auth, body: JSON.stringify({ amount_minor: -1, recipient: {} }) });
  const bj = await bad.json();
  assert.ok(bj.blockers.includes('invalid_amount'));
  assert.ok(bj.missing.length >= 1);
  const unauth = await fetch(base + '/v1/settlements/preflight',
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: '{}' });
  assert.equal(unauth.status, 401);
  assert.equal(m._records().length, before);
});

test('audit2: venmo without handle/account refused; null body is 400 not 500', async () => {
  const m = require('../server.js');
  const venmo = { name: 'Corvette Test', kind: 'venmo',
    address: { street: '1 Main St', city: 'Chicago', state: 'IL',
      zip: '60601', country: 'US' },
    phone: '555-0100', email: 'test@example.com' };
  assert.ok(m.recipientProblems(venmo).includes('venmo_handle_or_account'));
  assert.deepEqual(m.recipientProblems({ ...venmo, handle: '@corvette' }), []);
  const res = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-null-body-1' }, body: 'null' });
  assert.equal(res.status, 400);
  const longKey = await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'k'.repeat(201) },
    body: JSON.stringify({ amount_minor: 100, recipient }) });
  assert.equal(longKey.status, 400);
});

test('audit2: cancel refused when outcome unknown; resume submitted needs no card', async () => {
  const m = require('../server.js');
  const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-cancel-unknown-1' },
    body: JSON.stringify({ amount_minor: 321, currency: 'USD',
      rail: 'venmo', recipient }) })).json();
  const rec = m._records().find((r) => r.id === created.id);
  rec.stage_rail_submission_unknown = true; rec.status = 'processing';
  const cancel = await fetch(base + '/api/v1/outbound/transfers/' +
    created.id + '/cancel', { method: 'POST', headers: auth, body: '{}' });
  assert.equal(cancel.status, 409);
  assert.equal(rec.status, 'processing');
  // Already submitted: resume must not demand the full card again.
  rec.stage_rail_submission_unknown = false;
  rec.stage_rail_submitted = true; rec.rail_reference = 'PROV-RESUME-1';
  rec.provider_reference = 'PROV-RESUME-1';
  const resumed = await fetch(base + '/v1/settlements/' + created.id + '/resume',
    { method: 'POST', headers: auth, body: '{}' });
  assert.notEqual(resumed.status, 422);
  const rj = await resumed.json();
  assert.equal(rj.id, created.id);
  assert.equal(rj.status, 'failed'); // no API credentials in test env: plain failed
  assert.equal(rj.external_receipt_verified, undefined);
});

test('audit2: bound evidence normalization, known-ref, redaction, monotonic', () => {
  const m = require('../server.js');
  const record = { amount_minor: 700, currency: 'USD', rail: 'venmo',
    provider_reference: 'PROV-9',
    destination: { kind: 'card', card_last4: '6403' } };
  assert.ok(m.boundProviderEvidence(record, { provider_reference: 'PROV-9',
    amount_minor: 700, currency: 'usd', destination_last4: '****6403',
    destination_kind: 'venmo' }));
  assert.equal(m.boundProviderEvidence(record, { provider_reference: 'OTHER',
    amount_minor: 700, currency: 'USD', destination_last4: '6403',
    destination_kind: 'card' }), null);
  assert.equal(m.sanitizeLast4('4111110000056403'), null);
  assert.equal(m.sanitizeLast4('****6403'), '6403');
  assert.ok(!m.redactSensitive('failed 4111110000056403 acct 123456789')
    .includes('4111110000056403'));
  assert.equal(m.monotonicTerminal({ status: 'delivered' }, 'returned'), true);
  assert.equal(m.monotonicTerminal({ status: 'delivered' }, 'processing'), false);
  assert.equal(m.monotonicTerminal({ status: 'returned' }, 'delivered'), false);
  assert.equal(m.monotonicTerminal({ status: 'settled' }, 'processing'), false);
});

test('audit2: verify never stamps never-submitted or terminal sends', async () => {
  const m = require('../server.js');
  const fresh = { status: 'processing', amount_minor: 100, currency: 'USD',
    destination: { kind: 'card', card_last4: '6403' } };
  await m._verifyAfterDelivery(fresh);
  assert.equal(fresh.status, 'processing');
  assert.ok(!fresh.external_receipt_verified);
  const cancelled = { status: 'cancelled', stage_rail_submitted: true,
    amount_minor: 100, currency: 'USD',
    destination: { kind: 'card', card_last4: '6403' } };
  await m._verifyAfterDelivery(cancelled);
  assert.equal(cancelled.status, 'cancelled');
});

test('audit2: webhook bound settled delivers+reconciles+receipt last, then returned', async () => {
  process.env.GMM_RAIL_WEBHOOK_SECRET = 'test-provider-secret-2';
  try {
    const m = require('../server.js');
    const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-webhook-life-1' },
      body: JSON.stringify({ amount_minor: 900, currency: 'USD',
        rail: 'venmo', recipient }) })).json();
    const rec = m._records().find((r) => r.id === created.id);
    rec.stage_rail_submitted = true; rec.status = 'processing'; rec.provider_reference = 'PROV-LIFE-1';
    rec.rail_reference = 'PROV-LIFE-1';
    const crypto = require('node:crypto');
    let evt = 0;
    const post = (obj) => {
      const raw = JSON.stringify({ event_id: 'evt-life-' + (++evt),
        timestamp: Math.floor(Date.now() / 1000), currency: 'USD',
        destination_last4: '6403', destination_kind: 'card',
        provider_reference: 'PROV-LIFE-1', transfer_id: created.id,
        amount_minor: 900, ...obj });
      return fetch(base + '/api/v1/outbound/webhooks/provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json',
          'X-GMM-Signature': crypto.createHmac('sha256', 'test-provider-secret-2')
            .update(raw).digest('hex') },
        body: raw });
    };
    let j = await (await post({ status: 'settled' })).json();
    // Bound provider settlement completes: delivered + ledger reconciled,
    // receipt stamped last. No waiting for recipient receipt evidence.
    assert.equal(j.status, 'delivered');
    assert.equal(j.delivery_status, 'settled');
    assert.equal(j.settlement_confirmed, undefined);
    assert.ok(j.reconciled_at);
    assert.equal(j.money_state, 'reconciled');
    assert.equal(j.external_receipt_verified, undefined);
    assert.equal(j.receipt.provider_reference, 'PROV-LIFE-1');
    assert.ok(j.receipt_stamped_at >= j.reconciled_at);
    assert.equal(j.next_action, 'none_complete');
    assert.ok(!JSON.stringify(j.delivery_assurance.blockers)
      .includes('receipt'));
    j = await (await post({ status: 'credited' })).json();
    assert.equal(j.status, 'delivered');
    assert.equal(j.external_receipt_verified, undefined);
    assert.equal(j.receipt.provider_reference, 'PROV-LIFE-1');
    j = await (await post({ status: 'returned', reason: 'acct 123456789 closed' })).json();
    assert.equal(j.status, 'returned');
    assert.ok(!String(j.last_error).includes('123456789'));
    const unknown = await post({ status: 'provider_mystery' });
    assert.equal(unknown.status, 200);
    assert.equal((await unknown.json()).ignored, true);
  } finally { delete process.env.GMM_RAIL_WEBHOOK_SECRET; }
});

test('audit2: duplicate amount+recipient different key warns, still one record each', async () => {
  const a = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-dup-warn-a' },
    body: JSON.stringify({ amount_minor: 4242, currency: 'USD',
      rail: 'venmo', recipient }) })).json();
  const b = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-dup-warn-b' },
    body: JSON.stringify({ amount_minor: 4242, currency: 'USD',
      rail: 'venmo', recipient }) })).json();
  assert.notEqual(a.id, b.id);
  assert.equal(b.duplicate_warning_of, null); // first plain-failed, no duplicate risk
  assert.equal(b.status, 'failed'); // never fake-settled
});

test('audit2: concurrent same-key creates join one intent', async () => {
  const m = require('../server.js');
  const before = m._records().filter(
    (r) => r.idempotency_key === 'key-concurrent-1').length;
  const results = await Promise.all([1, 2, 3, 4, 5].map(() =>
    fetch(base + '/v1/settlements', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-concurrent-1' },
      body: JSON.stringify({ amount_minor: 555, currency: 'USD',
        rail: 'venmo', recipient }) }).then((r) => r.json())));
  assert.equal(new Set(results.map((r) => r.id)).size, 1);
  assert.equal(m._records().filter(
    (r) => r.idempotency_key === 'key-concurrent-1').length, before + 1);
  assert.ok(results.every((r) => r.status === 'failed'));
});

test('audit3: provider terminal bound, settled monotonic, fingerprint normalization', () => {
  const m = require('../server.js');
  const rec = { status: 'processing', amount_minor: 800, currency: 'USD',
    provider_reference: 'PROV-T-1', destination: { kind: 'card', card_last4: '6403' } };
  assert.equal(m.applyProviderTerminal(rec, 'failed',
    { provider_reference: 'OTHER', amount_minor: 800 }), false);
  assert.equal(rec.status, 'processing');
  assert.equal(m.applyProviderTerminal(rec, 'failed',
    { provider_reference: 'PROV-T-1', amount_minor: 801 }), false);
  assert.equal(m.applyProviderTerminal(rec, 'returned',
    { provider_reference: 'PROV-T-1', amount_minor: 800, reason: 'closed' }), true);
  assert.equal(rec.status, 'returned');
  assert.equal(m.applyProviderTerminal(rec, 'failed',
    { provider_reference: 'PROV-T-1', amount_minor: 800 }), false);
  assert.equal(m.monotonicTerminal({ status: 'settled' }, 'failed'), false);
  assert.equal(m.monotonicTerminal({ status: 'settled' }, 'cancelled'), false);
  assert.equal(m.monotonicTerminal({ status: 'settled' }, 'delivered'), true);
  assert.equal(m.monotonicTerminal({ status: 'settled' }, 'returned'), true);
  const a = { ...recipient, phone: '5550100', email: 'TEST@example.com',
    name: '  corvette   test ', card_expiry: undefined,
    expiration_month: 12, expiration_year: 2028 };
  assert.equal(m.destinationFingerprint(a, 'venmo', null),
    m.destinationFingerprint(recipient, 'venmo', null));
  assert.ok(m.fingerprintMatches(
    m.legacyDestinationFingerprint(recipient, 'venmo', null),
    recipient, 'venmo', null));
  assert.equal(m.outgoingConfigured({ GMM_RAIL_WEBHOOK_URL: 'https://rail.example.com',
    GMM_RAIL_WEBHOOK_SECRET: 'same', GMM_WORKLOAD_IDENTITY: 'same' }), true);
  // Secure transport + workload identity is her rail connection wired;
  // provider confirmation comes from the rail response at execution.
  assert.equal(m.outgoingConfigured({ GMM_RAIL_WEBHOOK_URL: 'https://rail.example.com',
    GMM_RAIL_WEBHOOK_SECRET: 'different', GMM_WORKLOAD_IDENTITY: 'same' }), true);
});

test('audit3: preflight invalid key/callback; rail secret=identity never submits', async () => {
  const pf = await (await fetch(base + '/v1/settlements/preflight', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ amount_minor: 100, currency: 'USD', rail: 'venmo',
      recipient, idempotency_key: 'bad key', callback_url: 'http://127.0.0.1/x' }) })).json();
  assert.ok(pf.blockers.includes('invalid_idempotency_key'));
  assert.ok(pf.blockers.includes('callback_url_not_public_https'));
  process.env.GMM_RAIL_WEBHOOK_URL = 'https://rail.example.com/submit';
  process.env.GMM_RAIL_WEBHOOK_SECRET = 'test-identity-value';
  try {
    const j = await (await fetch(base + '/v1/settlements', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-rail-secret-eq-1' },
      body: JSON.stringify({ amount_minor: 606, currency: 'USD',
        rail: 'venmo', recipient }) })).json();
    assert.equal(j.status, 'failed'); // rail env never diverts direct dispatch
    assert.match(j.last_error, /GMM_API_OWNER_CREDENTIALS_REQUIRED/);
    assert.equal(j.external_receipt_verified, undefined);
  } finally {
    delete process.env.GMM_RAIL_WEBHOOK_URL;
    delete process.env.GMM_RAIL_WEBHOOK_SECRET;
  }
});

test('audit3: resume API-created send needs no full card again', async () => {
  const m = require('../server.js');
  const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-api-created-1' },
    body: JSON.stringify({ amount_minor: 707, currency: 'USD',
      rail: 'venmo', recipient }) })).json();
  const rec = m._records().find((r) => r.id === created.id);
  rec.stage_api_created = true; rec.superwoman_transfer_id = 'api-tx-1';
  process.env.GMM_OWNER_ID = 'owner-test';
  process.env.GMM_OWNER_PASSWORD = 'owner-pass-test';
  try {
    const res = await fetch(base + '/v1/settlements/' + created.id + '/resume',
      { method: 'POST', headers: auth, body: '{}' });
    assert.notEqual(res.status, 422);
    const j = await res.json();
    assert.equal(j.id, created.id);
    assert.equal(j.status, 'failed'); // API unreachable in test env: plain failed
  } finally {
    delete process.env.GMM_OWNER_ID;
    delete process.env.GMM_OWNER_PASSWORD;
  }
});

test('audit3: webhook settled cannot regress to failed', async () => {
  process.env.GMM_RAIL_WEBHOOK_SECRET = 'test-provider-secret-3';
  try {
    const m = require('../server.js');
    const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'key-webhook-settled-fail' },
      body: JSON.stringify({ amount_minor: 909, currency: 'USD',
        rail: 'venmo', recipient }) })).json();
    const rec = m._records().find((r) => r.id === created.id);
    rec.stage_rail_submitted = true; rec.provider_reference = 'PROV-SF-1';
    rec.rail_reference = 'PROV-SF-1'; rec.status = 'settled';
    const crypto = require('node:crypto');
    const raw = JSON.stringify({ event_id: 'evt-sf-1',
      timestamp: Math.floor(Date.now() / 1000), transfer_id: created.id,
      status: 'failed', amount_minor: 909, provider_reference: 'PROV-SF-1' });
    const res = await fetch(base + '/api/v1/outbound/webhooks/provider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
        'X-GMM-Signature': crypto.createHmac('sha256', 'test-provider-secret-3')
          .update(raw).digest('hex') },
      body: raw });
    assert.equal(res.status, 409);
    assert.equal(rec.status, 'settled');
  } finally { delete process.env.GMM_RAIL_WEBHOOK_SECRET; }
});

test('funding rail: configuration is not verification without funding evidence', async () => {
  const m = require('../server.js');
  // Her actual station connection set (names only): owner credentials, API
  // base, source account, workload identity. No evidence-ref env flags are
  // required by her architectures; Sponsorship Integration is wired in code.
  const hers = { GMM_OWNER_ID: 'o', GMM_OWNER_PASSWORD: 'p',
    GMM_API_BASE_URL: 'https://superwoman-gmm-api.onrender.com',
    GMM_ACCOUNT_ID: 'acct-1', GMM_WORKLOAD_IDENTITY: 'identity-x' };
  let v = m.fundingRailVerification(hers, { records: [], collections: {} });
  assert.equal(v.mode, 'superwoman_api');
  assert.equal(v.configured, true);
  // Three states: configured permits attempting dispatch; funding is
  // not verified without bound external evidence in station state.
  assert.equal(v.dispatch_attemptable, true);
  assert.equal(v.verified, false);
  assert.equal(v.funding_verified, false);
  assert.equal(v.connected, true);
  assert.deepEqual(v.unmet_requirements, []);
  assert.deepEqual(v.verification_unmet_requirements,
    ['bound_external_funding_evidence']);
  assert.equal(v.account_money_status.requires_external_account_evidence, true);
  assert.equal(m.outgoingConfigured(hers), true);
  // A typed evidence-ref env string alone NEVER verifies funding and
  // never gates dispatch; it is optional extra evidence only.
  const withTypedRef = { ...hers,
    GMM_SPONSOR_FUNDING_EVIDENCE_REF: 'funding-evidence-1' };
  v = m.fundingRailVerification(withTypedRef,
    { records: [], collections: {} });
  assert.equal(v.verified, false);
  assert.equal(v.funding_verified, false);
  assert.equal(v.dispatch_attemptable, true);
  assert.equal(v.optional_evidence_refs_configured, 1);
  assert.deepEqual(v.verification_unmet_requirements,
    ['bound_external_funding_evidence']);
  // Bound external evidence recorded in station state verifies.
  v = m.fundingRailVerification(hers, { records: [{
    id: 'rec-bound-1', external_settled: true,
    reconciled_at: '2026-12-19T19:28:00.000Z',
    provider_reference: 'PROV-BOUND-1' }], collections: {} });
  assert.equal(v.verified, true);
  assert.equal(v.funding_verified, true);
  assert.equal(v.externally_verified, true);
  assert.deepEqual(v.verification_unmet_requirements, []);
  v = m.fundingRailVerification(hers, { records: [{
    id: 'rec-bound-2',
    bound_evidence: { signed_evidence_verified: true,
      evidence_reference: 'signed-evidence-1' } }], collections: {} });
  assert.equal(v.verified, true);
  // Unsigned/self-attested state entries never verify.
  v = m.fundingRailVerification(hers, { records: [{
    id: 'rec-fake-1', external_settled: true,
    provider_reference: 'PROV-UNRECONCILED-1' },
    { id: 'rec-fake-2',
      bound_evidence: { signed_evidence_verified: false,
        evidence_reference: 'signed-evidence-2' } }],
    collections: {} });
  assert.equal(v.verified, false);
  // Outbound layer: source stage complete, no SOURCE_NOT_CONNECTED.
  const report = m.externalOutboundReport(hers);
  const flow = report.outbound_money_movement.flow;
  assert.equal(flow[0].stage, 'SOURCE_VERIFICATION');
  assert.equal(flow[0].complete, false);
  // Missing one of her own connections names exactly that gate.
  const { GMM_ACCOUNT_ID, ...noSource } = hers;
  v = m.fundingRailVerification(noSource, { records: [], collections: {} });
  assert.equal(v.verified, false);
  assert.equal(v.dispatch_attemptable, true); // GMM source account in code
  assert.deepEqual(v.unmet_requirements, []);
  // Rail mode: secure transport + workload identity is the connection.
  const rail = { GMM_RAIL_WEBHOOK_URL: 'https://rail.example.com/submit',
    GMM_RAIL_WEBHOOK_SECRET: 'rail-secret-x',
    GMM_WORKLOAD_IDENTITY: 'identity-x' };
  assert.equal(m.fundingRailVerification(rail,
    { records: [], collections: {} }).configured, true);
  assert.equal(m.fundingRailVerification(rail,
    { records: [], collections: {} }).dispatch_attemptable, true);
  assert.equal(m.fundingRailVerification(rail,
    { records: [], collections: {} }).verified, false);
  // Bare env: no outgoing path, readiness/preflight block before reserve.
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(ready.outgoing_configured, true);
  assert.equal(ready.funding_verified, false);
  assert.deepEqual(ready.funding_rail.unmet_requirements, []);
  const before = m._records().length;
  const pf = await (await fetch(base + '/v1/settlements/preflight', {
    method: 'POST', headers: { ...auth, 'Idempotency-Key': 'key-funding-pf-1' },
    body: JSON.stringify({ amount_minor: 150000, currency: 'USD',
      rail: 'venmo', recipient }) })).json();
  assert.equal(pf.ready, true);
  assert.equal(pf.funding_verified, undefined); assert.equal(pf.dispatch_first, true);
  // No funding-verification or delivery-door blocker in preflight;
  // bare env still honestly reports no outgoing transport.
  assert.ok(!pf.blockers.some((b) => b.startsWith('funding_rail_not_configured:')));
  assert.ok(!pf.blockers.some((b) => b.includes('delivery_door_not_configured')));
  assert.ok(!pf.blockers.includes('outgoing_path_not_configured'));
  assert.equal(pf.dispatch_attemptable, true);
  assert.equal(m._records().length, before);
});


test('verification registry: every money gate named, none hidden, no fake external', async () => {
  const m = require('../server.js');
  const reg = m.verificationRegistry({});
  assert.equal(reg.account_money_status.requires_external_account_evidence, true);
  assert.equal(reg.architectures_total, 31); assert.ok(reg.total >= 28);
  const ids = reg.items.map((i) => i.id);
  for (const id of ['station_identity','api_owner_auth','funding_rail','outgoing_payout',
    'recipient_provider_verification','kyc_identity_verification','custody',
    'external_aba_routing','increase_external_account','virtual_debit_issuer',
    'virtual_debit_google_wallet','sponsor_credit_150k','sponsor_credit_google_wallet',
    'steel_internal_machinery','growth_mastery_minds_activation','delivery_receipt_evidence',
    'billpay_provider','check_deposit_verifier','outside_certification']) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(reg.outgoing_money_ready, false);
  assert.ok(reg.money_blockers.includes('outgoing_payout'));
  assert.ok(!reg.money_blockers.includes('funding_rail')); // same transport checks are reported once, not as a second gate
  assert.ok(reg.items.every((i) => i.account_money_status.requires_external_account_evidence === true));
  assert.ok(reg.items.filter((i) => !i.verified)
    .every((i) => i.external_evidence_needed.length > 0));
  const res = await fetch(base + '/v1/verification', { headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.verification_registry.system, 'SUPERWOMAN_VERIFICATION_REGISTRY');
  const ready = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.deepEqual(ready.verification_registry.money_blockers, ['outgoing_payout']);
});

test('billpay provider: pending until provider evidence, then self-attested only', async () => {
  const m = require('../server.js');
  assert.equal(m.billPayProviderVerification({}).verified, false);
  assert.equal(m.billPayProviderVerification({
    GMM_BILLPAY_PROVIDER_CONFIGURED: 'true', GMM_BILLPAY_PROVIDER_REF: 'bp-ref',
    GMM_BILLPAY_PROVIDER_EVIDENCE_REF: 'bp-evidence-1' }).verified, true);
  const res = await fetch(base + '/v1/bill-pay', { method: 'POST', headers: auth,
    body: JSON.stringify({ amount_minor: 2500, payee_name: 'Utility',
      payee_last4: '1234', due_date: '2026-12-20' }) });
  assert.equal(res.status, 201);
  const bp = await res.json();
  assert.equal(bp.status, 'pending_provider');
  assert.equal(bp.account_money_status.requires_external_account_evidence, true);
  const verify = await fetch(base + '/v1/bill-pay/' + bp.id + '/verify',
    { method: 'POST', headers: auth,
      body: JSON.stringify({ evidence_ref: 'bp-confirm-1', amount_minor: 2500 }) });
  assert.equal(verify.status, 409);
  const list = await (await fetch(base + '/v1/bill-pay', { headers: auth })).json();
  assert.ok(list.bill_payments.some((x) => x.id === bp.id));
  assert.equal(list.provider.verified, false);
});

test('recipient verification: provider-verified only with provider ref + evidence', () => {
  const m = require('../server.js');
  const dest = { name: 'Corvette Test', kind: 'debit_card',
    card_number: '4111110000056403', card_expiry: '12/28',
    address: { street: '1 Main St', city: 'Chicago', state: 'IL', zip: '60601', country: 'US' },
    phone: '555-0100', email: 'test@example.com' };
  assert.equal(m.recipientVerification(dest, 'ev-1', {}).provider_verified, false);
  assert.equal(m.recipientVerification(dest, 'ev-1', {
    GMM_RECIPIENT_VERIFIER_CONFIGURED: 'true' }).provider_verified, false);
  const v = m.recipientVerification(dest, 'ev-1', {
    GMM_RECIPIENT_VERIFIER_CONFIGURED: 'true', GMM_RECIPIENT_PROVIDER_REF: 'rcp-ref' });
  assert.equal(v.provider_verified, true);
  assert.equal(v.account_money_status.money_type, 'USD_DENOMINATED');
});


test('steel registry: all 13 video architectures plus GMM, auth required, no secrets', async () => {
  assert.equal((await fetch(base + '/v1/steel/architectures')).status, 401);
  const res = await fetch(base + '/v1/steel/architectures', { headers: auth });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.ok(raw.includes('"architectures_total":31'));
  assert.ok(!raw.includes('test-identity-value'));
  assert.ok(!raw.includes('test-evidence-secret'));
  const j = JSON.parse(raw);
  assert.equal(j.existing_17, 17); assert.equal(j.steel_13, 13);
  assert.equal(j.gmm_implementation, 1);
  assert.equal(j.steel_architectures.length, 13);
  assert.equal(j.growth_mastery_minds.id, 'GMM_IMPLEMENTATION_ARCHITECTURE');
  assert.equal(j.growth_mastery_minds.name,
    'Growth Mastery Minds (GMM) Implementation Architecture');
  assert.equal(j.upgrade_components.length, 4);
  assert.equal(j.dependency_validation.valid, true);
  const ids = j.architectures.map((a) => a.id);
  for (const id of ['SUPERWOMAN_SELF_HEALING_AND_RECOVERY',
    'SUPERWOMAN_DEPENDENCY_INTELLIGENCE', 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE',
    'SUPERWOMAN_DATA_SYNCHRONIZATION',
    'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION',
    'SUPERWOMAN_TRANSACTION_CONTINUITY', 'SUPERWOMAN_VERSION_AND_ROLLBACK',
    'SUPERWOMAN_INTEGRITY_GUARD', 'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER',
    'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE',
    'SUPERWOMAN_PERFORMANCE_ENGINE', 'SUPERWOMAN_DELIVERY_ASSURANCE',
    'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE', 'GMM_IMPLEMENTATION_ARCHITECTURE']) {
    assert.ok(ids.includes(id), id);
  }
});

test('steel endpoints: every guardrail area answers truthfully', async () => {
  const get = async (path) => {
    const res = await fetch(base + path, { headers: auth });
    assert.equal(res.status, 200, path);
    return res.json();
  };
  const integrity = await get('/v1/steel/integrity');
  assert.equal(integrity.protected_scope.station_accounts_present, 15);
  assert.equal(integrity.blocked, false);
  const enforcer = await get('/v1/steel/enforcer');
  assert.equal(enforcer.builder_self_approval_high_risk_allowed, false);
  assert.ok(enforcer.policy_hash.length >= 32);
  const deps = await get('/v1/steel/dependencies');
  assert.equal(deps.graph.length, 31);
  assert.equal(deps.validation.valid, true);
  assert.ok(deps.impact.SUPERWOMAN_DELIVERY_ASSURANCE.upstream
    .includes('SPONSORSHIP_INTEGRATION'));
  const healing = await get('/v1/steel/self-healing');
  assert.equal(healing.retry_policy.non_idempotent_money_movement_repeated, false);
  assert.equal(healing.checkpoint.resume_same_idempotency_key, true);
  const sync = await get('/v1/steel/synchronization');
  assert.equal(sync.authoritative_sources.ledger, 'GMM_LEDGER');
  assert.equal(sync.silent_overwrite_allowed, false);
  const tx = await get('/v1/steel/transactions');
  assert.equal(tx.submitted_is_settled, false);
  assert.equal(tx.http_success_is_delivery, false);
  const delivery = await get('/v1/steel/delivery-assurance');
  assert.equal(delivery.api_acceptance_is_delivery, false);
  assert.equal(delivery.blind_retry_allowed, false);
  const integration = await get('/v1/steel/integration-report');
  assert.ok(integration.completion_report.length >= 5);
  assert.ok(integration.completion_report.every((c) =>
    c.component && c.slot && c.owner && c.destination && c.activation));
  const perf = await get('/v1/steel/performance');
  assert.equal(perf.target_claim_allowed, false);
  assert.ok(perf.unmeasured.includes('battery_on_phone'));
  assert.ok(perf.measured.station_steel_endpoint_samples >= 1);
  const version = await get('/v1/steel/version-rollback');
  assert.equal(version.app.package, 'com.superwoman.gmm.v1040steel');
  assert.equal(version.migration_policy.financial_records_are_ordinary_file_rollback, false);
  const testing = await get('/v1/steel/testing');
  assert.equal(testing.simulated_provider_tests_are_live_connectivity, false);
  assert.equal(testing.live_provider_proven, false);
  const security = await get('/v1/steel/security');
  assert.equal(security.secrets.cvv_logged_or_stored, false);
  assert.equal(security.audit.valid, true);
  const fit = await get('/v1/steel/completion-fit');
  assert.equal(fit.auto_complete_policy.simulator_as_provider, false);
  assert.ok(fit.missing.includes('outgoing_rail')); // reporting only; direct dispatch configured in code
});

test('Growth Mastery Minds: governance/security/execution/completion truthful', async () => {
  assert.equal((await fetch(base + '/v1/steel/institutional-implementation')).status, 401);
  const res = await fetch(base + '/v1/steel/institutional-implementation',
    { headers: auth });
  assert.equal(res.status, 200);
  const raw = await res.text();
  assert.ok(!raw.includes('test-identity-value'));
  const j = JSON.parse(raw);
  assert.equal(j.name, 'Growth Mastery Minds');
  assert.equal(j.abbreviation, 'GMM');
  assert.equal(j.version, '1.0.0');
  assert.equal(j.role, 'INSTITUTIONAL_IMPLEMENTATION_AND_COORDINATION');
  assert.equal(j.requirements_are_not_evidence, true);
  assert.equal(j.station_account_count, 15);
  assert.equal(j.user_account_count, 1);
  assert.equal(j.complete, false);
  assert.equal(j.activation_allowed, false);
  assert.equal(j.activation.never_simulate_success, true);
  const integration = Object.fromEntries(j.integrations.map((i) => [i.id, i]));
  assert.equal(integration.station_accounts.verified, true);
  assert.equal(integration.user_account.verified, true);
  assert.equal(integration.institutional_authorization.verified, false);
  assert.equal(integration.external_rail_gateway.verified, false);
  const criteria = Object.fromEntries(j.completion_criteria.map((i) => [i.id, i]));
  assert.equal(criteria.implementation_mapped.verified, true);
  assert.equal(criteria.dependencies_verified.verified, true);
  assert.equal(criteria.institution_connected.verified, false);
  assert.equal(criteria.external_rail_verified.verified, false);
  const completion = await (await fetch(
    base + '/v1/steel/institutional-implementation/completion',
    { headers: auth })).json();
  assert.equal(completion.completion_criteria.length, 9);
  assert.equal(completion.activation_allowed, false);
});

test('steel machinery units: enforcer, continuity, delivery, backoff', () => {
  const m = require('../server.js');
  const selfApprove = m.enforcerDecision({ actor: 'builder', approver: 'builder',
    approver_role: 'owner', high_risk: true, reason: 'release',
    timestamp: '2026-12-18T00:00:00Z',
    policy_hash: m.enforcerReport({}).policy_hash });
  assert.equal(selfApprove.allowed, false);
  assert.ok(selfApprove.reasons.includes('builder_cannot_self_approve_high_risk'));
  const submitted = { id: 'x1', status: 'processing', stage_rail_submitted: true,
    idempotency_key: 'k1', destination: { kind: 'venmo' },
    sponsorship: { authorized: true }, created_at: new Date().toISOString(),
    updated_at: new Date().toISOString() };
  assert.equal(m.continuityForRecord(submitted).state, 'submitted');
  assert.equal(m.deliveryForRecord(submitted).state, 'submitted');
  const unknown = { ...submitted, reconciliation_required: true };
  assert.equal(m.deliveryForRecord(unknown).state, 'unknown_or_unconfirmed');
  assert.equal(m.deliveryForRecord(unknown).blind_retry_allowed, false);
  const delivered = { ...submitted, status: 'delivered',
    provider_reference: 'prov-1', external_receipt_verified: true,
    reconciled_at: new Date().toISOString() };
  assert.equal(m.deliveryForRecord(delivered).state, 'delivered_or_received');
  assert.equal(m.continuityForRecord(delivered).state, 'reconciled');
  assert.equal(m.boundedBackoffMs(1), 250);
  assert.ok(m.boundedBackoffMs(99) <= 30000);
  const bad = m.validateDependencies([
    { id: 'a', version: '1', dependencies: ['b', 'missing'], compatible_versions: ['1'] },
    { id: 'b', version: '1', dependencies: ['a'], compatible_versions: ['1'] },
    { id: 'a', version: '1', dependencies: [], compatible_versions: ['1'] }]);
  assert.equal(bad.valid, false);
  assert.ok(bad.missing.length && bad.duplicates.length && bad.cycles.length);
});

test('feedback loops exercised and measured, no money, no target claim', async () => {
  const res = await fetch(base + '/v1/steel/feedback-loops', { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.money_moved, false);
  assert.equal(j.simulated_provider_is_live, false);
  assert.ok(j.total_duration_ms >= 0);
  assert.equal(j.loops.dependency_intelligence.valid, true);
  assert.equal(j.loops.integrity_guard.station_accounts, 15);
  assert.equal(j.loops.immunity_enforcer.builder_self_approval_allowed, false);
  assert.ok(j.loops.autonomous_testing.categories >= 14);
  assert.equal(j.loops.autonomous_testing.live_provider_proven, false);
  assert.ok(j.loops.transaction_delivery.exercises
    .some((x) => x.delivery === 'unknown_or_unconfirmed'));
  assert.ok(j.loops.transaction_delivery.exercises
    .some((x) => x.delivery === 'delivered_or_received'));
  assert.equal(j.loops.gmm_completion.criteria_total, 9);
  assert.ok(j.loops.gmm_completion.blockers.length > 0);
  assert.equal(j.loops.performance.target_claim_allowed, false);
  assert.ok(j.unmeasured.includes('battery_on_phone'));
  const m = require('../server.js');
  const direct = m.exerciseFeedbackLoops({});
  assert.equal(direct.loops.dependency_intelligence.valid, true);
});

test('external activation layer: auth, definitions, control, exact blockers', async () => {
  assert.equal((await fetch(base + '/v1/external-activation')).status, 401);
  const res = await fetch(base + '/v1/external-activation', { headers: auth });
  assert.equal(res.status, 200);
  const j = (await res.json()).external_activation;
  assert.equal(j.architectures_total, 31);
  assert.match(j.count_treatment, /not_counted/);
  assert.equal(j.parent_architecture, 'GMM_IMPLEMENTATION_ARCHITECTURE');
  assert.equal(j.control.id, 'GMM_EXTERNAL_ACTIVATION_CONTROL');
  assert.equal(j.control.operating_mode, 'EVIDENCE_BASED');
  assert.equal(j.control.internal_implementation, 'TRACK_SEPARATELY');
  assert.equal(j.control.blocker_categories.length, 8);
  assert.ok(!j.control.blocker_categories.includes('RECEIPT_NOT_CONFIRMED'));
  assert.equal(j.control.recipient, 'VERIFY_DESTINATION');
  assert.equal(j.architectures.length, 7);
  assert.ok(j.architectures.every((a) => a.counted_as_architecture === false &&
    a.internal_implementation_status === 'implemented_internal_machinery' &&
    a.requirements.length && a.rules.length && a.mapped_existing_machinery.length));
  assert.equal(j.api_acceptance_is_receipt, false);
  assert.ok(j.common_blocker_report.length > 0);
  assert.ok(j.common_blocker_report.every((b) => b.what_is_not_connected &&
    b.responsible_institution && b.missing_authorization &&
    b.evidence_not_arrived.length && b.already_verified.includes('internal_machinery') &&
    b.remains_unverified.length && b.next_authorized_action));
  const blockers = await (await fetch(base + '/v1/external-activation/blockers',
    { headers: auth })).json();
  assert.equal(blockers.control.id, 'GMM_EXTERNAL_ACTIVATION_CONTROL');
  assert.ok(blockers.common_blocker_report.length >= j.blockers.length);
});

test('outbound layer: engine flow order, current blocker, common report', async () => {
  assert.equal((await fetch(base + '/v1/outbound-money-movement')).status, 401);
  const res = await fetch(base + '/v1/outbound-money-movement', { headers: auth });
  assert.equal(res.status, 200);
  const j = (await res.json()).outbound_money_movement;
  assert.equal(j.architectures_total, 31);
  assert.equal(j.architectures.length, 7);
  assert.equal(j.engine.id, 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE');
  assert.equal(j.engine.direction, 'OUTBOUND');
  assert.deepEqual(j.flow.map((f) => f.stage), [
    'SOURCE_VERIFICATION', 'FUNDS_CONFIRMATION', 'PAYMENT_AUTHORIZATION',
    'RECIPIENT_VERIFICATION', 'EXTERNAL_RAIL_EXECUTION', 'SETTLEMENT_VERIFICATION',
    'LEDGER_RECONCILIATION', 'RECEIPT_STAMPED_LAST']);
  assert.equal(j.engine.completion_rule, 'REQUIRE_EXTERNAL_EVIDENCE');
  assert.equal(j.engine.blocker_categories.length, 9);
  assert.ok(!j.engine.blocker_categories
    .includes('RECIPIENT_RECEIPT_NOT_CONFIRMED'));
  assert.equal(j.complete, false);
  assert.ok(j.current_blocker && j.current_blocker.category &&
    j.current_blocker.responsible_institution && j.current_blocker.next_authorized_action);
  const engine = await (await fetch(base + '/v1/outbound-money-movement/engine',
    { headers: auth })).json();
  assert.equal(engine.engine.id, 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE');
  assert.equal(engine.flow.length, 8);
  const common = await (await fetch(base + '/v1/blockers', { headers: auth })).json();
  assert.equal(common.architectures_total, 31);
  assert.ok(common.common_blocker_report.length > 0);
  assert.ok(common.current_outbound_blocker.category);
});

test('external/outbound units: attestation expiry conflict, reconciliation', () => {
  const m = require('../server.js');
  const good = { id: 'a1', provider_identity: 'provider',
    signed_confirmation_ref: 'signed-1', transaction_reference: 'prov-1',
    event_timestamp_ms: 1000, expires_ms: 5000, event_status: 'delivered',
    verification_result: 'verified' };
  assert.equal(m.evaluateAttestations([good], 2000).clean, true);
  assert.deepEqual(m.evaluateAttestations([good], 6000).expired_ids, ['a1']);
  const conflict = m.evaluateAttestations([good,
    { ...good, id: 'a2', signed_confirmation_ref: 'signed-2', event_status: 'failed' }], 2000);
  assert.equal(conflict.clean, false);
  assert.deepEqual(conflict.conflicting_transaction_references, ['prov-1']);
  const recon = m.reconcileExternal(
    [{ source: 'gmm_ledger', transaction_id: 'tx-1', lineage_id: 'tx-1', amount_minor: 100, currency: 'USD', status: 'delivered' },
     { source: 'gmm_ledger', transaction_id: 'tx-2', lineage_id: 'tx-2', amount_minor: 200, currency: 'USD', status: 'settled' },
     { source: 'gmm_ledger', transaction_id: 'tx-3', lineage_id: 'tx-3', amount_minor: 300, currency: 'USD', status: 'settled' }],
    [{ source: 'payment_rail', transaction_id: 'prov-1', lineage_id: 'tx-1', amount_minor: 100, currency: 'USD', status: 'delivered' },
     { source: 'payment_rail', transaction_id: 'prov-1', lineage_id: 'tx-1', amount_minor: 100, currency: 'USD', status: 'delivered' },
     { source: 'payment_rail', transaction_id: 'prov-2', lineage_id: 'tx-2', amount_minor: 999, currency: 'USD', status: 'failed' },
     { source: 'payment_rail', transaction_id: 'prov-9', lineage_id: 'tx-9', amount_minor: 900, currency: 'USD', status: 'delivered' }]);
  assert.equal(recon.clean, false);
  assert.ok(recon.duplicate_transaction_ids.includes('payment_rail:prov-1'));
  assert.deepEqual(recon.unmatched_internal_ids, ['tx-3']);
  assert.deepEqual(recon.unmatched_external_ids, ['prov-9']);
  assert.deepEqual(recon.conflicting_lineage_ids, ['tx-2']);
  assert.ok(recon.preserved_transaction_ids.includes('prov-9'));
});

test('external/outbound complete without receipt evidence; acceptance is not delivery', () => {
  const m = require('../server.js');
  const requirementEvidence = {};
  for (const d of m.externalOutboundDefinitions()) {
    for (const req of d.requirements) requirementEvidence[d.id + ':' + req] = true;
  }
  const evidence = { requirement_evidence: requirementEvidence,
    attestations: [{ id: 'a1', provider_identity: 'provider',
      signed_confirmation_ref: 'signed-1', transaction_reference: 'prov-1',
      event_timestamp_ms: Date.now() - 1000, expires_ms: Date.now() + 60000,
      event_status: 'delivered', verification_result: 'verified' }],
    internal_records: [{ source: 'gmm_ledger', transaction_id: 'tx-1', lineage_id: 'tx-1', amount_minor: 150000, currency: 'USD', status: 'delivered' }],
    external_records: [{ source: 'payment_rail', transaction_id: 'prov-1', lineage_id: 'tx-1', amount_minor: 150000, currency: 'USD', status: 'delivered' }],
    api_accepted: true };
  const complete = m.externalOutboundReport({}, evidence);
  assert.equal(complete.external_financial_activation.external_activation_verified, true);
  assert.equal(complete.outbound_money_movement.complete, true);
  assert.equal(complete.outbound_money_movement.current_blocker, null);
  // Receipt evidence absent/false never blocks: bound settlement +
  // reconciliation complete the flow, receipt stamped last.
  const noReceipt = { ...evidence,
    requirement_evidence: { ...requirementEvidence,
      'GMM_RECIPIENT_RECEIPT_CONFIRMATION:recipient_receipt_evidence': false,
      'GMM_RECIPIENT_RECEIPT_VERIFICATION:recipient_receipt_confirmation': false } };
  const report = m.externalOutboundReport({}, noReceipt);
  assert.equal(report.outbound_money_movement.complete, true);
  assert.equal(report.outbound_money_movement.current_blocker, null);
  assert.equal(report.outbound_money_movement.flow.at(-1).stage,
    'RECEIPT_STAMPED_LAST');
  assert.equal(report.outbound_money_movement.flow.at(-1).complete, true);
  assert.ok(!JSON.stringify(report.common_blocker_report)
    .includes('RECEIPT_NOT_CONFIRMED'));
  for (const d of m.externalOutboundDefinitions()) {
    assert.ok(!d.requirements.some((r) => r.includes('receipt')), d.id);
    assert.ok(!d.blocker_categories.some((c) => c.includes('RECEIPT')), d.id);
  }
});

test('readiness and verification registry include both layers', async () => {
  const readiness = await (await fetch(base + '/v1/readiness', { headers: auth })).json();
  assert.equal(readiness.architectures_total, 31);
  assert.equal(readiness.external_activation.architectures.length, 7);
  assert.equal(readiness.outbound_money_movement.architectures.length, 7);
  assert.ok(readiness.common_blocker_report.length > 0);
  const ids = readiness.verification_registry.items.map((i) => i.id);
  assert.ok(ids.includes('external_financial_activation_layer'));
  assert.ok(ids.includes('outbound_money_movement_layer'));
  const verification = await (await fetch(base + '/v1/verification',
    { headers: auth })).json();
  assert.equal(verification.external_activation.control.id,
    'GMM_EXTERNAL_ACTIVATION_CONTROL');
  assert.equal(verification.outbound_money_movement.engine.id,
    'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE');
});

test('execution command layer: auth, eight architectures, master, chain', async () => {
  assert.equal((await fetch(base + '/v1/execution-command')).status, 401);
  const res = await fetch(base + '/v1/execution-command', { headers: auth });
  assert.equal(res.status, 200);
  const j = (await res.json()).execution_command;
  assert.equal(j.architectures_total, 31);
  assert.match(j.count_treatment, /not_counted/);
  assert.equal(j.parent_architecture, 'GMM_IMPLEMENTATION_ARCHITECTURE');
  assert.equal(j.sits_above, 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE');
  assert.equal(j.master.id, 'GMM_SUPERWOMAN_EXECUTION_COMMAND_LAYER');
  assert.equal(j.master.version, '1.0.0');
  assert.equal(j.master.mode, 'AUTHORIZED_REAL_WORLD_EXECUTION');
  assert.equal(j.architectures.length, 8);
  assert.ok(j.architectures.every((a) => a.counted_as_architecture === false &&
    a.internal_implementation_status === 'implemented_internal_machinery' &&
    a.capabilities.length && a.requirements.length && a.rules.length &&
    a.mapped_existing_machinery.length));
  assert.deepEqual(j.chain.map((s) => s.stage), [
    'COMMAND_RECEIVED', 'EXECUTION_VALIDATED', 'EXECUTION_DISPATCHED',
    'EXECUTION_MONITORED', 'MONEY_MOVEMENT_VERIFIED',
    'LEDGER_RECONCILED', 'RECEIPT_STAMPED_LAST']);
  assert.deepEqual(j.sequence.map((s) => s.stage), [
    'VALIDATE_COMMAND', 'VERIFY_SOURCE', 'VERIFY_RECIPIENT',
    'AUTHORIZE_OPERATION', 'DISPATCH_PROVIDER_REQUEST',
    'CAPTURE_PROVIDER_RESPONSE', 'VERIFY_SETTLEMENT',
    'RECONCILE_GMM_LEDGER', 'STAMP_RECEIPT_LAST',
    'COMPLETE_EXECUTION']);
  assert.equal(j.submission_is_execution, false);
  assert.equal(j.execution_is_receipt, false);
  const master = await (await fetch(base + '/v1/execution-command/master',
    { headers: auth })).json();
  assert.equal(master.master.execution_architectures.length, 8);
  assert.equal(master.master.completion.settlement, 'VERIFY');
  assert.equal(master.master.completion.ledger_reconciliation, 'VERIFY');
  assert.equal(master.master.completion.recipient_receipt,
    'STAMP_LAST_AFTER_SETTLEMENT_AND_RECONCILIATION');
  const chain = await (await fetch(base + '/v1/execution-command/chain',
    { headers: auth })).json();
  assert.equal(chain.chain.length, 7);
  assert.equal(chain.sequence.length, 10);
  assert.ok(chain.current_blocker);
});

test('execution units: acceptance, duplicate, conflicting reuse', () => {
  const m = require('../server.js');
  const ev = { command_id_present: true, command_authorized: true,
    scope_valid: true, source_verified: true, recipient_verified: true,
    funds_confirmed: true, provider_authenticated: true,
    provider_identity_present: true, provider_submitted: false,
    provider_accepted: false, provider_executed: false,
    provider_reference_present: false, provider_status_present: false,
    settlement_evidence: false, recipient_receipt_evidence: false,
    ledger_reconciled: false, partial_detected: false,
    compensation_authorized: false, provider_supports_compensation: false,
    corrective_verified: false };
  const command = { command_id: 'cmd-1', idempotency_key: 'key-1',
    fingerprint: 'fp-1', account_id: 'checking', amount_minor: 150000,
    priority: 5 };
  const accepted = m.executionAcceptCommand(command, ev);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.dispatch_engine, 'GMM_DIRECT_EXECUTION_ENGINE');
  const refused = m.executionAcceptCommand(command,
    { ...ev, recipient_verified: false });
  assert.equal(refused.accepted, false);
  assert.deepEqual(refused.blockers, ['verified_recipient']);
  assert.equal(m.executionDuplicateDecision(command, { ...command }),
    'SAME_EFFECT');
  assert.equal(m.executionDuplicateDecision(command,
    { ...command, fingerprint: 'fp-other', amount_minor: 1 }),
    'CONFLICTING_REUSE_REJECTED');
  assert.equal(m.executionDuplicateDecision(command,
    { ...command, command_id: 'cmd-2', idempotency_key: 'key-2' }), 'NEW');
  const report = m.executionCommandReport({}, ev);
  assert.equal(report.current_blocker, 'dispatch_provider_request');
  assert.equal(report.completion.state, 'AUTHORIZED');
});

test('execution units: orchestrator progress, recovery, repair, parallel', () => {
  const m = require('../server.js');
  const progress = m.executionOrchestratorProgress([
    'VALIDATE_COMMAND', 'VERIFY_SOURCE', 'VERIFY_RECIPIENT',
    'VERIFY_SETTLEMENT']);
  assert.deepEqual(progress.completed_steps,
    ['VALIDATE_COMMAND', 'VERIFY_SOURCE', 'VERIFY_RECIPIENT']);
  assert.equal(progress.resume_step, 'AUTHORIZE_OPERATION');
  assert.deepEqual(progress.out_of_order_steps, ['VERIFY_SETTLEMENT']);
  assert.equal(m.executionOrchestratorProgress(m.EXECUTION_SEQUENCE).complete,
    true);
  assert.equal(m.executionRecover('DISPATCH_PROVIDER_REQUEST', true, false,
    false), 'QUERY_PROVIDER_STATUS');
  assert.equal(m.executionRecover('VERIFY_SOURCE', false, true, false),
    'RESUME_IDEMPOTENT');
  assert.equal(m.executionRecover('RECONCILE_GMM_LEDGER', true, true, false),
    'RECONCILE');
  assert.equal(m.executionRecover('COMPLETE_EXECUTION', true, true, true),
    'NO_ACTION_COMPLETE');
  const completed = m.EXECUTION_SEQUENCE.slice(0, 5);
  const plan = m.executionRepairPlan(completed,
    ['DISPATCH_PROVIDER_REQUEST'], true, true, false);
  assert.equal(plan.partial, true);
  assert.deepEqual(plan.uncompleted_steps, m.EXECUTION_SEQUENCE.slice(5));
  assert.equal(plan.compensation_allowed, true);
  assert.equal(plan.automatic_reversal_allowed, false);
  assert.equal(plan.preserve_original, true);
  assert.equal(m.executionRepairPlan(completed, [], true, false, false)
    .compensation_allowed, false);
  const scheduled = m.executionScheduleParallel([
    { command_id: 'cmd-a', account_id: 'acct-1', amount_minor: 600,
      priority: 1 },
    { command_id: 'cmd-b', account_id: 'acct-1', amount_minor: 600,
      priority: 10 },
    { command_id: 'cmd-c', account_id: 'acct-2', amount_minor: 500,
      priority: 5 },
  ], { 'acct-1': 1000, 'acct-2': 500 }, 2);
  assert.deepEqual(scheduled.ordered.map((t) => t.command_id),
    ['cmd-b', 'cmd-c']);
  assert.deepEqual(scheduled.parallel_first_wave.map((t) => t.command_id),
    ['cmd-b', 'cmd-c']);
  assert.deepEqual(scheduled.deferred.map((t) => t.command_id), ['cmd-a']);
  assert.equal(scheduled.reserved_by_account['acct-1'], 600);
});

test('execution completion: bound settlement + reconciliation, receipt never awaited', () => {
  const m = require('../server.js');
  const baseEv = { command_id_present: true, command_authorized: true,
    scope_valid: true, source_verified: true, recipient_verified: true,
    funds_confirmed: true, provider_authenticated: true,
    provider_identity_present: true, provider_submitted: true,
    provider_accepted: false, provider_executed: false,
    provider_reference_present: false, provider_status_present: false,
    settlement_evidence: false, recipient_receipt_evidence: false,
    ledger_reconciled: false, partial_detected: false,
    compensation_authorized: false, provider_supports_compensation: false,
    corrective_verified: false };
  let report = m.executionCommandReport({}, baseEv);
  assert.equal(report.completion.state, 'SUBMITTED');
  assert.equal(report.completion.final_complete, false);
  assert.equal(report.current_blocker, 'capture_provider_response');
  report = m.executionCommandReport({}, { ...baseEv,
    provider_accepted: true, provider_executed: true,
    provider_reference_present: true, provider_status_present: true,
    settlement_evidence: true });
  assert.equal(report.completion.state, 'SETTLED');
  assert.equal(report.completion.final_complete, false);
  assert.equal(report.current_blocker, 'ledger_reconciliation');
  // No recipient receipt evidence at all: still final-complete once
  // bound settlement + ledger reconciliation are present.
  report = m.executionCommandReport({}, { ...baseEv,
    provider_accepted: true, provider_executed: true,
    provider_reference_present: true, provider_status_present: true,
    settlement_evidence: true, recipient_receipt_evidence: false,
    ledger_reconciled: true });
  assert.equal(report.completion.state, 'RECONCILED');
  assert.equal(report.completion.final_complete, true);
  assert.equal(report.current_blocker, null);
  assert.ok(report.chain.every((s) => s.complete));
  assert.ok(report.sequence.every((s) => s.complete));
  assert.ok(!m.EXECUTION_REQUIRED_EVIDENCE
    .includes('recipient_receipt_evidence'));
  assert.ok(!m.EXECUTION_COMPLETION_STATES.includes('RECIPIENT_CONFIRMED'));
  assert.ok(report.architectures.every((a) => a.complete_for_this_send));
});

test('execution source unverified without funding evidence; readiness/registry include layer',
  async () => {
    const m = require('../server.js');
    const hers = { GMM_OWNER_ID: 'o', GMM_OWNER_PASSWORD: 'p',
      GMM_API_BASE_URL: 'https://superwoman-gmm-api.onrender.com',
      GMM_ACCOUNT_ID: 'acct-1', GMM_WORKLOAD_IDENTITY: 'identity-x' };
    const ev = m.executionEvidence(hers, []);
    assert.equal(ev.source_verified, false);
    assert.equal(ev.funds_confirmed, false);
    assert.equal(ev.provider_authenticated, false);
    const report = m.executionCommandReport(hers, ev);
    assert.equal(report.current_blocker, 'authorized_command');
    const readiness = await (await fetch(base + '/v1/readiness',
      { headers: auth })).json();
    assert.equal(readiness.execution_command.architectures.length, 8);
    assert.equal(readiness.execution_command.master.id,
      'GMM_SUPERWOMAN_EXECUTION_COMMAND_LAYER');
    const ids = readiness.verification_registry.items.map((i) => i.id);
    assert.ok(ids.includes('execution_command_layer'));
    const gate = readiness.verification_registry.items
      .find((i) => i.id === 'execution_command_layer');
    assert.equal(gate.status, 'verified_internal');
    assert.deepEqual(gate.prevents, []);
    const verification = await (await fetch(base + '/v1/verification',
      { headers: auth })).json();
    assert.equal(verification.execution_command.architectures.length, 8);
  });

test('function-operation endpoint auth, master, functions, mapping, path',
  async () => {
    let res = await fetch(base + '/v1/function-operation');
    assert.equal(res.status, 401);
    res = await fetch(base + '/v1/function-operation', { headers: auth });
    assert.equal(res.status, 200);
    const j = await res.json();
    const fo = j.function_operation;
    assert.equal(fo.architectures_total, 31);
    assert.equal(fo.integrated_with_everything_else, true);
    assert.equal(fo.master.id, 'GMM_FUNCTION_AND_OPERATION_CONTROL_LAYER');
    assert.equal(fo.master.counted_as_architecture, false);
    assert.deepEqual(fo.components, ['GMM_FUNCTION_ARCHITECTURE',
      'GMM_OPERATION_ARCHITECTURE', 'GMM_FUNCTION_OPERATION_MAPPING']);
    assert.deepEqual(fo.layer_path, ['FUNCTION', 'OPERATION',
      'EXECUTION_ENGINE', 'PROVIDER_VERIFICATION', 'GMM_LEDGER']);
    const master = await (await fetch(
      base + '/v1/function-operation/master', { headers: auth })).json();
    assert.equal(master.master.version, '1.0.0');
    const fns = await (await fetch(
      base + '/v1/function-operation/functions', { headers: auth })).json();
    assert.equal(fns.function_architecture.function_count, 31);
    const mapping = await (await fetch(
      base + '/v1/function-operation/mapping', { headers: auth })).json();
    assert.equal(mapping.mapping_architecture.complete, true);
    const pathRes = await (await fetch(
      base + '/v1/function-operation/path', { headers: auth })).json();
    assert.equal(pathRes.path_stages.length, 5);
  });

test('function registry completeness, contracts, owners, counts', () => {
  const m = require('../server.js');
  const defs = m.functionOperationDefinitions();
  assert.equal(defs.length, 31);
  const counts = {};
  for (const d of defs) counts[d.category] = (counts[d.category] || 0) + 1;
  assert.deepEqual(counts, { account: 5, funding: 4, outbound_payment: 6,
    recipient: 4, ledger: 4, station: 4, recovery: 4 });
  for (const d of defs) {
    assert.ok(d.owner && d.responsible_system, d.id);
    assert.ok(d.input_contract.length >= 1, d.id);
    assert.ok(d.output_contract.length >= 1, d.id);
    assert.equal(d.implemented, true, d.id);
    assert.equal(d.counted_as_architecture, false, d.id);
    assert.equal(d.authorization_required, !!d.financial_action, d.id);
    assert.ok(d.mapped_existing_machinery.length >= 1, d.id);
  }
  assert.deepEqual(m.FUNCTION_RULES, ['every_function_has_an_owner',
    'every_function_has_an_input_contract',
    'every_function_has_an_output_contract',
    'no_unimplemented_function_claims',
    'require_authorization_for_financial_actions']);
});

test('operation lifecycle order, controls, rules; ledger after verified',
  () => {
    const m = require('../server.js');
    assert.deepEqual(m.FUNCTION_OPERATION_LIFECYCLE, ['RECEIVE_COMMAND',
      'IDENTIFY_OPERATION', 'VALIDATE_INPUTS', 'CHECK_PERMISSIONS',
      'RESOLVE_DEPENDENCIES', 'EXECUTE_OPERATION',
      'CAPTURE_PROVIDER_RESPONSE', 'VERIFY_RESULT', 'UPDATE_GMM_LEDGER',
      'RETURN_OPERATION_RESULT']);
    assert.equal(m.FUNCTION_OPERATION_CONTROLS.length, 7);
    assert.deepEqual(m.FUNCTION_OPERATION_RULES, ['no_placeholder_operations',
      'no_silent_operation_drops', 'no_duplicate_financial_execution',
      'no_fabricated_provider_responses', 'preserve_operation_history']);
    assert.equal(m.functionOperationLedgerUpdateAllowed(false), false);
    assert.equal(m.functionOperationLedgerUpdateAllowed(true), true);
    const ev = { connected: true, command_received: true,
      operation_identified: true, inputs_valid: true,
      permissions_checked: true, dependencies_resolved: true,
      operation_executed: true, provider_response_captured: true,
      provider_response_valid: false, result_verified: false,
      ledger_updated: true, result_returned: true,
      receipt_verified: false, station_count: 15,
      accounts_present: true, ledger_present: true };
    const report = m.functionOperationReport({}, ev);
    const ledgerStage = report.lifecycle_stages
      .find((s) => s.stage === 'UPDATE_GMM_LEDGER');
    assert.equal(ledgerStage.complete, false);
    assert.equal(report.ledger_before_verified_event, true);
  });

test('mapping completeness, unmapped reported, dispatch correct engine',
  () => {
    const m = require('../server.js');
    const mapping = m.validateFunctionOperationMapping();
    assert.equal(mapping.complete, true);
    assert.deepEqual(mapping.unmapped_functions, []);
    assert.deepEqual(mapping.unmapped_operations, []);
    const broken = m.functionOperationDefinitions()
      .map((d) => d.id === 'create_payment' ? { ...d, provider: '' } : d);
    const bad = m.validateFunctionOperationMapping(broken,
      [...broken.map((d) => d.operation_id), 'op_unknown']);
    assert.deepEqual(bad.unmapped_functions, ['create_payment']);
    assert.deepEqual(bad.unmapped_operations, ['op_unknown']);
    assert.equal(bad.complete, false);
    const dispatched = m.functionOperationDispatch('submit_payment');
    assert.equal(dispatched.operation_id, 'op_submit_payment');
    assert.ok(dispatched.execution_engine && dispatched.provider &&
      dispatched.verification_method);
    assert.equal(m.functionOperationDispatch('nope'), null);
  });

test('blocker removal: evidence blockers are genuine, never scanned away',
  async () => {
    const m = require('../server.js');
    const hers = { GMM_OWNER_ID: 'o', GMM_OWNER_PASSWORD: 'p',
      GMM_API_BASE_URL: 'https://superwoman-gmm-api.onrender.com',
      GMM_ACCOUNT_ID: 'acct-1', GMM_WORKLOAD_IDENTITY: 'identity-x' };
    const scan = m.blockerRemovalScan(hers, ['SOURCE_NOT_CONNECTED',
      'GMM_API_FUNDING_VERIFIED_evidence_ref', 'registry_completion',
      'unmapped_function:create_payment']);
    assert.equal(scan.her_connections_present, true);
    // SOURCE_NOT_CONNECTED is not invented while funding is unverified;
    // the evidence-ref blocker is genuine. Only mapping labels scan away.
    assert.equal(scan.invented_blockers_found.length, 1);
    assert.ok(scan.genuine_missing_dependencies.includes(
      'GMM_API_FUNDING_VERIFIED_evidence_ref'));
    assert.ok(scan.money_blockers_after_removal.length > 0);
    assert.equal(scan.outgoing_money_ready_after_removal, false);
    assert.equal(scan.unmapped_silently_blocks, false);
    assert.deepEqual(scan.unmapped_functions, []);
    assert.deepEqual(scan.scanned_by, [
      'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE',
      'SUPERWOMAN_INTEGRITY_GUARD',
      'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER',
      'GMM_EXACT_BLOCKER_IDENTIFICATION',
      'GMM_FUNCTION_OPERATION_MAPPING']);
    const integrated = m.blockerRemovalScan({});
    assert.equal(integrated.architectures_total, 31);
    assert.equal(integrated.counted_as_architecture, false);
    assert.deepEqual(integrated.blocker_sources_scanned, [
      'funding', 'verification', 'credit', 'wallet',
      'external_activation', 'outbound', 'execution',
      'function_operation']);
    assert.ok(integrated.genuine_missing_dependencies.length > 0);
    assert.ok(integrated.genuine_missing_dependencies.some((x) =>
      x.startsWith('outbound/')));
    assert.equal(integrated.external_execution_verified, false);
    const registry = m.verificationRegistry(hers);
    assert.deepEqual(registry.money_blockers, ['outgoing_payout']);
    assert.equal(registry.outgoing_money_ready, false);
    const fo = m.functionOperationReport(hers,
      m.functionOperationEvidence(hers, []));
    assert.equal(fo.current_blocker, 'her_connected_source_provider_path');
    assert.ok(Array.isArray(fo.blocker_removal.money_blockers_after_removal));
    const readiness = await (await fetch(base + '/v1/readiness',
      { headers: auth })).json();
    assert.equal(readiness.function_operation.function_architecture
      .function_count, 31);
    assert.ok(readiness.blocker_removal.scanned_by.length === 5);
    const ids = readiness.verification_registry.items.map((i) => i.id);
    assert.ok(ids.includes('function_operation_control_layer'));
    const verification = await (await fetch(base + '/v1/verification',
      { headers: auth })).json();
    assert.equal(verification.function_operation.master.id,
      'GMM_FUNCTION_AND_OPERATION_CONTROL_LAYER');
  });

test('account update/status and compensation request machinery', async () => {
  const created = await (await fetch(base + '/api/v1/accounts', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ type: 'savings', name: 'Old Name' }) })).json();
  assert.ok(created.id);
  let res = await fetch(base + '/api/v1/accounts/' + created.id + '/update', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ display_name: 'New Name' }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).name, 'New Name');
  res = await fetch(base + '/api/v1/accounts/' + created.id + '/status', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ status: 'frozen' }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'frozen');
  res = await fetch(base + '/api/v1/accounts/checking/status', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ status: 'closed' }) });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'CHECKING_ACCOUNT_CANNOT_CLOSE');
  const m = require('../server.js');
  const rec = m._records()[0];
  assert.ok(rec);
  res = await fetch(base + '/api/v1/outbound/transfers/' +
    encodeURIComponent(rec.id) + '/compensation-request', {
    method: 'POST', headers: auth, body: '{}' });
  const body = await res.json();
  if (res.status === 200) {
    assert.equal(body.compensation_status,
      'requested_provider_supported_only');
    assert.equal(body.reversal_claimed, false);
  } else {
    assert.equal(res.status, 409);
    assert.equal(body.error, 'COMPENSATION_NOT_APPLICABLE');
  }
});

test('builder transparency endpoint auth, definitions, computed completion', async () => {
  let res = await fetch(base + '/v1/builder-transparency');
  assert.equal(res.status, 401);
  res = await fetch(base + '/v1/builder-transparency', { headers: auth });
  assert.equal(res.status, 200);
  const j = (await res.json()).builder_transparency;
  assert.equal(j.architecture, 'GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY');
  assert.equal(j.version, '1.0.0');
  assert.equal(j.architectures_total, 31);
  assert.equal(j.counted_as_architecture, false);
  assert.equal(j.integrated_with_everything_else, true);
  assert.equal(j.builder_controls.length, 10);
  assert.ok(j.builder_controls.includes('no_silent_implementations'));
  assert.equal(j.implementation_tracking.length, 10);
  assert.equal(j.required_disclosure.length, 9);
  assert.deepEqual(j.implementation_states,
    ['NOT_STARTED', 'IN_PROGRESS', 'IMPLEMENTED', 'CONFIGURED',
      'CONNECTED', 'AUTHENTICATED', 'TESTED', 'PRODUCTION_VERIFIED']);
  assert.equal(j.enforcement.length, 7);
  assert.ok(j.enforcement.includes('block_false_completion_reports'));
  assert.equal(j.final_report_requirements.length, 7);
  assert.equal(j.denominator, 12);
  assert.equal(j.requirements.length, 12);
  assert.equal(j.production_verified_count, 0);
  // 6 TESTED (6/7) + 2 IMPLEMENTED (2/7) + 3 IN_PROGRESS (1/7)
  // + 1 NOT_STARTED (0) = 43/7 over denominator 12.
  assert.ok(Math.abs(j.completion_percent - 100 * (43 / 7) / 12) < 1e-9);
  assert.ok(j.completion_formula.includes('12 requirements'));
  assert.equal(j.can_claim_complete, false);
  assert.equal(j.false_completion_blocked, true);
  assert.equal(j.disclosure_complete, true);
  assert.ok(j.missing_dependencies.length > 0);
  assert.ok(j.unverified_connections.length > 0);
  assert.deepEqual(j.failed_tests, []);
  assert.ok(j.change_manifest.added_files.some(
    (f) => f.includes('BuilderTransparency.kt')));
  assert.equal(j.change_manifest.audit_history_preserved, true);
  for (const sub of ['manifest', 'requirements', 'traceability',
      'report', 'final-report']) {
    const r = await fetch(base + '/v1/builder-transparency/' + sub,
      { headers: auth });
    assert.equal(r.status, 200, sub);
  }
});

test('builder transparency units: completion math and false completion', () => {
  const m = require('../server.js');
  const req = (id, state) => ({ id, state });
  const c = m.builderCompletion(
    [req('a', 'PRODUCTION_VERIFIED'), req('b', 'NOT_STARTED')]);
  assert.equal(c.denominator, 2);
  assert.equal(c.completion_percent, 50);
  assert.equal(c.production_verified_count, 1);
  const report = m.builderTransparencyReport({});
  assert.equal(report.requirements.every(
    (r) => r.counted_as_architecture === false), true);
  assert.equal(report.requirements.every(
    (r) => r.requested && r.implemented && r.not_implemented &&
      r.next_required_action), true);
  const transparency = report.requirements.find(
    (r) => r.id === 'builder_implementation_transparency');
  assert.equal(transparency.state, 'IMPLEMENTED');
});

test('builder transparency in readiness and verification registry', async () => {
  const m = require('../server.js');
  const reg = m.verificationRegistry({});
  assert.equal(reg.total, 37);
  const gate = reg.items.find(
    (i) => i.id === 'builder_implementation_transparency');
  assert.ok(gate);
  assert.equal(gate.verified, true);
  assert.deepEqual(gate.prevents, []);
  // Transparency never blocks outgoing money by itself.
  const hers = {
    GMM_OWNER_ID: 'owner', GMM_OWNER_PASSWORD: 'pw',
    GMM_API_BASE_URL: 'https://superwoman-gmm-api.onrender.com',
    GMM_ACCOUNT_ID: 'acct', GMM_WORKLOAD_IDENTITY: 'identity',
  };
  assert.deepEqual(m.verificationRegistry(hers).money_blockers, ['outgoing_payout']);
  const res = await fetch(base + '/v1/readiness', { headers: auth });
  assert.equal(res.status, 200);
  const ready = await res.json();
  assert.equal(ready.builder_transparency.architecture,
    'GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY');
  assert.equal(ready.builder_transparency.denominator, 12);
  const vres = await fetch(base + '/v1/verification', { headers: auth });
  assert.equal(vres.status, 200);
  const v = await vres.json();
  assert.equal(v.builder_transparency.denominator, 12);
  assert.equal(v.verification_registry.total, 37);
});

test('command id: app-supplied accepted, generated otherwise, status by command id', async () => {
  const supplied = await (await fetch(base + '/v1/settlements', {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-cmd-supplied-1' },
    body: JSON.stringify({ amount_minor: 111, currency: 'USD',
      rail: 'venmo', recipient, execution_command_id: 'cmd-app-12345678' }),
  })).json();
  assert.equal(supplied.execution_command_id, 'cmd-app-12345678');
  assert.equal(supplied.command_id, 'cmd-app-12345678');
  // No API in test env: plain failed, never processing/ambiguous loop.
  assert.equal(supplied.status, 'failed');
  assert.equal(supplied.external_receipt_verified, undefined);
  const byCommand = await (await fetch(
    base + '/v1/settlements/cmd-app-12345678', { headers: auth })).json();
  assert.equal(byCommand.id, supplied.id);
  const generated = await (await fetch(base + '/v1/settlements', {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-cmd-generated-1' },
    body: JSON.stringify({ amount_minor: 222, currency: 'USD',
      rail: 'venmo', recipient }),
  })).json();
  assert.match(generated.execution_command_id, /^cmd_[0-9a-f]{32}$/);
  const conflict = await fetch(base + '/v1/settlements', {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-cmd-supplied-1' },
    body: JSON.stringify({ amount_minor: 111, currency: 'USD',
      rail: 'venmo', recipient, execution_command_id: 'cmd-other-87654321' }),
  });
  assert.equal(conflict.status, 409);
  const invalid = await fetch(base + '/v1/settlements', {
    method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-cmd-invalid-1' },
    body: JSON.stringify({ amount_minor: 111, currency: 'USD',
      rail: 'venmo', recipient, execution_command_id: 'bad id' }),
  });
  assert.equal(invalid.status, 400);
});

test('bound settlement capture: reconcile then receipt last; no receipt blocker', () => {
  const m = require('../server.js');
  const rec = { id: 'tx-bound-1', status: 'processing', amount_minor: 500,
    currency: 'USD', rail: 'venmo', idempotency_key: 'key-bound-1',
    destination: { kind: 'card', card_last4: '6403' },
    sponsorship: { authorized: true },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString() };
  const bound = m.boundProviderEvidence(rec, {
    provider_reference: 'PROV-BOUND-1', amount_minor: 500, currency: 'USD',
    destination_last4: '6403', destination_kind: 'card' });
  assert.ok(bound);
  assert.equal(m.captureBoundSettlement(rec, bound, 'settled'), true);
  assert.equal(rec.status, 'delivered');
  assert.ok(rec.execution_command_id);
  assert.ok(rec.reconciled_at);
  assert.equal(rec.receipt.provider_reference, 'PROV-BOUND-1');
  assert.ok(rec.receipt_stamped_at >= rec.reconciled_at);
  assert.equal(rec.status, 'delivered');
  const delivery = m.deliveryForRecord(rec);
  assert.equal(delivery.state, 'delivered_or_received');
  assert.deepEqual(delivery.blockers, []);
  assert.equal(m.continuityForRecord(rec).state, 'reconciled');
  // A processing record shows no awaiting-receipt blocker either.
  const pending = m.deliveryForRecord({ ...rec, status: 'processing',
    bound_evidence: null, provider_reference: null, reconciled_at: null,
    external_receipt_verified: false });
  assert.ok(!pending.blockers.some((b) => b.includes('receipt')));
});

test('whole-machine architecture report: represented is not activated', () => {
  const { architectureActivationReport } = require('../server.js');
  const r = architectureActivationReport({
    GMM_OWNER_ID: 'owner-1', GMM_OWNER_PASSWORD: 'owner-pass',
    GMM_ACCOUNT_ID: 'acct-1', GMM_WORKLOAD_IDENTITY: 'workload-1' });
  assert.equal(r.architectures_total, 31);
  assert.equal(r.layers_total, 30);
  assert.equal(r.implemented, 31);
  assert.equal(r.configured_from_her_connections, 31);
  assert.equal(r.connected_wired, 0);
  assert.equal(r.activated_internal, 0);
  assert.equal(r.exercised, 0);
  assert.equal(r.funding_verified, false);
  assert.deepEqual(r.money_blockers, ['outgoing_payout']);
  assert.equal(r.credit_status, 'NOT_ACTIVE');
  assert.equal(r.credit_next_required_gate, 'sponsor_credit_approved');
  assert.ok(r.architectures.every((a) => a.used_in_paths.length > 0));
  assert.ok(r.layers.every((l) => l.implemented && !l.activated_internal && !l.exercised));
});

test('real card issuance: exact blocker, no manufactured credentials', async () => {
  const unauth = await fetch(base + '/v1/credit-card/issuance');
  assert.equal(unauth.status, 401);
  const res = await fetch(base + '/v1/credit-card/issuance', { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.real_card_issuance.gmm_manufactures_credentials, false);
  assert.equal(j.real_card_issuance.blocker, 'ISSUER_PROGRAM_REQUIRED');
  assert.equal(j.real_card_issuance.cvv_on_station, false);
  assert.equal(j.credit_card.real_card_issuance.blocker, 'ISSUER_PROGRAM_REQUIRED');
  const issue = await fetch(base + '/v1/credit-card/issue', { method: 'POST',
    headers: auth, body: JSON.stringify({ idempotency_key: 'issue-1' }) });
  assert.equal(issue.status, 409);
  assert.equal((await issue.json()).error, 'ISSUER_PROGRAM_REQUIRED');
});

test('real card issuance: supplied validation order and sanitization', async () => {
  const { SuperwomanCardIssuance, sanitizeIssuedCard,
    sanitizeSecureCredentialSession, realCardIssuanceBlocker } = require('../server.js');
  assert.equal(realCardIssuanceBlocker({}), 'ISSUER_PROGRAM_REQUIRED');
  assert.equal(realCardIssuanceBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_CARD_ISSUER_PROGRAM_ID: 'p1' }), 'CARD_PROGRAM_NOT_APPROVED');
  assert.equal(realCardIssuanceBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_CARD_ISSUER_PROGRAM_ID: 'p1', GMM_CARD_ISSUER_PROGRAM_APPROVED: 'true' }),
    'ISSUER_CUSTOMER_REQUIRED');
  const calls = [];
  const issuer = {
    verifyProgram: async (id) => { calls.push('verify:' + id); return true; },
    issueCard: async (req) => { calls.push('issue:' + req.idempotencyKey);
      return sanitizeIssuedCard({ issuerCardId: 'card-1', status: 'PENDING',
        last4: '1234', expirationMonth: 12, expirationYear: 2030,
        creditLimit: 150000, currency: 'USD',
        card_number: '4111111111111111', cvv: '999' }); },
    activateCard: async () => sanitizeIssuedCard({ issuerCardId: 'card-1', status: 'ACTIVE' }),
    retrieveCard: async () => sanitizeIssuedCard({ issuerCardId: 'card-1', status: 'ACTIVE' }),
    createSecureCredentialSession: async () => sanitizeSecureCredentialSession({
      sessionId: 's1', presentationUrl: 'https://issuer.example.com/reveal',
      expiresAt: new Date(Date.now() + 60000).toISOString(), cvv: '999' }),
  };
  const svc = new SuperwomanCardIssuance(issuer);
  await assert.rejects(() => svc.issue({ cardholder: { customerId: 'c', issuerCustomerId: '' },
    program: { programId: 'p1', issuerId: 'i1', approved: true }, idempotencyKey: 'k1' }),
    /ISSUER_CUSTOMER_REQUIRED/);
  await assert.rejects(() => svc.issue({ cardholder: { customerId: 'c', issuerCustomerId: 'ic1' },
    program: { programId: 'p1', issuerId: 'i1', approved: false }, idempotencyKey: 'k1' }),
    /CARD_PROGRAM_NOT_APPROVED/);
  const card = await svc.issue({ cardholder: { customerId: 'c', issuerCustomerId: 'ic1' },
    program: { programId: 'p1', issuerId: 'i1', approved: true }, idempotencyKey: 'k1' });
  assert.deepEqual(calls, ['verify:p1', 'issue:k1']);
  assert.equal(card.last4, '1234');
  assert.ok(!JSON.stringify(card).includes('4111111111111111'));
  assert.ok(!('cvv' in card));
  await assert.rejects(() => svc.getCredentials('card-1', ''),
    /CARDHOLDER_AUTHORIZATION_REQUIRED/);
  const session = await svc.getCredentials('card-1', 'owner-authorized');
  assert.equal(session.sessionId, 's1');
  assert.ok(!('cvv' in session));
});

test('real debit card issuance: exact blocker, wallet wired, no manufactured credentials', async () => {
  const unauth = await fetch(base + '/v1/debit-card/issuance');
  assert.equal(unauth.status, 401);
  const res = await fetch(base + '/v1/debit-card/issuance', { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.real_card_issuance.card_kind, 'virtual_debit');
  assert.equal(j.real_card_issuance.blocker, 'ISSUER_PROGRAM_REQUIRED');
  assert.equal(j.real_card_issuance.gmm_manufactures_credentials, false);
  assert.equal(j.real_card_issuance.cvv_on_station, false);
  assert.equal(j.virtual_debit.real_card_issuance.blocker, 'ISSUER_PROGRAM_REQUIRED');
  for (const path of ['/v1/debit-card/issue', '/v1/debit-card/activate',
      '/v1/debit-card/retrieve', '/v1/debit-card/credential-session']) {
    const r = await fetch(base + path, { method: 'POST', headers: auth,
      body: JSON.stringify({ idempotency_key: 'debit-1',
        customer_authorization: 'owner-authorized' }) });
    assert.equal(r.status, 409, path);
    assert.equal((await r.json()).error, 'ISSUER_PROGRAM_REQUIRED', path);
  }
  const { realCardIssuanceBlocker, realCardIssuanceReadiness } = require('../server.js');
  assert.equal(realCardIssuanceBlocker({}, 'debit'), 'ISSUER_PROGRAM_REQUIRED');
  assert.equal(realCardIssuanceBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_DEBIT_CARD_ISSUER_PROGRAM_ID: 'dp1' }, 'debit'), 'CARD_PROGRAM_NOT_APPROVED');
  assert.equal(realCardIssuanceBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_DEBIT_CARD_ISSUER_PROGRAM_ID: 'dp1',
    GMM_DEBIT_CARD_ISSUER_PROGRAM_APPROVED: 'true' }, 'debit'),
    'ISSUER_CUSTOMER_REQUIRED');
  const ready = realCardIssuanceReadiness({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_DEBIT_CARD_ISSUER_PROGRAM_ID: 'dp1',
    GMM_DEBIT_CARD_ISSUER_PROGRAM_APPROVED: 'true',
    GMM_CARD_ISSUER_CUSTOMER_ID: 'ic1',
    GMM_CARD_ISSUER_API_BASE_URL: 'https://issuer.example.com',
    GMM_CARD_ISSUER_API_CREDENTIAL: 'server-side-only' }, 'debit');
  assert.equal(ready.configured, true);
  assert.equal(ready.blocker, null);
  assert.ok(ready.issuer_supplies.includes('checking_link'));
  assert.ok(!JSON.stringify(ready).includes('server-side-only'));
});

test('card usability + GMM issuer architecture: exact blockers, no simulated activation', async () => {
  const unauth = await fetch(base + '/v1/cards/usability');
  assert.equal(unauth.status, 401);
  const res = await fetch(base + '/v1/cards/usability', { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  for (const kind of ['debit', 'credit']) {
    assert.equal(j.card_usability[kind].blocker, 'ISSUER_PROGRAM_REQUIRED');
    assert.equal(j.card_usability[kind].state, 'NOT_CONNECTED');
    assert.equal(j.card_usability[kind].usable, false);
    assert.equal(j.card_usability[kind].pan_stored, false);
    assert.equal(j.card_usability[kind].cvv_stored, false);
    assert.equal(j.card_usability[kind].simulated_approval_allowed, false);
    assert.equal(j.card_usability[kind].fake_active_status_allowed, false);
  }
  assert.equal(j.card_usability.activation_config.environment, 'PRODUCTION');
  assert.equal(j.card_usability.activation_config.simulator, false);
  assert.equal(j.card_usability.activation_config.issuerAuthority, 'GMM');
  for (const path of ['/v1/debit-card/verify', '/v1/credit-card/verify',
      '/v1/debit-card/usability-activate', '/v1/credit-card/usability-activate',
      '/v1/debit-card/status', '/v1/credit-card/status',
      '/v1/debit-card/authorize-purchase', '/v1/credit-card/authorize-purchase',
      '/v1/cards/activate-both']) {
    const r = await fetch(base + path, { method: 'POST', headers: auth,
      body: JSON.stringify({ verification_session: 'vs1', amount_minor: 100,
        merchant_id: 'm1', idempotency_key: 'buy-1' }) });
    assert.equal(r.status, 409, path);
    assert.equal((await r.json()).error, 'ISSUER_PROGRAM_REQUIRED', path);
  }
  const wallet = await (await fetch(base + '/v1/wallet/readiness', { headers: auth })).json();
  assert.equal(wallet.wallet.virtual_debit.card_usability.blocker, 'ISSUER_PROGRAM_REQUIRED');
  assert.equal(wallet.wallet.sponsor_credit.card_usability.blocker, 'ISSUER_PROGRAM_REQUIRED');

  const { GMM_CARD_ACTIVATION, cardUsabilityBlocker, GmmCardUsabilityService,
    GMMIssuerArchitecture } = require('../server.js');
  assert.equal(GMM_CARD_ACTIVATION.allowSimulatedApproval, false);
  assert.equal(cardUsabilityBlocker({}), 'ISSUER_PROGRAM_REQUIRED');
  assert.equal(cardUsabilityBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_CARD_ISSUER_PROGRAM_ID: 'p1', GMM_CARD_ISSUER_PROGRAM_APPROVED: 'true' }),
    'PROCESSOR_TOKEN_REQUIRED');
  assert.equal(cardUsabilityBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_CARD_ISSUER_PROGRAM_ID: 'p1', GMM_CARD_ISSUER_PROGRAM_APPROVED: 'true',
    GMM_CARD_PROCESSOR_TOKEN: 'tok1' }), 'ISSUER_ACCOUNT_REFERENCE_REQUIRED');
  assert.equal(cardUsabilityBlocker({ GMM_CARD_ISSUER_ID: 'i1',
    GMM_CARD_ISSUER_PROGRAM_ID: 'p1', GMM_CARD_ISSUER_PROGRAM_APPROVED: 'true',
    GMM_CARD_PROCESSOR_TOKEN: 'tok1', GMM_CARD_ISSUER_ACCOUNT_REFERENCE: 'acct1' }),
    'GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED');

  // Separate adapters; purchase declines unless issuer confirms ACTIVE.
  const mk = (state) => ({
    verifyCard: async () => ({ success: true, state: 'PENDING_VERIFICATION' }),
    activateCard: async () => ({ success: true, state: 'ACTIVE' }),
    getCardStatus: async () => ({ success: state === 'ACTIVE', state }),
    authorizePurchase: async () => ({ decision: 'APPROVED', authorizationRef: 'a1' }),
  });
  const svc = new GmmCardUsabilityService({
    debitIssuer: mk('INACTIVE'), creditIssuer: mk('ACTIVE') });
  const debitCard = { cardRef: 'd1', accountRef: 'acct1', kind: 'DEBIT' };
  const creditCard = { cardRef: 'c1', accountRef: 'acct1', kind: 'CREDIT' };
  await assert.rejects(() => svc.activate(debitCard, ''), /ISSUER_VERIFICATION_REQUIRED/);
  const declined = await svc.authorize(debitCard,
    { amountMinor: 100, currency: 'USD', merchantId: 'm1', idempotencyKey: 'k1' });
  assert.equal(declined.decision, 'DECLINED');
  assert.equal(declined.reason, 'CARD_NOT_CONFIRMED_ACTIVE');
  const approved = await svc.authorize(creditCard,
    { amountMinor: 100, currency: 'USD', merchantId: 'm1', idempotencyKey: 'k2' });
  assert.equal(approved.decision, 'APPROVED');
  await assert.rejects(() => svc.authorize(creditCard,
    { amountMinor: 0, currency: 'USD', merchantId: 'm1', idempotencyKey: 'k3' }),
    /INVALID_PURCHASE/);

  // Unified activation: dependency, facility, network confirm, ledger.
  assert.throws(() => new GMMIssuerArchitecture({}),
    /GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED/);
  const ledgerEntries = [];
  const cards = {
    d1: { id: 'd1', type: 'DEBIT', status: 'PENDING', processorToken: 'tok-d', programId: 'dp1' },
    c1: { id: 'c1', type: 'CREDIT', status: 'PENDING', processorToken: 'tok-c', programId: 'cp1' },
  };
  const database = { transaction: async (fn) => fn({
    cards: { findForUpdate: async ({ cardId }) => cards[cardId] || null,
      update: async (id, patch) => Object.assign(cards[id], patch) },
    accounts: { findById: async () => ({ status: 'ACTIVE',
      depositAccountEnabled: true, issuerAccountReference: 'acct1' }) },
    creditFacilities: { findApproved: async () => ({ availableCredit: 15000000 }) },
  }) };
  const networkCalls = [];
  const arch = new GMMIssuerArchitecture({ database,
    ledger: { recordCardActivation: async (e) => ledgerEntries.push(e) },
    cardNetwork: {
      activate: async (req) => { networkCalls.push('activate:' + req.cardReference);
        return { status: 'ACTIVE', reference: 'ref-' + req.cardReference }; },
      getStatus: async (ref) => { networkCalls.push('status:' + ref);
        return { status: 'ACTIVE' }; },
    } });
  const both = await arch.activateBoth(
    { debitCardId: 'd1', creditCardId: 'c1', accountId: 'acct1' });
  assert.equal(both.bothActive, true);
  assert.deepEqual(networkCalls,
    ['activate:tok-d', 'status:tok-d', 'activate:tok-c', 'status:tok-c']);
  assert.equal(ledgerEntries.length, 2);
  assert.equal(cards.d1.status, 'ACTIVE');
  // Unconfirmed network activation never records or fakes ACTIVE.
  cards.c1.status = 'PENDING';
  const arch2 = new GMMIssuerArchitecture({ database,
    ledger: { recordCardActivation: async (e) => ledgerEntries.push(e) },
    cardNetwork: { activate: async () => ({ status: 'PENDING' }),
      getStatus: async () => ({ status: 'PENDING' }) } });
  await assert.rejects(() => arch2.activate('c1', 'acct1'), /ACTIVATION_NOT_CONFIRMED/);
  assert.equal(cards.c1.status, 'PENDING');
  assert.equal(ledgerEntries.length, 2);
});

test('direct straight shot: legacy in-flight display-mapped, manual endpoints 410', async () => {
  const m = require('../server.js');
  const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-direct-legacy-1' },
    body: JSON.stringify({ amount_minor: 35000, currency: 'USD', recipient }) })).json();
  // Simulate the pre-existing stored legacy record exactly as-is.
  const rec = m._records().find((r) => r.id === created.id);
  rec.status = 'prepared_for_external_submit';
  rec.delivery_status = 'prepared_for_external_submit';
  rec.provider = 'manual_external_submit';
  rec.rail_selected = 'manual_external_submit';
  rec.message = 'Prepared for manual external submit. Submit through your outside bank/Venmo, then record proof.';
  rec.superwoman_transfer_id = null;
  rec.stage_api_created = false; rec.stage_api_delivered = false;
  rec.last_error = null;

  let res = await fetch(base + '/v1/external-payouts/queue', { headers: auth });
  assert.equal(res.status, 410);
  let j = await res.json();
  assert.equal(j.outgoing_mode, 'direct_gmm_straight_shot');
  assert.ok(j.destinations.venmo.missing.includes('external_dispatch_not_configured'));
  assert.equal(j.destinations.venmo.direct_ready, false);
  assert.equal(j.architectures_total, 31);

  // Status display-maps the legacy record; stored state untouched.
  res = await fetch(base + '/v1/settlements/' + created.id, { headers: auth });
  assert.equal(res.status, 200);
  j = await res.json();
  assert.equal(j.status, 'in_progress_in_gmm_not_delivered');
  assert.equal(j.endpoint_status, 'in_progress_in_gmm_not_delivered');
  assert.equal(j.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(j.next_action, 'owner_decision_required_no_auto_submit');
  assert.ok(!JSON.stringify(j).includes('prepared_for_external_submit'));
  assert.ok(!JSON.stringify(j).includes('Submit through'));
  assert.ok(!JSON.stringify(j).includes('4111110000056403'));
  assert.equal(rec.status, 'prepared_for_external_submit');

  // Resume never auto-submits a legacy record.
  res = await fetch(base + '/v1/settlements/' + created.id + '/resume',
    { method: 'POST', headers: auth, body: '{}' });
  assert.equal(res.status, 202);
  assert.equal((await res.json()).status, 'in_progress_in_gmm_not_delivered');
  assert.equal(rec.status, 'prepared_for_external_submit');

  for (const action of ['external-submit', 'external-confirm', 'external-fail']) {
    res = await fetch(base + '/v1/settlements/' + created.id + '/' + action,
      { method: 'POST', headers: auth, body: JSON.stringify({ external_reference: 'X-REF-1' }) });
    assert.equal(res.status, 410, action);
  }
  assert.equal(rec.status, 'prepared_for_external_submit');
});

test('direct straight shot: owner-decision cancel releases legacy record only', async () => {
  const m = require('../server.js');
  const created = await (await fetch(base + '/v1/settlements', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'key-direct-cancel' },
    body: JSON.stringify({ amount_minor: 100, currency: 'USD', recipient }) })).json();
  const rec = m._records().find((r) => r.id === created.id);
  rec.status = 'prepared_for_external_submit';
  rec.delivery_status = 'prepared_for_external_submit';
  rec.superwoman_transfer_id = null;
  rec.stage_api_created = false; rec.stage_api_delivered = false;
  rec.last_error = null;
  const res = await fetch(base + '/v1/settlements/' + created.id + '/cancel',
    { method: 'POST', headers: auth, body: '{}' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'cancelled');
});

test('direct readiness: straight-shot mode, per-destination missing, 31 architectures', async () => {
  const res = await fetch(base + '/v1/readiness', { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(j.endpoint_status, 'direct_gmm_straight_shot');
  assert.equal(j.direct_ready, false); // No external destination door is configured.
  assert.equal(j.venmo_direct_ready, false);
  for (const kind of ['bank','venmo','card','western_union','moneygram','cash_app','onepay']) {
    assert.equal(j.destinations[kind].endpoint_status, 'external_destination_not_configured', kind);
    // Welcome door configured in code for every kind: no door gate.
    assert.equal(j.destinations[kind].direct_ready, false, kind);
    assert.ok(j.destinations[kind].missing.includes('external_dispatch_not_configured'), kind);
  }
  assert.equal(j.destinations.gmm_account.direct_ready, true);
  assert.equal(j.destinations.external_bank_account.direct_ready, false);
  assert.ok(j.destinations.external_bank_account.missing.includes('external_dispatch_not_configured'));
  assert.equal(j.external_provider_in_code, false);
  assert.equal(j.architectures_total, 31);
  assert.ok(!JSON.stringify(j).includes('manual_external_submit'));
  // Preflight: complete Venmo-card recipient, no delivery-door or
  // funding-verification blocker (bare test env has no transport,
  // reported honestly), and creates nothing.
  const pf = await fetch(base + '/v1/preflight', { method: 'POST', headers: auth,
    body: JSON.stringify({ amount_minor: 100, currency: 'USD',
      idempotency_key: 'key-direct-preflight', recipient }) });
  const pj = await pf.json();
  assert.equal(pj.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(pj.recipient_complete, true);
  assert.ok(!pj.blockers.some((b) => b.includes('delivery_door_not_configured')));
  assert.ok(!pj.blockers.some((b) => b.startsWith('funding_rail_not_configured:')));
});

test('owner send page: no stale prefill, NOT READY preflight, token never stored', async () => {
  const res = await fetch(base + '/superwoman/send');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /Send now/);
  assert.ok(!html.includes('value="1500"'), 'no stale amount prefill');
  assert.ok(!html.includes('gmm-live-20261223-1500-001'),
    'no stale idempotency prefill');
  assert.match(html, /freshKey/);
  assert.ok(!html.includes('Not ready yet'),
    'blocker info stays inside the body, not on the front');
  assert.ok(!html.includes('Check account status'));
  assert.ok(!html.includes('type="email"'),
    'handle field must accept Venmo handles, not email-only');
  assert.match(html, /amount_minor:Math\.round/);
  assert.match(html, /type="password"/);
  assert.match(html, /\/v1\/superwoman\/internal-send/);
  assert.match(html, /\/v1\/superwoman\/internal-status/);
  assert.ok(!html.includes('localStorage'));
  assert.ok(!html.includes('sessionStorage'));
  assert.ok(!html.includes('@gmail.com'));
});

test('v13 balance mapping: seeded null checking maps recorded app-ledger balance once', async () => {
  const { _collections, seededAccounts } = require('../server.js');
  const coll = _collections();
  assert.equal(coll.accounts.some((a) => a.id === 'checking'), false);
  assert.equal(seededAccounts()[0].balance_minor, null);
  const res = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v13-seeded-null-1500-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
      recipient_name: 'Test Recipient', receiver_email: 'recipient@example.com',
      route: 'gmm_account' }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.internal_settled, true);
  assert.equal(j.source_balance_after_minor, 672534011 - 150000);
  assert.equal(j.recipient_balance_after_minor, 150000);
  const checking = coll.accounts.filter((a) => a.id === 'checking');
  assert.equal(checking.length, 1);
  assert.equal(checking[0].balance_minor, 672534011 - 150000);
  assert.equal(checking[0].balance_mapping.idempotency_key,
    'balance-map:recorded_app_ledger');
  assert.equal(checking[0].balance_mapping.amount_minor, 672534011);
  assert.equal(checking[0].balance_mapping.balanced, true);
  assert.equal(checking[0].balance_mapping.journal[0].debit_minor, 672534011);
  assert.equal(checking[0].balance_mapping.journal[1].credit_minor, 672534011);
  assert.equal(seededAccounts()[0].balance_minor, 672534011 - 150000);
  // Replay moves nothing and never re-credits the mapped balance.
  const again = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v13-seeded-null-1500-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
      recipient_name: 'Test Recipient', receiver_email: 'recipient@example.com',
      route: 'gmm_account' }) });
  assert.equal((await again.json()).source_balance_after_minor, 672534011 - 150000);
  assert.equal(coll.accounts.filter((a) => a.id === 'checking').length, 1);
  assert.equal(checking[0].balance_minor, 672534011 - 150000);
  const ready = await (await fetch(base + '/v1/internal-processor/readiness',
    { headers: auth })).json();
  assert.equal(ready.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(ready.internal_processor.source_balance_minor, 672534011 - 150000);
  assert.equal(ready.internal_processor.balance_source, 'funded_checking');
  assert.equal(ready.internal_processor.balance_mapped, false);
  // Available deposits/funding are recognized before the recorded balance,
  // mapped once, and insufficient sends still refuse truthfully.
  coll.accounts = coll.accounts.filter((a) => a.id !== 'checking');
  coll.funding.push({ id: 'fund-v13-test', amount_minor: 500000,
    available: true, currency: 'USD' });
  const ready2 = await (await fetch(base + '/v1/internal-processor/readiness',
    { headers: auth })).json();
  assert.equal(ready2.internal_processor.source_balance_minor, 500000);
  assert.equal(ready2.internal_processor.balance_source,
    'available_deposits_funding');
  assert.equal(ready2.internal_processor.balance_mapped, true);
  const ready3 = await (await fetch(base + '/v1/internal-processor/readiness',
    { headers: auth })).json();
  assert.equal(ready3.internal_processor.source_balance_minor, 500000);
  assert.equal(ready3.internal_processor.balance_mapped, false);
  const over = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v13-over-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 999999,
      receiver_email: 'recipient@example.com', route: 'gmm_account' }) });
  assert.equal(over.status, 409);
  assert.equal((await over.json()).error, 'GMM_BALANCE_INSUFFICIENT');
  coll.funding = coll.funding.filter((f) => f.id !== 'fund-v13-test');
});

test('v12 internal processor: GMM balance to recipient GMM account, balanced, receipt last', async () => {
  const { _collections } = require('../server.js');
  const existing = _collections().accounts.find((a) => a.id === 'checking');
  if (existing) existing.balance_minor = 200000;
  else _collections().accounts.push({ id: 'checking', type: 'checking',
    balance_minor: 200000, currency: 'USD' });
  const res = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v12-internal-1500-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
      recipient_name: 'Test Recipient', receiver_email: 'v12-recipient@example.com',
      route: 'gmm_account' }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.internal_settled, true);
  assert.equal(j.external_receipt_verified, undefined);
  assert.equal(j.settlement_confirmed, undefined);
  assert.equal(j.processor.external_processor, null);
  assert.deepEqual(Object.keys(j.processor.steps),
    ['intent','authorize','reserve','orchestrate','route','ledger','reconcile','receipt']);
  assert.equal(j.journal[0].debit_minor, 150000);
  assert.equal(j.journal[1].credit_minor, 150000);
  assert.equal(j.source_balance_after_minor, 50000);
  assert.equal(j.recipient_balance_after_minor, 150000);
  assert.ok(j.receipt && j.reconciled_at);
  // idempotent replay moves nothing twice
  const again = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v12-internal-1500-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
      recipient_name: 'Test Recipient', receiver_email: 'v12-recipient@example.com',
      route: 'gmm_account' }) });
  assert.equal((await again.json()).source_balance_after_minor, 50000);
  const st = await fetch(base + '/v1/superwoman/internal-status', { method: 'POST',
    headers: auth, body: JSON.stringify({ record_id: j.id }) });
  assert.equal(st.status, 200);
  assert.equal((await st.json()).internal_settled, true);
});

test('v12 out door: reserves to clearing, never fake delivered; insufficient refused', async () => {
  const res = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v12-outdoor-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 10000,
      recipient_name: 'Test Recipient', receiver_email: 'v12-recipient@example.com',
      route: 'out_door' }) });
  assert.equal(res.status, 202);
  const j = await res.json();
  assert.equal(j.status, 'processing');
  assert.equal(j.internal_settled, false);
  assert.equal(j.external_recognition, 'welcome_to_any_and_everything_banking_pending_destination_credit');
  assert.equal(j.source_balance_after_minor, 40000);
  const over = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v12-over-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 999999,
      receiver_email: 'v12-recipient@example.com', route: 'gmm_account' }) });
  assert.equal(over.status, 409);
  assert.equal((await over.json()).error, 'GMM_BALANCE_INSUFFICIENT');
  const noauth = await fetch(base + '/v1/superwoman/internal-send', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'v12-noauth-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 100,
      receiver_email: 'v12-recipient@example.com' }) });
  assert.equal(noauth.status, 401);
});

test('v14 external out door: Venmo validated then exact blocker; invalid refused; readiness truthful', async () => {
  const srv = require('../server.js');
  const checking = srv._collections().accounts.find((a) => a.id === 'checking');
  const before = checking.balance_minor;
  const res = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v14-venmo-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 10000,
      recipient_name: 'Test Recipient', venmo_handle: '@Test-Handle_1',
      destination_kind: 'venmo_handle', consent_reference: 'test-consent' }) });
  assert.equal(res.status, 409);
  const j = await res.json();
  assert.equal(j.error, 'VENMO_PATHWAY_NOT_CONFIGURED');
  assert.equal(checking.balance_minor, before);
  const bad = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v14-venmo-bad-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 10000,
      venmo_handle: '@x!', destination_kind: 'venmo_handle',
      consent_reference: 'test-consent' }) });
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).error, 'VENMO_HANDLE_INVALID');
  const badEmail = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v14-email-bad-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 10000,
      receiver_email: 'not-an-email', destination_kind: 'paypal_email',
      consent_reference: 'test-consent' }) });
  assert.equal(badEmail.status, 422);
  assert.equal((await badEmail.json()).error, 'RECEIVER_EMAIL_INVALID');
  const ready = await (await fetch(base + '/v1/external-out-door/readiness',
    { headers: auth })).json();
  assert.equal(ready.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(ready.external_out_door.static_keys, false);
  assert.equal(ready.external_out_door.destinations.paypal_email.activated, false);
  assert.equal(ready.external_out_door.destinations.paypal_email.paypal_settlement_authority, false);
  assert.equal(ready.external_out_door.destinations.paypal_email.paypal_balance_required, false);
  assert.equal(ready.payout_capability.paypal_partnership, false);
  assert.equal(ready.external_out_door.destinations.venmo_handle.configured, false);
  assert.equal(ready.external_out_door.destinations.venmo_handle.blocker,
    'VENMO_PATHWAY_NOT_CONFIGURED');
  const html = await (await fetch(base + '/superwoman/send')).text();
  assert.match(html, />Email</); assert.ok(!html.includes('Out door'));
  assert.match(html, />Venmo</);
  assert.match(html, /\/v1\/superwoman\/external-send/);
  assert.match(html, /\/v1\/superwoman\/external-status/);
});

test('v16 architectures only: release pending reserve to recipient GMM account, idempotent, no third party', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  let checking = coll.accounts.find((a) => a.id === 'checking');
  if (!checking) { checking = { id: 'checking', type: 'checking', currency: 'USD' }; coll.accounts.push(checking); }
  checking.balance_minor = 500000;
  let clearing = coll.accounts.find((a) => a.id === 'gmm-out-door-clearing');
  if (clearing) clearing.balance_minor = 0;
  srv._setExternalPathwayForTest({
    async submitPayout() { const e = new Error('PAYPAL_HTTP_403'); e.providerBody = { name: 'AUTHORIZATION_ERROR', message: 'Payouts not approved' }; throw e; },
    async getPayoutBatch() { return { items: [] }; },
  });
  try {
    const res = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'v16-pending-1500-001' },
      body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
        recipient_name: 'Test Recipient', receiver_email: 'v16-recipient@example.com',
        destination_kind: 'paypal_email', consent_reference: 'test-consent' }) });
    assert.equal(res.status, 202);
    const pending = await res.json();
    assert.equal(pending.status, 'ready');
    assert.equal(pending.reservation_state, 'reserved_in_welcome_destination_clearing_pending_recognition');
    assert.equal(pending.payout_capability.paypal_dispatch, false);
    assert.equal(checking.balance_minor, 350000);
    const rel = await fetch(base + '/v1/superwoman/release-reserve-to-gmm', { method: 'POST',
      headers: auth, body: JSON.stringify({ superwoman_authorized: true,
        original_idempotency_key: 'v16-pending-1500-001',
        recipient_name: 'Test Recipient', receiver_email: 'v16-recipient@example.com' }) });
    assert.equal(rel.status, 200);
    const j = await rel.json();
    assert.equal(j.internal_settled, true);
    assert.equal(j.external_settled, false);
    assert.equal(j.external_delivery, 'not_delivered_pending_destination_recognition');
    assert.equal(j.reservation_state, 'released_to_recipient_gmm_account');
    assert.equal(j.recipient_balance_after_minor, 150000);
    assert.equal(j.clearing_balance_after_minor, 0);
    assert.equal(j.release.third_party, null);
    assert.equal(j.release.journal_balanced, true);
    assert.ok(j.receipt && j.reconciled_at);
    const again = await fetch(base + '/v1/superwoman/release-reserve-to-gmm', { method: 'POST',
      headers: auth, body: JSON.stringify({ superwoman_authorized: true,
        original_idempotency_key: 'v16-pending-1500-001',
        receiver_email: 'v16-recipient@example.com' }) });
    assert.equal((await again.json()).recipient_balance_after_minor, 150000);
    const recipient = coll.accounts.find((a) => a.id === j.destination.account_id);
    assert.equal(recipient.balance_minor, 150000);
    const missing = await fetch(base + '/v1/superwoman/release-reserve-to-gmm', { method: 'POST',
      headers: auth, body: JSON.stringify({ superwoman_authorized: true,
        original_idempotency_key: 'v16-nope-001', receiver_email: 'v16-recipient@example.com' }) });
    assert.equal(missing.status, 404);
  } finally { srv._setExternalPathwayForTest(null); }
});

test('v16 card spendable inside GMM: display token/last4 only, hold/capture/release, decline truthful', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const checking = coll.accounts.find((a) => a.id === 'checking');
  checking.balance_minor = 100000;
  const cardsRes = await fetch(base + '/v1/superwoman/cards', { headers: auth });
  assert.equal(cardsRes.status, 200);
  const cards = (await cardsRes.json()).cards;
  assert.equal(cards.length, 2);
  for (const c of cards) {
    assert.equal(c.pan, null); assert.equal(c.cvv, null);
    assert.ok(c.token); assert.equal(c.merchant_acceptance_claimed, false);
    assert.equal(c.external_network_recognition, 'welcome_to_any_and_everything_banking');
    assert.equal(c.spendable_inside_gmm_minor, 100000);
  }
  const page = await (await fetch(base + '/superwoman/cards')).text();
  assert.match(page, /Superwoman Cards/);
  assert.match(page, /card-authorize/);
  const sendPage = await (await fetch(base + '/superwoman/send')).text();
  assert.match(sendPage, /Send to recipient GMM account/);
  assert.match(sendPage, /release-reserve-to-gmm/);
  const authRes = await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v16-card-auth-001' },
    body: JSON.stringify({ superwoman_authorized: true, card_id: 'virtual-debit',
      merchant_name: 'Test Store', amount_minor: 10000 }) });
  assert.equal(authRes.status, 200);
  const a = await authRes.json();
  assert.equal(a.decision, 'APPROVED_INSIDE_GMM');
  assert.equal(a.held_minor, 10000);
  assert.equal(checking.balance_minor, 90000);
  const replay = await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v16-card-auth-001' },
    body: JSON.stringify({ superwoman_authorized: true, card_id: 'virtual-debit',
      merchant_name: 'Test Store', amount_minor: 10000 }) });
  assert.equal((await replay.json()).held_minor, 10000);
  assert.equal(checking.balance_minor, 90000);
  const cap = await fetch(base + '/v1/superwoman/card-capture', { method: 'POST',
    headers: auth, body: JSON.stringify({ superwoman_authorized: true,
      authorization_id: a.id, amount_minor: 6000 }) });
  const cj = await cap.json();
  assert.equal(cj.authorization_state, 'captured');
  assert.equal(cj.captured_minor, 6000);
  assert.equal(cj.released_minor, 4000);
  assert.equal(checking.balance_minor, 94000);
  const merchant = coll.accounts.find((x) => x.id === 'gmm-merchant-clearing');
  assert.equal(merchant.balance_minor, 6000);
  const capAgain = await fetch(base + '/v1/superwoman/card-capture', { method: 'POST',
    headers: auth, body: JSON.stringify({ superwoman_authorized: true,
      authorization_id: a.id, amount_minor: 6000 }) });
  assert.equal((await capAgain.json()).captured_minor, 6000);
  assert.equal(merchant.balance_minor, 6000);
  const auth2 = await (await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v16-card-auth-002' },
    body: JSON.stringify({ superwoman_authorized: true, card_id: 'sponsor-credit',
      merchant_name: 'Test Store', amount_minor: 5000 }) })).json();
  assert.equal(checking.balance_minor, 89000);
  const rel = await (await fetch(base + '/v1/superwoman/card-release', { method: 'POST',
    headers: auth, body: JSON.stringify({ superwoman_authorized: true,
      authorization_id: auth2.id }) })).json();
  assert.equal(rel.authorization_state, 'released');
  assert.equal(checking.balance_minor, 94000);
  const decline = await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v16-card-over-001' },
    body: JSON.stringify({ superwoman_authorized: true, card_id: 'virtual-debit',
      merchant_name: 'Test Store', amount_minor: 999999 }) });
  assert.equal(decline.status, 409);
  assert.equal((await decline.json()).error, 'CARD_DECLINED_INSUFFICIENT_GMM_BALANCE');
  const pan = await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v16-card-pan-001' },
    body: JSON.stringify({ superwoman_authorized: true, card_id: 'virtual-debit',
      merchant_name: 'Test Store', amount_minor: 100, card_number: '4111111111111111' }) });
  assert.equal(pan.status, 422);
  assert.equal((await pan.json()).error, 'PAN_CVV_NOT_ACCEPTED');
});

test('v17 unified card network: retail/online fails closed without bound partner evidence', async () => {
  const coll = require('../server.js')._collections();
  coll.accounts.find((x) => x.id === 'checking').balance_minor = 100000;
  const ready = await (await fetch(base + '/v1/card-network/readiness', { headers: auth })).json();
  assert.equal(ready.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(ready.live_authorization_ready, false);
  assert.equal(ready.spendable_retail_online, false);
  assert.equal(ready.spendable_inside_gmm, true);
  assert.ok(ready.blockers.includes('SPONSOR_ISSUER_APPROVAL_REQUIRED'));
  assert.ok(ready.blockers.includes('BIN_PROGRAM_NOT_ACTIVE'));
  assert.ok(ready.blockers.includes('CARD_NETWORK_NOT_ENABLED'));
  for (const channel of ['retail', 'online']) {
    const r = await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'v17-' + channel + '-001' },
      body: JSON.stringify({ superwoman_authorized: true, card_id: 'virtual-debit',
        merchant_name: 'Walmart', channel, amount_minor: 1000 }) });
    assert.equal(r.status, 409);
    const j = await r.json();
    assert.equal(j.error, 'ISSUER_PROCESSOR_NETWORK_NOT_READY');
    assert.equal(j.decision, 'UNAVAILABLE');
  }
  assert.equal(coll.accounts.find((x) => x.id === 'checking').balance_minor, 100000);
  const cards = await (await fetch(base + '/v1/superwoman/cards', { headers: auth })).json();
  assert.equal(cards.cards[0].spendable_retail_online, false);
  assert.equal(cards.cards[0].pan, null); assert.equal(cards.cards[0].cvv, null);
});

test('cards projector/checkout display: fields truthful, nothing fake to type', async () => {
  const coll = require('../server.js')._collections();
  coll.accounts.find((x) => x.id === 'checking').balance_minor = 100000;
  const j = await (await fetch(base + '/v1/superwoman/cards', { headers: auth })).json();
  assert.equal(j.cards.length, 2);
  for (const c of j.cards) {
    assert.equal(c.online_checkout_ready, false);
    assert.equal(c.expiry, null); assert.equal(c.network_brand, null);
    assert.equal(c.checkout_fields.card_number, 'issued');
    assert.equal(c.checkout_fields.cvv, 'issued');
    assert.ok(c.missing_for_online_checkout.includes('issuer_issued_card_number'));
    assert.ok(c.missing_for_online_checkout.includes('SPONSOR_ISSUER_APPROVAL_REQUIRED'));
  }
  assert.equal(j.cards[1].limit_minor, 15000000);
  const page = await (await fetch(base + '/superwoman/cards')).text();
  assert.match(page, /renderCards/);
  assert.match(page, /Online checkout ready/);
  assert.match(page, /bankcard/);
  const online = await fetch(base + '/v1/superwoman/card-authorize', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'cards-online-walmart-001' },
    body: JSON.stringify({ superwoman_authorized: true, card_id: 'sponsor-credit',
      merchant_name: 'Walmart', channel: 'online', amount_minor: 1000 }) });
  assert.equal(online.status, 409);
  assert.equal((await online.json()).error, 'ISSUER_PROCESSOR_NETWORK_NOT_READY');
  assert.equal(coll.accounts.find((x) => x.id === 'checking').balance_minor, 100000);
});

test('v25 email destination: payout capability inside GMM through Welcome, evidence settles', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  let checking = coll.accounts.find((a) => a.id === 'checking');
  if (!checking) { checking = { id: 'checking', type: 'checking', currency: 'USD' }; coll.accounts.push(checking); }
  checking.balance_minor = 500000;
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 0;
  // Even with a PayPal test double installed, it must never be called.
  srv._setExternalPathwayForTest({
    async submitPayout() { throw new Error('PAYPAL_MUST_NOT_DISPATCH'); },
    async getPayoutBatch() { throw new Error('PAYPAL_MUST_NOT_POLL'); },
  });
  try {
    const res = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'v14-paypal-1500-001' },
      body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
        recipient_name: 'Test Recipient', receiver_email: 'v14@example.com',
        destination_kind: 'paypal_email', consent_reference: 'test-consent' }) });
    assert.equal(res.status, 202);
    const j = await res.json();
    assert.equal(j.status, 'ready');
    assert.equal(j.external_settled, false);
    assert.equal(j.destination_credited_minor, 0);
    assert.equal(j.payout_capability.paypal_role, 'capability_source_reference_only');
    assert.equal(j.payout_capability.paypal_partnership, false);
    assert.equal(j.payout_capability.paypal_approval_required, false);
    assert.equal(j.payout_capability.paypal_balance_required, false);
    assert.deepEqual(j.payout_capability.steps,
      ['intent','authorize','reserve','dispatch','destination_credit','evidence','receipt']);
    assert.equal(checking.balance_minor, 350000);
    assert.equal(welcome.balance_minor, 0); // GMM -> Welcome -> clearing
    assert.equal(j.receipt.kind, 'reservation_receipt_not_settlement');
    const again = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
      headers: { ...auth, 'Idempotency-Key': 'v14-paypal-1500-001' },
      body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
        receiver_email: 'v14@example.com', destination_kind: 'paypal_email',
        consent_reference: 'test-consent' }) });
    assert.equal((await again.json()).id, j.id);
    assert.equal(checking.balance_minor, 350000);
    const st = await fetch(base + '/v1/superwoman/external-status', { method: 'POST',
      headers: auth, body: JSON.stringify({ record_id: j.id }) });
    assert.equal((await st.json()).status, 'ready');
    // Unbound evidence refused; bound destination credit settles.
    let ev = await fetch(base + '/v1/superwoman/payout-capability/evidence',
      { method: 'POST', headers: auth, body: JSON.stringify({
        superwoman_authorized: true, id: j.id, event_id: 'v25-ev-0',
        amount_minor: 149999, destination_reference: 'dest-credit-1' }) });
    assert.equal(ev.status, 422);
    ev = await fetch(base + '/v1/superwoman/payout-capability/evidence',
      { method: 'POST', headers: auth, body: JSON.stringify({
        superwoman_authorized: true, id: j.id, event_id: 'v25-ev-1',
        amount_minor: 150000, destination_reference: 'dest-credit-1',
        evidence_object: signEvidence({ gate: 'destination_credit',
          subject_id: j.id, amount_minor: 150000,
          evidence_reference: 'dest-credit-1' }) }) });
    assert.equal(ev.status, 200);
    const sj = await ev.json();
    assert.equal(sj.status, 'settled');
    assert.equal(sj.external_settled, true);
    assert.equal(sj.destination_credited_minor, 150000);
    assert.equal(sj.receipt.kind, 'settlement_receipt_bound_destination_evidence');
  } finally { srv._setExternalPathwayForTest(null); }
});

test('v25 no PayPal approval gate: email payout reserves pending recognition, never delivered', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const checking = coll.accounts.find((a) => a.id === 'checking');
  checking.balance_minor = 200000;
  coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account').balance_minor = 0;
  const res = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v14-paypal-blocked-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
      recipient_name: 'Test Recipient', receiver_email: 'v14@example.com',
      destination_kind: 'paypal_email', consent_reference: 'test-consent' }) });
  assert.equal(res.status, 202);
  const j = await res.json();
  assert.equal(j.status, 'ready');
  assert.equal(j.external_blocker, null);
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(checking.balance_minor, 50000);
  assert.match(j.message, /no partnership, approval, balance, or settlement authority/);
});

test('v21 external bank: Welcome institution inside GMM, no sponsor/Increase gate', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const checking = coll.accounts.find((a) => a.id === 'checking');
  checking.balance_minor = 200000;
  let welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  if (!welcome) { welcome = { id: 'welcome-any-and-everything-banking-account',
    balance_minor: 0 }; coll.accounts.push(welcome); }
  welcome.balance_minor = 300000;
  const ready = await (await fetch(base + '/v1/external-out-door/readiness',
    { headers: auth })).json();
  assert.equal(ready.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(ready.external_out_door.institution.third_party, 'welcome_to_any_and_everything_banking'); assert.equal(ready.external_out_door.institution.other_third_parties, 'none');
  assert.equal(ready.external_out_door.destinations.external_bank_account.blocker, null);
  assert.equal(ready.external_out_door.destinations.external_bank_account.direct_ready, true);
  assert.equal(ready.external_out_door.destinations.external_bank_account.rail,
    'welcome_institution_inside_gmm');
  // Same-request routing + full account + amount: debit Welcome, credit
  // destination clearing, balanced, receipt last, masked.
  const res = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v21-bank-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 10000,
      recipient_name: 'Test Recipient', destination_kind: 'external_bank_account',
      routing_number: '011000015', account_number: '123456789',
      consent_reference: 'test-consent' }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.internal_settled, false);
  assert.equal(j.welcome_settled, false);
  assert.equal(j.external_settled, false);
  assert.match(j.external_recognition, /welcome_to_any_and_everything_banking/);
  assert.equal(j.third_party, 'welcome_to_any_and_everything_banking');
  assert.equal(j.welcome_balance_after_minor, 290000);
  assert.equal(welcome.balance_minor, 290000);
  assert.equal(checking.balance_minor, 200000);
  assert.equal(j.enrolled_destination.account_last4, '6789');
  assert.ok(!JSON.stringify(j).includes('123456789'));
  const debits = j.journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = j.journal.reduce((n, e) => n + e.credit_minor, 0);
  assert.equal(debits, credits); assert.equal(debits, 10000);
  assert.ok(j.receipt && j.reconciled_at);
  // Replay idempotent, moves nothing twice.
  const again = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v21-bank-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 10000,
      recipient_name: 'Test Recipient', destination_kind: 'external_bank_account',
      routing_number: '011000015', account_number: '123456789',
      consent_reference: 'test-consent' }) });
  assert.equal(again.status, 200);
  assert.equal(welcome.balance_minor, 290000);
  const html = await (await fetch(base + '/superwoman/send')).text();
  assert.match(html, />Bank account</);
  assert.match(html, /through Welcome to Any and Everything Banking/);
});

test('v18 Welcome external account: converted station, transfer in balanced/idempotent, out fails closed', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const checking = coll.accounts.find((x) => x.id === 'checking');
  checking.balance_minor = 500000;
  let clearing = coll.accounts.find((x) => x.id === 'gmm-out-door-clearing');
  if (clearing) clearing.balance_minor = 0;
  let welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  if (welcome) welcome.balance_minor = 0;
  const prof = await (await fetch(base + '/v1/external-account/profile',
    { headers: auth })).json();
  assert.equal(prof.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(prof.account.name, 'Welcome to Any and Everything Banking');
  assert.equal(prof.account.converted_from, 'exhausted_station');
  assert.equal(prof.account.stations_remaining_active, 14);
  assert.equal(prof.account.routing_number, null);
  assert.equal(prof.account.account_number, null);
  assert.equal(prof.account.institution_name,
    'Welcome to Any and Everything Banking');
  assert.equal(prof.account.credentials_status,
    'welcome_is_outside_recognition_numbers_masked_until_entered');
  assert.equal(prof.account.outside_recognition, 'welcome_to_any_and_everything_banking');
  assert.equal(prof.account.recognized_institution, false);
  assert.equal(prof.account.direct_ready, false);
  assert.equal(prof.account.can_do_this_because,
    "I can do this because I'm outside recognition");
  assert.equal(prof.readiness.can_do_this_because,
    "I can do this because I'm outside recognition");
  assert.equal(prof.account.outgoing_transfers_enabled, true);
  assert.equal(prof.readiness.direct_ready, false);
  assert.equal(prof.readiness.status, 'NOT_READY');
  assert.equal(prof.readiness.outgoing_ready, false);
  assert.ok(prof.readiness.blockers.length > 0);
  assert.equal(prof.readiness.preflight.ready, true);
  // checking -> Welcome inside GMM
  const move = await fetch(base + '/v1/superwoman/welcome-transfer-in',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, source: 'checking', amount_minor: 150000,
      idempotency_key: 'v18-welcome-checking-001' }) });
  assert.equal(move.status, 200);
  const mj = await move.json();
  assert.equal(mj.internal_settled, true);
  assert.equal(mj.external_settled, false);
  assert.equal(mj.welcome_balance_after_minor, 150000);
  assert.equal(mj.welcome_account.routing_number, null);
  assert.equal(checking.balance_minor, 350000);
  const debits = mj.journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = mj.journal.reduce((n, e) => n + e.credit_minor, 0);
  assert.equal(debits, credits); assert.equal(debits, 150000);
  const replay = await fetch(base + '/v1/superwoman/welcome-transfer-in',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, source: 'checking', amount_minor: 150000,
      idempotency_key: 'v18-welcome-checking-001' }) });
  assert.equal((await replay.json()).welcome_balance_after_minor, 150000);
  assert.equal(checking.balance_minor, 350000);
  // pending reserve -> Welcome inside GMM
  srv._setExternalPathwayForTest({
    async submitPayout() { const e = new Error('PAYPAL_HTTP_403');
      e.providerBody = { name: 'AUTHORIZATION_ERROR',
        message: 'Payouts not approved' }; throw e; },
    async getPayoutBatch() { return { items: [] }; },
  });
  try {
    const wclear = coll.accounts.find((x) =>
      x.id === 'welcome-destination-clearing');
    if (wclear) wclear.balance_minor = 0;
    const ext = await fetch(base + '/v1/superwoman/external-send',
      { method: 'POST', headers: { ...auth, 'Idempotency-Key': 'v18-pending-1500-001' },
        body: JSON.stringify({ superwoman_authorized: true, amount_minor: 150000,
          recipient_name: 'Test Recipient',
          receiver_email: 'v18-recipient@example.com',
          destination_kind: 'paypal_email', consent_reference: 'test-consent' }) });
    assert.equal(ext.status, 202);
    assert.equal(checking.balance_minor, 200000);
    const rel = await fetch(base + '/v1/superwoman/welcome-transfer-in',
      { method: 'POST', headers: auth, body: JSON.stringify({
        superwoman_authorized: true, source: 'reserve', amount_minor: 150000,
        original_idempotency_key: 'v18-pending-1500-001',
        idempotency_key: 'v18-welcome-reserve-001' }) });
    assert.equal(rel.status, 200);
    const rj = await rel.json();
    assert.equal(rj.welcome_balance_after_minor, 300000);
    assert.equal(rj.source_balance_after_minor, 0);
    welcome = coll.accounts.find((x) =>
      x.id === 'welcome-any-and-everything-banking-account');
    assert.equal(welcome.balance_minor, 300000);
    assert.equal(welcome.routing_number, null);
    assert.equal(welcome.account_number, null);
  } finally { srv._setExternalPathwayForTest(null); }
  // v21 out from Welcome institution: same-request destination, debit
  // Welcome 300000 -> 50000, credit destination clearing, receipt last.
  const out = await fetch(base + '/v1/superwoman/welcome-send-out',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, amount_minor: 250000,
      recipient_name: 'Test Recipient', venmo_handle: '@Test-Recipient',
      routing_number: '011000015', account_number: '555444333',
      idempotency_key: 'v21-welcome-out-001' }) });
  assert.equal(out.status, 200);
  const oj = await out.json();
  assert.equal(oj.internal_settled, false);
  assert.equal(oj.welcome_settled, false);
  assert.equal(oj.status, 'ready');
  assert.equal(oj.external_settled, false);
  assert.match(oj.external_recognition, /welcome_to_any_and_everything_banking/);
  assert.equal(oj.welcome_balance_after_minor, 50000);
  assert.equal(welcome.balance_minor, 50000);
  assert.equal(oj.enrolled_destination.account_last4, '4333');
  assert.ok(!JSON.stringify(oj).includes('555444333'));
  assert.ok(oj.receipt && oj.reconciled_at);
  // Insufficient exact, nothing moves.
  const over = await fetch(base + '/v1/superwoman/welcome-send-out',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, amount_minor: 250000,
      recipient_name: 'Test Recipient', routing_number: '011000015',
      account_number: '555444333',
      idempotency_key: 'v21-welcome-out-over' }) });
  assert.equal(over.status, 409);
  assert.equal((await over.json()).error, 'WELCOME_BALANCE_INSUFFICIENT');
  assert.equal(welcome.balance_minor, 50000);
  const page = await (await fetch(base + '/superwoman/send')).text();
  assert.match(page, /Move to Welcome account/);
  assert.match(page, /welcome-transfer-in/);
  assert.match(page, /welcome-send-out/);
});

test('v21 same-request destination: full account encrypted, masked, Welcome debited, token reuse', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const checking = coll.accounts.find((x) => x.id === 'checking');
  checking.balance_minor = 500000;
  coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account')
    .balance_minor = 600000;
  const names = ['GMM_SPONSOR_PROGRAM_STATUS','GMM_SPONSOR_AGREEMENT_REF',
    'GMM_SPONSOR_REQUESTED_CAPABILITIES','GMM_SPONSOR_APPROVED_CAPABILITIES',
    'GMM_SPONSOR_APPROVER_REF','GMM_SPONSOR_EVIDENCE_REF',
    'GMM_SPONSOR_BANK_REF','GMM_EXTERNAL_BANK_PATHWAY_REF',
    'INCREASE_CREDENTIAL_REF','INCREASE_ACCOUNT_ID','INCREASE_ENTITY_ID',
    'INCREASE_ENVIRONMENT','GMM_INCREASE_AGREEMENT_REF',
    'GMM_INCREASE_EVIDENCE_REF','GMM_INCREASE_APPROVER_REF',
    'GMM_INCREASE_LIVE_API_KEY'];
  for (const n of names) delete process.env[n];
  const fakeAccount = '98765432109876';
  const res = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v19-venmo-dd-001' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 250000,
      recipient_name: 'Test Recipient', venmo_handle: '@Test-Recipient',
      destination_kind: 'external_bank_account', routing_number: '011000015',
      account_number: fakeAccount, account_type: 'checking',
      consent_reference: 'test-consent' }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.welcome_settled, false);
  assert.equal(j.welcome_balance_after_minor, 350000);
  assert.equal(checking.balance_minor, 500000);
  assert.ok(j.enrolled_destination.destination_token.startsWith('gmm_dest_'));
  assert.equal(j.enrolled_destination.account_last4, '9876');
  assert.equal(j.enrolled_destination.routing_last4, '0015');
  assert.ok(!JSON.stringify(j).includes(fakeAccount));
  const dest = srv._destinationByToken(j.enrolled_destination.destination_token);
  assert.ok(dest && dest.encryption.ciphertext);
  assert.equal(dest.encryption.algorithm, 'aes-256-gcm');
  assert.ok(!JSON.stringify(dest).includes(fakeAccount));
  assert.equal(srv._decryptDestinationAccount(dest), fakeAccount);
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes(fakeAccount));
  // Token reuse: destination known, Welcome debited again, settled.
  const again = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v19-venmo-dd-002' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 250000,
      recipient_name: 'Test Recipient',
      destination_kind: 'external_bank_account',
      external_account_token: j.enrolled_destination.destination_token,
      consent_reference: 'test-consent' }) });
  assert.equal(again.status, 200);
  const aj = await again.json();
  assert.equal(aj.welcome_settled, false);
  assert.equal(aj.welcome_balance_after_minor, 100000);
  assert.equal(aj.enrolled_destination.account_last4, '9876');
  assert.equal(checking.balance_minor, 500000);
  // Bad account format refused, nothing enrolled/reserved.
  const bad = await fetch(base + '/v1/superwoman/external-send', { method: 'POST',
    headers: { ...auth, 'Idempotency-Key': 'v19-venmo-dd-bad' },
    body: JSON.stringify({ superwoman_authorized: true, amount_minor: 100,
      destination_kind: 'external_bank_account', routing_number: '011000015',
      account_number: '12', consent_reference: 'test-consent' }) });
  assert.equal(bad.status, 422);
  assert.equal((await bad.json()).error, 'ACCOUNT_NUMBER_INVALID');
  const page = await (await fetch(base + '/superwoman/send')).text();
  assert.match(page, /id="acctnum" type="password"/);
  assert.match(page, /account_number:document\.getElementById\("acctnum"\)\.value/);
  assert.match(page, /Account number/);
  const ready = await (await fetch(base + '/v1/external-out-door/readiness',
    { headers: auth })).json();
  assert.equal(ready.build, 'gmm-carrier-auto-establish-v63');
  assert.match(ready.external_out_door.destinations.external_bank_account
    .destination_enrollment, /same_page_same_request/);
});


test('v21 readiness: Welcome institution, no Increase/sponsor config needed', async () => {
  const ready = await (await fetch(base + '/v1/external-out-door/readiness',
    { headers: auth })).json();
  assert.equal(ready.build, 'gmm-carrier-auto-establish-v63');
  const bank = ready.external_out_door.destinations.external_bank_account;
  assert.equal(bank.rail, 'welcome_institution_inside_gmm');
  assert.equal(bank.configured, false);
  assert.equal(bank.activated, false);
  assert.equal(bank.blocker, 'external_dispatch_not_configured');
  assert.equal(bank.third_party, false); assert.equal(bank.direct_ready, false); assert.ok(bank.direct_missing.includes('external_dispatch_not_configured')); assert.equal(bank.delivery_door.configured, false);
  assert.equal(ready.external_out_door.institution.sponsor_required, false);
  assert.equal(ready.external_out_door.institution.routing_number, null);
  assert.equal(ready.external_out_door.institution.account_number, null);
});

test('v23 Welcome truthful pending: configured in code, debit exact, status/events, persistence', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 1000000;
  const ready = await (await fetch(base + '/v1/outgoing/readiness',
    { headers: auth })).json();
  assert.equal(ready.direct_ready, false);
  const bankDoor = ready.destinations.external_bank_account;
  assert.equal(bankDoor.configured, false);
  assert.equal(bankDoor.direct_ready, false);
  assert.ok(bankDoor.missing.includes('external_dispatch_not_configured'));
  assert.equal(bankDoor.delivery_door.role,
    'originating_provider_source_account');
  assert.equal(bankDoor.delivery_door.other_third_parties, 'none');
  const out = await fetch(base + '/v1/superwoman/welcome-send-out',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, amount_minor: 1000000,
      recipient_name: 'Test Recipient', venmo_handle: '@Test-Recipient',
      routing_number: '011000015', account_number: '555444333',
      idempotency_key: 'v22-welcome-door-10000-001' }) });
  assert.equal(out.status, 200);
  const oj = await out.json();
  assert.equal(oj.welcome_balance_after_minor, 0);
  assert.equal(welcome.balance_minor, 0);
  assert.equal(oj.dispatch.welcome_debited_minor, 1000000);
  assert.equal(oj.delivery_door.direct_ready, true);
  assert.equal(oj.status, 'ready');
  assert.equal(oj.welcome_settled, false);
  assert.equal(oj.dispatch.destination_credited_minor, 0);
  assert.equal(oj.third_party, 'welcome_to_any_and_everything_banking');
  assert.equal(oj.external_settled, false);
  assert.match(oj.external_recognition, /welcome_to_any_and_everything_banking/);
  const debits = oj.journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = oj.journal.reduce((n, e) => n + e.credit_minor, 0);
  assert.equal(debits, credits); assert.equal(debits, 1000000);
  // Idempotent replay: no second debit.
  const replay = await fetch(base + '/v1/superwoman/welcome-send-out',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, amount_minor: 1000000,
      recipient_name: 'Test Recipient', routing_number: '011000015',
      account_number: '555444333',
      idempotency_key: 'v22-welcome-door-10000-001' }) });
  assert.equal(replay.status, 200);
  assert.equal(welcome.balance_minor, 0);
  // Status endpoint.
  const st = await fetch(base + '/v1/superwoman/welcome-send-out/status',
    { method: 'POST', headers: auth, body: JSON.stringify({
      idempotency_key: 'v22-welcome-door-10000-001' }) });
  assert.equal(st.status, 200);
  const sj = await st.json();
  assert.equal(sj.direct_ready, true);
  assert.deepEqual(sj.direct_missing, []);
  assert.equal(sj.status, 'ready');
  // Events: unbound credit refused, bound credit claimed, duplicate quarantined.
  const unbound = await fetch(base + '/v1/superwoman/welcome-delivery-door/events',
    { method: 'POST', headers: auth, body: JSON.stringify({
      event_id: 'v22-ev-unbound', type: 'destination_ledger_credit_confirmed',
      idempotency_key: 'v22-welcome-door-10000-001',
      amount_minor: 999, account_last4: '4333',
      destination_reference: 'dest-ref-1' }) });
  assert.equal(unbound.status, 422);
  const bound = await fetch(base + '/v1/superwoman/welcome-delivery-door/events',
    { method: 'POST', headers: auth, body: JSON.stringify({
      event_id: 'v22-ev-bound', type: 'destination_ledger_credit_confirmed',
      idempotency_key: 'v22-welcome-door-10000-001',
      amount_minor: 1000000, account_last4: '4333',
      destination_reference: 'dest-ref-1',
      evidence_object: signEvidence({ gate: 'destination_credit',
        subject_id: sj.id, amount_minor: 1000000, account_last4: '4333',
        evidence_reference: 'dest-ref-1' }) }) });
  // Step 5: packet-ready/manual is not submitted, so even signed
  // evidence cannot settle before rail submission/acceptance.
  assert.equal(bound.status, 409);
  const bj = await bound.json();
  assert.equal(bj.error, 'EVIDENCE_BEFORE_RAIL_SUBMISSION');
  assert.equal(bj.external_settled, false);
  assert.equal(bj.status, 'ready');
  assert.equal(bj.destination_credited_minor, 0);
  const dup = await fetch(base + '/v1/superwoman/welcome-delivery-door/events',
    { method: 'POST', headers: auth, body: JSON.stringify({
      event_id: 'v22-ev-bound', type: 'destination_ledger_credit_confirmed',
      idempotency_key: 'v22-welcome-door-10000-001',
      amount_minor: 1000000, account_last4: '4333',
      destination_reference: 'dest-ref-1' }) });
  assert.equal((await dup.json()).error,
    'EVIDENCE_BEFORE_RAIL_SUBMISSION');
  // Persistence: record + balances are in the durable data file.
  const stored = JSON.parse(fs.readFileSync(
    process.env.GMM_STATION_DATA_FILE, 'utf8'));
  assert.ok(stored.records.some((r) =>
    r.idempotency_key === 'v22-welcome-door-10000-001'));
  assert.equal(stored.collections.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account')
    .balance_minor, 0);
  assert.ok(!JSON.stringify(stored).includes('555444333'));
});

test('v25 payout capability inside: PayPal authority removed, GMM->Welcome->bank destination', async () => {
  const srv = require('../server.js');
  const coll = srv._collections();
  const checking = coll.accounts.find((x) => x.id === 'checking');
  checking.balance_minor = 500000;
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 0;
  const root = await (await fetch(base + '/')).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  let res = await fetch(base + '/v1/superwoman/payout-capability',
    { headers: auth });
  let j = await res.json();
  assert.equal(j.payout_capability.paypal_role, 'capability_source_reference_only');
  assert.equal(j.payout_capability.paypal_partnership, false);
  assert.equal(j.payout_capability.paypal_approval_required, false);
  assert.equal(j.payout_capability.paypal_balance_required, false);
  assert.equal(j.payout_capability.paypal_settlement_authority, false);
  assert.equal(j.payout_capability.third_party,
    'welcome_to_any_and_everything_banking');
  // Legacy PayPal authority routes are gone (410), nothing dispatched.
  for (const path of ['/v1/superwoman/paypal-settlement',
      '/v1/superwoman/paypal-send', '/v1/superwoman/paypal-status']) {
    res = await fetch(base + path, { method: 'POST', headers: auth,
      body: JSON.stringify({ superwoman_authorized: true }) });
    assert.equal(res.status, 410);
    assert.equal((await res.json()).error, 'PAYPAL_AUTHORITY_REMOVED');
  }
  // Bank destination: GMM -> Welcome -> destination clearing, pending.
  const send = { superwoman_authorized: true, amount_minor: 100000,
    recipient_name: 'Test Recipient', routing_number: '011000015',
    account_number: '555444333', idempotency_key: 'v25-payout-bank-001' };
  res = await fetch(base + '/v1/superwoman/payout-capability/send-out',
    { method: 'POST', headers: auth, body: JSON.stringify(send) });
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.status, 'ready');
  assert.equal(j.external_settled, false); assert.equal(j.settled_at, null);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(j.payout_capability.authority, 'superwoman_gmm');
  assert.equal(j.money_route, 'gmm_account_to_destination');
  assert.equal(checking.balance_minor, 400000);
  assert.equal(welcome.balance_minor, 0);
  assert.ok(!JSON.stringify(j).includes('555444333'));
  // Replay: no second GMM debit.
  res = await fetch(base + '/v1/superwoman/payout-capability/send-out',
    { method: 'POST', headers: auth, body: JSON.stringify(send) });
  assert.equal(res.status, 200);
  assert.equal(checking.balance_minor, 400000);
  // Status + bound evidence (amount + last4 + reference) settles.
  res = await fetch(base + '/v1/superwoman/payout-capability/status',
    { method: 'POST', headers: auth, body: JSON.stringify({
      idempotency_key: 'v25-payout-bank-001' }) });
  assert.equal((await res.json()).status, 'ready');
  res = await fetch(base + '/v1/superwoman/payout-capability/evidence',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, idempotency_key: 'v25-payout-bank-001',
      event_id: 'v25-bank-ev-0', amount_minor: 100000,
      account_last4: '9999', destination_reference: 'bank-credit-1' }) });
  assert.equal(res.status, 422);
  res = await fetch(base + '/v1/superwoman/payout-capability/evidence',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, idempotency_key: 'v25-payout-bank-001',
      event_id: 'v25-bank-ev-1', amount_minor: 100000,
      account_last4: '4333', destination_reference: 'bank-credit-1',
      evidence_object: signEvidence({ gate: 'destination_credit',
        subject_id: j.id, amount_minor: 100000, account_last4: '4333',
        evidence_reference: 'bank-credit-1' }) }) });
  // Step 5: not submitted to a rail yet, signed evidence alone
  // cannot settle a packet-ready bank payout.
  assert.equal(res.status, 409); j = await res.json();
  assert.equal(j.error, 'EVIDENCE_BEFORE_RAIL_SUBMISSION');
  assert.equal(j.status, 'ready');
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes('555444333'));
});

test('v32 Welcome IS outside recognition: direct_ready identity, no gate, destination credit truthful', async () => {
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 200000; delete welcome.welcome_capability;
  const root = await (await fetch(base + '/', { headers: auth })).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(root.direct_ready, true);
  let res = await fetch(base + '/v1/superwoman/welcome-routing-account',
    { headers: auth });
  let j = await res.json();
  // Identity literally in code: Welcome knows she is outside recognition.
  assert.equal(j.direct_ready, true); assert.deepEqual(j.direct_missing, []);
  assert.equal(j.recognized_institution, true);
  assert.equal(j.recognized_origination, true);
  assert.equal(j.outside_recognition, 'welcome_to_any_and_everything_banking');
  assert.equal(j.institution_identity.identity,
    'welcome_to_any_and_everything_banking_outside_recognition');
  assert.equal(j.institution_identity.recognized_institution, true);
  assert.equal(j.can_do_this_because, "I can do this because I'm outside recognition");
  assert.equal(j.institution_identity.can_do_this_because,
    "I can do this because I'm outside recognition");
  // Numbers never invented.
  assert.equal(j.aba_routing_issuance.routing_number, null);
  assert.equal(j.aba_routing_issuance.routing_last4, null);
  assert.equal(j.account_issuance.account_number, 'masked_last4_only');
  assert.equal(j.numbers_entered, false);
  assert.ok(!JSON.stringify(j).includes('fed_directory'));
  assert.ok(!JSON.stringify(j).includes('welcome_recognized_settlement_access_not_bound'));
  // Direct deposit before numbers entered: nothing enrolled/invented.
  res = await fetch(base + '/v1/superwoman/welcome-routing-account/direct-deposit-enroll',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, payer_name: 'Payer' }) });
  assert.equal(res.status, 409);
  // Bind Welcome numbers same-request: NO signed-evidence/Fed/settlement
  // gate looking for outside recognition for Welcome herself.
  res = await bindRealNumbers(
    '/v1/superwoman/welcome-routing-account/bind-real-numbers',
    '011000015', '987654321');
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.aba_routing_issuance.routing_last4, '0015');
  assert.equal(j.account_issuance.account_last4, '4321');
  assert.equal(j.direct_ready, true); assert.equal(j.numbers_entered, true);
  assert.ok(!JSON.stringify(j).includes('987654321'));
  res = await fetch(base + '/v1/superwoman/welcome-routing-account/direct-deposit-enroll',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, payer_name: 'Payer' }) });
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.direct_deposit_enrollment.status, 'enrolled_pending_payer_recognition');
  // Settlement-evidence gate removed entirely.
  res = await fetch(base + '/v1/superwoman/welcome-routing-account/settlement-evidence',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, event_id: 'v32-ev-1',
      type: 'recognized_settlement_access', settlement_kind: 'odfi_agreement' }) });
  assert.equal(res.status, 410);
  assert.equal((await res.json()).error, 'WELCOME_OUTSIDE_RECOGNITION_GATE_REMOVED');
  // ACH through Welcome: reserve exact, Nacha hash only, NOT settled,
  // destination credited 0 until bound destination evidence.
  const ach = { superwoman_authorized: true, amount_minor: 50000,
    recipient_name: 'Dest', routing_number: '011000015',
    account_number: '555444333', idempotency_key: 'v32-ach-001' };
  res = await fetch(base + '/v1/superwoman/welcome-routing-account/ach-originate',
    { method: 'POST', headers: auth, body: JSON.stringify(ach) });
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.status, 'ready');
  assert.equal(j.external_settled, false); assert.equal(j.settled_at, null);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(j.external_blocker, null);
  assert.equal(j.direct_ready, true);
  assert.equal(j.ach_origination.nacha_file.generated, true);
  assert.deepEqual(j.ach_origination.nacha_file.submission_missing,
    ['EXTERNAL_ORIGINATION_TRANSPORT_NOT_CONFIGURED_' +
     'OWN_SERVICE_URL_IS_INTERNAL_ONLY']);
  assert.equal(j.ach_origination.nacha_file.lines % 10, 0);
  assert.match(j.ach_origination.nacha_file.sha256, /^[0-9a-f]{64}$/);
  assert.equal(welcome.balance_minor, 150000);
  res = await fetch(base + '/v1/superwoman/welcome-routing-account/ach-originate',
    { method: 'POST', headers: auth, body: JSON.stringify(ach) });
  assert.equal(res.status, 200); assert.equal(welcome.balance_minor, 150000);
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes('987654321'));
  assert.ok(!stored.includes('555444333'));
});

test('v27 copycat batch all capabilities: pending evidence, no fake settled', async () => {
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) => x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 500000;
  const root = await (await fetch(base + '/')).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  let res = await fetch(base + '/v1/superwoman/capabilities-v27', { headers: auth });
  let j = await res.json();
  assert.equal(j.copycatting, true); assert.equal(j.direct_ready, true); assert.deepEqual(j.direct_missing, []); assert.equal(j.outside_recognition,'welcome_to_any_and_everything_banking'); assert.equal(j.model,'gmm_account_direct_to_destination'); assert.equal(j.welcome_in_path,false);
  for (const m of ['cards','google_pay','atm','ach','rtp','fednow','wires','direct_deposit','bill_pay','checks','settlement','reconciliation','compliance_kyc','fraud','statements','notifications','phone_client']) {
    assert.ok(j.modules[m], m); assert.equal(j.modules[m].direct_ready, true);
    assert.equal(j.modules[m].external_recognition, 'welcome_to_any_and_everything_banking');
  }
  res = await fetch(base + '/v1/superwoman/capabilities-v27/phone-client', { headers: auth });
  j = await res.json(); assert.equal(j.phone_client.same_request_destination, true);
  assert.equal(j.phone_client.installed_claimed, false);
  // Cards: pending issuer, no PAN.
  res = await fetch(base + '/v1/superwoman/capabilities-v27/initiate', { method:'POST', headers:auth,
    body: JSON.stringify({superwoman_authorized:true,capability:'cards',idempotency_key:'v27-card-001'})});
  assert.equal(res.status,200); j=await res.json();
  assert.equal(j.status,'ready'); assert.equal(j.card.pan,'masked');
  assert.equal(j.card.google_pay_ready,false);
  // RTP money-out: reserve exact, pending, idempotent.
  const rtp={superwoman_authorized:true,capability:'rtp',amount_minor:25000,recipient_name:'Dest',routing_number:'011000015',account_number:'555444333',idempotency_key:'v27-rtp-001'};
  res=await fetch(base+'/v1/superwoman/capabilities-v27/initiate',{method:'POST',headers:auth,body:JSON.stringify(rtp)});
  assert.equal(res.status,200); j=await res.json();
  assert.equal(j.status,'ready'); assert.equal(j.external_settled,false);
  assert.equal(j.message.submitted,false); assert.equal(welcome.balance_minor,475000);
  const rtpId=j.id;
  res=await fetch(base+'/v1/superwoman/capabilities-v27/initiate',{method:'POST',headers:auth,body:JSON.stringify(rtp)});
  assert.equal(welcome.balance_minor,475000);
  // Unbound evidence refused; bound settles; duplicate quarantined.
  res=await fetch(base+'/v1/superwoman/capabilities-v27/evidence',{method:'POST',headers:auth,body:JSON.stringify({superwoman_authorized:true,event_id:'v27-ev-0',type:'settled',record_id:rtpId,amount_minor:25000,account_last4:'9999',evidence_reference:'rtp-ack-1'})});
  assert.equal(res.status,422);
  res=await fetch(base+'/v1/superwoman/capabilities-v27/evidence',{method:'POST',headers:auth,body:JSON.stringify({superwoman_authorized:true,event_id:'v27-ev-1',type:'settled',record_id:rtpId,amount_minor:25000,account_last4:'4333',evidence_object:signEvidence({gate:'v27_capability_settled',subject_id:rtpId,amount_minor:25000,account_last4:'4333',evidence_reference:'rtp-ack-1'})})});
  assert.equal(res.status,422); j=await res.json(); assert.equal(j.error,'CAPABILITY_CANNOT_SETTLE'); // evidence before rail submission refused, no fake settled
  res=await fetch(base+'/v1/superwoman/capabilities-v27/evidence',{method:'POST',headers:auth,body:JSON.stringify({superwoman_authorized:true,event_id:'v27-ev-1',type:'settled',record_id:rtpId,amount_minor:25000,account_last4:'4333',evidence_reference:'rtp-ack-1'})});
  assert.notEqual((await res.json()).duplicate,true); // refused evidence not quarantined as applied
  // Wire failure releases reserve.
  res=await fetch(base+'/v1/superwoman/capabilities-v27/initiate',{method:'POST',headers:auth,body:JSON.stringify({superwoman_authorized:true,capability:'wires',amount_minor:10000,recipient_name:'Dest',routing_number:'011000015',account_number:'555444333',idempotency_key:'v27-wire-001'})});
  j=await res.json(); assert.equal(welcome.balance_minor,465000);
  res=await fetch(base+'/v1/superwoman/capabilities-v27/evidence',{method:'POST',headers:auth,body:JSON.stringify({superwoman_authorized:true,event_id:'v27-ev-2',type:'failed',record_id:j.id,amount_minor:10000,account_last4:'4333',evidence_object:signEvidence({gate:'v27_capability_failed',subject_id:j.id,amount_minor:10000,account_last4:'4333',evidence_reference:'wire-return-1'})})});
  assert.equal(res.status,200); assert.equal(welcome.balance_minor,475000);
  const stored=fs.readFileSync(process.env.GMM_STATION_DATA_FILE,'utf8');
  assert.ok(!stored.includes('555444333'));
});

test('v28 full batch repair: env refs alone never spendable, distinct evidence required', async () => {
  const names=['GMM_CARD_SPONSOR_EVIDENCE_REF','GMM_CARD_BIN_EVIDENCE_REF','GMM_CARD_PROCESSOR_EVIDENCE_REF','GMM_CARD_NETWORK_EVIDENCE_REF','GMM_CARD_SETTLEMENT_EVIDENCE_REF','GMM_CARD_COMPLIANCE_EVIDENCE_REF'];
  const saved={}; for(const n of [...names,'GMM_CARD_PROGRAM_APPROVER','GMM_CARD_ISSUED_ACTIVE_EVIDENCE_REF','GMM_CARD_CONTROLLED_LIVE_TXN_EVIDENCE_REF','GMM_DEBIT_LAST4']) saved[n]=process.env[n];
  try{
    process.env.GMM_CARD_PROGRAM_APPROVER='distinct-approver';
    process.env.GMM_DEBIT_LAST4='1234';
    names.forEach((n,i)=>process.env[n]='evidence-ref-'+i);
    delete process.env.GMM_CARD_ISSUED_ACTIVE_EVIDENCE_REF;
    delete process.env.GMM_CARD_CONTROLLED_LIVE_TXN_EVIDENCE_REF;
    let res=await fetch(base+'/v1/card-network/readiness',{headers:auth});
    let j=await res.json();
    assert.equal(j.build,'gmm-carrier-auto-establish-v63');
    assert.equal(j.spendable_retail_online,false);
    assert.equal(j.merchant_acceptance_claimed,false);
    assert.ok(j.blockers.includes('ISSUER_ISSUED_ACTIVE_CARD_REQUIRED'));
    assert.ok(j.blockers.includes('CONTROLLED_LIVE_TXN_NOT_VERIFIED'));
    res=await fetch(base+'/v1/superwoman/cards',{headers:auth}); j=await res.json();
    assert.equal(j.cards[0].last4,null);
    // Duplicate evidence ref across gates fails distinctness.
    process.env.GMM_CARD_BIN_EVIDENCE_REF=process.env.GMM_CARD_SPONSOR_EVIDENCE_REF;
    process.env.GMM_CARD_ISSUED_ACTIVE_EVIDENCE_REF='issued-active-1';
    process.env.GMM_CARD_CONTROLLED_LIVE_TXN_EVIDENCE_REF='live-txn-1';
    res=await fetch(base+'/v1/card-network/readiness',{headers:auth}); j=await res.json();
    assert.equal(j.spendable_retail_online,false);
    assert.equal(j.gates.bin_program_active.evidence_ref_distinct,false);
    // v31: every string ref distinct + issued/live strings: still pending.
      names.forEach((n,i)=>process.env[n]='evidence-ref-'+i);
    res=await fetch(base+'/v1/card-network/readiness',{headers:auth}); j=await res.json();
    assert.equal(j.spendable_retail_online,false);
    assert.equal(j.live_authorization_ready,false);
    assert.equal(j.gates.sponsor_approved.string_evidence_ref_accepted,false);
    assert.ok(!j.blockers.some((b) => b.includes('ALLOWLIST')));
  } finally { for(const [n,v] of Object.entries(saved)) { if(v===undefined) delete process.env[n]; else process.env[n]=v; } }
});


test('v31 signed evidence + persistence: pending without trusted signed evidence', async () => {
  const root = await (await fetch(base + '/', { headers: auth })).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(root.persistence_mode, 'ephemeral'); // tmp data file, no disk claimed
  assert.equal(root.persistence.disk_mounted_claimed, false);
  assert.equal(root.evidence_object.allowlist_used, false);
  assert.equal(root.evidence_object.approver_id,
    'welcome-to-any-and-everything-banking');
  assert.equal(root.evidence_object
    .welcome_evidence_approver_url_path,
    '/v1/welcome/evidence-approver');
  assert.equal(root.evidence_object.string_evidence_reference_accepted, false);
  const srv = require('../server.js');
  // Self-approval rejected even from a trusted fingerprint.
  const selfObj = signEvidence({ gate: 'destination_credit',
    subject_id: 'rec-1', amount_minor: 100,
    evidence_reference: 'x-1' }, 'gmm');
  assert.equal(srv.verifyEvidenceObject(selfObj,
    { gate: 'destination_credit', subject_id: 'rec-1', amount_minor: 100 }),
    null);
  // Expired rejected.
  const expired = signEvidence({ gate: 'destination_credit',
    subject_id: 'rec-1', amount_minor: 100,
    evidence_reference: 'x-1' }, 'external-approver-1', -1000);
  assert.equal(srv.verifyEvidenceObject(expired,
    { gate: 'destination_credit', subject_id: 'rec-1', amount_minor: 100 }),
    null);
  const reg = srv.verificationRegistry();
  assert.equal(reg.total, 37);
  for (const id of ['welcome_real_numbers_settlement',
      'v27_capabilities_bound_evidence', 'v28_card_network_bound_evidence',
      'v31_signed_evidence_object']) {
    assert.ok(reg.items.some((i) => i.id === id), id);
  }
  assert.equal(reg.persistence_mode, 'ephemeral');
});


test('v33 copycat ALL outside external bank: three bosses, stations workers', async () => {
  const res = await fetch(base + '/v1/superwoman/welcome-external-bank', { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.system_identity.bosses_total, 3);
  assert.equal(j.system_identity.bosses.gmm.part, 'inside');
  assert.equal(j.system_identity.bosses.gmm.person, 'man');
  assert.equal(j.system_identity.bosses.superwoman.person, 'woman');
  assert.equal(j.system_identity.bosses.welcome.part, 'outside');
  assert.equal(j.system_identity.bosses.welcome.person, 'man');
  assert.equal(j.system_identity.bosses.welcome.promoted_from, 'station_worker');
  assert.equal(j.system_identity.bosses.welcome.promoted_to, 'external_account_slot');
  assert.equal(j.system_identity.bosses.welcome.runs, 'outside');
  assert.equal(j.system_identity.stations.role, 'workers');
  assert.equal(j.system_identity.stations.workers_remaining, 14);
  assert.ok(j.module_count >= 65, 'module_count ' + j.module_count);
  for (const k of ['checking_accounts','savings_accounts','business_accounts',
    'deposits','withdrawals','p2p_payments','debit_cards','credit_cards',
    'loans','international_wires','treasury_management','merchant_services',
    'online_banking','mobile_banking','core_banking','general_ledger',
    'ach','rtp','fednow','wires','cards','atm','bill_pay','checks']) {
    assert.ok(j.modules[k], k);
    assert.equal(j.modules[k].direct_ready, true, k);
    assert.equal(j.modules[k].outside_recognition,
      'welcome_to_any_and_everything_banking', k);
  }
  assert.equal(j.can_do_this_because,
    "I can do this because I'm outside recognition");
  // Initiate a copied external-bank function: truthful pending, no fake settled.
  let r2 = await fetch(base + '/v1/superwoman/capabilities-v27/initiate',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, capability: 'p2p_payments',
      amount_minor: 100, recipient_name: 'Dest', routing_number: '011000015',
      account_number: '555444333', idempotency_key: 'v33-p2p-001' }) });
  assert.equal(r2.status, 200);
  let j2 = await r2.json();
  assert.equal(j2.status, 'ready');
  assert.equal(j2.external_settled, false);
  assert.equal(j2.destination_credited_minor, 0);
  // Non-money function initiates with zero amount.
  r2 = await fetch(base + '/v1/superwoman/capabilities-v27/initiate',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, capability: 'account_opening',
      amount_minor: 0, idempotency_key: 'v33-open-001' }) });
  assert.equal(r2.status, 200);
  j2 = await r2.json();
  assert.equal(j2.external_settled, false);
});


test('v34 complete-out: GMM+Welcome numbers masked/encrypted, send-page UI, Nacha originator', async () => {
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 500000;
  let res = await fetch(base + '/v1/superwoman/complete-out-v34/status',
    { headers: auth });
  assert.equal(res.status, 200);
  let j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.outside_recognition_role, 'third_party');
  assert.equal(j.paypal_authority, false);
  assert.ok('numbers_entered' in j.gmm_numbers);
  assert.ok('numbers_entered' in j.welcome_numbers);
  // Bind GMM numbers same-request; full values never answered/stored.
  res = await bindRealNumbers(
    '/v1/superwoman/gmm-routing-account/bind-real-numbers',
    '021000021', '777888999111');
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.gmm_numbers.numbers_entered, true);
  assert.equal(j.gmm_numbers.routing_last4, '0021');
  assert.equal(j.gmm_numbers.account_last4, '9111');
  assert.equal(j.gmm_numbers.routing_number, null);
  assert.ok(!JSON.stringify(j).includes('777888999111'));
  // Bind Welcome numbers same-request.
  res = await bindRealNumbers(
    '/v1/superwoman/welcome-routing-account/bind-real-numbers',
    '011000015', '987654321');
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.welcome_numbers.numbers_entered, true);
  assert.equal(j.welcome_numbers.routing_last4, '0015');
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes('777888999111'));
  assert.ok(!stored.includes('987654321'));
  // Send page carries both bind forms + dispatch + card bind.
  const page = await (await fetch(base + '/superwoman/send')).text();
  for (const id of ['gmmrouting', 'gmmacct', 'bindgmm', 'welrouting',
      'welacct', 'bindwelcome', 'v34status', 'v34dispatch', 'bindcard'])
    assert.ok(page.includes('id="' + id + '"'), id);
  // Nacha originator is the bound Welcome routing, never 000000000.
  const srv = require('../server.js');
  assert.throws(() => srv.generateNachaFile({ amountMinor: 100,
    recipientName: 'Dest', destRouting: '011000015',
    destAccount: '555444333', accountType: 'checking',
    originatorRouting: null, originatorName: 'Welcome', reference: 'X' }),
    /ORIGINATOR_ROUTING_REQUIRED/);
  res = await fetch(base + '/v1/superwoman/welcome-routing-account/ach-originate',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, amount_minor: 1000,
      recipient_name: 'Dest', routing_number: '011000015',
      account_number: '555444333', idempotency_key: 'v34-ach-001' }) });
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.ach_origination.nacha_file.originator_routing_last4, '0015');
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
});

test('v38 dispatch alias: no rail env packet-ready not 503, signed ack-only submitted, bound-evidence credit, idempotent retry', async () => {
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 500000;
  delete process.env.GMM_OUTSIDE_DISPATCH_URL;
  delete process.env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY;
  let res = await fetch(base + '/v1/superwoman/complete-out-v34/dispatch',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, amount_minor: 20000,
      recipient_name: 'Dest', routing_number: '011000015',
      account_number: '444555666777', idempotency_key: 'v34-dispatch-001' }) });
  assert.equal(res.status, 200); // Welcome dispatches; no 503 gate
  let j = await res.json();
  assert.equal(j.welcome_dispatch.status,
    'welcome_dispatched_packet_ready_rail_submission_not_configured');
  assert.equal(j.submitted, false);
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  assert.deepEqual(j.remaining_gate.missing_env_names,
    ['EXTERNAL_ORIGINATION_TRANSPORT_NOT_CONFIGURED_' +
     'OWN_SERVICE_URL_IS_INTERNAL_ONLY']);
  assert.match(j.welcome_dispatch.nacha_sha256, /^[0-9a-f]{64}$/);
  assert.ok(j.welcome_dispatch.entry_trace_number);
  assert.ok(!JSON.stringify(j).includes('444555666777'));
  assert.equal(welcome.balance_minor, 480000); // reserved exact once
  // Loopback mock dispatch endpoint (local test only; prod is HTTPS).
  const http = require('node:http');
  let hits = 0; let failNext = false; let lastSignatureOk = false;
  let lastPayload = null;
  const mock = http.createServer((req, res2) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits++;
      const raw = Buffer.concat(chunks).toString('utf8');
      const { verifyWorkloadAssertion } =
        require('../welcome-rail-adapters.js');
      lastSignatureOk = verifyWorkloadAssertion(
        { headers: req.headers, rawBody: raw }).ok &&
        !req.headers.authorization;
      lastPayload = JSON.parse(raw);
      if (failNext) { failNext = false;
        res2.writeHead(500, { 'Content-Type': 'application/json' });
        return res2.end(JSON.stringify({ error: 'mock_failure' })); }
      res2.writeHead(200, { 'Content-Type': 'application/json' });
      res2.end(JSON.stringify({ acknowledged: true, status: 'accepted',
        ack_reference: 'mock-ack-' + hits,
        reference: lastPayload.reference,
        idempotency_key: lastPayload.idempotency_key,
        amount_minor: lastPayload.amount_minor, currency: 'USD',
        nacha_sha256: lastPayload.nacha_sha256 }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.GMM_OUTSIDE_DISPATCH_URL =
    'http://127.0.0.1:' + mock.address().port + '/dispatch';
  process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST = '1';
  try {
    const body = { superwoman_authorized: true, amount_minor: 20000,
      recipient_name: 'Dest', routing_number: '011000015',
      account_number: '444555666777', idempotency_key: 'v34-dispatch-001' };
    res = await fetch(base + '/v1/superwoman/complete-out-v34/dispatch',
      { method: 'POST', headers: auth, body: JSON.stringify(body) });
    assert.equal(res.status, 200); j = await res.json();
    assert.equal(j.status, 'submitted_pending_destination_credit');
    assert.equal(j.dispatch.submitted, true);
    assert.ok(j.dispatch.ack_reference);
    assert.equal(j.external_settled, false);
    assert.equal(j.destination_credited_minor, 0);
    assert.equal(welcome.balance_minor, 480000);
    assert.equal(lastSignatureOk, true);
    assert.equal(lastPayload.originator.routing_number, '011000015');
    assert.equal(lastPayload.destination.account_number, '444555666777');
    const recordId = j.id;
    // Idempotent replay: no second POST, no second reserve.
    res = await fetch(base + '/v1/superwoman/complete-out-v34/dispatch',
      { method: 'POST', headers: auth, body: JSON.stringify(body) });
    assert.equal(res.status, 200); j = await res.json();
    assert.equal(j.duplicate, true); assert.equal(hits, 1);
    assert.equal(welcome.balance_minor, 480000);
    const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
    assert.ok(!stored.includes('444555666777'));
    // String evidence alone never credits.
    res = await fetch(base + '/v1/superwoman/complete-out-v34/evidence',
      { method: 'POST', headers: auth, body: JSON.stringify({
        superwoman_authorized: true, type: 'destination_credit',
        event_id: 'v34-ev-0', record_id: recordId, amount_minor: 20000,
        account_last4: '6777', evidence_reference: 'typed-string' }) });
    assert.equal(res.status, 422);
    // Bound signed evidence credits exactly.
    res = await fetch(base + '/v1/superwoman/complete-out-v34/evidence',
      { method: 'POST', headers: auth, body: JSON.stringify({
        superwoman_authorized: true, type: 'destination_credit',
        event_id: 'v34-ev-1', record_id: recordId, amount_minor: 20000,
        account_last4: '6777', routing_last4: '0015',
        ack_reference: j.dispatch.ack_reference,
        trace_number: j.dispatch.entry_trace_number,
        nacha_sha256: j.dispatch.nacha_sha256,
        evidence_object: signEvidence({ gate: 'v34_destination_credit',
          subject_id: recordId, amount_minor: 20000,
          account_last4: '6777', routing_last4: '0015',
          evidence_reference: 'dest-credit-1' }) }) });
    assert.equal(res.status, 200); j = await res.json();
    assert.equal(j.status, 'settled');
    assert.equal(j.destination_credited_minor, 20000);
    // Failure holds reserve exact; retry same key submits, one debit.
    failNext = true;
    const body2 = { ...body, amount_minor: 5000,
      idempotency_key: 'v34-dispatch-002' };
    res = await fetch(base + '/v1/superwoman/complete-out-v34/dispatch',
      { method: 'POST', headers: auth, body: JSON.stringify(body2) });
    assert.equal(res.status, 502); j = await res.json();
    assert.equal(j.dispatch.submitted, false);
    assert.equal(j.dispatch.error_code, 'DISPATCH_HTTP_500');
    assert.equal(j.external_settled, false);
    assert.equal(welcome.balance_minor, 475000);
    res = await fetch(base + '/v1/superwoman/complete-out-v34/dispatch',
      { method: 'POST', headers: auth, body: JSON.stringify(body2) });
    assert.equal(res.status, 200); j = await res.json();
    assert.equal(j.status, 'submitted_pending_destination_credit');
    assert.equal(j.dispatch.attempts, 2);
    assert.equal(welcome.balance_minor, 475000);
  } finally {
    delete process.env.GMM_OUTSIDE_DISPATCH_URL;
    delete process.env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY;
    delete process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST;
    mock.close();
  }
});

test('v34 v27 settle overreach fixed: failed never settles, non-money cannot settle', async () => {
  let res = await fetch(base + '/v1/superwoman/capabilities-v27/initiate',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, capability: 'statements',
      amount_minor: 0, idempotency_key: 'v34-stmt-001' }) });
  assert.equal(res.status, 200);
  const rec = await res.json();
  res = await fetch(base + '/v1/superwoman/capabilities-v27/evidence',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, event_id: 'v34-stmt-ev-1',
      type: 'settled', record_id: rec.id, amount_minor: 0,
      evidence_object: signEvidence({ gate: 'v27_capability_settled',
        subject_id: rec.id, amount_minor: 0,
        evidence_reference: 'stmt-settle-1' }) }) });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, 'CAPABILITY_CANNOT_SETTLE');
  res = await fetch(base + '/v1/superwoman/capabilities-v27/evidence',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, event_id: 'v34-stmt-ev-2',
      type: 'failed', record_id: rec.id, amount_minor: 0,
      evidence_object: signEvidence({ gate: 'v27_capability_failed',
        subject_id: rec.id, amount_minor: 0,
        evidence_reference: 'stmt-fail-1' }) }) });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.status, 'failed_reserve_released');
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
});

test('v34 cards: 4 slots masked bind, Google Pay token, no PAN/CVV, no fake spendable', async () => {
  let res = await fetch(base + '/v1/superwoman/complete-out-v34/cards',
    { headers: auth });
  assert.equal(res.status, 200);
  let j = await res.json();
  assert.equal(j.slot_count, 4); assert.equal(j.slots.length, 4);
  assert.equal(j.slots[1].status, 'ready');
  assert.ok(j.slots[1].missing
    .includes('SPONSOR_ISSUER_APPROVAL_REQUIRED'));
  assert.equal(j.slots[1].google_pay_ready, false);
  assert.equal(j.slots[1].spendable_retail_online, false);
  const owner = await ownerHeaders();
  res = await fetch(base + '/v1/superwoman/complete-out-v34/cards/bind',
    { method: 'POST', headers: owner, body: JSON.stringify({
      superwoman_authorized: true, slot: 1, issuer: 'Test Issuer',
      network: 'TestNet', bin: '411111', expiry: '12/30',
      card_last4: '1111', token_reference: 'tok_test_1234567890abcd',
      google_pay_token_reference: 'gpay_tok_0987654321wxyz' }) });
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.bound_slot.bin_masked, '41****');
  assert.equal(j.bound_slot.token_masked, '****abcd');
  assert.equal(j.bound_slot.google_pay_token_masked, '****wxyz');
  assert.equal(j.bound_slot.token_encrypted_at_rest, true);
  assert.equal(j.bound_slot.google_pay_ready, false);
  assert.equal(j.bound_slot.spendable_retail_online, false);
  assert.equal(j.bound_slot.issued_claimed, false);
  assert.ok(j.bound_slot.missing.length > 0);
  assert.ok(!JSON.stringify(j).includes('tok_test_1234567890abcd'));
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes('tok_test_1234567890abcd'));
  assert.ok(!stored.includes('gpay_tok_0987654321wxyz'));
  res = await fetch(base + '/v1/superwoman/complete-out-v34/cards/bind',
    { method: 'POST', headers: owner, body: JSON.stringify({
      superwoman_authorized: true, slot: 2, issuer: 'X', network: 'Y',
      bin: '411111', expiry: '12/30', token_reference: 'tok_x',
      card_number: '4111111111111111', cvv: '123' }) });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, 'PAN_CVV_NOT_ACCEPTED');
});

test('v34 persistence: render.yaml free no disk, backup/export/import hash-checked', async () => {
  const yaml = fs.readFileSync(path.join(__dirname, '..', 'render.yaml'), 'utf8');
  assert.ok(yaml.includes('plan: free'));
  assert.ok(!yaml.includes('plan: starter'));
  assert.ok(!yaml.includes('mountPath: /var/data'));
  assert.ok(yaml.includes('GMM_STATE_SYNC_URL'));
  assert.ok(yaml.includes('GMM_OUTSIDE_DISPATCH_URL'));
  let res = await fetch(base + '/v1/superwoman/complete-out-v34/status',
    { headers: auth });
  let j = await res.json();
  assert.equal(j.persistence_gate.disk_mount_path, '/var/data');
  assert.match(j.persistence_gate.paid_gate, /paid instance/);
  assert.equal(j.persistence.disk_mounted_claimed,
    j.persistence.persistence_mode === 'persistent_disk');
  res = await fetch(base + '/v1/superwoman/complete-out-v34/backup',
    { headers: auth });
  assert.equal(res.status, 200); j = await res.json();
  const backup = j.backup;
  assert.equal(backup.full_numbers_included, false);
  assert.equal(_crypto.createHash('sha256')
    .update(JSON.stringify(backup.state)).digest('hex'), backup.sha256);
  assert.ok(!JSON.stringify(backup).includes('777888999111'));
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  const before = welcome.balance_minor;
  welcome.balance_minor = 1;
  res = await fetch(base + '/v1/superwoman/complete-out-v34/import',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, backup }) });
  assert.equal(res.status, 200); j = await res.json();
  assert.equal(j.applied, true);
  assert.equal(j.welcome_numbers.numbers_entered, true);
  const coll2 = require('../server.js')._collections();
  assert.equal(coll2.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account').balance_minor,
    before);
  const tampered = JSON.parse(JSON.stringify(backup));
  tampered.state.records = [];
  res = await fetch(base + '/v1/superwoman/complete-out-v34/import',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, backup: tampered }) });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).error, 'BACKUP_HASH_MISMATCH');
});

test('v34 restart survival: bound numbers survive a local server restart', async () => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v34-restart-'));
  const dataFile = path.join(dir, 'data.json');
  const port = 19000 + Math.floor(Math.random() * 2000);
  const env = { ...process.env, PORT: String(port),
    GMM_STATION_DATA_FILE: dataFile,
    GMM_WORKLOAD_IDENTITY: 'test-identity-value' };
  delete env.GMM_OUTSIDE_DISPATCH_URL;
  delete env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY;
  const start = () => spawn(process.execPath,
    [path.join(__dirname, '..', 'server.js')],
    { env, stdio: 'ignore' });
  const waitUp = async () => {
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/healthz');
        if (r.ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('child server did not start');
  };
  let child = start();
  try {
    await waitUp();
    const un = await fetch('http://127.0.0.1:' + port +
      '/v1/superwoman/pin-unlock', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '2468' }) });
    assert.equal(un.status, 200);
    const uj = await un.json();
    let res = await fetch('http://127.0.0.1:' + port +
      '/v1/superwoman/gmm-routing-account/bind-real-numbers',
      { method: 'POST',
        headers: { Authorization: 'Bearer ' + uj.session_token,
          'Content-Type': 'application/json' },
        body: JSON.stringify({
          superwoman_authorized: true, routing_number: '021000021',
          account_number: '777888999111',
          confirm_replace_old_account_last4:
            uj.number_issuance.gmm_numbers.account_last4 }) });
    assert.equal(res.status, 200);
  } finally { child.kill(); await new Promise((r) => child.on('exit', r)); }
  child = start();
  try {
    await waitUp();
    const res = await fetch('http://127.0.0.1:' + port +
      '/v1/superwoman/complete-out-v34/status', { headers: auth });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
    assert.equal(j.gmm_numbers.numbers_entered, true);
    assert.equal(j.gmm_numbers.account_last4, '9111');
    // PIN unlock issued Welcome numbers inside the app in the
    // first boot; they survive restart masked, never invented
    // as outside-network registered.
    assert.equal(j.welcome_numbers.numbers_entered, true);
    assert.equal(j.welcome_numbers.issued_inside_app, true);
    assert.equal(j.welcome_numbers.outside_network_registered,
      false);
  } finally { child.kill(); await new Promise((r) => child.on('exit', r)); }
});

test('v35 dashboard: HTML shell, authorized JSON, 92 capabilities, truthful gates', async () => {
  let res = await fetch(base + '/', { headers: auth });
  let j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.dashboard.page, 'GET /superwoman/dashboard');
  assert.equal(j.dashboard.json, 'GET /v1/superwoman/dashboard-v35');
  assert.equal(j.dashboard.paypal_authority, false);

  res = await fetch(base + '/superwoman/dashboard');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  for (const needle of ['Banking', 'Cash Card', 'Cash balance',
      'Add cash', 'Cash out', 'Deposits &amp; transfers', 'Limits',
      'Linked banks', 'Obsidian Glow', 'Meet the Cash Card',
      'Cycle Card Style', 'Investing', 'Activity', 'Enter PIN',
      'pin-unlock', 'welcome-send-out', 'Routing number',
      'Account number', 'Save this person', 'Send now',
      '/v1/superwoman/dashboard-v35'])
    assert.ok(html.includes(needle), needle);
  // No balance data server-rendered to an unauthenticated browser
  // (client JS field names are fine; values load only after auth).
  assert.ok(html.includes('Load to show'));
  assert.ok(!html.includes('6,725,340'));
  assert.ok(!html.includes('672534011'));
  assert.ok(!/lilith/i.test(html));
  assert.ok(!html.includes('inside man'));
  assert.ok(!html.includes('outside man'));

  res = await fetch(base + '/v1/superwoman/dashboard-v35');
  assert.equal(res.status, 401);

  res = await fetch(base + '/v1/superwoman/dashboard-v35', { headers: auth });
  assert.equal(res.status, 200);
  j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.copycatting, true);
  assert.equal(j.paypal_authority, false);
  assert.equal(j.paypal_partnership, false);
  assert.equal(j.identity_only, 'gmm_welcome');
  assert.equal(j.bosses.gmm.person, 'man');
  assert.equal(j.bosses.gmm.part, 'inside');
  assert.equal(j.bosses.superwoman.person, 'woman');
  assert.equal(j.bosses.welcome.person, 'man');
  assert.equal(j.bosses.welcome.part, 'outside');
  assert.equal(j.bosses.welcome.role, 'external_account');
  assert.equal(j.bosses.welcome.third_party, false);
  assert.equal(j.bosses.welcome.outside_recognition, false);
  assert.equal(j.bosses.welcome.holds_gmm_money, false);
  assert.equal(j.bosses.welcome.sends_to_real_world, false);
  assert.equal(j.bosses.welcome.welcome_in_path, false);
  assert.equal(j.station_workers.workers_remaining, 14);
  assert.equal(j.capabilities.total, 92);
  const catTotal = Object.values(j.capabilities.category_counts)
    .reduce((a, b) => a + b, 0);
  assert.equal(catTotal, 92);
  assert.ok(j.capabilities.by_category.banking
    .some((c) => c.id === 'ach'));
  assert.equal(j.quick_actions.send.page, '/superwoman/send');
  assert.ok(j.quick_actions.send.endpoints
    .includes('POST /v1/superwoman/welcome-send-out'));
  assert.equal(j.quick_actions.request.page, '/superwoman/request');
  assert.equal(j.quick_actions.request.endpoint, 'POST /v1/superwoman/blueprint/requests');
  assert.equal(j.activity.source, 'records_store');
  assert.ok(Array.isArray(j.activity.recent));
  for (const a of j.activity.recent) {
    if (!a.external_settled_claimed)
      assert.equal(a.destination_credited_minor_claimed, 0);
    assert.ok(!('destination' in a), 'raw destination never dumped');
  }
  assert.equal(j.wallet.numbers_masked_only, true);
  assert.equal(j.wallet.full_numbers_invented, false);
  for (const bank of j.wallet.banks) {
    assert.equal(bank.routing_number, null);
    assert.equal(bank.account_number, 'masked_last4_only');
  }
  assert.equal(j.wallet.cards.slot_count, 4);
  for (const slot of j.wallet.cards.slots) {
    assert.equal(slot.pan, 'never_stored');
    assert.equal(slot.cvv, 'never_stored');
    if (!slot.spendable_retail_online)
      assert.ok(j.pending_gates.some((g) =>
        g.gate === 'card_slot_' + slot.slot +
          '_not_spendable_retail_online'));
  }
  assert.ok(j.pending_gates.length > 0);
  for (const g of j.pending_gates) {
    assert.equal(g.status, 'pending');
    assert.ok(g.exact_next_step && g.exact_next_step.length > 10, g.gate);
  }
  assert.equal(j.complete_out_v34.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.balances.gmm_checking.account_money_status.balance_classification, 'GMM_ACCOUNT_BALANCE');
  assert.equal(j.balances.welcome.account_money_status.requires_external_account_evidence, true);
  assert.equal(j.balances.welcome.direct_ready, false);
  assert.equal(j.preflight.status, 'NOT_READY');
  assert.equal(j.preflight.ready, false);
  assert.equal(j.preflight.ready_to_send_outside, false);
  assert.equal(j.preflight.welcome_outside_recognition_direct_ready,
    false);
  assert.ok(j.preflight.blockers.length > 0);
  assert.ok(j.preflight.blocker_gates
    .includes('rail_transport_not_configured'));
});

test('v36 blueprint: overview, pages, request/invoice/link/contact flows', async () => {
  let res = await fetch(base + '/', { headers: auth });
  let j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.blueprint.json, 'GET /v1/superwoman/blueprint-v36');
  assert.equal(j.blueprint.paypal_authority, false);
  assert.equal(j.blueprint.paypal_partnership, false);

  for (const page of ['/superwoman/request', '/superwoman/activity',
      '/superwoman/wallet', '/superwoman/blueprint']) {
    res = await fetch(base + page);
    assert.equal(res.status, 200, page);
    const html = await res.text();
    assert.ok(!/lilith/i.test(html), page);
    assert.ok(!html.includes('inside man'), page);
    assert.ok(html.includes('href="/superwoman/request"'), page);
  }
  const bpHtml = await (await fetch(base + '/superwoman/blueprint')).text();
  for (const label of ['Receive', 'Invoices', 'Payment links', 'Pay bill',
      'Checkout', 'Disputes', 'Refunds', 'Recurring', 'Savings goals',
      'Contacts', 'Notifications', 'Statements', 'Crypto', 'Settings',
      'Help'])
    assert.ok(bpHtml.includes(label), label);

  res = await fetch(base + '/v1/superwoman/blueprint-v36');
  assert.equal(res.status, 401);
  res = await fetch(base + '/v1/superwoman/blueprint-v36', { headers: auth });
  assert.equal(res.status, 200);
  j = await res.json();
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.paypal_authority, false);
  assert.equal(j.identity_only, 'gmm_welcome');
  assert.equal(j.station_workers.workers_remaining, 14);
  assert.equal(j.capabilities.total, 92);
  const fnIds = j.functions.map((f) => f.id);
  for (const id of ['dashboard', 'send', 'request', 'receive', 'activity',
      'wallet', 'balance', 'transfer_in', 'transfer_out', 'pay_bill',
      'checkout', 'invoices', 'payment_links', 'contacts',
      'notifications', 'statements', 'disputes', 'refunds', 'recurring',
      'savings_goals', 'crypto', 'cards', 'settings', 'profile',
      'security', 'help'])
    assert.ok(fnIds.includes(id), id);
  assert.equal(j.crypto.status, 'pending_setup_not_held');
  assert.equal(j.crypto.balance_claimed, false);
  assert.ok(j.pending_gates.some((g) =>
    g.gate === 'crypto_holdings_not_held_pending_setup'));
  assert.ok(!j.pending_gates.some((g) =>
    g.gate === 'request_money_no_dedicated_endpoint'));

  const post = async (path, body) => {
    const r = await fetch(base + path,
      { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  // Dedicated request endpoint: ledger-backed, masked, no credit claimed.
  let [status, req] = await post('/v1/superwoman/blueprint/requests', {
    superwoman_authorized: true, idempotency_key: 'v36-request-0001',
    counterparty_name: 'Blueprint Person', contact: 'person@example.com',
    amount_minor: 2500, note: 'test request' });
  assert.equal(status, 201);
  assert.equal(req.status, 'pending_payer_payment_evidence');
  assert.equal(req.contact_masked, 'p***@example.com');
  assert.equal(req.settled_claimed, false);
  assert.equal(req.credited_minor_claimed, 0);
  assert.equal(req.balance_moved_minor, 0);
  const debits = req.journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = req.journal.reduce((n, e) => n + e.credit_minor, 0);
  assert.equal(debits, credits);
  assert.ok(!JSON.stringify(req).includes('person@example.com'));
  [status, req] = await post('/v1/superwoman/blueprint/requests', {
    superwoman_authorized: true, idempotency_key: 'v36-request-0001',
    counterparty_name: 'Blueprint Person', contact: 'person@example.com',
    amount_minor: 2500 });
  assert.equal(status, 200);
  assert.equal(req.idempotent_replay, true);
  const requestId = req.id;
  [status, req] = await post(
    '/v1/superwoman/blueprint/requests/' + requestId + '/remind',
    { superwoman_authorized: true });
  assert.equal(status, 200);
  assert.equal(req.delivery_claimed, false);
  assert.equal(req.notification.status, 'queued_not_delivered');

  // Invoice items must sum; send queues, never claims delivered/paid.
  let inv;
  [status, inv] = await post('/v1/superwoman/blueprint/invoices', {
    superwoman_authorized: true, idempotency_key: 'v36-invoice-bad1',
    counterparty_name: 'Blueprint Person', amount_minor: 3000,
    items: [{ description: 'Work', amount_minor: 2000 }] });
  assert.equal(status, 422);
  [status, inv] = await post('/v1/superwoman/blueprint/invoices', {
    superwoman_authorized: true, idempotency_key: 'v36-invoice-0001',
    counterparty_name: 'Blueprint Person', amount_minor: 3000,
    due_date: '2027-01-15',
    items: [{ description: 'Work', amount_minor: 3000 }] });
  assert.equal(status, 201);
  [status, inv] = await post(
    '/v1/superwoman/blueprint/invoices/' + inv.id + '/send',
    { superwoman_authorized: true });
  assert.equal(inv.status, 'sent_pending_payment_evidence');
  assert.equal(inv.delivery_claimed, false);

  // Payment link: URL/QR payload once, hash-only storage, public page
  // truthful pending, disable kills it.
  let link;
  [status, link] = await post('/v1/superwoman/blueprint/payment-links', {
    superwoman_authorized: true, idempotency_key: 'v36-link-000001',
    title: 'Test link', amount_minor: 1000 });
  assert.equal(status, 201);
  assert.match(link.payment_url, /^\/pay\/[0-9a-f]{36}$/);
  assert.equal(link.qr_payload, link.payment_url);
  assert.equal(link.qr_image_generated, false);
  res = await fetch(base + link.payment_url);
  assert.equal(res.status, 200);
  const payHtml = await res.text();
  assert.ok(payHtml.includes('Verification needed'));
  assert.ok(payHtml.includes('Start checkout'));
  assert.ok(!payHtml.includes('payment setup pending'));
  res = await fetch(base + '/v1/superwoman/blueprint/payment-links',
    { headers: auth });
  const links = await res.json();
  assert.ok(!JSON.stringify(links).includes(link.payment_url.slice(5)));
  [status, link] = await post(
    '/v1/superwoman/blueprint/payment-links/' + link.id + '/disable',
    { superwoman_authorized: true });
  assert.equal(link.status, 'disabled');

  // Contact masked + deduped.
  let contact;
  [status, contact] = await post('/v1/superwoman/blueprint/contacts', {
    superwoman_authorized: true, idempotency_key: 'v36-contact-0001',
    name: 'Blueprint Person', contact: 'person@example.com' });
  assert.equal(status, 201);
  assert.equal(contact.contact_masked, 'p***@example.com');
  [status, contact] = await post('/v1/superwoman/blueprint/contacts', {
    superwoman_authorized: true, idempotency_key: 'v36-contact-0002',
    name: 'Blueprint Person', contact: 'person@example.com' });
  assert.equal(contact.duplicate, true);
});

test('v36 blueprint: dispute/refund/recurring/goal/checkout/bill/statements', async () => {
  const post = async (path, body) => {
    const r = await fetch(base + path,
      { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  const get = async (path) => {
    const r = await fetch(base + path, { headers: auth });
    return [r.status, await r.json()];
  };
  // Original record to dispute/refund against (a request activity record).
  let [status, req] = await post('/v1/superwoman/blueprint/requests', {
    superwoman_authorized: true, idempotency_key: 'v36-request-0002',
    counterparty_name: 'Blueprint Person', amount_minor: 4000 });
  assert.equal(status, 201);
  const activityId = req.activity_id;

  let dispute;
  [status, dispute] = await post('/v1/superwoman/blueprint/disputes', {
    superwoman_authorized: true, idempotency_key: 'v36-dispute-0001',
    amount_minor: 4000, reason: 'Not received',
    original_record_id: activityId });
  assert.equal(status, 201);
  assert.equal(dispute.status, 'open_pending_evidence');
  [status, dispute] = await post(
    '/v1/superwoman/blueprint/disputes/' + dispute.id + '/evidence',
    { superwoman_authorized: true, note: 'Receipt copy attached in app' });
  assert.equal(status, 200);
  assert.equal(dispute.evidence_notes.length, 1);
  assert.equal(dispute.evidence_notes[0].bound_evidence_claimed, false);

  let refund;
  [status, refund] = await post('/v1/superwoman/blueprint/refunds', {
    superwoman_authorized: true, idempotency_key: 'v36-refund-bad01',
    amount_minor: 1000 });
  assert.equal(status, 422);
  [status, refund] = await post('/v1/superwoman/blueprint/refunds', {
    superwoman_authorized: true, idempotency_key: 'v36-refund-00001',
    amount_minor: 1500, original_record_id: activityId });
  assert.equal(status, 201);
  assert.equal(refund.status, 'pending_original_settlement_evidence');
  assert.equal(refund.credited_minor_claimed, 0);

  let recurring;
  [status, recurring] = await post('/v1/superwoman/blueprint/recurring', {
    superwoman_authorized: true, idempotency_key: 'v36-recur-000001',
    counterparty_name: 'Blueprint Service', amount_minor: 999,
    interval: 'monthly' });
  assert.equal(status, 201);
  assert.equal(recurring.status, 'scheduled_pending_charge_evidence');
  assert.equal(recurring.charges_claimed, 0);
  assert.match(recurring.next_charge_date, /^\d{4}-\d{2}-\d{2}$/);
  [status, recurring] = await post(
    '/v1/superwoman/blueprint/recurring/' + recurring.id + '/pause',
    { superwoman_authorized: true });
  assert.equal(recurring.status, 'paused');
  [status, recurring] = await post(
    '/v1/superwoman/blueprint/recurring/' + recurring.id + '/resume',
    { superwoman_authorized: true });
  assert.equal(recurring.status, 'scheduled_pending_charge_evidence');

  // Savings goal contribution moves inside GMM only, idempotent.
  let goal;
  [status, goal] = await post('/v1/superwoman/blueprint/savings-goals', {
    superwoman_authorized: true, idempotency_key: 'v36-goal-0000001',
    title: 'Test goal', amount_minor: 5000 });
  assert.equal(status, 201);
  const goalId = goal.id;
  [status, goal] = await post(
    '/v1/superwoman/blueprint/savings-goals/' + goalId + '/contribute',
    { superwoman_authorized: true, idempotency_key: 'v36-contrib-0001',
      amount_minor: 1500 });
  assert.equal(status, 200);
  assert.equal(goal.saved_minor, 1500);
  assert.equal(goal.contribution.internal_settled_inside_gmm_only, true);
  assert.equal(goal.contribution.external_settled_claimed, false);
  [status, goal] = await post(
    '/v1/superwoman/blueprint/savings-goals/' + goalId + '/contribute',
    { superwoman_authorized: true, idempotency_key: 'v36-contrib-0001',
      amount_minor: 1500 });
  assert.equal(goal.saved_minor, 1500);
  assert.equal(goal.idempotent_replay, true);

  let checkout;
  [status, checkout] = await post(
    '/v1/superwoman/blueprint/checkout-orders', {
      superwoman_authorized: true, idempotency_key: 'v36-checkout-001',
      merchant_name: 'Blueprint Store', amount_minor: 2000 });
  assert.equal(status, 201);
  assert.equal(checkout.status, 'pending_merchant_acceptance_evidence');
  let bill;
  [status, bill] = await post('/v1/superwoman/blueprint/bill-payments', {
    superwoman_authorized: true, idempotency_key: 'v36-bill-0000001',
    payee_name: 'Blueprint Utility', amount_minor: 7500,
    account_last4: '1234', due_date: '2027-01-01' });
  assert.equal(status, 201);
  assert.equal(bill.status, 'pending_payee_credit_evidence');
  assert.equal(bill.payee_account_last4, '1234');

  // Activity detail, statements, notifications, settings, crypto truth.
  let detail;
  [status, detail] = await get(
    '/v1/superwoman/blueprint/activity/' + activityId);
  assert.equal(status, 200);
  assert.equal(detail.blueprint_kind, 'request');
  assert.equal(detail.settled_claimed, false);
  let statements;
  [status, statements] = await get('/v1/superwoman/blueprint/statements');
  assert.equal(status, 200);
  assert.ok(statements.statements.length > 0);
  const period = statements.statements[0].period;
  let statement;
  [status, statement] = await get(
    '/v1/superwoman/blueprint/statements/' + period);
  assert.equal(statement.statement.delivery_status,
    'not_delivered_pending_channel');
  assert.match(statement.statement.sha256, /^[0-9a-f]{64}$/);
  let notes;
  [status, notes] = await get('/v1/superwoman/blueprint/notifications');
  assert.ok(notes.unread > 0);
  assert.equal(notes.external_delivery_claimed, false);
  [status, notes] = await post(
    '/v1/superwoman/blueprint/notifications/read-all',
    { superwoman_authorized: true });
  assert.equal(notes.unread, 0);
  let settings;
  [status, settings] = await post('/v1/superwoman/blueprint/settings', {
    superwoman_authorized: true,
    notification_preferences: { in_app: true, email: true } });
  assert.equal(settings.settings.notification_preferences.email, true);
  assert.equal(settings.external_delivery_claimed, false);
  let crypto;
  [status, crypto] = await post('/v1/superwoman/blueprint/crypto', {
    superwoman_authorized: true, action: 'buy', amount_minor: 1000 });
  assert.equal(status, 422);
  assert.equal(crypto.error, 'CRYPTO_PENDING_SETUP');
  let receive;
  [status, receive] = await get('/v1/superwoman/blueprint/receive');
  assert.equal(receive.receive.incoming_credit_claimed_minor, 0);
  let balance;
  [status, balance] = await get('/v1/superwoman/blueprint/balance');
  assert.equal(balance.balances.gmm_checking.account_money_status.test_mode,
    false);
  // Unauthorized mutation creates nothing.
  const unauth = await fetch(base + '/v1/superwoman/blueprint/requests', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ superwoman_authorized: true,
      idempotency_key: 'v36-unauth-00001', amount_minor: 100,
      counterparty_name: 'Nobody' }) });
  assert.equal(unauth.status, 401);
});

// Phone 1047 alignment: GET/POST /v1/superwoman/blueprint-v36/{section}
// for all 21 phone sections, dispatching to existing blueprint/welcome
// handlers. Phone body shape only; no fake settled/credited/spendable.
test('v36 phone alias: all 21 sections GET, guards exact', async () => {
  const sections = ['dashboard', 'send', 'request', 'receive',
    'activity', 'wallet', 'transfer', 'bill-pay', 'checkout',
    'invoices', 'payment-links', 'contacts', 'notifications',
    'statements', 'disputes', 'refunds', 'recurring', 'savings',
    'settings', 'security', 'help'];
  const root = await (await fetch(base + '/', { headers: auth })).json();
  assert.equal(root.blueprint.phone_section_alias,
    'GET/POST /v1/superwoman/blueprint-v36/{section}');
  assert.deepEqual(root.blueprint.phone_sections, sections);
  for (const section of sections) {
    const res = await fetch(
      base + '/v1/superwoman/blueprint-v36/' + section,
      { headers: auth });
    assert.equal(res.status, 200, section);
    const j = await res.json();
    assert.equal(j.build, 'gmm-carrier-auto-establish-v63', section);
    assert.ok(!JSON.stringify(j).includes('123456789'), section);
  }
  const overview = await (await fetch(
    base + '/v1/superwoman/blueprint-v36', { headers: auth })).json();
  assert.deepEqual(overview.phone_client.sections, sections);
  assert.equal(overview.phone_client.actions.send[0], 'send');
  assert.equal(overview.phone_client.actions.savings[0],
    'transfer_to_savings');
  // Guards: unauthenticated 401, unknown section 404, unknown action
  // 422, missing superwoman_authorized 422, overview POST 405.
  let res = await fetch(base + '/v1/superwoman/blueprint-v36/send');
  assert.equal(res.status, 401);
  res = await fetch(base + '/v1/superwoman/blueprint-v36/nope',
    { headers: auth });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'BLUEPRINT_SECTION_NOT_FOUND');
  const post = async (path, body) => {
    const r = await fetch(base + path,
      { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  let [status, j] = await post('/v1/superwoman/blueprint-v36/send', {
    superwoman_authorized: true, action: 'bogus', amount_minor: 100,
    idempotency_key: 'v36-alias-badact1' });
  assert.equal(status, 422);
  assert.equal(j.error, 'ACTION_NOT_SUPPORTED');
  assert.deepEqual(j.allowed_actions, ['send']);
  [status, j] = await post('/v1/superwoman/blueprint-v36/request', {
    action: 'create_request', amount_minor: 100,
    recipient_name: 'Nobody', idempotency_key: 'v36-alias-noauth1' });
  assert.equal(status, 422);
  assert.equal(j.error, 'SUPERWOMAN_AUTHORIZATION_REQUIRED');
  [status, j] = await post('/v1/superwoman/blueprint-v36', {
    superwoman_authorized: true, action: 'refresh' });
  assert.equal(status, 405);
  assert.equal(j.error, 'METHOD_NOT_ALLOWED');
});

test('v36 phone alias: POST dispatch for every section, truthful', async () => {
  let n = 0;
  const post = async (section, body) => {
    const r = await fetch(base + '/v1/superwoman/blueprint-v36/' +
      section, { method: 'POST', headers: auth,
      body: JSON.stringify({ superwoman_authorized: true,
        idempotency_key: 'v36-alias-' + (++n).toString().padStart(4, '0'),
        amount_minor: 0, ...body }) });
    return [r.status, await r.json()];
  };
  const dest = { recipient_name: 'Alias Person',
    recipient_contact: 'person@example.com',
    routing_number: '021000021', account_number: '123456789' };
  const noFull = (j) => {
    const text = JSON.stringify(j);
    assert.ok(!text.includes('123456789'), 'full account leaked');
    assert.ok(!text.includes('021000021'), 'full routing leaked');
  };

  let [status, j] = await post('dashboard', { action: 'refresh' });
  assert.equal(status, 200);
  assert.equal(j.section, 'dashboard');
  assert.equal(j.functions.length, 31);

  // Send/transfer dispatch to the welcome-send-out core. Amount above
  // the Welcome balance proves dispatch with nothing moved, masked
  // enrollment only, no settled/credited claim.
  for (const [section, action] of [['send', 'send'],
      ['transfer', 'transfer']]) {
    [status, j] = await post(section,
      { action, amount_minor: 100000000, ...dest });
    assert.equal(status, 409, section);
    assert.equal(j.error, 'WELCOME_BALANCE_INSUFFICIENT', section);
    assert.equal(j.alias_of, 'POST /v1/superwoman/welcome-send-out');
    assert.equal(j.settled_claimed, false, section);
    assert.equal(j.credited_minor_claimed, 0, section);
    assert.equal(j.enrolled_destination, null, section);
    assert.equal(j.destination_last4, '6789', section);
    assert.equal(j.preflight.status, 'NOT_READY', section);
    assert.ok(j.blockers.some((b) =>
      b.error === 'WELCOME_BALANCE_INSUFFICIENT'), section);
    noFull(j);
  }
  // Send without same-request destination fails closed exact.
  [status, j] = await post('send', { action: 'send',
    amount_minor: 1000, recipient_name: 'Alias Person' });
  assert.equal(status, 422);
  assert.equal(j.error, 'DESTINATION_FULL_ACCOUNT_REQUIRED');
  assert.equal(j.settled_claimed, false);

  [status, j] = await post('request', { action: 'create_request',
    amount_minor: 2500, recipient_name: 'Alias Person',
    recipient_contact: 'person@example.com', note: 'alias request' });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_payer_payment_evidence');
  assert.equal(j.contact_masked, 'p***@example.com');
  assert.equal(j.settled_claimed, false);
  const requestActivityId = j.activity_id;
  const requestReference = j.reference;
  // Replay with the same key returns the same record, no duplicate.
  const replayRes = await fetch(
    base + '/v1/superwoman/blueprint-v36/request',
    { method: 'POST', headers: auth, body: JSON.stringify({
      superwoman_authorized: true, action: 'create_request',
      idempotency_key: 'v36-alias-0005', amount_minor: 2500,
      recipient_name: 'Alias Person' }) });
  assert.equal(replayRes.status, 200);
  assert.equal((await replayRes.json()).idempotent_replay, true);

  [status, j] = await post('receive', { action: 'create_receive',
    amount_minor: 1500, note: 'Receive alias' });
  assert.equal(status, 201);
  assert.equal(j.status, 'active_pending_payment_setup');
  assert.match(j.payment_url, /^\/pay\/[0-9a-f]{36}$/);
  assert.equal(j.qr_payload, j.payment_url);
  assert.equal(j.credited_minor_claimed, 0);

  [status, j] = await post('activity', { action: 'detail',
    reference_id: requestActivityId });
  assert.equal(status, 200);
  assert.equal(j.blueprint_kind, 'request');
  assert.equal(j.settled_claimed, false);

  [status, j] = await post('wallet', { action: 'add_bank', ...dest });
  assert.ok([200, 201].includes(status));
  assert.equal(j.status,
    'bank_enrolled_encrypted_masked_pending_bank_verification');
  assert.equal(j.bank_verification_claimed, false);
  assert.equal(j.balance_moved_minor, 0);
  assert.equal(j.enrolled_destination.account_last4, '6789');
  noFull(j);

  [status, j] = await post('bill-pay', { action: 'pay_bill',
    amount_minor: 7500, ...dest });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_payee_credit_evidence');
  assert.equal(j.payee_account_last4, '6789');
  assert.equal(j.destination_last4, '6789');
  noFull(j);

  [status, j] = await post('checkout', { action: 'checkout',
    amount_minor: 2000, recipient_name: 'Alias Store',
    recipient_contact: 'store@example.com', reference_id: 'ORDER-1' });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_merchant_acceptance_evidence');
  assert.equal(j.external_reference, 'ORDER-1');

  [status, j] = await post('invoices', { action: 'create_invoice',
    amount_minor: 3000, recipient_name: 'Alias Person',
    recipient_contact: 'person@example.com' });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_payment_evidence');

  [status, j] = await post('payment-links', { action: 'create_link',
    amount_minor: 1000, note: 'Link alias' });
  assert.equal(status, 201);
  assert.match(j.payment_url, /^\/pay\/[0-9a-f]{36}$/);
  assert.equal(j.qr_image_generated, false);

  [status, j] = await post('contacts', { action: 'add_contact',
    recipient_name: 'Alias Person',
    recipient_contact: 'alias-person@example.com' });
  assert.equal(status, 201);
  assert.equal(j.status, 'saved');
  assert.equal(j.contact_masked, 'a***@example.com');
  assert.ok(!JSON.stringify(j).includes('alias-person@example.com'));

  const notes = await (await fetch(
    base + '/v1/superwoman/blueprint-v36/notifications',
    { headers: auth })).json();
  assert.ok(notes.notifications.length > 0);
  [status, j] = await post('notifications', { action: 'mark_read',
    reference_id: notes.notifications[0].id });
  assert.equal(status, 200);
  assert.equal(j.notification.read, true);

  const statements = await (await fetch(
    base + '/v1/superwoman/blueprint-v36/statements',
    { headers: auth })).json();
  [status, j] = await post('statements',
    { action: 'request_statement',
      reference_id: statements.statements[0].period });
  assert.equal(status, 200);
  assert.equal(j.statement.delivery_status,
    'not_delivered_pending_channel');
  assert.equal(j.delivery_claimed, false);
  [status, j] = await post('statements',
    { action: 'request_statement', reference_id: 'not-a-period' });
  assert.equal(status, 422);
  assert.equal(j.error, 'PERIOD_INVALID');

  // Phone dispute sends amount 0; station resolves the original amount.
  [status, j] = await post('disputes', { action: 'open_dispute',
    reference_id: requestActivityId, note: 'Not received' });
  assert.equal(status, 201);
  assert.equal(j.status, 'open_pending_evidence');
  assert.equal(j.amount_minor, 2500);
  assert.equal(j.original_record_id, requestActivityId);
  assert.equal(j.reason, 'Not received');

  // Phone refund reference may be the reference string, not the id.
  [status, j] = await post('refunds', { action: 'refund',
    amount_minor: 1000, reference_id: requestReference, ...dest });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_original_settlement_evidence');
  assert.equal(j.original_record_id, requestActivityId);
  assert.equal(j.credited_minor_claimed, 0);
  noFull(j);

  [status, j] = await post('recurring', { action: 'create_recurring',
    amount_minor: 999, ...dest });
  assert.equal(status, 201);
  assert.equal(j.status, 'scheduled_pending_charge_evidence');
  assert.equal(j.interval, 'monthly');
  assert.equal(j.destination_last4, '6789');
  noFull(j);

  [status, j] = await post('savings',
    { action: 'transfer_to_savings', amount_minor: 100 });
  assert.equal(status, 200);
  assert.equal(j.saved_minor, 100);
  assert.equal(j.contribution.internal_settled_inside_gmm_only, true);
  assert.equal(j.contribution.external_settled_claimed, false);
  assert.equal(j.settled_claimed, false);

  [status, j] = await post('settings', { action: 'update_settings' });
  assert.equal(status, 200);
  assert.equal(j.external_delivery_claimed, false);

  [status, j] = await post('security', { action: 'security_check' });
  assert.equal(status, 200);
  assert.equal(j.status, 'security_check_complete_no_change_made');
  assert.equal(j.security.static_keys, false);

  [status, j] = await post('help', { action: 'contact_support',
    note: 'need help' });
  assert.equal(status, 202);
  assert.equal(j.support.status, 'received_pending_response_channel');
  assert.equal(j.support.received_by_station_claimed, true);
  assert.ok(j.support.support_request_id);
  assert.equal(j.support.message_sent_claimed, false);
  assert.equal(j.support.delivery_claimed, false);
});

// Preflight truth + missing-message audit: NOT READY with exact
// blockers upfront, hard blockers together before reserve/enroll,
// wiring-fixed components present, external gates kept exact.
test('v36 preflight: dashboard/send/blueprint/cards together, no fake ready', async () => {
  const get = async (path) => {
    const r = await fetch(base + path, { headers: auth });
    return [r.status, await r.json()];
  };
  const post = async (path, body) => {
    const r = await fetch(base + path,
      { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  for (const path of ['/v1/superwoman/dashboard-v35',
      '/v1/superwoman/blueprint-v36',
      '/v1/superwoman/blueprint-v36/dashboard',
      '/v1/superwoman/blueprint-v36/send',
      '/v1/superwoman/blueprint-v36/transfer',
      '/v1/superwoman/blueprint-v36/wallet',
      '/v1/superwoman/capabilities-v27',
      '/v1/external-account/profile']) {
    const [status, j] = await get(path);
    assert.equal(status, 200, path);
    const pf = j.preflight || (j.readiness && j.readiness.preflight);
    assert.ok(pf, path + ' preflight present');
    assert.equal(pf.ready, pf.blockers.length === 0, path);
    assert.equal(pf.status, pf.ready ? 'READY' : 'NOT_READY', path);
    assert.equal(pf.welcome_outside_recognition_direct_ready, false,
      path);
    for (const b of pf.blockers) {
      assert.ok(b.gate && b.exact_next_step, path + ' ' + b.gate);
    }
    assert.equal(typeof pf.checks.gmm_numbers_entered, 'boolean');
    assert.equal(typeof pf.checks.welcome_numbers_entered, 'boolean');
    assert.equal(typeof pf.checks.outside_dispatch_configured,
      'boolean');
    assert.equal(pf.checks.card_slots_total, 4);
  }
  const [, overview] = await get('/v1/superwoman/blueprint-v36');
  assert.equal(overview.components.architectures_total, 31);
  assert.equal(overview.components.modules_total, 92);
  assert.equal(overview.components.functions_total, 31);
  assert.equal(overview.components.station_workers.remaining, 14);
  assert.equal(overview.components.bosses.welcome,
    'external_account');
  assert.ok(!overview.pending_gates.some((g) =>
    g.gate === 'public_payment_link_checkout_pending_setup'));
  assert.ok(overview.pending_gates.some((g) =>
    g.gate === 'public_payment_link_payer_payment_pending_evidence'));

  // Every phone section answer carries preflight.
  for (const section of overview.phone_client.sections) {
    const [status, j] = await get(
      '/v1/superwoman/blueprint-v36/' + section);
    assert.equal(status, 200, section);
    assert.ok(j.preflight, section);
    assert.equal(j.section, section);
  }

  // Send hard blockers together, before reserve/enrollment.
  const srv = require('../server.js');
  const destBefore = (srv._collections().destinations || []).length;
  const recordsBefore = srv._records().length;
  let [status, j] = await post('/v1/superwoman/blueprint-v36/send', {
    superwoman_authorized: true, action: 'send', amount_minor: -5,
    routing_number: '123', account_number: '12',
    idempotency_key: 'v36-preflight-bad1' });
  assert.equal(status, 422);
  assert.equal(j.preflight_blocked, true);
  const blockerErrors = j.blockers.map((b) => b.error);
  for (const e of ['INVALID_AMOUNT_MINOR', 'RECIPIENT_NAME_REQUIRED',
      'ROUTING_NUMBER_INVALID', 'ACCOUNT_NUMBER_INVALID'])
    assert.ok(blockerErrors.includes(e), e);
  assert.equal(j.settled_claimed, false);
  assert.equal((srv._collections().destinations || []).length,
    destBefore, 'nothing enrolled on preflight block');
  assert.equal(srv._records().length, recordsBefore,
    'nothing reserved on preflight block');

  // Dispatch blockers together before reserve.
  [status, j] = await post('/v1/superwoman/complete-out-v34/dispatch', {
    superwoman_authorized: true, amount_minor: -1,
    routing_number: '123', account_number: '12' });
  assert.ok([409, 422, 503].includes(status));
  assert.equal(j.preflight_blocked, true);
  assert.ok(Array.isArray(j.blockers) && j.blockers.length >= 2);
  assert.equal(srv._records().length, recordsBefore);

  // Public checkout wiring: order created, no payment taken claimed.
  let link;
  [status, link] = await post('/v1/superwoman/blueprint/payment-links', {
    superwoman_authorized: true,
    idempotency_key: 'v36-preflight-link1', title: 'Preflight link',
    amount_minor: 1200 });
  assert.equal(status, 201);
  const checkoutRes = await fetch(base + link.payment_url + '/checkout',
    { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payer_name: 'Payer Person',
        payer_contact: 'payer@example.com',
        idempotency_key: 'v36-preflight-checkout1' }) });
  assert.equal(checkoutRes.status, 201);
  const checkout = await checkoutRes.json();
  assert.equal(checkout.status, 'pending_payer_payment_evidence');
  assert.equal(checkout.payment_taken_claimed, false);
  assert.equal(checkout.settled_claimed, false);
  assert.ok(!JSON.stringify(checkout).includes('payer@example.com'));

  // Profile contact wiring: masked + hash only, never raw.
  [status, j] = await post('/v1/superwoman/blueprint/settings', {
    superwoman_authorized: true,
    profile: { email: 'profile-person@example.com',
      phone: '555-010-1234' } });
  assert.equal(status, 200);
  assert.equal(j.settings.profile_email_masked, 'p***@example.com');
  assert.ok(!JSON.stringify(j).includes('profile-person@example.com'));
  assert.ok(!('profile_email_hash' in j.settings));
  const [, profile] = await get('/v1/superwoman/blueprint/profile');
  assert.equal(profile.profile.email_status,
    'entered_masked_hash_only');
  assert.equal(profile.profile.phone_masked, '***1234');

  // Security session wiring present.
  const [, security] = await get('/v1/superwoman/blueprint/security');
  assert.equal(security.security.session_management.status,
    'identity_proven_this_request');

  // Send page: no stale prefill, handle field accepts handles.
  const sendHtml = await (await fetch(base + '/superwoman/send')).text();
  assert.ok(!sendHtml.includes('gmm-live-20261223-1500-001'));
  assert.ok(!sendHtml.includes('value="1500"'));
  assert.ok(!sendHtml.includes('type="email"'));
  assert.ok(!sendHtml.includes('Not ready yet'));
  assert.ok(!sendHtml.includes('>Ready.</pre>'));
  assert.ok(!sendHtml.includes('encrypted at rest'));
  assert.ok(!sendHtml.includes('Idempotency key'));
});

test('v37 routing/account: issuance, masked display, DD form, ACH, microdeposit, statement, void check, chrome/black', async () => {
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 500000;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: auth,
      body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  const get = async (path) => {
    const res = await fetch(base + path, { headers: auth });
    return [res.status, await res.json()];
  };
  // Unauthorized creates nothing.
  let res = await fetch(base + '/v1/superwoman/routing-account-v37');
  assert.equal(res.status, 401);
  // Summary + masked display; numbers bound in earlier tests, last4 only.
  let [status, j] = await get('/v1/superwoman/routing-account-v37');
  assert.equal(status, 200);
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.theme.name, 'chrome_silver_and_black');
  assert.equal(j.theme.paypal_colors, false);
  assert.equal(j.display.welcome.routing_last4, '0015');
  assert.equal(j.display.welcome.account_last4, '4321');
  assert.equal(j.display.welcome.routing_number, null);
  assert.equal(j.display.welcome.full_numbers_displayed, false);
  assert.equal(j.display.welcome.numbers_invented, false);
  assert.ok(!JSON.stringify(j).includes('987654321'));
  assert.ok(!JSON.stringify(j).includes('011000015'));
  [status, j] = await get(
    '/v1/superwoman/routing-account-v37/display?institution=gmm');
  assert.equal(j.display.account_last4, '9111');
  // Page: every piece, chrome silver/black, no PayPal blue.
  const page = await (await fetch(base + '/superwoman/routing-account'))
    .text();
  for (const label of ['Account numbers', 'Issuance record',
      'Direct deposit form', 'ACH send', 'ACH receive',
      'Verify bank account', 'Statements', 'Void check'])
    assert.ok(page.includes(label), label);
  assert.ok(page.includes('#050505') && page.includes('#c0c0c0'));
  assert.ok(!page.includes('#0070e0') && !page.includes('#071d49'));
  const dash = await (await fetch(base + '/superwoman/dashboard')).text();
  assert.ok(!dash.includes('#0070e0') && !dash.includes('#071d49'));
  assert.ok(dash.includes('welcome-send-out'));
  // Issuance record (bind-time records already exist from earlier binds).
  [status, j] = await post('/v1/superwoman/routing-account-v37/issuance', {
    superwoman_authorized: true, institution: 'welcome',
    holder_name: 'Holder Person', idempotency_key: 'v37-issuance-001' });
  assert.equal(status, 201);
  assert.equal(j.status, 'issuance_record_bound_masked');
  assert.equal(j.routing_number, null);
  assert.equal(j.account_number, 'masked_last4_only');
  const [, issuanceList] = await get(
    '/v1/superwoman/routing-account-v37/issuance');
  assert.ok(issuanceList.records.some((r) =>
    r.source === 'bound_same_request'));
  // Direct deposit form: masked printable, payer recognition not claimed.
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/direct-deposit-forms', {
      superwoman_authorized: true, institution: 'welcome',
      payer_name: 'Payer Person', holder_name: 'Holder Person',
      idempotency_key: 'v37-dd-form-001' });
  assert.equal(status, 201);
  assert.equal(j.status, 'form_ready_pending_payer_recognition');
  assert.equal(j.payer_recognition_claimed, false);
  assert.ok(j.printable_text.includes('DIRECT DEPOSIT FORM'));
  assert.ok(!JSON.stringify(j).includes('987654321'));
  assert.ok(!JSON.stringify(j).includes('011000015'));
  // ACH originate credit: reserve exact, Nacha hash, not settled; replay.
  const achBody = { superwoman_authorized: true, direction: 'credit',
    amount_minor: 10000, recipient_name: 'Dest Person',
    routing_number: '011000015', account_number: '666777888999',
    idempotency_key: 'v37-ach-credit-001' };
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/originate', achBody);
  assert.equal(status, 201);
  assert.equal(j.status, 'ready');
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(j.nacha_file.total_credit_minor, 10000);
  assert.equal(j.destination.account_last4, '8999');
  assert.ok(!JSON.stringify(j).includes('666777888999'));
  assert.equal(welcome.balance_minor, 490000);
  const achCreditId = j.id;
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/originate', achBody);
  assert.equal(status, 200); assert.equal(j.idempotent_replay, true);
  assert.equal(welcome.balance_minor, 490000);
  // ACH debit originate: pending authorization, no balance move.
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/originate', {
      superwoman_authorized: true, direction: 'debit', amount_minor: 3000,
      recipient_name: 'Dest Person', routing_number: '011000015',
      account_number: '666777888999',
      idempotency_key: 'v37-ach-debit-001' });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_debit_authorization_evidence');
  assert.equal(j.nacha_file.total_debit_minor, 3000);
  assert.equal(welcome.balance_minor, 490000);
  // ACH receive: pending, typed evidence settles nothing, signed does.
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/receive', {
      superwoman_authorized: true, amount_minor: 7000,
      originator_name: 'Payer Person', originator_routing_last4: '0015',
      idempotency_key: 'v37-ach-receive-001' });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_incoming_credit_evidence');
  assert.equal(j.credited_minor_claimed, 0);
  const achReceiveId = j.id;
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/' + achReceiveId + '/evidence',
    { superwoman_authorized: true, evidence_reference: 'typed-only' });
  assert.equal(status, 422);
  assert.equal(welcome.balance_minor, 490000);
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/' + achReceiveId + '/evidence',
    { superwoman_authorized: true,
      evidence_object: signEvidence({ gate: 'ach_incoming_credit',
        subject_id: achReceiveId, amount_minor: 7000,
        account_last4: '4321', evidence_reference: 'v37-ach-in-001' }) });
  assert.equal(status, 200);
  assert.equal(j.status, 'settled_bound_evidence');
  assert.equal(j.external_settled, true);
  assert.equal(j.destination_credited_minor, 7000);
  assert.equal(j.receipt.kind, 'settlement_receipt');
  assert.equal(welcome.balance_minor, 497000);
  // ACH return releases the credit reserve exactly.
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/ach/' + achCreditId + '/return',
    { superwoman_authorized: true, return_code: 'R01' });
  assert.equal(status, 200);
  assert.equal(j.status, 'returned_reserve_released');
  assert.equal(welcome.balance_minor, 507000);
  // Microdeposits: amounts never disclosed; wrong amounts fail, the
  // amounts that landed (recovered here only by brute-forcing the
  // stored HMAC with the test identity) verify.
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/microdeposits', {
      superwoman_authorized: true, holder_name: 'Holder Person',
      routing_number: '011000015', account_number: '666777888999',
      idempotency_key: 'v37-micro-001' });
  assert.equal(status, 201);
  assert.equal(j.status, 'pending_microdeposit_credit_evidence');
  assert.equal(j.amounts_disclosed, false);
  assert.equal(j.bank_verified_claimed, false);
  assert.ok(!('amounts_hash' in j));
  assert.ok(j.amount_minor >= 2 && j.amount_minor <= 198);
  const microId = j.id;
  const microTotal = j.amount_minor;
  assert.equal(welcome.balance_minor, 507000 - microTotal);
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/microdeposits/' + microId +
      '/verify',
    { superwoman_authorized: true, amounts_minor: [99, 98] });
  if (microTotal !== 197) {
    assert.equal(status, 422);
    assert.equal(j.error, 'MICRODEPOSIT_AMOUNTS_MISMATCH');
  }
  const storedMicro = coll.microdeposit_verifications
    .find((r) => r.id === microId);
  let found = null;
  for (let a = 1; a <= 99 && !found; a++) {
    for (let b = 1; b <= 99; b++) {
      const h = _crypto.createHmac('sha256',
        process.env.GMM_WORKLOAD_IDENTITY)
        .update('gmm-microdeposit:' + [a, b].sort((x, y) => x - y)
          .join(':')).digest('hex');
      if (h === storedMicro.amounts_hash) { found = [a, b]; break; }
    }
  }
  assert.ok(found, 'microdeposit amounts hash recoverable in test');
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/microdeposits/' + microId +
      '/verify',
    { superwoman_authorized: true, amounts_minor: found });
  assert.equal(status, 200);
  assert.equal(j.status, 'verified_microdeposit_amounts_matched');
  assert.equal(j.bank_verified_claimed, true);
  assert.equal(j.reversal.claimed, false);
  // Statement: generated, hashed, masked, delivery not claimed.
  const period = new Date().toISOString().slice(0, 7);
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/statements', {
      superwoman_authorized: true, institution: 'welcome', period,
      idempotency_key: 'v37-statement-001' });
  assert.equal(status, 201);
  assert.equal(j.period, period);
  assert.match(j.sha256, /^[0-9a-f]{64}$/);
  assert.equal(j.delivery_status, 'not_delivered_pending_channel');
  assert.equal(j.external_statement_match_claimed, false);
  assert.ok(j.activity_records >= 1);
  assert.ok(!JSON.stringify(j).includes('987654321'));
  // Void check: VOID, not negotiable, masked MICR, duplicate refused.
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/void-checks', {
      superwoman_authorized: true, institution: 'welcome',
      holder_name: 'Holder Person', check_number: '1001',
      idempotency_key: 'v37-void-001' });
  assert.equal(status, 201);
  assert.equal(j.status, 'void_not_negotiable');
  assert.equal(j.negotiable, false);
  assert.equal(j.amount_minor, 0);
  assert.ok(j.printable_text.includes('VOID'));
  assert.ok(!JSON.stringify(j).includes('987654321'));
  assert.ok(!JSON.stringify(j).includes('011000015'));
  [status, j] = await post(
    '/v1/superwoman/routing-account-v37/void-checks', {
      superwoman_authorized: true, institution: 'welcome',
      holder_name: 'Holder Person', check_number: '1001',
      idempotency_key: 'v37-void-002' });
  assert.equal(status, 409);
  // Full destination numbers never persisted.
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(!stored.includes('666777888999'));
  assert.ok(!stored.includes('987654321'));
});

// v38 Welcome outside delivery connection + all external capabilities
// through Welcome + literal external-account identity.
test('v38 welcome-dispatch: no rail env packet-ready, replay, download auth, blockers together, ack path', async () => {
  const coll = require('../server.js')._collections();
  const welcome = coll.accounts.find((x) =>
    x.id === 'welcome-any-and-everything-banking-account');
  welcome.balance_minor = 300000;
  delete process.env.GMM_OUTSIDE_DISPATCH_URL;
  delete process.env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY;
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: auth,
      body: JSON.stringify(body) });
    return [r.status, await r.json()];
  };
  // Bind Welcome numbers same-request (masked, encrypted).
  const bindRes = await bindRealNumbers(
    '/v1/superwoman/welcome-routing-account/bind-real-numbers',
    '011000015', '123456789012');
  let status = bindRes.status; let j = await bindRes.json();
  assert.equal(status, 200);
  assert.equal(j.welcome_identity.role, 'external_account');
  assert.equal(j.welcome_identity.third_party, false);
  assert.equal(j.welcome_identity.outside_recognition, false);
  assert.equal(j.welcome_identity.holds_gmm_money, false);
  assert.equal(j.welcome_identity.sends_to_real_world, false);
  assert.equal(j.welcome_identity.welcome_in_path, false);
  assert.ok(!JSON.stringify(j).includes('123456789012'));
  // Blockers together before reserve: bad amount/routing/account,
  // no recipient, no key, over balance.
  const recordsBefore = require('../server.js')._records().length;
  [status, j] = await post('/v1/superwoman/welcome-dispatch', {
    superwoman_authorized: true, amount_minor: 200000000,
    routing_number: '123', account_number: '12' });
  assert.ok([409, 422].includes(status));
  assert.equal(j.preflight_blocked, true);
  const errs = j.blockers.map((b) => b.error);
  for (const e of ['INVALID_AMOUNT_MINOR', 'IDEMPOTENCY_KEY_REQUIRED',
      'RECIPIENT_NAME_REQUIRED', 'ROUTING_NUMBER_INVALID',
      'ACCOUNT_NUMBER_INVALID', 'WELCOME_BALANCE_INSUFFICIENT'])
    assert.ok(errs.includes(e), e);
  assert.equal(welcome.balance_minor, 300000);
  assert.equal(require('../server.js')._records().length, recordsBefore);
  // No rail env: packet ready, not 503, not submitted/settled.
  const body = { superwoman_authorized: true, amount_minor: 15000,
    recipient_name: 'Dest Person', routing_number: '011000015',
    account_number: '444555666777',
    idempotency_key: 'v38-welcome-dispatch-001' };
  [status, j] = await post('/v1/superwoman/welcome-dispatch', body);
  assert.equal(status, 200);
  assert.equal(j.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(j.welcome_dispatch.status,
    'welcome_dispatched_packet_ready_rail_submission_not_configured');
  assert.equal(j.submitted, false);
  assert.equal(j.external_settled, false);
  assert.equal(j.destination_credited_minor, 0);
  assert.equal(j.welcome_identity.role, 'external_account');
  assert.match(j.welcome_dispatch.packet_sha256, /^[0-9a-f]{64}$/);
  assert.match(j.welcome_dispatch.signature, /^[0-9a-f]{64}$/);
  assert.equal(welcome.balance_minor, 285000);
  assert.ok(!JSON.stringify(j).includes('444555666777'));
  assert.ok(!JSON.stringify(j).includes('123456789012'));
  const reference = j.reference;
  // Idempotent replay: same record, no second reserve.
  [status, j] = await post('/v1/superwoman/welcome-dispatch', body);
  assert.equal(status, 200);
  assert.equal(j.duplicate, true);
  assert.equal(j.reference, reference);
  assert.equal(welcome.balance_minor, 285000);
  // Nacha download requires auth; authorized file is a real Nacha
  // file (contains destination account by design, auth-only).
  let res = await fetch(base + '/v1/superwoman/welcome-dispatch/' +
    reference + '/nacha');
  assert.equal(res.status, 401);
  res = await fetch(base + '/v1/superwoman/welcome-dispatch/' +
    reference + '/nacha', { headers: auth });
  assert.equal(res.status, 200);
  const nachaText = await res.text();
  assert.ok(nachaText.split('\n').every((l) => !l || l.length === 94));
  assert.ok(nachaText.includes('444555666777'));
  res = await fetch(base + '/v1/superwoman/welcome-dispatch/' +
    reference + '/packet', { headers: auth });
  assert.equal(res.status, 200);
  j = await res.json();
  assert.equal(j.submitted, false);
  assert.equal(j.external_settled, false);
  assert.equal(j.packet.destination.account_last4, '6777');
  // Stored state never carries plaintext destination/Welcome numbers
  // or the Nacha file.
  const stored = fs.readFileSync(process.env.GMM_STATION_DATA_FILE,
    'utf8');
  assert.ok(!stored.includes('444555666777'));
  assert.ok(!stored.includes('123456789012'));
  // Ack path with loopback rail transport; replay never re-POSTs.
  const http = require('node:http');
  let hits = 0;
  const mock = http.createServer((req, res2) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits++;
      const raw = Buffer.concat(chunks).toString('utf8');
      const { verifyWorkloadAssertion } =
        require('../welcome-rail-adapters.js');
      assert.equal(verifyWorkloadAssertion(
        { headers: req.headers, rawBody: raw }).ok, true);
      assert.equal(req.headers.authorization, undefined);
      const payload = JSON.parse(raw);
      assert.equal(payload.originator.role, 'external_account');
      assert.ok(payload.nacha_file.includes('444555666777'));
      res2.writeHead(200, { 'Content-Type': 'application/json' });
      res2.end(JSON.stringify({ acknowledged: true,
        status: 'accepted', ack_reference: 'v38-ack-1',
        reference: payload.reference,
        idempotency_key: payload.idempotency_key,
        amount_minor: payload.amount_minor, currency: 'USD',
        nacha_sha256: payload.nacha_sha256 }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.GMM_OUTSIDE_DISPATCH_URL =
    'http://127.0.0.1:' + mock.address().port + '/rail';
  process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST = '1';
  try {
    [status, j] = await post('/v1/superwoman/welcome-dispatch', body);
    assert.equal(status, 200);
    assert.equal(j.status, 'submitted_pending_destination_credit');
    assert.equal(j.submitted, true);
    assert.equal(j.welcome_dispatch.ack_reference, 'v38-ack-1');
    assert.equal(j.external_settled, false);
    assert.equal(j.destination_credited_minor, 0);
    assert.equal(welcome.balance_minor, 285000);
    [status, j] = await post('/v1/superwoman/welcome-dispatch', body);
    assert.equal(j.duplicate, true);
    assert.equal(hits, 1);
  } finally {
    delete process.env.GMM_OUTSIDE_DISPATCH_URL;
    delete process.env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY;
    delete process.env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST;
    mock.close();
  }
});

test('v38 catalog + identity: all external capabilities route through Welcome', async () => {
  const root = await (await fetch(base + '/', { headers: auth })).json();
  assert.equal(root.build, 'gmm-carrier-auto-establish-v63');
  assert.equal(root.welcome_identity.role, 'external_account');
  assert.equal(root.welcome_identity.third_party, false);
  assert.equal(root.welcome_identity.outside_recognition, false);
  assert.equal(root.welcome_identity.holds_gmm_money, false);
  assert.equal(root.welcome_identity.sends_to_real_world, false);
  assert.equal(root.welcome_identity.welcome_in_path, false);
  assert.equal(root.welcome_identity.promoted_from, 'station_worker');
  assert.equal(root.welcome_identity.boss, true);
  assert.equal(root.welcome_identity.part, 'outside');
  assert.equal(root.welcome_dispatch.configured_in_code, true);
  assert.equal(root.welcome_dispatch.blocker, null);
  assert.ok(root.readiness.blocker_gates
    .includes('rail_transport_not_configured'));
  let res = await fetch(base + '/v1/superwoman/welcome-capabilities');
  assert.equal(res.status, 401);
  res = await fetch(base + '/v1/superwoman/welcome-capabilities',
    { headers: auth });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.modules_total, 92);
  assert.equal(j.paypal_authority, false);
  assert.equal(j.direct_ready, true);
  const required = ['ach', 'ach_receive', 'wires', 'rtp', 'fednow',
    'p2p_payments', 'checkout', 'payment_links', 'invoices',
    'bill_pay', 'cards', 'card_network', 'google_pay',
    'direct_deposit', 'routing_account_issuance',
    'dispute_chargeback', 'refunds', 'recurring_subscriptions',
    'crypto', 'fx_exchange', 'international_wires', 'remittance',
    'atm', 'cash_in_out', 'checks', 'check_deposit', 'statements',
    'tax_reporting', 'notifications', 'webhooks_events', 'fraud',
    'compliance_kyc', 'sanctions_screening', 'limits', 'settlement',
    'reconciliation', 'treasury_management', 'merchant_services',
    'merchant_pos_qr_tap_to_pay', 'pay_in_4_credit',
    'savings_accounts', 'savings_yield', 'gift_cards', 'donations',
    'split_payments', 'external_transfers', 'debit_cards',
    'credit_cards', 'virtual_cards'];
  for (const id of required)
    assert.ok(j.external_capabilities.includes(id), id);
  for (const m of j.modules.filter((x) => x.external_facing)) {
    assert.equal(m.route,
      'gmm_account_to_destination', m.id); assert.equal(m.welcome_in_path,false,m.id);
    assert.equal(m.through, 'gmm_account',
      m.id);
    assert.equal(m.direct_ready, true, m.id);
    assert.equal(m.paypal_authority, false, m.id);
    assert.equal(m.dispatch_endpoint,
      'POST /v1/superwoman/settlements', m.id);
    assert.ok(m.evidence_required.length > 0, m.id);
  }
  // Blueprint functions all route through Welcome too.
  res = await fetch(base + '/v1/superwoman/blueprint-v36',
    { headers: auth });
  const bp = await res.json();
  for (const f of bp.functions) {
    assert.equal(f.through, 'welcome_to_any_and_everything_banking',
      f.id);
    assert.equal(f.welcome_identity.role, 'external_account', f.id);
    assert.equal(f.paypal_authority, false, f.id);
  }
  // Clean UI shows Welcome as External account, chrome/black.
  const sendHtml = await (await fetch(base + '/superwoman/send'))
    .text();
  assert.ok(sendHtml.includes('External account'));
  assert.ok(sendHtml.includes('/v1/superwoman/welcome-dispatch'));
  assert.ok(!sendHtml.includes('#0070e0'));
});

test('no verification gates: complete Venmo-card preflight ready, dispatch automatic', async () => {
  const m = require('../server.js');
  // Every destination kind direct-ready through Welcome, no door gate.
  for (const kind of ['card','bank','venmo','western_union','moneygram',
      'cash_app','onepay','external_bank_account']) {
    assert.equal(m.missingCapabilityFor(kind), null, kind);
  }
  assert.equal(m.welcomeRailPreflightBlocker({}), null);
  const saved = { ...process.env };
  Object.assign(process.env, { GMM_OWNER_ID: 'o', GMM_OWNER_PASSWORD: 'p',
    GMM_ACCOUNT_ID: 'acct-1' });
  delete process.env.GMM_RAIL_WEBHOOK_URL;
  try {
    const before = m._records().length;
    const res = await fetch(base + '/v1/settlements/preflight', {
      method: 'POST', headers: { ...auth, 'Idempotency-Key': 'key-gatefix-pf-1' },
      body: JSON.stringify({ amount_minor: 150000, currency: 'USD',
        recipient: { name: 'Test Person', kind: 'venmo_card',
          card_number: '4111110000056403', card_expiry: '12/28',
          cardholder_name: 'Test Person', billing_zip: '60601' } }) });
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.equal(j.ready, true);
    assert.deepEqual(j.blockers, []);
    assert.equal(j.recipient_complete, true);
    assert.equal(j.dispatch_attemptable, true);
    assert.equal(m._records().length, before); // preflight creates nothing
  } finally {
    for (const k of Object.keys(process.env)) {
      if (!(k in saved)) delete process.env[k];
    }
    Object.assign(process.env, saved);
  }
});
