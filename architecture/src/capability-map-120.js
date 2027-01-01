/**
 * All 120 bank capabilities mapped — multiple placements, not
 * one-to-one. Capabilities come from the 31 architectures; each
 * capability may be used in multiple places and multiple
 * capabilities/architectures may fill one place.
 *
 * Honest registry: this map is separate from the 91 Welcome/V27
 * modules and the two counts are never summed. A placement here
 * is representation with a named code place — not configured,
 * recognized, activated, or externally verified. Those states
 * exist only on bound evidence supplied to capability120Report.
 *
 * No third parties, no static keys, no payment processor. The
 * three rails are GMM, Superwoman (API inside GMM), and Welcome
 * (external bank in the pathway out). Named destinations
 * (bank/Venmo/card/Western Union/MoneyGram/Cash App/OnePay) are
 * destinations only; naming one wires nothing.
 */
import { GMM_BANK_CAPABILITIES, assertBankCapabilityCoverage } from './bank-capabilities.js';
import { ALL_GMM_ARCHITECTURES } from './architecture-manifest.js';
import { ARCHITECTURE_SLOT_MAP } from './architecture-slots.js';

const ARCHITECTURE_BY_ID = new Map(ALL_GMM_ARCHITECTURES.map(a => [a.id, a]));

const P = (place, source, performedBy) => Object.freeze({ place, source, performedBy });
const ENG = 'capability-engine.js GmmCapabilityEngine';
const LED = 'ledger.js Ledger';
const SLOT = 'architecture-slots.js';
const WORKERS = 'station-imports.js WorkerMoneyInWire (14 worker arms, 90/90, Superwoman bring-back check, GMM river/Superwoman decision, ledger sweep)';
const DOORS = 'delivery-doors.js + destination-adapters.js + destination-endpoints.js (destinations only, not recognized/activated without bound evidence)';
const WELCOME = 'welcome-rail.js + welcome-circulation.js (Welcome external bank in pathway out)';
const NPP = 'capability-engine.js 02 No Payment Processor (GMM decides: intent/authorize/reserve/route/ledger/reconcile/receipt)';
const NSK = 'no-static-keys.js 03 No Static Keys (dynamic workload identity, short-lived assertions)';

function placementsFor(c) {
  const id = c.id;
  const base = [];
  if (id >= 1 && id <= 16) base.push(
    P('gmm_account_core', 'gmm', `${ENG}.openAccount/balance`),
    P('ledger_record', 'gmm', LED),
    P('workers_money_in', 'superwoman', WORKERS),
  );
  if (id >= 17 && id <= 35) base.push(
    P('outbound_execution', 'superwoman', `${ENG}.authorizeSend/executeSend`),
    P('welcome_pathway_out', 'welcome', WELCOME),
    P('destination_doors', 'destination', DOORS),
    P('delivery_assurance', 'gmm', `${ENG}.applyDeliveryEvidence`),
  );
  if (id >= 36 && id <= 42) base.push(
    P(`${c.destination_kind}_destination`, 'destination',
      'represented destination only; no third party wired, recognition evidence missing'),
    P('destination_registry', 'gmm', SLOT),
    P('welcome_pathway_out', 'welcome', WELCOME),
  );
  if (id === 43) base.push(
    P('other_gmm_accounts', 'gmm', `${ENG}.executeSend gmm_internal settles in-ledger`),
    P('ledger_record', 'gmm', LED),
  );
  if (id >= 44 && id <= 57) base.push(
    P('authorization', 'superwoman', `${ENG}.authorizeSend/verifySponsorTrust`),
    P('evidence_validation', 'gmm', 'architecture-slots.js isBoundVerifiedEvidence'),
    P('fail_closed_gates', 'gmm', SLOT),
  );
  if (id >= 58 && id <= 65) base.push(
    P('card_capability', 'gmm', `${ENG}.createCard/authorizeCard/setCardFrozen (not network-active without bound issuer/network evidence)`),
    P('card_issuer_slot', 'destination', `${SLOT} evaluateCardIssuerSlot`),
  );
  if (id >= 66 && id <= 82) base.push(
    P('station_infrastructure', 'superwoman', 'superwoman-master-control.js inspect()'),
    P('architecture_registry', 'gmm', 'architecture-manifest.js (31) + bank-capabilities.js (120)'),
    P('welcome_pathway_out', 'welcome', WELCOME),
  );
  if (id >= 83 && id <= 97) base.push(
    P('activation_operations', 'gmm', `${ENG}.wireComponent/activateComponent/fitCheck`),
    P('readiness_reporting', 'superwoman', 'bank-capabilities.js bankCapabilityReport (evidence states)'),
    P('master_control', 'superwoman', 'superwoman-master-control.js'),
  );
  if (id >= 98 && id <= 110) base.push(
    P('transaction_lifecycle', 'gmm', `${ENG} intent lifecycle + lifecycle log`),
    P('welcome_pathway_out', 'welcome', WELCOME),
    P('reconciliation', 'gmm', `${ENG}.reconcile`),
  );
  if (id >= 111 && id <= 120) base.push(
    P('blocker_resolution', 'gmm', `${ENG}.fitCheck/recover`),
    P('endpoint_recognition', 'destination', DOORS),
    P('readiness_propagation', 'gmm', 'capability-map-120.js capability120Report'),
  );
  if ([1, 2, 4, 5, 7, 8].includes(c.section) || (id >= 36 && id <= 43)) {
    base.push(P('no_payment_processor_orchestration', 'gmm', NPP));
  }
  if ([2, 4, 5, 6, 7, 9].includes(c.section) || (id >= 36 && id <= 43)) {
    base.push(P('no_static_keys_identity_session', 'gmm', NSK));
  }
  if ([1, 7, 8].includes(c.section)) {
    base.push(P('workers_money_in_14_arms', 'superwoman', WORKERS));
  }
  return Object.freeze(base);
}

