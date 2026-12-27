'use strict';
/*
 * Outside-store spending capability architecture (issuer: GMM;
 * authorization: Superwoman; BIN authority: Visa).
 *
 * Every builder-side piece for a GMM card to spend in outside
 * stores, so the only remaining items are values Visa assigns:
 *   - VisaNet Connect issuing message adapter: authorization /
 *     purchase / completion / return / ATM / inquiry / adjustment
 *     messages mapped to the Superwoman authorization engine and
 *     answers mapped back to Visa response fields
 *   - Message Level Encryption JWE decrypt/encrypt (visa-mle.js)
 *   - two-way SSL client configuration slot (outbound to Visa)
 *   - production credential loader/validation (env only)
 *   - clearing/settlement record generation (balanced journal,
 *     interchange left null until Visa's clearing file prices it)
 *   - tokenization / Google Pay provisioning adapter slot
 *   - PIN verification slot (scrypt hash, tries, lock; PIN itself
 *     is never stored, logged, or returned)
 *   - decline-code mapping, idempotency + replay protection
 *   - readiness naming the exact Visa-assigned items still missing
 *
 * Honesty: nothing here invents an assigned BIN, BID, issuer
 * authorization, production credential, or Google Pay issuer id,
 * and nothing claims a stand-in card is spendable in outside
 * stores. Production values swap in by environment configuration
 * only - no rebuild. Full PAN/CVV/PIN are never persisted or
 * logged; records keep last4 + fingerprint only.
 */
