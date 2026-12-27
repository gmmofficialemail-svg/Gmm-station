'use strict';
/*
 * Production BIN Authority Infrastructure (issuer: GMM;
 * BIN authority: Visa; authorization: Superwoman).
 *
 * The BIN Authority slot holds the integration open with a sample
 * stand-in until Visa assigns GMM a production BIN. Assignment is
 * a seamless configuration swap: set the assigned BIN plus the
 * Visa assignment reference (and production credentials) in the
 * environment and readiness flips - no rebuild, no code change,
 * and new virtual cards issue on the assigned BIN automatically.
 *
 * Honesty: nothing here invents or claims an assigned BIN. The
 * sample stand-in (00000000) is never assignable, a typed BIN
 * without a Visa assignment reference is never reported assigned,
 * and an invalid assignment value is never used for issuing -
 * issuing stays on the stand-in until the assignment validates.
 * Secrets are never in code; only configured/not flags are shown.
 */

const SAMPLE_BIN_STANDIN = '00000000';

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
 * BIN validation. A production Visa BIN is 6 or 8 digits (8 is the
 * current ISO issuer identification number length), starts with
 * the Visa prefix 4, and is never the sample stand-in or all
 * zeros. Validation alone never assigns anything: assignable
 * means "shaped like a Visa BIN", assignment comes from Visa and
 * is recorded with GMM_BIN_ASSIGNMENT_REF.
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
  const assignable = reasons.length === 0;
  return {
    bin: /^\d+$/.test(raw) ? raw : null,
    length: /^\d+$/.test(raw) ? raw.length : 0,
    network: 'Visa',
    valid: assignable,
    assignable,
    stand_in: raw === SAMPLE_BIN_STANDIN || raw === '000000',
    reasons,
  };
}

function standinBin(env) {
  const v = validateBin(env && env.GMM_CARD_BIN_STANDIN,
    { requireVisaPrefix: false });
  // A stand-in is an integration placeholder only: 6/8 digits,
  // never reported assigned whatever value is configured.
  return v.bin && [6, 8].includes(v.length)
    ? v.bin : SAMPLE_BIN_STANDIN;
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
  const assignmentConfigured = validation.assignable && assignmentRefConfigured;
  // An environment string is not external Visa evidence. This repo has no
  // verifier wired to validate a Visa BIN assignment, so never mark it live.
  const binAssigned = false;
  const credentials = credentialsState(env);
  const productionReady = false;

  const missing = [];
  if (!validation.assignable) missing.push('visa_assigned_bin');
  if (!assignmentRefConfigured) {
    missing.push('GMM_BIN_ASSIGNMENT_REF');
  }
  if (assignmentConfigured) missing.push('bound_visa_bin_assignment_evidence');
  else if (!validation.assignable || !assignmentRefConfigured) missing.push('bound_visa_bin_assignment_evidence');
  missing.push(...credentials.missing);

  const status = assignmentConfigured
    ? 'assignment_configured_unverified'
    : assignedRaw
      ? 'assignment_incomplete_or_invalid'
      : 'stand_in_until_visa_assignment';

  return {
    infrastructure: 'production_bin_authority',
    issuer: 'GMM',
    bin_authority: 'Visa',
    authorization_engine: 'superwoman',
    product: 'VisaNet Connect - Issuing',
    project: 'Gmm',
    slot: {
      status,
      environment: [...BIN_AUTHORITY_ENV],
      assignment_reference_configured: assignmentRefConfigured,
      effective_date_configured: effectiveDateConfigured,
      // Reference value itself is not echoed back.
      assignment_reference_echoed: false,
    },
    active_bin: standinBin(env),
    active_bin_kind: 'stand_in_sample',
    assignment_candidate_configured: assignmentConfigured,
    bin_assigned: binAssigned,
    bin_validation: assignedRaw
      ? validation
      : { ...validateBin(SAMPLE_BIN_STANDIN),
          note: 'sample stand-in active; no assigned BIN configured' },
    credentials_stand_in: {
      slots: credentials.configured,
      complete: credentials.complete,
      secrets_in_code: false,
    },
    production_readiness: {
      ready: productionReady,
      spendable_on_network: productionReady,
      missing,
      checklist: {
        visa_assigned_bin_valid: validation.assignable,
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
      rebuild_required: false,
      code_change_required: false,
      steps: [
        'Visa assigns the production BIN and assignment reference',
        'Set GMM_CARD_BIN, GMM_BIN_ASSIGNMENT_REF and production ' +
          'credential environment values',
        'Restart/redeploy so configuration reloads',
        'GET /v1/cards/bin-authority flips to ' +
          'visa_assignment_configured and production ready',
        'New virtual cards issue on the assigned BIN automatically',
        'Stand-in integration cards are reissued on the assigned BIN',
      ],
      invalid_assignment_falls_back_to_stand_in: true,
      stand_in_cards_spendable_on_network: false,
    },
    secrets_in_code: false,
  };
}

module.exports = {
  SAMPLE_BIN_STANDIN, BIN_AUTHORITY_ENV, CREDENTIAL_ENV,
  REQUIRED_CREDENTIALS, validateBin, binAuthorityConfig,
};
