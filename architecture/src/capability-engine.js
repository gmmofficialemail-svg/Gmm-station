/**
 * GMM capability engine — the 31 architectures read as CAPABILITIES inside
 * the machine (Lilith's correction, 2026-12-23: "I don't have architectures
 * because of what they are on the outside, I have architectures for their
 * capabilities. Whatever capability I need in my machine, I have 31
 * architectures for that reason.").
 *
 * The prior slots/adapters (architecture-slots.js, sending-readiness.js,
 * card-readiness.js) mostly EVALUATED what was missing outside. This engine
 * instead PERFORMS the capability each architecture defines, inside GMM:
 *
 *   01 GMM Capability        account/routing/workflow engine (open, route,
 *                            inbound, outbound, ledger, authorize, reconcile,
 *                            recover) composed here as one machine
 *   02 No Payment Processor  CAPABILITY inside the app: payment intent,
 *                            authorization, reservation, orchestration,
 *                            routing decision, ledger, reconciliation and
 *                            receipt are owned/decided inside GMM/Superwoman.
 *                            No third parties, no processor: rails are
 *                            GMM, Superwoman, and Welcome (external bank
 *                            in the pathway out). Destinations are
 *                            destinations only; they never authorize,
 *                            orchestrate, hold balance truth, or settle
 *                            alone.
 *   03 No Static Keys        CAPABILITY inside the app: dynamic workload
 *                            identity, owner authentication, secure
 *                            sessions, short-lived credential retrieval
 *                            sessions with rotation/expiry; static
 *                            credential config is rejected.
 *   04 Sponsorship           relationship registry, approval workflow,
 *                            permission scope, expiry, trust verification logic
 *   05 Ownership             owner/mandate checks on every financial action
 *   06 Internal Accounts     GMM account creation, account numbering,
 *                            internal routing codes, routing resolution
 *   07 Double-Entry Ledger   balanced journals, holds/reservations via Ledger
 *   08 Intents/Idempotency   stable intent ids, duplicate protection
 *   09 Superwoman Auth       authorization, limits, consent, available-funds
 *                            check, reserve-before-dispatch
 *   10 Outbound Execution    executes authorized instructions: internal
 *                            delivery settles in-ledger; external delivery is
 *                            dispatched through an approved pathway when one is
 *                            wired, otherwise held as prepared (never faked)
 *   11 Lifecycle/Webhooks    lifecycle event log + webhook event intake
 *   12 Reconciliation        journal-vs-expected comparison, exceptions
 *   15 Workers Money-In      15 station mappings preserved, 1 converted
 *                            to Welcome, 14 worker arms remain. Workers go
 *                            worldwide, pick up revenue, bring it back to
 *                            GMM, 90 collecting / 90 resting. Superwoman
 *                            brings it back and checks it; GMM decides
 *                            river vs Superwoman; ledger credit only on
 *                            bound evidence. No income invented.
 *   27 Completion/Fit        finds missing/misplaced components, matches
 *                            capabilities to slots
 *   29 Delivery Assurance    recipient validation, dispatch, delivery
 *                            evidence, reconciliation, receipt stamped last
 *   30 Integrate/Wire/Activate discovery, slot matching, wiring, activation
 *                            only after verification AND approval
 *   31 GMM Implementation    governance: evidence-based activation, no
 *                            self-approval, transparency rules enforced
 *   Card capability          internal card lifecycle + authorization
 *                            decisioning against GMM funds/limits/freeze,
 *                            token-only (no PAN), hold/capture/release
 *
 * Boundary that architecture 31 itself sets: a capability performed inside
 * the machine is real inside the machine. External recognition (an outside
 * institution settling money, a card network accepting a card) is evidence
 * that must arrive bound to the record; it is never manufactured here.
 * No invented funding, no simulated funds, no mock as real integration
 * (GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY).
 */
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { isBoundVerifiedEvidence } from './architecture-slots.js';
import { listGmmStations, listGmmWorkerArms, workerArmsReport, decideGmmRevenueRoute } from './station-imports.js';
import { stationCycleState, allStationCycles, configureUsedOnly, simpleModelReport } from './simple-model.js';

export const CAPABILITY_MAP = Object.freeze({
  '01': Object.freeze({ capability: 'GMM accounts, internal routing, inbound/outbound workflows, ledger, authorization, reconciliation, recovery', performedBy: 'GmmCapabilityEngine.openAccount/routeInternal/fundFromStation/authorizeSend/executeSend/reconcile/recover' }),
  '02': Object.freeze({ capability: 'No Payment Processor: intent, authorization, reservation, orchestration, routing decision, ledger, reconciliation, receipt owned inside GMM; sources execute bound decisions and return evidence only', performedBy: 'GmmCapabilityEngine.authorizeSend/executeSend/applyDeliveryEvidence/reconcile + capability-sources.js assertGmmDecision (multiple places)' }),
  '03': Object.freeze({ capability: 'No Static Keys: dynamic workload identity, owner authentication, secure sessions, short-lived credential retrieval with rotation/expiry, static credential config rejected', performedBy: 'no-static-keys.js dynamic workload identity + superwoman-auth.js owner sessions + sending/card readiness rejection (multiple places)' }),
  '04': Object.freeze({ capability: 'Sponsor relationships, approvals, permissions, trust verification, sponsor authorization', performedBy: 'GmmCapabilityEngine.registerSponsor/approveSponsor/verifySponsorTrust' }),
  '05': Object.freeze({ capability: 'Entity/account ownership, mandates, permissions', performedBy: 'GmmCapabilityEngine owner+mandate checks; ownership.js (preserved)' }),
  '06': Object.freeze({ capability: 'Create/manage GMM accounts, internal account numbers, internal routing codes', performedBy: 'GmmCapabilityEngine.openAccount/resolveRoutingCode' }),
  '07': Object.freeze({ capability: 'Immutable double-entry ledger: balanced entries, holds, reservations, debits, credits', performedBy: 'ledger.js Ledger (composed); engine holds via reserve/settle/release' }),
  '08': Object.freeze({ capability: 'Payment intents, stable transaction identities, duplicate prevention', performedBy: 'GmmCapabilityEngine idempotency keys on account/funding/send/card' }),
  '09': Object.freeze({ capability: 'Authorization, limits, consent, available funds, reserve before dispatch', performedBy: 'GmmCapabilityEngine.authorizeSend' }),
  '10': Object.freeze({ capability: 'Execute authorized outgoing instructions through approved delivery pathway', performedBy: 'GmmCapabilityEngine.executeSend' }),
  '11': Object.freeze({ capability: 'Delivery status, callbacks, webhook events, lifecycle changes', performedBy: 'GmmCapabilityEngine lifecycle log + ingestWebhookEvent; webhooks.js (preserved)' }),
  '12': Object.freeze({ capability: 'Compare records/balances, identify mismatches, track exceptions', performedBy: 'GmmCapabilityEngine.reconcile' }),
  '13': Object.freeze({ capability: 'Protected delivery endpoint/API security, owner authentication', performedBy: 'superwoman-routes.js + superwoman-auth.js (preserved)' }),
  '14': Object.freeze({ capability: 'Ledger activity with webhook/callback processing', performedBy: 'GmmCapabilityEngine.ingestWebhookEvent -> lifecycle + evidence application' }),
  '15': Object.freeze({ capability: '14 worker arms worldwide (15 mappings preserved, 1 converted to Welcome), 90/90: intake revenue, Superwoman brings back/checks, GMM decides river vs Superwoman, ledger sweep credit only on bound evidence, per-arm reporting', performedBy: 'station-imports.js WorkerMoneyInWire + GmmCapabilityEngine.registerPassiveIncomeIntake/superwomanCheckPassiveIncome/gmmDecidePassiveIncomeRoute/passiveIncomeReport/fundFromStation (multiple places: 01/07/12/15/29/31)' }),
  '16': Object.freeze({ capability: 'API integration, owner authentication, secure sessions', performedBy: 'superwoman-routes.js + superwoman-auth.js (preserved)' }),
  '17': Object.freeze({ capability: 'Android dashboard/UI integration', performedBy: 'not connected in this repo; no Android source present' }),
  '18': Object.freeze({ capability: 'Self-healing: stalled jobs, bounded retries, consistency after recovery', performedBy: 'GmmCapabilityEngine.recover; recovery-worker.js (preserved)' }),
  '19': Object.freeze({ capability: 'Dependency map across all 31; missing/duplicate/orphan/circular detection', performedBy: 'GmmCapabilityEngine.fitCheck dependency scan' }),
  '20': Object.freeze({ capability: 'Authentication, transaction authorization, input validation, secret protection', performedBy: 'engine input validation + superwoman-auth.js (preserved)' }),
  '21': Object.freeze({ capability: 'Data synchronization; stale/conflicting/duplicate handling, quarantine', performedBy: 'GmmCapabilityEngine.ingestWebhookEvent duplicate/conflict quarantine' }),
  '22': Object.freeze({ capability: 'Autonomous testing/verification gates', performedBy: 'test suites exist; no autonomous production gate asserted' }),
  '23': Object.freeze({ capability: 'Transaction continuity creation->reconciliation with stable ids', performedBy: 'GmmCapabilityEngine send lifecycle states' }),
  '24': Object.freeze({ capability: 'Version/rollback discipline', performedBy: 'branch-only change; no merge/deploy asserted' }),
  '25': Object.freeze({ capability: 'Integrity guard: protect original architecture, 15-mapping preservation / 14 worker arms', performedBy: 'engine preserves catalog; outgoing doors represented, not activated without bound evidence' }),
  '26': Object.freeze({ capability: 'Immunity enforcer: approval boundaries, no unauthorized self-approval', performedBy: 'approver != requester enforced in sponsor + activation approval' }),
  '27': Object.freeze({ capability: 'Universal completion/fit: find missing/misplaced, match capabilities to slots', performedBy: 'GmmCapabilityEngine.fitCheck' }),
  '28': Object.freeze({ capability: 'Performance optimization', performedBy: 'represented; no benchmark evidence supplied to registry' }),
  '29': Object.freeze({ capability: 'Delivery assurance: validate recipient, dispatch, verify delivery evidence, reconcile, receipt last', performedBy: 'GmmCapabilityEngine.executeSend/applyDeliveryEvidence' }),
  '30': Object.freeze({ capability: 'Discover, match to slots, connect, wire, activate after verification and approval', performedBy: 'GmmCapabilityEngine.wireComponent/activateComponent' }),
  '31': Object.freeze({ capability: 'GMM governance, institutional verification, evidence-based activation', performedBy: 'GmmCapabilityEngine governance: activation requires bound evidence + distinct approver' }),
});

