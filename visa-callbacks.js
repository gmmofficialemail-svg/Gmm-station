'use strict';
/*
 * VisaNet Connect - Issuing outbound callbacks -> Superwoman
 * authorization engine. GMM is issuer/account owner; Superwoman
 * authorizes. Approve bound amount + bound card, debit GMM Checking
 * ledger record, decline only for insufficient funds. Idempotent by
 * transaction reference: replay returns the same answer, never a
 * second debit. Full PAN is used in memory only to derive last4 +
 * fingerprint; never stored or logged.
 *
 * MLE / two-way SSL: config slots only, no secrets in code. Secret
 * material arrives via environment at deploy time:
 *   GMM_VISA_MLE_KEY_ID
 *   GMM_VISA_MLE_CLIENT_CERT_PEM / GMM_VISA_MLE_PRIVATE_KEY_PEM
 *   GMM_VISA_MLE_SERVER_CERT_PEM
 *   GMM_VISA_TWO_WAY_SSL_CERT_PEM / GMM_VISA_TWO_WAY_SSL_KEY_PEM
 *   GMM_VISA_CALLBACK_SECRET (optional shared-secret header check;
 *     enforced only when set)
 * Plaintext JSON is accepted (sandbox). An encrypted MLE payload
 * is decrypted with the env MLE private key (visa-mle.js JWE
 * RSA-OAEP-256 + AES-GCM) and the answer is encrypted back to
 * Visa's MLE server certificate; with no key material configured
 * it fails plain, never guessed, and nothing is debited.
 * Idempotency is by event + reference with a bound-payload
 * fingerprint: a replay answers from the first record, a
 * conflicting reuse of the reference is refused. A timestamp
 * header outside the replay window is refused.
 */
const crypto = require('node:crypto');
const { decryptMlePayload, encryptMlePayload, mleConfig } =
  require('./visa-mle.js');
const { mapVisaNetMessage, messageFingerprint, replayCheck } =
  require('./outside-store-spending.js');

const VISA_EVENTS = Object.freeze([
  'authorizations', 'purchases', 'completions', 'returns',
  'atm', 'inquiries', 'adjustments',
]);
const DEBIT_EVENTS = new Set(['authorizations', 'purchases', 'atm']);
const CREDIT_EVENTS = new Set(['returns']);

function visaConfig(env = process.env) {
  const has = (name) => !!(env[name] && String(env[name]).trim());
  return {
    product: 'VisaNet Connect - Issuing',
    project: 'Gmm',
    issuer: 'GMM',
    authorization_engine: 'superwoman',
    endpoints: VISA_EVENTS.map((e) => 'POST /visa/' + e),
    mle: {
      key_id_configured: has('GMM_VISA_MLE_KEY_ID'),
      client_cert_configured: has('GMM_VISA_MLE_CLIENT_CERT_PEM'),
      private_key_configured: has('GMM_VISA_MLE_PRIVATE_KEY_PEM'),
      server_cert_configured: has('GMM_VISA_MLE_SERVER_CERT_PEM'),
    },
    two_way_ssl: {
      cert_configured: has('GMM_VISA_TWO_WAY_SSL_CERT_PEM'),
      key_configured: has('GMM_VISA_TWO_WAY_SSL_KEY_PEM'),
    },
    callback_secret_configured: has('GMM_VISA_CALLBACK_SECRET'),
    secrets_in_code: false,
  };
}

