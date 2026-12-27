'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { decryptMlePayload, encryptMlePayload, mleConfig } =
  require('../visa-mle.js');
const {
  DECLINE_CODES, declineCodeFor, loadProductionCredentials,
  twoWaySslClientConfig, buildTwoWaySslAgent,
  mapVisaNetMessage, mapVisaNetResponse, messageFingerprint,
  replayCheck, buildClearingRecord, recordClearing,
  tokenizationConfig, provisionToken, setTokenStatus,
  setCardPin, verifyCardPin, outsideStoreReadiness,
} = require('../outside-store-spending.js');
const { handleVisaCallback } = require('../visa-callbacks.js');
const { issueVirtualCard } = require('../card-issuing.js');

function rsaPair() {
  return crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
}
function pem(key, type) {
  return key.export({ type, format: 'pem' });
}
/* Self-signed cert for credential-loader tests; null when openssl
 * is unavailable (assertions using it are skipped then). */
function selfSigned() {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-cert-'));
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048',
      '-keyout', keyPath, '-out', certPath, '-days', '365',
      '-nodes', '-subj', '/CN=gmm-test'], { stdio: 'ignore' });
    return { key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8') };
  } catch { return null; }
}

test('MLE JWE encrypt/decrypt round trip, plain failures', () => {
  const { publicKey, privateKey } = rsaPair();
  const env = {
    GMM_VISA_MLE_KEY_ID: 'kid-1',
    GMM_VISA_MLE_PRIVATE_KEY_PEM: pem(privateKey, 'pkcs8'),
    GMM_VISA_MLE_SERVER_CERT_PEM: pem(publicKey, 'spki'),
  };
  const enc = encryptMlePayload({ amount: 12.5, reference: 'r1' }, env);
  assert.strictEqual(enc.ok, true);
  assert.strictEqual(enc.jwe.split('.').length, 5);
  const dec = decryptMlePayload(enc.jwe, env);
  assert.strictEqual(dec.ok, true);
  assert.deepStrictEqual(dec.payload, { amount: 12.5, reference: 'r1' });
  // No key material: plain failure, never a guess.
  assert.deepStrictEqual(decryptMlePayload(enc.jwe, {}),
    { ok: false, error: 'MLE_NOT_CONFIGURED' });
  assert.deepStrictEqual(encryptMlePayload({}, {}),
    { ok: false, error: 'MLE_NOT_CONFIGURED' });
  // Tampered ciphertext and wrong key id fail plain.
  const parts = enc.jwe.split('.');
  parts[3] = Buffer.from('tampered!!').toString('base64url');
  assert.strictEqual(decryptMlePayload(parts.join('.'), env).ok, false);
  assert.strictEqual(decryptMlePayload(enc.jwe,
    { ...env, GMM_VISA_MLE_KEY_ID: 'other' }).error,
    'MLE_KEY_ID_MISMATCH');
  assert.strictEqual(mleConfig(env).decrypt_ready, true);
  assert.strictEqual(mleConfig({}).secrets_in_code, false);
});

test('VisaNet adapter maps message and response, drops PAN/PIN', () => {
  const mapped = mapVisaNetMessage('purchases', {
    transaction_id: 'txn-1', amount: '25.00', currency: 'USD',
    card_number: '4123456789012349', pin_block: 'SECRET-BLOCK',
    merchant_name: 'Store', mcc: '5411', entry_mode: 'chip',
  }, {});
  assert.strictEqual(mapped.reference, 'txn-1');
  assert.strictEqual(mapped.amount_minor, 2500);
  assert.strictEqual(mapped.card_last4, '2349');
  assert.strictEqual(mapped.merchant.mcc, '5411');
  assert.strictEqual(mapped.pin_block_present, true);
  assert.ok(!JSON.stringify(mapped).includes('4123456789012349'));
  assert.ok(!JSON.stringify(mapped).includes('SECRET-BLOCK'));
  const resp = mapVisaNetResponse('purchases', {
    approved: false, response_code: '51',
    decline_reason: 'insufficient_funds', reference: 'txn-1',
    amount_minor: 2500, card_last4: '2349' });
  assert.strictEqual(resp.responseCode, '51');
  assert.strictEqual(resp.approved, false);
  assert.strictEqual(declineCodeFor('card_frozen'), '62');
  assert.strictEqual(declineCodeFor('incorrect_pin'), '55');
  assert.strictEqual(DECLINE_CODES['00'], 'approved');
  assert.notStrictEqual(messageFingerprint(mapped),
    messageFingerprint({ ...mapped, amount_minor: 2600 }));
});

