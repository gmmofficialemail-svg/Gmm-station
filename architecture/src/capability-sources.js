/**
 * Capability sources under Lilith's rule: no third parties, no static
 * keys, no payment processor.
 *
 * Welcome is her external bank. Recipient destinations (bank, Venmo, card,
 * Cash App, Western Union, MoneyGram, OnePay) are destinations only —
 * they never sit behind Welcome, never authorize, orchestrate, hold
 * balance truth, or settle alone. The former PayPal Payouts, external
 * Increase, Unit, and external-issuer adapters are removed; their export
 * names remain only as fail-closed stubs so stale callers (index.js,
 * capability-map-120.js, server.js) get a clear refusal, never a dispatch.
 *
 * Architecture 02 is performed inside GMM: intent, authorization,
 * reservation, orchestration, routing, ledger, reconciliation and receipt
 * are owned by GMM/Superwoman (capability-engine.js). Architecture 03 is
 * dynamic workload identity only (no-static-keys.js); no credential is
 * retrieved for anybody.
 *
 * Truthful states: implemented (code present+tested) != configured (no
 * forbidden third-party/static name present) != activated (bound Welcome
 * evidence). Fail closed. No money is sent and no card is issued by
 * importing this module.
 */
import { isBoundVerifiedEvidence, separateBalances } from './architecture-slots.js';
import {
  validateNoStaticKeysConfig, staticCredentialEnvNamesPresent,
} from './no-static-keys.js';

/** Architecture 02, performed inside GMM: who decides what. */
export const NO_PAYMENT_PROCESSOR = Object.freeze({
  architecture: '02',
  capability: 'payment_intent_authorization_reservation_orchestration_routing_ledger_reconciliation_receipt_inside_gmm',
  performed_inside_gmm: true,
  orchestration_owner: 'gmm_superwoman_capability_engine',
  decision_authority: 'gmm_capability_engine',
  balance_truth: 'gmm_ledger',
  external_bank: 'welcome',
  third_parties: Object.freeze([]),
  destination_role: 'recipient_destination_only_execute_bound_instruction_return_evidence',
  destination_is_processor: false,
  destination_can_authorize: false,
  destination_can_orchestrate: false,
  destination_can_settle_alone: false,
  third_party_fallback_dependence: false,
});

/**
 * A destination may receive only a decision GMM already made inside the
 * machine (intent + authorization + reservation + routing). Direct or
 * destination-led submission without that envelope is rejected.
 */
export function assertGmmDecision(decision, { intentId, amountMinor } = {}) {
  const ok = decision
    && decision.decidedBy === 'gmm_superwoman'
    && decision.orchestration === 'inside_gmm'
    && decision.intentId === intentId
    && decision.amountMinor === amountMinor
    && decision.authorizationState === 'authorized_reserved';
  if (!ok) throw new Error('GMM_DECISION_ENVELOPE_REQUIRED_DESTINATION_CANNOT_AUTHORIZE');
  return Object.freeze({ ...decision });
}

const present = (env, name) => typeof env?.[name] === 'string' && env[name].trim().length > 0;
const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 512;

// --------------------------------------------------------------- Welcome --
export const WELCOME_ARCHITECTURES = Object.freeze(
  ['01', '02', '03', '08', '09', '10', '11', '12', '29', '30', '31']);
export const DESTINATION_KINDS = Object.freeze(
  ['bank', 'venmo', 'card', 'cash_app', 'western_union', 'moneygram', 'onepay']);
/**
 * No env name configures Welcome and no credential name exists for her.
 * The one optional honest name is the Welcome evidence-approver URL
 * (a GMM/Welcome endpoint, not a credential).
 */
export const WELCOME_ENV_REQUIREMENTS = Object.freeze([
  { name: 'GMM_WELCOME_EVIDENCE_APPROVER_URL', required: false,
    external: 'Optional Welcome evidence-approver HTTPS URL. Endpoint only; no credential, no static key.' },
]);

