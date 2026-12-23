/**
 * All 120 capabilities mapped — multiple placements, not one-to-one.
 * Lilith (2026-12-23): capabilities came from the architectures;
 * architectures GIVE capabilities to the machine. Each capability may be
 * used in multiple places and multiple capabilities/architectures may fill
 * one place. Sources: internal (performed inside GMM), paypal (business
 * account), increase, other (named destination not yet wired to a source).
 * Represented != operational: destinations 36-43 report truthfully.
 */
import { GMM_BANK_CAPABILITIES, assertBankCapabilityCoverage } from './bank-capabilities.js';
import { validatePayPalConfig, validateIncreaseConfig } from './capability-sources.js';

// capability id -> placements [{place, source, performedBy}]
// Every capability gets >=2 placements where fitting (engine + source,
// engine + ledger, source + reconciliation, etc.).
const P = (place, source, performedBy) => Object.freeze({ place, source, performedBy });
const ENG = 'capability-engine.js GmmCapabilityEngine';
const PP = 'capability-sources.js PayPalPayoutsAdapter/PayPalCapability';
const INC = 'capability-sources.js IncreaseCapabilityAdapter/IncreaseCapability';
const LED = 'ledger.js Ledger';
const SLOT = 'architecture-slots.js';
const SEND = 'sending-readiness.js SendingCapability';
const CARD = 'card-readiness.js CardCapability';
const NPP = 'capability-engine.js 02 No Payment Processor (GMM decides: intent/authorize/reserve/route/ledger/reconcile/receipt)';
const NSK = 'no-static-keys.js 03 No Static Keys (dynamic workload identity + WorkloadSecretSession short-lived retrieval/rotation)';

