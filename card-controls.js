'use strict';
/*
 * GMM card controls architecture (issuer: GMM; authorization:
 * Superwoman): the remaining builder-side pieces for fully
 * active all-store spending -
 *   - disputes / chargebacks slot: dispute records bound to the
 *     clearing/authorization reference, Visa dispute categories,
 *     representment lifecycle, evidence checklist, deadlines,
 *     provisional-credit record slot (records only; money moves
 *     through the ledger paths, never invented here)
 *   - fraud controls slot: velocity, MCC/country blocklists,
 *     card-not-present control, evaluated in the authorization
 *     gate with plain Visa decline codes
 *   - 3-D Secure slot: issuer ACS configuration slot, frictionless
 *     vs challenge decision slot, authentication records; the
 *     authentication value (CAVV) is never faked - it comes from
 *     the configured ACS at production
 * Honesty: slots are ready and records track honestly; network
 * dispute/3DS processing completes only with Visa production
 * assignment and credentials. No fake activation, enrolled
 * token, or spendable claim. PAN/CVV/PIN never stored or logged.
 */
const crypto = require('node:crypto');

const CONTROLS_ENV = Object.freeze([
  'GMM_FRAUD_MAX_TXNS_PER_HOUR', 'GMM_FRAUD_BLOCKED_MCCS',
  'GMM_FRAUD_BLOCKED_COUNTRIES', 'GMM_FRAUD_CARD_NOT_PRESENT',
  'GMM_3DS_ACS_URL', 'GMM_3DS_DIRECTORY_SERVER_ID',
  'GMM_3DS_CHALLENGE_THRESHOLD_MINOR',
]);

const DISPUTE_CATEGORIES = Object.freeze({
  '10': 'fraud',
  '11': 'authorization',
  '12': 'processing_errors',
  '13': 'consumer_disputes',
});
const DISPUTE_STATUSES = Object.freeze([
  'open', 'representment', 'pre_arbitration', 'arbitration',
  'closed_won', 'closed_lost', 'withdrawn',
]);

function has(env, name) {
  return !!(env && env[name] && String(env[name]).trim());
}
function listEnv(env, name) {
  return has(env, name)
    ? String(env[name]).split(',').map((s) => s.trim())
        .filter(Boolean)
    : [];
}

/* ---------- disputes / chargebacks slot ---------- */

function disputesConfig(env = process.env) {
  return {
    slot: 'ready',
    categories: DISPUTE_CATEGORIES,
    lifecycle: [...DISPUTE_STATUSES],
    filing_window_days: 120,
    provisional_credit_slot: 'ready',
    evidence_checklist: [
      'authorization_record', 'clearing_record',
      'cardholder_statement', 'merchant_communication'],
    endpoint: 'POST /v1/cards/disputes',
    network_processing_requires: [
      'visa_assigned_bin', 'production_credentials'],
    no_fake_outcome: true,
  };
}

/* Opens a dispute bound to an authorization/clearing reference.
 * Idempotent by reference + category: the same dispute filed
 * twice is one record. Records only - provisional credit is a
 * tracked slot, no money is moved or invented here. */
