/**
 * Station catalogue + workers money-in wire (architecture 15).
 *
 * Lilith's model: 15 station mappings were preserved; 1 was converted
 * to Welcome (the external bank in the pathway out) and 14 worker
 * arms remain. The 14 workers go all around the world, pick up
 * revenue, and bring it back to GMM, who holds it. They run 90
 * minutes collecting / 90 minutes resting, staggered so some are
 * always collecting. GMM then decides: take it out of "the river"
 * or pass it along to Superwoman. Superwoman (API inside GMM)
 * brings the money back, checks it, and the ledger sweep puts it
 * inside — credit only on bound evidence, never invented earnings.
 *
 * Which named catalogue station was converted to Welcome is not
 * recorded in code, so no catalogue name is invented as removed:
 * the 15 mappings stay preserved as catalogue definitions and the
 * 14 worker arms are their own records. Catalogue definitions do
 * not assert a connector is configured, a scan has run, or
 * earnings have been generated or verified.
 */
import { createHash } from 'node:crypto';

export const GMM_STATION_CATALOG = Object.freeze([
  ['Free Money', 'Find legitimate, verified opportunities to receive money at no upfront cost.'],
  ['Unclaimed Property Station', 'Find public/state unclaimed money and property.'],
  ['Refund Recovery Station', 'Find refunds, reimbursements, and returned payments.'],
  ['Rebate Station', 'Find eligible rebates and verified rebate programs.'],
  ['Cashback Station', 'Find legitimate cashback opportunities.'],
  ['Rewards Station', 'Find verified rewards and incentive programs.'],
  ['Promotional Bonus Station', 'Find legitimate promotional bonus programs.'],
  ['Fee Recovery Station', 'Find recoverable fees and fee credits.'],
  ['Overpayment Recovery Station', 'Find verified overpayment recovery opportunities.'],
  ['Subscription Credit Station', 'Find legitimate subscription credits.'],
  ['Settlement & Claims Station', 'Find verified settlements and claims.'],
  ['Business Incentive Station', 'Find legitimate business incentives.'],
  ['Public Opportunity Station', 'Find public opportunities from legitimate sources.'],
  ['Revenue Opportunity Station', 'Find legitimate revenue opportunities.'],
  ['Reinvestment Station', 'Manage verified reinvestment activity.']
].map(([name, description], index) => Object.freeze({
  stationId: index + 1,
  name,
  description,
  mappingPreserved: true,
  configurationStatus: 'not_connected',
  earningsStatus: 'not_verified'
})));

export function listGmmStations() {
  return GMM_STATION_CATALOG.map(station => ({ ...station }));
}

/** Resolve a catalogue station by numeric id or exact preserved name. */
export function findGmmStation(stationId) {
  return GMM_STATION_CATALOG.find(s => s.stationId === stationId || s.name === stationId) ?? null;
}

// ---- The 14 worker arms --------------------------------------------------
export const GMM_WORKER_COUNT = 14;
export const GMM_STATIONS_ORIGINAL = 15;
export const GMM_CONVERTED_TO_WELCOME = 1;
export const WORKER_COLLECT_MINUTES = 90;
export const WORKER_REST_MINUTES = 90;
export const WORKER_CYCLE_MINUTES = WORKER_COLLECT_MINUTES + WORKER_REST_MINUTES;

export const GMM_WORKER_ARMS = Object.freeze(
  Array.from({ length: GMM_WORKER_COUNT }, (_, i) => Object.freeze({
    workerId: `gmm-worker-${String(i + 1).padStart(2, '0')}`,
    workerIndex: i,
    role: 'revenue_worker_arm',
    scope: 'worldwide_revenue_pickup_bring_back_to_gmm',
    collectsTo: 'gmm',
    collectMinutes: WORKER_COLLECT_MINUTES,
    restMinutes: WORKER_REST_MINUTES,
    // A worker record is not a connected source and asserts no earnings.
    configurationStatus: 'not_connected',
    earningsStatus: 'not_verified',
    creditRule: 'bound_evidence_only_no_invented_earnings',
  })));

