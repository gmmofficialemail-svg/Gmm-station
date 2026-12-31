'use strict';
/*
 * Full-body circulation wiring (v45).
 *
 * Lilith's model, in code: all 31 architectures are the guts/organs,
 * each put in its place and wired to brain and heart. Superwoman is
 * the brain (controls, authorizes, keeps it pumping). The GMM ledger
 * inside + Welcome to Any and Everything Banking outside are the
 * heart (holds the money, pumps it out to the destination, pumps it
 * back in). The arms are the station workers (15 original, 1
 * converted to Welcome, 14 remain) on the passive-income cycle:
 * grab 90 minutes, rest 90 minutes, collect to the ledger. Arms are
 * staggered so some are always collecting: circulation never stops,
 * money never goes in and gets stuck.
 *
 * Truth rules (mandatory builder code): this module wires and
 * reports circulation; it invents no money, no earnings, and no
 * outside acceptance. Station intake credits only on bound
 * evidence. A transfer that sits in a non-terminal state is
 * surfaced with its exact next step, never silently stuck and
 * never called settled without destination credit + bound
 * evidence. Nothing here puts builder words on the app surface;
 * the app stays a normal online banking app.
 */

// The 31 counted architectures, each with its primary place in the
// body and its wiring to brain and heart. One architecture may also
// serve in several places (spaces); primary place is where it sits.
const BODY_ARCHITECTURES = Object.freeze([
  ['01', 'GMM Superwoman architecture', 'organs',
    'GMM banking capability inside GMM/Superwoman; no third-party provider'],
  ['02', 'No payment processor', 'organs', 'GMM processes inside'],
  ['03', 'No static keys', 'organs', 'dynamic identity'],
  ['04', 'Sponsorship integration', 'organs', 'outside connection slot'],
  ['05', 'Entity and account ownership', 'brain', 'who owns what'],
  ['06', 'GMM internal accounts and account numbering', 'heart', 'accounts the money sits in'],
  ['07', 'Immutable double-entry ledger', 'heart', 'every pump journaled'],
  ['08', 'Payment intents and idempotency', 'heart', 'one intent, never double-pumped'],
  ['09', 'Superwoman authorization, reservations and holds', 'brain', 'Superwoman says go'],
  ['10', 'Superwoman outbound execution and gateway', 'heart', 'pump out'],
  ['11', 'Superwoman delivery, webhooks and lifecycle', 'organs', 'delivery signals'],
  ['12', 'Reconciliation and balance verification', 'organs', 'circulation checked'],
  ['13', 'Superwoman delivery endpoint and API security', 'organs', 'door in and out'],
  ['14', 'Ledger and Superwoman callback pipeline', 'heart', 'signals back to brain'],
  ['15', 'Workers money-in (14 arms, 15 mappings preserved, 1 converted to Welcome)', 'arms', 'workers bring revenue back to GMM; Superwoman checks; GMM decides river vs Superwoman'],
  ['16', 'Superwoman API integration, owner authentication and session security', 'brain', 'PIN, owner only'],
  ['17', 'Superwoman Android dashboard and UI integration', 'skin', 'normal app surface'],
  ['18', 'Self-Healing & Recovery', 'organs', 'stalled flow detected, recovered'],
  ['19', 'Dependency Intelligence', 'brain', 'knows what connects to what'],
  ['20', 'Security & Threat Defense', 'brain', 'guards the body'],
  ['21', 'Data Synchronization', 'organs', 'state kept in step'],
  ['22', 'Autonomous Testing & Verification', 'organs', 'checked before handover'],
  ['23', 'Transaction Continuity', 'heart', 'no transfer lost mid-pump'],
  ['24', 'Version & Rollback', 'organs', 'builds versioned, backups kept'],
  ['25', 'Superwoman Integrity Guard', 'brain', 'nothing silently changed'],
  ['26', 'Superwoman Immunity & Integrity Enforcer', 'brain', 'builder cannot self-approve'],
  ['27', 'Universal Architecture Completion & Fit Engine', 'brain', 'every piece in its place'],
  ['28', 'Performance Optimization', 'organs', 'keeps flow fast'],
  ['29', 'Delivery Assurance', 'heart', 'sent means landed, evidence bound'],
  ['30', 'Integrate, Connect, Wire & Activate', 'organs', 'activate only after bound verification evidence and approval'],
  ['31', 'Growth Mastery Minds (GMM) Implementation Architecture', 'brain', 'the whole body governed'],
].map(([id, name, place, job]) => Object.freeze({
  id, name, place, job,
  connected_to: Object.freeze(place === 'brain'
    ? ['heart', 'organs', 'arms', 'skin']
    : place === 'heart' ? ['brain', 'organs', 'arms']
    : ['brain', 'heart']),
  under: 'Superwoman',
  // Registry placement is not configuration/recognition/activation.
  evidence_state: 'registered_not_externally_verified',
  configured: false, recognized: false, activated: false,
  externally_verified: false,
})));

