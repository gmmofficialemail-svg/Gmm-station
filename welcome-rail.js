'use strict';
/*
 * Welcome rail (v54): the external source-bank rail for Welcome to Any and
 * Everything Banking (Sterling Bank), positioned outside GMM. It is not an
 * internal GMM account slot. Superwoman authorizes and orchestrates the
 * outgoing path: GMM -> Superwoman -> Welcome (external Sterling Bank) ->
 * receiving destination.
 *
 * This module implements the external Welcome-facing rail contract; actual
 * bank connectivity and outgoing authority still require Sterling Bank's
 * approved endpoint and institution-issued authorization.
 * pointed at an endpoint that never promised the bound-ack
 * contract, signed status polling pointed at a template nothing
 * answered, and an ack webhook with nothing to send it. This
 * module is the other end, complete:
 *  - submission intake authenticated by short-lived Ed25519
 *    dynamic workload assertion (architecture 03, no static
 *    keys: no bearer token, no HMAC signing key is accepted)
 *  - packet validation: reference, idempotency, amount, currency,
 *    destination routing ABA checksum + account, Nacha hash echo
 *  - idempotent acceptance: bound ack_reference + trace number +
 *    effective date; duplicate submission returns the same ack,
 *    conflicting reuse is rejected
 *  - signed status answers in the exact shape status polling
 *    validates (reference + amount bound)
 *  - signed return/reject events (terminal, never credit)
 *  - signed destination-credit evidence intake: bound reference +
 *    amount + destination last4 + evidence reference; this is
 *    rail testimony pending Welcome-signed bound evidence, it
 *    never settles anything by itself
 *  - readiness view naming everything the rail has and the one
 *    external fact it cannot manufacture: destination credit
 *    showing at the receiving institution.
 *
 * Truth rules, unchanged: an ack is rail acceptance pending
 * destination credit, never settled, never landed. Full account
 * numbers are validated in memory and stored masked last4 only.
 * No secret values are returned by any view.
 */
const crypto = require('node:crypto');
const { verifyWorkloadAssertion } =
  require('./welcome-rail-adapters.js');

const RAIL_ID = 'welcome_rail';
const RAIL_IDENTITY = 'welcome_to_any_and_everything_banking';
const SUBMIT_PATH = '/v1/welcome/rail/submit';
const STATUS_PATH_TEMPLATE = '/v1/welcome/rail/status/{reference}';
const EVENTS_PATH = '/v1/welcome/rail/events';
const READINESS_PATH = '/v1/welcome/rail';

const RAIL_STATES = Object.freeze({
  accepted: 'accepted_pending_destination_credit',
  returned: 'returned',
  rejected: 'rejected',
  credited: 'destination_credited_pending_signed_evidence',
});

function abaChecksumOk(routing) {
  const d = String(routing || '');
  if (!/^\d{9}$/.test(d)) return false;
  const n = [...d].map(Number);
  const sum = 3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) +
    (n[2] + n[5] + n[8]);
  return sum % 10 === 0;
}
function nextBankingDay(from = new Date(), offsetDays = 1) {
  const d = new Date(Date.UTC(from.getUTCFullYear(),
    from.getUTCMonth(), from.getUTCDate()));
  let added = 0;
  const want = Math.max(1, Math.min(10, Number(offsetDays) || 1));
  while (added < want) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) added += 1;
  }
  return d.toISOString().slice(0, 10);
}
/*
 * Authenticate a rail caller by dynamic workload assertion
 * only. Legacy signingKey/bearerToken parameters are accepted
 * for caller compatibility and deliberately never used: a
 * static credential proves nothing here and is not accepted.
 * The assertion must be bound to this exact body (POST) or
 * path (GET status), unexpired, single-use, and signed by a
 * trusted workload fingerprint (this process, or public
 * fingerprints in GMM_WORKLOAD_TRUSTED_FINGERPRINTS).
 */
function authenticateRailCaller({ headers = {}, rawBody = '',
    path = '', trustedFingerprints = null,
    now = Date.now() } = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers || {}))
    lower[String(k).toLowerCase()] = v;
  const result = verifyWorkloadAssertion({
    headers: lower, rawBody, path, trustedFingerprints, now });
  return { ...result, static_credentials_accepted: false };
}

