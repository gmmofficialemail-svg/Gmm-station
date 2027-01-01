/**
 * Architecture slots: Lilith's 31 architectures placed into every missing
 * place (2026-12-23, "Power on"). One architecture may fill several places;
 * two or more may fill one place. Every slot is a real code path that fails
 * closed truthfully when bound external evidence / configuration is absent,
 * and passes only on bound external evidence verified by the evidence gates
 * (evidence-gates.js) or an equivalent verified-evidence object carrying an
 * evidence reference bound to the exact record. Nothing here invents a
 * funded institution, sponsor, issuer/BIN, rail credential, recipient, or
 * funds. Test doubles must be labeled test-only by their callers and are
 * never presented as a real integration (GMM_BUILDER_IMPLEMENTATION_
 * TRANSPARENCY: no_silent_implementations, no_mock_as_real_integration,
 * no_placeholder_as_production, no_claimed_completion_without_evidence).
 */
import { ALL_GMM_ARCHITECTURES } from './architecture-manifest.js';
import { listGmmStations, listGmmWorkerArms, workerArmsReport } from './station-imports.js';

export const BUILDER_TRANSPARENCY_LAYER = Object.freeze({
  key: 'GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY',
  rules: Object.freeze([
    'no_silent_implementations', 'no_mock_as_real_integration',
    'no_placeholder_as_production', 'no_claimed_completion_without_evidence',
  ]),
});

/** Missing place -> architectures placed there (exact IDs from the manifest). */
export const ARCHITECTURE_SLOT_MAP = Object.freeze({
  funding_source_verification: Object.freeze(['04', '07', '12', '31']),
  externally_verified_balance_separation: Object.freeze(['06', '07', '12', '25']),
  host_adapter_rail_slot: Object.freeze(['01', '03', '04', '09', '10', '13', '20', '29', '30']),
  recipient_enrollment: Object.freeze(['05', '09', '29']),
  destination_adapter_registry: Object.freeze(['10', '13', '29', '30']),
  settlement_feed_ingestion: Object.freeze(['11', '14', '21', '23']),
  sponsor_authorization_evidence: Object.freeze(['04', '26', '31']),
  // Card capability uses the complete existing card architecture set from
  // card-readiness.js: identity, ledger, authorization, reconciliation,
  // issuer/API security, integrity, delivery assurance, activation, governance.
  card_issuer_adapter_slot: Object.freeze(['03', '07', '09', '12', '13', '20', '25', '29', '30', '31']),
  fifteen_station_connection_state: Object.freeze(['15', '25']),
  workers_money_in: Object.freeze(['15', '07', '12', '25', '29', '31']),
  render_env_presence: Object.freeze(['03', '20', '24']),
  outbound_execution: Object.freeze(['02', '08', '09', '10', '11', '13', '14', '23', '29', '30', '31']),
  owner_auth_and_session: Object.freeze(['16', '20']),
  android_client_truthfulness: Object.freeze(['17', '29']),
  internal_routing: Object.freeze(['18', '13']),
  internal_rail_settlement_account: Object.freeze(['19', '12']),
  status_registry: Object.freeze(['20', '21']),
  link_statement_feed: Object.freeze(['21', '12']),
  webhook_secret_and_callback: Object.freeze(['22', '11', '14']),
  endpoint_status_callback: Object.freeze(['23', '11']),
  self_healing_recovery: Object.freeze(['18', '23']),
  dependency_intelligence: Object.freeze(['19', '27']),
  data_synchronization: Object.freeze(['21', '12']),
  autonomous_testing_verification: Object.freeze(['22', '26']),
  transaction_continuity: Object.freeze(['23', '08']),
  version_and_rollback: Object.freeze(['24', '25']),
  integrity_guard: Object.freeze(['25', '26']),
  immunity_integrity_enforcer: Object.freeze(['26', '31']),
  completion_and_fit: Object.freeze(['27', '19']),
  performance_engine: Object.freeze(['28']),
  delivery_assurance: Object.freeze(['29', '11']),
  integrate_connect_wire_activate: Object.freeze(['30', '27']),
  gmm_implementation_governance: Object.freeze(['31']),
});