// Arms: the station workers. Map slot 15 preserves all 15
// station-to-ledger mappings; 1 mapping is Welcome (outside, in
// the pathway out) and 14 arms remain working. Catalog names
// are preserved from her original source; which named station was
// converted is not recorded, so no name is invented as removed.
const STATION_CATALOG_NAMES = Object.freeze([
  'Free Money', 'Unclaimed Property Station', 'Refund Recovery Station',
  'Rebate Station', 'Cashback Station', 'Rewards Station',
  'Promotional Bonus Station', 'Fee Recovery Station',
  'Overpayment Recovery Station', 'Subscription Credit Station',
  'Settlement & Claims Station', 'Business Incentive Station',
  'Public Opportunity Station', 'Revenue Opportunity Station',
  'Reinvestment Station',
]);
const WORKERS_REMAINING = 14;
const COLLECT_MINUTES = 90;
const REST_MINUTES = 90;
const CYCLE_MINUTES = COLLECT_MINUTES + REST_MINUTES;

// One arm's cycle state. Arms are staggered evenly across the
// 180-minute cycle so at any moment roughly half are collecting:
// the arms keep bringing money in while the others rest.
function armCycleState(workerIndex, at = new Date()) {
  const offset = (workerIndex * CYCLE_MINUTES) / WORKERS_REMAINING;
  const minuteOfDay = at.getUTCHours() * 60 + at.getUTCMinutes() +
    at.getUTCSeconds() / 60;
  const minuteInCycle = ((minuteOfDay + offset) % CYCLE_MINUTES +
    CYCLE_MINUTES) % CYCLE_MINUTES;
  const collecting = minuteInCycle < COLLECT_MINUTES;
  const minuteInPhase = collecting
    ? minuteInCycle : minuteInCycle - COLLECT_MINUTES;
  return {
    worker: workerIndex + 1,
    phase: collecting ? 'collecting' : 'resting',
    collect_minutes: COLLECT_MINUTES,
    rest_minutes: REST_MINUTES,
    minutes_until_next_phase:
      Math.round((90 - minuteInPhase) * 10) / 10,
    next_phase: collecting ? 'resting' : 'collecting',
    collects_to: 'gmm',
    credit_rule: 'bound_evidence_only_no_invented_earnings',
  };
}

function armsView(at = new Date()) {
  const arms = Array.from({ length: WORKERS_REMAINING },
    (_, i) => armCycleState(i, at));
  return {
    role: 'arms_station_workers',
    stations_original: 15,
    station_mappings_preserved: 15,
    converted_to_welcome: 1,
    workers_remaining: WORKERS_REMAINING,
    catalog_names_preserved: [...STATION_CATALOG_NAMES],
    converted_station_name_recorded: false,
    cycle: 'grab_90_minutes_rest_90_minutes_bring_back_to_gmm',
    scope: 'worldwide_revenue_pickup_bring_back_to_gmm',
    superwoman_check: 'superwoman_brings_back_and_checks_bound_evidence_only',
    gmm_decision: 'gmm_decides_river_or_superwoman',
    staggered: true,
    collecting_now: arms.filter((a) => a.phase === 'collecting').length,
    resting_now: arms.filter((a) => a.phase === 'resting').length,
    arms,
  };
}

const TERMINAL_STATUSES = Object.freeze([
  'settled', 'delivered', 'completed', 'failed',
  'failed_reserve_released', 'cancelled', 'canceled', 'rejected',
]);

