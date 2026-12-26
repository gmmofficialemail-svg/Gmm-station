'use strict';
/*
 * Welcome backend operations (audit follow-up, backend only).
 *
 * GMM inside -> Superwoman controls -> Welcome to Any and Everything
 * Banking (external bank in the pathway out / third party, not a designated bank, not interface-only; holds GMM money, sends
 * out) -> destination. PayPal is capability-source only, never a
 * rail, never holds/pays. Destination routing + full account are
 * typed in the same send request (password field, masked last4
 * only in storage/views); nothing here accepts or stores them.
 *
 * This module closes code/config gaps that need no real
 * credentials, no money, and no front-end change:
 *  1. Evidence producer: Ed25519 keypair + fingerprint + signing
 *     of the exact GMM_EVIDENCE_OBJECT v1 the station verifies.
 *     Welcome to Any and Everything Banking is the external
 *     approver; her fingerprint is served at
 *     GET /v1/welcome/evidence-approver (URL, not an allowlist).
 *     GMM/Superwoman/Lilith/builder self-approval stays rejected.
 *  2. Generic/ACH rail status polling contract: a signed GET status
 *     query so an outcome-unknown or acked generic dispatch is not
 *     stuck forever with no query path. Polling can move rail
 *     state / release on terminal failure; it can NEVER settle or
 *     claim destination credit (step 5 stays signed evidence).
 *  3. Setup-readiness aggregation: one exact checklist of every
 *     remaining external input (names only, never values).
 *  4. Persistence backup rotation + import full-number scan.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateRailUrl, loopbackTestAllowed } =
  require('./welcome-rail-adapters.js');

/* ---------- 1. Evidence producer ---------- */
// Must stay byte-identical to server.js evidenceObjectCanonical;
// test/welcome-backend-ops.test.js proves a produced object passes
// the station verifier, which guards against drift.
function evidenceObjectCanonical(o) {
  return JSON.stringify({
    object_type: o.object_type, version: o.version, gate: o.gate,
    subject_id: o.subject_id, amount_minor: o.amount_minor ?? null,
    currency: o.currency ?? null, account_last4: o.account_last4 ?? null,
    routing_last4: o.routing_last4 ?? null,
    evidence_reference: o.evidence_reference,
    settlement_kind: o.settlement_kind ?? null,
    approver_id: o.approver_id, issued_at: o.issued_at,
    expires_at: o.expires_at, event_id: o.event_id ?? null,
  });
}
function evidenceFingerprint(publicKeyBase64url) {
  return crypto.createHash('sha256')
    .update(Buffer.from(String(publicKeyBase64url || ''), 'base64url'))
    .digest('hex');
}
function createEvidenceKeypair() {
  const pair = crypto.generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey
    .export({ type: 'spki', format: 'der' }).toString('base64url');
  return {
    private_key_pem: pair.privateKey
      .export({ type: 'pkcs8', format: 'pem' }).toString(),
    public_key: publicKey,
    fingerprint: evidenceFingerprint(publicKey),
    approver_id: 'welcome-to-any-and-everything-banking',
    approver_url_path: '/v1/welcome/evidence-approver',
    note: 'Private key stays with Welcome, never in chat/git/' +
      'Render env. The fingerprint is served at the approver URL; ' +
      'no allowlist env is used.',
  };
}
const EVIDENCE_SELF_APPROVERS = new Set(['gmm', 'superwoman',
  'lilith', 'self', 'owner', 'internal', 'builder',
  'gmm-superwoman', 'superwoman-gmm']);