function placementsFor(c) {
  const id = c.id;
  const base = [];
  if (id >= 1 && id <= 16) base.push(
    P('gmm_account_core', 'internal', `${ENG}.openAccount/balance`),
    P('increase_account_capability', 'increase', `${INC}.getAccount/verifyFunding`),
    P('ledger_record', 'internal', LED),
  );
  if (id >= 17 && id <= 35) base.push(
    P('outbound_execution', 'internal', `${ENG}.authorizeSend/executeSend`),
    P('paypal_payouts', 'paypal', `${PP}.submitPayout/getPayoutItem`),
    P('increase_ach', 'increase', `${INC}.submitAchTransfer/getAchTransfer`),
    P('delivery_assurance', 'internal', `${ENG}.applyDeliveryEvidence + ${SEND}.ingestSettlement`),
  );
  if (id === 36) base.push(
    P('external_bank_destination', 'increase', `${INC}.submitAchTransfer`),
    P('external_bank_destination', 'paypal', `${PP}.submitPayout (EMAIL/PHONE recipient)`),
    P('destination_registry', 'internal', SLOT),
  );
  if (id === 37) base.push(
    P('venmo_destination', 'other', 'represented; no Venmo source wired, recognition evidence missing'),
    P('destination_registry', 'internal', SLOT),
  );
  if (id === 38) base.push(
    P('debit_card_destination', 'increase', `${INC} card capability + ACH to external account`),
    P('debit_card_destination', 'other', 'represented; card-network destination recognition missing'),
    P('destination_registry', 'internal', SLOT),
  );
  if (id === 39 || id === 40 || id === 41 || id === 42) base.push(
    P(`${c.destination_kind}_destination`, 'other', 'represented; no source wired for this destination, recognition evidence missing'),
    P('destination_registry', 'internal', SLOT),
    P('outbound_execution', 'internal', `${ENG}.executeSend (prepared, never faked)`),
  );
  if (id === 43) base.push(
    P('other_gmm_accounts', 'internal', `${ENG}.executeSend gmm_internal settles in-ledger`),
    P('ledger_record', 'internal', LED),
  );
  if (id >= 44 && id <= 57) base.push(
    P('authorization', 'internal', `${ENG}.authorizeSend/verifySponsorTrust`),
    P('evidence_validation', 'paypal', 'capability-sources.js bindPayPalSettlementEvidence'),
    P('evidence_validation', 'increase', 'capability-sources.js bindIncreaseSettlementEvidence'),
    P('fail_closed_gates', 'internal', SLOT),
  );
  if (id >= 58 && id <= 65) base.push(
    P('card_capability', 'internal', `${ENG}.createCard/authorizeCard/setCardFrozen`),
    P('card_issuing', 'increase', `${INC}.createCard/setCardStatus/getCard`),
    P('card_readiness', 'internal', CARD),
  );
  if (id >= 66 && id <= 82) base.push(
    P('station_infrastructure', 'internal', 'superwoman-master-control.js inspect()'),
    P('capability_sources', 'paypal', PP),
    P('capability_sources', 'increase', INC),
    P('architecture_registry', 'internal', 'architecture-manifest.js + capability-engine.js CAPABILITY_MAP'),
  );
  if (id >= 83 && id <= 97) base.push(
    P('activation_operations', 'internal', `${ENG}.wireComponent/activateComponent/fitCheck`),
    P('readiness_reporting', 'paypal', `${PP} readiness`),
    P('readiness_reporting', 'increase', `${INC} readiness`),
    P('master_control', 'internal', 'superwoman-master-control.js'),
  );
  if (id >= 98 && id <= 110) base.push(
    P('transaction_lifecycle', 'internal', `${ENG} intent lifecycle + lifecycle log`),
    P('lifecycle_evidence', 'paypal', `${PP}.getPayoutBatch/verifyWebhookSignature`),
    P('lifecycle_evidence', 'increase', `${INC}.getAchTransfer + bindIncreaseSettlementEvidence`),
    P('reconciliation', 'internal', `${ENG}.reconcile`),
  );
  if (id >= 111 && id <= 120) base.push(
    P('blocker_resolution', 'internal', `${ENG}.fitCheck/recover`),
    P('endpoint_recognition', 'paypal', 'validatePayPalConfig (env names, truthful)'),
    P('endpoint_recognition', 'increase', 'validateIncreaseConfig (env names, truthful)'),
    P('readiness_propagation', 'internal', 'capability-map-120.js capability120Report'),
  );
  // Architectures 02 + 03 are capabilities used in MULTIPLE places:
  // 02 wherever a decision/orchestration happens, 03 wherever identity,
  // sessions or source credentials are touched. Sources never decide.
  if ([1,2,4,5,7,8].includes(c.section) || (id >= 36 && id <= 43)) {
    base.push(P('no_payment_processor_orchestration', 'internal', NPP));
  }
  if ([2,4,5,6,7,9].includes(c.section) || (id >= 36 && id <= 43)) {
    base.push(P('no_static_keys_identity_session', 'internal', NSK));
  }
  // Architecture 15 passive-income arms, multiple places: account/funding,
  // operations/reporting and lifecycle capabilities.
  if ([1,7,8].includes(c.section)) {
    base.push(P('passive_income_15_arms', 'internal',
      'capability-engine.js registerPassiveIncomeIntake/superwomanCheckPassiveIncome/passiveIncomeReport (15 arms workers, bound-evidence credit, per-arm report)'));
  }
  return Object.freeze(base);
}

function architectureIdsFor(c) {
  const ids = new Set(c.architecture_ids);
  if ([1,2,4,5,7,8].includes(c.section) || (c.id >= 36 && c.id <= 43)) ids.add('02');
  if ([2,4,5,6,7,9].includes(c.section) || (c.id >= 36 && c.id <= 43)) ids.add('03');
  if ([1,7,8].includes(c.section)) { ids.add('15'); ids.add('01'); ids.add('07'); ids.add('12'); ids.add('29'); ids.add('31'); }
  return Object.freeze([...ids].sort());
}

export const CAPABILITY_120_MAP = Object.freeze(GMM_BANK_CAPABILITIES.map(c => Object.freeze({
  id: c.id, section: c.section, section_name: c.section_name, name: c.name,
  destination_kind: c.destination_kind,
  architecture_ids: architectureIdsFor(c),
  placements: placementsFor(c),
  sources: Object.freeze([...new Set(placementsFor(c).map(p => p.source))]),
})));