/** Every counted architecture 01-31 is placed in at least one slot. */
export function assertAllArchitecturesPlaced() {
  const placed = new Set(Object.values(ARCHITECTURE_SLOT_MAP).flat());
  const missing = ALL_GMM_ARCHITECTURES.map(a => a.id).filter(id => !placed.has(id));
  if (missing.length) throw new Error(`ARCHITECTURES_NOT_PLACED:${missing.join(',')}`);
  return Object.freeze({ placed: Object.freeze([...placed].sort()), total: ALL_GMM_ARCHITECTURES.length });
}

const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 512;
const nonNegInt = v => Number.isSafeInteger(v) && v >= 0;

/**
 * A verified-evidence object is only what the bound-evidence gates return:
 * verified:true plus an evidence reference. Self-attested JSON, owner notes,
 * configuration presence, and internal references never satisfy this.
 */
export function isBoundVerifiedEvidence(evidence, binding = {}) {
  if (!evidence || evidence.verified !== true) return false;
  if (!str(evidence.evidenceReference) && !str(evidence.evidence_reference)) return false;
  for (const [key, expected] of Object.entries(binding)) {
    if (expected === undefined || expected === null) continue;
    const actual = evidence[key] ?? evidence[key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)];
    if (actual !== expected) return false;
  }
  return true;
}

/** 04+07+12+31: funding is verified only by bound external funding evidence. */
export function evaluateFundingSource({ configured = false, evidence = null, accountId = null } = {}) {
  const verified = isBoundVerifiedEvidence(evidence, accountId ? { accountId } : {});
  return Object.freeze({
    slot: 'funding_source_verification',
    architectures: ARCHITECTURE_SLOT_MAP.funding_source_verification,
    configured: false,
    configured_asserted_by_caller: configured === true,
    evidence_state: verified ? 'bound_evidence_verified' : 'not_externally_verified',
    funding_verified: verified,
    externally_verified: verified,
    missing: Object.freeze(verified ? [] : ['bound_external_funding_evidence']),
  });
}

/** 06+07+12+25: internal journal money is never presented as external money. */
export function separateBalances({ internalMinor = 0, externallyVerifiedMinor = 0 } = {}) {
  if (!nonNegInt(internalMinor) || !nonNegInt(externallyVerifiedMinor)) {
    throw new Error('BALANCE_MINOR_MUST_BE_NON_NEGATIVE_INTEGER');
  }
  return Object.freeze({
    slot: 'externally_verified_balance_separation',
    architectures: ARCHITECTURE_SLOT_MAP.externally_verified_balance_separation,
    internal_journal_minor: internalMinor,
    externally_verified_minor: externallyVerifiedMinor,
    available_for_external_payout_minor: externallyVerifiedMinor,
    evidence_state: 'internal_journal_separated_from_externally_verified',
  });
}

/** 04+26+31: sponsor approval exists only as bound sponsor evidence. */
export function evaluateSponsorAuthorization({ recordConfigured = false, evidence = null, sponsorId = null } = {}) {
  const verified = isBoundVerifiedEvidence(evidence, sponsorId ? { sponsorId } : {});
  return Object.freeze({
    slot: 'sponsor_authorization_evidence',
    architectures: ARCHITECTURE_SLOT_MAP.sponsor_authorization_evidence,
    sponsor_record_configured: false,
    sponsor_record_asserted_by_caller: recordConfigured === true,
    evidence_state: verified ? 'bound_evidence_verified' : 'not_externally_verified',
    sponsor_approval_active: verified,
    externally_verified: verified,
    missing: Object.freeze(verified ? [] : ['bound_sponsor_authorization_evidence']),
  });
}