function signEvidenceObject(fields, privateKeyPem, now = new Date()) {
  const f = fields || {};
  const approver = String(f.approver_id || '').trim();
  if (!approver || EVIDENCE_SELF_APPROVERS.has(approver.toLowerCase()))
    throw new Error('EVIDENCE_APPROVER_MUST_BE_EXTERNAL_NOT_SELF');
  if (!String(f.gate || '').trim() ||
      !String(f.subject_id || '').trim() ||
      !String(f.evidence_reference || '').trim())
    throw new Error('EVIDENCE_GATE_SUBJECT_REFERENCE_REQUIRED');
  if (approver.toLowerCase() ===
      String(f.subject_id).trim().toLowerCase())
    throw new Error('EVIDENCE_APPROVER_MUST_NOT_BE_SUBJECT');
  const ttlMs = Number(f.ttl_ms || 3600000);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 ||
      ttlMs > 90 * 24 * 3600000)
    throw new Error('EVIDENCE_TTL_OUT_OF_RANGE');
  const issued = now instanceof Date ? now : new Date(now);
  const obj = {
    object_type: 'GMM_EVIDENCE_OBJECT', version: 1,
    gate: String(f.gate).trim(),
    subject_id: String(f.subject_id).trim(),
    amount_minor: f.amount_minor ?? null,
    currency: f.amount_minor != null ? 'USD' : (f.currency ?? null),
    account_last4: f.account_last4 ?? null,
    routing_last4: f.routing_last4 ?? null,
    evidence_reference: String(f.evidence_reference).trim(),
    settlement_kind: f.settlement_kind ?? null,
    approver_id: approver,
    issued_at: issued.toISOString(),
    expires_at: new Date(issued.getTime() + ttlMs).toISOString(),
    event_id: f.event_id ?? null,
  };
  const claims = { iss: 'gmm-evidence-approver',
    aud: 'gmm-evidence-object-v1', sub: approver,
    iat: Math.floor(issued.getTime() / 1000),
    exp: Math.floor((issued.getTime() + ttlMs) / 1000),
    jti: crypto.randomUUID(), architecture: 3,
    gate: obj.gate, subject_id: obj.subject_id,
    payload_sha256: crypto.createHash('sha256')
      .update(evidenceObjectCanonical(obj)).digest('hex') };
  const encoded = Buffer.from(JSON.stringify(claims))
    .toString('base64url');
  const key = crypto.createPrivateKey(String(privateKeyPem || ''));
  obj.assertion = encoded + '.' + crypto.sign(null,
    Buffer.from(encoded), key).toString('base64url');
  obj.public_key = crypto.createPublicKey(key)
    .export({ type: 'spki', format: 'der' }).toString('base64url');
  return obj;
}

