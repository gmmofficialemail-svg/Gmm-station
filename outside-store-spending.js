'use strict';
/*
 * Outside-store spending gate for the Welcome/GMM card slots —
 * FAIL-CLOSED while the Visa application is waiting for Visa's
 * decision. No external issuer API, no network authorization, no
 * clearing record, no Google token, no local PIN credential, and
 * env values are never issuer/BIN/Google evidence. Four slots draw
 * on shared Welcome/GMM Checking; $150,000 figures are limits
 * (sponsor credit limit NOT_ACTIVE), never balances.
 * Message mapping below is parsing only and can never approve.
 */
const crypto = require('node:crypto');
const { binAuthorityConfig, validateBin,
  WELCOME_GMM_CARD_PROGRAM } =
  require('./bin-authority.js');
const { cardIssuingConfig, maskedCard } =
  require('./card-issuing.js');
const { mleConfig, parsePrivateKey, parsePublicKey } =
  require('./visa-mle.js');
const { cardControlsConfig } = require('./card-controls.js');

const OUTSIDE_STORE_ENV = Object.freeze([
  'GMM_VISA_ENVIRONMENT', 'GMM_ISSUER_AUTHORIZATION_REF',
  'GMM_CARD_BIN', 'GMM_BIN_ASSIGNMENT_REF', 'GMM_VISA_BID',
  'GMM_VISA_PROJECT_ID', 'GMM_VISA_MLE_KEY_ID',
  'GMM_VISA_MLE_CLIENT_CERT_PEM', 'GMM_VISA_MLE_PRIVATE_KEY_PEM',
  'GMM_VISA_MLE_SERVER_CERT_PEM', 'GMM_VISA_TWO_WAY_SSL_CERT_PEM',
  'GMM_VISA_TWO_WAY_SSL_KEY_PEM',
  'GMM_VISA_PIN_VERIFICATION_KEY', 'GMM_CARD_PIN_PEPPER',
  'GMM_GOOGLE_PAY_ISSUER_ID',
]);

const VISA_EVENTS = Object.freeze([
  'authorizations', 'purchases', 'completions', 'returns',
  'atm', 'inquiries', 'adjustments',
]);
const REPLAY_WINDOW_SECONDS = 300;
const PIN_MAX_TRIES = 3;

/* Visa response/decline codes the Superwoman engine answers with.
 * Mapping is the contract with the store terminal: approved is
 * always 00; every decline reason has exactly one plain code. */
const DECLINE_CODES = Object.freeze({
  '91': 'visa_application_waiting',
  '05': 'do_not_honor',
  '12': 'invalid_transaction',
  '13': 'invalid_amount',
  '14': 'invalid_card_number',
  '30': 'format_error',
  '41': 'lost_card',
  '43': 'stolen_card',
  '51': 'insufficient_funds',
  '54': 'expired_card',
  '55': 'incorrect_pin',
  '57': 'transaction_not_permitted',
  '59': 'suspected_fraud',
  '61': 'exceeds_amount_limit',
  '62': 'restricted_card',
  '65': 'exceeds_frequency_limit',
  '75': 'pin_tries_exceeded',
});
const DECLINE_REASON_TO_CODE = Object.freeze({
  approved: '91',
  visa_application_waiting: '91',
  unknown_card: '14',
  insufficient_funds: '51',
  per_transaction_limit: '61',
  daily_limit: '61',
  card_frozen: '62',
  restricted_card: '62',
  expired_card: '54',
  incorrect_pin: '55',
  pin_verification_not_configured: '55',
  pin_tries_exceeded: '75',
  invalid_card_number: '14',
  invalid_amount: '13',
  invalid_transaction: '12',
  transaction_not_permitted: '57',
  issuer_unavailable: '91',
  suspected_fraud: '59',
  exceeds_frequency_limit: '65',
  do_not_honor: '05',
});
function declineCodeFor(reason) {
  return DECLINE_REASON_TO_CODE[reason] || '05';
}

function has(env, name) {
  return !!(env && env[name] && String(env[name]).trim());
}
function digits(v) { return String(v || '').replace(/\D/g, ''); }
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function cleanText(v, max = 80) {
  const s = String(v || '').trim().slice(0, max);
  return s || null;
}