function openDispute({ disputes, clearing = [], body = {},
  env = process.env, save = () => {} }) {
  const reference = String(body.reference || '').trim();
  if (!reference || /\s/.test(reference) || reference.length > 200) {
    return { http: 422, payload: {
      error: 'TRANSACTION_REFERENCE_REQUIRED' } };
  }
  const category = String(body.category || '13').trim();
  if (!DISPUTE_CATEGORIES[category]) {
    return { http: 422, payload: { error: 'CATEGORY_INVALID',
      categories: DISPUTE_CATEGORIES } };
  }
  if (!Number.isSafeInteger(body.amount_minor) ||
      body.amount_minor <= 0) {
    return { http: 422, payload: { error: 'AMOUNT_NOT_BOUND' } };
  }
  const prior = disputes.find((d) => d.reference === reference &&
    d.category === category && d.status === 'open');
  if (prior) {
    return { http: 200, payload: { dispute: disputeView(prior),
      duplicate: true } };
  }
  const clearingRecord = clearing.find(
    (r) => r.reference === reference) || null;
  const now = new Date();
  const dispute = {
    id: 'dsp_' + crypto.createHash('sha256')
      .update('gmm-dispute:' + reference + ':' + category)
      .digest('hex').slice(0, 24),
    reference, category,
    category_label: DISPUTE_CATEGORIES[category],
    reason: String(body.reason || '').trim().slice(0, 200) || null,
    amount_minor: body.amount_minor, currency: 'USD',
    card_last4: /^\d{4}$/.test(String(body.card_last4 || ''))
      ? String(body.card_last4)
      : (clearingRecord ? clearingRecord.card_last4 : null),
    clearing_record_id: clearingRecord ? clearingRecord.id : null,
    status: 'open',
    provisional_credit: {
      slot: 'ready', status: 'not_issued',
      amount_minor: null,
      note: 'Provisional credit issues through the ledger ' +
        'path; this record never invents it.' },
    evidence: disputesConfig(env).evidence_checklist
      .map((item) => ({ item, received: false })),
    filed_at: now.toISOString(),
    filing_deadline: new Date(
      now.getTime() + 120 * 24 * 3600 * 1000).toISOString(),
    updated_at: now.toISOString(),
  };
  disputes.push(dispute);
  save();
  return { http: 201, payload: { dispute: disputeView(dispute) } };
}
function disputeView(d) {
  return { ...d, evidence: d.evidence.map((e) => ({ ...e })),
    provisional_credit: { ...d.provisional_credit } };
}
function setDisputeStatus({ disputes, id, body = {},
  save = () => {} }) {
  const dispute = disputes.find((d) => d.id === id);
  if (!dispute) {
    return { http: 404, payload: { error: 'DISPUTE_NOT_FOUND' } };
  }
  const status = String(body.status || '').trim();
  if (!DISPUTE_STATUSES.includes(status)) {
    return { http: 422, payload: { error: 'STATUS_INVALID',
      lifecycle: [...DISPUTE_STATUSES] } };
  }
  dispute.status = status;
  if (Array.isArray(body.evidence_received)) {
    for (const item of body.evidence_received) {
      const entry = dispute.evidence.find((e) => e.item === item);
      if (entry) entry.received = true;
    }
  }
  dispute.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: { dispute: disputeView(dispute) } };
}

/* ---------- fraud controls slot ---------- */

function fraudConfig(env = process.env) {
  const maxPerHour = Number.parseInt(
    env.GMM_FRAUD_MAX_TXNS_PER_HOUR, 10);
  return {
    slot: 'ready',
    velocity: {
      max_txns_per_hour: Number.isSafeInteger(maxPerHour) &&
        maxPerHour > 0 ? maxPerHour : 20,
      window: 'rolling_60_minutes',
    },
    blocked_mccs: listEnv(env, 'GMM_FRAUD_BLOCKED_MCCS'),
    blocked_countries: listEnv(env, 'GMM_FRAUD_BLOCKED_COUNTRIES')
      .map((c) => c.toUpperCase()),
    card_not_present: String(env.GMM_FRAUD_CARD_NOT_PRESENT || '')
      .trim().toLowerCase() === 'blocked' ? 'blocked' : 'allowed',
    decline_codes: {
      suspected_fraud: '59', restricted_card: '62',
      exceeds_frequency_limit: '65',
    },
    evaluated_in: 'superwoman_authorization_gate',
    secrets_in_code: false,
  };
}

/*
 * Fraud gate for one mapped Visa message against recent callback
 * history for the same card. Returns a plain decline or null.
 * Defaults never block ordinary spending: velocity 20/hour,
 * blocklists empty until configured.
 */
function fraudGate({ history = [], mapped, env = process.env,
  nowMs } = {}) {
  if (!mapped || !mapped.card_last4) return null;
  const cfg = fraudConfig(env);
  const mcc = mapped.merchant && mapped.merchant.mcc;
  if (mcc && cfg.blocked_mccs.includes(String(mcc))) {
    return { response_code: '62',
      decline_reason: 'restricted_card', fraud_rule: 'blocked_mcc' };
  }
  const country = mapped.merchant && mapped.merchant.country;
  if (country &&
      cfg.blocked_countries.includes(String(country).toUpperCase())) {
    return { response_code: '62',
      decline_reason: 'restricted_card',
      fraud_rule: 'blocked_country' };
  }
  const entry = String(mapped.entry_mode || '').toLowerCase();
  if (cfg.card_not_present === 'blocked' &&
      ['ecommerce', 'e-commerce', 'online', 'moto', 'cnp']
        .includes(entry)) {
    return { response_code: '57',
      decline_reason: 'transaction_not_permitted',
      fraud_rule: 'card_not_present_blocked' };
  }
  const now = Number.isSafeInteger(nowMs) ? nowMs : Date.now();
  const recent = history.filter((r) =>
    r.card_last4 === mapped.card_last4 && r.response &&
    r.response.approved &&
    now - Date.parse(r.at || 0) < 3600 * 1000 &&
    now - Date.parse(r.at || 0) >= 0);
  if (recent.length >= cfg.velocity.max_txns_per_hour) {
    return { response_code: '65',
      decline_reason: 'exceeds_frequency_limit',
      fraud_rule: 'velocity_per_hour' };
  }
  return null;
}