export function listGmmWorkerArms() {
  return GMM_WORKER_ARMS.map(arm => ({ ...arm }));
}

export function findGmmWorkerArm(workerId) {
  if (Number.isSafeInteger(workerId) && workerId >= 1 && workerId <= GMM_WORKER_COUNT) {
    return GMM_WORKER_ARMS[workerId - 1];
  }
  return GMM_WORKER_ARMS.find(a => a.workerId === workerId) ?? null;
}

/**
 * One arm's 90/90 cycle state. Arms are staggered evenly across the
 * 180-minute cycle so at any moment roughly half are collecting.
 * This is a schedule, not proof a worker collected anything.
 */
export function workerArmCycleState(workerId, at = new Date()) {
  const arm = findGmmWorkerArm(workerId);
  if (!arm) throw new Error('GMM_WORKER_NOT_FOUND');
  const t = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(t.getTime())) throw new Error('CYCLE_TIME_INVALID');
  const offset = (arm.workerIndex * WORKER_CYCLE_MINUTES) / GMM_WORKER_COUNT;
  const minuteOfDay = t.getUTCHours() * 60 + t.getUTCMinutes() + t.getUTCSeconds() / 60;
  const minuteInCycle = ((minuteOfDay + offset) % WORKER_CYCLE_MINUTES
    + WORKER_CYCLE_MINUTES) % WORKER_CYCLE_MINUTES;
  const collecting = minuteInCycle < WORKER_COLLECT_MINUTES;
  const minuteInPhase = collecting ? minuteInCycle : minuteInCycle - WORKER_COLLECT_MINUTES;
  return Object.freeze({
    workerId: arm.workerId,
    workerIndex: arm.workerIndex,
    phase: collecting ? 'collecting' : 'resting',
    collectMinutes: WORKER_COLLECT_MINUTES,
    restMinutes: WORKER_REST_MINUTES,
    minutesUntilNextPhase: Math.round((90 - minuteInPhase) * 10) / 10,
    nextPhase: collecting ? 'resting' : 'collecting',
    collectsTo: 'gmm',
    creditRule: 'bound_evidence_only_no_invented_earnings',
    scheduleIsEarningsProof: false,
  });
}

export function allWorkerArmCycles(at = new Date()) {
  return Object.freeze(GMM_WORKER_ARMS.map(a => workerArmCycleState(a.workerId, at)));
}

export function workerArmsReport(at = new Date()) {
  const cycles = allWorkerArmCycles(at);
  return Object.freeze({
    stationsOriginal: GMM_STATIONS_ORIGINAL,
    stationMappingsPreserved: GMM_STATION_CATALOG.length,
    convertedToWelcome: GMM_CONVERTED_TO_WELCOME,
    convertedStationNameRecorded: false,
    workersRemaining: GMM_WORKER_COUNT,
    cycle: 'collect_90_minutes_rest_90_minutes_bring_back_to_gmm',
    staggered: true,
    collectingNow: cycles.filter(c => c.phase === 'collecting').length,
    restingNow: cycles.filter(c => c.phase === 'resting').length,
    arms: Object.freeze(GMM_WORKER_ARMS.map((arm, i) => Object.freeze({ ...arm, cycle: cycles[i] }))),
    inventedIncome: false,
  });
}

// ---- GMM decision: river vs Superwoman -----------------------------------
export const GMM_REVENUE_ROUTES = Object.freeze(['river', 'superwoman']);

/**
 * GMM decides what happens to revenue the workers bring back: take
 * it out of "the river" (GMM holds/takes out) or pass it along to
 * Superwoman. The decision is GMM's — this code invents no
 * threshold or automatic rule. Without an explicit GMM decision
 * the revenue stays awaiting that decision, unrouted.
 */