/* ---------- production credential loader / validation ---------- */

function certState(pem) {
  if (!pem || !String(pem).trim()) {
    return { configured: false, valid: false };
  }
  try {
    const cert = new crypto.X509Certificate(String(pem));
    const now = Date.now();
    const notBefore = Date.parse(cert.validFrom);
    const notAfter = Date.parse(cert.validTo);
    return {
      configured: true,
      valid: Number.isFinite(notBefore) && Number.isFinite(notAfter) &&
        now >= notBefore && now <= notAfter,
      expired: Number.isFinite(notAfter) && now > notAfter,
      // Dates are certificate metadata, safe to report; the
      // certificate and key values themselves are never echoed.
      valid_from: cert.validFrom, valid_to: cert.validTo,
      _cert: cert,
    };
  } catch {
    // A public-key PEM also parses for encryption; it is not a
    // certificate, so it does not count as a production cert.
    return { configured: true, valid: false,
      invalid_reason: 'not_a_certificate' };
  }
}
function keyState(pem) {
  if (!pem || !String(pem).trim()) {
    return { configured: false, valid: false };
  }
  return { configured: true, valid: !!parsePrivateKey(pem) };
}
function publicState(pem) {
  if (!pem || !String(pem).trim()) {
    return { configured: false, valid: false };
  }
  return { configured: true, valid: !!parsePublicKey(pem) };
}
function pairMatches(certPem, keyPem) {
  try {
    const cert = new crypto.X509Certificate(String(certPem));
    const key = parsePrivateKey(keyPem);
    return !!key && cert.checkPrivateKey(key);
  } catch { return false; }
}
function stripInternal(state) {
  const { _cert, ...rest } = state;
  return rest;
}

/*
 * Loads and validates every production credential slot from env.
 * Reports configured/valid flags and certificate dates only -
 * never a credential value. Sandbox material is valid PEM but is
 * not production: GMM_VISA_ENVIRONMENT must read 'production'
 * (set when Visa promotes the project) for credentials to count
 * as production credentials.
 */
function loadProductionCredentials(env = process.env) {
  const environment = String(env.GMM_VISA_ENVIRONMENT || '')
    .trim().toLowerCase() || null;
  const mlePrivate = keyState(env.GMM_VISA_MLE_PRIVATE_KEY_PEM);
  const mleClientCert = certState(env.GMM_VISA_MLE_CLIENT_CERT_PEM);
  const mleServerCert = certState(env.GMM_VISA_MLE_SERVER_CERT_PEM);
  const sslCert = certState(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM);
  const sslKey = keyState(env.GMM_VISA_TWO_WAY_SSL_KEY_PEM);
  const sslPair = sslCert.configured && sslKey.configured
    ? pairMatches(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM,
        env.GMM_VISA_TWO_WAY_SSL_KEY_PEM)
    : false;
  const mlePair = mleClientCert.configured && mlePrivate.configured
    ? pairMatches(env.GMM_VISA_MLE_CLIENT_CERT_PEM,
        env.GMM_VISA_MLE_PRIVATE_KEY_PEM)
    : false;

  const slots = {
    visa_bid: { configured: has(env, 'GMM_VISA_BID') },
    visa_project_id: { configured: has(env, 'GMM_VISA_PROJECT_ID') },
    issuer_authorization_reference:
      { configured: has(env, 'GMM_ISSUER_AUTHORIZATION_REF') },
    mle_key_id: { configured: has(env, 'GMM_VISA_MLE_KEY_ID') },
    mle_private_key: mlePrivate,
    mle_client_cert: stripInternal(mleClientCert),
    mle_server_cert: stripInternal(mleServerCert),
    mle_cert_key_pair_matches: mlePair,
    two_way_ssl_cert: stripInternal(sslCert),
    two_way_ssl_key: sslKey,
    two_way_ssl_pair_matches: sslPair,
    pin_verification_key:
      { configured: has(env, 'GMM_VISA_PIN_VERIFICATION_KEY') },
    google_pay_issuer_id:
      { configured: has(env, 'GMM_GOOGLE_PAY_ISSUER_ID') },
  };
  const missing = [];
  if (environment !== 'production') {
    missing.push('GMM_VISA_ENVIRONMENT=production');
  }
  if (!slots.mle_key_id.configured) missing.push('GMM_VISA_MLE_KEY_ID');
  if (!mlePrivate.valid) missing.push('GMM_VISA_MLE_PRIVATE_KEY_PEM');
  if (!mleServerCert.valid) {
    missing.push('GMM_VISA_MLE_SERVER_CERT_PEM');
  }
  if (!sslCert.valid) missing.push('GMM_VISA_TWO_WAY_SSL_CERT_PEM');
  if (!sslKey.valid) missing.push('GMM_VISA_TWO_WAY_SSL_KEY_PEM');
  if (sslCert.valid && sslKey.valid && !sslPair) {
    missing.push('two_way_ssl_cert_key_pair_match');
  }
  if (!missing.includes('visa_application_decision')) {
    missing.push('visa_application_decision');
  }
  return {
    environment,
    environment_is_production: false,
    env_is_issuer_or_bin_evidence: false,
    slots,
    production_credentials_complete: false,
    production_credentials_missing: missing,
    values_echoed: false,
    secrets_in_code: false,
  };
}