/* ---------- 2. Generic/ACH rail status polling ---------- */
const RAIL_STATUS_ENV = 'GMM_WELCOME_RAIL_STATUS_URL';
function railStatusConfig(env = {}) {
  const raw = String(env[RAIL_STATUS_ENV] || '').trim();
  // Template placeholders are filled per dispatch; validate the
  // shape with a harmless sample substitution.
  const sample = raw.replaceAll('{reference}', 'REF')
    .replaceAll('{ack_reference}', 'ACK');
  const v = raw ? validateRailUrl(sample, env)
    : { ok: false, loopback: false };
  const signingKey = String(env.GMM_WELCOME_BANK_API_SIGNING_KEY ||
    env.GMM_WELCOME_ACH_SIGNING_KEY ||
    env.GMM_OUTSIDE_DISPATCH_SIGNING_KEY || '').trim();
  const bearerToken = String(env.GMM_WELCOME_BANK_API_BEARER_TOKEN ||
    env.GMM_WELCOME_ACH_BEARER_TOKEN || '').trim();
  return { env_name: RAIL_STATUS_ENV, configured: !!(raw && v.ok),
    url_template: raw || null, url_valid: v.ok,
    loopback_local_test_only: !!v.loopback,
    auth_mode: signingKey ? 'hmac_sha256_timestamp_path'
      : bearerToken ? 'bearer_token_issued_by_bank' : 'none',
    _signingKey: signingKey, _bearerToken: bearerToken,
    missing_env_names: !raw ? [RAIL_STATUS_ENV]
      : !v.ok ? [RAIL_STATUS_ENV + '_MUST_BE_PUBLIC_HTTPS'] : [],
    contract: 'GET {reference}/{ack_reference} template -> bound ' +
      'JSON {reference|ack_reference, amount_minor, status in ' +
      'pending|accepted|submitted|returned|rejected|canceled|' +
      'destination_credited}; poll never settles, destination ' +
      'credit still requires signed bound evidence (step 5)' };
}
function railStatusView(env = {}) {
  const c = railStatusConfig(env);
  const { _signingKey, _bearerToken, url_template, ...view } = c;
  return { ...view, url_template_set: !!url_template };
}
function buildRailStatusRequest(env, { reference, ackReference },
    now = new Date()) {
  const c = railStatusConfig(env);
  if (!c.configured) {
    const e = new Error('WELCOME_RAIL_STATUS_NOT_CONFIGURED');
    e.code = 'WELCOME_RAIL_STATUS_NOT_CONFIGURED';
    e.missing_env_names = c.missing_env_names;
    throw e;
  }
  const url = c.url_template
    .replaceAll('{reference}',
      encodeURIComponent(String(reference || '')))
    .replaceAll('{ack_reference}',
      encodeURIComponent(String(ackReference || '')));
  const timestamp = now.toISOString();
  const headers = { Accept: 'application/json',
    'X-GMM-Dispatch-Reference': String(reference || ''),
    'X-GMM-Dispatch-Timestamp': timestamp };
  if (c._signingKey) {
    headers['X-GMM-Dispatch-Signature'] = 'sha256=' +
      crypto.createHmac('sha256', c._signingKey)
        .update(timestamp + '.' + new URL(url).pathname)
        .digest('hex');
    headers['X-GMM-Dispatch-Signature-Algorithm'] =
      'hmac-sha256-over-timestamp-dot-path';
  }
  if (c._bearerToken)
    headers.Authorization = 'Bearer ' + c._bearerToken;
  return { url, method: 'GET', headers,
    loopback_local_test_only: c.loopback_local_test_only };
}
const RAIL_STATUS_MAP = Object.freeze({
  pending: 'pending_not_accepted',
  submitted: 'pending_not_accepted',
  accepted: 'accepted_pending_destination_credit',
  acknowledged: 'accepted_pending_destination_credit',
  sent: 'accepted_pending_destination_credit',
  returned: 'returned', rejected: 'rejected',
  failed: 'rejected', canceled: 'canceled', cancelled: 'canceled',
  destination_credited: 'destination_credited_pending_signed_evidence',
  credited: 'destination_credited_pending_signed_evidence',
  settled: 'destination_credited_pending_signed_evidence',
});
function validateRailStatusResponse(json, expected) {
  const reject = (reason) => ({ ok: false, reason });
  if (!json || typeof json !== 'object' || Array.isArray(json))
    return reject('RAIL_STATUS_RESPONSE_INVALID');
  const refEcho = json.reference || json.dispatch_reference;
  const ackEcho = json.ack_reference || json.provider_reference;
  if (refEcho !== expected.reference &&
      !(expected.ack_reference &&
        ackEcho === expected.ack_reference))
    return reject('RAIL_STATUS_NOT_BOUND_REFERENCE');
  if (json.amount_minor !== expected.amount_minor)
    return reject('RAIL_STATUS_NOT_BOUND_AMOUNT');
  if (json.currency != null && json.currency !== 'USD')
    return reject('RAIL_STATUS_NOT_BOUND_CURRENCY');
  const raw = String(json.status || '').trim().toLowerCase();
  const railState = RAIL_STATUS_MAP[raw];
  if (!railState) return reject('RAIL_STATUS_UNKNOWN_HOLD_EXACT');
  return { ok: true, rail_state: railState, raw_status: raw,
    ack_reference: ackEcho ? String(ackEcho).slice(0, 200) : null,
    trace_number: json.trace_number
      ? String(json.trace_number).slice(0, 40) : null,
    return_code: json.return_code
      ? String(json.return_code).slice(0, 10) : null,
    terminal_failure: ['returned', 'rejected', 'canceled']
      .includes(railState),
    rail_accepted: railState ===
        'accepted_pending_destination_credit' ||
      railState ===
        'destination_credited_pending_signed_evidence',
    // A poll is rail testimony, not step-5 evidence.
    destination_credited_claimed: false, settled_claimed: false };
}