export function validateWelcomeConfig(env = {}) {
  const forbidden = staticCredentialEnvNamesPresent(env);
  const invalid = forbidden.map(n => `STATIC_CREDENTIAL_FORBIDDEN:${n}`);
  if (present(env, 'GMM_WELCOME_EVIDENCE_APPROVER_URL')) {
    try {
      if (new URL(env.GMM_WELCOME_EVIDENCE_APPROVER_URL).protocol !== 'https:') {
        invalid.push('GMM_WELCOME_EVIDENCE_APPROVER_URL_MUST_USE_HTTPS');
      }
    } catch { invalid.push('GMM_WELCOME_EVIDENCE_APPROVER_URL_INVALID_URL'); }
  }
  return Object.freeze({
    source: 'welcome_external_bank',
    external_bank: 'welcome',
    architectures: WELCOME_ARCHITECTURES,
    implemented: true,
    configured: invalid.length === 0,
    missing_env_names: Object.freeze([]),
    invalid: Object.freeze(invalid),
    forbidden_static_credentials_present: forbidden,
    third_parties: Object.freeze([]),
    destinations_only: true,
    secret_handling: 'dynamic_workload_identity_no_static_keys_no_retrieval',
    no_payment_processor: NO_PAYMENT_PROCESSOR,
    values_exposed: false,
  });
}

/**
 * Destination recipient shape/consent validation only. A destination is a
 * recipient reference, never a provider: fields claiming a processor,
 * provider, issuer, or sponsor role are rejected outright.
 */
export function validateDestinationRecipient(
  { destinationKind, recipientReference, consentReference, ...rest } = {}) {
  const reasons = [];
  if (!DESTINATION_KINDS.includes(destinationKind)) reasons.push('destination_kind_invalid');
  if (!str(recipientReference)) reasons.push('recipient_reference_required');
  if (!str(consentReference)) reasons.push('recipient_consent_reference_required');
  for (const field of ['processor', 'provider', 'issuer', 'sponsor', 'partner']) {
    if (rest[field] !== undefined) reasons.push(`destination_must_not_claim_${field}_role`);
  }
  return Object.freeze({
    valid: reasons.length === 0, reasons: Object.freeze(reasons),
    destination_kind: destinationKind ?? null,
    note: 'shape/consent-reference validation only; bound Welcome evidence is authoritative for delivery',
    architectures: Object.freeze(['05', '09', '29']),
  });
}

/**
 * Bind Welcome settlement evidence to a dispatched intent. Only evidence
 * bound to the exact intent, amount, and Welcome reference, with a settled
 * status, counts; everything else stays processing/failed truthfully.
 * Receipt is stamped by the caller last, after reconciliation.
 */
export function bindWelcomeSettlementEvidence(
  { intentId, welcomeReference, amountMinor, evidence = null } = {}) {
  const status = String(evidence?.status ?? '').toLowerCase();
  const bound = evidence?.transferId === intentId
    && evidence?.amountMinor === amountMinor
    && str(welcomeReference)
    && evidence?.welcomeReference === welcomeReference
    && str(evidence?.evidenceReference);
  if (bound && ['settled', 'complete', 'completed'].includes(status)) {
    return Object.freeze({
      verified: true, status: 'settled', transferId: intentId,
      providerReference: welcomeReference, welcomeReference, amountMinor,
      evidenceReference: evidence.evidenceReference,
      source: 'welcome_external_bank',
      settlement_authority: 'gmm_capability_engine_apply_delivery_evidence',
      destination_alone_settles: false,
      architectures: Object.freeze(['02', '11', '12', '29', '31']),
    });
  }
  const terminalFailure = ['failed', 'returned', 'rejected', 'canceled', 'cancelled'].includes(status);
  return Object.freeze({
    verified: false,
    status: terminalFailure && bound ? 'failed' : 'processing',
    settlement_confirmed: false,
    missing: Object.freeze(bound
      ? ['welcome_settlement_evidence'] : ['welcome_evidence_not_bound_to_intent']),
    source: 'welcome_external_bank',
  });
}

export class WelcomeCapability {
  constructor({ env = {} } = {}) { this.env = env; }
  readiness({ activationEvidence = null } = {}) {
    const config = validateWelcomeConfig(this.env);
    const activated = config.configured
      && isBoundVerifiedEvidence(activationEvidence, { source: 'welcome_external_bank' });
    return Object.freeze({
      capability: 'welcome_external_bank_sending',
      source: 'welcome_external_bank', external_bank: 'welcome',
      architectures: WELCOME_ARCHITECTURES,
      implemented: true, configured: config.configured, activated,
      destinations_only: true, third_parties: Object.freeze([]),
      missing: Object.freeze([
        ...config.invalid.map(n => `invalid:${n}`),
        ...(activated ? [] : ['bound_welcome_activation_evidence']),
      ]),
      no_payment_processor: NO_PAYMENT_PROCESSOR,
      no_static_keys: validateNoStaticKeysConfig(this.env),
      values_exposed: false,
    });
  }
}