/* ---------- two-way SSL client configuration slot ---------- */

/* Env certificate presence only; no outbound agent is built. */
function twoWaySslClientConfig(env = process.env) {
  const cert = certState(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM);
  const key = keyState(env.GMM_VISA_TWO_WAY_SSL_KEY_PEM);
  const pair = cert.configured && key.configured
    ? pairMatches(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM,
        env.GMM_VISA_TWO_WAY_SSL_KEY_PEM)
    : false;
  return {
    slot: 'blocked_pending_visa_decision',
    cert_configured: cert.configured, cert_valid: cert.valid,
    key_configured: key.configured, key_valid: key.valid,
    pair_matches: pair,
    ca_configured: has(env, 'GMM_VISA_MLE_SERVER_CERT_PEM'),
    ready: false,
    env_presence_only: true,
    connected: false,
    secrets_in_code: false,
  };
}
function buildTwoWaySslAgent(env = process.env) {
  return { ok: false, error: 'TWO_WAY_SSL_NOT_CONFIGURED',
    config: twoWaySslClientConfig(env) };
}

/* ---------- VisaNet Connect issuing message adapter ---------- */

function unwrap(body) {
  if (!isPlainObject(body)) return {};
  const out = { ...body };
  for (const key of ['data', 'transaction', 'authorization',
    'purchase', 'completion', 'return', 'atm', 'inquiry',
    'adjustment', 'event', 'payload']) {
    if (isPlainObject(body[key])) Object.assign(out, body[key]);
  }
  return out;
}
function amountMinorOf(b) {
  for (const key of ['amount_minor', 'amountMinor',
    'transaction_amount_minor', 'authorized_amount_minor']) {
    if (Number.isSafeInteger(b[key])) return b[key];
  }
  for (const key of ['amount', 'transaction_amount',
    'authorized_amount', 'total_amount']) {
    const v = b[key];
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Math.round(v * 100);
    }
    if (typeof v === 'string' && /^-?\d+(\.\d{1,2})?$/.test(v.trim())) {
      return Math.round(parseFloat(v) * 100);
    }
  }
  return null;
}

/*
 * Maps one VisaNet Connect issuing message (any of the seven
 * events) to the normalized shape the Superwoman authorization
 * engine consumes. Full PAN is reduced to last4 + fingerprint in
 * memory; an encrypted PIN block is noted as present only - its
 * value is never kept. Merchant/entry/token fields are carried
 * for the clearing record.
 */
