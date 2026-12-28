'use strict';
/*
 * Welcome/GMM card-slot BIN gate.
 *
 * Welcome is Lilith's external bank and GMM holds exactly four card
 * slots drawing on shared Welcome/GMM Checking (no per-card balance).
 * The Visa application is WAITING for Visa's decision: no BIN is
 * assigned, no card is network-spendable, and Google Pay is closed.
 *
 * Environment values are NEVER issuer or BIN evidence. A typed BIN,
 * assignment reference, BID, certificate, or credential-shaped value
 * in env proves nothing and activates nothing; there is no env swap
 * that flips readiness or issues cards. The sample stand-in
 * (00000000) is a label only, never an assigned BIN.
 */

const SAMPLE_BIN_STANDIN = '00000000';

/* The one Welcome/GMM card program shape. $150,000 figures are LIMITS,
 * never balances: per-card per-transaction/daily limit defaults, and
 * separately one sponsor credit limit that is NOT_ACTIVE. Cards draw
 * on shared Welcome/GMM Checking; there is no per-card balance. */
const WELCOME_GMM_CARD_PROGRAM = Object.freeze({
  slot_count: 4,
  funding_account: 'Welcome/GMM Checking (shared)',
  per_card_balance_minor: null,
  per_card_per_transaction_limit_minor: 15000000,
  per_card_daily_limit_minor: 15000000,
  sponsor_credit_limit_minor: 15000000,
  sponsor_credit_limit_status: 'NOT_ACTIVE',
  limits_are_balances: false,
  visa_application_status: 'waiting_decision',
  bin_assigned: false,
  network_spendable: false,
  google_pay_provisioned: false,
  env_is_issuer_or_bin_evidence: false,
});

const BIN_AUTHORITY_ENV = Object.freeze([
  'GMM_CARD_BIN', 'GMM_BIN_ASSIGNMENT_REF',
  'GMM_BIN_EFFECTIVE_DATE', 'GMM_CARD_BIN_STANDIN',
]);

const CREDENTIAL_ENV = Object.freeze({
  visa_bid: 'GMM_VISA_BID',
  visa_project_id: 'GMM_VISA_PROJECT_ID',
  mle_key_id: 'GMM_VISA_MLE_KEY_ID',
  mle_client_cert: 'GMM_VISA_MLE_CLIENT_CERT_PEM',
  mle_private_key: 'GMM_VISA_MLE_PRIVATE_KEY_PEM',
  mle_server_cert: 'GMM_VISA_MLE_SERVER_CERT_PEM',
  two_way_ssl_cert: 'GMM_VISA_TWO_WAY_SSL_CERT_PEM',
  two_way_ssl_key: 'GMM_VISA_TWO_WAY_SSL_KEY_PEM',
  google_pay_issuer_id: 'GMM_GOOGLE_PAY_ISSUER_ID',
});

// Credential slots that must be filled for production readiness.
// Project id / client+server certs / Google Pay issuer id are
// integration slots, not production blockers for card spend.
const REQUIRED_CREDENTIALS = Object.freeze([
  'visa_bid', 'mle_key_id', 'mle_private_key',
  'two_way_ssl_cert', 'two_way_ssl_key',
]);

function has(env, name) {
  return !!(env && env[name] && String(env[name]).trim());
}

/*
 * BIN shape check only. A Visa-shaped BIN is 6 or 8 digits starting
 * with 4 and never the sample stand-in or all zeros. Shape is not
 * assignment and not evidence: assignable/assigned stay false here
 * whatever is typed or configured.
 */
function validateBin(input, opts = {}) {
  const raw = input === undefined || input === null
    ? '' : String(input).trim();
  const reasons = [];
  if (!raw) reasons.push('BIN_REQUIRED');
  else if (!/^\d+$/.test(raw)) reasons.push('BIN_DIGITS_ONLY');
  else {
    if (![6, 8].includes(raw.length)) {
      reasons.push('BIN_LENGTH_6_OR_8');
    }
    if (/^0+$/.test(raw)) reasons.push('BIN_ALL_ZERO');
    if (raw === SAMPLE_BIN_STANDIN || raw === '000000') {
      reasons.push('BIN_SAMPLE_STANDIN_NOT_ASSIGNED');
    }
    if (opts.requireVisaPrefix !== false && raw[0] !== '4') {
      reasons.push('BIN_VISA_PREFIX_REQUIRED');
    }
  }
  const shapeValid = reasons.length === 0;
  return {
    bin: /^\d+$/.test(raw) ? raw : null,
    length: /^\d+$/.test(raw) ? raw.length : 0,
    network: 'Visa (application waiting)',
    valid: shapeValid,
    shape_valid: shapeValid,
    // Shape/env is never assignment evidence.
    assignable: false,
    assigned: false,
    assignment_evidence: false,
    stand_in: raw === SAMPLE_BIN_STANDIN || raw === '000000',
    reasons,
  };
}

function standinBin() {
  // Env cannot shape even the stand-in label.
  return SAMPLE_BIN_STANDIN;
}