/** The one capability-source report: Welcome, destinations only. */
export function capabilitySourcesReport({ env = {}, welcomeEvidence = null } = {}) {
  const welcome = new WelcomeCapability({ env })
    .readiness({ activationEvidence: welcomeEvidence });
  return Object.freeze({
    reading: 'welcome_is_the_external_bank_destinations_only_no_third_parties',
    external_bank: 'welcome',
    destinations_only: true,
    destination_kinds: DESTINATION_KINDS,
    third_parties: Object.freeze([]),
    sending: Object.freeze({ welcome }),
    any_sending_activated: welcome.activated,
    no_payment_processor: NO_PAYMENT_PROCESSOR,
    no_static_keys: validateNoStaticKeysConfig(env),
    values_exposed: false,
  });
}

/** Reconcile-then-receipt-last helper (12+29). */
export async function reconcileAndStampReceipt({ evidence, reconcile } = {}) {
  if (!evidence?.verified) {
    return Object.freeze({ settlement_confirmed: false, reconciled: false, receipt_stamped: null, evidence });
  }
  if (typeof reconcile !== 'function') {
    return Object.freeze({ settlement_confirmed: true, reconciled: false, receipt_stamped: null,
      missing: Object.freeze(['reconciliation_before_receipt']), evidence });
  }
  await reconcile({ transferId: evidence.transferId, providerReference: evidence.providerReference });
  return Object.freeze({ settlement_confirmed: true, reconciled: true,
    receipt_stamped: 'last_after_reconciliation', evidence });
}

export { separateBalances };

// ---------------------------------------------------------------------------
// Removed third parties: fail-closed compatibility stubs. No network call,
// no credential, no dispatch, no settlement — ever. Stale callers must
// migrate to Welcome/destination-only code; these stubs only make the
// refusal explicit instead of crashing an import.
// ---------------------------------------------------------------------------
const removedConfig = (source, env) => Object.freeze({
  source, removed: true, implemented: false, configured: false,
  environment: 'removed', missing_env_names: Object.freeze([]),
  invalid: Object.freeze(['THIRD_PARTY_REMOVED_WELCOME_ONLY']),
  forbidden_static_credentials_present: staticCredentialEnvNamesPresent(env),
  secret_handling: 'no_static_keys_no_retrieval',
  no_payment_processor: NO_PAYMENT_PROCESSOR, values_exposed: false,
});
const removedReadiness = (capability, source, env) => Object.freeze({
  capability, source, removed: true,
  implemented: false, configured: false, activated: false,
  missing: Object.freeze(['third_party_removed_welcome_only']),
  no_payment_processor: NO_PAYMENT_PROCESSOR,
  no_static_keys: validateNoStaticKeysConfig(env), values_exposed: false,
});
const removedEvidence = source => Object.freeze({
  verified: false, status: 'processing', settlement_confirmed: false,
  missing: Object.freeze(['third_party_removed_welcome_only']), source,
});

export const PAYPAL_ARCHITECTURES = Object.freeze([]);
export const PAYPAL_ENV_REQUIREMENTS = Object.freeze([]);
export const PAYPAL_PURPOSES = Object.freeze([]);
export function validatePayPalConfig(env = {}) {
  return removedConfig('paypal_business_account', env);
}
export function validatePayPalRecipient() {
  return Object.freeze({
    valid: false, reasons: Object.freeze(['third_party_removed_welcome_only']),
    architectures: Object.freeze([]),
  });
}
export class PayPalPayoutsAdapter {
  constructor() { throw new Error('PAYPAL_REMOVED_NO_THIRD_PARTY_WELCOME_ONLY'); }
}
export class PayPalCapability {
  constructor({ env = {} } = {}) { this.env = env; }
  readiness() { return removedReadiness('paypal_payouts_sending', 'paypal_business_account', this.env); }
}
export function bindPayPalSettlementEvidence() {
  return removedEvidence('paypal_business_account');
}

export const INCREASE_ARCHITECTURES = Object.freeze([]);
export const INCREASE_CARD_ARCHITECTURES = Object.freeze([]);
export const INCREASE_ENV_REQUIREMENTS = Object.freeze([]);
export function validateIncreaseConfig(env = {}) {
  return removedConfig('increase', env);
}
export class IncreaseCapabilityAdapter {
  constructor() { throw new Error('INCREASE_REMOVED_NO_THIRD_PARTY_WELCOME_ONLY'); }
}
export class IncreaseCapability {
  constructor({ env = {} } = {}) { this.env = env; }
  readiness() {
    return Object.freeze({
      ...removedReadiness('increase_accounts_ach_card', 'increase', this.env),
      card_activated: false,
    });
  }
}
export function bindIncreaseSettlementEvidence() {
  return removedEvidence('increase');
}