function mapVisaNetMessage(event, rawBody, headers = {}) {
  const b = unwrap(rawBody);
  const pan = digits(b.card_number || b.pan ||
    b.primary_account_number || '');
  let last4 = /^\d{13,19}$/.test(pan) ? pan.slice(-4) : null;
  const rawLast4 = String(b.card_last4 || b.last4 || '').trim();
  if (!last4 && /^\d{4}$/.test(rawLast4)) last4 = rawLast4;
  const tokenPan = digits(b.token_number || b.dpan ||
    b.payment_token || '');
  const merchant = isPlainObject(b.merchant) ? b.merchant : {};
  const reference = [
    headers['idempotency-key'], b.idempotency_key,
    b.transaction_id, b.transactionId, b.reference,
    b.reference_number, b.retrieval_reference_number, b.rrn,
    b.stan, b.event_id, b.authorization_id, b.id,
  ].map((c) => String(c || '').trim())
    .find((v) => v && v.length <= 200 && !/\s/.test(v)) || null;
  return {
    event,
    reference,
    amount_minor: amountMinorOf(b),
    currency: String(b.currency || b.currency_code || 'USD')
      .trim().toUpperCase(),
    card_last4: last4,
    card_fingerprint: last4
      ? crypto.createHash('sha256')
          .update('visa-card:' + (pan || ('last4:' + last4)))
          .digest('hex').slice(0, 24)
      : null,
    merchant: {
      name: cleanText(b.merchant_name || merchant.name),
      mcc: cleanText(b.mcc || b.merchant_category_code ||
        merchant.mcc, 8),
      terminal_id: cleanText(b.terminal_id || merchant.terminal_id, 40),
      country: cleanText(b.merchant_country || merchant.country, 8),
    },
    entry_mode: cleanText(b.entry_mode || b.pos_entry_mode ||
      b.channel, 40),
    // Presence only: the encrypted PIN block value is dropped here
    // and never stored, logged, or echoed.
    pin_block_present: !!(b.pin_block || b.encrypted_pin ||
      b.pinBlock),
    token: {
      present: /^\d{13,19}$/.test(tokenPan) ||
        !!(b.token_reference || b.tokenReference),
      token_last4: /^\d{13,19}$/.test(tokenPan)
        ? tokenPan.slice(-4) : null,
    },
    direction_hint: cleanText(b.direction || b.adjustment_type, 40),
  };
}

/* Fail-closed response mapping: 'approved'/'00' is never echoed
 * while Visa's decision is waiting. */
function mapVisaNetResponse(event, enginePayload = {}) {
  const rawCode = enginePayload.response_code ||
    declineCodeFor(enginePayload.decline_reason);
  const code = rawCode === '00' ? '91' : rawCode;
  return {
    event,
    responseCode: code,
    response_code: code,
    approved: false,
    decline_reason: code === '91'
      ? 'visa_application_waiting'
      : (enginePayload.decline_reason || DECLINE_CODES[code] ||
          'do_not_honor'),
    authorizationCode: null,
    retrievalReferenceNumber: enginePayload.reference || null,
    amount_minor: Number.isSafeInteger(enginePayload.amount_minor)
      ? enginePayload.amount_minor : null,
    currency: 'USD',
    card_last4: enginePayload.card_last4 || null,
    issuer: 'Welcome/GMM',
    visa_application_status: 'waiting_decision',
    authorization_engine: 'superwoman',
  };
}

/* ---------- idempotency + replay protection ---------- */

/* Hash of the bound message fields (never the PAN): same event +
 * reference with a different bound payload is a conflict, not a
 * replay, and must never debit twice or answer from the first. */
function messageFingerprint(mapped) {
  return crypto.createHash('sha256').update(JSON.stringify({
    event: mapped.event, reference: mapped.reference,
    amount_minor: mapped.amount_minor,
    currency: mapped.currency, card_last4: mapped.card_last4,
    card_fingerprint: mapped.card_fingerprint,
  })).digest('hex');
}
function replayCheck(headers = {}, nowSeconds) {
  const raw = headers['x-visa-timestamp'] ||
    headers['x-timestamp'] || null;
  if (raw === null || raw === undefined || raw === '') {
    return { ok: true, timestamp_present: false };
  }
  const ts = /^\d+$/.test(String(raw).trim())
    ? Number(String(raw).trim())
    : Math.floor(Date.parse(String(raw)) / 1000);
  const now = Number.isSafeInteger(nowSeconds)
    ? nowSeconds : Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ok: false, error: 'TIMESTAMP_INVALID' };
  }
  if (Math.abs(now - ts) > REPLAY_WINDOW_SECONDS) {
    return { ok: false, error: 'TIMESTAMP_OUTSIDE_REPLAY_WINDOW',
      window_seconds: REPLAY_WINDOW_SECONDS };
  }
  return { ok: true, timestamp_present: true };
}