/* ---------- 3. Setup readiness aggregation ---------- */
function welcomeSetupReadinessView({ env = {}, build = null,
    welcomeNumbers = {}, gmmNumbers = {}, dispatch = {},
    persistence = {}, evidenceGate = {}, cards = {},
    workloadConfigured = false, pinConfigured = false } = {}) {
  const rail = dispatch.rail_adapters || {};
  const status = railStatusView(env);
  const publicBase = String(env.GMM_PUBLIC_BASE_URL || '').trim();
  const publicBaseValid = !!publicBase &&
    validateRailUrl(publicBase, env).ok;
  const item = (id, ready, exact_next_step, extra = {}) =>
    ({ id, ready: !!ready,
      status: ready ? 'ready' : 'pending_external_input',
      exact_next_step: ready ? null : exact_next_step, ...extra });
  const checklist = [
    item('owner_pin_configured', pinConfigured,
      'Set GMM_OWNER_PIN_HASH (preferred) or GMM_OWNER_PIN in ' +
      'Render env via secure entry only, never chat. PIN, not ' +
      'sign-in; until set, dashboard unlock answers PIN_NOT_SET.',
      { env_names: ['GMM_OWNER_PIN_HASH', 'GMM_OWNER_PIN'] }),
    item('workload_identity', workloadConfigured,
      'Set GMM_WORKLOAD_IDENTITY in Render env (value never in ' +
      'chat/git); it authenticates owner routes and encrypts ' +
      'bound numbers/destinations at rest.',
      { env_names: ['GMM_WORKLOAD_IDENTITY'] }),
    item('welcome_numbers_entered', welcomeNumbers.numbers_entered,
      'Issue Welcome numbers inside the app, or bind real ' +
      'Welcome routing + full account same-request (masked ' +
      'last4 only, encrypted at rest). Issued inside the app ' +
      'is not outside network registration.',
      { endpoint: 'POST /v1/superwoman/number-issuance/issue',
        numbers: welcomeNumbers }),
    item('gmm_numbers_entered', gmmNumbers.numbers_entered,
      'Issue GMM numbers inside the app, or bind real GMM ' +
      'routing + full account same-request (masked last4 ' +
      'only). Not required for a Welcome send-out; required ' +
      'for GMM direct-deposit identity.',
      { endpoint: 'POST /v1/superwoman/number-issuance/issue',
        required_for_welcome_send_out: false,
        numbers: gmmNumbers }),
    item('rail_transport_configured', dispatch.configured,
      'Select and configure ONE rail transport under Welcome ' +
      '(manual_nacha_download default submits nothing). Exact ' +
      'missing env names are in rail_adapters; code cannot grant ' +
      'bank/Unit approval, funding, or credentials.',
      { selected_rail_adapter: dispatch.selected_rail_adapter || null,
        missing_env_names: dispatch.missing_env_names || [],
        rail_adapters: rail }),
    item('rail_status_polling_configured', status.configured,
      'Optional but recommended for generic/ACH rails: set ' +
      RAIL_STATUS_ENV + ' to the bank status URL template ' +
      '({reference}/{ack_reference}) so outcome-unknown and ' +
      'acked dispatches can be reconciled without reposting. ' +
      'Unit polls by payment id and needs no status URL.',
      { env_names: [RAIL_STATUS_ENV],
        required_for_welcome_send_out: false,
        rail_status: status,
        reconciliation_endpoint:
          'POST /v1/superwoman/welcome-reconciliation/run' }),
    item('unit_webhook_registered',
      !!(rail.adapters && rail.adapters.unit_ach &&
        rail.adapters.unit_ach.configured) && publicBaseValid,
      'If unit_ach is the rail: set UNIT_* env (names in ' +
      'rail_adapters.unit_ach), set GMM_PUBLIC_BASE_URL to the ' +
      'station public HTTPS origin, and register ' +
      (publicBaseValid ? publicBase.replace(/\/+$/, '') : '<origin>') +
      '/v1/superwoman/welcome-unit-webhook with Unit. Code ' +
      'cannot register the webhook or approve the Unit account.',
      { env_names: ['UNIT_ENVIRONMENT', 'UNIT_API_TOKEN',
          'UNIT_CUSTOMER_ID', 'UNIT_DEPOSIT_ACCOUNT_ID',
          'UNIT_WEBHOOK_SECRET', 'GMM_PUBLIC_BASE_URL'],
        webhook_endpoint:
          'POST /v1/superwoman/welcome-unit-webhook',
        webhook_url: publicBaseValid
          ? publicBase.replace(/\/+$/, '') +
            '/v1/superwoman/welcome-unit-webhook' : null,
        required_for_welcome_send_out:
          dispatch.selected_rail_adapter === 'unit_ach' }),
    item('welcome_evidence_approver_url_configured',
      evidenceGate.welcome_evidence_approver_url_configured,
      'Owner PIN unlock generates Welcome evidence-approver key ' +
      'inside the app; her fingerprint is served at GET ' +
      '/v1/welcome/evidence-approver (optional HTTPS override ' +
      'GMM_WELCOME_EVIDENCE_APPROVER_URL). URL, not an allowlist.',
      { endpoint: 'GET /v1/welcome/evidence-approver',
        env_names: ['GMM_WELCOME_EVIDENCE_APPROVER_URL'],
        evidence_object: evidenceGate }),
    item('persistence_disk_mounted',
      persistence.disk_mounted_claimed,
      'Paid Render persistent disk at /var/data + ' +
      'GMM_STATION_DATA_FILE=/var/data/gmm-station-data.json, ' +
      'then manual deploy (auto-deploy never works for GMM). ' +
      'Until then state is ephemeral across deploy/restart; ' +
      'rotating local backups + backup/import mitigate ' +
      'corruption, not ephemerality.',
      { env_names: ['GMM_STATION_DATA_FILE',
          'GMM_PERSISTENT_DISK_MOUNT_PATH'],
        persistence,
        backup_endpoint:
          'GET /v1/superwoman/complete-out-v34/backup',
        import_endpoint:
          'POST /v1/superwoman/complete-out-v34/import' }),
    item('cards_spendable_retail_online',
      Array.isArray(cards.slots) && cards.slots.length > 0 &&
        cards.slots.every((s) => s.spendable_retail_online),
      'Bind issuer/network/BIN/expiry/token per slot and satisfy ' +
      'card-network signed-evidence gates. Code cannot issue ' +
      'cards, BINs, or Google Pay tokens; no PAN/CVV ever.',
      { endpoint: 'POST /v1/superwoman/complete-out-v34/cards/bind',
        required_for_welcome_send_out: false, cards }),
  ];
  const sendRequired = checklist.filter((c) =>
    c.required_for_welcome_send_out !== false &&
    c.id !== 'gmm_numbers_entered');
  const blockers = sendRequired.filter((c) => !c.ready);
  return { build,
    model: 'gmm_inside_superwoman_controls_welcome_external_' +
      'account_third_party_holds_money_sends_out',
    paypal_authority: false,
    paypal_role: 'capability_source_only_never_holds_never_pays',
    destination_rule: 'routing_plus_full_account_same_page_same_' +
      'request_password_field_masked_last4_only',
    status: blockers.length ? 'NOT_READY' : 'READY',
    ready_to_send_outside: blockers.length === 0,
    blocker_ids: blockers.map((c) => c.id),
    checklist,
    manual_default_submits_nothing:
      dispatch.selected_rail_adapter === 'manual_nacha_download',
    truth_rule: 'setup_readiness_names_only_never_values_never_' +
      'fake_submitted_settled_credited_spendable' };
}

