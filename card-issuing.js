'use strict';
/*
 * GMM card issuing architecture (issuer: GMM; authorization:
 * Superwoman). BIN stand-in + credentials stand-in slots hold the
 * integration open until Visa production assigns the live BIN/BID
 * and production credentials. Production swap is configuration
 * only (environment names below) - no rebuild, no code change.
 *
 * Honesty: the stand-in BIN (default sample 00000000) is NOT an
 * assigned BIN. Cards issued on it are integration cards:
 * spendable_on_network=false until a real assigned BIN and the
 * production credential slots are configured. Nothing here claims
 * Visa assigned anything.
 *
 * Card safety: full PAN + CVV are returned once at issue and never
 * persisted or logged; storage keeps last4 + fingerprint + CVV hash.
 */
const crypto = require('node:crypto');
const { binAuthorityConfig } = require('./bin-authority.js');

const SAMPLE_BIN_STANDIN = '00000000';
const PRODUCTION_SWAP_ENV = Object.freeze([
  'GMM_CARD_BIN', 'GMM_BIN_ASSIGNMENT_REF',
  'GMM_BIN_EFFECTIVE_DATE', 'GMM_VISA_BID', 'GMM_VISA_PROJECT_ID',
  'GMM_VISA_MLE_KEY_ID', 'GMM_VISA_MLE_CLIENT_CERT_PEM',
  'GMM_VISA_MLE_PRIVATE_KEY_PEM', 'GMM_VISA_MLE_SERVER_CERT_PEM',
  'GMM_VISA_TWO_WAY_SSL_CERT_PEM', 'GMM_VISA_TWO_WAY_SSL_KEY_PEM',
  'GMM_GOOGLE_PAY_ISSUER_ID',
]);

function has(env, name) {
  return !!(env[name] && String(env[name]).trim());
}
function digits(v) { return String(v || '').replace(/\D/g, ''); }

function binState(env = process.env) {
  const authority = binAuthorityConfig(env);
  return { bin: authority.active_bin,
    bin_assigned: authority.bin_assigned,
    bin_source: authority.active_bin_kind };
}

function cardIssuingConfig(env = process.env) {
  const authority = binAuthorityConfig(env);
  const bin = binState(env);
  const credentials = {
    visa_bid_configured:
      authority.credentials_stand_in.slots.visa_bid_configured,
    visa_project_id_configured:
      authority.credentials_stand_in.slots.visa_project_id_configured,
    mle_key_id_configured:
      authority.credentials_stand_in.slots.mle_key_id_configured,
    mle_client_cert_configured:
      authority.credentials_stand_in.slots.mle_client_cert_configured,
    mle_private_key_configured:
      authority.credentials_stand_in.slots.mle_private_key_configured,
    mle_server_cert_configured:
      authority.credentials_stand_in.slots.mle_server_cert_configured,
    two_way_ssl_cert_configured:
      authority.credentials_stand_in.slots.two_way_ssl_cert_configured,
    two_way_ssl_key_configured:
      authority.credentials_stand_in.slots.two_way_ssl_key_configured,
  };
  const credentialsComplete = authority.credentials_stand_in.complete;
  const authorityReady = authority.production_readiness.ready;
  // BIN + credential-shaped environment values do not prove a live issuer
  // adapter or sponsor/network authorization. No adapter is wired here.
  const networkReady = false;
  return {
    issuer: 'GMM',
    authorization_engine: 'superwoman',
    product: 'VisaNet Connect - Issuing',
    project: 'Gmm',
    mode: authorityReady ? 'issuer_adapter_not_connected'
      : bin.bin_assigned ? 'bin_assigned_credentials_pending'
        : 'stand_in_until_production',
    bin: bin.bin,
    bin_assigned: bin.bin_assigned,
    bin_source: bin.bin_source,
    bin_authority: authority,
    production_readiness: {
      ...authority.production_readiness,
      ready: false,
      spendable_on_network: false,
      missing: [...authority.production_readiness.missing, 'live_issuer_adapter_connection'],
    },
    issuer_adapter_connected: false,
    credentials,
    credentials_complete: credentialsComplete,
    google_pay: {
      issuer_id_configured: has(env, 'GMM_GOOGLE_PAY_ISSUER_ID'),
      tokenization_slot: 'ready',
      provisioned: false,
    },
    integration_entry: {
      readiness: 'GET /v1/cards/readiness',
      outside_store_readiness:
        'GET /v1/cards/outside-store/readiness',
      bin_authority_readiness: 'GET /v1/cards/bin-authority',
      bin_validate: 'POST /v1/cards/bin/validate',
      issue_virtual_card: 'POST /v1/cards/virtual',
      list_virtual_cards: 'GET /v1/cards/virtual',
      freeze: 'POST /v1/cards/virtual/:id/freeze',
      unfreeze: 'POST /v1/cards/virtual/:id/unfreeze',
      limits: 'POST /v1/cards/virtual/:id/limits',
      google_pay_provision:
        'POST /v1/cards/virtual/:id/google-pay/provision',
      authorize: 'POST /v1/cards/authorize',
      four_card_lifecycle: 'GET /v1/cards/program',
      provision_program_card: 'POST /v1/cards/program/provision',
      program_wallet_enrollment:
        'POST /v1/cards/program/slots/:slot/wallet-enrollment',
      program_live_spend_test:
        'POST /v1/cards/program/live-spend-test',
      program_webhooks: 'POST /v1/cards/program/webhooks',
      visa_callbacks: [
        'POST /visa/authorizations', 'POST /visa/purchases',
        'POST /visa/completions', 'POST /visa/returns',
        'POST /visa/atm', 'POST /visa/inquiries',
        'POST /visa/adjustments',
      ],
    },
    production_swap: {
      rebuild_required: false,
      set_environment: [...PRODUCTION_SWAP_ENV],
    },
    spendable_on_network: networkReady,
    secrets_in_code: false,
  };
}