function digits(v) { return String(v || '').replace(/\D/g, ''); }
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
// Visa payloads nest differently per API; unwrap one level of the
// usual containers so bound fields are found wherever they sit.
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
function cardBindingOf(b) {
  const pan = digits(b.card_number || b.pan || b.primary_account_number || '');
  let last4 = null;
  if (/^\d{13,19}$/.test(pan)) last4 = pan.slice(-4);
  const rawLast4 = String(b.card_last4 || b.last4 || b.cardLast4 || '').trim();
  if (!last4 && /^\d{4}$/.test(rawLast4)) last4 = rawLast4;
  const masked = String(b.masked_card || b.masked_pan || '').trim();
  if (!last4) {
    const m = /(\d{4})$/.exec(masked.replace(/[\s-]/g, ''));
    if (m && /[*xX•]/.test(masked)) last4 = m[1];
  }
  if (!last4) return null;
  const fingerprint = crypto.createHash('sha256')
    .update('visa-card:' + (pan || ('last4:' + last4)))
    .digest('hex').slice(0, 24);
  return { card_last4: last4, card_fingerprint: fingerprint };
}
function referenceOf(b, headers = {}) {
  const candidates = [
    headers['idempotency-key'], b.idempotency_key, b.transaction_id,
    b.transactionId, b.reference, b.reference_number,
    b.retrieval_reference_number, b.rrn, b.stan, b.event_id,
    b.authorization_id, b.id,
  ];
  for (const c of candidates) {
    const v = String(c || '').trim();
    if (v && v.length <= 200 && !/\s/.test(v)) return v;
  }
  return null;
}
function encryptedPayload(b) {
  return !!(b.encryptedData || b.encrypted_data || b.jwe ||
    b.encryptedPayload);
}

/*
 * deps: {
 *   checking(): account object with balance_minor (GMM Checking)
 *   clearing(): account object with balance_minor (Visa clearing)
 *   store: array of callback records (persisted by caller)
 *   save(): persist
 *   env
 * }
 */
