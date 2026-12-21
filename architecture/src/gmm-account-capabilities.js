import { ALL_GMM_ARCHITECTURES } from './architecture-manifest.js';

/**
 * GMM account capabilities.
 *
 * Lilith's corrected design: use the architecture/capabilities of a
 * business account that truly belongs to GMM (Growth Mastery Minds, sole
 * proprietorship) for her funded GMM account. The codes fit because the
 * account belongs to GMM. We do NOT use that outside account itself or its
 * money, and no third-party SDK, key, API call, or provider code is added
 * (no-payment-processor architecture 02 is preserved).
 *
 * Each capability below is carried by existing counted architectures —
 * the count stays 31, none is added — spread dimensionally across the
 * places that need it, all under Superwoman (master control, the API
 * inside GMM).
 *
 * Honest boundary: `code_status` says what is configured in GMM code.
 * `external_recognition` says what outside networks have granted. Code
 * cannot fabricate external bank/network recognition, a charter, an ABA
 * routing assignment, or a sponsor-bank agreement, so
 * `banking_rail_authorized` stays false and outside delivery still
 * requires bound outside proof. No self-certified settlement.
 */
export const GMM_ACCOUNT_CAPABILITY_SOURCE = Object.freeze({
  owner: 'Growth Mastery Minds (GMM)',
  legal_form: 'sole proprietorship',
  source: 'gmm_owned_business_account_architecture',
  uses_outside_account_itself: false,
  uses_outside_account_money: false,
  third_party_in_code: false,
  controller: 'Superwoman'
});

const PLACES = Object.freeze({
  phone: 'phone app',
  station: 'gmm-station',
  api: 'Superwoman API',
  ledger: 'ledger DB'
});

export const GMM_ACCOUNT_CAPABILITIES = Object.freeze([
  {
    key: 'institution_business_profile_identity',
    name: 'Institution / business profile identity',
    capability: 'GMM business profile, legal form, owner/entity/account ownership and mandate identity for the funded GMM account',
    architecture_ids: ['04', '05', '16', '31'],
    places: [PLACES.phone, PLACES.station, PLACES.api, PLACES.ledger],
    code_status: 'configured_in_code',
    external_recognition: 'pending_external_authority_evidence',
    evidence_required: 'charter or sponsor-bank agreement for external institution recognition; GMM-owned business profile shown by owner is not, by itself, bank recognition'
  },
  {
    key: 'account_numbering_routing',
    name: 'Account numbering and routing capability',
    capability: 'GMM internal account numbers and internal routing codes resolving to ledger accounts under Superwoman',
    architecture_ids: ['01', '06', '15'],
    places: [PLACES.phone, PLACES.station, PLACES.api, PLACES.ledger],
    code_status: 'configured_in_code_internal_only',
    external_recognition: 'pending_aba_routing_assignment',
    evidence_required: 'assigned external ABA routing number via charter or sponsor bank; internal routing codes are labeled internal and are not ABA'
  },
  {
    key: 'send_receive_rails',
    name: 'Send / receive rails capability',
    capability: 'Idempotent payment intents, authorization and reservation before dispatch, GMM-controlled outbound execution, manual external submit, evidence-gated inbound',
    architecture_ids: ['02', '08', '09', '10', '13', '29'],
    places: [PLACES.phone, PLACES.station, PLACES.api, PLACES.ledger],
    code_status: 'configured_in_code_manual_external_submit',
    external_recognition: 'pending_funded_external_door_or_network_access',
    evidence_required: 'funded external door in GMM name or network access for automatic outside movement; until then outside delivery requires owner manual submit plus bound outside proof, never self-certified settlement'
  },
  {
    key: 'statement_proof_reconciliation',
    name: 'Statement, proof and reconciliation capability',
    capability: 'Immutable double-entry ledger, bound outside proof intake, lifecycle state machine, reconciliation and balance verification against outside evidence',
    architecture_ids: ['07', '11', '12', '14', '21', '23'],
    places: [PLACES.station, PLACES.api, PLACES.ledger],
    code_status: 'configured_in_code_bound_proof',
    external_recognition: 'pending_external_statement_feed',
    evidence_required: 'external statement/settlement feed from a GMM-named account or sponsor bank; manual bound proof is the statement evidence until then'
  },
  {
    key: 'limits_verification_receipt',
    name: 'Limits, verification and receipt capability',
    capability: 'Sponsorship approval, mandate/limit/consent checks, recipient and destination verification (masked kind/last4 only), security defense, receipt stamped last after reconciliation',
    architecture_ids: ['03', '04', '09', '20', '22', '29'],
    places: [PLACES.phone, PLACES.station, PLACES.api, PLACES.ledger],
    code_status: 'configured_in_code',
    external_recognition: 'not_applicable_internal_control',
    evidence_required: 'none for internal control; outside destination verification still depends on bound outside proof'
  },
  {
    key: 'lifecycle_status_recovery',
    name: 'Lifecycle, status and recovery capability',
    capability: 'Account/transfer lifecycle and status registry, transaction continuity, self-healing/recovery that never dispatches a payment, version/rollback, integrate-wire-activate only after verification',
    architecture_ids: ['11', '18', '23', '24', '30', '31'],
    places: [PLACES.phone, PLACES.station, PLACES.api, PLACES.ledger],
    code_status: 'configured_in_code',
    external_recognition: 'pending_external_activation_evidence',
    evidence_required: 'verified external activation evidence before any automatic outside dispatch is enabled'
  }
].map(x => Object.freeze({
  ...x,
  architecture_ids: Object.freeze([...x.architecture_ids]),
  places: Object.freeze([...x.places]),
  under: 'Superwoman',
  third_party_in_code: false,
  counted_as_architecture: false
})));