test('replay window refuses stale timestamps', () => {
  const now = 1800000000;
  assert.strictEqual(replayCheck({}, now).ok, true);
  assert.strictEqual(
    replayCheck({ 'x-visa-timestamp': String(now - 60) }, now).ok,
    true);
  assert.strictEqual(
    replayCheck({ 'x-visa-timestamp': String(now - 3600) }, now)
      .error, 'TIMESTAMP_OUTSIDE_REPLAY_WINDOW');
});

test('clearing record balanced, idempotent, interchange not invented',
  () => {
    const mapped = mapVisaNetMessage('purchases', {
      transaction_id: 'txn-2', amount_minor: 1000,
      card_last4: '2349', merchant_name: 'Store' }, {});
    const record = buildClearingRecord({ mapped,
      enginePayload: { approved: true, amount_minor: 1000,
        direction: 'debit', authorization_code: 'ABC123',
        response_code: '00' },
      checkingId: 'checking', clearingId: 'visa-clearing' });
    assert.strictEqual(record.status, 'captured');
    assert.strictEqual(record.journal_balanced, true);
    assert.strictEqual(
      record.journal.reduce((s, j) => s + j.debit_minor, 0),
      record.journal.reduce((s, j) => s + j.credit_minor, 0));
    assert.strictEqual(record.settlement.interchange_minor, null);
    assert.strictEqual(record.settlement.status,
      'pending_visa_clearing_file');
    const store = [];
    assert.strictEqual(recordClearing(store, record).duplicate, false);
    assert.strictEqual(recordClearing(store, record).duplicate, true);
    assert.strictEqual(store.length, 1);
    assert.strictEqual(buildClearingRecord({ mapped,
      enginePayload: { approved: false, amount_minor: 1000 },
      checkingId: 'c', clearingId: 'v' }), null);
  });

test('credential loader validates PEMs, never echoes values', () => {
  const empty = loadProductionCredentials({});
  assert.strictEqual(empty.production_credentials_complete, false);
  assert.ok(empty.production_credentials_missing
    .includes('GMM_VISA_ENVIRONMENT=production'));
  const junk = loadProductionCredentials({
    GMM_VISA_ENVIRONMENT: 'production',
    GMM_VISA_MLE_KEY_ID: 'k',
    GMM_VISA_MLE_PRIVATE_KEY_PEM: 'not-a-key',
    GMM_VISA_MLE_SERVER_CERT_PEM: 'not-a-cert',
    GMM_VISA_TWO_WAY_SSL_CERT_PEM: 'not-a-cert',
    GMM_VISA_TWO_WAY_SSL_KEY_PEM: 'not-a-key',
  });
  assert.strictEqual(junk.production_credentials_complete, false);
  assert.ok(!JSON.stringify(junk).includes('not-a-key'));
  const pair = selfSigned();
  if (pair) {
    const good = loadProductionCredentials({
      GMM_VISA_ENVIRONMENT: 'production',
      GMM_VISA_MLE_KEY_ID: 'k',
      GMM_VISA_MLE_PRIVATE_KEY_PEM: pair.key,
      GMM_VISA_MLE_CLIENT_CERT_PEM: pair.cert,
      GMM_VISA_MLE_SERVER_CERT_PEM: pair.cert,
      GMM_VISA_TWO_WAY_SSL_CERT_PEM: pair.cert,
      GMM_VISA_TWO_WAY_SSL_KEY_PEM: pair.key,
    });
    assert.strictEqual(good.production_credentials_complete, true);
    assert.strictEqual(good.slots.mle_cert_key_pair_matches, true);
    assert.strictEqual(good.slots.two_way_ssl_pair_matches, true);
    assert.ok(!JSON.stringify(good).includes('PRIVATE KEY'));
    const sslEnv = {
      GMM_VISA_TWO_WAY_SSL_CERT_PEM: pair.cert,
      GMM_VISA_TWO_WAY_SSL_KEY_PEM: pair.key,
    };
    assert.strictEqual(twoWaySslClientConfig(sslEnv).ready, true);
    assert.strictEqual(buildTwoWaySslAgent(sslEnv).ok, true);
    const other = rsaPair();
    const mismatched = {
      GMM_VISA_TWO_WAY_SSL_CERT_PEM: pair.cert,
      GMM_VISA_TWO_WAY_SSL_KEY_PEM: pem(other.privateKey, 'pkcs8'),
    };
    assert.strictEqual(
      twoWaySslClientConfig(mismatched).pair_matches, false);
    assert.strictEqual(buildTwoWaySslAgent(mismatched).ok, false);
  }
  assert.strictEqual(buildTwoWaySslAgent({}).error,
    'TWO_WAY_SSL_NOT_CONFIGURED');
});