// Nothing gets stuck silently: every non-terminal money record is
// listed with how long it has sat and its exact next step.
function circulationStuck(records, at = new Date()) {
  const list = Array.isArray(records) ? records : [];
  return list
    .filter((r) => r && Number.isSafeInteger(r.amount_minor) &&
      r.amount_minor > 0 && !r.blueprint_kind &&
      !TERMINAL_STATUSES.includes(
        String(r.status || '').toLowerCase()) &&
      !(r.external_settled &&
        (r.bound_evidence || r.provider_reference)))
    .map((r) => {
      const since = Date.parse(r.updated_at || r.created_at || '');
      const ageMinutes = Number.isFinite(since)
        ? Math.max(0, Math.round((at.getTime() - since) / 60000))
        : null;
      const submitted = !!(r.welcome_dispatch &&
        r.welcome_dispatch.submitted &&
        r.welcome_dispatch.ack_reference);
      return {
        id: r.id || null,
        reference: r.reference || null,
        status: String(r.status || 'unknown'),
        amount_minor: r.amount_minor,
        age_minutes: ageMinutes,
        submitted_to_rail: submitted,
        exact_next_step: submitted
          ? 'Poll rail status / run reconciliation; settle only on destination credit + bound evidence.'
          : 'Configure a real submitting rail under Welcome, then dispatch; nothing settles before submission + destination credit evidence.',
      };
    });
}

function circulationView({ at = new Date(), records = [],
  readiness = null } = {}) {
  const byPlace = {};
  for (const a of BODY_ARCHITECTURES) {
    (byPlace[a.place] = byPlace[a.place] || []).push(a.id);
  }
  const stuck = circulationStuck(records, at);
  return {
    body: 'full_body_normal_app',
    brain: {
      who: 'Superwoman',
      job: 'controls_everything_authorizes_chooses_keeps_it_pumping',
      access: 'pin_not_sign_in',
      architectures: byPlace.brain || [],
      connected_to: ['heart', 'organs', 'arms', 'skin'],
    },
    heart: {
      inside: 'GMM ledger and processing',
      outside: 'Welcome to Any and Everything Banking, external bank in the pathway out',
      job: 'holds_the_money_pumps_out_to_destination_pumps_back_in',
      architectures: byPlace.heart || [],
      connected_to: ['brain', 'organs', 'arms'],
      money_route_out: 'gmm_to_welcome_external_bank_to_destination',
      money_route_in: 'destination_to_welcome_to_gmm_and_arms_collect_to_ledger',
    },
    organs: {
      job: 'the_guts_components_and_wiring_all_connected_to_brain_and_heart',
      architectures: byPlace.organs || [],
    },
    skin: {
      job: 'normal_online_banking_app_surface_chrome_silver_black_sparkle',
      architectures: byPlace.skin || [],
      builder_words_on_app: false,
    },
    arms: armsView(at),
    architectures_total: BODY_ARCHITECTURES.length,
    architectures_placed: BODY_ARCHITECTURES.map((a) => ({ ...a })),
    rails: ['gmm', 'superwoman', 'welcome'],
    third_parties: false, static_keys: false, payment_processor: false,
    registries: {
      architectures_total: 31,
      bank_capabilities_total: 120,
      welcome_modules_total: 91,
      counts_summed: false,
    },
    pumping_in: [
      'workers_worldwide_collect_90_rest_90_bring_back_to_gmm_bound_evidence_only',
      'superwoman_brings_back_and_checks_gmm_decides_river_or_superwoman_ledger_sweep',
      'add_money_and_direct_deposit_land_in_welcome_then_gmm',
      'request_money_paid_to_welcome',
    ],
    pumping_out: [
      'superwoman_authorizes_bound_to_amount_recipient_destination',
      'gmm_to_welcome_external_bank',
      'welcome_dispatches_through_welcome_rail_to_destination_only_when_configured_and_recognized_on_bound_evidence',
      'receiving_institution_accepts',
      'external_evidence_confirms_delivery_receipt_last',
    ],
    circulation_rule:
      'money_circulates_in_and_out_never_in_and_stuck_non_terminal_records_surfaced_with_exact_next_step',
    in_flight_not_terminal: stuck,
    in_flight_count: stuck.length,
    readiness,
    truth_rule:
      'circulation_represented_in_code_not_recognized_or_activated_without_bound_evidence_outside_landing_only_on_destination_credit_plus_bound_evidence_no_fake_settled_no_invented_earnings',
  };
}

module.exports = {
  BODY_ARCHITECTURES, STATION_CATALOG_NAMES, WORKERS_REMAINING,
  armCycleState, armsView, circulationStuck, circulationView,
};