function cleanRef(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s) ? s : null;
}
/*
 * Validate one dispatch packet. Accepts the exact packet the
 * generic_bank_api transport sends (welcome_dispatch_packet) and
 * a flat shape. Returns normalized fields or an exact error.
 * Destination full numbers are read here, in memory, same
 * request; only last4 ever leaves this function.
 */
function validateRailSubmission(body) {
  const bad = (error) => ({ ok: false, error });
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return bad('WELCOME_RAIL_PACKET_INVALID');
  const reference = cleanRef(body.reference ||
    body.dispatch_reference);
  if (!reference) return bad('WELCOME_RAIL_REFERENCE_REQUIRED');
  const idempotencyKey = cleanRef(body.idempotency_key);
  if (!idempotencyKey)
    return bad('WELCOME_RAIL_IDEMPOTENCY_KEY_REQUIRED');
  const amount = body.amount_minor;
  if (!Number.isSafeInteger(amount) || amount <= 0)
    return bad('WELCOME_RAIL_AMOUNT_INVALID');
  const currency = String(body.currency || 'USD').toUpperCase();
  if (currency !== 'USD')
    return bad('WELCOME_RAIL_CURRENCY_UNSUPPORTED');
  const dest = (body.destination && typeof body.destination ===
    'object') ? body.destination : {};
  const routing = String(dest.routing_number ||
    body.destination_routing_number || '').replace(/\D/g, '');
  if (!abaChecksumOk(routing))
    return bad('WELCOME_RAIL_DESTINATION_ROUTING_INVALID');
  const account = String(dest.account_number ||
    body.destination_account_number || '').replace(/\s/g, '');
  if (!/^[A-Za-z0-9-]{4,34}$/.test(account))
    return bad('WELCOME_RAIL_DESTINATION_ACCOUNT_INVALID');
  let nachaSha = body.nacha_sha256 || null;
  if (nachaSha != null && !/^[a-f0-9]{64}$/i.test(String(nachaSha)))
    return bad('WELCOME_RAIL_NACHA_SHA256_INVALID');
  if (typeof body.nacha_file === 'string' && body.nacha_file) {
    const actual = crypto.createHash('sha256')
      .update(body.nacha_file).digest('hex');
    if (nachaSha && actual !== String(nachaSha).toLowerCase())
      return bad('WELCOME_RAIL_NACHA_SHA256_MISMATCH');
    nachaSha = actual;
  }
  return { ok: true, reference, idempotency_key: idempotencyKey,
    amount_minor: amount, currency,
    destination_kind: String(dest.kind ||
      body.destination_kind || 'external_bank_account')
      .slice(0, 60),
    destination_name: String(dest.name ||
      body.recipient_name || '').trim().slice(0, 120) || null,
    destination_routing_last4: routing.slice(-4),
    destination_account_last4: account.slice(-4),
    nacha_sha256: nachaSha ? String(nachaSha).toLowerCase() : null,
    entry_trace_number: cleanRef(body.entry_trace_number) };
}

/*
 * Accept one validated submission into the rail ledger (array of
 * entries, mutated). Idempotent on idempotency_key and reference:
 * same key + same amount/reference/destination last4 returns the
 * original ack; same key with different facts is a conflict.
 */
function acceptRailSubmission(entries, v, { now = new Date(),
    effectiveOffsetDays = 1 } = {}) {
  const existing = entries.find((e) =>
    e.idempotency_key === v.idempotency_key ||
    e.reference === v.reference);
  if (existing) {
    const same = existing.reference === v.reference &&
      existing.amount_minor === v.amount_minor &&
      existing.destination_account_last4 ===
        v.destination_account_last4 &&
      existing.destination_routing_last4 ===
        v.destination_routing_last4;
    if (!same)
      return { ok: false, http: 409,
        error: 'WELCOME_RAIL_IDEMPOTENCY_CONFLICT',
        entry: existing, duplicate: false };
    return { ok: true, http: 200, entry: existing,
      duplicate: true };
  }
  const seq = entries.length + 1;
  const ackReference = 'welcome-rail-' +
    crypto.createHash('sha256')
      .update(v.idempotency_key + '.' + v.reference)
      .digest('hex').slice(0, 24);
  const entry = {
    rail: RAIL_ID, external_bank_identity: RAIL_IDENTITY,
    reference: v.reference, idempotency_key: v.idempotency_key,
    ack_reference: ackReference,
    // Trace: Welcome rail prefix + zero-padded sequence, the
    // shape an ACH trace number takes (ODFI routing 8 + seq 7);
    // here the prefix is Welcome's rail code, no outside ODFI
    // registration is claimed.
    trace_number: 'WELCOME1' + String(seq).padStart(7, '0'),
    amount_minor: v.amount_minor, currency: v.currency,
    destination_kind: v.destination_kind,
    destination_name: v.destination_name,
    destination_routing_last4: v.destination_routing_last4,
    destination_account_last4: v.destination_account_last4,
    nacha_sha256: v.nacha_sha256,
    entry_trace_number: v.entry_trace_number || null,
    status: 'accepted',
    rail_state: RAIL_STATES.accepted,
    effective_date: nextBankingDay(now, effectiveOffsetDays),
    accepted_at: now.toISOString(),
    destination_credited: false, settled: false,
    return_code: null, evidence_reference: null,
    events: [{ type: 'accepted', at: now.toISOString() }],
  };
  entries.push(entry);
  return { ok: true, http: 200, entry, duplicate: false };
}

