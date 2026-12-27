'use strict';
/*
 * GMM Carrier outgoing transfer rail access (v62, riding with
 * v61), from Lilith's GMM_Carrier_Outgoing_Rail_Access PDF.
 * Route: GMM -> Superwoman -> Welcome (external bank) ->
 * GMM Carrier -> Receiving Institution.
 *
 * Sequence exactly as the PDF: authenticate with the receiving
 * institution, verify outgoing-transfer permission, activate
 * the institution-approved outgoing rail, and notify the
 * institution only after activation is confirmed. This code
 * does not initiate a payment and moves no money.
 *
 * Boundary from the PDF itself, enforced fail-closed: the
 * connector must run against the receiving institution's
 * actual approved integration; the institution must issue
 * valid credentials, grant outgoing-transfer permission, and
 * support rail activation. Until those are confirmed by the
 * institution's own responses, access is never reported
 * ESTABLISHED and no announcement claims GMM Carrier is
 * authorized to send money. This is an integration scaffold,
 * not a live connection or a grant of banking/network
 * authority. Credentials live in encrypted secret storage /
 * Render env only, never in records, chat, or the app front.
 */
const crypto = require('node:crypto');

const OUTGOING_STATUS = Object.freeze({
  NOT_ESTABLISHED: 'not_established',
  ESTABLISHED: 'established',
  FAILED: 'establishment_failed',
});

function cleanText(v, max = 160) {
  const s = String(v == null ? '' : v).trim().slice(0, max);
  return s || null;
}
function cleanRef(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s) ? s : null;
}
function fail(code, message, http = 422) {
  const e = new Error(message);
  e.code = code; e.http = http;
  return e;
}

/*
 * The PDF object, hardened with coded errors and step audit.
 * Order is load-bearing: permission is checked before
 * activation, and the activation notice is sent only after
 * the institution confirms the rail is active with a
 * reference. Any step failing stops the sequence; no later
 * step runs and nothing is reported established.
 */
const GMMCarrierOutgoingRail = {
  async establish({ institution, endpoint, credentials,
      connector, audit } = {}) {
    const steps = [];
    const note = (step, ok) => {
      steps.push({ step, ok: !!ok,
        at: new Date().toISOString() });
      if (Array.isArray(audit)) audit.push(steps[steps.length - 1]);
    };
    if (!institution || !endpoint || !credentials || !connector) {
      note('configuration', false);
      throw fail('OUTGOING_RAIL_CONFIGURATION_INCOMPLETE',
        'Institution connection configuration incomplete', 409);
    }
    // Authenticate with the receiving institution.
    const session = await connector.authenticate(
      { endpoint, credentials });
    if (!session || session.authenticated !== true) {
      note('authenticate', false);
      throw fail('INSTITUTION_AUTHENTICATION_FAILED',
        'Institution authentication failed', 502);
    }
    note('authenticate', true);
    // Verify outgoing-transfer permission.
    const permissions = await connector.getPermissions(session);
    if (!permissions || permissions.outgoingTransfers !== true) {
      note('verify_outgoing_permission', false);
      throw fail('OUTGOING_TRANSFER_PERMISSION_NOT_ENABLED',
        'Outgoing transfer permission is not enabled', 403);
    }
    note('verify_outgoing_permission', true);
    // Activate the institution-approved outgoing rail.
    const rail = await connector.activateOutgoingRail(
      { session, institution });
    if (!rail || rail.active !== true ||
        !cleanRef(rail.railReference)) {
      note('activate_outgoing_rail', false);
      throw fail('OUTGOING_RAIL_ACTIVATION_NOT_CONFIRMED',
        'Outgoing rail activation not confirmed', 502);
    }
    note('activate_outgoing_rail', true);
    // Notify only after the institution confirms activation.
    const notice = await connector.sendActivationNotice({
      session, institution,
      railReference: cleanRef(rail.railReference),
      message: 'GMM Carrier outgoing transfer connectivity ' +
        'is established. We are preparing to submit ' +
        'authorized transfers through this approved ' +
        'outgoing rail.' });
    note('activation_notice', true);
    return {
      carrier: 'GMM Carrier',
      institution,
      outgoingAccess: 'ESTABLISHED',
      railReference: cleanRef(rail.railReference),
      // Notice receipt is recorded as a reference only; the
      // institution's raw response is never stored whole.
      institutionNotice: {
        sent: true,
        reference: cleanRef(notice && (notice.reference ||
          notice.noticeReference || notice.id)) },
      transferStatus: 'READY_FOR_AUTHORIZED_USE',
      steps,
      payment_initiated: false,
      money_moved: false,
      settled_claimed: false,
    };
  },
};

/*
 * Persisted access records over the station collections
 * array. Replay protection: one idempotency key establishes
 * at most once; the same key with a different institution is
 * a conflict; an already-established institution + endpoint
 * host returns the existing record without re-activating.
 * Endpoint host only is stored, never credentials.
 */
function outgoingRailEntries(collections) {
  if (!Array.isArray(collections.carrier_outgoing_rail_access))
    collections.carrier_outgoing_rail_access = [];
  return collections.carrier_outgoing_rail_access;
}