/* ---------- 3-D Secure slot ---------- */

function threeDsConfig(env = process.env) {
  const threshold = Number.parseInt(
    env.GMM_3DS_CHALLENGE_THRESHOLD_MINOR, 10);
  return {
    slot: 'ready',
    protocol: '3-D Secure 2.x issuer ACS slot',
    acs_url_configured: has(env, 'GMM_3DS_ACS_URL'),
    directory_server_id_configured:
      has(env, 'GMM_3DS_DIRECTORY_SERVER_ID'),
    challenge_threshold_minor:
      Number.isSafeInteger(threshold) && threshold > 0
        ? threshold : 10000,
    flows: ['frictionless', 'challenge'],
    authentication_value: 'from_configured_acs_never_faked',
    endpoint: 'POST /v1/cards/3ds/authenticate',
    network_processing_requires: [
      'visa_assigned_bin', 'production_credentials',
      'acs_configuration'],
    secrets_in_code: false,
  };
}

/*
 * 3DS authentication decision slot for a card-not-present spend.
 * Below the threshold the flow is frictionless; at/above it a
 * challenge is required. Until the ACS is configured the record
 * is slot-ready only: no ECI/CAVV authentication value is faked.
 */
function threeDsAuthenticate({ records, cards = [], body = {},
  env = process.env, save = () => {} }) {
  const cfg = threeDsConfig(env);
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
    return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  }
  if (!Number.isSafeInteger(body.amount_minor) ||
      body.amount_minor <= 0) {
    return { http: 422, payload: { error: 'AMOUNT_NOT_BOUND' } };
  }
  const reference = String(body.reference || '').trim();
  if (!reference || /\s/.test(reference) || reference.length > 200) {
    return { http: 422, payload: {
      error: 'TRANSACTION_REFERENCE_REQUIRED' } };
  }
  const prior = records.find((r) => r.reference === reference);
  if (prior) {
    return { http: 200, payload: { three_ds: { ...prior },
      duplicate: true } };
  }
  const acsConfigured = cfg.acs_url_configured &&
    cfg.directory_server_id_configured;
  const flow = body.amount_minor >= cfg.challenge_threshold_minor
    ? 'challenge' : 'frictionless';
  const record = {
    id: '3ds_' + crypto.createHash('sha256')
      .update('gmm-3ds:' + reference).digest('hex').slice(0, 24),
    reference, card_id: card.id, card_last4: card.card_last4,
    amount_minor: body.amount_minor, currency: 'USD',
    merchant_name: String(body.merchant_name || '')
      .trim().slice(0, 80) || null,
    flow,
    status: acsConfigured
      ? (flow === 'challenge'
          ? 'challenge_required' : 'frictionless_ready')
      : 'slot_ready_acs_not_configured',
    eci: null,
    authentication_value: null,
    authentication_value_note: 'ECI/CAVV come from the ' +
      'configured issuer ACS at production; never faked.',
    created_at: new Date().toISOString(),
  };
  records.push(record);
  if (records.length > 5000) records.splice(0, records.length - 5000);
  save();
  return { http: 201, payload: { three_ds: { ...record },
    config: cfg } };
}

function cardControlsConfig(env = process.env) {
  return {
    architecture: 'gmm_card_controls',
    disputes_chargebacks: disputesConfig(env),
    fraud_controls: fraudConfig(env),
    three_d_secure: threeDsConfig(env),
    webhook_callback_security: {
      signed_webhooks: 'HMAC-SHA256 + replay window ' +
        '(card program webhooks)',
      visa_callbacks: 'MLE JWE + two-way SSL slots + callback ' +
        'secret + idempotency fingerprint + replay window',
    },
    integration_entry: {
      disputes: 'POST /v1/cards/disputes',
      dispute_status: 'POST /v1/cards/disputes/:id/status',
      three_ds_authenticate: 'POST /v1/cards/3ds/authenticate',
      controls_readiness: 'GET /v1/cards/controls',
    },
    set_environment: [...CONTROLS_ENV],
    secrets_in_code: false,
  };
}

module.exports = {
  CONTROLS_ENV, DISPUTE_CATEGORIES, DISPUTE_STATUSES,
  disputesConfig, openDispute, disputeView, setDisputeStatus,
  fraudConfig, fraudGate, threeDsConfig, threeDsAuthenticate,
  cardControlsConfig,
};