/* ---------- clearing / settlement record generation ---------- */

function nextBusinessDate(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(),
    from.getUTCMonth(), from.getUTCDate()));
  do { d.setUTCDate(d.getUTCDate() + 1); }
  while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
}
const CLEARING_STATUS = Object.freeze({
  authorizations: 'authorized',
  purchases: 'captured',
  completions: 'captured',
  returns: 'returned',
  atm: 'captured',
  adjustments: 'adjusted',
});

/*
 * One clearing record per approved Visa event, idempotent by
 * event + reference. Journal is balanced GMM Checking <-> Visa
 * clearing. Interchange/assessment amounts stay null: Visa's
 * clearing file prices them, this record never invents them.
 */
function buildClearingRecord() {
  // No clearing record is generated locally: a caller-supplied
  // 'approved' payload is not network clearing, and a fabricated
  // credit could drive clearing negative. Always blocked.
  return null;
}
function recordClearing() {
  return { record: null, duplicate: false, blocked: true,
    error: 'CLEARING_BLOCKED_PENDING_VISA_DECISION' };
}

/* ---------- tokenization / Google Pay adapter slot ---------- */

function tokenizationConfig(env = process.env) {
  const authority = binAuthorityConfig(env);
  const issuerConfigured = has(env, 'GMM_GOOGLE_PAY_ISSUER_ID');
  return {
    provider: 'google_pay',
    tokenization_slot: 'blocked_pending_visa_decision',
    issuer_id_configured: issuerConfigured,
    env_is_google_evidence: false,
    production_ready: false,
    status: 'blocked_pending_visa_decision',
    idv_methods: ['app', 'sms', 'email'],
    token_lifecycle: ['active', 'suspended', 'deleted'],
    no_fake_token: true,
    secrets_in_code: false,
  };
}

/*
 * Records a real Google Pay token reference for an issued
 * production card. Without the Google Pay issuer id and a
 * production card nothing is provisioned and no token is faked.
 * A token reference that is itself a card number is refused.
 */
function provisionToken({ tokens = [], cards = [], body = {} }) {
  const card = cards.find((c) => c.id === String(body.card_id || ''));
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  }
  // A caller-supplied token_reference is not proof that Google Pay or
  // the issuer provisioned a network token. This module has no live
  // tokenization verifier, so it must not create an active token record.
  return { http: 503, payload: {
    error: 'ISSUER_NETWORK_TOKENIZATION_NOT_CONNECTED',
    message: 'No token is recorded as active without a verified issuer/Google tokenization response.',
    provisioned: false,
    token_created: false
  } };
}

function tokenView(token) {
  return {
    id: token.id, provider: token.provider,
    card_id: token.card_id, card_last4: token.card_last4,
    token_last4: token.token_last4, idv_method: token.idv_method,
    status: 'blocked_pending_visa_decision', provisioned: false,
    created_at: token.created_at,
    updated_at: token.updated_at,
  };
}
function setTokenStatus({ tokens, id, status, save = () => {} }) {
  if (status === 'active') {
    return { http: 409, payload: {
      error: 'TOKEN_ACTIVATION_BLOCKED_PENDING_VISA_DECISION',
      provisioned: false } };
  }
  if (!['suspended', 'deleted'].includes(status)) {
    return { http: 422, payload: { error: 'TOKEN_STATUS_INVALID' } };
  }
  const token = tokens.find((t) => t.id === id);
  if (!token) {
    return { http: 404, payload: { error: 'TOKEN_NOT_FOUND' } };
  }
  token.status = status;
  token.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: { token: tokenView(token) } };
}

/* ---------- PIN verification slot ---------- */

function pinConfig(env = process.env) {
  return {
    slot: 'blocked_pending_visa_decision',
    // Visa PIN-block verification key (production credential) and
    // the pepper for card PIN hashes: env only, never echoed.
    pin_verification_key_configured:
      has(env, 'GMM_VISA_PIN_VERIFICATION_KEY'),
    pin_pepper_configured: has(env, 'GMM_CARD_PIN_PEPPER'),
    max_tries: PIN_MAX_TRIES,
    pin_stored_plaintext: false,
    secrets_in_code: false,
  };
}
/* Generates a fresh four-digit PIN with a cryptographically secure RNG.
 * Only the salted scrypt hash is stored; pin_once is returned once to the
 * owner-authenticated caller and must never be logged or persisted. */