const PLACEMENT_SLOT_KEYS = Object.freeze({
  gmm_account_core: ['externally_verified_balance_separation', 'internal_rail_settlement_account', 'internal_routing'],
  ledger_record: ['externally_verified_balance_separation', 'settlement_feed_ingestion', 'transaction_continuity', 'link_statement_feed'],
  workers_money_in: ['workers_money_in', 'fifteen_station_connection_state'],
  outbound_execution: ['outbound_execution', 'host_adapter_rail_slot'],
  welcome_pathway_out: ['funding_source_verification', 'host_adapter_rail_slot', 'outbound_execution'],
  destination_doors: ['destination_adapter_registry', 'recipient_enrollment'],
  delivery_assurance: ['delivery_assurance', 'endpoint_status_callback'],
  destination_registry: ['destination_adapter_registry'],
  other_gmm_accounts: ['internal_routing', 'externally_verified_balance_separation'],
  authorization: ['owner_auth_and_session', 'outbound_execution', 'immunity_integrity_enforcer'],
  evidence_validation: ['autonomous_testing_verification', 'integrity_guard'],
  fail_closed_gates: ['immunity_integrity_enforcer', 'gmm_implementation_governance'],
  card_capability: ['card_issuer_adapter_slot', 'android_client_truthfulness'],
  card_issuer_slot: ['card_issuer_adapter_slot'],
  station_infrastructure: ['fifteen_station_connection_state', 'integrate_connect_wire_activate'],
  architecture_registry: ['dependency_intelligence', 'completion_and_fit'],
  activation_operations: ['integrate_connect_wire_activate', 'completion_and_fit'],
  readiness_reporting: ['status_registry', 'delivery_assurance'],
  master_control: ['dependency_intelligence', 'gmm_implementation_governance'],
  transaction_lifecycle: ['transaction_continuity', 'endpoint_status_callback'],
  reconciliation: ['settlement_feed_ingestion', 'link_statement_feed', 'data_synchronization'],
  blocker_resolution: ['self_healing_recovery', 'completion_and_fit'],
  endpoint_recognition: ['destination_adapter_registry', 'autonomous_testing_verification'],
  readiness_propagation: ['status_registry', 'render_env_presence'],
  no_payment_processor_orchestration: ['outbound_execution'],
  no_static_keys_identity_session: ['render_env_presence', 'owner_auth_and_session'],
  workers_money_in_14_arms: ['workers_money_in', 'fifteen_station_connection_state'],
});

const UNKNOWN_PLACEMENT_SLOT_KEYS = Object.values(PLACEMENT_SLOT_KEYS)
  .flat().filter(key => !Object.hasOwn(ARCHITECTURE_SLOT_MAP, key));
if (UNKNOWN_PLACEMENT_SLOT_KEYS.length) {
  throw new Error(`CAPABILITY_120_UNKNOWN_ARCHITECTURE_SLOT_KEYS:${[...new Set(UNKNOWN_PLACEMENT_SLOT_KEYS)].join(',')}`);
}