/**
 * 05+09+29: recipient enrollment state machine.
 * draft -> submitted -> provider_verified (bound evidence only) | rejected.
 * Configuration, a token, or an internal record never verifies a recipient.
 */
export class RecipientEnrollment {
  constructor({ recipientId, destinationKind } = {}) {
    if (!str(recipientId) || !str(destinationKind)) throw new Error('RECIPIENT_ID_AND_KIND_REQUIRED');
    this.recipientId = recipientId;
    this.destinationKind = destinationKind;
    this.state = 'draft';
    this.evidenceReference = null;
  }
  submit() {
    if (this.state !== 'draft') throw new Error(`RECIPIENT_ENROLLMENT_STATE:${this.state}`);
    this.state = 'submitted';
    return this.snapshot();
  }
  applyProviderEvidence(evidence) {
    if (this.state !== 'submitted') throw new Error(`RECIPIENT_ENROLLMENT_STATE:${this.state}`);
    const bound = isBoundVerifiedEvidence(evidence, { recipientId: this.recipientId });
    this.state = bound ? 'provider_verified' : 'submitted';
    this.evidenceReference = bound
      ? (evidence.evidenceReference ?? evidence.evidence_reference) : null;
    return this.snapshot();
  }
  snapshot() {
    return Object.freeze({
      slot: 'recipient_enrollment',
      architectures: ARCHITECTURE_SLOT_MAP.recipient_enrollment,
      recipient_id: this.recipientId,
      destination_kind: this.destinationKind,
      state: this.state,
      verified: this.state === 'provider_verified',
      externally_verified: this.state === 'provider_verified',
      evidence_reference: this.evidenceReference,
      missing: Object.freeze(this.state === 'provider_verified'
        ? [] : ['bound_recipient_provider_verification_evidence']),
    });
  }
}

/**
 * 10+13+29+30: destination adapters activate only on outside recognition
 * evidence. A registered label (Venmo/Cash App/...) is not an adapter.
 */
export class DestinationAdapterRegistry {
  constructor() { this.adapters = new Map(); }
  register(kind, adapter, recognitionEvidence = null) {
    if (!str(kind) || !adapter || typeof adapter.submit !== 'function') {
      throw new Error('DESTINATION_ADAPTER_KIND_AND_SUBMIT_REQUIRED');
    }
    const recognized = isBoundVerifiedEvidence(recognitionEvidence, { destinationKind: kind });
    this.adapters.set(kind, Object.freeze({ adapter, recognized }));
    return this.snapshot(kind);
  }
  snapshot(kind) {
    const entry = this.adapters.get(kind);
    return Object.freeze({
      slot: 'destination_adapter_registry',
      architectures: ARCHITECTURE_SLOT_MAP.destination_adapter_registry,
      destination_kind: kind,
      registered: Boolean(entry),
      activated: entry?.recognized === true,
      externally_verified: entry?.recognized === true,
      missing: Object.freeze(entry?.recognized
        ? [] : ['bound_destination_recognition_evidence']),
    });
  }
  activeAdapter(kind) {
    const entry = this.adapters.get(kind);
    return entry?.recognized ? entry.adapter : null;
  }
}

/**
 * 01+03+10+30: one host-adapter slot. Dispatch is attempted only when the
 * adapter is recognized, funding is bound-verified, sponsor authorization
 * is bound-verified, and the recipient is provider-verified. Otherwise it
 * fails closed naming every missing piece and fabricates no reference.
 * Settlement evidence is never required before dispatch (no loop).
 */