/* ---------- 4. Persistence backup rotation / import scan ---------- */
function rotateDataBackups(dataFile, keep = 3) {
  const n = Math.min(10, Math.max(0, Number(keep) || 0));
  if (!n || !fs.existsSync(dataFile)) return [];
  const made = [];
  for (let i = n - 1; i >= 1; i--) {
    const from = dataFile + '.bak.' + i;
    const to = dataFile + '.bak.' + (i + 1);
    if (fs.existsSync(from)) fs.renameSync(from, to);
  }
  fs.copyFileSync(dataFile, dataFile + '.bak.1');
  try { fs.chmodSync(dataFile + '.bak.1', 0o600); } catch {}
  for (let i = 1; i <= n; i++)
    if (fs.existsSync(dataFile + '.bak.' + i))
      made.push(path.basename(dataFile) + '.bak.' + i);
  return made;
}
const FULL_NUMBER_KEYS = new Set(['account_number',
  'routing_number', 'external_account_number', 'raw_account_number',
  'card_number', 'pan', 'cvv', 'card_cvv']);
function scanForFullNumbers(value, at = 'state', hits = []) {
  if (hits.length >= 20 || !value || typeof value !== 'object')
    return hits;
  if (Array.isArray(value)) {
    value.forEach((v, i) =>
      scanForFullNumbers(v, at + '[' + i + ']', hits));
    return hits;
  }
  for (const [k, v] of Object.entries(value)) {
    const key = k.toLowerCase();
    if (FULL_NUMBER_KEYS.has(key) && v != null &&
        String(v).replace(/\D/g, '').length >= 4 &&
        !/masked|last4/i.test(String(v)))
      hits.push(at + '.' + k);
    else scanForFullNumbers(v, at + '.' + k, hits);
    if (hits.length >= 20) break;
  }
  return hits;
}