const crypto = require('node:crypto');
const https = require('node:https');
const { binAuthorityConfig, validateBin } =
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
  '00': 'approved',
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
  '91': 'issuer_unavailable',
});
const DECLINE_REASON_TO_CODE = Object.freeze({
  approved: '00',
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
  return {
    environment,
    environment_is_production: environment === 'production',
    slots,
    production_credentials_complete: missing.length === 0,
    production_credentials_missing: missing,
    values_echoed: false,
    secrets_in_code: false,
  };
}

/* ---------- two-way SSL client configuration slot ---------- */

/*
 * Outbound-to-Visa mTLS client slot. Builds an https.Agent from
 * the env certificate/key pair (Visa server cert as CA when set).
 * Plain failure when the pair is missing, invalid, or mismatched;
 * no connection is attempted here.
 */
function twoWaySslClientConfig(env = process.env) {
  const cert = certState(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM);
  const key = keyState(env.GMM_VISA_TWO_WAY_SSL_KEY_PEM);
  const pair = cert.configured && key.configured
    ? pairMatches(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM,
        env.GMM_VISA_TWO_WAY_SSL_KEY_PEM)
    : false;
  return {
    slot: 'ready',
    cert_configured: cert.configured, cert_valid: cert.valid,
    key_configured: key.configured, key_valid: key.valid,
    pair_matches: pair,
    ca_configured: has(env, 'GMM_VISA_MLE_SERVER_CERT_PEM'),
    ready: cert.valid && key.valid && pair,
    secrets_in_code: false,
  };
}
function buildTwoWaySslAgent(env = process.env) {
  const cfg = twoWaySslClientConfig(env);
  if (!cfg.ready) {
    return { ok: false, error: 'TWO_WAY_SSL_NOT_CONFIGURED',
      config: cfg };
  }
  const options = {
    cert: String(env.GMM_VISA_TWO_WAY_SSL_CERT_PEM),
    key: String(env.GMM_VISA_TWO_WAY_SSL_KEY_PEM),
    rejectUnauthorized: true,
    keepAlive: true,
  };
  if (has(env, 'GMM_VISA_MLE_SERVER_CERT_PEM')) {
    options.ca = String(env.GMM_VISA_MLE_SERVER_CERT_PEM);
  }
  return { ok: true, agent: new https.Agent(options), config: cfg };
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

/* Maps a Superwoman engine answer back to Visa response fields. */
function mapVisaNetResponse(event, enginePayload = {}) {
  const code = enginePayload.response_code ||
    declineCodeFor(enginePayload.decline_reason);
  return {
    event,
    responseCode: code,
    response_code: code,
    approved: code === '00',
    decline_reason: code === '00' ? null
      : (enginePayload.decline_reason || DECLINE_CODES[code] ||
          'do_not_honor'),
    authorizationCode: enginePayload.authorization_code || null,
    retrievalReferenceNumber: enginePayload.reference || null,
    amount_minor: Number.isSafeInteger(enginePayload.amount_minor)
      ? enginePayload.amount_minor : null,
    currency: 'USD',
    card_last4: enginePayload.card_last4 || null,
    issuer: 'GMM',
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
function buildClearingRecord({ mapped, enginePayload, checkingId,
  clearingId, at }) {
  if (!mapped || !enginePayload || !enginePayload.approved ||
      mapped.event === 'inquiries') {
    return null;
  }
  const amount = enginePayload.amount_minor;
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  const direction = enginePayload.direction === 'credit'
    ? 'credit' : 'debit';
  const journal = direction === 'debit'
    ? [{ account_id: checkingId, debit_minor: amount,
          credit_minor: 0 },
        { account_id: clearingId, debit_minor: 0,
          credit_minor: amount }]
    : [{ account_id: clearingId, debit_minor: amount,
          credit_minor: 0 },
        { account_id: checkingId, debit_minor: 0,
          credit_minor: amount }];
  const now = at || new Date().toISOString();
  return {
    id: 'clr_' + crypto.createHash('sha256')
      .update('gmm-clearing:' + mapped.event + ':' +
        mapped.reference).digest('hex').slice(0, 24),
    event: mapped.event,
    reference: mapped.reference,
    status: CLEARING_STATUS[mapped.event] || 'captured',
    direction,
    amount_minor: amount,
    currency: 'USD',
    card_last4: mapped.card_last4,
    card_fingerprint: mapped.card_fingerprint,
    merchant: mapped.merchant,
    entry_mode: mapped.entry_mode,
    token_present: mapped.token.present,
    authorization_code: enginePayload.authorization_code || null,
    response_code: enginePayload.response_code || '00',
    journal,
    journal_balanced: true,
    settlement: {
      batch_date: nextBusinessDate(new Date(now)),
      status: 'pending_visa_clearing_file',
      interchange_minor: null,
      assessment_minor: null,
      net_settlement_minor: null,
      note: 'Visa clearing file prices interchange and net ' +
        'settlement; nothing is invented here.',
    },
    issuer: 'GMM', authorization_engine: 'superwoman',
    created_at: now,
  };
}
function recordClearing(store, record, save = () => {}) {
  if (!record) return { record: null, duplicate: false };
  const prior = store.find((r) => r.id === record.id);
  if (prior) return { record: prior, duplicate: true };
  store.push(record);
  if (store.length > 5000) store.splice(0, store.length - 5000);
  save();
  return { record, duplicate: false };
}

/* ---------- tokenization / Google Pay adapter slot ---------- */

function tokenizationConfig(env = process.env) {
  const authority = binAuthorityConfig(env);
  const issuerConfigured = has(env, 'GMM_GOOGLE_PAY_ISSUER_ID');
  return {
    provider: 'google_pay',
    tokenization_slot: 'ready',
    issuer_id_configured: issuerConfigured,
    production_ready: authority.production_readiness.ready,
    status: issuerConfigured && authority.production_readiness.ready
      ? 'ready_to_provision'
      : 'slot_ready_visa_values_pending',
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
function provisionToken({ tokens, cards, body = {},
  env = process.env, save = () => {} }) {
  const cfg = tokenizationConfig(env);
  const card = cards.find((c) => c.id === String(body.card_id || ''));
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  }
  const tokenReference = String(body.token_reference || '').trim();
  if (!tokenReference || /\s/.test(tokenReference) ||
      tokenReference.length > 200 ||
      /^\d{13,19}$/.test(digits(tokenReference))) {
    return { http: 422, payload: {
      error: 'TOKEN_REFERENCE_INVALID',
      message: 'A Google token reference is required; it must ' +
        'not be a card number.' } };
  }
  if (!cfg.issuer_id_configured || !cfg.production_ready ||
      !card.bin_assigned) {
    return { http: 409, payload: {
      error: 'TOKENIZATION_NOT_LIVE',
      message: 'Tokenization slot is ready; provisioning records ' +
        'only with the Google Pay issuer id configured and a ' +
        'production card on the assigned BIN. Nothing provisioned.',
      missing_visa_assigned: outsideStoreReadiness({ env })
        .missing_visa_assigned } };
  }
  const prior = tokens.find((t) =>
    t.token_reference === tokenReference);
  if (prior) {
    return { http: 200, payload: { token: tokenView(prior),
      duplicate: true } };
  }
  const now = new Date().toISOString();
  const token = {
    id: 'tok_' + crypto.randomBytes(12).toString('hex'),
    provider: 'google_pay',
    card_id: card.id, card_last4: card.card_last4,
    token_reference: tokenReference,
    token_last4: /^\d{4}$/.test(String(body.token_last4 || ''))
      ? String(body.token_last4) : null,
    idv_method: ['app', 'sms', 'email'].includes(body.idv_method)
      ? body.idv_method : 'app',
    status: 'active',
    created_at: now, updated_at: now,
  };
  tokens.push(token);
  save();
  return { http: 201, payload: { token: tokenView(token),
    card: maskedCard(card, env) } };
}
function tokenView(token) {
  return {
    id: token.id, provider: token.provider,
    card_id: token.card_id, card_last4: token.card_last4,
    token_last4: token.token_last4, idv_method: token.idv_method,
    status: token.status, created_at: token.created_at,
    updated_at: token.updated_at,
  };
}
function setTokenStatus({ tokens, id, status, save = () => {} }) {
  if (!['active', 'suspended', 'deleted'].includes(status)) {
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
    slot: 'ready',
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
function hashPin(pin, salt, env) {
  const pepper = has(env, 'GMM_CARD_PIN_PEPPER')
    ? String(env.GMM_CARD_PIN_PEPPER) : '';
  return crypto.scryptSync(pepper + ':' + pin, salt, 32)
    .toString('hex');
}
/* Sets a card PIN (owner-authenticated route). Stores a salted
 * scrypt hash only; the PIN value is never kept or returned. */
function setCardPin({ cards, id, body = {}, env = process.env,
  save = () => {} }) {
  const card = cards.find((c) => c.id === id);
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  }
  const pin = String(body.pin || '');
  if (!/^\d{4,6}$/.test(pin)) {
    return { http: 422, payload: { error: 'PIN_INVALID',
      message: 'PIN is 4 to 6 digits.' } };
  }
  const salt = crypto.randomBytes(16).toString('hex');
  card.pin = { salt, hash: hashPin(pin, salt, env), tries: 0,
    locked: false, set_at: new Date().toISOString() };
  card.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: { card_id: card.id,
    card_last4: card.card_last4, pin_set: true,
    pin_stored_plaintext: false } };
}
/*
 * Verifies a presented PIN against the card hash. Correct -> 00
 * and tries reset; wrong -> 55 and a try is counted; locked after
 * PIN_MAX_TRIES -> 75 until the owner resets the PIN.
 */
function verifyCardPin({ cards, body = {}, env = process.env,
  save = () => {} }) {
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
      response_code: '14' } };
  }
  if (!card.pin || !card.pin.hash) {
    return { http: 409, payload: { error: 'PIN_NOT_SET',
      response_code: '55', card_last4: card.card_last4 } };
  }
  if (card.pin.locked) {
    return { http: 200, payload: { verified: false,
      response_code: '75', decline_reason: 'pin_tries_exceeded',
      card_last4: card.card_last4 } };
  }
  const pin = String(body.pin || '');
  const presented = /^\d{4,6}$/.test(pin)
    ? Buffer.from(hashPin(pin, card.pin.salt, env))
    : Buffer.alloc(0);
  const expected = Buffer.from(card.pin.hash);
  const ok = presented.length === expected.length &&
    crypto.timingSafeEqual(presented, expected);
  if (ok) {
    card.pin.tries = 0;
    save();
    return { http: 200, payload: { verified: true,
      response_code: '00', card_last4: card.card_last4 } };
  }
  card.pin.tries = (card.pin.tries || 0) + 1;
  if (card.pin.tries >= PIN_MAX_TRIES) card.pin.locked = true;
  save();
  return { http: 200, payload: { verified: false,
    response_code: card.pin.locked ? '75' : '55',
    decline_reason: card.pin.locked
      ? 'pin_tries_exceeded' : 'incorrect_pin',
    tries_remaining: Math.max(0, PIN_MAX_TRIES - card.pin.tries),
    card_last4: card.card_last4 } };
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

  const missingVisaAssigned = [];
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

  const productionCards = cards.filter((c) => c.bin_assigned);
  const spendable = missingVisaAssigned.length === 0 &&
    authority.production_readiness.ready;

  return {
    architecture: 'outside_store_spending',
    issuer: 'GMM',
    authorization_engine: 'superwoman',
    bin_authority: 'Visa',
    product: 'VisaNet Connect - Issuing',
    project: 'Gmm',
    builder_side_complete: true,
    components: {
      visanet_message_adapter: {
        ready: true, events: [...VISA_EVENTS],
        endpoints: VISA_EVENTS.map((e) => 'POST /visa/' + e),
        decline_codes: DECLINE_CODES,
      },
      message_level_encryption: {
        ready: true, ...mle,
        implementation: 'JWE RSA-OAEP-256 + AES-GCM ' +
          'decrypt/encrypt from env key material',
      },
      two_way_ssl_client: ssl,
      production_credential_loader: {
        ready: true,
        environment: credentials.environment,
        environment_is_production:
          credentials.environment_is_production,
        complete: credentials.production_credentials_complete,
        missing: credentials.production_credentials_missing,
        slots: credentials.slots,
        values_echoed: false,
      },
      clearing_settlement_records: {
        ready: true,
        endpoint: 'GET /v1/cards/clearing',
        interchange_priced_by: 'visa_clearing_file',
      },
      tokenization_google_pay: tokenization,
      pin_verification: pin,
      enrollment_architecture: enrollment || {
        architecture: 'gmm_enrollment',
        enrollment_architecture_ready: true,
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
        ready: true,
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
      rebuild_required: false,
      code_change_required: false,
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