export function decideGmmRevenueRoute({ decision = null, decidedBy = 'gmm', reference = null } = {}) {
  if (decision === null || decision === undefined || decision === '') {
    return Object.freeze({
      state: 'awaiting_gmm_decision',
      route: null,
      decidedBy: null,
      reference,
      missing: Object.freeze(['gmm_river_or_superwoman_decision']),
    });
  }
  const route = String(decision).trim().toLowerCase();
  if (!GMM_REVENUE_ROUTES.includes(route)) throw new Error('GMM_REVENUE_ROUTE_INVALID');
  if (decidedBy !== 'gmm') throw new Error('GMM_REVENUE_DECISION_MUST_BE_GMM');
  return Object.freeze({
    state: 'gmm_decided',
    route,
    decidedBy: 'gmm',
    reference,
    destination: route === 'river' ? 'gmm_river' : 'superwoman',
    missing: Object.freeze([]),
  });
}

// ---- Bound evidence --------------------------------------------------------
const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 512;

/**
 * Shape check for an evidence object the bound-evidence gates have
 * already verified and bound to this exact intake. Self-attested
 * JSON alone is not verification: callers must supply the gates'
 * result (or inject `evidenceVerifier` into WorkerMoneyInWire,
 * which is then authoritative and required).
 */
export function isBoundWorkerEvidence(evidence, binding = {}) {
  if (!evidence || evidence.verified !== true) return false;
  if (!str(evidence.evidenceReference) && !str(evidence.evidence_reference)) return false;
  for (const [key, expected] of Object.entries(binding)) {
    if (expected === undefined || expected === null) continue;
    const actual = evidence[key] ?? evidence[key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)];
    if (actual !== expected) return false;
  }
  return true;
}

// ---- Workers money-in wire -------------------------------------------------
/**
 * Testable money-in wire:
 *   worker intake record -> Superwoman bring-back check (bound
 *   evidence only) -> GMM river/Superwoman decision -> ledger sweep
 *   through an injected interface -> credited only when the sweep
 *   returns a journal reference.
 *
 * ledgerSweep interface (injected by the integrator, e.g. the GMM
 * ledger): async ({ intakeId, workerId, amountMinor, currency,
 * reference, route, destination, destinationAccountId,
 * evidenceReference }) -> { journalReference }.
 * Without a sweep, checked revenue is recorded as awaiting sweep —
 * never credited, never given an invented journal reference.
 *
 * evidenceVerifier interface (optional but authoritative when
 * supplied): async/sync (evidence, binding) -> boolean. When it is
 * supplied, the plain evidence shape alone never passes.
 */
export class WorkerMoneyInWire {
  constructor({ ledgerSweep = null, evidenceVerifier = null, clock = () => new Date() } = {}) {
    if (ledgerSweep !== null && typeof ledgerSweep !== 'function') {
      throw new Error('WORKER_LEDGER_SWEEP_MUST_BE_FUNCTION');
    }
    if (evidenceVerifier !== null && typeof evidenceVerifier !== 'function') {
      throw new Error('WORKER_EVIDENCE_VERIFIER_MUST_BE_FUNCTION');
    }
    this.ledgerSweep = ledgerSweep;
    this.evidenceVerifier = evidenceVerifier;
    this.clock = clock;
    this.intakes = new Map(); // intakeId -> record
    this.byReference = new Map(); // reference -> intakeId
  }

  recordIntake({
    workerId, amountMinor, reference, sourceDescription = null,
    destinationAccountId = null, recordedAt = null,
  } = {}) {
    const arm = findGmmWorkerArm(workerId);
    if (!arm) throw new Error('GMM_WORKER_NOT_FOUND');
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('INVALID_AMOUNT');
    if (!str(reference)) throw new Error('WORKER_INTAKE_REFERENCE_REQUIRED');
    const existingId = this.byReference.get(reference);
    if (existingId) {
      const existing = this.intakes.get(existingId);
      if (existing.workerId !== arm.workerId || existing.amountMinor !== amountMinor) {
        throw new Error('WORKER_INTAKE_REFERENCE_CONFLICT');
      }
      return structuredClone(existing);
    }
    const intakeId = `gmm-worker-intake-${createHash('sha256')
      .update(`${arm.workerId}:${reference}`).digest('hex').slice(0, 24)}`;
    const record = {
      intakeId,
      workerId: arm.workerId,
      amountMinor,
      currency: 'USD',
      reference,
      sourceDescription,
      destinationAccountId,
      recordedAt: recordedAt ?? this.clock().toISOString(),
      state: 'intake_recorded_awaiting_superwoman_bring_back_check',
      accrual: 'memorandum_only_until_bound_evidence_and_ledger_sweep',
      credited: false,
      spendable: false,
      checkedBy: null,
      evidenceReference: null,
      route: null,
      journalReference: null,
      missing: ['superwoman_bring_back_check_with_bound_evidence'],
    };
    this.intakes.set(intakeId, record);
    this.byReference.set(reference, intakeId);
    return structuredClone(record);
  }