/* Bound ack: exactly what validateRailAck requires. */
function railAckView(entry, duplicate = false) {
  return { acknowledged: true, status: 'accepted',
    ack_reference: entry.ack_reference,
    reference: entry.reference,
    idempotency_key: entry.idempotency_key,
    amount_minor: entry.amount_minor, currency: entry.currency,
    nacha_sha256: entry.nacha_sha256,
    trace_number: entry.trace_number,
    effective_date: entry.effective_date,
    rail: RAIL_ID, external_bank_identity: RAIL_IDENTITY,
    duplicate: !!duplicate,
    destination_credited: false, settled: false,
    ack_is_destination_credit: false,
    outside_acceptance_claimed: false };
}
/* Bound status: exactly what validateRailStatusResponse reads. */
function railStatusView(entry) {
  return { reference: entry.reference,
    ack_reference: entry.ack_reference,
    amount_minor: entry.amount_minor, currency: entry.currency,
    status: entry.status, rail_state: entry.rail_state,
    trace_number: entry.trace_number,
    effective_date: entry.effective_date,
    return_code: entry.return_code,
    evidence_reference: entry.evidence_reference,
    destination_account_last4: entry.destination_account_last4,
    destination_credited: entry.status === 'destination_credited',
    settled: false, rail: RAIL_ID };
}

/*
 * Signed rail events: return / reject (terminal) and destination
 * credit evidence. Bound reference + amount required; credit
 * additionally bound destination last4 + evidence reference.
 * Credit here is testimony pending Welcome-signed bound
 * evidence; settled stays false in the rail ledger forever --
 * settlement is stamped by the evidence gate, not the rail.
 */
function applyRailEvent(entries, body, { now = new Date() } = {}) {
  const bad = (http, error) => ({ ok: false, http, error });
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return bad(400, 'WELCOME_RAIL_EVENT_INVALID');
  const type = String(body.type || body.event_type || '')
    .trim().toLowerCase();
  if (!['returned', 'rejected', 'destination_credited',
      'credited'].includes(type))
    return bad(422, 'WELCOME_RAIL_EVENT_TYPE_UNSUPPORTED');
  const ref = cleanRef(body.reference || body.dispatch_reference);
  const entry = entries.find((e) => ref && e.reference === ref) ||
    entries.find((e) => body.ack_reference &&
      e.ack_reference === body.ack_reference);
  if (!entry) return bad(404, 'WELCOME_RAIL_ENTRY_NOT_FOUND');
  if (body.amount_minor !== entry.amount_minor)
    return bad(422, 'WELCOME_RAIL_EVENT_NOT_BOUND_AMOUNT');
  const eventId = cleanRef(body.event_id);
  if (eventId && entry.events.some((e) => e.event_id === eventId))
    return { ok: true, http: 200, entry, duplicate: true,
      applied: false };
  if (['returned', 'rejected'].includes(entry.status))
    return { ok: true, http: 200, entry, duplicate: true,
      applied: false };
  if (type === 'destination_credited' || type === 'credited') {
    const last4 = String(body.destination_account_last4 || '');
    if (last4 !== entry.destination_account_last4)
      return bad(422, 'WELCOME_RAIL_EVENT_NOT_BOUND_DESTINATION');
    const evidenceRef = String(body.evidence_reference || '')
      .trim();
    if (!evidenceRef || evidenceRef.length > 200)
      return bad(422, 'WELCOME_RAIL_EVIDENCE_REFERENCE_REQUIRED');
    entry.status = 'destination_credited';
    entry.rail_state = RAIL_STATES.credited;
    entry.evidence_reference = evidenceRef;
    entry.destination_credited = true;
    entry.credited_at = now.toISOString();
  } else {
    entry.status = type;
    entry.rail_state = RAIL_STATES[type];
    entry.return_code = String(body.return_code || '')
      .slice(0, 10) || null;
    entry.destination_credited = false;
  }
  entry.events.push({ type, event_id: eventId,
    at: now.toISOString() });
  return { ok: true, http: 200, entry, duplicate: false,
    applied: true };
}