function credentialsState(env) {
  const configured = {};
  for (const [slot, name] of Object.entries(CREDENTIAL_ENV)) {
    configured[slot + '_configured'] = has(env, name);
  }
  const missing = REQUIRED_CREDENTIALS
    .filter((slot) => !configured[slot + '_configured'])
    .map((slot) => CREDENTIAL_ENV[slot]);
  return { configured, missing, complete: missing.length === 0 };
}

function binAuthorityConfig(env = process.env) {
  const assignedRaw = env && env.GMM_CARD_BIN
    ? String(env.GMM_CARD_BIN).trim() : '';
  const validation = validateBin(assignedRaw);
  const assignmentRefConfigured = has(env, 'GMM_BIN_ASSIGNMENT_REF');
  const effectiveDateConfigured = has(env, 'GMM_BIN_EFFECTIVE_DATE');
  const assignmentConfigured = validation.shape_valid && assignmentRefConfigured;
  // An environment string is not external Visa evidence. This repo has no
  // verifier wired to validate a Visa BIN assignment, so never mark it live.
  const binAssigned = false;
  const credentials = credentialsState(env);
  const productionReady = false;

  const missing = [];
  missing.push('visa_application_decision');
  if (!validation.shape_valid) missing.push('visa_assigned_bin');
  if (!assignmentRefConfigured) {
    missing.push('GMM_BIN_ASSIGNMENT_REF');
  }
  if (assignmentConfigured) missing.push('bound_visa_bin_assignment_evidence');
  else if (!validation.shape_valid || !assignmentRefConfigured) missing.push('bound_visa_bin_assignment_evidence');
  missing.push(...credentials.missing);

  const status = assignmentConfigured
    ? 'assignment_configured_unverified'
    : assignedRaw
      ? 'assignment_incomplete_or_invalid'
      : 'stand_in_until_visa_assignment';

  return {
    infrastructure: 'welcome_gmm_card_slot_bin_gate',
    issuer: 'Welcome/GMM',
    card_program: WELCOME_GMM_CARD_PROGRAM,
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    bin_authority: 'Visa',
    authorization_engine: 'superwoman',
    product: 'Welcome/GMM card slots (Visa application waiting)',
    project: 'Gmm',
    slot: {
      status,
      environment: [...BIN_AUTHORITY_ENV],
      assignment_reference_configured: assignmentRefConfigured,
      effective_date_configured: effectiveDateConfigured,
      // Reference value itself is not echoed back.
      assignment_reference_echoed: false,
    },
    active_bin: standinBin(),
    assigned_bin: null,
    active_bin_kind: 'stand_in_sample',
    assignment_candidate_configured: assignmentConfigured,
    bin_assigned: binAssigned,
    bin_validation: assignedRaw
      ? validation
      : { ...validateBin(SAMPLE_BIN_STANDIN),
          note: 'sample stand-in active; no assigned BIN configured' },
    credentials_stand_in: {
      slots: credentials.configured,
      // Presence in env is not production credential evidence.
      complete: false,
      env_presence_only: true,
      secrets_in_code: false,
    },
    production_readiness: {
      ready: productionReady,
      spendable_on_network: productionReady,
      missing,
      checklist: {
        visa_assigned_bin_valid: false,
        visa_shaped_bin_configured: validation.shape_valid,
        assignment_reference_configured: assignmentRefConfigured,
        credentials_complete: credentials.complete,
        google_pay_issuer_id_configured:
          credentials.configured.google_pay_issuer_id_configured,
      },
    },
    integration_entry: {
      bin_authority_readiness: 'GET /v1/cards/bin-authority',
      bin_validate: 'POST /v1/cards/bin/validate',
      card_readiness: 'GET /v1/cards/readiness',
      outside_store_readiness:
        'GET /v1/cards/outside-store/readiness',
      four_card_lifecycle: 'GET /v1/cards/program',
      issue_virtual_card: 'POST /v1/cards/virtual',
      authorize: 'POST /v1/cards/authorize',
      visa_callbacks: [
        'POST /visa/authorizations', 'POST /visa/purchases',
        'POST /visa/completions', 'POST /visa/returns',
        'POST /visa/atm', 'POST /visa/inquiries',
        'POST /visa/adjustments',
      ],
    },
    seamless_visa_assignment_swap: {
      available: false,
      env_swap_activates: false,
      rebuild_required: true,
      code_change_required: true,
      steps: [
        'Visa decides the pending application (waiting)',
        'Only a real Visa decision plus bound assignment evidence, ' +
          'reviewed and approved by Lilith, can change this gate',
        'Setting environment values alone changes nothing',
      ],
      invalid_assignment_falls_back_to_stand_in: true,
      stand_in_cards_spendable_on_network: false,
    },
    secrets_in_code: false,
  };
}

module.exports = {
  SAMPLE_BIN_STANDIN, WELCOME_GMM_CARD_PROGRAM,
  BIN_AUTHORITY_ENV, CREDENTIAL_ENV,
  REQUIRED_CREDENTIALS, validateBin, binAuthorityConfig,
};