test('readiness names exact Visa-assigned missing items', () => {
  const r = outsideStoreReadiness({ env: {}, cards: [] });
  assert.strictEqual(r.builder_side_complete, true);
  assert.deepStrictEqual(r.missing_visa_assigned, [
    'visa_assigned_bin', 'visa_bid',
    'issuer_authorization_reference', 'production_credentials',
    'google_pay_issuer_id',
  ]);
  assert.strictEqual(r.spendable_in_outside_stores, false);
  assert.strictEqual(
    r.stand_in_cards_spendable_in_outside_stores, false);
  assert.strictEqual(r.bin.bin_assigned, false);
  assert.strictEqual(
    r.components.visanet_message_adapter.events.length, 7);
  assert.strictEqual(
    r.components.message_level_encryption.ready, true);
  assert.strictEqual(r.production_swap.rebuild_required, false);
});

test('tokenization refuses caller-supplied token references without issuer proof', () => {
  const cards = [{ id: 'card-1', card_last4: '1234' }];
  const tokens = [];
  const refused = provisionToken({ tokens, cards,
    body: { card_id: 'card-1', token_reference: 'tok-ref-1' }, env: {} });
  assert.strictEqual(refused.http, 503);
  assert.strictEqual(refused.payload.error, 'ISSUER_NETWORK_TOKENIZATION_NOT_CONNECTED');
  assert.strictEqual(tokens.length, 0);
  const panToken = provisionToken({ tokens, cards,
    body: { card_id: 'card-1', token_reference: '4123456789012349' }, env: {} });
  assert.strictEqual(panToken.http, 503);
  assert.strictEqual(tokens.length, 0);
  assert.strictEqual(tokenizationConfig({}).no_fake_token, true);
  assert.strictEqual(setTokenStatus({ tokens, id: 'x',
    status: 'suspended' }).http, 404);
});

test('four-digit PIN is cryptographically random, returned once, and stored only as a hash', () => {
  const cards = [{ id: 'card-1', card_last4: '9876' }];
  const id = 'card-1';
  assert.strictEqual(verifyCardPin({ cards,
    body: { card_id: id, pin: '1234' }, env: {} }).http, 409);
  const set = setCardPin({ cards, id, env: {} });
  assert.strictEqual(set.http, 200);
  const pin = set.payload.pin_once;
  assert.match(pin, /^\\d{4}$/);
  assert.strictEqual(set.payload.pin_length, 4);
  assert.strictEqual(set.payload.pin_stored_plaintext, false);
  assert.ok(!JSON.stringify(cards).includes(pin));
  assert.strictEqual(cards[0].pin.hash.length, 64);
  assert.strictEqual(verifyCardPin({ cards,
    body: { card_id: id, pin }, env: {} }).payload.response_code, '00');
  for (let i = 0; i < 3; i++) {
    verifyCardPin({ cards, body: { card_id: id, pin: '9999' }, env: {} });
  }
  const locked = verifyCardPin({ cards,
    body: { card_id: id, pin }, env: {} });
  assert.strictEqual(locked.payload.response_code, '75');
});