function architectureIdsForPlacement(placement, capability) {
  // Destination-specific slots share the existing destination adapter and
  // recipient-verification architecture homes; the destination label itself
  // never implies that a provider is connected or activated.
  const keys = PLACEMENT_SLOT_KEYS[placement.place]
    ?? (placement.place.endsWith('_destination')
      ? ['destination_adapter_registry', 'recipient_enrollment'] : null);
  if (!keys?.length) throw new Error(`CAPABILITY_120_UNKNOWN_PLACEMENT_SLOT:${capability.id}:${placement.place}`);
  const ids = new Set(keys.flatMap(key => ARCHITECTURE_SLOT_MAP[key] ?? []));
  if (!ids.size) throw new Error(`CAPABILITY_120_EMPTY_PLACEMENT_SLOT:${capability.id}:${placement.place}`);
  return Object.freeze([...ids].sort());
}

function architectureIdsFor(c) {
  const ids = new Set(c.architecture_ids);
  if ([1, 2, 4, 5, 7, 8].includes(c.section) || (c.id >= 36 && c.id <= 43)) ids.add('02');
  if ([2, 4, 5, 6, 7, 9].includes(c.section) || (c.id >= 36 && c.id <= 43)) ids.add('03');
  if ([1, 7, 8].includes(c.section)) { ids.add('15'); ids.add('01'); ids.add('07'); ids.add('12'); ids.add('29'); ids.add('31'); }
  return Object.freeze([...ids].sort());
}

export const CAPABILITY_120_MAP = Object.freeze(GMM_BANK_CAPABILITIES.map(c => {
  const architecture_ids = architectureIdsFor(c);
  const placements = Object.freeze(placementsFor(c).map(placement => {
    const placementArchitectureIds = architectureIdsForPlacement(placement, c);
    return Object.freeze({
      ...placement,
      // Bind only the architectures assigned to this exact slot, not every
      // architecture attached to the capability's broader section.
      architecture_ids: placementArchitectureIds,
      architecture_bindings: Object.freeze(placementArchitectureIds.map(id => {
        const architecture = ARCHITECTURE_BY_ID.get(id);
        if (!architecture) throw new Error(`CAPABILITY_120_UNKNOWN_ARCHITECTURE:${c.id}:${id}`);
        return Object.freeze({ id, name: architecture.name, module: architecture.module });
      })),
    });
  }));
  return Object.freeze({
    id: c.id, section: c.section, section_name: c.section_name, name: c.name,
    destination_kind: c.destination_kind,
    architecture_ids,
    placements,
    sources: Object.freeze([...new Set(placements.map(p => p.source))]),
    evidence_state: 'represented_not_externally_verified',
    configured: false, recognized: false, activated: false,
  });
}));

export function assertCapability120Coverage() {
  assertBankCapabilityCoverage();
  if (CAPABILITY_120_MAP.length !== 120) throw new Error('CAPABILITY_120_COUNT');
  CAPABILITY_120_MAP.forEach((c, i) => {
    if (c.id !== i + 1) throw new Error('CAPABILITY_120_ORDER');
    if (!c.placements.length) throw new Error(`CAPABILITY_120_UNPLACED:${c.id}`);
    if (!c.architecture_ids.length) throw new Error(`CAPABILITY_120_NO_ARCHITECTURE:${c.id}`);
    for (const id of c.architecture_ids) {
      if (!ARCHITECTURE_BY_ID.has(id)) throw new Error(`CAPABILITY_120_UNKNOWN_ARCHITECTURE:${c.id}:${id}`);
    }
    for (const placement of c.placements) {
      const expectedSlotIds = architectureIdsForPlacement(placement, c);
      if (!placement.architecture_ids?.length || placement.architecture_ids.some(id => !ARCHITECTURE_BY_ID.has(id))) {
        throw new Error(`CAPABILITY_120_SLOT_ARCHITECTURE_MISSING:${c.id}:${placement.place}`);
      }
      if (placement.architecture_ids.join(',') !== expectedSlotIds.join(',')) {
        throw new Error(`CAPABILITY_120_SLOT_ARCHITECTURE_MISMATCH:${c.id}:${placement.place}`);
      }
      if (placement.architecture_bindings.length !== placement.architecture_ids.length) {
        throw new Error(`CAPABILITY_120_SLOT_BINDING_COUNT:${c.id}:${placement.place}`);
      }
    }
    if (c.sources.some(s => !['gmm', 'superwoman', 'welcome', 'destination'].includes(s))) {
      throw new Error(`CAPABILITY_120_THIRD_PARTY_SOURCE:${c.id}`);
    }
  });
  const multi = CAPABILITY_120_MAP.filter(c => c.placements.length >= 2).length;
  if (multi < 100) throw new Error('CAPABILITY_120_NOT_MULTI_PLACEMENT');
  const count02 = CAPABILITY_120_MAP.filter(c => c.architecture_ids.includes('02')).length;
  const count03 = CAPABILITY_120_MAP.filter(c => c.architecture_ids.includes('03')).length;
  if (count02 < 50 || count03 < 50) throw new Error('CAPABILITY_120_02_03_NOT_MULTI_PLACE');
  return Object.freeze({ total: 120, multi_placement: multi,
    architecture_02_placements: count02, architecture_03_placements: count03 });
}