function luhnCheckDigit(partial) {
  let sum = 0;
  const full = partial + '0';
  for (let i = 0; i < full.length; i++) {
    let d = Number(full[full.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return String((10 - (sum % 10)) % 10);
}
function generatePan(bin) {
  let partial = bin;
  while (partial.length < 15) {
    partial += String(crypto.randomInt(0, 10));
  }
  return partial + luhnCheckDigit(partial);
}
function fingerprintOf(pan) {
  return crypto.createHash('sha256').update('visa-card:' + pan)
    .digest('hex').slice(0, 24);
}
function limitOf(v, fallback) {
  if (v === undefined || v === null) return fallback;
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

function maskedCard(card, env = process.env) {
  const cfg = cardIssuingConfig(env);
  return {
    id: card.id, kind: 'virtual', network: 'Visa',
    issuer: 'GMM', cardholder_name: card.cardholder_name,
    account_id: card.account_id,
    masked_pan: '•••• •••• •••• ' + card.card_last4,
    card_last4: card.card_last4,
    bin: card.bin, bin_assigned: card.bin_assigned,
    expiry: String(card.expiry_month).padStart(2, '0') + '/' +
      String(card.expiry_year).slice(-2),
    status: card.status, limits: card.limits,
    google_pay: card.google_pay,
    spendable_on_network: cfg.spendable_on_network &&
      card.bin_assigned,
    created_at: card.created_at, updated_at: card.updated_at,
  };
}

function issueVirtualCard({ store, body = {} }) {
  // A locally generated PAN/CVV is not an issued Visa card. Until a real
  // issuer adapter confirms card creation, fail closed and create no record.
  if (!Array.isArray(store)) {
    return { http: 503, payload: { error: 'CARD_STORE_UNAVAILABLE' } };
  }
  return { http: 503, payload: {
    error: 'REAL_CARD_ISSUER_NOT_CONNECTED',
    status: 'blocked_pending_issuer_integration',
    card_created: false,
    card_usable: false,
    pan_returned: false,
    cvv_returned: false,
    records_created: 0,
    message: 'No card number, CVV, active status, or spendability is generated locally. An authorized issuer must create and confirm the card.'
  } };
}

function findCard(store, id) {
  return store.find((c) => c.id === id) || null;
}
function setCardStatus({ store, id, status, env = process.env,
  save = () => {} }) {
  const card = findCard(store, id);
  if (!card) return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  // Local state must never activate/unfreeze a network card. Freeze remains
  // a safe local restriction; activation requires an issuer-confirmed reply.
  if (status === 'active' || status === 'unfrozen') {
    return { http: 409, payload: {
      error: 'ISSUER_ACTIVATION_CONFIRMATION_REQUIRED',
      status: card.status,
      card_usable: false
    } };
  }
  if (!['frozen', 'blocked', 'closed'].includes(status)) {
    return { http: 422, payload: { error: 'CARD_STATUS_INVALID' } };
  }
  card.status = status;
  card.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: { card: maskedCard(card, env) } };
}

function setCardLimits({ store, id, body = {}, env = process.env,
  save = () => {} }) {
  const card = findCard(store, id);
  if (!card) return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  const perTxn = limitOf(body.per_transaction_limit_minor,
    card.limits.per_transaction_minor);
  const daily = limitOf(body.daily_limit_minor,
    card.limits.daily_minor);
  if (perTxn === null || daily === null) {
    return { http: 422, payload: { error: 'LIMIT_INVALID' } };
  }
  card.limits = { per_transaction_minor: perTxn, daily_minor: daily };
  card.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: { card: maskedCard(card, env) } };
}

function googlePayProvision({ store, id }) {
  const card = findCard(store, id);
  if (!card) return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  return { http: 503, payload: {
    error: 'ISSUER_NETWORK_TOKENIZATION_NOT_CONNECTED',
    card_id: card.id,
    card_last4: card.card_last4 ?? null,
    google_pay: {
      status: 'blocked_pending_issuer_tokenization',
      token_reference: null,
      provisioned: false
    }
  } };
}

/* Card authorization is denied until the issuer/network authorization
 * adapter is connected and verifies the live request. Local balances,
 * generated references, and internal records cannot authorize a purchase. */
function authorizeCard() {
  return { http: 503, payload: {
    error: 'LIVE_CARD_NETWORK_AUTHORIZATION_NOT_CONNECTED',
    approved: false,
    status: 'declined',
    hold_placed: false,
    debited_minor: 0,
    message: 'No local ledger debit or approval is permitted without a verified live issuer/network authorization.'
  } };
}

function visaCardGate(cards, binding, amountMinor) {
  if (!binding) return null;
  const card = cards.find((c) =>
    c.card_fingerprint === binding.card_fingerprint) ||
    (cards.filter((c) => c.card_last4 === binding.card_last4)
      .length === 1
      ? cards.find((c) => c.card_last4 === binding.card_last4)
      : null);
  if (!card) return null;
  if (card.status !== 'active') {
    return { response_code: '62', decline_reason: 'card_frozen' };
  }
  if (Number.isSafeInteger(amountMinor) &&
      amountMinor > card.limits.per_transaction_minor) {
    return { response_code: '61',
      decline_reason: 'per_transaction_limit' };
  }
  return null;
}

module.exports = {
  SAMPLE_BIN_STANDIN, PRODUCTION_SWAP_ENV, cardIssuingConfig,
  issueVirtualCard, maskedCard, setCardStatus, setCardLimits,
  googlePayProvision, authorizeCard, visaCardGate,
};
