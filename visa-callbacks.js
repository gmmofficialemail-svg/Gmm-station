'use strict';
/*
 * Visa callback door for the Welcome/GMM card slots — FAIL-CLOSED.
 *
 * The Visa application is waiting for Visa's decision. There is no
 * external issuer API here, no local PAN/CVV/active card, and no
 * internal-balance network authorization: every callback (including
 * inquiries, returns, completions and adjustments) is declined with
 * no debit, no credit, no clearing movement and no record that could
 * later be replayed as an approval. Unknown cards are blocked the
 * same way; clearing can never be driven negative because clearing
 * is never touched.
 *
 * The previous internal approve/debit/credit engine that sat behind
 * an early return has been REMOVED, not merely bypassed, so no
 * future edit can re-enable it by deleting one line.
 *
 * A shared-secret header, MLE-shaped payload, or any other env
 * value is not issuer/BIN evidence and changes none of this.
 */
const crypto = require('node:crypto');
const { WELCOME_GMM_CARD_PROGRAM } = require('./bin-authority.js');

const VISA_EVENTS = Object.freeze([
  'authorizations', 'purchases', 'completions', 'returns',
  'atm', 'inquiries', 'adjustments',
]);

function visaConfig(env = process.env) {
  const has = (name) => !!(env && env[name] &&
    String(env[name]).trim());
  return {
    product: 'Welcome/GMM card slots (Visa application waiting)',
    project: 'Gmm',
    issuer: 'Welcome/GMM',
    external_issuer_api: false,
    card_program: WELCOME_GMM_CARD_PROGRAM,
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    network_spendable: false,
    google_pay_provisioned: false,
    authorization_engine: 'superwoman',
    endpoints: VISA_EVENTS.map((e) => 'POST /visa/' + e),
    mle: {
      key_id_configured: has('GMM_VISA_MLE_KEY_ID'),
      client_cert_configured: has('GMM_VISA_MLE_CLIENT_CERT_PEM'),
      private_key_configured: has('GMM_VISA_MLE_PRIVATE_KEY_PEM'),
      server_cert_configured: has('GMM_VISA_MLE_SERVER_CERT_PEM'),
      env_presence_only: true,
      connected: false,
    },
    two_way_ssl: {
      cert_configured: has('GMM_VISA_TWO_WAY_SSL_CERT_PEM'),
      key_configured: has('GMM_VISA_TWO_WAY_SSL_KEY_PEM'),
      env_presence_only: true,
      connected: false,
    },
    callback_secret_configured: has('GMM_VISA_CALLBACK_SECRET'),
    secrets_in_code: false,
  };
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function encryptedPayload(body) {
  if (!isPlainObject(body)) return false;
  const containers = [body, body.data, body.payload, body.event]
    .filter(isPlainObject);
  return containers.some((b) => !!(b.encryptedData ||
    b.encrypted_data || b.jwe || b.encryptedPayload));
}

function handleVisaCallback(event, rawBody, headers = {}, deps = {}) {
  const env = deps.env || process.env;
  if (!VISA_EVENTS.includes(event)) {
    return { http: 404, payload: { error: 'VISA_EVENT_NOT_FOUND',
      approved: false, debited_minor: 0, credited_minor: 0 } };
  }
  if (encryptedPayload(rawBody)) {
    const secret = env && env.GMM_VISA_CALLBACK_SECRET;
    if (!secret || !String(secret).trim()) {
      return { http: 503, payload: {
        error: 'VISA_CALLBACK_SECRET_NOT_CONFIGURED',
        approved: false, debited_minor: 0, credited_minor: 0,
        clearing_touched: false,
        visa_application_status: 'waiting_decision' } };
    }
    return { http: 503, payload: {
      error: 'MLE_NOT_CONFIGURED',
      approved: false, debited_minor: 0, credited_minor: 0,
      clearing_touched: false,
      visa_application_status: 'waiting_decision',
      message: 'No Visa/MLE issuer connection is live while the ' +
        'Visa application is waiting. Nothing debited or credited.' } };
  }
  const secret = env && env.GMM_VISA_CALLBACK_SECRET;
  if (!secret || !String(secret).trim()) {
    return { http: 503, payload: {
      error: 'VISA_CALLBACK_SECRET_NOT_CONFIGURED',
      approved: false, debited_minor: 0, credited_minor: 0,
      clearing_touched: false,
      visa_application_status: 'waiting_decision' } };
  }
  const presented = String(headers['x-visa-callback-secret'] ||
    String(headers.authorization || '').replace(/^Bearer\s+/i, ''));
  const a = Buffer.from(presented);
  const c = Buffer.from(String(secret));
  if (a.length !== c.length || !crypto.timingSafeEqual(a, c)) {
    return { http: 401, payload: { error: 'UNAUTHORIZED',
      approved: false, debited_minor: 0, credited_minor: 0,
      clearing_touched: false } };
  }
  return { http: 503, payload: {
    error: 'LIVE_VISA_ISSUER_AUTHORIZATION_NOT_CONNECTED',
    approved: false,
    response_code: '91',
    decline_reason: 'visa_application_waiting',
    debited_minor: 0,
    credited_minor: 0,
    clearing_touched: false,
    visa_application_status: 'waiting_decision',
    message: 'Welcome/GMM card slots are blocked while the Visa ' +
      'application is waiting. No local ledger approval, debit, ' +
      'credit, or clearing movement is allowed.' } };
}

module.exports = { VISA_EVENTS, visaConfig, handleVisaCallback };
