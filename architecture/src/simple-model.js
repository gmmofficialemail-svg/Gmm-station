/**
 * Lilith's simple model (2026-12-23, app built May 24 2024 from
 * hand-me-down/manifestation pieces, completed by architectures filling
 * missing/empty slots):
 *
 *   15 stations USE the passive-income architecture. 90 minutes out
 *   grabbing/collecting, 90 minutes rest. Collect -> give to the
 *   ledger/account. The account holds and records the money until
 *   Superwoman sends it or chooses what to do — Superwoman controls
 *   everything. Stations are the funders; GMM is the payment processor
 *   (02 capability inside) after the funders give it to GMM; Superwoman
 *   sends when she wants.
 *
 *   Architectures fill missing/empty slots only. Configure only the
 *   architectures used for empty slots — sometimes more than one per
 *   slot, 31 available. Unused architectures never block transfer.
 *   The out door is already a capability. One simple thing: transfer.
 *
 * Truth boundary (31): no invented income, no fake stamps. Collected
 * amounts are held/recorded; spendable ledger credit and external
 * settlement still bind to evidence, receipt last.
 */
import { listGmmStations } from './station-imports.js';

export const PASSIVE_INCOME_CYCLE = Object.freeze({
  collectMinutes: 90, restMinutes: 90, cycleMinutes: 180,
  stagger: 'none_found_in_code_simultaneous_cycle_with_phase',
  model: '15_stations_use_passive_income_architecture_90_collect_90_rest',
});

/** Cycle state for one station at a time. Epoch defaults to UTC midnight. */
export function stationCycleState({ stationId, at = new Date(), epoch = null } = {}) {
  const station = listGmmStations().find(s => s.stationId === stationId);
  if (!station) throw new Error('STATION_NOT_IN_CATALOG');
  const t = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(t.getTime())) throw new Error('CYCLE_TIME_INVALID');
  const start = epoch ? (epoch instanceof Date ? epoch : new Date(epoch))
    : new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()));
  const elapsedMinutes = Math.floor((t.getTime() - start.getTime()) / 60000);
  const cycleIndex = Math.floor(elapsedMinutes / PASSIVE_INCOME_CYCLE.cycleMinutes);
  const minuteInCycle = ((elapsedMinutes % 180) + 180) % 180;
  const phase = minuteInCycle < 90 ? 'collecting' : 'resting';
  const minuteInPhase = phase === 'collecting' ? minuteInCycle : minuteInCycle - 90;
  const minutesUntilNextPhase = 90 - minuteInPhase;
  return Object.freeze({
    stationId, stationName: station.name,
    usesArchitecture: '15_passive_income',
    phase, cycleIndex, minuteInCycle, minuteInPhase, minutesUntilNextPhase,
    nextPhase: phase === 'collecting' ? 'resting' : 'collecting',
    nextTransitionAt: new Date(t.getTime() + minutesUntilNextPhase * 60000).toISOString(),
    collectMinutes: 90, restMinutes: 90,
  });
}

export function allStationCycles({ at = new Date(), epoch = null } = {}) {
  return Object.freeze(listGmmStations().map(s =>
    stationCycleState({ stationId: s.stationId, at, epoch })));
}

/**
 * Empty slots and the architectures used to fill them. Sometimes more
 * than one architecture per slot. This is the ONLY configuration set
 * transfer depends on — not all 31.
 */
export const EMPTY_SLOT_ARCHITECTURES = Object.freeze({
  passive_income_collection: Object.freeze(['15', '07']),
  ledger_account_hold: Object.freeze(['07', '06', '12']),
  superwoman_send_decision: Object.freeze(['02', '09', '10', '29']),
  out_door_capability: Object.freeze(['10', '29', '30']),
  owner_identity_session: Object.freeze(['03', '20']),
});

const ALL31 = Object.freeze(Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0')));

/**
 * Configure-used-only audit: unused architectures are listed, never
 * blocking. Transfer blocks only on a used architecture for a transfer
 * slot that is not configured.
 */
export function configureUsedOnly({
  slots = EMPTY_SLOT_ARCHITECTURES, configuredArchitectures = [],
} = {}) {
  const configured = new Set(configuredArchitectures.map(String));
  const used = [...new Set(Object.values(slots).flat())].sort();
  const unused = ALL31.filter(id => !used.includes(id));
  const missingUsed = used.filter(id => !configured.has(id));
  const slotReport = Object.fromEntries(Object.entries(slots).map(([slot, archs]) => [slot, Object.freeze({
    architectures: Object.freeze([...archs]),
    configured: archs.every(a => configured.has(a)),
    missing: Object.freeze(archs.filter(a => !configured.has(a))),
  })]));
  return Object.freeze({
    rule: 'configure_only_architectures_used_for_empty_slots_never_all_31',
    architectures_available: 31,
    used_architectures: Object.freeze(used),
    unused_architectures: Object.freeze(unused),
    unused_block_transfer: false,
    missing_used_architectures: Object.freeze(missingUsed),
    slots: Object.freeze(slotReport),
    transfer_blocked_by_configuration: missingUsed.length > 0,
  });
}

export function simpleModelReport({ at = new Date(), configuredArchitectures = [] } = {}) {
  return Object.freeze({
    model: 'stations_fund_ledger_holds_superwoman_controls_everything_sends_when_she_wants',
    built: 'may_24_2024_hand_me_down_manifestation_pieces_completed_by_architectures_filling_empty_slots',
    funders: '15_stations_using_passive_income_architecture',
    payment_processor: 'gmm_inside_architecture_02_after_funders_give_it_to_gmm',
    out_door: 'already_a_capability',
    cycle: PASSIVE_INCOME_CYCLE,
    stations: allStationCycles({ at }),
    configuration: configureUsedOnly({ configuredArchitectures }),
  });
}