function outgoingRailView(record) {
  if (!record) return null;
  return {
    id: record.id,
    carrier: 'GMM Carrier',
    external_bank: 'Welcome to Any and Everything Banking',
    route: 'gmm_to_superwoman_to_welcome_external_bank_' +
      'to_gmm_carrier_to_receiving_institution',
    institution: record.institution,
    endpoint_host: record.endpoint_host,
    status: record.status,
    outgoing_access: record.status === OUTGOING_STATUS.ESTABLISHED
      ? 'ESTABLISHED' : 'NOT_ESTABLISHED',
    rail_reference: record.rail_reference || null,
    institution_notice: record.institution_notice || null,
    transfer_status: record.status === OUTGOING_STATUS.ESTABLISHED
      ? 'READY_FOR_AUTHORIZED_USE' : 'NOT_READY',
    steps: record.steps || [],
    established_at: record.established_at || null,
    updated_at: record.updated_at || null,
    failure_code: record.failure_code || null,
    payment_initiated: false,
    money_moved: false,
    settled_claimed: false,
    secrets_returned: false,
  };
}

function outgoingRailReadiness(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const established = list.filter(
    (r) => r && r.status === OUTGOING_STATUS.ESTABLISHED);
  const latest = [...list].sort((a, b) =>
    String(b.updated_at || '').localeCompare(
      String(a.updated_at || '')))[0] || null;
  return {
    carrier: 'gmm_carrier',
    external_bank: 'welcome_to_any_and_everything_banking',
    route: 'gmm_to_superwoman_to_welcome_external_bank_' +
      'to_gmm_carrier_to_receiving_institution',
    established: established.length > 0,
    outgoing_access: established.length
      ? 'ESTABLISHED' : 'NOT_ESTABLISHED',
    established_connections: established.length,
    records_total: list.length,
    latest_status: latest ? latest.status : 'no_attempt_recorded',
    latest_institution: latest ? latest.institution : null,
    rail_reference: established.length
      ? established[established.length - 1].rail_reference : null,
    payment_initiated: false,
    money_moved: false,
    settled_claimed: false,
    establish_endpoint:
      'POST /v1/superwoman/carrier-outgoing-rail/establish',
    exact_next_step: established.length
      ? 'Outgoing rail access established by the receiving ' +
        'institution. A controlled send still lands only on ' +
        'destination credit plus Welcome-signed bound evidence.'
      : 'Receiving institution issues credentials and grants ' +
        'outgoing-transfer permission through its approved ' +
        'integration; set the issued endpoint/credential env ' +
        'names in Render (names only in code), then establish: ' +
        'authenticate, verify permission, activate, notify. ' +
        'No access is claimed before the institution confirms.',
    truth_rule: 'authenticate_permission_activate_notify_in_' +
      'order_established_only_on_institution_confirmation_' +
      'no_payment_initiated_no_fake_authorized_no_fake_settled',
  };
}

async function establishOutgoingRail({ entries, institution,
    endpoint, credentials, connector, idempotencyKey }) {
  const name = cleanText(institution);
  if (!name) throw fail('RECEIVING_INSTITUTION_NAME_REQUIRED',
    'Receiving institution name required');
  const key = cleanRef(idempotencyKey);
  if (!key) throw fail('IDEMPOTENCY_KEY_REQUIRED',
    'Idempotency key required for replay protection');
  let host = null;
  try { host = new URL(String(endpoint || '')).hostname
    .toLowerCase(); } catch { host = null; }
  if (!host) throw fail(
    'OUTGOING_RAIL_CONFIGURATION_INCOMPLETE',
    'Institution connection configuration incomplete', 409);
  const byKey = entries.find((r) => r && r.idempotency_key === key);
  if (byKey) {
    if (byKey.institution !== name ||
        byKey.endpoint_host !== host)
      throw fail('IDEMPOTENCY_KEY_CONFLICT',
        'Idempotency key already used for a different ' +
        'institution or endpoint', 409);
    // A failed attempt never established anything, so the same
    // key may retry the sequence on the same record once the
    // institution side is fixed. Established / in-flight
    // records stay replay-safe duplicates.
    if (byKey.status !== OUTGOING_STATUS.FAILED)
      return { record: byKey, duplicate: true };
    byKey.status = OUTGOING_STATUS.NOT_ESTABLISHED;
    byKey.failure_code = null;
    byKey.steps = [];
    byKey.updated_at = new Date().toISOString();
    return runEstablish(byKey, name, endpoint, credentials,
      connector);
  }
  const existing = entries.find((r) => r &&
    r.status === OUTGOING_STATUS.ESTABLISHED &&
    r.institution === name && r.endpoint_host === host);
  if (existing) return { record: existing, duplicate: true };
  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    idempotency_key: key,
    institution: name,
    endpoint_host: host,
    status: OUTGOING_STATUS.NOT_ESTABLISHED,
    rail_reference: null,
    institution_notice: null,
    steps: [],
    failure_code: null,
    established_at: null,
    created_at: now,
    updated_at: now,
  };
  entries.push(record);
  return runEstablish(record, name, endpoint, credentials,
    connector);
}

async function runEstablish(record, name, endpoint,
    credentials, connector) {
  try {
    const result = await GMMCarrierOutgoingRail.establish({
      institution: name, endpoint, credentials, connector,
      audit: record.steps });
    record.status = OUTGOING_STATUS.ESTABLISHED;
    record.rail_reference = result.railReference;
    record.institution_notice = result.institutionNotice;
    record.established_at = new Date().toISOString();
    record.updated_at = record.established_at;
    return { record, duplicate: false, result };
  } catch (e) {
    record.status = OUTGOING_STATUS.FAILED;
    record.failure_code = e.code || 'OUTGOING_RAIL_FAILED';
    record.updated_at = new Date().toISOString();
    e.record = record;
    throw e;
  }
}

module.exports = { GMMCarrierOutgoingRail, OUTGOING_STATUS,
  outgoingRailEntries, outgoingRailView,
  outgoingRailReadiness, establishOutgoingRail };