/* Bank-record -> evidence draft converter. Turns a destination
 * bank statement/credit record into the exact unsigned fields an
 * external approver signs. Never signs, never settles: binding
 * mismatches (amount/last4/reference) are refused exact. */
function bankRecordToEvidenceDraft(bankRecord = {}, dispatch = {}) {
  const amount = Number(bankRecord.amount_minor);
  const creditRef = String(bankRecord.credit_reference ||
    bankRecord.evidence_reference || '').trim();
  const acctLast4 = String(bankRecord.account_last4 || '').trim();
  const routingLast4 = String(bankRecord.routing_last4 || '').trim();
  const dest = dispatch.destination || {};
  const errors = [];
  if (!Number.isSafeInteger(amount) || amount <= 0)
    errors.push('BANK_RECORD_AMOUNT_MINOR_REQUIRED');
  else if (dispatch.amount_minor != null &&
      amount !== dispatch.amount_minor)
    errors.push('BANK_RECORD_AMOUNT_MISMATCH');
  if (!creditRef) errors.push('BANK_RECORD_CREDIT_REFERENCE_REQUIRED');
  if (acctLast4 && dest.account_last4 &&
      acctLast4 !== dest.account_last4)
    errors.push('BANK_RECORD_ACCOUNT_LAST4_MISMATCH');
  if (routingLast4 && dest.routing_last4 &&
      routingLast4 !== dest.routing_last4)
    errors.push('BANK_RECORD_ROUTING_LAST4_MISMATCH');
  if (bankRecord.status && !['credited','posted','settled',
      'destination_credited'].includes(
        String(bankRecord.status).toLowerCase()))
    errors.push('BANK_RECORD_NOT_CREDITED_STATUS');
  if (errors.length) return { ok: false, errors,
    error: errors[0], settled_claimed: false };
  return { ok: true, unsigned_draft: {
      gate: 'destination_credit',
      subject_id: String(dispatch.reference || dispatch.id || ''),
      amount_minor: amount, currency: 'USD',
      account_last4: acctLast4 || dest.account_last4 || null,
      routing_last4: routingLast4 || dest.routing_last4 || null,
      evidence_reference: creditRef,
      settlement_kind: 'destination_credit',
      event_id: bankRecord.event_id || null },
    approver_id: 'welcome-to-any-and-everything-banking',
    approver_role: 'external_bank', self_signing_rejected: true,
    settled_claimed: false };
}

module.exports = { evidenceObjectCanonical, evidenceFingerprint,
  createEvidenceKeypair, signEvidenceObject,
  RAIL_STATUS_ENV, railStatusConfig, railStatusView,
  buildRailStatusRequest, validateRailStatusResponse,
  welcomeSetupReadinessView, rotateDataBackups,
  scanForFullNumbers, loopbackTestAllowed,
  bankRecordToEvidenceDraft };