export async function dispatchThroughHostAdapter({
  registry, destinationKind, funding, sponsor, recipient, instruction,
} = {}) {
  const missing = [];
  const adapter = registry?.activeAdapter?.(destinationKind) ?? null;
  if (!adapter) missing.push('recognized_destination_adapter');
  if (funding?.funding_verified !== true) missing.push('bound_external_funding_evidence');
  if (sponsor?.sponsor_approval_active !== true) missing.push('bound_sponsor_authorization_evidence');
  if (recipient?.verified !== true) missing.push('bound_recipient_provider_verification_evidence');
  if (missing.length) {
    return Object.freeze({
      slot: 'host_adapter_rail_slot',
      architectures: ARCHITECTURE_SLOT_MAP.host_adapter_rail_slot,
      dispatched: false, status: 'blocked', missing: Object.freeze(missing),
      provider_reference: null, settlement_confirmed: false,
    });
  }
  const result = await adapter.submit(instruction);
  const providerReference = str(result?.providerReference) ? result.providerReference
    : (str(result?.provider_reference) ? result.provider_reference : null);
  return Object.freeze({
    slot: 'host_adapter_rail_slot',
    architectures: ARCHITECTURE_SLOT_MAP.host_adapter_rail_slot,
    dispatched: providerReference !== null,
    status: providerReference ? 'submitted' : 'unknown_outcome',
    missing: Object.freeze(providerReference ? [] : ['provider_reference_from_adapter']),
    provider_reference: providerReference,
    provider_reference_is_external: providerReference !== null,
    // Dispatch is not delivery and not settlement. Proof comes after.
    settlement_confirmed: false,
  });
}

/**
 * 11+14+21+23: settlement evidence is ingested only after dispatch, bound
 * to the dispatched transfer (id, provider reference, amount, currency).
 * Pre-dispatch or unbound evidence is rejected, never a gate on dispatch.
 */
export function ingestSettlementEvidence({ dispatch, evidence } = {}) {
  const reject = reason => Object.freeze({
    slot: 'settlement_feed_ingestion',
    architectures: ARCHITECTURE_SLOT_MAP.settlement_feed_ingestion,
    accepted: false, settlement_confirmed: false, reason,
  });
  if (!dispatch || !str(dispatch.provider_reference)) return reject('no_dispatch_provider_reference');
  if (!isBoundVerifiedEvidence(evidence)) return reject('evidence_not_bound_verified');
  const p = evidence;
  if ((p.transferId ?? p.transfer_id) !== dispatch.transfer_id) return reject('transfer_binding_mismatch');
  if ((p.providerReference ?? p.provider_reference) !== dispatch.provider_reference) {
    return reject('provider_reference_binding_mismatch');
  }
  if ((p.amountMinor ?? p.amount_minor) !== dispatch.amount_minor) return reject('amount_binding_mismatch');
  if ((p.currency ?? 'USD') !== (dispatch.currency ?? 'USD')) return reject('currency_binding_mismatch');
  const status = String(p.status ?? '').toLowerCase();
  if (!['settled', 'delivered', 'completed'].includes(status)) return reject('status_not_terminal_settled');
  return Object.freeze({
    slot: 'settlement_feed_ingestion',
    architectures: ARCHITECTURE_SLOT_MAP.settlement_feed_ingestion,
    accepted: true, settlement_confirmed: true,
    transfer_id: dispatch.transfer_id,
    provider_reference: dispatch.provider_reference,
    evidence_reference: p.evidenceReference ?? p.evidence_reference,
    receipt_stamped: 'last_after_reconciliation',
  });
}

/** 03+07+09+12+13+20+25+29+30+31: card issuer slot; usable only on bound card-network confirmation. */
export function evaluateCardIssuerSlot({ programConfigured = false, networkConfirmation = null, cardRef = null } = {}) {
  const confirmed = isBoundVerifiedEvidence(networkConfirmation, cardRef ? { cardRef } : {});
  return Object.freeze({
    slot: 'card_issuer_adapter_slot',
    architectures: ARCHITECTURE_SLOT_MAP.card_issuer_adapter_slot,
    program_configured: false,
    program_asserted_by_caller: programConfigured === true,
    evidence_state: confirmed ? 'bound_evidence_verified' : 'not_externally_verified',
    issuer_program_required: !confirmed,
    card_usable: confirmed,
    externally_verified: confirmed,
    missing: Object.freeze(confirmed ? [] : ['bound_card_network_confirmation_evidence']),
  });
}