export function assertGmmAccountCapabilityCoverage() {
  const known = new Set(ALL_GMM_ARCHITECTURES.map(x => x.id));
  if (ALL_GMM_ARCHITECTURES.length !== 31) throw new Error('ACCOUNT_CAPABILITY_ARCHITECTURE_COUNT_INVALID');
  const keys = new Set();
  for (const capability of GMM_ACCOUNT_CAPABILITIES) {
    if (keys.has(capability.key)) throw new Error('ACCOUNT_CAPABILITY_DUPLICATE');
    keys.add(capability.key);
    if (capability.under !== 'Superwoman') throw new Error('ACCOUNT_CAPABILITY_NOT_UNDER_SUPERWOMAN');
    if (capability.third_party_in_code !== false) throw new Error('ACCOUNT_CAPABILITY_THIRD_PARTY_FORBIDDEN');
    if (capability.counted_as_architecture !== false) throw new Error('ACCOUNT_CAPABILITY_MUST_NOT_ADD_ARCHITECTURE');
    if (!capability.architecture_ids.length || !capability.places.length) throw new Error('ACCOUNT_CAPABILITY_PLACEMENT_REQUIRED');
    for (const id of capability.architecture_ids) {
      if (!known.has(id)) throw new Error(`ACCOUNT_CAPABILITY_UNKNOWN_ARCHITECTURE_${id}`);
    }
  }
  return GMM_ACCOUNT_CAPABILITIES;
}

/** Summary Superwoman surfaces in readiness / architectures / inspect(). */
export function gmmAccountCapabilities() {
  assertGmmAccountCapabilityCoverage();
  return Object.freeze({
    ...GMM_ACCOUNT_CAPABILITY_SOURCE,
    architectures_total: ALL_GMM_ARCHITECTURES.length,
    banking_rail_authorized: false,
    external_provider_in_code: false,
    outgoing_mode: 'manual_external_submit',
    bound_outside_proof_required: true,
    self_certified_settlement: false,
    capabilities: GMM_ACCOUNT_CAPABILITIES
  });
}
