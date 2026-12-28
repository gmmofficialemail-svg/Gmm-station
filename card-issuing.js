'use strict';
/*
 * Welcome/GMM card slots (four slots, shared Welcome/GMM Checking,
 * no per-card balance). The Visa application is waiting for Visa's
 * decision: no BIN assigned, no network spendability, Google Pay
 * closed. There is NO external issuer API in this module and env
 * values are never issuer/BIN evidence.
 * Fail-closed: no local PAN/CVV generation, no local active status,
 * no internal-balance network authorization. $150,000 figures are
 * per-card limit defaults and a NOT_ACTIVE sponsor credit limit,
 * never balances.
 */
const { binAuthorityConfig, WELCOME_GMM_CARD_PROGRAM } =
  require('./bin-authority.js');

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
    issuer: 'Welcome/GMM',
    external_issuer_api: false,
    card_program: WELCOME_GMM_CARD_PROGRAM,
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    authorization_engine: 'superwoman',
    product: 'Welcome/GMM card slots (Visa application waiting)',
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
      missing: [...authority.production_readiness.missing, 'visa_application_decision'],
    },
    issuer_adapter_connected: false,
    credentials,
    credentials_complete: credentialsComplete,
    google_pay: {
      issuer_id_configured: has(env, 'GMM_GOOGLE_PAY_ISSUER_ID'),
      // Env presence is not Google tokenization evidence.
      tokenization_slot: 'blocked_pending_visa_decision',
      provisioned: false,
      spendable: false,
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
      available: false,
      env_swap_activates: false,
      rebuild_required: true,
      code_change_required: true,
      set_environment: [...PRODUCTION_SWAP_ENV],
    },
    spendable_on_network: networkReady,
    secrets_in_code: false,
  };
}

function limitOf(v, fallback) {
  if (v === undefined || v === null) return fallback;
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}

function maskedCard(card, env = process.env) {
  const cfg = cardIssuingConfig(env);
  // A stored 'active'/'bin_assigned'/Google claim is not evidence
  // while the Visa application is waiting; never echo it as fact.
  const restrictive = ['frozen', 'blocked', 'closed']
    .includes(card.status) ? card.status
    : 'blocked_pending_visa_decision';
  return {
    id: card.id, kind: 'virtual',
    network: 'Visa (application waiting)',
    issuer: 'Welcome/GMM', cardholder_name: card.cardholder_name,
    account_id: card.account_id,
    masked_pan: card.card_last4
      ? '•••• •••• •••• ' + card.card_last4 : null,
    card_last4: card.card_last4 || null,
    bin: null, bin_assigned: false,
    expiry: card.expiry_month && card.expiry_year
      ? String(card.expiry_month).padStart(2, '0') + '/' +
        String(card.expiry_year).slice(-2) : null,
    status: restrictive,
    limits: card.limits || {
      per_transaction_minor:
        WELCOME_GMM_CARD_PROGRAM.per_card_per_transaction_limit_minor,
      daily_minor:
        WELCOME_GMM_CARD_PROGRAM.per_card_daily_limit_minor },
    limits_are_balances: false,
    balance_minor: null,
    google_pay: { status: 'blocked_pending_visa_decision',
      token_reference: null, provisioned: false },
    spendable_on_network: false,
    visa_application_status: cfg.visa_application_status,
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
    status: 'blocked_pending_visa_decision',
    card_created: false,
    card_usable: false,
    pan_returned: false,
    cvv_returned: false,
    records_created: 0,
    message: 'No card number, CVV, active status, or spendability is generated locally. Welcome/GMM slots stay blocked while the Visa application is waiting.'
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
  if (perTxn === null || daily === null ||
      perTxn > WELCOME_GMM_CARD_PROGRAM
        .per_card_per_transaction_limit_minor ||
      daily > WELCOME_GMM_CARD_PROGRAM.per_card_daily_limit_minor) {
    return { http: 422, payload: { error: 'LIMIT_INVALID',
      message: 'Limits cannot exceed the $150,000 per-card limit; ' +
        'limits are not balances.' } };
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
  // Fail closed: unknown, ambiguous, unbound, non-active, or
  // over-limit cards are DECLINED, never passed through (null
  // previously meant "no objection" and let unknown cards approve
  // in the old callback path). While the Visa application is
  // waiting every network card is declined regardless of any
  // stored status/limit claim.
  if (!binding || !binding.card_last4) {
    return { response_code: '14', decline_reason: 'unknown_card' };
  }
  const list = Array.isArray(cards) ? cards : [];
  const byFingerprint = binding.card_fingerprint
    ? list.filter((c) =>
        c.card_fingerprint === binding.card_fingerprint) : [];
  const matches = byFingerprint.length
    ? byFingerprint
    : list.filter((c) => c.card_last4 === binding.card_last4);
  if (matches.length !== 1) {
    return { response_code: '14', decline_reason: 'unknown_card' };
  }
  const card = matches[0];
  if (card.status === 'frozen' || card.status === 'blocked' ||
      card.status === 'closed') {
    return { response_code: '62', decline_reason: 'card_frozen' };
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return { response_code: '13', decline_reason: 'invalid_amount' };
  }
  const limit = card.limits &&
      Number.isSafeInteger(card.limits.per_transaction_minor)
    ? Math.min(card.limits.per_transaction_minor,
        WELCOME_GMM_CARD_PROGRAM.per_card_per_transaction_limit_minor)
    : WELCOME_GMM_CARD_PROGRAM.per_card_per_transaction_limit_minor;
  if (amountMinor > limit) {
    return { response_code: '61',
      decline_reason: 'per_transaction_limit' };
  }
  return { response_code: '91',
    decline_reason: 'visa_application_waiting' };
}

module.exports = {
  SAMPLE_BIN_STANDIN, PRODUCTION_SWAP_ENV, cardIssuingConfig,
  issueVirtualCard, maskedCard, setCardStatus, setCardLimits,
  googlePayProvision, authorizeCard, visaCardGate,
};