  #get(intakeId, reference) {
    const id = intakeId ?? this.byReference.get(reference);
    const record = id ? this.intakes.get(id) : null;
    if (!record) throw new Error('WORKER_INTAKE_NOT_FOUND');
    return record;
  }

  /**
   * Superwoman brings the revenue back and checks it. The check
   * passes only on bound evidence for this worker/amount/reference;
   * a check without bound evidence records the attempt and credits
   * nothing.
   */
  async superwomanBringBackCheck({ intakeId = null, reference = null, checkedBy = 'superwoman', evidence = null } = {}) {
    const record = this.#get(intakeId, reference);
    if (checkedBy !== 'superwoman') throw new Error('WORKER_BRING_BACK_CHECK_MUST_BE_SUPERWOMAN');
    if (record.state === 'credited_inside_gmm') return structuredClone(record);
    record.checkedBy = checkedBy;
    const binding = {
      workerId: record.workerId, amountMinor: record.amountMinor, reference: record.reference,
    };
    let bound = isBoundWorkerEvidence(evidence, binding);
    if (bound && this.evidenceVerifier) {
      bound = (await this.evidenceVerifier(evidence, Object.freeze({ ...binding }))) === true;
    }
    if (!bound) {
      record.state = 'checked_awaiting_bound_evidence';
      record.evidenceReference = null;
      record.missing = ['bound_worker_revenue_evidence'];
      return structuredClone(record);
    }
    record.evidenceReference = evidence.evidenceReference ?? evidence.evidence_reference;
    record.state = record.route
      ? 'checked_bound_evidence_awaiting_ledger_sweep'
      : 'checked_bound_evidence_awaiting_gmm_decision';
    record.missing = record.route ? ['ledger_sweep'] : ['gmm_river_or_superwoman_decision'];
    return structuredClone(record);
  }

  /** GMM decides river vs Superwoman for one checked intake. */
  gmmDecideRoute({ intakeId = null, reference = null, decision = null } = {}) {
    const record = this.#get(intakeId, reference);
    const decided = decideGmmRevenueRoute({ decision, decidedBy: 'gmm', reference: record.reference });
    if (decided.route) {
      if (record.route && record.route !== decided.route
          && record.state === 'credited_inside_gmm') {
        throw new Error('WORKER_INTAKE_ALREADY_CREDITED_ROUTE_LOCKED');
      }
      record.route = decided.route;
      record.destination = decided.destination;
      if (record.evidenceReference) {
        record.state = 'checked_bound_evidence_awaiting_ledger_sweep';
        record.missing = ['ledger_sweep'];
      }
    }
    return Object.freeze({ ...structuredClone(record), decision: decided });
  }

  /**
   * Sweep checked, GMM-routed revenue into the ledger through the
   * injected interface. Credited only when the sweep returns a
   * journal reference; no sweep / no reference = not credited.
   */
  async sweepToLedger({ intakeId = null, reference = null } = {}) {
    const record = this.#get(intakeId, reference);
    if (record.state === 'credited_inside_gmm') return structuredClone(record);
    if (!record.evidenceReference) {
      record.missing = ['bound_worker_revenue_evidence'];
      return structuredClone(record);
    }
    if (!record.route) {
      record.state = 'checked_bound_evidence_awaiting_gmm_decision';
      record.missing = ['gmm_river_or_superwoman_decision'];
      return structuredClone(record);
    }
    if (!this.ledgerSweep) {
      record.state = 'checked_bound_evidence_awaiting_ledger_sweep';
      record.missing = ['ledger_sweep_interface_not_wired'];
      return structuredClone(record);
    }
    const result = await this.ledgerSweep(Object.freeze({
      intakeId: record.intakeId,
      workerId: record.workerId,
      amountMinor: record.amountMinor,
      currency: record.currency,
      reference: record.reference,
      route: record.route,
      destination: record.destination,
      destinationAccountId: record.destinationAccountId,
      evidenceReference: record.evidenceReference,
    }));
    const journalReference = str(result?.journalReference) ? result.journalReference
      : (str(result?.journal_reference) ? result.journal_reference : null);
    if (!journalReference) {
      record.state = 'ledger_sweep_outcome_unknown';
      record.missing = ['journal_reference_from_ledger_sweep'];
      return structuredClone(record);
    }
    record.journalReference = journalReference;
    record.state = 'credited_inside_gmm';
    record.credited = true;
    record.spendable = true;
    record.missing = [];
    return structuredClone(record);
  }

  list() { return [...this.intakes.values()].map(r => structuredClone(r)); }

  report(at = this.clock()) {
    const rows = [...this.intakes.values()];
    const sum = pred => rows.filter(pred).reduce((t, r) => t + r.amountMinor, 0);
    return Object.freeze({
      wire: 'workers_money_in',
      flow: 'worker_intake_superwoman_brings_back_checks_gmm_decides_river_or_superwoman_ledger_sweep_bound_evidence_only',
      workers: workerArmsReport(at),
      intakes: rows.length,
      intakeMinor: sum(() => true),
      creditedInsideGmmMinor: sum(r => r.credited),
      awaitingEvidenceMinor: sum(r => !r.evidenceReference),
      awaitingGmmDecisionMinor: sum(r => r.evidenceReference && !r.route),
      awaitingSweepMinor: sum(r => r.evidenceReference && r.route && !r.credited),
      riverMinor: sum(r => r.credited && r.route === 'river'),
      superwomanMinor: sum(r => r.credited && r.route === 'superwoman'),
      ledgerSweepWired: Boolean(this.ledgerSweep),
      inventedIncome: false,
    });
  }
}

