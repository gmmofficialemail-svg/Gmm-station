/**
 * Welcome/GMM card-slot readiness — FAIL-CLOSED.
 * Four slots, shared Welcome/GMM Checking, no per-card balance;
 * $150,000 per-card limits and the NOT_ACTIVE sponsor credit limit
 * are limits, never balances. The Visa application is waiting for
 * Visa's decision. There is NO external issuer HTTP API here, env
 * values are never issuer/BIN evidence, no card is created or
 * activated, Google tokenization is closed, and authorization
 * never approves or places a hold against internal balances.
 */
import { ARCHITECTURE_SLOT_MAP } from './architecture-slots.js';

// Keep card readiness bound to the authoritative issuer-slot mapping so the
// card architecture list cannot silently diverge from its actual slot.
export const CARD_ARCHITECTURES = Object.freeze(
  [...ARCHITECTURE_SLOT_MAP.card_issuer_adapter_slot]);

// No env requirement can configure a card program.
export const CARD_ENV_REQUIREMENTS = Object.freeze([]);

const FORBIDDEN_STATIC = ['CARD_API_KEY', 'ISSUER_API_KEY',
  'PROCESSOR_API_KEY', 'INCREASE_API_KEY', 'PAYPAL_CLIENT_SECRET'];
const FORBIDDEN_FIELDS = ['pan', 'cardNumber', 'card_number',
  'cvv', 'cvc', 'securityCode'];
const present = (env, name) =>
  typeof env?.[name] === 'string' && env[name].trim().length > 0;

function rejectPanFields(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_FIELDS.includes(key)) {
      throw new Error('GMM_CARD_FULL_CARD_NUMBER_FORBIDDEN');
    }
    rejectPanFields(item, depth + 1);
  }
}

export function validateCardConfig(env = {}) {
  const forbidden = FORBIDDEN_STATIC.filter(n => present(env, n));
  return Object.freeze({
    implemented: true,
    configured: false,
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    missing_env_names: Object.freeze([]),
    missing: Object.freeze(['visa_application_decision']),
    invalid: Object.freeze([]),
    forbidden_static_credentials_present: Object.freeze(forbidden),
    values_exposed: false
  });
}

/** External issuer API removed: construction always fails closed. */
export class HttpCardIssuerAdapter {
  constructor() {
    const e = new Error('CARD_ISSUER_NOT_CONFIGURED');
    e.details = validateCardConfig({});
    throw e;
  }
}

export class CardCapability {
  constructor({ env = {} } = {}) { this.env = env; }
  readiness() {
    const config = validateCardConfig(this.env);
    return Object.freeze({
      capability: 'welcome_gmm_card_slots',
      architectures: CARD_ARCHITECTURES,
      implemented: true,
      configured: false,
      activated: false,
      card_usable: false,
      slot_count: 4,
      per_card_balance_minor: null,
      per_card_limit_minor: 15000000,
      sponsor_credit_limit_minor: 15000000,
      sponsor_credit_limit_status: 'NOT_ACTIVE',
      limits_are_balances: false,
      visa_application_status: 'waiting_decision',
      env_is_issuer_or_bin_evidence: false,
      external_issuer_api: false,
      google_pay_provisioned: false,
      issuer_program_required: true,
      missing: Object.freeze(['visa_application_decision',
        'bound_visa_bin_assignment_evidence']),
      forbidden_static_credentials_present:
        config.forbidden_static_credentials_present,
      values_exposed: false
    });
  }
  async requestCard() {
    return Object.freeze({
      created: false,
      status: 'blocked_pending_visa_decision',
      readiness: this.readiness(),
      card_usable: false,
      pan_returned: false,
      cvv_returned: false
    });
  }
  async activateCard() {
    return Object.freeze({
      activated: false,
      status: 'blocked_pending_visa_decision',
      card_usable: false,
      readiness: this.readiness()
    });
  }
  async freezeCard() {
    return Object.freeze({
      frozen: false,
      status: 'blocked_pending_visa_decision'
    });
  }
  authorize({ request } = {}) {
    rejectPanFields(request);
    const unknown = !request?.cardToken;
    return Object.freeze({
      decision: 'declined',
      reason: unknown ? 'UNKNOWN_CARD_BLOCKED'
        : 'VISA_APPLICATION_WAITING_DECISION',
      hold_placed: false,
      debited_minor: 0,
      clearing_touched: false
    });
  }
}

export const CARD_ACTIVATION_CHECKLIST = Object.freeze([
  'Visa decides the pending application (waiting)',
  'Welcome/GMM four slots on shared Welcome/GMM Checking; no per-card balance',
  '$150,000 per-card limits and NOT_ACTIVE sponsor credit limit are limits, not balances',
  'No BIN assigned, no network spendability, no Google Pay tokenization',
  'Env values are never issuer, BIN, sponsor or Google evidence',
  'No external issuer API and no internal network authorization',
  'Any future opening requires Lilith explicit approval'
]);