/**
 * Truthful per-capability state. Environment presence configures
 * nothing (no static keys). A capability is configured only when
 * a door report explicitly says so, and activated/recognized only
 * on bound-evidence flags (door activated + recognition_verified,
 * or cardActivated bound-evidence flag). Legacy third-party
 * activation inputs are ignored, never honored.
 */
export function capability120Report({ doors = {}, cardActivated = false, ...legacy } = {}) {
  assertCapability120Coverage();
  const doorActivated = k => doors?.[k]?.activated === true
    && doors?.[k]?.recognition_verified === true;
  const rows = CAPABILITY_120_MAP.map(c => {
    let state, missing = ['bound_capability_evidence_not_supplied'];
    let configured = false, activated = false;
    if (c.destination_kind && c.id !== 43) {
      configured = doors?.[c.destination_kind]?.configured === true;
      activated = doorActivated(c.destination_kind);
      state = activated ? 'activated_bound_evidence' : 'represented_not_operational';
      missing = activated ? []
        : (doors?.[c.destination_kind]?.missing
          ?? [`${c.destination_kind}_outside_recognition_evidence_missing`]);
    } else if (c.id === 43) {
      state = 'represented_internal_gmm_account';
      missing = ['internal_ledger_transfer_evidence_per_transfer'];
    } else if (c.section === 5) {
      activated = cardActivated === true;
      state = activated ? 'activated_bound_evidence' : 'represented_not_operational';
      missing = activated ? [] : ['bound_card_network_confirmation_evidence'];
    } else {
      state = 'represented_not_externally_verified';
    }
    return Object.freeze({ ...c, state, configured,
      recognized: activated, activated,
      externally_verified: activated,
      evidence_state: activated ? 'bound_evidence_verified' : 'represented_not_externally_verified',
      missing: Object.freeze(missing) });
  });
  const count = s => rows.filter(r => r.state === s).length;
  const workers15 = Object.freeze({
    placements: rows.filter(r => r.architecture_ids.includes('15')).length,
    workers_remaining: 14,
    stations_original: 15,
    converted_to_welcome: 1,
    flow: 'worker_intake_superwoman_brings_back_checks_gmm_decides_river_or_superwoman_ledger_sweep_bound_evidence_only',
    invented_income: false,
  });
  return Object.freeze({
    reading: '120_capabilities_from_31_architectures_multiple_placements',
    total: rows.length,
    architectures_total: 31,
    rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
    third_parties: false, static_keys: false, payment_processor: false,
    legacy_third_party_inputs_ignored: Object.keys(legacy).length > 0,
    multi_placement: rows.filter(r => r.placements.length >= 2).length,
    represented_not_externally_verified: count('represented_not_externally_verified'),
    represented_not_operational: count('represented_not_operational'),
    represented_internal_gmm_account: count('represented_internal_gmm_account'),
    configured_not_activated: rows.filter(r => r.configured && !r.activated).length,
    activated_bound_evidence: count('activated_bound_evidence'),
    architecture_02_no_payment_processor: Object.freeze({
      placements: rows.filter(r => r.architecture_ids.includes('02')).length,
      orchestration_owner: 'gmm_superwoman_capability_engine',
      destination_role: 'destination_only_never_decides_or_settles_alone',
    }),
    architecture_03_no_static_keys: Object.freeze({
      placements: rows.filter(r => r.architecture_ids.includes('03')).length,
      identity: 'dynamic_workload_identity',
      credential_sessions: 'short_lived_assertions_only',
      static_credential_config: 'rejected', values_exposed: false,
    }),
    architecture_15_workers_money_in: workers15,
    architecture_15_passive_income_arms: workers15,
    destinations_36_43: Object.freeze(rows.filter(r => r.id >= 36 && r.id <= 43)
      .map(r => Object.freeze({ id: r.id, name: r.name, sources: r.sources, state: r.state,
        configured: r.configured, recognized: r.recognized, activated: r.activated }))),
    capabilities: Object.freeze(rows),
  });
}
