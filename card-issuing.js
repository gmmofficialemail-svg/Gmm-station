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
  const networkReady = authority.production_readiness.ready;
  return {
    issuer: 'GMM',
    authorization_engine: 'superwoman',
    product: 'VisaNet Connect - Issuing',
    project: 'Gmm',
    mode: networkReady ? 'production_configured'
      : bin.bin_assigned ? 'bin_assigned_credentials_pending'
        : 'stand_in_until_production',
    bin: bin.bin,
    bin_assigned: bin.bin_assigned,
    bin_source: bin.bin_source,
    bin_authority: authority,
    production_readiness: authority.production_readiness,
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

function issueVirtualCard({ store, body = {}, env = process.env,
  save = () => {} }) {
  const name = String(body.cardholder_name || body.name || '')
    .trim().slice(0, 80);
  if (!name) {
    return { http: 422, payload: { error: 'CARDHOLDER_NAME_REQUIRED' } };
  }
  const perTxn = limitOf(body.per_transaction_limit_minor, 15000000);
  const daily = limitOf(body.daily_limit_minor, 15000000);
  if (perTxn === null || daily === null) {
    return { http: 422, payload: { error: 'LIMIT_INVALID',
      message: 'Limits are positive minor units.' } };
  }
  const cfg = cardIssuingConfig(env);
  let pan = generatePan(cfg.bin);
  while (store.some((c) => c.card_fingerprint === fingerprintOf(pan))) {
    pan = generatePan(cfg.bin);
  }
  const cvv = String(crypto.randomInt(100, 1000));
  const now = new Date();
  const card = {
    id: 'card_' + crypto.randomBytes(12).toString('hex'),
    kind: 'virtual', network: 'Visa', issuer: 'GMM',
    cardholder_name: name,
    account_id: String(body.account_id || 'checking').trim() ||
      'checking',
    bin: cfg.bin, bin_assigned: cfg.bin_assigned,
    card_last4: pan.slice(-4),
    card_fingerprint: fingerprintOf(pan),
    cvv_hash: crypto.createHash('sha256')
      .update('gmm-cvv:' + pan + ':' + cvv).digest('hex'),
    expiry_month: now.getUTCMonth() + 1,
    expiry_year: now.getUTCFullYear() + 3,
    status: 'active',
    limits: { per_transaction_minor: perTxn, daily_minor: daily },
    google_pay: {
      tokenization_slot: 'ready',
      status: cfg.google_pay.issuer_id_configured
        ? 'ready_to_provision' : 'slot_ready_issuer_id_pending',
      token_reference: null,
    },
    created_at: now.toISOString(), updated_at: now.toISOString(),
  };
  store.push(card);
  save();
  return { http: 201, payload: {
    card: maskedCard(card, env),
    // Returned once, never persisted: she puts these in Google Pay /
    // the rent portal herself.
    pan_once: pan, cvv_once: cvv,
    expiration_date: maskedCard(card, env).expiry,
    expiry_month: card.expiry_month,
    expiry_year: card.expiry_year,
    bin_assigned: cfg.bin_assigned,
    spendable_on_network: cfg.spendable_on_network &&
      card.bin_assigned,
    mode: cfg.mode,
  } };
}

function findCard(store, id) {
  return store.find((c) => c.id === id) || null;
}
function setCardStatus({ store, id, status, env = process.env,
  save = () => {} }) {
  const card = findCard(store, id);
  if (!card) return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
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

function googlePayProvision({ store, id, env = process.env,
  save = () => {} }) {
  const card = findCard(store, id);
  if (!card) return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  const cfg = cardIssuingConfig(env);
  card.google_pay.status = cfg.google_pay.issuer_id_configured
    ? 'ready_to_provision' : 'slot_ready_issuer_id_pending';
  card.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: {
    card_id: card.id, card_last4: card.card_last4,
    network: 'Visa', issuer: 'GMM',
    google_pay: {
      tokenization_slot: 'ready',
      status: card.google_pay.status,
      issuer_id_configured: cfg.google_pay.issuer_id_configured,
      // No fake token: a real device token comes from Google Pay
      // tokenization once the production issuer id is configured.
      token_reference: null, provisioned: false,
      next: cfg.google_pay.issuer_id_configured
        ? 'provision_in_google_pay_with_pan_once'
        : 'set GMM_GOOGLE_PAY_ISSUER_ID at production swap',
    },
  } };
}

/*
 * Superwoman authorization over GMM Checking for an issued card.
 * Approve bound amount + card, debit ledger once (idempotent by
 * reference), decline plain: frozen 62, limit 61, insufficient 51.
 */
function authorizeCard({ cards, authorizations, checking, clearing,
  body = {}, env = process.env, save = () => {} }) {
  const reference = String(body.reference || body.transaction_id || '')
    .trim();
  if (!reference || /\s/.test(reference) || reference.length > 200) {
    return { http: 422, payload: {
      error: 'TRANSACTION_REFERENCE_REQUIRED' } };
  }
  const prior = authorizations.find((a) => a.reference === reference);
  if (prior) {
    return { http: 200, payload: { ...prior.response, duplicate: true } };
  }
  const amountMinor = body.amount_minor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return { http: 422, payload: { error: 'AMOUNT_NOT_BOUND' } };
  }
  let card = body.card_id ? findCard(cards, String(body.card_id)) : null;
  if (!card && /^\d{4}$/.test(String(body.card_last4 || ''))) {
    const matches = cards.filter(
      (c) => c.card_last4 === String(body.card_last4));
    if (matches.length === 1) card = matches[0];
  }
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND',
      message: 'No issued GMM card bound. Nothing debited.' } };
  }
  if (!checking || !Number.isSafeInteger(checking.balance_minor)) {
    return { http: 409, payload: {
      error: 'GMM_BALANCE_NOT_IN_LEDGER' } };
  }
  if (!Number.isSafeInteger(clearing.balance_minor)) {
    clearing.balance_minor = 0;
  }
  const now = new Date().toISOString();
  const base = { reference, card_id: card.id,
    card_last4: card.card_last4, issuer: 'GMM',
    authorization_engine: 'superwoman', account: 'GMM Checking',
    currency: 'USD', amount_minor: amountMinor,
    channel: String(body.channel || 'card').slice(0, 40) };
  const decline = (code, reason) => {
    const response = { ...base, approved: false,
      response_code: code, status: 'declined',
      decline_reason: reason, debited_minor: 0,
      balance_minor: checking.balance_minor };
    authorizations.push({ ...base, direction: 'debit', response,
      at: now });
    save();
    return { http: 200, payload: response };
  };
  if (card.status !== 'active') return decline('62', 'card_frozen');
  if (amountMinor > card.limits.per_transaction_minor) {
    return decline('61', 'per_transaction_limit');
  }
  const day = now.slice(0, 10);
  const spentToday = authorizations
    .filter((a) => a.card_id === card.id && a.response &&
      a.response.approved && String(a.at).startsWith(day))
    .reduce((s, a) => s + a.amount_minor, 0);
  if (spentToday + amountMinor > card.limits.daily_minor) {
    return decline('61', 'daily_limit');
  }
  if (checking.balance_minor < amountMinor) {
    return decline('51', 'insufficient_funds');
  }
  checking.balance_minor -= amountMinor;
  clearing.balance_minor += amountMinor;
  const journal = [
    { account_id: checking.id, debit_minor: amountMinor,
      credit_minor: 0 },
    { account_id: clearing.id, debit_minor: 0,
      credit_minor: amountMinor },
  ];
  const response = { ...base, approved: true, response_code: '00',
    status: 'approved',
    authorization_code: crypto.createHash('sha256')
      .update('gmm-card-auth:' + reference).digest('hex')
      .slice(0, 6).toUpperCase(),
    debited_minor: amountMinor,
    balance_minor: checking.balance_minor,
    balance_after_minor: checking.balance_minor,
    bin_assigned: card.bin_assigned,
    spendable_on_network: cardIssuingConfig(env)
      .spendable_on_network && card.bin_assigned };
  authorizations.push({ ...base, direction: 'debit', journal,
    response, at: now });
  save();
  return { http: 200, payload: response };
}

/*
 * Gate for Visa callbacks: if the bound card is an issued GMM card
 * that is frozen or over its per-transaction limit, decline plain.
 * Unknown/sandbox cards keep the existing callback behavior.
 */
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