/**
 * Restored station earnings are memorandum/accounting records until
 * bound evidence confirms the corresponding funding transaction.
 * This register deliberately does NOT credit the spendable ledger
 * balance, and rejects stations outside the preserved catalogue.
 */
export class StationImportRegister {
  constructor() { this.entries = new Map(); }

  record({ stationId, amountMinor, reference, recordedAt, description = 'Restored station funding record' }) {
    if (!stationId || !reference) throw new Error('STATION_IMPORT_FIELDS_REQUIRED');
    if (!findGmmStation(stationId)) throw new Error('STATION_NOT_IN_CATALOG');
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('INVALID_AMOUNT');
    const existing = this.entries.get(reference);
    if (existing) {
      if (existing.stationId !== stationId || existing.amountMinor !== amountMinor) {
        throw new Error('STATION_IMPORT_REFERENCE_CONFLICT');
      }
      return structuredClone(existing);
    }
    const entry = {
      stationId,
      amountMinor,
      currency: 'USD',
      reference,
      recordedAt: recordedAt ?? new Date().toISOString(),
      description,
      classification: 'owner_recorded',
      recordStatus: 'recorded_memorandum_only',
      externalFundingStatus: 'not_independently_verified',
      externalTransferable: false,
      credited: false,
      spendable: false
    };
    this.entries.set(reference, entry);
    return structuredClone(entry);
  }

  list() { return [...this.entries.values()].map(structuredClone); }

  summary() {
    const items = [...this.entries.values()];
    return {
      entryCount: items.length,
      ownerRecordedMinor: items.reduce((sum, x) => sum + x.amountMinor, 0),
      providerConfirmedMinor: 0,
      externallyTransferableMinor: 0
    };
  }
}