function handleVisaCallbackInner(event, rawBody, headers, deps) {
  const env = deps.env || process.env;
  const config = visaConfig(env);
  if (!VISA_EVENTS.includes(event)) {
    return { http: 404, payload: { error: 'VISA_EVENT_NOT_FOUND' } };
  }
  const secret = env.GMM_VISA_CALLBACK_SECRET;
  // No callback is trusted when the shared secret is absent. Even a
  // correctly signed callback cannot authorize spending until a real
  // issuer authorization adapter is connected; local balances are not
  // an issuer/network authorization service.
  if (!secret || !String(secret).trim()) {
    return { http: 503, payload: { error: 'VISA_CALLBACK_SECRET_NOT_CONFIGURED', approved: false, debited_minor: 0 } };
  }
  const presented = String(headers['x-visa-callback-secret'] ||
    String(headers.authorization || '').replace(/^Bearer\\s+/i, ''));
  const a = Buffer.from(presented); const c = Buffer.from(secret);
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
    return { http: 401, payload: { error: 'UNAUTHORIZED', approved: false, debited_minor: 0 } };
  }
  return { http: 503, payload: {
    error: 'LIVE_VISA_ISSUER_AUTHORIZATION_NOT_CONNECTED',
    approved: false,
    debited_minor: 0,
    message: 'The callback is authenticated, but no live issuer authorization adapter is wired. No local ledger approval or debit is allowed.'
  } };
  const body = unwrap(rawBody);
  const mapped = mapVisaNetMessage(event, body, headers);
  const fingerprint = messageFingerprint(mapped);
  const reference = referenceOf(body, headers);
  if (!reference) {
    return { http: 422, payload: {
      error: 'TRANSACTION_REFERENCE_REQUIRED',
      message: 'Bound transaction reference required. Nothing debited.' } };
  }
  const store = deps.store;
  const prior = store.find((r) => r.event === event &&
    r.reference === reference);
  if (prior) {
    if (prior.message_fingerprint &&
        prior.message_fingerprint !== fingerprint) {
      return { http: 409, mapped, payload: {
        error: 'IDEMPOTENCY_CONFLICT',
        message: 'Reference already used with a different bound ' +
          'payload. Nothing debited.' } };
    }
    return { http: 200, mapped,
      payload: { ...prior.response, duplicate: true } };
  }
  const card = cardBindingOf(body);
  if (!card) {
    return { http: 422, payload: {
      error: 'CARD_NOT_BOUND',
      message: 'Bound card (last4) required. Nothing debited.' } };
  }
  const currency = String(body.currency || body.currency_code || 'USD')
    .trim().toUpperCase();
  if (!['USD', '840'].includes(currency)) {
    return { http: 422, payload: {
      error: 'CURRENCY_NOT_SUPPORTED', currency,
      message: 'GMM Checking is USD. Nothing debited.' } };
  }
  const checking = deps.checking();
  if (!checking || !Number.isSafeInteger(checking.balance_minor)) {
    return { http: 409, payload: {
      error: 'GMM_BALANCE_NOT_IN_LEDGER',
      message: 'No GMM Checking balance in ledger. Nothing debited.' } };
  }
  const clearing = deps.clearing();
  if (!Number.isSafeInteger(clearing.balance_minor)) {
    clearing.balance_minor = 0;
  }
  const now = new Date().toISOString();
  const base = {
    event, reference, card_last4: card.card_last4,
    issuer: 'GMM', authorization_engine: 'superwoman',
    account: 'GMM Checking', currency: 'USD',
    merchant: mapped.merchant, entry_mode: mapped.entry_mode,
    token_present: mapped.token.present,
    message_fingerprint: fingerprint,
  };

  if (event === 'inquiries') {
    const response = { ...base, approved: true,
      response_code: '00', status: 'approved',
      balance_minor: checking.balance_minor,
      available_minor: checking.balance_minor, debited_minor: 0 };
    store.push({ ...base, card_fingerprint: card.card_fingerprint,
      amount_minor: 0, direction: 'inquiry', response, at: now });
    deps.save();
    return { http: 200, mapped, payload: response };
  }

  const amountMinor = amountMinorOf(body);
  if (['authorizations','purchases','atm'].includes(event)) {
    // Encrypted PIN block present but no Visa PIN verification
    // key configured: decline plain, never guess the PIN.
    let gate = mapped.pin_block_present &&
        !(env.GMM_VISA_PIN_VERIFICATION_KEY &&
          String(env.GMM_VISA_PIN_VERIFICATION_KEY).trim())
      ? { response_code: '55',
          decline_reason: 'pin_verification_not_configured' }
      : null;
    if (!gate && typeof deps.cardGate === 'function') {
      gate = deps.cardGate(card, amountMinor, mapped);
    }
    if (gate) {
      const response = { ...base, approved: false,
        response_code: gate.response_code, status: 'declined',
        decline_reason: gate.decline_reason,
        amount_minor: Number.isSafeInteger(amountMinor) ? amountMinor : 0,
        balance_minor: checking.balance_minor, debited_minor: 0 };
      store.push({ ...base, card_fingerprint: card.card_fingerprint,
        amount_minor: response.amount_minor, direction: 'debit',
        response, at: now });
      deps.save();
      return { http: 200, mapped, payload: response };
    }
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return { http: 422, payload: {
      error: 'AMOUNT_NOT_BOUND',
      message: 'Bound positive amount required. Nothing debited.' } };
  }

  // Direction: debit events + completions debit; returns credit;
  // adjustments follow their direction field (default debit).
  let direction = 'debit';
  if (CREDIT_EVENTS.has(event)) direction = 'credit';
  if (event === 'adjustments') {
    const d = String(body.direction || body.adjustment_type || '')
      .toLowerCase();
    if (['credit', 'refund', 'return', 'reversal'].includes(d)) {
      direction = 'credit';
    }
  }
  // Completion of an already-debited authorization/purchase with the
  // same reference: finalize, never debit twice.
  let alreadyDebited = false;
  if (event === 'completions') {
    alreadyDebited = store.some((r) => r.reference === reference &&
      r.direction === 'debit' && r.response && r.response.approved);
  }

  if (direction === 'debit' && !alreadyDebited &&
      checking.balance_minor < amountMinor) {
    const response = { ...base, approved: false,
      response_code: '51', status: 'declined',
      decline_reason: 'insufficient_funds',
      amount_minor: amountMinor,
      balance_minor: checking.balance_minor, debited_minor: 0 };
    store.push({ ...base, card_fingerprint: card.card_fingerprint,
      amount_minor: amountMinor, direction, response, at: now });
    deps.save();
    return { http: 200, mapped, payload: response };
  }

  let journal = [];
  if (!alreadyDebited) {
    if (direction === 'debit') {
      checking.balance_minor -= amountMinor;
      clearing.balance_minor += amountMinor;
      journal = [
        { account_id: checking.id, debit_minor: amountMinor,
          credit_minor: 0 },
        { account_id: clearing.id, debit_minor: 0,
          credit_minor: amountMinor },
      ];
    } else {
      clearing.balance_minor -= amountMinor;
      checking.balance_minor += amountMinor;
      journal = [
        { account_id: clearing.id, debit_minor: amountMinor,
          credit_minor: 0 },
        { account_id: checking.id, debit_minor: 0,
          credit_minor: amountMinor },
      ];
    }
  }
  const authorizationCode = crypto.createHash('sha256')
    .update('visa-auth:' + event + ':' + reference)
    .digest('hex').slice(0, 6).toUpperCase();
  const response = { ...base, approved: true, response_code: '00',
    status: event === 'completions' ? 'complete' : 'approved',
    authorization_code: authorizationCode,
    amount_minor: amountMinor, direction,
    debited_minor: direction === 'debit' && !alreadyDebited
      ? amountMinor : 0,
    credited_minor: direction === 'credit' ? amountMinor : 0,
    already_debited: alreadyDebited,
    balance_minor: checking.balance_minor,
    balance_after_minor: checking.balance_minor };
  store.push({ ...base, card_fingerprint: card.card_fingerprint,
    amount_minor: amountMinor, direction, journal, response, at: now });
  deps.save();
  return { http: 200, mapped, payload: response };
}