test('encrypted Visa callbacks cannot debit local balances without issuer auth', () => {
  const { publicKey, privateKey } = rsaPair();
  const env = {
    GMM_VISA_MLE_KEY_ID: 'kid-1',
    GMM_VISA_MLE_PRIVATE_KEY_PEM: pem(privateKey, 'pkcs8'),
    GMM_VISA_MLE_SERVER_CERT_PEM: pem(publicKey, 'spki'),
  };
  const checking = { id: 'checking', balance_minor: 100000 };
  const clearing = { id: 'visa-clearing', balance_minor: 0 };
  const store = [];
  const deps = { checking: () => checking,
    clearing: () => clearing, store, save: () => {}, env };
  const message = { transaction_id: 'enc-1', amount_minor: 5000,
    currency: 'USD', card_last4: '2349', merchant_name: 'Store' };
  const enc = encryptMlePayload(message, env);
  const first = handleVisaCallback('purchases',
    { encryptedData: enc.jwe }, {}, deps);
  assert.strictEqual(first.http, 503);
  assert.strictEqual(first.payload.error, 'VISA_CALLBACK_SECRET_NOT_CONFIGURED');
  assert.strictEqual(checking.balance_minor, 100000);
  assert.strictEqual(clearing.balance_minor, 0);
  assert.strictEqual(store.length, 0);
});

const { ensureCardProgram, provisionProgramCard,
  cardProgramLifecycle } = require('../card-lifecycle.js');
const { enrollmentView, recordIssuerEnrollmentStep,
  enrollCardholder, enrollAllCardholders, walletPushProvision,
  enrollmentTokenStatus } = require('../enrollment-architecture.js');

test('enrollment architecture: issuer record, four cardholders, ' +
  'wallet push slot, honest states', () => {
  const collections = {};
  const program = ensureCardProgram(collections);
  const cards = [];
  const tokens = [];
  // Issuer enrollment record exists, steps pending, no fake claim.
  let view = enrollmentView({ program, cards, tokens, env: {} });
  assert.strictEqual(view.enrollment_architecture_ready, true);
  assert.strictEqual(view.issuer_enrollment.enrollment_record,
    'created');
  assert.strictEqual(view.issuer_enrollment.status,
    'enrollment_in_progress');
  assert.strictEqual(view.issuer_enrollment.enrolled_production,
    false);
  assert.strictEqual(view.cardholder_enrollment.enrolled_count, 0);
  // Recording a filing never marks Visa approval.
  const recorded = recordIssuerEnrollmentStep({ program,
    body: { step: 'business_entity_information',
      reference: 'submitted' }, env: {} });
  assert.strictEqual(recorded.http, 200);
  const step = recorded.payload.issuer_enrollment.steps
    .find((s) => s.id === 'business_entity_information');
  assert.strictEqual(step.status, 'submitted');
  // Enroll before provisioning is refused plain.
  assert.strictEqual(enrollCardholder({ program, cards,
    body: { slot: 1 }, env: {} }).http, 409);
  // No cardholder can be enrolled before an issuer creates a real card.
  for (let slot = 1; slot <= 4; slot++) {
    const p = provisionProgramCard({ program, cards,
      body: { slot, cardholder_name: 'GMM Cardholder' }, env: {} });
    assert.strictEqual(p.http, 503);
  }
  const all = enrollAllCardholders({ program, cards, body: {}, env: {} });
  assert.strictEqual(all.http, 200);
  view = enrollmentView({ program, cards, tokens, env: {} });
  assert.strictEqual(view.cardholder_enrollment.enrolled_count, 0);
  assert.strictEqual(view.wallet_enrollment.enrolled_count, 0);
  assert.strictEqual(view.wallet_enrollment.no_fake_token, true);
  const lc = cardProgramLifecycle({ program, cards, env: {} });
  assert.strictEqual(lc.enrollment.cardholder_enrollment.enrolled_count, 0);
  const readiness = outsideStoreReadiness({ env: {}, cards,
    program, enrollment: view });
  assert.strictEqual(readiness.spendable_in_outside_stores, false);
  // Push provisioning remains blocked because no issuer card exists.
  const push = walletPushProvision({ program, cards, tokens,
    body: { slot: 1 }, env: {} });
  assert.strictEqual(push.http, 409);
  assert.strictEqual(tokens.length, 0);
  const pushToken = walletPushProvision({ program, cards, tokens,
    body: { slot: 1, token_reference: 'tok-ref-1' }, env: {} });
  assert.strictEqual(pushToken.http, 409);
  assert.strictEqual(tokens.length, 0);
  // Token lifecycle verbs map plainly; unknown token 404.
  assert.strictEqual(enrollmentTokenStatus({ program, cards,
    tokens, id: 'nope', status: 'suspend', env: {} }).http, 404);
});