const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 512;
const amount = v => Number.isSafeInteger(v) && v > 0;
const hash = s => createHash('sha256').update(s).digest('hex');

export class GmmCapabilityEngine {
  /**
   * ledger: Ledger (ledger.js). store: its store (Memory test / Postgres prod).
   * deliveryPathway: optional approved external pathway { submit(instruction)
   *   -> { providerReference } } — the existing outgoing capability is
   *   preserved and used when wired; absent, external sends stay prepared
   *   with funds reserved, never stamped delivered.
   */
  constructor({ ledger, store, deliveryPathway = null, clock = () => new Date() } = {}) {
    if (!ledger || typeof ledger.reserve !== 'function' || typeof ledger.balance !== 'function') {
      throw new Error('CAPABILITY_ENGINE_LEDGER_REQUIRED');
    }
    if (!store || typeof store.getAccount !== 'function') throw new Error('CAPABILITY_ENGINE_STORE_REQUIRED');
    // Architecture 02: a pathway that claims processor/orchestrator
    // authority is refused. Sources are pathways, never decision makers.
    if (deliveryPathway && (deliveryPathway.isProcessor === true
        || deliveryPathway.role === 'payment_processor'
        || (deliveryPathway.orchestration_owner
          && deliveryPathway.orchestration_owner !== 'gmm_superwoman_capability_engine'))) {
      throw new Error('PAYMENT_PROCESSOR_PATHWAY_FORBIDDEN_ARCHITECTURE_02');
    }
    this.ledger = ledger; this.store = store;
    this.deliveryPathway = deliveryPathway; this.clock = clock;
    this.accounts = new Map();       // accountId -> engine account record
    this.byRoutingCode = new Map();  // internalRoutingCode -> accountId
    this.sponsors = new Map();       // sponsorId -> relationship record
    this.intents = new Map();        // intentId -> send intent
    this.cards = new Map();          // cardId -> internal card record
    this.components = new Map();     // name -> wired component (30)
    this.lifecycle = [];             // 11/23 event log
    this.idempotency = new Map();    // 08
    this.quarantine = [];            // 21
    this.dailySent = new Map();      // ownerId:day -> minor (09 limits)
    this.passiveIncome = new Map();  // intakeId -> passive-income arm intake (15)
    this.collections = new Map();    // collectionId -> 90/90 collect->ledger hold
    this.configuredArchitectures = new Set(); // only used-for-empty-slots set
  }