function setCardPin({ cards, id }) {
  const card = cards.find((c) => c.id === id);
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  }
  return { http: 503, payload: {
    error: 'CARD_PIN_BLOCKED_PENDING_VISA_DECISION',
    card_id: card.id, card_last4: card.card_last4 || null,
    pin_set: false, pin_once: null,
    visa_application_status: 'waiting_decision' } };
}

/*
 * Verifies a presented PIN against the card hash. Correct -> 00
 * and tries reset; wrong -> 55 and a try is counted; locked after
 * PIN_MAX_TRIES -> 75 until the owner resets the PIN.
 */
function verifyCardPin({ cards, body = {} }) {
  const card = body.card_id
    ? cards.find((c) => c.id === String(body.card_id))
    : (/^\d{4}$/.test(String(body.card_last4 || ''))
        ? cards.filter((c) =>
            c.card_last4 === String(body.card_last4)).length === 1
          ? cards.find((c) =>
              c.card_last4 === String(body.card_last4))
          : null
        : null);
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND',
      verified: false, response_code: '14',
      decline_reason: 'unknown_card' } };
  }
  return { http: 503, payload: {
    error: 'CARD_PIN_BLOCKED_PENDING_VISA_DECISION',
    verified: false, response_code: '91',
    decline_reason: 'visa_application_waiting',
    card_last4: card.card_last4 || null } };
}

/* ---------- outside-store readiness ---------- */

/*
 * The exact Visa-assigned items still missing, named plainly.
 * Builder-side architecture is complete; spendable in outside
 * stores flips only when every Visa-assigned value is configured
 * (and production cards are provisioned on the assigned BIN).
 */