const { cardControlsConfig, openDispute, setDisputeStatus,
  fraudGate, threeDsAuthenticate } = require('../card-controls.js');

test('card controls: disputes, fraud gate, 3DS slot, honest', () => {
  const disputes = [];
  const clearing = [{ id: 'clr_1', reference: 'txn-9',
    card_last4: '2349' }];
  const opened = openDispute({ disputes, clearing,
    body: { reference: 'txn-9', category: '13',
      amount_minor: 2500, reason: 'goods not received' },
    env: {} });
  assert.strictEqual(opened.http, 201);
  assert.strictEqual(opened.payload.dispute.clearing_record_id,
    'clr_1');
  assert.strictEqual(
    opened.payload.dispute.provisional_credit.status, 'not_issued');
  const dup = openDispute({ disputes, clearing,
    body: { reference: 'txn-9', category: '13',
      amount_minor: 2500 }, env: {} });
  assert.strictEqual(dup.payload.duplicate, true);
  assert.strictEqual(disputes.length, 1);
  const moved = setDisputeStatus({ disputes,
    id: opened.payload.dispute.id,
    body: { status: 'representment',
      evidence_received: ['clearing_record'] } });
  assert.strictEqual(moved.payload.dispute.status, 'representment');
  assert.strictEqual(moved.payload.dispute.evidence
    .find((e) => e.item === 'clearing_record').received, true);

  // Fraud defaults never block ordinary spending.
  const mapped = mapVisaNetMessage('purchases', {
    transaction_id: 'f1', amount_minor: 1000, card_last4: '2349',
    merchant_name: 'Store', mcc: '5411' }, {});
  assert.strictEqual(fraudGate({ history: [], mapped, env: {} }),
    null);
  assert.strictEqual(fraudGate({ history: [], mapped,
    env: { GMM_FRAUD_BLOCKED_MCCS: '5411' } }).response_code, '62');
  const now = Date.now();
  const history = Array.from({ length: 20 }, (_, i) => ({
    card_last4: '2349', response: { approved: true },
    at: new Date(now - i * 1000).toISOString() }));
  assert.strictEqual(fraudGate({ history, mapped, env: {},
    nowMs: now }).response_code, '65');

  // 3DS: frictionless below threshold, challenge at/above, no
  // faked authentication value without a configured ACS.
  const cards = [{ id: 'card-1', card_last4: '1234', status: 'pending' }];
  const records = [];
  const low = threeDsAuthenticate({ records, cards,
    body: { card_id: 'card-1', amount_minor: 500, reference: '3ds-1' }, env: {} });
  assert.strictEqual(low.payload.three_ds.flow, 'frictionless');
  assert.strictEqual(low.payload.three_ds.status,
    'slot_ready_acs_not_configured');
  assert.strictEqual(low.payload.three_ds.authentication_value, null);
  const high = threeDsAuthenticate({ records, cards,
    body: { card_id: 'card-1', amount_minor: 50000, reference: '3ds-2' }, env: {} });
  assert.strictEqual(high.payload.three_ds.flow, 'challenge');

  const controls = cardControlsConfig({});
  assert.strictEqual(controls.disputes_chargebacks.slot, 'ready');
  assert.strictEqual(controls.fraud_controls.slot, 'ready');
  assert.strictEqual(controls.three_d_secure.slot, 'ready');
  const readiness = outsideStoreReadiness({ env: {}, cards: [] });
  assert.strictEqual(readiness.components.card_controls
    .architecture, 'gmm_card_controls');
  assert.strictEqual(readiness.spendable_in_outside_stores, false);
});