  #event(kind, ref, detail = {}) {
    const e = Object.freeze({ seq: this.lifecycle.length + 1, kind, ref, at: this.clock().toISOString(), ...detail });
    this.lifecycle.push(e); return e;
  }
  #idem(scope, key, fingerprint) {
    if (!str(key) || key.length < 8) throw new Error('IDEMPOTENCY_KEY_REQUIRED');
    const id = `${scope}:${hash(key)}`;
    const prior = this.idempotency.get(id);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error('IDEMPOTENCY_CONFLICT');
      return prior.result;
    }
    return null;
  }
  #remember(scope, key, fingerprint, result) {
    this.idempotency.set(`${scope}:${hash(key)}`, { fingerprint, result });
    return result;
  }

  // ---- 06 + 01: GMM account creation, numbering, routing -----------------
  async openAccount({ ownerId, accountKind = 'checking', currency = 'USD', idempotencyKey } = {}) {
    if (!str(ownerId)) throw new Error('OWNER_ID_REQUIRED');
    if (!['checking', 'savings'].includes(accountKind)) throw new Error('ACCOUNT_KIND_INVALID');
    if (currency !== 'USD') throw new Error('CURRENCY_UNSUPPORTED');
    const fp = hash(JSON.stringify({ ownerId, accountKind, currency }));
    const prior = this.#idem('account', idempotencyKey, fp);
    if (prior) return prior;
    const accountId = randomUUID();
    const accountNumber = String(randomInt(0, 10_000_000_000)).padStart(10, '0');
    const internalRoutingCode = `GMM${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
    if (typeof this.store.createAccount === 'function') {
      await this.store.createAccount({
        accountId, ownerId, accountKind, currency, accountNumber, internalRoutingCode,
        accountCreationIdempotencyHash: hash(`${ownerId}:${idempotencyKey}`),
        accountCreationFingerprint: fp,
      });
    } else if (typeof this.store.seedAccount === 'function') {
      await this.store.seedAccount(accountId, 0, { ownerId, accountKind, currency, accountNumber, internalRoutingCode });
    } else throw new Error('ACCOUNT_STORE_CANNOT_CREATE');
    const record = Object.freeze({
      accountId, ownerId, accountKind, currency, accountNumber, internalRoutingCode,
      status: 'open_inside_gmm_not_externally_recognized', capability: 'performed_inside_gmm',
      configured: false, recognized: false, activated: false,
      external_recognition: 'not_claimed', architectures: Object.freeze(['01', '06']),
    });
    this.accounts.set(accountId, record);
    this.byRoutingCode.set(internalRoutingCode, accountId);
    this.#event('account_opened', accountId, { ownerId });
    return this.#remember('account', idempotencyKey, fp, record);
  }

  resolveRoutingCode(internalRoutingCode) {
    const accountId = this.byRoutingCode.get(internalRoutingCode);
    const record = accountId ? this.accounts.get(accountId) : null;
    if (!record || record.status !== 'open_inside_gmm_not_externally_recognized') throw new Error('INTERNAL_ROUTING_DESTINATION_NOT_FOUND');
    return record;
  }

  async balance(accountId) {
    const b = await this.ledger.balance(accountId);
    return Object.freeze({ ...b, capability: 'performed_inside_gmm', architectures: Object.freeze(['01', '07', '12']) });
  }

  // ---- 15 + 01 + 07: station funding into a GMM account ------------------
  // Worker revenue funds GMM accounts (15 mappings preserved). Funding credits the ledger only on
  // bound evidence for that station/amount/reference (31: no invented
  // funding). The verified receipt is recorded into station clearing, then
  // double-entry moved clearing -> GMM account.
  async fundFromStation({ stationId, accountId, amountMinor, reference, evidence, idempotencyKey } = {}) {
    const station = listGmmStations().find(s => s.stationId === stationId);
    if (!station) throw new Error('STATION_NOT_IN_CATALOG');
    if (!amount(amountMinor) || !str(reference)) throw new Error('FUNDING_FIELDS_INVALID');
    if (!this.accounts.has(accountId) && !(await this.store.getAccount(accountId))) throw new Error('ACCOUNT_NOT_FOUND');
    const fp = hash(JSON.stringify({ stationId, accountId, amountMinor, reference }));
    const prior = this.#idem('station-funding', idempotencyKey, fp);
    if (prior) return prior;
    const bound = isBoundVerifiedEvidence(evidence, { stationId, amountMinor, reference });
    if (!bound) {
      const held = Object.freeze({
        status: 'awaiting_bound_funding_evidence', stationId, stationName: station.name,
        accountId, amountMinor, reference, credited: false,
        capability: 'performed_inside_gmm', external_recognition: 'evidence_not_bound',
        missing: Object.freeze(['bound_station_funding_evidence']),
        architectures: Object.freeze(['15', '01', '07', '31']),
      });
      this.#event('station_funding_awaiting_evidence', reference, { stationId });
      return held; // not remembered: same key may succeed once evidence binds
    }
    const clearingId = `gmm-station-clearing-${stationId}`;
    if (!(await this.store.getAccount(clearingId))) {
      if (typeof this.store.seedAccount !== 'function') throw new Error('STATION_CLEARING_NOT_CONFIGURED');
      await this.store.seedAccount(clearingId, 0, { ownerId: 'system', accountKind: 'station_clearing' });
    }
    // Record the verified external receipt into clearing (evidence-backed,
    // reference-bound, idempotent), then move it into the GMM account.
    const receiptRef = `station-receipt:${reference}`;
    const clearing = await this.store.getAccount(clearingId);
    const already = this.lifecycle.some(e => e.kind === 'station_funding_credited' && e.ref === reference);
    if (!already && typeof this.store.seedAccount === 'function' && this.store.accounts instanceof Map) {
      const raw = this.store.accounts.get(clearingId);
      raw.balanceMinor += amountMinor; // verified receipt, not invented funds
    } else if (!already && !(this.store.accounts instanceof Map)) {
      throw new Error('STATION_FUNDING_RECEIPT_STORE_NOT_CONFIGURED');
    }
    void clearing; void receiptRef;
    const journal = await this.ledger.postDoubleEntry({
      debitAccountId: clearingId, creditAccountId: accountId, amountMinor,
      reference: `station-funding:${reference}`, kind: 'station_funding',
    });
    const result = Object.freeze({
      status: 'credited', stationId, stationName: station.name, accountId, amountMinor,
      reference, credited: true, journalReference: journal.reference,
      evidenceReference: evidence.evidenceReference ?? evidence.evidence_reference,
      capability: 'performed_inside_gmm', external_recognition: 'bound_evidence',
      architectures: Object.freeze(['15', '01', '07', '31']),
    });
    this.#event('station_funding_credited', reference, { stationId, accountId, amountMinor });
    return this.#remember('station-funding', idempotencyKey, fp, result);
  }

  // ---- 15 passive income arms: intake -> Superwoman check -> inside ------
  // Accrual rule found in code (station-imports.js): catalogue definitions
  // assert no connector/scan/earnings; owner-recorded station amounts are
  // memorandum only until a connected institution confirms funding. So an
  // intake accrues as a memorandum receivable on a check schedule, and
  // becomes GMM ledger money only when Superwoman's check binds evidence.
  registerPassiveIncomeIntake({
    stationId, accountId, amountMinor, reference, sourceDescription = null,
    cadence = 'manual_check', nextCheckAt = null, idempotencyKey,
  } = {}) {
    const station = listGmmStations().find(x => x.stationId === stationId);
    if (!station) throw new Error('STATION_NOT_IN_CATALOG');
    if (!str(accountId) || !amount(amountMinor) || !str(reference)) {
      throw new Error('PASSIVE_INCOME_INTAKE_FIELDS_INVALID');
    }
    if (!['manual_check', 'daily', 'weekly', 'monthly'].includes(cadence)) {
      throw new Error('PASSIVE_INCOME_CADENCE_INVALID');
    }
    const fp = hash(JSON.stringify({ stationId, accountId, amountMinor, reference }));
    const prior = this.#idem('passive-income-intake', idempotencyKey, fp);
    if (prior) return prior;
    const intakeId = randomUUID();
    const intake = {
      intakeId, stationId, armName: station.name, armDescription: station.description,
      accountId, amountMinor, reference, sourceDescription,
      schedule: Object.freeze({ cadence, nextCheckAt }),
      state: 'intake_recorded_awaiting_superwoman_check',
      route: null, destination: null,
      accrual: 'memorandum_receivable_only_until_bound_evidence',
      credited: false, checkedBy: null, evidenceReference: null,
      createdAt: this.clock().toISOString(),
    };
    this.passiveIncome.set(intakeId, intake);
    this.#event('passive_income_intake_recorded', intakeId, { stationId, reference });
    const result = Object.freeze({
      ...intake, capability: 'performed_inside_gmm',
      external_recognition: 'evidence_not_bound',
      architectures: Object.freeze(['15', '01', '07', '31']),
    });
    return this.#remember('passive-income-intake', idempotencyKey, fp, result);
  }

  /** Superwoman brings the funds back, checks them, puts them inside. */
  async superwomanCheckPassiveIncome({ intakeId, checkedBy, evidence = null } = {}) {
    const intake = this.passiveIncome.get(intakeId);
    if (!intake) throw new Error('PASSIVE_INCOME_INTAKE_NOT_FOUND');
    if (!str(checkedBy)) throw new Error('SUPERWOMAN_CHECKER_REQUIRED');
    if (intake.state === 'credited_inside_account') {
      return Object.freeze({ ...intake, capability: 'performed_inside_gmm' });
    }
    intake.checkedBy = checkedBy;
    const bound = isBoundVerifiedEvidence(evidence, {
      stationId: intake.stationId, amountMinor: intake.amountMinor,
      reference: intake.reference,
    });
    if (!bound) {
      intake.state = 'checked_awaiting_bound_evidence';
      this.#event('passive_income_checked_awaiting_evidence', intakeId, { checkedBy });
      return Object.freeze({
        ...intake, credited: false, capability: 'performed_inside_gmm',
        external_recognition: 'evidence_not_bound',
        missing: Object.freeze(['bound_passive_income_evidence']),
        architectures: Object.freeze(['15', '01', '07', '29', '31']),
      });
    }
    const credited = await this.fundFromStation({
      stationId: intake.stationId, accountId: intake.accountId,
      amountMinor: intake.amountMinor, reference: intake.reference,
      evidence, idempotencyKey: `passive-income-credit-${intakeId}`,
    });
    const recon = await this.reconcile({ accountId: intake.accountId });
    intake.state = 'credited_inside_account';
    intake.credited = credited.credited === true;
    intake.evidenceReference = credited.evidenceReference;
    intake.journalReference = credited.journalReference;
    intake.reconciled = recon.exceptions.length === 0;
    this.#event('passive_income_credited_inside_account', intakeId, { checkedBy });
    return Object.freeze({
      ...intake, capability: 'performed_inside_gmm',
      external_recognition: 'bound_evidence',
      flow: 'arm_intake_superwoman_brings_back_checks_puts_inside_account_reconcile_report',
      architectures: Object.freeze(['15', '01', '07', '12', '29', '31']),
    });
  }

  /** GMM decides river vs Superwoman for a worker intake. */
  gmmDecidePassiveIncomeRoute({ intakeId, decision = null } = {}) {
    const intake = this.passiveIncome.get(intakeId);
    if (!intake) throw new Error('PASSIVE_INCOME_INTAKE_NOT_FOUND');
    const decided = decideGmmRevenueRoute({ decision, decidedBy: 'gmm', reference: intake.reference });
    if (decided.route) {
      intake.route = decided.route;
      intake.destination = decided.destination;
      this.#event('gmm_revenue_route_decided', intakeId, { route: decided.route });
    }
    return Object.freeze({ ...intake, decision: decided, capability: 'performed_inside_gmm' });
  }

  /** Per-arm reporting: 14 worker arms + 15 preserved mappings. */
  passiveIncomeReport() {
    const catalog = listGmmStations().map(station => {
      const rows = [...this.passiveIncome.values()].filter(i => i.stationId === station.stationId);
      const sum = pred => rows.filter(pred).reduce((t, i) => t + i.amountMinor, 0);
      return Object.freeze({
        stationId: station.stationId, armName: station.name,
        description: station.description,
        mappingPreserved: true,
        configurationStatus: station.configurationStatus,
        earningsStatus: station.earningsStatus,
        intakes: rows.length,
        intakeMinor: sum(() => true),
        creditedInsideAccountMinor: sum(i => i.state === 'credited_inside_account'),
        awaitingEvidenceMinor: sum(i => i.state !== 'credited_inside_account'),
      });
    });
    const rows = [...this.passiveIncome.values()];
    const total = pred => rows.filter(pred).reduce((t, i) => t + i.amountMinor, 0);
    return Object.freeze({
      architecture: '15_workers_money_in',
      arms_model: '14_worker_arms_worldwide_15_mappings_preserved_1_converted_to_welcome',
      flow: 'worker_intake_superwoman_brings_back_checks_gmm_decides_river_or_superwoman_ledger_sweep_bound_evidence_only',
      workers: workerArmsReport(this.clock()),
      worker_arms: Object.freeze(listGmmWorkerArms()),
      arms: Object.freeze(listGmmWorkerArms()),
      catalog_mappings: Object.freeze(catalog),
      totals: Object.freeze({
        intakes: rows.length,
        intakeMinor: total(() => true),
        creditedInsideAccountMinor: total(i => i.state === 'credited_inside_account'),
        awaitingEvidenceMinor: total(i => i.state !== 'credited_inside_account'),
        riverMinor: total(i => i.credited && i.route === 'river'),
        superwomanMinor: total(i => i.credited && i.route === 'superwoman'),
        awaitingGmmDecisionMinor: total(i => !i.route),
      }),
      invented_income: false,
      architectures: Object.freeze(['15', '01', '07', '12', '29', '31']),
    });
  }

  // ---- 04 + 26 + 31: sponsorship relationship / approval / trust ---------
  registerSponsor({ sponsorId, programId, permissions = [], requestedBy } = {}) {
    if (!str(sponsorId) || !str(programId) || !str(requestedBy)) throw new Error('SPONSOR_FIELDS_REQUIRED');
    if (!Array.isArray(permissions) || !permissions.every(p => str(p))) throw new Error('SPONSOR_PERMISSIONS_INVALID');
    if (this.sponsors.has(sponsorId)) throw new Error('SPONSOR_ALREADY_REGISTERED');
    const record = {
      sponsorId, programId, permissions: Object.freeze([...new Set(permissions)]),
      requestedBy, status: 'pending_approval', approvedBy: null, expiresAt: null,
      trustEvidenceReference: null, external_recognition: 'not_claimed',
    };
    this.sponsors.set(sponsorId, record);
    this.#event('sponsor_registered', sponsorId, { programId });
    return Object.freeze({ ...record, capability: 'performed_inside_gmm', architectures: Object.freeze(['04', '26', '31']) });
  }

  approveSponsor({ sponsorId, approvedBy, expiresAt, trustEvidence = null } = {}) {
    const record = this.sponsors.get(sponsorId);
    if (!record) throw new Error('SPONSOR_NOT_FOUND');
    if (!str(approvedBy)) throw new Error('APPROVER_REQUIRED');
    if (approvedBy === record.requestedBy) throw new Error('SELF_APPROVAL_FORBIDDEN'); // 26
    if (record.status === 'approved_inside_gmm_not_externally_recognized') return Object.freeze({ ...record });
    record.status = 'approved_inside_gmm_not_externally_recognized'; record.approvedBy = approvedBy;
    record.expiresAt = expiresAt ?? null;
    // Internal approval is performed inside GMM. External sponsor recognition
    // is recorded only when bound trust evidence arrives (31).
    if (isBoundVerifiedEvidence(trustEvidence, { sponsorId })) {
      record.trustEvidenceReference = trustEvidence.evidenceReference ?? trustEvidence.evidence_reference;
      record.external_recognition = 'bound_evidence';
    }
    this.#event('sponsor_approved', sponsorId, { approvedBy });
    return Object.freeze({ ...record, capability: 'performed_inside_gmm', architectures: Object.freeze(['04', '26', '31']) });
  }

  verifySponsorTrust({ sponsorId, permission, at = this.clock() } = {}) {
    const record = this.sponsors.get(sponsorId);
    const reasons = [];
    if (!record) reasons.push('sponsor_not_registered');
    else {
      if (record.status !== 'approved_inside_gmm_not_externally_recognized') reasons.push('sponsor_not_approved');
      if (permission && !record.permissions.includes(permission)) reasons.push('permission_not_granted');
      if (record.expiresAt && new Date(record.expiresAt) <= at) reasons.push('sponsor_approval_expired');
    }
    return Object.freeze({
      sponsorId, permission: permission ?? null, trusted_inside_gmm: reasons.length === 0,
      reasons: Object.freeze(reasons),
      external_recognition: record?.external_recognition ?? 'not_claimed',
      architectures: Object.freeze(['04', '31']),
    });
  }

  // ---- 09 + 08 + 05: authorize a send, reserve funds ---------------------
  async authorizeSend({
    ownerId, sourceAccountId, amountMinor, currency = 'USD', consentReference,
    mandateReference = null, sponsorId = null, permission = 'send',
    perSendLimitMinor = null, dailyLimitMinor = null, idempotencyKey,
  } = {}) {
    if (!str(ownerId) || !str(sourceAccountId) || !amount(amountMinor) || currency !== 'USD') {
      throw new Error('SEND_FIELDS_INVALID');
    }
    if (!str(consentReference)) throw new Error('CONSENT_REQUIRED');
    const fp = hash(JSON.stringify({ ownerId, sourceAccountId, amountMinor, consentReference, sponsorId }));
    const prior = this.#idem('send-intent', idempotencyKey, fp);
    if (prior) return prior;
    const account = this.accounts.get(sourceAccountId) ?? await this.store.getAccount(sourceAccountId);
    if (!account) throw new Error('ACCOUNT_NOT_FOUND');
    if (account.ownerId && account.ownerId !== ownerId) throw new Error('OWNERSHIP_MISMATCH'); // 05
    if (sponsorId) {
      const trust = this.verifySponsorTrust({ sponsorId, permission });
      if (!trust.trusted_inside_gmm) throw new Error(`SPONSOR_TRUST_FAILED:${trust.reasons.join(',')}`);
    }
    if (perSendLimitMinor !== null && amountMinor > perSendLimitMinor) throw new Error('PER_SEND_LIMIT_EXCEEDED');
    const day = this.clock().toISOString().slice(0, 10);
    const dayKey = `${ownerId}:${day}`;
    const sentToday = this.dailySent.get(dayKey) ?? 0;
    if (dailyLimitMinor !== null && sentToday + amountMinor > dailyLimitMinor) throw new Error('DAILY_LIMIT_EXCEEDED');
    const bal = await this.ledger.balance(sourceAccountId);
    if (bal.availableMinor < amountMinor) throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
    const intentId = randomUUID();
    await this.ledger.reserve({ accountId: sourceAccountId, amountMinor, transferId: intentId }); // 07/09 hold
    this.dailySent.set(dayKey, sentToday + amountMinor);
    const intent = {
      intentId, ownerId, sourceAccountId, amountMinor, currency,
      consentReference, mandateReference, sponsorId,
      state: 'authorized_reserved', providerReference: null,
      deliveryEvidenceReference: null, receipt: null,
      createdAt: this.clock().toISOString(),
    };
    this.intents.set(intentId, intent);
    this.#event('send_authorized_reserved', intentId, { amountMinor });
    const result = Object.freeze({
      ...intent, capability: 'performed_inside_gmm',
      orchestration_owner: 'gmm_superwoman_capability_engine',
      decision_authority: 'gmm_capability_engine',
      external_recognition: 'not_yet_dispatched',
      architectures: Object.freeze(['09', '08', '05', '07', '02']),
    });
    return this.#remember('send-intent', idempotencyKey, fp, result);
  }

  // ---- 10 + 29 + 02: execute an authorized send --------------------------
  // Internal destination (GMM routing code): delivery is performed inside
  // the machine and settles in-ledger. External destination: dispatched
  // through the approved pathway when wired (existing outgoing capability
  // preserved); with no pathway wired the intent stays prepared with funds
  // reserved — capability performed, delivery never faked.
  async executeSend({ intentId, destination } = {}) {
    const intent = this.intents.get(intentId);
    if (!intent) throw new Error('INTENT_NOT_FOUND');
    if (intent.state !== 'authorized_reserved') throw new Error(`INTENT_STATE:${intent.state}`);
    if (!destination || !str(destination.kind)) throw new Error('DESTINATION_REQUIRED');
    intent.destination = Object.freeze({ ...destination });
    if (destination.kind === 'gmm_internal') {
      const target = this.resolveRoutingCode(destination.internalRoutingCode); // 29 validate recipient
      if (target.accountId === intent.sourceAccountId) throw new Error('DESTINATION_IS_SOURCE');
      const journal = await this.ledger.settleReservation({
        transferId: intentId, settlementAccountId: null,
        recipientAccountId: target.accountId,
        journalReference: `gmm-internal-delivery:${intentId}`,
      });
      intent.state = 'delivered_internal';
      intent.deliveryEvidenceReference = journal.reference;
      const recon = await this.reconcile({ accountId: intent.sourceAccountId });
      intent.receipt = Object.freeze({ // 29 receipt last, after reconciliation
        receiptReference: `receipt:${intentId}`, stamped: 'last_after_reconciliation',
        journalReference: journal.reference, reconciled: recon.exceptions.length === 0,
      });
      this.#event('send_delivered_internal', intentId, { target: target.accountId });
      return Object.freeze({
        ...intent, dispatched: true, delivered: true,
        // Unambiguous scope: this is in-ledger GMM delivery only. It is
        // NOT external/network delivery and must never be read as such.
        internal_delivered: true, delivered_external: false,
        settlement_confirmed_external: false,
        capability: 'performed_inside_gmm', external_recognition: 'internal_delivery',
        architectures: Object.freeze(['10', '29', '02', '07', '12']),
      });
    }
    // External destination. Routing decision is made HERE, inside GMM
    // (02), before any source is touched. The source receives only the
    // bound decision envelope below and returns evidence.
    if (destination.source && !['gmm', 'superwoman', 'welcome'].includes(
      String(destination.source).toLowerCase())) {
      // No third parties in her bank. Plain not_sent, never a throw
      // that strands the reservation: nothing was dispatched, so the
      // reservation is released and no debit stands.
      await this.ledger.release({ transferId: intentId });
      const dayKey = `${intent.ownerId}:${intent.createdAt.slice(0, 10)}`;
      const sentToday = this.dailySent.get(dayKey) ?? 0;
      this.dailySent.set(dayKey, Math.max(0, sentToday - intent.amountMinor));
      intent.state = 'not_sent';
      intent.reason = 'THIRD_PARTY_PATHWAY_FORBIDDEN_NO_THIRD_PARTIES';
      this.#event('send_not_sent_third_party_pathway_forbidden', intentId,
        { kind: destination.kind });
      return Object.freeze({
        ...intent, status: 'not_sent', dispatched: false, delivered: false,
        internal_delivered: false, delivered_external: false,
        settlement_confirmed: false, settlement_confirmed_external: false,
        reservation: 'released', debit: 'none',
        capability: 'performed_inside_gmm',
        external_recognition: 'not_sent_third_party_pathway_forbidden',
        missing: Object.freeze(['gmm_superwoman_welcome_pathway_only']),
        architectures: Object.freeze(['10', '29', '02', '30', '31']),
      });
    }
    intent.routingDecision = Object.freeze({
      decidedBy: 'gmm_superwoman', orchestration: 'inside_gmm',
      destinationKind: destination.kind,
      pathway: 'gmm_superwoman_welcome_to_destination',
      rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
      welcome_in_path: true,
      destination_only: true,
      balanceTruth: 'gmm_ledger',
      sourceRole: 'destination_only_never_decides_or_settles_alone',
      architectures: Object.freeze(['02', '10', '29']),
    });
    if (!this.deliveryPathway || typeof this.deliveryPathway.submit !== 'function') {
      intent.state = 'prepared_awaiting_external_recognition';
      this.#event('send_prepared_external', intentId, { kind: destination.kind });
      return Object.freeze({
        ...intent, status: 'not_sent',
        reason: 'approved_external_delivery_pathway_not_wired',
        dispatched: false, delivered: false,
        internal_delivered: false, delivered_external: false,
        settlement_confirmed: false, settlement_confirmed_external: false,
        // Prepared, not sent: reservation held for resume-or-cancel
        // by the owner (cancelSend releases it); no debit stands.
        reservation: 'held_prepared_resume_or_cancel_by_owner',
        debit: 'none',
        capability: 'performed_inside_gmm',
        external_recognition: 'awaiting_approved_delivery_pathway',
        missing: Object.freeze(['approved_external_delivery_pathway_recognition']),
        architectures: Object.freeze(['10', '29', '02', '30', '31']),
      });
    }
    const decision = Object.freeze({
      decidedBy: 'gmm_superwoman', orchestration: 'inside_gmm',
      intentId, amountMinor: intent.amountMinor,
      authorizationState: 'authorized_reserved',
      routingDecision: intent.routingDecision,
    });
    const result = await this.deliveryPathway.submit(Object.freeze({
      intentId, amountMinor: intent.amountMinor, currency: intent.currency, destination, decision,
    }));
    const providerReference = str(result?.providerReference) ? result.providerReference
      : (str(result?.provider_reference) ? result.provider_reference : null);
    intent.providerReference = providerReference;
    intent.state = providerReference ? 'submitted_external' : 'unknown_outcome';
    this.#event('send_submitted_external', intentId, { providerReference });
    return Object.freeze({
      ...intent, dispatched: providerReference !== null, delivered: false,
      internal_delivered: false, delivered_external: false,
      settlement_confirmed_external: false,
      orchestration_owner: 'gmm_superwoman_capability_engine',
      settlement_confirmed: false, // proof comes after dispatch (29/31)
      capability: 'performed_inside_gmm',
      external_recognition: providerReference ? 'provider_reference_bound' : 'unknown_outcome',
      architectures: Object.freeze(['10', '29', '02', '11']),
    });
  }

  // ---- 29 + 11 + 12: delivery evidence, settle, reconcile, receipt last --
  async applyDeliveryEvidence({ intentId, evidence } = {}) {
    const intent = this.intents.get(intentId);
    if (!intent) throw new Error('INTENT_NOT_FOUND');
    if (intent.state === 'settled_external') return Object.freeze({ ...intent });
    if (intent.state !== 'submitted_external' || !intent.providerReference) {
      // Architecture 02: source evidence alone never settles a GMM intent
      // GMM did not authorize, reserve, route and dispatch itself.
      throw new Error(`INTENT_NOT_SUBMITTED_EXTERNAL:${intent.state}`);
    }
    const bound = isBoundVerifiedEvidence(evidence, {
      transferId: intentId, providerReference: intent.providerReference,
      amountMinor: intent.amountMinor,
    }) && ['settled', 'delivered', 'completed'].includes(String(evidence.status ?? '').toLowerCase());
    if (!bound) {
      this.#event('delivery_evidence_rejected_unbound', intentId, {});
      return Object.freeze({
        ...intent, delivered: false, internal_delivered: false,
        delivered_external: false,
        settlement_confirmed: false, settlement_confirmed_external: false,
        external_recognition: 'evidence_not_bound',
        missing: Object.freeze(['bound_delivery_settlement_evidence']),
      });
    }
    const clearingId = 'gmm-external-settlement-clearing';
    if (!(await this.store.getAccount(clearingId))) {
      if (typeof this.store.seedAccount !== 'function') throw new Error('SETTLEMENT_CLEARING_NOT_CONFIGURED');
      await this.store.seedAccount(clearingId, 0, { ownerId: 'system', accountKind: 'settlement_clearing' });
    }
    const journal = await this.ledger.settleReservation({
      transferId: intentId, settlementAccountId: clearingId,
      journalReference: `gmm-external-settlement:${intentId}`,
    });
    intent.state = 'settled_external';
    intent.deliveryEvidenceReference = evidence.evidenceReference ?? evidence.evidence_reference;
    const recon = await this.reconcile({ accountId: intent.sourceAccountId });
    intent.receipt = Object.freeze({
      receiptReference: `receipt:${intentId}`, stamped: 'last_after_reconciliation',
      journalReference: journal.reference, reconciled: recon.exceptions.length === 0,
    });
    this.#event('send_settled_external', intentId, {});
    return Object.freeze({
      ...intent, delivered: true, internal_delivered: false,
      delivered_external: true,
      settlement_confirmed: true, settlement_confirmed_external: true,
      capability: 'performed_inside_gmm', external_recognition: 'bound_evidence',
      architectures: Object.freeze(['29', '11', '12', '07', '31']),
    });
  }

  async cancelSend({ intentId } = {}) {
    const intent = this.intents.get(intentId);
    if (!intent) throw new Error('INTENT_NOT_FOUND');
    if (!['authorized_reserved', 'prepared_awaiting_external_recognition'].includes(intent.state)) {
      throw new Error(`INTENT_NOT_CANCELLABLE:${intent.state}`);
    }
    await this.ledger.release({ transferId: intentId });
    intent.state = 'cancelled_released';
    this.#event('send_cancelled_released', intentId, {});
    return Object.freeze({ ...intent, capability: 'performed_inside_gmm' });
  }

  // ---- 11 + 14 + 21: webhook/lifecycle intake, duplicate quarantine ------
  async ingestWebhookEvent({ eventId, kind, intentId = null, evidence = null } = {}) {
    if (!str(eventId) || !str(kind)) throw new Error('WEBHOOK_EVENT_FIELDS_REQUIRED');
    if (this.lifecycle.some(e => e.webhookEventId === eventId)) {
      this.quarantine.push(Object.freeze({ eventId, reason: 'duplicate_event', at: this.clock().toISOString() }));
      return Object.freeze({ accepted: false, reason: 'duplicate_quarantined', architectures: Object.freeze(['11', '21']) });
    }
    this.#event(`webhook:${kind}`, intentId ?? eventId, { webhookEventId: eventId });
    if (kind === 'delivery_settled' && intentId && evidence) {
      const applied = await this.applyDeliveryEvidence({ intentId, evidence });
      return Object.freeze({ accepted: true, applied, architectures: Object.freeze(['11', '14', '21']) });
    }
    return Object.freeze({ accepted: true, architectures: Object.freeze(['11', '14', '21']) });
  }

  // ---- 12: reconciliation -------------------------------------------------
  async reconcile({ accountId, expected = [] } = {}) {
    const bal = await this.ledger.balance(accountId);
    const exceptions = [];
    for (const item of expected) {
      if (item.accountId === accountId && item.postedMinor !== bal.postedMinor) {
        exceptions.push(Object.freeze({
          accountId, kind: 'balance_mismatch',
          expectedMinor: item.postedMinor, actualMinor: bal.postedMinor,
        }));
      }
    }
    if (bal.availableMinor < 0) exceptions.push(Object.freeze({ accountId, kind: 'negative_available' }));
    return Object.freeze({
      accountId, postedMinor: bal.postedMinor, reservedMinor: bal.reservedMinor,
      availableMinor: bal.availableMinor, exceptions: Object.freeze(exceptions),
      capability: 'performed_inside_gmm', architectures: Object.freeze(['12', '07']),
    });
  }

  // ---- 18 + 23: recovery of interrupted intents ---------------------------
  recover() {
    const stalled = [...this.intents.values()]
      .filter(i => ['authorized_reserved', 'prepared_awaiting_external_recognition', 'unknown_outcome'].includes(i.state))
      .map(i => Object.freeze({ intentId: i.intentId, state: i.state, action: i.state === 'unknown_outcome' ? 'query_outcome_never_blindly_repeat' : 'resume_or_cancel_by_owner' }));
    return Object.freeze({ stalled: Object.freeze(stalled), architectures: Object.freeze(['18', '23']) });
  }

  // ---- Card capability (second): internal lifecycle + decisioning --------
  async createCard({ ownerId, accountId, nameOnCard, controls = {}, idempotencyKey } = {}) {
    if (!str(ownerId) || !str(accountId) || !str(nameOnCard) || nameOnCard.length > 26) throw new Error('CARD_FIELDS_INVALID');
    const account = this.accounts.get(accountId) ?? await this.store.getAccount(accountId);
    if (!account || (account.ownerId && account.ownerId !== ownerId)) throw new Error('CARD_ACCOUNT_INVALID');
    const fp = hash(JSON.stringify({ ownerId, accountId, nameOnCard, controls }));
    const prior = this.#idem('card', idempotencyKey, fp);
    if (prior) return prior;
    const cardId = randomUUID();
    const card = {
      cardId, ownerId, accountId, nameOnCard,
      // Internal token only. No PAN is generated or stored; last4 stays null
      // until bound card-network confirmation supplies it (31).
      cardToken: `gmm-card-token-${hash(cardId).slice(0, 24)}`, last4: null,
      status: 'recorded_not_network_active', frozen: false,
      configured: false, recognized: false, activated: false,
      perAuthorizationLimitMinor: controls.perAuthorizationLimitMinor ?? null,
      dailyLimitMinor: controls.dailyLimitMinor ?? null,
      blockedMerchantCategoryCodes: Object.freeze(controls.blockedMerchantCategoryCodes ?? []),
      network_confirmed: false, external_recognition: 'not_claimed',
      createdAt: this.clock().toISOString(),
    };
    this.cards.set(cardId, card);
    this.#event('card_created_internal', cardId, { accountId });
    const result = Object.freeze({
      ...card, capability: 'performed_inside_gmm',
      architectures: Object.freeze(['01', '06', '09', '20', '31']),
    });
    return this.#remember('card', idempotencyKey, fp, result);
  }

  setCardFrozen({ ownerId, cardId, frozen }) {
    const card = this.cards.get(cardId);
    if (!card || card.ownerId !== ownerId) throw new Error('CARD_NOT_FOUND');
    if (card.status === 'closed') throw new Error('CARD_CLOSED');
    card.frozen = frozen === true;
    this.#event(frozen ? 'card_frozen' : 'card_unfrozen', cardId, {});
    return Object.freeze({ ...card, capability: 'performed_inside_gmm' });
  }

  applyCardNetworkConfirmation({ cardId, evidence } = {}) {
    const card = this.cards.get(cardId);
    if (!card) throw new Error('CARD_NOT_FOUND');
    const bound = isBoundVerifiedEvidence(evidence, { cardId })
      && /^[0-9]{4}$/.test(evidence.last4 ?? '');
    if (!bound) {
      return Object.freeze({
        ...card, network_confirmed: false,
        missing: Object.freeze(['bound_card_network_confirmation_with_last4']),
      });
    }
    card.network_confirmed = true; card.last4 = evidence.last4;
    card.status = 'network_confirmed_bound_evidence';
    card.recognized = true; card.activated = true;
    card.external_recognition = 'bound_evidence';
    card.networkEvidenceReference = evidence.evidenceReference ?? evidence.evidence_reference;
    this.#event('card_network_confirmed', cardId, {});
    return Object.freeze({ ...card, capability: 'performed_inside_gmm' });
  }

  /** Authorization decisioning against GMM funds/limits/freeze (09/20).
   *  Internal decision + ledger hold are performed inside GMM. Merchant /
   *  network acceptance is external recognition, reported separately. */
  async authorizeCard({ cardId, amountMinor, merchantCategoryCode = null, networkAuthorizationReference = null } = {}) {
    const card = this.cards.get(cardId);
    if (!card) throw new Error('CARD_NOT_FOUND');
    if (!amount(amountMinor)) throw new Error('CARD_AMOUNT_INVALID');
    const decline = reason => Object.freeze({
      decision: 'declined', declineReason: reason, cardId, amountMinor,
      capability: 'performed_inside_gmm',
      external_recognition: card.network_confirmed ? 'bound_evidence' : 'not_claimed',
      architectures: Object.freeze(['09', '20', '07']),
    });
    if (card.status === 'closed') return decline('CARD_CLOSED');
    if (!card.network_confirmed) return decline('CARD_NOT_NETWORK_CONFIRMED');
    if (card.frozen) return decline('CARD_FROZEN');
    if (merchantCategoryCode && card.blockedMerchantCategoryCodes.includes(merchantCategoryCode)) {
      return decline('MERCHANT_CATEGORY_BLOCKED');
    }
    if (card.perAuthorizationLimitMinor !== null && amountMinor > card.perAuthorizationLimitMinor) {
      return decline('PER_AUTHORIZATION_LIMIT_EXCEEDED');
    }
    const authorizationId = randomUUID();
    try {
      await this.ledger.reserve({
        accountId: card.accountId, amountMinor,
        transferId: `gmm-card-authorization:${authorizationId}`,
      });
    } catch (e) {
      if (e.message === 'INSUFFICIENT_AVAILABLE_FUNDS') return decline('INSUFFICIENT_AVAILABLE_FUNDS');
      throw e;
    }
    this.#event('card_authorization_held', authorizationId, { cardId, amountMinor });
    return Object.freeze({
      decision: 'approved_inside_gmm', declineReason: null, authorizationId,
      cardId, amountMinor, state: 'held', networkAuthorizationReference,
      capability: 'performed_inside_gmm',
      external_recognition: card.network_confirmed ? 'bound_evidence' : 'network_acceptance_not_claimed',
      architectures: Object.freeze(['09', '20', '07', '31']),
    });
  }

  async releaseCardHold({ authorizationId } = {}) {
    const released = await this.ledger.release({ transferId: `gmm-card-authorization:${authorizationId}` });
    return Object.freeze({ authorizationId, released, capability: 'performed_inside_gmm' });
  }

  // ---- 27 + 30 + 31 + 19: fit, wire, activate after verification+approval
  fitCheck() {
    const placed = Object.keys(CAPABILITY_MAP);
    const missing = Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0'))
      .filter(id => !placed.includes(id));
    const wired = [...this.components.values()];
    return Object.freeze({
      architectures_total: 31, capabilities_mapped: placed.length,
      missing_architectures: Object.freeze(missing),
      components_wired: Object.freeze(wired.map(c => c.name)),
      components_activated: Object.freeze(wired.filter(c => c.activated).map(c => c.name)),
      delivery_pathway_wired: Boolean(this.deliveryPathway),
      outgoing_capability_preserved: 'represented_not_activated_without_bound_evidence',
      architectures: Object.freeze(['27', '19', '30', '31']),
    });
  }

  wireComponent({ name, slot, architectures = [] } = {}) {
    if (!str(name) || !str(slot)) throw new Error('COMPONENT_NAME_AND_SLOT_REQUIRED');
    if (this.components.has(name)) throw new Error('COMPONENT_ALREADY_WIRED');
    const component = {
      name, slot, architectures: Object.freeze(architectures),
      wired: true, verified: false, approvedBy: null, activated: false,
    };
    this.components.set(name, component);
    this.#event('component_wired', name, { slot });
    return Object.freeze({ ...component, capability: 'performed_inside_gmm' });
  }

  activateComponent({ name, verificationEvidence = null, approvedBy, requestedBy } = {}) {
    const component = this.components.get(name);
    if (!component) throw new Error('COMPONENT_NOT_WIRED');
    if (!str(approvedBy) || !str(requestedBy)) throw new Error('APPROVAL_FIELDS_REQUIRED');
    if (approvedBy === requestedBy) throw new Error('SELF_APPROVAL_FORBIDDEN'); // 26/31
    const verified = isBoundVerifiedEvidence(verificationEvidence, { component: name });
    if (!verified) {
      return Object.freeze({
        ...component, activated: false,
        missing: Object.freeze(['bound_verification_evidence']),
        rule: 'activate_after_verification_and_approval',
        architectures: Object.freeze(['30', '31', '26']),
      });
    }
    component.verified = true; component.approvedBy = approvedBy; component.activated = true;
    component.evidenceReference = verificationEvidence.evidenceReference
      ?? verificationEvidence.evidence_reference;
    this.#event('component_activated', name, { approvedBy });
    return Object.freeze({ ...component, capability: 'performed_inside_gmm' });
  }

  // ---- Simple model: 90 collect / 90 rest, ledger holds, Superwoman sends
  stationCycle({ stationId, at = this.clock(), epoch = null } = {}) {
    return stationCycleState({ stationId, at, epoch });
  }
  allStationCycles({ at = this.clock(), epoch = null } = {}) {
    return allStationCycles({ at, epoch });
  }
  configureArchitectures(ids = []) {
    for (const id of ids) this.configuredArchitectures.add(String(id).padStart(2, '0'));
    return this.configurationAudit();
  }
  configurationAudit() {
    return configureUsedOnly({ configuredArchitectures: [...this.configuredArchitectures] });
  }

  /**
   * Station collects during its 90-minute collecting phase and gives the
   * money to the ledger/account, which holds and records it until
   * Superwoman sends or chooses. Spendable credit binds to evidence
   * (no invented income); the hold record exists either way.
   */
  async collectFromStation({
    stationId, accountId, amountMinor, reference, evidence = null,
    at = this.clock(), epoch = null, idempotencyKey,
  } = {}) {
    const cycle = stationCycleState({ stationId, at, epoch });
    if (!amount(amountMinor) || !str(reference) || !str(accountId)) {
      throw new Error('COLLECTION_FIELDS_INVALID');
    }
    const fp = hash(JSON.stringify({ stationId, accountId, amountMinor, reference }));
    const prior = this.#idem('station-collection', idempotencyKey, fp);
    if (prior) return prior;
    const collectionId = randomUUID();
    const intake = this.registerPassiveIncomeIntake({
      stationId, accountId, amountMinor, reference,
      idempotencyKey: `collection-intake-${collectionId}`,
    });
    let check = null;
    if (evidence) {
      check = await this.superwomanCheckPassiveIncome({
        intakeId: intake.intakeId, checkedBy: 'superwoman', evidence,
      });
    }
    const credited = check?.credited === true;
    const hold = Object.freeze({
      collectionId, stationId, stationName: cycle.stationName, accountId,
      amountMinor, reference, cycle,
      collectedDuringPhase: cycle.phase,
      givenTo: 'ledger_account',
      holdState: credited
        ? 'held_in_ledger_account_until_superwoman_sends_or_chooses'
        : 'recorded_in_ledger_account_awaiting_bound_evidence_until_superwoman_sends_or_chooses',
      credited, spendable: credited,
      controls: 'superwoman_controls_everything',
      funders: 'worker_arms_bring_revenue_back_to_gmm',
      paymentProcessor: 'none_no_processor_gmm_decides_architecture_02',
      capability: 'performed_inside_gmm',
      architectures: Object.freeze(['15', '07', '06', '02', '31']),
    });
    this.collections.set(collectionId, hold);
    this.#event('station_collected_given_to_ledger_hold', collectionId, { stationId, reference, phase: cycle.phase });
    return this.#remember('station-collection', idempotencyKey, fp, hold);
  }

  /**
   * The one simple thing: transfer. Superwoman decides, GMM decides
   * inside (02, no processor), Welcome is in the pathway out, and
   * the out door is represented until bound recognition evidence.
   * No unused architecture and
   * no identity-crisis gate blocks this path; only real fields, funds,
   * consent, and (external) a wired pathway + evidence after dispatch.
   */
  async superwomanTransfer({
    ownerId, sourceAccountId, amountMinor, destination, consentReference,
    idempotencyKey,
  } = {}) {
    const audit = this.configurationAudit();
    const intent = await this.authorizeSend({
      ownerId, sourceAccountId, amountMinor, consentReference, idempotencyKey,
    });
    const result = await this.executeSend({ intentId: intent.intentId, destination });
    return Object.freeze({
      ...result,
      decision: 'superwoman_sends_when_she_wants',
      paymentProcessor: 'none_no_processor_gmm_decides_architecture_02',
      rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
      outDoor: destination?.kind === 'gmm_internal'
        ? 'internal_ledger_door'
        : 'represented_not_recognized_or_activated_without_bound_evidence',
      unusedArchitecturesBlockTransfer: false,
      unused_architectures: audit.unused_architectures,
      configurationRule: audit.rule,
    });
  }

  inspect() {
    return Object.freeze({
      engine: 'GMM_CAPABILITY_ENGINE',
      reading: 'architectures_are_capabilities_performed_inside_the_machine',
      capability_map: CAPABILITY_MAP,
      fit: this.fitCheck(),
      accounts: this.accounts.size, sponsors: this.sponsors.size,
      passiveIncome: this.passiveIncomeReport(),
      intents: this.intents.size, cards: this.cards.size,
      lifecycle_events: this.lifecycle.length, quarantined_events: this.quarantine.length,
      external_recognition: 'only_on_bound_evidence_never_manufactured',
      no_payment_processor: Object.freeze({
        architecture: '02', performed_inside_gmm: true,
        orchestration_owner: 'gmm_superwoman_capability_engine',
        decision_authority: 'gmm_capability_engine', balance_truth: 'gmm_ledger',
        destination_role: 'destination_only_never_decides_or_settles_alone',
        source_can_authorize: false, source_can_settle_alone: false,
        third_party_fallback_dependence: false,
      }),
      no_static_keys: Object.freeze({
        architecture: '03', performed_inside_gmm: true,
        identity: 'dynamic_workload_identity', sessions: 'short_lived_only',
        credential_retrieval: 'workload_identity_authenticated_expiry_capped_rotated',
        static_credential_config: 'rejected', values_exposed: false,
      }),
      outgoing_capability_preserved: 'represented_not_activated_without_bound_evidence',
      rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
      registries: Object.freeze({
        architectures_total: 31,
        bank_capabilities_total: 120,
        welcome_modules_total: 92,
        counts_summed: false,
      }),
      simpleModel: simpleModelReport({
        at: this.clock(),
        configuredArchitectures: [...this.configuredArchitectures],
      }),
      collections: this.collections.size,
    });
  }
}

export function capabilityMapReport() {
  return Object.freeze({
    reading: 'architectures_are_capabilities_performed_inside_the_machine',
    total: Object.keys(CAPABILITY_MAP).length,
    map: CAPABILITY_MAP,
  });
}