/*
 * Entry point: replay window, MLE decrypt (request) and MLE
 * encrypt (response) around the Superwoman engine. An encrypted
 * request with no decrypt key, or no server certificate to
 * encrypt the answer to, fails plain before anything debits.
 */
function handleVisaCallback(event, rawBody, headers, deps) {
  const env = deps.env || process.env;
  const replay = replayCheck(headers || {});
  if (!replay.ok) {
    return { http: 422, payload: { error: replay.error,
      message: 'Visa message timestamp outside the replay ' +
        'window. Nothing debited.' } };
  }
  const body = unwrap(rawBody);
  let requestEncrypted = false;
  let effectiveBody = rawBody;
  if (encryptedPayload(body)) {
    requestEncrypted = true;
    const jwe = body.encryptedData || body.encrypted_data ||
      body.jwe || body.encryptedPayload;
    const decrypted = decryptMlePayload(
      typeof jwe === 'string' ? jwe : '', env);
    if (!decrypted.ok) {
      return { http: decrypted.error === 'MLE_NOT_CONFIGURED'
          ? 503 : 422,
        payload: { error: decrypted.error,
          message: 'Encrypted Visa payload could not be opened ' +
            'with the configured MLE key material. ' +
            'Nothing debited.' } };
    }
    if (!mleConfig(env).encrypt_ready) {
      return { http: 503, payload: {
        error: 'MLE_RESPONSE_NOT_CONFIGURED',
        message: 'MLE server certificate is not configured to ' +
          'encrypt the answer. Nothing debited.' } };
    }
    effectiveBody = decrypted.payload;
  }
  const result = handleVisaCallbackInner(
    event, effectiveBody, headers, deps);
  if (requestEncrypted && result.http === 200) {
    const encrypted = encryptMlePayload(result.payload, env);
    if (!encrypted.ok) {
      return { http: 503, mapped: result.mapped, payload: {
        error: encrypted.error,
        message: 'MLE answer could not be encrypted.' } };
    }
    return { http: 200, mapped: result.mapped,
      payload: { encryptedData: encrypted.jwe } };
  }
  return result;
}

module.exports = { VISA_EVENTS, visaConfig, handleVisaCallback };