/** 15+25: 15 preserved mappings, 1 converted to Welcome, 14 worker
 * arms remain. Connection/earnings verified only on bound evidence
 * per mapping/worker; a catalogue entry is never a connection. */
export function fifteenStationConnectionState(stationEvidence = {}) {
  const stations = listGmmStations().map(s => {
    const verified = isBoundVerifiedEvidence(
      stationEvidence[s.stationId], { stationId: s.stationId });
    return Object.freeze({
      id: s.stationId, name: s.name,
      mapping_preserved: true,
      configuration_status: verified ? 'connected' : 'not_connected',
      earnings_status: verified ? 'verified' : 'not_verified',
      externally_verified: verified,
    });
  });
  const workers = listGmmWorkerArms().map(arm => {
    const verified = isBoundVerifiedEvidence(
      stationEvidence[arm.workerId], { workerId: arm.workerId });
    return Object.freeze({
      worker_id: arm.workerId,
      configuration_status: verified ? 'connected' : 'not_connected',
      earnings_status: verified ? 'verified' : 'not_verified',
      externally_verified: verified,
    });
  });
  return Object.freeze({
    slot: 'fifteen_station_connection_state',
    architectures: ARCHITECTURE_SLOT_MAP.fifteen_station_connection_state,
    stations: Object.freeze(stations),
    connected_count: stations.filter(s => s.externally_verified).length,
    total: stations.length,
    station_mappings_preserved: stations.length,
    converted_to_welcome: 1,
    converted_station_name_recorded: false,
    workers_remaining: workers.length,
    worker_arms: Object.freeze(workers),
    workers_connected_count: workers.filter(w => w.externally_verified).length,
    workers_report: workerArmsReport(),
  });
}
export const workerArmsConnectionState = fifteenStationConnectionState;

/** 03+20+24: Render env presence by NAME only; values never read out. */
export const RENDER_ENV_NAMES = Object.freeze([
  'GMM_EVIDENCE_TRUSTED_FINGERPRINTS', 'GMM_SETTLEMENT_FEED_URL',
  'GMM_HOST_ADAPTER_MODULE', 'DATABASE_URL',
]);
export function renderEnvPresence(env = {}, names = RENDER_ENV_NAMES) {
  const presence = {};
  for (const name of names) presence[name] = typeof env[name] === 'string' && env[name].length > 0;
  return Object.freeze({
    slot: 'render_env_presence',
    architectures: ARCHITECTURE_SLOT_MAP.render_env_presence,
    presence: Object.freeze(presence),
    values_exposed: false,
    missing: Object.freeze(names.filter(n => !presence[n])),
  });
}

/** Whole-machine slot report: every missing place, fail-closed by default. */
export function architectureSlotReport({ env = {}, funding, sponsor, recipient, registry, card, stationEvidence } = {}) {
  assertAllArchitecturesPlaced();
  return Object.freeze({
    architectures_total: ALL_GMM_ARCHITECTURES.length,
    builder_transparency: BUILDER_TRANSPARENCY_LAYER,
    slot_map: ARCHITECTURE_SLOT_MAP,
    funding: funding ?? evaluateFundingSource(),
    sponsor: sponsor ?? evaluateSponsorAuthorization(),
    recipient: recipient ?? Object.freeze({
      verified: false,
      missing: Object.freeze(['bound_recipient_provider_verification_evidence']),
    }),
    destinations_registered: registry ? [...registry.adapters.keys()] : [],
    card_issuer: card ?? evaluateCardIssuerSlot(),
    fifteen_stations: fifteenStationConnectionState(stationEvidence),
    workers_money_in: fifteenStationConnectionState(stationEvidence),
    render_env: renderEnvPresence(env),
    external_money_movement: 'blocked_until_bound_external_evidence',
    settlement_gate: 'post_dispatch_only_never_pre_dispatch',
  });
}