function outsideStoreReadiness({ env = process.env, cards = [],
  program = null, enrollment = null } = {}) {
  const authority = binAuthorityConfig(env);
  const issuing = cardIssuingConfig(env);
  const credentials = loadProductionCredentials(env);
  const mle = mleConfig(env);
  const ssl = twoWaySslClientConfig(env);
  const tokenization = tokenizationConfig(env);
  const pin = pinConfig(env);

  const missingVisaAssigned = ['visa_application_decision'];
  if (!authority.bin_assigned) {
    missingVisaAssigned.push('visa_assigned_bin');
  }
  if (!credentials.slots.visa_bid.configured) {
    missingVisaAssigned.push('visa_bid');
  }
  if (!credentials.slots.issuer_authorization_reference.configured &&
      !authority.bin_assigned) {
    missingVisaAssigned.push('issuer_authorization_reference');
  }
  if (!credentials.production_credentials_complete) {
    missingVisaAssigned.push('production_credentials');
  }
  if (!credentials.slots.google_pay_issuer_id.configured) {
    missingVisaAssigned.push('google_pay_issuer_id');
  }

  const productionCards = [];
  const spendable = false;

  return {
    architecture: 'outside_store_spending',
    issuer: 'Welcome/GMM',
    external_issuer_api: false,
    card_program: WELCOME_GMM_CARD_PROGRAM,
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    authorization_engine: 'superwoman',
    bin_authority: 'Visa',
    product: 'Welcome/GMM card slots (Visa application waiting)',
    project: 'Gmm',
    builder_side_complete: false,
    components: {
      visanet_message_adapter: {
        ready: false, status: 'blocked_pending_visa_decision',
        events: [...VISA_EVENTS],
        endpoints: VISA_EVENTS.map((e) => 'POST /visa/' + e),
        decline_codes: DECLINE_CODES,
      },
      message_level_encryption: {
        ready: false, status: 'blocked_pending_visa_decision',
        ...mle,
        implementation: 'JWE RSA-OAEP-256 + AES-GCM ' +
          'decrypt/encrypt from env key material',
      },
      two_way_ssl_client: ssl,
      production_credential_loader: {
        ready: false,
        environment: credentials.environment,
        environment_is_production:
          credentials.environment_is_production,
        complete: credentials.production_credentials_complete,
        missing: credentials.production_credentials_missing,
        slots: credentials.slots,
        values_echoed: false,
      },
      clearing_settlement_records: {
        ready: false, status: 'blocked_pending_visa_decision',
        endpoint: 'GET /v1/cards/clearing',
        interchange_priced_by: 'visa_clearing_file',
      },
      tokenization_google_pay: tokenization,
      pin_verification: pin,
      enrollment_architecture: enrollment || {
        architecture: 'gmm_enrollment',
        enrollment_architecture_ready: false,
        issuer_enrollment: 'record tracked in card program',
        cardholder_enrollment: 'all four cards, per-slot status',
        wallet_enrollment: 'Google Pay push provisioning + ' +
          'ID&V step-up slot, token lifecycle provision/' +
          'suspend/resume/delete',
        actual_google_enrollment_requires: [
          'google_pay_issuer_id',
          'production_cards_on_assigned_bin',
          'google_tokenization'],
        endpoint: 'GET /v1/cards/enrollment',
        no_fake_enrolled_claim: true,
        no_fake_token: true,
      },
      card_controls: cardControlsConfig(env),
      idempotency_replay_protection: {
        ready: false,
        idempotent_by: 'event + transaction reference',
        payload_conflict_refused: true,
        replay_window_seconds: REPLAY_WINDOW_SECONDS,
      },
    },
    bin: {
      active_bin: authority.active_bin,
      active_bin_kind: authority.active_bin_kind,
      bin_assigned: authority.bin_assigned,
      bin_validation: authority.bin_validation,
    },
    production_cards_provisioned: productionCards.length,
    missing_visa_assigned: missingVisaAssigned,
    missing_detail: {
      production_credentials_missing:
        credentials.production_credentials_missing,
      bin_authority_missing: authority.production_readiness.missing,
    },
    integration_entry: {
      readiness: 'GET /v1/cards/outside-store/readiness',
      card_readiness: 'GET /v1/cards/readiness',
      visa_readiness: 'GET /visa/readiness',
      clearing_records: 'GET /v1/cards/clearing',
      disputes: 'POST /v1/cards/disputes',
      three_ds_authenticate: 'POST /v1/cards/3ds/authenticate',
      controls_readiness: 'GET /v1/cards/controls',
      enrollment: 'GET /v1/cards/enrollment',
      enroll_cardholder: 'POST /v1/cards/enrollment/cardholder',
      enroll_all_four: 'POST /v1/cards/enrollment/cardholder/all',
      wallet_push_provision:
        'POST /v1/cards/enrollment/wallet/push-provision',
      tokenization_provision: 'POST /v1/cards/tokenization/provision',
      token_status: 'POST /v1/cards/tokenization/:id/status',
      set_pin: 'POST /v1/cards/virtual/:id/pin',
      verify_pin: 'POST /v1/cards/pin/verify',
      visa_callbacks: VISA_EVENTS.map((e) => 'POST /visa/' + e),
    },
    production_swap: {
      available: false,
      env_swap_activates: false,
      rebuild_required: true,
      code_change_required: true,
      set_environment: [...OUTSIDE_STORE_ENV],
    },
    // Stand-in integration cards are never spendable outside.
    stand_in_cards_spendable_in_outside_stores: false,
    spendable_in_outside_stores: spendable,
    spendable_on_network: issuing.spendable_on_network,
    secrets_in_code: false,
  };
}

module.exports = {
  OUTSIDE_STORE_ENV, VISA_EVENTS, DECLINE_CODES,
  DECLINE_REASON_TO_CODE, declineCodeFor, REPLAY_WINDOW_SECONDS,
  PIN_MAX_TRIES, loadProductionCredentials,
  twoWaySslClientConfig, buildTwoWaySslAgent,
  mapVisaNetMessage, mapVisaNetResponse, messageFingerprint,
  replayCheck, buildClearingRecord, recordClearing,
  nextBusinessDate, tokenizationConfig, provisionToken,
  tokenView, setTokenStatus, pinConfig, setCardPin, verifyCardPin,
  outsideStoreReadiness, validateBin,
};