export function assertCapability120Coverage() {
  assertBankCapabilityCoverage();
  if (CAPABILITY_120_MAP.length !== 120) throw new Error('CAPABILITY_120_COUNT');
  CAPABILITY_120_MAP.forEach((c, i) => {
    if (c.id !== i + 1) throw new Error('CAPABILITY_120_ORDER');
    if (!c.placements.length) throw new Error(`CAPABILITY_120_UNPLACED:${c.id}`);
    if (!c.architecture_ids.length) throw new Error(`CAPABILITY_120_NO_ARCHITECTURE:${c.id}`);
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
 * Truthful per-capability state. Internal capabilities are performed
 * inside GMM. Source-wired capabilities are configured only when that
 * source's env names are present, activated only on bound evidence flags
 * supplied by caller. Other destinations stay represented, not operational.
 */
export function capability120Report({ env = {}, paypalActivated = false,
  increaseActivated = false, cardActivated = false } = {}) {
  assertCapability120Coverage();
  const paypalConfigured = validatePayPalConfig(env).configured;
  const increaseConfigured = validateIncreaseConfig(env).configured;
  const rows = CAPABILITY_120_MAP.map(c => {
    let state, missing = [];
    if (c.id === 43) { state = 'performed_inside_gmm'; }
    else if (c.destination_kind && c.sources.includes('other') && !c.sources.includes('paypal') && !c.sources.includes('increase')) {
      state = 'represented_not_operational';
      missing = [`${c.destination_kind}_source_recognition_evidence_missing`];
    } else if (c.section === 5) {
      state = cardActivated ? 'activated_bound_evidence'
        : increaseConfigured ? 'configured_not_activated' : 'implemented_not_configured';
      if (!cardActivated) missing = ['bound_card_network_confirmation_evidence'];
    } else if (c.sources.includes('paypal') || c.sources.includes('increase')) {
      const configured = (c.sources.includes('paypal') && paypalConfigured)
        || (c.sources.includes('increase') && increaseConfigured)
        || c.sources.includes('internal');
      const activated = (c.sources.includes('paypal') && paypalActivated)
        || (c.sources.includes('increase') && increaseActivated);
      state = activated ? 'activated_bound_evidence'
        : configured && (paypalConfigured || increaseConfigured) ? 'configured_not_activated'
        : 'performed_inside_gmm_source_not_configured';
      if (!activated) missing = ['bound_source_activation_evidence'];
    } else state = 'performed_inside_gmm';
    return Object.freeze({ ...c, state, missing: Object.freeze(missing) });
  });
  const count = s => rows.filter(r => r.state === s).length;
  return Object.freeze({
    reading: '120_capabilities_from_31_architectures_multiple_placements',
    total: rows.length,
    multi_placement: rows.filter(r => r.placements.length >= 2).length,
    performed_inside_gmm: count('performed_inside_gmm') + count('performed_inside_gmm_source_not_configured'),
    configured_not_activated: count('configured_not_activated'),
    activated_bound_evidence: count('activated_bound_evidence'),
    represented_not_operational: count('represented_not_operational'),
    architecture_02_no_payment_processor: Object.freeze({
      placements: rows.filter(r => r.architecture_ids.includes('02')).length,
      orchestration_owner: 'gmm_superwoman_capability_engine',
      source_role: 'capability_source_destination_pathway_execute_bound_instruction_return_evidence_only',
    }),
    architecture_03_no_static_keys: Object.freeze({
      placements: rows.filter(r => r.architecture_ids.includes('03')).length,
      identity: 'dynamic_workload_identity',
      credential_sessions: 'short_lived_retrieval_rotation_expiry',
      static_credential_config: 'rejected', values_exposed: false,
    }),
    architecture_15_passive_income_arms: Object.freeze({
      placements: rows.filter(r => r.architecture_ids.includes('15')).length,
      flow: 'arm_intake_superwoman_brings_back_checks_puts_inside_account_reconcile_report',
      invented_income: false,
    }),
    destinations_36_43: Object.freeze(rows.filter(r => r.id >= 36 && r.id <= 43)
      .map(r => Object.freeze({ id: r.id, name: r.name, sources: r.sources, state: r.state }))),
    capabilities: Object.freeze(rows),
  });
}