function welcomeRailReadinessView({ configured = false,
    entries = [], submitUrl = null, statusUrlTemplate = null,
    eventsUrl = null, boundEvidence = null } = {}) {
  // Recognized/activated/working only on bound destination-credit
  // evidence supplied by the caller. Configured endpoints and
  // rail code presence never activate the rail. Authentication
  // is dynamic workload assertion only; no static credential
  // is present in or accepted by this module.
  const evidenceBound = !!(boundEvidence
    && boundEvidence.verified === true
    && typeof (boundEvidence.evidenceReference
      || boundEvidence.evidence_reference) === 'string'
    && (boundEvidence.evidenceReference
      || boundEvidence.evidence_reference).trim().length > 0);
  const activated = !!configured && evidenceBound;
  const counts = {};
  for (const e of entries)
    counts[e.status] = (counts[e.status] || 0) + 1;
  return {
    rail: RAIL_ID,
    external_bank_identity: RAIL_IDENTITY,
    role: 'external_bank_in_pathway_out',
    designated_bank: false, interface_only: false,
    created_inside_app: true,
    code_present: true,
    working: activated, wired: !!configured,
    connected: activated,
    configured: !!configured,
    recognized: evidenceBound,
    activated,
    direct_ready: activated,
    evidence_state: activated ? 'bound_evidence_verified'
      : 'represented_not_externally_verified',
    rails: ['gmm', 'superwoman', 'welcome'],
    third_parties: false, payment_processor: false,
    static_credentials_present: false,
    static_credentials_accepted: false,
    no_static_keys_compliant: true,
    authentication:
      'dynamic_workload_identity_ed25519_assertion',
    authentication_note:
      'dynamic_workload_assertion_only_no_static_keys',
    endpoints: {
      submit: 'POST ' + SUBMIT_PATH, submit_url: submitUrl,
      status: 'GET ' + STATUS_PATH_TEMPLATE,
      status_url_template: statusUrlTemplate,
      events: 'POST ' + EVENTS_PATH, events_url: eventsUrl,
      readiness: 'GET ' + READINESS_PATH,
      acknowledgement_webhook:
        'POST /v1/superwoman/welcome-rail-acknowledgement',
    },
    everything_the_rail_has: [
      'submission_intake_dynamic_workload_assertion',
      'packet_validation_reference_idempotency_amount_currency',
      'destination_routing_aba_checksum_same_request',
      'nacha_sha256_binding',
      'idempotent_bound_acknowledgement_with_reference',
      'trace_number_and_effective_date',
      'status_answers_bound_reference_amount_dynamic_assertion',
      'return_reject_events_terminal_dynamic_assertion',
      'destination_credit_evidence_intake_bound_last4',
      'masked_last4_only_full_numbers_never_stored',
      'ack_never_destination_credit_never_settled',
    ],
    ledger_entries: entries.length,
    ledger_counts_by_status: counts,
    secrets_returned: false,
    missing_external: activated ? []
      : ['destination_credit_showing_at_receiving_institution_' +
          'on_controlled_send',
         'welcome_signed_bound_evidence_after_credit',
         ...(configured ? [] : ['welcome_rail_not_configured'])],
    truth_rule: 'welcome_rail_created_and_given_inside_her_system_' +
      'ack_is_rail_acceptance_pending_destination_credit_' +
      'landed_only_on_destination_credit_plus_welcome_signed_' +
      'bound_evidence',
  };
}

module.exports = { RAIL_ID, RAIL_IDENTITY, SUBMIT_PATH,
  STATUS_PATH_TEMPLATE, EVENTS_PATH, READINESS_PATH,
  RAIL_STATES, abaChecksumOk, nextBankingDay,
  authenticateRailCaller, validateRailSubmission,
  acceptRailSubmission, railAckView, railStatusView,
  applyRailEvent, welcomeRailReadinessView };
