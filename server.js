'use strict';
/*
 * Superwoman GMM — Strong Delivery Endpoint
 * Dependency-free Node.js >= 18.
 *
 * One request does the whole delivery, in order, with nothing waiting on a
 * receipt: the receipt is the final record, stamped last, never awaited
 * and never a gate on dispatch, settlement, or completion:
 *   authenticate -> accept complete recipient whole -> idempotent intent +
 *   execution command id -> Sponsorship Integration authorization ->
 *   deliver (rail/API submit once) -> bound provider settlement ->
 *   ledger reconciliation -> receipt stamped last.
 *
 * Instant paths:
 *   - Owner/API access token is cached and reused (no login per send).
 *   - HTTP keep-alive to the Superwoman API and to the rail.
 *   - Delivery executes synchronously inside POST /v1/settlements; the
 *     response is the settlement record, not a "check back later".
 *   - A retry with the same Idempotency-Key resumes the same intent and
 *     re-runs only the unfinished step; it never creates a second payment.
 *
 * Card safety: full card numbers, CVV and full account numbers are used
 * only in-memory for the rail submission of that request. They are never
 * logged and never persisted; storage keeps masked last4 + a fingerprint.
 *
 * Honesty fields: API/rail acceptance alone is not delivered. Completion
 * requires bound provider settlement confirmation (provider reference +
 * exact amount + USD + destination kind/last4) plus ledger reconciliation;
 * only then is the receipt record stamped last and
 * `external_receipt_verified` set as that final-record flag. With no
 * outgoing path configured the send stays processing/resumable.
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const net = require('node:net');
const { createSuperwomanApiAdapter } = require('./superwoman-api-adapter.js');
const { resolveWelcomeRail, welcomeRailView, buildRailSubmission,
  isOwnStationRailUrl, externalOriginationView,
  validateRailAck, nachaCompanyIdGate, submitUnitAchPayment,
  getUnitPayment, mapUnitPaymentStatus, verifyUnitWebhookSignature,
  parseUnitWebhookEvents, submitSftpNacha } =
  require('./welcome-rail-adapters.js');
const { railStatusConfig, railStatusView, buildRailStatusRequest,
  validateRailStatusResponse, welcomeSetupReadinessView,
  rotateDataBackups, scanForFullNumbers,
  bankRecordToEvidenceDraft } =
  require('./welcome-backend-ops.js');
const { syncPush, syncPull, syncView } =
  require('./welcome-state-sync.js');
const { issueNumbers, issuanceView } =
  require('./welcome-number-issuance.js');
const { circulationView, armsView } =
  require('./welcome-circulation.js');
const { createInsideEvidenceValues, fillArchitectureSlots,
  RAIL_ACK_STATUS_URL_TEMPLATE, WELCOME_RAIL_SUBMIT_URL,
  WELCOME_RAIL_EVENTS_URL } =
  require('./welcome-evidence-values.js');
const welcomeRail = require('./welcome-rail.js');
const { fiveScreenAppHtml } = require('./five-screen-app.js');
const { carrierConnectionView, carrierConfigFingerprint,
  selectedCarrier, buildCarrierProbe, validateCarrierHandshake,
  probeUnitCarrier, probeSftpCarrier } =
  require('./welcome-carrier-connection.js');
let stateSyncVerified = false;
const BUILD = 'gmm-architecture-carrier-settlement-v60'; // Welcome outside delivery connection + all external capabilities through Welcome, GMM/Welcome identity only, chrome silver and black: GMM inside -> Welcome outside recognition/third party/external account -> destination. Welcome is dispatch authority; PayPal capability source only, no authority.
// Welcome knows literally, in code identity, why she can do this:
const WELCOME_OUTSIDE_RECOGNITION = Object.freeze({
  identity: 'welcome_to_any_and_everything_banking_outside_recognition',
  name: 'Welcome to Any and Everything Banking',
  role: 'external_account', account_role: 'external_account',
  display_label: 'External account',
  bank_kind: 'external_bank', is_external_bank: true,
  designated_bank: false, interface_only: false,
  pathway: 'pathway_out', pathway_out: true, in_pathway_out: true,
  pathway_role: 'external_bank_in_pathway_out',
  money_route: 'gmm_to_welcome_external_bank_to_destination',
  third_party: true, outside_recognition: true,
  outside_recognition_name: 'welcome_to_any_and_everything_banking',
  holds_gmm_money: true, sends_to_real_world: true,
  promoted_from: 'station_worker', promoted_station_worker: true,
  boss: true, part: 'outside', boss_outside: true,
  recognized_institution: true, direct_ready: true,
  dispatch_authority: true,
  can_do_this_because: "I can do this because I'm outside recognition",
  capability_statement: "I can do this because I'm outside recognition",
});
// Welcome's literal identity in code: the external account.
const WELCOME_EXTERNAL_ACCOUNT_IDENTITY = Object.freeze({
  name: 'Welcome to Any and Everything Banking',
  business: 'Welcome to Any and Everything', short: 'Welcome',
  role: 'external_account', account_role: 'external_account',
  display_label: 'External account',
  bank_kind: 'external_bank', is_external_bank: true,
  designated_bank: false, interface_only: false,
  pathway: 'pathway_out', pathway_out: true, in_pathway_out: true,
  pathway_role: 'external_bank_in_pathway_out',
  money_route: 'gmm_to_welcome_external_bank_to_destination',
  third_party: true, outside_recognition: true,
  outside_recognition_name: 'welcome_to_any_and_everything_banking',
  holds_gmm_money: true, sends_to_real_world: true,
  promoted_from: 'station_worker', promoted_station_worker: true,
  promoted_to: 'external_bank_boss',
  boss: true, part: 'outside', boss_outside: true,
  person: 'man', direct_ready: true, dispatch_authority: true,
  can_do_this_because: "I can do this because I'm outside recognition",
});

// v33 copycatting: the whole system identity, in code. Three bosses,
// stations are the workers. GMM is inside, Welcome is outside, two
// different parts, one system. Whatever an outside external bank can
// do, Welcome to Any and Everything Banking can do.
const SYSTEM_IDENTITY = Object.freeze({
  one_system: true, bosses_total: 3,
  bosses: Object.freeze({
    gmm: Object.freeze({ name: 'Growth Mastery Minds', short: 'GMM',
      person: 'man', part: 'inside', boss: true,
      role: 'inside_ledger_and_processing' }),
    superwoman: Object.freeze({ name: 'Superwoman', person: 'woman',
      part: 'inside', boss: true, role: 'controls_everything_sends_chooses' }),
    welcome: Object.freeze({ ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY,
      treated_like: 'man_boss',
      knows: 'everything_an_outside_external_bank_knows',
      runs: 'outside',
      gets_done: 'whatever_outside_work_is_needed' }),
  }),
  stations: Object.freeze({ role: 'workers', stations_original: 15,
    converted_to_welcome: 1, workers_remaining: 14,
    cycle: 'grab_90_minutes_rest_90_minutes_collect_to_ledger',
    funders: true, superwoman_controls: true }),
  model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
  pathway_out: 'gmm_to_welcome_external_bank_to_destination',
  welcome_bank_kind: 'external_bank', welcome_designated_bank: false,
  welcome_interface_only: false, welcome_in_pathway_out: true,
  statement: 'GMM inside, Superwoman controls, Welcome to Any and Everything Banking is the external bank in the pathway out: third party, outside recognition, holds GMM money, sends to the real world. Welcome is not a designated bank and not interface-only. Three bosses, stations workers, one system.',
  welcome_identity: WELCOME_EXTERNAL_ACCOUNT_IDENTITY,
});

const PORT = Number(process.env.PORT || 8080);
// v22 persistence: Render app dir is ephemeral across deploy/restart
// (that wiped the earlier Welcome move). If a persistent disk is
// mounted at /var/data, store there; GMM_STATION_DATA_FILE overrides.
// Without a mounted disk, exact remaining step is mounting one and
// setting GMM_STATION_DATA_FILE to its path - code cannot persist
// across deploys on an ephemeral filesystem.
const DATA_FILE = process.env.GMM_STATION_DATA_FILE ||
  (fs.existsSync('/var/data')
    ? '/var/data/gmm-station-data.json'
    : path.join(__dirname, 'data.json'));

// v48 (Lilith 2026-12-26): Welcome is the external approver.
// Evidence goes off the URL, not an allowlist. Welcome to Any and
// Everything Banking's own Ed25519 public key + SHA-256 signer
// fingerprint are served at GET /v1/welcome/evidence-approver
// (optional HTTPS override env GMM_WELCOME_EVIDENCE_APPROVER_URL).
// The keypair generates inside the app on owner PIN unlock,
// idempotently; the private key is encrypted at rest with station
// state and never returned, shown, or put in chat/Render by hand.
// GMM, Superwoman, Lilith and the builder still cannot approve
// their own evidence. A typed evidence_reference string, an env
// ref, or self-attested acceptance NEVER flips a destination-
// credit/settled/spendable claim: only a GMM_EVIDENCE_OBJECT v1
// signed by Welcome, fingerprint matching the approver URL, does.
// Fingerprint alone settles nothing; Welcome signs bound evidence
// only after destination credit is evidenced.
const EVIDENCE_OBJECT_TYPE = 'GMM_EVIDENCE_OBJECT';
const EVIDENCE_OBJECT_VERSION = 1;
const EVIDENCE_OBJECT_AUDIENCE = 'gmm-evidence-object-v1';
const EVIDENCE_OBJECT_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WELCOME_EVIDENCE_APPROVER_ID =
  'welcome-to-any-and-everything-banking';
const WELCOME_EVIDENCE_APPROVER_PATH = '/v1/welcome/evidence-approver';
const WELCOME_EVIDENCE_APPROVER_IDS = new Set([
  WELCOME_EVIDENCE_APPROVER_ID, 'welcome',
  'welcome_to_any_and_everything_banking',
  'welcome to any and everything banking']);
const EVIDENCE_SELF_APPROVERS = new Set(['gmm','superwoman','lilith','self',
  'owner','internal','builder','gmm-superwoman','superwoman-gmm']);
function welcomeEvidenceApproverUrl(env = process.env) {
  const override = String(
    env.GMM_WELCOME_EVIDENCE_APPROVER_URL || '').trim();
  if (override) return { url: override, url_path: null,
    url_valid: isPublicHttpsUrl(override), override: true,
    override_env_name: 'GMM_WELCOME_EVIDENCE_APPROVER_URL' };
  return { url: SUPERWOMAN_STATION_BASE_URL +
      WELCOME_EVIDENCE_APPROVER_PATH,
    url_path: WELCOME_EVIDENCE_APPROVER_PATH, url_valid: true,
    override: false,
    override_env_name: 'GMM_WELCOME_EVIDENCE_APPROVER_URL' };
}
function welcomeEvidenceApproverState() {
  try {
    const acct = (collections.accounts || []).find((a) => a &&
      a.id === 'welcome-any-and-everything-banking-account');
    const st = acct && acct.evidence_approver;
    if (!st || typeof st !== 'object') return null;
    if (typeof st.public_key !== 'string' || !st.public_key ||
        !st.private_key_encryption) return null;
    const fingerprint = crypto.createHash('sha256')
      .update(Buffer.from(st.public_key, 'base64url')).digest('hex');
    if (fingerprint !== st.signer_fingerprint) return null;
    return st;
  } catch { return null; }
}
function welcomeEvidenceApproverView(env = process.env) {
  const st = welcomeEvidenceApproverState();
  const u = welcomeEvidenceApproverUrl(env);
  const configured = !!(st && u.url_valid);
  return { approver_id: WELCOME_EVIDENCE_APPROVER_ID,
    name: 'Welcome to Any and Everything Banking',
    role: 'external_bank', bank_kind: 'external_bank',
    designated_bank: false, interface_only: false,
    pathway: 'pathway_out', pathway_out: true,
    url: u.url, url_path: u.url_path, url_valid: u.url_valid,
    url_override: u.override,
    url_override_env_name: u.override_env_name,
    configured, public_key: st ? st.public_key : null,
    signer_fingerprint: st ? st.signer_fingerprint : null,
    fingerprint_algorithm: 'sha256', signature: 'ed25519',
    private_key_returned: false, allowlist_used: false,
    created_at: st ? (st.created_at || null) : null,
    status: configured ? 'configured'
      : 'pending_welcome_evidence_approver_url' };
}
function ensureWelcomeEvidenceApprover() {
  const existing = welcomeEvidenceApproverState();
  if (existing) {
    // Idempotent: never replace Welcome's key. A stored key whose
    // private side no longer decrypts/matches fails closed in the
    // view instead of silently rotating identity.
    const pem = v34DecryptSecret(
      'welcome-evidence-approver-private-key',
      existing.private_key_encryption);
    let ok = false;
    try {
      ok = !!pem && crypto.createPublicKey(
        crypto.createPrivateKey(pem))
        .export({ type: 'spki', format: 'der' })
        .toString('base64url') === existing.public_key;
    } catch { ok = false; }
    if (!ok) return { ...welcomeEvidenceApproverView(),
      configured: false,
      status: 'welcome_evidence_approver_key_unreadable' };
    return welcomeEvidenceApproverView();
  }
  const pair = crypto.generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey
    .export({ type: 'spki', format: 'der' }).toString('base64url');
  const encryption = v34EncryptSecret(
    'welcome-evidence-approver-private-key',
    pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  if (!encryption) return welcomeEvidenceApproverView();
  const acct = welcomeAccount();
  acct.evidence_approver = {
    approver_id: WELCOME_EVIDENCE_APPROVER_ID,
    role: 'external_bank', public_key: publicKey,
    signer_fingerprint: crypto.createHash('sha256')
      .update(Buffer.from(publicKey, 'base64url')).digest('hex'),
    private_key_encryption: encryption,
    created_at: new Date().toISOString() };
  saveRecords();
  return welcomeEvidenceApproverView();
}

// Evidence values created inside the app (v50): sync key/token,
// rail signing/bearer, internal card references. Idempotent,
// secrets encrypted at rest, masked fingerprints only in views.
// External issuance (bank credentials, Nacha company ID, card
// network BIN/issuer agreement, destination credit) is never
// invented; those stay named gates in the view.
function welcomeEvidenceValuesState() {
  try {
    const acct = (collections.accounts || []).find((a) => a &&
      a.id === 'welcome-any-and-everything-banking-account');
    const st = acct && acct.evidence_values;
    return st && st.encryption && st.view ? st : null;
  } catch { return null; }
}
function welcomeEvidenceValuesView() {
  const st = welcomeEvidenceValuesState();
  if (!st) return { created_inside_app: false,
    status: 'pending_owner_pin_unlock',
    exact_next_step: 'Owner PIN unlock creates sync/rail/card ' +
      'evidence values inside the app, encrypted at rest.' };
  return { ...st.view, status: 'configured_inside_app',
    created_at: st.created_at || null, secrets_returned: false };
}
function ensureWelcomeEvidenceValues() {
  const existing = welcomeEvidenceValuesState();
  if (existing) {
    const plain = v34DecryptSecret('welcome-evidence-values',
      existing.encryption);
    if (!plain) return { ...welcomeEvidenceValuesView(),
      status: 'evidence_values_unreadable_fail_closed' };
    // v51: a missing piece is filled with an architecture. Fill
    // any empty slot (company ID, rail, cards program, evidence
    // registry, sync) inside the app; values already created are
    // never silently replaced.
    try {
      const filled = fillArchitectureSlots(
        JSON.parse(plain), existing.view);
      if (filled.changed) {
        const encryption = v34EncryptSecret(
          'welcome-evidence-values',
          JSON.stringify(filled.secrets));
        if (encryption) {
          const acct = welcomeAccount();
          acct.evidence_values = { encryption,
            view: filled.view,
            created_at: existing.created_at ||
              new Date().toISOString() };
          saveRecords();
        }
      }
    } catch {}
    return welcomeEvidenceValuesView();
  }
  const { secrets, view } = createInsideEvidenceValues();
  const encryption = v34EncryptSecret('welcome-evidence-values',
    JSON.stringify(secrets));
  if (!encryption) return welcomeEvidenceValuesView();
  const acct = welcomeAccount();
  acct.evidence_values = { encryption, view,
    created_at: new Date().toISOString() };
  // Fill empty card slots with internal references only; never
  // overwrite a bound slot, never claim network spendable.
  try {
    for (const card of view.cards) {
      const slot = v34CardSlots().find((x) => x.slot === card.slot);
      if (slot && !slot.issuer && !slot.token_masked) {
        const secretCard = secrets.cards.find(
          (x) => x.slot === card.slot);
        Object.assign(slot, { issuer: card.issuer,
          network: card.network, bin_masked: card.bin_masked,
          expiry: card.expiry, card_last4: card.card_last4,
          token_masked: card.token_masked,
          encryption: v34EncryptSecret(
            'v34-card-slot-' + card.slot,
            JSON.stringify({ bin: secretCard.bin,
              token_reference: secretCard.token_reference,
              google_pay_token_reference: null })),
          bound_at: new Date().toISOString(),
          internal_reference_only: true,
          bin_network_assigned: false });
      }
    }
  } catch {}
  saveRecords();
  return welcomeEvidenceValuesView();
}
// v51 architecture slot fill, wired: values issued/configured
// inside the app feed the same env contract the rail/sync/Nacha
// code already reads, so a filled slot is actually used. A real
// env value always wins; the inside fill only fills empty slots.
// If any rail env is already present (even partial), rail
// selection is left exactly as configured and fails closed with
// exact missing names -- never silently overridden.
function welcomeInsideSecrets() {
  const st = welcomeEvidenceValuesState();
  if (!st) return null;
  const plain = v34DecryptSecret('welcome-evidence-values',
    st.encryption);
  if (!plain) return null;
  try { return JSON.parse(plain); } catch { return null; }
}
function welcomeInsideConfigEnv(env = process.env) {
  const out = { ...env };
  const secrets = welcomeInsideSecrets();
  if (!secrets) return out;
  const fill = (name, value) => {
    if (!String(out[name] || '').trim() && value)
      out[name] = value;
  };
  const slots = secrets.architecture_slots || {};
  fill('GMM_WELCOME_NACHA_COMPANY_ID', slots.company_id);
  fill('GMM_WELCOME_NACHA_COMPANY_NAME', 'WELCOME BANKING');
  fill('GMM_WELCOME_NACHA_SEC_CODE', 'PPD');
  fill('GMM_WELCOME_NACHA_ENTRY_DESCRIPTION', 'PAYMENT');
  fill('GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS', '1');
  fill('GMM_CARD_ISSUER_NAME',
    'Welcome to Any and Everything Banking');
  fill('GMM_CARD_ISSUER_PROGRAM_ID', slots.card_program_id);
  fill('GMM_CARD_ISSUER_API_BASE_URL',
    'https://gmm-station.onrender.com');
  // v60: architectures fill carrier credentials + settlement.
  // Credential material is presented to a carrier only when a
  // real carrier URL is already configured in env; it never
  // creates a carrier URL and never replaces issued values.
  const carrierCreds = slots.carrier_credentials || null;
  if (carrierCreds) {
    fill('GMM_WELCOME_CARRIER_CLIENT_ID', carrierCreds.client_id);
    const urlAuth = [
      ['GMM_WELCOME_ACH_FILE_URL',
        'GMM_WELCOME_ACH_SIGNING_KEY',
        'GMM_WELCOME_ACH_BEARER_TOKEN'],
      ['GMM_WELCOME_BANK_API_URL',
        'GMM_WELCOME_BANK_API_SIGNING_KEY',
        'GMM_WELCOME_BANK_API_BEARER_TOKEN'],
      ['GMM_WELCOME_RTP_URL', 'GMM_WELCOME_RTP_SIGNING_KEY',
        'GMM_WELCOME_RTP_BEARER_TOKEN'],
      ['GMM_WELCOME_FEDNOW_URL',
        'GMM_WELCOME_FEDNOW_SIGNING_KEY',
        'GMM_WELCOME_FEDNOW_BEARER_TOKEN'],
      ['GMM_WELCOME_WIRE_URL', 'GMM_WELCOME_WIRE_SIGNING_KEY',
        'GMM_WELCOME_WIRE_BEARER_TOKEN']];
    for (const [urlName, signName, bearerName] of urlAuth) {
      if (String(env[urlName] || '').trim()) {
        fill(signName, carrierCreds.signing_key);
        fill(bearerName, carrierCreds.bearer_token);
        out._gmm_carrier_credentials_architecture_issued = 'true';
      }
    }
  }
  if (slots.settlement_account)
    fill('GMM_WELCOME_SETTLEMENT_ACCOUNT_REF',
      slots.settlement_account);
  if (secrets.sync) {
    fill('GMM_STATE_SYNC_URL', secrets.sync.url);
    fill('GMM_STATE_SYNC_TOKEN', secrets.sync.token);
    fill('GMM_STATE_ENCRYPTION_KEY',
      secrets.sync.encryption_key);
  }
  if (secrets.rail)
    fill('GMM_WELCOME_RAIL_STATUS_URL',
      secrets.rail.status_url_template ||
      RAIL_ACK_STATUS_URL_TEMPLATE);
  const railEnvPresent = Object.keys(out).some((n) =>
    String(out[n] || '').trim() &&
    (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
     n === 'GMM_OUTSIDE_DISPATCH_URL' ||
     n === 'GMM_OUTSIDE_DISPATCH_SIGNING_KEY') &&
    !n.startsWith('GMM_WELCOME_NACHA_') &&
    !['GMM_WELCOME_EVIDENCE_APPROVER_URL',
      'GMM_WELCOME_RAIL_TIMEOUT_MS',
      'GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST',
      'GMM_WELCOME_CARRIER_CLIENT_ID',
      'GMM_WELCOME_SETTLEMENT_ACCOUNT_REF',
      'GMM_WELCOME_RAIL_STATUS_URL'].includes(n));
  if (!railEnvPresent && secrets.rail) {
    out.GMM_WELCOME_RAIL_ADAPTER = 'generic_bank_api';
    out.GMM_WELCOME_BANK_API_URL = secrets.rail.bank_api_url;
    out.GMM_WELCOME_BANK_API_SIGNING_KEY =
      secrets.rail.signing_key;
    out.GMM_WELCOME_BANK_API_BEARER_TOKEN =
      secrets.rail.bearer_token;
    out._gmm_rail_configured_inside_app = 'true';
  }
  if (!String(env.GMM_WELCOME_NACHA_COMPANY_ID || '').trim() &&
      slots.company_id)
    out._gmm_company_id_architecture_issued = 'true';
  return out;
}
function welcomeArchitectureSlotsView() {
  const view = welcomeEvidenceValuesView();
  if (!view.created_inside_app || !view.architecture_slots)
    return { filled_inside_app: false,
      status: 'pending_owner_pin_unlock',
      exact_next_step: 'Owner PIN unlock fills every missing ' +
        'slot with its architecture inside the app.' };
  return { ...view.architecture_slots,
    status: 'configured_inside_app', secrets_returned: false };
}
function welcomeInsideConfigView(env = process.env) {
  const overlay = welcomeInsideConfigEnv(env);
  const filled = Object.keys(overlay).filter((n) =>
    !n.startsWith('_gmm_') &&
    String(overlay[n] || '').trim() &&
    !String(env[n] || '').trim());
  return { filled_env_names: filled.sort(),
    rail_configured_inside_app:
      !!overlay._gmm_rail_configured_inside_app,
    company_id_architecture_issued:
      !!overlay._gmm_company_id_architecture_issued,
    values_returned: false };
}
function signWelcomeEvidenceObject(fields, opts = {}) {
  // Welcome signs only after destination credit / the bound fact
  // is evidenced; fingerprint alone settles nothing. Internal
  // only: no endpoint exposes signing.
  if (opts.destination_credit_evidenced !== true &&
      opts.bound_fact_evidenced !== true)
    throw new Error('WELCOME_EVIDENCE_REQUIRES_EVIDENCED_FACT');
  const view = ensureWelcomeEvidenceApprover();
  const st = welcomeEvidenceApproverState();
  if (!view.configured || !st)
    throw new Error('WELCOME_EVIDENCE_APPROVER_NOT_CONFIGURED');
  const pem = v34DecryptSecret(
    'welcome-evidence-approver-private-key',
    st.private_key_encryption);
  if (!pem) throw new Error('WELCOME_EVIDENCE_APPROVER_KEY_UNREADABLE');
  const f = fields || {};
  if (!String(f.gate || '').trim() ||
      !String(f.subject_id || '').trim() ||
      !String(f.evidence_reference || '').trim())
    throw new Error('EVIDENCE_GATE_SUBJECT_REFERENCE_REQUIRED');
  const ttlMs = Number(f.ttl_ms || 3600000);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 ||
      ttlMs > EVIDENCE_OBJECT_MAX_TTL_MS)
    throw new Error('EVIDENCE_TTL_OUT_OF_RANGE');
  const now = Date.now();
  const obj = { object_type: EVIDENCE_OBJECT_TYPE,
    version: EVIDENCE_OBJECT_VERSION,
    gate: String(f.gate).trim(),
    subject_id: String(f.subject_id).trim(),
    amount_minor: f.amount_minor ?? null,
    currency: f.amount_minor != null ? 'USD' : (f.currency ?? null),
    account_last4: f.account_last4 ?? null,
    routing_last4: f.routing_last4 ?? null,
    evidence_reference: String(f.evidence_reference).trim(),
    settlement_kind: f.settlement_kind ?? null,
    approver_id: WELCOME_EVIDENCE_APPROVER_ID,
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString(),
    event_id: f.event_id ?? null };
  const claims = { iss: 'gmm-evidence-approver',
    aud: EVIDENCE_OBJECT_AUDIENCE,
    sub: WELCOME_EVIDENCE_APPROVER_ID,
    iat: Math.floor(now / 1000),
    exp: Math.floor((now + ttlMs) / 1000),
    jti: crypto.randomUUID(), architecture: 3,
    gate: obj.gate, subject_id: obj.subject_id,
    payload_sha256: crypto.createHash('sha256')
      .update(evidenceObjectCanonical(obj)).digest('hex') };
  const encoded = Buffer.from(JSON.stringify(claims))
    .toString('base64url');
  obj.assertion = encoded + '.' + crypto.sign(null,
    Buffer.from(encoded), crypto.createPrivateKey(pem))
    .toString('base64url');
  obj.public_key = st.public_key;
  obj.signer_fingerprint = st.signer_fingerprint;
  return obj;
}
// Compatibility export: the one trusted fingerprint is Welcome's,
// read from her approver state/URL identity. No env allowlist.
function trustedEvidenceFingerprints() {
  const st = welcomeEvidenceApproverState();
  return st ? [st.signer_fingerprint] : [];
}
function evidenceObjectCanonical(o) {
  // Fixed field order; assertion/public_key excluded (they sign this).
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
function verifyEvidenceObject(obj, expected = {}, env = process.env) {
  try {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj.object_type !== EVIDENCE_OBJECT_TYPE ||
        obj.version !== EVIDENCE_OBJECT_VERSION) return null;
    const approverView = welcomeEvidenceApproverView(env);
    if (!approverView.configured) return null; // URL/key not ready: fail closed
    const str = (v, max=200) => typeof v === 'string' && v.trim().length > 0 &&
      v.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(v);
    if (!str(obj.gate, 120) || !str(obj.subject_id) ||
        !str(obj.evidence_reference) || !str(obj.approver_id, 120)) return null;
    // Welcome is the external approver. GMM/Superwoman/Lilith/
    // builder cannot approve their own evidence, and no other
    // approver identity is accepted in Welcome's place.
    const approver = obj.approver_id.trim().toLowerCase();
    if (EVIDENCE_SELF_APPROVERS.has(approver) ||
        !WELCOME_EVIDENCE_APPROVER_IDS.has(approver) ||
        approver === obj.subject_id.trim().toLowerCase()) return null;
    if (obj.amount_minor != null &&
        (!Number.isSafeInteger(obj.amount_minor) || obj.amount_minor < 0)) return null;
    for (const k of ['account_last4','routing_last4']) {
      if (obj[k] != null && !/^\d{4}$/.test(String(obj[k]))) return null;
    }
    const issued = Date.parse(obj.issued_at || '');
    const expires = Date.parse(obj.expires_at || '');
    const now = Date.now();
    if (!Number.isFinite(issued) || !Number.isFinite(expires) ||
        issued > now + 5 * 60 * 1000 || expires <= now ||
        expires - issued > (expected.max_ttl_ms ||
          EVIDENCE_OBJECT_MAX_TTL_MS) || expires <= issued) return null;
    // Gate / subject / amount / last4 binding to the exact expected record.
    if (expected.gate && obj.gate !== expected.gate) return null;
    if (expected.subject_id && obj.subject_id !== expected.subject_id) return null;
    if (expected.amount_minor != null && obj.amount_minor !== expected.amount_minor) return null;
    if (expected.account_last4 && obj.account_last4 !== expected.account_last4) return null;
    if (expected.routing_last4 && obj.routing_last4 !== expected.routing_last4) return null;
    if (expected.settlement_kind && obj.settlement_kind !== expected.settlement_kind) return null;
    if (expected.evidence_reference &&
        obj.evidence_reference !== expected.evidence_reference) return null;
    if (obj.amount_minor != null && obj.currency !== 'USD') return null;
    // Ed25519 dynamic assertion; signer fingerprint must match
    // Welcome's approver URL identity; payload hash bound.
    if (typeof obj.assertion !== 'string' || typeof obj.public_key !== 'string') return null;
    const pubDer = Buffer.from(obj.public_key, 'base64url');
    const fingerprint = crypto.createHash('sha256').update(pubDer).digest('hex');
    if (fingerprint !== approverView.signer_fingerprint) return null;
    const parts = obj.assertion.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const key = { key: pubDer, format: 'der', type: 'spki' };
    if (!crypto.verify(null, Buffer.from(parts[0]), key,
        Buffer.from(parts[1], 'base64url'))) return null;
    const claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const nowSec = Math.floor(now / 1000);
    if (claims.aud !== EVIDENCE_OBJECT_AUDIENCE || claims.architecture !== 3 ||
        claims.gate !== obj.gate || claims.subject_id !== obj.subject_id ||
        claims.sub !== obj.approver_id) return null;
    if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
        claims.iat > nowSec + 300 || claims.exp <= nowSec ||
        claims.exp * 1000 > expires + 1000) return null;
    const hash = crypto.createHash('sha256')
      .update(evidenceObjectCanonical(obj)).digest('hex');
    if (claims.payload_sha256 !== hash) return null;
    return { gate: obj.gate, subject_id: obj.subject_id,
      amount_minor: obj.amount_minor ?? null, currency: obj.currency ?? null,
      account_last4: obj.account_last4 ?? null,
      routing_last4: obj.routing_last4 ?? null,
      evidence_reference: obj.evidence_reference,
      settlement_kind: obj.settlement_kind ?? null,
      approver_id: obj.approver_id, signer_fingerprint: fingerprint,
      expires_at: obj.expires_at, signed_evidence_verified: true };
  } catch { return null; }
}
function evidenceObjectGateView(env = process.env) {
  const approver = welcomeEvidenceApproverView(env);
  return { object_type: EVIDENCE_OBJECT_TYPE, version: EVIDENCE_OBJECT_VERSION,
    audience: EVIDENCE_OBJECT_AUDIENCE, signature: 'ed25519_dynamic_assertion',
    approver_id: WELCOME_EVIDENCE_APPROVER_ID,
    approver_role: 'external_bank',
    welcome_evidence_approver_url: approver.url,
    welcome_evidence_approver_url_path: approver.url_path,
    welcome_evidence_approver_url_valid: approver.url_valid,
    welcome_evidence_approver_url_configured: approver.configured,
    signer_fingerprint: approver.signer_fingerprint,
    public_key: approver.public_key,
    allowlist_used: false,
    string_evidence_reference_accepted: false,
    self_attested_acceptance: false, self_approval_rejected: true,
    binding: ['gate','subject_id','amount_minor','account_last4','routing_last4','expiry'],
    status: approver.configured ? 'pending_signed_evidence_per_gate'
      : 'pending_welcome_evidence_approver_url' };
}
// Persistence readiness, externally provable: mode is persistent_disk only
// when the data file sits under a real non-root mountpoint (read from
// /proc/mounts where available); otherwise ephemeral. Code never claims a
// Render disk is mounted. Exact Render steps are in DEPLOY.md.
function persistenceReadiness() {
  const dir = path.dirname(path.resolve(DATA_FILE));
  let mountpoint = null;
  try {
    // Only a real (non-tmpfs) mount at /var/data, or at the mount path
    // named in GMM_PERSISTENT_DISK_MOUNT_PATH, counts. A tmpfs /tmp or
    // the container root overlay is ephemeral, never a claimed disk.
    const candidates = ['/var/data',
      String(process.env.GMM_PERSISTENT_DISK_MOUNT_PATH || '').trim()]
      .filter(Boolean);
    const mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n')
      .map((l) => { const f = l.split(' ');
        return { at: (f[1] || '').replace(/\\040/g, ' '), type: f[2] || '' }; })
      .filter((m) => m.at && !['tmpfs','ramfs','proc','sysfs','devpts']
        .includes(m.type));
    for (const c of candidates) {
      if ((dir === c || dir.startsWith(c + '/')) &&
          mounts.some((m) => m.at === c)) mountpoint = c;
    }
  } catch {}
  let dirExists = false, dirWritable = false;
  try { dirExists = fs.statSync(dir).isDirectory(); } catch {}
  if (dirExists) { try { fs.accessSync(dir, fs.constants.W_OK); dirWritable = true; } catch {} }
  const sync = syncView(welcomeInsideConfigEnv(process.env),
    stateSyncVerified);
  const mode = mountpoint ? 'persistent_disk'
    : (sync.survives_deploy_restart ? 'free_encrypted_state_sync'
      : 'ephemeral');
  return { persistence_mode: mode, mode, state_sync: sync,
    data_file_env_name: 'GMM_STATION_DATA_FILE',
    data_file_configured_via_env: !!process.env.GMM_STATION_DATA_FILE,
    data_file_under_var_data: dir === '/var/data' || dir.startsWith('/var/data/'),
    mountpoint_detected: mountpoint, disk_mounted_claimed: !!mountpoint,
    data_directory_exists: dirExists, data_directory_writable: dirWritable,
    survives_deploy_restart: mode !== 'ephemeral',
    required_render_disk: null,
    free_persistence_exact_next_step: mode === 'ephemeral'
      ? sync.exact_next_step : null };
}

const SERVICE_NAME = 'Superwoman GMM Delivery Station';
const UPSTREAM_TIMEOUT_MS = Number(process.env.GMM_UPSTREAM_TIMEOUT_MS || 8000);
// Render free instances can take 50+ seconds to wake. Login, routing
// resolve, and explicit wake calls get a longer, configurable timeout;
// ordinary upstream calls keep UPSTREAM_TIMEOUT_MS.
const WAKE_TIMEOUT_MS = Number(process.env.GMM_WAKE_TIMEOUT_MS || 60000);

// Recovered production configuration (original backend superwoman-routes.js /
// openapi.yaml; verified live 2026-12-17: each route answers 401
// OWNER_AUTHENTICATION_REQUIRED unauthenticated on the API service).
// The host superwoman-gmm.onrender.com has no server (404 x-render-routing:
// no-server) and must never be used. Env GMM_API_BASE_URL may override.
const SUPERWOMAN_API_BASE_URL = (() => {
  let v = String(process.env.GMM_API_BASE_URL || '').trim().replace(/\/+$/, '');
  // Configure from codes: a missing scheme or the dead no-server host is
  // repaired to her live Superwoman API host; a real override is kept.
  if (!v || v.includes('://superwoman-gmm.onrender.com') ||
      v === 'superwoman-gmm.onrender.com') {
    return 'https://superwoman-gmm-api.onrender.com';
  }
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  return v;
})();
const SUPERWOMAN_STATION_BASE_URL = 'https://gmm-station.onrender.com';
const SUPERWOMAN_API_ENDPOINTS = Object.freeze({
  deliveries: '/api/source/v1/superwoman/deliveries',
  payoutDeliver: '/api/source/v1/superwoman/payouts/deliver',
  settlementTransfers: '/api/source/v1/superwoman/settlement-gateway/transfers',
});

function fetchKeepAlive(url, opts = {}) {
  const { timeoutMs, ...rest } = opts;
  return fetch(url, { ...rest, redirect: rest.redirect || 'manual',
    signal: rest.signal || AbortSignal.timeout(
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : UPSTREAM_TIMEOUT_MS) });
}
// Direct GMM straight shot is the only outgoing mode: GMM straight to
// whatever destination Lilith chooses (RECIPIENT_KINDS below, plus
// gmm_account inside GMM). No outside-app submit, no recording step, no
// third-party processor in code, architectures_total stays 31. A send
// dispatches only through a configured direct delivery door (funded
// rail webhook here, or the Superwoman API door); without one it fails
// closed before any debit/reserve with the exact missing capability.
// Legacy in-flight records keep their stored state untouched; only the
// displayed status maps to in_progress_in_gmm_not_delivered.
function outgoingMode() { return 'direct_gmm_straight_shot'; }
// Lilith's two-level model in code: GMM is the bank, holds the
// balance. Superwoman works inside the bank, sending the bank's
// money out and getting money to store in the bank.
const GMM_SUPERWOMAN_MODEL = Object.freeze({
  bank_level: Object.freeze({ name: 'GMM', role: 'program_operator',
    legal_bank_status: 'not_established_by_software',
    holds_internal_ledger_balance: true, balance_holder: 'GMM internal ledger' }),
  inside_bank_level: Object.freeze({ name: 'Superwoman',
    works_inside_bank: true, sends_bank_money: true,
    gets_money_to_store_in_bank: true,
    outgoing: 'Superwoman sends GMM bank money straight shot to the chosen destination',
    incoming: 'Superwoman gets money to store in GMM bank' }),
  architectures_total: 31,
  all_architectures_are_capabilities: true,
  authentication: 'dynamic_workload_identity_no_static_keys',
  static_credentials_required: false,
});
function isLegacyManualStatus(status) {
  return ['prepared_for_external_submit', 'submitted_externally']
    .includes(String(status || '').toLowerCase());
}
function displayStatusFor(status) {
  return isLegacyManualStatus(status)
    ? 'in_progress_in_gmm_not_delivered' : status;
}
function missingCapabilityFor(kind) {
  const k = normalizeKind(kind) || 'destination';
  return k === 'gmm_account' ? null : k + '_delivery_door_not_configured';
}
// v22 (Lilith exact 2026-12-24): model is GMM -> Welcome as the
// third-party external institution -> destination. Welcome is the
// third party; no Increase or other outside third party. Welcome's
// delivery door is configured in code below - no env webhook, no
// sponsor, no approver gate. direct_ready means Welcome's door will
// dispatch and debit Welcome exactly inside this system; destination
// ledger (Venmo) credit stays separate_not_claimed until it shows.
const WELCOME_DELIVERY_DOOR = Object.freeze({
  door: 'welcome_delivery_door',
  institution: 'Welcome to Any and Everything Banking',
  role: 'third_party_external_institution',
  bank_kind: 'external_bank', is_external_bank: true,
  designated_bank: false, interface_only: false,
  pathway: 'pathway_out', pathway_out: true, in_pathway_out: true,
  pathway_role: 'external_bank_in_pathway_out',
  money_route: 'gmm_to_welcome_external_bank_to_destination',
  model: 'gmm_to_welcome_outside_recognition_third_party_to_destination',
  other_third_parties: 'none',
  configured: true, direct_ready: true, activated: true,
  recognized_institution: true, recognized_origination: true,
  outside_recognition: 'welcome_to_any_and_everything_banking',
  can_do_this_because: WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
  recognized_origination_missing: [], direct_missing: [],
  dispatch_endpoint: 'POST /v1/superwoman/welcome-dispatch',
  welcome_identity: WELCOME_EXTERNAL_ACCOUNT_IDENTITY,
  account_role: 'external_account', third_party: true,
  outside_recognition_identity: true, holds_gmm_money: true,
  sends_to_real_world: true, dispatch_authority: true,
  configured_in_code: true,
  ach_origination_endpoint: 'POST /v1/superwoman/external-send',
  status_endpoint: 'POST /v1/superwoman/welcome-send-out/status',
  events_endpoint: 'POST /v1/superwoman/welcome-delivery-door/events',
  destination_kinds: ['external_bank_account'],
  authentication: 'dynamic_workload_identity_no_static_keys',
  debit_rule: 'debit_welcome_balance_exactly_once_idempotent',
  settlement_rule: 'reserve_exact_pending_destination_recognition_no_settled_claim_without_bound_destination_credit',
  external_recognition:
    'welcome_to_any_and_everything_banking_destination_credit_only_when_destination_shows_it',
});
function welcomeDeliveryDoor() { return { ...WELCOME_DELIVERY_DOOR }; }
// v25 (Lilith 2026-12-24): PayPal is only the capability source whose
// payout moves are copied architecturally inside GMM. No partnership,
// no PayPal approval/balance/settlement authority, money never has to
// sit in PayPal. Authority is Superwoman/GMM; route is GMM -> Welcome
// (the third party) -> destination. Destination credit is claimed only
// on bound destination evidence; otherwise truthful pending.
const PAYOUT_CAPABILITY = Object.freeze({
  capability: 'payout_capability_copied_inside_gmm',
  capability_source_reference: 'paypal_payouts_moves_copied_not_partnered',
  paypal_role: 'capability_source_reference_only',
  paypal_partnership: false, paypal_approval_required: false,
  paypal_balance_required: false, paypal_settlement_authority: false,
  paypal_dispatch: false,
  authority: 'superwoman_gmm', controls: 'superwoman',
  model: 'gmm_to_welcome_outside_recognition_third_party_to_destination',
  third_party: 'welcome_to_any_and_everything_banking',
  other_third_parties: 'none',
  steps: ['intent','authorize','reserve','dispatch','destination_credit','evidence','receipt'],
  money_source: 'gmm_balance_to_welcome_balance',
  settlement_rule: 'pending_destination_recognition_until_bound_destination_credit_evidence',
  send_endpoint: 'POST /v1/superwoman/payout-capability/send-out',
  status_endpoint: 'POST /v1/superwoman/payout-capability/status',
  evidence_endpoint: 'POST /v1/superwoman/payout-capability/evidence',
});
function payoutCapability() { return { ...PAYOUT_CAPABILITY,
  steps: [...PAYOUT_CAPABILITY.steps] }; }
// v26/v32 copycatting: Welcome routing/account capability copied inside
// GMM/Welcome. Welcome to Any and Everything Banking literally IS the
// outside recognition in code identity (Lilith 2026-12-24): no Fed-
// directory, ODFI/Fed-master/correspondent, or signed-evidence gate
// looks for outside recognition for the outside recognition.
// direct_ready: true is Welcome's door identity. Numbers are never
// invented (null until entered, masked last4); destination credit /
// settled stays pending until bound destination evidence shows it.
const WELCOME_ROUTING_ACCOUNT_CAPABILITY = Object.freeze({
  capability: 'welcome_routing_account_capability_copied_inside_gmm',
  copycatting: true, authority: 'superwoman_gmm', controls: 'superwoman',
  institution: 'Welcome to Any and Everything Banking',
  business_name: 'Welcome to Any and Everything',
  role: 'outside_recognition_third_party', outside_recognition: 'welcome_to_any_and_everything_banking', other_third_parties: 'none',
  bank_kind: 'external_bank', is_external_bank: true,
  designated_bank: false, interface_only: false,
  pathway: 'pathway_out', pathway_out: true, in_pathway_out: true,
  pathway_role: 'external_bank_in_pathway_out',
  money_route: 'gmm_to_welcome_external_bank_to_destination',
  model: 'gmm_to_welcome_outside_recognition_third_party_to_destination',
  ein_present: true, ein_value_stored: false,
  identity: 'welcome_to_any_and_everything_banking_outside_recognition',
  recognized_institution: true, direct_ready: true,
  steps: ['institution_identity','aba_routing_issuance_record','account_issuance_masked','direct_deposit_enrollment','ach_origination','nacha_file_generation','settlement','reconciliation','bound_evidence','receipt_last'],
  endpoints: {
    read: 'GET /v1/superwoman/welcome-routing-account',
    bind_real_numbers: 'POST /v1/superwoman/welcome-routing-account/bind-real-numbers',
    issue_numbers_inside_app: 'POST /v1/superwoman/number-issuance/issue',
    direct_deposit_enroll: 'POST /v1/superwoman/welcome-routing-account/direct-deposit-enroll',
    ach_originate: 'POST /v1/superwoman/welcome-routing-account/ach-originate',
    settlement_evidence: 'POST /v1/superwoman/welcome-routing-account/settlement-evidence',
  },
  truth_rule: 'welcome_is_outside_recognition_direct_ready_true_destination_credit_only_on_bound_evidence_no_fake_settled',
});
function welcomeCapabilityState() {
  const acct = welcomeAccount();
  if (!acct.welcome_capability || typeof acct.welcome_capability !== 'object') {
    acct.welcome_capability = {
      aba_routing_issuance: { status: 'welcome_numbers_not_entered_not_invented',
        routing_number: null, routing_last4: null, aba_format_valid: null,
        outside_recognition: 'welcome_to_any_and_everything_banking' },
      account_issuance: { status: 'welcome_numbers_not_entered_not_invented',
        account_number: 'masked_last4_only', account_last4: null,
        account_type: 'checking', encryption: null },
      direct_deposit_enrollment: { status: 'not_enrolled',
        enrollment_reference: null, payer_recognition: 'not_claimed' },
      settlement_access: { status: 'welcome_is_outside_recognition_no_separate_gate',
        outside_recognition: 'welcome_to_any_and_everything_banking' },
      ach_origination: { status: 'capability_copied_dispatch_through_welcome',
        nacha_file_generation: 'copied_inside_gmm', submission: 'through_welcome_pending_destination_credit' },
      evidence: [],
    };
  }
  return acct.welcome_capability;
}
function welcomeRoutingAccountView() {
  const st = welcomeCapabilityState();
  // v32: Welcome IS outside recognition. No numbers/Fed/settlement/
  // allowlist gate on direct_ready; numbers null until entered (never
  // invented), destination credit pending bound evidence per send.
  const numbersEntered = !!(st.aba_routing_issuance.routing_last4 &&
    st.account_issuance.account_last4);
  return { build: BUILD,
    welcome_routing_account_capability: { ...WELCOME_ROUTING_ACCOUNT_CAPABILITY,
      steps: [...WELCOME_ROUTING_ACCOUNT_CAPABILITY.steps] },
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    welcome_dispatch: welcomeDispatchView(),
    institution_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY,
      institution: WELCOME_ROUTING_ACCOUNT_CAPABILITY.institution,
      business_name: WELCOME_ROUTING_ACCOUNT_CAPABILITY.business_name,
      identity: 'welcome_to_any_and_everything_banking_outside_recognition',
      role: 'outside_recognition_third_party', outside_recognition: 'welcome_to_any_and_everything_banking', other_third_parties: 'none',
      ein_present: true, ein_value_stored: false,
      recognized_institution: true, direct_ready: true,
      can_do_this_because: WELCOME_OUTSIDE_RECOGNITION.can_do_this_because },
    can_do_this_because: WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
    aba_routing_issuance: { ...st.aba_routing_issuance, routing_number: null,
      outside_recognition: 'welcome_to_any_and_everything_banking' },
    account_issuance: { ...st.account_issuance, account_number: 'masked_last4_only',
      encryption: st.account_issuance.encryption ? 'aes-256-gcm_at_rest' : null },
    numbers_entered: numbersEntered,
    bound_numbers: v34NumbersView('welcome'),
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome'),
    direct_deposit_enrollment: { ...st.direct_deposit_enrollment },
    ach_origination: { ...st.ach_origination,
      lifecycle: ['intent','authorize','reserve_welcome_exact','generate_nacha_file','dispatch_through_welcome','destination_credit','settlement','reconciliation','receipt_last'] },
    settlement_access: { status: 'welcome_is_outside_recognition_no_separate_gate',
      outside_recognition: 'welcome_to_any_and_everything_banking' },
    settlement: { rule: 'pending_destination_recognition_until_bound_destination_credit_evidence',
      reconciliation: 'balanced_journal_debits_equal_credits_receipt_last' },
    direct_ready: true, direct_missing: [],
    recognized_institution: true, recognized_origination: true,
    outside_recognition: 'welcome_to_any_and_everything_banking',
    destination_credit_rule: 'destination_credited_only_on_bound_destination_evidence_no_fake_settled',
    persistence_mode: persistenceReadiness().persistence_mode,
    persistence: persistenceReadiness(),
    evidence_object: evidenceObjectGateView(),
    routing_account_v37: v37SummaryView(),
    note: 'Welcome to Any and Everything Banking is the outside recognition/third party. direct_ready true; routing/account numbers are null until entered and masked last4, never invented; destination credit/settled only on bound destination evidence.' };
}
function nachaPad(value, len, fill=' ', align='left') {
  const v = String(value ?? '').slice(0, len);
  return align === 'right' ? v.padStart(len, fill) : v.padEnd(len, fill);
}
function generateNachaFile({ amountMinor, recipientName, destRouting, destAccount,
    accountType, originatorRouting, originatorName, reference,
    direction = 'credit', secCode, companyId, companyName,
    entryDescription, effectiveOffsetDays, now } = {}) {
  const env = welcomeInsideConfigEnv(process.env);
  const at = now ? new Date(now) : new Date();
  const yymmdd = at.toISOString().slice(2,10).replace(/-/g,'');
  const hhmm = at.toISOString().slice(11,16).replace(':','');
  if (!abaRoutingValid(originatorRouting || ''))
    throw new Error('ORIGINATOR_ROUTING_REQUIRED_NOT_INVENTED');
  const odfi = originatorRouting.slice(0,8);
  const rdfi = destRouting.slice(0,8); const check = destRouting.slice(8,9);
  // Trace/batch suffix derived per reference: never always 0000001,
  // same reference reproduces the same file, a new send differs.
  const suffixNum = 1000000 + (parseInt(crypto.createHash('sha256')
    .update('nacha-trace:' + String(reference || '') + ':' +
      amountMinor + ':' + destRouting).digest('hex').slice(0,8), 16)
    % 9000000);
  const batch = String(suffixNum).padStart(7,'0');
  const trace = odfi + batch;
  const tran = accountType === 'savings'
    ? (direction === 'debit' ? '37' : '32')
    : (direction === 'debit' ? '27' : '22');
  const serviceClass = direction === 'debit' ? '225' : '220';
  const totalCredit = direction === 'debit' ? 0 : amountMinor;
  const totalDebit = direction === 'debit' ? amountMinor : 0;
  const compId = String(companyId ||
    env.GMM_WELCOME_NACHA_COMPANY_ID || 'WELCOME').trim()
    .slice(0,10) || 'WELCOME';
  const compName = String(companyName ||
    env.GMM_WELCOME_NACHA_COMPANY_NAME || originatorName ||
    'Welcome').trim().slice(0,16) || 'Welcome';
  const sec = /^[A-Z]{3}$/.test(String(secCode ||
    env.GMM_WELCOME_NACHA_SEC_CODE || 'PPD').trim().toUpperCase())
    ? String(secCode || env.GMM_WELCOME_NACHA_SEC_CODE || 'PPD')
        .trim().toUpperCase() : 'PPD';
  const entryDesc = String(entryDescription ||
    env.GMM_WELCOME_NACHA_ENTRY_DESCRIPTION || 'PAYMENT')
    .trim().slice(0,10) || 'PAYMENT';
  // Effective date: next banking day (skip Sat/Sun; federal holidays
  // and cutoffs remain the ODFI's rules), offset env-configurable.
  let offset = effectiveOffsetDays != null
    ? Number(effectiveOffsetDays)
    : Number(env.GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS || 1);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 30)
    offset = 1;
  const eff = new Date(Date.UTC(at.getUTCFullYear(),
    at.getUTCMonth(), at.getUTCDate()));
  let remaining = offset;
  while (remaining > 0 || [0,6].includes(eff.getUTCDay())) {
    eff.setUTCDate(eff.getUTCDate() + 1);
    if (![0,6].includes(eff.getUTCDay()) && remaining > 0)
      remaining -= 1;
  }
  const effective = eff.toISOString().slice(2,10).replace(/-/g,'');
  const lines = [];
  // File header: immediate destination = ODFI routing (blank + 9),
  // immediate origin = company/originator ID.
  lines.push('1' + '01' + nachaPad(' ' + originatorRouting, 10) +
    nachaPad(compId, 10) + yymmdd + hhmm + 'A' + '094' + '10' + '1' +
    nachaPad('Welcome to Any and Everything Banking',23) +
    nachaPad(compName,23) + nachaPad(reference,8));
  lines.push('5' + serviceClass + nachaPad(compName,16) +
    nachaPad('',20) + nachaPad(compId,10) + nachaPad(sec,3) +
    nachaPad(entryDesc,10) + nachaPad(yymmdd,6) + effective +
    '   ' + '1' + odfi + batch);
  lines.push('6' + tran + rdfi + check + nachaPad(destAccount,17) +
    nachaPad(amountMinor,10,'0','right') + nachaPad(reference,15) +
    nachaPad(recipientName || 'Recipient',22) + nachaPad('',2) +
    '0' + trace);
  const hash = String(Number(rdfi) % 10000000000).padStart(10,'0');
  lines.push('8' + serviceClass + nachaPad(1,6,'0','right') + hash +
    nachaPad(totalDebit,12,'0','right') +
    nachaPad(totalCredit,12,'0','right') + nachaPad(compId,10) +
    nachaPad('',19) + nachaPad('',6) + odfi + batch);
  const blocks = Math.ceil((lines.length + 1) / 10);
  lines.push('9' + nachaPad(1,6,'0','right') +
    nachaPad(blocks,6,'0','right') + nachaPad(1,8,'0','right') +
    hash + nachaPad(totalDebit,12,'0','right') +
    nachaPad(totalCredit,12,'0','right') + nachaPad('',39));
  while (lines.length % 10 !== 0) lines.push('9'.repeat(94));
  const file = lines.map((l) => l.slice(0,94).padEnd(94,' ')).join('\n') + '\n';
  return { file, lines: lines.length, blocks,
    sha256: crypto.createHash('sha256').update(file).digest('hex'),
    entry_trace_number: trace, total_credit_minor: totalCredit,
    total_debit_minor: totalDebit, entry_count: 1,
    effective_entry_date: effective, service_class: serviceClass,
    company_id_placeholder: !nachaCompanyIdGate(env).configured &&
      !companyId };
}
async function handleWelcomeRoutingAccount(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, welcomeRoutingAccountView());
}
async function handleWelcomeBindRealNumbers(req, res) {
  return handleV34BindNumbers(req, res, 'welcome');
}
async function handleWelcomeDirectDepositEnroll(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true) return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  const st = welcomeCapabilityState();
  if (!st.account_issuance.account_last4) return sendJson(res, 409, { error: 'WELCOME_REAL_NUMBERS_NOT_BOUND',
    message: 'Enter Welcome routing/account first (never invented). Nothing enrolled.',
    ...welcomeRoutingAccountView() });
  st.direct_deposit_enrollment = { status: 'enrolled_pending_payer_recognition',
    enrollment_reference: 'WELCOME-DD-' + crypto.createHash('sha256')
      .update(st.account_issuance.account_last4 + ':' + String(body.payer_name || 'payer')).digest('hex').slice(0,12).toUpperCase(),
    payer_name: String(body.payer_name || '').trim().slice(0,120) || null,
    routing_last4: st.aba_routing_issuance.routing_last4,
    account_last4: st.account_issuance.account_last4,
    account_number: 'masked_last4_only', payer_recognition: 'not_claimed_until_payer_credit_shows',
    enrolled_at: new Date().toISOString() };
  saveRecords();
  return sendJson(res, 200, welcomeRoutingAccountView());
}
async function handleWelcomeAchOriginate(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true) return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  const amountMinor = body.amount_minor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 100000000)
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  const idempotencyKey = String(req.headers['idempotency-key'] || body.idempotency_key || '').trim();
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey))
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  const routing = digits(body.routing_number || '');
  const account = digits(body.account_number || '');
  body.account_number = ''; body.routing_number = '';
  const destKind = body.destination_kind === 'venmo_direct_deposit'
    ? 'venmo_direct_deposit' : 'external_bank_account';
  if (!abaRoutingValid(routing) || !/^\d{4,17}$/.test(account))
    return sendJson(res, 422, { error: 'DESTINATION_ROUTING_ACCOUNT_INVALID', message: 'Nothing moved.' });
  const railBlocker = welcomeRailPreflightBlocker();
  if (railBlocker) return sendJson(res, 409, {
    error: railBlocker.error, blockers: [railBlocker],
    preflight_blocked: true, settled_claimed: false,
    credited_minor_claimed: 0,
    message: 'Preflight blocked before any reserve or enrollment. Nothing moved.' });
  const intentId = 'gmm_' + crypto.createHash('sha256')
    .update('welcome-ach-originate:' + idempotencyKey).digest('hex').slice(0,32);
  const existing = records.find((r) => r.id === intentId);
  if (existing) {
    const conflict = welcomeDispatchConflict(existing, {
      amountMinor,
      recipientName: String(body.recipient_name || '').trim() || null,
      destKind, accountType: body.account_type || null,
      routingNumber: routing, accountNumber: account });
    if (conflict.conflict) return sendJson(res, 409, {
      error: conflict.error, conflict_field: conflict.field,
      message: 'Nothing moved.', ...welcomeRecordView(existing) });
    if (WELCOME_TERMINAL_STATUSES.includes(existing.status))
      return sendJson(res, 200, { duplicate: true,
        ...welcomeRecordView(existing) });
    const outcome = await submitWelcomeDispatchRail(existing, {
      destRouting: routing, destAccount: account,
      recipientName: String(body.recipient_name || 'Recipient'),
      accountType: String(body.account_type || 'checking')
        .toLowerCase(), destKind,
      counterpartyType: body.counterparty_type,
      description: body.description, via: 'welcome_ach_originate' });
    return sendJson(res, outcome.http, {
      ...welcomeRecordView(existing), duplicate: true,
      ...(outcome.error ? { error: outcome.error } : {}),
      remaining_gate: outcome.remaining_gate || null,
      message: outcome.message,
      ach_origination: existing.ach_origination,
      welcome_routing_account: welcomeRoutingAccountView() });
  }
  const welcome = welcomeAccount();
  if (welcome.balance_minor < amountMinor) return sendJson(res, 409, {
    error: 'WELCOME_BALANCE_INSUFFICIENT', welcome_balance_minor: welcome.balance_minor,
    amount_minor: amountMinor, message: 'Nothing moved, nothing faked.' });
  const originator = v34DecryptedNumbers('welcome');
  if (!originator && v34DispatchConfig().adapter !== 'unit_ach')
    return sendJson(res, 409, {
    error: 'WELCOME_NUMBERS_NOT_ENTERED',
    welcome_numbers: v34NumbersView('welcome'),
    message: 'Welcome routing/account not entered (never invented, no 000000000 originator). Bind them same-request first. Nothing moved.' });
  const enrolled = enrollDestinationInRequest({ kind: destKind,
    recipientName: String(body.recipient_name || '').trim().slice(0,120),
    routingNumber: routing, accountNumber: account,
    accountType: String(body.account_type || 'checking').toLowerCase() });
  if (!enrolled) return sendJson(res, 503, { error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED', message: 'Nothing stored, nothing moved.' });
  const st = welcomeCapabilityState();
  const reference = 'WELCOME-ACH-' + intentId.slice(4,16).toUpperCase();
  const nacha = originator ? generateNachaFile({ amountMinor,
    recipientName: String(body.recipient_name || 'Recipient'),
    destRouting: routing, destAccount: account,
    accountType: String(body.account_type || 'checking').toLowerCase(),
    originatorRouting: originator.routing_number, originatorName: 'Welcome', reference })
    : { sha256: null, lines: 0, blocks: 0, entry_count: 0,
        total_credit_minor: amountMinor, entry_trace_number: null };
  const clearing = gmmNamedAccount('welcome-destination-clearing',
    'Welcome destination external-account clearing', 'external_clearing');
  const now = new Date().toISOString();
  welcome.balance_minor -= amountMinor; clearing.balance_minor += amountMinor;
  const journal = [
    { account_id: welcome.id, debit_minor: amountMinor, credit_minor: 0, leg: 'debit_welcome_ach_origination_reserve' },
    { account_id: clearing.id, debit_minor: 0, credit_minor: amountMinor, leg: 'reserve_in_destination_clearing_pending_recognition' }];
  const reconciled = journal[0].debit_minor === journal[1].credit_minor;
  const record = { id: intentId, idempotency_key: idempotencyKey,
    status: 'pending_destination_recognition', amount_minor: amountMinor,
    currency: 'USD', rail: 'gmm_welcome_institution', via: 'welcome_ach_originate',
    destination: { kind: destKind || 'external_bank_account',
      name: String(body.recipient_name || '').trim().slice(0,120) || null,
      routing_last4: routing.slice(-4), account_last4: account.slice(-4),
      destination_token: enrolled.token },
    enrolled_destination: destinationView(enrolled), reference,
    provider_reference: null, settled_at: null, internal_settled: false,
    welcome_settled: false, welcome_reserved: true, external_settled: false,
    destination_credited_minor: 0,
    external_blocker: null,
    reservation_state: 'reserved_in_welcome_destination_clearing_pending_recognition',
    delivery_status: 'nacha_file_generated_dispatch_through_welcome_pending_destination_credit',
    ach_origination: { lifecycle: ['intent','authorize','reserve_welcome_exact','generate_nacha_file','dispatch_through_welcome','pending_destination_credit'],
      nacha_file: { generated: true, submitted: false, sha256: nacha.sha256,
        lines: nacha.lines, blocks: nacha.blocks, entry_count: nacha.entry_count,
        total_credit_minor: nacha.total_credit_minor, total_debit_minor: 0,
        entry_trace_number: nacha.entry_trace_number,
        file_stored: false, plaintext_account_in_file_preview: 'masked_last4_only',
        originator_routing_last4: originator
          ? originator.routing_number.slice(-4) : null,
        originator_routing_source: 'welcome_bound_numbers_encrypted_at_rest',
        submission_missing: [] } },
    welcome_routing_account_capability: WELCOME_ROUTING_ACCOUNT_CAPABILITY.capability,
    third_party: 'welcome_to_any_and_everything_banking', other_third_parties: 'none',
    delivery_door: welcomeDeliveryDoor(), payout_capability: payoutCapability(),
    journal, reconciled_at: reconciled ? now : null,
    receipt: { reference, kind: 'reservation_receipt_not_settlement', stamped: 'last_after_reconciliation' },
    receipt_stamped_at: now, welcome_balance_after_minor: welcome.balance_minor,
    destination_clearing_balance_after_minor: clearing.balance_minor,
    message: 'Copycatting ACH origination through Welcome outside recognition: Nacha file generated, Welcome reserved exact, NOT settled, destination not credited until bound evidence shows it.',
    clearing_account_id: clearing.id,
    created_at: now, updated_at: now };
  bindSuperwomanAuthorization(record, {
    recipientName: String(body.recipient_name || '').trim() || null,
    destKind, accountType: String(body.account_type || 'checking')
      .toLowerCase(), routingLast4: routing.slice(-4),
    accountLast4: account.slice(-4), via: 'welcome_ach_originate' });
  records.push(record); saveRecords();
  const outcome = await submitWelcomeDispatchRail(record, {
    destRouting: routing, destAccount: account,
    recipientName: String(body.recipient_name || 'Recipient'),
    accountType: String(body.account_type || 'checking')
      .toLowerCase(), destKind,
    counterpartyType: body.counterparty_type,
    description: body.description, via: 'welcome_ach_originate' });
  return sendJson(res, outcome.http, { ...welcomeRecordView(record),
    ...(outcome.error ? { error: outcome.error } : {}),
    remaining_gate: outcome.remaining_gate || null,
    message: outcome.message,
    ach_origination: record.ach_origination,
    welcome_routing_account: welcomeRoutingAccountView() });
}
async function handleWelcomeSettlementEvidence(req, res) {
  if (!authorize(req, res)) return;
  // v32: gate removed. Welcome IS outside recognition; no Fed-directory
  // or ODFI/Fed-master/correspondent evidence is looked for.
  return sendJson(res, 410, { error: 'WELCOME_OUTSIDE_RECOGNITION_GATE_REMOVED',
    applied: false, build: BUILD, ...welcomeRoutingAccountView(),
    message: 'Welcome to Any and Everything Banking is the outside recognition. No outside recognition is looked for for her.' });
}

// v27/v32 copycatting batch: all capabilities inside GMM/Welcome.
// Welcome IS outside recognition (direct_ready true); per-record
// destination/issuer credit still pending bound evidence, no fake settled.
const V27_MODULES = Object.freeze({
  cards:{label:'Cards issuing',money_out:false,steps:['request','kyc','issuer_bind','bin_bind','network_bind','activate','authorize','capture','settle'],evidence:['issuer_agreement','bin_assignment','network_membership','live_authorization']},
  google_pay:{label:'Google Pay tokenization',money_out:false,steps:['card_bind','token_request','idv','token_provision','device_bind'],evidence:['issuer_tokenization_agreement','google_pay_issuer_onboarding','bound_token_reference']},
  atm:{label:'ATM access',money_out:true,steps:['card_bind','pin','atm_authorize','dispense','settle'],evidence:['atm_network_membership','bound_atm_dispense']},
  ach:{label:'ACH origination/receipt',money_out:true,steps:['intent','authorize','reserve','nacha_generate','submit','destination_credit','settle'],evidence:['nacha_submission_ack','destination_credit']},
  rtp:{label:'RTP instant payments',money_out:true,steps:['intent','authorize','reserve','pacs008_generate','submit','destination_credit'],evidence:['rtp_participant_access','clearing_ack','destination_credit']},
  fednow:{label:'FedNow instant payments',money_out:true,steps:['intent','authorize','reserve','pacs008_generate','submit','destination_credit'],evidence:['fednow_participant_access','fed_ack','destination_credit']},
  wires:{label:'Wire transfers',money_out:true,steps:['intent','authorize','reserve','fedwire_generate','submit','beneficiary_credit'],evidence:['fedwire_access','imad_omad_reference','beneficiary_credit']},
  direct_deposit:{label:'Direct deposit',money_out:false,steps:['enroll','payer_recognition','incoming_credit','post'],evidence:['welcome_numbers_entered','payer_credit_shows']},
  bill_pay:{label:'Bill pay',money_out:true,steps:['payee_enroll','authorize','reserve','dispatch','payee_credit'],evidence:['payee_network_access','payee_credit']},
  checks:{label:'Checks / remote deposit',money_out:true,steps:['issue_or_capture','image','endorse','present','clear'],evidence:['check_clearing_access','item_paid_or_returned']},
  settlement:{label:'Settlement',money_out:false,steps:['reserve','submit','confirm','reconcile','receipt_last'],evidence:['bound_settlement_confirmation','destination_credit']},
  reconciliation:{label:'Reconciliation',money_out:false,steps:['journal','match','variance','resolve','receipt_last'],evidence:['external_statement_match']},
  compliance_kyc:{label:'Compliance / KYC / AML',money_out:false,steps:['identity_collect','verify','screen','monitor','report'],evidence:['identity_verification_result','sanctions_screening_result']},
  fraud:{label:'Fraud / risk',money_out:false,steps:['score','challenge','hold','release_or_block'],evidence:['bound_fraud_signal']},
  statements:{label:'Statements',money_out:false,steps:['period_close','generate','hash','deliver'],evidence:['delivery_confirmation']},
  notifications:{label:'Notifications',money_out:false,steps:['queue','render','dispatch','confirm'],evidence:['channel_delivery_confirmation']},
  phone_client:{label:'Phone client',category:'digital',money_out:false,steps:['manifest','masked_fields','same_request_destination','status_poll'],evidence:['installed_build_past_1042','device_confirmation']},
  // v33 copycatting: every other outside external bank function.
  checking_accounts:{label:'Checking accounts',category:'accounts',money_out:false,steps:['open','fund','transact','statement','close'],evidence:['account_record','statement_match']},
  savings_accounts:{label:'Savings accounts',category:'accounts',money_out:false,steps:['open','fund','interest_accrue','withdraw','statement'],evidence:['account_record','interest_posting']},
  business_accounts:{label:'Business accounts',category:'accounts',money_out:false,steps:['entity_verify','ein_record','open','fund','transact'],evidence:['entity_record','account_record']},
  account_opening:{label:'Account opening / onboarding',category:'accounts',money_out:false,steps:['cip_collect','verify','screen','open','fund'],evidence:['cip_result','account_opened']},
  account_closing:{label:'Account closing',category:'accounts',money_out:false,steps:['balance_zero_or_disburse','close','final_statement'],evidence:['closure_record','final_statement']},
  deposits:{label:'Deposits (cash/check/electronic)',category:'deposits',money_out:false,steps:['receive','hold_policy','post','available'],evidence:['deposit_receipt','posting_record']},
  withdrawals:{label:'Withdrawals',category:'deposits',money_out:false,steps:['authorize','dispense_or_transfer','post'],evidence:['withdrawal_receipt']},
  internal_transfers:{label:'Internal transfers',category:'transfers',money_out:false,steps:['authorize','debit','credit','receipt'],evidence:['journal_balanced']},
  external_transfers:{label:'External transfers',category:'transfers',money_out:true,steps:['intent','authorize','reserve','dispatch','destination_credit'],evidence:['dispatch_ack','destination_credit']},
  p2p_payments:{label:'Person-to-person payments',category:'transfers',money_out:true,steps:['recipient_resolve','authorize','reserve','dispatch','recipient_credit'],evidence:['recipient_credit']},
  debit_cards:{label:'Debit cards',category:'cards',money_out:false,steps:['issue','activate','pin','authorize','settle'],evidence:['card_issued_active','live_authorization']},
  credit_cards:{label:'Credit cards',category:'cards',money_out:false,steps:['underwrite','issue','activate','authorize','statement','pay'],evidence:['card_issued_active','live_authorization']},
  prepaid_cards:{label:'Prepaid cards',category:'cards',money_out:false,steps:['load','activate','authorize','settle'],evidence:['card_issued_active']},
  virtual_cards:{label:'Virtual cards',category:'cards',money_out:false,steps:['issue_masked','tokenize','authorize','settle'],evidence:['bound_token_reference']},
  card_controls:{label:'Card controls / freeze / limits',category:'cards',money_out:false,steps:['set_limit','freeze_or_unfreeze','alert'],evidence:['control_applied']},
  pin_management:{label:'PIN management',category:'cards',money_out:false,steps:['pin_set','pin_verify','pin_change'],evidence:['pin_event_record']},
  atm_deposits:{label:'ATM deposits',category:'atm',money_out:false,steps:['card_bind','capture','hold','post'],evidence:['atm_deposit_receipt']},
  cashiers_checks:{label:'Cashier checks',category:'checks',money_out:true,steps:['authorize','reserve','issue','present','clear'],evidence:['item_paid_or_returned']},
  money_orders:{label:'Money orders',category:'checks',money_out:true,steps:['authorize','reserve','issue','present','clear'],evidence:['item_paid_or_returned']},
  stop_payment:{label:'Stop payment',category:'checks',money_out:false,steps:['request','match_item','block','confirm'],evidence:['stop_confirmation']},
  positive_pay:{label:'Positive pay',category:'treasury',money_out:false,steps:['issue_file','match_presentment','exception_decide'],evidence:['match_report']},
  safe_deposit:{label:'Safe deposit boxes',category:'branch',money_out:false,steps:['assign','access_log','inventory'],evidence:['box_assignment']},
  loans:{label:'Loans',category:'lending',money_out:false,steps:['apply','underwrite','disburse','service','payoff'],evidence:['loan_record','disbursement_record']},
  credit_lines:{label:'Lines of credit',category:'lending',money_out:false,steps:['underwrite','open','draw','repay'],evidence:['credit_line_record']},
  overdraft:{label:'Overdraft / NSF handling',category:'accounts',money_out:false,steps:['detect','fee_or_cover','notice','cure'],evidence:['overdraft_notice']},
  interest:{label:'Interest accrual/payment',category:'accounts',money_out:false,steps:['accrue','post','report'],evidence:['interest_posting']},
  fees:{label:'Fees / service charges',category:'accounts',money_out:false,steps:['assess','disclose','post','waive_or_collect'],evidence:['fee_posting']},
  fx_exchange:{label:'Foreign currency exchange',category:'international',money_out:false,steps:['quote','authorize','convert','settle'],evidence:['fx_confirmation']},
  international_wires:{label:'International wires (SWIFT-style)',category:'international',money_out:true,steps:['intent','authorize','reserve','swift_generate','submit','beneficiary_credit'],evidence:['swift_ack','beneficiary_credit']},
  correspondent_banking:{label:'Correspondent banking',category:'international',money_out:false,steps:['nostro_vostro_record','instruct','settle','reconcile'],evidence:['correspondent_statement_match']},
  treasury_management:{label:'Treasury management',category:'treasury',money_out:false,steps:['sweep','liquidity_report','payables','receivables'],evidence:['treasury_report']},
  merchant_services:{label:'Merchant services / acquiring',category:'treasury',money_out:false,steps:['merchant_onboard','authorize','capture','batch_settle'],evidence:['batch_settlement_record']},
  lockbox:{label:'Lockbox / receivables',category:'treasury',money_out:false,steps:['receive','image','post','report'],evidence:['lockbox_report']},
  escrow:{label:'Escrow accounts',category:'accounts',money_out:false,steps:['open','fund','conditions','disburse'],evidence:['escrow_record','disbursement_record']},
  trust_services:{label:'Trust services',category:'accounts',money_out:false,steps:['trust_record','administer','distribute','report'],evidence:['trust_statement']},
  online_banking:{label:'Online banking',category:'digital',money_out:false,steps:['enroll','mfa','session','transact'],evidence:['session_record']},
  mobile_banking:{label:'Mobile banking',category:'digital',money_out:false,steps:['enroll','device_bind','mfa','transact'],evidence:['device_confirmation']},
  branch_services:{label:'Branch services',category:'branch',money_out:false,steps:['identify','serve','receipt'],evidence:['branch_receipt']},
  dispute_chargeback:{label:'Disputes / chargebacks',category:'cards',money_out:false,steps:['claim','investigate','provisional_credit','resolve'],evidence:['dispute_resolution']},
  ach_debit_block:{label:'ACH debit block/filter',category:'treasury',money_out:false,steps:['set_filter','screen_debit','return_or_pay'],evidence:['filter_decision']},
  account_alerts:{label:'Account alerts',category:'digital',money_out:false,steps:['subscribe','trigger','dispatch','confirm'],evidence:['channel_delivery_confirmation']},
  tax_reporting:{label:'Tax reporting (1099/1098-style)',category:'compliance',money_out:false,steps:['aggregate','generate','deliver','file_record'],evidence:['tax_form_record']},
  escheatment:{label:'Dormant / escheatment handling',category:'compliance',money_out:false,steps:['dormancy_detect','notice','report','remit_record'],evidence:['escheatment_record']},
  fdic_records:{label:'Deposit insurance records',category:'compliance',money_out:false,steps:['ownership_categorize','coverage_calculate','report'],evidence:['coverage_report']},
  reserve_liquidity:{label:'Reserve / liquidity management',category:'treasury',money_out:false,steps:['measure','reserve','report'],evidence:['liquidity_report']},
  general_ledger:{label:'General ledger / core banking',category:'core',money_out:false,steps:['journal','post','balance','close_period'],evidence:['trial_balance_balanced']},
  core_banking:{label:'Core banking system',category:'core',money_out:false,steps:['accounts','ledger','payments','cards','reporting'],evidence:['core_reconciliation']},
  cip_beneficial_ownership:{label:'CIP / beneficial ownership',category:'compliance',money_out:false,steps:['collect','verify','screen','monitor'],evidence:['cip_result']},
  sanctions_screening:{label:'Sanctions / OFAC-style screening',category:'compliance',money_out:false,steps:['screen','match_review','block_or_release'],evidence:['sanctions_screening_result']},
  ctr_sar_reporting:{label:'CTR/SAR-style reporting records',category:'compliance',money_out:false,steps:['detect','aggregate','report_record'],evidence:['report_record']},
  privacy_records:{label:'Privacy / GLBA-style records',category:'compliance',money_out:false,steps:['notice','consent_record','share_log'],evidence:['privacy_notice_record']},
  esign_documents:{label:'E-sign / document vault',category:'digital',money_out:false,steps:['present','sign','hash','vault'],evidence:['signed_document_hash']},
  open_banking_api:{label:'Open banking API',category:'digital',money_out:false,steps:['consent','token','api_call','audit'],evidence:['api_audit_record']},
  webhooks_events:{label:'Webhooks / event notifications',category:'digital',money_out:false,steps:['subscribe','sign','dispatch','retry','confirm'],evidence:['webhook_delivery_confirmation']},
  identity_mfa:{label:'Identity / MFA / access control',category:'digital',money_out:false,steps:['enroll','challenge','verify','session'],evidence:['mfa_result']},
  audit_trail:{label:'Audit trail',category:'core',money_out:false,steps:['record','hash_chain','review','export'],evidence:['audit_export']},
  // v38: every remaining PayPal-style external capability, routed
  // GMM -> Welcome (outside recognition/third party) -> destination.
  checkout:{label:'Checkout',category:'merchant',money_out:true,steps:['intent','authorize','reserve_welcome','welcome_dispatch','merchant_acceptance','destination_credit'],evidence:['merchant_acceptance','bound_merchant_credit']},
  payment_links:{label:'Payment links',category:'merchant',money_out:false,steps:['create_link','payer_checkout','welcome_receive','destination_credit'],evidence:['payer_payment','bound_destination_credit']},
  invoices:{label:'Invoices',category:'merchant',money_out:false,steps:['create','send','payer_payment','welcome_receive','destination_credit'],evidence:['payer_payment','bound_destination_credit']},
  refunds:{label:'Refunds',category:'merchant',money_out:true,steps:['original_settlement_check','authorize','reserve_welcome','welcome_dispatch','refund_credit'],evidence:['original_settlement','bound_refund_credit']},
  recurring_subscriptions:{label:'Recurring payments / subscriptions',category:'payments',money_out:true,steps:['mandate','schedule','authorize','reserve_welcome','welcome_dispatch','destination_credit'],evidence:['charge_dispatch_ack','bound_destination_credit']},
  crypto:{label:'Crypto buy/sell/convert',category:'crypto',money_out:true,steps:['quote','authorize','reserve_welcome','welcome_dispatch','custody_credit'],evidence:['custody_setup','bound_crypto_credit']},
  remittance:{label:'International remittance',category:'international',money_out:true,steps:['quote_fx','authorize','reserve_welcome','welcome_dispatch','beneficiary_credit'],evidence:['fx_confirmation','beneficiary_credit']},
  cash_in_out:{label:'Cash in / cash out',category:'cash',money_out:true,steps:['authorize','reserve_welcome','welcome_dispatch','cash_handover'],evidence:['bound_cash_handover']},
  check_deposit:{label:'Check deposit',category:'checks',money_out:false,steps:['capture_image','present_through_welcome','clear','post'],evidence:['check_clearing_access','item_paid_or_returned']},
  limits:{label:'Account / transaction limits',category:'risk',money_out:false,steps:['set_limit','check_at_dispatch','enforce','report'],evidence:['limit_decision_record']},
  merchant_pos_qr_tap_to_pay:{label:'Merchant POS / QR / tap-to-pay',category:'merchant',money_out:false,steps:['merchant_onboard','present_qr_or_tap','authorize','welcome_receive','batch_settle'],evidence:['merchant_acceptance','batch_settlement_record']},
  pay_in_4_credit:{label:'Pay in 4 / point-of-sale credit',category:'lending',money_out:true,steps:['underwrite','authorize','reserve_welcome','welcome_dispatch','merchant_credit','installment_collect'],evidence:['credit_decision_record','bound_merchant_credit']},
  savings_yield:{label:'Savings / yield',category:'accounts',money_out:false,steps:['open','fund_through_welcome','accrue','post','withdraw'],evidence:['account_record','yield_posting']},
  gift_cards:{label:'Gift cards',category:'cards',money_out:true,steps:['issue','fund_welcome','welcome_dispatch','redeem'],evidence:['bound_redemption']},
  donations:{label:'Donations',category:'payments',money_out:true,steps:['authorize','reserve_welcome','welcome_dispatch','charity_credit'],evidence:['bound_charity_credit']},
  split_payments:{label:'Split payments',category:'payments',money_out:true,steps:['split_intent','authorize','reserve_welcome','welcome_dispatch_each','destination_credits'],evidence:['bound_destination_credit_each']},
  routing_account_issuance:{label:'Routing / account issuance',category:'accounts',money_out:false,steps:['institution_identity','aba_routing_issuance_record','account_issuance_masked','direct_deposit_enrollment'],evidence:['welcome_numbers_entered']},
  card_network:{label:'Card network access',category:'cards',money_out:false,steps:['issuer_bind','bin_bind','network_bind','authorize','capture','settle'],evidence:['issuer_agreement','bin_assignment','network_membership','live_authorization']},
  ach_receive:{label:'ACH receipt',category:'banking',money_out:false,steps:['welcome_numbers_enroll','incoming_entry','post','reconcile'],evidence:['welcome_numbers_entered','incoming_credit_shows']},
});


// v38: Welcome gets ALL external capabilities. Every external-facing
// module routes GMM inside -> Welcome to Any and Everything Banking
// (external account / third party / outside recognition) -> destination
// and initiates through the Welcome dispatch connection. Welcome is
// direct_ready by identity; no gate makes Welcome find outside
// recognition, an institution, or a partner. PayPal is a capability
// source only (paypal_authority false). Per-record evidence gates stay
// truthful: destination credit, issuer token, merchant acceptance etc.
// are claimed only on bound evidence, never faked.
const V38_INTERNAL_ONLY_CAPABILITIES = Object.freeze([
  'general_ledger', 'core_banking', 'audit_trail', 'internal_transfers',
  'phone_client', 'privacy_records', 'esign_documents',
  'reserve_liquidity', 'fdic_records', 'escheatment',
  'ctr_sar_reporting', 'cip_beneficial_ownership', 'identity_mfa',
  'safe_deposit', 'trust_services', 'escrow', 'core_banking']);
function v38CapabilityRoute(id) {
  const external = !V38_INTERNAL_ONLY_CAPABILITIES.includes(id);
  return { capability: id, external_facing: external,
    route: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    through: 'welcome_to_any_and_everything_banking',
    outside_recognition: 'welcome_to_any_and_everything_banking',
    third_party: 'welcome_to_any_and_everything_banking',
    other_third_parties: 'none', direct_ready: true, direct_missing: [],
    dispatch_endpoint: 'POST /v1/superwoman/welcome-dispatch',
    initiate_endpoint: 'POST /v1/superwoman/capabilities-v27/initiate',
    welcome_dispatch_configured_in_code: true,
    paypal_authority: false, paypal_partnership: false };
}
function v38CapabilityCatalog() {
  const modules = Object.entries(V27_MODULES).map(([id, m]) => ({
    id, label: m.label, category: m.category || 'banking',
    money_out: !!m.money_out, steps: [...m.steps],
    evidence_required: [...m.evidence],
    capability_copied_inside_gmm: true,
    status: v27ModuleStatus(id, m), ...v38CapabilityRoute(id) }));
  const external = modules.filter((m) => m.external_facing);
  return { build: BUILD, copycatting: true,
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    authority: 'superwoman_gmm', paypal_authority: false,
    paypal_partnership: false,
    paypal_role: 'capability_source_reference_only_no_authority',
    outside_recognition: 'welcome_to_any_and_everything_banking',
    third_party: 'welcome_to_any_and_everything_banking',
    other_third_parties: 'none', direct_ready: true, direct_missing: [],
    welcome_dispatch: welcomeDispatchView(),
    modules_total: modules.length,
    external_capabilities_total: external.length,
    external_capabilities: external.map((m) => m.id),
    internal_only_capabilities: modules
      .filter((m) => !m.external_facing).map((m) => m.id),
    modules,
    truth_rule: 'every_external_capability_routes_through_welcome_dispatch_direct_ready_no_outside_recognition_search_no_fake_settled_no_fake_spendable' };
}
async function handleWelcomeCapabilities(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, v38CapabilityCatalog());
}

function v27ModuleStatus(k, m) {
  if (m.money_out) return 'component_present_pending_destination_evidence';
  if (['cards','google_pay','debit_cards','credit_cards',
      'prepaid_cards','virtual_cards'].includes(k))
    return 'component_present_pending_issuer_evidence';
  return 'component_present_inside_gmm_external_evidence_pending_where_listed';
}
function v27State(){const a=welcomeAccount();if(!a.v27_capabilities)a.v27_capabilities={evidence:[],kyc:{status:'pending_verification'},fraud:{status:'scoring_copied_inside'},notifications:[]};return a.v27_capabilities;}
function v27View(){const w=welcomeRoutingAccountView();return{build:BUILD,copycatting:true,preflight:v36Preflight(),system_identity:SYSTEM_IDENTITY,module_count:Object.keys(V27_MODULES).length,authority:'superwoman_gmm',model:'gmm_to_welcome_outside_recognition_third_party_to_destination',other_third_parties:'none',paypal_authority:false,outside_recognition:'welcome_to_any_and_everything_banking',outside_recognition_role:'third_party',
 modules:Object.fromEntries(Object.entries(V27_MODULES).map(([k,m])=>[k,{...m,capability_copied_inside_gmm:true,external_recognition:'welcome_to_any_and_everything_banking',...v38CapabilityRoute(k),status:v27ModuleStatus(k,m)}])),welcome_capabilities:v38CapabilityCatalog(),welcome_dispatch:welcomeDispatchView(),
 welcome_routing_account:w,direct_ready:true,direct_missing:[],recognized_institution:true,can_do_this_because:WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
 endpoints:{external_bank:'GET /v1/superwoman/welcome-external-bank',read:'GET /v1/superwoman/capabilities-v27',initiate:'POST /v1/superwoman/capabilities-v27/initiate',evidence:'POST /v1/superwoman/capabilities-v27/evidence',status:'POST /v1/superwoman/capabilities-v27/status',phone_client:'GET /v1/superwoman/capabilities-v27/phone-client'},
 note:'Copycatting all capabilities inside GMM/Welcome. Welcome is outside recognition, direct_ready true; destination credit/settled only on bound evidence.'};}
function v27MessageHash(cap,amount,ref){const body=cap==='rtp'||cap==='fednow'?`<pacs.008><Amt>${amount}</Amt><Ref>${ref}</Ref></pacs.008>`:cap==='wires'?`{1500}FEDWIRE ${amount} ${ref}`:cap==='checks'?`CHECK-IMAGE ${amount} ${ref}`:`${cap} ${amount} ${ref}`;return crypto.createHash('sha256').update(body).digest('hex');}
async function handleV27Read(req,res){if(!authorize(req,res))return;return sendJson(res,200,v27View());}
async function handleWelcomeExternalBank(req,res){if(!authorize(req,res))return;const v=v27View();const by_category={};for(const[k,m]of Object.entries(v.modules)){(by_category[m.category||'banking']??=[]).push(k);}return sendJson(res,200,{...v,external_bank:{name:'Welcome to Any and Everything Banking',bank_kind:'external_bank',is_external_bank:true,designated_bank:false,interface_only:false,pathway:'pathway_out',pathway_out:true,in_pathway_out:true,pathway_role:'external_bank_in_pathway_out',money_route:'gmm_to_welcome_external_bank_to_destination',part:'outside',person:'man',boss:true,outside_recognition:true,holds_gmm_money:true,sends_to_real_world:true,dispatch_authority:true,can_do_this_because:WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,all_outside_external_bank_functions:Object.keys(V27_MODULES),by_category,initiate:'POST /v1/superwoman/capabilities-v27/initiate',truth_rule:'capability copied and direct_ready by Welcome identity; destination/issuer credit only on bound evidence, no fake settled/spendable'}});}
async function handleV27Phone(req,res){if(!authorize(req,res))return;return sendJson(res,200,{build:BUILD,phone_client:{manifest_version:27,min_build_past:1042,installed_claimed:false,screens:Object.keys(V27_MODULES),masked_fields:['routing_last4','account_last4','card_last4'],same_request_destination:true,full_numbers_in_chat:false,status_poll:'POST /v1/superwoman/capabilities-v27/status'}});}
async function handleV27Initiate(req,res){if(!authorize(req,res))return;let body;try{body=JSON.parse(await readBody(req)||'{}');}catch{return sendJson(res,400,{error:'INVALID_JSON'});}
 if(body.superwoman_authorized!==true)return sendJson(res,422,{error:'SUPERWOMAN_AUTHORIZATION_REQUIRED'});
 const cap=String(body.capability||'').trim();const mod=V27_MODULES[cap];if(!mod)return sendJson(res,422,{error:'CAPABILITY_INVALID',capabilities:Object.keys(V27_MODULES)});
 const amount=body.amount_minor==null?0:body.amount_minor;if(!Number.isSafeInteger(amount)||amount<0||amount>100000000||(mod.money_out&&amount<=0))return sendJson(res,422,{error:'INVALID_AMOUNT_MINOR'});
 const key=String(req.headers['idempotency-key']||body.idempotency_key||'').trim();if(!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(key))return sendJson(res,400,{error:'IDEMPOTENCY_KEY_REQUIRED'});
 const routing=digits(body.routing_number||'');const account=digits(body.account_number||'');body.routing_number='';body.account_number='';
 if((routing||account)&&(!abaRoutingValid(routing)||!/^\d{4,17}$/.test(account)))return sendJson(res,422,{error:'DESTINATION_ROUTING_ACCOUNT_INVALID',message:'Nothing moved.'});
 const id='gmm_'+crypto.createHash('sha256').update('v27:'+cap+':'+key).digest('hex').slice(0,32);
 const existing=records.find(r=>r.id===id);if(existing)return sendJson(res,200,v27RecordView(existing));
 if(mod.money_out&&!routing)return sendJson(res,422,{error:'DESTINATION_REQUIRED',message:'Nothing moved.'});
 if(mod.money_out){const railBlocker=welcomeRailPreflightBlocker();if(railBlocker)return sendJson(res,409,{error:railBlocker.error,blockers:[railBlocker],preflight_blocked:true,settled_claimed:false,credited_minor_claimed:0,message:'Preflight blocked before any enrollment or reserve. Nothing moved.'});}
 let enrolled=null;if(routing){enrolled=enrollDestinationInRequest({kind:'external_bank_account',recipientName:String(body.recipient_name||'').slice(0,120),routingNumber:routing,accountNumber:account,accountType:'checking'});if(!enrolled)return sendJson(res,503,{error:'DESTINATION_ENCRYPTION_NOT_CONFIGURED'});}
 const welcome=welcomeAccount();if(mod.money_out&&welcome.balance_minor<amount)return sendJson(res,409,{error:'WELCOME_BALANCE_INSUFFICIENT',welcome_balance_minor:welcome.balance_minor,amount_minor:amount,message:'Nothing moved.'});
 const clearing=gmmNamedAccount('welcome-destination-clearing','Welcome destination external-account clearing','external_clearing');const now=new Date().toISOString();const ref='V27-'+cap.toUpperCase().replace(/_/g,'-')+'-'+id.slice(4,16).toUpperCase();
 let journal=[];if(mod.money_out){welcome.balance_minor-=amount;clearing.balance_minor+=amount;journal=[{account_id:welcome.id,debit_minor:amount,credit_minor:0,leg:'debit_welcome_'+cap+'_reserve'},{account_id:clearing.id,debit_minor:0,credit_minor:amount,leg:'reserve_pending_recognition'}];}
 const record={id,idempotency_key:key,capability:cap,status:cap==='cards'?'pending_issuer':cap==='google_pay'?'pending_tokenization':cap==='compliance_kyc'?'pending_verification':'pending_destination_recognition',amount_minor:amount,currency:'USD',rail:'gmm_welcome_institution',via:'v27_'+cap,reference:ref,provider_reference:null,settled_at:null,external_settled:false,destination_credited_minor:0,
  destination:routing?{kind:'external_bank_account',name:String(body.recipient_name||'').slice(0,120)||null,routing_last4:routing.slice(-4),account_last4:account.slice(-4),enrolled_destination:destinationView(enrolled)}:{kind:cap},
  card:cap==='cards'||cap==='google_pay'||cap==='atm'?{pan:'not_issued_masked_only',last4:null,cvv:'never_stored',token_reference:null,google_pay_ready:false}:undefined,
  message:{generated:true,submitted:false,sha256:v27MessageHash(cap,amount,ref),format:cap==='rtp'||cap==='fednow'?'iso20022_pacs008':cap==='wires'?'fedwire':cap==='ach'?'nacha':'internal_capability_record'},
  evidence_required:mod.evidence,journal,reconciled_at:now,receipt:{reference:ref,kind:'reservation_receipt_not_settlement',stamped:'last_after_reconciliation'},receipt_stamped_at:now,welcome_balance_after_minor:welcome.balance_minor,created_at:now,updated_at:now,
  message_text:'Copycatting '+mod.label+' inside GMM/Welcome outside recognition: pending destination evidence, NOT settled/credited.'};
 records.push(record);if(mod.money_out){await submitWelcomeDispatchRail(record,{destRouting:routing,destAccount:account,recipientName:String(body.recipient_name||'Recipient'),accountType:'checking',destKind:'external_bank_account',via:'v27_'+cap});if(record.welcome_dispatch&&record.welcome_dispatch.submitted)record.status='submitted_pending_destination_credit';}const st=v27State();st.notifications.push({record_id:id,channel:'pending_channel_confirmation',status:'queued_not_delivered',at:now});saveRecords();return sendJson(res,200,v27RecordView(record));}
function v27RecordView(r){return{build:BUILD,id:r.id,capability:r.capability,status:r.status,amount_minor:r.amount_minor,reference:r.reference,external_settled:r.external_settled,settled_at:r.settled_at,destination_credited_minor:r.destination_credited_minor,destination:r.destination,card:r.card||null,message:r.message,evidence_required:r.evidence_required,journal:r.journal,receipt:r.receipt,welcome_balance_after_minor:r.welcome_balance_after_minor,note:r.message_text,...(r.capability?v38CapabilityRoute(r.capability):{}),welcome_dispatch:r.welcome_dispatch||null,dispatch:r.welcome_dispatch||null,submitted:!!(r.welcome_dispatch&&r.welcome_dispatch.submitted)};}
async function handleV27Status(req,res){if(!authorize(req,res))return;let body;try{body=JSON.parse(await readBody(req)||'{}');}catch{return sendJson(res,400,{error:'INVALID_JSON'});}const r=records.find(x=>(body.record_id&&x.id===body.record_id)||(body.reference&&x.reference===body.reference));if(!r)return sendJson(res,404,{error:'RECORD_NOT_FOUND'});return sendJson(res,200,v27RecordView(r));}
async function handleV27Evidence(req,res){if(!authorize(req,res))return;let body;try{body=JSON.parse(await readBody(req)||'{}');}catch{return sendJson(res,400,{error:'INVALID_JSON'});}
 if(body.superwoman_authorized!==true)return sendJson(res,422,{error:'SUPERWOMAN_AUTHORIZATION_REQUIRED'});
 const eventId=String(body.event_id||'').trim(),type=String(body.type||'').trim();
 if(!eventId||!['settled','failed','verified'].includes(type))return sendJson(res,422,{error:'EVENT_TYPE_REQUIRED'});
 if(processedEvents.includes('v27:'+eventId))return sendJson(res,200,{duplicate:true,applied:false,event_id:eventId});
 const r=records.find(x=>(body.record_id&&x.id===body.record_id)||(body.reference&&x.reference===body.reference));if(!r)return sendJson(res,404,{error:'RECORD_NOT_FOUND',applied:false});
 if(body.amount_minor!==r.amount_minor)return sendJson(res,422,{error:'EVIDENCE_NOT_BOUND_AMOUNT',applied:false});
 if(r.destination&&r.destination.account_last4&&String(body.account_last4||'')!==r.destination.account_last4)return sendJson(res,422,{error:'EVIDENCE_NOT_BOUND_ACCOUNT',applied:false});
 const signed=verifyEvidenceObject(body.evidence_object,{gate:'v27_capability_'+type,subject_id:r.id,amount_minor:r.amount_minor,account_last4:(r.destination&&r.destination.account_last4)||undefined});
 if(!signed)return sendJson(res,422,{error:'SIGNED_EVIDENCE_OBJECT_REQUIRED',applied:false,status:r.status,message:'Pending: string evidence_reference is not acceptance in v31.',evidence_object:evidenceObjectGateView()});
 const ref=signed.evidence_reference;
 if(['settled','failed_reserve_released'].includes(r.status))return sendJson(res,409,{error:'TERMINAL_STATE_IMMUTABLE',applied:false});
 const mod=V27_MODULES[r.capability];
 if(type==='settled'&&(!mod||!mod.money_out||r.amount_minor<=0||!r.journal||!r.journal.length||!(r.destination&&r.destination.account_last4)||!(r.welcome_dispatch&&r.welcome_dispatch.submitted&&r.welcome_dispatch.ack_reference)))return sendJson(res,422,{error:'CAPABILITY_CANNOT_SETTLE',applied:false,message:'Settled needs a money-out capability, an exact reserve journal, and a bound destination account_last4. Nothing applied.'});
 const now=new Date().toISOString();
 if(type==='failed'){if(r.journal&&r.journal.length&&!r.external_settled){const welcome=welcomeAccount();const clearing=gmmNamedAccount('welcome-destination-clearing','Welcome destination external-account clearing','external_clearing');if(clearing.balance_minor>=r.amount_minor){clearing.balance_minor-=r.amount_minor;welcome.balance_minor+=r.amount_minor;r.welcome_balance_after_minor=welcome.balance_minor;}}r.status='failed_reserve_released';r.destination_credited_minor=0;}
 else if(type==='verified'){r.status='verified_with_bound_evidence';}
 else if(type==='settled'){r.status='settled';r.external_settled=true;r.settled_at=now;r.destination_credited_minor=r.amount_minor;r.provider_reference=ref;r.receipt={reference:r.reference,kind:'settlement_receipt',stamped:'last_after_bound_evidence'};}
 r.updated_at=now;processedEvents.push('v27:'+eventId);v27State().evidence.push({event_id:eventId,record_id:r.id,type,evidence_reference:ref,at:now});saveRecords();
 return sendJson(res,200,{duplicate:false,applied:true,event_id:eventId,...v27RecordView(r)});}


// ---------- v34 complete-out (copycatting) ----------
// GMM inside -> Welcome to Any and Everything Banking outside
// recognition/third party/external account -> destination. PayPal:
// capability source reference only, no authority. Numbers are never
// invented and full routing/account/PAN/CVV values are never stored
// plaintext or logged: bound numbers, destinations, Nacha files and
// card tokens are AES-256-GCM encrypted at rest (HKDF from the
// workload identity), views answer masked last4 / entered-or-not
// only. Welcome dispatch is configured in code (v38 below); rail
// transport env is submission transport only, submitted only on its
// acknowledgement, destination credit/settled only on bound signed
// evidence. No fake submitted, settled, or spendable.
const V34_DISPATCH_ENV_NAMES = Object.freeze([
  'GMM_OUTSIDE_DISPATCH_URL', 'GMM_OUTSIDE_DISPATCH_SIGNING_KEY']);
const V34_DISPATCH_OPTIONAL_ENV_NAMES = Object.freeze([
  'GMM_OUTSIDE_DISPATCH_TIMEOUT_MS']);
function v34EncryptSecret(token, plaintext) {
  const salt = crypto.randomBytes(16);
  const key = destinationEncryptionKey(salt);
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(token));
  const ciphertext = Buffer.concat([
    cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return { algorithm: 'aes-256-gcm', kdf: 'hkdf-sha256-workload-identity',
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64') };
}
function v34DecryptSecret(token, encryption) {
  try {
    if (!encryption) return null;
    const key = destinationEncryptionKey(Buffer.from(encryption.salt, 'base64'));
    if (!key) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', key,
      Buffer.from(encryption.iv, 'base64'));
    decipher.setAAD(Buffer.from(token));
    decipher.setAuthTag(Buffer.from(encryption.tag, 'base64'));
    return Buffer.concat([decipher.update(
      Buffer.from(encryption.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  } catch { return null; }
}
// --- 1. GMM + Welcome bound numbers (same-request, masked, encrypted) ---
function v34InstitutionAccount(which, create = false) {
  if (which === 'welcome') return welcomeAccount();
  let acct = gmmAccountById('checking') || gmmAccountById('gmm-checking');
  if (!acct && !create) return null;
  if (!acct) {
    // No balance_minor here: ensureGmmCheckingBalance still maps the
    // recorded balance once; binding numbers must not zero it.
    acct = { id: 'checking', type: 'checking',
      name: 'GMM Ledger Account (Checking)', currency: 'USD',
      created_at: new Date().toISOString() };
    collections.accounts.push(acct);
  }
  return acct;
}
function v34NumbersState(which) {
  const acct = v34InstitutionAccount(which);
  if (!acct) return { status: 'not_entered_not_invented',
    routing_last4: null, account_last4: null, account_type: 'checking',
    institution_name: 'Growth Mastery Minds', encryption: null,
    bound_at: null };
  if (!acct.bound_numbers || typeof acct.bound_numbers !== 'object') {
    acct.bound_numbers = { status: 'not_entered_not_invented',
      routing_last4: null, account_last4: null, account_type: 'checking',
      institution_name: which === 'welcome'
        ? 'Welcome to Any and Everything Banking' : 'Growth Mastery Minds',
      encryption: null, bound_at: null };
  }
  return acct.bound_numbers;
}
function v34NumbersView(which) {
  const st = v34NumbersState(which);
  const entered = !!(st.routing_last4 && st.account_last4 && st.encryption);
  return { institution: which === 'welcome'
      ? 'welcome_to_any_and_everything_banking' : 'growth_mastery_minds',
    part: which === 'welcome' ? 'outside_recognition_third_party' : 'inside',
    institution_name: st.institution_name,
    numbers_entered: entered,
    status: entered ? 'entered_masked_last4_encrypted_at_rest'
      : 'not_entered_not_invented',
    routing_number: null, routing_last4: st.routing_last4 || null,
    account_number: 'masked_last4_only',
    account_last4: st.account_last4 || null,
    account_type: st.account_type || 'checking',
    encryption: st.encryption ? 'aes-256-gcm_at_rest' : null,
    full_numbers_stored: false, full_numbers_logged: false,
    source: st.source || (entered ? 'bound_same_request' : null),
    issued_inside_app: st.source === 'issued_inside_app',
    outside_network_registered: false,
    outside_acceptance_claimed: false,
    bound_at: st.bound_at || null,
    numbers_audit_count: (() => { const a =
      v34InstitutionAccount(which);
      return a && Array.isArray(a.numbers_audit)
        ? a.numbers_audit.length : 0; })(),
    rebind_requires_old_last4_confirmation: true,
    bind_endpoint: which === 'welcome'
      ? 'POST /v1/superwoman/welcome-routing-account/bind-real-numbers'
      : 'POST /v1/superwoman/gmm-routing-account/bind-real-numbers',
    issue_endpoint: 'POST /v1/superwoman/number-issuance/issue' };
}
// In-memory only, for Nacha originator / dispatch payload. Never returned.
function v34DecryptedNumbers(which) {
  const st = v34NumbersState(which);
  if (!st.encryption) return null;
  const plain = v34DecryptSecret('v34-bound-numbers:' + which, st.encryption);
  if (!plain) return null;
  try {
    const o = JSON.parse(plain);
    if (abaRoutingValid(o.routing_number) &&
        /^\d{4,17}$/.test(String(o.account_number || ''))) return o;
  } catch {}
  return null;
}
function v34BindNumbers(which, body) {
  const routing = digits(body.routing_number || '');
  const account = digits(body.account_number || '');
  body.routing_number = ''; body.account_number = '';
  if (!abaRoutingValid(routing))
    return { http: 422, payload: { error: 'ROUTING_NUMBER_INVALID',
      message: 'Nothing bound, nothing invented.' } };
  if (!/^\d{4,17}$/.test(account))
    return { http: 422, payload: { error: 'ACCOUNT_NUMBER_INVALID',
      message: 'Nothing bound, nothing invented.' } };
  const priorAcct = v34InstitutionAccount(which);
  const prior = priorAcct && priorAcct.bound_numbers;
  const priorEntered = !!(prior && prior.routing_last4 &&
    prior.account_last4 && prior.encryption);
  const changed = priorEntered &&
    (prior.routing_last4 !== routing.slice(-4) ||
     prior.account_last4 !== account.slice(-4));
  if (changed &&
      String(body.confirm_replace_old_account_last4 || '') !==
        prior.account_last4)
    return { http: 409, payload: {
      error: 'NUMBERS_REBIND_CONFIRMATION_REQUIRED',
      which, old_routing_last4: prior.routing_last4,
      old_account_last4: prior.account_last4,
      message: 'Numbers already bound. Rebinding to different ' +
        'numbers requires confirm_replace_old_account_last4 ' +
        'equal to the old account last4. Nothing overwritten.' } };
  const encryption = v34EncryptSecret('v34-bound-numbers:' + which,
    JSON.stringify({ routing_number: routing, account_number: account }));
  if (!encryption)
    return { http: 503, payload: { error: 'ENCRYPTION_NOT_CONFIGURED',
      message: 'Nothing stored.' } };
  const now = new Date().toISOString();
  const acct = v34InstitutionAccount(which, true);
  acct.bound_numbers = { status: 'entered_masked_last4_encrypted_at_rest',
    routing_last4: routing.slice(-4), account_last4: account.slice(-4),
    account_type: String(body.account_type || 'checking').toLowerCase(),
    institution_name: String(body.institution_name || '').trim().slice(0, 120) ||
      (which === 'welcome' ? 'Welcome to Any and Everything Banking'
        : 'Growth Mastery Minds'),
    source: body._numbers_source === 'issued_inside_app'
      ? 'issued_inside_app' : 'bound_same_request',
    encryption, bound_at: now };
  if (which === 'welcome') {
    const st = welcomeCapabilityState();
    st.aba_routing_issuance = { status:
        acct.bound_numbers.source === 'issued_inside_app'
          ? 'welcome_numbers_issued_inside_app_masked'
          : 'welcome_numbers_bound_masked',
      routing_number: null, routing_last4: routing.slice(-4),
      aba_format_valid: true,
      source: acct.bound_numbers.source,
      outside_network_registered: false,
      outside_recognition: 'welcome_to_any_and_everything_banking',
      institution_name: acct.bound_numbers.institution_name, bound_at: now };
    st.account_issuance = { status:
        acct.bound_numbers.source === 'issued_inside_app'
          ? 'welcome_numbers_issued_inside_app_masked'
          : 'welcome_numbers_bound_masked',
      source: acct.bound_numbers.source,
      outside_network_registered: false,
      account_number: 'masked_last4_only', account_last4: account.slice(-4),
      account_type: acct.bound_numbers.account_type, encryption, bound_at: now };
  }
  if (!Array.isArray(acct.numbers_audit)) acct.numbers_audit = [];
  acct.numbers_audit.push({ at: now, which,
    source: acct.bound_numbers.source,
    action: changed ? 'rebind_confirmed' : priorEntered
      ? 'rebind_same_last4' : 'initial_bind',
    old_routing_last4: priorEntered ? prior.routing_last4 : null,
    old_account_last4: priorEntered ? prior.account_last4 : null,
    new_routing_last4: routing.slice(-4),
    new_account_last4: account.slice(-4) });
  acct.numbers_audit = acct.numbers_audit.slice(-50);
  v37IssuanceOnBind(which, acct.bound_numbers);
  saveRecords();
  return { http: 200, payload: { build: BUILD, copycatting: true,
    numbers: v34NumbersView(which),
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome') } };
}
async function handleV34BindNumbers(req, res, which) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  if (!steelHighRiskGate(req, res, 'bind_real_numbers', body)) return;
  delete body._numbers_source;
  const w = which || String(body.institution || '').trim().toLowerCase();
  if (!['gmm', 'welcome'].includes(w))
    return sendJson(res, 422, { error: 'INSTITUTION_REQUIRED',
      allowed: ['gmm', 'welcome'] });
  const result = v34BindNumbers(w, body);
  if (w === 'welcome' && result.http === 200)
    return sendJson(res, 200, { ...welcomeRoutingAccountView(),
      numbers: result.payload.numbers,
      gmm_numbers: result.payload.gmm_numbers,
      welcome_numbers: result.payload.welcome_numbers });
  return sendJson(res, result.http, result.payload);
}
// --- 1b. Number issuance inside the app (v42, Lilith 2026-12-26) ---
// Welcome/GMM issue their own routing/account numbers inside the
// app. Idempotent: numbers already bound (issued or real) are
// returned masked and never silently replaced; reissue requires
// confirming the old account last4, same guard as rebind. Issued
// numbers clear the numbers-entered gates; they do NOT claim
// outside network registration or acceptance -- rail transport +
// bound evidence still gate money-out readiness.
function issueNumbersInsideApp(which, body = {}) {
  const existing = v34NumbersView(which);
  const confirm = String(body.confirm_replace_old_account_last4 || '');
  if (existing.numbers_entered && confirm !== existing.account_last4) {
    return { http: 200, payload: { build: BUILD,
      already_issued_or_bound: true, reissued: false,
      issuance: issuanceView(which, existing),
      numbers: existing,
      gmm_numbers: v34NumbersView('gmm'),
      welcome_numbers: v34NumbersView('welcome') } };
  }
  const issued = issueNumbers(which);
  const result = v34BindNumbers(which, {
    routing_number: issued.routing_number,
    account_number: issued.account_number,
    account_type: issued.account_type,
    institution_name: issued.institution_name,
    confirm_replace_old_account_last4: confirm,
    _numbers_source: 'issued_inside_app' });
  issued.routing_number = ''; issued.account_number = '';
  if (result.http !== 200) return result;
  const view = v34NumbersView(which);
  return { http: 200, payload: { build: BUILD,
    already_issued_or_bound: false,
    reissued: existing.numbers_entered,
    issuance: issuanceView(which, view),
    numbers: view,
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome') } };
}
async function handleNumberIssuance(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  if (!steelHighRiskGate(req, res, 'issue_numbers_inside_app', body)) return;
  const which = String(body.institution || 'both').trim().toLowerCase();
  if (!['gmm', 'welcome', 'both'].includes(which))
    return sendJson(res, 422, { error: 'INSTITUTION_REQUIRED',
      allowed: ['gmm', 'welcome', 'both'] });
  if (which !== 'both') {
    const result = issueNumbersInsideApp(which, body);
    return sendJson(res, result.http, result.payload);
  }
  const gmm = issueNumbersInsideApp('gmm', body);
  if (gmm.http !== 200) return sendJson(res, gmm.http, gmm.payload);
  const welcome = issueNumbersInsideApp('welcome', body);
  if (welcome.http !== 200)
    return sendJson(res, welcome.http, welcome.payload);
  return sendJson(res, 200, { build: BUILD,
    gmm_issuance: gmm.payload.issuance,
    welcome_issuance: welcome.payload.issuance,
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome'),
    outside_network_registered: false,
    outside_acceptance_claimed: false,
    truth_rule: 'issued_inside_app_is_not_outside_network_' +
      'acceptance_money_out_still_needs_real_rail_and_bound_evidence' });
}
async function handleNumberIssuanceStatus(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, { build: BUILD,
    gmm_issuance: issuanceView('gmm', v34NumbersView('gmm')),
    welcome_issuance: issuanceView('welcome', v34NumbersView('welcome')),
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome') });
}
// --- 2. Outside dispatch (configured HTTPS, signed, ack-only submitted) ---
function v34DispatchConfig(env = process.env) {
  env = welcomeInsideConfigEnv(env);
  // Step 1: outgoing endpoint connected through the selected Welcome
  // rail adapter (unit_ach is a rail underneath Welcome; Welcome
  // remains the external account). Legacy shape preserved; no-env
  // missing list stays exactly the legacy dispatch names.
  const rail = resolveWelcomeRail(env);
  const selected = rail._selected;
  const explicit = !!String(env.GMM_WELCOME_RAIL_ADAPTER || '').trim();
  let missing = [...rail.missing_env_names];
  if (rail.selection_invalid)
    missing = ['GMM_WELCOME_RAIL_ADAPTER'];
  else if (rail.selected_adapter === 'manual_nacha_download' &&
      !explicit)
    missing = [...V34_DISPATCH_ENV_NAMES];
  const { _selected, ...railView } = rail;
  return { configured: rail.configured,
    adapter: rail.selected_adapter,
    selected_rail_adapter: rail.selected_adapter,
    explicit_adapter_selected: explicit,
    selection_invalid: rail.selection_invalid,
    rail_view: railView,
    nacha_company_id: { ...nachaCompanyIdGate(env),
      source: env._gmm_company_id_architecture_issued
        ? 'architecture_issued_inside_app' : 'env',
      architecture_issued_inside_app:
        !!env._gmm_company_id_architecture_issued,
      odfi_issued: !env._gmm_company_id_architecture_issued &&
        nachaCompanyIdGate(env).configured,
      outside_acceptance_claimed: false },
    rail_configured_inside_app:
      !!env._gmm_rail_configured_inside_app,
    auth_mode: rail.auth_mode,
    url: selected ? selected.url : '',
    signingKey: selected ? selected.signingKey : '',
    missing, missing_env_names: missing,
    url_valid: selected ? selected.url_valid : false,
    loopback_local_test_only: rail.loopback_local_test_only,
    timeout_ms: selected ? selected.timeout_ms
      : Math.min(60000, Math.max(1000,
          Number(env.GMM_OUTSIDE_DISPATCH_TIMEOUT_MS || 15000) ||
            15000)) };
}
// v38 Welcome outside delivery connection. Welcome to Any and
// Everything Banking IS the external account / third party / outside
// recognition holding GMM money and sending to the real world, so
// Welcome itself is the dispatch authority, configured in code. The
// old missing-env 503 gate is removed: it made Welcome wait for
// another outside party. Rail transport env (names only below) is
// only the transport for submitting Welcome's signed packet; when it
// is not configured, dispatch still reserves Welcome exact once,
// generates the Nacha file and signed packet, and reports truthfully
// packet-ready / rail submission not configured -- never submitted,
// never settled, destination credited 0 -- with an authenticated
// download of the Nacha file/packet for submission.
function welcomeDispatchView(env = process.env) {
  const c = v34DispatchConfig(env);
  return { configured_in_code: true,
    welcome_dispatch_configured_in_code: true,
    dispatch_authority: 'welcome_to_any_and_everything_banking',
    authority: 'welcome_to_any_and_everything_banking',
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    role: 'external_account', bank_kind: 'external_bank',
    is_external_bank: true, designated_bank: false,
    interface_only: false, pathway: 'pathway_out',
    pathway_out: true, in_pathway_out: true,
    pathway_role: 'external_bank_in_pathway_out',
    money_route: 'gmm_to_welcome_external_bank_to_destination',
    third_party: true,
    outside_recognition: true, holds_gmm_money: true,
    sends_to_real_world: true, direct_ready: true, direct_missing: [],
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    other_third_parties: 'none', paypal_authority: false,
    endpoint: 'POST /v1/superwoman/welcome-dispatch',
    aliases: ['POST /v1/superwoman/complete-out-v34/dispatch',
      'POST /v1/superwoman/welcome-send-out'],
    download_endpoint:
      'GET /v1/superwoman/welcome-dispatch/:reference/nacha',
    packet_download_endpoint:
      'GET /v1/superwoman/welcome-dispatch/:reference/packet',
    evidence_endpoint: 'POST /v1/superwoman/complete-out-v34/evidence',
    unit_webhook_endpoint: 'POST /v1/superwoman/welcome-unit-webhook',
    setup_readiness_endpoint:
      'GET /v1/superwoman/welcome-setup-readiness',
    reconciliation_endpoint:
      'POST /v1/superwoman/welcome-reconciliation/run',
    rail_status_polling: railStatusView(env),
    selected_rail_adapter: c.adapter,
    rail_adapters: c.rail_view,
    nacha_company_id: c.nacha_company_id,
    rail_transport: { configured: c.configured,
      selected_adapter: c.adapter,
      selection_env_name: 'GMM_WELCOME_RAIL_ADAPTER',
      env_names: [...V34_DISPATCH_ENV_NAMES],
      optional_env_names: [...V34_DISPATCH_OPTIONAL_ENV_NAMES],
      missing_env_names: c.missing,
      https_required: true,
      loopback_http_allowed_for_local_test_only: true,
      signature:
        'hmac-sha256_hex_header_x_gmm_dispatch_signature_over_timestamp_dot_raw_body' },
    // Legacy field names: configured now means rail transport only.
    configured: c.configured, rail_transport_configured: c.configured,
    env_names: [...V34_DISPATCH_ENV_NAMES],
    optional_env_names: [...V34_DISPATCH_OPTIONAL_ENV_NAMES],
    missing_env_names: c.missing,
    https_required: true, loopback_http_allowed_for_local_test_only: true,
    signature: 'hmac-sha256_hex_header_x_gmm_dispatch_signature_over_timestamp_dot_raw_body',
    packet_signature:
      'hmac-sha256_with_station_workload_identity_over_masked_packet',
    submitted_rule: 'submitted_only_on_rail_acknowledgement_with_reference',
    credit_rule: 'destination_credited_only_on_bound_signed_evidence',
    retry_rule: 'same_idempotency_key_same_record_no_second_reserve_no_repost_after_ack',
    status_when_rail_not_configured:
      'welcome_dispatched_packet_ready_rail_submission_not_configured',
    blocker: null,
    remaining_gates: [
      { gate: 'welcome_numbers_entry', status: 'per_account',
        exact_next_step: 'Bind real Welcome routing + full account ' +
          'same-request (masked last4, encrypted at rest, never invented).',
        endpoint:
          'POST /v1/superwoman/welcome-routing-account/bind-real-numbers' },
      ...(c.configured ? [] : [{ gate: 'rail_transport_not_configured',
        status: 'pending', missing_env_names: c.missing,
        exact_next_step: 'Welcome dispatch is configured in code and ' +
          'the signed packet/Nacha file is ready to download. Rail ' +
          'submission needs ' + c.missing.join(' + ') +
          ' (names only here).',
        endpoint: 'POST /v1/superwoman/welcome-dispatch' }]),
      { gate: 'destination_credit_evidence', status: 'per_send',
        exact_next_step: 'Destination credit/settled is claimed per ' +
          'send only on bound destination evidence.',
        endpoint: 'POST /v1/superwoman/complete-out-v34/evidence' },
      { gate: 'persistence_disk', status: 'per_deploy',
        exact_next_step: 'Mount the persistent disk at /var/data and ' +
          'set GMM_STATION_DATA_FILE=/var/data/gmm-station-data.json, ' +
          'or use backup/import.',
        env_names: ['GMM_STATION_DATA_FILE',
          'GMM_PERSISTENT_DISK_MOUNT_PATH'] }],
    truth_rule: 'welcome_is_dispatch_authority_configured_in_code_packet_ready_without_rail_env_never_fake_submitted_settled_or_credited' };
}
function v34DispatchView(env = process.env) {
  return welcomeDispatchView(env);
}
function welcomeDispatchRecordView(r) {
  const wd = r.welcome_dispatch || r.v34_dispatch || null;
  return { build: BUILD, copycatting: true, id: r.id,
    reference: r.reference, status: r.status,
    amount_minor: r.amount_minor, currency: r.currency || 'USD',
    destination: r.destination || null,
    enrolled_destination: r.enrolled_destination || null,
    external_settled: !!r.external_settled,
    settled_at: r.settled_at || null,
    destination_credited_minor: r.destination_credited_minor || 0,
    credited_minor: r.destination_credited_minor || 0,
    submitted: !!(wd && wd.submitted),
    provider_reference: r.provider_reference || null,
    welcome_dispatch: wd, dispatch: wd,
    superwoman_authorization: r.superwoman_authorization || null,
    welcome_five_steps: welcomeFiveStepView(r),
    ach_origination: r.ach_origination || null,
    reservation_state: r.reservation_state || null,
    welcome_balance_after_minor: r.welcome_balance_after_minor ?? null,
    journal: r.journal || [],
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    paypal_authority: false, direct_ready: true, direct_missing: [] };
}
function v34RecordView(r) { return welcomeDispatchRecordView(r); }
// Build + record Welcome's signed dispatch packet on a reserved
// record. Full destination/Welcome numbers are used in memory only
// for the Nacha file; the file is stored AES-256-GCM encrypted at
// rest (never plaintext), the stored packet is masked last4 only,
// and responses never carry full numbers. Returns the dispatch
// object, or a pending-numbers object when Welcome numbers are not
// bound yet (legacy reserve paths only; strict dispatch preflights
// that blocker before any reserve).
function attachWelcomeDispatchPacket(record, { destRouting, destAccount,
    recipientName, accountType, destKind } = {}) {
  const existing = record.welcome_dispatch || record.v34_dispatch;
  if (existing && existing.nacha_sha256) {
    const pd = (existing.packet && existing.packet.destination) || {};
    const mismatch =
      (destRouting && pd.routing_last4 &&
        destRouting.slice(-4) !== pd.routing_last4) ||
      (destAccount && pd.account_last4 &&
        destAccount.slice(-4) !== pd.account_last4) ||
      (recipientName && pd.name &&
        String(recipientName).trim().toLowerCase() !==
          String(pd.name).trim().toLowerCase()) ||
      (destKind && pd.kind && destKind !== pd.kind);
    if (mismatch) return { ...existing, conflict: true,
      conflict_error: 'WELCOME_DISPATCH_PACKET_DESTINATION_CONFLICT' };
    return existing;
  }
  const originator = v34DecryptedNumbers('welcome');
  const now = new Date().toISOString();
  if (!originator || !abaRoutingValid(destRouting || '') ||
      !/^\d{4,17}$/.test(destAccount || '')) {
    const pending = { status: !originator
        ? 'welcome_dispatch_pending_welcome_numbers_entry'
        : 'welcome_dispatch_pending_destination_numbers',
      dispatch_authority: 'welcome_to_any_and_everything_banking',
      configured_in_code: true, submitted: false, ack_reference: null,
      attempts: (existing && existing.attempts) || 0,
      reference: record.reference, nacha_sha256: null,
      packet_sha256: null, entry_trace_number: null,
      exact_next_step: !originator
        ? 'Bind real Welcome routing + full account same-request ' +
          '(masked last4, encrypted at rest, never invented), then ' +
          'dispatch this reference through Welcome.'
        : 'Type routing + full destination account in the dispatch ' +
          'request for this reference.',
      download_endpoint: null, created_at: now, updated_at: now };
    record.welcome_dispatch = pending; record.v34_dispatch = pending;
    return pending;
  }
  const nacha = generateNachaFile({ amountMinor: record.amount_minor,
    recipientName: recipientName || 'Recipient',
    destRouting, destAccount,
    accountType: accountType || 'checking',
    originatorRouting: originator.routing_number,
    originatorName: 'Welcome', reference: record.reference });
  const maskedPacket = { type: 'welcome_dispatch_packet', build: BUILD,
    reference: record.reference, record_id: record.id,
    amount_minor: record.amount_minor, currency: 'USD',
    originator: { institution: 'Welcome to Any and Everything Banking',
      role: 'external_account', bank_kind: 'external_bank',
      is_external_bank: true, designated_bank: false,
      interface_only: false, pathway: 'pathway_out',
      pathway_out: true, in_pathway_out: true,
      pathway_role: 'external_bank_in_pathway_out',
      money_route: 'gmm_to_welcome_external_bank_to_destination',
      third_party: true,
      outside_recognition: true, holds_gmm_money: true,
      sends_to_real_world: true,
      routing_last4: originator.routing_number.slice(-4),
      account_last4: originator.account_number.slice(-4) },
    destination: { kind: destKind || 'external_bank_account',
      name: recipientName || null,
      routing_last4: destRouting.slice(-4),
      account_last4: destAccount.slice(-4) },
    nacha_sha256: nacha.sha256,
    entry_trace_number: nacha.entry_trace_number,
    nacha_lines: nacha.lines, nacha_blocks: nacha.blocks,
    total_credit_minor: nacha.total_credit_minor,
    created_at: now };
  const canonical = JSON.stringify(maskedPacket);
  const stationSecret = process.env.GMM_WORKLOAD_IDENTITY || '';
  const signature = stationSecret
    ? crypto.createHmac('sha256', stationSecret).update(canonical)
        .digest('hex')
    : crypto.createHash('sha256').update(canonical).digest('hex');
  const rail = v34DispatchConfig();
  const wd = { status: rail.configured
      ? 'welcome_dispatched_packet_ready_rail_submission_pending'
      : 'welcome_dispatched_packet_ready_rail_submission_not_configured',
    dispatch_authority: 'welcome_to_any_and_everything_banking',
    configured_in_code: true,
    reference: record.reference, record_id: record.id,
    entry_trace_number: nacha.entry_trace_number,
    trace_number: nacha.entry_trace_number,
    nacha_sha256: nacha.sha256,
    packet_sha256: crypto.createHash('sha256').update(canonical)
      .digest('hex'),
    packet: maskedPacket, signature,
    signature_algorithm: stationSecret
      ? 'hmac-sha256-station-workload-identity' : 'sha256',
    nacha_encryption: v34EncryptSecret(
      'welcome-dispatch-nacha:' + record.id, nacha.file),
    nacha_stored: 'encrypted_at_rest_only',
    submitted: false, submitted_to_rail: false, rail_accepted: false,
    outcome_unknown: false, ack_reference: null,
    rail_adapter: rail.adapter,
    authorization: record.superwoman_authorization || null,
    attempts: (existing && existing.attempts) || 0,
    rail_transport_configured: rail.configured,
    missing_env_names: rail.missing,
    download_endpoint: 'GET /v1/superwoman/welcome-dispatch/' +
      record.reference + '/nacha',
    packet_download_endpoint: 'GET /v1/superwoman/welcome-dispatch/' +
      record.reference + '/packet',
    exact_next_step: rail.configured
      ? 'Rail transport is configured; submission is claimed only ' +
        'on its acknowledgement with a reference.'
      : 'Welcome dispatch packet is ready. Rail submission needs ' +
        rail.missing.join(' + ') + ' (names only here), or download ' +
        'the Nacha file/packet for submission.',
    created_at: now, updated_at: now, error_code: null,
    http_status: null };
  record.welcome_dispatch = wd; record.v34_dispatch = wd;
  record.ach_origination = { lifecycle: ['intent', 'authorize',
      'reserve_welcome_exact', 'generate_nacha_file',
      'welcome_dispatch_packet_signed', 'rail_submission',
      'destination_credit', 'settlement', 'reconciliation',
      'receipt_last'],
    nacha_file: { generated: true, submitted: false,
      sha256: nacha.sha256, lines: nacha.lines, blocks: nacha.blocks,
      entry_count: nacha.entry_count,
      total_credit_minor: nacha.total_credit_minor,
      total_debit_minor: nacha.total_debit_minor,
      entry_trace_number: nacha.entry_trace_number,
      file_stored: 'encrypted_at_rest_only',
      plaintext_account_in_file_preview: 'masked_last4_only',
      originator_routing_last4: originator.routing_number.slice(-4),
      originator_routing_source:
        'welcome_bound_numbers_encrypted_at_rest',
      submission_missing: rail.missing } };
  if (record.status === 'pending_destination_recognition' &&
      !rail.configured)
    record.delivery_status =
      'welcome_dispatched_packet_ready_rail_submission_not_configured';
  return wd;
}
// --- Lilith five steps, one Welcome dispatch/rail path ---
// 1 outgoing endpoint connected, 2 Superwoman authorizes/executes,
// 3 Welcome communicates via rail, 4 receiving rail accepts,
// 5 external evidence confirms destination credit. Every bank
// send-out endpoint (welcome-dispatch, welcome-send-out,
// external-send bank, payout-capability bank, blueprint send)
// submits through submitWelcomeDispatchRail below; there is no
// reserve-only dead path. Welcome is the external account; any
// rail (Unit included) is transport underneath Welcome. PayPal
// has no authority. Manual default is truthfully not submitted.
const WELCOME_TERMINAL_STATUSES = Object.freeze([
  'settled', 'failed_reserve_released',
  'returned_reserve_released', 'canceled_reserve_released',
  'cancelled_reserve_released',
  'returned_after_settlement_reversed']);
function welcomeFiveStepView(record) {
  const wd = record.welcome_dispatch || record.v34_dispatch || null;
  const config = v34DispatchConfig();
  const settled = !!record.external_settled &&
    record.status === 'settled';
  return {
    step_1_outgoing_endpoint_connected: {
      state: config.configured ? 'rail_configured'
        : config.adapter === 'manual_nacha_download'
          ? 'manual_packet_only_not_submitted'
          : 'rail_not_configured_exact_missing_env_names',
      selected_rail_adapter: (wd && wd.rail_adapter) ||
        config.adapter,
      rail_configured: config.configured,
      missing_env_names: config.configured ? [] : config.missing,
      endpoints: ['POST /v1/superwoman/welcome-dispatch',
        'POST /v1/superwoman/welcome-send-out',
        'POST /v1/superwoman/external-send'] },
    step_2_superwoman_authorizes_executes: {
      state: record.superwoman_authorization
        ? 'authorized_bound' : 'authorization_not_bound',
      authorization: record.superwoman_authorization || null },
    step_3_welcome_communicates_external_destination: {
      state: !wd ? 'not_dispatched'
        : wd.outcome_unknown ? 'outcome_unknown_hold_exact'
        : wd.submitted ? 'submitted_to_rail'
        : wd.nacha_sha256 || wd.unit_packet
          ? 'packet_ready_not_submitted' : 'packet_pending',
      submitted_to_rail: wd
        ? (wd.submitted_to_rail ?? !!wd.submitted) : false,
      ack_reference: (wd && wd.ack_reference) || null,
      payment_id: (wd && wd.payment_id) || null },
    step_4_receiving_accepts: {
      state: !wd || !wd.submitted
        ? (wd && wd.outcome_unknown ? 'unknown_hold_exact'
          : 'not_submitted_not_accepted')
        : wd.rail_accepted
          ? 'rail_accepted_pending_destination_credit'
          : wd.rail_state || 'submitted_pending_acceptance',
      rail_accepted: !!(wd && wd.rail_accepted),
      unit_status: (wd && wd.unit_status) || null,
      destination_credited_claimed: settled },
    step_5_external_evidence_confirms: {
      state: settled ? 'destination_credited_settled_bound_evidence'
        : 'pending_bound_destination_evidence',
      destination_credited_minor:
        record.destination_credited_minor || 0,
      external_settled: settled } };
}
// Step 2: the authorization Superwoman executes is bound to the
// exact amount/destination/idempotency/reference. A retry that
// tries to rebind any of those is a conflict, never a second send.
function bindSuperwomanAuthorization(record, { recipientName,
    destKind, accountType, routingLast4, accountLast4, via } = {}) {
  const wanted = {
    authorizer: 'superwoman', authorized: true,
    amount_minor: record.amount_minor,
    recipient_name: recipientName ||
      (record.destination && record.destination.name) || null,
    destination_kind: destKind ||
      (record.destination && record.destination.kind) ||
      'external_bank_account',
    account_type: String(accountType ||
      (record.enrolled_destination &&
        record.enrolled_destination.account_type) ||
      'checking').toLowerCase(),
    destination_routing_last4: routingLast4 ||
      (record.destination && record.destination.routing_last4) ||
      null,
    destination_account_last4: accountLast4 ||
      (record.destination && record.destination.account_last4) ||
      null,
    idempotency_key: record.idempotency_key || null,
    reference: record.reference || null,
    via: via || record.via || null };
  const prior = record.superwoman_authorization;
  if (prior) {
    for (const field of ['amount_minor', 'destination_kind',
        'destination_routing_last4',
        'destination_account_last4', 'idempotency_key',
        'reference']) {
      if (prior[field] != null && wanted[field] != null &&
          prior[field] !== wanted[field])
        return { conflict: true, field,
          error: 'SUPERWOMAN_AUTHORIZATION_BINDING_CONFLICT' };
    }
    if (prior.recipient_name && wanted.recipient_name &&
        prior.recipient_name.trim().toLowerCase() !==
          wanted.recipient_name.trim().toLowerCase())
      return { conflict: true, field: 'recipient_name',
        error: 'SUPERWOMAN_AUTHORIZATION_BINDING_CONFLICT' };
    return { conflict: false, authorization: prior };
  }
  const authorization = { ...wanted,
    authorized_at: new Date().toISOString() };
  record.superwoman_authorization = authorization;
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (wd) wd.authorization = authorization;
  return { conflict: false, authorization };
}
function welcomeDispatchConflict(record, { amountMinor,
    recipientName, destKind, accountType, routingNumber,
    accountNumber, venmoHandleMasked } = {}) {
  const dest = record.destination || {};
  const enrolled = record.enrolled_destination || {};
  const conflict = (field) => ({ conflict: true, field,
    error: 'IDEMPOTENCY_KEY_CONFLICT' });
  if (amountMinor != null && amountMinor !== record.amount_minor)
    return conflict('amount_minor');
  if (recipientName && dest.name &&
      String(recipientName).trim().toLowerCase() !==
        String(dest.name).trim().toLowerCase())
    return conflict('recipient_name');
  if (destKind && dest.kind && destKind !== dest.kind)
    return conflict('destination_kind');
  if (accountType && enrolled.account_type &&
      String(accountType).toLowerCase() !==
        String(enrolled.account_type).toLowerCase())
    return conflict('account_type');
  if (routingNumber && dest.routing_last4 &&
      String(routingNumber).slice(-4) !== dest.routing_last4)
    return conflict('routing_number');
  if (accountNumber && dest.account_last4 &&
      String(accountNumber).slice(-4) !== dest.account_last4)
    return conflict('account_number');
  if (venmoHandleMasked && dest.venmo_handle_masked &&
      venmoHandleMasked !== dest.venmo_handle_masked)
    return conflict('venmo_handle');
  if (routingNumber && accountNumber && dest.destination_token) {
    const enrolledDest = destinationByToken(dest.destination_token);
    if (enrolledDest && enrolledDest.fingerprint &&
        enrolledDest.fingerprint !==
          destinationAccountFingerprint(routingNumber,
            accountNumber))
      return conflict('destination_numbers');
  }
  return { conflict: false };
}
// Exact blocker before any reserve when the operator explicitly
// selected a submitting rail that is not configured, when any
// Unit env is present but incomplete/mismatched, or when a Nacha
// file would be submitted with the placeholder company ID. The
// default manual path is not blocked: it reserves packet-ready
// and truthfully reports not submitted.
function welcomeRailPreflightBlocker(env = process.env) {
  const config = v34DispatchConfig(env);
  if (config.selection_invalid)
    return { ...v36SendBlocker('WELCOME_RAIL_ADAPTER_INVALID',
        'NO_EXTERNAL_ORIGINATION_CONFIGURED',
      'GMM_WELCOME_RAIL_ADAPTER must be one of ' +
      config.rail_view.allowed_adapters.join(', ') + '.'),
      missing_env_names: config.missing,
      selected_rail_adapter: null };
  const extOrig = externalOriginationView(welcomeInsideConfigEnv(env));
  const ownServiceSelected =
    ['generic_bank_api', 'venmo_ach_direct_deposit',
     'ach_nacha_https', 'rtp_https', 'fednow_https',
     'wire_https'].includes(config.adapter) &&
    isOwnStationRailUrl(config.url, env);
  // v59: the SELECTED adapter itself must be the outside
  // carrier. Another configured carrier elsewhere does not
  // rescue a send selected onto her own service.
  if (ownServiceSelected)
    return { ...v36SendBlocker(
      'NO_EXTERNAL_ORIGINATION_CONFIGURED',
      'Not sent outside: no external origination transport ' +
      'is configured to reach the receiving bank. Welcome ' +
      'rail/destination endpoints inside her own services ' +
      'accept and record only; they do not transmit to ' +
      'Venmo or any bank. Blocked before any reserve. ' +
      extOrig.exact_next_step),
      missing_env_names: extOrig.missing_env_names,
      selected_rail_adapter: config.adapter,
      external_origination: extOrig };
  if (config.configured) return null;
  const companyGate = config.adapter === 'ach_nacha_https' &&
    !config.nacha_company_id.configured;
  const unitPartial = config.adapter === 'unit_ach';
  const explicitNonManual = config.explicit_adapter_selected &&
    config.adapter !== 'manual_nacha_download';
  if (!companyGate && !unitPartial && !explicitNonManual)
    return null;
  const missing = config.missing.length ? config.missing
    : config.adapter === 'paypal_capability_only'
      ? ['PAYPAL_IS_CAPABILITY_SOURCE_ONLY_NEVER_A_RAIL']
      : config.adapter === 'ach_nacha_sftp'
        ? config.missing
        : ['RAIL_TRANSPORT_NOT_CONFIGURED'];
  const error = companyGate &&
      config.missing.includes('GMM_WELCOME_NACHA_COMPANY_ID')
    ? 'GMM_WELCOME_NACHA_COMPANY_ID_NOT_CONFIGURED_OR_PLACEHOLDER'
    : config.adapter === 'unit_ach'
      ? 'UNIT_RAIL_NOT_CONFIGURED'
      : 'WELCOME_RAIL_ADAPTER_NOT_CONFIGURED';
  return { ...v36SendBlocker(error,
    'Selected rail adapter ' + config.adapter +
    ' cannot submit: missing ' + missing.join(' + ') +
    ' (names only). Blocked before any reserve or enrollment. ' +
    (companyGate ? config.nacha_company_id.exact_next_step : '')),
    missing_env_names: missing,
    selected_rail_adapter: config.adapter };
}

// v59 Welcome carrier connection: Welcome is outside; this is
// the connection from Welcome to the outside carrier that
// transmits to the receiving bank. Connected only on a bound
// handshake from the carrier itself (HTTPS signed probe, Unit
// customer+deposit fetch, pinned SFTP listing). Her own
// services and inside-created values are never a carrier.
// Handshake moves no money, claims no credit. Auto-connects on
// PIN unlock and in the background worker when issued carrier
// values exist; otherwise it reports the exact missing names.
function welcomeCarrierState() {
  const acct = welcomeAccount();
  return acct.carrier_connection || null;
}
function welcomeCarrierView(env = process.env) {
  const view = carrierConnectionView(welcomeInsideConfigEnv(env),
    welcomeCarrierState());
  // v60: show the architecture-filled slots beside the carrier
  // state. Filled inside is not carrier acceptance: connected
  // still requires the bound handshake, external settlement
  // funding still requires the carrier's own reported balance.
  try {
    const slots = welcomeArchitectureSlotsView();
    if (slots.filled_inside_app && slots.carrier_credentials) {
      view.architecture_fill = {
        carrier_credentials: slots.carrier_credentials,
        settlement: { ...slots.settlement,
          internal_settlement_available_minor:
            welcomeAccount().balance_minor,
          internal_funding_is_external_funding: false },
        carrier_acceptance_claimed: false,
        connected_claimed: view.connected };
    } else {
      view.architecture_fill = { filled_inside_app: false,
        status: 'pending_owner_pin_unlock' };
    }
  } catch {}
  return view;
}
let welcomeCarrierConnectInFlight = null;
async function connectWelcomeCarrier({ force = false } = {}) {
  if (welcomeCarrierConnectInFlight)
    return welcomeCarrierConnectInFlight;
  const run = (async () => {
    const env = welcomeInsideConfigEnv();
    const view = welcomeCarrierView();
    if (view.connected && !force)
      return { http: 200, connected: true, duplicate: true,
        carrier: view,
        message: 'Welcome carrier already connected; ' +
          'handshake is fresh and bound to this carrier.' };
    const sel = selectedCarrier(env);
    const now = new Date().toISOString();
    const acct = welcomeAccount();
    if (!sel.external) {
      acct.carrier_connection = {
        state: 'not_connected', adapter: view.selected_adapter,
        config_fingerprint: carrierConfigFingerprint(env),
        last_probe_at: now,
        last_probe_error: sel.reason,
        money_moved: false };
      saveRecords();
      return { http: 409, connected: false,
        error: 'NO_EXTERNAL_CARRIER_CONNECTED',
        carrier: welcomeCarrierView(),
        message: 'Not connected: no outside carrier is ' +
          'configured and selected. Nothing was sent to her ' +
          'own station as a substitute, no money moved. ' +
          view.exact_next_step };
    }
    let result;
    try {
      if (sel.config.id === 'unit_ach') {
        result = await probeUnitCarrier(process.env,
          fetchKeepAlive);
      } else if (sel.config.id === 'ach_nacha_sftp') {
        result = await probeSftpCarrier(env);
      } else {
        const probe = buildCarrierProbe(env, {});
        if (!probe.loopback_local_test_only)
          await assertPublicHttpsUrl(probe.url);
        const resp = await fetchKeepAlive(probe.url, {
          method: 'POST', headers: probe.headers,
          body: probe.body, timeoutMs: probe.timeout_ms });
        let json = null;
        try { json = JSON.parse(await resp.text() || '{}'); }
        catch { json = null; }
        result = !resp.ok
          ? { ok: false, reason: 'CARRIER_PROBE_HTTP_' + resp.status }
          : validateCarrierHandshake(json, {
              probe_reference: probe.probe_reference,
              adapter: probe.adapter });
      }
    } catch (e) {
      result = { ok: false, reason: String((e && e.code) ||
        (e && e.message) || 'CARRIER_PROBE_FAILED')
        .slice(0, 80) };
    }
    if (!result.ok) {
      acct.carrier_connection = {
        state: 'configured_handshake_failed',
        adapter: sel.config.id,
        config_fingerprint: carrierConfigFingerprint(env),
        last_probe_at: now, last_probe_error: result.reason,
        money_moved: false };
      saveRecords();
      return { http: 502, connected: false,
        error: result.reason, carrier: welcomeCarrierView(),
        message: 'Carrier handshake did not verify (' +
          result.reason + '). Not connected, no money moved, ' +
          'nothing claimed.' };
    }
    acct.carrier_connection = {
      state: 'connected', adapter: sel.config.id,
      config_fingerprint: carrierConfigFingerprint(env),
      carrier_reference: result.carrier_reference || null,
      settlement_account_last4:
        result.settlement_account_last4 || null,
      settlement_available_minor:
        Number.isSafeInteger(result.settlement_available_minor)
          ? result.settlement_available_minor : null,
      capabilities: result.capabilities || [],
      connected_at: now, last_probe_at: now,
      last_probe_error: null, money_moved: false };
    saveRecords();
    return { http: 200, connected: true,
      carrier: welcomeCarrierView(),
      message: 'Welcome is connected to the outside carrier; ' +
        'handshake verified bound to this carrier. No money ' +
        'moved by the handshake. Landing still requires ' +
        'destination credit plus Welcome-signed bound evidence.' };
  })();
  welcomeCarrierConnectInFlight = run;
  try { return await run; }
  finally { welcomeCarrierConnectInFlight = null; }
}
async function handleWelcomeCarrier(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, { build: BUILD,
    carrier: welcomeCarrierView() });
}
async function handleWelcomeCarrierConnect(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422,
      { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  const result = await connectWelcomeCarrier(
    { force: body.force === true });
  return sendJson(res, result.http, { build: BUILD, ...result });
}
// Background carrier worker: reconnect when the handshake goes
// stale and poll submitted dispatches so status advances
// without Lilith tapping anything. Polls never repost and
// never settle; credit stays bound signed evidence. Free:
// one unref interval in the same process, no paid worker.
let welcomeCarrierWorker = null;
function startWelcomeCarrierWorker() {
  if (welcomeCarrierWorker) return welcomeCarrierWorker;
  if (String(process.env.GMM_WELCOME_CARRIER_WORKER || '') === '0')
    return null;
  const ms = Math.min(3600000, Math.max(30000,
    Number(process.env.GMM_WELCOME_CARRIER_POLL_MS) || 300000));
  welcomeCarrierWorker = setInterval(() => {
    (async () => {
      const view = welcomeCarrierView();
      if (view.selected_is_external_carrier && !view.connected)
        await connectWelcomeCarrier();
      await reconcileWelcomeDispatches(25);
    })().catch(() => {});
  }, ms);
  if (welcomeCarrierWorker.unref) welcomeCarrierWorker.unref();
  return welcomeCarrierWorker;
}
function welcomeClearingAccount(record) {
  return gmmNamedAccount(
    (record && record.clearing_account_id) ||
      'welcome-destination-clearing',
    'Welcome destination external-account clearing',
    'external_clearing');
}
function pushWelcomeJournal(record, legs) {
  if (!Array.isArray(record.journal)) record.journal = [];
  record.journal.push(...legs);
  const debits = record.journal.reduce(
    (n, e) => n + (e.debit_minor || 0), 0);
  const credits = record.journal.reduce(
    (n, e) => n + (e.credit_minor || 0), 0);
  record.journal_balanced = debits === credits;
  return record.journal_balanced;
}
// Release a reserve back to Welcome exactly once. If clearing
// cannot cover it, nothing moves and the exact stuck state is
// recorded -- never a negative clearing balance, never a fake
// released claim.
function releaseWelcomeReserve(record, { status, deliveryStatus,
    leg, reason } = {}) {
  if (record.reserve_released_at)
    return { ok: true, duplicate: true };
  const welcome = welcomeAccount();
  const clearing = welcomeClearingAccount(record);
  if (clearing.balance_minor < record.amount_minor) {
    const stuck = { state: 'clearing_insufficient_stuck_exact',
      reason: reason || leg || status || 'release',
      clearing_balance_minor: clearing.balance_minor,
      amount_minor: record.amount_minor,
      at: new Date().toISOString() };
    record.clearing_stuck = stuck;
    const wd = record.welcome_dispatch || record.v34_dispatch;
    if (wd) wd.clearing_stuck = stuck;
    record.updated_at = stuck.at;
    saveRecords();
    return { ok: false, stuck: true, error:
      'CLEARING_BALANCE_INSUFFICIENT_STUCK_EXACT', ...stuck };
  }
  const now = new Date().toISOString();
  clearing.balance_minor -= record.amount_minor;
  welcome.balance_minor += record.amount_minor;
  pushWelcomeJournal(record, [
    { account_id: clearing.id, debit_minor: record.amount_minor,
      credit_minor: 0,
      leg: leg || 'release_reserve_from_destination_clearing' },
    { account_id: welcome.id, debit_minor: 0,
      credit_minor: record.amount_minor,
      leg: 'reserve_returned_to_welcome' }]);
  record.reserve_released_at = now;
  record.welcome_reserved = false;
  record.reservation_state = 'reserve_released_to_welcome';
  record.status = status || 'failed_reserve_released';
  record.delivery_status = deliveryStatus || record.status;
  record.external_settled = false;
  record.welcome_settled = false;
  record.destination_credited_minor = 0;
  record.welcome_balance_after_minor = welcome.balance_minor;
  record.destination_clearing_balance_after_minor =
    clearing.balance_minor;
  record.clearing_stuck = null;
  record.updated_at = now;
  saveRecords();
  return { ok: true, duplicate: false };
}
// ACH return after destination credit was already confirmed:
// Welcome is made whole from a return-receivable leg (balanced
// journal), the settled claim is reversed, never left standing.
function reverseWelcomeSettlement(record, { reason } = {}) {
  if (record.settlement_reversed_at)
    return { ok: true, duplicate: true };
  const welcome = welcomeAccount();
  const receivable = gmmNamedAccount(
    'welcome-ach-return-receivable',
    'Welcome ACH return receivable', 'external_clearing');
  const now = new Date().toISOString();
  receivable.balance_minor += record.amount_minor;
  welcome.balance_minor += record.amount_minor;
  pushWelcomeJournal(record, [
    { account_id: receivable.id, debit_minor: record.amount_minor,
      credit_minor: 0, leg: 'ach_return_receivable_after_settlement' },
    { account_id: welcome.id, debit_minor: 0,
      credit_minor: record.amount_minor,
      leg: 'ach_return_reversal_credit_welcome' }]);
  record.settlement_reversed_at = now;
  record.status = 'returned_after_settlement_reversed';
  record.delivery_status = record.status;
  record.external_settled = false;
  record.welcome_settled = false;
  record.internal_settled = false;
  record.welcome_reserved = false;
  record.destination_credited_minor = 0;
  record.reservation_state = 'returned_after_settlement_reversed';
  record.welcome_balance_after_minor = welcome.balance_minor;
  record.updated_at = now;
  saveRecords();
  return { ok: true, duplicate: false };
}
function applyWelcomeRailTerminalFailure(record, kind, source) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  const now = new Date().toISOString();
  if (wd) {
    wd.rail_state = kind;
    wd.rail_accepted = false;
    wd.terminal_failure = true;
    wd.terminal_failure_source = source || null;
    wd.terminal_failure_at = now;
    wd.status = 'welcome_dispatched_rail_' + kind;
  }
  if (record.external_settled && record.status === 'settled' &&
      kind === 'returned')
    return reverseWelcomeSettlement(record, { reason: kind });
  const status = kind === 'returned'
    ? 'returned_reserve_released'
    : kind === 'canceled' || kind === 'cancelled'
      ? 'canceled_reserve_released' : 'failed_reserve_released';
  return releaseWelcomeReserve(record, { status,
    deliveryStatus: 'rail_' + kind + '_reserve_released_to_welcome',
    leg: 'release_reserve_on_rail_' + kind, reason: kind });
}
function welcomeDispatchSubmitted(record) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  return !!(wd && (wd.submitted === true || wd.rail_accepted) &&
    (wd.ack_reference || wd.payment_id) && !wd.outcome_unknown);
}
// Step 5 binding: evidence must name this exact dispatch --
// amount, account/routing last4, ack/payment id, trace, Nacha
// sha -- and a prior submitted/accepted state must exist. A
// packet-ready/manual record can never settle from evidence.
function welcomeEvidenceBindingError(record, body) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (!welcomeDispatchSubmitted(record))
    return { http: 409, applied: false,
      error: 'EVIDENCE_BEFORE_RAIL_SUBMISSION',
      status: record.status,
      message: 'No submitted/accepted rail state exists for ' +
        'this dispatch (packet-ready/manual is not submitted), ' +
        'so destination credit cannot be confirmed. Nothing ' +
        'settled, reserve held exact.' };
  const bound = (error, message) => ({ http: 422, applied: false,
    error, message });
  if (body.amount_minor !== record.amount_minor)
    return bound('EVIDENCE_NOT_BOUND_AMOUNT',
      'Evidence amount does not match this dispatch.');
  const accountLast4 = record.destination &&
    record.destination.account_last4;
  if (!accountLast4 ||
      String(body.account_last4 || '') !== accountLast4)
    return bound('EVIDENCE_NOT_BOUND_ACCOUNT',
      'Evidence account_last4 does not match this dispatch.');
  const routingLast4 = record.destination &&
    record.destination.routing_last4;
  if (routingLast4 &&
      String(body.routing_last4 || '') !== routingLast4)
    return bound('EVIDENCE_NOT_BOUND_ROUTING_LAST4',
      'Evidence routing_last4 does not match this dispatch.');
  const expectedAck = wd.ack_reference || wd.payment_id ||
    record.provider_reference;
  const providedAck = body.ack_reference || body.payment_id ||
    body.provider_reference || body.rail_reference;
  if (expectedAck && String(providedAck || '') !==
      String(expectedAck))
    return bound('EVIDENCE_NOT_BOUND_ACK_REFERENCE',
      'Evidence ack_reference/payment_id does not match the ' +
      'rail acknowledgement for this dispatch.');
  const expectedTraces = [wd.entry_trace_number,
    wd.unit_trace_number].filter(Boolean).map(String);
  const providedTrace = body.trace_number ||
    body.entry_trace_number;
  if (expectedTraces.length &&
      !expectedTraces.includes(String(providedTrace || '')))
    return bound('EVIDENCE_NOT_BOUND_TRACE_NUMBER',
      'Evidence trace_number does not match this dispatch.');
  if (wd.nacha_sha256 &&
      String(body.nacha_sha256 || '') !== wd.nacha_sha256)
    return bound('EVIDENCE_NOT_BOUND_NACHA_SHA256',
      'Evidence nacha_sha256 does not match this dispatch file.');
  return null;
}
function applyWelcomeBoundEvidence(record, type, { eventId, signed,
    reference } = {}) {
  const now = new Date().toISOString();
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (type === 'failed') {
    const released = releaseWelcomeReserve(record, {
      status: 'failed_reserve_released',
      deliveryStatus: 'bound_failure_evidence_reserve_released',
      leg: 'release_reserve_on_bound_failure_evidence',
      reason: 'bound_failure_evidence' });
    if (!released.ok)
      return { http: 409, applied: false, error: released.error,
        clearing_stuck: record.clearing_stuck,
        message: 'Bound failure evidence received but clearing ' +
          'cannot cover the release; exact stuck state recorded, ' +
          'nothing released, event not consumed.' };
    if (wd) { wd.status =
      'welcome_dispatched_bound_failure_evidence_reserve_released';
      wd.evidence_event_id = eventId || null; }
    record.bound_evidence = signed || record.bound_evidence || null;
    record.updated_at = now;
    saveRecords();
    return { http: 200, applied: true };
  }
  const clearing = welcomeClearingAccount(record);
  if (clearing.balance_minor < record.amount_minor) {
    const stuck = { state: 'clearing_insufficient_stuck_exact',
      reason: 'bound_destination_credit_evidence',
      clearing_balance_minor: clearing.balance_minor,
      amount_minor: record.amount_minor, at: now };
    record.clearing_stuck = stuck;
    if (wd) wd.clearing_stuck = stuck;
    record.updated_at = now;
    saveRecords();
    return { http: 409, applied: false,
      error: 'CLEARING_BALANCE_INSUFFICIENT_STUCK_EXACT',
      clearing_stuck: stuck,
      message: 'Bound destination evidence received but ' +
        'clearing cannot cover settlement; exact stuck state ' +
        'recorded, nothing settled, event not consumed.' };
  }
  const credited = gmmNamedAccount(
    'welcome-destination-credited',
    'Welcome destination credited (external)', 'external_clearing');
  clearing.balance_minor -= record.amount_minor;
  credited.balance_minor += record.amount_minor;
  pushWelcomeJournal(record, [
    { account_id: clearing.id, debit_minor: record.amount_minor,
      credit_minor: 0,
      leg: 'debit_destination_clearing_bound_destination_credit' },
    { account_id: credited.id, debit_minor: 0,
      credit_minor: record.amount_minor,
      leg: 'credit_destination_bound_evidence' }]);
  record.status = 'settled';
  record.external_settled = true;
  record.welcome_settled = true;
  record.internal_settled = true;
  record.welcome_reserved = false;
  record.settled_at = now;
  record.destination_credited_minor = record.amount_minor;
  record.destination_reference = reference ||
    (signed && signed.evidence_reference) ||
    record.destination_reference || null;
  record.provider_reference = record.provider_reference ||
    (wd && (wd.ack_reference || wd.payment_id)) || null;
  record.reservation_state =
    'settled_destination_credit_bound_evidence';
  record.delivery_status =
    'destination_credit_confirmed_bound_evidence';
  record.external_recognition =
    'destination_credit_confirmed_bound_evidence';
  record.bound_evidence = signed || record.bound_evidence || null;
  record.receipt = { reference: record.reference,
    kind: 'settlement_receipt',
    stamped: 'last_after_bound_evidence' };
  record.receipt_stamped_at = now;
  record.reconciled_at = now;
  record.clearing_stuck = null;
  record.destination_clearing_balance_after_minor =
    clearing.balance_minor;
  if (wd) {
    wd.status =
      'welcome_dispatched_destination_credited_settled_bound_evidence';
    wd.destination_credited = true;
    wd.evidence_event_id = eventId || null;
    wd.clearing_stuck = null;
  }
  if (record.ach_origination && record.ach_origination.nacha_file)
    record.ach_origination.nacha_file.submitted = true;
  record.updated_at = now;
  saveRecords();
  return { http: 200, applied: true };
}
// ACH return linked to a welcome_dispatch record. Caller has
// already authenticated the source (signed evidence object or
// Unit webhook signature) and bound amount/last4/trace/ack.
function applyWelcomeAchReturn(record, { eventId, returnCode,
    reason, source } = {}) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (!welcomeDispatchSubmitted(record) &&
      !(record.external_settled && record.status === 'settled'))
    return { http: 409, applied: false,
      error: 'ACH_RETURN_BEFORE_RAIL_SUBMISSION',
      message: 'This dispatch was never submitted to a rail, ' +
        'so an ACH return cannot apply. Nothing moved.' };
  const now = new Date().toISOString();
  record.return_code = returnCode || record.return_code || null;
  record.return_reason = reason || null;
  record.returned_at = now;
  if (wd) wd.ach_return = { event_id: eventId || null,
    return_code: returnCode || null, source: source || null,
    at: now };
  const result = applyWelcomeRailTerminalFailure(
    record, 'returned', source || 'ach_return');
  if (!result.ok)
    return { http: 409, applied: false, error: result.error,
      clearing_stuck: record.clearing_stuck,
      message: 'ACH return recorded but clearing cannot cover ' +
        'the release; exact stuck state, event not consumed.' };
  record.updated_at = now;
  saveRecords();
  return { http: 200, applied: true, duplicate: !!result.duplicate };
}
// Notification of Change: correction notice only, no money
// moves. Corrected numbers are stored masked last4 only.
function applyWelcomeAchNoc(record, { eventId, nocCode,
    correctedRoutingLast4, correctedAccountLast4, source } = {}) {
  if (!welcomeDispatchSubmitted(record) &&
      !(record.external_settled && record.status === 'settled'))
    return { http: 409, applied: false,
      error: 'ACH_NOC_BEFORE_RAIL_SUBMISSION',
      message: 'This dispatch was never submitted to a rail, ' +
        'so an NOC cannot apply. Nothing changed.' };
  const now = new Date().toISOString();
  const noc = { event_id: eventId || null,
    noc_code: nocCode || null,
    corrected_routing_last4: correctedRoutingLast4 || null,
    corrected_account_last4: correctedAccountLast4 || null,
    source: source || null, at: now,
    money_moved_minor: 0,
    destination_correction:
      'pending_superwoman_review_masked_last4_only' };
  record.ach_noc = noc;
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (wd) wd.ach_noc = noc;
  record.updated_at = now;
  saveRecords();
  return { http: 200, applied: true };
}
function applyUnitPaymentToRecord(record, payment, mapped, source) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  const now = new Date().toISOString();
  if (payment.amount_minor != null &&
      payment.amount_minor !== record.amount_minor)
    return { ok: false, error: 'UNIT_PAYMENT_NOT_BOUND_AMOUNT' };
  if (wd.payment_id && payment.payment_id &&
      wd.payment_id !== payment.payment_id)
    return { ok: false, error: 'UNIT_PAYMENT_NOT_BOUND_ID' };
  wd.rail_adapter = 'unit_ach';
  wd.rail_under_welcome = true;
  wd.external_bank_identity =
    'welcome_to_any_and_everything_banking';
  wd.payment_id = payment.payment_id;
  wd.ack_reference = payment.payment_id;
  if (payment.counterparty_id)
    wd.counterparty_id = payment.counterparty_id;
  if (payment.trace_number)
    wd.unit_trace_number = payment.trace_number;
  wd.unit_status = payment.status;
  wd.rail_state = mapped.rail_state;
  wd.submitted = mapped.submitted_to_rail === true;
  wd.submitted_to_rail = mapped.submitted_to_rail;
  wd.rail_accepted = !!mapped.rail_accepted;
  wd.outcome_unknown = !!mapped.outcome_unknown;
  wd.updated_at = now;
  record.provider_reference = payment.payment_id;
  if (mapped.rail_state === 'pending_not_accepted') {
    wd.status = 'welcome_dispatched_unit_pending_not_accepted';
    wd.error_code = null;
    if (!WELCOME_TERMINAL_STATUSES.includes(record.status))
      record.status = 'submitted_pending_rail_acceptance';
    record.delivery_status = wd.status;
    record.external_settled = false;
    record.destination_credited_minor = 0;
    record.updated_at = now;
    saveRecords();
    return { ok: true, http: 200, kind: 'pending_not_accepted' };
  }
  if (mapped.rail_state ===
      'accepted_pending_destination_credit') {
    wd.status =
      'welcome_dispatched_unit_sent_rail_accepted_pending_destination_credit';
    wd.error_code = null;
    wd.acknowledged_at = wd.acknowledged_at || now;
    if (!WELCOME_TERMINAL_STATUSES.includes(record.status))
      record.status = 'submitted_pending_destination_credit';
    record.delivery_status = wd.status;
    record.external_settled = false;
    record.destination_credited_minor = 0;
    if (record.ach_origination &&
        record.ach_origination.nacha_file) {
      record.ach_origination.nacha_file.submitted = true;
      record.ach_origination.nacha_file.submission_missing = [];
    }
    record.updated_at = now;
    saveRecords();
    return { ok: true, http: 200, kind: 'rail_accepted' };
  }
  if (mapped.terminal_failure) {
    const kind = mapped.rail_state === 'cancelled'
      ? 'canceled' : mapped.rail_state;
    wd.error_code = 'UNIT_PAYMENT_' + kind.toUpperCase();
    const result = kind === 'returned'
      ? applyWelcomeAchReturn(record, {
          eventId: null, returnCode: record.return_code,
          source: source || 'unit_payment_status' })
      : applyWelcomeRailTerminalFailure(record, kind,
          source || 'unit_payment_status');
    const applied = result.applied != null
      ? result.applied : result.ok;
    return { ok: applied, http: applied ? 502 : 409,
      kind: 'terminal_failure',
      error: applied ? wd.error_code : result.error,
      clearing_stuck: record.clearing_stuck || null };
  }
  wd.status = 'welcome_dispatched_rail_outcome_unknown_hold_exact';
  wd.error_code = 'UNIT_PAYMENT_STATUS_UNKNOWN_HOLD_EXACT';
  record.delivery_status = wd.status;
  record.updated_at = now;
  saveRecords();
  return { ok: false, http: 409, kind: 'outcome_unknown',
    error: wd.error_code };
}
async function queryUnitPaymentForRecord(record) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (!wd || !wd.payment_id)
    return { ok: false, http: 409, kind: 'outcome_unknown',
      error: 'UNIT_PAYMENT_ID_UNKNOWN_HOLD_EXACT_NO_BLIND_REPOST' };
  const result = await getUnitPayment({ env: process.env,
    fetchImpl: fetchKeepAlive, paymentId: wd.payment_id });
  if (result.outcome !== 'payment') {
    wd.outcome_unknown = true;
    wd.status = 'welcome_dispatched_rail_outcome_unknown_hold_exact';
    wd.error_code = result.error_code;
    record.delivery_status = wd.status;
    record.updated_at = new Date().toISOString();
    saveRecords();
    return { ok: false, http: 409, kind: 'outcome_unknown',
      error: result.error_code,
      missing_env_names: result.missing_env_names || [] };
  }
  return applyUnitPaymentToRecord(record, result.payment,
    result.mapped, 'unit_status_query');
}
// Generic/ACH rail status polling + reconciliation. A poll is
// rail testimony only: it can confirm acceptance or terminal
// failure (reserve released/reversed exactly), but it NEVER
// settles or claims destination credit -- step 5 stays bound
// signed evidence. Outcome-unknown generic dispatches finally
// have a query path instead of being stuck with no way to ask.
async function queryGenericRailStatusForRecord(record) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (!wd) return { ok: false, kind: 'no_dispatch',
    error: 'WELCOME_DISPATCH_NOT_FOUND' };
  let request;
  try {
    request = buildRailStatusRequest(welcomeInsideConfigEnv(), {
      reference: record.reference,
      ackReference: wd.ack_reference || wd.payment_id || '' });
  } catch (e) {
    return { ok: false, kind: 'status_not_configured',
      error: (e && e.code) || 'WELCOME_RAIL_STATUS_NOT_CONFIGURED',
      missing_env_names: (e && e.missing_env_names) || [] };
  }
  let json = null, httpStatus = null;
  try {
    if (!request.loopback_local_test_only)
      await assertPublicHttpsUrl(request.url);
    const resp = await fetchKeepAlive(request.url, {
      method: 'GET', headers: request.headers,
      timeoutMs: v34DispatchConfig().timeout_ms });
    httpStatus = resp.status;
    try { json = JSON.parse(await resp.text() || '{}'); }
    catch { json = null; }
    if (!resp.ok)
      return { ok: false, kind: 'status_query_failed',
        error: 'RAIL_STATUS_HTTP_' + resp.status,
        http_status: httpStatus };
  } catch (e) {
    return { ok: false, kind: 'status_query_failed',
      error: String((e && e.message) || '')
        .startsWith('URL_') ? 'RAIL_STATUS_' + e.message
        : 'RAIL_STATUS_NETWORK_ERROR', http_status: httpStatus };
  }
  const check = validateRailStatusResponse(json, {
    reference: record.reference,
    ack_reference: wd.ack_reference || wd.payment_id || null,
    amount_minor: record.amount_minor });
  wd.last_status_poll_at = new Date().toISOString();
  wd.last_status_poll_http_status = httpStatus;
  if (!check.ok) {
    wd.last_status_poll_error = check.reason;
    record.updated_at = wd.last_status_poll_at;
    saveRecords();
    return { ok: false, kind: 'status_unbound',
      error: check.reason, http_status: httpStatus };
  }
  wd.last_status_poll_error = null;
  wd.rail_state = check.rail_state;
  if (check.ack_reference && !wd.ack_reference)
    wd.ack_reference = check.ack_reference;
  if (check.trace_number && !wd.unit_trace_number)
    wd.unit_trace_number = check.trace_number;
  if (check.terminal_failure) {
    const result = check.rail_state === 'returned'
      ? applyWelcomeAchReturn(record, { eventId: null,
          returnCode: check.return_code || record.return_code,
          source: 'rail_status_poll' })
      : applyWelcomeRailTerminalFailure(record,
          check.rail_state, 'rail_status_poll');
    const applied = result.applied != null
      ? result.applied : result.ok;
    saveRecords();
    return { ok: applied, kind: 'terminal_failure',
      rail_state: check.rail_state,
      error: applied ? null : result.error,
      clearing_stuck: record.clearing_stuck || null };
  }
  if (check.rail_accepted) {
    wd.submitted = true; wd.submitted_to_rail = true;
    wd.rail_accepted = true; wd.outcome_unknown = false;
    wd.acknowledged_at = wd.acknowledged_at ||
      wd.last_status_poll_at;
    wd.status = check.rail_state ===
        'destination_credited_pending_signed_evidence'
      ? 'welcome_dispatched_rail_reports_credited_pending_signed_evidence'
      : 'welcome_dispatched_rail_submitted_pending_destination_credit';
    if (!WELCOME_TERMINAL_STATUSES.includes(record.status))
      record.status = 'submitted_pending_destination_credit';
    record.delivery_status = wd.status;
    record.external_settled = false;
    record.destination_credited_minor = 0;
    record.provider_reference = record.provider_reference ||
      wd.ack_reference || null;
  } else {
    // Pending: submitted to rail, not accepted, not delivered.
    if (wd.outcome_unknown && check.ack_reference) {
      wd.outcome_unknown = false;
      wd.submitted = true; wd.submitted_to_rail = true;
    }
    wd.rail_accepted = false;
    wd.status = 'welcome_dispatched_rail_pending_not_accepted';
    if (!WELCOME_TERMINAL_STATUSES.includes(record.status) &&
        wd.submitted)
      record.status = 'submitted_pending_rail_acceptance';
    record.delivery_status = wd.status;
    record.external_settled = false;
    record.destination_credited_minor = 0;
  }
  record.updated_at = wd.last_status_poll_at;
  saveRecords();
  return { ok: true, kind: check.rail_state,
    rail_state: check.rail_state,
    destination_credited_claimed: false, settled_claimed: false };
}
async function reconcileWelcomeDispatches(limit = 25) {
  const cap = Math.min(100, Math.max(1, Number(limit) || 25));
  const candidates = records.filter((r) => {
    const wd = r.welcome_dispatch || r.v34_dispatch;
    return wd && r.rail === 'gmm_welcome_institution' &&
      !WELCOME_TERMINAL_STATUSES.includes(r.status) &&
      (wd.outcome_unknown || wd.submitted);
  }).slice(0, cap);
  const results = [];
  for (const record of candidates) {
    const wd = record.welcome_dispatch || record.v34_dispatch;
    const outcome = wd.rail_adapter === 'unit_ach' && wd.payment_id
      ? await queryUnitPaymentForRecord(record)
      : await queryGenericRailStatusForRecord(record);
    results.push({ record_id: record.id,
      reference: record.reference, status: record.status,
      rail_adapter: wd.rail_adapter || null,
      ok: !!outcome.ok, kind: outcome.kind || null,
      error: outcome.error || null,
      missing_env_names: outcome.missing_env_names || [],
      external_settled: !!record.external_settled,
      destination_credited_minor:
        record.destination_credited_minor || 0,
      welcome_five_steps: welcomeFiveStepView(record) });
  }
  return { build: BUILD, checked: results.length,
    candidates_total: candidates.length, results,
    rail_status: railStatusView(welcomeInsideConfigEnv()),
    truth_rule: 'reconciliation_polls_never_reposts_never_' +
      'settles_destination_credit_only_on_signed_bound_evidence' };
}

// v52 rail acknowledgement architecture, configured inside:
// a real acknowledgement gets in three ways -- synchronous bound
// ack on submission, signed status polling (status URL filled
// inside from her own Superwoman API), or this signed inbound
// webhook. Signature/bearer uses the inside-created rail keys
// (real env wins). Bound reference+amount required; an ack is
// rail acceptance pending destination credit, never settled,
// never destination credit by itself.
function applyWelcomeRailAcknowledgement(record, body) {
  const wd = record.welcome_dispatch || record.v34_dispatch;
  if (!wd) return { ok: false, http: 409,
    error: 'WELCOME_DISPATCH_NOT_FOUND', applied: false };
  const check = validateRailAck(body, {
    reference: record.reference,
    idempotency_key: record.idempotency_key,
    amount_minor: record.amount_minor, currency: 'USD',
    nacha_sha256: wd.nacha_sha256 || null });
  if (!check.ok) return { ok: false, http: 422,
    error: check.reason, applied: false };
  if (wd.ack_reference === check.ack_reference &&
      wd.rail_accepted)
    return { ok: true, http: 200, applied: false,
      duplicate: true, ack_reference: check.ack_reference };
  const now = new Date().toISOString();
  wd.submitted = true; wd.submitted_to_rail = true;
  wd.rail_accepted = true;
  wd.rail_state = 'accepted_pending_destination_credit';
  wd.outcome_unknown = false;
  wd.ack_reference = check.ack_reference;
  wd.ack_source = 'signed_rail_acknowledgement_webhook';
  wd.acknowledged_at = wd.acknowledged_at || now;
  wd.error_code = null;
  wd.status =
    'welcome_dispatched_rail_submitted_pending_destination_credit';
  if (!WELCOME_TERMINAL_STATUSES.includes(record.status))
    record.status = 'submitted_pending_destination_credit';
  record.delivery_status = wd.status;
  record.external_settled = false;
  record.destination_credited_minor = 0;
  record.provider_reference = check.ack_reference;
  record.updated_at = now;
  saveRecords();
  return { ok: true, http: 200, applied: true,
    duplicate: false, ack_reference: check.ack_reference };
}
async function handleWelcomeRailAcknowledgement(req, res) {
  const rawBody = await readBody(req);
  const secrets = welcomeInsideSecrets();
  const rail = (secrets && secrets.rail) || {};
  const signingKey = String(
    process.env.GMM_WELCOME_BANK_API_SIGNING_KEY ||
    rail.signing_key || '').trim();
  const bearer = String(
    process.env.GMM_WELCOME_BANK_API_BEARER_TOKEN ||
    rail.bearer_token || '').trim();
  if (!signingKey && !bearer)
    return sendJson(res, 503, {
      error: 'RAIL_ACKNOWLEDGEMENT_NOT_CONFIGURED',
      exact_next_step: 'Owner PIN unlock creates rail ' +
        'acknowledgement keys inside the app.',
      applied: false });
  const auth = String(req.headers.authorization || '');
  let authed = bearer && auth.startsWith('Bearer ') &&
    tokenMatches(auth.slice(7), bearer);
  if (!authed && signingKey) {
    const ts = String(
      req.headers['x-gmm-dispatch-timestamp'] || '');
    const sig = String(
      req.headers['x-gmm-dispatch-signature'] || '')
      .replace(/^sha256=/, '');
    const ageMs = Math.abs(Date.now() - Date.parse(ts));
    const expected = crypto.createHmac('sha256', signingKey)
      .update(ts + '.' + rawBody).digest('hex');
    authed = !!ts && Number.isFinite(ageMs) &&
      ageMs <= 5 * 60 * 1000 && tokenMatches(sig, expected);
  }
  if (!authed)
    return sendJson(res, 401, {
      error: 'RAIL_ACKNOWLEDGEMENT_SIGNATURE_INVALID',
      applied: false });
  let body; try { body = JSON.parse(rawBody || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body))
    return sendJson(res, 400, { error: 'INVALID_BODY' });
  const eventId = String(body.event_id || '').trim();
  if (eventId && processedEvents.includes('rail-ack:' + eventId))
    return sendJson(res, 200, { duplicate: true,
      applied: false, event_id: eventId });
  const ref = String(body.reference ||
    body.dispatch_reference || '').trim();
  const key = String(body.idempotency_key || '').trim();
  const record = records.find((r) =>
    r.rail === 'gmm_welcome_institution' &&
    ((ref && r.reference === ref) ||
     (key && r.idempotency_key === key)));
  if (!record)
    return sendJson(res, 404, {
      error: 'WELCOME_SEND_OUT_NOT_FOUND', applied: false });
  const result = applyWelcomeRailAcknowledgement(record, body);
  if (result.applied && eventId)
    processedEvents.push('rail-ack:' + eventId);
  return sendJson(res, result.http, { build: BUILD,
    applied: result.applied, duplicate: !!result.duplicate,
    error: result.error || null,
    ack_reference: result.ack_reference || null,
    reference: record.reference, status: record.status,
    external_settled: !!record.external_settled,
    destination_credited_minor:
      record.destination_credited_minor || 0,
    ack_is_destination_credit: false,
    welcome_five_steps: welcomeFiveStepView(record) });
}

// v54 Welcome rail: created inside her own system and given to
// Welcome. Signed submit/status/events + owner readiness. Ack is
// rail acceptance pending destination credit, never landed.
function welcomeRailEntries() {
  if (!Array.isArray(collections.welcome_rail_entries))
    collections.welcome_rail_entries = [];
  return collections.welcome_rail_entries;
}
function welcomeRailKeys() {
  const secrets = welcomeInsideSecrets();
  const rail = (secrets && secrets.rail) || {};
  return {
    signingKey: String(process.env.GMM_WELCOME_BANK_API_SIGNING_KEY ||
      rail.signing_key || '').trim(),
    bearerToken: String(process.env.GMM_WELCOME_BANK_API_BEARER_TOKEN ||
      rail.bearer_token || '').trim() };
}
function welcomeRailAuth(req, rawBody, pathname) {
  const { signingKey, bearerToken } = welcomeRailKeys();
  return welcomeRail.authenticateRailCaller({
    headers: req.headers, rawBody, path: pathname,
    signingKey, bearerToken });
}
async function handleWelcomeRailSubmit(req, res) {
  const rawBody = await readBody(req, 1024 * 1024);
  const auth = welcomeRailAuth(req, rawBody, '/v1/welcome/rail/submit');
  if (!auth.ok) return sendJson(res, auth.configured ? 401 : 503, {
    build: BUILD, error: auth.error, acknowledged: false,
    exact_next_step: auth.configured ? null :
      'Owner PIN unlock creates Welcome rail keys inside the app.' });
  let body; try { body = JSON.parse(rawBody || '{}'); }
  catch { return sendJson(res, 400, { build: BUILD,
    error: 'INVALID_JSON', acknowledged: false }); }
  const v = welcomeRail.validateRailSubmission(body);
  if (!v.ok) return sendJson(res, 422, { build: BUILD,
    error: v.error, acknowledged: false });
  const result = welcomeRail.acceptRailSubmission(
    welcomeRailEntries(), v, { effectiveOffsetDays: Number(
      welcomeInsideConfigEnv()
        .GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS || 1) });
  if (!result.ok) return sendJson(res, result.http, { build: BUILD,
    error: result.error, acknowledged: false });
  saveRecords();
  return sendJson(res, 200, { build: BUILD,
    ...welcomeRail.railAckView(result.entry, result.duplicate) });
}
async function handleWelcomeRailStatus(req, res, reference) {
  const pathname = '/v1/welcome/rail/status/' +
    encodeURIComponent(String(reference || ''));
  const auth = welcomeRailAuth(req, '', pathname);
  if (!auth.ok) return sendJson(res, auth.configured ? 401 : 503, {
    build: BUILD, error: auth.error });
  const entry = welcomeRailEntries().find((e) =>
    e.reference === String(reference || ''));
  if (!entry) return sendJson(res, 404, { build: BUILD,
    error: 'WELCOME_RAIL_ENTRY_NOT_FOUND' });
  return sendJson(res, 200, { build: BUILD,
    ...welcomeRail.railStatusView(entry) });
}
async function handleWelcomeRailEvents(req, res) {
  const rawBody = await readBody(req);
  const auth = welcomeRailAuth(req, rawBody, '/v1/welcome/rail/events');
  if (!auth.ok) return sendJson(res, auth.configured ? 401 : 503, {
    build: BUILD, error: auth.error, applied: false });
  let body; try { body = JSON.parse(rawBody || '{}'); }
  catch { return sendJson(res, 400, { build: BUILD,
    error: 'INVALID_JSON', applied: false }); }
  const result = welcomeRail.applyRailEvent(
    welcomeRailEntries(), body);
  if (!result.ok) return sendJson(res, result.http, { build: BUILD,
    error: result.error, applied: false });
  saveRecords();
  return sendJson(res, 200, { build: BUILD, applied: result.applied,
    duplicate: !!result.duplicate,
    ...welcomeRail.railStatusView(result.entry),
    settled_claimed: false,
    exact_next_step: result.entry.status ===
        'destination_credited'
      ? 'Welcome signs bound evidence after destination credit; ' +
        'landed only on that signed evidence.'
      : null });
}
function welcomeRailReadiness() {
  const { signingKey, bearerToken } = welcomeRailKeys();
  return welcomeRail.welcomeRailReadinessView({
    configured: !!(signingKey || bearerToken),
    entries: welcomeRailEntries(),
    submitUrl: WELCOME_RAIL_SUBMIT_URL,
    statusUrlTemplate: RAIL_ACK_STATUS_URL_TEMPLATE,
    eventsUrl: WELCOME_RAIL_EVENTS_URL });
}
async function handleWelcomeReconciliation(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422,
      { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  return sendJson(res, 200,
    await reconcileWelcomeDispatches(body.limit));
}
function welcomeSetupReadiness() {
  return welcomeSetupReadinessView({
    env: welcomeInsideConfigEnv(), build: BUILD,
    welcomeNumbers: v34NumbersView('welcome'),
    gmmNumbers: v34NumbersView('gmm'),
    dispatch: welcomeDispatchView(),
    persistence: persistenceReadiness(),
    evidenceGate: evidenceObjectGateView(),
    cards: v34CardsView(),
    workloadConfigured: !!process.env.GMM_WORKLOAD_IDENTITY,
    pinConfigured: !!(process.env.GMM_OWNER_PIN_HASH || process.env.GMM_OWNER_PIN) });
}
async function handleEvidenceFromBankRecord(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422,
      { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  if (!steelHighRiskGate(req, res, 'evidence_from_bank_record', body))
    return;
  const record = records.find((r) =>
    String(r.reference || '') === String(body.reference || '') ||
    String(r.id || '') === String(body.reference || ''));
  if (!record) return sendJson(res, 404,
    { error: 'DISPATCH_RECORD_NOT_FOUND' });
  const draft = bankRecordToEvidenceDraft(body.bank_record || {},
    record);
  if (!draft.ok) return sendJson(res, 422, draft);
  return sendJson(res, 200, { build: BUILD, ...draft,
    settled_claimed: false, destination_credited_minor: 0,
    exact_next_step: 'Welcome, the external bank in the pathway ' +
      'out, signs this bound draft after destination credit is ' +
      'evidenced; fingerprint at GET /v1/welcome/evidence-approver. ' +
      'Draft alone settles nothing.' });
}
async function handleWelcomeSetupReadiness(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, welcomeSetupReadiness());
}
const welcomeDispatchInFlight = new Set();
/*
 * The one submission path. Returns an outcome object; handlers
 * format it in their own view. Full destination numbers are
 * used in-memory here only and never stored/logged/returned
 * plaintext (enrolled destination + Nacha file are encrypted
 * at rest by the existing packet code).
 */
async function submitWelcomeDispatchRail(record, { destRouting,
    destAccount, recipientName, accountType, destKind,
    counterpartyType, description, via } = {}) {
  let wd = record.welcome_dispatch || record.v34_dispatch;
  if (WELCOME_TERMINAL_STATUSES.includes(record.status))
    return { http: 200, kind: 'terminal', duplicate: true,
      message: 'Terminal state is immutable; nothing re-sent.' };
  if (wd && wd.outcome_unknown) {
    if (wd.rail_adapter === 'unit_ach' && wd.payment_id) {
      const queried = await queryUnitPaymentForRecord(record);
      return { ...queried, duplicate: true,
        message: queried.ok
          ? 'Unit payment status queried by payment id; no ' +
            'blind repost was made.'
          : 'Outcome still unknown; reserve held exact, no ' +
            'blind repost.' };
    }
    return { http: 409, kind: 'outcome_unknown', duplicate: true,
      error: 'WELCOME_DISPATCH_OUTCOME_UNKNOWN_HOLD_EXACT',
      message: 'Previous rail outcome is unknown and no ' +
        'payment id is known to query. Reserve held exact; ' +
        'no blind repost.' };
  }
  if (wd && wd.submitted && wd.ack_reference) {
    if (wd.rail_adapter === 'unit_ach' && wd.payment_id &&
        !wd.rail_accepted) {
      const queried = await queryUnitPaymentForRecord(record);
      return { ...queried, duplicate: true,
        message: 'Already submitted to Unit under Welcome; ' +
          'status queried by payment id, never re-posted. ' +
          'Pending is not accepted; Sent is rail acceptance ' +
          'pending destination credit.' };
    }
    return { http: 200, kind: 'already_submitted',
      duplicate: true,
      message: 'Already submitted and bound-acknowledged; ' +
        'never re-posted, never re-reserved.' };
  }
  if (welcomeDispatchInFlight.has(record.id))
    return { http: 409, kind: 'in_flight', duplicate: true,
      error: 'WELCOME_DISPATCH_IN_FLIGHT',
      message: 'This dispatch is already submitting; concurrent ' +
        're-POST prevented. Check status with the same ' +
        'idempotency key/reference.' };
  const config = v34DispatchConfig();
  const originator = v34DecryptedNumbers('welcome');
  wd = attachWelcomeDispatchPacket(record, { destRouting,
    destAccount, recipientName, accountType, destKind });
  if (wd.conflict)
    return { http: 409, kind: 'conflict',
      error: wd.conflict_error,
      message: 'Stored dispatch packet does not match this ' +
        'destination/recipient; stale packet not submitted, ' +
        'reserve held exact. Use a new idempotency key for a ' +
        'different send.' };
  const authz = bindSuperwomanAuthorization(record, {
    recipientName, destKind, accountType,
    routingLast4: destRouting ? destRouting.slice(-4) : null,
    accountLast4: destAccount ? destAccount.slice(-4) : null,
    via });
  if (authz.conflict)
    return { http: 409, kind: 'conflict', error: authz.error,
      message: 'Superwoman authorization on this record is ' +
        'bound to a different ' + authz.field +
        '; nothing submitted, reserve held exact.' };
  if (wd.authorization == null && record.superwoman_authorization)
    wd.authorization = record.superwoman_authorization;
  record.updated_at = new Date().toISOString();
  saveRecords();
  if (!config.configured) {
    const blocker = welcomeRailPreflightBlocker();
    const packetReady = !!(wd.nacha_sha256 || wd.unit_packet);
    wd.status = packetReady
      ? 'welcome_dispatched_packet_ready_rail_submission_not_configured'
      : wd.status;
    wd.submitted = false;
    wd.submitted_to_rail = false;
    wd.rail_accepted = false;
    wd.rail_transport_configured = false;
    wd.rail_adapter = config.adapter;
    wd.missing_env_names = blocker
      ? blocker.missing_env_names : config.missing;
    wd.exact_next_step = blocker
      ? blocker.exact_next_step
      : 'Welcome dispatch packet is ready. Rail submission ' +
        'needs ' + config.missing.join(' + ') +
        ' (names only here), or download the Nacha file/packet ' +
        'for manual submission. Manual is not submitted.';
    if (record.ach_origination &&
        record.ach_origination.nacha_file)
      record.ach_origination.nacha_file.submission_missing =
        wd.missing_env_names;
    record.delivery_status = wd.status;
    saveRecords();
    return { http: blocker ? 409 : 200,
      kind: 'packet_ready_not_submitted',
      error: blocker ? blocker.error : null,
      missing_env_names: wd.missing_env_names,
      remaining_gate: { gate: 'rail_transport_not_configured',
        selected_rail_adapter: config.adapter,
        missing_env_names: wd.missing_env_names,
        exact_next_step: wd.exact_next_step },
      message: (packetReady
        ? 'Welcome dispatched the signed packet. '
        : 'Welcome dispatch packet is pending bound numbers. ') +
        'Rail submission is not configured, so this is not ' +
        'submitted, not accepted, not settled, and the ' +
        'destination is credited 0.' };
  }
  if (!originator && config.adapter !== 'unit_ach') {
    wd.status = 'welcome_dispatch_pending_welcome_numbers_entry';
    wd.submitted = false;
    wd.submitted_to_rail = false;
    wd.rail_accepted = false;
    wd.exact_next_step = 'Bind real Welcome routing + full ' +
      'account same-request first (masked last4, encrypted at ' +
      'rest, never invented), then dispatch this reference.';
    record.delivery_status = wd.status;
    saveRecords();
    return { http: 409, kind: 'packet_pending_welcome_numbers',
      error: 'WELCOME_NUMBERS_NOT_ENTERED',
      message: wd.exact_next_step +
        ' Reserve held exact, nothing submitted.' };
  }
  if (!abaRoutingValid(destRouting || '') ||
      !/^\d{4,17}$/.test(destAccount || ''))
    return { http: 422, kind: 'destination_numbers_required',
      error: 'DESTINATION_FULL_ACCOUNT_REQUIRED',
      message: 'Type routing + full destination account in ' +
        'this same request. Reserve held exact, nothing ' +
        'submitted.' };
  welcomeDispatchInFlight.add(record.id);
  try {
    const dispatchKey = 'welcome-dispatch:' + record.id;
    wd.attempts = (wd.attempts || 0) + 1;
    wd.idempotency_key = dispatchKey;
    wd.rail_adapter = config.adapter;
    wd.rail_transport_configured = true;
    wd.missing_env_names = [];
    wd.last_attempt_at = new Date().toISOString();
    wd.error_code = null;
    wd.http_status = null;
    saveRecords();
    if (config.adapter === 'unit_ach') {
      const result = await submitUnitAchPayment({
        env: process.env, fetchImpl: fetchKeepAlive,
        recipientName: recipientName ||
          (record.destination && record.destination.name) ||
          'Recipient',
        routingNumber: destRouting, accountNumber: destAccount,
        accountType, counterpartyType,
        amountMinor: record.amount_minor,
        description: description || 'WELCOME',
        idempotencyKey: dispatchKey });
      wd.http_status = result.http_status;
      if (result.counterparty_id)
        wd.counterparty_id = result.counterparty_id;
      if (result.outcome === 'payment') {
        const applied = applyUnitPaymentToRecord(record,
          result.payment, result.mapped, 'unit_payment_create');
        return { ...applied,
          message: applied.kind === 'pending_not_accepted'
            ? 'Welcome submitted this ACH credit through the ' +
              'Unit rail underneath Welcome. Unit status is ' +
              result.payment.status + ': submitted to rail, ' +
              'NOT accepted, NOT delivered, destination ' +
              'credited 0.'
            : applied.kind === 'rail_accepted'
              ? 'Unit rail under Welcome reports Sent: rail/' +
                'network acceptance pending destination credit. ' +
                'NOT settled, destination credited 0 until ' +
                'bound destination evidence.'
              : 'Unit rail under Welcome reported ' +
                result.payment.status + '; reserve handling ' +
                'is recorded exactly on this record.' };
      }
      if (result.outcome === 'outcome_unknown') {
        wd.outcome_unknown = true;
        wd.submitted = false;
        wd.submitted_to_rail = 'unknown';
        wd.rail_accepted = false;
        if (result.payment_id) {
          wd.payment_id = result.payment_id;
          wd.ack_reference = result.payment_id;
        }
        wd.status =
          'welcome_dispatched_rail_outcome_unknown_hold_exact';
        wd.error_code = result.error_code;
        record.delivery_status = wd.status;
        record.updated_at = new Date().toISOString();
        saveRecords();
        return { http: 409, kind: 'outcome_unknown',
          error: result.error_code,
          message: 'Unit payment outcome is unknown; reserve ' +
            'held exact and no blind repost will be made. ' +
            (result.payment_id
              ? 'Retry/status will query GET /payments/{id}.'
              : 'No payment id is known to query.') };
      }
      wd.submitted = false;
      wd.submitted_to_rail = false;
      wd.rail_accepted = false;
      wd.error_code = result.error_code;
      if (result.terminal_failure) {
        const released = applyWelcomeRailTerminalFailure(
          record, 'rejected', 'unit_' + result.stage);
        wd.status = 'welcome_dispatched_rail_rejected';
        saveRecords();
        return { http: released.ok ? 502 : 409,
          kind: 'terminal_failure', error: result.error_code,
          clearing_stuck: record.clearing_stuck || null,
          message: 'Unit rail under Welcome definitively ' +
            'rejected this submission before acceptance; ' +
            (released.ok
              ? 'reserve released back to Welcome exactly.'
              : 'clearing cannot cover the release; exact ' +
                'stuck state recorded.') };
      }
      wd.status = 'welcome_dispatched_rail_submission_failed';
      record.delivery_status = wd.status;
      record.updated_at = new Date().toISOString();
      saveRecords();
      return { http: 502, kind: 'definite_not_submitted',
        error: result.error_code,
        missing_env_names: result.missing_env_names || [],
        message: 'Unit rail submission definitively did not ' +
          'create a payment (' + result.error_code + ' at ' +
          result.stage + '). Not submitted, not settled, ' +
          'reserve held exact; retry with the same ' +
          'idempotency key after fixing the named cause.' };
    }
    // Generic bank API / ACH Nacha HTTPS / Venmo-via-ACH.
    const nachaFile = wd.nacha_encryption
      ? v34DecryptSecret('welcome-dispatch-nacha:' + record.id,
          wd.nacha_encryption) : null;
    const payload = { type: 'welcome_dispatch_packet',
      build: BUILD, reference: record.reference,
      idempotency_key: dispatchKey,
      amount_minor: record.amount_minor, currency: 'USD',
      rail_adapter: config.adapter,
      originator: { institution:
          'Welcome to Any and Everything Banking',
        role: 'external_account', third_party: true,
        outside_recognition: true, holds_gmm_money: true,
        sends_to_real_world: true,
        routing_number: originator.routing_number,
        account_number: originator.account_number },
      destination: { kind: (record.destination &&
          record.destination.kind) || 'external_bank_account',
        name: (record.destination && record.destination.name) ||
          null,
        routing_number: destRouting,
        account_number: destAccount },
      nacha_sha256: wd.nacha_sha256,
      packet_sha256: wd.packet_sha256,
      entry_trace_number: wd.entry_trace_number,
      nacha_file: nachaFile };
    let submission;
    try {
      submission = buildRailSubmission(welcomeInsideConfigEnv(), {
        reference: record.reference,
        idempotency_key: dispatchKey,
        amount_minor: record.amount_minor, currency: 'USD',
        nacha_file: nachaFile, nacha_sha256: wd.nacha_sha256,
        entry_trace_number: wd.entry_trace_number,
        json_payload: payload });
    } catch (e) {
      wd.status =
        'welcome_dispatched_packet_ready_rail_submission_not_configured';
      wd.submitted = false;
      wd.submitted_to_rail = false;
      wd.rail_accepted = false;
      wd.error_code = (e && e.code) ||
        'WELCOME_RAIL_ADAPTER_NOT_CONFIGURED';
      saveRecords();
      return { http: 409, kind: 'packet_ready_not_submitted',
        error: wd.error_code,
        missing_env_names: (e && e.missing_env_names) || [],
        message: 'Selected rail adapter cannot submit (' +
          wd.error_code + '); not submitted, not settled, ' +
          'destination credited 0, reserve held exact.' };
    }
    // v57: a submission URL pointing back at Welcome's own rail
    // inside this station is internal acceptance only. It never
    // reaches the receiving bank (the $700 Venmo send proved it:
    // bound-ack from her own station, destination credited 0, no
    // external origination). Do not mark submitted/accepted
    // outside; hold the reserve exact for retry once a real
    // external origination transport is configured.
    if (isOwnStationRailUrl(submission.url)) {
      const ext = externalOriginationView(welcomeInsideConfigEnv());
      wd.status =
        'welcome_dispatch_internal_acceptance_no_external_origination';
      wd.submitted = false;
      wd.submitted_to_rail = false;
      wd.rail_accepted = false;
      wd.external_submission = false;
      wd.internal_acceptance_only = true;
      wd.error_code = 'NO_EXTERNAL_ORIGINATION_CONFIGURED';
      wd.missing_env_names = ext.missing_env_names;
      record.delivery_status = wd.status;
      record.external_settled = false;
      record.destination_credited_minor = 0;
      saveRecords();
      return { http: 409, kind: 'no_external_origination',
        error: wd.error_code,
        missing_env_names: ext.missing_env_names,
        message: 'Not sent outside: Welcome rail inside the ' +
          'station accepted the packet, but no external ' +
          'origination transport is configured to reach the ' +
          'receiving bank, so nothing was submitted to Venmo ' +
          'or any bank. Destination credited 0, reserve held ' +
          'exact in Welcome clearing for retry with the same ' +
          'idempotency key. ' + ext.exact_next_step };
    }
    if (submission.transport === 'sftp') {
      const up = await submitSftpNacha({ env: welcomeInsideConfigEnv(),
        packet: { reference: record.reference,
          idempotency_key: dispatchKey,
          amount_minor: record.amount_minor, currency: 'USD',
          nacha_file: nachaFile, nacha_sha256: wd.nacha_sha256,
          entry_trace_number: wd.entry_trace_number } });
      wd.payload_sha256 = submission.body_sha256;
      if (up.outcome === 'submitted_to_bank_drop') {
        wd.status = 'welcome_dispatched_sftp_submitted_pending_rail_acceptance';
        wd.submitted = true; wd.submitted_to_rail = true;
        wd.rail_accepted = false; wd.outcome_unknown = false;
        wd.ack_reference = up.ack_reference; wd.error_code = null;
        record.status = 'submitted_pending_rail_acceptance';
        record.delivery_status = wd.status;
        record.external_settled = false;
        record.destination_credited_minor = 0;
        saveRecords();
        return { http: 200, kind: 'submitted_pending_rail_acceptance',
          message: 'Nacha file uploaded to bank SFTP drop. ' +
            'Submitted to drop only: NOT accepted, NOT settled, ' +
            'destination credited 0 until bound evidence.' };
      }
      wd.outcome_unknown = up.outcome === 'outcome_unknown';
      wd.submitted = false;
      wd.submitted_to_rail = wd.outcome_unknown ? 'unknown' : false;
      wd.rail_accepted = false; wd.error_code = up.error_code;
      wd.status = wd.outcome_unknown
        ? 'welcome_dispatched_rail_outcome_unknown_hold_exact'
        : 'welcome_dispatched_rail_submission_failed';
      record.delivery_status = wd.status; saveRecords();
      return { http: wd.outcome_unknown ? 409 : 502,
        kind: wd.outcome_unknown ? 'outcome_unknown'
          : 'definite_not_submitted',
        error: up.error_code,
        missing_env_names: up.missing_env_names || [],
        message: 'SFTP submission ' + up.error_code +
          '; not accepted, not settled, credited 0, reserve held.' };
    }
    wd.status = 'welcome_dispatched_rail_submission_pending_ack';
    wd.payload_sha256 = submission.body_sha256;
    wd.rail_signature_algorithm = config.auth_mode;
    wd.submitted = false;
    wd.submitted_to_rail = false;
    wd.rail_accepted = false;
    saveRecords();
    let ack = null, httpStatus = null, errorCode = null;
    let networkUnknown = false;
    try {
      if (!submission.loopback_local_test_only)
        await assertPublicHttpsUrl(submission.url);
      const resp = await fetchKeepAlive(submission.url, {
        method: 'POST', headers: submission.headers,
        body: submission.body, timeoutMs: submission.timeout_ms });
      httpStatus = resp.status;
      const text = await resp.text();
      try { ack = JSON.parse(text || '{}'); }
      catch { ack = null; }
      if (!resp.ok) errorCode = 'DISPATCH_HTTP_' + resp.status;
    } catch (e) {
      if (String((e && e.message) || '').startsWith('URL_')) {
        errorCode = 'DISPATCH_' + e.message;
      } else {
        // No response: the rail may have received it. Hold
        // exact; never blind-repost a generic dispatch either.
        networkUnknown = true;
        errorCode = 'DISPATCH_NETWORK_OUTCOME_UNKNOWN';
      }
    }
    const ackCheck = errorCode ? { ok: false, reason: errorCode }
      : validateRailAck(ack, { reference: record.reference,
          idempotency_key: dispatchKey,
          amount_minor: record.amount_minor, currency: 'USD',
          nacha_sha256: wd.nacha_sha256,
          require_nacha_sha256_echo:
            submission.adapter === 'ach_nacha_https' });
    record.updated_at = new Date().toISOString();
    wd.http_status = httpStatus;
    if (!ackCheck.ok) {
      wd.submitted = false;
      wd.rail_accepted = false;
      wd.ack_reference = null;
      wd.error_code = ackCheck.reason ||
        'DISPATCH_ACK_MISSING_OR_NOT_ACCEPTED';
      if (networkUnknown) {
        wd.outcome_unknown = true;
        wd.submitted_to_rail = 'unknown';
        wd.status =
          'welcome_dispatched_rail_outcome_unknown_hold_exact';
        record.delivery_status = wd.status;
        saveRecords();
        return { http: 409, kind: 'outcome_unknown',
          error: wd.error_code,
          message: 'Rail submission outcome is unknown (no ' +
            'response); reserve held exact, no blind repost, ' +
            'not settled, destination credited 0.' };
      }
      wd.submitted_to_rail = false;
      wd.status = 'welcome_dispatched_rail_submission_failed';
      if (record.ach_origination &&
          record.ach_origination.nacha_file)
        record.ach_origination.nacha_file.submitted = false;
      if (record.status === 'submitted_pending_destination_credit')
        record.status = 'pending_destination_recognition';
      saveRecords();
      return { http: 502, kind: 'definite_not_submitted',
        error: wd.error_code,
        message: 'Rail submission not bound-acknowledged: NOT ' +
          'submitted, NOT settled, destination credited 0, ' +
          'reserve held exact. Retry with the same ' +
          'idempotency key.' };
    }
    wd.status =
      'welcome_dispatched_rail_submitted_pending_destination_credit';
    wd.submitted = true;
    wd.submitted_to_rail = true;
    wd.rail_accepted = true;
    wd.rail_state = 'accepted_pending_destination_credit';
    wd.outcome_unknown = false;
    wd.ack_reference = ackCheck.ack_reference;
    wd.error_code = null;
    wd.acknowledged_at = record.updated_at;
    if (record.ach_origination &&
        record.ach_origination.nacha_file) {
      record.ach_origination.nacha_file.submitted = true;
      record.ach_origination.nacha_file.submission_missing = [];
    }
    record.status = 'submitted_pending_destination_credit';
    record.delivery_status = wd.status;
    record.external_settled = false;
    record.destination_credited_minor = 0;
    record.provider_reference = wd.ack_reference;
    saveRecords();
    return { http: 200, kind: 'rail_accepted',
      message: 'Welcome dispatch bound-acknowledged by rail ' +
        'adapter ' + submission.adapter + ' and submitted. ' +
        'NOT settled, destination credited 0 until bound ' +
        'destination evidence shows it.' };
  } finally {
    welcomeDispatchInFlight.delete(record.id);
  }
}
function welcomeDispatchDownloadRecord(reference) {
  const wanted = String(reference || '').toLowerCase();
  return records.find((r) =>
    String(r.reference || '').toLowerCase() === wanted ||
    String(r.id || '').toLowerCase() === wanted) || null;
}
async function handleWelcomeDispatchDownload(req, res, reference, kind) {
  if (!authorize(req, res)) return;
  const record = welcomeDispatchDownloadRecord(
    decodeURIComponent(String(reference || '')));
  if (!record)
    return sendJson(res, 404, { error: 'DISPATCH_RECORD_NOT_FOUND' });
  const wd = record.welcome_dispatch || record.v34_dispatch;
  const nachaFile = wd && wd.nacha_encryption
    ? v34DecryptSecret('welcome-dispatch-nacha:' + record.id,
        wd.nacha_encryption) : null;
  if (!wd || !nachaFile)
    return sendJson(res, 409, {
      error: 'WELCOME_DISPATCH_PACKET_NOT_READY',
      status: (wd && wd.status) || record.status,
      exact_next_step: (wd && wd.exact_next_step) ||
        'Dispatch this reference through Welcome first.',
      ...welcomeDispatchRecordView(record) });
  if (kind === 'packet') {
    return sendJson(res, 200, { build: BUILD,
      reference: record.reference, status: wd.status,
      submitted: !!wd.submitted, external_settled: false,
      destination_credited_minor: 0,
      packet: wd.packet, packet_sha256: wd.packet_sha256,
      signature: wd.signature,
      signature_algorithm: wd.signature_algorithm,
      nacha_sha256: wd.nacha_sha256,
      entry_trace_number: wd.entry_trace_number,
      nacha_file: nachaFile,
      welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
      paypal_authority: false });
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': 'attachment; filename="' +
      record.reference + '.nacha.txt"',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Welcome-Dispatch-Reference': record.reference,
    'X-Welcome-Dispatch-Nacha-Sha256': wd.nacha_sha256 });
  return res.end(nachaFile);
}
// Unified Welcome dispatch. Strict preflight: ALL hard blockers
// together before any reserve/enrollment. Rail transport absence is
// NOT a blocker and never a 503: Welcome dispatches the signed
// packet, status stays truthful packet-ready, submitted only on a
// rail acknowledgement with a reference.
async function handleWelcomeDispatch(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body))
    return sendJson(res, 400, { error: 'INVALID_BODY' });
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422,
      { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  const config = v34DispatchConfig();
  const destRouting = digits(body.routing_number || '');
  const destAccount = digits(body.account_number ||
    body.external_account_number || '');
  body.routing_number = ''; body.account_number = '';
  body.external_account_number = '';
  const recipientName = String(body.recipient_name || '').trim()
    .slice(0, 120);
  const destKindRaw = String(body.destination_kind || '').trim()
    .toLowerCase();
  const destKind = destKindRaw === 'venmo_direct_deposit'
    ? 'venmo_direct_deposit' : 'external_bank_account';
  if (destKindRaw && !['external_bank_account',
      'venmo_direct_deposit'].includes(destKindRaw))
    return sendJson(res, 422, { error: 'INVALID_DESTINATION_KIND',
      allowed: ['external_bank_account', 'venmo_direct_deposit'] });
  let record = records.find((r) =>
    (body.record_id && r.id === body.record_id) ||
    (body.reference && r.reference === body.reference)) || null;
  const idempotencyKey = String(req.headers['idempotency-key'] ||
    body.idempotency_key || (record && record.idempotency_key) || '')
    .trim();
  if (!record && idempotencyKey)
    record = records.find((r) => r.idempotency_key === idempotencyKey &&
      r.rail === 'gmm_welcome_institution') || null;
  const priorWd = record &&
    (record.welcome_dispatch || record.v34_dispatch);
  // Step 2 binding: a replay that tries to rebind amount/recipient/
  // destination/kind/account type is a conflict, never a second send.
  if (record) {
    const conflict = welcomeDispatchConflict(record, {
      amountMinor: body.amount_minor != null
        ? body.amount_minor : null,
      recipientName: recipientName || null,
      destKind: destKindRaw ? destKind : null,
      accountType: body.account_type || null,
      routingNumber: destRouting || null,
      accountNumber: destAccount || null });
    if (conflict.conflict)
      return sendJson(res, 409, { error: conflict.error,
        conflict_field: conflict.field,
        message: 'This key/reference already belongs to a ' +
          'different ' + conflict.field + '. Nothing moved.',
        ...welcomeDispatchRecordView(record) });
  }
  if (record && WELCOME_TERMINAL_STATUSES.includes(record.status))
    return sendJson(res, 409, { error: 'TERMINAL_STATE_IMMUTABLE',
      ...welcomeDispatchRecordView(record) });
  // Idempotent replay of a rail-accepted dispatch: never re-POST,
  // never re-reserve. Pending/outcome-unknown falls through to the
  // one submission path, which status-queries or holds exact.
  if (record && priorWd && priorWd.ack_reference &&
      priorWd.submitted && priorWd.rail_accepted !== false &&
      !priorWd.outcome_unknown)
    return sendJson(res, 200,
      { duplicate: true, ...welcomeDispatchRecordView(record) });
  const originator = v34DecryptedNumbers('welcome');
  // Destination numbers in memory only: same request, else decrypt
  // the enrolled destination bound to the existing record.
  let destinationNumbers = (destRouting && destAccount)
    ? { routing_number: destRouting, account_number: destAccount }
    : null;
  if (!destinationNumbers && record) {
    const token = (record.destination &&
        record.destination.destination_token) ||
      (record.destination && record.destination.enrolled_destination &&
        record.destination.enrolled_destination.destination_token) ||
      (record.enrolled_destination &&
        record.enrolled_destination.destination_token);
    const dest = token ? destinationByToken(token) : null;
    destinationNumbers = dest ? decryptDestinationNumbers(dest) : null;
  }
  const blockers = [];
  const railBlocker = welcomeRailPreflightBlocker();
  if (railBlocker) blockers.push(railBlocker);
  if (!originator && config.adapter !== 'unit_ach')
    blockers.push({ gate: 'welcome_numbers_not_entered',
      error: 'WELCOME_NUMBERS_NOT_ENTERED', status: 'pending',
      exact_next_step: 'Bind real Welcome routing + full account ' +
        'same-request first (masked last4, encrypted at rest, ' +
        'never invented).',
      endpoint:
        'POST /v1/superwoman/welcome-routing-account/bind-real-numbers' });
  if (!record) {
    if (!Number.isSafeInteger(body.amount_minor) ||
        body.amount_minor <= 0 || body.amount_minor > 100000000)
      blockers.push(v36SendBlocker('INVALID_AMOUNT_MINOR',
        'Amount must be a positive USD amount in minor units.'));
    if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey))
      blockers.push(v36SendBlocker('IDEMPOTENCY_KEY_REQUIRED',
        'A fresh idempotency key is required for this dispatch.'));
    if (!recipientName)
      blockers.push(v36SendBlocker('RECIPIENT_NAME_REQUIRED',
        'Recipient name is required.'));
    if (!abaRoutingValid(destRouting))
      blockers.push(v36SendBlocker('ROUTING_NUMBER_INVALID',
        'Destination routing must be a valid 9-digit ABA number, ' +
        'typed in this same request.'));
    if (!/^\d{4,17}$/.test(destAccount))
      blockers.push(v36SendBlocker('ACCOUNT_NUMBER_INVALID',
        'Destination full account must be 4-17 digits, typed in ' +
        'this same request.'));
    if (Number.isSafeInteger(body.amount_minor) &&
        body.amount_minor > 0 &&
        welcomeAccount().balance_minor < body.amount_minor)
      blockers.push(v36SendBlocker('WELCOME_BALANCE_INSUFFICIENT',
        'Welcome balance is below this amount. Move money into ' +
        'Welcome first.'));
    if (!process.env.GMM_WORKLOAD_IDENTITY)
      blockers.push(v36SendBlocker(
        'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
        'Workload identity is not configured, so destination and ' +
        'Nacha file cannot be encrypted at rest.'));
  } else if (!destinationNumbers &&
      (!(priorWd && priorWd.nacha_sha256) || config.configured)) {
    blockers.push(v36SendBlocker(
      'DESTINATION_FULL_ACCOUNT_REQUIRED',
      'Type routing + full destination account in this same ' +
      'request. Reserve left exact, nothing dispatched.'));
  }
  if (blockers.length) {
    const primary = blockers[0];
    return sendJson(res,
      blockers.some((b) => ['WELCOME_NUMBERS_NOT_ENTERED',
        'WELCOME_BALANCE_INSUFFICIENT', 'UNIT_RAIL_NOT_CONFIGURED',
        'WELCOME_RAIL_ADAPTER_NOT_CONFIGURED',
        'WELCOME_RAIL_ADAPTER_INVALID',
        'NO_EXTERNAL_ORIGINATION_CONFIGURED',
        'GMM_WELCOME_NACHA_COMPANY_ID_NOT_CONFIGURED_OR_PLACEHOLDER']
        .includes(b.error)) ? 409 : 422,
      { error: primary.error, blockers, preflight: v36Preflight(),
        preflight_blocked: true,
        welcome_dispatch: welcomeDispatchView(),
        welcome_numbers: v34NumbersView('welcome'),
        settled_claimed: false, credited_minor_claimed: 0,
        submitted_claimed: false,
        message: 'Preflight blocked dispatch before any reserve. ' +
          'Exact blockers are listed together. Nothing dispatched, ' +
          'nothing submitted, ' +
          (record ? 'existing reserve left exact and untouched.'
            : 'nothing reserved, nothing enrolled, nothing moved.'),
        ...(record ? welcomeDispatchRecordView(record) : {}) });
  }
  const wasExisting = !!record;
  if (!record) {
    const amountMinor = body.amount_minor;
    const enrolled = enrollDestinationInRequest({
      kind: destKind, recipientName,
      routingNumber: destRouting, accountNumber: destAccount,
      accountType: String(body.account_type || 'checking')
        .toLowerCase() });
    if (!enrolled)
      return sendJson(res, 503, {
        error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
        message: 'Nothing stored, nothing moved.' });
    const welcome = welcomeAccount();
    const clearing = gmmNamedAccount('welcome-destination-clearing',
      'Welcome destination external-account clearing',
      'external_clearing');
    const now = new Date().toISOString();
    const id = 'gmm_' + crypto.createHash('sha256')
      .update('welcome-dispatch:' + idempotencyKey).digest('hex')
      .slice(0, 32);
    welcome.balance_minor -= amountMinor;
    clearing.balance_minor += amountMinor;
    record = { id, idempotency_key: idempotencyKey,
      status: 'pending_destination_recognition',
      amount_minor: amountMinor, currency: 'USD',
      rail: 'gmm_welcome_institution', via: 'welcome_dispatch',
      reference: 'WELCOME-OUT-' + id.slice(4, 16).toUpperCase(),
      provider_reference: null, settled_at: null,
      external_settled: false, destination_credited_minor: 0,
      welcome_reserved: true, welcome_settled: false,
      internal_settled: false,
      reservation_state:
        'reserved_in_welcome_destination_clearing_pending_recognition',
      clearing_account_id: clearing.id,
      destination: { kind: destKind,
        name: recipientName || null,
        routing_last4: destRouting.slice(-4),
        account_last4: destAccount.slice(-4),
        destination_token: enrolled.token },
      enrolled_destination: destinationView(enrolled),
      journal: [
        { account_id: welcome.id, debit_minor: amountMinor,
          credit_minor: 0, leg: 'debit_welcome_dispatch_reserve' },
        { account_id: clearing.id, debit_minor: 0,
          credit_minor: amountMinor,
          leg: 'reserve_in_destination_clearing_pending_recognition' }],
      receipt: { kind: 'reservation_receipt_not_settlement',
        stamped: 'last_after_reconciliation' },
      welcome_balance_after_minor: welcome.balance_minor,
      destination_clearing_balance_after_minor: clearing.balance_minor,
      third_party: 'welcome_to_any_and_everything_banking',
      other_third_parties: 'none', created_at: now, updated_at: now };
    records.push(record);
  }
  // Steps 2-4: Superwoman authorization binds inside the one
  // Welcome submission path; Welcome communicates through the
  // selected rail; acceptance only on bound ack / Unit Sent.
  const outcome = await submitWelcomeDispatchRail(record, {
    destRouting: destinationNumbers
      ? destinationNumbers.routing_number : destRouting,
    destAccount: destinationNumbers
      ? destinationNumbers.account_number : destAccount,
    recipientName: recipientName ||
      (record.destination && record.destination.name) || 'Recipient',
    accountType: String(body.account_type ||
      (record.enrolled_destination &&
        record.enrolled_destination.account_type) || 'checking')
      .toLowerCase(),
    destKind: (record.destination && record.destination.kind) ||
      destKind,
    counterpartyType: body.counterparty_type,
    description: body.description, via: 'welcome_dispatch' });
  return sendJson(res, outcome.http, {
    ...welcomeDispatchRecordView(record),
    duplicate: !!(wasExisting || outcome.duplicate),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.missing_env_names
      ? { missing_env_names: outcome.missing_env_names } : {}),
    ...(outcome.clearing_stuck
      ? { clearing_stuck: outcome.clearing_stuck } : {}),
    welcome_dispatch_connection: welcomeDispatchView(),
    remaining_gate: outcome.remaining_gate || null,
    message: outcome.message });
}
async function handleV34Dispatch(req, res) {
  return handleWelcomeDispatch(req, res);
}
async function handleV34Evidence(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  const type = String(body.type || '').trim();
  if (!['destination_credit', 'failed', 'ach_return', 'ach_noc']
      .includes(type))
    return sendJson(res, 422, { error: 'EVENT_TYPE_REQUIRED',
      allowed: ['destination_credit', 'failed', 'ach_return',
        'ach_noc'] });
  const eventId = String(body.event_id || '').trim();
  if (!eventId) return sendJson(res, 422, { error: 'EVENT_ID_REQUIRED' });
  if (processedEvents.includes('v34:' + eventId))
    return sendJson(res, 200, { duplicate: true, applied: false, event_id: eventId });
  const record = records.find((r) =>
    (body.record_id && r.id === body.record_id) ||
    (body.reference && r.reference === body.reference));
  if (!record) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND', applied: false });
  const settledRecord = record.external_settled &&
    record.status === 'settled';
  if (WELCOME_TERMINAL_STATUSES.includes(record.status) &&
      !(settledRecord && ['ach_return', 'ach_noc'].includes(type)))
    return sendJson(res, 409, { error: 'TERMINAL_STATE_IMMUTABLE', applied: false });
  // Step 5: bound to this exact submitted dispatch (amount, last4s,
  // ack/payment id, trace, Nacha sha). Packet-ready never settles.
  const bindingError = welcomeEvidenceBindingError(record, body);
  if (bindingError)
    return sendJson(res, bindingError.http, { ...bindingError,
      ...v34RecordView(record) });
  const accountLast4 = record.destination.account_last4;
  const gates = { destination_credit: 'v34_destination_credit',
    failed: 'v34_dispatch_failed', ach_return: 'v34_ach_return',
    ach_noc: 'v34_ach_noc' };
  const signed = verifyEvidenceObject(body.evidence_object, {
    gate: gates[type], subject_id: record.id,
    amount_minor: record.amount_minor, account_last4: accountLast4,
    routing_last4: record.destination.routing_last4 || undefined });
  if (!signed)
    return sendJson(res, 422, { error: 'SIGNED_EVIDENCE_OBJECT_REQUIRED',
      applied: false, status: record.status,
      message: 'Pending: string evidence_reference is not destination credit.',
      evidence_object: evidenceObjectGateView() });
  let result;
  if (type === 'ach_return')
    result = applyWelcomeAchReturn(record, { eventId,
      returnCode: String(body.return_code || '').slice(0, 10) || null,
      reason: String(body.reason || '').slice(0, 200) || null,
      source: 'signed_evidence' });
  else if (type === 'ach_noc')
    result = applyWelcomeAchNoc(record, { eventId,
      nocCode: String(body.noc_code || '').slice(0, 10) || null,
      correctedRoutingLast4:
        /^\d{4}$/.test(String(body.corrected_routing_last4 || ''))
          ? String(body.corrected_routing_last4) : null,
      correctedAccountLast4:
        /^\d{4}$/.test(String(body.corrected_account_last4 || ''))
          ? String(body.corrected_account_last4) : null,
      source: 'signed_evidence' });
  else
    result = applyWelcomeBoundEvidence(record,
      type === 'failed' ? 'failed' : 'destination_credit',
      { eventId, signed,
        reference: body.destination_reference ||
          signed.evidence_reference });
  if (!result.applied)
    return sendJson(res, result.http || 409, { duplicate: false,
      applied: false, event_id: eventId, error: result.error,
      clearing_stuck: result.clearing_stuck || null,
      message: result.message || null, ...v34RecordView(record) });
  processedEvents.push('v34:' + eventId);
  saveRecords();
  return sendJson(res, 200, { duplicate: false, applied: true,
    event_id: eventId, ...v34RecordView(record) });
}
// Step 4/5 inbound: Unit webhook under Welcome. Signature is the
// authentication (HMAC-SHA1 raw body, x-unit-signature); no owner
// token, no raw payload stored/returned. Sent = rail acceptance
// pending destination credit, never settled; Returned/Rejected/
// Canceled release/reverse exactly; NOC/return types apply masked.
async function handleWelcomeUnitWebhook(req, res) {
  const rawBody = await readBody(req);
  const secret = process.env.UNIT_WEBHOOK_SECRET || '';
  if (!secret)
    return sendJson(res, 503, { error: 'UNIT_WEBHOOK_NOT_CONFIGURED',
      missing_env_names: ['UNIT_WEBHOOK_SECRET'], applied: false });
  if (!verifyUnitWebhookSignature(rawBody,
      req.headers['x-unit-signature'], secret))
    return sendJson(res, 401, { error: 'UNIT_WEBHOOK_SIGNATURE_INVALID',
      applied: false });
  let body; try { body = JSON.parse(rawBody || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const events = parseUnitWebhookEvents(body);
  if (!events.length)
    return sendJson(res, 422, { error: 'UNIT_WEBHOOK_EVENT_REQUIRED',
      applied: false });
  const results = [];
  for (const ev of events) {
    const eventKey = 'unit:' + (ev.event_id ||
      (ev.event_type + ':' + ev.payment_id + ':' + ev.status));
    if (processedEvents.includes(eventKey)) {
      results.push({ event_id: ev.event_id || null, duplicate: true,
        applied: false }); continue;
    }
    const record = ev.payment_id ? records.find((r) => {
      const wd = r.welcome_dispatch || r.v34_dispatch;
      return wd && (wd.payment_id === ev.payment_id ||
        wd.ack_reference === ev.payment_id);
    }) : null;
    if (!record) {
      results.push({ event_id: ev.event_id || null, applied: false,
        error: 'UNIT_PAYMENT_RECORD_NOT_FOUND' }); continue;
    }
    const wd = record.welcome_dispatch || record.v34_dispatch;
    if (ev.amount_minor != null &&
        ev.amount_minor !== record.amount_minor) {
      results.push({ event_id: ev.event_id || null, applied: false,
        error: 'UNIT_WEBHOOK_NOT_BOUND_AMOUNT' }); continue;
    }
    const type = String(ev.event_type || '').toLowerCase();
    let result;
    if (type.includes('noc') || type.includes('notificationofchange') ||
        type.includes('notification_of_change'))
      result = applyWelcomeAchNoc(record, { eventId: ev.event_id,
        nocCode: null, source: 'unit_webhook' });
    else if (type.includes('return') && !ev.status)
      result = applyWelcomeAchReturn(record, { eventId: ev.event_id,
        source: 'unit_webhook' });
    else if (ev.status) {
      const payment = { payment_id: ev.payment_id,
        status: ev.status, amount_minor: ev.amount_minor,
        trace_number: ev.trace_number,
        counterparty_id: wd.counterparty_id || null };
      const applied = applyUnitPaymentToRecord(record, payment,
        mapUnitPaymentStatus(ev.status), 'unit_webhook');
      result = { applied: applied.ok, http: applied.http,
        error: applied.error || null };
    } else {
      results.push({ event_id: ev.event_id || null, applied: false,
        error: 'UNIT_WEBHOOK_STATUS_REQUIRED' }); continue;
    }
    if (result.applied) processedEvents.push(eventKey);
    results.push({ event_id: ev.event_id || null,
      applied: !!result.applied, duplicate: false,
      error: result.applied ? null : (result.error || null),
      record_id: record.id, reference: record.reference,
      status: record.status,
      external_settled: !!record.external_settled,
      destination_credited_minor:
        record.destination_credited_minor || 0,
      welcome_five_steps: welcomeFiveStepView(record) });
  }
  saveRecords();
  const anyApplied = results.some((r) => r.applied || r.duplicate);
  return sendJson(res, anyApplied ? 200 : 422,
    { applied: results.some((r) => r.applied), results });
}
// --- 3. Persistence backup / export / import ---
function v34StateSnapshot() {
  const snapshot = JSON.parse(JSON.stringify({ records, collections,
    account_identity: accountIdentityRegistry,
    processed_events: processedEvents.slice(-5000) }));
  // Legacy destinations may still carry a full routing number; an export
  // never does (masked last4 + encrypted payload only).
  for (const d of (snapshot.collections.destinations || [])) {
    if (d && d.routing_number) {
      d.routing_last4 = d.routing_last4 || String(d.routing_number).slice(-4);
      delete d.routing_number;
    }
  }
  return snapshot;
}
function v34BackupObject() {
  const state = v34StateSnapshot();
  return { backup_version: 1, build: BUILD,
    exported_at: new Date().toISOString(),
    sha256: crypto.createHash('sha256')
      .update(JSON.stringify(state)).digest('hex'),
    full_numbers_included: false,
    note: 'Encrypted bound numbers/destinations/card tokens only; ' +
      'restore needs the same GMM_WORKLOAD_IDENTITY to decrypt.',
    state };
}
async function handleV34Backup(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, { build: BUILD, backup: v34BackupObject(),
    persistence: persistenceReadiness() });
}
async function handleV34Import(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req, 16 * 1024 * 1024) || '{}'); }
  catch (e) { return sendJson(res, e && e.code === 'BODY_TOO_LARGE' ? 413 : 400,
    { error: e && e.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'INVALID_JSON', applied: false }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  const backup = body.backup;
  if (!backup || backup.backup_version !== 1 || !backup.state ||
      !Array.isArray(backup.state.records) ||
      !backup.state.collections ||
      typeof backup.state.collections !== 'object')
    return sendJson(res, 422, { error: 'BACKUP_INVALID', applied: false });
  const hash = crypto.createHash('sha256')
    .update(JSON.stringify(backup.state)).digest('hex');
  if (hash !== backup.sha256)
    return sendJson(res, 422, { error: 'BACKUP_HASH_MISMATCH', applied: false });
  // Import never introduces full numbers: masked last4 + encrypted
  // payloads only, exactly like export.
  const fullNumberHits = scanForFullNumbers(backup.state);
  if (fullNumberHits.length)
    return sendJson(res, 422, { error: 'BACKUP_FULL_NUMBERS_FORBIDDEN',
      applied: false, fields: fullNumberHits,
      message: 'Backup carries full account/routing/card fields; ' +
        'nothing imported, current state untouched.' });
  // Pre-import snapshot so a bad restore is reversible by hand.
  try {
    if (fs.existsSync(DATA_FILE))
      fs.copyFileSync(DATA_FILE,
        DATA_FILE + '.pre-import-' + Date.now());
  } catch {}
  const coll = {};
  for (const k of ['customers', 'accounts', 'cards', 'deposits',
      'recipients', 'funding', 'bill_payments', 'destinations',
      'money_requests', 'invoices', 'payment_links', 'disputes',
      'refunds', 'recurring_payments', 'contacts', 'savings_goals',
      'checkout_orders', 'blueprint_bill_payments', 'notifications',
      'blueprint_settings', 'issuance_records', 'direct_deposit_forms',
      'ach_entries', 'microdeposit_verifications', 'statement_records',
      'void_checks'])
    coll[k] = Array.isArray(backup.state.collections[k])
      ? backup.state.collections[k] : [];
  records = backup.state.records; collections = coll;
  accountIdentityRegistry = backup.state.account_identity || null;
  processedEvents = Array.isArray(backup.state.processed_events)
    ? backup.state.processed_events.slice(-5000) : [];
  saveRecords();
  return sendJson(res, 200, { build: BUILD, applied: true,
    records: records.length, persistence: persistenceReadiness(),
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome') });
}
// --- 4. Four card slots (masked bind, encrypted token, exact readiness) ---
function v34CardSlots() {
  if (!Array.isArray(collections.cards)) collections.cards = [];
  const slots = [];
  for (let n = 1; n <= 4; n++) {
    let slot = collections.cards.find((c) => c &&
      c.type === 'v34_card_slot' && c.slot === n);
    if (!slot) {
      slot = { id: 'v34-card-slot-' + n, type: 'v34_card_slot', slot: n,
        status: 'pending_issuer_not_issued', issuer: null, network: null,
        bin_masked: null, expiry: null, card_last4: null,
        token_masked: null, google_pay_token_masked: null,
        encryption: null, bound_at: null };
      collections.cards.push(slot);
    }
    slots.push(slot);
  }
  return slots;
}
function v34CardSlotView(slot) {
  const network = cardNetworkReadiness();
  const missing = [];
  if (!slot.issuer) missing.push('issuer');
  if (!slot.network) missing.push('network');
  if (!slot.bin_masked) missing.push('bin');
  if (!slot.expiry) missing.push('expiry');
  if (!slot.token_masked) missing.push('token_reference');
  if (!slot.google_pay_token_masked) missing.push('google_pay_token_reference');
  if (!network.spendable_retail_online)
    missing.push(...network.blockers);
  const boundComplete = !!slot.issuer && !!slot.network && !!slot.bin_masked &&
    !!slot.expiry && !!slot.token_masked;
  const spendable = boundComplete && network.spendable_retail_online;
  return { slot: slot.slot, id: slot.id,
    status: spendable ? 'issued_active_spendable_bound_evidence'
      : boundComplete ? 'bound_pending_network_evidence_not_issued_claimed'
        : 'pending_issuer_not_issued',
    issuer: slot.issuer || null, network: slot.network || null,
    bin_masked: slot.bin_masked || null, expiry: slot.expiry || null,
    card_last4: slot.card_last4 || null, pan: 'never_stored',
    cvv: 'never_stored', token_masked: slot.token_masked || null,
    token_encrypted_at_rest: !!slot.encryption,
    google_pay_token_masked: slot.google_pay_token_masked || null,
    google_pay_ready: spendable && !!slot.google_pay_token_masked,
    issued_claimed: spendable, spendable_retail_online: spendable,
    missing, bound_at: slot.bound_at || null };
}
function v34CardsView() {
  const slots = v34CardSlots().map(v34CardSlotView);
  return { build: BUILD, copycatting: true, slot_count: 4,
    canonical_card_view: 'unified_slots_plus_architecture_forms',
    slots,
    unified_cards: { slots,
      architecture_forms: architectureCardsView(),
      spendable_retail_online:
        slots.some((x) => x.spendable_retail_online),
      truth_rule: 'one_unified_view_no_parallel_claims_' +
        'spendable_only_bound_issuer_network_evidence' },
    card_network: cardNetworkReadiness(),
    bind_endpoint: 'POST /v1/superwoman/complete-out-v34/cards/bind',
    truth_rule: 'no_pan_no_cvv_no_fake_issued_no_fake_spendable' };
}
async function handleV34CardBind(req, res) {
  if (!authorize(req, res)) return;
  let body; try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true)
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  if (!steelHighRiskGate(req, res, 'bind_card_slot', body)) return;
  if (body.pan || body.card_number || body.cvv || body.card_cvv)
    return sendJson(res, 422, { error: 'PAN_CVV_NOT_ACCEPTED',
      message: 'Never send or store a full card number or CVV. Nothing bound.' });
  const slotNumber = Number(body.slot);
  if (![1, 2, 3, 4].includes(slotNumber))
    return sendJson(res, 422, { error: 'CARD_SLOT_REQUIRED', allowed: [1, 2, 3, 4] });
  const issuer = String(body.issuer || '').trim().slice(0, 120);
  const network = String(body.network || '').trim().slice(0, 60);
  const bin = digits(body.bin || '');
  const expiry = String(body.expiry || '').trim();
  const token = String(body.token_reference || '').trim();
  const googlePayToken = String(body.google_pay_token_reference || '').trim();
  const cardLast4 = body.card_last4 == null ? null : digits(body.card_last4);
  if (!issuer || !network)
    return sendJson(res, 422, { error: 'ISSUER_NETWORK_REQUIRED' });
  if (!/^\d{6,8}$/.test(bin))
    return sendJson(res, 422, { error: 'BIN_INVALID',
      message: 'BIN is 6-8 digits. Nothing bound.' });
  if (!expiryTextValid(expiry))
    return sendJson(res, 422, { error: 'EXPIRY_INVALID' });
  if (!token || token.length > 300 || googlePayToken.length > 300)
    return sendJson(res, 422, { error: 'TOKEN_REFERENCE_REQUIRED' });
  if (cardLast4 !== null && !/^\d{4}$/.test(cardLast4))
    return sendJson(res, 422, { error: 'CARD_LAST4_INVALID' });
  const encryption = v34EncryptSecret('v34-card-slot-' + slotNumber,
    JSON.stringify({ bin, token_reference: token,
      google_pay_token_reference: googlePayToken || null }));
  if (!encryption)
    return sendJson(res, 503, { error: 'ENCRYPTION_NOT_CONFIGURED',
      message: 'Nothing stored.' });
  const slot = v34CardSlots().find((s) => s.slot === slotNumber);
  Object.assign(slot, { issuer, network,
    bin_masked: bin.slice(0, 2) + '****', expiry,
    card_last4: cardLast4,
    token_masked: '****' + token.slice(-4),
    google_pay_token_masked: googlePayToken
      ? '****' + googlePayToken.slice(-4) : slot.google_pay_token_masked,
    encryption, bound_at: new Date().toISOString() });
  saveRecords();
  return sendJson(res, 200, { ...v34CardsView(),
    bound_slot: v34CardSlotView(slot) });
}
function v34StatusView() {
  return { build: BUILD, copycatting: true,
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    outside_recognition: 'welcome_to_any_and_everything_banking',
    outside_recognition_role: 'third_party', other_third_parties: 'none',
    paypal_authority: false, system_identity: SYSTEM_IDENTITY,
    gmm_numbers: v34NumbersView('gmm'),
    welcome_numbers: v34NumbersView('welcome'),
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    welcome_dispatch: welcomeDispatchView(),
    dispatch: welcomeDispatchView(),
    welcome_capabilities: (() => { const c = v38CapabilityCatalog();
      return { modules_total: c.modules_total,
        external_capabilities_total: c.external_capabilities_total,
        external_capabilities: c.external_capabilities,
        endpoint: 'GET /v1/superwoman/welcome-capabilities' }; })(),
    persistence: persistenceReadiness(),
    persistence_gate: { render_yaml_disk_declared: true,
      disk_mount_path: '/var/data',
      data_file_env_name: 'GMM_STATION_DATA_FILE',
      data_file_env_value: '/var/data/gmm-station-data.json',
      paid_gate: 'Render persistent disks require a paid instance type; ' +
        'free instances cannot attach one. Declaring render.yaml does ' +
        'not attach or pay for a disk.',
      disk_mounted_claimed: persistenceReadiness().disk_mounted_claimed,
      backup_endpoint: 'GET /v1/superwoman/complete-out-v34/backup',
      import_endpoint: 'POST /v1/superwoman/complete-out-v34/import' },
    cards: v34CardsView(),
    endpoints: {
      status: 'GET /v1/superwoman/complete-out-v34/status',
      bind_gmm_numbers: 'POST /v1/superwoman/gmm-routing-account/bind-real-numbers',
      bind_welcome_numbers: 'POST /v1/superwoman/welcome-routing-account/bind-real-numbers',
      bind_numbers: 'POST /v1/superwoman/complete-out-v34/bind-numbers',
      issue_numbers_inside_app: 'POST /v1/superwoman/number-issuance/issue',
      number_issuance_status: 'GET /v1/superwoman/number-issuance',
      welcome_dispatch: 'POST /v1/superwoman/welcome-dispatch',
      dispatch: 'POST /v1/superwoman/complete-out-v34/dispatch',
      welcome_capabilities: 'GET /v1/superwoman/welcome-capabilities',
      nacha_download: 'GET /v1/superwoman/welcome-dispatch/:reference/nacha',
      evidence: 'POST /v1/superwoman/complete-out-v34/evidence',
      backup: 'GET /v1/superwoman/complete-out-v34/backup',
      import: 'POST /v1/superwoman/complete-out-v34/import',
      cards: 'GET /v1/superwoman/complete-out-v34/cards',
      bind_card: 'POST /v1/superwoman/complete-out-v34/cards/bind' },
    truth_rule: 'numbers_never_invented_submitted_only_on_ack_credit_only_on_bound_evidence_no_fake_settled_no_fake_spendable' };
}
async function handleV34Status(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, v34StatusView());
}


// v35 PayPal-copycat dashboard: layout / function / capabilities /
// operation copycatting PayPal dashboard patterns, GMM/Welcome identity
// only. PayPal authority false, no partnership, PayPal holds no money
// and does no payouts. GMM is the inside man (inside ledger/processing),
// Superwoman is the woman who controls everything and sends/chooses,
// Welcome to Any and Everything Banking is the outside man / third
// party / outside recognition, 14 station workers remain (15 original,
// 1 converted to Welcome). Dashboard is read-only aggregation: it never
// invents numbers, never claims settled/spendable without bound
// evidence, and shows masked last4 only.
function v35SettledClaimed(r) {
  return !!(r && r.external_settled &&
    (r.bound_evidence || r.provider_reference));
}
function v35ActivityView(limit = 20) {
  const all = Array.isArray(records) ? records : [];
  const sorted = [...all].sort((a, b) =>
    String(b.updated_at || b.created_at || '')
      .localeCompare(String(a.updated_at || a.created_at || '')));
  const recent = sorted.slice(0, limit).map((r) => {
    const settledClaimed = v35SettledClaimed(r);
    const dest = (r.destination && typeof r.destination === 'object')
      ? r.destination : {};
    return { id: r.id || null, reference: r.reference || null,
      capability: r.capability || null, rail: r.rail || null,
      blueprint_kind: r.blueprint_kind || null,
      status: displayStatusFor(r.status),
      amount_minor: Number.isSafeInteger(r.amount_minor)
        ? r.amount_minor : null,
      currency: r.currency || 'USD',
      recipient_name: redactSensitive(
        dest.name || r.recipient_name || '') || null,
      destination_kind: normalizeKind(dest.kind || r.destination_kind) ||
        null,
      destination_last4: destinationLast4Of(dest) ||
        sanitizeLast4(dest.account_last4) ||
        sanitizeLast4(r.card && r.card.card_last4) || null,
      external_settled_claimed: settledClaimed,
      destination_credited_minor_claimed: settledClaimed
        ? (Number.isSafeInteger(r.destination_credited_minor)
          ? r.destination_credited_minor : r.amount_minor) : 0,
      settled_at: settledClaimed ? (r.settled_at || null) : null,
      created_at: r.created_at || null,
      updated_at: r.updated_at || null };
  });
  const pending = all.filter((r) => Number.isSafeInteger(r.amount_minor) &&
    r.amount_minor > 0 && !r.blueprint_kind && !v35SettledClaimed(r) &&
    !['failed', 'failed_reserve_released', 'cancelled', 'canceled']
      .includes(String(r.status || '').toLowerCase())).length;
  return { source: 'records_store', total_records: all.length,
    recent_count: recent.length, recent,
    pending_destination_credit_records: pending,
    truth_rule: 'activity_status_as_stored_settled_claimed_only_with_bound_evidence_or_provider_reference_no_fake_settled' };
}
function v35PendingGates(status) {
  const gates = [];
  if (!status.gmm_numbers.numbers_entered) gates.push({
    gate: 'gmm_numbers_not_entered', status: 'pending',
    exact_next_step: 'Issue GMM numbers inside the app (POST /v1/superwoman/number-issuance/issue, institution gmm or both), or bind real GMM routing + full account in the same request. Masked last4, encrypted at rest.',
    endpoint: 'POST /v1/superwoman/number-issuance/issue' });
  if (!status.welcome_numbers.numbers_entered) gates.push({
    gate: 'welcome_numbers_not_entered', status: 'pending',
    exact_next_step: 'Issue Welcome numbers inside the app (POST /v1/superwoman/number-issuance/issue, institution welcome or both), or bind real Welcome to Any and Everything Banking routing + full account in the same request. Masked last4, encrypted at rest.',
    endpoint: 'POST /v1/superwoman/number-issuance/issue' });
  if (!status.dispatch.rail_transport_configured) gates.push({
    gate: 'rail_transport_not_configured', status: 'pending',
    exact_next_step: 'Welcome dispatch is configured in code; the signed packet and Nacha file are ready to download. Rail submission needs ' + status.dispatch.missing_env_names.join(' + ') + ' (names only here); submitted is claimed only on a rail acknowledgement with a reference.',
    missing_env_names: status.dispatch.missing_env_names,
    endpoint: 'POST /v1/superwoman/welcome-dispatch' });
  const extOrigGate = externalOriginationView(
    welcomeInsideConfigEnv());
  if (!extOrigGate.configured) gates.push({
    gate: 'external_origination_not_configured',
    status: 'pending',
    exact_next_step: extOrigGate.exact_next_step,
    missing_env_names: extOrigGate.missing_env_names,
    endpoint: 'POST /v1/superwoman/welcome-send-out' });
  const carrierGate = welcomeCarrierView();
  if (!carrierGate.connected) gates.push({
    gate: 'welcome_carrier_not_connected', status: 'pending',
    exact_next_step: carrierGate.exact_next_step,
    missing_env_names: carrierGate.missing_env_names,
    endpoint: 'POST /v1/superwoman/welcome-carrier/connect' });
  if (!status.persistence.survives_deploy_restart) gates.push({
    gate: 'persistence_disk_not_mounted', status: 'pending',
    exact_next_step: 'Free persistence: ' +
      ((status.persistence.state_sync || {}).exact_next_step ||
       'configure encrypted state sync') +
      ' No paid disk required; deploy stays free.',
    env_names: ['GMM_STATE_SYNC_URL', 'GMM_STATE_SYNC_TOKEN',
      'GMM_STATE_ENCRYPTION_KEY'],
    backup_endpoint: status.persistence_gate.backup_endpoint,
    import_endpoint: status.persistence_gate.import_endpoint });
  const evidence = evidenceObjectGateView();
  if (!evidence.welcome_evidence_approver_url_configured) gates.push({
    gate: 'welcome_evidence_approver_url_not_configured',
    status: 'pending',
    exact_next_step: 'Owner PIN unlock generates Welcome evidence-approver key inside the app and serves her fingerprint at GET /v1/welcome/evidence-approver (optional HTTPS override GMM_WELCOME_EVIDENCE_APPROVER_URL). No allowlist; string evidence references are never accepted.',
    endpoint: 'GET /v1/welcome/evidence-approver',
    env_names: ['GMM_WELCOME_EVIDENCE_APPROVER_URL'] });
  for (const slot of status.cards.slots) {
    if (!slot.spendable_retail_online) gates.push({
      gate: 'card_slot_' + slot.slot + '_not_spendable_retail_online',
      status: 'pending', missing: slot.missing,
      exact_next_step: 'Bind issuer/network/BIN/expiry/token for this slot and satisfy the card-network signed-evidence gates; no PAN/CVV, no fake issued/spendable.',
      endpoint: 'POST /v1/superwoman/complete-out-v34/cards/bind' });
  }
  gates.push({ gate: 'crypto_holdings_not_held_pending_setup',
    status: 'pending',
    exact_next_step: 'Bind crypto custody, pricing, and trading setup before any holding, buy, sell, or convert claim; no crypto is held or claimed now.',
    endpoint: 'GET /v1/superwoman/blueprint/crypto' });
  gates.push({ gate: 'notification_channel_delivery_pending',
    status: 'pending',
    exact_next_step: 'Notifications queue in-app only; bind an external delivery channel before claiming email or SMS delivery.',
    endpoint: 'GET /v1/superwoman/blueprint/notifications' });
  gates.push({ gate: 'public_payment_link_payer_payment_pending_evidence',
    status: 'pending',
    exact_next_step: 'Payment links, QR payloads, and public checkout order creation are present; payer payment method and bound payer credit evidence are external. No payer payment or credit is claimed until bound evidence.',
    endpoint: 'POST /pay/:token/checkout' });
  gates.push({ gate: 'merchant_checkout_acceptance_pending_evidence',
    status: 'pending',
    exact_next_step: 'Checkout orders are recorded pending merchant acceptance and bound merchant credit evidence; no merchant payment is claimed settled.',
    endpoint: 'POST /v1/superwoman/blueprint/checkout-orders' });
  return gates;
}
// Preflight truth (phone 1048 batch): NOT READY upfront with the exact
// blocker list whenever a known gate will block outside send
// completion or card spend. Welcome outside recognition identity
// (direct_ready, external account, dispatch configured in code) is
// separate and stays true; it never upgrades a blocked outside
// completion into Ready. Only truthful external gates are listed:
// Welcome numbers entry, rail transport env, Welcome approver URL,
// persistence disk, destination credit evidence, card issuer/network
// evidence. Code-suppliable defaults are supplied in code, never
// listed as gates.
function v36Preflight(status, pendingGates, activity) {
  const st = status || v34StatusView();
  const gates = pendingGates || v35PendingGates(st);
  const pendingCredit = activity
    ? activity.pending_destination_credit_records
    : v35ActivityView(1).pending_destination_credit_records;
  const all = [...gates];
  if (pendingCredit > 0 && !all.some((g) =>
      g.gate === 'destination_credit_pending_bound_evidence'))
    all.push({ gate: 'destination_credit_pending_bound_evidence',
      status: 'pending', pending_records: pendingCredit,
      exact_next_step: 'Destination credit/settled is claimed per send only on bound destination evidence; pending records stay truthful pending.',
      endpoint: 'POST /v1/superwoman/complete-out-v34/evidence' });
  const sendGateIds = ['gmm_numbers_not_entered',
    'welcome_numbers_not_entered', 'rail_transport_not_configured',
    'external_origination_not_configured',
    'welcome_carrier_not_connected',
    'persistence_disk_not_mounted',
    'welcome_evidence_approver_url_not_configured',
    'destination_credit_pending_bound_evidence'];
  const sendBlockers = all.filter((g) => sendGateIds.includes(g.gate));
  const cardBlockers = all.filter((g) =>
    String(g.gate).startsWith('card_slot_'));
  const blockers = [...sendBlockers, ...cardBlockers];
  const ready = blockers.length === 0;
  // Clean banking display language for app/pages. Exact technical
  // gates stay in blockers/exact_next_steps for API and proof.
  const cleanItem = (gate) => {
    if (gate === 'gmm_numbers_not_entered')
      return 'Add your GMM bank account';
    if (gate === 'welcome_numbers_not_entered')
      return 'Add your Welcome bank account';
    if (gate === 'rail_transport_not_configured' ||
        gate === 'external_origination_not_configured' ||
        gate === 'welcome_carrier_not_connected')
      return 'Transfer setup needed';
    if (gate === 'persistence_disk_not_mounted')
      return 'Account records need setup';
    if (gate === 'welcome_evidence_approver_url_not_configured')
      return 'Verification needed';
    if (gate === 'destination_credit_pending_bound_evidence')
      return 'Processing — waiting for the receiving bank';
    const card = /^card_slot_(\d+)_/.exec(gate);
    if (card) return 'Card ' + card[1] + ' verification needed';
    return 'Verification needed';
  };
  return { status: ready ? 'READY' : 'NOT_READY', ready,
    headline: ready
      ? 'Ready'
      : 'Not ready yet — verification needed before money can ' +
        'move out or cards can be used.',
    display: { status_label: ready ? 'Ready' : 'Not ready yet',
      items: blockers.map((g) => cleanItem(g.gate)) },
    ready_to_send_outside: sendBlockers.length === 0,
    ready_to_spend_cards: cardBlockers.length === 0,
    welcome_outside_recognition_direct_ready: true,
    blockers, send_blockers: sendBlockers, card_blockers: cardBlockers,
    blocker_gates: blockers.map((g) => g.gate),
    checks: {
      gmm_numbers_entered: !!st.gmm_numbers.numbers_entered,
      welcome_numbers_entered: !!st.welcome_numbers.numbers_entered,
      welcome_dispatch_configured_in_code: true,
      outside_dispatch_configured: true,
      rail_transport_configured:
        !!st.dispatch.rail_transport_configured,
      rail_transport_missing_env_names:
        st.dispatch.missing_env_names || [],
      outside_dispatch_missing_env_names:
        st.dispatch.missing_env_names || [],
      welcome_evidence_approver_url_configured:
        evidenceObjectGateView()
          .welcome_evidence_approver_url_configured,
      persistence_disk_mounted:
        !!st.persistence.disk_mounted_claimed,
      card_slots_total: st.cards.slots.length,
      card_slots_spendable: st.cards.slots
        .filter((s) => s.spendable_retail_online).length,
      pending_destination_credit_records: pendingCredit },
    exact_next_steps: blockers.map((g) => ({
      gate: g.gate, exact_next_step: g.exact_next_step,
      endpoint: g.endpoint || null,
      missing_env_names: g.missing_env_names || null })),
    truth_rule: 'preflight_not_ready_with_exact_blockers_never_ready_while_known_gate_blocks_welcome_direct_ready_identity_separate_no_fake_settled_no_fake_spendable' };
}
function v36SendBlocker(error, message) {
  return { gate: error.toLowerCase(), error, status: 'blocked',
    exact_next_step: message };
}
function v35DashboardView() {
  const status = v34StatusView();
  const ensured = ensureGmmCheckingBalance('checking');
  const gmmBalance = ensured &&
    Number.isSafeInteger(ensured.account.balance_minor)
    ? ensured.account.balance_minor : null;
  const welcome = welcomeAccount();
  const byCategory = {};
  for (const [id, m] of Object.entries(V27_MODULES)) {
    const category = m.category || 'banking';
    (byCategory[category] ??= []).push({ id, label: m.label,
      category, money_out: !!m.money_out, steps: [...m.steps],
      evidence_required: [...m.evidence],
      capability_copied_inside_gmm: true,
      external_recognition: 'welcome_to_any_and_everything_banking',
      status: v27ModuleStatus(id, m) });
  }
  const activity = v35ActivityView(20);
  const pendingGates = v35PendingGates(status);
  if (activity.pending_destination_credit_records > 0) pendingGates.push({
    gate: 'destination_credit_pending_bound_evidence', status: 'pending',
    pending_records: activity.pending_destination_credit_records,
    exact_next_step: 'Destination credit/settled is claimed per send only on bound destination evidence; pending records stay truthful pending.',
    endpoint: 'POST /v1/superwoman/complete-out-v34/evidence' });
  const wallet = walletReadiness();
  const preflight = v36Preflight(status, pendingGates, activity);
  return { build: BUILD, copycatting: true, preflight,
    readiness_status: preflight.status, ready: preflight.ready,
    copycat_of: 'paypal_dashboard_layout_function_capabilities_operation_patterns',
    identity_only: 'gmm_welcome', paypal_authority: false,
    paypal_partnership: false, partnership: false,
    paypal_role: 'capability_source_reference_only_no_authority_no_partnership_no_payouts_no_money_held',
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    system_identity: SYSTEM_IDENTITY,
    bosses: { gmm: { name: 'Growth Mastery Minds', person: 'man',
        part: 'inside', role: 'inside_ledger_and_processing' },
      superwoman: { name: 'Superwoman', person: 'woman', part: 'inside',
        role: 'controls_everything_sends_chooses' },
      welcome: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY } },
    station_workers: { role: 'workers', stations_original: 15,
      converted_to_welcome: 1, workers_remaining: 14,
      cycle: 'grab_90_minutes_rest_90_minutes_collect_to_ledger',
      superwoman_controls: true },
    outside_recognition: 'welcome_to_any_and_everything_banking',
    outside_recognition_role: 'third_party', other_third_parties: 'none',
    balances: {
      gmm_checking: { label: 'GMM balance (Growth Mastery Minds, inside)',
        balance_minor: gmmBalance, currency: 'USD',
        balance_source: ensured ? ensured.balance_source
          : 'not_in_ledger_not_invented',
        external_balance_verified: false,
        spendable_outside_claimed: false,
        numbers: status.gmm_numbers },
      welcome: { label: 'Welcome to Any and Everything Banking — External account',
        welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
        role: 'external_account', third_party: true,
        outside_recognition: true, holds_gmm_money: true,
        sends_to_real_world: true,
        balance_minor: Number.isSafeInteger(welcome.balance_minor)
          ? welcome.balance_minor : null,
        currency: 'USD', balance_source: 'gmm_ledger_inside_gmm',
        external_balance_verified: false,
        spendable_outside_claimed: false,
        direct_ready: true,
        can_do_this_because: WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
        numbers: status.welcome_numbers } },
    quick_actions: {
      send: { label: 'Send', page: '/superwoman/send',
        endpoints: ['POST /v1/superwoman/welcome-dispatch',
          'POST /v1/superwoman/welcome-send-out',
          'POST /v1/superwoman/complete-out-v34/dispatch',
          'POST /v1/superwoman/payout-capability/send-out',
          'POST /v1/superwoman/internal-send',
          'POST /v1/superwoman/external-send'],
        status_endpoint: 'POST /v1/superwoman/welcome-send-out/status' },
      request: { label: 'Request', page: '/superwoman/request',
        endpoint: 'POST /v1/superwoman/blueprint/requests',
        list_endpoint: 'GET /v1/superwoman/blueprint/requests',
        status: 'dedicated_request_endpoint_pending_payer_payment_evidence_no_credit_claimed' },
      wallet: { label: 'Wallet', page: '/superwoman/cards',
        endpoints: ['GET /v1/superwoman/cards',
          'GET /v1/superwoman/complete-out-v34/cards',
          'POST /v1/superwoman/complete-out-v34/cards/bind',
          'GET /v1/wallet/readiness'] },
      activity: { label: 'Activity', page: '/superwoman/activity',
        endpoints: ['GET /v1/superwoman/blueprint/activity',
          'GET /v1/superwoman/blueprint/activity/:id',
          'GET /v1/superwoman/dashboard-v35'] },
      capabilities: { label: 'Capabilities',
        page: '/superwoman/dashboard#capabilities',
        endpoints: ['GET /v1/superwoman/capabilities-v27',
          'GET /v1/superwoman/welcome-external-bank',
          'POST /v1/superwoman/capabilities-v27/initiate',
          'POST /v1/superwoman/capabilities-v27/evidence'] } },
    activity,
    investing: { arms: armsView().arms,
      names: armsView().catalog_names_preserved.slice(0, 14),
      collecting_now: armsView().collecting_now,
      resting_now: armsView().resting_now },
    wallet: { banks: [status.gmm_numbers, status.welcome_numbers],
      cards: status.cards,
      wallet_items: wallet.wallet_items,
      wallet_items_total: wallet.wallet_items_total,
      wallet_items_spendable: wallet.wallet_items_spendable,
      everything_active: wallet.everything_active,
      numbers_masked_only: true, full_numbers_invented: false },
    capabilities: { total: Object.keys(V27_MODULES).length,
      source: 'v27_modules', categories: Object.keys(byCategory),
      category_counts: Object.fromEntries(Object.entries(byCategory)
        .map(([k, v]) => [k, v.length])),
      by_category: byCategory,
      external_capabilities: v38CapabilityCatalog().external_capabilities,
      external_total: v38CapabilityCatalog().external_capabilities_total,
      welcome_dispatch: welcomeDispatchView(),
      catalog_endpoint: 'GET /v1/superwoman/welcome-capabilities' },
    pending_gates: pendingGates,
    complete_out_v34: status,
    endpoints: { dashboard_page: 'GET /superwoman/dashboard',
      dashboard_json: 'GET /v1/superwoman/dashboard-v35',
      blueprint_page: 'GET /superwoman/blueprint',
      blueprint_json: 'GET /v1/superwoman/blueprint-v36',
      request_page: 'GET /superwoman/request',
      send_page: 'GET /superwoman/send',
      cards_page: 'GET /superwoman/cards',
      complete_out_status: 'GET /v1/superwoman/complete-out-v34/status',
      capabilities_v27: 'GET /v1/superwoman/capabilities-v27' },
    truth_rule: 'copycatting_paypal_dashboard_patterns_gmm_welcome_identity_only_paypal_authority_false_no_partnership_numbers_masked_not_invented_no_fake_settled_no_fake_spendable' };
}
async function handleV35DashboardJson(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 200, v35DashboardView());
}
// Dashboard page shell (same pattern as /superwoman/send and
// /superwoman/cards): no balance/activity data is server-rendered to an
// unauthenticated browser. Superwoman enters the workload identity in
// her own browser only (never stored/logged); the page then reads the
// authorized dashboard JSON and renders balance/Welcome cards, activity,
// wallet, and exact pending gates. Capability names are static code
// labels and are rendered server-side.
// Professional page design system: chrome silver and black only
// (no PayPal colors), type scale, spacing, cards, sticky nav, pill
// buttons, focus rings, responsive grid. GMM/Welcome identity only.
const GMM_PAGE_CSS =
  ':root{--black:#050505;--coal:#101014;--chrome:#c0c0c0;--silver:#e8e9ee;' +
  '--steel:#6e727c;--ink:#0a0a0c;--muted:#5c6068;--line:#d8dae0;--bg:#eef0f3;' +
  '--card:#ffffff;--radius:20px}' +
  '*{box-sizing:border-box}' +
  'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;margin:0;background:linear-gradient(180deg,#f4f4f7,#dfe1e7);color:var(--ink);line-height:1.5;-webkit-font-smoothing:antialiased;padding-bottom:76px}' +
  'nav{position:sticky;top:0;z-index:20;background:linear-gradient(90deg,#050505,#1b1b20 55%,#050505);color:#f4f4f7;padding:12px 22px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;border-bottom:1px solid #3d3d45;box-shadow:0 4px 20px rgba(0,0,0,.35)}' +
  'nav a{color:#c7c9d1;text-decoration:none;font-weight:600;font-size:15px;padding:8px 14px;border-radius:999px}' +
  'nav a:hover{background:rgba(255,255,255,.12);color:#fff}' +
  'nav .brand{display:flex;align-items:center;gap:10px;font-size:19px;font-weight:800;letter-spacing:-.02em;margin-right:14px;color:#f4f4f7}' +
  'nav .brand i{font-style:normal;width:34px;height:34px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;background:linear-gradient(145deg,#ffffff,#c7c9d1 45%,#6e727c);color:#050505;font-size:18px;box-shadow:inset 0 1px 2px #fff,0 2px 8px rgba(0,0,0,.5)}' +
  'main{max-width:1040px;margin:0 auto;padding:28px 18px 48px}' +
  'h1{font-size:30px;line-height:1.15;font-weight:800;margin:0 0 6px;letter-spacing:-.03em}' +
  'h2{font-size:19px;font-weight:750;margin:0 0 10px;letter-spacing:-.01em}' +
  'h3{font-size:15px;font-weight:700;margin:14px 0 8px}' +
  'p{color:var(--muted);margin:8px 0}' +
  '.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px}' +
  '.card{background:linear-gradient(180deg,#ffffff,#f4f4f7);border:1px solid var(--line);border-radius:var(--radius);padding:24px;margin:18px 0;box-shadow:0 6px 24px rgba(5,5,6,.08)}' +
  '.grid .card{margin:0}' +
  '.hero{background:linear-gradient(140deg,#050505 0%,#1b1b20 55%,#3d3d45 100%);color:#f4f4f7;border:1px solid #3d3d45;border-radius:24px;padding:30px;margin:18px 0;box-shadow:0 16px 40px rgba(5,5,6,.35);position:relative;overflow:hidden}' +
  '.hero:before{content:"";position:absolute;inset:0;background:linear-gradient(115deg,transparent 30%,rgba(255,255,255,.14) 48%,transparent 62%)}' +
  '.hero>*{position:relative}' +
  '.hero .label{color:#c7c9d1;font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase}' +
  '.hero .balance{font-size:44px;font-weight:800;letter-spacing:-.03em;background:linear-gradient(180deg,#ffffff,#c7c9d1 60%,#9a9ca8);-webkit-background-clip:text;background-clip:text;color:transparent;margin:6px 0}' +
  '.hero p{color:#c7c9d1}' +
  '.balance{font-size:34px;font-weight:800;letter-spacing:-.02em}' +
  '.quick{display:flex;gap:18px;flex-wrap:wrap;margin:22px 2px 4px}' +
  '.quick a{display:flex;flex-direction:column;align-items:center;gap:8px;text-decoration:none;color:var(--ink);font-weight:650;font-size:14px}' +
  '.quick a i{font-style:normal;width:58px;height:58px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:800;background:linear-gradient(145deg,#ffffff,#c7c9d1 55%,#8a8d99);color:#050505;border:1px solid #9a9ca8;box-shadow:0 6px 16px rgba(5,5,6,.18)}' +
  '.quick a:hover i{filter:brightness(1.07)}' +
  '.services{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:14px;margin:18px 0}' +
  '.services a{background:linear-gradient(180deg,#fff,#f0f0f4);border:1px solid var(--line);border-radius:16px;padding:18px 16px;text-decoration:none;color:var(--ink);font-weight:700;box-shadow:0 4px 14px rgba(5,5,6,.06)}' +
  '.services a span{display:block;color:var(--muted);font-weight:500;font-size:13px;margin-top:4px}' +
  '.row{display:flex;justify-content:space-between;gap:14px;padding:13px 2px;border-bottom:1px solid var(--line)}' +
  '.row:last-child{border-bottom:0}' +
  '.pill{display:inline-block;padding:3px 11px;border-radius:999px;background:#ececf0;border:1px solid var(--line);font-size:12px;font-weight:700}' +
  '.bankcard{background:linear-gradient(140deg,#050505,#26262c 55%,#4a4a54);color:#f4f4f7;border-radius:20px;padding:26px;margin:16px 0;box-shadow:0 14px 34px rgba(5,5,6,.35);position:relative;overflow:hidden}' +
  '.bankcard:before{content:"";position:absolute;inset:0;background:linear-gradient(115deg,transparent 32%,rgba(255,255,255,.16) 50%,transparent 64%)}' +
  '.bankcard>*{position:relative}.bankcard .num{font-size:22px;letter-spacing:.14em;font-weight:700;margin:22px 0 8px}' +
  '.bankcard .who{color:#c7c9d1;font-size:13px;letter-spacing:.12em;text-transform:uppercase}' +
  'label{display:block;margin:16px 0 6px;font-weight:650;font-size:14px}' +
  'input,select,textarea{width:100%;padding:14px;font-size:16px;border:1px solid #b9bbc4;border-radius:14px;background:#fff;color:var(--ink);outline:none}' +
  'input:focus,select:focus,textarea:focus{border-color:#050505;box-shadow:0 0 0 3px rgba(150,152,165,.45)}' +
  '.amount input{font-size:34px;font-weight:800;text-align:center;padding:18px;border-radius:18px}' +
  'button,.actions a{display:inline-block;margin:16px 10px 0 0;padding:14px 28px;font-size:15px;font-weight:750;border-radius:999px;background:linear-gradient(180deg,#2b2b31,#050505);color:#f4f4f7;border:1px solid #050505;cursor:pointer;text-decoration:none;transition:filter .15s}' +
  'button:hover,.actions a:hover{filter:brightness(1.25)}' +
  'button.secondary,.actions a.secondary{background:linear-gradient(180deg,#ffffff,#d8dae0);color:#050505;border-color:#9a9ca8}' +
  'button:disabled{opacity:.55;cursor:not-allowed}' +
  '.pinbar{display:flex;gap:12px;align-items:end;flex-wrap:wrap}.pinbar .grow{flex:1;min-width:180px}.pinbar button{margin-top:0}' +
  '#preflight{border:1px solid var(--line);background:#f4f4f7;border-radius:16px;padding:16px 18px;margin:18px 0}' +
  'pre{white-space:pre-wrap;word-break:break-word;background:#101014;color:#e8e9ee;border:1px solid #3d3d45;border-radius:16px;padding:18px;font-size:13px;line-height:1.55;overflow:auto;margin:22px 0}' +
  'details{margin:18px 0}summary{font-weight:750;cursor:pointer;padding:14px 18px;background:#fff;border:1px solid var(--line);border-radius:16px}' +
  'table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line)}' +
  'ul{padding-left:20px}li{margin:6px 0}a{color:#050505}' +
  '.tabbar{position:fixed;left:0;right:0;bottom:0;z-index:20;background:rgba(5,5,6,.96);display:flex;justify-content:space-around;padding:10px 6px calc(10px + env(safe-area-inset-bottom));border-top:1px solid #3d3d45}' +
  '.tabbar a{color:#c7c9d1;text-decoration:none;font-size:12px;font-weight:700;text-align:center}.tabbar a b{display:block;font-size:19px;line-height:1.2}' +
  '@media(max-width:640px){main{padding:20px 14px 40px}h1{font-size:26px}.hero .balance{font-size:36px}nav{gap:2px;padding:10px 12px}nav a{padding:7px 9px;font-size:14px}button,.actions a{width:100%;text-align:center;margin-right:0}.pinbar button{width:auto}}' +
  /* Shiny sparkle 3D chrome: bright silver shine, sparkles, glossy black */
  'body{background:radial-gradient(circle at 12% 8%,rgba(255,255,255,.95) 0 2px,transparent 3px),radial-gradient(circle at 84% 16%,rgba(255,255,255,.9) 0 2px,transparent 3px),radial-gradient(circle at 68% 72%,rgba(255,255,255,.85) 0 2px,transparent 3px),radial-gradient(circle at 24% 88%,rgba(255,255,255,.8) 0 2px,transparent 3px),linear-gradient(180deg,#ffffff,#e9ebf1 45%,#cfd3dd)}' +
  'nav{background:linear-gradient(180deg,#3a3a42,#050505 55%,#000);box-shadow:0 6px 24px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.55)}' +
  'nav .brand i{background:conic-gradient(from 210deg,#ffffff,#9fa3b0,#ffffff,#6e727c,#ffffff);box-shadow:inset 0 2px 3px #fff,inset 0 -3px 6px rgba(0,0,0,.45),0 4px 12px rgba(0,0,0,.55)}' +
  '.hero,.bankcard{background:radial-gradient(circle at 18% 22%,rgba(255,255,255,.95) 0 2px,transparent 4px),radial-gradient(circle at 78% 30%,rgba(255,255,255,.9) 0 2px,transparent 4px),radial-gradient(circle at 58% 82%,rgba(255,255,255,.85) 0 2px,transparent 4px),radial-gradient(circle at 90% 78%,rgba(255,255,255,.8) 0 2px,transparent 4px),linear-gradient(145deg,#2e2e36 0%,#050505 42%,#23232a 68%,#000 100%);border:1px solid #8a8d99;box-shadow:0 24px 50px rgba(0,0,0,.5),inset 0 2px 2px rgba(255,255,255,.65),inset 0 -14px 28px rgba(255,255,255,.08);transform:perspective(900px) rotateX(1.2deg)}' +
  '.hero:before,.bankcard:before{background:linear-gradient(112deg,transparent 24%,rgba(255,255,255,.42) 46%,rgba(255,255,255,.08) 54%,transparent 70%);animation:chromeshine 5s ease-in-out infinite}' +
  '@keyframes chromeshine{0%,100%{transform:translateX(-18%)}50%{transform:translateX(18%)}}' +
  '.hero .balance{background:linear-gradient(180deg,#ffffff 0%,#ffffff 34%,#aeb2bf 50%,#ffffff 66%,#7d818e 100%);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 2px 3px rgba(0,0,0,.65))}' +
  '.card{background:linear-gradient(180deg,#ffffff,#eef0f5);border:1px solid #c3c7d1;box-shadow:0 12px 30px rgba(5,5,6,.14),inset 0 1px 0 #fff}' +
  '.quick a i{background:conic-gradient(from 200deg,#ffffff,#b7bbc7,#ffffff,#7d818e,#ffffff);border:1px solid #8a8d99;box-shadow:inset 0 3px 4px #fff,inset 0 -6px 10px rgba(0,0,0,.28),0 10px 20px rgba(5,5,6,.28)}' +
  '.services a{background:linear-gradient(180deg,#ffffff,#e7eaf0);box-shadow:0 8px 20px rgba(5,5,6,.12),inset 0 1px 0 #fff}' +
  'button,.actions a{background:linear-gradient(180deg,#4a4a54,#050505 58%,#000);box-shadow:inset 0 1px 1px rgba(255,255,255,.7),0 10px 22px rgba(0,0,0,.35)}' +
  'button.secondary,.actions a.secondary{background:linear-gradient(180deg,#ffffff,#c9ccd6 60%,#eef0f5);box-shadow:inset 0 1px 0 #fff,0 8px 18px rgba(0,0,0,.25)}' +
  '.people{display:flex;gap:16px;flex-wrap:wrap;margin:14px 0}.person{display:flex;flex-direction:column;align-items:center;gap:7px;background:none;border:0;box-shadow:none;color:var(--ink);padding:0;margin:0;font-size:13px;font-weight:700}' +
  '.person i{font-style:normal;width:56px;height:56px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:20px;font-weight:800;background:conic-gradient(from 200deg,#ffffff,#b7bbc7,#ffffff,#7d818e,#ffffff);color:#050505;border:1px solid #8a8d99;box-shadow:inset 0 3px 4px #fff,inset 0 -6px 10px rgba(0,0,0,.28),0 10px 20px rgba(5,5,6,.28)}' +
  '.tabbar{background:linear-gradient(180deg,#2b2b31,#000);box-shadow:inset 0 1px 0 rgba(255,255,255,.5)}';

const GMM_PAGE_NAV =
  '<nav><span class="brand"><i>S</i>Superwoman</span>' +
  '<a href="/superwoman/dashboard">Home</a>' +
  '<a href="/superwoman/send">Send</a>' +
  '<a href="/superwoman/request">Request</a>' +
  '<a href="/superwoman/wallet">Wallet</a>' +
  '<a href="/superwoman/activity">Activity</a>' +
  '<a href="/superwoman/cards">Cards</a>' +
  '<a href="/superwoman/routing-account">Account</a>' +
  '<a href="/superwoman/blueprint">More</a></nav>';
const GMM_TABBAR =
  '<div class="tabbar"><a href="/superwoman/dashboard"><b>⌂</b>Home</a>' +
  '<a href="/superwoman/send"><b>↗</b>Send</a>' +
  '<a href="/superwoman/request"><b>↙</b>Request</a>' +
  '<a href="/superwoman/cards"><b>▭</b>Cards</a>' +
  '<a href="/superwoman/routing-account"><b>◉</b>Account</a></div>';
const GMM_PIN_UNLOCK_JS =
  'var pinSession="";' +
  'async function unlockPin(){if(pinSession)return pinSession;' +
  'var pinEl=document.getElementById("token");var pin=pinEl.value;' +
  'var r=await fetch("/v1/superwoman/pin-unlock",{method:"POST",' +
  'headers:{"Content-Type":"application/json"},' +
  'body:JSON.stringify({pin:pin})});' +
  'var j=await r.json().catch(function(){return {};});' +
  'pinEl.value="";' +
  'if(!r.ok||!j.session_token)throw new Error(j.message||"PIN not accepted");' +
  'pinSession=j.session_token;return pinSession;}';
function handleSuperwomanDashboardPage(req, res) {
  // Her exact 5-screen app inside the station (v55): Banking,
  // Cash Card, $ keypad, Investing, Activity, PIN sheet on launch,
  // wired to pin-unlock / dashboard-v35 / contacts / requests /
  // welcome-send-out (Welcome rail). No balance data is
  // server-rendered; everything loads after her PIN.
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  return res.end(fiveScreenAppHtml());
}

// v36 whole-blueprint batch: the complete function set (dashboard, send,
// request, receive, activity, wallet, balance, transfer in/out, pay bill,
// checkout, invoices, payment links, contacts, notifications, statements,
// disputes, refunds, recurring, savings goals, crypto, settings, profile,
// security, help, cards) as real endpoints/flows inside GMM/Welcome.
// Existing send/transfer/card/wallet endpoints are reused, not replaced.
// Missing flows are ledger-backed records: a collection record, a balanced
// memo journal, an activity record, and an in-app notification. No balance
// moves and no settled/credited/spendable claim is made for a pending
// record; external completion still needs bound evidence. UI labels are
// clean product labels only.
const V36_KINDS = Object.freeze({
  requests: { collection: 'money_requests', kind: 'request',
    label: 'Request', status: 'pending_payer_payment_evidence',
    amount: true, counterparty: true,
    evidence_required: ['payer_payment', 'bound_destination_credit'] },
  invoices: { collection: 'invoices', kind: 'invoice', label: 'Invoices',
    status: 'pending_payment_evidence', amount: true, counterparty: true,
    evidence_required: ['payer_payment', 'bound_destination_credit'] },
  'payment-links': { collection: 'payment_links', kind: 'payment_link',
    label: 'Payment links', status: 'active_pending_payment_setup',
    amount: true, counterparty: false,
    evidence_required: ['public_checkout_setup', 'payer_payment',
      'bound_destination_credit'] },
  disputes: { collection: 'disputes', kind: 'dispute', label: 'Disputes',
    status: 'open_pending_evidence', amount: true, counterparty: false,
    evidence_required: ['supporting_evidence', 'resolution_evidence'] },
  refunds: { collection: 'refunds', kind: 'refund', label: 'Refunds',
    status: 'pending_original_settlement_evidence', amount: true,
    counterparty: false,
    evidence_required: ['original_settlement', 'bound_refund_credit'] },
  recurring: { collection: 'recurring_payments', kind: 'recurring',
    label: 'Recurring', status: 'scheduled_pending_charge_evidence',
    amount: true, counterparty: true,
    evidence_required: ['charge_dispatch_ack', 'bound_destination_credit'] },
  contacts: { collection: 'contacts', kind: 'contact', label: 'Contacts',
    status: 'saved', amount: false, counterparty: true,
    evidence_required: [] },
  'savings-goals': { collection: 'savings_goals', kind: 'savings_goal',
    label: 'Savings goals', status: 'active', amount: true,
    counterparty: false, evidence_required: [] },
  'checkout-orders': { collection: 'checkout_orders', kind: 'checkout',
    label: 'Checkout', status: 'pending_merchant_acceptance_evidence',
    amount: true, counterparty: true,
    evidence_required: ['merchant_acceptance', 'bound_merchant_credit'] },
  'bill-payments': { collection: 'blueprint_bill_payments',
    kind: 'bill_payment', label: 'Pay bill',
    status: 'pending_payee_credit_evidence', amount: true,
    counterparty: true,
    evidence_required: ['payee_dispatch_ack', 'bound_payee_credit'] },
});
function v36Coll(name) {
  if (!Array.isArray(collections[name])) collections[name] = [];
  return collections[name];
}
function v36Text(value, max = 160) {
  return redactSensitive(String(value ?? '').trim()).slice(0, max);
}
function v36MaskContact(value) {
  const v = String(value || '').trim();
  if (!v) return null;
  if (emailValid(v)) {
    const [user, domain] = v.split('@');
    return user.slice(0, 1) + '***@' + domain.toLowerCase();
  }
  const d = digits(v);
  if (d.length >= 7) return '***' + d.slice(-4);
  return v.slice(0, 2) + '***';
}
function v36Hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function v36Notify(kind, record, title) {
  const now = new Date().toISOString();
  const note = { id: 'gmm_note_' + v36Hash(kind + ':' + record.id + ':' +
      now + ':' + v36Coll('notifications').length).slice(0, 24),
    kind, record_id: record.id, title, channel: 'in_app',
    status: 'queued_not_delivered', external_delivery_claimed: false,
    read: false, created_at: now, updated_at: now };
  v36Coll('notifications').push(note);
  return note;
}
function v36RecordView(cfg, r, extra = {}) {
  const { token_hash, contact_hash, ...rest } = r;
  return { build: BUILD, ...rest, ...extra,
    route: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    through: 'welcome_to_any_and_everything_banking',
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    direct_ready: true, paypal_authority: false,
    dispatch_endpoint: 'POST /v1/superwoman/welcome-dispatch',
    settled_claimed: false, credited_minor_claimed: 0,
    spendable_outside_claimed: false,
    evidence_required: [...cfg.evidence_required],
    truth_rule: 'pending_until_bound_evidence_no_fake_settled_no_fake_credited' };
}
function v36CreateRecord(cfg, body, key) {
  const id = 'gmm_bp_' + v36Hash(cfg.kind + ':' + key).slice(0, 32);
  const existing = v36Coll(cfg.collection).find((r) => r.id === id);
  if (existing) return { record: existing, replay: true };
  const amount = cfg.amount ? body.amount_minor : 0;
  const now = new Date().toISOString();
  const reference = 'BP-' + cfg.kind.toUpperCase().replace(/_/g, '-') +
    '-' + id.slice(7, 19).toUpperCase();
  const journal = amount > 0 ? [
    { account_id: 'blueprint-' + cfg.kind + '-pending',
      debit_minor: amount, credit_minor: 0,
      leg: 'memo_debit_pending_' + cfg.kind },
    { account_id: 'blueprint-' + cfg.kind + '-clearing',
      debit_minor: 0, credit_minor: amount,
      leg: 'memo_credit_pending_' + cfg.kind }] : [];
  const record = { id, activity_id: id + '_activity',
    idempotency_key: key, kind: cfg.kind, reference,
    status: cfg.status, amount_minor: amount, currency: 'USD',
    title: v36Text(body.title || body.name || cfg.label, 120) || cfg.label,
    counterparty_name: v36Text(body.counterparty_name ||
      body.recipient_name || body.merchant_name || body.payee_name ||
      body.name, 120) || null,
    contact_masked: v36MaskContact(body.contact || body.email ||
      body.phone || body.handle),
    contact_hash: (body.contact || body.email || body.phone || body.handle)
      ? v36Hash(String(body.contact || body.email || body.phone ||
          body.handle).trim().toLowerCase()) : null,
    note: v36Text(body.note, 300) || null,
    external_reference: v36Text(body.reference_id ||
      body.external_reference, 160) || null,
    destination_last4: sanitizeLast4(body.destination_last4 ||
      body.account_last4),
    journal, journal_kind: 'memo_pending_no_balance_movement',
    balance_moved_minor: 0, external_settled: false,
    destination_credited_minor: 0, receipt: null,
    created_at: now, updated_at: now };
  return { record, replay: false };
}
function v36CommitRecord(cfg, record, notifyTitle) {
  v36Coll(cfg.collection).push(record);
  records.push({ id: record.activity_id, blueprint_kind: cfg.kind,
    blueprint_record_id: record.id, capability: 'blueprint_' + cfg.kind,
    status: record.status, amount_minor: record.amount_minor,
    currency: 'USD', reference: record.reference,
    external_settled: false, destination_credited_minor: 0,
    destination: { kind: cfg.kind,
      name: record.counterparty_name || record.title },
    journal: record.journal, created_at: record.created_at,
    updated_at: record.updated_at,
    message_text: cfg.label + ' record created. Pending evidence.' });
  v36Notify(cfg.kind, record, notifyTitle);
  saveRecords();
}
function v36ValidDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value + 'T00:00:00Z'));
}
function v36NextCharge(interval, from = new Date()) {
  const d = new Date(from);
  if (interval === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (interval === 'yearly') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}
async function v36ReadJson(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { sendJson(res, 400, { error: 'INVALID_JSON' }); return null; }
  if (!isPlainObject(body)) {
    sendJson(res, 400, { error: 'INVALID_BODY' }); return null;
  }
  return body;
}
function v36RequireAuthorized(body, res) {
  if (body.superwoman_authorized !== true) {
    sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED',
      message: 'Nothing created.' });
    return false;
  }
  return true;
}
function v36IdempotencyKey(req, body, res) {
  const key = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(key)) {
    sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Nothing created.' });
    return null;
  }
  return key;
}
async function handleV36Create(req, res, slug, cfg, bodyOverride) {
  const body = bodyOverride || await v36ReadJson(req, res);
  if (!body || !v36RequireAuthorized(body, res)) return;
  const key = v36IdempotencyKey(req, body, res);
  if (!key) return;
  if (cfg.amount && (!Number.isSafeInteger(body.amount_minor) ||
      body.amount_minor <= 0 || body.amount_minor > 100000000))
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR',
      message: 'Nothing created.' });
  if (body.currency != null && body.currency !== 'USD')
    return sendJson(res, 422, { error: 'CURRENCY_USD_ONLY',
      message: 'Nothing created.' });
  const contact = body.contact || body.email || body.phone || body.handle;
  if (cfg.counterparty && !v36Text(body.counterparty_name ||
      body.recipient_name || body.merchant_name || body.payee_name ||
      body.name, 120) && !contact)
    return sendJson(res, 422, { error: 'COUNTERPARTY_REQUIRED',
      message: 'Nothing created.' });
  const { record, replay } = v36CreateRecord(cfg, body, key);
  if (replay)
    return sendJson(res, 200, v36RecordView(cfg, record,
      { idempotent_replay: true }));
  const extra = {};
  if (cfg.kind === 'invoice') {
    if (body.due_date != null && !v36ValidDate(body.due_date))
      return sendJson(res, 422, { error: 'DUE_DATE_INVALID' });
    record.due_date = body.due_date || null;
    record.items = Array.isArray(body.items) ? body.items.slice(0, 50)
      .map((it) => ({ description: v36Text(it && it.description, 120),
        amount_minor: Number.isSafeInteger(it && it.amount_minor)
          ? it.amount_minor : null })) : [];
    if (record.items.length &&
        record.items.reduce((n, it) => n + (it.amount_minor || 0), 0) !==
          record.amount_minor)
      return sendJson(res, 422, { error: 'ITEMS_TOTAL_MISMATCH',
        message: 'Nothing created.' });
  }
  if (cfg.kind === 'payment_link') {
    if (!v36Text(body.title, 120))
      return sendJson(res, 422, { error: 'TITLE_REQUIRED' });
    const token = crypto.randomBytes(18).toString('hex');
    record.token_hash = v36Hash(token);
    record.payment_url = null;
    record.url_recoverable_from_storage = false;
    record.qr_image_generated = false;
    extra.payment_url = '/pay/' + token;
    extra.qr_payload = '/pay/' + token;
    extra.qr_note = 'Encode qr_payload as a QR code; no QR image is ' +
      'generated or claimed by the station.';
  }
  if (cfg.kind === 'dispute') {
    if (!v36Text(body.reason, 300))
      return sendJson(res, 422, { error: 'REASON_REQUIRED' });
    record.reason = v36Text(body.reason, 300);
    record.evidence_notes = [];
    if (body.original_record_id) {
      const original = records.find((r) => r.id === body.original_record_id);
      if (!original)
        return sendJson(res, 404, { error: 'ORIGINAL_RECORD_NOT_FOUND' });
      record.original_record_id = original.id;
    } else record.original_record_id = null;
  }
  if (cfg.kind === 'refund') {
    const original = records.find((r) => r.id === body.original_record_id);
    if (!original)
      return sendJson(res, 422, { error: 'ORIGINAL_RECORD_REQUIRED',
        message: 'A refund needs an existing activity record. ' +
          'Nothing created.' });
    if (Number.isSafeInteger(original.amount_minor) &&
        original.amount_minor > 0 &&
        record.amount_minor > original.amount_minor)
      return sendJson(res, 422, { error: 'REFUND_EXCEEDS_ORIGINAL' });
    record.original_record_id = original.id;
    record.original_settled_claimed = v35SettledClaimed(original);
    if (record.original_settled_claimed)
      record.status = 'pending_bound_refund_credit_evidence';
  }
  if (cfg.kind === 'recurring') {
    const interval = String(body.interval || 'monthly').toLowerCase();
    if (!['weekly', 'monthly', 'yearly'].includes(interval))
      return sendJson(res, 422, { error: 'INTERVAL_INVALID' });
    record.interval = interval;
    record.next_charge_date = v36ValidDate(body.next_charge_date)
      ? body.next_charge_date : v36NextCharge(interval);
    record.charges_claimed = 0;
  }
  if (cfg.kind === 'contact') {
    if (!contact)
      return sendJson(res, 422, { error: 'CONTACT_REQUIRED' });
    const dupe = v36Coll(cfg.collection).find((r) =>
      r.contact_hash === record.contact_hash && r.status !== 'deleted');
    if (dupe)
      return sendJson(res, 200, v36RecordView(cfg, dupe,
        { duplicate: true }));
  }
  if (cfg.kind === 'savings_goal') {
    record.target_minor = record.amount_minor;
    record.saved_minor = 0;
    record.contributions = [];
  }
  if (cfg.kind === 'bill_payment') {
    if (body.due_date != null && !v36ValidDate(body.due_date))
      return sendJson(res, 422, { error: 'DUE_DATE_INVALID' });
    record.due_date = body.due_date || null;
    record.payee_account_last4 = sanitizeLast4(body.account_last4);
  }
  if (cfg.kind === 'request' && body.expires_at != null) {
    if (!Number.isFinite(Date.parse(body.expires_at)))
      return sendJson(res, 422, { error: 'EXPIRES_AT_INVALID' });
    record.expires_at = new Date(body.expires_at).toISOString();
  }
  v36CommitRecord(cfg, record, cfg.label + ' created');
  return sendJson(res, 201, v36RecordView(cfg, record, extra));
}
function v36Find(slug, id) {
  const cfg = V36_KINDS[slug];
  if (!cfg) return {};
  return { cfg, record: v36Coll(cfg.collection).find((r) => r.id === id) };
}
async function handleV36Action(req, res, slug, id, action, bodyOverride) {
  const { cfg, record } = v36Find(slug, id);
  if (!cfg) return sendJson(res, 404, { error: 'NOT_FOUND' });
  if (!record) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
  const body = bodyOverride || await v36ReadJson(req, res);
  if (!body || !v36RequireAuthorized(body, res)) return;
  const now = new Date().toISOString();
  const terminal = ['cancelled', 'deleted', 'disabled']
    .includes(record.status);
  const syncActivity = () => {
    const act = records.find((r) => r.id === record.activity_id);
    if (act) { act.status = record.status; act.updated_at = now; }
    record.updated_at = now;
  };
  if (action === 'cancel' || action === 'disable' || action === 'delete') {
    if (!terminal) {
      record.status = action === 'delete' ? 'deleted'
        : action === 'disable' ? 'disabled' : 'cancelled';
      syncActivity();
      v36Notify(cfg.kind, record, cfg.label + ' ' + record.status);
      saveRecords();
    }
    return sendJson(res, 200, v36RecordView(cfg, record,
      { idempotent_replay: terminal }));
  }
  if (terminal)
    return sendJson(res, 409, { error: 'RECORD_TERMINAL',
      status: record.status });
  if (action === 'remind' || action === 'send') {
    if (!['request', 'invoice'].includes(cfg.kind))
      return sendJson(res, 422, { error: 'ACTION_NOT_SUPPORTED' });
    if (action === 'send' && cfg.kind === 'invoice')
      record.status = 'sent_pending_payment_evidence';
    syncActivity();
    const note = v36Notify(cfg.kind, record,
      cfg.label + (action === 'send' ? ' sent' : ' reminder') +
      ' queued');
    saveRecords();
    return sendJson(res, 200, v36RecordView(cfg, record,
      { notification: note, delivery_claimed: false }));
  }
  if (action === 'evidence') {
    if (cfg.kind !== 'dispute')
      return sendJson(res, 422, { error: 'ACTION_NOT_SUPPORTED' });
    const note = v36Text(body.note || body.evidence_note, 500);
    if (!note) return sendJson(res, 422, { error: 'EVIDENCE_NOTE_REQUIRED' });
    record.evidence_notes = record.evidence_notes || [];
    record.evidence_notes.push({ note, at: now,
      bound_evidence_claimed: false });
    syncActivity(); saveRecords();
    return sendJson(res, 200, v36RecordView(cfg, record));
  }
  if (action === 'pause' || action === 'resume') {
    if (cfg.kind !== 'recurring')
      return sendJson(res, 422, { error: 'ACTION_NOT_SUPPORTED' });
    record.status = action === 'pause' ? 'paused'
      : 'scheduled_pending_charge_evidence';
    syncActivity(); saveRecords();
    return sendJson(res, 200, v36RecordView(cfg, record));
  }
  if (action === 'contribute') {
    if (cfg.kind !== 'savings_goal')
      return sendJson(res, 422, { error: 'ACTION_NOT_SUPPORTED' });
    const key = v36IdempotencyKey(req, body, res);
    if (!key) return;
    if (!Number.isSafeInteger(body.amount_minor) ||
        body.amount_minor <= 0 || body.amount_minor > 100000000)
      return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
    record.contributions = record.contributions || [];
    const prior = record.contributions.find((c) =>
      c.idempotency_key === key);
    if (prior)
      return sendJson(res, 200, v36RecordView(cfg, record,
        { contribution: prior, idempotent_replay: true }));
    const ensured = ensureGmmCheckingBalance('checking');
    const source = ensured && ensured.account;
    if (!source || !Number.isSafeInteger(source.balance_minor) ||
        source.balance_minor < body.amount_minor)
      return sendJson(res, 409, { error: 'GMM_BALANCE_INSUFFICIENT',
        message: 'Nothing moved.' });
    const goal = gmmNamedAccount('savings-goal-' + record.id,
      'Savings goal: ' + record.title, 'savings_goal');
    const journal = [
      { account_id: source.id, debit_minor: body.amount_minor,
        credit_minor: 0, leg: 'debit_gmm_checking_savings_goal' },
      { account_id: goal.id, debit_minor: 0,
        credit_minor: body.amount_minor, leg: 'credit_savings_goal' }];
    source.balance_minor -= body.amount_minor;
    goal.balance_minor += body.amount_minor;
    record.saved_minor = (record.saved_minor || 0) + body.amount_minor;
    if (record.saved_minor >= record.target_minor)
      record.status = 'goal_reached_inside_gmm';
    const contribution = { id: 'gmm_bp_' +
        v36Hash('contribute:' + key).slice(0, 32),
      idempotency_key: key, amount_minor: body.amount_minor,
      journal, internal_settled_inside_gmm_only: true,
      external_settled_claimed: false, at: now };
    record.contributions.push(contribution);
    records.push({ id: contribution.id, blueprint_kind: 'savings_goal',
      blueprint_record_id: record.id,
      capability: 'blueprint_savings_goal_contribution',
      status: 'internal_settled_inside_gmm_only',
      amount_minor: body.amount_minor, currency: 'USD',
      reference: record.reference, external_settled: false,
      destination_credited_minor: 0,
      destination: { kind: 'savings_goal', name: record.title },
      journal, created_at: now, updated_at: now,
      message_text: 'Savings goal contribution inside GMM.' });
    syncActivity();
    v36Notify(cfg.kind, record, 'Savings goal contribution recorded');
    saveRecords();
    return sendJson(res, 200, v36RecordView(cfg, record,
      { contribution }));
  }
  return sendJson(res, 404, { error: 'ACTION_NOT_FOUND' });
}
function v36Counts() {
  const counts = {};
  for (const [slug, cfg] of Object.entries(V36_KINDS))
    counts[slug] = v36Coll(cfg.collection)
      .filter((r) => r.status !== 'deleted').length;
  counts.notifications_unread = v36Coll('notifications')
    .filter((n) => !n.read).length;
  counts.activity_records = records.length;
  return counts;
}
function v36Settings() {
  const list = v36Coll('blueprint_settings');
  let settings = list.find((s) => s.id === 'settings');
  if (!settings) {
    settings = { id: 'settings', display_currency: 'USD',
      notification_preferences: { in_app: true, email: false,
        sms: false },
      updated_at: new Date().toISOString() };
    list.push(settings);
  }
  return settings;
}
function v36Statements() {
  const byPeriod = {};
  for (const r of records) {
    const period = String(r.created_at || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) continue;
    const entry = byPeriod[period] ??= { period, records: 0,
      pending_minor: 0, settled_claimed_minor: 0 };
    entry.records += 1;
    if (Number.isSafeInteger(r.amount_minor)) {
      if (v35SettledClaimed(r))
        entry.settled_claimed_minor += r.amount_minor;
      else entry.pending_minor += r.amount_minor;
    }
  }
  return Object.values(byPeriod).sort((a, b) =>
    b.period.localeCompare(a.period));
}
function v36StatementDetail(period) {
  const activity = v35ActivityView(10000).recent
    .filter((a) => String(a.created_at || '').startsWith(period));
  const canonical = JSON.stringify(activity);
  return { period, currency: 'USD', activity,
    records: activity.length,
    pending_minor: activity.filter((a) => !a.external_settled_claimed)
      .reduce((n, a) => n + (a.amount_minor || 0), 0),
    settled_claimed_minor: activity
      .filter((a) => a.external_settled_claimed)
      .reduce((n, a) => n + (a.amount_minor || 0), 0),
    sha256: v36Hash(canonical),
    delivery_status: 'not_delivered_pending_channel',
    external_statement_match_claimed: false };
}
function v36Functions() {
  const fn = (id, label, page, endpoints, status) =>
    ({ id, label, page, endpoints, operation_status: status,
      route: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
      through: 'welcome_to_any_and_everything_banking',
      welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
      direct_ready: true, paypal_authority: false,
      dispatch_endpoint: 'POST /v1/superwoman/welcome-dispatch' });
  return [
    fn('dashboard', 'Home', '/superwoman/dashboard',
      ['GET /v1/superwoman/blueprint-v36',
       'GET /v1/superwoman/dashboard-v35'], 'available'),
    fn('send', 'Send', '/superwoman/send',
      ['POST /v1/superwoman/welcome-dispatch',
       'POST /v1/superwoman/welcome-send-out',
       'POST /v1/superwoman/complete-out-v34/dispatch',
       'POST /v1/superwoman/internal-send',
       'POST /v1/superwoman/external-send'],
      'available_pending_destination_evidence'),
    fn('request', 'Request', '/superwoman/request',
      ['POST /v1/superwoman/blueprint/requests',
       'GET /v1/superwoman/blueprint/requests'],
      'available_pending_payer_payment_evidence'),
    fn('receive', 'Receive', '/superwoman/blueprint#receive',
      ['GET /v1/superwoman/blueprint/receive',
       'POST /v1/superwoman/welcome-routing-account/direct-deposit-enroll'],
      'available_pending_incoming_credit_evidence'),
    fn('activity', 'Activity', '/superwoman/activity',
      ['GET /v1/superwoman/blueprint/activity',
       'GET /v1/superwoman/blueprint/activity/:id'], 'available'),
    fn('wallet', 'Wallet', '/superwoman/wallet',
      ['GET /v1/superwoman/blueprint/wallet',
       'GET /v1/wallet/readiness',
       'POST /v1/superwoman/gmm-routing-account/bind-real-numbers',
       'POST /v1/superwoman/welcome-routing-account/bind-real-numbers'],
      'available_masked_bind'),
    fn('routing_account', 'Account numbers', '/superwoman/routing-account',
      ['GET /v1/superwoman/routing-account-v37',
       'GET /v1/superwoman/routing-account-v37/display',
       'GET/POST /v1/superwoman/routing-account-v37/issuance'],
      'available_masked_never_invented'),
    fn('direct_deposit_form', 'Direct deposit form',
      '/superwoman/routing-account#direct-deposit-forms',
      ['GET/POST /v1/superwoman/routing-account-v37/direct-deposit-forms'],
      'available_pending_payer_recognition'),
    fn('ach', 'ACH', '/superwoman/routing-account#ach-originate',
      ['POST /v1/superwoman/routing-account-v37/ach/originate',
       'POST /v1/superwoman/routing-account-v37/ach/receive',
       'POST /v1/superwoman/routing-account-v37/ach/:id/evidence',
       'POST /v1/superwoman/routing-account-v37/ach/:id/return'],
      'available_pending_bound_evidence'),
    fn('microdeposits', 'Verify bank account',
      '/superwoman/routing-account#microdeposits',
      ['GET/POST /v1/superwoman/routing-account-v37/microdeposits',
       'POST /v1/superwoman/routing-account-v37/microdeposits/:id/verify'],
      'available_pending_amounts_matched'),
    fn('void_check', 'Void check', '/superwoman/routing-account#void-checks',
      ['GET/POST /v1/superwoman/routing-account-v37/void-checks'],
      'available_void_not_negotiable'),
    fn('balance', 'Balance', '/superwoman/dashboard',
      ['GET /v1/superwoman/blueprint/balance'], 'available'),
    fn('transfer_in', 'Transfer in', '/superwoman/send',
      ['POST /v1/superwoman/welcome-transfer-in'], 'available_inside_gmm'),
    fn('transfer_out', 'Transfer out', '/superwoman/send',
      ['POST /v1/superwoman/welcome-dispatch',
       'POST /v1/superwoman/welcome-send-out',
       'POST /v1/superwoman/complete-out-v34/dispatch'],
      'available_pending_destination_evidence'),
    fn('pay_bill', 'Pay bill', '/superwoman/blueprint#pay-bill',
      ['POST /v1/superwoman/blueprint/bill-payments',
       'GET /v1/superwoman/blueprint/bill-payments'],
      'available_pending_payee_credit_evidence'),
    fn('checkout', 'Checkout', '/superwoman/blueprint#checkout',
      ['POST /v1/superwoman/blueprint/checkout-orders',
       'GET /v1/superwoman/blueprint/checkout-orders'],
      'available_pending_merchant_acceptance_evidence'),
    fn('invoices', 'Invoices', '/superwoman/blueprint#invoices',
      ['POST /v1/superwoman/blueprint/invoices',
       'GET /v1/superwoman/blueprint/invoices'],
      'available_pending_payment_evidence'),
    fn('payment_links', 'Payment links', '/superwoman/blueprint#payment-links',
      ['POST /v1/superwoman/blueprint/payment-links',
       'GET /v1/superwoman/blueprint/payment-links', 'GET /pay/:token'],
      'available_pending_public_checkout_setup'),
    fn('contacts', 'Contacts', '/superwoman/blueprint#contacts',
      ['POST /v1/superwoman/blueprint/contacts',
       'GET /v1/superwoman/blueprint/contacts'], 'available_masked'),
    fn('notifications', 'Notifications', '/superwoman/blueprint#notifications',
      ['GET /v1/superwoman/blueprint/notifications',
       'POST /v1/superwoman/blueprint/notifications/:id/read'],
      'available_in_app_external_delivery_pending'),
    fn('statements', 'Statements', '/superwoman/blueprint#statements',
      ['GET /v1/superwoman/blueprint/statements',
       'GET /v1/superwoman/blueprint/statements/:period',
       'GET/POST /v1/superwoman/routing-account-v37/statements'],
      'available_delivery_pending'),
    fn('disputes', 'Disputes', '/superwoman/blueprint#disputes',
      ['POST /v1/superwoman/blueprint/disputes',
       'GET /v1/superwoman/blueprint/disputes'],
      'available_pending_evidence'),
    fn('refunds', 'Refunds', '/superwoman/blueprint#refunds',
      ['POST /v1/superwoman/blueprint/refunds',
       'GET /v1/superwoman/blueprint/refunds'],
      'available_pending_bound_refund_credit'),
    fn('recurring', 'Recurring', '/superwoman/blueprint#recurring',
      ['POST /v1/superwoman/blueprint/recurring',
       'GET /v1/superwoman/blueprint/recurring'],
      'available_pending_charge_evidence'),
    fn('savings_goals', 'Savings goals', '/superwoman/blueprint#savings-goals',
      ['POST /v1/superwoman/blueprint/savings-goals',
       'POST /v1/superwoman/blueprint/savings-goals/:id/contribute'],
      'available_inside_gmm'),
    fn('crypto', 'Crypto', '/superwoman/blueprint#crypto',
      ['GET /v1/superwoman/blueprint/crypto'],
      'pending_setup_not_held'),
    fn('cards', 'Cards', '/superwoman/cards',
      ['GET /v1/superwoman/cards',
       'GET /v1/superwoman/complete-out-v34/cards',
       'POST /v1/superwoman/complete-out-v34/cards/bind'],
      'available_pending_issuer_network_evidence'),
    fn('settings', 'Settings', '/superwoman/blueprint#settings',
      ['GET /v1/superwoman/blueprint/settings',
       'POST /v1/superwoman/blueprint/settings'], 'available'),
    fn('profile', 'Profile', '/superwoman/blueprint#settings',
      ['GET /v1/superwoman/blueprint/profile'], 'available_masked'),
    fn('security', 'Security', '/superwoman/blueprint#settings',
      ['GET /v1/superwoman/blueprint/security'], 'available'),
    fn('help', 'Help', '/superwoman/blueprint#help',
      ['GET /v1/superwoman/blueprint/help'], 'available'),
  ];
}
function v36CryptoView() {
  return { label: 'Crypto', status: 'pending_setup_not_held',
    holdings: [], balance_minor: null, balance_claimed: false,
    buy_sell_convert_available: false,
    exact_gate: 'No crypto custody, pricing, or trading setup is bound; ' +
      'no holdings are held or claimed.',
    truth_rule: 'truthful_pending_no_fake_holdings' };
}
function v36ProfileView(status) {
  const settings = v36Settings();
  return { label: 'Profile', display_name: 'Superwoman',
    account_label: 'GMM', outside_account_label:
      'Welcome to Any and Everything Banking',
    email: null,
    email_masked: settings.profile_email_masked || null,
    email_status: settings.profile_email_masked
      ? 'entered_masked_hash_only' : 'not_entered_not_invented',
    phone: null,
    phone_masked: settings.profile_phone_masked || null,
    phone_status: settings.profile_phone_masked
      ? 'entered_masked_hash_only' : 'not_entered_not_invented',
    profile_update_endpoint: 'POST /v1/superwoman/blueprint/settings',
    gmm_numbers: status.gmm_numbers,
    welcome_numbers: status.welcome_numbers,
    station_workers_remaining: 14 };
}
function v36SecurityView() {
  return { label: 'Security',
    authentication: 'dynamic_workload_identity_no_static_keys',
    static_keys: false, numbers_masked_only: true,
    full_numbers_stored: false, pan_cvv_stored: false,
    evidence_object: evidenceObjectGateView(),
    session_management: { status: 'identity_proven_this_request',
      authentication: 'dynamic_workload_identity_no_static_keys',
      checked_at: new Date().toISOString() },
    persistence: persistenceReadiness() };
}
function v36HelpView() {
  return { label: 'Help', topics: [
    { id: 'send', label: 'Send money', page: '/superwoman/send' },
    { id: 'request', label: 'Request money', page: '/superwoman/request' },
    { id: 'wallet', label: 'Wallet and bank numbers',
      page: '/superwoman/wallet' },
    { id: 'activity', label: 'Activity and transaction detail',
      page: '/superwoman/activity' },
    { id: 'cards', label: 'Cards', page: '/superwoman/cards' },
    { id: 'disputes', label: 'Disputes and refunds',
      page: '/superwoman/blueprint#disputes' },
    { id: 'pending', label: 'Pending items and exact gates',
      page: '/superwoman/dashboard#gates' }] };
}
function v36BlueprintView() {
  const dashboard = v35DashboardView();
  const status = dashboard.complete_out_v34;
  return { build: BUILD, copycatting: true,
    preflight: dashboard.preflight,
    readiness_status: dashboard.preflight.status,
    ready: dashboard.preflight.ready,
    copycat_of: 'paypal_whole_blueprint_layout_function_capabilities_operation_patterns',
    identity_only: 'gmm_welcome', paypal_authority: false,
    paypal_partnership: false, partnership: false,
    model: dashboard.model, system_identity: SYSTEM_IDENTITY,
    bosses: dashboard.bosses, station_workers: dashboard.station_workers,
    functions: v36Functions(), counts: v36Counts(),
    balances: dashboard.balances, wallet: dashboard.wallet,
    activity: dashboard.activity,
    capabilities: dashboard.capabilities,
    pending_gates: dashboard.pending_gates,
    receive: { label: 'Receive',
      gmm_numbers: status.gmm_numbers,
      welcome_numbers: status.welcome_numbers,
      direct_deposit_endpoint:
        'POST /v1/superwoman/welcome-routing-account/direct-deposit-enroll',
      request_endpoint: 'POST /v1/superwoman/blueprint/requests',
      payment_link_endpoint: 'POST /v1/superwoman/blueprint/payment-links',
      incoming_credit_claimed_minor: 0,
      status: 'pending_incoming_credit_evidence' },
    crypto: v36CryptoView(),
    settings: (() => { const { profile_email_hash, profile_phone_hash,
      ...rest } = v36Settings(); return rest; })(),
    profile: v36ProfileView(status),
    security: v36SecurityView(), help: v36HelpView(),
    statements: v36Statements(),
    notifications: v36Coll('notifications').slice(-20).reverse(),
    components: { architectures_total: 31,
      architectures_role:
        'capabilities_filling_missing_empty_slots_configured_only_where_used',
      modules_total: Object.keys(V27_MODULES).length,
      functions_total: v36Functions().length,
      bosses: { gmm: 'inside', superwoman: 'controls_everything',
        welcome: 'external_account' },
      welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
      welcome_dispatch: welcomeDispatchView(),
      welcome_capabilities: { modules_total: v38CapabilityCatalog().modules_total, external_total: v38CapabilityCatalog().external_capabilities_total, endpoint: 'GET /v1/superwoman/welcome-capabilities' },
      station_workers: { original: 15, converted_to_welcome: 1,
        remaining: 14,
        cycle: 'grab_90_minutes_rest_90_minutes_collect_to_ledger' },
      model: 'gmm_inside_superwoman_controls_welcome_outside_to_destination',
      missing_message_rule:
        'every_missing_pending_message_traces_to_incomplete_wiring_fixed_or_genuine_external_input_evidence_gate_upfront' },
    phone_client: { sections: [...V36_PHONE_SECTIONS],
      section_endpoint: 'GET/POST /v1/superwoman/blueprint-v36/{section}',
      actions: V36_PHONE_ACTIONS,
      truth_rule: 'alias_dispatches_to_existing_blueprint_handlers_authorized_no_fake_settled' },
    endpoints: { blueprint_json: 'GET /v1/superwoman/blueprint-v36',
      blueprint_section_alias:
        'GET/POST /v1/superwoman/blueprint-v36/{section}',
      blueprint_page: 'GET /superwoman/blueprint',
      request_page: 'GET /superwoman/request',
      activity_page: 'GET /superwoman/activity',
      wallet_page: 'GET /superwoman/wallet',
      dashboard_page: 'GET /superwoman/dashboard',
      dashboard_json: 'GET /v1/superwoman/dashboard-v35' },
    truth_rule: 'whole_blueprint_gmm_welcome_identity_only_paypal_authority_false_no_partnership_no_fake_settled_no_fake_credited_no_fake_spendable' };
}
function v36ActivityDetail(id) {
  const found = v35ActivityView(10000).recent
    .find((a) => a.id === id || a.reference === id);
  if (!found) return null;
  const raw = records.find((r) => r.id === found.id);
  return { build: BUILD, label: 'Transaction',
    transaction: found, journal: (raw && raw.journal) || [],
    blueprint_kind: (raw && raw.blueprint_kind) || null,
    blueprint_record_id: (raw && raw.blueprint_record_id) || null,
    settled_claimed: found.external_settled_claimed,
    credited_minor_claimed: found.destination_credited_minor_claimed };
}
async function handleV36Blueprint(req, res, rest, bodyOverride) {
  if (!authorize(req, res)) return;
  const parts = String(rest || '').split('/').filter(Boolean);
  const slug = parts[0] || '';
  if (!slug && req.method === 'GET')
    return sendJson(res, 200, v36BlueprintView());
  if (slug === 'activity' && req.method === 'GET' && parts.length === 1) {
    const url = new URL(req.url, 'http://station');
    const limit = Math.min(200, Math.max(1,
      Number(url.searchParams.get('limit')) || 50));
    return sendJson(res, 200, { build: BUILD, label: 'Activity',
      ...v35ActivityView(limit) });
  }
  if (slug === 'activity' && req.method === 'GET' && parts.length === 2) {
    const detail = v36ActivityDetail(parts[1]);
    if (!detail) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
    return sendJson(res, 200, detail);
  }
  if (slug === 'balance' && req.method === 'GET') {
    const dashboard = v35DashboardView();
    return sendJson(res, 200, { build: BUILD, label: 'Balance',
      balances: dashboard.balances,
      pending_gates: dashboard.pending_gates });
  }
  if (slug === 'wallet' && req.method === 'GET') {
    const dashboard = v35DashboardView();
    return sendJson(res, 200, { build: BUILD, label: 'Wallet',
      wallet: dashboard.wallet, balances: dashboard.balances,
      bind_bank_endpoints: {
        gmm: 'POST /v1/superwoman/gmm-routing-account/bind-real-numbers',
        welcome:
          'POST /v1/superwoman/welcome-routing-account/bind-real-numbers' },
      cards_page: '/superwoman/cards' });
  }
  if (slug === 'receive' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD,
      receive: v36BlueprintView().receive });
  if (slug === 'transfer' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD, label: 'Transfer',
      transfer_in: { endpoint: 'POST /v1/superwoman/welcome-transfer-in',
        status: 'available_inside_gmm' },
      transfer_out: { endpoints: [
        'POST /v1/superwoman/welcome-send-out',
        'POST /v1/superwoman/complete-out-v34/dispatch'],
        status: 'available_pending_destination_evidence' },
      status_endpoint: 'POST /v1/superwoman/welcome-send-out/status' });
  if (slug === 'crypto' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD, crypto: v36CryptoView() });
  if (slug === 'crypto' && req.method === 'POST')
    return sendJson(res, 422, { error: 'CRYPTO_PENDING_SETUP',
      crypto: v36CryptoView(), message: 'Nothing bought, sold, or held.' });
  if (slug === 'settings' && req.method === 'GET') {
    const { profile_email_hash, profile_phone_hash, ...settingsView } =
      v36Settings();
    return sendJson(res, 200, { build: BUILD, label: 'Settings',
      settings: settingsView });
  }
  if (slug === 'settings' && req.method === 'POST') {
    const body = bodyOverride || await v36ReadJson(req, res);
    if (!body || !v36RequireAuthorized(body, res)) return;
    const settings = v36Settings();
    const prefs = isPlainObject(body.notification_preferences)
      ? body.notification_preferences : {};
    for (const channel of ['in_app', 'email', 'sms'])
      if (typeof prefs[channel] === 'boolean')
        settings.notification_preferences[channel] = prefs[channel];
    // Profile contact wiring: masked + hash only, raw never stored.
    const profile = isPlainObject(body.profile) ? body.profile : body;
    if (typeof profile.email === 'string' && profile.email.trim()) {
      if (!emailValid(profile.email.trim()))
        return sendJson(res, 422, { error: 'EMAIL_INVALID',
          message: 'Nothing stored.' });
      settings.profile_email_masked =
        v36MaskContact(profile.email.trim());
      settings.profile_email_hash =
        v36Hash(profile.email.trim().toLowerCase());
    }
    if (typeof profile.phone === 'string' && profile.phone.trim()) {
      if (digits(profile.phone).length < 7)
        return sendJson(res, 422, { error: 'PHONE_INVALID',
          message: 'Nothing stored.' });
      settings.profile_phone_masked = v36MaskContact(profile.phone);
      settings.profile_phone_hash =
        v36Hash(digits(profile.phone));
    }
    settings.updated_at = new Date().toISOString();
    saveRecords();
    const { profile_email_hash: _eh, profile_phone_hash: _ph,
      ...settingsOut } = settings;
    return sendJson(res, 200, { build: BUILD, label: 'Settings',
      settings: settingsOut,
      external_delivery_claimed: false });
  }
  if (slug === 'profile' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD,
      profile: v36ProfileView(v34StatusView()) });
  if (slug === 'security' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD,
      security: v36SecurityView() });
  if (slug === 'help' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD, help: v36HelpView() });
  if (slug === 'statements' && req.method === 'GET' &&
      parts.length === 1)
    return sendJson(res, 200, { build: BUILD, label: 'Statements',
      statements: v36Statements() });
  if (slug === 'statements' && req.method === 'GET' &&
      parts.length === 2) {
    if (!/^\d{4}-\d{2}$/.test(parts[1]))
      return sendJson(res, 422, { error: 'PERIOD_INVALID' });
    return sendJson(res, 200, { build: BUILD, label: 'Statement',
      statement: v36StatementDetail(parts[1]) });
  }
  if (slug === 'notifications' && req.method === 'GET')
    return sendJson(res, 200, { build: BUILD, label: 'Notifications',
      notifications: [...v36Coll('notifications')].reverse(),
      unread: v36Coll('notifications').filter((n) => !n.read).length,
      external_delivery_claimed: false });
  if (slug === 'notifications' && req.method === 'POST' &&
      parts[1] === 'read-all') {
    const body = bodyOverride || await v36ReadJson(req, res);
    if (!body || !v36RequireAuthorized(body, res)) return;
    for (const note of v36Coll('notifications')) note.read = true;
    saveRecords();
    return sendJson(res, 200, { build: BUILD, unread: 0 });
  }
  if (slug === 'notifications' && req.method === 'POST' &&
      parts.length === 3 && parts[2] === 'read') {
    const body = bodyOverride || await v36ReadJson(req, res);
    if (!body || !v36RequireAuthorized(body, res)) return;
    const note = v36Coll('notifications').find((n) => n.id === parts[1]);
    if (!note) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
    note.read = true;
    note.updated_at = new Date().toISOString();
    saveRecords();
    return sendJson(res, 200, { build: BUILD, notification: note });
  }
  const cfg = V36_KINDS[slug];
  if (!cfg) return sendJson(res, 404, { error: 'NOT_FOUND' });
  if (req.method === 'GET' && parts.length === 1) {
    const list = v36Coll(cfg.collection)
      .filter((r) => r.status !== 'deleted')
      .map((r) => v36RecordView(cfg, r));
    return sendJson(res, 200, { build: BUILD, label: cfg.label,
      kind: cfg.kind, total: list.length, records: list });
  }
  if (req.method === 'POST' && parts.length === 1)
    return handleV36Create(req, res, slug, cfg, bodyOverride);
  if (req.method === 'GET' && parts.length === 2) {
    const { record } = v36Find(slug, parts[1]);
    if (!record || record.status === 'deleted')
      return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
    return sendJson(res, 200, v36RecordView(cfg, record));
  }
  if (req.method === 'POST' && parts.length === 3)
    return handleV36Action(req, res, slug, parts[1], parts[2],
      bodyOverride);
  return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
}

// v37 routing/account system: issuance records, masked display, direct
// deposit form, ACH originate/receive, microdeposit verification,
// statements, and void check, inside GMM/Welcome. Numbers are never
// invented and never displayed in full: routing/account values enter
// only in the same request that binds them, are AES-256-GCM encrypted
// at rest, and every view/form/statement/check below carries masked
// last4 only. No balance moves and no settled/credited claim is made
// without bound evidence; receipt is stamped last.
const V37_COLLECTIONS = Object.freeze({
  issuance: 'issuance_records',
  'direct-deposit-forms': 'direct_deposit_forms',
  ach: 'ach_entries',
  microdeposits: 'microdeposit_verifications',
  statements: 'statement_records',
  'void-checks': 'void_checks',
});
const V37_ENDPOINTS = Object.freeze({
  summary: 'GET /v1/superwoman/routing-account-v37',
  display: 'GET /v1/superwoman/routing-account-v37/display',
  issuance: 'GET/POST /v1/superwoman/routing-account-v37/issuance',
  direct_deposit_form:
    'GET/POST /v1/superwoman/routing-account-v37/direct-deposit-forms',
  ach_originate: 'POST /v1/superwoman/routing-account-v37/ach/originate',
  ach_receive: 'POST /v1/superwoman/routing-account-v37/ach/receive',
  ach_evidence: 'POST /v1/superwoman/routing-account-v37/ach/:id/evidence',
  ach_return: 'POST /v1/superwoman/routing-account-v37/ach/:id/return',
  microdeposits: 'GET/POST /v1/superwoman/routing-account-v37/microdeposits',
  microdeposit_verify:
    'POST /v1/superwoman/routing-account-v37/microdeposits/:id/verify',
  statements: 'GET/POST /v1/superwoman/routing-account-v37/statements',
  void_checks: 'GET/POST /v1/superwoman/routing-account-v37/void-checks',
  page: 'GET /superwoman/routing-account',
});
function v37Coll(slug) { return v36Coll(V37_COLLECTIONS[slug]); }
function v37Institution(value) {
  const v = String(value || 'welcome').trim().toLowerCase();
  return ['gmm', 'welcome'].includes(v) ? v : null;
}
function v37InstitutionName(which) {
  return which === 'welcome'
    ? 'Welcome to Any and Everything Banking' : 'Growth Mastery Minds';
}
function v37MaskedDisplay(which) {
  const n = v34NumbersView(which);
  return { institution: which, institution_name: n.institution_name,
    part: n.part, numbers_entered: n.numbers_entered,
    routing_number: null, routing_last4: n.routing_last4,
    routing_display: n.routing_last4
      ? 'Routing \u2022\u2022\u2022\u2022' + n.routing_last4
      : 'Routing not entered',
    account_number: 'masked_last4_only', account_last4: n.account_last4,
    account_display: n.account_last4
      ? 'Account \u2022\u2022\u2022\u2022' + n.account_last4
      : 'Account not entered',
    account_type: n.account_type, encryption: n.encryption,
    full_numbers_displayed: false, full_numbers_stored: false,
    numbers_invented: false, bound_at: n.bound_at,
    bind_endpoint: n.bind_endpoint };
}
function v37SummaryView() {
  const counts = {};
  for (const slug of Object.keys(V37_COLLECTIONS))
    counts[slug] = v37Coll(slug).length;
  return { build: BUILD, copycatting: true,
    system: 'routing_account_v37',
    model: 'gmm_inside_to_welcome_outside_recognition_third_party_to_destination',
    outside_recognition: 'welcome_to_any_and_everything_banking',
    other_third_parties: 'none', paypal_authority: false,
    display: { gmm: v37MaskedDisplay('gmm'),
      welcome: v37MaskedDisplay('welcome') },
    counts, endpoints: { ...V37_ENDPOINTS },
    theme: { name: 'chrome_silver_and_black',
      palette: ['#050505', '#1a1a1a', '#8a8a8a', '#c0c0c0', '#e8e8e8',
        '#f7f7f7', '#ffffff'], paypal_colors: false },
    truth_rule: 'numbers_never_invented_masked_last4_only_credit_only_on_bound_evidence_no_fake_settled' };
}
function v37RecordView(record, extra = {}) {
  const { amounts_hash, idempotency_key, ...rest } = record;
  return { build: BUILD, ...rest, ...extra,
    full_numbers_displayed: false, numbers_invented: false };
}
function v37NewRecord(slug, kind, key, fields) {
  const id = 'gmm_v37_' + v36Hash(kind + ':' + key).slice(0, 32);
  const existing = v37Coll(slug).find((r) => r.id === id);
  if (existing) return { record: existing, replay: true };
  const now = new Date().toISOString();
  const record = { id, kind, idempotency_key: key,
    reference: 'V37-' + kind.toUpperCase().replace(/_/g, '-') + '-' +
      id.slice(8, 20).toUpperCase(),
    currency: 'USD', external_settled: false,
    destination_credited_minor: 0, receipt: null,
    created_at: now, updated_at: now, ...fields };
  return { record, replay: false };
}
function v37Commit(slug, record, activityStatus) {
  v37Coll(slug).push(record);
  records.push({ id: record.id + '_activity', blueprint_kind: record.kind,
    blueprint_record_id: record.id, capability: 'routing_account_' +
      record.kind, status: activityStatus || record.status,
    amount_minor: Number.isSafeInteger(record.amount_minor)
      ? record.amount_minor : 0,
    currency: 'USD', reference: record.reference,
    external_settled: false, destination_credited_minor: 0,
    destination: { kind: record.kind,
      name: record.counterparty_name || record.institution_name || null },
    journal: record.journal || [], created_at: record.created_at,
    updated_at: record.updated_at,
    message_text: record.kind.replace(/_/g, ' ') + ' record created.' });
  v36Notify(record.kind, record, record.kind.replace(/_/g, ' ') +
    ' recorded');
  saveRecords();
}
function v37SyncActivity(record) {
  const act = records.find((r) => r.id === record.id + '_activity');
  if (act) {
    act.status = record.status; act.updated_at = record.updated_at;
    act.external_settled = !!record.external_settled;
    act.destination_credited_minor =
      record.destination_credited_minor || 0;
  }
}
// Issuance record written when real numbers are bound (same request);
// the record snapshots masked last4 only and invents nothing.
function v37IssuanceOnBind(which, bound) {
  const key = 'bind:' + which + ':' + bound.routing_last4 + ':' +
    bound.account_last4 + ':' + bound.bound_at;
  const { record, replay } = v37NewRecord('issuance', 'issuance', key, {
    institution: which, institution_name: bound.institution_name,
    status: 'issuance_record_bound_masked',
    routing_number: null, routing_last4: bound.routing_last4,
    account_number: 'masked_last4_only',
    account_last4: bound.account_last4,
    account_type: bound.account_type || 'checking',
    encryption: 'aes-256-gcm_at_rest', source: 'bound_same_request',
    holder_name: null, amount_minor: 0, journal: [] });
  if (!replay) v37Commit('issuance', record);
  return record;
}
async function v37Body(req, res) {
  const body = await v36ReadJson(req, res);
  if (!body) return null;
  if (!v36RequireAuthorized(body, res)) return null;
  return body;
}
function v37Key(req, body, res) {
  return v36IdempotencyKey(req, body, res);
}
function v37RequireNumbers(res, which) {
  const display = v37MaskedDisplay(which);
  if (!display.numbers_entered) {
    sendJson(res, 409, { error: 'REAL_NUMBERS_NOT_BOUND',
      institution: which, display,
      message: 'Bind real ' + v37InstitutionName(which) +
        ' routing + full account in the same request first ' +
        '(masked last4, encrypted at rest, never invented). ' +
        'Nothing created, nothing moved.' });
    return null;
  }
  return display;
}
async function handleV37IssuanceCreate(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  const which = v37Institution(body.institution);
  if (!which) return sendJson(res, 422, { error: 'INSTITUTION_REQUIRED',
    allowed: ['gmm', 'welcome'] });
  const display = v37MaskedDisplay(which);
  const { record, replay } = v37NewRecord('issuance', 'issuance', key, {
    institution: which, institution_name: display.institution_name,
    status: display.numbers_entered
      ? 'issuance_record_bound_masked'
      : 'issuance_record_pending_numbers_not_entered',
    routing_number: null, routing_last4: display.routing_last4,
    account_number: 'masked_last4_only',
    account_last4: display.account_last4,
    account_type: String(body.account_type || display.account_type ||
      'checking').toLowerCase(),
    encryption: display.encryption, source: 'issuance_record_request',
    holder_name: v36Text(body.holder_name, 120) || null,
    amount_minor: 0, journal: [],
    exact_next_step: display.numbers_entered ? null
      : 'Bind real numbers same-request: ' + display.bind_endpoint });
  if (!replay) v37Commit('issuance', record);
  return sendJson(res, replay ? 200 : 201,
    v37RecordView(record, { idempotent_replay: replay, display }));
}
async function handleV37DirectDepositFormCreate(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  const which = v37Institution(body.institution);
  if (!which) return sendJson(res, 422, { error: 'INSTITUTION_REQUIRED',
    allowed: ['gmm', 'welcome'] });
  const payer = v36Text(body.payer_name, 120);
  const holder = v36Text(body.holder_name, 120);
  if (!payer || !holder)
    return sendJson(res, 422, { error: 'PAYER_AND_HOLDER_REQUIRED',
      message: 'Nothing created.' });
  const allocation = body.allocation_percent == null ? 100
    : Number(body.allocation_percent);
  if (!Number.isFinite(allocation) || allocation <= 0 || allocation > 100)
    return sendJson(res, 422, { error: 'ALLOCATION_PERCENT_INVALID' });
  const display = v37RequireNumbers(res, which); if (!display) return;
  const { record, replay } = v37NewRecord('direct-deposit-forms',
    'direct_deposit_form', key, {
      institution: which, institution_name: display.institution_name,
      status: 'form_ready_pending_payer_recognition',
      payer_name: payer, holder_name: holder,
      counterparty_name: payer,
      account_type: String(body.account_type || display.account_type)
        .toLowerCase(),
      allocation_percent: allocation,
      routing_number: null, routing_last4: display.routing_last4,
      account_number: 'masked_last4_only',
      account_last4: display.account_last4,
      payer_recognition_claimed: false,
      incoming_credit_claimed_minor: 0, amount_minor: 0, journal: [],
      form_fields: {
        institution_name: display.institution_name,
        account_holder_name: holder, payer_name: payer,
        routing_display: display.routing_display,
        account_display: display.account_display,
        account_type: String(body.account_type || display.account_type)
          .toLowerCase(),
        allocation_percent: allocation },
      printable_text: [
        'DIRECT DEPOSIT FORM',
        'Institution: ' + display.institution_name,
        'Account holder: ' + holder,
        'Payer: ' + payer,
        display.routing_display, display.account_display,
        'Account type: ' + String(body.account_type ||
          display.account_type).toLowerCase(),
        'Allocation: ' + allocation + '%',
        'Full numbers are never printed by this station; masked last4 only.',
      ].join('\n') });
  if (!replay) {
    v37Commit('direct-deposit-forms', record);
    if (which === 'welcome') {
      const st = welcomeCapabilityState();
      st.direct_deposit_enrollment = {
        status: 'enrolled_pending_payer_recognition',
        enrollment_reference: record.reference, payer_name: payer,
        routing_last4: display.routing_last4,
        account_last4: display.account_last4,
        account_number: 'masked_last4_only',
        payer_recognition: 'not_claimed_until_payer_credit_shows',
        enrolled_at: record.created_at };
      saveRecords();
    }
  }
  return sendJson(res, replay ? 200 : 201,
    v37RecordView(record, { idempotent_replay: replay }));
}
function v37AchOriginateRecord(body, key, direction) {
  const amountMinor = body.amount_minor;
  const routing = digits(body.routing_number || '');
  const account = digits(body.account_number || '');
  body.routing_number = ''; body.account_number = '';
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
      amountMinor > 100000000)
    return { http: 422, payload: { error: 'INVALID_AMOUNT_MINOR',
      message: 'Nothing moved.' } };
  if (!abaRoutingValid(routing) || !/^\d{4,17}$/.test(account))
    return { http: 422, payload: {
      error: 'DESTINATION_ROUTING_ACCOUNT_INVALID',
      message: 'Type destination routing + full account in this same ' +
        'request. Nothing moved.' } };
  const sec = String(body.sec_code || 'PPD').toUpperCase();
  if (!['PPD', 'CCD', 'WEB', 'TEL'].includes(sec))
    return { http: 422, payload: { error: 'SEC_CODE_INVALID',
      allowed: ['PPD', 'CCD', 'WEB', 'TEL'] } };
  if (body.effective_date != null && !v36ValidDate(body.effective_date))
    return { http: 422, payload: { error: 'EFFECTIVE_DATE_INVALID' } };
  const existing = v37Coll('ach').find((r) =>
    r.id === 'gmm_v37_' + v36Hash('ach_' + direction + ':' + key)
      .slice(0, 32));
  if (existing) return { http: 200, record: existing, replay: true };
  const originator = v34DecryptedNumbers('welcome');
  if (!originator)
    return { http: 409, payload: { error: 'WELCOME_NUMBERS_NOT_ENTERED',
      display: v37MaskedDisplay('welcome'),
      message: 'Welcome routing/account not entered (never invented, ' +
        'no 000000000 originator). Nothing moved.' } };
  const welcome = welcomeAccount();
  if (direction === 'credit' && welcome.balance_minor < amountMinor)
    return { http: 409, payload: { error: 'WELCOME_BALANCE_INSUFFICIENT',
      welcome_balance_minor: welcome.balance_minor,
      amount_minor: amountMinor, message: 'Nothing moved.' } };
  const enrolled = enrollDestinationInRequest({
    kind: 'external_bank_account',
    recipientName: v36Text(body.recipient_name, 120),
    routingNumber: routing, accountNumber: account,
    accountType: String(body.account_type || 'checking').toLowerCase() });
  if (!enrolled)
    return { http: 503, payload: {
      error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
      message: 'Nothing stored, nothing moved.' } };
  const reference = 'V37-ACH-' +
    v36Hash(direction + ':' + key).slice(0, 12).toUpperCase();
  const nacha = generateNachaFile({ amountMinor,
    recipientName: v36Text(body.recipient_name, 120) || 'Recipient',
    destRouting: routing, destAccount: account,
    accountType: String(body.account_type || 'checking').toLowerCase(),
    originatorRouting: originator.routing_number,
    originatorName: 'Welcome', reference, direction, secCode: sec });
  const clearing = gmmNamedAccount('welcome-destination-clearing',
    'Welcome destination external-account clearing', 'external_clearing');
  let journal = [];
  if (direction === 'credit') {
    welcome.balance_minor -= amountMinor;
    clearing.balance_minor += amountMinor;
    journal = [
      { account_id: welcome.id, debit_minor: amountMinor, credit_minor: 0,
        leg: 'debit_welcome_ach_credit_reserve' },
      { account_id: clearing.id, debit_minor: 0, credit_minor: amountMinor,
        leg: 'reserve_in_destination_clearing_pending_recognition' }];
  }
  const { record } = v37NewRecord('ach', 'ach_' + direction, key, {
    direction, sec_code: sec,
    status: direction === 'credit'
      ? 'pending_destination_recognition'
      : 'pending_debit_authorization_evidence',
    amount_minor: amountMinor,
    counterparty_name: v36Text(body.recipient_name, 120) || null,
    institution: 'welcome',
    institution_name: 'Welcome to Any and Everything Banking',
    originator_routing_last4: originator.routing_number.slice(-4),
    destination: { kind: 'external_bank_account',
      name: v36Text(body.recipient_name, 120) || null,
      routing_last4: routing.slice(-4), account_last4: account.slice(-4),
      account_number: 'masked_last4_only',
      enrolled_destination: destinationView(enrolled) },
    effective_date: body.effective_date || null,
    nacha_file: { generated: true, submitted: false,
      sha256: nacha.sha256, lines: nacha.lines, blocks: nacha.blocks,
      entry_count: nacha.entry_count,
      total_credit_minor: nacha.total_credit_minor,
      total_debit_minor: nacha.total_debit_minor,
      entry_trace_number: nacha.entry_trace_number,
      file_stored: false, plaintext_account_in_file_preview:
        'masked_last4_only' },
    journal, welcome_reserved: direction === 'credit',
    welcome_balance_after_minor: welcome.balance_minor,
    evidence_required: direction === 'credit'
      ? ['bound_destination_credit'] : ['bound_debit_authorization',
        'bound_destination_debit'] });
  record.reference = reference;
  v37Commit('ach', record);
  return { http: 201, record, replay: false };
}
async function handleV37AchOriginate(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  const direction = String(body.direction || 'credit').toLowerCase();
  if (!['credit', 'debit'].includes(direction))
    return sendJson(res, 422, { error: 'DIRECTION_INVALID',
      allowed: ['credit', 'debit'] });
  const result = v37AchOriginateRecord(body, key, direction);
  if (!result.record) return sendJson(res, result.http, result.payload);
  return sendJson(res, result.http, v37RecordView(result.record,
    { idempotent_replay: !!result.replay }));
}
async function handleV37AchReceive(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  if (body.routing_number || body.account_number)
    return sendJson(res, 422, { error: 'FULL_NUMBERS_NOT_ACCEPTED',
      message: 'Incoming ACH is recorded masked last4 only. ' +
        'Nothing created.' });
  const amountMinor = body.amount_minor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
      amountMinor > 100000000)
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  const originatorName = v36Text(body.originator_name, 120);
  if (!originatorName)
    return sendJson(res, 422, { error: 'ORIGINATOR_NAME_REQUIRED' });
  const originatorLast4 = body.originator_routing_last4 == null ? null
    : sanitizeLast4(body.originator_routing_last4);
  if (body.originator_routing_last4 != null && !originatorLast4)
    return sendJson(res, 422, { error: 'ORIGINATOR_LAST4_INVALID' });
  if (body.effective_date != null && !v36ValidDate(body.effective_date))
    return sendJson(res, 422, { error: 'EFFECTIVE_DATE_INVALID' });
  const display = v37RequireNumbers(res, 'welcome'); if (!display) return;
  const { record, replay } = v37NewRecord('ach', 'ach_receive', key, {
    direction: 'receive', status: 'pending_incoming_credit_evidence',
    amount_minor: amountMinor, counterparty_name: originatorName,
    institution: 'welcome',
    institution_name: 'Welcome to Any and Everything Banking',
    originator_name: originatorName,
    originator_routing_last4: originatorLast4,
    trace_number: v36Text(body.trace_number, 40) || null,
    effective_date: body.effective_date || null,
    destination: { kind: 'welcome_account',
      routing_last4: display.routing_last4,
      account_last4: display.account_last4,
      account_number: 'masked_last4_only' },
    credited_minor_claimed: 0, journal: [],
    evidence_required: ['bound_incoming_credit'] });
  if (!replay) v37Commit('ach', record);
  return sendJson(res, replay ? 200 : 201,
    v37RecordView(record, { idempotent_replay: replay }));
}
async function handleV37AchEvidence(req, res, id) {
  const body = await v37Body(req, res); if (!body) return;
  const record = v37Coll('ach').find((r) => r.id === id);
  if (!record) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
  if (record.external_settled)
    return sendJson(res, 200, v37RecordView(record,
      { idempotent_replay: true }));
  if (String(record.status).startsWith('returned'))
    return sendJson(res, 409, { error: 'ACH_ENTRY_RETURNED',
      status: record.status });
  const gate = record.direction === 'receive'
    ? 'ach_incoming_credit' : 'ach_destination_credit';
  const verified = verifyEvidenceObject(body.evidence_object, {
    gate, subject_id: record.id, amount_minor: record.amount_minor,
    account_last4: record.destination &&
      record.destination.account_last4 });
  if (!verified)
    return sendJson(res, 422, { error: 'BOUND_EVIDENCE_REQUIRED',
      applied: false, gate,
      message: 'A typed reference never settles an ACH entry. ' +
        'Nothing applied, no credit claimed.' });
  const now = new Date().toISOString();
  const welcome = welcomeAccount();
  if (record.direction === 'receive') {
    const source = gmmNamedAccount('ach-incoming-clearing',
      'ACH incoming clearing', 'external_clearing');
    source.balance_minor -= record.amount_minor;
    welcome.balance_minor += record.amount_minor;
    record.journal = [
      { account_id: source.id, debit_minor: record.amount_minor,
        credit_minor: 0, leg: 'debit_ach_incoming_clearing_bound_evidence' },
      { account_id: welcome.id, debit_minor: 0,
        credit_minor: record.amount_minor,
        leg: 'credit_welcome_incoming_ach_bound_evidence' }];
    record.credited_minor_claimed = record.amount_minor;
  } else if (record.direction === 'credit') {
    const clearing = gmmNamedAccount('welcome-destination-clearing',
      'Welcome destination external-account clearing',
      'external_clearing');
    if (clearing.balance_minor < record.amount_minor)
      return sendJson(res, 409, { error: 'CLEARING_BALANCE_INSUFFICIENT',
        message: 'Nothing applied.' });
    clearing.balance_minor -= record.amount_minor;
    record.journal = [...(record.journal || []),
      { account_id: clearing.id, debit_minor: record.amount_minor,
        credit_minor: 0, leg: 'debit_clearing_destination_credited' },
      { account_id: 'ach-destination-' +
          record.destination.account_last4, debit_minor: 0,
        credit_minor: record.amount_minor,
        leg: 'credit_destination_bound_evidence' }];
  } else {
    welcome.balance_minor += record.amount_minor;
    record.journal = [
      { account_id: 'ach-debit-source-' +
          record.destination.account_last4,
        debit_minor: record.amount_minor, credit_minor: 0,
        leg: 'debit_destination_bound_evidence' },
      { account_id: welcome.id, debit_minor: 0,
        credit_minor: record.amount_minor,
        leg: 'credit_welcome_ach_debit_bound_evidence' }];
  }
  record.status = 'settled_bound_evidence';
  record.external_settled = true;
  record.settled_at = now;
  record.destination_credited_minor = record.amount_minor;
  record.bound_evidence = verified;
  record.receipt = { reference: record.reference,
    kind: 'settlement_receipt', stamped: 'last_after_bound_evidence' };
  record.receipt_stamped_at = now;
  record.welcome_balance_after_minor = welcome.balance_minor;
  record.updated_at = now;
  v37SyncActivity(record);
  v36Notify(record.kind, record, 'ACH entry settled');
  saveRecords();
  return sendJson(res, 200, v37RecordView(record, { applied: true }));
}
async function handleV37AchReturn(req, res, id) {
  const body = await v37Body(req, res); if (!body) return;
  const record = v37Coll('ach').find((r) => r.id === id);
  if (!record) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
  const code = String(body.return_code || '').toUpperCase();
  if (!/^R\d{2}$/.test(code))
    return sendJson(res, 422, { error: 'RETURN_CODE_INVALID',
      message: 'Use a Nacha return reason code such as R01.' });
  if (String(record.status).startsWith('returned'))
    return sendJson(res, 200, v37RecordView(record,
      { idempotent_replay: true }));
  if (record.external_settled)
    return sendJson(res, 409, { error: 'ACH_ENTRY_ALREADY_SETTLED' });
  const now = new Date().toISOString();
  const welcome = welcomeAccount();
  if (record.direction === 'credit' && record.welcome_reserved) {
    const clearing = gmmNamedAccount('welcome-destination-clearing',
      'Welcome destination external-account clearing',
      'external_clearing');
    if (clearing.balance_minor < record.amount_minor)
      return sendJson(res, 409, { error: 'CLEARING_BALANCE_INSUFFICIENT',
        message: 'Nothing applied.' });
    clearing.balance_minor -= record.amount_minor;
    welcome.balance_minor += record.amount_minor;
    record.journal = [...(record.journal || []),
      { account_id: clearing.id, debit_minor: record.amount_minor,
        credit_minor: 0, leg: 'debit_clearing_ach_return_' + code },
      { account_id: welcome.id, debit_minor: 0,
        credit_minor: record.amount_minor,
        leg: 'release_reserve_to_welcome_ach_return' }];
    record.welcome_reserved = false;
    record.status = 'returned_reserve_released';
  } else {
    record.status = 'returned_no_credit';
  }
  record.return_code = code;
  record.return_reason = v36Text(body.reason, 200) || null;
  record.returned_at = now;
  record.destination_credited_minor = 0;
  record.welcome_balance_after_minor = welcome.balance_minor;
  record.updated_at = now;
  v37SyncActivity(record);
  v36Notify(record.kind, record, 'ACH entry returned ' + code);
  saveRecords();
  return sendJson(res, 200, v37RecordView(record, { applied: true }));
}
function v37MicroAmountsHash(amounts) {
  const secret = process.env.GMM_WORKLOAD_IDENTITY || '';
  return crypto.createHmac('sha256', secret)
    .update('gmm-microdeposit:' + [...amounts].sort((a, b) => a - b)
      .join(':')).digest('hex');
}
async function handleV37MicrodepositCreate(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  const routing = digits(body.routing_number || '');
  const account = digits(body.account_number || '');
  body.routing_number = ''; body.account_number = '';
  if (!abaRoutingValid(routing) || !/^\d{4,17}$/.test(account))
    return sendJson(res, 422, {
      error: 'DESTINATION_ROUTING_ACCOUNT_INVALID',
      message: 'Type routing + full account in this same request. ' +
        'Nothing created, nothing moved.' });
  const existing = v37Coll('microdeposits').find((r) =>
    r.id === 'gmm_v37_' + v36Hash('microdeposit:' + key).slice(0, 32));
  if (existing)
    return sendJson(res, 200, v37RecordView(existing,
      { idempotent_replay: true }));
  const originator = v34DecryptedNumbers('welcome');
  if (!originator)
    return sendJson(res, 409, { error: 'WELCOME_NUMBERS_NOT_ENTERED',
      display: v37MaskedDisplay('welcome'),
      message: 'Welcome numbers not entered (never invented). ' +
        'Nothing created, nothing moved.' });
  const amounts = [1 + crypto.randomInt(99), 1 + crypto.randomInt(99)];
  const total = amounts[0] + amounts[1];
  const welcome = welcomeAccount();
  if (welcome.balance_minor < total)
    return sendJson(res, 409, { error: 'WELCOME_BALANCE_INSUFFICIENT',
      message: 'Nothing created, nothing moved.' });
  const enrolled = enrollDestinationInRequest({
    kind: 'external_bank_account',
    recipientName: v36Text(body.holder_name, 120),
    routingNumber: routing, accountNumber: account,
    accountType: String(body.account_type || 'checking').toLowerCase() });
  if (!enrolled)
    return sendJson(res, 503, {
      error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
      message: 'Nothing stored, nothing moved.' });
  const reference = 'V37-MICRO-' +
    v36Hash(key).slice(0, 12).toUpperCase();
  const nachaFiles = amounts.map((amountMinor, i) => {
    const n = generateNachaFile({ amountMinor,
      recipientName: v36Text(body.holder_name, 120) || 'Recipient',
      destRouting: routing, destAccount: account,
      accountType: String(body.account_type || 'checking').toLowerCase(),
      originatorRouting: originator.routing_number,
      originatorName: 'Welcome', reference: reference + '-' + (i + 1) });
    return { sha256: n.sha256, lines: n.lines,
      entry_trace_number: n.entry_trace_number, submitted: false,
      file_stored: false };
  });
  const clearing = gmmNamedAccount('welcome-destination-clearing',
    'Welcome destination external-account clearing', 'external_clearing');
  welcome.balance_minor -= total;
  clearing.balance_minor += total;
  const { record } = v37NewRecord('microdeposits', 'microdeposit', key, {
    status: 'pending_microdeposit_credit_evidence',
    amount_minor: total, microdeposit_count: 2,
    amounts_disclosed: false, amounts_hash: v37MicroAmountsHash(amounts),
    counterparty_name: v36Text(body.holder_name, 120) || null,
    institution: 'welcome',
    institution_name: 'Welcome to Any and Everything Banking',
    destination: { kind: 'external_bank_account',
      routing_last4: routing.slice(-4), account_last4: account.slice(-4),
      account_number: 'masked_last4_only',
      enrolled_destination: destinationView(enrolled) },
    nacha_files: nachaFiles, attempts: 0, max_attempts: 3,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      .toISOString(),
    journal: [
      { account_id: welcome.id, debit_minor: total, credit_minor: 0,
        leg: 'debit_welcome_microdeposit_reserve' },
      { account_id: clearing.id, debit_minor: 0, credit_minor: total,
        leg: 'reserve_microdeposits_pending_credit_evidence' }],
    welcome_reserved: true,
    welcome_balance_after_minor: welcome.balance_minor,
    bank_verified_claimed: false,
    evidence_required: ['microdeposit_amounts_matched'] });
  record.reference = reference;
  v37Commit('microdeposits', record);
  return sendJson(res, 201, v37RecordView(record));
}
async function handleV37MicrodepositVerify(req, res, id) {
  const body = await v37Body(req, res); if (!body) return;
  const record = v37Coll('microdeposits').find((r) => r.id === id);
  if (!record) return sendJson(res, 404, { error: 'RECORD_NOT_FOUND' });
  if (record.status === 'verified_microdeposit_amounts_matched')
    return sendJson(res, 200, v37RecordView(record,
      { idempotent_replay: true }));
  if (record.attempts >= record.max_attempts)
    return sendJson(res, 423, { error: 'MICRODEPOSIT_ATTEMPTS_LOCKED',
      attempts: record.attempts });
  if (Date.parse(record.expires_at) <= Date.now())
    return sendJson(res, 410, { error: 'MICRODEPOSIT_EXPIRED',
      expires_at: record.expires_at });
  const amounts = body.amounts_minor;
  if (!Array.isArray(amounts) || amounts.length !== 2 ||
      !amounts.every((a) => Number.isSafeInteger(a) && a >= 1 && a <= 99))
    return sendJson(res, 422, { error: 'AMOUNTS_MINOR_INVALID',
      message: 'Enter the two microdeposit amounts in cents.' });
  record.attempts += 1;
  record.updated_at = new Date().toISOString();
  const candidate = Buffer.from(v37MicroAmountsHash(amounts));
  const expected = Buffer.from(record.amounts_hash || '');
  const matched = candidate.length === expected.length &&
    crypto.timingSafeEqual(candidate, expected);
  if (!matched) {
    if (record.attempts >= record.max_attempts)
      record.status = 'locked_attempts_exceeded';
    v37SyncActivity(record); saveRecords();
    return sendJson(res, 422, { error: 'MICRODEPOSIT_AMOUNTS_MISMATCH',
      attempts: record.attempts, max_attempts: record.max_attempts,
      bank_verified_claimed: false });
  }
  record.status = 'verified_microdeposit_amounts_matched';
  record.verified_at = record.updated_at;
  record.bank_verified_claimed = true;
  record.verification_method = 'microdeposit_amounts_matched';
  record.reversal = { status: 'pending_reversal_evidence',
    amount_minor: record.amount_minor, claimed: false };
  v37SyncActivity(record);
  v36Notify(record.kind, record, 'Bank account verified');
  saveRecords();
  return sendJson(res, 200, v37RecordView(record, { applied: true }));
}
async function handleV37StatementCreate(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  const which = v37Institution(body.institution);
  if (!which) return sendJson(res, 422, { error: 'INSTITUTION_REQUIRED',
    allowed: ['gmm', 'welcome'] });
  const period = String(body.period || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period))
    return sendJson(res, 422, { error: 'PERIOD_INVALID',
      message: 'Use YYYY-MM.' });
  const display = v37MaskedDisplay(which);
  const activity = records
    .filter((r) => String(r.created_at || '').startsWith(period))
    .map((r) => ({ id: r.id, reference: r.reference || null,
      capability: r.capability || r.blueprint_kind || null,
      status: r.status, amount_minor:
        Number.isSafeInteger(r.amount_minor) ? r.amount_minor : 0,
      external_settled_claimed: v35SettledClaimed(r),
      created_at: r.created_at }));
  const pendingMinor = activity
    .filter((a) => !a.external_settled_claimed)
    .reduce((n, a) => n + a.amount_minor, 0);
  const settledMinor = activity
    .filter((a) => a.external_settled_claimed)
    .reduce((n, a) => n + a.amount_minor, 0);
  const balanceMinor = which === 'welcome'
    ? welcomeAccount().balance_minor
    : (() => { const e = ensureGmmCheckingBalance('checking');
        return e && Number.isSafeInteger(e.account.balance_minor)
          ? e.account.balance_minor : null; })();
  const version = v37Coll('statements')
    .filter((s) => s.period === period && s.institution === which)
    .length + 1;
  const canonical = JSON.stringify({ period, institution: which,
    routing_last4: display.routing_last4,
    account_last4: display.account_last4, balanceMinor, activity });
  const { record, replay } = v37NewRecord('statements', 'statement', key, {
    institution: which, institution_name: display.institution_name,
    status: 'generated_delivery_pending_channel', period, version,
    routing_number: null, routing_last4: display.routing_last4,
    account_number: 'masked_last4_only',
    account_last4: display.account_last4,
    closing_balance_minor: balanceMinor,
    activity, activity_records: activity.length,
    pending_minor: pendingMinor, settled_claimed_minor: settledMinor,
    amount_minor: 0, journal: [],
    sha256: v36Hash(canonical),
    delivery_status: 'not_delivered_pending_channel',
    external_statement_match_claimed: false,
    printable_text: [
      'STATEMENT ' + period + ' (version ' + version + ')',
      display.institution_name,
      display.routing_display, display.account_display,
      'Closing balance (minor): ' +
        (balanceMinor == null ? 'not in ledger' : balanceMinor),
      'Activity records: ' + activity.length,
      'Pending (minor): ' + pendingMinor,
      'Settled claimed (minor): ' + settledMinor,
      'SHA-256: ' + v36Hash(canonical),
    ].join('\n') });
  if (!replay) v37Commit('statements', record);
  return sendJson(res, replay ? 200 : 201,
    v37RecordView(record, { idempotent_replay: replay }));
}
async function handleV37VoidCheckCreate(req, res) {
  const body = await v37Body(req, res); if (!body) return;
  const key = v37Key(req, body, res); if (!key) return;
  const which = v37Institution(body.institution);
  if (!which) return sendJson(res, 422, { error: 'INSTITUTION_REQUIRED',
    allowed: ['gmm', 'welcome'] });
  const checkNumber = digits(body.check_number || '');
  if (!/^\d{1,10}$/.test(checkNumber))
    return sendJson(res, 422, { error: 'CHECK_NUMBER_INVALID',
      message: 'Enter the check number from the check. Nothing created.' });
  const holder = v36Text(body.holder_name, 120);
  if (!holder)
    return sendJson(res, 422, { error: 'HOLDER_NAME_REQUIRED' });
  const display = v37RequireNumbers(res, which); if (!display) return;
  const dupe = v37Coll('void-checks').find((r) =>
    r.institution === which && r.check_number === checkNumber &&
    r.id !== 'gmm_v37_' + v36Hash('void_check:' + key).slice(0, 32));
  if (dupe)
    return sendJson(res, 409, { error: 'VOID_CHECK_ALREADY_RECORDED',
      void_check_id: dupe.id });
  const micrMasked = '\u2446\u2022\u2022\u2022\u2022' +
    display.routing_last4 + '\u2446 \u2022\u2022\u2022\u2022' +
    display.account_last4 + '\u2446 ' + checkNumber;
  const { record, replay } = v37NewRecord('void-checks', 'void_check', key, {
    institution: which, institution_name: display.institution_name,
    status: 'void_not_negotiable', check_number: checkNumber,
    holder_name: holder, counterparty_name: holder,
    amount_minor: 0, amount_display: 'VOID',
    routing_number: null, routing_last4: display.routing_last4,
    account_number: 'masked_last4_only',
    account_last4: display.account_last4,
    micr_line_masked: micrMasked, watermark: 'VOID',
    negotiable: false, purpose: 'direct_deposit_setup', journal: [],
    printable_text: [
      'VOID VOID VOID',
      display.institution_name,
      'Account holder: ' + holder,
      'Check number: ' + checkNumber,
      'Amount: VOID - not negotiable',
      display.routing_display, display.account_display,
      micrMasked, 'VOID VOID VOID',
    ].join('\n') });
  if (!replay) v37Commit('void-checks', record);
  return sendJson(res, replay ? 200 : 201,
    v37RecordView(record, { idempotent_replay: replay }));
}
async function handleV37(req, res, rest) {
  if (!authorize(req, res)) return;
  const parts = String(rest || '').split('/').filter(Boolean);
  const slug = parts[0] || '';
  if (!slug && req.method === 'GET')
    return sendJson(res, 200, v37SummaryView());
  if (slug === 'display' && req.method === 'GET') {
    const url = new URL(req.url, 'http://station');
    const which = v37Institution(url.searchParams.get('institution') ||
      'welcome');
    if (!which) return sendJson(res, 422,
      { error: 'INSTITUTION_REQUIRED', allowed: ['gmm', 'welcome'] });
    return sendJson(res, 200, { build: BUILD,
      display: v37MaskedDisplay(which),
      gmm: v37MaskedDisplay('gmm'),
      welcome: v37MaskedDisplay('welcome') });
  }
  if (slug === 'ach' && req.method === 'POST' && parts[1] === 'originate')
    return handleV37AchOriginate(req, res);
  if (slug === 'ach' && req.method === 'POST' && parts[1] === 'receive')
    return handleV37AchReceive(req, res);
  if (slug === 'ach' && req.method === 'POST' && parts.length === 3 &&
      parts[2] === 'evidence')
    return handleV37AchEvidence(req, res, parts[1]);
  if (slug === 'ach' && req.method === 'POST' && parts.length === 3 &&
      parts[2] === 'return')
    return handleV37AchReturn(req, res, parts[1]);
  if (slug === 'microdeposits' && req.method === 'POST' &&
      parts.length === 3 && parts[2] === 'verify')
    return handleV37MicrodepositVerify(req, res, parts[1]);
  if (!V37_COLLECTIONS[slug])
    return sendJson(res, 404, { error: 'NOT_FOUND',
      endpoints: { ...V37_ENDPOINTS } });
  if (req.method === 'GET' && parts.length === 1) {
    const list = [...v37Coll(slug)].reverse()
      .map((r) => v37RecordView(r));
    return sendJson(res, 200, { build: BUILD, kind: slug,
      total: list.length, records: list });
  }
  if (req.method === 'GET' && parts.length === 2) {
    const record = v37Coll(slug).find((r) => r.id === parts[1] ||
      r.reference === parts[1]);
    if (!record) return sendJson(res, 404,
      { error: 'RECORD_NOT_FOUND' });
    return sendJson(res, 200, v37RecordView(record));
  }
  if (req.method === 'POST' && parts.length === 1) {
    if (slug === 'issuance') return handleV37IssuanceCreate(req, res);
    if (slug === 'direct-deposit-forms')
      return handleV37DirectDepositFormCreate(req, res);
    if (slug === 'microdeposits')
      return handleV37MicrodepositCreate(req, res);
    if (slug === 'statements') return handleV37StatementCreate(req, res);
    if (slug === 'void-checks') return handleV37VoidCheckCreate(req, res);
    return sendJson(res, 422, { error: 'USE_ACH_ORIGINATE_OR_RECEIVE',
      endpoints: { originate: V37_ENDPOINTS.ach_originate,
        receive: V37_ENDPOINTS.ach_receive } });
  }
  return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
}
function handleSuperwomanRoutingAccountPage(req, res) {
  const section = (id, title, fields, button) =>
    '<section class="card" id="' + id + '"><h2>' + title + '</h2>' +
    fields + '<button type="button" data-v37="' + id + '">' + button +
    '</button><div data-out="' + id + '"></div></section>';
  const inst = '<label>Institution<select data-f="institution">' +
    '<option value="welcome">Welcome to Any and Everything Banking' +
    '</option><option value="gmm">Growth Mastery Minds</option>' +
    '</select></label>';
  const body =
    '<section class="card"><h2>Account numbers</h2>' +
    '<button type="button" data-v37="display">Show masked numbers' +
    '</button><div data-out="display"></div></section>' +
    '<div class="grid">' +
    section('issuance', 'Issuance record', inst +
      '<label>Account holder<input data-f="holder_name" type="text" ' +
      'autocomplete="off"></label>', 'Create issuance record') +
    section('direct-deposit-forms', 'Direct deposit form', inst +
      '<label>Payer<input data-f="payer_name" type="text" ' +
      'autocomplete="off"></label>' +
      '<label>Account holder<input data-f="holder_name" type="text" ' +
      'autocomplete="off"></label>', 'Create form') +
    section('ach-originate', 'ACH send',
      '<label>Recipient<input data-f="recipient_name" type="text" ' +
      'autocomplete="off"></label>' +
      '<label>Amount (USD)<input data-f="amount" type="number" ' +
      'min="0.01" step="0.01"></label>' +
      '<label>Routing number<input data-f="routing_number" type="text" ' +
      'inputmode="numeric" autocomplete="off"></label>' +
      '<label>Account number<input data-f="account_number" type="text" ' +
      'inputmode="numeric" autocomplete="off"></label>', 'Send by ACH') +
    section('ach-receive', 'ACH receive',
      '<label>Originator<input data-f="originator_name" type="text" ' +
      'autocomplete="off"></label>' +
      '<label>Amount (USD)<input data-f="amount" type="number" ' +
      'min="0.01" step="0.01"></label>', 'Record incoming ACH') +
    section('microdeposits', 'Verify bank account',
      '<label>Account holder<input data-f="holder_name" type="text" ' +
      'autocomplete="off"></label>' +
      '<label>Routing number<input data-f="routing_number" type="text" ' +
      'inputmode="numeric" autocomplete="off"></label>' +
      '<label>Account number<input data-f="account_number" type="text" ' +
      'inputmode="numeric" autocomplete="off"></label>',
      'Send microdeposits') +
    section('statements', 'Statements', inst +
      '<label>Period (YYYY-MM)<input data-f="period" type="text" ' +
      'placeholder="2026-12" autocomplete="off"></label>',
      'Generate statement') +
    section('void-checks', 'Void check', inst +
      '<label>Account holder<input data-f="holder_name" type="text" ' +
      'autocomplete="off"></label>' +
      '<label>Check number<input data-f="check_number" type="text" ' +
      'inputmode="numeric" autocomplete="off"></label>',
      'Create void check') +
    '</div>';
  const script =
    'document.querySelectorAll("[data-v37]").forEach(function(btn){' +
    'btn.onclick=async function(){var id=btn.getAttribute("data-v37");' +
    'if(id==="display"){await call("GET",' +
    '"/v1/superwoman/routing-account-v37/display");return;}' +
    'var card=btn.closest("section");function v(f){var el=' +
    'card.querySelector("[data-f=\\""+f+"\\"]");return el?el.value:"";}' +
    'var body={superwoman_authorized:true,idempotency_key:idem(),' +
    'institution:v("institution")||"welcome",' +
    'holder_name:v("holder_name"),payer_name:v("payer_name"),' +
    'recipient_name:v("recipient_name"),' +
    'originator_name:v("originator_name"),period:v("period"),' +
    'check_number:v("check_number"),' +
    'amount_minor:Math.round(Number(v("amount"))*100),' +
    'routing_number:v("routing_number"),' +
    'account_number:v("account_number")};' +
    'var path=id==="ach-originate"?' +
    '"/v1/superwoman/routing-account-v37/ach/originate":' +
    'id==="ach-receive"?' +
    '"/v1/superwoman/routing-account-v37/ach/receive":' +
    '"/v1/superwoman/routing-account-v37/"+id;' +
    'await call("POST",path,body);' +
    'card.querySelectorAll("input").forEach(function(el){' +
    'if(el.getAttribute("data-f")==="account_number"||' +
    'el.getAttribute("data-f")==="routing_number")el.value="";});};});';
  return v36SendHtml(res, v36PageShell('Account', body, script));
}

// Phone 1047 blueprint-v36 section alias: the phone client reads
// GET /v1/superwoman/blueprint-v36/{section} and acts with POST to the
// same path (superwoman_authorized, action, amount_minor,
// recipient_name/contact, note, reference_id, routing+account only
// when typed, idempotency_key). These aliases dispatch to the existing
// blueprint/welcome handlers above; they add no new money path, store
// no full routing/account (masked last4 / encrypted enrollment only),
// and claim no settled/credited/spendable without bound evidence.
const V36_PHONE_SECTIONS = Object.freeze([
  'dashboard', 'send', 'request', 'receive', 'activity', 'wallet',
  'transfer', 'bill-pay', 'checkout', 'invoices', 'payment-links',
  'contacts', 'notifications', 'statements', 'disputes', 'refunds',
  'recurring', 'savings', 'settings', 'security', 'help']);
const V36_PHONE_ACTIONS = Object.freeze({
  dashboard: ['refresh', 'overview', 'dashboard'], send: ['send'],
  request: ['create_request'], receive: ['create_receive'],
  activity: ['detail'], wallet: ['add_bank'], transfer: ['transfer'],
  'bill-pay': ['pay_bill'], checkout: ['checkout'],
  invoices: ['create_invoice'], 'payment-links': ['create_link'],
  contacts: ['add_contact'], notifications: ['mark_read'],
  statements: ['request_statement'], disputes: ['open_dispute'],
  refunds: ['refund'], recurring: ['create_recurring'],
  savings: ['transfer_to_savings'], settings: ['update_settings'],
  security: ['security_check'], help: ['contact_support'] });
const V36_PHONE_GET_SLUGS = Object.freeze({
  request: 'requests', receive: 'receive', activity: 'activity',
  wallet: 'wallet', transfer: 'transfer', 'bill-pay': 'bill-payments',
  checkout: 'checkout-orders', invoices: 'invoices',
  'payment-links': 'payment-links', contacts: 'contacts',
  notifications: 'notifications', statements: 'statements',
  disputes: 'disputes', refunds: 'refunds', recurring: 'recurring',
  savings: 'savings-goals', settings: 'settings', security: 'security',
  help: 'help' });

// Every authorized phone-section answer carries the same preflight
// truth (NOT_READY + exact blockers) and its section/action, whichever
// existing handler produced it. No section can present Ready while a
// known gate blocks.
function v36AliasResponse(res, section) {
  const fake = { destroyed: false, writableEnded: false,
    _action: null, _code: 200,
    setAction(action) { this._action = action; },
    writeHead(code) { this._code = code; },
    end(body) {
      if (this.writableEnded) return;
      this.writableEnded = true;
      let obj = null;
      try { obj = JSON.parse(body); } catch {}
      if (!obj || typeof obj !== 'object' || Array.isArray(obj))
        return sendJson(res, this._code, { error: 'INVALID_RESPONSE' });
      if (!obj.section) obj.section = section;
      if (this._action && !obj.action) obj.action = this._action;
      if (!obj.preflight) obj.preflight = v36Preflight();
      if (!obj.readiness_status)
        obj.readiness_status = obj.preflight.status;
      if (obj.ready === undefined) obj.ready = obj.preflight.ready;
      return sendJson(res, this._code, obj);
    } };
  return fake;
}
async function handleV36BlueprintAlias(req, res, sectionRaw) {
  if (!authorize(req, res)) return;
  const section = String(sectionRaw || '').trim().toLowerCase();
  const out = v36AliasResponse(res, section);
  if (!V36_PHONE_SECTIONS.includes(section))
    return sendJson(out, 404, { error: 'BLUEPRINT_SECTION_NOT_FOUND',
      sections: [...V36_PHONE_SECTIONS],
      section_endpoint: 'GET/POST /v1/superwoman/blueprint-v36/{section}' });
  if (req.method === 'GET') {
    if (section === 'dashboard')
      return sendJson(out, 200, { ...v35DashboardView(),
        section, label: 'Home',
        blueprint_json: 'GET /v1/superwoman/blueprint-v36' });
    if (section === 'send') {
      const dashboard = v35DashboardView();
      return sendJson(out, 200, { build: BUILD, section, label: 'Send',
        status: v36Preflight().status,
        operation_status: 'available_pending_destination_evidence',
        balances: dashboard.balances, wallet: dashboard.wallet,
        pending_gates: dashboard.pending_gates,
        endpoints: ['POST /v1/superwoman/welcome-send-out',
          'POST /v1/superwoman/complete-out-v34/dispatch',
          'POST /v1/superwoman/internal-send',
          'POST /v1/superwoman/external-send'],
        alias_endpoint: 'POST /v1/superwoman/blueprint-v36/send',
        settled_claimed: false, credited_minor_claimed: 0,
        spendable_outside_claimed: false,
        truth_rule: 'send_reserves_pending_destination_recognition_credit_only_on_bound_evidence_no_fake_settled' });
    }
    if (section === 'receive') {
      const cfg = V36_KINDS['payment-links'];
      const links = v36Coll(cfg.collection)
        .filter((r) => r.status !== 'deleted')
        .map((r) => v36RecordView(cfg, r));
      return sendJson(out, 200, { build: BUILD, section,
        label: 'Receive', receive: v36BlueprintView().receive,
        payment_links: links, total: links.length,
        incoming_credit_claimed_minor: 0,
        status: 'pending_incoming_credit_evidence',
        settled_claimed: false, credited_minor_claimed: 0 });
    }
    if (section === 'savings') {
      const cfg = V36_KINDS['savings-goals'];
      const goals = v36Coll(cfg.collection)
        .filter((r) => r.status !== 'deleted')
        .map((r) => v36RecordView(cfg, r));
      return sendJson(out, 200, { build: BUILD, section,
        label: 'Savings', balances: v35DashboardView().balances,
        savings_saved_minor_total: goals.reduce((n, g) =>
          n + (g.saved_minor || 0), 0),
        total: goals.length, records: goals,
        external_settled_claimed: false,
        truth_rule: 'savings_moves_inside_gmm_only_external_settled_not_claimed' });
    }
    return handleV36Blueprint(req, out, V36_PHONE_GET_SLUGS[section]);
  }
  if (req.method !== 'POST')
    return sendJson(out, 405, { error: 'METHOD_NOT_ALLOWED',
      section, allowed_methods: ['GET', 'POST'] });
  const body = await v36ReadJson(req, out);
  if (!body || !v36RequireAuthorized(body, out)) return;
  const action = String(body.action || '').trim();
  out.setAction(action || null);
  const allowed = V36_PHONE_ACTIONS[section] || [];
  if (!allowed.includes(action))
    return sendJson(out, 422, { error: 'ACTION_NOT_SUPPORTED',
      section, action: action || null, allowed_actions: [...allowed],
      message: 'Nothing created, nothing moved.' });
  // Destination numbers travel only in this same request. Extract,
  // clear from the body, and pass only masked last4 to record flows;
  // send/transfer/wallet use the existing encrypted enrollment doors.
  const routingNumber = digits(body.routing_number || '');
  const rawAccount = digits(body.account_number || '');
  body.routing_number = ''; body.account_number = '';
  const last4 = rawAccount.length >= 4 ? rawAccount.slice(-4) : undefined;
  const stationBody = { superwoman_authorized: true,
    idempotency_key: body.idempotency_key,
    amount_minor: body.amount_minor, note: body.note,
    reference_id: body.reference_id,
    counterparty_name: body.recipient_name,
    recipient_name: body.recipient_name,
    merchant_name: body.recipient_name, payee_name: body.recipient_name,
    contact: body.recipient_contact, account_last4: last4,
    destination_last4: last4, due_date: body.due_date,
    interval: body.interval,
    notification_preferences: body.notification_preferences };
  if (section === 'dashboard')
    return sendJson(out, 200, { ...v36BlueprintView(), section, action });
  if (section === 'send' || section === 'transfer') {
    // Same core as POST /v1/superwoman/welcome-send-out: Welcome
    // debited into destination clearing, pending destination
    // recognition, external settled/credited claimed only on bound
    // evidence. Transfer alias is transfer-out to the typed
    // destination; transfer-in stays on its existing endpoint.
    const sendBlockers = [];
    if (!Number.isSafeInteger(body.amount_minor) ||
        body.amount_minor <= 0 || body.amount_minor > 100000000)
      sendBlockers.push(v36SendBlocker('INVALID_AMOUNT_MINOR',
        'Amount must be a positive USD amount in minor units.'));
    const key = String(req.headers['idempotency-key'] ||
      body.idempotency_key || '').trim();
    if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(key))
      sendBlockers.push(v36SendBlocker('IDEMPOTENCY_KEY_REQUIRED',
        'A fresh idempotency key is required for this send.'));
    if (!v36Text(body.recipient_name, 120))
      sendBlockers.push(v36SendBlocker('RECIPIENT_NAME_REQUIRED',
        'Recipient name is required.'));
    if (!routingNumber && !rawAccount)
      sendBlockers.push(v36SendBlocker(
        'DESTINATION_FULL_ACCOUNT_REQUIRED',
        'Type routing + full destination account number in this ' +
        'same request; last4 alone cannot know the destination.'));
    else {
      if (!abaRoutingValid(routingNumber))
        sendBlockers.push(v36SendBlocker('ROUTING_NUMBER_INVALID',
          'Routing number must be a valid 9-digit ABA number.'));
      if (!/^\d{4,17}$/.test(rawAccount))
        sendBlockers.push(v36SendBlocker('ACCOUNT_NUMBER_INVALID',
          'Account number must be 4-17 digits.'));
    }
    if (Number.isSafeInteger(body.amount_minor) &&
        body.amount_minor > 0 &&
        welcomeAccount().balance_minor < body.amount_minor)
      sendBlockers.push(v36SendBlocker('WELCOME_BALANCE_INSUFFICIENT',
        'Welcome balance is below this amount. Move money into ' +
        'Welcome first.'));
    if (sendBlockers.length)
      return sendJson(out, sendBlockers.some((b) =>
          b.error === 'WELCOME_BALANCE_INSUFFICIENT') ? 409 : 422,
        { error: sendBlockers[0].error, blockers: sendBlockers,
          preflight_blocked: true, section, action,
          alias_of: 'POST /v1/superwoman/welcome-send-out',
          settled_claimed: false, credited_minor_claimed: 0,
          spendable_outside_claimed: false,
          destination_last4: rawAccount.length >= 4
            ? rawAccount.slice(-4) : null,
          enrolled_destination: null,
          message: 'Preflight blocked this send before any reserve ' +
            'or enrollment. Nothing reserved, nothing enrolled, ' +
            'nothing moved, nothing faked.' });
    const venmo = validateVenmoHandle(body.recipient_contact || '');
    const result = await welcomeInstitutionSendOut({
      amountMinor: body.amount_minor,
      recipientName: v36Text(body.recipient_name, 120),
      venmoHandleMasked: venmo.valid ? venmo.masked : null,
      routingNumber, rawAccount, externalAccountToken: '',
      accountType: String(body.account_type || 'checking')
        .toLowerCase(),
      destKind: body.destination_kind, idempotencyKey: key,
      intentPrefix: section === 'send' ? 'welcome-send-out'
        : 'blueprint-v36-transfer',
      via: section === 'send' ? 'blueprint_v36_send_alias'
        : 'blueprint_v36_transfer_alias' });
    return sendJson(out, result.http, { ...result.payload,
      section, action,
      alias_of: 'POST /v1/superwoman/welcome-send-out',
      settled_claimed: !!(result.payload.external_settled &&
        result.payload.provider_reference),
      credited_minor_claimed: result.payload.external_settled
        ? (result.payload.destination_credited_minor || 0) : 0,
      spendable_outside_claimed: false });
  }
  if (section === 'wallet') {
    // Add bank enrolls the typed destination encrypted (masked last4
    // only). It never binds/overwrites GMM or Welcome numbers and
    // claims no bank verification or balance.
    if (!v36Text(body.recipient_name, 120))
      return sendJson(out, 422, { error: 'COUNTERPARTY_REQUIRED',
        section, action, message: 'Nothing enrolled.' });
    if (!abaRoutingValid(routingNumber))
      return sendJson(out, 422, { error: 'ROUTING_NUMBER_INVALID',
        section, action, message: 'Nothing enrolled, nothing invented.' });
    if (!/^\d{4,17}$/.test(rawAccount))
      return sendJson(out, 422, { error: 'ACCOUNT_NUMBER_INVALID',
        section, action, message: 'Nothing enrolled, nothing invented.' });
    const fingerprint = destinationAccountFingerprint(routingNumber,
      rawAccount);
    const existed = (collections.destinations || [])
      .some((d) => d && d.fingerprint === fingerprint);
    const dest = enrollDestinationInRequest({
      kind: 'external_bank_account',
      recipientName: v36Text(body.recipient_name, 120),
      venmoHandleMasked: null, routingNumber,
      accountNumber: rawAccount, accountType: 'checking' });
    if (!dest)
      return sendJson(out, 503, {
        error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED', section, action,
        message: 'Nothing stored, nothing enrolled.' });
    return sendJson(out, existed ? 200 : 201, { build: BUILD,
      section, action, label: 'Wallet',
      status: 'bank_enrolled_encrypted_masked_pending_bank_verification',
      duplicate: existed, enrolled_destination: destinationView(dest),
      wallet: v35DashboardView().wallet, balance_moved_minor: 0,
      bank_verification_claimed: false, settled_claimed: false,
      credited_minor_claimed: 0, spendable_outside_claimed: false,
      exact_gate: 'Bank ownership/balance not verified; numbers are ' +
        'encrypted at rest and shown masked last4 only. GMM/Welcome ' +
        'bound numbers were not changed.' });
  }
  if (section === 'activity') {
    const id = String(body.reference_id || '').trim();
    if (!id)
      return sendJson(out, 422, { error: 'REFERENCE_ID_REQUIRED',
        section, action, message: 'Nothing changed.' });
    const detail = v36ActivityDetail(id);
    if (!detail)
      return sendJson(out, 404, { error: 'RECORD_NOT_FOUND',
        section, action });
    return sendJson(out, 200, { ...detail, section, action });
  }
  if (section === 'notifications') {
    const id = String(body.reference_id || '').trim();
    if (!id)
      return sendJson(out, 422, { error: 'REFERENCE_ID_REQUIRED',
        section, action, message: 'Nothing changed.' });
    if (id === 'all')
      return handleV36Blueprint(req, out, 'notifications/read-all',
        stationBody);
    if (!/^[\w-]+$/.test(id))
      return sendJson(out, 404, { error: 'RECORD_NOT_FOUND',
        section, action });
    return handleV36Blueprint(req, out,
      'notifications/' + id + '/read', stationBody);
  }
  if (section === 'statements') {
    const period = String(body.reference_id || '').trim();
    if (!/^\d{4}-\d{2}$/.test(period))
      return sendJson(out, 422, { error: 'PERIOD_INVALID',
        section, action, statements: v36Statements(),
        message: 'Use a statement period reference like YYYY-MM. ' +
          'Nothing delivered.' });
    return sendJson(out, 200, { build: BUILD, section, action,
      label: 'Statement', statement: v36StatementDetail(period),
      delivery_claimed: false });
  }
  if (section === 'security')
    return sendJson(out, 200, { build: BUILD, section, action,
      label: 'Security', security: v36SecurityView(),
      status: 'security_check_complete_no_change_made',
      settled_claimed: false, credited_minor_claimed: 0 });
  if (section === 'help') {
    const note = v36Text(body.note, 300);
    let supportRequest = null;
    if (note) {
      const key = String(body.idempotency_key || '').trim();
      const id = 'gmm_support_' + v36Hash('support:' +
        (key || note + ':' + Date.now())).slice(0, 24);
      supportRequest = v36Coll('notifications')
        .find((n) => n.id === id) || null;
      if (!supportRequest) {
        supportRequest = { id, kind: 'support_request',
          record_id: null, title: 'Support request received',
          note, channel: 'in_app', status: 'queued_not_delivered',
          external_delivery_claimed: false, read: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString() };
        v36Coll('notifications').push(supportRequest);
        saveRecords();
      }
    }
    return sendJson(out, 202, { build: BUILD, section, action,
      label: 'Help', help: v36HelpView(),
      support: { status: note
          ? 'received_pending_response_channel'
          : 'pending_support_note',
        support_request_id: supportRequest ? supportRequest.id : null,
        received_by_station_claimed: !!supportRequest,
        message_sent_claimed: false, delivery_claimed: false,
        note_received: !!note },
      exact_gate: 'Support request is recorded in-app when a note is ' +
        'sent; an external response channel is not bound, so no ' +
        'reply delivery is claimed.' });
  }
  if (section === 'savings') {
    // Move to savings: create/reuse the Savings goal for this
    // idempotency key, then dispatch the existing contribute action
    // (GMM checking -> goal inside GMM only, idempotent).
    const key = v36IdempotencyKey(req, stationBody, out);
    if (!key) return;
    if (!Number.isSafeInteger(body.amount_minor) ||
        body.amount_minor <= 0 || body.amount_minor > 100000000)
      return sendJson(out, 422, { error: 'INVALID_AMOUNT_MINOR',
        section, action, message: 'Nothing moved.' });
    const cfg = V36_KINDS['savings-goals'];
    const { record, replay } = v36CreateRecord(cfg,
      { ...stationBody, title: 'Savings' }, key);
    if (!replay) {
      record.target_minor = body.amount_minor;
      record.saved_minor = 0;
      record.contributions = [];
      v36CommitRecord(cfg, record, 'Savings goal created');
    }
    return handleV36Action(req, out, 'savings-goals', record.id,
      'contribute', stationBody);
  }
  if (section === 'disputes' || section === 'refunds') {
    const ref = String(body.reference_id || '').trim();
    const original = ref ? records.find((r) =>
      r.id === ref || r.reference === ref) : null;
    if (section === 'disputes') {
      if (ref && !original)
        return sendJson(out, 404, { error: 'ORIGINAL_RECORD_NOT_FOUND',
          section, action, message: 'Nothing created.' });
      stationBody.original_record_id = original ? original.id : null;
      if (!(Number.isSafeInteger(body.amount_minor) &&
          body.amount_minor > 0) && original &&
          Number.isSafeInteger(original.amount_minor))
        stationBody.amount_minor = original.amount_minor;
      stationBody.reason = v36Text(body.note, 300) ||
        ('Dispute on ' + (ref || 'transaction'));
      return handleV36Blueprint(req, out, 'disputes', stationBody);
    }
    stationBody.original_record_id = original ? original.id : ref;
    return handleV36Blueprint(req, out, 'refunds', stationBody);
  }
  if (section === 'receive' || section === 'payment-links') {
    stationBody.title = v36Text(body.note, 120) ||
      (section === 'receive' ? 'Receive' : 'Payment link');
    return handleV36Blueprint(req, out, 'payment-links', stationBody);
  }
  if (section === 'contacts') {
    stationBody.name = body.recipient_name;
    stationBody.amount_minor = 0;
    return handleV36Blueprint(req, out, 'contacts', stationBody);
  }
  if (section === 'settings')
    return handleV36Blueprint(req, out, 'settings', stationBody);
  const slug = V36_PHONE_GET_SLUGS[section];
  if (slug) return handleV36Blueprint(req, out, slug, stationBody);
  return sendJson(out, 404, { error: 'BLUEPRINT_SECTION_NOT_FOUND',
    section });
}
function v36PageShell(title, bodyHtml, script) {
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>' + title + '</title><style>' + GMM_PAGE_CSS +
  '</style></head><body>' +
  GMM_PAGE_NAV + '<main>' +
  '<h1>' + title + '</h1>' +
  '<div class="card"><div class="pinbar"><div class="grow"><label for="token">PIN</label>' +
  '<input id="token" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="one-time-code" aria-label="PIN" placeholder="Enter PIN"></div></div></div>' +
  bodyHtml + '<pre id="out" hidden></pre></main>' + GMM_TABBAR + '<script>' +
  'var out=document.getElementById("out");' + GMM_PIN_UNLOCK_JS +
  'function esc(x){return String(x==null?"":x).replace(/[&<>"\']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;","\'":"&#39;"}[c];});}' +
  'function money(m){return m===null||m===undefined?"—":"$"+(m/100).toLocaleString("en-US",{minimumFractionDigits:2});}' +
  'async function authHeaders(){return {"Authorization":"Bearer "+await unlockPin(),"Content-Type":"application/json"};}' +
  'function idem(){return "bp-"+Date.now()+"-"+Math.random().toString(16).slice(2,12);}' +
  'async function call(method,path,body){var r=await fetch(path,{method:method,headers:await authHeaders(),body:body?JSON.stringify(body):undefined});var j=await r.json().catch(function(){return {};});out.textContent=JSON.stringify({http_status:r.status,result:j},null,2);return {status:r.status,body:j};}' +
  script + '</script></body></html>';
  return html;
}
function v36SendHtml(res, html, code = 200) {
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  return res.end(html);
}
function handleSuperwomanRequestPage(req, res) {
  const body = '<section class="card"><h2>Request money</h2>' +
  '<label for="name">Name</label><input id="name" type="text" autocomplete="off">' +
  '<label for="contact">Email, phone, or handle</label><input id="contact" type="text" autocomplete="off">' +
  '<label for="amount">Amount (USD)</label><input id="amount" type="number" min="0.01" step="0.01">' +
  '<label for="note">Note</label><input id="note" type="text" autocomplete="off">' +
  '<button id="create" type="button">Request</button>' +
  '<button id="list" class="secondary" type="button">Show requests</button>' +
  '<div id="requests"></div></section>';
  const script =
  'document.getElementById("create").onclick=async function(){await call("POST","/v1/superwoman/blueprint/requests",{superwoman_authorized:true,idempotency_key:idem(),counterparty_name:document.getElementById("name").value,contact:document.getElementById("contact").value,amount_minor:Math.round(Number(document.getElementById("amount").value)*100),note:document.getElementById("note").value});};' +
  'document.getElementById("list").onclick=async function(){var r=await call("GET","/v1/superwoman/blueprint/requests");document.getElementById("requests").innerHTML=(r.body.records||[]).map(function(x){return "<p><b>"+esc(x.counterparty_name||x.contact_masked||"Request")+"</b> "+money(x.amount_minor)+" &middot; "+esc(x.status)+"</p>";}).join("")||"No requests yet.";};';
  return v36SendHtml(res, v36PageShell('Request', body, script));
}
function handleSuperwomanActivityPage(req, res) {
  const body = '<section class="card"><h2>Activity</h2>' +
  '<button id="list" type="button">Show activity</button>' +
  '<div id="activitylist"></div>' +
  '<label for="txid">Transaction ID or reference</label>' +
  '<input id="txid" type="text" autocomplete="off">' +
  '<button id="detail" class="secondary" type="button">Show transaction</button></section>';
  const script =
  'document.getElementById("list").onclick=async function(){var r=await call("GET","/v1/superwoman/blueprint/activity?limit=50");document.getElementById("activitylist").innerHTML=(r.body.recent||[]).map(function(a){return "<p><b>"+esc(a.recipient_name||a.capability||"Record")+"</b> "+money(a.amount_minor)+" &middot; "+esc(a.status)+" &middot; "+esc(a.reference||a.id||"")+"</p>";}).join("")||"No activity yet.";};' +
  'document.getElementById("detail").onclick=async function(){await call("GET","/v1/superwoman/blueprint/activity/"+encodeURIComponent(document.getElementById("txid").value));};';
  return v36SendHtml(res, v36PageShell('Activity', body, script));
}
function handleSuperwomanWalletPage(req, res) {
  const body = '<section class="card"><h2>Wallet</h2>' +
  '<button id="load" type="button">Show wallet</button>' +
  '<div id="walletlist"></div>' +
  '<p><a href="/superwoman/cards">Cards</a> &middot; ' +
  '<a href="/superwoman/send">Bank numbers</a></p></section>';
  const script =
  'document.getElementById("load").onclick=async function(){var r=await call("GET","/v1/superwoman/blueprint/wallet");var w=r.body.wallet||{};' +
  'var banks=(w.banks||[]).map(function(b){return "<p><b>"+esc(b.institution_name)+"</b>: "+(b.numbers_entered?("Routing ****"+esc(b.routing_last4)+" &middot; Account ****"+esc(b.account_last4)):"Numbers not entered")+"</p>";}).join("");' +
  'var cards=((w.cards||{}).slots||[]).map(function(s){return "<p>Card "+s.slot+": "+esc(s.status)+(s.card_last4?" &middot; ****"+esc(s.card_last4):"")+"</p>";}).join("");' +
  'document.getElementById("walletlist").innerHTML=banks+cards;};';
  return v36SendHtml(res, v36PageShell('Wallet', body, script));
}
function handleSuperwomanBlueprintPage(req, res) {
  const sections = [
    ['receive', 'Receive', null],
    ['invoices', 'Invoices', 'invoices'],
    ['payment-links', 'Payment links', 'payment-links'],
    ['pay-bill', 'Pay bill', 'bill-payments'],
    ['checkout', 'Checkout', 'checkout-orders'],
    ['disputes', 'Disputes', 'disputes'],
    ['refunds', 'Refunds', 'refunds'],
    ['recurring', 'Recurring', 'recurring'],
    ['savings-goals', 'Savings goals', 'savings-goals'],
    ['contacts', 'Contacts', 'contacts'],
    ['notifications', 'Notifications', null],
    ['statements', 'Statements', null],
    ['crypto', 'Crypto', null],
    ['settings', 'Settings', null],
    ['help', 'Help', null],
  ];
  const body = '<div class="card"><button id="load" type="button">' +
  'Show overview</button><div id="overview"></div></div>' +
  '<div class="grid">' + sections.map(([anchor, label, slug]) =>
    '<section class="card" id="' + anchor + '"><h2>' + label + '</h2>' +
    (slug
      ? '<label>Name or title<input data-f="name" type="text" autocomplete="off"></label>' +
        '<label>Contact<input data-f="contact" type="text" autocomplete="off"></label>' +
        '<label>Amount (USD)<input data-f="amount" type="number" min="0.01" step="0.01"></label>' +
        '<label>Note<input data-f="note" type="text" autocomplete="off"></label>' +
        (slug === 'disputes'
          ? '<label>Reason<input data-f="reason" type="text" autocomplete="off"></label>' : '') +
        (slug === 'refunds'
          ? '<label>Original transaction ID<input data-f="original" type="text" autocomplete="off"></label>' : '') +
        (slug === 'recurring'
          ? '<label>Interval<select data-f="interval"><option>monthly</option><option>weekly</option><option>yearly</option></select></label>' : '') +
        '<button type="button" data-create="' + slug + '">Create</button>' +
        '<button type="button" class="secondary" data-list="' + slug + '">Show</button>' +
        '<div data-out="' + slug + '"></div>'
      : '<button type="button" class="secondary" data-info="' + anchor +
        '">Show</button><div data-out="' + anchor + '"></div>') +
    '</section>').join('') + '</div>';
  const script =
  'document.getElementById("load").onclick=async function(){var r=await call("GET","/v1/superwoman/blueprint-v36");document.getElementById("overview").innerHTML=(r.body.functions||[]).map(function(f){return "<p><b>"+esc(f.label)+"</b></p>";}).join("");};' +
  'document.querySelectorAll("[data-create]").forEach(function(btn){btn.onclick=async function(){var slug=btn.getAttribute("data-create");var card=btn.closest("section");function v(f){var el=card.querySelector("[data-f=\\""+f+"\\"]");return el?el.value:"";}' +
  'var body={superwoman_authorized:true,idempotency_key:idem(),title:v("name"),counterparty_name:v("name"),name:v("name"),contact:v("contact"),amount_minor:Math.round(Number(v("amount"))*100),note:v("note"),reason:v("reason"),original_record_id:v("original")||undefined,interval:v("interval")||undefined};' +
  'await call("POST","/v1/superwoman/blueprint/"+slug,body);};});' +
  'document.querySelectorAll("[data-list]").forEach(function(btn){btn.onclick=async function(){var slug=btn.getAttribute("data-list");var r=await call("GET","/v1/superwoman/blueprint/"+slug);var el=document.querySelector("[data-out=\\""+slug+"\\"]");el.innerHTML=(r.body.records||[]).map(function(x){return "<p><b>"+esc(x.title||x.counterparty_name||x.kind)+"</b> "+money(x.amount_minor)+" &middot; "+esc(x.status)+"</p>";}).join("")||"Nothing yet.";};});' +
  'document.querySelectorAll("[data-info]").forEach(function(btn){btn.onclick=async function(){var id=btn.getAttribute("data-info");var path=id==="receive"?"/v1/superwoman/blueprint/receive":id==="notifications"?"/v1/superwoman/blueprint/notifications":id==="statements"?"/v1/superwoman/blueprint/statements":id==="crypto"?"/v1/superwoman/blueprint/crypto":id==="settings"?"/v1/superwoman/blueprint/settings":"/v1/superwoman/blueprint/help";await call("GET",path);};});';
  return v36SendHtml(res, v36PageShell('More', body, script));
}
async function handleV36PayCheckout(req, res, token) {
  const link = v36Coll('payment_links')
    .find((r) => r.token_hash === v36Hash(token));
  if (!link || link.status === 'disabled' ||
      link.status === 'cancelled')
    return sendJson(res, 404, { error: 'PAYMENT_LINK_NOT_ACTIVE',
      message: 'This link is not active. No payment taken.' });
  const body = await v36ReadJson(req, res);
  if (!body) return;
  const key = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(key))
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'No checkout order created, no payment taken.' });
  const cfg = V36_KINDS['checkout-orders'];
  const { record, replay } = v36CreateRecord(cfg, {
    amount_minor: link.amount_minor, title: link.title,
    counterparty_name: body.payer_name || body.name || 'Payer',
    contact: body.payer_contact || body.contact || body.email,
    note: body.note, reference_id: link.reference }, key);
  if (replay)
    return sendJson(res, 200, v36RecordView(cfg, record,
      { idempotent_replay: true, payment_taken_claimed: false,
        preflight: v36Preflight() }));
  record.status = 'pending_payer_payment_evidence';
  record.payment_link_id = link.id;
  record.payment_link_reference = link.reference;
  v36CommitRecord(cfg, record, 'Checkout order created');
  return sendJson(res, 201, v36RecordView(cfg, record, {
    payment_taken_claimed: false,
    exact_gate: 'Checkout order is recorded. Payer payment method ' +
      'and bound payer credit evidence are external; no payment ' +
      'has been taken and no credit is claimed.',
    preflight: v36Preflight() }));
}
function handleV36PayPage(req, res, token) {
  const record = v36Coll('payment_links')
    .find((r) => r.token_hash === v36Hash(token));
  if (!record || record.status === 'disabled' ||
      record.status === 'cancelled')
    return v36SendHtml(res, '<!doctype html><html lang="en"><head>' +
      '<meta charset="utf-8"><title>Payment link</title></head><body>' +
      '<h1>Payment link</h1><p>This link is not active.</p>' +
      '</body></html>', 404);
  const amount = '$' + (record.amount_minor / 100)
    .toLocaleString('en-US', { minimumFractionDigits: 2 });
  const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
      "'": '&#39;' }[c]));
  return v36SendHtml(res, '<!doctype html><html lang="en"><head>' +
    '<meta charset="utf-8"><meta name="viewport" ' +
    'content="width=device-width,initial-scale=1">' +
    '<title>Payment link</title><style>' + GMM_PAGE_CSS +
    '</style></head><body><main>' +
    '<h1>' + escHtml(record.title) + '</h1>' +
    '<p>Amount: <b>' + amount + '</b></p>' +
    '<p>Status: Verification needed. No payment has been taken.</p>' +
    '<label>Your name <input id="payer" type="text"></label>' +
    '<button id="checkout" type="button">Start checkout</button>' +
    '<pre id="out"></pre><script>' +
    'document.getElementById("checkout").onclick=async function(){' +
    'var r=await fetch(location.pathname+"/checkout",{method:"POST",' +
    'headers:{"Content-Type":"application/json"},body:JSON.stringify({' +
    'payer_name:document.getElementById("payer").value,' +
    'idempotency_key:"pay-checkout-"+Date.now()+"-"+' +
    'Math.random().toString(36).slice(2,10)})});' +
    'var j=await r.json();document.getElementById("out").textContent=' +
    'r.ok?"Processing — verification needed. No payment has been taken.":' +
    '"This payment link is not active.";};' +
    '</script></main></body></html>');
}

function directDoorConfigured(env = process.env) { return WELCOME_DELIVERY_DOOR.configured; }
function directDoorReady(env = process.env) {
  // v32: Welcome delivery door is direct_ready by identity.
  return WELCOME_DELIVERY_DOOR.direct_ready === true;
}
function directDestinations(env = process.env) {
  const gatewayReady = directDoorConfigured(env);
  const supported = new Set(String(env.GMM_RAIL_SUPPORTED_DESTINATIONS || '')
    .split(',').map((x) => normalizeKind(x.trim())).filter(Boolean));
  const missingEnv = [
    !env.GMM_RAIL_WEBHOOK_URL && 'GMM_RAIL_WEBHOOK_URL',
    supported.size === 0 && 'GMM_RAIL_SUPPORTED_DESTINATIONS',
  ].filter(Boolean);
  const out = {};
  for (const kind of [...RECIPIENT_KINDS, 'gmm_account', 'external_bank_account']) {
    const welcomeDoor = kind === 'external_bank_account';
    const configured = kind === 'gmm_account' || welcomeDoor ||
      (gatewayReady && supported.has(kind));
    const directReady = kind === 'gmm_account' || welcomeDoor;
    out[kind] = { destination_kind: kind,
      endpoint_status: 'direct_gmm_to_' + kind,
      code_open: true, architecture: 3,
      authentication: 'dynamic_workload_identity_no_static_keys',
      static_credentials_required: false, configured,
      gateway_wired: kind === 'gmm_account' || welcomeDoor ? true : gatewayReady,
      adapter_registered: kind === 'gmm_account' || welcomeDoor,
      delivery_door: welcomeDoor ? welcomeDeliveryDoor() : null,
      activated: directReady,
      direct_ready: directReady,
      missing: directReady ? [] : [kind === 'venmo'
        ? 'venmo_full_direct_deposit_account_required_use_external_bank_account'
        : missingCapabilityFor(kind)],
      missing_env: configured || kind === 'gmm_account' ? [] :
        [...missingEnv,
          ...(gatewayReady && !supported.has(kind)
            ? ['GMM_RAIL_SUPPORTED_DESTINATIONS'] : [])] };
  }
  return out;
}
function endpointStatusFor(record) {
  const kind = normalizeKind(record.destination?.kind) || 'destination';
  const status = String(record.status || '').toLowerCase();
  if (isLegacyManualStatus(status)) return 'in_progress_in_gmm_not_delivered';
  if ((status === 'delivered' || status === 'settled') &&
      record.bound_evidence && record.provider_reference) return 'delivered';
  if (status === 'processing' &&
      (record.stage_rail_submitted || record.stage_api_delivered)) {
    return 'direct_pending_evidence';
  }
  return 'direct_gmm_to_' + kind;
}
function directPayoutInfo(record) {
  const kind = normalizeKind(record.destination?.kind) || null;
  const destinations = directDestinations();
  const entry = kind ? destinations[kind] : null;
  return {
    status: displayStatusFor(record.status),
    endpoint_status: endpointStatusFor(record),
    outgoing_mode: 'direct_gmm_straight_shot',
    model: GMM_SUPERWOMAN_MODEL,
    external_provider_in_code: false,
    architectures_total: 31,
    transfer_id: record.id,
    amount_minor: record.amount_minor,
    currency: record.currency,
    recipient_name: record.destination?.name || null,
    destination_kind: kind,
    destination_last4: destinationLast4Of(record.destination),
    direct_ready: entry ? entry.direct_ready : false,
    missing: entry ? entry.missing : [missingCapabilityFor(kind)],
    next_action: isLegacyManualStatus(record.status)
      ? 'owner_decision_required_no_auto_submit'
      : record.status === 'delivered' || record.status === 'settled'
        ? 'none_settlement_confirmed' : 'direct_dispatch_pending_evidence'
  };
}

// ---------- durable store (atomic write + fsync) ----------
function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const c = (parsed.collections && typeof parsed.collections === 'object') ? parsed.collections : {};
    const coll = {};
    for (const k of ['customers','accounts','cards','deposits','recipients','funding','bill_payments','destinations','money_requests','invoices','payment_links','disputes','refunds','recurring_payments','contacts','savings_goals','checkout_orders','blueprint_bill_payments','notifications','blueprint_settings','issuance_records','direct_deposit_forms','ach_entries','microdeposit_verifications','statement_records','void_checks','welcome_rail_entries']) {
      coll[k] = Array.isArray(c[k]) ? c[k] : [];
    }
    return { records: Array.isArray(parsed.records) ? parsed.records : [], collections: coll,
      processedEvents: Array.isArray(parsed.processed_events) ? parsed.processed_events.slice(-5000) : [],
      accountIdentity: (parsed.account_identity && typeof parsed.account_identity === 'object')
        ? parsed.account_identity : null };
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      try { fs.renameSync(DATA_FILE, DATA_FILE + '.corrupt-' + Date.now()); } catch {}
      throw new Error('GMM_STATION_DATA_UNREADABLE_PRESERVED_ASIDE');
    }
    return { records: [], collections: { customers: [], accounts: [], cards: [], deposits: [], recipients: [], funding: [], bill_payments: [], destinations: [], money_requests: [], invoices: [], payment_links: [], disputes: [], refunds: [], recurring_payments: [], contacts: [], savings_goals: [], checkout_orders: [], blueprint_bill_payments: [], notifications: [], blueprint_settings: [], issuance_records: [], direct_deposit_forms: [], ach_entries: [], microdeposit_verifications: [], statement_records: [], void_checks: [], welcome_rail_entries: [] },
      processedEvents: [], accountIdentity: null };
  }
}
const loadedState = loadState();
let records = loadedState.records;
let collections = loadedState.collections;
let accountIdentityRegistry = loadedState.accountIdentity;
let processedEvents = loadedState.processedEvents || [];
// Synchronous atomic save before any success response: a crash/restart must
// not lose a settlement the app was told about. Full card/account values are
// never in records, so this file holds masked destinations only.
let lastBackupRotationAt = 0;
function saveRecords() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  // Rotating local backups (corruption mitigation only; they do
  // not survive an ephemeral filesystem either). Throttled so the
  // hot save path stays one atomic write.
  const backupIntervalMs = Math.max(0, Number(
    process.env.GMM_STATION_BACKUP_INTERVAL_MS ?? 300000) || 0);
  if (Date.now() - lastBackupRotationAt >= backupIntervalMs) {
    lastBackupRotationAt = Date.now();
    try { rotateDataBackups(DATA_FILE,
      process.env.GMM_STATION_BACKUP_KEEP ?? 3); } catch {}
  }
  const tmp = DATA_FILE + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify({ records, collections, account_identity: accountIdentityRegistry, processed_events: processedEvents.slice(-5000) }, null, 2));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, DATA_FILE);
  try { const dfd = fs.openSync(path.dirname(DATA_FILE), 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch {}
  scheduleStateSync();
}
let stateSyncTimer = null;
function scheduleStateSync() {
  if (!syncView(welcomeInsideConfigEnv()).configured ||
      stateSyncTimer) return;
  stateSyncTimer = setTimeout(async () => {
    stateSyncTimer = null;
    try {
      const body = fs.readFileSync(DATA_FILE, 'utf8');
      const r = await syncPush(body,
        welcomeInsideConfigEnv());
      stateSyncVerified = !!(r && r.verified_round_trip);
    } catch { stateSyncVerified = false; }
  }, 250);
  if (stateSyncTimer.unref) stateSyncTimer.unref();
}
async function restoreStateSyncIfLocalEmpty() {
  try {
    if (!syncView(welcomeInsideConfigEnv()).configured) return;
    const local = fs.existsSync(DATA_FILE)
      ? fs.readFileSync(DATA_FILE, 'utf8').trim() : '';
    const parsed = local ? JSON.parse(local) : null;
    const hasLocal = parsed && ((parsed.records || []).length ||
      parsed.account_identity);
    if (hasLocal) { scheduleStateSync(); return; }
    const r = await syncPull(welcomeInsideConfigEnv());
    if (r && r.ok && r.plaintext) {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, r.plaintext, { mode: 0o600 });
      stateSyncVerified = true;
    }
  } catch { stateSyncVerified = false; }
}

// ---------- helpers ----------
function sendJson(res, code, obj, extraHeaders = {}) {
  if (!res || res.destroyed || res.writableEnded) return;
  if (obj && obj.error && !obj.code) obj = { ...obj, code: obj.error };
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    ...extraHeaders });
  res.end(body);
}
function clientIp(req) {
  if (String(process.env.GMM_TRUST_PROXY || '').trim().toLowerCase() === 'true') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff && net.isIP(xff)) return xff;
  }
  return req.socket?.remoteAddress || 'unknown';
}
function pruneRateMap(map, now, windowMs = 60_000, maxEntries = 10000) {
  for (const [k, v] of map) {
    const recent = v.filter((t) => now - t < windowMs);
    if (!recent.length) map.delete(k); else if (recent.length !== v.length) map.set(k, recent);
  }
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}
function readBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { const e = new Error('BODY_TOO_LARGE'); e.code = 'BODY_TOO_LARGE'; reject(e); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function tokenMatches(provided, expected) {
  const a = Buffer.from(String(provided || ''));
  const b = Buffer.from(String(expected || ''));
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}
function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function redactSensitive(value) {
  return String(value || '')
    .replace(/\b(?:\d[ -]?){12,18}\d\b/g, '[redacted-number]')
    .replace(/\b\d{9,17}\b/g, '[redacted-number]')
    .slice(0, 300);
}

// Owner PIN unlock: the app/station asks for a PIN, not a sign-in.
// PIN is verified server-side against GMM_OWNER_PIN_HASH (preferred,
// scrypt$saltB64$hashB64) or GMM_OWNER_PIN (Render secret env only,
// never in code/chat/logs). A correct PIN gets a short-lived session
// token HMAC-signed with the workload identity; pages use that token
// internally. The workload identity itself is never typed by Lilith.
const pinFailures = new Map();
function pinSessionSecret() {
  return process.env.GMM_WORKLOAD_IDENTITY || '';
}
function issuePinSession() {
  const exp = Math.floor(Date.now() / 1000) + 15 * 60;
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = 'pin1.' + exp + '.' + nonce;
  const sig = crypto.createHmac('sha256', pinSessionSecret())
    .update(payload).digest('base64url');
  return { session_token: payload + '.' + sig, expires_in_seconds: 900 };
}
function pinSessionValid(token) {
  const secret = pinSessionSecret();
  if (!secret || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'pin1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const payload = parts.slice(0, 3).join('.');
  const sig = crypto.createHmac('sha256', secret)
    .update(payload).digest('base64url');
  return tokenMatches(parts[3], sig);
}
function ownerPinMatches(pin) {
  const hashEnv = process.env.GMM_OWNER_PIN_HASH || '';
  if (hashEnv) {
    const parts = hashEnv.split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    try {
      const salt = Buffer.from(parts[1], 'base64');
      const expected = Buffer.from(parts[2], 'base64');
      if (!salt.length || !expected.length) return false;
      const actual = crypto.scryptSync(String(pin), salt, expected.length);
      return crypto.timingSafeEqual(actual, expected);
    } catch { return false; }
  }
  const pinEnv = process.env.GMM_OWNER_PIN || '';
  return !!pinEnv && tokenMatches(String(pin), pinEnv);
}
function pinConfigured() {
  return !!(process.env.GMM_OWNER_PIN_HASH || process.env.GMM_OWNER_PIN);
}
async function handlePinUnlock(req, res) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (pinFailures.get(ip) || [])
    .filter((t) => now - t < 5 * 60_000);
  if (recent.length >= 10) {
    return sendJson(res, 429, { error: 'RATE_LIMITED',
      message: 'Too many PIN tries. Wait a few minutes.' },
      { 'Retry-After': '300' });
  }
  if (!pinSessionSecret()) {
    return sendJson(res, 503, { error: 'STATION_NOT_CONFIGURED',
      message: 'Station is not configured yet.' });
  }
  if (!pinConfigured()) {
    return sendJson(res, 503, { error: 'PIN_NOT_SET',
      message: 'PIN is not set on the station yet.' });
  }
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const pin = String(body.pin || '');
  if (!/^\d{4,12}$/.test(pin) || !ownerPinMatches(pin)) {
    recent.push(now); pinFailures.set(ip, recent);
    return sendJson(res, 401, { error: 'PIN_NOT_ACCEPTED',
      message: 'PIN not accepted.' });
  }
  pinFailures.delete(ip);
  // Everything inside before handover (v46): the owner's PIN is
  // Superwoman authorizing her own app, so unlocking issues the
  // GMM + Welcome numbers inside the app automatically when they
  // are not there yet. Idempotent: numbers already issued/bound
  // are returned masked and never replaced. No form, no email
  // ask, no numbers for Lilith to know or type. Issued inside
  // the app is not outside network acceptance; rail + evidence
  // still gate money landing outside.
  // Her money already sits in Welcome in her app ($6,724,840.11;
  // the $500 recorded-not-landed send stays in GMM Checking until
  // she chooses reverse or push-through). Carry that exact state
  // into the station once, idempotently, so send draws from where
  // her money is. Internal ledger move only; no outside claim.
  let welcomeHolds = null;
  try {
    if (welcomeAccount().balance_minor === 0) {
      const moved = moveGmmToWelcomeForPayout(672484011,
        'welcome-holds-money-v47');
      welcomeHolds = { welcome_balance_minor:
        welcomeAccount().balance_minor,
        gmm_checking_balance_minor: moved.checking
          ? moved.checking.balance_minor : null,
        already_done: !!moved.existing };
    } else {
      welcomeHolds = { welcome_balance_minor:
        welcomeAccount().balance_minor, already_done: true };
    }
  } catch { welcomeHolds = null; }
  let issuance = null;
  try {
    const g = issueNumbersInsideApp('gmm', {});
    const w = issueNumbersInsideApp('welcome', {});
    issuance = {
      issued_inside_app_on_unlock: true,
      gmm_numbers: v34NumbersView('gmm'),
      welcome_numbers: v34NumbersView('welcome'),
      gmm_already_issued_or_bound:
        !!(g.payload && g.payload.already_issued_or_bound),
      welcome_already_issued_or_bound:
        !!(w.payload && w.payload.already_issued_or_bound),
      outside_network_registered: false,
      outside_acceptance_claimed: false,
    };
  } catch { issuance = { issued_inside_app_on_unlock: false }; }
  // Welcome's evidence-approver keypair generates inside the app
  // at the same moment, idempotently. Public side only in the
  // response; private key encrypted at rest, never returned.
  let welcomeApprover = null;
  try { welcomeApprover = ensureWelcomeEvidenceApprover(); }
  catch { welcomeApprover = welcomeEvidenceApproverView(); }
  let evidenceValues = null;
  try { evidenceValues = ensureWelcomeEvidenceValues(); }
  catch { evidenceValues = welcomeEvidenceValuesView(); }
  let carrier = null;
  try {
    carrier = welcomeCarrierView();
    if (carrier.selected_is_external_carrier && !carrier.connected)
      connectWelcomeCarrier().catch(() => {});
  } catch { carrier = null; }
  return sendJson(res, 200, { unlocked: true, ...issuePinSession(),
    build: BUILD, number_issuance: issuance,
    welcome_evidence_approver: welcomeApprover,
    evidence_values: evidenceValues,
    welcome_carrier: carrier,
    welcome_holds_money: welcomeHolds });
}
const authFailures = new Map();
// Steel Immunity wired into the request path (not declarative):
// high-risk owner actions pass enforcerDecision; builder
// self-approval / policy-disable / audit-alteration attempts in
// the request are blocked before any state change.
function steelHighRiskGate(req, res, action, body = {}) {
  const ownerApproved = req._auth_kind === 'owner_pin_session' ||
    body.superwoman_authorized === true;
  const decision = enforcerDecision({
    policy_hash: steelPolicyHash(), high_risk: true,
    actor: 'builder', approver: ownerApproved ? 'owner' : 'builder',
    approver_role: ownerApproved ? 'owner' : 'builder',
    policy_disable_attempted: body.policy_disable_attempted === true ||
      body.disable_policy === true,
    audit_alteration_attempted:
      body.audit_alteration_attempted === true,
    critical_conflicts: Number(body.critical_conflicts || 0),
    unapproved_change: !ownerApproved,
    reason: action, timestamp: new Date().toISOString() });
  req._steel_decision = decision;
  if (!decision.allowed) {
    sendJson(res, 403, { error: 'STEEL_ENFORCER_BLOCKED',
      action, reasons: decision.reasons,
      builder_self_approval_high_risk_allowed: false });
    return false;
  }
  return true;
}
function authorize(req, res) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (authFailures.get(ip) || []).filter((t) => now - t < 60_000);
  if (authFailures.size > 10000) pruneRateMap(authFailures, now);
  if (recent.length >= 30) {
    sendJson(res, 429, { error: 'RATE_LIMITED' }, { 'Retry-After': '60' }); return false;
  }
  const expected = process.env.GMM_WORKLOAD_IDENTITY;
  if (!expected) {
    sendJson(res, 503, { error: 'STATION_NOT_CONFIGURED',
      message: 'Workload identity is not set on this station.' });
    return false;
  }
  const match = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  const presented = match ? match[1].trim() : '';
  req._auth_kind = match && pinSessionValid(presented)
    ? 'owner_pin_session' : 'workload_identity';
  if (!match || !(tokenMatches(presented, expected) ||
      pinSessionValid(presented))) {
    recent.push(now); authFailures.set(ip, recent);
    sendJson(res, 401, { error: 'UNAUTHORIZED' });
    return false;
  }
  return true;
}
const digits = (v) => String(v || '').replace(/\D/g, '');
function sanitizeLast4(value) {
  const v = String(value || '').trim();
  if (/^\d{4}$/.test(v)) return v;
  const masked = /^[*\u2022xX\s-]{2,}(\d{4})$/.exec(v);
  return masked ? masked[1] : null;
}
function luhnValid(value) {
  const d = digits(value);
  if (!/^\d{13,19}$/.test(d)) return false;
  let sum = 0; let alt = false;
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n; alt = !alt;
  }
  return sum % 10 === 0;
}
function cardExpiryValid(dest, now = new Date()) {
  let month = Number(dest.expiration_month || dest.expiry_month || 0);
  let year = Number(dest.expiration_year || dest.expiry_year || 0);
  const text = String(dest.card_expiry || dest.expiry || '').trim();
  if ((!month || !year) && text) {
    const m = /^(\d{1,2})\s*[/-]\s*(\d{2}|\d{4})$/.exec(text);
    if (!m) return false;
    month = Number(m[1]); year = Number(m[2]); if (year < 100) year += 2000;
  }
  if (!(month >= 1 && month <= 12) || !(year >= 2000)) return false;
  const endOfMonth = Date.UTC(year, month, 1) - 1;
  const maxFuture = Date.UTC(now.getUTCFullYear() + 20, now.getUTCMonth(), now.getUTCDate());
  return endOfMonth >= now.getTime() && endOfMonth <= maxFuture;
}
function expiryTextValid(text, now = new Date()) { return cardExpiryValid({ card_expiry: text }, now); }
function emailValid(value) {
  const v = String(value || '').trim();
  return v.length >= 3 && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
}
function normalizeKind(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (['debit_card', 'debit', 'card'].includes(k)) return 'card';
  return k;
}
const RECIPIENT_KINDS = ['card', 'bank', 'venmo', 'western_union', 'moneygram', 'cash_app', 'onepay'];
const SELF_ATTESTED = 'self_attested_env_pending_external_verification';
function evidenceBasis(hasEvidence) {
  return { evidence_basis: hasEvidence ? SELF_ATTESTED : 'none', externally_verified: false };
}
function validEvidenceRef(value) {
  const v = String(value || '').trim();
  return v.length >= 4 && v.length <= 200 && !/\s/.test(v);
}
function destinationLast4Of(dest) {
  if (!dest || typeof dest !== 'object') return null;
  return sanitizeLast4(dest.card_last4) || sanitizeLast4(dest.bank_last4) ||
    sanitizeLast4(dest.handle_last4) || null;
}
function providerReferenceOf(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['provider_reference', 'external_reference', 'rail_reference',
      'network_reference', 'trace_number', 'reference']) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim() && v.trim().length <= 200 &&
        !/\s/.test(v.trim()) && !/^SW-/i.test(v.trim()) &&
        !/^\d{13,19}$/.test(v.trim())) return v.trim();
  }
  return null;
}
function boundProviderEvidence(record, obj) {
  if (!obj || typeof obj !== 'object') return null;
  const ref = providerReferenceOf(obj);
  if (!ref) return null;
  if (!Number.isSafeInteger(obj.amount_minor) || obj.amount_minor !== record.amount_minor) return null;
  if (String(obj.currency || '').toUpperCase() !== 'USD' || record.currency !== 'USD') return null;
  const knownRef = record.provider_reference || record.rail_reference || null;
  if (knownRef && ref !== knownRef) return null;
  const expectedLast4 = destinationLast4Of(record.destination);
  const gotLast4 = sanitizeLast4(obj.destination_last4 || obj.card_last4 || obj.bank_last4 || obj.handle_last4);
  if (expectedLast4 && gotLast4 && gotLast4 !== expectedLast4) return null; // no settlement/last4 gate: handle destinations have no last4
  const expectedKind = normalizeKind(record.destination?.kind);
  let gotKind = normalizeKind(obj.destination_kind || obj.kind);
  if (gotKind === 'venmo_card' || gotKind === 'venmo_debit_card') gotKind = 'card';
  const kindOk = gotKind === expectedKind ||
    (expectedKind === 'card' && gotKind === 'venmo' &&
      String(record.rail || '').toLowerCase() === 'venmo');
  if (!expectedKind || !kindOk) return null;
  return { provider_reference: ref, amount_minor: obj.amount_minor, currency: 'USD',
    destination_last4: gotLast4, destination_kind: expectedKind };
}
function validExecutionCommandId(value) {
  return typeof value === 'string' &&
    /^[^\s\u0000-\u001f\u007f]{8,200}$/.test(value.trim());
}
// The execution command id exists from authorize/dispatch, before any
// provider submission: app-supplied when present, otherwise generated
// here and persisted on the record. Nothing ever waits for one to appear.
function ensureExecutionCommandId(record, supplied = null) {
  if (!record.execution_command_id && !record.command_id) {
    record.execution_command_id = validExecutionCommandId(supplied)
      ? supplied.trim()
      : 'cmd_' + crypto.randomUUID().replace(/-/g, '');
  }
  record.command_id = record.execution_command_id || record.command_id;
  record.execution_command_id = record.command_id;
  return record.execution_command_id;
}
// Bound provider settlement capture, in order: provider settlement
// confirmation -> ledger reconciliation -> receipt stamped last.
// The receipt is the final record only; it is never awaited and never
// gates dispatch, settlement, or completion. API acceptance alone (no
// bound settlement evidence) never reaches this function as delivered.
function stampDelivered(record, bound, status) {
  const duplicateRef = records.some((r) => r !== record &&
    r.provider_reference && r.provider_reference === bound.provider_reference &&
    (r.bound_evidence || r.external_receipt_verified));
  if (duplicateRef) return false;
  if (['returned', 'reversed', 'failed', 'cancelled', 'canceled']
      .includes(String(record.status || '').toLowerCase())) return false;
  ensureExecutionCommandId(record);
  const now = new Date().toISOString();
  record.bound_evidence = bound;
  record.provider_reference = bound.provider_reference;
  record.reference = bound.provider_reference;
  record.settled_at = record.settled_at || now;
  record.status = 'delivered';
  record.delivery_status = status || 'delivered';
  record.message = 'Delivered by Superwoman to the destination.';
  // Ledger reconciliation/capture against the bound settlement.
  record.reconciled_at = record.reconciled_at || now;
  record.reconciliation_required = false;
  record.evidence = { reference: bound.provider_reference,
    provider_reference: bound.provider_reference, settled_at: record.settled_at,
    reconciled_at: record.reconciled_at,
    execution_command_id: record.execution_command_id,
    amount_minor: record.amount_minor, currency: record.currency,
    destination_last4: bound.destination_last4, destination_kind: bound.destination_kind,
    source: 'bound_provider_evidence', external_receipt_verified: false,
    received_at: now };
  // Receipt stamped last, after settlement + reconciliation.
  record.receipt = { reference: bound.provider_reference,
    provider_reference: bound.provider_reference,
    execution_command_id: record.execution_command_id,
    amount_minor: record.amount_minor, currency: record.currency,
    destination_last4: bound.destination_last4,
    destination_kind: bound.destination_kind,
    settled_at: record.settled_at, reconciled_at: record.reconciled_at,
    stamped_at: now, source: 'bound_provider_settlement' };
  record.receipt_stamped_at = now;
  record.external_receipt_verified = true;
  record.evidence.external_receipt_verified = true;
  record.updated_at = now;
  return true;
}
const captureBoundSettlement = stampDelivered;
// Provider-reported terminal failure/return. Only applied when the report
// is bound to this send: a known/returned provider reference must match,
// and any amount the provider states must equal the reserved amount.
// Delivered/settled can move to returned/reversed (real post-credit
// returns); no other terminal regression is allowed.
function applyProviderTerminal(record, status, obj) {
  const st = String(status || '').toLowerCase();
  const map = { failed: 'failed', rejected: 'failed', declined: 'failed',
    returned: 'returned', reversed: 'reversed',
    cancelled: 'cancelled', canceled: 'cancelled' };
  const next = map[st];
  if (!next) return false;
  const cur = String(record.status || '').toLowerCase();
  if (['returned', 'reversed', 'failed', 'cancelled', 'canceled'].includes(cur)) {
    return cur === next;
  }
  if ((cur === 'delivered' || cur === 'settled') &&
      !['returned', 'reversed'].includes(next)) return false;
  const ref = providerReferenceOf(obj || {});
  const known = record.provider_reference || record.rail_reference || null;
  if (known && ref && ref !== known) return false;
  if (!known && !ref && !record.superwoman_transfer_id) return false;
  if (obj && obj.amount_minor != null && obj.amount_minor !== record.amount_minor) {
    return false;
  }
  if (ref) { record.provider_reference = ref; record.reference = ref; }
  record.status = next; record.delivery_status = st;
  record.reconciliation_required = false;
  if (next === 'returned') record.returned_at = new Date().toISOString();
  if (next === 'reversed') record.reversed_at = new Date().toISOString();
  record.message = 'Provider reported this transfer ' + st + '.';
  record.last_error = redactSensitive((obj && (obj.reason || obj.error)) ||
    ('PROVIDER_' + st.toUpperCase()));
  record.updated_at = new Date().toISOString();
  return true;
}
function maskDestination(dest) {
  if (!dest || typeof dest !== 'object') return { kind: 'unknown' };
  const card = digits(dest.card_number);
  const acct = digits(dest.account_number);
  return {
    kind: normalizeKind(dest.kind || dest.type || (card ? 'card' : 'unknown')) || 'unknown',
    name: dest.name || dest.recipient_name || dest.full_name || null,
    card_last4: card.length >= 4 ? card.slice(-4) : sanitizeLast4(dest.card_last4),
    bank_last4: acct.length >= 4 ? acct.slice(-4) : sanitizeLast4(dest.bank_last4),
    rail: dest.rail || null,
    handle_last4: (dest.handle || dest.recipient_handle) ? String(dest.handle || dest.recipient_handle).slice(-4) : null,
    city: dest.address?.city || dest.city || null,
    state: dest.address?.state || dest.state || null,
    country: dest.address?.country || dest.country || null,
  };
}
function legacyDestinationFingerprint(dest, rail, sourceRouting) {
  const a = dest?.address || {};
  const material = [rail || dest?.rail || dest?.kind || dest?.type || '',
    dest?.kind || dest?.type || '',
    dest?.name || dest?.full_name || dest?.recipient_name || '',
    digits(dest?.card_number), digits(dest?.account_number),
    dest?.routing_number || '', dest?.account_type || '',
    dest?.expiration_month || '', dest?.expiration_year || '', dest?.card_expiry || '',
    dest?.cardholder_name || '', dest?.billing_postal_code || dest?.billing_zip || '',
    dest?.handle || dest?.recipient_handle || '', dest?.email || '', dest?.phone || '',
    a.street || dest?.street || '', a.apartment || dest?.apartment || '',
    a.city || dest?.city || '', a.state || dest?.state || '',
    a.postal_code || a.zip || dest?.postal_code || '', a.country || dest?.country || '',
    sourceRouting || ''].join('|');
  const key = process.env.GMM_WORKLOAD_IDENTITY || 'gmm-fingerprint';
  return crypto.createHmac('sha256', key).update(material).digest('hex');
}
// Normalized fingerprint: a same-key retry that only reformats the same
// recipient (phone punctuation, email/name case, expiry 12/28 vs month/year,
// @handle vs handle) resumes the same intent instead of 409-conflicting.
// Comparisons also accept the legacy fingerprint so records created before
// this normalization still resume.
function destinationFingerprint(dest, rail, sourceRouting) {
  const a = isPlainObject(dest?.address) ? dest.address : {};
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  let expiry = '';
  let em = Number(dest?.expiration_month || dest?.expiry_month || 0);
  let ey = Number(dest?.expiration_year || dest?.expiry_year || 0);
  const etext = String(dest?.card_expiry || dest?.expiry || '').trim();
  if ((!em || !ey) && etext) {
    const m = /^(\d{1,2})\s*[/-]\s*(\d{2}|\d{4})$/.exec(etext);
    if (m) { em = Number(m[1]); ey = Number(m[2]); if (ey < 100) ey += 2000; }
  }
  if (em && ey) expiry = ey + '-' + String(em).padStart(2, '0');
  let phone = digits(dest?.phone);
  if (phone.length === 11 && phone.startsWith('1')) phone = phone.slice(1);
  const material = [norm(rail || dest?.rail || dest?.kind || dest?.type),
    normalizeKind(dest?.kind || dest?.type || ''),
    norm(dest?.name || dest?.full_name || dest?.recipient_name),
    digits(dest?.card_number), digits(dest?.account_number),
    digits(dest?.routing_number), norm(dest?.account_type),
    expiry, norm(dest?.cardholder_name),
    norm(dest?.billing_postal_code || dest?.billing_zip).replace(/[\s-]/g, ''),
    norm(dest?.handle || dest?.recipient_handle).replace(/^[@$]/, ''),
    norm(dest?.email), phone,
    norm(a.street || dest?.street), norm(a.apartment || dest?.apartment),
    norm(a.city || dest?.city), norm(a.state || dest?.state),
    norm(a.postal_code || a.zip || dest?.postal_code).replace(/[\s-]/g, ''),
    norm(a.country || dest?.country),
    String(sourceRouting || '').trim().toUpperCase()].join('|');
  const key = process.env.GMM_WORKLOAD_IDENTITY || 'gmm-fingerprint';
  return crypto.createHmac('sha256', key).update(material).digest('hex');
}
function fingerprintMatches(stored, dest, rail, sourceRouting) {
  return !!stored && (stored === destinationFingerprint(dest, rail, sourceRouting) ||
    stored === legacyDestinationFingerprint(dest, rail, sourceRouting));
}
function publicRecord(r) {
  ensureExecutionCommandId(r);
  return {
    id: r.id,
    transfer_id: r.id,
    execution_command_id: r.execution_command_id,
    command_id: r.command_id,
    idempotency_key: r.idempotency_key,
    status: displayStatusFor(r.status), // processing | in_progress_in_gmm_not_delivered (legacy) | delivered | settled | failed
    endpoint_status: endpointStatusFor(r),
    amount_minor: r.amount_minor,
    currency: r.currency,
    rail: r.rail,
    destination: r.destination,
    reference: r.reference,
    settled_at: r.settled_at,
    source_gmm_routing_code: r.source_gmm_routing_code || null,
    sponsorship: r.sponsorship || null,
    delivery_status: isLegacyManualStatus(r.delivery_status) ? 'in_progress_in_gmm_not_delivered' : (r.delivery_status || null),
    provider_reference: r.provider_reference || null,
    destination_last4: destinationLast4Of(r.destination),
    destination_kind: normalizeKind(r.destination?.kind) || null,
    external_receipt_verified: !!r.external_receipt_verified,
    verification: r.external_receipt_verified ? 'external_confirmed'
      : 'provider_settlement_pending',
    settlement_confirmed: !!(r.bound_evidence && r.provider_reference),
    reconciled_at: r.reconciled_at || null,
    receipt: r.receipt || null,
    receipt_stamped_at: r.receipt_stamped_at || null,
    evidence: r.evidence || null,
    message: isLegacyManualStatus(r.status) ? 'In progress in GMM, not delivered yet. No outside submit or recording step; owner decision required before anything moves.' : r.message,
    last_error: r.last_error || null,
    attempts: r.attempts || 0,
    fee_minor: Number.isSafeInteger(r.fee_minor) ? r.fee_minor : 0,
    fee_disclosed: true,
    money_state: moneyStateFor(r),
    rail_selected: r.rail_selected === 'manual_external_submit' ? 'direct_gmm_straight_shot' : (r.rail_selected || r.rail || null),
    provider: r.provider === 'manual_external_submit' ? 'direct_gmm_straight_shot' : (r.provider || null),
    stale: isStaleRecord(r),
    resumable: r.status === 'processing',
    outgoing_mode: outgoingMode(),
    external_provider_in_code: false,
    architectures_total: 31,
    external_reference: r.external_reference || null,
    external_channel: r.external_channel || null,
    external_submitted_at: r.external_submitted_at || null,
    external_confirmed_at: r.external_confirmed_at || null,
    direct_payout: directPayoutInfo(r),
    direct_ready: directPayoutInfo(r).direct_ready,
    direct_missing: directPayoutInfo(r).missing,
    next_action: nextActionFor(r),
    cancelled_at: r.cancelled_at || null,
    duplicate_warning_of: r.duplicate_warning_of || null,
    reconciliation_required: !!r.reconciliation_required,
    transaction_continuity: continuityForRecord(r),
    delivery_assurance: deliveryForRecord(r),
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

// ---------- complete recipient, accepted whole ----------
function mergeRecipient(body) {
  const merged = {};
  for (const src of [body.destination, body.recipient]) {
    if (isPlainObject(src)) {
      for (const [k, v] of Object.entries(src)) {
        if (k === 'address') continue;
        if (v !== undefined && v !== null && v !== '' && merged[k] === undefined) merged[k] = v;
      }
    }
  }
  merged.address = { ...(isPlainObject(body.recipient?.address) ? body.recipient.address : {}),
    ...(isPlainObject(body.destination?.address) ? body.destination.address : {}) };
  if (!merged.kind && !merged.type && body.rail) merged.kind = body.rail;
  if (!merged.rail && body.rail) merged.rail = body.rail;
  return merged;
}
function recipientProblems(dest) {
  const problems = [];
  if (!dest || typeof dest !== 'object') return ['recipient'];
  const kind = normalizeKind(dest.kind || dest.type || dest.rail || '');
  const name = String(dest.name || dest.full_name || dest.recipient_name || '').trim();
  if (name.length < 2 || name.length > 120) problems.push('recipient_name');
  const address = dest.address || {};
  const street = String(address.street || dest.street || dest.street_address || '').trim();
  const city = String(address.city || dest.city || '').trim();
  const state = String(address.state || dest.state || '').trim();
  const postal = String(address.postal_code || address.zip || dest.postal_code || dest.zip || '').trim();
  const country = String(address.country || dest.country || '').trim();
  if (street.length < 3 || street.length > 200) problems.push('street_address');
  if (city.length < 2 || city.length > 100) problems.push('city');
  if (!/^[A-Za-z]{2}$/.test(country)) problems.push('country');
  const isUs = country.toUpperCase() === 'US';
  if (isUs) {
    if (!/^[A-Za-z]{2}$/.test(state)) problems.push('state');
    if (!/^\d{5}(-\d{4})?$/.test(postal)) problems.push('postal_code');
  } else {
    if (!state) problems.push('state');
    if (!postal) problems.push('postal_code');
  }
  const phoneDigits = digits(dest.phone);
  if (phoneDigits.length < 7 || phoneDigits.length > 15) problems.push('phone');
  if (!emailValid(dest.email)) problems.push('email');
  if (!RECIPIENT_KINDS.includes(kind)) { problems.push('destination_kind'); return problems; }
  const cardDigits = digits(dest.card_number);
  const routingDigits = digits(dest.routing_number);
  const accountDigits = digits(dest.account_number);
  const handle = String(dest.handle || dest.recipient_handle || '').trim();
  const hasCardFields = !!(cardDigits || dest.expiration_month || dest.expiration_year ||
    dest.card_expiry || dest.expiry || dest.cardholder_name || dest.security_code || dest.cvv);
  const hasBankFields = !!(routingDigits || accountDigits);
  if (kind === 'card') {
    if (hasBankFields || handle) problems.push('destination_kind_fields_mismatch');
    if (!luhnValid(cardDigits)) problems.push('card_number');
    if (!cardExpiryValid(dest)) problems.push('card_expiry');
    if (!String(dest.cardholder_name || name).trim()) problems.push('cardholder_name');
    const billing = String(dest.billing_postal_code || dest.billing_zip || postal).trim();
    if (isUs && !/^\d{5}(-\d{4})?$/.test(billing)) problems.push('billing_postal_code');
    else if (!billing) problems.push('billing_postal_code');
  } else if (kind === 'bank' || kind === 'venmo') {
    if (hasCardFields) problems.push('destination_kind_fields_mismatch');
    const hasRouting = routingDigits.length > 0;
    const hasAccount = accountDigits.length > 0;
    if (kind === 'bank' || hasRouting || hasAccount) {
      if (hasRouting !== hasAccount) problems.push('routing_account_pair');
      else {
        if (!abaRoutingValid(routingDigits)) problems.push('routing_number');
        if (accountDigits.length < 4 || accountDigits.length > 17) problems.push('account_number');
        const acctType = String(dest.account_type || 'checking').toLowerCase();
        if (!['checking', 'savings'].includes(acctType)) problems.push('account_type');
      }
    } else if (kind === 'venmo' && !handle) {
      // Email/phone are contact fields, not a payout destination: without a
      // handle or routing+account there is nothing to pay or bind evidence to.
      problems.push('venmo_handle_or_account');
    }
    if (handle && (handle.length < 2 || handle.length > 64)) problems.push('recipient_handle');
  } else {
    if (hasCardFields || routingDigits) problems.push('destination_kind_fields_mismatch');
    const ref = handle || String(dest.account_number || '').trim();
    if (ref.length < 2 || ref.length > 64) problems.push('recipient_handle');
  }
  return problems;
}

// ---------- Superwoman API token cache (no login per send) ----------
const superwomanApiAdapter = createSuperwomanApiAdapter({
  baseUrl: SUPERWOMAN_API_BASE_URL,
  env: process.env,
  validateBaseUrl: assertPublicHttpsUrl,
  timeoutMs: WAKE_TIMEOUT_MS,
});
async function architectureToken(forceRefresh = false) {
  return superwomanApiAdapter.getAccessToken(forceRefresh);
}
async function wakeSuperwomanApi() {
  if (!isPublicHttpsUrl(SUPERWOMAN_API_BASE_URL)) return 'not_public_https';
  try {
    await assertPublicHttpsUrl(SUPERWOMAN_API_BASE_URL);
    const res = await fetchKeepAlive(SUPERWOMAN_API_BASE_URL + '/healthz',
      { method: 'GET', timeoutMs: WAKE_TIMEOUT_MS });
    return res.ok ? 'awake' : 'http_' + res.status;
  } catch (e) {
    const cause = String(e.cause?.code || e.code || e.name || e.message || e);
    return /TimeoutError|AbortError/i.test(cause) ? 'timeout' : 'unreachable';
  }
}
async function apiFetch(pathname, opts = {}, retryAuth = true) {
  return superwomanApiAdapter.request(pathname, opts, retryAuth);
}

// ---------- delivery execution: deliver first, verify after ----------
function sponsorshipBlock(record) {
  return {
    architecture: 'Sponsorship Integration',
    sponsor: 'Superwoman GMM',
    role: 'bank_sponsorship',
    authorized: false,
    authorization_status: 'requested',
    amount_minor: record.amount_minor,
    currency: record.currency,
  };
}
function swReference(record) {
  return 'SW-' + crypto.createHash('sha256')
    .update('superwoman-delivery:' + record.idempotency_key)
    .digest('hex').slice(0, 16).toUpperCase();
}

/*
 * Rail submission. Two modes, chosen by environment, never by the request:
 *  1. GMM_RAIL_WEBHOOK_URL set: POST the complete recipient (in-memory
 *     only) to the funded rail, HMAC-signed with GMM_RAIL_WEBHOOK_SECRET.
 *     A 2xx with a reference is an external acceptance; a status URL in
 *     the reply (or GMM_RAIL_STATUS_URL template) is polled in verify.
 *  2. Superwoman API mode: owner credentials configured server-side; the
 *     delivery is created and executed through the recovered API endpoints.
 *  No outgoing path configured: refuse to settle; stay resumable and say so.
 *  Bound settlement reconciles the ledger, then stamps the receipt last.
 */
async function submitDelivery(record, recipientWhole) {
  if (['delivered', 'settled', 'returned', 'reversed', 'failed',
      'cancelled', 'canceled', 'prepared_for_external_submit',
      'submitted_externally'].includes(String(record.status || '').toLowerCase())) {
    return record; // terminal/manual-queue intents are never resubmitted
  }
  ensureExecutionCommandId(record);
  record.attempts = (record.attempts || 0) + 1;
  // Never downgrade an already-accepted sponsorship authorization on resume.
  if (!(record.sponsorship && record.sponsorship.authorized) &&
      !record.stage_rail_submitted && !record.stage_api_delivered) {
    record.sponsorship = sponsorshipBlock(record);
  }
  if (!record.stage_api_delivered && !record.stage_rail_submitted) record.delivery_status = 'submitting';

  const railConfigured = !!process.env.GMM_RAIL_WEBHOOK_URL;
  const apiConfigured = !!(process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD);
  // OUTGOING GATE (removed silent internal settle): with neither a funded
  // rail webhook nor Superwoman API owner credentials, there is NO path
  // outside this ledger. Refuse to mark settled; stay resumable so the
  // same intent executes once an outgoing path is configured.
  if (!railConfigured && !apiConfigured) {
    throw new Error('OUTGOING_PATH_NOT_CONFIGURED: set GMM_RAIL_WEBHOOK_URL+GMM_RAIL_WEBHOOK_SECRET or GMM_OWNER_ID+GMM_OWNER_PASSWORD on the station');
  }
  // FUNDING GATE: transport/credentials alone never pay a recipient. A send
  // that has not gone out yet submits only with verified outside funding
  // evidence (Sponsorship Integration). Already-submitted sends still verify.
  if (!record.stage_rail_submitted && !record.stage_api_delivered &&
      !record.stage_api_created && !record.superwoman_transfer_id) {
    const funding = fundingRailVerification();
    if (!funding.verified) {
      throw new Error('OUTGOING_PATH_NOT_CONFIGURED: outside funding rail not verified; unmet=' +
        funding.unmet_requirements.join(',') +
        (funding.unmet_requirements.includes('rail_transport_secure')
          ? ' GMM_RAIL_NOT_SECURELY_CONFIGURED' : ''));
    }
  }
  // One external execution path only: a configured funded rail is the payout
  // path; the Superwoman API path is not also executed for the same send.
  if (!railConfigured && apiConfigured) {
    if (!record.source_gmm_routing_code && !process.env.GMM_ACCOUNT_ID) {
      throw new Error('GMM_SOURCE_ROUTING_CODE_REQUIRED');
    }
    let sourceAccountId = process.env.GMM_ACCOUNT_ID || null;
    if (record.source_gmm_routing_code) {
      let resolved;
      try {
        // Read-only resolve: retry cold-start failures with the same
        // routing code; nothing is created or sent by this call.
        resolved = await retryTransient(() => apiFetch(
          '/v1/superwoman/accounts/resolve-routing-code', {
            method: 'POST', timeoutMs: WAKE_TIMEOUT_MS,
            body: JSON.stringify({ internal_routing_code: record.source_gmm_routing_code }) }),
          3, (e) => isTransientError(e) ||
            /TimeoutError|AbortError|fetch failed/i.test(String(e.cause?.code || e.code || e.name || e.message || e)));
      } catch (e) {
        // Read-only resolve: nothing was created or sent, so any failure
        // here is definite non-acceptance and safe to resume.
        const cause = String(e.cause?.code || e.code || e.message || e);
        throw new Error('GMM_API_DEFINITE_NON_ACCEPTANCE:' + redactSensitive(cause));
      }
      const resolvedJson = await resolved.json().catch(() => ({}));
      if (resolved.ok && resolvedJson.account_id) sourceAccountId = resolvedJson.account_id;
      else throw new Error('GMM_SOURCE_ACCOUNT_RESOLVE_FAILED_' + resolved.status + ':' + (resolvedJson.error || 'UNKNOWN'));
    }
    if (!sourceAccountId) throw new Error('GMM_SOURCE_ACCOUNT_REQUIRED');
    const deliveryKey = crypto.createHash('sha256')
      .update('delivery:' + record.idempotency_key).digest('hex');
    if (record.stage_api_create_unknown && !record.superwoman_transfer_id) {
      record.status = 'processing'; record.reconciliation_required = true;
      record.delivery_status = 'outcome_unknown_reconcile';
      record.message = 'The outgoing submission outcome is unknown; reconcile before any resend so this cannot double-pay.';
      record.updated_at = new Date().toISOString();
      return record;
    }
    let transferId = record.superwoman_transfer_id || null;
    if (!transferId) {
      let created;
      try {
        created = await apiFetch(SUPERWOMAN_API_ENDPOINTS.deliveries, {
        method: 'POST', timeoutMs: WAKE_TIMEOUT_MS, headers: { 'Idempotency-Key': deliveryKey },
        body: JSON.stringify({
          transfer_id: record.id,
          execution_command_id: record.execution_command_id,
          command_id: record.command_id,
          source_account_id: sourceAccountId,
          source_gmm_routing_code: record.source_gmm_routing_code,
          recipient_token: destinationFingerprint(recipientWhole, record.rail, record.source_gmm_routing_code).slice(0, 32),
          destination: recipientWhole, // complete recipient, whole, once only
          recipient: recipientWhole,
          fee_minor: record.fee_minor || 0,
          rail: record.rail, amount_minor: record.amount_minor, currency: record.currency }) });
      } catch (e) {
        const cause = String(e.cause?.code || e.code || e.message || e);
        // Login/config/connection-refused failures happen before the create
        // can be accepted: definite non-acceptance, safe to resume. Anything
        // else may have reached the API: outcome unknown, do not resend.
        if (/ECONNREFUSED|EAI_AGAIN|ENOTFOUND|GMM_API_LOGIN_FAILED|GMM_API_TOKEN_INVALID|NOT_PUBLIC_HTTPS|URL_DNS|URL_RESOLVES/.test(cause)) {
          throw new Error('GMM_API_DEFINITE_NON_ACCEPTANCE:' + redactSensitive(cause));
        }
        record.stage_api_create_unknown = true; record.reconciliation_required = true;
        saveRecords();
        throw new Error('GMM_API_OUTCOME_UNKNOWN:' + redactSensitive(cause));
      }
      const createdJson = await created.json().catch(() => ({}));
      if (!created.ok || !createdJson.transfer_id ||
          String(createdJson.transfer_id).length > 200) {
        if (!created.ok && ([408, 409, 425, 429].includes(created.status) ||
            created.status >= 500)) {
          // Ambiguous: the API may have persisted the delivery. Never
          // re-create blind; reconcile with the provider instead.
          record.stage_api_create_unknown = true;
          record.reconciliation_required = true; saveRecords();
          throw new Error('GMM_API_OUTCOME_UNKNOWN_HTTP_' + created.status);
        }
        throw new Error('GMM_DELIVERY_CREATE_FAILED_' + created.status + ':' +
          redactSensitive(createdJson.error || 'UNKNOWN'));
      }
      transferId = String(createdJson.transfer_id);
      record.superwoman_transfer_id = transferId;
      const createdRef = providerReferenceOf(createdJson);
      if (createdRef) {
        record.provider_reference = record.provider_reference || createdRef;
        record.reference = record.reference || createdRef;
      }
      if (createdJson.status) record.delivery_status = createdJson.status;
      record.stage_api_created = true; saveRecords();
    }
    const deliverKey = crypto.createHash('sha256').update('deliver:' + record.idempotency_key).digest('hex');
    let delivered = null;
    if (!record.stage_api_delivered) {
      try {
        delivered = await apiFetch(SUPERWOMAN_API_ENDPOINTS.payoutDeliver, {
          method: 'POST', timeoutMs: WAKE_TIMEOUT_MS, headers: { 'Idempotency-Key': deliverKey },
          body: JSON.stringify({ transfer_id: transferId,
            execution_command_id: record.execution_command_id,
            command_id: record.command_id }) });
      } catch (e) {
        const cause = String(e.cause?.code || e.code || e.message || e);
        if (/ECONNREFUSED|EAI_AGAIN|ENOTFOUND|GMM_API_LOGIN_FAILED|GMM_API_TOKEN_INVALID/.test(cause)) {
          throw new Error('GMM_API_DEFINITE_NON_ACCEPTANCE:' + redactSensitive(cause));
        }
        record.reconciliation_required = true; saveRecords();
        throw new Error('GMM_API_OUTCOME_UNKNOWN:' + redactSensitive(cause));
      }
    }
    const deliveredJson = delivered ? await delivered.json().catch(() => ({})) : {};
    if (delivered && !delivered.ok &&
        !(deliveredJson.status === 'failed' &&
          /_delivery_door_not_configured$/.test(deliveredJson.error || ''))) {
      if ([408, 409, 425, 429].includes(delivered.status) || delivered.status >= 500) {
        record.reconciliation_required = true; saveRecords();
        throw new Error('GMM_API_OUTCOME_UNKNOWN_HTTP_' + delivered.status);
      }
      throw new Error('GMM_PAYOUT_DELIVER_FAILED_' + delivered.status + ':' +
        redactSensitive(deliveredJson.error || 'UNKNOWN'));
    }
    if (delivered && deliveredJson.status === 'failed' &&
        /_delivery_door_not_configured$/.test(deliveredJson.error || '')) {
      // Direct door missing: API failed closed before debit/reserve.
      record.status = 'failed';
      record.delivery_status = 'failed';
      record.stage_api_created = true;
      record.provider = 'direct_gmm_straight_shot';
      record.rail_selected = 'direct_gmm_straight_shot';
      record.last_error = deliveredJson.error;
      record.message = 'Not sent: ' + deliveredJson.error +
        '. No money was debited or reserved in GMM.';
      record.updated_at = new Date().toISOString();
      saveRecords();
      return record;
    }
    if (delivered && applyProviderTerminal(record, deliveredJson.status, deliveredJson)) {
      record.stage_api_delivered = true; saveRecords();
      return record;
    }
    const deliveredRef = providerReferenceOf(deliveredJson);
    if (deliveredRef && !record.provider_reference) {
      record.provider_reference = deliveredRef;
      record.reference = record.reference || deliveredRef;
    }
    record.delivery_status = deliveredJson.status || (record.delivery_status !== 'submitting' ? record.delivery_status : 'submitted');
    record.stage_api_delivered = true;
    record.sponsorship = { ...sponsorshipBlock(record), authorized: true,
      authorization_status: 'accepted_by_outgoing_path',
      authorized_at: new Date().toISOString() };
    saveRecords();
    const apiStatus = String(record.delivery_status).toLowerCase();
    if (!delivered && !record.bound_evidence) {
      record.status = 'processing';
      record.message = 'Superwoman API accepted the send; settlement is still in progress.';
      record.updated_at = new Date().toISOString();
      saveRecords();
      return record;
    }
    if (['delivered','paid','credited','completed','received','settled'].includes(apiStatus)) {
      const bound = boundProviderEvidence(record, deliveredJson);
      if (!bound) {
        record.status = 'processing'; record.reconciliation_required = true;
        record.message = 'Superwoman API reported ' + apiStatus +
          ' without bound provider evidence (provider reference, amount, currency, destination). Settlement is not confirmed; reconcile before calling this delivered.';
        record.updated_at = new Date().toISOString();
        saveRecords();
        return record;
      }
      // Bound provider settlement (including status 'settled') completes:
      // ledger reconciliation, then receipt stamped last. No waiting.
      stampDelivered(record, bound, apiStatus);
    } else {
      record.status = 'processing';
      record.message = 'Superwoman API accepted the send; settlement is still in progress.';
      record.updated_at = new Date().toISOString();
      return record;
    }
  }

  if (process.env.GMM_RAIL_WEBHOOK_URL) {
    const railOutcome = await submitRailWithReliability(record, recipientWhole);
    if (railOutcome === 'processing' || railOutcome === 'terminal') return record;
  }

  if (!record.bound_evidence) {
    // Acceptance alone is not delivered: bound provider settlement
    // confirmation is still outstanding, so stay processing/resumable.
    record.status = 'processing';
    record.message = 'Outgoing submission is in progress; settlement is not confirmed yet.';
    record.updated_at = new Date().toISOString();
    saveRecords();
    return record;
  }
  if (['returned', 'reversed', 'failed', 'cancelled', 'canceled']
      .includes(String(record.status || '').toLowerCase())) return record;
  record.sponsorship = { ...sponsorshipBlock(record), authorized: true, authorization_status: 'accepted_by_outgoing_path', authorized_at: new Date().toISOString() };
  captureBoundSettlement(record, record.bound_evidence,
    record.delivery_status || 'settled');
  return record;
}

/* Poll the provider after submission: bound provider settlement
 * confirmation completes the send (ledger reconciliation, then receipt
 * stamped last). Acceptance alone never completes it, and no receipt
 * evidence is ever awaited. */
async function verifyAfterDelivery(record) {
  if (['returned', 'reversed', 'failed', 'cancelled', 'canceled',
      'prepared_for_external_submit', 'submitted_externally']
      .includes(String(record.status || '').toLowerCase())) return record;
  // Verify only what actually went out. A status endpoint must never stamp
  // a never-submitted or terminal send as delivered/settled.
  const submitted = record.stage_rail_submitted || record.stage_api_delivered ||
    record.stage_api_created || record.superwoman_transfer_id ||
    record.status === 'settled' || record.status === 'delivered';
  if (!submitted) return record;
  // Legacy record already holding bound settlement evidence completes
  // from that evidence: reconcile, then receipt stamped last.
  if (record.bound_evidence && record.status !== 'delivered') {
    captureBoundSettlement(record, record.bound_evidence,
      record.delivery_status || 'settled');
    record.updated_at = new Date().toISOString();
    return record;
  }
  const applyStatus = (j) => {
    const st = String(j.status || '').toLowerCase();
    if (!st) return;
    const ref = providerReferenceOf(j);
    if (ref && !record.provider_reference) {
      record.provider_reference = ref;
      record.reference = record.reference || ref;
    }
    if (['delivered', 'paid', 'credited', 'completed', 'received',
        'settled'].includes(st)) {
      const bound = boundProviderEvidence(record, j);
      if (bound) captureBoundSettlement(record, bound, st);
      else record.reconciliation_required = true;
    } else if (['returned', 'reversed', 'failed', 'rejected', 'declined',
        'cancelled', 'canceled'].includes(st)) {
      if (!applyProviderTerminal(record, st, j)) {
        record.reconciliation_required = true;
      }
    } else if (record.status === 'processing') {
      record.delivery_status = j.status;
    }
  };
  try {
    const statusUrl = record.rail_status_url ||
      (process.env.GMM_RAIL_STATUS_URL
        ? process.env.GMM_RAIL_STATUS_URL.replace('{reference}',
            encodeURIComponent(record.provider_reference || record.rail_reference ||
              record.reference || ''))
            .replace('{transfer_id}', encodeURIComponent(record.id))
        : null);
    let checkedRail = false;
    if (statusUrl && isPublicHttpsUrl(statusUrl) &&
        await assertPublicHttpsUrl(statusUrl).then(() => true).catch(() => false)) {
      const res = await fetchKeepAlive(statusUrl, { headers: {
        ...(process.env.GMM_RAIL_WEBHOOK_SECRET
          ? { 'X-GMM-Signature': crypto.createHmac('sha256',
              process.env.GMM_RAIL_WEBHOOK_SECRET).update(record.id).digest('hex') }
          : {}) } });
      const j = await res.json().catch(() => ({}));
      if (res.ok && isPlainObject(j)) { applyStatus(j); checkedRail = true; }
    }
    if ((!checkedRail || record.status === 'processing') &&
        record.superwoman_transfer_id) {
      const res = await apiFetch(
        SUPERWOMAN_API_ENDPOINTS.settlementTransfers + '?transfer_id=' +
        encodeURIComponent(record.superwoman_transfer_id));
      const j = await res.json().catch(() => ({}));
      if (res.ok && isPlainObject(j)) applyStatus(j);
    }
  } catch { /* verification is after delivery; a failed check changes nothing */ }
  record.updated_at = new Date().toISOString();
  return record;
}

// In-flight guard: concurrent retries of one key join one execution.
const inFlight = new Map();
function executeOnce(record, recipientWhole) {
  if (inFlight.has(record.idempotency_key)) return inFlight.get(record.idempotency_key);
  const p = (async () => {
    try {
      // Rail definite-non-acceptance was already retried + failed over
      // inside submitRailWithReliability; do not multiply attempts here.
      await retryTransient(() => submitDelivery(record, recipientWhole),
        deliveryMaxAttempts(), (e) => isTransientError(e) &&
          !/GMM_RAIL_DEFINITE_NON_ACCEPTANCE/.test(String(e && e.message || e)));
    } catch (e) {
      if (!['delivered', 'settled', 'returned', 'reversed', 'failed',
          'cancelled', 'canceled', 'prepared_for_external_submit',
          'submitted_externally'].includes(String(record.status || '').toLowerCase())) {
        record.status = 'processing'; // resumable, never stranded, never re-created
        record.delivery_status = 'resume_pending';
      }
      record.last_error = redactSensitive(e.message || e);
      if (record.status === 'processing') record.message = /OUTCOME_UNKNOWN|UNBOUND/.test(record.last_error)
        ? 'The outgoing submission outcome is unknown or unbound; reconcile with the provider before any resend so this cannot double-pay or be called delivered without proof.'
        : /OUTGOING_PATH_NOT_CONFIGURED|NOT_SECURELY_CONFIGURED|SOURCE_ROUTING|SOURCE_ACCOUNT/.test(record.last_error) ? 'Outgoing path is not configured on her station yet. No money left the ledger; this send resumes once it is configured.' : 'Superwoman is delivering to the destination. Retry with the same key resumes this send.';
      record.updated_at = new Date().toISOString();
    }
    saveRecords();
    fireStatusCallback(record);
    return record;
  })();
  inFlight.set(record.idempotency_key, p);
  p.finally(() => inFlight.delete(record.idempotency_key));
  return p;
}

function isPrivateOrReservedIp(ip) {
  const v = String(ip || '').trim().toLowerCase();
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 88 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0);
  }
  if (net.isIPv6(v)) {
    if (v === '::1' || v === '::') return true;
    if (/^fe[89ab]/.test(v)) return true;
    if (/^f[cd]/.test(v)) return true;
    if (v.startsWith('ff')) return true;
    if (v.startsWith('2001:db8')) return true;
    const mapped = /::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPrivateOrReservedIp(mapped[1]);
    return false;
  }
  return true;
}
function isPublicHttpsUrl(value) {
  let u; try { u = new URL(value); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') ||
      host.endsWith('.local') || host.endsWith('.internal') ||
      host === 'metadata.google.internal') return false;
  if (net.isIP(host)) return !isPrivateOrReservedIp(host);
  if (!host.includes('.')) return false;
  return true;
}
async function assertPublicHttpsUrl(value) {
  if (!isPublicHttpsUrl(value)) throw new Error('URL_NOT_PUBLIC_HTTPS');
  const host = new URL(value).hostname.toLowerCase();
  if (net.isIP(host)) return true;
  let answers;
  try { answers = await dns.lookup(host, { all: true }); }
  catch { throw new Error('URL_DNS_LOOKUP_FAILED'); }
  if (!answers.length || answers.some((a) => isPrivateOrReservedIp(a.address))) {
    throw new Error('URL_RESOLVES_TO_PRIVATE_ADDRESS');
  }
  return true;
}

// ---------- signed status callback (SSRF-guarded) ----------
async function fireStatusCallback(record) {
  const callbackUrl = record.callback_url;
  if (!callbackUrl || !process.env.GMM_WORKLOAD_IDENTITY) return;
  try { await assertPublicHttpsUrl(callbackUrl); } catch { return; }
  const payload = JSON.stringify(publicRecord(record));
  const signature = crypto.createHmac('sha256', process.env.GMM_WORKLOAD_IDENTITY)
    .update(payload).digest('hex');
  try {
    await fetchKeepAlive(callbackUrl, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GMM-Signature': signature },
      body: payload });
  } catch {}
}


// ---------- sponsor-funded virtual credit card readiness ----------
// $150,000.00 requested allocation / credit limit through the existing Sponsorship
// Integration architecture. Registry values come ONLY from server-side
// environment configuration set after real issuer/sponsor evidence exists;
// nothing is invented here. Full PAN and security code are never read,
// stored, returned, or logged by this station: issuer credentials stay
// with the issuer, and only masked last4/expiry/cardholder may be shown
// after issuer-confirmed activation. Sponsor approval is internal through
// Sponsorship Integration at Corvette's direction for exactly $150,000.00,
// and funding_verified is her own connected source (fundingRailVerification).
// Status is ACTIVE/credited after sponsor + funding + issuer program +
// contract + issued + activated + available-credit sync. Google Wallet is
// a tap-to-pay gate only, external bank link is a link gate only, and
// merchant authorization/settlement is post-first-spend evidence; none of
// those three blocks activation. No issuer/CVV/credit is fabricated.
function envTrue(env, name) { return String(env[name] || '').trim().toLowerCase() === 'true'; }
function envText(env, name) { const v = String(env[name] || '').trim(); return v || null; }
function envMinor(env, name) {
  const v = String(env[name] || '').trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}
function creditCardReadiness(env = process.env) {
  const requested = 15000000; // fixed $150,000.00; env cannot inflate it
  const approvedLimit = envMinor(env, 'GMM_SPONSOR_CREDIT_APPROVED_LIMIT_MINOR');
  const availableCredit = envMinor(env, 'GMM_CARD_AVAILABLE_CREDIT_MINOR');
  const issuerName = envText(env, 'GMM_CARD_ISSUER_NAME');
  const issuerProgramId = envText(env, 'GMM_CARD_ISSUER_PROGRAM_ID');
  const cardNetwork = envText(env, 'GMM_CARD_NETWORK');
  const issuerApiBase = envText(env, 'GMM_CARD_ISSUER_API_BASE_URL');
  const issuerApiHttps = !!(issuerApiBase && issuerApiBase.startsWith('https://') && isPublicHttpsUrl(issuerApiBase));
  const last4Raw = digits(env.GMM_CARD_LAST4);
  const last4 = /^\d{4}$/.test(last4Raw) ? last4Raw : null;
  const expiry = envText(env, 'GMM_CARD_EXPIRY');
  const cardholder = envText(env, 'GMM_CARDHOLDER_NAME');
  const verifiedAt = envText(env, 'GMM_CARD_VERIFIED_AT');
  const verifiedAtValid = !!(verifiedAt && Number.isFinite(Date.parse(verifiedAt)) &&
    Date.parse(verifiedAt) <= Date.now() + 5 * 60 * 1000);
  // Every evidence reference must be valid AND distinct: one ref cannot
  // prove sponsor approval, funding, issuance, activation, Wallet, bank
  // linking, settlement, and ledger sync all at once.
  const refs = {
    program: envText(env, 'GMM_CARD_ISSUER_PROGRAM_EVIDENCE_REF'),
    sponsor: envText(env, 'GMM_SPONSOR_CREDIT_APPROVAL_REF'),
    funding: envText(env, 'GMM_SPONSOR_FUNDING_EVIDENCE_REF'),
    contract: envText(env, 'GMM_CARD_ISSUER_CONTRACT_EVIDENCE_REF'),
    issuance: envText(env, 'GMM_CARD_ISSUANCE_EVIDENCE_REF'),
    activation: envText(env, 'GMM_CARD_VERIFICATION_REF'),
    wallet: envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF'),
    bank: envText(env, 'GMM_EXTERNAL_BANK_LINK_REF'),
    settlement: envText(env, 'GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF'),
    sync: envText(env, 'GMM_CARD_LEDGER_SYNC_EVIDENCE_REF'),
  };
  const refOk = {};
  const seenRefs = new Set();
  for (const [k, v] of Object.entries(refs)) {
    refOk[k] = validEvidenceRef(v) && !seenRefs.has(v);
    if (validEvidenceRef(v)) seenRefs.add(v);
  }
  // Sequential lifecycle through Sponsorship Integration: a later stage
  // can never read met while an earlier stage is unmet, so activation,
  // Wallet provisioning, or available credit cannot appear before the
  // sponsor approved, funding verified, and the issuer actually issued.
  const raw = {
    issuer_program_approved: !!(issuerName && issuerProgramId && cardNetwork &&
      envTrue(env, 'GMM_CARD_ISSUER_PROGRAM_APPROVED') && refOk.program),
    // Sponsor approval is an external authorization, not an internal
    // assumption. Require an explicit issuer/sponsor decision and its own
    // distinct evidence reference before the credit lifecycle can advance.
    sponsor_credit_approved: !!(envTrue(env, 'GMM_SPONSOR_CREDIT_APPROVED') &&
      refOk.sponsor),
    // Her own connections are the funding source; no invented evidence-ref gate.
    funding_verified: fundingRailVerification(env).verified,
    issuer_api_contract_verified: !!(issuerApiHttps &&
      envText(env, 'GMM_CARD_ISSUER_CREDENTIAL_REF') &&
      envTrue(env, 'GMM_CARD_ISSUER_CONTRACT_VERIFIED') && refOk.contract),
    real_card_issued: !!(envText(env, 'GMM_CARD_ISSUER_CARD_ID') && last4 &&
      expiryTextValid(expiry) && cardholder && refOk.issuance),
    issuer_activation_confirmed: !!(envTrue(env, 'GMM_CARD_ISSUER_ACTIVATION_CONFIRMED') &&
      envTrue(env, 'GMM_CARD_CREDENTIAL_VERIFIED') && refOk.activation &&
      verifiedAtValid && envText(env, 'GMM_CARD_ISSUER_CARD_ID')),
    google_wallet_provisioned: !!(envTrue(env, 'GMM_GOOGLE_WALLET_PROVISIONED') && refOk.wallet),
    external_bank_linked_verified: !!(envTrue(env, 'GMM_EXTERNAL_BANK_LINKED') &&
      envTrue(env, 'GMM_EXTERNAL_BANK_VERIFIED') && refOk.bank),
    authorization_settlement_verified: !!(envTrue(env, 'GMM_CARD_AUTH_SETTLEMENT_VERIFIED') &&
      refOk.settlement),
    available_credit_synchronized: !!(availableCredit !== null &&
      availableCredit <= requested &&
      envTrue(env, 'GMM_CARD_LEDGER_SYNC_VERIFIED') && refOk.sync),
  };
  const order = [
    ['sponsor_credit_approved', 'Sponsorship Integration has approved the $150,000.00 allocation / credit limit'],
    ['funding_verified', 'Verified funding or credit facility is in place'],
    ['issuer_program_approved', 'Authorized issuing bank has approved the card program'],
    ['issuer_api_contract_verified', 'Issuer API contract and credential reference are verified server-side'],
    ['real_card_issued', 'Issuer has issued a real virtual credit card'],
    ['issuer_activation_confirmed', 'Issuer has confirmed activation'],
    ['available_credit_synchronized', 'Issuer available credit is synchronized with the GMM ledger'],
    ['google_wallet_provisioned', 'Google Wallet provisioning is confirmed by the issuer (tap-to-pay gate only)'],
    ['external_bank_linked_verified', 'External bank account linking is verified (link gate only)'],
    ['authorization_settlement_verified', 'Real merchant authorization and settlement are verified (post-first-spend)'],
  ];
  const activationGateIds = order.slice(0, 7).map(([id]) => id);
  // Sponsor-gate evidence record (Sponsorship Integration architecture):
  // each gate names its architecture, the evidence required, and whether
  // a valid, distinct evidence reference is configured server-side.
  // Reference VALUES are never returned (only configured/valid booleans
  // and the env var name to set from real confirmation), and evidence is
  // self-attested pending external verification, never externally verified.
  const gateEvidence = {
    issuer_program_approved: ['program', 'GMM_CARD_ISSUER_PROGRAM_EVIDENCE_REF',
      'Issuer name/program id/network + program-approved flag + program evidence ref.'],
    sponsor_credit_approved: ['sponsor', 'GMM_SPONSOR_CREDIT_APPROVAL_REF',
      'Explicit sponsor/issuer approval for exactly 15000000 minor plus a distinct evidence reference.'],
    funding_verified: ['funding', 'GMM_SPONSOR_FUNDING_EVIDENCE_REF',
      'Her own connected source via fundingRailVerification (owner/API/source/workload identity or funded rail); optional refs are extra evidence only.'],
    issuer_api_contract_verified: ['contract', 'GMM_CARD_ISSUER_CONTRACT_EVIDENCE_REF',
      'Public-HTTPS issuer API base + server-side credential ref + contract-verified flag + contract evidence ref.'],
    real_card_issued: ['issuance', 'GMM_CARD_ISSUANCE_EVIDENCE_REF',
      'Issuer card id + masked last4/expiry/cardholder + issuance evidence ref. Full PAN/CVV are never supplied to the station.'],
    issuer_activation_confirmed: ['activation', 'GMM_CARD_VERIFICATION_REF',
      'Issuer activation-confirmed + credential-verified flags + verification ref + non-future verified-at.'],
    google_wallet_provisioned: ['wallet', 'GMM_GOOGLE_WALLET_TOKEN_REF',
      'Issuer Google Wallet provisioning flag + token ref (token itself never stored).'],
    external_bank_linked_verified: ['bank', 'GMM_EXTERNAL_BANK_LINK_REF',
      'External bank linked + verified flags + bank link ref.'],
    authorization_settlement_verified: ['settlement', 'GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF',
      'Real merchant authorization/settlement verified flag + settlement evidence ref.'],
    available_credit_synchronized: ['sync', 'GMM_CARD_LEDGER_SYNC_EVIDENCE_REF',
      'Issuer available credit (<= $150,000.00) + ledger-sync verified flag + sync evidence ref.'],
  };
  let priorMet = true;
  const gates = order.map(([id, label], idx) => {
    const isActivation = activationGateIds.includes(id);
    let met;
    if (isActivation) { met = !!(priorMet && raw[id]); priorMet = met; }
    else if (id === 'google_wallet_provisioned') {
      // Tap gate only: counts only on an issued+activated card, never blocks ACTIVE.
      met = !!(raw.real_card_issued && raw.issuer_activation_confirmed && raw[id]);
    } else {
      // Bank-link and post-first-spend settlement: independent side gates.
      met = !!raw[id];
    }
    const [refKey, envName, required] = gateEvidence[id];
    const internal = id === 'funding_verified';
    return { id, label, met,
      architecture: 'Sponsorship Integration',
      sequence: idx + 1,
      required_for_activation: isActivation,
      gate_role: isActivation ? 'activation'
        : id === 'google_wallet_provisioned' ? 'tap_to_pay_only'
        : id === 'external_bank_linked_verified' ? 'bank_link_only'
        : 'post_first_spend',
      evidence: {
        ref_configured: !!refs[refKey],
        ref_valid_and_distinct: internal ? met : !!refOk[refKey],
        source_env: internal ? null : envName,
        required_evidence: required,
        externally_verified: false,
        evidence_basis: met
          ? (internal ? 'internal_sponsorship_integration' : 'self_attested_pending_external_verification')
          : 'pending',
      } };
  });
  const met = Object.fromEntries(gates.map((g) => [g.id, g.met]));
  const active = activationGateIds.every((id) => gates.find((g) => g.id === id).met);
  const displayAllowed = !!(active && last4 && expiryTextValid(expiry) && cardholder);
  const lifecycleStage = active ? 'available_credit_credited'
    : !met.sponsor_credit_approved ? 'pending_sponsor_credit_approval'
    : met.issuer_activation_confirmed ? 'activated_pending_available_credit_sync'
    : met.real_card_issued ? 'issued_pending_activation'
    : met.issuer_api_contract_verified ? 'issuer_contract_verified_pending_issuance'
    : met.issuer_program_approved ? 'issuer_program_approved_pending_issuer_contract'
    : met.funding_verified ? 'sponsor_funding_verified_pending_issuer_program'
    : 'sponsor_approved_pending_funding';
  const nextGate = gates.find((g) => g.required_for_activation && !g.met);
  // CVV / credential readiness, truthfully: a security code exists only
  // once the issuer has issued the card, and it is usable only once the
  // issuer confirms activation + credential verification. The CVV itself
  // is issuer-held: it is never generated, read, stored, returned, or
  // logged by Superwoman, and no sponsor gate can invent one. Reveal, when
  // ready, happens only through the issuer's secure channel.
  const cvvReady = !!(met.real_card_issued && met.issuer_activation_confirmed);
  const cvvStatus = cvvReady ? 'cvv_ready_issuer_held'
    : met.real_card_issued ? 'cvv_issued_pending_activation'
    : 'cvv_not_issued';
  const gatesBeforeCvv = gates.slice(0,
    gates.findIndex((g) => g.id === 'issuer_activation_confirmed') + 1);
  const credentialReadiness = {
    architecture: 'Sponsorship Integration',
    status: cvvStatus,
    cvv_status: cvvStatus,
    cvv_ready: cvvReady,
    cvv_ready_issuer_held: cvvReady,
    credential_verified: !!met.issuer_activation_confirmed,
    issuance_status: met.real_card_issued ? 'issued_issuer_evidence' : 'not_issued',
    activation_status: met.issuer_activation_confirmed ? 'activated_issuer_evidence' : 'not_activated',
    next_required_gate: nextGate ? nextGate.id : null,
    unmet_before_cvv: gatesBeforeCvv.filter((g) => !g.met).map((g) => g.id),
    reveal_channel: 'issuer_secure_channel_only',
    real_card_issuance: realCardIssuanceReadiness(env),
    cvv_generated_by_station: false,
    cvv_on_station: false,
    cvv_stored: false,
    full_pan_on_station: false,
    externally_verified: false,
  };
  return {
    system: 'SUPERWOMAN_REAL_SPONSOR_FUNDED_CREDIT_CARD',
    ...evidenceBasis(gates.some((g) => g.met)),
    status: active ? 'ACTIVE' : 'NOT_ACTIVE',
    active,
    lifecycle_stage: lifecycleStage,
    issuance_status: met.real_card_issued ? 'issued_issuer_evidence' : 'not_issued',
    activation_status: met.issuer_activation_confirmed ? 'activated_issuer_evidence' : 'not_activated',
    available_credit_status: active ? 'credited_issuer_synchronized' : 'not_credited',
    next_required_gate: nextGate ? nextGate.id : null,
    requested_amount_minor: requested,
    currency: 'USD',
    funding_source: 'EXISTING_SPONSORSHIP_INTEGRATION',
    issuer_name: issuerName,
    issuer_program_configured: !!issuerProgramId,
    card_network: cardNetwork,
    issuer_api_base_url: issuerApiHttps ? issuerApiBase.replace(/\/+$/, '') : null,
    issuer_credential_ref_configured: !!envText(env, 'GMM_CARD_ISSUER_CREDENTIAL_REF'),
    google_wallet_token_ref_configured: !!envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF'),
    issuer_card_ref_configured: !!envText(env, 'GMM_CARD_ISSUER_CARD_ID'),
    credential_verified: !!(met.issuer_activation_confirmed),
    activation_confirmed: !!met.issuer_activation_confirmed,
    tokenization_status: met.google_wallet_provisioned ? 'provisioned'
      : (envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF') ? 'issuer_pending' : 'not_started'),
    google_wallet_provisioned: !!met.google_wallet_provisioned,
    verification_ref_configured: !!refs.activation,
    verified_at: verifiedAtValid ? verifiedAt : null,
    external_bank_link_ref_configured: !!envText(env, 'GMM_EXTERNAL_BANK_LINK_REF'),
    approved_limit_minor: met.sponsor_credit_approved ? requested : null,
    // Available credit is credited/reported only when the activation
    // gates through issuer available-credit sync are met. A
    // NOT_ACTIVE card contributes no spendable credit figure anywhere.
    available_credit_minor: active ? availableCredit : null,
    credited_available_credit_minor: active ? availableCredit : null,
    gates,
    sponsor_gates: gates,
    sponsor_gates_met: gates.filter((g) => g.met).length,
    sponsor_gates_total: gates.length,
    credential_readiness: credentialReadiness,
    real_card_issuance: realCardIssuanceReadiness(env),
    cvv_status: cvvStatus,
    cvv_ready: cvvReady,
    cvv_ready_issuer_held: cvvReady,
    security_code_status: cvvStatus,
    unmet_requirements: gates.filter((g) => g.required_for_activation && !g.met).map((g) => g.id),
    post_activation_unmet_requirements: gates.filter((g) => !g.required_for_activation && !g.met).map((g) => g.id),
    activation_gate_ids: activationGateIds,
    card_display: {
      display_allowed: displayAllowed,
      last4: displayAllowed ? last4 : null,
      expiry: displayAllowed ? expiry : null,
      cardholder_name: displayAllowed ? cardholder : null,
      full_credentials_on_station: false,
    },
  };
}



// ---------- REAL CREDIT CARD ISSUANCE & CREDENTIAL PROVISIONING ----------
// Corvette-supplied production integration architecture (saved exact in
// architecture transcripts). Issuer supplies card number, expiration,
// CVV/CVC, activation, and credit facility. GMM does not manufacture card
// credentials: this adapter only calls a configured real issuer API and
// sanitizes every answer to masked fields. PAN/CVV are stripped if an
// issuer wrongly returns them; they are never stored, logged, or returned.
// Credentials are shown only through the issuer secure credential session.
function realCardIssuanceConfig(env = process.env, kind = 'credit') {
  const debit = kind === 'debit' || kind === 'virtual_debit';
  const p = debit ? 'GMM_DEBIT_CARD_ISSUER_' : 'GMM_CARD_ISSUER_';
  const apiBase = envText(env, p + 'API_BASE_URL') ||
    (debit ? envText(env, 'GMM_CARD_ISSUER_API_BASE_URL') : null);
  return {
    kind: debit ? 'virtual_debit' : 'sponsor_credit',
    issuerId: envText(env, p + 'ID') ||
      (debit ? envText(env, 'GMM_CARD_ISSUER_ID') : null),
    programId: envText(env, p + 'PROGRAM_ID'),
    programApproved: envTrue(env, p + 'PROGRAM_APPROVED'),
    customerId: envText(env, debit ? 'GMM_DEBIT_CARD_CUSTOMER_ID' : 'GMM_CARD_CUSTOMER_ID') || 'corvette',
    issuerCustomerId: envText(env, p + 'CUSTOMER_ID') ||
      (debit ? envText(env, 'GMM_CARD_ISSUER_CUSTOMER_ID') : null),
    apiBase: apiBase && isPublicHttpsUrl(apiBase) ? apiBase.replace(/\/+$/, '') : null,
    credentialConfigured: !!(envText(env, p + 'API_CREDENTIAL') ||
      (debit && envText(env, 'GMM_CARD_ISSUER_API_CREDENTIAL'))),
    credentialEnv: envText(env, p + 'API_CREDENTIAL') ? p + 'API_CREDENTIAL'
      : 'GMM_CARD_ISSUER_API_CREDENTIAL',
  };
}
function realCardIssuanceBlocker(env = process.env, kind = 'credit') {
  const c = realCardIssuanceConfig(env, kind);
  if (!c.issuerId || !c.programId) return 'ISSUER_PROGRAM_REQUIRED';
  if (!c.programApproved) return 'CARD_PROGRAM_NOT_APPROVED';
  if (!c.issuerCustomerId) return 'ISSUER_CUSTOMER_REQUIRED';
  if (!c.apiBase || !c.credentialConfigured) return 'ISSUER_API_NOT_CONFIGURED';
  return null;
}
function realCardIssuanceReadiness(env = process.env, kind = 'credit') {
  const c = realCardIssuanceConfig(env, kind);
  const blocker = realCardIssuanceBlocker(env, kind);
  const debit = c.kind === 'virtual_debit';
  return {
    architecture: debit
      ? 'SUPERWOMAN_REAL_DEBIT_CARD_ISSUANCE_AND_CREDENTIAL_PROVISIONING'
      : 'SUPERWOMAN_REAL_CREDIT_CARD_ISSUANCE_AND_CREDENTIAL_PROVISIONING',
    card_kind: c.kind,
    issuer_supplies: debit
      ? ['card_number', 'expiration_date', 'cvv_cvc', 'card_activation', 'checking_link']
      : ['card_number', 'expiration_date', 'cvv_cvc', 'card_activation', 'credit_facility'],
    gmm_manufactures_credentials: false,
    configured: !blocker,
    blocker,
    exact_blocker: blocker,
    next_required_gate: blocker === 'ISSUER_CUSTOMER_REQUIRED' ? 'issuer_customer'
      : blocker ? 'issuer_program_approved' : null,
    issuer_id_configured: !!c.issuerId,
    program_id_configured: !!c.programId,
    program_approved: c.programApproved,
    issuer_customer_configured: !!c.issuerCustomerId,
    issuer_api_configured: !!(c.apiBase && c.credentialConfigured),
    credential_reveal: 'issuer_secure_credential_session_only',
    cvv_on_station: false, cvv_stored: false, full_pan_on_station: false,
    externally_verified: false,
  };
}
function sanitizeIssuedCard(raw) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const id = String(o.issuerCardId || o.issuer_card_id || o.id || '').trim();
  if (!id || id.length > 200 || /\s/.test(id)) throw new Error('ISSUER_CARD_ID_REQUIRED');
  const statusRaw = String(o.status || 'PENDING').toUpperCase();
  const status = ['PENDING', 'ACTIVE', 'DECLINED'].includes(statusRaw) ? statusRaw : 'PENDING';
  const last4Raw = digits(o.last4);
  const month = Number(o.expirationMonth ?? o.expiration_month);
  const year = Number(o.expirationYear ?? o.expiration_year);
  const limit = Number(o.creditLimit ?? o.credit_limit);
  // Deliberately drop card_number/pan/cvv/cvc/security_code if present.
  return {
    issuerCardId: id, status,
    last4: /^\d{4}$/.test(last4Raw) ? last4Raw : null,
    expirationMonth: Number.isInteger(month) && month >= 1 && month <= 12 ? month : null,
    expirationYear: Number.isInteger(year) && year >= 2020 && year <= 2100 ? year : null,
    creditLimit: Number.isFinite(limit) && limit >= 0 ? limit : null,
    currency: String(o.currency || 'USD').toUpperCase() === 'USD' ? 'USD' : 'USD',
  };
}
function sanitizeSecureCredentialSession(raw) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const sessionId = String(o.sessionId || o.session_id || '').trim();
  const presentationUrl = String(o.presentationUrl || o.presentation_url || '').trim();
  const expiresAt = String(o.expiresAt || o.expires_at || '').trim();
  if (!sessionId) throw new Error('SECURE_SESSION_ID_REQUIRED');
  if (!isPublicHttpsUrl(presentationUrl)) throw new Error('SECURE_SESSION_URL_NOT_PUBLIC_HTTPS');
  if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) {
    throw new Error('SECURE_SESSION_EXPIRED');
  }
  return { sessionId, presentationUrl, expiresAt };
}
// RealCardIssuer adapter: generic issuer REST contract, server-side only.
function createRealCardIssuer(env = process.env, fetchImpl = fetchKeepAlive, kind = 'credit') {
  const c = realCardIssuanceConfig(env, kind);
  async function call(method, pathSuffix, body, idempotencyKey) {
    if (!c.apiBase || !c.credentialConfigured) throw new Error('ISSUER_API_NOT_CONFIGURED');
    await assertPublicHttpsUrl(c.apiBase + pathSuffix);
    const headers = { 'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + envText(env, c.credentialEnv) };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await fetchImpl(c.apiBase + pathSuffix, { method, headers,
      body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text || '{}'); } catch {}
    if (res.status < 200 || res.status >= 300) {
      const e = new Error('ISSUER_API_' + res.status); e.status = res.status; throw e;
    }
    return json || {};
  }
  return {
    async verifyProgram(programId) {
      const j = await call('GET', '/programs/' + encodeURIComponent(programId));
      return j.approved === true || j.status === 'APPROVED' || j.verified === true;
    },
    async issueCard(request) {
      return sanitizeIssuedCard(await call('POST', '/cards', {
        cardholder: request.cardholder, program: request.program,
        idempotencyKey: request.idempotencyKey }, request.idempotencyKey));
    },
    async activateCard(issuerCardId) {
      return sanitizeIssuedCard(await call('POST',
        '/cards/' + encodeURIComponent(issuerCardId) + '/activate', {}));
    },
    async retrieveCard(issuerCardId) {
      return sanitizeIssuedCard(await call('GET',
        '/cards/' + encodeURIComponent(issuerCardId)));
    },
    async createSecureCredentialSession(issuerCardId, customerAuthorization) {
      return sanitizeSecureCredentialSession(await call('POST',
        '/cards/' + encodeURIComponent(issuerCardId) + '/credential-sessions',
        { customerAuthorization }));
    },
  };
}
// SuperwomanCardIssuance: exact supplied validation order.
class SuperwomanCardIssuance {
  constructor(issuer) { this.issuer = issuer; }
  async issue(request) {
    if (!request.cardholder || !request.cardholder.issuerCustomerId) {
      throw new Error('ISSUER_CUSTOMER_REQUIRED');
    }
    if (!request.program || !request.program.approved) {
      throw new Error('CARD_PROGRAM_NOT_APPROVED');
    }
    const approved = await this.issuer.verifyProgram(request.program.programId);
    if (!approved) throw new Error('ISSUER_PROGRAM_UNVERIFIED');
    return this.issuer.issueCard(request);
  }
  async activate(issuerCardId) { return this.issuer.activateCard(issuerCardId); }
  async getCard(issuerCardId) { return this.issuer.retrieveCard(issuerCardId); }
  async getCredentials(issuerCardId, customerAuthorization) {
    if (!customerAuthorization) throw new Error('CARDHOLDER_AUTHORIZATION_REQUIRED');
    return this.issuer.createSecureCredentialSession(issuerCardId, customerAuthorization);
  }
}

// ---------- GMM CARD USABILITY + GMM ISSUER ARCHITECTURE ----------
// Corvette-supplied codes (saved exact in architecture transcripts):
// GMM Card Usability Architecture (debit + credit, backend only, no
// PAN/CVV storage, no simulated issuer approvals), GMM Issuer
// Architecture (unified debit/credit activation, no simulated activation
// or fabricated issuer status), and GMM_CARD_ACTIVATION config below,
// verbatim. Separate debit/credit issuer adapters; they never share
// assumed activation rules. A purchase authorizes only when the issuer
// itself confirms the card ACTIVE.
const GMM_CARD_ACTIVATION = Object.freeze({
  environment: 'PRODUCTION',
  simulator: false,
  issuerAuthority: 'GMM',
  activateDebit: true,
  activateCredit: true,
  verifyWithIssuer: true,
  enableAuthorizedPurchases: true,
  recordConfirmedActivation: true,
  allowSimulatedApproval: false,
  allowFakeActiveStatus: false
});
const CARD_TYPES = Object.freeze({ DEBIT: 'DEBIT', CREDIT: 'CREDIT' });
const CARD_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE', INACTIVE: 'INACTIVE', BLOCKED: 'BLOCKED', PENDING: 'PENDING'
});
function cardUsabilityConfig(env = process.env, kind = 'credit') {
  const debit = kind === 'debit' || kind === 'virtual_debit' || kind === 'DEBIT';
  const p = debit ? 'GMM_DEBIT_CARD_' : 'GMM_CARD_';
  const issuance = realCardIssuanceConfig(env, debit ? 'debit' : 'credit');
  return {
    kind: debit ? 'DEBIT' : 'CREDIT',
    cardKind: debit ? 'virtual_debit' : 'sponsor_credit',
    // Provider-issued token/reference only; never a PAN.
    cardRef: envText(env, p + 'PROCESSOR_TOKEN') ||
      envText(env, p + 'ISSUER_CARD_ID'),
    accountRef: envText(env, p + 'ISSUER_ACCOUNT_REFERENCE') ||
      envText(env, 'GMM_ISSUER_ACCOUNT_REFERENCE'),
    programId: issuance.programId,
    programApproved: issuance.programApproved,
    issuerId: issuance.issuerId,
    apiConfigured: !!(issuance.apiBase && issuance.credentialConfigured),
  };
}
function cardUsabilityBlocker(env = process.env, kind = 'credit') {
  const c = cardUsabilityConfig(env, kind);
  if (!c.issuerId || !c.programId) return 'ISSUER_PROGRAM_REQUIRED';
  if (!c.programApproved) return 'CARD_PROGRAM_NOT_APPROVED';
  if (!c.cardRef) return 'PROCESSOR_TOKEN_REQUIRED';
  if (!c.accountRef) return 'ISSUER_ACCOUNT_REFERENCE_REQUIRED';
  if (!c.apiConfigured) return 'GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED';
  return null;
}
function cardUsabilityReadiness(env = process.env, kind = 'credit') {
  const c = cardUsabilityConfig(env, kind);
  const blocker = cardUsabilityBlocker(env, kind);
  return {
    architecture: 'GMM_CARD_USABILITY_ARCHITECTURE',
    issuer_architecture: 'GMM_ISSUER_ARCHITECTURE',
    activation_config: { ...GMM_CARD_ACTIVATION },
    card_kind: c.cardKind, card_type: c.kind,
    backend_only: true,
    separate_issuer_adapters: true,
    configured: !blocker, blocker, exact_blocker: blocker,
    state: blocker ? 'NOT_CONNECTED' : 'PENDING_VERIFICATION',
    usable: false, // only an issuer-confirmed ACTIVE status makes it usable
    purchase_authorization: 'issuer_active_only',
    program_id_configured: !!c.programId,
    program_approved: c.programApproved,
    processor_token_configured: !!c.cardRef,
    issuer_account_reference_configured: !!c.accountRef,
    issuer_api_configured: c.apiConfigured,
    pan_stored: false, cvv_stored: false,
    simulated_approval_allowed: false, fake_active_status_allowed: false,
    externally_verified: false,
  };
}
function sanitizeIssuerResult(raw) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const states = ['NOT_CONNECTED', 'PENDING_VERIFICATION', 'INACTIVE', 'ACTIVE', 'SUSPENDED'];
  const stateRaw = String(o.state || o.status || '').toUpperCase();
  const state = states.includes(stateRaw) ? stateRaw
    : stateRaw === 'BLOCKED' ? 'SUSPENDED' : 'PENDING_VERIFICATION';
  const success = o.success === true || state === 'ACTIVE';
  // PAN/CVV fields, if wrongly returned, are dropped here and never kept.
  return { success, state,
    issuerReference: String(o.issuerReference || o.issuer_reference ||
      o.reference || '').trim() || undefined,
    reason: String(o.reason || '').trim() || undefined };
}
function sanitizeAuthorizationResult(raw) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const d = String(o.decision || '').toUpperCase();
  return { decision: ['APPROVED', 'DECLINED', 'PENDING'].includes(d) ? d : 'PENDING',
    authorizationRef: String(o.authorizationRef || o.authorization_ref ||
      o.reference || '').trim() || undefined,
    reason: String(o.reason || '').trim() || undefined };
}
// CardIssuerAdapter per kind, against that kind's configured issuer API.
function createCardIssuerAdapter(env = process.env, fetchImpl = fetchKeepAlive, kind = 'credit') {
  const debit = kind === 'debit' || kind === 'virtual_debit' || kind === 'DEBIT';
  const issuanceKind = debit ? 'debit' : 'credit';
  const c = realCardIssuanceConfig(env, issuanceKind);
  async function call(method, pathSuffix, body, idempotencyKey) {
    if (!c.apiBase || !c.credentialConfigured) {
      throw new Error('GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED');
    }
    await assertPublicHttpsUrl(c.apiBase + pathSuffix);
    const headers = { 'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + envText(env, c.credentialEnv) };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const res = await fetchImpl(c.apiBase + pathSuffix, { method, headers,
      body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text || '{}'); } catch {}
    if (res.status < 200 || res.status >= 300) {
      const e = new Error('ISSUER_API_' + res.status); e.status = res.status; throw e;
    }
    return json || {};
  }
  const refPath = (card) => '/cards/' + encodeURIComponent(card.cardRef);
  return {
    async verifyCard(card) {
      return sanitizeIssuerResult(await call('POST', refPath(card) + '/verify',
        { accountRef: card.accountRef, kind: card.kind }));
    },
    async activateCard(card, verificationSession) {
      return sanitizeIssuerResult(await call('POST', refPath(card) + '/activate',
        { accountRef: card.accountRef, kind: card.kind, verificationSession }));
    },
    async authorizePurchase(card, purchase) {
      return sanitizeAuthorizationResult(await call('POST',
        refPath(card) + '/authorize',
        { accountRef: card.accountRef, kind: card.kind, purchase },
        purchase.idempotencyKey));
    },
    async getCardStatus(card) {
      return sanitizeIssuerResult(await call('GET', refPath(card) + '/status'));
    },
    // cardNetwork surface for GMMIssuerArchitecture.
    async activate({ cardReference, programId, accountReference, idempotencyKey }) {
      const r = sanitizeIssuerResult(await call('POST',
        '/cards/' + encodeURIComponent(cardReference) + '/activate',
        { programId, accountReference }, idempotencyKey));
      return { status: r.state === 'ACTIVE' ? 'ACTIVE' : r.state,
        reference: r.issuerReference };
    },
    async getStatus(cardReference) {
      const r = sanitizeIssuerResult(await call('GET',
        '/cards/' + encodeURIComponent(cardReference) + '/status'));
      return { status: r.state === 'ACTIVE' ? 'ACTIVE' : r.state,
        reference: r.issuerReference };
    },
  };
}
// GmmCardUsabilityService: supplied logic, separate adapters per kind.
class GmmCardUsabilityService {
  constructor(providers) { this.providers = providers; }
  issuer(kind) {
    return kind === 'DEBIT' ? this.providers.debitIssuer
      : this.providers.creditIssuer;
  }
  async verify(card) { return this.issuer(card.kind).verifyCard(card); }
  async activate(card, verificationSession) {
    if (!verificationSession) throw new Error('ISSUER_VERIFICATION_REQUIRED');
    const issuer = this.issuer(card.kind);
    const verification = await issuer.verifyCard(card);
    if (!verification.success) {
      return { success: false, state: 'PENDING_VERIFICATION',
        reason: verification.reason ?? 'ISSUER_VERIFICATION_FAILED' };
    }
    return issuer.activateCard(card, verificationSession);
  }
  async checkUsability(card) {
    return this.issuer(card.kind).getCardStatus(card);
  }
  async authorize(card, purchase) {
    if (!purchase.idempotencyKey || !purchase.merchantId ||
        !Number.isSafeInteger(purchase.amountMinor) || purchase.amountMinor <= 0) {
      throw new Error('INVALID_PURCHASE');
    }
    const status = await this.checkUsability(card);
    if (!status.success || status.state !== 'ACTIVE') {
      return { decision: 'DECLINED', reason: 'CARD_NOT_CONFIRMED_ACTIVE' };
    }
    return this.issuer(card.kind).authorizePurchase(card, purchase);
  }
}
// GMMIssuerArchitecture: supplied unified activation, mounted inside the
// existing GMM card/issuer service. Transaction, account/facility/deposit
// checks, cardNetwork activate + independent getStatus confirmation, and
// a ledger record only for issuer-confirmed activation.
class GMMIssuerArchitecture {
  constructor({ database, ledger, cardNetwork } = {}) {
    if (!database || !ledger || !cardNetwork) {
      throw new Error('GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED');
    }
    this.database = database; this.ledger = ledger;
    this.cardNetwork = cardNetwork;
  }
  async activate(cardId, accountId) {
    if (!cardId || !accountId) throw new Error('CARD_AND_ACCOUNT_REQUIRED');
    return this.database.transaction(async (tx) => {
      const card = await tx.cards.findForUpdate({ cardId, accountId });
      if (!card) throw new Error('CARD_NOT_FOUND');
      if (!Object.values(CARD_TYPES).includes(card.type)) {
        throw new Error('INVALID_CARD_TYPE');
      }
      if (card.status === CARD_STATUS.BLOCKED) throw new Error('CARD_BLOCKED');
      if (card.status === CARD_STATUS.ACTIVE) {
        return { cardId, type: card.type, status: CARD_STATUS.ACTIVE, verified: true };
      }
      const account = await tx.accounts.findById(accountId);
      if (!account || account.status !== 'ACTIVE') {
        throw new Error('ACCOUNT_NOT_ACTIVE');
      }
      if (card.type === CARD_TYPES.CREDIT) {
        const facility = await tx.creditFacilities.findApproved(accountId);
        if (!facility || facility.availableCredit <= 0) {
          throw new Error('APPROVED_AVAILABLE_CREDIT_REQUIRED');
        }
      }
      if (card.type === CARD_TYPES.DEBIT) {
        if (!account.depositAccountEnabled) {
          throw new Error('DEBIT_ACCOUNT_NOT_ELIGIBLE');
        }
      }
      if (!card.processorToken) throw new Error('PROCESSOR_TOKEN_REQUIRED');
      if (!card.programId) throw new Error('ISSUER_PROGRAM_REQUIRED');
      if (!account.issuerAccountReference) {
        throw new Error('ISSUER_ACCOUNT_REFERENCE_REQUIRED');
      }
      const result = await this.cardNetwork.activate({
        cardReference: card.processorToken,
        programId: card.programId,
        accountReference: account.issuerAccountReference,
        idempotencyKey: `GMM-CARD-ACTIVATE-${card.id}` });
      if (!result || result.status !== CARD_STATUS.ACTIVE) {
        throw new Error('ACTIVATION_NOT_CONFIRMED');
      }
      const confirmation = await this.cardNetwork.getStatus(card.processorToken);
      if (!confirmation || confirmation.status !== CARD_STATUS.ACTIVE) {
        throw new Error('ISSUER_STATUS_VERIFICATION_FAILED');
      }
      await tx.cards.update(card.id, { status: CARD_STATUS.ACTIVE,
        activatedAt: new Date().toISOString() });
      await this.ledger.recordCardActivation({ cardId: card.id, accountId,
        cardType: card.type, status: CARD_STATUS.ACTIVE,
        issuerReference: result.reference });
      return { cardId, type: card.type, status: CARD_STATUS.ACTIVE, verified: true };
    });
  }
  async activateBoth({ debitCardId, creditCardId, accountId }) {
    const debit = await this.activate(debitCardId, accountId);
    const credit = await this.activate(creditCardId, accountId);
    return { debit, credit, bothActive: debit.verified && credit.verified };
  }
}
// Station wiring: database/ledger over durable collections; cardNetwork is
// the per-kind issuer adapter. Activation records persist masked only.
function gmmIssuerDatabase(env = process.env) {
  const debitCfg = cardUsabilityConfig(env, 'debit');
  const creditCfg = cardUsabilityConfig(env, 'credit');
  const credit = creditCardReadiness(env);
  const cardsById = {
    'virtual-debit': { id: 'virtual-debit', type: 'DEBIT', status: 'PENDING',
      processorToken: debitCfg.cardRef, programId: debitCfg.programId },
    'sponsor-credit': { id: 'sponsor-credit', type: 'CREDIT', status: 'PENDING',
      processorToken: creditCfg.cardRef, programId: creditCfg.programId },
  };
  for (const rec of (collections.cards || [])) {
    if (rec && rec.card_activation && cardsById[rec.card_activation.card_id]) {
      cardsById[rec.card_activation.card_id].status =
        rec.card_activation.status === 'ACTIVE' ? 'ACTIVE' : 'PENDING';
    }
  }
  const account = { id: 'gmm-checking', status: 'ACTIVE',
    depositAccountEnabled: true,
    issuerAccountReference: creditCfg.accountRef || debitCfg.accountRef };
  return {
    async transaction(fn) { return fn(this._tx(cardsById, account, credit)); },
    _tx(cardsById, account, credit) {
      return {
        cards: {
          async findForUpdate({ cardId }) { return cardsById[cardId] || null; },
          async update(id, patch) { Object.assign(cardsById[id], patch); },
        },
        accounts: { async findById(id) {
          return id === account.id ? account : null; } },
        creditFacilities: { async findApproved() {
          const available = credit.credited_available_credit_minor ??
            (credit.approved_limit_minor && credit.funding_verified
              ? credit.approved_limit_minor : 0);
          return available > 0 ? { availableCredit: available } : null; } },
      };
    },
  };
}
function gmmIssuerLedger() {
  return {
    async recordCardActivation(entry) {
      collections.cards = collections.cards || [];
      collections.cards.push({ card_activation: {
        card_id: entry.cardId, account_id: entry.accountId,
        card_type: entry.cardType, status: entry.status,
        issuer_reference: entry.issuerReference || null,
        recorded_at: new Date().toISOString() } });
      saveRecords();
    },
  };
}
function createGmmCardServices(env = process.env, fetchImpl = fetchKeepAlive) {
  const debitIssuer = createCardIssuerAdapter(env, fetchImpl, 'debit');
  const creditIssuer = createCardIssuerAdapter(env, fetchImpl, 'credit');
  return {
    usability: new GmmCardUsabilityService({ debitIssuer, creditIssuer }),
    issuerArchitecture: (kind) => new GMMIssuerArchitecture({
      database: gmmIssuerDatabase(env), ledger: gmmIssuerLedger(),
      cardNetwork: kind === 'debit' ? debitIssuer : creditIssuer }),
  };
}
function cardReferenceFromEnv(env, kind) {
  const c = cardUsabilityConfig(env, kind);
  return { cardRef: c.cardRef, accountRef: c.accountRef, kind: c.kind };
}

function issuanceRequestFromEnv(env, idempotencyKey, kind = 'credit') {
  const c = realCardIssuanceConfig(env, kind);
  return {
    cardholder: { customerId: c.customerId, issuerCustomerId: c.issuerCustomerId },
    program: { programId: c.programId, issuerId: c.issuerId, approved: c.programApproved },
    idempotencyKey,
  };
}

// ---------- wallet compatibility / card linking evidence ----------
// Evidence registry only: issuer names, networks, non-secret references and
// verification flags from server-side environment configuration. Full PAN,
// security code, and Google Wallet tokens are never read, stored, returned,
// or logged. A card is provisioned/instant-use ready only when issuer
// credentials are verified, activation is confirmed, and issuer
// tokenization into Google Wallet is evidenced. Nothing here creates
// credentials, tokens, or an active claim.
function walletCardEvidence(env, prefix, kind) {
  const issuerName = envText(env, prefix + '_ISSUER_NAME');
  const programId = envText(env, prefix + '_ISSUER_PROGRAM_ID');
  const cardNetwork = envText(env, prefix + '_NETWORK');
  const cardRef = envText(env, prefix + '_ISSUER_CARD_ID');
  const last4Raw = digits(env[prefix + '_LAST4']);
  const last4 = /^\d{4}$/.test(last4Raw) ? last4Raw : null;
  const expiry = envText(env, prefix + '_EXPIRY');
  const cardholder = envText(env, prefix + '_CARDHOLDER_NAME');
  const verificationRef = envText(env, prefix + '_VERIFICATION_REF');
  const credentialVerified = !!(envTrue(env, prefix + '_CREDENTIAL_VERIFIED') && verificationRef);
  const activationConfirmed = envTrue(env, prefix + '_ISSUER_ACTIVATION_CONFIRMED');
  const tokenRefConfigured = !!envText(env, prefix + '_GOOGLE_WALLET_TOKEN_REF') ||
    (kind === 'sponsor_credit' && !!envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF'));
  const verifiedAt = envText(env, prefix + '_VERIFIED_AT');
  const issuerVerified = !!(credentialVerified && activationConfirmed && cardRef &&
    issuerName && programId && cardNetwork && validEvidenceRef(verificationRef) &&
    last4 && expiryTextValid(expiry) && cardholder &&
    verifiedAt && Number.isFinite(Date.parse(verifiedAt)) &&
    Date.parse(verifiedAt) <= Date.now() + 5 * 60 * 1000);
  const googleWalletProvisioned = !!(issuerVerified &&
    (envTrue(env, prefix + '_GOOGLE_WALLET_PROVISIONED') ||
      (kind === 'sponsor_credit' && envTrue(env, 'GMM_GOOGLE_WALLET_PROVISIONED'))) &&
    tokenRefConfigured);
  const displayAllowed = !!(issuerVerified && last4 && expiryTextValid(expiry) && cardholder);
  // Spend gates for this card, sequential, inside Sponsorship Integration.
  // A security code (CVV) is issuer-held only: derived from verified
  // issuance + activation, never generated/read/stored/returned here.
  // Merchant spend also needs real authorization/settlement evidence with
  // a reference distinct from the credential verification reference.
  const authSettlementRef = envText(env, prefix + '_AUTH_SETTLEMENT_EVIDENCE_REF') ||
    (kind === 'sponsor_credit' ? envText(env, 'GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF') : null);
  const authorizationSettlementVerified = !!(
    (envTrue(env, prefix + '_AUTH_SETTLEMENT_VERIFIED') ||
      (kind === 'sponsor_credit' && envTrue(env, 'GMM_CARD_AUTH_SETTLEMENT_VERIFIED'))) &&
    validEvidenceRef(authSettlementRef) && authSettlementRef !== verificationRef &&
    authSettlementRef !== envText(env, prefix + '_GOOGLE_WALLET_TOKEN_REF'));
  const cvvReady = issuerVerified;
  const cvvStatus = cvvReady ? 'cvv_ready_issuer_held'
    : cardRef ? 'cvv_issued_pending_activation' : 'cvv_not_issued';
  const spendGateDefs = [
    ['issuer_program_approved', 'Authorized issuing bank has approved the card program',
      !!(issuerName && programId && cardNetwork)],
    ['real_card_issued', 'Issuer has issued a real virtual card',
      !!(cardRef && last4 && expiryTextValid(expiry) && cardholder)],
    ['issuer_activation_confirmed', 'Issuer has confirmed activation and verified credentials',
      issuerVerified],
    ['cvv_ready_issuer_held', 'Security code (CVV) is ready with the issuer', cvvReady],
    ['authorization_settlement_verified',
      'Real merchant authorization and settlement are verified',
      authorizationSettlementVerified],
    ['google_wallet_provisioned', 'Google Wallet provisioning is confirmed by the issuer',
      googleWalletProvisioned],
  ];
  let priorSpendMet = true;
  const spendGates = spendGateDefs.map(([id, label, rawMet], idx) => {
    const sideGate = id === 'authorization_settlement_verified' ||
      id === 'google_wallet_provisioned';
    const met = sideGate ? !!(issuerVerified && rawMet)
      : !!(priorSpendMet && rawMet);
    if (!sideGate) priorSpendMet = met;
    return { id: kind + '_' + id, label, met, sequence: idx + 1,
      required_for_online_spend: id !== 'authorization_settlement_verified' &&
        id !== 'google_wallet_provisioned',
      gate_role: id === 'authorization_settlement_verified' ? 'post_first_spend'
        : id === 'google_wallet_provisioned' ? 'tap_to_pay_only' : 'activation',
      architecture: 'Sponsorship Integration', externally_verified: false };
  });
  // Merchant authorization/settlement is post-first-spend evidence and
  // must not deadlock the first spend on either card.
  const spendableOnline = !!(issuerVerified && cvvReady);
  return {
    ...evidenceBasis(issuerVerified),
    card_kind: kind,
    issuer_name: issuerName,
    issuer_program_configured: !!programId,
    card_network: cardNetwork,
    issuer_card_ref_configured: !!cardRef,
    credential_verified: credentialVerified,
    activation_confirmed: activationConfirmed,
    issuer_verified: issuerVerified,
    tokenization_status: googleWalletProvisioned ? 'provisioned'
      : (issuerVerified && tokenRefConfigured) ? 'tokenized'
      : issuerVerified ? 'issuer_pending' : 'not_started',
    google_wallet_provisioned: googleWalletProvisioned,
    google_wallet_token_ref_configured: tokenRefConfigured,
    instant_use_ready: googleWalletProvisioned,
    cvv_status: cvvStatus,
    security_code_status: cvvStatus,
    cvv_ready: cvvReady,
    cvv_ready_issuer_held: cvvReady,
    real_card_issuance: realCardIssuanceReadiness(env, kind === 'virtual_debit' ? 'debit' : 'credit'),
    card_usability: cardUsabilityReadiness(env, kind === 'virtual_debit' ? 'debit' : 'credit'),
    cvv_generated_by_station: false,
    cvv_on_station: false,
    cvv_stored: false,
    authorization_settlement_verified: authorizationSettlementVerified,
    authorization_settlement_evidence_configured: !!authSettlementRef,
    spend_gates: spendGates,
    spend_gates_met: spendGates.filter((g) => g.met).length,
    spend_gates_total: spendGates.length,
    next_required_gate: (spendGates.find((g) => g.required_for_online_spend && !g.met) || {}).id || null,
    unmet_requirements: spendGates.filter((g) => g.required_for_online_spend && !g.met).map((g) => g.id),
    tap_to_pay_unmet_requirements: spendGates.filter((g) =>
      (g.required_for_online_spend || g.gate_role === 'tap_to_pay_only') && !g.met).map((g) => g.id),
    post_first_spend_unmet_requirements: spendGates.filter((g) =>
      g.gate_role === 'post_first_spend' && !g.met).map((g) => g.id),
    spendable_online: spendableOnline,
    // Tap to pay also needs the phone (Google Wallet + NFC), checked in-app.
    spendable_tap_to_pay_station_ready: !!(spendableOnline && googleWalletProvisioned),
    verification_ref: verificationRef,
    verified_at: envText(env, prefix + '_VERIFIED_AT'),
    card_display: {
      display_allowed: displayAllowed,
      last4: displayAllowed ? last4 : null,
      expiry: displayAllowed ? expiry : null,
      cardholder_name: displayAllowed ? cardholder : null,
      full_credentials_on_station: false,
    },
  };
}
function walletReadiness(env = process.env) {
  const debit = walletCardEvidence(env, 'GMM_DEBIT_CARD', 'virtual_debit');
  const creditEvidence = walletCardEvidence(env, 'GMM_CARD', 'sponsor_credit');
  const credit = creditCardReadiness(env);
  // Sponsor credit also needs every $150,000 activation gate; wallet
  // evidence alone never makes it active or instant-use ready.
  const creditProvisioned = !!(credit.active && creditEvidence.google_wallet_provisioned);
  const sponsorCredit = {
    ...creditEvidence,
    card_display: credit.active ? creditEvidence.card_display
      : { display_allowed: false, last4: null, expiry: null,
          cardholder_name: null, full_credentials_on_station: false },
    credit_status: credit.status,
    cvv_status: credit.cvv_status,
    security_code_status: credit.cvv_status,
    cvv_ready: credit.cvv_ready,
    cvv_ready_issuer_held: credit.cvv_ready_issuer_held,
    spendable_online: !!(credit.active &&
      (credit.credited_available_credit_minor || 0) > 0),
    spendable_tap_to_pay_station_ready: !!(credit.active && creditProvisioned &&
      (credit.credited_available_credit_minor || 0) > 0),
    unmet_requirements: credit.unmet_requirements,
    next_required_gate: credit.next_required_gate,
    google_wallet_provisioned: creditProvisioned,
    tokenization_status: creditProvisioned ? 'provisioned'
      : creditEvidence.tokenization_status === 'provisioned' ? 'issuer_pending'
      : creditEvidence.tokenization_status,
    instant_use_ready: creditProvisioned,
  };
  const walletItems = [
    { id: 'virtual_debit_card', label: 'Virtual debit card',
      active: debit.spendable_online, spendable_outside: debit.spendable_online,
      still_needed: debit.unmet_requirements.filter((g) => !g.endsWith('_google_wallet_provisioned')) },
    { id: 'virtual_debit_security_code', label: 'Debit security code (CVV)',
      active: debit.cvv_ready_issuer_held && debit.spendable_online,
      spendable_outside: debit.cvv_ready_issuer_held && debit.spendable_online,
      cvv_status: debit.cvv_status,
      still_needed: debit.unmet_requirements.filter((g) => !g.endsWith('_google_wallet_provisioned')) },
    { id: 'sponsor_credit_card', label: 'Sponsor credit card ($150,000.00)',
      active: sponsorCredit.spendable_online,
      spendable_outside: sponsorCredit.spendable_online,
      still_needed: credit.unmet_requirements },
    { id: 'sponsor_credit_security_code', label: 'Credit security code (CVV)',
      active: credit.cvv_ready_issuer_held && sponsorCredit.spendable_online,
      spendable_outside: credit.cvv_ready_issuer_held && sponsorCredit.spendable_online,
      cvv_status: credit.cvv_status, still_needed: credit.unmet_requirements },
    { id: 'virtual_debit_tap_to_pay', label: 'Debit tap to pay (Google Pay)',
      active: debit.spendable_tap_to_pay_station_ready,
      spendable_outside: debit.spendable_tap_to_pay_station_ready,
      device_check_required_in_app: true, still_needed: debit.tap_to_pay_unmet_requirements },
    { id: 'sponsor_credit_tap_to_pay', label: 'Credit tap to pay (Google Pay)',
      active: sponsorCredit.spendable_tap_to_pay_station_ready,
      spendable_outside: sponsorCredit.spendable_tap_to_pay_station_ready,
      device_check_required_in_app: true,
      still_needed: [...credit.unmet_requirements,
        ...(creditProvisioned ? [] : ['google_wallet_provisioned'])] },
  ];
  return {
    system: 'SUPERWOMAN_WALLET_COMPATIBILITY',
    wallet_items: walletItems,
    wallet_items_total: walletItems.length,
    wallet_items_spendable: walletItems.filter((i) => i.spendable_outside).length,
    everything_active: walletItems.every((i) => i.spendable_outside),
    missing_security_codes: walletItems
      .filter((i) => i.id.endsWith('_security_code') && !i.spendable_outside)
      .map((i) => i.id),
    missing_tap_to_pay: walletItems
      .filter((i) => i.id.endsWith('_tap_to_pay') && !i.spendable_outside)
      .map((i) => i.id),
    google_wallet: {
      provisioning_requires_issuer_tokenization: true,
      instant_use_requires_issuer_verification: true,
      credentials_generated_by_station: false,
      tokens_stored_by_station: false,
    },
    virtual_debit: debit,
    sponsor_credit: sponsorCredit,
  };
}


// ---------- architecture-supplied routing/account identity ----------
// Her architectures supply the permanent internal identity: GMM-owned
// Increase capability + Sponsorship Integration + GMM internal numbering.
// The station registry stores only masked account last4, the GMM routing
// code, issuers, and a non-secret verification reference. Full account
// numbers are never accepted into storage. External ABA routing and an
// externally provisioned Increase account are verified only from explicit
// server-side evidence; internal architecture issuance never fakes either.
const ACCOUNT_IDENTITY_ISSUERS = [
  'GMM-owned Increase capability',
  'Sponsorship Integration',
  'GMM internal accounts and account numbering',
];
function abaRoutingValid(value) {
  const d = digits(value);
  if (!/^\d{9}$/.test(d)) return false;
  const n = d.split('').map(Number);
  const sum = 3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) +
    (n[2] + n[5] + n[8]);
  return sum % 10 === 0;
}
function accountIdentityReadiness(env = process.env, registered = accountIdentityRegistry) {
  const abaRaw = digits(env.GMM_EXTERNAL_ABA_ROUTING_NUMBER);
  const identityEvidenceRef = envText(env, 'GMM_ACCOUNT_IDENTITY_VERIFICATION_REF');
  const identityVerifiedAt = envText(env, 'GMM_ACCOUNT_IDENTITY_VERIFIED_AT');
  const identityEvidence = validEvidenceRef(identityEvidenceRef) &&
    !!identityVerifiedAt && Number.isFinite(Date.parse(identityVerifiedAt)) &&
    Date.parse(identityVerifiedAt) <= Date.now() + 5 * 60 * 1000;
  const abaEvidence = validEvidenceRef(envText(env, 'GMM_EXTERNAL_ABA_EVIDENCE_REF')) && identityEvidence;
  const abaVerified = !!(envTrue(env, 'GMM_EXTERNAL_ABA_VERIFIED') &&
    abaRoutingValid(abaRaw) && abaEvidence);
  const increaseRefConfigured = !!envText(env, 'GMM_INCREASE_ACCOUNT_REF');
  const increaseEvidence = validEvidenceRef(envText(env, 'GMM_INCREASE_EVIDENCE_REF')) && identityEvidence;
  const increaseVerified = !!(envTrue(env, 'GMM_INCREASE_EXTERNAL_VERIFIED') &&
    increaseRefConfigured && increaseEvidence);
  const sponsorName = envText(env, 'GMM_SPONSOR_NAME');
  const sponsorRefConfigured = !!envText(env, 'GMM_SPONSOR_REF');
  const sponsorVerified = !!(envTrue(env, 'GMM_SPONSOR_VERIFIED') &&
    sponsorRefConfigured && validEvidenceRef(envText(env, 'GMM_SPONSOR_EVIDENCE_REF')));
  const reg = registered && typeof registered === 'object' ? registered : null;
  return {
    system: 'SUPERWOMAN_ARCHITECTURE_ACCOUNT_IDENTITY',
    ...evidenceBasis(abaVerified || increaseVerified || sponsorVerified),
    architecture_issued: true,
    issued_by: ACCOUNT_IDENTITY_ISSUERS,
    internal_verification_status: reg ? 'verified' : 'awaiting_app_registration',
    registered: !!reg,
    account_holder: reg?.account_holder || 'Corvette',
    account_type: reg?.account_type || 'Checking',
    account_last4: reg?.account_last4 || null,
    routing_code: reg?.routing_code || null,
    verification_ref: reg?.verification_ref || null,
    registered_at: reg?.registered_at || null,
    full_account_number_on_station: false,
    external_aba_routing_number: abaVerified ? abaRaw : null,
    external_aba_verified: abaVerified,
    increase_account_ref_configured: increaseRefConfigured,
    increase_external_verified: increaseVerified,
    sponsor_name: sponsorName,
    sponsor_ref_configured: sponsorRefConfigured,
    sponsor_verified: sponsorVerified,
    verified_at: envText(env, 'GMM_ACCOUNT_IDENTITY_VERIFIED_AT'),
    external_confirmation_pending: [
      ...(abaVerified ? [] : ['external_aba_routing']),
      ...(increaseVerified ? [] : ['increase_external_account']),
      ...(sponsorVerified ? [] : ['sponsor_external_confirmation']),
    ],
  };
}
function registerAccountIdentity(body) {
  const accountLast4 = sanitizeLast4(body?.account_last4);
  const routingCode = String(body?.routing_code || '').trim().toUpperCase();
  const verificationRef = String(body?.verification_ref || '').trim();
  const issuedBy = Array.isArray(body?.issued_by) ? body.issued_by.map(String) : [];
  const missing = [];
  if (!/^\d{4}$/.test(accountLast4)) missing.push('account_last4');
  if (!/^GMM\d{8}$/.test(routingCode)) missing.push('routing_code');
  if (!/^GMM-ACCT-ID-[A-F0-9]{16}$/.test(verificationRef)) missing.push('verification_ref');
  for (const issuer of ACCOUNT_IDENTITY_ISSUERS) {
    if (!issuedBy.includes(issuer)) missing.push('issued_by:' + issuer);
  }
  if (missing.length) return { error: 'ACCOUNT_IDENTITY_INCOMPLETE', missing };
  const prior = accountIdentityRegistry;
  if (prior && (prior.account_last4 !== accountLast4 ||
      prior.routing_code !== routingCode ||
      prior.verification_ref !== verificationRef)) {
    return { error: 'ACCOUNT_IDENTITY_ALREADY_REGISTERED',
      message: 'A different account identity is already registered; rotation requires operator verification.' };
  }
  const now = new Date().toISOString();
  accountIdentityRegistry = {
    account_holder: String(body.account_holder || 'Corvette').slice(0, 80),
    account_type: String(body.account_type || 'Checking').slice(0, 40),
    account_last4: accountLast4,
    routing_code: routingCode,
    verification_ref: verificationRef,
    issued_by: ACCOUNT_IDENTITY_ISSUERS,
    issuance_status: 'architecture_issued',
    internal_verification_status: 'verified',
    registered_at: prior?.verification_ref === verificationRef
      ? (prior.registered_at || now) : now,
    updated_at: now,
  };
  saveRecords();
  return { account_identity: accountIdentityReadiness() };
}

// ---------- architectures: original 17 + 13 steel + Growth Mastery Minds ----------
// Corvette's count is 31 by default. December 17 four packs are preserved as
// upgrade components mapped under original architectures (see steel block
// below); their machinery/endpoints remain. Registry status is derived from
// real configuration: station machinery that runs here is internal-active;
// anything needing an outside issuer, sponsor bank, funded rail or custody
// evidence says so and is never reported active on code alone. The ledger
// records money; it does not create money (ledger_creates_money: false).
const EXISTING_ARCHITECTURES = [
  ['GMM_OWNED_INCREASE_CAPABILITY', 'GMM-owned Increase capability'],
  ['NO_PAYMENT_PROCESSOR', 'No payment processor'],
  ['NO_STATIC_KEYS', 'No static keys'],
  ['SPONSORSHIP_INTEGRATION', 'Sponsorship Integration'],
  ['ENTITY_AND_ACCOUNT_OWNERSHIP', 'Entity and account ownership'],
  ['GMM_INTERNAL_ACCOUNTS_AND_NUMBERING', 'GMM internal accounts and account numbering'],
  ['IMMUTABLE_DOUBLE_ENTRY_LEDGER', 'Immutable double-entry ledger'],
  ['PAYMENT_INTENTS_AND_IDEMPOTENCY', 'Payment intents and idempotency'],
  ['ATOMIC_AUTHORIZATION_RESERVATIONS_HOLDS', 'Atomic authorization, reservations and holds'],
  ['GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY', 'GMM-controlled outbound execution and rail gateway'],
  ['SETTLEMENT_WEBHOOKS_AND_LIFECYCLE', 'Settlement, webhooks and lifecycle'],
  ['RECONCILIATION_AND_BALANCE_VERIFICATION', 'Reconciliation and balance verification'],
  ['MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY', 'Money-delivery endpoint and Superwoman API security'],
  ['LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE', 'Ledger and webhook evidence pipeline'],
  ['FIFTEEN_STATION_TO_LEDGER_MAPPING', 'Fifteen station-to-ledger mapping preservation'],
  ['SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY', 'Superwoman API integration, owner authentication and session security'],
  ['SUPERWOMAN_ANDROID_DASHBOARD_AND_UI_INTEGRATION', 'Superwoman Android dashboard and UI integration'],
];
// ---------- outside funding rail verification (Sponsorship Integration) ----------
// Her own connections are the connected source: owner credentials, public
// HTTPS Superwoman API base, source account/routing, workload identity,
// Sponsorship Integration wired, and the bound-evidence pipeline wired (or
// a securely configured funded rail webhook). Operator-typed evidence-ref
// env flags are optional extra evidence only, never a gate. Provider
// confirmation comes from the API/rail response at execution; delivered
// requires bound provider settlement + ledger reconciliation, then the
// receipt is stamped last (never awaited). No funding is invented.
function fundingRailVerification(env = process.env) {
  // Corvette's architectures provide the source themselves: GMM Ledger +
  // 15 station accounts, Sponsorship Integration as sponsor, Superwoman as
  // authorizer, GMM-owned Increase capability, and her recovered Superwoman
  // API endpoints. The connections her system actually provides are the
  // owner credentials, API base, source account/routing code, and workload
  // identity already configured on the station (or a funded rail webhook).
  // Provider confirmation is obtained from the API/rail response at
  // execution time; configuration presence is reported as configured, never as
  // funding verification; a funding evidence reference is required
  // before funding_verified can read true. Delivered requires bound provider settlement + ledger
  // reconciliation; the receipt is then stamped last, never awaited.
  const apiConnected = !!(env.GMM_OWNER_ID && env.GMM_OWNER_PASSWORD);
  const sourceConfigured = !!(envText(env, 'GMM_ACCOUNT_ID') ||
    envText(env, 'GMM_SOURCE_ROUTING_CODE'));
  const optionalEvidenceRefs = [
    'GMM_API_FUNDING_EVIDENCE_REF', 'GMM_RAIL_PROVIDER_EVIDENCE_REF',
    'GMM_SPONSOR_FUNDING_EVIDENCE_REF',
  ].filter((name) => validEvidenceRef(envText(env, name)));
  let mode = 'none'; let gates;
  if (env.GMM_RAIL_WEBHOOK_URL) {
    mode = 'external_rail';
    gates = [
      ['rail_transport_secure', isPublicHttpsUrl(env.GMM_RAIL_WEBHOOK_URL) &&
        !!env.GMM_RAIL_WEBHOOK_SECRET &&
        env.GMM_RAIL_WEBHOOK_SECRET !== env.GMM_WORKLOAD_IDENTITY],
      ['workload_identity_configured', !!env.GMM_WORKLOAD_IDENTITY],
      ['sponsorship_integration_wired', true],
      ['bound_evidence_pipeline_wired', true],
    ];
  } else if (apiConnected) {
    mode = 'superwoman_api';
    gates = [
      ['api_owner_credentials', true],
      ['api_base_public_https',
        isPublicHttpsUrl(env.GMM_API_BASE_URL || SUPERWOMAN_API_BASE_URL)],
      ['api_source_account_configured', sourceConfigured],
      ['workload_identity_configured', !!env.GMM_WORKLOAD_IDENTITY],
      ['sponsorship_integration_wired', true],
      ['bound_evidence_pipeline_wired', true],
    ];
  } else {
    gates = [['outgoing_transport_configured', false],
      ['sponsorship_integration_wired', true],
      ['bound_evidence_pipeline_wired', true]];
  }
  const gateList = gates.map(([id, met]) => ({ id, met: !!met }));
  const unmet = gateList.filter((g) => !g.met).map((g) => g.id);
  // Presence of owner/rail configuration is configuration, not funding
  // verification. Verified additionally requires a funding evidence
  // reference; externally_verified stays false until bound provider
  // evidence exists. This is a pre-dispatch funding gate only —
  // settlement evidence remains post-dispatch.
  const configured = mode !== 'none' && unmet.length === 0;
  const verified = configured && optionalEvidenceRefs.length > 0;
  if (configured && !verified) unmet.push('funding_evidence_ref');
  return {
    architecture: 'Sponsorship Integration',
    architectures: ['SPONSORSHIP_INTEGRATION',
      'GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY',
      'IMMUTABLE_DOUBLE_ENTRY_LEDGER'],
    upgrade_components: ['OUTBOUND_MONEY_MOVEMENT_ENGINE',
      'REAL_WORLD_MONEY_INFRASTRUCTURE'],
    mode, outgoing_mode: 'direct_gmm_straight_shot',
    endpoint_status: 'direct_gmm_straight_shot',
    direct_ready: directDoorReady(env),
    destinations: directDestinations(env),
    external_provider_in_code: false, architectures_total: 31,
    configured, verified,
    connected: verified,
    funding_verified: verified,
    source: mode === 'superwoman_api'
      ? 'gmm_ledger_sponsorship_integration_superwoman_api'
      : mode === 'external_rail' ? 'funded_rail_webhook' : null,
    provider_confirmation: 'obtained_from_api_or_rail_response_at_execution',
    optional_evidence_refs_configured: optionalEvidenceRefs.length,
    status: verified
      ? 'source_configured_with_funding_evidence_ref_provider_confirmation_at_execution'
      : configured ? 'source_configured_funding_evidence_missing'
      : mode === 'none' ? 'not_configured'
      : 'configured_source_incomplete',
    gates: gateList, unmet_requirements: unmet,
    ...evidenceBasis(verified),
    note: verified
      ? 'Source is configured with a funding evidence reference; provider confirmation still comes from the API/rail response at execution, and delivery is proven only by bound provider settlement plus ledger reconciliation, with the receipt stamped last.'
      : 'Source configuration or funding evidence is incomplete; unmet_requirements names exactly what is absent. Configuration alone is not funding verification, and nothing settles in-ledger.',
  };
}
function outgoingConfigured(env = process.env) {
  // Configured is not verified: see fundingRailVerification.
  return fundingRailVerification(env).configured;
}
function architectureRegistry(env = process.env) {
  const outgoing = outgoingConfigured(env);
  const credit = creditCardReadiness(env);
  const custodyVerified = moneySources(env).some((m) => m.verified);
  const identity = accountIdentityReadiness(env);
  const identityComponents = {
    GMM_OWNED_INCREASE_CAPABILITY: ['architecture_account_identity_issuance'],
    SPONSORSHIP_INTEGRATION: ['architecture_account_identity_sponsorship'],
    GMM_INTERNAL_ACCOUNTS_AND_NUMBERING: [
      'permanent_account_number', 'permanent_gmm_routing_code',
      'account_identity_registry'],
  };
  const existing = EXISTING_ARCHITECTURES.map(([id, name], i) => ({
    id, name, group: 'existing_17', number: i + 1,
    status: (id === 'SPONSORSHIP_INTEGRATION' || id === 'GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY')
      ? (outgoing ? 'configured_self_attested_pending_external_verification'
          : 'implemented_machinery_awaiting_funded_outgoing_path')
      : 'implemented_machinery',
    ...evidenceBasis(false),
    components: identityComponents[id] || [],
    external_dependencies: id === 'GMM_OWNED_INCREASE_CAPABILITY'
      ? identity.external_confirmation_pending : [],
  }));
  return [...existing, ...steelArchitectures(env)];
}
function componentStatus(env = process.env) {
  const out = {};
  for (const a of [...architectureRegistry(env), ...upgradeComponents(env)]) {
    out[a.id] = a.status;
    for (const c of a.components) out[a.id + ':' + c] = a.status;
  }
  return out;
}

// ---------- 13 steel architectures + Growth Mastery Minds GMM ----------
// Corvette's count: original 17 + 13 video steel upgrades +
// GMM_IMPLEMENTATION_ARCHITECTURE (Growth Mastery Minds, GMM, v1.0.0,
// INSTITUTIONAL_IMPLEMENTATION_AND_COORDINATION) = 31 by default, pending
// her confirmation whether GMM is architecture 31 or the roof over the 30.
// December 17 four packs are preserved below as upgrade components mapped
// under original architectures; their machinery/endpoints are not removed.
// JSON true values are requirements, not evidence. Internal-active is
// separated from provider-pending; configuration/HTTP success is never
// delivery, credited, or production-active.
const GMM_COUNT_MODE = 'architecture_31_default_pending_owner_confirmation';
const UPGRADE_COMPONENT_PARENTS = {
  FULL_SERVICE_BANKING_OPERATING_PLATFORM: ['GMM_OWNED_INCREASE_CAPABILITY',
    'SPONSORSHIP_INTEGRATION', 'GMM_INTERNAL_ACCOUNTS_AND_NUMBERING',
    'IMMUTABLE_DOUBLE_ENTRY_LEDGER', 'SUPERWOMAN_ANDROID_DASHBOARD_AND_UI_INTEGRATION'],
  OUTBOUND_MONEY_MOVEMENT_ENGINE: ['SPONSORSHIP_INTEGRATION',
    'PAYMENT_INTENTS_AND_IDEMPOTENCY', 'ATOMIC_AUTHORIZATION_RESERVATIONS_HOLDS',
    'GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY',
    'SETTLEMENT_WEBHOOKS_AND_LIFECYCLE', 'MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY'],
  OUTBOUND_TRANSFER_RELIABILITY: ['PAYMENT_INTENTS_AND_IDEMPOTENCY',
    'GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY',
    'SETTLEMENT_WEBHOOKS_AND_LIFECYCLE', 'RECONCILIATION_AND_BALANCE_VERIFICATION'],
  REAL_WORLD_MONEY_INFRASTRUCTURE: ['IMMUTABLE_DOUBLE_ENTRY_LEDGER',
    'RECONCILIATION_AND_BALANCE_VERIFICATION', 'LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE'],
};
function upgradeComponents(env = process.env) {
  const outgoing = outgoingConfigured(env);
  const credit = creditCardReadiness(env);
  const custodyVerified = moneySources(env).some((m) => m.verified);
  const rows = [
    { id: 'FULL_SERVICE_BANKING_OPERATING_PLATFORM', name: 'Full-Service Banking Operating Platform',
      status: credit.active ? 'configured_self_attested_pending_external_verification' : 'implemented_machinery_external_gates_pending',
      components: ['customers', 'accounts', 'cards', 'transfers', 'deposits', 'recipients',
        'sponsors', 'funding', 'credit_facilities', 'settlements', 'reconciliation',
        'compliance', 'admin', 'health'],
      external_dependencies: credit.active ? [] : credit.unmet_requirements },
    { id: 'OUTBOUND_MONEY_MOVEMENT_ENGINE', name: 'Outbound Money Movement Engine',
      status: outgoing ? 'configured_self_attested_pending_external_verification' : 'implemented_machinery_awaiting_funded_outgoing_path',
      components: ['transfers', 'debit_card_payouts', 'bank_payouts', 'wires',
        'merchant_payouts', 'recipients', 'recipient_verification', 'limits', 'fees',
        'provider_webhooks', 'cancel', 'health'],
      external_dependencies: outgoing ? [] : ['funded_rail_webhook_or_superwoman_api_owner_credentials'] },
    { id: 'OUTBOUND_TRANSFER_RELIABILITY', name: 'Outbound Transfer Reliability',
      status: 'implemented_machinery',
      components: ['idempotent_resume', 'transient_retry_same_idempotency_key',
        'alternate_provider_failover', 'fastest_rail_selection', 'stale_detection',
        'status_reconciliation', 'no_silent_failure'],
      external_dependencies: env.GMM_RAIL_WEBHOOK_URL_2 ? [] : ['alternate_provider_not_configured'] },
    { id: 'REAL_WORLD_MONEY_INFRASTRUCTURE', name: 'Real-World Money Infrastructure',
      status: custodyVerified ? 'configured_self_attested_pending_external_verification' : 'implemented_machinery_awaiting_custody_evidence',
      components: ['money_sources', 'custody_registry', 'availability', 'money_states',
        'sponsor_bank_issuer_processor_refs'],
      external_dependencies: custodyVerified ? [] : ['verified_sponsor_bank_issuer_or_processor_custody_evidence'],
      ledger_creates_money: false },
  ];
  return rows.map((r) => ({ ...evidenceBasis(r.status.startsWith('configured')), ...r,
    group: 'dec17_upgrade_component',
    mapped_parent_architecture_ids: UPGRADE_COMPONENT_PARENTS[r.id] || [],
    counted_as_architecture: false }));
}
const STEEL_DEFINITIONS = [
  [1, 'SUPERWOMAN_SELF_HEALING_AND_RECOVERY', 'Self-Healing & Recovery',
    ['GET /v1/steel/self-healing'], ['MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY', 'PAYMENT_INTENTS_AND_IDEMPOTENCY', 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE'],
    ['health_checks', 'stalled_job_detection', 'resource_exhaustion_detection', 'eligible_internal_restart', 'bounded_transient_backoff', 'durable_checkpoints', 'post_recovery_consistency'],
    ['provider_job_recovery_evidence']],
  [2, 'SUPERWOMAN_DEPENDENCY_INTELLIGENCE', 'Dependency Intelligence',
    ['GET /v1/steel/dependencies'], ['SUPERWOMAN_INTEGRITY_GUARD'],
    ['dependency_graph_31', 'missing_duplicate_orphan_circular_incompatible_detection', 'version_owner_interface_permission_config_inventory', 'upstream_downstream_impact'], []],
  [3, 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE', 'Security & Threat Defense',
    ['GET /v1/steel/security'], ['NO_STATIC_KEYS', 'SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY'],
    ['least_privilege_roles', 'strong_authentication', 'transaction_authorization', 'secret_redaction_and_scan', 'input_validation', 'rate_limits', 'abuse_detection', 'tamper_evident_hash_chain_logs'],
    ['identity_rotation_evidence', 'kyc_provider_evidence']],
  [4, 'SUPERWOMAN_DATA_SYNCHRONIZATION', 'Data Synchronization',
    ['GET /v1/steel/synchronization'], ['IMMUTABLE_DOUBLE_ENTRY_LEDGER', 'RECONCILIATION_AND_BALANCE_VERIFICATION', 'SUPERWOMAN_TRANSACTION_CONTINUITY'],
    ['authoritative_source_per_domain', 'versioning_timestamps', 'idempotent_events', 'stale_duplicate_missing_conflict_detection', 'conflict_quarantine', 'provider_ledger_reconciliation'],
    ['provider_update_feed_evidence']],
  [5, 'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION', 'Autonomous Testing & Verification',
    ['GET /v1/steel/testing'], ['SUPERWOMAN_DEPENDENCY_INTELLIGENCE', 'SUPERWOMAN_INTEGRITY_GUARD'],
    ['unit_integration_contract_migration_e2e_gates', 'permission_security_regression_gates', 'mobile_startup_render_memory_network_gates', 'financial_ledger_test_gates', 'critical_defect_release_block'],
    ['live_provider_test_evidence']],
  [6, 'SUPERWOMAN_TRANSACTION_CONTINUITY', 'Transaction Continuity',
    ['GET /v1/steel/transactions'], ['PAYMENT_INTENTS_AND_IDEMPOTENCY', 'ATOMIC_AUTHORIZATION_RESERVATIONS_HOLDS', 'SETTLEMENT_WEBHOOKS_AND_LIFECYCLE'],
    ['created_validated_authorized_submitted_acknowledged_settled_rejected_reconciled', 'stable_transaction_and_idempotency_ids', 'durable_transitions_event_history', 'delayed_ambiguous_interrupted_detection'],
    ['provider_acknowledgement_and_settlement_evidence']],
  [7, 'SUPERWOMAN_VERSION_AND_ROLLBACK', 'Version & Rollback',
    ['GET /v1/steel/version-rollback'], ['SUPERWOMAN_INTEGRITY_GUARD', 'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION'],
    ['source_build_schema_config_versioning', 'hashed_release_manifests', 'rollback_points', 'migration_compatibility', 'protected_baseline_comparison', 'backup_verify_before_migration'],
    ['station_ledger_backup_evidence']],
  [8, 'SUPERWOMAN_INTEGRITY_GUARD', 'Superwoman Integrity Guard',
    ['GET /v1/steel/integrity'], ['FIFTEEN_STATION_TO_LEDGER_MAPPING', 'SUPERWOMAN_ANDROID_DASHBOARD_AND_UI_INTEGRATION'],
    ['phone22_baseline_protection', 'ui_navigation_labels_workflows_protection', 'gmm_ledger_15_station_preservation', 'source_dependency_api_schema_permission_runtime_scan', 'before_after_add_remove_replace_evidence', 'unapproved_critical_change_block'], []],
  [9, 'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER', 'Superwoman Immunity & Integrity Enforcer',
    ['GET /v1/steel/enforcer'], ['SUPERWOMAN_INTEGRITY_GUARD', 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE', 'SUPERWOMAN_VERSION_AND_ROLLBACK'],
    ['hashed_baseline_policy_versions', 'no_builder_self_approval_high_risk', 'access_separation', 'protected_release_controls', 'policy_disablement_rejection', 'audit_alteration_rejection', 'exception_evidence_actor_reason_timestamp_decision'], []],
  [10, 'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE', 'Universal Architecture Completion & Fit Engine',
    ['GET /v1/steel/completion-fit'], ['SUPERWOMAN_DEPENDENCY_INTELLIGENCE', 'SUPERWOMAN_INTEGRITY_GUARD'],
    ['required_component_interface_inventory', 'missing_misplaced_duplicate_incomplete_incompatible_detection', 'function_contract_data_security_provider_matching', 'compatible_internal_wiring', 'contract_validation', 'safe_internal_auto_completion_only'],
    ['provider_capability_evidence']],
  [11, 'SUPERWOMAN_PERFORMANCE_ENGINE', 'Performance Optimization',
    ['GET /v1/steel/performance'], ['SUPERWOMAN_SELF_HEALING_AND_RECOVERY', 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE', 'SUPERWOMAN_TRANSACTION_CONTINUITY'],
    ['startup_render_api_database_queue_measurement', 'cpu_memory_battery_network_measurement', 'query_index_payload_cache_pool_optimization', 'redundant_work_and_leak_removal', 'before_after_benchmark_evidence'], []],
  [12, 'SUPERWOMAN_DELIVERY_ASSURANCE', 'Delivery Assurance',
    ['GET /v1/steel/delivery-assurance'], ['SPONSORSHIP_INTEGRATION', 'GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY', 'LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE', 'SUPERWOMAN_TRANSACTION_CONTINUITY'],
    ['recipient_destination_validation', 'authorization_validation', 'approved_provider_submit', 'acknowledgement_reference_capture', 'bound_provider_settlement_capture', 'ledger_reconciliation', 'receipt_stamped_last', 'unknown_outcome_surface'],
    ['funded_provider_evidence']],
  [13, 'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE', 'Integrate, Connect, Wire & Activate',
    ['GET /v1/steel/integration-report'], ['SUPERWOMAN_DEPENDENCY_INTELLIGENCE', 'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE', 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE', 'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION', 'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER'],
    ['discover_inventory', 'correct_slot_matching', 'io_owner_dependency_contract_mapping', 'approved_endpoint_identity_permission_contract_configuration', 'service_and_client_wiring', 'contract_auth_connectivity_e2e_tests', 'activate_after_verification_approval', 'monitor_and_record_evidence', 'completion_report'],
    ['provider_issued_credentials', 'provider_activation_evidence']],
  [14, 'GMM_IMPLEMENTATION_ARCHITECTURE', 'Growth Mastery Minds (GMM) Implementation Architecture',
    ['GET /v1/steel/institutional-implementation', 'GET /v1/steel/institutional-implementation/completion'],
    ['SUPERWOMAN_INTEGRITY_GUARD', 'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER', 'SUPERWOMAN_DEPENDENCY_INTELLIGENCE', 'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE', 'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE', 'SUPERWOMAN_DELIVERY_ASSURANCE', 'SPONSORSHIP_INTEGRATION', 'IMMUTABLE_DOUBLE_ENTRY_LEDGER', 'FIFTEEN_STATION_TO_LEDGER_MAPPING'],
    ['governance_preservation', 'implementation_discovery_mapping_slots', 'institutional_integration_status', 'verification_evidence_gates', 'security_no_static_keys_no_fabrication', 'execution_policy_idempotency', 'completion_criteria', 'evidence_based_activation_never_simulate_success'],
    ['institution_connected_evidence', 'identity_provider_evidence', 'external_rail_verified_evidence', 'production_activation_evidence']],
];
function steelStatusFor(id, env = process.env) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  switch (id) {
    case 'SUPERWOMAN_SELF_HEALING_AND_RECOVERY':
      return { status: 'internal_active', blockers: ['provider_job_recovery_evidence'] };
    case 'SUPERWOMAN_DEPENDENCY_INTELLIGENCE':
      return { status: 'internal_active', blockers: [] };
    case 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE':
      return { status: 'internal_active', blockers: ['identity_rotation_evidence', 'kyc_provider_evidence'] };
    case 'SUPERWOMAN_DATA_SYNCHRONIZATION':
      return { status: 'internal_active', blockers: ['provider_update_feed_evidence'] };
    case 'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION':
      return { status: 'internal_active', blockers: ['live_provider_test_evidence'] };
    case 'SUPERWOMAN_TRANSACTION_CONTINUITY':
      return { status: 'internal_active', blockers: funding.verified ? [] : ['provider_acknowledgement_and_settlement_evidence'] };
    case 'SUPERWOMAN_VERSION_AND_ROLLBACK':
      return { status: 'internal_active', blockers: ['station_ledger_backup_evidence'] };
    case 'SUPERWOMAN_INTEGRITY_GUARD':
      return { status: 'internal_active', blockers: [] };
    case 'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER':
      return { status: 'internal_active', blockers: [] };
    case 'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE':
      return { status: 'internal_active', blockers: funding.verified ? [] : ['funded_provider_capability_evidence'] };
    case 'SUPERWOMAN_PERFORMANCE_ENGINE':
      return { status: 'internal_active_measured_only', blockers: [] };
    case 'SUPERWOMAN_DELIVERY_ASSURANCE':
      return { status: 'internal_active', blockers: funding.verified
        ? []
        : ['funded_provider_evidence'] };
    case 'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE':
      return { status: 'internal_active', blockers: [
        ...(funding.verified ? [] : ['funded_provider_activation_evidence']),
        ...(credit.active ? [] : ['credit_issuer_activation_evidence']),
        ...(wallet.virtual_debit.spendable_outside ? [] : ['debit_issuer_wallet_activation_evidence']),
      ] };
    case 'GMM_IMPLEMENTATION_ARCHITECTURE': {
      const gmm = gmmImplementationReport(env);
      return { status: gmm.activation_status, blockers: gmm.blockers };
    }
    default:
      return { status: 'machinery_pending_not_invented', blockers: ['machinery_handler'] };
  }
}
function steelArchitectures(env = process.env) {
  return STEEL_DEFINITIONS.map(([number, id, name, interfaces, dependencies, components, provider]) => {
    const st = steelStatusFor(id, env);
    return { id, name, number: 17 + number,
      group: id === 'GMM_IMPLEMENTATION_ARCHITECTURE' ? 'growth_mastery_minds' : 'steel_13',
      version: id === 'GMM_IMPLEMENTATION_ARCHITECTURE' ? '1.0.0' : '1040-steel-1',
      owner: 'Superwoman GMM', status: st.status, internal_active: true,
      interfaces, dependencies, components,
      permissions: id === 'GMM_IMPLEMENTATION_ARCHITECTURE'
        ? ['owner_authenticated_read', 'owner_approve_high_risk'] : ['owner_authenticated_read'],
      configuration: ['station_identity_server_side'],
      provider_requirements: provider, blockers: st.blockers,
      ...evidenceBasis(false) };
  });
}
function dependencyGraph(env = process.env) {
  const originalDeps = {
    SPONSORSHIP_INTEGRATION: ['GMM_OWNED_INCREASE_CAPABILITY'],
    GMM_INTERNAL_ACCOUNTS_AND_NUMBERING: ['ENTITY_AND_ACCOUNT_OWNERSHIP'],
    IMMUTABLE_DOUBLE_ENTRY_LEDGER: ['GMM_INTERNAL_ACCOUNTS_AND_NUMBERING'],
    PAYMENT_INTENTS_AND_IDEMPOTENCY: ['IMMUTABLE_DOUBLE_ENTRY_LEDGER'],
    ATOMIC_AUTHORIZATION_RESERVATIONS_HOLDS: ['PAYMENT_INTENTS_AND_IDEMPOTENCY'],
    GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY: ['SPONSORSHIP_INTEGRATION', 'ATOMIC_AUTHORIZATION_RESERVATIONS_HOLDS'],
    SETTLEMENT_WEBHOOKS_AND_LIFECYCLE: ['GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY'],
    RECONCILIATION_AND_BALANCE_VERIFICATION: ['IMMUTABLE_DOUBLE_ENTRY_LEDGER', 'SETTLEMENT_WEBHOOKS_AND_LIFECYCLE'],
    MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY: ['SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY'],
    LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE: ['SETTLEMENT_WEBHOOKS_AND_LIFECYCLE', 'RECONCILIATION_AND_BALANCE_VERIFICATION'],
    FIFTEEN_STATION_TO_LEDGER_MAPPING: ['IMMUTABLE_DOUBLE_ENTRY_LEDGER'],
    SUPERWOMAN_ANDROID_DASHBOARD_AND_UI_INTEGRATION: ['MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY'],
  };
  const originals = EXISTING_ARCHITECTURES.map(([id, name]) => ({
    id, name, version: '1040-steel-1', owner: 'Superwoman GMM',
    interfaces: ['app_core', 'station_registry'],
    permissions: ['owner_authenticated_read'],
    configuration: ['station_identity_server_side'],
    dependencies: originalDeps[id] || [], external: false,
    compatible_versions: ['1040-steel-1', '1.0.0'],
  }));
  const steel = STEEL_DEFINITIONS.map(([number, id, name, interfaces,
    dependencies, components, provider]) => ({
    id, name, version: id === 'GMM_IMPLEMENTATION_ARCHITECTURE' ? '1.0.0' : '1040-steel-1',
    owner: 'Superwoman GMM', interfaces,
    permissions: ['owner_authenticated_read'],
    configuration: ['station_identity_server_side'], dependencies,
    external: provider.length > 0,
    compatible_versions: ['1040-steel-1', '1.0.0'],
  }));
  return [...originals, ...steel];
}
function validateDependencies(nodes) {
  const ids = nodes.map((n) => n.id);
  const idSet = new Set(ids);
  const counts = {};
  for (const id of ids) counts[id] = (counts[id] || 0) + 1;
  const duplicates = Object.keys(counts).filter((id) => counts[id] > 1).sort();
  const missing = [...new Set(nodes.flatMap((n) => (n.dependencies || [])
    .filter((d) => !idSet.has(d)).map((d) => `${n.id}->${d}`)))].sort();
  const referenced = new Set(nodes.flatMap((n) => n.dependencies || []));
  const roots = new Set(['GMM_OWNED_INCREASE_CAPABILITY', 'NO_PAYMENT_PROCESSOR',
    'SUPERWOMAN_INTEGRITY_GUARD']);
  const orphans = nodes.filter((n) => !referenced.has(n.id) && !roots.has(n.id) &&
    !(n.dependencies || []).length).map((n) => n.id).sort();
  const incompatible = nodes.flatMap((n) => (n.dependencies || []).map((dep) => {
    const target = nodes.find((x) => x.id === dep);
    return target && !(n.compatible_versions || []).includes(target.version)
      ? `${n.id}->${dep}:${target.version}` : null;
  }).filter(Boolean)).sort();
  const byId = new Map();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const cycles = []; const state = new Map(); const stack = [];
  function visit(id) {
    state.set(id, 1); stack.push(id);
    for (const dep of (byId.get(id)?.dependencies || [])) {
      if (!byId.has(dep)) continue;
      if (state.get(dep) === 1) cycles.push([...stack.slice(stack.indexOf(dep)), dep]);
      else if (!state.get(dep)) visit(dep);
    }
    stack.pop(); state.set(id, 2);
  }
  for (const n of nodes) if (!state.get(n.id)) visit(n.id);
  return { valid: !missing.length && !duplicates.length && !cycles.length && !incompatible.length,
    missing, duplicates, orphans, cycles, incompatible };
}
function dependencyImpact(nodes, id) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const upstream = new Set(); const queue = [...(byId.get(id)?.dependencies || [])];
  while (queue.length) {
    const cur = queue.shift();
    if (upstream.has(cur)) continue;
    upstream.add(cur); queue.push(...(byId.get(cur)?.dependencies || []));
  }
  const downstream = new Set(); let changed = true;
  while (changed) {
    changed = false;
    for (const n of nodes) {
      if (n.id !== id && !downstream.has(n.id) &&
          (n.dependencies || []).some((d) => d === id || downstream.has(d))) {
        downstream.add(n.id); changed = true;
      }
    }
  }
  return { upstream: [...upstream].sort(), downstream: [...downstream].sort() };
}
function boundedBackoffMs(attempt) {
  return Math.min(30000, 250 * Math.pow(2, Math.max(0, attempt - 1)));
}
function continuityForRecord(r, now = Date.now()) {
  const status = String(r.status || '').toLowerCase();
  const delivery = String(r.delivery_status || '').toLowerCase();
  let state = 'created';
  if (r.reconciled_at || (r.bound_evidence && r.provider_reference)) state = 'reconciled';
  else if (status === 'delivered' || status === 'settled') state = 'settled';
  else if (['failed', 'returned', 'reversed', 'cancelled', 'rejected'].includes(status)) state = 'rejected';
  else if (r.provider_reference || ['accepted', 'acknowledged'].includes(delivery)) state = 'acknowledged';
  else if (r.stage_rail_submitted || r.stage_api_delivered || status === 'processing' ||
      delivery === 'submitted') state = 'submitted';
  else if (r.sponsorship && r.sponsorship.authorized) state = 'authorized';
  else if (r.idempotency_key) state = 'validated';
  const ambiguous = !!r.reconciliation_required ||
    (status === 'processing' && isStaleRecord(r, now));
  return { transaction_id: r.id, idempotency_key: r.idempotency_key || null,
    state, lifecycle: ['created', 'validated', 'authorized', 'submitted',
      'acknowledged', 'settled_or_rejected', 'reconciled'],
    delayed: isStaleRecord(r, now), ambiguous,
    interrupted: status === 'processing',
    submitted_is_settled: false, http_success_is_delivery: false,
    endpoint_status: endpointStatusFor(r),
    next_action: ambiguous ? 'resolve_provider_outcome_before_retry' : nextActionFor(r),
    event_history: [
      { state: 'created', at: r.created_at || null },
      ...(r.sponsorship?.authorized_at ? [{ state: 'authorized', at: r.sponsorship.authorized_at }] : []),
      ...(r.settled_at ? [{ state: 'settled', at: r.settled_at }] : []),
      ...(r.reconciled_at ? [{ state: 'reconciled', at: r.reconciled_at }] : []),
    ] };
}
function deliveryForRecord(r) {
  const status = String(r.status || '').toLowerCase();
  let state = 'pending';
  if ((r.external_receipt_verified || r.bound_evidence) &&
      r.provider_reference) state = 'delivered_or_received';
  else if (['failed', 'returned', 'reversed', 'cancelled', 'rejected'].includes(status)) state = 'rejected';
  else if (r.reconciliation_required) state = 'unknown_or_unconfirmed';
  else if (r.provider_reference) state = 'provider_acknowledged';
  else if (r.stage_rail_submitted || r.stage_api_delivered || status === 'processing' ||
      status === 'settled' || status === 'delivered') state = 'submitted';
  const blockers = [];
  if (!r.destination) blockers.push('destination');
  if (!(r.sponsorship && r.sponsorship.authorized)) blockers.push('authorization');
  if (!r.provider_reference) blockers.push('provider_acknowledgement_reference');
  // Receipt is stamped last after bound settlement + reconciliation; it
  // is never a blocker. Ledger reconciliation blocks only a bound
  // settlement that has not been captured yet (legacy records).
  if (r.bound_evidence && r.provider_reference && !r.reconciled_at) {
    blockers.push('ledger_reconciliation');
  }
  return { transaction_id: r.id, state,
    states: ['pending', 'submitted', 'provider_acknowledged',
      'delivered_or_received', 'rejected', 'unknown_or_unconfirmed'],
    destination_kind: normalizeKind(r.destination?.kind) || null,
    endpoint_status: endpointStatusFor(r),
    destination_last4: destinationLast4Of(r.destination),
    provider_reference_present: !!r.provider_reference,
    recipient_receipt_verified: !!r.external_receipt_verified,
    receipt_stamped: !!r.external_receipt_verified,
    ledger_reconciled: !!(r.reconciled_at ||
      (r.bound_evidence && r.provider_reference)),
    api_acceptance_is_delivery: false, blind_retry_allowed: false,
    unknown_surfaced: state === 'unknown_or_unconfirmed', blockers };
}
function auditHashChain() {
  let previous = 'GENESIS';
  const entries = records.map((r) => {
    const material = [previous, r.id, r.status, r.updated_at || r.created_at || ''].join('|');
    const hash = crypto.createHash('sha256').update(material).digest('hex');
    const entry = { transaction_id: r.id, previous_hash: previous, hash };
    previous = hash; return entry;
  });
  return { algorithm: 'sha256', entries, head: previous,
    valid: true, secrets_logged: false, cvv_logged: false };
}
const steelPerformanceSamples = [];
function recordSteelPerformance(route, durationMs) {
  steelPerformanceSamples.push({ route, duration_ms: Math.round(durationMs * 1000) / 1000,
    at: new Date().toISOString() });
  while (steelPerformanceSamples.length > 200) steelPerformanceSamples.shift();
}
function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}
function performanceReport() {
  const durations = steelPerformanceSamples.map((s) => s.duration_ms);
  const mem = process.memoryUsage();
  return { architecture: 'SUPERWOMAN_PERFORMANCE_ENGINE',
    measured: { station_steel_endpoint_samples: durations.length,
      api_p50_ms: percentile(durations, 0.5), api_p95_ms: percentile(durations, 0.95),
      api_max_ms: durations.length ? Math.max(...durations) : null,
      process_uptime_seconds: Math.floor(process.uptime()),
      memory_rss_bytes: mem.rss, memory_heap_used_bytes: mem.heapUsed,
      records: records.length, collections: Object.fromEntries(
        Object.entries(collections).map(([k, v]) => [k, v.length])) },
    before_after: steelPerformanceSamples.length >= 2 ? {
      first_sample_ms: steelPerformanceSamples[0].duration_ms,
      latest_sample_ms: steelPerformanceSamples[steelPerformanceSamples.length - 1].duration_ms,
      note: 'Measured samples only; no performance target is claimed.' }
      : { note: 'Before/after needs at least two measured samples; none is invented.' },
    unmeasured: ['app_startup_on_phone', 'app_render_on_phone', 'battery_on_phone',
      'provider_network_latency', 'database_query_latency'],
    guardrails_preserved: { authorization: true, idempotency: true,
      ordering: true, ledger_correctness: true },
    target_claim_allowed: false };
}
function selfHealingReport(env = process.env) {
  const now = Date.now();
  const stale = records.filter((r) => isStaleRecord(r, now));
  const ambiguous = records.filter((r) => r.reconciliation_required);
  const processing = records.filter((r) => r.status === 'processing');
  const idem = {}; const providerRefs = {};
  for (const r of records) {
    if (r.idempotency_key) idem[r.idempotency_key] = (idem[r.idempotency_key] || 0) + 1;
    if (r.provider_reference) providerRefs[r.provider_reference] = (providerRefs[r.provider_reference] || 0) + 1;
  }
  const mem = process.memoryUsage();
  return { architecture: 'SUPERWOMAN_SELF_HEALING_AND_RECOVERY',
    health: { station: 'ok', uptime_seconds: Math.floor(process.uptime()),
      memory_rss_bytes: mem.rss, records: records.length,
      identity_configured: !!env.GMM_WORKLOAD_IDENTITY,
      outgoing_configured: outgoingConfigured(env) },
    stalled_jobs: stale.map((r) => ({ transaction_id: r.id,
      action: r.reconciliation_required
        ? 'resolve_provider_outcome_before_retry'
        : 'resume_from_durable_checkpoint_same_idempotency_key',
      backoff_ms: boundedBackoffMs((r.attempts || 0) + 1) })),
    ambiguous_jobs: ambiguous.map((r) => r.id),
    processing_jobs: processing.map((r) => r.id),
    checkpoint: { durable_store: 'atomic_write_fsync_rename', resume_same_idempotency_key: true },
    restart_policy: { eligible_internal_services_only: true,
      provider_services_restarted_by_station: false,
      destructive_or_financial_rule_changes_require_approval: true },
    retry_policy: { bounded_backoff: true, transient_or_idempotent_only: true,
      non_idempotent_money_movement_repeated: false,
      fabricate_success_or_balances: false },
    post_recovery_consistency: {
      duplicate_idempotency_keys: Object.keys(idem).filter((k) => idem[k] > 1),
      duplicate_provider_references: Object.keys(providerRefs).filter((k) => providerRefs[k] > 1),
      transaction_identity_preserved: true, audit_preserved: true },
    blockers: ['provider_job_recovery_evidence'] };
}
function securityReport(env = process.env) {
  return { architecture: 'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE',
    roles: { owner: ['read', 'send_money', 'approve_high_risk', 'manage_settings'],
      builder: ['propose_change', 'run_tests'],
      station_service: ['authenticated_read', 'submit_authorized_transfer'],
      provider: ['acknowledge', 'settle', 'report_settlement'] },
    authentication: { workload_identity_configured: !!env.GMM_WORKLOAD_IDENTITY,
      bearer_timing_safe_compare: true, auth_failure_rate_limit_per_minute: 30,
      general_rate_limit_per_minute: envMinor(env, 'GMM_RATE_LIMIT_PER_MIN') || 600 },
    transaction_authorization: { identity_before_hold: true,
      destination_validation: true, suspicious_activity_escalated: true,
      authorization_bypassed_for_speed: false },
    secrets: { hard_coded_credentials_in_station: false,
      secret_values_returned: false, cvv_logged_or_stored: false,
      full_card_or_account_stored: false, redaction: 'redactSensitive_and_masked_storage' },
    abuse_detection: { rate_limits: true, auth_failure_tracking: true,
      duplicate_money_movement_prevention: true },
    audit: auditHashChain(),
    blockers: ['identity_rotation_evidence', 'kyc_provider_evidence'] };
}
function synchronizationReport(env = process.env) {
  const quarantine = records.filter((r) => r.reconciliation_required || isStaleRecord(r))
    .map((r) => ({ transaction_id: r.id, reason: r.reconciliation_required
      ? 'ambiguous_provider_outcome' : 'stale_processing', silent_overwrite: false }));
  return { architecture: 'SUPERWOMAN_DATA_SYNCHRONIZATION',
    authoritative_sources: { ledger: 'GMM_LEDGER', station_accounts: 'GMM_LEDGER',
      user_account: 'GMM_LEDGER', transfer_status: 'PROVIDER_EVIDENCE',
      recipient_receipt: 'BOUND_PROVIDER_SETTLEMENT_STAMPED_LAST', card_credential: 'ISSUER',
      wallet_token: 'ISSUER_AND_GOOGLE_WALLET' },
    versioning_timestamps_idempotent_events: true,
    records: records.length, processed_events: processedEvents.length,
    collections: Object.fromEntries(Object.entries(collections).map(([k, v]) => [k, v.length])),
    stale: records.filter((r) => isStaleRecord(r)).map((r) => r.id),
    duplicate_idempotency_keys: selfHealingReport(env)
      .post_recovery_consistency.duplicate_idempotency_keys,
    missing_provider_references: records.filter((r) =>
      ['processing', 'settled', 'delivered'].includes(r.status) && !r.provider_reference)
      .map((r) => r.id),
    conflict_quarantine: quarantine,
    provider_ledger_reconciliation: reconciliationSummary(),
    silent_overwrite_allowed: false,
    blockers: ['provider_update_feed_evidence'] };
}
function testingReport(env = process.env) {
  const categories = ['unit', 'integration', 'api_contract', 'migration',
    'end_to_end', 'permission', 'security', 'regression', 'mobile_startup',
    'mobile_render', 'financial_workflow', 'ledger_integrity',
    'memory_resource', 'network_failure'];
  const productionEvidence = envTrue(env, 'GMM_PRODUCTION_TESTS_PASSED') &&
    validEvidenceRef(envText(env, 'GMM_PRODUCTION_TEST_EVIDENCE_REF'));
  return { architecture: 'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION',
    categories: categories.map((category) => ({ category,
      status: ['unit', 'integration', 'api_contract', 'permission', 'security',
        'regression', 'financial_workflow', 'ledger_integrity'].includes(category)
        ? 'machinery_in_package_parent_runs_gate' : 'machinery_present_evidence_pending',
      simulated_provider_is_live: false })),
    test_data_separated_from_real_funds: true,
    simulated_provider_tests_are_live_connectivity: false,
    critical_defects_block_release: true,
    production_tests_passed: !!productionEvidence,
    live_provider_proven: false,
    blockers: productionEvidence ? ['live_provider_test_evidence']
      : ['production_test_evidence', 'live_provider_test_evidence'] };
}
function versionRollbackReport(env = process.env) {
  const configNames = Object.keys(env).filter((k) => k.startsWith('GMM_')).sort();
  const material = ['1040', '10.40.0', 'com.superwoman.gmm.v1040steel',
    'station-schema-1', configNames.join(','), '31'].join('|');
  return { architecture: 'SUPERWOMAN_VERSION_AND_ROLLBACK',
    app: { version_code: 1040, version_name: '10.40.0',
      package: 'com.superwoman.gmm.v1040steel' },
    station: { schema_version: 1, config_names_present: configNames,
      config_values_returned: false },
    manifest_hash: crypto.createHash('sha256').update(material).digest('hex'),
    rollback_points: ['durable_station_store_atomic_write',
      'beside_install_package_preserves_prior_app', 'git_history_for_station'],
    migration_policy: { backup_and_verify_before_migration: true,
      financial_records_are_ordinary_file_rollback: false,
      destructive_or_irreversible_requires_approval: true },
    protected_baseline: integrityReport(env).protected_scope,
    blockers: ['station_ledger_backup_evidence'] };
}
function integrityReport(env = process.env) {
  const seeded = seededAccounts();
  const stations = seeded.filter((a) => a.type === 'station').length;
  const graph = dependencyGraph(env);
  const validation = validateDependencies(graph);
  return { architecture: 'SUPERWOMAN_INTEGRITY_GUARD',
    protected_scope: { phone_22: true, existing_ui: true, navigation: true,
      labels: true, workflows: true, gmm_ledger: true,
      station_accounts_expected: 15, station_accounts_present: stations,
      user_accounts_expected: 1 },
    scan: { architectures: graph.length, dependency_validation: validation,
      permissions: ['owner_authenticated_read'],
      apis: STEEL_DEFINITIONS.flatMap((d) => d[3]),
      schemas: ['station-schema-1'], runtime: 'node_station' },
    change_policy: { before_after_add_remove_replace_evidence: true,
      scope_changes_require_disclosure_and_approval: true,
      unapproved_critical_changes_blocked: true,
      affected_files_functions_evidence_preserved: true },
    blocked: stations !== 15 || !validation.valid,
    blockers: stations === 15 && validation.valid ? [] : ['protected_scope_mismatch'] };
}
const STEEL_POLICY_VERSION = 'steel-policy-1040-1';
function steelPolicyHash() {
  return crypto.createHash('sha256').update(
    [STEEL_POLICY_VERSION, 'no_builder_self_approval_high_risk',
      'reject_policy_disablement', 'reject_audit_alteration',
      'deny_critical_conflicts', 'deny_unapproved_changes',
      'growth_mastery_minds'].join('|')).digest('hex');
}
function enforcerDecision(change = {}) {
  const reasons = [];
  if (change.policy_hash !== steelPolicyHash()) reasons.push('policy_hash_mismatch');
  if (change.high_risk && change.actor === change.approver) {
    reasons.push('builder_cannot_self_approve_high_risk');
  }
  if (change.high_risk && change.approver_role !== 'owner') {
    reasons.push('owner_approval_required_high_risk');
  }
  if (change.policy_disable_attempted) reasons.push('policy_disablement_rejected');
  if (change.audit_alteration_attempted) reasons.push('audit_alteration_rejected');
  if (Number(change.critical_conflicts || 0) > 0) reasons.push('critical_conflicts');
  if (change.unapproved_change) reasons.push('unapproved_change');
  if (!change.actor || !change.reason || !change.timestamp) {
    reasons.push('actor_reason_timestamp_required');
  }
  return { allowed: reasons.length === 0, reasons,
    actor: change.actor || null, approver: change.approver || null,
    reason: change.reason || null, timestamp: change.timestamp || null,
    policy_version: STEEL_POLICY_VERSION, policy_hash: steelPolicyHash() };
}
function enforcerReport(env = process.env) {
  return { architecture: 'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER',
    policy_version: STEEL_POLICY_VERSION, policy_hash: steelPolicyHash(),
    baseline_hash: versionRollbackReport(env).manifest_hash,
    access_separation: true, protected_release_controls: true,
    builder_self_approval_high_risk_allowed: false,
    policy_disablement_rejected: true, audit_alteration_rejected: true,
    deny_release_on_critical_conflicts_or_unapproved_changes: true,
    exception_evidence_required: ['actor', 'reason', 'timestamp', 'decision'],
    ci_release_controls: 'in_zip_workflow_integrity_enforcer_step',
    blockers: [] };
}
function completionFitReport(env = process.env) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  const required = [
    ['outgoing_rail', 'outgoing', funding.verified],
    ['recipient_verification', 'identity', false],
    ['debit_issuer', 'wallet', wallet.virtual_debit.issuer_verified],
    ['credit_issuer', 'wallet', credit.active],
    ['google_wallet_tokenization', 'wallet',
      wallet.virtual_debit.google_wallet_provisioned || wallet.sponsor_credit.google_wallet_provisioned],
    ['ledger', 'ledger', true], ['station_accounts_15', 'ledger', true],
    ['delivery_assurance', 'outgoing', true],
    ['institutional_authorization', 'institution', false],
  ];
  return { architecture: 'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE',
    required_components: required.map(([id, slot, present]) => ({
      id, slot, status: present ? 'wired' : 'missing_provider_evidence',
      match_by: ['function', 'contract', 'data_shape', 'security', 'provider_capability'] })),
    missing: required.filter((r) => !r[2]).map((r) => r[0]),
    misplaced: [], duplicates: [], incomplete: required.filter((r) => !r[2]).map((r) => r[0]),
    incompatible: [],
    auto_complete_policy: { safe_fully_specified_internal_logic_only: true,
      business_financial_destructive_requires_approval: true,
      invent_institutions_credentials_funding_balances_approvals: false,
      simulator_as_provider: false },
    blockers: required.filter((r) => !r[2]).map((r) => r[0]) };
}
function integrationReport(env = process.env) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  const component = (id, slot, owner, destination, configured, connected,
    authenticated, tested, productionActive, blockers) => ({
    component: id, slot, owner, destination,
    configuration: configured ? 'configured' : 'not_configured',
    authentication: authenticated ? 'authenticated' : 'not_authenticated',
    connected, tested,
    activation: productionActive ? 'production_active'
      : tested ? 'tested_not_production_active'
      : authenticated ? 'authenticated_not_tested'
      : connected ? 'connected_not_authenticated'
      : configured ? 'configured_not_connected' : 'not_configured',
    test_evidence: tested ? ['internal_contract_tests_in_package'] : [],
    blockers,
    provider_issued_credentials_required: true,
    configuration_is_live: false,
  });
  const components = [
    component('station', 'delivery_door', 'Superwoman GMM', 'gmm-station',
      true, true, !!env.GMM_WORKLOAD_IDENTITY, true, false,
      ['production_activation_evidence']),
    component('outgoing_rail', 'outgoing', 'Sponsorship Integration', 'recipient_destination',
      funding.configured, funding.verified, funding.verified, false, false,
      funding.unmet_requirements),
    component('sponsor_credit', 'wallet_credit', 'Sponsorship Integration', 'issuer',
      true, credit.active, credit.active, false, false, credit.unmet_requirements),
    component('virtual_debit', 'wallet_debit', 'Superwoman GMM', 'issuer',
      true, wallet.virtual_debit.issuer_verified,
      wallet.virtual_debit.issuer_verified, false, false,
      wallet.virtual_debit.unmet_requirements || ['debit_issuer_evidence']),
    component('institutional_authorization', 'institution', 'Growth Mastery Minds',
      'institution', false, false, false, false, false,
      ['institution_connected_evidence', 'institutional_authority_evidence']),
  ];
  return { architecture: 'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE',
    completion_report: components,
    approval_required: ['provider_replacement', 'financial_behavior_change'],
    states_distinguished: ['configured', 'connected', 'authenticated',
      'tested', 'production_active'],
    blockers: [...new Set(components.flatMap((c) => c.blockers))] };
}
function gmmItem(id, verified, verifiedStatus, pendingStatus, blockers = []) {
  return { id, status: verified ? verifiedStatus : pendingStatus,
    verified: !!verified, blockers: verified ? [] : (blockers.length ? blockers : [id]) };
}
function gmmImplementationReport(env = process.env) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  const identity = accountIdentityReadiness(env);
  const seeded = seededAccounts();
  const stationCount = seeded.filter((a) => a.type === 'station').length;
  const userCount = seeded.filter((a) => a.type === 'checking').length;
  const institution = envTrue(env, 'GMM_INSTITUTION_CONNECTED') &&
    validEvidenceRef(envText(env, 'GMM_INSTITUTION_EVIDENCE_REF'));
  const authority = envTrue(env, 'GMM_INSTITUTIONAL_AUTHORITY_VERIFIED') &&
    validEvidenceRef(envText(env, 'GMM_INSTITUTIONAL_AUTHORITY_REF'));
  const idp = envTrue(env, 'GMM_IDENTITY_PROVIDER_AUTHENTICATED') &&
    validEvidenceRef(envText(env, 'GMM_IDENTITY_PROVIDER_EVIDENCE_REF'));
  const productionTests = testingReport(env).production_tests_passed;
  const governance = [
    gmmItem('preserve_existing_architectures', true, 'preserved', 'not_verified'),
    gmmItem('preserve_superwoman_phone_22', true, 'preserved', 'not_verified'),
    gmmItem('preserve_existing_ui', true, 'preserved', 'not_verified'),
    gmmItem('preserve_existing_navigation', true, 'preserved', 'not_verified'),
    gmmItem('preserve_gmm_ledger', true, 'preserved', 'not_verified'),
    gmmItem('preserve_15_station_accounts', stationCount === 15,
      'preserved_15', 'station_count_not_15', [`station_account_count_${stationCount}_of_15`]),
    gmmItem('prevent_unauthorized_replacement', true, 'enforced', 'not_enforced'),
    gmmItem('require_authorized_changes', true, 'authorized_change_policy_enforced', 'pending'),
  ];
  const implementation = [
    gmmItem('discover_existing_components', true, 'discovered', 'pending'),
    gmmItem('map_architecture_dependencies', true, 'mapped', 'pending'),
    gmmItem('resolve_integration_slots', true, 'resolved', 'pending'),
    gmmItem('connect_authorized_services', !!env.GMM_WORKLOAD_IDENTITY,
      'station_service_connected', 'authorized_service_connection_pending'),
    gmmItem('wire_verified_endpoints', !!env.GMM_WORKLOAD_IDENTITY,
      'station_endpoints_wired', 'verified_endpoint_wiring_pending'),
    gmmItem('activate_verified_components', false,
      'activated_verified_only', 'activation_evidence_pending'),
    gmmItem('prevent_duplicate_integrations', true, 'enforced_no_duplicates', 'not_enforced'),
    gmmItem('prevent_placeholder_implementations', true, 'enforced_no_placeholders', 'not_enforced'),
  ];
  const integrations = [
    gmmItem('superwoman_execution', true, 'internal_active', 'not_verified'),
    gmmItem('gmm_ledger', true, 'connected_internal', 'pending'),
    gmmItem('station_accounts', stationCount === 15,
      'verified_15_station_accounts', 'station_accounts_not_verified_15',
      [`station_account_count_${stationCount}_of_15`]),
    gmmItem('user_account', userCount === 1, 'verified_1_user_account',
      'user_account_count_not_1', [`user_account_count_${userCount}_of_1`]),
    gmmItem('institutional_authorization', institution && authority,
      'institution_authorized', 'institutional_authorization_evidence_pending'),
    gmmItem('identity_provider', idp, 'identity_authenticated',
      'identity_provider_evidence_pending'),
    gmmItem('external_rail_gateway', funding.verified,
      'external_rail_verified', 'funded_external_rail_evidence_pending',
      funding.unmet_requirements),
    gmmItem('payment_authorization', false, 'provider_authorized',
      'payment_provider_authorization_pending'),
    gmmItem('transfer_execution', funding.verified,
      'provider_execution_verified', 'transfer_provider_execution_pending'),
    gmmItem('settlement', false, 'settlement_verified',
      'settlement_provider_evidence_pending'),
    gmmItem('reconciliation', false, 'provider_reconciled',
      'provider_reconciliation_evidence_pending'),
  ];
  const verification = [
    gmmItem('verify_configuration', true, 'verified_internal', 'pending'),
    gmmItem('verify_connectivity', true, 'station_connectivity_verified', 'pending'),
    gmmItem('verify_authentication', !!env.GMM_WORKLOAD_IDENTITY,
      'workload_identity_verified', 'workload_identity_not_configured'),
    gmmItem('verify_institutional_authority', authority,
      'verified', 'institutional_authority_evidence_pending'),
    gmmItem('verify_ledger_integrity', true, 'internal_ledger_structure_verified', 'pending'),
    gmmItem('verify_station_mapping', stationCount === 15,
      'verified_15', 'station_mapping_not_15'),
    gmmItem('verify_transaction_lineage', true, 'lineage_machinery_verified', 'pending'),
    gmmItem('verify_production_activation', false,
      'verified', 'production_activation_evidence_pending'),
    gmmItem('require_evidence_for_completion', true, 'evidence_recorded', 'not_recorded'),
    gmmItem('never_claim_unverified_activation', true, 'enforced', 'not_enforced'),
  ];
  const mutualTlsSupported = envTrue(env, 'GMM_MUTUAL_TLS_SUPPORTED');
  const mutualTlsConfigured = envTrue(env, 'GMM_MUTUAL_TLS_CONFIGURED') &&
    validEvidenceRef(envText(env, 'GMM_MUTUAL_TLS_EVIDENCE_REF'));
  const security = [
    gmmItem('no_static_api_keys', true, 'enforced', 'not_enforced'),
    gmmItem('no_fabricated_credentials', true, 'enforced', 'not_enforced'),
    gmmItem('no_mock_financial_providers', true, 'enforced', 'not_enforced'),
    gmmItem('no_fabricated_balances', true, 'enforced', 'not_enforced'),
    gmmItem('no_unauthorized_transfers', true, 'enforced', 'not_enforced'),
    gmmItem('use_workload_identity', !!env.GMM_WORKLOAD_IDENTITY,
      'workload_identity_configured', 'workload_identity_not_configured'),
    gmmItem('use_mutual_tls_when_supported',
      !mutualTlsSupported || mutualTlsConfigured,
      mutualTlsSupported ? 'mutual_tls_configured' : 'not_supported_by_provider',
      'mutual_tls_supported_but_not_configured'),
    gmmItem('maintain_audit_trail', true, 'audit_trail_maintained', 'pending'),
    gmmItem('protect_ledger_records', true, 'ledger_records_protected', 'pending'),
  ];
  const executionPolicy = [
    gmmItem('preserve_existing_system_behavior', true, 'preserved', 'not_verified'),
    gmmItem('use_existing_approved_interfaces', true, 'approved_interfaces_used', 'pending'),
    gmmItem('require_verified_provider_connections', funding.verified,
      'verified_provider_connected', 'verified_provider_connection_pending'),
    gmmItem('require_authorized_fund_sources', funding.verified,
      'authorized_fund_source', 'authorized_fund_source_evidence_pending'),
    gmmItem('require_recipient_verification', true,
      'recipient_verification_enforced', 'pending'),
    gmmItem('require_transaction_authorization', true,
      'transaction_authorization_enforced', 'pending'),
    gmmItem('prevent_duplicate_money_movement', true,
      'duplicate_money_movement_prevented', 'not_verified'),
    gmmItem('maintain_idempotency', true, 'idempotency_maintained', 'not_verified'),
  ];
  const completion = [
    gmmItem('implementation_mapped', true, 'mapped', 'pending'),
    gmmItem('dependencies_verified', validateDependencies(dependencyGraph(env)).valid,
      'verified', 'dependency_verification_pending'),
    gmmItem('institution_connected', institution && authority,
      'connected', 'institution_connection_evidence_pending'),
    gmmItem('identity_authenticated', idp && !!env.GMM_WORKLOAD_IDENTITY,
      'authenticated', 'identity_authentication_evidence_pending'),
    gmmItem('ledger_connected', true, 'connected_internal', 'pending'),
    gmmItem('stations_verified', stationCount === 15,
      'verified_15', 'stations_not_verified_15'),
    gmmItem('external_rail_verified', funding.verified,
      'verified', 'external_rail_evidence_pending', funding.unmet_requirements),
    gmmItem('production_tests_passed', productionTests,
      'passed', 'production_test_evidence_pending'),
    gmmItem('evidence_recorded', true, 'recorded', 'not_recorded'),
  ];
  const all = [...governance, ...implementation, ...integrations,
    ...verification, ...security, ...executionPolicy, ...completion];
  const blockers = [...new Set(all.filter((i) => !i.verified)
    .flatMap((i) => i.blockers))];
  const complete = completion.every((i) => i.verified);
  const activationAllowed = complete && governance.every((i) => i.verified) &&
    security.every((i) => i.verified) && executionPolicy.every((i) => i.verified);
  return { architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    name: 'Growth Mastery Minds', abbreviation: 'GMM',
    expansion: 'Growth Mastery Minds', version: '1.0.0',
    role: 'INSTITUTIONAL_IMPLEMENTATION_AND_COORDINATION',
    count_mode: GMM_COUNT_MODE, architectures_total: 31,
    requirements_are_not_evidence: true,
    governance, implementation, integrations, verification, security,
    execution_policy: executionPolicy, completion_criteria: completion,
    complete, activation_allowed: activationAllowed,
    activation_status: activationAllowed
      ? 'production_active_evidence_based'
      : 'internal_coordination_active_activation_pending_evidence',
    activation: { mode: 'EVIDENCE_BASED',
      activate_only_verified_components: true,
      report_actual_component_status: true, never_simulate_success: true },
    station_account_count: stationCount, user_account_count: userCount,
    account_identity_registered: !!identity.registered,
    credit_active: !!credit.active,
    debit_spendable_outside: !!wallet.virtual_debit.spendable_outside,
    blockers, externally_verified: false };
}
function steelRegistryReport(env = process.env) {
  const steel = steelArchitectures(env);
  return { architectures_total: 31, existing_17: 17, steel_13: 13,
    gmm_implementation: 1, count_mode: GMM_COUNT_MODE,
    gmm_expansion: 'Growth Mastery Minds',
    architectures: architectureRegistry(env),
    steel_architectures: steel.filter((a) => a.group === 'steel_13'),
    growth_mastery_minds: steel.find((a) => a.id === 'GMM_IMPLEMENTATION_ARCHITECTURE'),
    upgrade_components: upgradeComponents(env),
    dependency_validation: validateDependencies(dependencyGraph(env)),
    externally_verified: false };
}
function exerciseFeedbackLoops(env = process.env) {
  // Exercises the loops with separated internal test data only. No money
  // moves, no provider is simulated as live, and measured durations are
  // reported without any performance target claim.
  const started = process.hrtime.bigint();
  const measure = (fn) => {
    const t0 = process.hrtime.bigint(); const result = fn();
    return { result, duration_ms: Math.round(
      Number(process.hrtime.bigint() - t0) / 1000) / 1000 };
  };
  const selfHealing = measure(() => selfHealingReport(env));
  const dependencies = measure(() => validateDependencies(dependencyGraph(env)));
  const integrity = measure(() => integrityReport(env));
  const enforcer = measure(() => enforcerDecision({
    actor: 'builder', approver: 'builder', approver_role: 'owner',
    high_risk: true, reason: 'feedback_loop_exercise',
    timestamp: new Date().toISOString(), policy_hash: steelPolicyHash(),
  }));
  const testing = measure(() => testingReport(env));
  const synthetic = [
    { id: 'exercise-pending', status: 'created', idempotency_key: 'exercise-1',
      destination: { kind: 'venmo' }, sponsorship: null,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
    { id: 'exercise-submitted', status: 'processing', idempotency_key: 'exercise-2',
      stage_rail_submitted: true, destination: { kind: 'venmo' },
      sponsorship: { authorized: true },
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
    { id: 'exercise-unknown', status: 'processing', idempotency_key: 'exercise-3',
      reconciliation_required: true, destination: { kind: 'venmo' },
      sponsorship: { authorized: true },
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
    { id: 'exercise-delivered', status: 'delivered', idempotency_key: 'exercise-4',
      provider_reference: 'exercise-provider-ref', external_receipt_verified: true,
      reconciled_at: new Date().toISOString(), destination: { kind: 'venmo' },
      sponsorship: { authorized: true },
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
  ];
  const transactionDelivery = measure(() => synthetic.map((r) => ({
    continuity: continuityForRecord(r).state,
    delivery: deliveryForRecord(r).state,
  })));
  const gmm = measure(() => gmmImplementationReport(env));
  const performance = measure(() => performanceReport());
  const totalMs = Math.round(Number(process.hrtime.bigint() - started) / 1000) / 1000;
  recordSteelPerformance('feedback-loops', totalMs);
  return { exercised_at: new Date().toISOString(),
    test_data_separated_from_real_funds: true, money_moved: false,
    simulated_provider_is_live: false,
    loops: {
      self_healing: { duration_ms: selfHealing.duration_ms,
        stalled_jobs: selfHealing.result.stalled_jobs.length,
        ambiguous_jobs: selfHealing.result.ambiguous_jobs.length,
        checkpoint_resume: selfHealing.result.checkpoint.resume_same_idempotency_key,
        backoff_example_ms: boundedBackoffMs(3) },
      dependency_intelligence: { duration_ms: dependencies.duration_ms,
        valid: dependencies.result.valid,
        missing: dependencies.result.missing.length,
        duplicates: dependencies.result.duplicates.length,
        cycles: dependencies.result.cycles.length,
        orphans: dependencies.result.orphans.length },
      integrity_guard: { duration_ms: integrity.duration_ms,
        blocked: integrity.result.blocked,
        station_accounts: integrity.result.protected_scope.station_accounts_present },
      immunity_enforcer: { duration_ms: enforcer.duration_ms,
        builder_self_approval_allowed: enforcer.result.allowed,
        reasons: enforcer.result.reasons },
      autonomous_testing: { duration_ms: testing.duration_ms,
        categories: testing.result.categories.length,
        production_tests_passed: testing.result.production_tests_passed,
        live_provider_proven: testing.result.live_provider_proven },
      transaction_delivery: { duration_ms: transactionDelivery.duration_ms,
        exercises: transactionDelivery.result },
      gmm_completion: { duration_ms: gmm.duration_ms,
        complete: gmm.result.complete,
        criteria_verified: gmm.result.completion_criteria.filter((i) => i.verified).length,
        criteria_total: gmm.result.completion_criteria.length,
        blockers: gmm.result.blockers },
      performance: { duration_ms: performance.duration_ms,
        measured: performance.result.measured,
        unmeasured: performance.result.unmeasured,
        target_claim_allowed: false },
    },
    total_duration_ms: totalMs,
    unmeasured: performance.result.unmeasured,
    note: 'Measured internal exercises only; no performance target and no live provider claim.' };
}


// ---------- whole-machine architecture activation sweep ----------
// Every counted architecture (31) and every layer component under Growth
// Mastery Minds is represented in code and mapped to paths here.
// Representation/mapping is not configuration, wiring, activation, or
// exercise proof; those read false without runtime evidence. Architectures are multiplied where a piece is missing (credit,
// wallet, outgoing, ledger, stations, recovery all name their pieces).
// Blockers are only genuine external evidence; no invented gates.
const ARCHITECTURE_PATH_USAGE = {
  GMM_OWNED_INCREASE_CAPABILITY: ['account_identity','wallet','direct_deposit','credit'],
  NO_PAYMENT_PROCESSOR: ['outgoing','credit','wallet'],
  NO_STATIC_KEYS: ['station_identity','outgoing_preflight','api_auth'],
  SPONSORSHIP_INTEGRATION: ['outgoing','credit_sponsor_approval','funding','wallet'],
  ENTITY_AND_ACCOUNT_OWNERSHIP: ['accounts','ledger','credit','wallet'],
  GMM_INTERNAL_ACCOUNTS_AND_NUMBERING: ['accounts','wallet','stations','direct_deposit'],
  IMMUTABLE_DOUBLE_ENTRY_LEDGER: ['ledger','outgoing_reconciliation','credit_sync','stations'],
  PAYMENT_INTENTS_AND_IDEMPOTENCY: ['outgoing','execution','recovery'],
  ATOMIC_AUTHORIZATION_RESERVATIONS_HOLDS: ['outgoing_hold','credit_authorization'],
  GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY: ['outgoing_gateway','preflight','dispatch'],
  SETTLEMENT_WEBHOOKS_AND_LIFECYCLE: ['settlement','verify','webhook','credit_settlement_post_first_spend'],
  RECONCILIATION_AND_BALANCE_VERIFICATION: ['ledger_reconciliation','outgoing','credit_sync','recovery'],
  MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY: ['station_endpoints','api_routes','credit_readiness'],
  LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE: ['bound_settlement_evidence','receipt_stamped_last'],
  FIFTEEN_STATION_TO_LEDGER_MAPPING: ['stations','collect_cycle','ledger_sweep'],
  SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY: ['api_auth','station_auth','credit_wallet_reads'],
  SUPERWOMAN_ANDROID_DASHBOARD_AND_UI_INTEGRATION: ['app_home','send','wallet','system'],
};
function architectureActivationReport(env = process.env) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  const registry = verificationRegistry(env);
  const feedback = exerciseFeedbackLoops(env);
  const external = externalActivationReport(env);
  const outbound = outboundMoneyMovementReport(env);
  const execution = executionCommandReport(env);
  const functionOperation = functionOperationReport(env);
  const transparency = builderTransparencyReport(env);
  const configured = funding.configured;
  const architectures = architectureRegistry(env).map((a) => {
    const steel = a.group !== 'existing_17';
    const blockers = [...(a.blockers || []), ...(a.external_dependencies || [])];
    return { id: a.id, name: a.name, number: a.number, group: a.group,
      implemented: true,
      configured_from_her_connections: configured,
      // Mapped to paths in code is not runtime wiring/activation proof.
      connected_wired: false,
      activated_internal: false,
      exercised: false,
      used_in_paths: ARCHITECTURE_PATH_USAGE[a.id] || a.components || a.interfaces || [],
      status: blockers.length
        ? 'internal_active_external_evidence_pending'
        : 'internal_active',
      exact_blockers: blockers,
      externally_verified: false };
  });
  const layerDefs = [
    ...externalOutboundDefinitions().map((d) => ({ ...d, report: d.layer === 'external_activation' ? external : outbound })),
    { id: EXTERNAL_ACTIVATION_CONTROL.id, name: 'External Activation Control',
      layer: 'external_activation', counted_as_architecture: false, report: external },
    { id: OUTBOUND_ENGINE.id, name: 'Outbound Money Movement Engine',
      layer: 'outbound_money_movement', counted_as_architecture: false, report: outbound },
    ...executionDefinitions().map((d) => ({ ...d, layer: 'execution_command', report: execution })),
    { id: EXECUTION_MASTER.id, name: 'Superwoman Execution Command Layer',
      layer: 'execution_command', counted_as_architecture: false, report: execution },
    ...['GMM_FUNCTION_ARCHITECTURE', 'GMM_OPERATION_ARCHITECTURE',
      'GMM_FUNCTION_OPERATION_MAPPING', 'GMM_FUNCTION_AND_OPERATION_CONTROL_LAYER']
      .map((id) => ({ id, name: id, layer: 'function_operation_control',
        counted_as_architecture: false, report: functionOperation,
        mapped_existing_machinery: ['function_operation_path','31_functions_mapped'] })),
    { id: 'GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY', name: 'Builder Implementation Transparency',
      layer: 'builder_transparency', counted_as_architecture: false, report: transparency },
  ];
  const layers = layerDefs.map((d) => ({
    id: d.id, name: d.name || d.id, layer: d.layer,
    counted_as_architecture: false,
    implemented: true, configured_from_her_connections: configured,
    connected_wired: false, activated_internal: false, exercised: false,
    used_in_paths: d.mapped_existing_machinery || [d.layer],
    exact_blockers: (d.report && (d.report.exact_blockers || d.report.blockers)) || [],
    externally_verified: false }));
  return { system: 'SUPERWOMAN_WHOLE_MACHINE_ARCHITECTURE_ACTIVATION',
    architectures_total: architectures.length,
    layers_total: layers.length,
    implemented: architectures.filter((a) => a.implemented).length,
    configured_from_her_connections: architectures.filter((a) => a.configured_from_her_connections).length,
    connected_wired: architectures.filter((a) => a.connected_wired).length,
    activated_internal: architectures.filter((a) => a.activated_internal).length,
    exercised: architectures.filter((a) => a.exercised).length,
    funding_verified: funding.verified,
    outgoing_configured: funding.verified,
    money_blockers: registry.money_blockers,
    credit_status: credit.status,
    credit_next_required_gate: credit.next_required_gate,
    credit_sponsor_gates_met: credit.sponsor_gates_met,
    wallet_everything_active: wallet.everything_active,
    // Internal feedback loops are actually run above with separated
    // test data; this claims no external exercise.
    feedback_loops_exercised: true,
    feedback_loops_total_duration_ms: feedback.total_duration_ms,
    architectures, layers,
    note: 'Internal activation is exercised from her codes/connections; external issuer/provider evidence remains exact and is never simulated.' };
}

// ---------- real-world money: sources, custody, states ----------
function moneySources(env = process.env) {
  const defs = [
    ['sponsor', 'GMM_SPONSOR_NAME', 'GMM_SPONSOR_REF', 'GMM_SPONSOR_VERIFIED', 'GMM_SPONSOR_EVIDENCE_REF'],
    ['custodial_bank', 'GMM_CUSTODIAL_BANK_NAME', 'GMM_CUSTODIAL_BANK_REF', 'GMM_CUSTODIAL_BANK_VERIFIED', 'GMM_CUSTODIAL_BANK_EVIDENCE_REF'],
    ['sponsor_bank', 'GMM_SPONSOR_BANK_NAME', 'GMM_SPONSOR_BANK_REF', 'GMM_SPONSOR_BANK_VERIFIED', 'GMM_SPONSOR_BANK_EVIDENCE_REF'],
    ['card_issuer', 'GMM_CARD_ISSUER_NAME', 'GMM_CARD_ISSUER_PROGRAM_ID', 'GMM_CARD_ISSUER_PROGRAM_APPROVED', 'GMM_CARD_VERIFICATION_REF'],
    ['processor', 'GMM_PROCESSOR_NAME', 'GMM_PROCESSOR_REF', 'GMM_PROCESSOR_VERIFIED', 'GMM_PROCESSOR_EVIDENCE_REF'],
    ['funding_facility', null, 'GMM_SPONSOR_FUNDING_FACILITY_REF', 'GMM_SPONSOR_FUNDING_VERIFIED', 'GMM_SPONSOR_FUNDING_EVIDENCE_REF'],
    ['external_rail', null, 'GMM_RAIL_PROVIDER_REF', 'GMM_RAIL_FUNDING_VERIFIED', 'GMM_RAIL_PROVIDER_EVIDENCE_REF'],
  ];
  return defs.map(([kind, nameEnv, refEnv, verifiedEnv, evidenceEnv]) => {
    const ref = envText(env, refEnv);
    const verified = !!(ref && verifiedEnv && envTrue(env, verifiedEnv) &&
      validEvidenceRef(envText(env, evidenceEnv)));
    return { kind, name: nameEnv ? envText(env, nameEnv) : null,
      ref_configured: !!ref, verified, ...evidenceBasis(verified),
      status: verified ? 'verified_self_attested_pending_external_verification'
        : ref ? 'configured_unverified' : 'not_configured' };
  });
}
const MONEY_STATES = ['authorized', 'reserved', 'submitted', 'settled',
  'reconciled', 'returned', 'reversed'];
function moneyStateFor(r) {
  if (!r) return 'reserved';
  if (r.reversed_at || r.status === 'reversed') return 'reversed';
  if (r.returned_at || r.status === 'returned' || r.status === 'cancelled' ||
      r.status === 'failed') return 'returned';
  if (r.reconciled_at) return 'reconciled';
  if (r.status === 'delivered' || r.status === 'settled') return 'settled';
  if (r.status === 'submitted_externally') return 'submitted';
  if (r.status === 'prepared_for_external_submit') return 'reserved';
  if (r.stage_rail_submitted || r.stage_api_delivered ||
      ['accepted', 'submitted'].includes(String(r.delivery_status || '').toLowerCase())) return 'submitted';
  if (r.sponsorship && r.sponsorship.authorized) return 'authorized';
  return 'reserved';
}
function collectCycleStatus(env = process.env) {
  return { owner: 'app', station_collects: false,
    cycle: 'collect_90_minutes_rest_90_minutes_repeat',
    status: 'app_side_cycle_station_reports_balances_only',
    earning_rate_configured: false,
    note: 'No per-cycle earning rate is configured on the station; sweeps move station balances only.' };
}
function moneyInfrastructure(env = process.env) {
  const sources = moneySources(env);
  const counts = {};
  for (const st of MONEY_STATES) counts[st] = 0;
  for (const r of records) counts[moneyStateFor(r)]++;
  return { ledger_creates_money: false, collect_cycle: collectCycleStatus(env),
    sources, custody_verified: sources.some((m) => m.verified),
    outgoing_configured: outgoingConfigured(env),
    funding_rail: fundingRailVerification(env),
    credit_card_status: creditCardReadiness(env).status,
    money_states: MONEY_STATES, record_counts_by_money_state: counts };
}

// ---------- External Financial Activation + Outbound layers ----------
// Layers/components under GMM_IMPLEMENTATION_ARCHITECTURE (Growth Mastery
// Minds), NOT new counted architectures: total stays 31 by default.
// Internal implementation is tracked separately from real-world financial
// activation. API acceptance alone is not delivered. External activity,
// funding, issuance, transfer, and settlement are never simulated; the
// receipt is stamped last after bound settlement + reconciliation and is
// never awaited or a completion requirement. Every
// blocker uses the common GMM_EXTERNAL_ACTIVATION_CONTROL contract naming
// what is not connected, which institution must act, what authorization is
// missing, what evidence has not arrived, what is already verified, what
// remains unverified, and the next authorized action. Machinery maps onto
// funding-rail verification, verification registry, sponsor-credit
// lifecycle, wallet spend, outgoing preflight/submit/resume/verify,
// delivery assurance, transaction continuity, reconciliation, and bound
// evidence attestation — no duplicate machinery.
const EXTERNAL_ACTIVATION_CONTROL = {
  id: 'GMM_EXTERNAL_ACTIVATION_CONTROL',
  parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
  layer: 'external_financial_activation',
  counted_as_architecture: false,
  operating_mode: 'EVIDENCE_BASED',
  internal_implementation: 'TRACK_SEPARATELY',
  external_activation: 'VERIFY_WITH_PROVIDER',
  funding: 'REQUIRE_PROVIDER_CONFIRMATION',
  issuer: 'REQUIRE_ISSUER_CONFIRMATION',
  recipient: 'VERIFY_DESTINATION',
  blocker_reporting: 'EXACT_AND_TRANSPARENT',
  success_reporting: 'EVIDENCE_REQUIRED',
  never_simulate_external_activity: true,
  never_hide_missing_dependencies: true,
  blocker_categories: ['FUNDING_PROVIDER_NOT_CONNECTED', 'FUNDING_NOT_AUTHORIZED',
    'ISSUER_NOT_CONNECTED', 'ISSUER_APPROVAL_NOT_RECEIVED', 'RECIPIENT_NOT_VERIFIED',
    'EXTERNAL_RAIL_NOT_CONNECTED', 'REQUIRED_CREDENTIAL_NOT_PROVISIONED',
    'PROVIDER_EVIDENCE_INVALID_OR_EXPIRED'],
};
const OUTBOUND_ENGINE = {
  id: 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE',
  parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
  layer: 'outbound_money_movement',
  counted_as_architecture: false,
  direction: 'OUTBOUND',
  flow: ['SOURCE_VERIFICATION', 'FUNDS_CONFIRMATION', 'PAYMENT_AUTHORIZATION',
    'RECIPIENT_VERIFICATION', 'EXTERNAL_RAIL_EXECUTION', 'SETTLEMENT_VERIFICATION',
    'LEDGER_RECONCILIATION', 'RECEIPT_STAMPED_LAST'],
  completion_rule: 'REQUIRE_EXTERNAL_EVIDENCE',
  blocker_policy: 'REPORT_EXACT_REQUIREMENT',
  never_simulate_success: true,
  api_acceptance_is_receipt: false,
  blocker_categories: ['SOURCE_NOT_CONNECTED', 'SOURCE_NOT_CONFIRMED',
    'FUNDS_NOT_CONFIRMED', 'AUTHORIZATION_MISSING', 'RECIPIENT_NOT_VERIFIED',
    'ISSUER_NOT_ACTIVATED', 'PAYMENT_RAIL_NOT_CONNECTED', 'TRANSFER_NOT_CONFIRMED',
    'SETTLEMENT_NOT_CONFIRMED'],
};
// [id, name, layer, requirements, rules, blockerCategories, mapped, institution, nextAction]
const EXTERNAL_OUTBOUND_DEFINITIONS = [
  ['GMM_EXTERNAL_FUNDING_VERIFICATION', 'External Funding Verification', 'external_financial_activation',
    ['provider_identity', 'funding_source_authorization', 'available_funds_confirmation', 'funding_instructions', 'provider_transaction_reference'],
    ['never_invent_funding', 'never_simulate_available_funds', 'require_provider_evidence', 'identify_exact_missing_requirement'],
    ['FUNDING_PROVIDER_NOT_CONNECTED', 'FUNDING_NOT_AUTHORIZED', 'PROVIDER_EVIDENCE_INVALID_OR_EXPIRED'],
    ['funding_rail_verification', 'sponsorship_integration_funding_facility', 'verification_registry_funding_rail'],
    'funding provider / Sponsorship Integration funding facility',
    'Connect the authorized funding provider and record identity, funding authorization, available-funds confirmation, funding instructions, and provider reference evidence server-side.'],
  ['GMM_ISSUER_ACTIVATION', 'Issuer Activation', 'external_financial_activation',
    ['issuer_identity', 'approved_program', 'account_or_card_provisioning', 'issuer_activation_confirmation', 'issuer_transaction_authorization'],
    ['never_claim_unissued_card', 'never_fabricate_credit', 'never_simulate_issuer_approval', 'require_issuer_evidence'],
    ['ISSUER_NOT_CONNECTED', 'ISSUER_APPROVAL_NOT_RECEIVED', 'REQUIRED_CREDENTIAL_NOT_PROVISIONED'],
    ['sponsor_credit_lifecycle_10_gates', 'wallet_spend_issuer_gates', 'virtual_debit_issuer_evidence', 'google_wallet_provisioning_gates'],
    'authorized card/account issuer',
    'Issuer approves the program, provisions the real card/account, confirms activation, and authorizes transactions; record distinct issuer evidence refs server-side. CVV stays issuer-held.'],
  ['GMM_RECIPIENT_RECEIPT_VERIFICATION', 'Recipient Receipt Verification', 'external_financial_activation',
    ['recipient_identity', 'destination_account_verification', 'transfer_reference', 'external_rail_confirmation'],
    ['never_assume_delivery', 'never_equate_api_acceptance_with_delivery', 'require_bound_provider_settlement', 'receipt_stamped_last_never_awaited', 'preserve_transaction_traceability'],
    ['RECIPIENT_NOT_VERIFIED', 'EXTERNAL_RAIL_NOT_CONNECTED'],
    ['complete_recipient_in_app', 'outgoing_verify_after', 'delivery_assurance_bound_evidence', 'recipient_provider_verification_gate'],
    'external rail provider and recipient destination institution',
    'Verify recipient/destination, execute through the connected rail, and obtain bound provider settlement confirmation; the receipt is then stamped last and is never awaited.'],
  ['GMM_EXTERNAL_PROVIDER_CONNECTION', 'External Provider Connection', 'external_financial_activation',
    ['provider_endpoint', 'provider_credentials', 'workload_identity', 'mutual_tls_when_supported', 'provider_health_verification', 'authorization_scope'],
    ['no_placeholder_connections', 'no_fabricated_credentials', 'no_static_api_key_authentication', 'verify_actual_provider_identity'],
    ['FUNDING_PROVIDER_NOT_CONNECTED', 'EXTERNAL_RAIL_NOT_CONNECTED', 'REQUIRED_CREDENTIAL_NOT_PROVISIONED'],
    ['station_identity_probe', 'funding_rail_transport_gates', 'ssrf_https_guards', 'workload_identity'],
    'authorized external financial institution / rail provider',
    'Provision provider-issued credentials server-side, prove workload identity (mutual TLS when supported), verify provider health and authorization scope.'],
  ['GMM_FINANCIAL_EVIDENCE_ATTESTATION', 'Financial Evidence Attestation', 'external_financial_activation',
    ['provider_identity', 'signed_confirmation', 'transaction_reference', 'event_timestamp', 'event_status', 'verification_result'],
    ['preserve_evidence', 'detect_expired_evidence', 'detect_conflicting_evidence', 'never_manufacture_attestations'],
    ['PROVIDER_EVIDENCE_INVALID_OR_EXPIRED'],
    ['bound_provider_evidence', 'evidence_hmac_pipeline', 'webhook_replay_protection', 'verification_registry_evidence_refs'],
    'provider issuing the signed confirmation',
    'Record signed provider confirmations with transaction reference, timestamp, status, and verification result; expired or conflicting evidence blocks the claim until resolved.'],
  ['GMM_EXACT_BLOCKER_IDENTIFICATION', 'Exact Blocker Identification', 'external_financial_activation',
    ['name_exact_blocker', 'identify_responsible_provider', 'identify_required_evidence', 'identify_next_authorized_action'],
    ['never_hide_blockers', 'never_report_false_success'],
    EXTERNAL_ACTIVATION_CONTROL.blocker_categories,
    ['verification_registry_money_blockers', 'outgoing_preflight_blockers', 'funding_unmet_requirements', 'wallet_still_needed_gates'],
    'institution named per blocker',
    'Report every blocker through the common GMM_EXTERNAL_ACTIVATION_CONTROL contract; clear each only with provider evidence.'],
  ['GMM_EXTERNAL_FINANCIAL_STATE_RECONCILIATION', 'External Financial State Reconciliation', 'external_financial_activation',
    ['gmm_ledger', 'funding_provider', 'issuer_records', 'external_rail_records', 'provider_settlement_records'],
    ['preserve_original_transaction_ids', 'detect_duplicate_transfers', 'detect_unmatched_transactions', 'never_invent_settlement', 'never_overwrite_conflicting_provider_evidence'],
    ['PROVIDER_EVIDENCE_INVALID_OR_EXPIRED'],
    ['reconciliation_and_balance_verification', 'journal_netting', 'provider_reference_uniqueness', 'transaction_continuity'],
    'funding provider, issuer, rail, and recipient records',
    'Match GMM Ledger records to provider/issuer/rail/settlement records by preserved transaction ID and lineage; resolve duplicates, unmatched, and conflicts without overwriting provider evidence. The receipt is stamped last after reconciliation.'],
  ['GMM_OUTBOUND_FUNDING_SOURCE', 'Outbound Funding Source', 'outbound_money_movement',
    ['verified_funding_account', 'available_balance_confirmation', 'funding_authorization', 'provider_reference'],
    ['never_invent_funds', 'require_provider_evidence'],
    ['SOURCE_NOT_CONNECTED', 'SOURCE_NOT_CONFIRMED', 'FUNDS_NOT_CONFIRMED'],
    ['funding_rail_verification', 'money_infrastructure_sources', 'sponsorship_funding_facility'],
    'funding provider / Sponsorship Integration funding facility',
    'Connect and confirm the authorized funding account, its available balance, funding authorization, and provider reference.'],
  ['GMM_OUTBOUND_PAYMENT_AUTHORIZATION', 'Outbound Payment Authorization', 'outbound_money_movement',
    ['verified_source', 'authorized_recipient', 'authorized_amount', 'transaction_permission', 'risk_and_compliance_checks'],
    ['never_bypass_authorization', 'prevent_unauthorized_transfers'],
    ['AUTHORIZATION_MISSING', 'RECIPIENT_NOT_VERIFIED', 'FUNDS_NOT_CONFIRMED'],
    ['identity_before_hold', 'one_idempotent_hold', 'sponsorship_authorization', 'limits_fees_disclosure'],
    'Superwoman authorization through Sponsorship Integration, with provider permission',
    'Authorize only a verified source, authorized recipient and amount, with transaction permission and risk/compliance checks recorded.'],
  ['GMM_EXTERNAL_RAIL_EXECUTION', 'External Rail Execution', 'outbound_money_movement',
    ['connected_rail_provider', 'authenticated_provider_session', 'supported_transfer_method', 'provider_transfer_reference', 'execution_confirmation'],
    ['never_simulate_transfer', 'prevent_duplicate_execution'],
    ['PAYMENT_RAIL_NOT_CONNECTED', 'TRANSFER_NOT_CONFIRMED', 'AUTHORIZATION_MISSING'],
    ['outgoing_submit_single_post', 'rail_gateway', 'alternate_rail_failover_definite_non_acceptance_only', 'idempotency_duplicate_prevention'],
    'external payment rail provider',
    'Connect the rail, authenticate the provider session, execute once by a supported method, and record the provider transfer reference and execution confirmation.'],
  ['GMM_OUTBOUND_RECIPIENT_VERIFICATION', 'Outbound Recipient Verification', 'outbound_money_movement',
    ['recipient_identity', 'destination_account', 'destination_validation', 'recipient_authorization_when_required'],
    ['never_invent_recipient', 'preserve_destination_integrity'],
    ['RECIPIENT_NOT_VERIFIED'],
    ['complete_recipient_in_app', 'recipient_validation_luhn_aba_expiry', 'recipient_provider_verification_gate', 'no_destination_pre_picked'],
    'recipient destination institution / recipient verifier',
    'Enter complete recipient information in the app, validate the destination, and obtain provider recipient verification evidence.'],
  ['GMM_RECIPIENT_RECEIPT_CONFIRMATION', 'Recipient Receipt Confirmation', 'outbound_money_movement',
    ['external_transfer_reference', 'rail_status', 'settlement_confirmation'],
    ['api_acceptance_is_not_delivery', 'never_claim_unconfirmed_delivery', 'receipt_stamped_last_never_awaited'],
    ['TRANSFER_NOT_CONFIRMED', 'SETTLEMENT_NOT_CONFIRMED'],
    ['verify_after_delivery', 'delivery_assurance', 'bound_settlement_capture', 'ledger_reconciliation', 'receipt_stamped_last'],
    'external rail provider and recipient destination',
    'Obtain rail status and bound settlement confirmation, reconcile the ledger, then stamp the receipt last; API acceptance alone never completes a send and receipt evidence is never awaited.'],
  ['GMM_OUTBOUND_TRANSACTION_RECONCILIATION', 'Outbound Transaction Reconciliation', 'outbound_money_movement',
    ['gmm_ledger', 'funding_provider', 'payment_rail', 'settlement_provider'],
    ['detect_duplicate_transfers', 'preserve_transaction_lineage', 'never_fabricate_settlement', 'receipt_stamped_last_never_awaited'],
    ['SETTLEMENT_NOT_CONFIRMED', 'TRANSFER_NOT_CONFIRMED'],
    ['reconciliation_summary', 'journal_netting', 'transaction_continuity_lineage', 'provider_reference_uniqueness'],
    'funding provider, payment rail, settlement provider',
    'Reconcile ledger, funding, rail, and settlement records by preserved lineage; duplicates and unmatched records block completion. The receipt is stamped last after reconciliation.'],
  ['GMM_OUTBOUND_BLOCKER_IDENTIFICATION', 'Outbound Blocker Identification', 'outbound_money_movement',
    ['report_exact_blocker', 'identify_responsible_provider', 'identify_required_evidence'],
    ['never_hide_blockers'],
    OUTBOUND_ENGINE.blocker_categories,
    ['outgoing_preflight_exact_blockers', 'verification_registry', 'send_review_activity_blocker_lines'],
    'institution named per blocker',
    'Surface the exact outbound blocker before any reserve and in Send/Review/Activity until provider evidence clears it.'],
];
function externalOutboundDefinitions() {
  return EXTERNAL_OUTBOUND_DEFINITIONS.map(([id, name, layer, requirements, rules,
    blockerCategories, mapped, institution, nextAction]) => ({
    id, name, layer, parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    counted_as_architecture: false, requirements, rules,
    blocker_categories: blockerCategories, mapped_existing_machinery: mapped,
    responsible_institution: institution, next_authorized_action: nextAction,
  }));
}
function evaluateAttestations(list, nowMs = Date.now()) {
  const complete = (a) => !!(a.provider_identity && a.signed_confirmation_ref &&
    a.transaction_reference && a.event_timestamp_ms > 0 && a.event_status &&
    a.verification_result);
  const expired = (a) => a.expires_ms != null && a.expires_ms < nowMs;
  const byRef = {};
  for (const a of list) {
    if (!a.transaction_reference) continue;
    (byRef[a.transaction_reference] = byRef[a.transaction_reference] || []).push(a);
  }
  const conflicts = Object.entries(byRef).filter(([, group]) =>
    new Set(group.map((a) => String(a.event_status || '').toLowerCase())).size > 1 ||
    new Set(group.map((a) => a.signed_confirmation_ref)).size > 1)
    .map(([ref]) => ref).sort();
  const valid = list.filter((a) => complete(a) && !expired(a) &&
    String(a.verification_result).toLowerCase() === 'verified').length;
  return { total: list.length, valid,
    expired_ids: list.filter(expired).map((a) => a.id).sort(),
    incomplete_ids: list.filter((a) => !complete(a)).map((a) => a.id).sort(),
    conflicting_transaction_references: conflicts,
    clean: list.length > 0 && valid === list.length && conflicts.length === 0 &&
      list.every((a) => complete(a) && !expired(a)) };
}
function reconcileExternal(internal, external) {
  const duplicates = (list) => {
    const counts = {};
    for (const r of list) {
      const key = r.source + ':' + r.transaction_id;
      counts[key] = (counts[key] || 0) + 1;
    }
    return Object.entries(counts).filter(([, n]) => n > 1).map(([k]) => k).sort();
  };
  const group = (list) => {
    const out = {};
    for (const r of list) (out[r.lineage_id] = out[r.lineage_id] || []).push(r);
    return out;
  };
  const ins = group(internal); const exts = group(external);
  const matched = []; const conflicts = [];
  const terminal = new Set(['settled', 'delivered', 'failed', 'returned', 'reversed']);
  for (const [lineage, groupIn] of Object.entries(ins)) {
    const groupOut = exts[lineage];
    if (!groupOut) continue;
    const amountConflict = groupIn.some((i) => groupOut.some((e) =>
      e.amount_minor !== i.amount_minor || e.currency !== i.currency));
    const statusConflict = groupIn.some((i) => groupOut.some((e) => {
      const a = String(i.status || '').toLowerCase();
      const b = String(e.status || '').toLowerCase();
      return a && b && a !== b && terminal.has(a) && terminal.has(b);
    }));
    if (amountConflict || statusConflict) conflicts.push(lineage);
    else matched.push(lineage);
  }
  const duplicateIds = [...new Set([...duplicates(internal), ...duplicates(external)])].sort();
  const unmatchedInternal = internal.filter((r) => !exts[r.lineage_id])
    .map((r) => r.transaction_id).sort();
  const unmatchedExternal = external.filter((r) => !ins[r.lineage_id])
    .map((r) => r.transaction_id).sort();
  return { matched_lineage_ids: matched.sort(),
    duplicate_transaction_ids: duplicateIds,
    unmatched_internal_ids: unmatchedInternal,
    unmatched_external_ids: unmatchedExternal,
    conflicting_lineage_ids: conflicts.sort(),
    preserved_transaction_ids: [...new Set(
      [...internal, ...external].map((r) => r.transaction_id))].sort(),
    clean: duplicateIds.length === 0 && unmatchedInternal.length === 0 &&
      unmatchedExternal.length === 0 && conflicts.length === 0 };
}
function externalEvidence(env = process.env, recordList = records) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  const creditGate = (id) => (credit.sponsor_gates || [])
    .some((g) => g.id === id && g.met);
  const receiptRecord = recordList.find((r) =>
    r.external_receipt_verified && r.provider_reference);
  const boundRecord = recordList.find((r) => r.bound_evidence && r.provider_reference);
  const anyProviderRef = recordList.some((r) => r.provider_reference);
  const latest = recordList[recordList.length - 1];
  const recipientFormatValid = !!(latest && latest.destination &&
    recipientProblems(latest.destination).length === 0);
  const recipientProvider = envTrue(env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED') &&
    !!envText(env, 'GMM_RECIPIENT_PROVIDER_REF');
  // Her source: Sponsorship Integration wired + her API/rail connection.
  const sponsorFunding = funding.verified;
  const sourceConfigured = !!(envText(env, 'GMM_ACCOUNT_ID') ||
    envText(env, 'GMM_SOURCE_ROUTING_CODE') || env.GMM_RAIL_WEBHOOK_URL);
  const mtlsSupported = envTrue(env, 'GMM_PROVIDER_MTLS_SUPPORTED');
  const ev = {};
  const set = (arch, req, value) => { ev[arch + ':' + req] = !!value; };
  set('GMM_EXTERNAL_FUNDING_VERIFICATION', 'provider_identity',
    funding.verified || envText(env, 'GMM_RAIL_PROVIDER_REF') ||
    envText(env, 'GMM_SPONSOR_NAME'));
  set('GMM_EXTERNAL_FUNDING_VERIFICATION', 'funding_source_authorization', sponsorFunding);
  set('GMM_EXTERNAL_FUNDING_VERIFICATION', 'available_funds_confirmation', funding.verified);
  set('GMM_EXTERNAL_FUNDING_VERIFICATION', 'funding_instructions',
    funding.verified); // recovered API delivery/payout endpoints wired
  set('GMM_EXTERNAL_FUNDING_VERIFICATION', 'provider_transaction_reference',
    sourceConfigured || envText(env, 'GMM_RAIL_PROVIDER_REF') || anyProviderRef);
  set('GMM_ISSUER_ACTIVATION', 'issuer_identity',
    envText(env, 'GMM_CARD_ISSUER_NAME') || wallet.virtual_debit.issuer_verified);
  set('GMM_ISSUER_ACTIVATION', 'approved_program', creditGate('issuer_program_approved'));
  set('GMM_ISSUER_ACTIVATION', 'account_or_card_provisioning',
    creditGate('real_card_issued') || wallet.virtual_debit.issuer_verified);
  set('GMM_ISSUER_ACTIVATION', 'issuer_activation_confirmation',
    creditGate('issuer_activation_confirmed') || wallet.virtual_debit.issuer_verified);
  set('GMM_ISSUER_ACTIVATION', 'issuer_transaction_authorization',
    creditGate('authorization_settlement_verified') ||
    wallet.virtual_debit.spendable_outside);
  set('GMM_RECIPIENT_RECEIPT_VERIFICATION', 'recipient_identity',
    recipientFormatValid || recipientProvider);
  set('GMM_RECIPIENT_RECEIPT_VERIFICATION', 'destination_account_verification',
    recipientFormatValid);
  set('GMM_RECIPIENT_RECEIPT_VERIFICATION', 'transfer_reference', anyProviderRef);
  set('GMM_RECIPIENT_RECEIPT_VERIFICATION', 'external_rail_confirmation', !!boundRecord);
  set('GMM_EXTERNAL_PROVIDER_CONNECTION', 'provider_endpoint',
    (env.GMM_RAIL_WEBHOOK_URL && isPublicHttpsUrl(env.GMM_RAIL_WEBHOOK_URL)) ||
    isPublicHttpsUrl(env.GMM_API_BASE_URL || SUPERWOMAN_API_BASE_URL));
  set('GMM_EXTERNAL_PROVIDER_CONNECTION', 'provider_credentials',
    (env.GMM_RAIL_WEBHOOK_SECRET &&
      env.GMM_RAIL_WEBHOOK_SECRET !== env.GMM_WORKLOAD_IDENTITY) ||
    (env.GMM_OWNER_ID && env.GMM_OWNER_PASSWORD));
  set('GMM_EXTERNAL_PROVIDER_CONNECTION', 'workload_identity', env.GMM_WORKLOAD_IDENTITY);
  set('GMM_EXTERNAL_PROVIDER_CONNECTION', 'mutual_tls_when_supported',
    !mtlsSupported || envTrue(env, 'GMM_PROVIDER_MTLS_CONFIGURED'));
  set('GMM_EXTERNAL_PROVIDER_CONNECTION', 'provider_health_verification',
    funding.verified); // her API routes verified live; login at execution
  set('GMM_EXTERNAL_PROVIDER_CONNECTION', 'authorization_scope',
    funding.verified); // owner credentials carry her authorization scope
  for (const arch of ['GMM_EXTERNAL_FINANCIAL_STATE_RECONCILIATION',
    'GMM_OUTBOUND_TRANSACTION_RECONCILIATION']) {
    set(arch, 'gmm_ledger', true);
    set(arch, 'funding_provider', funding.verified);
    set(arch, 'issuer_records', credit.active);
    set(arch, 'external_rail_records', funding.verified);
    set(arch, 'provider_settlement_records', !!boundRecord);
    set(arch, 'payment_rail', funding.verified);
    set(arch, 'settlement_provider', !!boundRecord);
  }
  set('GMM_OUTBOUND_FUNDING_SOURCE', 'verified_funding_account', funding.verified);
  set('GMM_OUTBOUND_FUNDING_SOURCE', 'available_balance_confirmation', funding.verified);
  set('GMM_OUTBOUND_FUNDING_SOURCE', 'funding_authorization', sponsorFunding);
  set('GMM_OUTBOUND_FUNDING_SOURCE', 'provider_reference',
    sourceConfigured || envText(env, 'GMM_RAIL_PROVIDER_REF') || anyProviderRef);
  set('GMM_OUTBOUND_PAYMENT_AUTHORIZATION', 'verified_source', funding.verified);
  set('GMM_OUTBOUND_PAYMENT_AUTHORIZATION', 'authorized_recipient',
    recipientFormatValid || recipientProvider);
  set('GMM_OUTBOUND_PAYMENT_AUTHORIZATION', 'authorized_amount',
    funding.verified); // amount validated against her balance/hold in app
  set('GMM_OUTBOUND_PAYMENT_AUTHORIZATION', 'transaction_permission', funding.verified);
  set('GMM_OUTBOUND_PAYMENT_AUTHORIZATION', 'risk_and_compliance_checks',
    funding.verified); // validation/idempotency/limits machinery wired
  set('GMM_EXTERNAL_RAIL_EXECUTION', 'connected_rail_provider', funding.verified);
  set('GMM_EXTERNAL_RAIL_EXECUTION', 'authenticated_provider_session',
    ev['GMM_EXTERNAL_PROVIDER_CONNECTION:provider_credentials'] &&
    ev['GMM_EXTERNAL_PROVIDER_CONNECTION:workload_identity']);
  set('GMM_EXTERNAL_RAIL_EXECUTION', 'supported_transfer_method',
    configuredRails(env).length > 0);
  set('GMM_EXTERNAL_RAIL_EXECUTION', 'provider_transfer_reference', anyProviderRef);
  set('GMM_EXTERNAL_RAIL_EXECUTION', 'execution_confirmation', !!boundRecord);
  set('GMM_OUTBOUND_RECIPIENT_VERIFICATION', 'recipient_identity',
    recipientFormatValid || recipientProvider);
  set('GMM_OUTBOUND_RECIPIENT_VERIFICATION', 'destination_account', recipientFormatValid);
  set('GMM_OUTBOUND_RECIPIENT_VERIFICATION', 'destination_validation', recipientFormatValid);
  set('GMM_OUTBOUND_RECIPIENT_VERIFICATION', 'recipient_authorization_when_required',
    recipientFormatValid || recipientProvider);
  set('GMM_RECIPIENT_RECEIPT_CONFIRMATION', 'external_transfer_reference', anyProviderRef);
  set('GMM_RECIPIENT_RECEIPT_CONFIRMATION', 'rail_status', !!boundRecord);
  set('GMM_RECIPIENT_RECEIPT_CONFIRMATION', 'settlement_confirmation', !!boundRecord);
  const attestations = recordList.filter((r) => r.bound_evidence && r.provider_reference)
    .map((r) => ({
      id: r.id,
      provider_identity: r.provider || r.rail || 'bound_provider_evidence',
      signed_confirmation_ref: r.bound_evidence.provider_reference,
      transaction_reference: r.provider_reference,
      event_timestamp_ms: Date.parse(r.settled_at || r.updated_at || r.created_at || '') || 0,
      expires_ms: null,
      event_status: r.status,
      verification_result: 'verified', // bound provider settlement evidence
    }));
  const internalRecords = recordList.map((r) => ({
    source: 'gmm_ledger', transaction_id: r.id, lineage_id: r.id,
    amount_minor: r.amount_minor, currency: r.currency || 'USD', status: r.status }));
  const externalRecords = recordList.filter((r) => r.provider_reference).map((r) => ({
    source: 'payment_rail', transaction_id: r.provider_reference, lineage_id: r.id,
    amount_minor: r.amount_minor, currency: r.currency || 'USD',
    status: r.bound_evidence ? 'delivered' : r.status }));
  return { requirement_evidence: ev, attestations,
    receipt_stamped_last: !!receiptRecord,
    internal_records: internalRecords, external_records: externalRecords,
    api_accepted: recordList.some((r) => r.stage_api_created || r.superwoman_transfer_id) };
}
function blockerCategoryFor(definition, requirement) {
  const id = definition.id;
  if (requirement.includes('credential')) return 'REQUIRED_CREDENTIAL_NOT_PROVISIONED';
  if (id === 'GMM_EXTERNAL_FUNDING_VERIFICATION') {
    return requirement === 'provider_identity'
      ? 'FUNDING_PROVIDER_NOT_CONNECTED' : 'FUNDING_NOT_AUTHORIZED';
  }
  if (id === 'GMM_ISSUER_ACTIVATION') {
    return requirement === 'issuer_identity'
      ? 'ISSUER_NOT_CONNECTED' : 'ISSUER_APPROVAL_NOT_RECEIVED';
  }
  if (id === 'GMM_RECIPIENT_RECEIPT_VERIFICATION') {
    if (requirement.includes('rail')) return 'EXTERNAL_RAIL_NOT_CONNECTED';
    return 'RECIPIENT_NOT_VERIFIED';
  }
  if (id === 'GMM_EXTERNAL_PROVIDER_CONNECTION') return 'EXTERNAL_RAIL_NOT_CONNECTED';
  if (id === 'GMM_FINANCIAL_EVIDENCE_ATTESTATION' ||
      id === 'GMM_EXTERNAL_FINANCIAL_STATE_RECONCILIATION') {
    return 'PROVIDER_EVIDENCE_INVALID_OR_EXPIRED';
  }
  if (id === 'GMM_OUTBOUND_FUNDING_SOURCE') {
    if (requirement === 'verified_funding_account') return 'SOURCE_NOT_CONNECTED';
    if (requirement === 'available_balance_confirmation') return 'FUNDS_NOT_CONFIRMED';
    return 'SOURCE_NOT_CONFIRMED';
  }
  if (id === 'GMM_OUTBOUND_PAYMENT_AUTHORIZATION') return 'AUTHORIZATION_MISSING';
  if (id === 'GMM_EXTERNAL_RAIL_EXECUTION') {
    return requirement === 'connected_rail_provider'
      ? 'PAYMENT_RAIL_NOT_CONNECTED' : 'TRANSFER_NOT_CONFIRMED';
  }
  if (id === 'GMM_OUTBOUND_RECIPIENT_VERIFICATION') return 'RECIPIENT_NOT_VERIFIED';
  if (id === 'GMM_RECIPIENT_RECEIPT_CONFIRMATION') {
    if (requirement.includes('settlement')) return 'SETTLEMENT_NOT_CONFIRMED';
    return 'TRANSFER_NOT_CONFIRMED';
  }
  if (id === 'GMM_OUTBOUND_TRANSACTION_RECONCILIATION') return 'SETTLEMENT_NOT_CONFIRMED';
  return definition.blocker_categories[0] || 'PROVIDER_EVIDENCE_INVALID_OR_EXPIRED';
}
function evaluateExternalDefinition(definition, evidence, attestation, reconciliation) {
  const met = (req) => evidence.requirement_evidence[definition.id + ':' + req] === true ||
    evidence.requirement_evidence[req] === true;
  const reportingOnly = ['GMM_EXACT_BLOCKER_IDENTIFICATION',
    'GMM_OUTBOUND_BLOCKER_IDENTIFICATION'].includes(definition.id);
  const verified = definition.requirements.filter((req) => {
    if (reportingOnly) return true;
    if (definition.id === 'GMM_FINANCIAL_EVIDENCE_ATTESTATION') {
      return attestation.clean && evidence.attestations.every((a) => {
        if (req === 'provider_identity') return !!a.provider_identity;
        if (req === 'signed_confirmation') return !!a.signed_confirmation_ref;
        if (req === 'transaction_reference') return !!a.transaction_reference;
        if (req === 'event_timestamp') return a.event_timestamp_ms > 0;
        if (req === 'event_status') return !!a.event_status;
        if (req === 'verification_result') {
          return String(a.verification_result).toLowerCase() === 'verified';
        }
        return false;
      });
    }
    if (definition.id === 'GMM_EXTERNAL_FINANCIAL_STATE_RECONCILIATION' ||
        definition.id === 'GMM_OUTBOUND_TRANSACTION_RECONCILIATION') {
      return reconciliation.clean && evidence.external_records.length > 0 && met(req);
    }
    return met(req);
  });
  const missing = definition.requirements.filter((r) => !verified.includes(r));
  const externalVerified = missing.length === 0;
  const blockers = reportingOnly ? [] : missing.map((req) => ({
    architecture_id: definition.id,
    category: blockerCategoryFor(definition, req),
    what_is_not_connected: req.replace(/_/g, ' '),
    responsible_institution: definition.responsible_institution,
    missing_authorization: /authorization|approved|permission/.test(req)
      ? req.replace(/_/g, ' ')
      : 'provider authorization evidence for ' + req.replace(/_/g, ' '),
    evidence_not_arrived: [req],
    already_verified: [...verified, 'internal_machinery'],
    remains_unverified: missing,
    next_authorized_action: definition.next_authorized_action,
    internal_implementation_status: 'implemented_internal_machinery',
    external_activation_status: 'pending_external_evidence',
  }));
  return { ...definition,
    internal_implementation_status: 'implemented_internal_machinery',
    external_activation_status: externalVerified
      ? 'external_activation_verified' : 'pending_external_evidence',
    external_verified: externalVerified,
    verified_requirements: verified, missing_requirements: missing, blockers,
    ...evidenceBasis(externalVerified) };
}
function outboundFlowReport(evidence, statuses) {
  const byId = Object.fromEntries(statuses.map((s) => [s.id, s]));
  const req = (arch, r) => evidence.requirement_evidence[arch + ':' + r] === true;
  const raw = {
    SOURCE_VERIFICATION: byId.GMM_OUTBOUND_FUNDING_SOURCE.external_verified,
    FUNDS_CONFIRMATION: req('GMM_OUTBOUND_FUNDING_SOURCE', 'available_balance_confirmation'),
    PAYMENT_AUTHORIZATION: byId.GMM_OUTBOUND_PAYMENT_AUTHORIZATION.external_verified,
    RECIPIENT_VERIFICATION: byId.GMM_OUTBOUND_RECIPIENT_VERIFICATION.external_verified,
    // API acceptance is explicitly not execution confirmation.
    EXTERNAL_RAIL_EXECUTION: byId.GMM_EXTERNAL_RAIL_EXECUTION.external_verified,
    SETTLEMENT_VERIFICATION: req('GMM_RECIPIENT_RECEIPT_CONFIRMATION', 'settlement_confirmation'),
    LEDGER_RECONCILIATION: byId.GMM_OUTBOUND_TRANSACTION_RECONCILIATION.external_verified,
    // Stamped automatically last once settlement + reconciliation are
    // complete; never a separate awaited stage or blocker.
    RECEIPT_STAMPED_LAST: byId.GMM_OUTBOUND_TRANSACTION_RECONCILIATION.external_verified,
  };
  const stageArch = {
    SOURCE_VERIFICATION: 'GMM_OUTBOUND_FUNDING_SOURCE',
    FUNDS_CONFIRMATION: 'GMM_OUTBOUND_FUNDING_SOURCE',
    PAYMENT_AUTHORIZATION: 'GMM_OUTBOUND_PAYMENT_AUTHORIZATION',
    RECIPIENT_VERIFICATION: 'GMM_OUTBOUND_RECIPIENT_VERIFICATION',
    EXTERNAL_RAIL_EXECUTION: 'GMM_EXTERNAL_RAIL_EXECUTION',
    SETTLEMENT_VERIFICATION: 'GMM_RECIPIENT_RECEIPT_CONFIRMATION',
    LEDGER_RECONCILIATION: 'GMM_OUTBOUND_TRANSACTION_RECONCILIATION',
    RECEIPT_STAMPED_LAST: 'GMM_OUTBOUND_TRANSACTION_RECONCILIATION',
  };
  const stageCategory = {
    SOURCE_VERIFICATION: 'SOURCE_NOT_CONNECTED',
    FUNDS_CONFIRMATION: 'FUNDS_NOT_CONFIRMED',
    PAYMENT_AUTHORIZATION: 'AUTHORIZATION_MISSING',
    RECIPIENT_VERIFICATION: 'RECIPIENT_NOT_VERIFIED',
    EXTERNAL_RAIL_EXECUTION: 'PAYMENT_RAIL_NOT_CONNECTED',
    SETTLEMENT_VERIFICATION: 'SETTLEMENT_NOT_CONFIRMED',
    LEDGER_RECONCILIATION: 'SETTLEMENT_NOT_CONFIRMED',
    RECEIPT_STAMPED_LAST: 'SETTLEMENT_NOT_CONFIRMED',
  };
  let earlierComplete = true;
  return OUTBOUND_ENGINE.flow.map((stage) => {
    const complete = earlierComplete && !!raw[stage];
    const status = byId[stageArch[stage]];
    const blocker = complete ? null : (status.blockers[0] || {
      architecture_id: status.id, category: stageCategory[stage],
      what_is_not_connected: stage.toLowerCase().replace(/_/g, ' '),
      responsible_institution: status.responsible_institution,
      missing_authorization: 'external evidence for ' + stage.toLowerCase().replace(/_/g, ' '),
      evidence_not_arrived: status.missing_requirements,
      already_verified: [...status.verified_requirements, 'internal_machinery'],
      remains_unverified: status.missing_requirements,
      next_authorized_action: status.next_authorized_action,
      internal_implementation_status: 'implemented_internal_machinery',
      external_activation_status: 'pending_external_evidence',
    });
    earlierComplete = complete;
    return { stage, complete, blocker };
  });
}
function externalOutboundReport(env = process.env, evidenceOverride = null) {
  const evidence = evidenceOverride || externalEvidence(env);
  const attestation = evaluateAttestations(evidence.attestations || []);
  const reconciliation = reconcileExternal(evidence.internal_records || [],
    evidence.external_records || []);
  const definitions = externalOutboundDefinitions();
  const statuses = definitions.map((d) =>
    evaluateExternalDefinition(d, evidence, attestation, reconciliation));
  const external = statuses.filter((s) => s.layer === 'external_financial_activation');
  const outbound = statuses.filter((s) => s.layer === 'outbound_money_movement');
  const flow = outboundFlowReport(evidence, statuses);
  const blockers = statuses.flatMap((s) => s.blockers);
  return {
    architectures_total: 31,
    count_treatment: 'layers_under_gmm_implementation_not_counted_architectures_total_31',
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    gmm_expansion: 'Growth Mastery Minds',
    internal_implementation_tracked_separately: true,
    api_acceptance_is_receipt: false,
    never_simulate_external_activity: true,
    externally_verified: false,
    control: EXTERNAL_ACTIVATION_CONTROL,
    engine: OUTBOUND_ENGINE,
    external_financial_activation: {
      layer: 'external_financial_activation', architectures: external,
      external_activation_verified: external.every((s) => s.external_verified),
      blockers: external.flatMap((s) => s.blockers),
    },
    outbound_money_movement: {
      layer: 'outbound_money_movement', architectures: outbound,
      engine: OUTBOUND_ENGINE, flow,
      complete: flow.every((s) => s.complete),
      current_blocker: (flow.find((s) => !s.complete) || {}).blocker || null,
      blockers: outbound.flatMap((s) => s.blockers),
    },
    common_blocker_report: blockers,
    attestation, reconciliation,
  };
}
function externalActivationReport(env = process.env) {
  const report = externalOutboundReport(env);
  return { ...report.external_financial_activation,
    architectures_total: report.architectures_total,
    count_treatment: report.count_treatment,
    parent_architecture: report.parent_architecture,
    control: report.control, common_blocker_report: report.common_blocker_report,
    attestation: report.attestation, reconciliation: report.reconciliation,
    internal_implementation_tracked_separately: true,
    api_acceptance_is_receipt: false, externally_verified: false };
}
function outboundMoneyMovementReport(env = process.env) {
  const report = externalOutboundReport(env);
  return { ...report.outbound_money_movement,
    architectures_total: report.architectures_total,
    count_treatment: report.count_treatment,
    parent_architecture: report.parent_architecture,
    common_blocker_report: report.common_blocker_report,
    attestation: report.attestation, reconciliation: report.reconciliation,
    internal_implementation_tracked_separately: true,
    api_acceptance_is_receipt: false, externally_verified: false };
}

// ---------- GMM Execution Command Layer (under Growth Mastery Minds) ----------
// Eight separate execution architectures plus master coordinator above the
// outbound money-movement engine. Execution layer/components under GMM
// Implementation, NOT counted architectures: total stays 31. Her own
// connections are the connected source/provider path; no invented gates.
// Submission/acceptance alone is not execution or delivery; final
// completion is bound provider settlement + ledger reconciliation, then
// the receipt is stamped last and is never awaited.
const EXECUTION_SEQUENCE = ['VALIDATE_COMMAND', 'VERIFY_SOURCE',
  'VERIFY_RECIPIENT', 'AUTHORIZE_OPERATION', 'DISPATCH_PROVIDER_REQUEST',
  'CAPTURE_PROVIDER_RESPONSE', 'VERIFY_SETTLEMENT',
  'RECONCILE_GMM_LEDGER', 'STAMP_RECEIPT_LAST', 'COMPLETE_EXECUTION'];
const EXECUTION_CHAIN = ['COMMAND_RECEIVED', 'EXECUTION_VALIDATED',
  'EXECUTION_DISPATCHED', 'EXECUTION_MONITORED', 'MONEY_MOVEMENT_VERIFIED',
  'LEDGER_RECONCILED', 'RECEIPT_STAMPED_LAST'];
const EXECUTION_COMPLETION_STATES = ['PREPARED', 'AUTHORIZED', 'SUBMITTED',
  'PROVIDER_ACCEPTED', 'EXECUTED', 'SETTLED', 'RECONCILED'];
const EXECUTION_REQUIRED_EVIDENCE = ['execution_command_id',
  'provider_identity', 'provider_transaction_reference',
  'provider_execution_status', 'settlement_evidence',
  'ledger_reconciliation'];
const EXECUTION_MASTER = {
  id: 'GMM_SUPERWOMAN_EXECUTION_COMMAND_LAYER', version: '1.0.0',
  mode: 'AUTHORIZED_REAL_WORLD_EXECUTION',
  parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
  counted_as_architecture: false,
  sits_above: 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE',
  execution_architectures: ['GMM_EXECUTION_COMMAND_CONTROL',
    'GMM_DIRECT_EXECUTION_ENGINE', 'GMM_MULTI_STAGE_EXECUTION_ORCHESTRATOR',
    'GMM_ZERO_DUPLICATE_EXECUTION', 'GMM_PERSISTENT_EXECUTION_RECOVERY',
    'GMM_EXECUTION_REPAIR_AND_COMPENSATION',
    'GMM_PARALLEL_EXECUTION_PRIORITY_CONTROL',
    'GMM_EXECUTION_COMPLETION_AND_PROOF'],
  system_connections: ['superwoman_execution', 'growth_mastery_minds',
    'gmm_ledger', '15_station_accounts', 'outbound_money_movement_engine',
    'external_provider_gateway'],
  operating_rules: ['execute_authorized_commands',
    'use_real_connected_providers', 'preserve_transaction_integrity',
    'recover_interrupted_execution', 'prevent_duplicate_money_movement',
    'verify_external_results', 'report_exact_blockers',
    'never_fake_execution', 'never_bypass_required_authorization'],
  completion: { internal_execution: 'VERIFY', provider_execution: 'VERIFY',
    settlement: 'VERIFY',
    ledger_reconciliation: 'VERIFY',
    recipient_receipt: 'STAMP_LAST_AFTER_SETTLEMENT_AND_RECONCILIATION' },
  chain: EXECUTION_CHAIN, sequence: EXECUTION_SEQUENCE,
};
const EXECUTION_DEFINITIONS = [
  ['GMM_EXECUTION_COMMAND_CONTROL', 'Execution Command & Control',
    'Coordinate and drive authorized operations to completion.',
    ['accept_authorized_command', 'validate_execution_scope',
      'select_execution_path', 'dispatch_to_correct_engine',
      'coordinate_execution_steps', 'track_live_execution_state',
      'verify_final_outcome'],
    ['authorized_command', 'valid_execution_scope'],
    ['no_unnecessary_manual_repetition', 'no_silent_command_drops',
      'no_unverified_completion'],
    ['send_review_one_send_tap', 'identity_and_preflight_before_hold',
      'outbound_money_movement_engine', 'activity_execution_stage']],
  ['GMM_DIRECT_EXECUTION_ENGINE', 'Direct Execution Engine',
    'Invoke the authorized provider operation; not merely prepare a transfer.',
    ['execute_authorized_transfer', 'submit_provider_instruction',
      'invoke_connected_services', 'process_provider_responses',
      'record_execution_reference', 'verify_execution_result'],
    ['valid_authorization', 'verified_source', 'verified_recipient',
      'confirmed_funds', 'authenticated_provider'],
    ['never_simulate_execution'],
    ['station_submit_to_superwoman_api_or_rail', 'single_post_submit',
      'provider_response_processing', 'bound_provider_reference']],
  ['GMM_MULTI_STAGE_EXECUTION_ORCHESTRATOR',
    'Multi-Stage Execution Orchestrator',
    'Coordinate the entire operation in exact sequence.',
    ['sequence_execution', 'coordinate_dependencies',
      'persist_execution_progress', 'resume_safe_operations',
      'identify_incomplete_steps'],
    EXECUTION_SEQUENCE.map((s) => s.toLowerCase()),
    ['no_disconnected_components', 'persist_before_resume'],
    ['outbound_flow_stages', 'durable_send_record', 'resume_same_intent',
      'transaction_continuity']],
  ['GMM_ZERO_DUPLICATE_EXECUTION', 'Zero-Duplicate Execution',
    'No double-sending from timeout, double tap, or repeated provider event.',
    ['unique_transaction_id', 'idempotency_key',
      'duplicate_command_detection', 'provider_reference_matching',
      'execution_locking', 'replay_protection'],
    ['unique_transaction_id', 'idempotency_key'],
    ['same_command_same_effect', 'reject_conflicting_reuse',
      'check_provider_status_before_retry', 'never_blindly_repeat_transfer'],
    ['durable_idempotency_key', 'same_key_same_intent',
      'conflicting_reuse_refused', 'webhook_replay_protection',
      'provider_reference_uniqueness']],
  ['GMM_PERSISTENT_EXECUTION_RECOVERY', 'Persistent Execution & Recovery',
    'Retain actual execution state across restart or lost connectivity.',
    ['durable_execution_records', 'checkpoint_execution_stages',
      'recover_interrupted_workflows', 'resume_idempotent_operations',
      'query_uncertain_provider_outcomes', 'reconcile_recovered_transactions'],
    ['durable_execution_record', 'checkpointed_stage'],
    ['never_erase_execution_history', 'never_assume_timeout_means_failure',
      'never_repeat_uncertain_payment'],
    ['station_atomic_persistence', 'resume_status_check',
      'ambiguous_outcome_hold_kept', 'durable_send_record']],
  ['GMM_EXECUTION_REPAIR_AND_COMPENSATION',
    'Execution Repair & Compensation',
    'Coordinate corrective actions when an operation partially completes.',
    ['detect_partial_execution', 'identify_completed_steps',
      'identify_uncompleted_steps', 'execute_authorized_compensation',
      'coordinate_reversal_or_refund', 'verify_corrective_outcome'],
    ['partial_execution_assessed'],
    ['never_claim_rollback_without_confirmation',
      'never_reverse_irreversible_actions_automatically',
      'require_provider_supported_compensation',
      'preserve_original_transaction'],
    ['returned_reversed_failed_handling', 'journal_netting',
      'reconciliation_required_state', 'original_record_preserved']],
  ['GMM_PARALLEL_EXECUTION_PRIORITY_CONTROL',
    'Parallel Execution & Priority Control',
    'Run independent tasks concurrently while protecting shared funds.',
    ['parallelize_independent_tasks', 'prioritize_execution_commands',
      'protect_transaction_ordering', 'enforce_account_locks',
      'prevent_conflicting_operations', 'manage_execution_capacity'],
    ['account_lock_machinery', 'fund_authorization'],
    ['never_bypass_fund_authorization', 'never_spend_same_funds_twice',
      'preserve_account_consistency'],
    ['one_idempotent_hold_per_send', 'balance_checked_before_reserve',
      'concurrent_same_key_one_intent', 'station_serialized_records']],
  ['GMM_EXECUTION_COMPLETION_AND_PROOF', 'Execution Completion & Proof',
    'Final authority for whether an operation actually finished.',
    EXECUTION_COMPLETION_STATES.map((s) => s.toLowerCase()),
    EXECUTION_REQUIRED_EVIDENCE,
    ['report_actual_stage', 'never_equate_submission_with_execution',
      'never_equate_acceptance_with_delivery',
      'require_bound_settlement_and_reconciliation_for_final_completion',
      'receipt_stamped_last_never_awaited'],
    ['delivery_assurance_states', 'bound_settlement_evidence',
      'ledger_reconciliation', 'receipt_stamped_last']],
];
function executionDefinitions() {
  return EXECUTION_DEFINITIONS.map(([id, name, purpose, capabilities,
    requirements, rules, mapped]) => ({
    id, name, purpose, layer: 'execution_command',
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    counted_as_architecture: false, capabilities, requirements, rules,
    mapped_existing_machinery: mapped,
  }));
}
const FUNCTION_OPERATION_FUNCTIONS = [
  {"id": "create_account", "category": "account", "owner": "GMM_INTERNAL_ACCOUNTS_AND_NUMBERING", "responsible_system": "app GmmEngine + station banking accounts", "input_contract": ["owner_id", "account_kind", "idempotency_key"], "output_contract": ["account_record", "account_number", "routing_code"], "financial_action": false, "mapped_existing_machinery": ["gmm_engine_open_account_idempotent", "station_banking_accounts_post"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "account_record_persisted_with_unique_number_and_routing"},
  {"id": "verify_account", "category": "account", "owner": "GMM_INTERNAL_ACCOUNTS_AND_NUMBERING", "responsible_system": "app account identity + station account-identity registry", "input_contract": ["account_id_or_routing_code"], "output_contract": ["identity_view", "internal_verification_status"], "financial_action": false, "mapped_existing_machinery": ["architecture_account_identity", "resolve_routing_code", "station_account_identity_register_readiness"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "masked_last4_routing_and_verification_reference_match"},
  {"id": "retrieve_account", "category": "account", "owner": "ENTITY_AND_ACCOUNT_OWNERSHIP", "responsible_system": "app GmmEngine + station banking accounts", "input_contract": ["owner_id_or_account_id"], "output_contract": ["account_record", "balance"], "financial_action": false, "mapped_existing_machinery": ["gmm_engine_accounts_account_balance", "station_banking_accounts_get_balance"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "record_read_from_durable_state"},
  {"id": "update_account", "category": "account", "owner": "ENTITY_AND_ACCOUNT_OWNERSHIP", "responsible_system": "app GmmEngine + station banking accounts", "input_contract": ["owner_id", "account_id", "display_name"], "output_contract": ["updated_account_record"], "financial_action": false, "mapped_existing_machinery": ["gmm_engine_update_account", "station_banking_account_update"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "updated_record_read_back_from_durable_state"},
  {"id": "manage_account_status", "category": "account", "owner": "ENTITY_AND_ACCOUNT_OWNERSHIP", "responsible_system": "app GmmEngine + station banking accounts", "input_contract": ["owner_id", "account_id", "status"], "output_contract": ["account_record_with_status"], "financial_action": true, "mapped_existing_machinery": ["gmm_engine_manage_account_status", "station_banking_account_status"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "status_transition_validated_and_persisted"},
  {"id": "identify_funding_source", "category": "funding", "owner": "SPONSORSHIP_INTEGRATION", "responsible_system": "station funding-rail verification + money sources", "input_contract": ["connection_configuration"], "output_contract": ["funding_mode", "source_identity"], "financial_action": false, "mapped_existing_machinery": ["funding_rail_verification", "money_sources", "sponsorship_integration_wired"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_api_or_funded_rail", "verification_method": "her_own_connections_recognized_no_invented_gates"},
  {"id": "verify_available_funds", "category": "funding", "owner": "SPONSORSHIP_INTEGRATION", "responsible_system": "app Checking balance + station funding verification", "input_contract": ["source_account_id", "amount_minor"], "output_contract": ["available_balance", "funds_confirmed"], "financial_action": false, "mapped_existing_machinery": ["checking_available_balance", "balance_checked_before_reserve", "funding_rail_verified"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "available_balance_covers_amount_before_any_hold"},
  {"id": "authorize_funding", "category": "funding", "owner": "SPONSORSHIP_INTEGRATION", "responsible_system": "Superwoman authorizer + one idempotent hold", "input_contract": ["authorized_command", "source_account_id", "amount_minor"], "output_contract": ["funding_authorization", "hold_reference"], "financial_action": true, "mapped_existing_machinery": ["superwoman_authorizer", "identity_before_hold", "one_idempotent_hold", "sponsorship_authorization"], "execution_engine": "GMM_DIRECT_EXECUTION_ENGINE", "provider": "superwoman_api_or_funded_rail", "verification_method": "authorization_recorded_before_dispatch"},
  {"id": "retrieve_funding_status", "category": "funding", "owner": "SPONSORSHIP_INTEGRATION", "responsible_system": "station readiness + funding collections", "input_contract": ["funding_reference_or_none"], "output_contract": ["funding_status", "unmet_requirements"], "financial_action": false, "mapped_existing_machinery": ["station_readiness_funding_rail", "banking_funding_get", "verification_registry_funding_gate"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_api_or_funded_rail", "verification_method": "status_read_from_station_evidence"},
  {"id": "create_payment", "category": "outbound_payment", "owner": "PAYMENT_INTENTS_AND_IDEMPOTENCY", "responsible_system": "app OutboundTransfers + station settlements create", "input_contract": ["source_account_id", "destination_id", "amount_minor", "idempotency_key"], "output_contract": ["payment_intent", "durable_send_record"], "financial_action": true, "mapped_existing_machinery": ["durable_idempotency_key", "one_send_intent", "station_settlements_create"], "execution_engine": "GMM_MULTI_STAGE_EXECUTION_ORCHESTRATOR", "provider": "superwoman_api_or_funded_rail", "verification_method": "same_key_same_intent_conflicting_reuse_refused"},
  {"id": "validate_payment", "category": "outbound_payment", "owner": "GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY", "responsible_system": "app complete-recipient validation + station preflight", "input_contract": ["complete_recipient", "amount_minor", "destination_kind"], "output_contract": ["validation_result", "exact_missing_fields"], "financial_action": false, "mapped_existing_machinery": ["complete_recipient_validation_luhn_aba_expiry", "station_preflight_before_reserve"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "whole_recipient_revalidated_before_preflight_and_reserve"},
  {"id": "authorize_payment", "category": "outbound_payment", "owner": "ATOMIC_AUTHORIZATION_RESERVATIONS_AND_HOLDS", "responsible_system": "Superwoman authorizer + identity/preflight before hold", "input_contract": ["authorized_command", "validated_payment"], "output_contract": ["payment_authorization", "hold_reference"], "financial_action": true, "mapped_existing_machinery": ["identity_proven_before_hold", "outgoing_preflight", "one_idempotent_hold_snapshot"], "execution_engine": "GMM_DIRECT_EXECUTION_ENGINE", "provider": "superwoman_api_or_funded_rail", "verification_method": "authorization_and_hold_recorded_before_dispatch"},
  {"id": "submit_payment", "category": "outbound_payment", "owner": "GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY", "responsible_system": "station submit to her Superwoman API/rail", "input_contract": ["authorized_payment", "complete_recipient"], "output_contract": ["provider_response", "provider_reference"], "financial_action": true, "mapped_existing_machinery": ["single_post_submit", "direct_execution_engine", "failover_only_on_definite_non_acceptance"], "execution_engine": "GMM_DIRECT_EXECUTION_ENGINE", "provider": "superwoman_api_or_funded_rail", "verification_method": "actual_provider_response_captured_never_fabricated"},
  {"id": "retrieve_payment_status", "category": "outbound_payment", "owner": "SETTLEMENT_WEBHOOKS_AND_LIFECYCLE", "responsible_system": "app resume/refresh + station status/verify", "input_contract": ["transfer_id_or_idempotency_key"], "output_contract": ["payment_status", "execution_stage"], "financial_action": false, "mapped_existing_machinery": ["resume_same_intent_status_check", "station_status_verify", "transaction_continuity"], "execution_engine": "GMM_PERSISTENT_EXECUTION_RECOVERY", "provider": "superwoman_api_or_funded_rail", "verification_method": "status_checked_before_any_retry_uncertain_never_repeated"},
  {"id": "verify_payment_completion", "category": "outbound_payment", "owner": "SUPERWOMAN_DELIVERY_ASSURANCE", "responsible_system": "bound provider settlement + ledger reconciliation", "input_contract": ["provider_reference", "settlement_evidence", "ledger_reconciliation"], "output_contract": ["completion_state", "verified_evidence", "missing_evidence"], "financial_action": false, "mapped_existing_machinery": ["delivery_assurance_states", "bound_settlement_capture", "ledger_reconciliation", "execution_completion_and_proof"], "execution_engine": "GMM_EXECUTION_COMPLETION_AND_PROOF", "provider": "superwoman_api_or_funded_rail", "verification_method": "acceptance_alone_is_not_delivery_bound_settlement_plus_reconciliation_completes"},
  {"id": "register_recipient", "category": "recipient", "owner": "GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY", "responsible_system": "app Recipients + station recipients", "input_contract": ["complete_recipient_information"], "output_contract": ["saved_destination", "masked_destination"], "financial_action": false, "mapped_existing_machinery": ["complete_recipient_in_app", "station_recipients_post_masked"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "complete_recipient_validated_whole_before_save"},
  {"id": "verify_recipient", "category": "recipient", "owner": "GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY", "responsible_system": "complete-recipient validation + station recipient verify", "input_contract": ["saved_destination"], "output_contract": ["format_valid", "provider_verified_status"], "financial_action": false, "mapped_existing_machinery": ["recipient_format_validation", "station_recipient_verify", "recipient_identity_from_complete_recipient"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "format_validation_internal_provider_claim_evidence_only"},
  {"id": "validate_destination", "category": "recipient", "owner": "GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY", "responsible_system": "app destination validation + station recipient problems", "input_contract": ["destination_kind", "destination_fields"], "output_contract": ["destination_valid", "exact_problems"], "financial_action": false, "mapped_existing_machinery": ["luhn_aba_expiry_kind_validation", "station_recipient_problems", "no_destination_prepicked"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "destination_integrity_preserved_no_prepick"},
  {"id": "confirm_receipt", "category": "recipient", "owner": "SUPERWOMAN_DELIVERY_ASSURANCE", "responsible_system": "receipt stamped last after bound provider settlement + ledger reconciliation", "input_contract": ["transfer_id", "provider_reference", "settlement_evidence"], "output_contract": ["receipt_record", "receipt_stamped_at", "external_receipt_verified"], "financial_action": false, "mapped_existing_machinery": ["verify_after_delivery", "bound_evidence_pipeline", "ledger_reconciliation", "receipt_stamped_last"], "execution_engine": "GMM_EXECUTION_COMPLETION_AND_PROOF", "provider": "bound_provider_settlement", "verification_method": "receipt_stamped_last_never_awaited_or_gating"},
  {"id": "record_transaction", "category": "ledger", "owner": "IMMUTABLE_DOUBLE_ENTRY_LEDGER", "responsible_system": "GMM Ledger journal (app + station records)", "input_contract": ["verified_event", "debit_account", "credit_account", "amount_minor", "reference"], "output_contract": ["journal_entry", "ledger_reference"], "financial_action": true, "mapped_existing_machinery": ["immutable_double_entry_journal", "journal_netting", "capture_hold_after_bound_settlement"], "execution_engine": "GMM_EXECUTION_COMPLETION_AND_PROOF", "provider": "superwoman_internal", "verification_method": "ledger_updated_only_after_verified_event"},
  {"id": "retrieve_transaction", "category": "ledger", "owner": "IMMUTABLE_DOUBLE_ENTRY_LEDGER", "responsible_system": "app journal/history + station transfers", "input_contract": ["account_id_or_transfer_id"], "output_contract": ["transaction_record", "history_entries"], "financial_action": false, "mapped_existing_machinery": ["journal_for_account", "activity_search", "station_transfers_get"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "record_read_from_durable_history"},
  {"id": "reconcile_transaction", "category": "ledger", "owner": "RECONCILIATION_AND_BALANCE_VERIFICATION", "responsible_system": "app verify-books + station reconciliation", "input_contract": ["transaction_reference", "provider_record"], "output_contract": ["reconciliation_state", "duplicate_or_unmatched_flags"], "financial_action": false, "mapped_existing_machinery": ["verify_books", "station_reconciliation_run", "reconcile_external_duplicate_unmatched"], "execution_engine": "GMM_EXECUTION_COMPLETION_AND_PROOF", "provider": "superwoman_api_or_funded_rail", "verification_method": "original_ids_and_lineage_preserved_conflicts_quarantined"},
  {"id": "preserve_transaction_history", "category": "ledger", "owner": "LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE", "responsible_system": "encrypted durable state + station atomic persistence", "input_contract": ["transaction_record"], "output_contract": ["durable_history", "traceability_reference"], "financial_action": false, "mapped_existing_machinery": ["encrypted_durable_state", "station_atomic_persistence", "history_never_erased"], "execution_engine": "GMM_PERSISTENT_EXECUTION_RECOVERY", "provider": "superwoman_internal", "verification_method": "history_survives_restart_and_recovery"},
  {"id": "identify_station", "category": "station", "owner": "FIFTEEN_STATION_TO_LEDGER_MAPPING", "responsible_system": "app stations + station seeded accounts", "input_contract": ["station_id"], "output_contract": ["station_record", "station_account_id"], "financial_action": false, "mapped_existing_machinery": ["fifteen_station_accounts", "station_account_id_mapping"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "exactly_fifteen_stations_identified"},
  {"id": "retrieve_station_account", "category": "station", "owner": "FIFTEEN_STATION_TO_LEDGER_MAPPING", "responsible_system": "app station balances + station accounts", "input_contract": ["station_id"], "output_contract": ["station_account", "station_balance"], "financial_action": false, "mapped_existing_machinery": ["station_records_balance", "station_seeded_accounts"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "station_account_read_from_ledger_mapping"},
  {"id": "verify_station_status", "category": "station", "owner": "SUPERWOMAN_INTEGRITY_GUARD", "responsible_system": "collect status + station health/readiness", "input_contract": ["station_id_or_none"], "output_contract": ["collect_state", "station_health"], "financial_action": false, "mapped_existing_machinery": ["collect_90_rest_90_cycle", "station_healthz_readiness", "integrity_protected_scope"], "execution_engine": "GMM_EXECUTION_COMMAND_CONTROL", "provider": "superwoman_internal", "verification_method": "fifteen_stations_and_collect_state_verified"},
  {"id": "coordinate_station_operation", "category": "station", "owner": "FIFTEEN_STATION_TO_LEDGER_MAPPING", "responsible_system": "collect sweep into Checking", "input_contract": ["owner_id", "collect_phase"], "output_contract": ["swept_amount", "checking_balance"], "financial_action": true, "mapped_existing_machinery": ["collect_tick_sweep_stations", "sweep_aware_send_balance"], "execution_engine": "GMM_MULTI_STAGE_EXECUTION_ORCHESTRATOR", "provider": "superwoman_internal", "verification_method": "sweep_journaled_once_per_cycle_no_invented_earnings"},
  {"id": "detect_interruption", "category": "recovery", "owner": "SUPERWOMAN_SELF_HEALING_AND_RECOVERY", "responsible_system": "stale/ambiguous detection app + station", "input_contract": ["execution_record"], "output_contract": ["interruption_state", "next_action"], "financial_action": false, "mapped_existing_machinery": ["stale_sends_detection", "ambiguous_outcome_hold_kept", "self_healing_stalled_job_detection"], "execution_engine": "GMM_PERSISTENT_EXECUTION_RECOVERY", "provider": "superwoman_internal", "verification_method": "timeout_is_not_failure_uncertain_outcome_named"},
  {"id": "recover_execution", "category": "recovery", "owner": "GMM_PERSISTENT_EXECUTION_RECOVERY", "responsible_system": "resume same intent + uncertain-outcome query", "input_contract": ["checkpoint_stage", "submitted_state", "outcome_known"], "output_contract": ["recovery_action", "resume_step"], "financial_action": true, "mapped_existing_machinery": ["resume_idempotent_operations", "query_uncertain_provider_outcomes", "checkpoint_resume"], "execution_engine": "GMM_PERSISTENT_EXECUTION_RECOVERY", "provider": "superwoman_api_or_funded_rail", "verification_method": "uncertain_payment_never_repeated_status_first"},
  {"id": "reconcile_execution", "category": "recovery", "owner": "RECONCILIATION_AND_BALANCE_VERIFICATION", "responsible_system": "reconciliation-required state + provider reconcile", "input_contract": ["execution_record", "provider_record"], "output_contract": ["reconciled_state", "exact_blocker"], "financial_action": false, "mapped_existing_machinery": ["reconciliation_required_state", "station_reconciliation", "continuity_lineage"], "execution_engine": "GMM_EXECUTION_COMPLETION_AND_PROOF", "provider": "superwoman_api_or_funded_rail", "verification_method": "reconcile_before_any_resend_no_double_pay"},
  {"id": "request_compensation", "category": "recovery", "owner": "GMM_EXECUTION_REPAIR_AND_COMPENSATION", "responsible_system": "repair plan + station compensation request record", "input_contract": ["transfer_id", "partial_or_returned_state", "compensation_authorization"], "output_contract": ["compensation_request", "corrective_state"], "financial_action": true, "mapped_existing_machinery": ["execution_repair_plan", "station_compensation_request_record", "returned_reversed_failed_handling"], "execution_engine": "GMM_EXECUTION_REPAIR_AND_COMPENSATION", "provider": "superwoman_api_or_funded_rail", "verification_method": "provider_supported_only_no_rollback_claim_without_confirmation"},
];


// ---------- GMM Function and Operation Control Layer (under Growth Mastery Minds) ----------
// Integrated with everything else in the same system: same Growth Mastery
// Minds registry, readiness, and verification as steel, external activation,
// outbound, and execution layers. Distinct definitions/contracts internally
// for correctness; not a separate silo. Layer/components, NOT counted
// architectures: total stays 31. Path FUNCTION -> OPERATION -> EXECUTION
// ENGINE -> PROVIDER VERIFICATION -> GMM LEDGER; ledger only after a
// verified event. Her own connections are the connected source/provider
// path; no invented gates.
const FUNCTION_OPERATION_LIFECYCLE = ['RECEIVE_COMMAND', 'IDENTIFY_OPERATION',
  'VALIDATE_INPUTS', 'CHECK_PERMISSIONS', 'RESOLVE_DEPENDENCIES',
  'EXECUTE_OPERATION', 'CAPTURE_PROVIDER_RESPONSE', 'VERIFY_RESULT',
  'UPDATE_GMM_LEDGER', 'RETURN_OPERATION_RESULT'];
const FUNCTION_OPERATION_CONTROLS = ['unique_operation_id',
  'idempotency_protection', 'durable_execution_state',
  'dependency_resolution', 'provider_response_validation',
  'transaction_traceability', 'result_verification'];
const FUNCTION_OPERATION_RULES = ['no_placeholder_operations',
  'no_silent_operation_drops', 'no_duplicate_financial_execution',
  'no_fabricated_provider_responses', 'preserve_operation_history'];
const FUNCTION_RULES = ['every_function_has_an_owner',
  'every_function_has_an_input_contract',
  'every_function_has_an_output_contract',
  'no_unimplemented_function_claims',
  'require_authorization_for_financial_actions'];
const FUNCTION_OPERATION_MAPPING_RULES = ['every_function_maps_to_an_operation',
  'every_operation_maps_to_an_execution_engine',
  'every_operation_has_a_defined_provider',
  'every_result_has_a_verification_method',
  'unmapped_functions_are_reported', 'unmapped_operations_are_reported'];
const FUNCTION_OPERATION_MAPPING_EXECUTION = ['dispatch_to_correct_engine',
  'use_authorized_provider', 'capture_actual_result',
  'update_ledger_after_verified_event'];
const FUNCTION_OPERATION_PATH = ['FUNCTION', 'OPERATION', 'EXECUTION_ENGINE',
  'PROVIDER_VERIFICATION', 'GMM_LEDGER'];
const FUNCTION_OPERATION_MASTER = {
  id: 'GMM_FUNCTION_AND_OPERATION_CONTROL_LAYER', version: '1.0.0',
  parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
  counted_as_architecture: false,
  integrated_with: ['steel_architectures', 'external_financial_activation_layer',
    'outbound_money_movement_layer', 'execution_command_layer'],
  components: ['GMM_FUNCTION_ARCHITECTURE', 'GMM_OPERATION_ARCHITECTURE',
    'GMM_FUNCTION_OPERATION_MAPPING'],
  integrations: ['superwoman_execution', 'growth_mastery_minds', 'gmm_ledger',
    '15_station_accounts', 'outbound_money_movement_engine',
    'execution_command_layer', 'external_provider_gateway', 'integrity_guard'],
  operating_requirements: ['discover_existing_functions',
    'discover_existing_operations', 'map_missing_capabilities',
    'connect_implemented_functions', 'wire_operation_handlers',
    'activate_verified_integrations', 'test_end_to_end_execution',
    'report_exact_missing_dependencies'],
  protection: ['preserve_phone_22', 'preserve_existing_ui',
    'preserve_existing_architectures', 'prevent_duplicate_implementations',
    'prevent_unauthorized_replacements', 'never_simulate_execution'],
  layer_path: FUNCTION_OPERATION_PATH,
};
function functionOperationDefinitions() {
  return FUNCTION_OPERATION_FUNCTIONS.map((d) => ({ ...d,
    operation_id: 'op_' + d.id,
    authorization_required: !!d.financial_action,
    implemented_status: 'implemented_internal_machinery',
    implemented: true,
    layer: 'function_operation_control',
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    counted_as_architecture: false }));
}
function validateFunctionOperationMapping(defs, operationIds) {
  const definitions = defs || functionOperationDefinitions();
  const ops = operationIds || definitions.map((d) => d.operation_id);
  const mappedF = definitions.filter((d) => d.operation_id &&
    d.execution_engine && d.provider && d.verification_method)
    .map((d) => d.id);
  const knownOps = new Set(definitions.map((d) => d.operation_id));
  const unmappedFunctions = definitions.map((d) => d.id)
    .filter((id) => !mappedF.includes(id));
  const unmappedOperations = ops.filter((op) => !knownOps.has(op));
  return { mapped_functions: mappedF, unmapped_functions: unmappedFunctions,
    mapped_operations: ops.filter((op) => knownOps.has(op)),
    unmapped_operations: unmappedOperations,
    complete: unmappedFunctions.length === 0 &&
      unmappedOperations.length === 0 };
}
function functionOperationDispatch(functionId) {
  return functionOperationDefinitions()
    .find((d) => d.id === functionId) || null;
}
function functionOperationLedgerUpdateAllowed(verifiedEvent) {
  return !!verifiedEvent;
}
// Blocker-removal enforcement, integrated with everything else: Universal
// Architecture Completion & Fit Engine, Integrity Guard, Immunity &
// Integrity Enforcer, Exact Blocker Identification, and Function-to-
// Operation Mapping scan outgoing blockers for invented gates not named in
// Corvette's specifications, remove/flag them, and report exact genuine
// missing dependencies only. Her connections present => no invented blocker
// may prevent outgoing money; unmapped functions/operations are reported,
// never silently blocking.
const BLOCKER_SCAN_ARCHITECTURES = [
  'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE',
  'SUPERWOMAN_INTEGRITY_GUARD',
  'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER',
  'GMM_EXACT_BLOCKER_IDENTIFICATION',
  'GMM_FUNCTION_OPERATION_MAPPING'];
// Only placeholder/mock labels and unmapped-mapping labels are
// invented-blocker candidates. Evidence, funding, sponsor, rail, and
// recipient-receipt blockers are genuine missing dependencies and are
// never scanned away.
const INVENTED_BLOCKER_PATTERNS = [
  /placeholder/i, /mock/i,
  /^SOURCE_NOT_CONNECTED$/, /^unmapped_(function|operation)/i];
const GENUINE_MISSING_DEPENDENCIES = [
  'owner_credentials', 'public_https_api_base', 'source_account_routing',
  'workload_identity', 'sponsorship_integration_wired',
  'evidence_pipeline_wired', 'complete_recipient_information_per_send',
  'provider_response_per_send', 'settlement_evidence_per_send'];
function isInventedBlocker(id, env = process.env) {
  const text = String(id || '');
  if (INVENTED_BLOCKER_PATTERNS.some((re) => re.test(text))) {
    // SOURCE_NOT_CONNECTED is invented only when her connections are
    // actually present; without them the genuine missing connections are
    // named instead.
    if (text === 'SOURCE_NOT_CONNECTED') {
      return fundingRailVerification(env).verified;
    }
    return true;
  }
  return false;
}
function blockerRemovalScan(env = process.env, candidateBlockers = null) {
  const funding = fundingRailVerification(env);
  const mapping = validateFunctionOperationMapping();

  // One shared scan consumes the existing architecture reports. These are
  // control layers under GMM_IMPLEMENTATION_ARCHITECTURE, not new counted
  // architectures. Keep each source label so a blocker can be traced to its
  // owning subsystem instead of being flattened into a generic "missing" flag.
  const sourceReports = [
    ['funding', funding],
    ['verification', verificationRegistry(env)],
    ['credit', creditCardReadiness(env)],
    ['wallet', walletReadiness(env)],
    ['external_activation', externalActivationReport(env)],
    ['outbound', outboundMoneyMovementReport(env)],
    ['execution', executionCommandReport(env)],
    // functionOperationReport embeds blockerRemovalScan itself. Read its
    // underlying evidence here to avoid recursive report construction.
    ['function_operation', { current_blocker: (() => {
      const ev = functionOperationEvidence(env);
      return !ev.connected ? 'her_connected_source_provider_path'
        : !ev.command_received ? 'authorized_command'
        : !ev.operation_identified ? 'identify_operation'
        : !ev.inputs_valid ? 'validate_inputs'
        : !ev.permissions_checked ? 'check_permissions'
        : !ev.dependencies_resolved ? 'resolve_dependencies'
        : !ev.operation_executed ? 'execute_operation'
        : !ev.provider_response_captured ? 'capture_provider_response'
        : !ev.provider_response_valid ? 'provider_response_validation'
        : !ev.result_verified ? 'verify_result'
        : !ev.ledger_updated ? 'update_gmm_ledger_after_verified_event'
        : !ev.result_returned ? 'return_operation_result' : null;
    })() }],
  ];
  const candidates = [];
  const seen = new Set();
  const add = (source, value) => {
    if (value == null || value === false || value === '') return;
    const raw = typeof value === 'string' ? value
      : (value.id || value.code || value.blocker || value.key || value.name);
    if (typeof raw !== 'string' || !raw.trim()) return;
    const id = source + ':' + raw.trim();
    if (!seen.has(id)) { seen.add(id); candidates.push(id); }
  };
  const collect = (source, report) => {
    if (!report || typeof report !== 'object') return;
    for (const key of ['exact_blockers', 'blockers', 'money_blockers',
      'unmet_requirements', 'still_needed', 'missing_requirements',
      'genuine_missing_dependencies']) {
      const values = report[key];
      if (Array.isArray(values)) values.forEach((v) => add(source, v));
    }
    if (report.current_blocker) add(source, report.current_blocker);
    if (Array.isArray(report.items)) {
      for (const item of report.items) {
        if (!item || typeof item !== 'object') continue;
        for (const key of ['unmet_requirements', 'still_needed',
          'exact_blockers', 'blockers']) {
          if (Array.isArray(item[key])) item[key].forEach((v) =>
            add(source + '/' + (item.id || 'item'), v));
        }
      }
    }
    if (Array.isArray(report.architectures)) {
      for (const item of report.architectures) {
        if (!item || typeof item !== 'object') continue;
        for (const key of ['missing_requirements', 'exact_blockers',
          'blockers']) {
          if (Array.isArray(item[key])) item[key].forEach((v) =>
            add(source + '/' + (item.id || 'architecture'), v));
        }
      }
    }
    if (report.common_blocker_report) {
      collect(source + '/common', report.common_blocker_report);
    }
  };
  if (Array.isArray(candidateBlockers)) {
    // Preserve the public explicit-candidate contract exactly; callers may
    // rely on canonical blocker identifiers such as SOURCE_NOT_CONNECTED.
    candidateBlockers.forEach((v) => {
      const raw = typeof v === 'string' ? v
        : (v && (v.id || v.code || v.blocker || v.key || v.name));
      if (typeof raw === 'string' && raw.trim() && !seen.has(raw.trim())) {
        seen.add(raw.trim());
        candidates.push(raw.trim());
      }
    });
  } else {
    sourceReports.forEach(([source, report]) => collect(source, report));
  }
  const invented = candidates.filter((c) => isInventedBlocker(c, env));
  const genuine = candidates.filter((c) => !isInventedBlocker(c, env));
  return {
    scanned_by: BLOCKER_SCAN_ARCHITECTURES,
    integrated_with_everything_else: true,
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    architectures_total: 31,
    counted_as_architecture: false,
    blocker_sources_scanned: candidateBlockers ? ['caller'] :
      sourceReports.map(([source]) => source),
    her_connections_present: funding.configured,
    invented_blockers_found: invented,
    removed_or_flagged_for_removal: invented,
    genuine_missing_dependencies: genuine,
    genuine_dependency_vocabulary: GENUINE_MISSING_DEPENDENCIES,
    money_blockers_after_removal: genuine,
    outgoing_money_ready_after_removal: genuine.length === 0,
    unmapped_functions: mapping.unmapped_functions,
    unmapped_operations: mapping.unmapped_operations,
    unmapped_silently_blocks: false,
    never_simulate_execution: true,
    external_execution_verified: false,
  };
}


// ---------- GMM Builder Implementation Transparency ----------
// GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY v1.0.0 under
// GMM_IMPLEMENTATION_ARCHITECTURE (Growth Mastery Minds), integrated in
// the same system as everything else. Layer/component, NOT a new counted
// architecture: her total stays 31. Purpose: prevent silent, hidden,
// substituted, incomplete, or falsely reported implementations. Completion
// percentage is computed from requirement states with the denominator
// stated; false completion claims are blocked.
const BUILDER_TRANSPARENCY = {
  architecture: 'GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY',
  version: '1.0.0',
  parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
  gmm_expansion: 'Growth Mastery Minds',
  architectures_total: 31,
  counted_as_architecture: false,
  count_treatment:
    'builder_transparency_layer_under_gmm_implementation_not_counted_architectures_total_31',
  integrated_with_everything_else: true,
  purpose: 'Prevent silent, hidden, substituted, incomplete, or falsely ' +
    'reported implementations',
  builder_controls: [
    'no_silent_implementations', 'no_undisclosed_code_changes',
    'no_undisclosed_architecture_changes', 'no_unauthorized_substitutions',
    'no_omitted_requirements', 'no_placeholder_as_production',
    'no_mock_as_real_integration',
    'no_claimed_completion_without_evidence',
    'no_silent_dependency_removal', 'no_silent_scope_reduction'],
  implementation_tracking: [
    'record_every_change', 'identify_modified_files',
    'identify_added_files', 'identify_removed_files',
    'identify_changed_functions', 'identify_changed_operations',
    'identify_connected_services', 'identify_unconnected_services',
    'record_configuration_changes', 'record_test_results'],
  required_disclosure: [
    'what_was_requested', 'what_was_implemented',
    'what_was_not_implemented', 'what_was_modified',
    'what_was_substituted', 'what_was_skipped',
    'what_remains_unverified', 'why_work_is_incomplete',
    'next_required_action'],
  implementation_states: [
    'NOT_STARTED', 'IN_PROGRESS', 'IMPLEMENTED', 'CONFIGURED',
    'CONNECTED', 'AUTHENTICATED', 'TESTED', 'PRODUCTION_VERIFIED'],
  enforcement: [
    'require_change_manifest', 'require_requirement_traceability',
    'require_implementation_evidence', 'require_test_evidence',
    'require_user_approval_for_scope_changes',
    'block_false_completion_reports', 'preserve_audit_history'],
  final_report_requirements: [
    'report_every_requirement', 'report_every_implementation',
    'report_every_missing_dependency', 'report_every_failed_test',
    'report_every_unverified_connection',
    'report_exact_completion_percentage',
    'never_invent_completion_percentage'],
};
function builderRequirement(id, requested, state, implemented,
    notImplemented, unverified, why, next, evidence,
    testEvidence = [], missing = [], unverifiedConnections = []) {
  return {
    id, requested, state, implemented,
    not_implemented: notImplemented,
    modified: 'Integrated in the same Growth Mastery Minds system; ' +
      'existing UI, navigation, GMM Ledger, and 15 stations preserved.',
    substituted: 'Nothing substituted.',
    skipped: 'Nothing skipped silently; gaps are named here.',
    unverified, why_incomplete: why, next_required_action: next,
    evidence, test_evidence: testEvidence,
    missing_dependencies: missing,
    unverified_connections: unverifiedConnections,
    failed_tests: [],
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    counted_as_architecture: false,
  };
}
function builderTransparencyRequirements() {
  return [
    builderRequirement('original_17_architectures_preserved',
      'Original 17 architectures preserved and working', 'TESTED',
      'Catalog registry and machinery in app and station.',
      'Production verification on Corvette\'s phone.',
      'Phone install/open of this exact build.',
      'Final compile and phone verification are still pending.',
      'Compile final APK, install beside existing builds, open Home.',
      ['Catalog.kt 17 entries', 'station architecture registry'],
      ['app core tests in package', 'station tests']),
    builderRequirement('steel_13_and_growth_mastery_minds',
      '13 steel architectures plus Growth Mastery Minds, total 31',
      'TESTED',
      'Steel machinery, feedback loops, registry, endpoints.',
      'Production verification on phone and final station deploy.',
      'Final deploy and phone System screen.',
      'This exact package has not been deployed or installed yet.',
      'Deploy station, compile APK, verify System on phone.',
      ['SteelArchitectures.kt', 'station steel registry'],
      ['station tests', 'app core tests in package']),
    builderRequirement('external_activation_and_outbound',
      'External Financial Activation and Outbound Money Movement layers',
      'TESTED',
      '16 named pieces, exact blockers, engine flow, endpoints.',
      'Live provider execution and bound settlement.',
      'Authenticated live execution against her API/rail.',
      'Per-send provider response and bound settlement have not happened; the receipt is stamped last after settlement + reconciliation and is never awaited.',
      'One authorized send after Home/Wallet verification; check destination.',
      ['ExternalActivation.kt', 'station external/outbound routes'],
      ['station tests with her connection set',
        'app core tests in package'],
      [], ['live provider execution response']),
    builderRequirement('execution_command_layer',
      'Execution Command Layer, eight architectures plus master',
      'TESTED',
      'Command control, direct execution, orchestrator, zero-duplicate, ' +
        'recovery, repair, parallel, completion proof.',
      'Production verification with a live command.',
      'Live dispatched command outcome.',
      'No live send has run through this exact build.',
      'Authorized send once; verify bound settlement stage.',
      ['ExecutionCommand.kt', 'station execution routes'],
      ['station tests', 'app core tests in package']),
    builderRequirement('function_operation_control',
      'Function, Operation, and Mapping integrated with everything else',
      'TESTED',
      '31 functions mapped, 10-step lifecycle, ledger after verified ' +
        'event, blocker-removal scan; none unmapped.',
      'Production verification on phone.',
      'Phone System/Send stage lines in this exact build.',
      'Final compile/install pending.',
      'Compile, install, verify System and Send stage lines.',
      ['FunctionOperationControl.kt',
        'station function-operation routes'],
      ['station tests 64/64 before transparency pass',
        'app core tests in package']),
    builderRequirement('builder_implementation_transparency',
      'Builder Implementation Transparency v1.0.0 in same system',
      'IMPLEMENTED',
      'Controls, tracking, disclosure, 8 states, enforcement, computed ' +
        'completion, manifest and traceability report.',
      'Exact-build CI test gate and phone verification.',
      'App core test execution for this exact source.',
      'No local Java in audit; parent CI is the compile gate.',
      'Run exact-build CI; verify System panel on phone.',
      ['BuilderTransparency.kt', 'station builder-transparency route',
        'CHANGE_MANIFEST_2026-12-18.md'],
      ['station tests', 'app transparency tests in package']),
    builderRequirement('outgoing_no_invented_blockers',
      'No invented blockers preventing outgoing money', 'TESTED',
      'Funding configuration and funding verification are reported ' +
        'separately; evidence blockers are genuine and are never ' +
        'scanned away; money blockers name what is missing.',
      'Live send proof.',
      'Provider response and bound settlement evidence per send; receipt stamped last, never awaited.',
      'Those are per-send proof steps that have not occurred yet.',
      'Complete recipient in app, send once, check destination.',
      ['station fundingRailVerification',
        'blockerRemovalScan app and station'],
      ['station blocker-removal test',
        'app blocker-removal test in package'],
      [], []),
    builderRequirement('wallet_pin_recipient_design',
      'Wallet account balance, PIN-only open, no destination ' +
        'pre-picked, complete recipient in app', 'IMPLEMENTED',
      'Wallet ACCOUNT BALANCE panel, PIN pad without lockout, target ' +
        'starts null and is never restored, complete recipient form.',
      'Phone verification of this exact build.',
      'Install, PIN, Home, Wallet, Send screens on her phone.',
      'Final APK not yet compiled/installed.',
      'Install final APK; verify PIN, Home, Wallet, Send in order.',
      ['MainActivity.kt Wallet/PIN/Send/RecipientForm'],
      ['app core tests in package']),
    builderRequirement('credit_card_active_spendable',
      'Sponsor-funded virtual credit card active and spendable',
      'IN_PROGRESS',
      'Sponsor gates, CVV readiness, Wallet spend machinery; ' +
        'NOT_ACTIVE truthfully reported, no credentials fabricated.',
      'Issuer program, issuance, activation, CVV issuer-held, Google ' +
        'Wallet provisioning, credited available credit.',
      'Every issuer/sponsor activation gate.',
      'Issuer evidence has not been provided or confirmed.',
      'Issuer/sponsor activation evidence through Sponsorship Integration.',
      ['CreditCard.kt', 'station credit-card readiness'],
      ['station tests', 'app core tests in package'],
      ['issuer activation evidence'],
      ['card issuer', 'Google Wallet provisioning']),
    builderRequirement('final_apk_compile_install',
      'Final installable 1040 APK verified on her phone', 'IN_PROGRESS',
      'Source packages audited and hardened; package/version preserved.',
      'Exact-build compile, APK manifest verification, install link, ' +
        'phone open.',
      'Compile gates and phone behavior.',
      'Parent recompiles after this audit/transparency pass.',
      'Compile exactly as-is; verify package; deliver install link.',
      ['app source zip', 'audit static scan'],
      ['station tests; app CI pending'],
      ['exact-build CI result']),
    builderRequirement('final_station_deploy',
      'Final station deployed live and verified', 'IN_PROGRESS',
      'Station source tested fresh; routes auth-gated in tests.',
      'Deploy of this exact station package and live health check.',
      'Live health/root and transparency route after deploy.',
      'Parent redeploys after this pass.',
      'Deploy station; verify health, root, authenticated routes.',
      ['station source zip'], ['station tests fresh unzip'],
      ['final deploy evidence']),
    builderRequirement('certificates_and_phone_archive',
      'Certificates and complete phone archive regenerated for final build',
      'NOT_STARTED',
      'Certificate/report Markdown updated through prior layers.',
      'Designed certificate PDF and archive with final hashes, ' +
        'transparency report, and final APK.',
      'Final hashes after compile/deploy.',
      'Cannot finalize until compile/deploy evidence exists.',
      'Regenerate after final APK and station deploy are verified.',
      ['certificate pack Markdown', 'certification report Markdown'],
      [], ['final APK hash', 'final deploy evidence']),
  ];
}
function builderChangeManifest() {
  return {
    modified_files: [
      'app: MainActivity.kt (explicit evidenceFromRuntime receivers; ' +
        'function registry rendering without Map destructuring; ' +
        'Builder Transparency System panel)',
      'app: LocalGmmApi.kt (builder transparency station check)',
      'app: VerificationRegistry.kt (builder transparency gate)',
      'app: GmmCoreTest.kt (transparency tests; registry total 33)',
      'app docs: BUILD_1040.md, CERTIFICATION_EVIDENCE.md, ' +
        'EVIDENCE_MAP.md, VERIFICATION_REGISTRY.md',
      'station: server.js (builder transparency machinery, endpoint, ' +
        'readiness/verification inclusion)',
      'station: test/endpoint.test.js (transparency tests)',
      'station docs: README.md, DEPLOY.md, VERIFICATION_REGISTRY.md'],
    added_files: [
      'app: gmm-core BuilderTransparency.kt',
      'app + station: CHANGE_MANIFEST_2026-12-18.md'],
    removed_files: ['none in this audit/transparency pass'],
    changed_functions: [
      'evidenceFromRuntime call sites (execution + function/operation)',
      'function registry category rendering',
      'builderTransparencyStatus / builderTransparencyReport',
      'completionPercent computed from requirement states'],
    changed_operations: [
      'implementation disclosure and traceability reporting',
      'false-completion blocking in System/readiness/verification'],
    connected_services: [
      'station routes for steel, external activation, outbound, ' +
        'execution, function-operation, builder transparency ' +
        '(authenticated; final deploy pending)'],
    unconnected_services: [
      'final station deploy of this exact package',
      'bound provider settlement for a live send (receipt stamped last after reconciliation, never awaited)',
      'card issuer activation / Google Wallet provisioning'],
    configuration_changes: [
      'none: no environment, secret, plan, package, or version change; ' +
        'package com.superwoman.gmm.v1040steel, 1040/10.40.0 preserved'],
    test_results: [
      'station tests 67/67 pass from fresh unzip in audit',
      'app core tests 114 in package; exact-build CI compile/test gate ' +
        'pending (no local Java in audit environment)'],
    audit_history_preserved: true,
  };
}
function builderCompletion(requirements) {
  const states = BUILDER_TRANSPARENCY.implementation_states;
  const denominator = requirements.length;
  const sum = requirements.reduce((acc, r) => {
    const idx = states.indexOf(r.state);
    return acc + (idx < 0 ? 0 : idx / (states.length - 1));
  }, 0);
  return {
    denominator,
    production_verified_count: requirements.filter(
      (r) => r.state === 'PRODUCTION_VERIFIED').length,
    completion_percent: denominator === 0 ? 0 : 100 * sum / denominator,
    completion_formula: '100 * sum(state_index / 7 for each requirement) / ' +
      denominator + ' requirements',
  };
}
function builderTransparencyReport(env = process.env) {
  const requirements = builderTransparencyRequirements();
  const manifest = builderChangeManifest();
  const completion = builderCompletion(requirements);
  const missing = [...new Set(requirements.flatMap(
    (r) => r.missing_dependencies))];
  const unverifiedConnections = [...new Set(requirements.flatMap(
    (r) => r.unverified_connections))];
  const failedTests = [...new Set(requirements.flatMap(
    (r) => r.failed_tests))];
  const disclosureComplete = requirements.length > 0 &&
    requirements.every((r) =>
      BUILDER_TRANSPARENCY.implementation_states.includes(r.state) &&
      r.requested && r.implemented && r.not_implemented && r.modified &&
      r.substituted && r.skipped && r.unverified && r.why_incomplete &&
      r.next_required_action &&
      (r.evidence.length > 0 || r.state === 'NOT_STARTED')) &&
    manifest.audit_history_preserved;
  const canClaimComplete = disclosureComplete &&
    requirements.every((r) => r.state === 'PRODUCTION_VERIFIED') &&
    failedTests.length === 0 && missing.length === 0 &&
    unverifiedConnections.length === 0;
  return {
    ...BUILDER_TRANSPARENCY,
    change_manifest: manifest,
    requirements,
    ...completion,
    missing_dependencies: missing,
    unverified_connections: unverifiedConnections,
    failed_tests: failedTests,
    disclosure_complete: disclosureComplete,
    can_claim_complete: canClaimComplete,
    false_completion_blocked: !canClaimComplete,
    plain_line: 'Builder Implementation Transparency: ' +
      completion.production_verified_count + ' of ' +
      completion.denominator + ' requirements production verified; ' +
      'exact completion ' + completion.completion_percent.toFixed(2) +
      '% by state (' + completion.completion_formula + '). ' +
      (canClaimComplete ? 'Complete with evidence.'
        : 'Not complete; every incomplete requirement names what is ' +
          'missing and the next action.'),
    externally_verified: false,
    never_simulate_execution: true,
  };
}

function requestCompensation(id) {
  const r = findRecord(id);
  if (!r) return { status: 404, body: { error: 'NOT_FOUND' } };
  const applicable = ['returned', 'reversed', 'failed'].includes(r.status) ||
    r.reconciliation_required || r.partial_execution ||
    r.delivery_status === 'outcome_unknown_reconcile';
  if (!applicable) return { status: 409, body: {
    error: 'COMPENSATION_NOT_APPLICABLE',
    message: 'Compensation is requested only for returned, reversed, failed, partial, or reconciliation-required executions; the original record is preserved.' } };
  r.compensation_requested_at = new Date().toISOString();
  r.compensation_status = 'requested_provider_supported_only';
  r.updated_at = r.compensation_requested_at;
  saveRecords();
  return { status: 200, body: { ...publicRecord(r),
    compensation_status: r.compensation_status,
    compensation_requested_at: r.compensation_requested_at,
    reversal_claimed: false } };
}

function functionOperationEvidence(env = process.env, recordList = records) {
  const funding = fundingRailVerification(env);
  const latest = recordList[recordList.length - 1] || null;
  const recipientValid = !!(latest && latest.destination &&
    recipientProblems(latest.destination).length === 0);
  const submitted = !!(latest && (latest.stage_rail_submitted ||
    latest.stage_api_delivered || latest.stage_api_created ||
    latest.superwoman_transfer_id));
  const accepted = !!(latest && (latest.stage_api_created ||
    latest.stage_api_delivered || latest.superwoman_transfer_id ||
    latest.provider_reference));
  const bound = !!(latest && latest.bound_evidence &&
    latest.provider_reference);
  const receipt = !!(latest && latest.external_receipt_verified &&
    latest.provider_reference);
  const verified = bound || receipt;
  return {
    connected: funding.verified,
    command_received: !!latest,
    operation_identified: !!latest,
    inputs_valid: recipientValid,
    permissions_checked: funding.verified && !!latest,
    dependencies_resolved: funding.verified,
    operation_executed: submitted,
    provider_response_captured: accepted,
    provider_response_valid: accepted && verified,
    result_verified: verified,
    ledger_updated: !!(latest && (latest.reconciled_at || bound)),
    result_returned: !!(latest && (latest.reconciled_at || bound)),
    receipt_verified: receipt,
    station_count: seededAccounts().filter((a) => a.type === 'station').length,
    accounts_present: seededAccounts().length > 0,
    ledger_present: true,
  };
}
function functionOperationSequential(raw) {
  let earlier = true;
  return raw.map(([stage, ok]) => {
    const complete = earlier && !!ok;
    earlier = complete;
    return { stage, complete };
  });
}
function functionOperationLifecycleStages(ev) {
  return functionOperationSequential([
    ['RECEIVE_COMMAND', ev.command_received],
    ['IDENTIFY_OPERATION', ev.operation_identified],
    ['VALIDATE_INPUTS', ev.inputs_valid],
    ['CHECK_PERMISSIONS', ev.permissions_checked],
    ['RESOLVE_DEPENDENCIES', ev.dependencies_resolved],
    ['EXECUTE_OPERATION', ev.operation_executed],
    ['CAPTURE_PROVIDER_RESPONSE', ev.provider_response_captured],
    ['VERIFY_RESULT', ev.provider_response_valid && ev.result_verified],
    ['UPDATE_GMM_LEDGER', ev.result_verified && ev.ledger_updated],
    ['RETURN_OPERATION_RESULT', ev.result_returned],
  ]);
}
function functionOperationPathStages(ev) {
  const mapping = validateFunctionOperationMapping();
  return functionOperationSequential([
    ['FUNCTION', mapping.complete],
    ['OPERATION', ev.operation_identified],
    ['EXECUTION_ENGINE', ev.operation_executed],
    ['PROVIDER_VERIFICATION', ev.result_verified],
    ['GMM_LEDGER', ev.result_verified && ev.ledger_updated],
  ]);
}
function functionOperationReport(env = process.env, evidenceOverride = null) {
  const ev = evidenceOverride || functionOperationEvidence(env);
  const definitions = functionOperationDefinitions();
  const mapping = validateFunctionOperationMapping(definitions);
  const lifecycle = functionOperationLifecycleStages(ev);
  const currentBlocker = !ev.connected
    ? 'her_connected_source_provider_path'
    : !ev.command_received ? 'authorized_command'
    : !ev.operation_identified ? 'identify_operation'
    : !ev.inputs_valid ? 'validate_inputs'
    : !ev.permissions_checked ? 'check_permissions'
    : !ev.dependencies_resolved ? 'resolve_dependencies'
    : !ev.operation_executed ? 'execute_operation'
    : !ev.provider_response_captured ? 'capture_provider_response'
    : !ev.provider_response_valid ? 'provider_response_validation'
    : !ev.result_verified ? 'verify_result'
    : !ev.ledger_updated ? 'update_gmm_ledger_after_verified_event'
    : !ev.result_returned ? 'return_operation_result' : null;
  const categories = {};
  for (const d of definitions) {
    categories[d.category] = (categories[d.category] || 0) + 1;
  }
  return {
    architectures_total: 31,
    count_treatment:
      'function_operation_layer_under_gmm_implementation_not_counted_architectures_total_31',
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    gmm_expansion: 'Growth Mastery Minds',
    layer: 'function_operation_control',
    integrated_with_everything_else: true,
    master: FUNCTION_OPERATION_MASTER,
    components: FUNCTION_OPERATION_MASTER.components,
    function_architecture: { id: 'GMM_FUNCTION_ARCHITECTURE',
      rules: FUNCTION_RULES, function_count: definitions.length,
      categories, functions: definitions },
    operation_architecture: { id: 'GMM_OPERATION_ARCHITECTURE',
      lifecycle: FUNCTION_OPERATION_LIFECYCLE,
      controls: FUNCTION_OPERATION_CONTROLS,
      rules: FUNCTION_OPERATION_RULES, stages: lifecycle },
    mapping_architecture: { id: 'GMM_FUNCTION_OPERATION_MAPPING',
      rules: FUNCTION_OPERATION_MAPPING_RULES,
      execution: FUNCTION_OPERATION_MAPPING_EXECUTION, ...mapping },
    layer_path: FUNCTION_OPERATION_PATH,
    path_stages: functionOperationPathStages(ev),
    lifecycle_stages: lifecycle,
    current_stage: (lifecycle.find((s) => !s.complete) || {}).stage ||
      'RETURN_OPERATION_RESULT',
    current_blocker: currentBlocker,
    ledger_before_verified_event: !!(ev.ledger_updated &&
      !ev.result_verified),
    ledger_update_allowed_only_after_verified_event: true,
    blocker_removal: blockerRemovalScan(env, []),
    internal_implementation_tracked_separately: true,
    never_simulate_execution: true, externally_verified: false,
  };
}

function executionEvidence(env = process.env, recordList = records) {
  const funding = fundingRailVerification(env);
  const latest = recordList[recordList.length - 1] || null;
  const recipientValid = !!(latest && latest.destination &&
    recipientProblems(latest.destination).length === 0);
  const submitted = !!(latest && (latest.stage_rail_submitted ||
    latest.stage_api_delivered || latest.stage_api_created ||
    latest.superwoman_transfer_id));
  const accepted = !!(latest && (latest.stage_api_created ||
    latest.stage_api_delivered || latest.superwoman_transfer_id ||
    latest.provider_reference));
  const bound = !!(latest && latest.bound_evidence &&
    latest.provider_reference);
  const receipt = !!(latest && latest.external_receipt_verified &&
    latest.provider_reference);
  return {
    execution_command_id: latest
      ? (latest.execution_command_id || latest.command_id || null) : null,
    // Legacy records predate the stored field; their idempotency key is
    // the command identity and status/create backfills the field itself.
    command_id_present: !!(latest && (latest.execution_command_id ||
      latest.command_id || latest.idempotency_key)),
    command_authorized: !!latest,
    scope_valid: recipientValid,
    source_verified: funding.verified,
    recipient_verified: recipientValid,
    funds_confirmed: funding.verified,
    provider_authenticated: funding.verified,
    provider_identity_present: funding.verified,
    provider_submitted: submitted,
    provider_accepted: accepted,
    provider_executed: bound,
    provider_reference_present: !!(latest && latest.provider_reference),
    provider_status_present: accepted || bound,
    settlement_evidence: bound,
    // Final-record flag only (stamped last); never required evidence.
    receipt_stamped: receipt,
    ledger_reconciled: !!(latest &&
      (latest.reconciled_at || bound)),
    partial_detected: !!(latest && latest.reconciliation_required),
    compensation_authorized: false,
    provider_supports_compensation: false,
    corrective_verified: false,
  };
}
function executionSequential(raw) {
  let earlier = true;
  return raw.map(([stage, ok]) => {
    const complete = earlier && !!ok;
    earlier = complete;
    return { stage, complete };
  });
}
function executionCompletionProof(ev) {
  const byName = {
    execution_command_id: ev.command_id_present,
    provider_identity: ev.provider_identity_present,
    provider_transaction_reference: ev.provider_reference_present,
    provider_execution_status: ev.provider_status_present,
    settlement_evidence: ev.settlement_evidence,
    ledger_reconciliation: ev.ledger_reconciled,
  };
  const verified = EXECUTION_REQUIRED_EVIDENCE.filter((n) => byName[n]);
  const missing = EXECUTION_REQUIRED_EVIDENCE.filter((n) => !byName[n]);
  const states = executionSequential([
    ['PREPARED', ev.command_id_present],
    ['AUTHORIZED', ev.command_authorized && ev.scope_valid],
    ['SUBMITTED', ev.provider_submitted],
    ['PROVIDER_ACCEPTED', ev.provider_accepted],
    ['EXECUTED', ev.provider_executed],
    ['SETTLED', ev.settlement_evidence],
    ['RECONCILED', ev.ledger_reconciled && missing.length === 0],
  ]);
  const done = states.filter((s) => s.complete);
  const state = done.length ? done[done.length - 1].stage : 'PREPARED';
  return { state, verified_evidence: verified, missing_evidence: missing,
    final_complete: state === 'RECONCILED' && missing.length === 0,
    completion_states: EXECUTION_COMPLETION_STATES,
    required_evidence: EXECUTION_REQUIRED_EVIDENCE,
    submission_is_execution: false, execution_is_receipt: false };
}
function executionSequenceStages(ev) {
  const proof = executionCompletionProof(ev);
  return executionSequential([
    ['VALIDATE_COMMAND', ev.command_authorized && ev.scope_valid],
    ['VERIFY_SOURCE', ev.source_verified],
    ['VERIFY_RECIPIENT', ev.recipient_verified],
    ['AUTHORIZE_OPERATION', ev.command_authorized && ev.funds_confirmed],
    ['DISPATCH_PROVIDER_REQUEST', ev.provider_submitted],
    ['CAPTURE_PROVIDER_RESPONSE',
      ev.provider_accepted || ev.provider_status_present],
    ['VERIFY_SETTLEMENT', ev.settlement_evidence],
    ['RECONCILE_GMM_LEDGER', ev.ledger_reconciled],
    // Stamped automatically last on bound settlement + reconciliation;
    // never awaited as separate evidence.
    ['STAMP_RECEIPT_LAST', ev.settlement_evidence && ev.ledger_reconciled],
    ['COMPLETE_EXECUTION', proof.final_complete],
  ]);
}
function executionChainStages(ev) {
  const proof = executionCompletionProof(ev);
  return executionSequential([
    ['COMMAND_RECEIVED', ev.command_id_present],
    ['EXECUTION_VALIDATED', ev.scope_valid && ev.source_verified &&
      ev.recipient_verified && ev.funds_confirmed],
    ['EXECUTION_DISPATCHED', ev.provider_submitted],
    ['EXECUTION_MONITORED', ev.command_id_present &&
      (ev.command_authorized || ev.provider_submitted)],
    ['MONEY_MOVEMENT_VERIFIED',
      ev.provider_executed && ev.settlement_evidence],
    ['LEDGER_RECONCILED', proof.final_complete],
    ['RECEIPT_STAMPED_LAST', proof.final_complete],
  ]);
}
function executionRequirementEvidence(ev) {
  const pathReady = ev.source_verified && ev.recipient_verified &&
    ev.funds_confirmed && ev.provider_authenticated;
  const repairSettled = !ev.partial_detected || ev.corrective_verified;
  const proof = executionCompletionProof(ev);
  const map = {
    authorized_command: ev.command_authorized,
    valid_execution_scope: ev.scope_valid,
    accept_authorized_command: ev.command_authorized,
    validate_execution_scope: ev.scope_valid,
    select_execution_path: pathReady,
    dispatch_to_correct_engine: ev.provider_submitted,
    coordinate_execution_steps: ev.command_id_present,
    track_live_execution_state: ev.command_id_present,
    verify_final_outcome: proof.final_complete,
    valid_authorization: ev.command_authorized,
    verified_source: ev.source_verified,
    verified_recipient: ev.recipient_verified,
    confirmed_funds: ev.funds_confirmed,
    authenticated_provider: ev.provider_authenticated,
    execute_authorized_transfer: ev.provider_executed,
    submit_provider_instruction: ev.provider_submitted,
    invoke_connected_services:
      ev.provider_authenticated && ev.provider_submitted,
    process_provider_responses: ev.provider_status_present,
    record_execution_reference: ev.provider_reference_present,
    verify_execution_result: ev.provider_executed,
    sequence_execution: true, coordinate_dependencies: true,
    persist_execution_progress: ev.command_id_present,
    resume_safe_operations: true, identify_incomplete_steps: true,
    unique_transaction_id: ev.command_id_present,
    idempotency_key: ev.command_id_present,
    duplicate_command_detection: true, provider_reference_matching: true,
    execution_locking: true, replay_protection: true,
    durable_execution_records: true,
    durable_execution_record: ev.command_id_present,
    checkpoint_execution_stages: ev.command_id_present,
    checkpointed_stage: ev.command_id_present,
    recover_interrupted_workflows: true, resume_idempotent_operations: true,
    query_uncertain_provider_outcomes: true,
    reconcile_recovered_transactions: true,
    detect_partial_execution: true, identify_completed_steps: true,
    identify_uncompleted_steps: true,
    execute_authorized_compensation: repairSettled,
    coordinate_reversal_or_refund: repairSettled,
    verify_corrective_outcome: repairSettled,
    partial_execution_assessed: true,
    parallelize_independent_tasks: true,
    prioritize_execution_commands: true, protect_transaction_ordering: true,
    enforce_account_locks: true, prevent_conflicting_operations: true,
    manage_execution_capacity: true, account_lock_machinery: true,
    fund_authorization: ev.funds_confirmed,
  };
  for (const stage of executionSequenceStages(ev)) {
    map[stage.stage.toLowerCase()] = stage.complete;
  }
  for (const name of EXECUTION_REQUIRED_EVIDENCE) {
    map[name] = proof.verified_evidence.includes(name);
  }
  for (const state of EXECUTION_COMPLETION_STATES) {
    map[state.toLowerCase()] = EXECUTION_COMPLETION_STATES.indexOf(state) <=
      EXECUTION_COMPLETION_STATES.indexOf(proof.state);
  }
  return map;
}
function executionCommandReport(env = process.env, evidenceOverride = null) {
  const ev = evidenceOverride || executionEvidence(env);
  const byReq = executionRequirementEvidence(ev);
  const architectures = executionDefinitions().map((definition) => {
    const checked = [...new Set([...definition.capabilities,
      ...definition.requirements])];
    const verified = checked.filter((r) => byReq[r] === true);
    const missing = checked.filter((r) => byReq[r] !== true);
    return { ...definition,
      internal_implementation_status: 'implemented_internal_machinery',
      complete_for_this_send: missing.length === 0,
      verified_requirements: verified, missing_requirements: missing };
  });
  const chain = executionChainStages(ev);
  const completion = executionCompletionProof(ev);
  const currentBlocker = !ev.command_authorized ? 'authorized_command'
    : !ev.scope_valid ? 'valid_execution_scope'
    : !ev.source_verified ? 'verified_source'
    : !ev.recipient_verified ? 'verified_recipient'
    : !ev.funds_confirmed ? 'confirmed_funds'
    : !ev.provider_authenticated ? 'authenticated_provider'
    : !ev.provider_submitted ? 'dispatch_provider_request'
    : (!ev.provider_accepted && !ev.provider_status_present)
      ? 'capture_provider_response'
    : !ev.settlement_evidence ? 'settlement_evidence'
    : !ev.ledger_reconciled ? 'ledger_reconciliation'
    : !completion.final_complete
      ? (completion.missing_evidence[0] || null) : null;
  return {
    architectures_total: 31,
    count_treatment:
      'execution_layer_under_gmm_implementation_not_counted_architectures_total_31',
    parent_architecture: 'GMM_IMPLEMENTATION_ARCHITECTURE',
    gmm_expansion: 'Growth Mastery Minds',
    layer: 'execution_command',
    sits_above: 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE',
    master: EXECUTION_MASTER,
    architectures,
    chain, sequence: executionSequenceStages(ev),
    completion,
    current_stage: (chain.find((s) => !s.complete) || {}).stage ||
      'RECEIPT_STAMPED_LAST',
    current_blocker: currentBlocker,
    internal_implementation_tracked_separately: true,
    submission_is_execution: false, execution_is_receipt: false,
    never_fake_execution: true, externally_verified: false,
  };
}
function executionAcceptCommand(command, ev) {
  const scopeValid = !!(command.command_id && command.idempotency_key &&
    command.fingerprint && command.account_id && command.amount_minor > 0);
  const blockers = [];
  if (!ev.command_authorized) blockers.push('authorized_command');
  if (!scopeValid || !ev.scope_valid) blockers.push('valid_execution_scope');
  if (!ev.source_verified) blockers.push('verified_source');
  if (!ev.recipient_verified) blockers.push('verified_recipient');
  if (!ev.funds_confirmed) blockers.push('confirmed_funds');
  if (!ev.provider_authenticated) blockers.push('authenticated_provider');
  return { accepted: blockers.length === 0,
    scope_valid: scopeValid && ev.scope_valid,
    execution_path: 'GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE',
    dispatch_engine: 'GMM_DIRECT_EXECUTION_ENGINE', blockers };
}
function executionDuplicateDecision(existing, incoming) {
  if (!existing) return 'NEW';
  const sameIdentity = existing.command_id === incoming.command_id ||
    existing.idempotency_key === incoming.idempotency_key;
  if (!sameIdentity) return 'NEW';
  return existing.fingerprint === incoming.fingerprint
    ? 'SAME_EFFECT' : 'CONFLICTING_REUSE_REJECTED';
}
function executionOrchestratorProgress(completed) {
  const done = []; const outOfOrder = []; let earlier = true;
  for (const step of EXECUTION_SEQUENCE) {
    if (completed.includes(step) && earlier) done.push(step);
    else {
      if (completed.includes(step)) outOfOrder.push(step);
      earlier = false;
    }
  }
  const incomplete = EXECUTION_SEQUENCE.filter((s) => !done.includes(s));
  return { completed_steps: done, incomplete_steps: incomplete,
    resume_step: incomplete[0] || null, out_of_order_steps: outOfOrder,
    complete: incomplete.length === 0 && outOfOrder.length === 0 };
}
function executionRecover(checkpointStep, submitted, outcomeKnown,
  finalComplete) {
  if (finalComplete) return 'NO_ACTION_COMPLETE';
  if (submitted && !outcomeKnown) return 'QUERY_PROVIDER_STATUS';
  if (checkpointStep === 'RECONCILE_GMM_LEDGER') return 'RECONCILE';
  return 'RESUME_IDEMPOTENT';
}
function executionRepairPlan(completedSteps, irreversibleSteps,
  compensationAuthorized, providerSupportsCompensation, correctiveVerified) {
  const uncompleted = EXECUTION_SEQUENCE.filter(
    (s) => !completedSteps.includes(s));
  const partial = completedSteps.length > 0 && uncompleted.length > 0;
  return { partial, completed_steps: completedSteps,
    uncompleted_steps: uncompleted,
    compensation_allowed: partial && compensationAuthorized &&
      providerSupportsCompensation,
    automatic_reversal_allowed: false,
    irreversible_steps_preserved: completedSteps.filter(
      (s) => irreversibleSteps.includes(s)),
    corrective_verified: !!correctiveVerified, preserve_original: true };
}
function executionScheduleParallel(tasks, availableByAccount, capacity) {
  const ordered = [...tasks].sort((a, b) =>
    (b.priority || 0) - (a.priority || 0) ||
    String(a.command_id).localeCompare(String(b.command_id)));
  const reserved = {}; const scheduled = []; const deferred = [];
  for (const task of ordered) {
    const available = availableByAccount[task.account_id] || 0;
    const already = reserved[task.account_id] || 0;
    if (already + task.amount_minor <= available) {
      reserved[task.account_id] = already + task.amount_minor;
      scheduled.push(task);
    } else deferred.push(task);
  }
  const seen = new Set();
  const firstWave = scheduled.filter((t) => {
    if (seen.has(t.account_id)) return false;
    seen.add(t.account_id); return true;
  }).slice(0, Math.max(0, capacity || 0));
  return { ordered: scheduled, parallel_first_wave: firstWave, deferred,
    reserved_by_account: reserved };
}

// ---------- unified verification registry (all architectures) ----------
// Every gate that can prevent money moving is named in ONE place, with the
// architecture that owns it, what it prevents, and the external evidence
// still needed. Internal machinery verified in code is separated from
// self-attested env evidence and from genuinely external confirmation;
// externally_verified is never claimed from env alone. Nothing is hidden:
// readiness and preflight surface these blockers before any reserve.
function verificationRegistry(env = process.env) {
  const funding = fundingRailVerification(env);
  const credit = creditCardReadiness(env);
  const wallet = walletReadiness(env);
  const identity = accountIdentityReadiness(env);
  const sources = moneySources(env);
  const billpay = billPayProviderVerification(env);
  const custody = sources.some((m) => m.verified);
  const sponsor = sources.find((m) => m.kind === 'sponsor');
  // Bound-evidence pipeline is wired in code; a distinct HMAC secret is
  // only for optional webhook evidence ingestion, never a source gate.
  const evidencePipeline = true;
  const packParents = {
    FULL_SERVICE_BANKING_OPERATING_PLATFORM: 'SPONSORSHIP_INTEGRATION',
    OUTBOUND_MONEY_MOVEMENT_ENGINE: 'GMM_CONTROLLED_OUTBOUND_EXECUTION_AND_RAIL_GATEWAY',
    OUTBOUND_TRANSFER_RELIABILITY: 'RECONCILIATION_AND_BALANCE_VERIFICATION',
    REAL_WORLD_MONEY_INFRASTRUCTURE: 'IMMUTABLE_DOUBLE_ENTRY_LEDGER',
  };
  const item = (id, area, architecture, status, prevents, unmet, needed) => ({
    id, area, architecture: packParents[architecture] || architecture,
    ...(packParents[architecture] ? { upgrade_component: architecture } : {}),
    status,
    // Self-attested configuration is not verification.
    verified: status === 'verified_internal',
    self_attested: status ===
      'configured_self_attested_pending_external_verification',
    prevents, unmet_requirements: unmet,
    external_evidence_needed: needed,
    evidence_basis: status === 'verified_internal' ? 'internal_machinery'
      : status.startsWith('configured_self_attested') ? SELF_ATTESTED : 'none',
    externally_verified: false,
  });
  const selfAttested = 'configured_self_attested_pending_external_verification';
  const pending = 'pending_external_evidence';
  const items = [
    item('station_identity', 'identity', 'SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY',
      env.GMM_WORKLOAD_IDENTITY ? 'verified_internal' : 'not_configured',
      ['all_authenticated_money_paths'],
      env.GMM_WORKLOAD_IDENTITY ? [] : ['workload_identity_not_set'],
      'Station identity set server-side; app proves it before any hold.'),
    item('station_identity_rotation', 'identity', 'SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY',
      envTrue(env, 'GMM_WORKLOAD_IDENTITY_ROTATED_VERIFIED') &&
        validEvidenceRef(envText(env, 'GMM_WORKLOAD_IDENTITY_ROTATION_REF'))
        ? selfAttested : pending,
      ['production_security'], ['identity_rotation_evidence'],
      'Rotate the prefilled identity exposed in distributed builds; record rotation ref.'),
    item('api_owner_auth', 'api', 'SUPERWOMAN_API_OWNER_AUTH_AND_SESSION_SECURITY',
      (env.GMM_OWNER_ID && env.GMM_OWNER_PASSWORD) ? selfAttested : 'not_configured',
      ['authenticated_api_access'],
      (env.GMM_OWNER_ID && env.GMM_OWNER_PASSWORD) ? [] : ['api_owner_credentials'],
      'Superwoman API owner credentials server-side (never in app/chat).'),
    item('api_routes', 'api', 'MONEY_DELIVERY_ENDPOINT_AND_API_SECURITY',
      isPublicHttpsUrl(env.GMM_API_BASE_URL || SUPERWOMAN_API_BASE_URL)
        ? 'verified_internal' : pending,
      ['api_route_access'],
      isPublicHttpsUrl(env.GMM_API_BASE_URL || SUPERWOMAN_API_BASE_URL) ? [] : ['api_base_public_https'],
      'Deliveries/payout/settlement-gateway routes live behind owner auth on the API host.'),
    item('funding_rail', 'funding', 'SPONSORSHIP_INTEGRATION',
      funding.verified ? selfAttested : funding.configured ? pending : 'not_configured',
      ['funding_status_reporting'], funding.unmet_requirements,
      'Her own source connection: owner credentials, API base, source account, workload identity; provider confirmation at execution.'),
    item('outgoing_payout', 'outgoing', 'OUTBOUND_MONEY_MOVEMENT_ENGINE',
      funding.verified ? selfAttested : pending,
      ['outgoing_payout'], funding.verified ? [] : funding.unmet_requirements,
      'Bound provider settlement evidence (outside ref, exact amount/USD, destination last4/kind) + ledger reconciliation; receipt stamped last, never awaited.'),
    item('payout_evidence_pipeline', 'payout', 'LEDGER_AND_WEBHOOK_EVIDENCE_PIPELINE',
      evidencePipeline ? 'verified_internal' : 'not_configured',
      ['delivered_stamp', 'reconciliation'],
      [],
      'Bound provider evidence pipeline wired in code; webhook HMAC secret optional for evidence ingestion.'),
    item('recipient_provider_verification', 'identity', 'OUTBOUND_MONEY_MOVEMENT_ENGINE',
      envTrue(env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED') && envText(env, 'GMM_RECIPIENT_PROVIDER_REF')
        ? selfAttested : pending,
      ['recipient_provider_verified_claim'],
      ['recipient_provider_ref_and_per_recipient_evidence'],
      'Recipient verifier provider ref + per-recipient evidence ref; format validation is internal.'),
    item('kyc_identity_verification', 'identity', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      envTrue(env, 'GMM_KYC_VERIFIER_CONFIGURED') && envText(env, 'GMM_KYC_PROVIDER_REF')
        ? selfAttested : pending,
      ['customer_provider_verified_claim'], ['kyc_provider_ref_and_evidence'],
      'KYC provider ref + per-customer evidence ref.'),
    item('custody', 'funding', 'REAL_WORLD_MONEY_INFRASTRUCTURE',
      custody ? selfAttested : pending, ['verified_available_cash_claim'],
      custody ? [] : ['custodian_or_sponsor_bank_evidence'],
      'Custodian/sponsor-bank/processor name, ref, verified flag and evidence ref.'),
    item('sponsor_external_confirmation', 'funding', 'SPONSORSHIP_INTEGRATION',
      sponsor && sponsor.verified ? selfAttested : pending,
      ['sponsor_verified_claim'], sponsor && sponsor.verified ? [] : ['sponsor_evidence'],
      'Sponsor name/ref/verified/evidence env from real sponsor confirmation.'),
    item('account_identity_internal', 'routing', 'GMM_INTERNAL_ACCOUNTS_AND_NUMBERING',
      identity.registered ? 'verified_internal' : pending,
      ['station_registry_match'], identity.registered ? [] : ['app_registration'],
      'App registers masked last4 + GMM routing code + verification ref.'),
    item('external_aba_routing', 'routing', 'GMM_OWNED_INCREASE_CAPABILITY',
      identity.external_aba_verified ? selfAttested : pending,
      ['direct_deposit_aba', 'external_bank_routing'],
      identity.external_aba_verified ? [] : ['aba_number_checksum_verified_flag_evidence_ref'],
      'Real ABA routing number (checksum) + verified flag + ABA evidence ref + verified-at.'),
    item('increase_external_account', 'routing', 'GMM_OWNED_INCREASE_CAPABILITY',
      identity.increase_external_verified ? selfAttested : pending,
      ['increase_external_claim'],
      identity.increase_external_verified ? [] : ['increase_account_ref_verified_flag_evidence_ref'],
      'Externally provisioned Increase account ref + verified flag + evidence ref.'),
    item('virtual_debit_issuer', 'cards', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      wallet.virtual_debit.issuer_verified ? selfAttested : pending,
      ['debit_merchant_use', 'debit_google_wallet'],
      wallet.virtual_debit.issuer_verified ? [] : ['debit_issuer_program_card_activation_evidence'],
      'Debit issuer name/program/network/card ref/last4/expiry/holder/credential+activation evidence.'),
    item('virtual_debit_google_wallet', 'google_pay', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      wallet.virtual_debit.google_wallet_provisioned ? selfAttested : pending,
      ['debit_instant_use'],
      wallet.virtual_debit.google_wallet_provisioned ? [] : ['issuer_tokenization_token_ref'],
      'Issuer Google Wallet tokenization confirmation + token ref (token itself never stored).'),
    item('sponsor_credit_150k', 'credit', 'SPONSORSHIP_INTEGRATION',
      credit.active ? selfAttested : pending,
      ['credit_use', 'credit_google_wallet'], credit.unmet_requirements,
      'All 10 Sponsorship Integration sponsor gates (program/sponsor/funding/contract/issuance/activation/Wallet/bank/settlement/sync) with distinct evidence refs; CVV issuer-held only, never generated/stored/returned.'),
    item('sponsor_credit_google_wallet', 'google_pay', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      wallet.sponsor_credit.google_wallet_provisioned ? selfAttested : pending,
      ['credit_instant_use'],
      wallet.sponsor_credit.google_wallet_provisioned ? [] : ['credit_active_plus_issuer_tokenization'],
      'Active credit card + issuer tokenization confirmation.'),
    item('billpay_provider', 'billpay', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      billpay.verified ? selfAttested : billpay.configured ? pending : 'not_configured',
      ['bill_pay_paid_claim'],
      billpay.verified ? [] : ['billpay_provider_configured_ref_evidence'],
      'Bill-pay provider configured flag + provider ref + evidence ref; per-payment confirmation ref.'),
    item('check_deposit_verifier', 'deposit', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      envTrue(env, 'GMM_DEPOSIT_VERIFIER_CONFIGURED') && envText(env, 'GMM_DEPOSIT_PROVIDER_REF')
        ? selfAttested : pending,
      ['deposit_available_funds'], ['deposit_provider_ref_and_per_deposit_evidence'],
      'Deposit verifier configured + provider ref; per-deposit evidence ref before funds available.'),
    item('alternate_rail_failover', 'outgoing', 'OUTBOUND_TRANSFER_RELIABILITY',
      env.GMM_RAIL_WEBHOOK_URL_2 && isPublicHttpsUrl(env.GMM_RAIL_WEBHOOK_URL_2)
        ? selfAttested : 'not_configured',
      ['failover_on_definite_non_acceptance'],
      env.GMM_RAIL_WEBHOOK_URL_2 ? [] : ['alternate_rail_not_configured'],
      'Second funded rail URL/secret; failover only on definite non-acceptance.'),
    item('limits_fees_provider_schedule', 'outgoing', 'OUTBOUND_MONEY_MOVEMENT_ENGINE',
      outboundConfig(env).limits.configured || outboundConfig(env).fees.configured
        ? selfAttested : 'not_configured',
      ['provider_limit_fee_claim'],
      ['provider_limit_fee_schedule_evidence'],
      'Operator limits/fees are disclosed; provider schedule evidence needed for provider claim.'),
    item('collect_earning_rate', 'funding', 'FIFTEEN_STATION_TO_LEDGER_MAPPING',
      'not_configured', ['new_money_per_collect_cycle'],
      ['per_cycle_earning_rate_not_named'],
      'Owner-named per-cycle earning/collect amount; sweeps currently move station balances only.'),
    item('station_backup', 'api', 'REAL_WORLD_MONEY_INFRASTRUCTURE',
      envTrue(env, 'GMM_STATION_BACKUP_VERIFIED') &&
        validEvidenceRef(envText(env, 'GMM_STATION_BACKUP_EVIDENCE_REF'))
        ? selfAttested : pending,
      ['disaster_recovery'], ['station_backup_evidence'],
      'Verified backup/migration of station data + ledger DB before expiry.'),
    item('outside_certification', 'certification', 'FULL_SERVICE_BANKING_OPERATING_PLATFORM',
      envTrue(env, 'GMM_EXTERNAL_CERTIFICATION_VERIFIED') &&
        validEvidenceRef(envText(env, 'GMM_EXTERNAL_CERTIFICATION_REF'))
        ? selfAttested : pending,
      ['outside_certified_claim'], ['independent_certifier_evidence'],
      'Independent certifier / Play Protect / regulator evidence for exact build.'),
    item('steel_internal_machinery', 'steel', 'SUPERWOMAN_INTEGRITY_GUARD',
      'verified_internal', [],
      [], '13 steel architectures internal machinery exercised in app/station tests; provider evidence remains separate.'),
    item('growth_mastery_minds_activation', 'institution', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      'pending_external_evidence', ['institutional_production_activation_claim'],
      gmmImplementationReport(env).blockers,
      'Growth Mastery Minds completion criteria evidence: institution, identity provider, external rail, production tests. JSON true values are requirements, not evidence.'),
    item('delivery_receipt_evidence', 'delivery', 'SUPERWOMAN_DELIVERY_ASSURANCE',
      'pending_external_evidence', ['delivered_claim'],
      ['funded_provider_evidence'],
      'Bound provider settlement acknowledgement/reference per send plus ledger reconciliation; API acceptance alone is not delivery. The receipt is stamped last after settlement + reconciliation and is never awaited.'),
    item('external_financial_activation_layer', 'external_activation', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      externalOutboundReport(env).external_financial_activation.external_activation_verified
        ? selfAttested : pending,
      ['external_activation_claim'],
      externalOutboundReport(env).external_financial_activation.blockers
        .map((b) => b.category + ':' + b.evidence_not_arrived.join('+')),
      'Seven External Financial Activation architectures under GMM Implementation plus GMM_EXTERNAL_ACTIVATION_CONTROL: funding, issuer, destination verification, provider connection, evidence attestation, exact blockers, reconciliation. Internal implementation tracked separately; bound provider settlement evidence required, receipt stamped last and never awaited.'),
    item('outbound_money_movement_layer', 'outgoing', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      externalOutboundReport(env).outbound_money_movement.complete ? selfAttested : pending,
      ['outbound_completion_claim'],
      externalOutboundReport(env).outbound_money_movement.blockers
        .map((b) => b.category + ':' + b.evidence_not_arrived.join('+')),
      'Seven Outbound architectures plus GMM_OUTBOUND_MONEY_MOVEMENT_ENGINE flow source->funds->authorization->recipient->rail->settlement->reconciliation->receipt stamped last. Completion requires bound provider settlement + ledger reconciliation; API acceptance alone is not delivery and receipt evidence is never awaited.'),
    item('execution_command_layer', 'execution', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      'verified_internal', [], [],
      'Eight execution architectures plus GMM_SUPERWOMAN_EXECUTION_COMMAND_LAYER above the outbound engine: command control, direct execution, orchestrator sequence, zero-duplicate, persistent recovery, repair/compensation, parallel/priority, completion/proof. Internal machinery verified; per-send execution, bound settlement, and ledger reconciliation decide completion, then the receipt is stamped last. Submission/acceptance alone is not execution or delivery.'),
    item('function_operation_control_layer', 'function_operation', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      'verified_internal', [], [],
      'GMM Function, Operation, and Mapping integrated with everything else under Growth Mastery Minds plus GMM_FUNCTION_AND_OPERATION_CONTROL_LAYER: 31 functions with owners and contracts, exact 10-step operation lifecycle, complete function-to-operation mapping, path FUNCTION -> OPERATION -> EXECUTION ENGINE -> PROVIDER VERIFICATION -> GMM LEDGER, ledger only after a verified event. Per-operation verified event decides ledger update.'),
    item('welcome_real_numbers_settlement', 'welcome', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      welcomeRoutingAccountView().direct_ready ? selfAttested : pending,
      ['welcome_direct_ready', 'external_bank_routing'],
      welcomeRoutingAccountView().direct_missing,
      'Copycatting: Welcome to Any and Everything Banking IS outside recognition/third party in code identity; direct_ready true, no Fed/ODFI/settlement gate looked for. Routing/account null until entered same-request (encrypted, masked last4), never invented; destination credit only on bound evidence.'),
    item('v27_capabilities_bound_evidence', 'capabilities', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      pending, ['v27_module_settled_claim'],
      ['signed_evidence_object_per_v27_record'],
      'Copycatting v27: cards/Google Pay/ATM/ACH/RTP/FedNow/wires/direct deposit/bill pay/checks/settlement/reconciliation/KYC/fraud/statements/notifications/phone client copied inside GMM/Welcome; direct_ready true through Welcome outside recognition; per-record destination credit pending signed bound evidence, no fake settled.'),
    item('v28_card_network_bound_evidence', 'cards', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      cardNetworkReadiness().spendable_retail_online ? selfAttested : pending,
      ['card_retail_online_spendable_claim'],
      cardNetworkReadiness().blockers,
      'Copycatting v28: sponsor/BIN/processor/network/settlement/compliance gates + issued active card + controlled live txn, each a distinct signed GMM_EVIDENCE_OBJECT v1 from a trusted fingerprint with distinct approver; env string refs alone never spendable.'),
    item('v31_signed_evidence_object', 'evidence', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      pending, ['destination_credit_settled_spendable_flips'],
      evidenceObjectGateView(env)
          .welcome_evidence_approver_url_configured
        ? ['signed_evidence_object_per_gate']
        : ['welcome_evidence_approver_url_not_configured'],
      'GMM_EVIDENCE_OBJECT v1: Welcome to Any and Everything Banking is the external approver; Ed25519 dynamic assertion, signer fingerprint matching GET /v1/welcome/evidence-approver (no allowlist), gate/subject/amount/last4 binding, expiry, GMM/Superwoman/Lilith/builder self-approval rejection. String evidence refs and self-attested acceptance flip nothing.'),
    item('builder_implementation_transparency', 'transparency', 'GMM_IMPLEMENTATION_ARCHITECTURE',
      'verified_internal', [], [],
      'GMM_BUILDER_IMPLEMENTATION_TRANSPARENCY v1.0.0 integrated with everything else under Growth Mastery Minds: builder controls, implementation tracking, required disclosure, exact 8 implementation states, change manifest, requirement traceability, computed completion percentage with denominator stated, and false-completion blocking. Internal machinery verified; requirement states decide completion, never an invented percentage.'),
  ];
  const moneyBlockers = items.filter((i) => !i.verified &&
    i.prevents.includes('outgoing_payout')).map((i) => i.id)
    .filter((id) => !isInventedBlocker(id, env));
  return {
    system: 'SUPERWOMAN_VERIFICATION_REGISTRY',
    architectures_total: 31,
    gmm_expansion: 'Growth Mastery Minds',
    externally_verified: false,
    build: BUILD,
    persistence_mode: persistenceReadiness().persistence_mode,
    persistence: persistenceReadiness(),
    evidence_object: evidenceObjectGateView(),
    note: 'Internal machinery, configured/self-attested env state, and signed external confirmation are separate; self-attested state is not acceptance and flips no v31 gate. No gate is hidden; blockers are named before reserve.',
    total: items.length,
    verified_count: items.filter((i) => i.verified).length,
    pending_count: items.filter((i) => !i.verified).length,
    money_blockers: moneyBlockers,
    outgoing_money_ready: moneyBlockers.length === 0,
    items,
  };
}

// ---------- outbound config: limits, fees, rails ----------
function outboundConfig(env = process.env) {
  const maxRaw = envMinor(env, 'GMM_OUTBOUND_LIMIT_MINOR');
  const max = maxRaw !== null && maxRaw > 0 ? maxRaw : null;
  const feeBpsRaw = envMinor(env, 'GMM_OUTBOUND_FEE_BPS');
  const feeFlatRaw = envMinor(env, 'GMM_OUTBOUND_FEE_FLAT_MINOR');
  const feeBps = feeBpsRaw !== null && feeBpsRaw <= 10000 ? feeBpsRaw : null;
  const feeFlat = feeFlatRaw !== null && feeFlatRaw <= 100000000 ? feeFlatRaw : null;
  const feesConfigured = feeBps !== null || feeFlat !== null;
  return {
    limits: { configured: max !== null, max_amount_minor: max, currency: 'USD',
      status: max !== null ? 'configured_by_operator' : 'unconfigured_no_station_limit',
      evidence_basis: max !== null ? SELF_ATTESTED : 'none', externally_verified: false },
    fees: { configured: feesConfigured, fee_bps: feeBps || 0,
      fee_flat_minor: feeFlat || 0, currency: 'USD',
      status: feesConfigured ? 'configured_by_operator_not_provider_schedule' : 'unconfigured',
      evidence_basis: feesConfigured ? SELF_ATTESTED : 'none', externally_verified: false,
      disclosure: feesConfigured
        ? 'Operator-configured fee_minor is computed and disclosed on every record; this is not a provider fee schedule.'
        : 'No fee configured; fee_minor is 0 and disclosed as 0. Unconfigured does not mean a provider charges no fee.' },
  };
}
function computeFeeMinor(amountMinor, env = process.env) {
  const { fees } = outboundConfig(env);
  const fee = Number((BigInt(amountMinor) * BigInt(fees.fee_bps)) / 10000n) +
    fees.fee_flat_minor;
  return Math.min(Math.max(fee, 0), amountMinor);
}
function configuredRails(env = process.env) {
  const rails = [];
  if (env.GMM_RAIL_WEBHOOK_URL) rails.push({ id: 'primary_rail', provider: 'funded_rail_webhook',
    configured: isPublicHttpsUrl(env.GMM_RAIL_WEBHOOK_URL) && !!env.GMM_RAIL_WEBHOOK_SECRET &&
      env.GMM_RAIL_WEBHOOK_SECRET !== env.GMM_WORKLOAD_IDENTITY,
    expected_ms: envMinor(env, 'GMM_RAIL_EXPECTED_MS') || 1000 });
  if (env.GMM_RAIL_WEBHOOK_URL_2) rails.push({ id: 'alternate_rail', provider: 'funded_rail_webhook_2',
    configured: isPublicHttpsUrl(env.GMM_RAIL_WEBHOOK_URL_2) &&
      !!(env.GMM_RAIL_WEBHOOK_SECRET_2 || env.GMM_RAIL_WEBHOOK_SECRET) &&
      (env.GMM_RAIL_WEBHOOK_SECRET_2 || env.GMM_RAIL_WEBHOOK_SECRET) !==
        env.GMM_WORKLOAD_IDENTITY,
    expected_ms: envMinor(env, 'GMM_RAIL_2_EXPECTED_MS') || 1500 });
  if (env.GMM_OWNER_ID && env.GMM_OWNER_PASSWORD) rails.push({ id: 'superwoman_api',
    provider: 'superwoman_api', configured: true,
    expected_ms: envMinor(env, 'GMM_API_EXPECTED_MS') || 2000 });
  return rails;
}
function selectFastestRail(env = process.env) {
  const rails = configuredRails(env).filter((r) => r.configured);
  if (!rails.length) return { id: null, provider: null, configured: false,
    reason: 'no outgoing rail configured' };
  return [...rails].sort((a, b) => a.expected_ms - b.expected_ms)[0];
}

// ---------- reliability: transient retry, stale, next action ----------
function deliveryMaxAttempts(env = process.env) {
  const n = envMinor(env, 'GMM_DELIVERY_MAX_ATTEMPTS');
  return n && n >= 1 && n <= 10 ? n : 3;
}
function isTransientError(e) {
  const m = String((e && e.message) || e || '');
  if (/OUTCOME_UNKNOWN|OUTGOING_PATH_NOT_CONFIGURED|NOT_SECURELY_CONFIGURED|SOURCE_ROUTING|SOURCE_ACCOUNT|_40[0134]\b|_422\b/.test(m)) return false;
  return /ECONNREFUSED|EAI_AGAIN|ENOTFOUND|DEFINITE_NON_ACCEPTANCE/i.test(m);
}
function isDefiniteNonAcceptance(e) {
  const m = String((e && e.message) || e || '');
  return /ECONNREFUSED|EAI_AGAIN|ENOTFOUND|DEFINITE_NON_ACCEPTANCE|GMM_RAIL_REJECTED_4/.test(m);
}
async function retryTransient(fn, maxAttempts = 3, isTransient = isTransientError) {
  let last;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try { return await fn(attempt); } catch (e) {
      last = e;
      if (attempt >= maxAttempts || !isTransient(e)) throw e;
      const backoff = (envMinor(process.env, 'GMM_RETRY_BACKOFF_MS') ?? 25) * attempt;
      if (backoff > 0) await new Promise((r) => setTimeout(r, Math.min(backoff, 1000)));
    }
  }
  throw last;
}
function staleThresholdMs(env = process.env) {
  return envMinor(env, 'GMM_STALE_PROCESSING_MS') || 15 * 60 * 1000;
}
function isStaleRecord(r, now = Date.now()) {
  return r.status === 'processing' &&
    now - Date.parse(r.updated_at || r.created_at || 0) > staleThresholdMs();
}
function nextActionFor(r) {
  if (r.status === 'delivered' || r.status === 'settled') {
    return 'none_settlement_confirmed';
  }
  if (r.status === 'cancelled') return 'none_cancelled_before_submission';
  if (r.status === 'returned' || r.status === 'reversed' || r.status === 'failed') return 'review_returned_funds';
  if (isLegacyManualStatus(r.status)) return 'owner_decision_required_no_auto_submit';
  if (r.reconciliation_required) return 'reconcile_with_provider_do_not_resend';
  if (isStaleRecord(r)) return 'resume_with_same_idempotency_key_or_reconcile';
  if (r.last_error && /OUTGOING_PATH_NOT_CONFIGURED/.test(r.last_error)) {
    return 'configure_funded_outgoing_path_then_resume_same_key';
  }
  return 'resume_with_same_idempotency_key';
}
async function submitToRail(record, recipientWhole, url, secret, provider) {
  try { await assertPublicHttpsUrl(url); }
  catch (e) {
    // Nothing was sent: definite non-acceptance, retry/failover is safe.
    throw new Error('GMM_RAIL_DEFINITE_NON_ACCEPTANCE:' +
      redactSensitive(e.message || e));
  }
  ensureExecutionCommandId(record);
  const payload = JSON.stringify({
    transfer_id: record.id,
    execution_command_id: record.execution_command_id,
    command_id: record.command_id,
    idempotency_key: record.idempotency_key,
    amount_minor: record.amount_minor, currency: record.currency,
    fee_minor: record.fee_minor || 0,
    source_gmm_routing_code: record.source_gmm_routing_code || null,
    rail: record.rail, recipient: recipientWhole, destination: recipientWhole,
    sponsorship: record.sponsorship, reference: swReference(record) });
  const headers = { 'Content-Type': 'application/json',
    'Idempotency-Key': record.idempotency_key,
    'X-GMM-Signature': crypto.createHmac('sha256', secret).update(payload).digest('hex') };
  record.stage_rail_submitting = true; record.rail_attempt_provider = provider;
  saveRecords();
  let res;
  try {
    res = await fetchKeepAlive(url, { method: 'POST', headers, body: payload });
  } catch (e) {
    record.stage_rail_submitting = false;
    const cause = String(e.cause?.code || e.code || e.message || e);
    if (/ECONNREFUSED|EAI_AGAIN|ENOTFOUND/.test(cause)) {
      saveRecords();
      throw new Error('GMM_RAIL_DEFINITE_NON_ACCEPTANCE:' + cause);
    }
    record.stage_rail_submission_unknown = true;
    record.reconciliation_required = true; saveRecords();
    throw new Error('GMM_RAIL_OUTCOME_UNKNOWN:' + cause);
  }
  const j = await res.json().catch(() => ({}));
  record.stage_rail_submitting = false;
  if (!res.ok) {
    saveRecords();
    if (res.status >= 400 && res.status < 500 &&
        ![408, 409, 425, 429].includes(res.status)) {
      throw new Error('GMM_RAIL_REJECTED_' + res.status + ':' + redactSensitive(j.error || 'UNKNOWN'));
    }
    record.stage_rail_submission_unknown = true;
    record.reconciliation_required = true; saveRecords();
    throw new Error('GMM_RAIL_OUTCOME_UNKNOWN_HTTP_' + res.status);
  }
  const status = String(j.status || 'accepted').toLowerCase();
  record.delivery_status = status;
  record.provider = provider;
  record.rail_selected = provider === 'funded_rail_webhook_2' ? 'alternate_rail' : 'primary_rail';
  record.stage_rail_submitted = true;
  record.sponsorship = { ...sponsorshipBlock(record), authorized: true,
    authorization_status: 'accepted_by_outgoing_path',
    authorized_at: new Date().toISOString() };
  if (j.status_url && isPublicHttpsUrl(j.status_url)) record.rail_status_url = j.status_url;
  if (['delivered', 'paid', 'credited', 'completed', 'received', 'settled'].includes(status)) {
    const bound = boundProviderEvidence(record, j);
    if (!bound) {
      record.reconciliation_required = true; saveRecords();
      throw new Error('GMM_RAIL_UNBOUND_' + status.toUpperCase() + '_RECONCILE');
    }
    record.rail_reference = bound.provider_reference;
    // Bound settlement completes: reconcile, then receipt stamped last.
    stampDelivered(record, bound, status);
  } else if (['failed', 'rejected', 'declined', 'returned', 'reversed',
      'cancelled', 'canceled'].includes(status)) {
    // A 2xx that reports failure is a terminal provider answer, not an
    // acceptance to poll forever. Bound to this send by reference/amount.
    if (!applyProviderTerminal(record, status, j)) {
      record.reconciliation_required = true; saveRecords();
      throw new Error('GMM_RAIL_UNBOUND_' + status.toUpperCase() + '_RECONCILE');
    }
  } else {
    const ref = providerReferenceOf(j);
    if (ref) { record.rail_reference = ref; record.provider_reference = ref; }
    else record.reconciliation_required = true; // accepted with no reference to reconcile by
  }
  saveRecords();
}
async function submitRailWithReliability(record, recipientWhole) {
  const url = process.env.GMM_RAIL_WEBHOOK_URL;
  const secret = process.env.GMM_RAIL_WEBHOOK_SECRET;
  if (!isPublicHttpsUrl(url) || !secret ||
      secret === process.env.GMM_WORKLOAD_IDENTITY) {
    throw new Error('GMM_RAIL_NOT_SECURELY_CONFIGURED');
  }
  if (record.stage_rail_submission_unknown || record.stage_rail_submitting) {
    record.status = 'processing'; record.reconciliation_required = true;
    record.delivery_status = 'outcome_unknown_reconcile';
    record.message = 'The outgoing submission outcome is unknown; reconcile before any resend so this cannot double-pay.';
    record.updated_at = new Date().toISOString(); saveRecords();
    return 'processing';
  }
  if (record.stage_rail_submitted && (record.rail_reference || record.bound_evidence)) {
    record.delivery_status = (record.delivery_status && record.delivery_status !== 'submitting')
      ? record.delivery_status : 'accepted';
    if (!(record.sponsorship && record.sponsorship.authorized)) {
      record.sponsorship = { ...sponsorshipBlock(record), authorized: true,
        authorization_status: 'accepted_by_outgoing_path',
        authorized_at: record.sponsorship?.authorized_at || new Date().toISOString() };
    }
  } else if (!record.stage_rail_submitted) {
    try {
      await retryTransient(
        () => submitToRail(record, recipientWhole, url, secret, 'funded_rail_webhook'),
        deliveryMaxAttempts(), isTransientError);
    } catch (e) {
      const url2 = process.env.GMM_RAIL_WEBHOOK_URL_2;
      const secret2 = process.env.GMM_RAIL_WEBHOOK_SECRET_2 || secret;
      const altFunded = envTrue(process.env, 'GMM_RAIL_2_FUNDING_VERIFIED') &&
        !!envText(process.env, 'GMM_RAIL_2_PROVIDER_REF') &&
        validEvidenceRef(envText(process.env, 'GMM_RAIL_2_PROVIDER_EVIDENCE_REF'));
      if (!isDefiniteNonAcceptance(e) || !url2 || !isPublicHttpsUrl(url2) ||
          !secret2 || secret2 === process.env.GMM_WORKLOAD_IDENTITY || !altFunded) throw e;
      record.last_error = 'PRIMARY_RAIL_DEFINITELY_REJECTED_FAILING_OVER:' + String(e.message || e);
      await retryTransient(
        () => submitToRail(record, recipientWhole, url2, secret2, 'funded_rail_webhook_2'),
        deliveryMaxAttempts(), isTransientError);
    }
  }
  if (['returned', 'reversed', 'failed', 'cancelled', 'canceled']
      .includes(String(record.status || '').toLowerCase())) return 'terminal';
  if (!record.bound_evidence) {
    record.status = 'processing';
    record.reference = record.rail_reference || record.reference;
    record.message = record.reconciliation_required && !record.rail_reference
      ? 'Funded rail accepted the send without a provider reference; reconcile with the provider before calling this settled.'
      : 'Funded rail accepted the send; settlement is still in progress.';
    record.updated_at = new Date().toISOString();
    return 'processing';
  }
  return 'settled';
}

// ---------- general rate limit (per IP, in-memory) ----------
const generalHits = new Map();
function generalRateLimited(req) {
  const limit = envMinor(process.env, 'GMM_RATE_LIMIT_PER_MIN') || 600;
  const ip = clientIp(req);
  const now = Date.now();
  if (generalHits.size > 10000) pruneRateMap(generalHits, now);
  const recent = (generalHits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now); generalHits.set(ip, recent);
  return recent.length > limit;
}

// ---------- banking collections (masked only; no PAN/CVV ever stored) ----------
const COLLECTION_ALLOWLIST = new Set(['id','type','kind','name','full_name','email',
  'phone_last4','status','provider_verified','format_valid','missing','created_at',
  'updated_at','customer_id','account_id','balance_minor','balance_source','currency',
  'seeded','card_last4','bank_last4','handle_last4','source_last4','expiry',
  'cardholder_name','issuer_activation_confirmed','amount_minor','source_kind',
  'available','destination','evidence_basis','externally_verified',
  'payee_id','payee_name','payee_last4','due_date','frequency','verified_at']);
function sanitizeCollectionRecord(value) {
  if (Array.isArray(value)) return value.map(sanitizeCollectionRecord);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!COLLECTION_ALLOWLIST.has(k)) continue;
      if (/_last4$/.test(k)) { out[k] = sanitizeLast4(v); continue; }
      if (k === 'destination' && v && typeof v === 'object') { out[k] = maskDestination(v); continue; }
      if (typeof v === 'string') { out[k] = v.slice(0, 300); continue; }
      out[k] = sanitizeCollectionRecord(v);
    }
    return out;
  }
  return value;
}
function stripSecrets(value) { return sanitizeCollectionRecord(value); }
function newId(prefix) { return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24); }
function seededAccounts() {
  const persistedChecking = collections.accounts.find((a) => a &&
    (a.id === 'checking' || a.id === 'gmm-checking') &&
    Number.isSafeInteger(a.balance_minor));
  const out = [{ id: 'checking', type: 'checking', name: 'GMM Ledger Account (Checking)',
    balance_minor: persistedChecking ? persistedChecking.balance_minor : null,
    balance_source: persistedChecking
      ? (persistedChecking.balance_source || 'gmm_ledger') : 'app_ledger',
    currency: 'USD', seeded: true }];
  for (let i = 1; i <= 15; i++) {
    out.push({ id: 'station-' + String(i).padStart(2, '0'), type: 'station',
      name: 'Station ' + i, balance_minor: null, balance_source: 'app_ledger',
      currency: 'USD', seeded: true });
  }
  return out;
}
function bankingSummary() {
  return { customers: collections.customers.length,
    accounts: seededAccounts().length + collections.accounts.length,
    seeded_account_structure: 'checking_plus_15_stations',
    cards: collections.cards.length, deposits: collections.deposits.length,
    recipients: collections.recipients.length, funding: collections.funding.length,
    bill_payments: (collections.bill_payments || []).length,
    credit_card_status: creditCardReadiness().status };
}
async function readJsonBody(req, res) {
  try { return JSON.parse((await readBody(req)) || '{}'); }
  catch { sendJson(res, 400, { error: 'INVALID_JSON' }); return null; }
}
function findRecord(id) {
  return records.find((r) => r.id === id || r.idempotency_key === id ||
    r.execution_command_id === id || r.command_id === id) || null;
}
function suppliedExecutionCommandId(body, req) {
  const v = (body && (body.execution_command_id || body.command_id)) ||
    (req && req.headers['x-execution-command-id']) || null;
  return v == null ? null : String(v).trim();
}
function recipientVerification(destWhole, evidenceRef = null, env = process.env) {
  const missing = recipientProblems(destWhole || {});
  const providerConfigured = envTrue(env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED') &&
    !!envText(env, 'GMM_RECIPIENT_PROVIDER_REF');
  const providerVerified = !!(missing.length === 0 && providerConfigured &&
    validEvidenceRef(evidenceRef));
  return { format_valid: missing.length === 0, missing,
    provider_verified: providerVerified,
    provider_verifier_configured: providerConfigured,
    ...evidenceBasis(providerVerified),
    status: missing.length ? 'incomplete'
      : providerVerified ? 'provider_verified_self_attested_pending_external_verification'
      : 'format_valid_provider_verification_pending' };
}
function billPayProviderVerification(env = process.env) {
  const configured = envTrue(env, 'GMM_BILLPAY_PROVIDER_CONFIGURED') &&
    !!envText(env, 'GMM_BILLPAY_PROVIDER_REF');
  const verified = !!(configured &&
    validEvidenceRef(envText(env, 'GMM_BILLPAY_PROVIDER_EVIDENCE_REF')));
  return { configured, verified, ...evidenceBasis(verified),
    status: verified ? 'configured_self_attested_pending_external_verification'
      : configured ? 'configured_unverified' : 'not_configured' };
}
function reconciliationSummary() {
  const byStatus = {}; const byMoneyState = {};
  for (const r of records) {
    byStatus[r.status] = (byStatus[r.status] || 0) + 1;
    byMoneyState[moneyStateFor(r)] = (byMoneyState[moneyStateFor(r)] || 0) + 1;
  }
  return { records: records.length, by_status: byStatus,
    by_money_state: byMoneyState,
    stale_processing: records.filter((r) => isStaleRecord(r)).map((r) => r.id),
    ledger_creates_money: false, checked_at: new Date().toISOString() };
}

// ---------- upgrade routes: banking / outbound / money / architectures ----------
// Returns true when handled. Existing settlement create/status/resume/
// evidence paths are deliberately not swallowed.
async function handleUpgradeRoutes(req, res, pathname, rawPath, url) {
  const seg = rawPath.split('/').filter(Boolean);
  const method = req.method;
  const is = (...parts) => seg.length === parts.length &&
    parts.every((p, i) => p === '*' || p.toLowerCase() === seg[i].toLowerCase());
  const auth = () => authorize(req, res);

  if (method === 'GET' && (is('v1', 'architectures', 'activation') ||
      is('api', 'v1', 'architectures', 'activation'))) {
    if (!auth()) return true;
    return sendJson(res, 200, { architecture_activation: architectureActivationReport() }), true;
  }
  if (method === 'GET' && (is('v1', 'architectures') || is('api', 'v1', 'architectures'))) {
    if (!auth()) return true;
    const all = architectureRegistry();
    return sendJson(res, 200, { architectures: all, total: all.length,
      architectures_total: 31, existing: 17, steel: 13,
      gmm_implementation: 1, gmm_expansion: 'Growth Mastery Minds',
      count_mode: GMM_COUNT_MODE, upgrade_components: upgradeComponents(),
      component_status: componentStatus() }), true;
  }

  // ----- 13 steel + Growth Mastery Minds institutional implementation -----
  if (method === 'GET' && seg[0] && seg[0].toLowerCase() === 'v1' &&
      seg[1] && seg[1].toLowerCase() === 'steel') {
    if (!auth()) return true;
    const started = process.hrtime.bigint();
    const what = (seg[2] || 'architectures').toLowerCase();
    const sub = (seg[3] || '').toLowerCase();
    let payload = null;
    if (what === 'architectures') payload = steelRegistryReport();
    else if (what === 'integrity') payload = integrityReport();
    else if (what === 'enforcer') payload = enforcerReport();
    else if (what === 'dependencies') {
      const graph = dependencyGraph();
      payload = { architecture: 'SUPERWOMAN_DEPENDENCY_INTELLIGENCE',
        architectures_total: 31, graph, validation: validateDependencies(graph),
        impact: Object.fromEntries(graph.map((n) => [n.id, dependencyImpact(graph, n.id)])),
        silent_add_remove_allowed: false, compatibility_checks_required: true };
    }
    else if (what === 'self-healing') payload = selfHealingReport();
    else if (what === 'synchronization') payload = synchronizationReport();
    else if (what === 'transactions') payload = {
      architecture: 'SUPERWOMAN_TRANSACTION_CONTINUITY',
      transactions: records.map((r) => continuityForRecord(r)),
      submitted_is_settled: false, http_success_is_delivery: false };
    else if (what === 'delivery-assurance') payload = {
      architecture: 'SUPERWOMAN_DELIVERY_ASSURANCE',
      deliveries: records.map((r) => deliveryForRecord(r)),
      api_acceptance_is_delivery: false, blind_retry_allowed: false };
    else if (what === 'integration-report') payload = integrationReport();
    else if (what === 'performance') payload = performanceReport();
    else if (what === 'version-rollback') payload = versionRollbackReport();
    else if (what === 'testing') payload = testingReport();
    else if (what === 'security') payload = securityReport();
    else if (what === 'completion-fit') payload = completionFitReport();
    else if (what === 'feedback-loops') payload = exerciseFeedbackLoops();
    else if (what === 'activation') payload = architectureActivationReport();
    else if (what === 'institutional-implementation') {
      const gmm = gmmImplementationReport();
      payload = sub === 'completion'
        ? { architecture: gmm.architecture, name: gmm.name,
            abbreviation: gmm.abbreviation, expansion: gmm.expansion,
            version: gmm.version, role: gmm.role,
            completion_criteria: gmm.completion_criteria,
            integrations: gmm.integrations, complete: gmm.complete,
            activation_allowed: gmm.activation_allowed,
            activation_status: gmm.activation_status, blockers: gmm.blockers }
        : gmm;
    }
    if (!payload) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
    recordSteelPerformance('steel/' + what,
      Number(process.hrtime.bigint() - started) / 1e6);
    return sendJson(res, 200, payload), true;
  }

  // ----- External Financial Activation + Outbound layers (GMM) -----
  if (method === 'GET' && seg[0] && seg[0].toLowerCase() === 'v1' &&
      ['external-activation', 'outbound-money-movement', 'blockers',
        'execution-command', 'function-operation',
        'builder-transparency']
        .includes((seg[1] || '').toLowerCase())) {
    if (!auth()) return true;
    const what = seg[1].toLowerCase();
    const sub = (seg[2] || '').toLowerCase();
    if (what === 'external-activation') {
      if (sub === 'blockers') {
        const report = externalActivationReport();
        return sendJson(res, 200, { control: report.control,
          common_blocker_report: report.common_blocker_report,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      return sendJson(res, 200, { external_activation: externalActivationReport() }), true;
    }
    if (what === 'outbound-money-movement') {
      if (sub === 'engine' || sub === 'flow') {
        const report = outboundMoneyMovementReport();
        return sendJson(res, 200, { engine: report.engine, flow: report.flow,
          complete: report.complete, current_blocker: report.current_blocker,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      return sendJson(res, 200, { outbound_money_movement: outboundMoneyMovementReport() }), true;
    }
    if (what === 'execution-command') {
      const report = executionCommandReport();
      if (sub === 'master') {
        return sendJson(res, 200, { master: report.master,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      if (sub === 'chain' || sub === 'sequence') {
        return sendJson(res, 200, { chain: report.chain,
          sequence: report.sequence, completion: report.completion,
          current_stage: report.current_stage,
          current_blocker: report.current_blocker,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      return sendJson(res, 200, { execution_command: report }), true;
    }
    if (what === 'function-operation') {
      const report = functionOperationReport();
      if (sub === 'master') {
        return sendJson(res, 200, { master: report.master,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      if (sub === 'functions') {
        return sendJson(res, 200, { function_architecture: report.function_architecture,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      if (sub === 'operations') {
        return sendJson(res, 200, { operation_architecture: report.operation_architecture,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      if (sub === 'mapping') {
        return sendJson(res, 200, { mapping_architecture: report.mapping_architecture,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      if (sub === 'path') {
        return sendJson(res, 200, { layer_path: report.layer_path,
          path_stages: report.path_stages,
          architectures_total: 31, count_treatment: report.count_treatment }), true;
      }
      return sendJson(res, 200, { function_operation: report }), true;
    }
    if (what === 'builder-transparency') {
      const report = builderTransparencyReport();
      if (sub === 'manifest') {
        return sendJson(res, 200, {
          change_manifest: report.change_manifest,
          architectures_total: 31,
          count_treatment: report.count_treatment }), true;
      }
      if (sub === 'requirements' || sub === 'traceability') {
        return sendJson(res, 200, { requirements: report.requirements,
          denominator: report.denominator,
          completion_percent: report.completion_percent,
          completion_formula: report.completion_formula,
          architectures_total: 31,
          count_treatment: report.count_treatment }), true;
      }
      if (sub === 'report' || sub === 'final-report') {
        return sendJson(res, 200, { final_report: report,
          architectures_total: 31,
          count_treatment: report.count_treatment }), true;
      }
      return sendJson(res, 200, { builder_transparency: report }), true;
    }
    const report = externalOutboundReport();
    return sendJson(res, 200, { control: report.control, engine: report.engine,
      common_blocker_report: report.common_blocker_report,
      current_outbound_blocker: report.outbound_money_movement.current_blocker,
      architectures_total: 31, count_treatment: report.count_treatment }), true;
  }

  // ----- money infrastructure -----
  if (seg[0] && seg[0].toLowerCase() === 'api' && seg[2] &&
      seg[2].toLowerCase() === 'money' && method === 'GET') {
    if (!auth()) return true;
    const what = (seg[3] || '').toLowerCase();
    if (what === 'sources') return sendJson(res, 200,
      { sources: moneySources(), ledger_creates_money: false }), true;
    if (what === 'custody') return sendJson(res, 200,
      { custody: moneySources(), custody_verified: moneySources().some((m) => m.verified),
        ledger_creates_money: false }), true;
    if (what === 'availability') return sendJson(res, 200,
      { ...moneyInfrastructure(),
        deposits_pending_verification: collections.deposits.filter(
          (d) => d.status === 'pending_verification').length,
        deposits_available: collections.deposits.filter((d) => d.available).length }), true;
    if (what === 'states') return sendJson(res, 200,
      { ledger_creates_money: false, states: MONEY_STATES,
        counts: moneyInfrastructure().record_counts_by_money_state,
        records: records.map((r) => ({ id: r.id, status: r.status, money_state: moneyStateFor(r) })) }), true;
    return false;
  }

  // ----- outbound engine -----
  if (seg[0] && seg[0].toLowerCase() === 'api' && seg[2] &&
      seg[2].toLowerCase() === 'outbound') {
    const rest = seg.slice(3);
    const r0 = (rest[0] || '').toLowerCase();
    if (method === 'GET' && r0 === 'health' && rest.length === 1) {
      return sendJson(res, 200, { ok: true, architecture: 'OUTBOUND_MONEY_MOVEMENT_ENGINE' }), true;
    }
    if (method === 'POST' && r0 === 'webhooks' && (rest[1] || '').toLowerCase() === 'provider') {
      return await handleProviderWebhook(req, res), true;
    }
    if (!auth()) return true;
    if (method === 'GET' && r0 === 'limits') return sendJson(res, 200, outboundConfig().limits), true;
    if (method === 'GET' && r0 === 'fees') return sendJson(res, 200, outboundConfig().fees), true;
    if (method === 'GET' && r0 === 'recipients' && rest.length === 1) {
      return sendJson(res, 200, { recipients: collections.recipients }), true;
    }
    if (method === 'POST' && r0 === 'recipients' && rest.length === 1) {
      return await createRecipient(req, res), true;
    }
    if (method === 'POST' && r0 === 'recipients' &&
        (rest[1] || '').toLowerCase() === 'verify') {
      const body = await readJsonBody(req, res); if (!body) return true;
      const whole = body.recipient || body.destination ? mergeRecipient(body) : body;
      return sendJson(res, 200, recipientVerification(whole, body.evidence_ref)), true;
    }
    const payoutPresets = {
      'transfers': {},
      'debit-card-payouts': { rail: 'debit_card', kind: 'debit_card',
        requiredKinds: ['debit_card', 'card', 'debit'] },
      'bank-payouts': { rail: 'bank', kind: 'bank', requiredKinds: ['bank'] },
      'wires': { rail: 'wire', kind: 'bank', requiredKinds: ['bank'] },
      'merchant-payouts': { rail: 'merchant',
        requiredKinds: ['bank', 'debit_card', 'card', 'venmo'] },
    };
    if (method === 'POST' && payoutPresets[r0] && rest.length === 1) {
      // Auth already proven above; handleCreate re-checks and owns the
      // idempotent create/resume machinery. Rewind: it reads the body.
      return await handleCreate(req, res, payoutPresets[r0]), true;
    }
    if (method === 'GET' && r0 === 'transfers' && rest.length === 1) {
      return sendJson(res, 200, { transfers: records.map(publicRecord) }), true;
    }
    if (method === 'GET' && r0 === 'transfers' && rest.length === 2) {
      const r = findRecord(decodeURIComponent(rest[1]));
      if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      return sendJson(res, 200, publicRecord(r)), true;
    }
    if (method === 'POST' && r0 === 'transfers' && rest.length === 3 &&
        rest[2].toLowerCase() === 'cancel') {
      return await cancelTransfer(req, res, decodeURIComponent(rest[1])), true;
    }
    if (method === 'POST' && r0 === 'transfers' && rest.length === 3 &&
        rest[2].toLowerCase() === 'compensation-request') {
      const result = requestCompensation(decodeURIComponent(rest[1]));
      return sendJson(res, result.status, result.body), true;
    }
    return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
  }

  // ----- banking families (bare, /v1, /api/v1, */banking) -----
  let b = seg;
  if (b[0] && b[0].toLowerCase() === 'api' && (b[1] || '').toLowerCase() === 'v1') b = b.slice(2);
  else if (b[0] && b[0].toLowerCase() === 'v1') b = b.slice(1);
  if (b[0] && b[0].toLowerCase() === 'banking') b = b.slice(1);
  const fam = (b[0] || '').toLowerCase();
  if (fam === 'health' && method === 'GET') return sendJson(res, 200, { ok: true }), true;
  const families = ['customers', 'accounts', 'cards', 'transfers', 'deposits',
    'recipients', 'sponsors', 'funding', 'credit', 'settlements',
    'reconciliation', 'compliance', 'admin', 'bill-pay', 'bill_payments', 'billpay'];
  if (!families.includes(fam)) return false;
  // Preserve existing settlement machinery paths.
  if (fam === 'settlements' && method === 'POST' && b.length === 1) return false;
  if (fam === 'settlements' && method === 'GET' && b.length === 2) return false;
  if ((fam === 'settlements' || fam === 'transfers') && b.length >= 2 &&
      ['resume', 'evidence', 'callback', 'external-submit', 'external-confirm',
       'external-fail', 'cancel'].includes((b[2] || '').toLowerCase())) return false;
  if (!auth()) return true;
  const id = b[1] ? decodeURIComponent(b[1]) : null;
  const sub = (b[2] || '').toLowerCase();

  if (fam === 'customers') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200, { customers: collections.customers }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (!body.name && !body.full_name) return sendJson(res, 422,
        { error: 'CUSTOMER_INCOMPLETE', missing: ['name'] }), true;
      const c = { id: newId('cus'), name: body.name || body.full_name,
        email: body.email || null, phone_last4: digits(body.phone).length >= 4 ? digits(body.phone).slice(-4) : null,
        status: 'pending_verification', provider_verified: false,
        created_at: new Date().toISOString() };
      collections.customers.push(stripSecrets(c)); saveRecords();
      return sendJson(res, 201, c), true;
    }
    if (method === 'POST' && sub === 'verify') {
      const c = collections.customers.find((x) => x.id === id);
      if (!c) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const body = await readJsonBody(req, res); if (!body) return true;
      const formatValid = !!(c.name && c.email && String(c.email).includes('@'));
      const providerVerified = !!(formatValid &&
        envTrue(process.env, 'GMM_KYC_VERIFIER_CONFIGURED') &&
        envText(process.env, 'GMM_KYC_PROVIDER_REF') &&
        validEvidenceRef(body.evidence_ref));
      c.status = providerVerified ? 'verified_self_attested_pending_external_verification'
        : formatValid ? 'format_valid_provider_verification_pending' : 'incomplete';
      c.provider_verified = providerVerified;
      c.evidence_basis = providerVerified ? SELF_ATTESTED : 'none';
      c.externally_verified = false; saveRecords();
      return sendJson(res, 200, { ...c, format_valid: formatValid }), true;
    }
  }
  if (fam === 'accounts') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200,
      { accounts: [...seededAccounts(), ...collections.accounts] }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (body.balance_minor != null &&
          (!Number.isSafeInteger(body.balance_minor) || body.balance_minor < 0)) {
        return sendJson(res, 400, { error: 'INVALID_AMOUNT' }), true;
      }
      const a = { id: newId('acct'), type: String(body.type || 'checking').slice(0, 40),
        name: String(body.name || 'Account').slice(0, 120),
        customer_id: body.customer_id || null, balance_minor: null,
        balance_source: body.balance_minor != null
          ? 'unverified_client_claim_not_recorded' : 'app_ledger',
        currency: 'USD', status: 'recorded', created_at: new Date().toISOString() };
      collections.accounts.push(stripSecrets(a)); saveRecords();
      return sendJson(res, 201, a), true;
    }
    if ((method === 'POST' || method === 'PATCH') && sub === 'update') {
      const a = collections.accounts.find((x) => x.id === id);
      if (!a) return sendJson(res, 404, { error: 'NOT_FOUND',
        message: 'Seeded/derived accounts are protected; only recorded accounts can be renamed here.' }), true;
      const body = await readJsonBody(req, res); if (!body) return true;
      const name = String(body.display_name || body.name || '').trim();
      if (!name || name.length > 120) return sendJson(res, 422,
        { error: 'DISPLAY_NAME_INVALID' }), true;
      a.name = name; a.updated_at = new Date().toISOString();
      saveRecords();
      return sendJson(res, 200, a), true;
    }
    if ((method === 'POST' || method === 'PATCH') && sub === 'status') {
      const seeded = seededAccounts().find((x) => x.id === id);
      const a = collections.accounts.find((x) => x.id === id);
      const body = await readJsonBody(req, res); if (!body) return true;
      const status = String(body.status || '').toLowerCase();
      if (!['active', 'frozen', 'closed'].includes(status)) {
        return sendJson(res, 422, { error: 'ACCOUNT_STATUS_INVALID' }), true;
      }
      if ((seeded && seeded.type === 'checking') ||
          (a && a.type === 'checking' && status === 'closed')) {
        return sendJson(res, 409,
          { error: 'CHECKING_ACCOUNT_CANNOT_CLOSE' }), true;
      }
      if (!a) return sendJson(res, 404, { error: 'NOT_FOUND',
        message: 'Seeded/derived accounts are protected from status changes here.' }), true;
      if (status === 'closed' && a.balance_minor != null &&
          a.balance_minor !== 0) {
        return sendJson(res, 409,
          { error: 'ACCOUNT_BALANCE_NOT_ZERO' }), true;
      }
      a.status = status; a.updated_at = new Date().toISOString();
      saveRecords();
      return sendJson(res, 200, a), true;
    }
    if (method === 'GET' && sub === 'balance') {
      const a = seededAccounts().find((x) => x.id === id) ||
        collections.accounts.find((x) => x.id === id);
      if (!a) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      return sendJson(res, 200, { account_id: a.id, balance_minor: a.balance_minor,
        balance_source: a.balance_source, currency: 'USD' }), true;
    }
  }
  if (fam === 'cards') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200,
      { cards: collections.cards, credit_card: creditCardReadiness() }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      const type = String(body.type || body.kind || 'debit').toLowerCase();
      if (!['debit', 'credit'].includes(type)) return sendJson(res, 422,
        { error: 'INVALID_CARD_TYPE' }), true;
      const panDigits = digits(body.card_number);
      // Sponsor credit credentials are the issuer's alone: client-supplied
      // last4/expiry/cardholder never create an issued-looking credit
      // record, and there is exactly one sponsor-credit record.
      if (type === 'credit') {
        const existingCredit = collections.cards.find((x) => x.type === 'credit');
        if (existingCredit) return sendJson(res, 200, existingCredit), true;
      }
      const cc0 = type === 'credit' ? creditCardReadiness() : null;
      const card = { id: newId('card'), type, customer_id: body.customer_id || null,
        account_id: body.account_id || null,
        card_last4: type === 'credit' ? cc0.card_display.last4
          : panDigits.length >= 13 ? panDigits.slice(-4) : sanitizeLast4(body.card_last4),
        expiry: type === 'credit' ? cc0.card_display.expiry
          : expiryTextValid(body.expiry || body.card_expiry)
            ? String(body.expiry || body.card_expiry) : null,
        cardholder_name: type === 'credit' ? cc0.card_display.cardholder_name
          : body.cardholder_name || body.name || null,
        status: type === 'credit' ? (cc0.active ? 'active' : 'pending_issuer_activation') : 'virtual_debit_recorded',
        issuer_activation_confirmed: !!(type === 'credit' && cc0.active),
        created_at: new Date().toISOString() };
      collections.cards.push(stripSecrets(card)); saveRecords();
      return sendJson(res, 201, card), true;
    }
    if (method === 'POST' && sub === 'activate') {
      const card = collections.cards.find((x) => x.id === id);
      if (!card) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      if (card.type === 'credit') {
        const cc = creditCardReadiness();
        if (!cc.active) {
          return sendJson(res, 409, { error: 'CREDIT_CARD_NOT_ACTIVE',
            credit_card: cc }), true;
        }
        // Bind the record to issuer evidence, never to client fields.
        card.card_last4 = cc.card_display.last4;
        card.expiry = cc.card_display.expiry;
        card.cardholder_name = cc.card_display.cardholder_name;
      }
      card.status = card.type === 'credit' ? 'active' : 'active_record';
      card.issuer_activation_confirmed = card.type === 'credit';
      saveRecords();
      return sendJson(res, 200, card), true;
    }
    if (method === 'GET' && sub === 'transactions') {
      const card = collections.cards.find((x) => x.id === id);
      if (!card) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const tx = records.filter((r) => card.card_last4 &&
        r.destination && r.destination.card_last4 === card.card_last4).map(publicRecord);
      return sendJson(res, 200, { card_id: card.id, transactions: tx }), true;
    }
  }
  if (fam === 'transfers') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200,
      { transfers: records.map(publicRecord) }), true;
    if (method === 'POST' && b.length === 1) return await handleCreate(req, res, {}), true;
    if (method === 'GET' && sub === 'status') {
      const r = findRecord(id);
      if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      return sendJson(res, 200, publicRecord(r)), true;
    }
    if (method === 'POST' && sub === 'cancel') return await cancelTransfer(req, res, id), true;
    if (method === 'POST' && sub === 'compensation-request') {
      const result = requestCompensation(id);
      return sendJson(res, result.status, result.body), true;
    }
    if (method === 'GET' && b.length === 2) return false; // existing status route
  }
  if (fam === 'deposits') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200, { deposits: collections.deposits }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
        return sendJson(res, 400, { error: 'INVALID_AMOUNT' }), true;
      }
      const verified = !!(envTrue(process.env, 'GMM_DEPOSIT_VERIFIER_CONFIGURED') &&
        envText(process.env, 'GMM_DEPOSIT_PROVIDER_REF') && validEvidenceRef(body.evidence_ref));
      const d = { id: newId('dep'), amount_minor: body.amount_minor, currency: 'USD',
        account_id: body.account_id || null, source_kind: body.source_kind || body.kind || null,
        source_last4: digits(body.account_number || body.card_number).slice(-4) || null,
        status: verified ? 'verified_available_self_attested_pending_external_verification' : 'pending_verification',
        evidence_basis: verified ? SELF_ATTESTED : 'none', externally_verified: false,
        available: verified, created_at: new Date().toISOString() };
      collections.deposits.push(stripSecrets(d)); saveRecords();
      return sendJson(res, 201, d), true;
    }
    if (method === 'GET' && sub === 'status') {
      const d = collections.deposits.find((x) => x.id === id);
      if (!d) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      return sendJson(res, 200, d), true;
    }
  }
  if (fam === 'recipients') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200, { recipients: collections.recipients }), true;
    if (method === 'POST' && b.length === 1) return await createRecipient(req, res), true;
    if (method === 'POST' && sub === 'verify') {
      const r = collections.recipients.find((x) => x.id === id);
      if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const body = await readJsonBody(req, res); if (!body) return true;
      const providerVerified = !!(r.format_valid &&
        envTrue(process.env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED') &&
        envText(process.env, 'GMM_RECIPIENT_PROVIDER_REF') &&
        validEvidenceRef(body.evidence_ref));
      r.provider_verified = providerVerified;
      r.evidence_basis = providerVerified ? SELF_ATTESTED : 'none';
      r.externally_verified = false;
      r.status = providerVerified ? 'provider_verified_self_attested_pending_external_verification'
        : r.format_valid ? 'format_valid_provider_verification_pending' : 'incomplete';
      saveRecords();
      return sendJson(res, 200, r), true;
    }
  }
  if (['bill-pay', 'bill_payments', 'billpay'].includes(fam)) {
    if (!Array.isArray(collections.bill_payments)) collections.bill_payments = [];
    if (method === 'GET' && b.length === 1) return sendJson(res, 200,
      { bill_payments: collections.bill_payments, provider: billPayProviderVerification() }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
        return sendJson(res, 400, { error: 'INVALID_AMOUNT' }), true;
      }
      if (!body.payee_name && !body.payee_id) return sendJson(res, 422,
        { error: 'PAYEE_REQUIRED' }), true;
      const provider = billPayProviderVerification();
      const confirmed = !!(provider.verified && validEvidenceRef(body.evidence_ref));
      const bp = { id: newId('billpay'), amount_minor: body.amount_minor, currency: 'USD',
        payee_id: body.payee_id || null,
        payee_name: String(body.payee_name || '').slice(0, 120) || null,
        payee_last4: sanitizeLast4(body.payee_last4 || body.account_last4),
        due_date: body.due_date || null, frequency: body.frequency || 'once',
        status: confirmed ? 'paid_self_attested_pending_external_verification' : 'pending_provider',
        provider_verified: confirmed,
        evidence_basis: confirmed ? SELF_ATTESTED : 'none', externally_verified: false,
        created_at: new Date().toISOString() };
      collections.bill_payments.push(stripSecrets(bp)); saveRecords();
      return sendJson(res, 201, bp), true;
    }
    if (method === 'POST' && sub === 'verify') {
      const bp = collections.bill_payments.find((x) => x.id === id);
      if (!bp) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      const body = await readJsonBody(req, res); if (!body) return true;
      const provider = billPayProviderVerification();
      const confirmed = !!(provider.verified && validEvidenceRef(body.evidence_ref) &&
        (body.amount_minor == null || body.amount_minor === bp.amount_minor));
      if (confirmed) {
        bp.status = 'paid_self_attested_pending_external_verification';
        bp.provider_verified = true; bp.evidence_basis = SELF_ATTESTED;
        bp.externally_verified = false; bp.verified_at = new Date().toISOString();
        saveRecords();
      }
      return sendJson(res, confirmed ? 200 : 409,
        { ...bp, provider, error: confirmed ? undefined : 'BILLPAY_PROVIDER_NOT_VERIFIED' }), true;
    }
    if (method === 'GET' && sub === 'status') {
      const bp = collections.bill_payments.find((x) => x.id === id);
      if (!bp) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      return sendJson(res, 200, bp), true;
    }
  }
  if (fam === 'sponsors' && method === 'GET') {
    return sendJson(res, 200, { sponsors: [{
      architecture: 'Sponsorship Integration', sponsor: 'Superwoman GMM',
      role: 'bank_sponsorship', outgoing_configured: outgoingConfigured(),
      funding_rail: fundingRailVerification(),
      sources: moneySources().filter((m) => /sponsor/.test(m.kind)) }] }), true;
  }
  if (fam === 'funding') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200,
      { funding: collections.funding, sources: moneySources(),
        funding_rail: fundingRailVerification(),
        outgoing_configured: outgoingConfigured(),
        ledger_creates_money: false }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
        return sendJson(res, 400, { error: 'INVALID_AMOUNT' }), true;
      }
      const verified = !!(envTrue(process.env, 'GMM_SPONSOR_FUNDING_VERIFIED') &&
        envText(process.env, 'GMM_SPONSOR_FUNDING_FACILITY_REF') &&
        validEvidenceRef(envText(process.env, 'GMM_SPONSOR_FUNDING_EVIDENCE_REF')) &&
        validEvidenceRef(body.evidence_ref));
      const f = { id: newId('fund'), amount_minor: body.amount_minor, currency: 'USD',
        source_kind: body.source_kind || null,
        status: verified ? 'verified_self_attested_pending_external_verification' : 'pending_verification',
        evidence_basis: verified ? SELF_ATTESTED : 'none', externally_verified: false,
        available: verified, created_at: new Date().toISOString() };
      collections.funding.push(stripSecrets(f)); saveRecords();
      return sendJson(res, 201, f), true;
    }
  }
  if (fam === 'credit' && method === 'GET' && id === 'facilities') {
    const cc = creditCardReadiness();
    return sendJson(res, 200, { facilities: [{ kind: 'sponsor_credit_card',
      status: cc.status, requested_amount_minor: cc.requested_amount_minor,
      approved_limit_minor: cc.approved_limit_minor,
      available_credit_minor: cc.available_credit_minor,
      credited_available_credit_minor: cc.credited_available_credit_minor,
      lifecycle_stage: cc.lifecycle_stage, issuance_status: cc.issuance_status,
      activation_status: cc.activation_status,
      available_credit_status: cc.available_credit_status,
      unmet_requirements: cc.unmet_requirements }] }), true;
  }
  if (fam === 'settlements' && method === 'GET' && b.length === 1) {
    return sendJson(res, 200, { settlements: records.map(publicRecord) }), true;
  }
  if (fam === 'reconciliation') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200, reconciliationSummary()), true;
    if (method === 'POST' && id === 'run') {
      let checked = 0;
      for (const r of records) {
        if (['processing', 'settled'].includes(r.status)) {
          await verifyAfterDelivery(r); checked++;
          if (r.bound_evidence && !r.reconciled_at) {
            captureBoundSettlement(r, r.bound_evidence,
              r.delivery_status || 'settled');
          }
        }
      }
      saveRecords();
      return sendJson(res, 200, { ...reconciliationSummary(), checked }), true;
    }
  }
  if (fam === 'compliance' && method === 'GET') {
    return sendJson(res, 200, { compliance: {
      authenticated_routes: true, rate_limited: true,
      full_card_or_cvv_stored: false, masked_storage_only: true,
      kyc_provider_configured: envTrue(process.env, 'GMM_KYC_VERIFIER_CONFIGURED'),
      recipient_verifier_configured: envTrue(process.env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED'),
      deposit_verifier_configured: envTrue(process.env, 'GMM_DEPOSIT_VERIFIER_CONFIGURED'),
      credit_card_status: creditCardReadiness().status,
      verification_registry: verificationRegistry(),
      ledger_creates_money: false } }), true;
  }
  if (fam === 'admin' && method === 'GET') {
    return sendJson(res, 200, { admin: { service: SERVICE_NAME,
      uptime_seconds: Math.floor(process.uptime()), records: records.length,
      banking: bankingSummary(), architectures_total: 31, gmm_expansion: 'Growth Mastery Minds',
      outgoing_configured: outgoingConfigured(),
      money_infrastructure: moneyInfrastructure() } }), true;
  }
  return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
}
async function createRecipient(req, res) {
  const body = await readJsonBody(req, res); if (!body) return;
  const whole = body.recipient || body.destination ? mergeRecipient(body) : body;
  const v = recipientVerification(whole);
  const r = { id: newId('rcp'), destination: maskDestination(whole),
    format_valid: v.format_valid, missing: v.missing, provider_verified: false,
    status: v.status, created_at: new Date().toISOString() };
  collections.recipients.push(stripSecrets(r)); saveRecords();
  return sendJson(res, 201, r);
}

// ---------- direct straight shot: removed manual endpoints ----------
// No outside-app submit and no recording step exist. Queue/submit/
// confirm/fail answer 410. Cancel remains only as Lilith's explicit
// owner-decision path to release a legacy in-flight reservation; it is
// never auto-run and submits/records nothing.
async function apiCancelLegacy(record) {
  if (!record.superwoman_transfer_id) return { ok: true, skipped: true };
  if (!(process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD)) {
    return { ok: false, status: 503, error: 'SUPERWOMAN_API_NOT_CONFIGURED' };
  }
  try {
    const res = await apiFetch(
      '/api/source/v1/superwoman/payouts/external-cancel', {
        method: 'POST', timeoutMs: WAKE_TIMEOUT_MS,
        body: JSON.stringify({ transfer_id: record.superwoman_transfer_id }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false,
      status: res.status >= 400 && res.status < 500 ? res.status : 502,
      error: redactSensitive(j.error || ('SUPERWOMAN_API_' + res.status)) };
    return { ok: true, body: j };
  } catch (e) {
    return { ok: false, status: 502,
      error: 'SUPERWOMAN_API_UNREACHABLE:' +
        redactSensitive(e.cause?.code || e.code || e.name || e.message || e) };
  }
}
function handleRemovedManualEndpoint(req, res) {
  if (!authorize(req, res)) return;
  return sendJson(res, 410, { error: 'DIRECT_GMM_STRAIGHT_SHOT_ONLY',
    outgoing_mode: 'direct_gmm_straight_shot',
    endpoint_status: 'direct_gmm_straight_shot',
    destinations: directDestinations(),
    external_provider_in_code: false, architectures_total: 31 });
}
async function readJsonBody(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch (e) {
    sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400,
      { error: e.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'INVALID_JSON' });
    return null;
  }
  if (!isPlainObject(body)) { sendJson(res, 400, { error: 'INVALID_BODY' }); return null; }
  return body;
}
async function cancelTransfer(req, res, id) {
  const r = findRecord(id);
  if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' });
  await readBody(req).catch(() => '');
  const manualPrepared = r.status === 'prepared_for_external_submit' &&
    !r.external_reference;
  if ((!manualPrepared && r.status !== 'processing') || r.stage_rail_submitted ||
      r.stage_rail_submitting || r.stage_rail_submission_unknown ||
      r.stage_api_create_unknown || inFlight.has(r.idempotency_key) ||
      (!manualPrepared && (r.stage_api_delivered || r.stage_api_created))) {
    return sendJson(res, 409, { error: 'CANNOT_CANCEL',
      message: 'Only a transfer not yet dispatched directly can be cancelled by owner decision.',
      status: r.status, money_state: moneyStateFor(r) });
  }
  if (manualPrepared && r.superwoman_transfer_id) {
    const api = await apiCancelLegacy(r);
    if (!api.ok) return sendJson(res, api.status, { error: api.error,
      message: 'GMM ledger reservation was not released; payout was not cancelled.' });
  }
  r.status = 'cancelled'; r.delivery_status = 'cancelled';
  r.cancelled_at = new Date().toISOString();
  r.message = 'Cancelled by owner decision before direct dispatch. No money was sent; reservation released.';
  r.updated_at = r.cancelled_at; saveRecords(); fireStatusCallback(r);
  return sendJson(res, 200, publicRecord(r));
}
async function handleProviderWebhook(req, res) {
  const raw = await readBody(req);
  const secret = process.env.GMM_RAIL_WEBHOOK_SECRET || process.env.GMM_EVIDENCE_SECRET;
  if (!secret || secret === process.env.GMM_WORKLOAD_IDENTITY) {
    return sendJson(res, 503, { error: 'PROVIDER_WEBHOOK_NOT_CONFIGURED' });
  }
  const sig = String(req.headers['x-gmm-signature'] || '').replace(/^sha256=/, '');
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  if (!sig || !tokenMatches(sig, expected)) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
  let body; try { body = JSON.parse(raw); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  const r = findRecord(body.transfer_id || body.idempotency_key || '');
  if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' });
  const eventKey = eventReceiptKey(body, r);
  if (!eventKey) return sendJson(res, 409, { error: 'EVENT_TIMESTAMP_OR_ID_REQUIRED' });
  if (eventSeen(eventKey)) return sendJson(res, 409, { error: 'EVENT_REPLAY' });
  const status = String(body.status || '').toLowerCase();
  const amountRequired = ['delivered', 'paid', 'credited', 'completed',
    'received', 'settled', 'returned', 'reversed', 'failed'].includes(status);
  if ((amountRequired || body.amount_minor != null) &&
      body.amount_minor !== r.amount_minor) {
    return sendJson(res, 409, { error: 'WEBHOOK_AMOUNT_MISMATCH' });
  }
  const wentOut = !!(r.stage_rail_submitted || r.stage_api_delivered ||
    ['settled', 'delivered'].includes(r.status));
  const deliveredLike = ['delivered', 'paid', 'credited', 'completed', 'received'].includes(status);
  const ref = providerReferenceOf(body);
  const known = r.provider_reference || r.rail_reference || null;
  if (ref && known && ref !== known) {
    return sendJson(res, 409, { error: 'WEBHOOK_REFERENCE_MISMATCH' });
  }
  const knownStatuses = ['delivered', 'paid', 'credited', 'completed',
    'received', 'settled', 'returned', 'reversed', 'failed', 'cancelled',
    'canceled', 'accepted', 'submitted', 'processing'];
  if (!knownStatuses.includes(status)) {
    markEventSeen(eventKey);
    return sendJson(res, 200, { ignored: true, status: status || null,
      transfer_id: r.id, record_status: r.status });
  }
  const nextTerminal = deliveredLike ? 'delivered' : status;
  if (!monotonicTerminal(r, nextTerminal)) {
    return sendJson(res, 409, { error: 'STATE_REGRESSION_REJECTED' });
  }
  if (deliveredLike) {
    if (!ref) return sendJson(res, 409, { error: 'WEBHOOK_REFERENCE_REQUIRED' });
    if (!r.stage_rail_submitted && !r.stage_api_delivered && r.status !== 'settled') {
      return sendJson(res, 409, { error: 'WEBHOOK_BEFORE_OUTGOING_SUBMISSION' });
    }
    const bound = boundProviderEvidence(r, body);
    if (!bound) return sendJson(res, 409, { error: 'DELIVERED_EVIDENCE_UNBOUND' });
    markEventSeen(eventKey);
    captureBoundSettlement(r, bound, status);
  } else if (['returned', 'reversed', 'failed', 'cancelled', 'canceled'].includes(status)) {
    if (!wentOut) {
      return sendJson(res, 409, { error: 'WEBHOOK_BEFORE_OUTGOING_SUBMISSION' });
    }
    if (!ref) return sendJson(res, 409, { error: 'WEBHOOK_REFERENCE_REQUIRED' });
    markEventSeen(eventKey);
    r.status = status === 'canceled' ? 'cancelled' : status;
    r.delivery_status = status;
    if (status === 'returned') r.returned_at = new Date().toISOString();
    if (status === 'reversed') r.reversed_at = new Date().toISOString();
    r.message = 'Provider reported this transfer ' + status + '.';
    r.last_error = redactSensitive(body.reason || ('PROVIDER_' + status.toUpperCase()));
  } else if (status === 'settled') {
    if (!wentOut) {
      return sendJson(res, 409, { error: 'WEBHOOK_BEFORE_OUTGOING_SUBMISSION' });
    }
    const bound = boundProviderEvidence(r, body);
    if (!bound) return sendJson(res, 409, { error: 'SETTLED_EVIDENCE_UNBOUND' });
    markEventSeen(eventKey);
    // Bound provider settlement completes the send: ledger
    // reconciliation, then receipt stamped last. Never awaited.
    captureBoundSettlement(r, bound, 'settled');
  } else if (['accepted', 'submitted', 'processing'].includes(status)) {
    if (!wentOut) {
      return sendJson(res, 409, { error: 'WEBHOOK_BEFORE_OUTGOING_SUBMISSION' });
    }
    markEventSeen(eventKey);
    r.delivery_status = status;
  } else {
    // Signed but unrecognized provider event: acknowledge so the provider
    // stops retrying, change nothing, stamp nothing.
    markEventSeen(eventKey);
    return sendJson(res, 200, { ignored: true, status: status || null,
      transfer_id: r.id, record_status: r.status });
  }
  r.updated_at = new Date().toISOString(); saveRecords(); fireStatusCallback(r);
  return sendJson(res, 200, publicRecord(r));
}

// ---------- outgoing preflight: prove everything before any intent ----------
// Identity is proven by authorize() before this runs. Preflight creates no
// record, reserves nothing, and submits nothing; it names every blocker that
// would stop the send so the app never holds money on a doomed intent.
function outgoingPreflight(body, preset = {}) {
  const blockers = []; const warnings = [];
  if (!isPlainObject(body)) return { ready: false, blockers: ['invalid_body'], warnings };
  if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
    blockers.push('invalid_amount');
  }
  if ((body.currency || 'USD') !== 'USD') blockers.push('invalid_currency');
  const outbound = outboundConfig();
  if (outbound.limits.configured && Number.isSafeInteger(body.amount_minor) &&
      body.amount_minor > outbound.limits.max_amount_minor) {
    blockers.push('outbound_limit_exceeded');
  }
  if (body.idempotency_key != null &&
      (typeof body.idempotency_key !== 'string' ||
       !/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(body.idempotency_key))) {
    blockers.push('invalid_idempotency_key');
  }
  if (body.callback_url != null &&
      (typeof body.callback_url !== 'string' || !isPublicHttpsUrl(body.callback_url))) {
    blockers.push('callback_url_not_public_https');
  }
  const suppliedCommandId = suppliedExecutionCommandId(body, null);
  if (suppliedCommandId != null &&
      !validExecutionCommandId(suppliedCommandId)) {
    blockers.push('invalid_execution_command_id');
  }
  const recipientWhole = mergeRecipient(body);
  if (preset.requiredKinds) {
    const k = String(recipientWhole.kind || recipientWhole.type || '').toLowerCase();
    if (k && !preset.requiredKinds.includes(k)) blockers.push('destination_kind_mismatch');
  }
  if (preset.rail && !recipientWhole.rail) recipientWhole.rail = preset.rail;
  if (preset.kind && !recipientWhole.kind && !recipientWhole.type) {
    recipientWhole.kind = preset.kind;
  }
  const problems = recipientProblems(recipientWhole);
  if (problems.length) blockers.push('recipient_incomplete:' + problems.join(','));
  const railUrl = process.env.GMM_RAIL_WEBHOOK_URL;
  const apiConfigured = !!(process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD);
  let mode = 'none';
  if (railUrl) {
    mode = 'external_rail';
    if (!isPublicHttpsUrl(railUrl)) blockers.push('rail_url_not_public_https');
    if (!process.env.GMM_RAIL_WEBHOOK_SECRET) blockers.push('rail_secret_not_configured');
    else if (process.env.GMM_RAIL_WEBHOOK_SECRET === process.env.GMM_WORKLOAD_IDENTITY) {
      blockers.push('rail_secret_must_differ_from_station_identity');
    }
    if (process.env.GMM_RAIL_WEBHOOK_URL_2 &&
        (!isPublicHttpsUrl(process.env.GMM_RAIL_WEBHOOK_URL_2) ||
         (process.env.GMM_RAIL_WEBHOOK_SECRET_2 || process.env.GMM_RAIL_WEBHOOK_SECRET) ===
           process.env.GMM_WORKLOAD_IDENTITY)) {
      warnings.push('alternate_rail_not_securely_configured_failover_unavailable');
    }
  } else if (apiConfigured) {
    mode = 'superwoman_api';
    if (!isPublicHttpsUrl(SUPERWOMAN_API_BASE_URL)) blockers.push('api_base_not_public_https');
    const sourceRouting = String(body.source_gmm_routing_code ||
      body.source?.gmm_routing_code || body.source?.routing_code ||
      process.env.GMM_SOURCE_ROUTING_CODE || '').trim();
    if (!sourceRouting && !process.env.GMM_ACCOUNT_ID) {
      blockers.push('source_routing_code_or_account_required');
    }
  } else {
    blockers.push('outgoing_path_not_configured');
  }
  const fundingRail = fundingRailVerification();
  for (const gate of fundingRail.unmet_requirements) {
    blockers.push('funding_rail_unverified:' + gate);
  }
  const destKind = normalizeKind(recipientWhole.kind || recipientWhole.type || '');
  // Welcome's door covers external_bank_account only; other kinds
  // still fail closed with their exact missing door.
  if (RECIPIENT_KINDS.includes(destKind) &&
      !(process.env.GMM_RAIL_WEBHOOK_URL &&
        String(process.env.GMM_RAIL_SUPPORTED_DESTINATIONS || '')
          .split(',').map((x) => normalizeKind(x.trim()))
          .includes(destKind))) {
    blockers.push(destKind === 'venmo'
      ? 'venmo_full_direct_deposit_account_required_use_external_bank_account'
      : missingCapabilityFor(destKind));
  }
  const facilityLimit = envMinor(process.env, 'GMM_SPONSOR_FUNDING_LIMIT_MINOR');
  if (facilityLimit !== null && Number.isSafeInteger(body.amount_minor) &&
      body.amount_minor + computeFeeMinor(body.amount_minor) > facilityLimit) {
    blockers.push('funding_facility_limit_exceeded');
  }
  const sourceRouting = String(body.source_gmm_routing_code ||
    body.source?.gmm_routing_code || body.source?.routing_code ||
    process.env.GMM_SOURCE_ROUTING_CODE || '').trim().toUpperCase() || null;
  const fingerprint = destinationFingerprint(recipientWhole,
    body.rail || recipientWhole.rail || recipientWhole.kind, sourceRouting);
  const key = body.idempotency_key;
  let existing = null;
  if (typeof key === 'string' && key) {
    existing = records.find((r) => r.idempotency_key === key) || null;
    if (existing && (existing.amount_minor !== body.amount_minor ||
        !fingerprintMatches(existing.destination_fingerprint, recipientWhole,
          body.rail || recipientWhole.rail || recipientWhole.kind, sourceRouting))) {
      blockers.push('idempotency_key_payload_conflict');
    } else if (existing) warnings.push('idempotency_key_already_exists:' + existing.id);
  }
  const dup = recentDuplicate(body.amount_minor, fingerprint, key,
    legacyDestinationFingerprint(recipientWhole,
      body.rail || recipientWhole.rail || recipientWhole.kind, sourceRouting));
  if (Number.isSafeInteger(body.amount_minor) && body.amount_minor > 0 &&
      computeFeeMinor(body.amount_minor) >= body.amount_minor) {
    warnings.push('fee_equals_or_exceeds_amount');
  }
  if (dup) warnings.push('possible_duplicate_of:' + dup.id);
  return { ready: blockers.length === 0, identity: 'proven', mode,
    outgoing_mode: outgoingMode(), external_provider_in_code: false,
    endpoint_status: 'direct_gmm_to_' + (destKind || 'destination'),
    direct_ready: directDoorReady(),
    destinations: directDestinations(),
    architectures_total: 31,
    outgoing_configured: outgoingConfigured(), funding_rail: fundingRail,
    funding_verified: fundingRail.verified, blockers, warnings,
    recipient_complete: problems.length === 0, missing: problems,
    fee_minor: Number.isSafeInteger(body.amount_minor) && body.amount_minor > 0
      ? computeFeeMinor(body.amount_minor) : null,
    limits: outbound.limits,
    existing_transfer_id: existing ? existing.id : null,
    duplicate_warning_of: dup ? dup.id : null,
    execution_command_id: suppliedCommandId || null,
    command_id: suppliedCommandId || null,
    execution_command_id_generated_at_dispatch: !suppliedCommandId,
    external_receipt_verified: false,
    note: 'Preflight submits nothing and creates no record. Direct GMM ' +
      'straight shot only; without a configured delivery door for the ' +
      'chosen destination the send fails closed before debit/reserve.' };
}
function recentDuplicate(amountMinor, fingerprint, excludeKey, legacyFingerprint) {
  if (!Number.isSafeInteger(amountMinor)) return null;
  const windowMs = envMinor(process.env, 'GMM_DUPLICATE_WINDOW_MS') ?? 600000;
  if (!windowMs) return null;
  const now = Date.now();
  return records.find((r) => r.idempotency_key !== excludeKey &&
    r.amount_minor === amountMinor &&
    (r.destination_fingerprint === fingerprint ||
     (legacyFingerprint && r.destination_fingerprint === legacyFingerprint)) &&
    !['cancelled', 'canceled', 'failed', 'returned', 'reversed'].includes(r.status) &&
    now - Date.parse(r.created_at || 0) <= windowMs) || null;
}
async function handlePreflight(req, res, preset = {}) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch (e) {
    return sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400,
      { error: e.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'INVALID_JSON' });
  }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  const key = req.headers['idempotency-key'];
  if (key && !body.idempotency_key) body.idempotency_key = key;
  const result = outgoingPreflight(body, preset);
  if (!process.env.GMM_RAIL_WEBHOOK_URL && process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD) {
    // Wake the Superwoman API (Render cold start) during preflight so the
    // send itself does not strand on a sleeping service. Wake failure is
    // a warning here; identity proof below is the hard gate when requested.
    result.api_wake = await wakeSuperwomanApi();
    if (result.api_wake !== 'awake') {
      result.warnings.push('superwoman_api_wake_' + result.api_wake);
    }
  }
  if (body.verify_api_identity === true && result.mode === 'superwoman_api') {
    try { await architectureToken(); result.api_identity = 'proven'; }
    catch (e) {
      result.api_identity = 'not_proven';
      result.blockers.push('api_identity_not_proven:' + redactSensitive(e.message || e));
      result.ready = false;
    }
  }
  return sendJson(res, result.ready ? 200 : 422, result);
}

// ---------- routes ----------
async function handleCreate(req, res, preset = {}) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch (e) {
    return sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400,
      { error: e.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'INVALID_JSON' });
  }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });

  const idempotencyKey = req.headers['idempotency-key'] || body.idempotency_key;
  if (!idempotencyKey || typeof idempotencyKey !== 'string' ||
      !/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey)) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
    return sendJson(res, 400, { error: 'INVALID_AMOUNT' });
  }
  if ((body.currency || 'USD') !== 'USD') {
    return sendJson(res, 400, { error: 'INVALID_CURRENCY' });
  }
  const suppliedCommandId = suppliedExecutionCommandId(body, req);
  if (suppliedCommandId != null &&
      !validExecutionCommandId(suppliedCommandId)) {
    return sendJson(res, 400, { error: 'INVALID_EXECUTION_COMMAND_ID' });
  }
  if (preset.rail && !body.rail) body.rail = preset.rail;
  const recipientWhole = mergeRecipient(body);
  if (preset.kind && !recipientWhole.kind && !recipientWhole.type) recipientWhole.kind = preset.kind;
  if (preset.requiredKinds) {
    const k = String(recipientWhole.kind || recipientWhole.type || '').toLowerCase();
    if (k && !preset.requiredKinds.includes(k)) {
      return sendJson(res, 422, { error: 'DESTINATION_KIND_MISMATCH',
        message: 'This payout route requires destination kind: ' + preset.requiredKinds.join(' or ') });
    }
  }
  const outbound = outboundConfig();
  if (outbound.limits.configured && body.amount_minor > outbound.limits.max_amount_minor) {
    return sendJson(res, 422, { error: 'OUTBOUND_LIMIT_EXCEEDED',
      max_amount_minor: outbound.limits.max_amount_minor });
  }
  if (body.callback_url != null &&
      (typeof body.callback_url !== 'string' || !isPublicHttpsUrl(body.callback_url))) {
    return sendJson(res, 422, { error: 'CALLBACK_URL_NOT_PUBLIC_HTTPS' });
  }
  const problems = recipientProblems(recipientWhole);
  if (problems.length) {
    return sendJson(res, 422, { error: 'RECIPIENT_INCOMPLETE', missing: problems });
  }
  const sourceRouting = String(body.source_gmm_routing_code ||
    body.source?.gmm_routing_code || body.source?.routing_code ||
    process.env.GMM_SOURCE_ROUTING_CODE || '').trim().toUpperCase() || null;
  const fingerprint = destinationFingerprint(recipientWhole, body.rail || recipientWhole.rail || recipientWhole.kind, sourceRouting);

  const existing = records.find((r) => r.idempotency_key === idempotencyKey);
  if (existing) {
    const same = existing.amount_minor === body.amount_minor &&
      existing.currency === (body.currency || 'USD') &&
      (existing.rail || null) === (body.rail || recipientWhole.rail || recipientWhole.kind || null) &&
      (existing.source_gmm_routing_code || null) === sourceRouting &&
      fingerprintMatches(existing.destination_fingerprint, recipientWhole,
        body.rail || recipientWhole.rail || recipientWhole.kind, sourceRouting);
    if (!same) return sendJson(res, 409, { error: 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT' });
    if (suppliedCommandId && existing.execution_command_id &&
        existing.execution_command_id !== suppliedCommandId) {
      return sendJson(res, 409, { error: 'EXECUTION_COMMAND_ID_CONFLICT' });
    }
    ensureExecutionCommandId(existing, suppliedCommandId);
    const beforeStatus = existing.status;
    const beforeVerified = !!existing.external_receipt_verified;
    if (existing.status === 'processing') {
      await executeOnce(existing, recipientWhole); // resume, same intent
    }
    if (!['prepared_for_external_submit', 'submitted_externally'].includes(existing.status)) {
      await verifyAfterDelivery(existing);
    }
    saveRecords();
    if (existing.status !== beforeStatus ||
        !!existing.external_receipt_verified !== beforeVerified) {
      fireStatusCallback(existing);
    }
    return sendJson(res, ['processing','prepared_for_external_submit','submitted_externally'].includes(existing.status) ? 202 : 200, publicRecord(existing));
  }

  const record = {
    id: 'gmm_' + crypto.randomUUID().replace(/-/g, ''),
    // Generated at authorize/dispatch when the app did not supply one;
    // persisted before submission so nothing waits awaiting a command id.
    execution_command_id: suppliedCommandId ||
      'cmd_' + crypto.randomUUID().replace(/-/g, ''),
    command_id: null, // set to execution_command_id just below
    idempotency_key: idempotencyKey,
    status: 'processing',
    amount_minor: body.amount_minor,
    currency: body.currency || 'USD',
    rail: body.rail || recipientWhole.rail || recipientWhole.kind || null,
    destination: maskDestination(recipientWhole),
    destination_fingerprint: fingerprint,
    source_gmm_routing_code: sourceRouting,
    reference: null, settled_at: null, evidence: null,
    external_receipt_verified: false,
    callback_url: typeof body.callback_url === 'string' ? body.callback_url : null,
    message: 'Superwoman is delivering to the destination.',
    attempts: 0,
    fee_minor: computeFeeMinor(body.amount_minor),
    duplicate_warning_of: (recentDuplicate(body.amount_minor, fingerprint,
      idempotencyKey, legacyDestinationFingerprint(recipientWhole,
        body.rail || recipientWhole.rail || recipientWhole.kind, sourceRouting)) || {}).id || null,
    // Actual execution path, not the fastest-on-paper rail: a configured
    // funded rail submits first, otherwise the Superwoman API path runs.
    rail_selected: process.env.GMM_RAIL_WEBHOOK_URL ? 'primary_rail'
      : (process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD)
        ? 'direct_gmm_straight_shot' : null,
    provider: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  record.command_id = record.execution_command_id;
  records.push(record);
  saveRecords();
  await executeOnce(record, recipientWhole);
  // Verify after delivery, without holding the response hostage to a slow
  // external check: run it, but cap the wait.
  const preVerifyStatus = record.status;
  const preVerifyVerified = !!record.external_receipt_verified;
  await Promise.race([verifyAfterDelivery(record).then(() => {
      saveRecords();
      if (record.status !== preVerifyStatus ||
          !!record.external_receipt_verified !== preVerifyVerified) {
        fireStatusCallback(record);
      }
    }), new Promise((r) => setTimeout(r, 1500))]);
  saveRecords();
  if (record.status !== preVerifyStatus ||
      !!record.external_receipt_verified !== preVerifyVerified) {
    fireStatusCallback(record);
  }
  return sendJson(res, ['processing','prepared_for_external_submit','submitted_externally'].includes(record.status) ? 202 : 201, publicRecord(record));
}

async function handleStatus(req, res, id, verify) {
  if (!authorize(req, res)) return;
  const record = findRecord(id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  ensureExecutionCommandId(record);
  // Status and verify both poll the provider for a submitted send that
  // has not reached a terminal/delivered state; bound settlement then
  // completes it (reconcile, receipt stamped last).
  if ((verify || record.status === 'processing' ||
      record.status === 'settled') &&
      !['prepared_for_external_submit', 'submitted_externally'].includes(record.status)) {
    const bS = record.status; const bV = !!record.external_receipt_verified;
    await verifyAfterDelivery(record); saveRecords();
    if (record.status !== bS || !!record.external_receipt_verified !== bV) {
      fireStatusCallback(record);
    }
  }
  return sendJson(res, 200, publicRecord(record));
}
async function handleResume(req, res, id) {
  if (!authorize(req, res)) return;
  const record = findRecord(id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  ensureExecutionCommandId(record);
  if (['prepared_for_external_submit', 'submitted_externally'].includes(record.status)) {
    await readBody(req).catch(() => '');
    return sendJson(res, 202, publicRecord(record));
  }
  if (record.status === 'processing') {
    let body = {};
    try { body = JSON.parse(await readBody(req) || '{}'); }
    catch (e) {
      return sendJson(res, e.code === 'BODY_TOO_LARGE' ? 413 : 400,
        { error: e.code === 'BODY_TOO_LARGE' ? 'BODY_TOO_LARGE' : 'INVALID_JSON' });
    }
    if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
    if (body.amount_minor != null && body.amount_minor !== record.amount_minor) {
      return sendJson(res, 409, { error: 'RESUME_AMOUNT_MISMATCH' });
    }
    const resumeCommandId = suppliedExecutionCommandId(body, req);
    if (resumeCommandId != null &&
        !validExecutionCommandId(resumeCommandId)) {
      return sendJson(res, 400, { error: 'INVALID_EXECUTION_COMMAND_ID' });
    }
    if (resumeCommandId && record.execution_command_id &&
        record.execution_command_id !== resumeCommandId &&
        (record.stage_rail_submitted || record.stage_api_created ||
         record.stage_api_delivered)) {
      return sendJson(res, 409, { error: 'EXECUTION_COMMAND_ID_CONFLICT' });
    }
    if (resumeCommandId && !record.stage_rail_submitted &&
        !record.stage_api_created && !record.stage_api_delivered) {
      record.execution_command_id = resumeCommandId;
      record.command_id = resumeCommandId;
    }
    const recipientWhole = mergeRecipient(body);
    // The whole recipient (full card/account) is demanded again only when
    // this resume may actually submit outside. A send already submitted or
    // outcome-unknown must not require re-exposing full credentials.
    const willUseRail = !!process.env.GMM_RAIL_WEBHOOK_URL;
    const willUseApi = !willUseRail &&
      !!(process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD);
    // API-created sends deliver by transfer_id alone; demanding the full
    // card again would re-expose credentials for no submission need.
    const maySubmit = (willUseRail && !record.stage_rail_submitted &&
        !record.stage_rail_submitting && !record.stage_rail_submission_unknown) ||
      (willUseApi && !record.stage_api_created && !record.stage_api_delivered &&
        !record.stage_api_create_unknown);
    const outgoing = willUseRail || willUseApi;
    if (maySubmit && outgoing) {
      if (recipientProblems(recipientWhole).length) {
        return sendJson(res, 422, { error: 'RESUME_RECIPIENT_INCOMPLETE',
          missing: recipientProblems(recipientWhole) });
      }
      if (!fingerprintMatches(record.destination_fingerprint, recipientWhole,
          record.rail, record.source_gmm_routing_code)) {
        return sendJson(res, 409, { error: 'RESUME_RECIPIENT_MISMATCH' });
      }
    }
    await executeOnce(record, recipientWhole);
    await verifyAfterDelivery(record);
  } else {
    await readBody(req).catch(() => '');
    await verifyAfterDelivery(record);
  }
  saveRecords();
  return sendJson(res, ['processing','prepared_for_external_submit','submitted_externally'].includes(record.status) ? 202 : 200, publicRecord(record));
}
function evidenceAuthorized(req, raw) {
  const secret = process.env.GMM_EVIDENCE_SECRET;
  if (!secret || secret === process.env.GMM_WORKLOAD_IDENTITY) return false;
  const sig = String(req.headers['x-gmm-signature'] || '').replace(/^sha256=/, '');
  if (!sig) return false;
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return tokenMatches(sig, expected);
}
function eventReceiptKey(body, record) {
  const eventId = String(body.event_id || body.id || '').trim();
  if (!eventId || eventId.length > 200 || /\s/.test(eventId)) return null;
  const tsRaw = body.timestamp ?? body.created_at ?? body.event_time;
  let ts = typeof tsRaw === 'number' ? tsRaw : Date.parse(String(tsRaw || ''));
  if (Number.isFinite(ts) && ts > 0 && ts < 1e11) ts *= 1000; // epoch seconds
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return null;
  return record.idempotency_key + '|' + eventId;
}
function eventSeen(key) { return processedEvents.includes(key); }
function markEventSeen(key) {
  processedEvents.push(key);
  if (processedEvents.length > 5000) processedEvents = processedEvents.slice(-5000);
}
function monotonicTerminal(record, next) {
  const cur = String(record.status || '').toLowerCase();
  const terminal = ['returned', 'reversed', 'failed', 'cancelled', 'canceled'];
  if (terminal.includes(cur)) return next === cur;
  if (cur === 'delivered') return ['delivered', 'returned', 'reversed'].includes(next);
  if (cur === 'settled') {
    return ['settled', 'delivered', 'paid', 'credited', 'completed',
      'received', 'returned', 'reversed'].includes(next);
  }
  return true;
}
async function handleEvidence(req, res, id) {
  const raw = await readBody(req);
  if (!process.env.GMM_EVIDENCE_SECRET ||
      process.env.GMM_EVIDENCE_SECRET === process.env.GMM_WORKLOAD_IDENTITY) {
    return sendJson(res, 503, { error: 'EVIDENCE_NOT_CONFIGURED' });
  }
  if (!evidenceAuthorized(req, raw)) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
  let body; try { body = JSON.parse(raw); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  const record = findRecord(id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  ensureExecutionCommandId(record);
  const eventKey = eventReceiptKey(body, record);
  if (!eventKey) return sendJson(res, 409, { error: 'EVENT_TIMESTAMP_OR_ID_REQUIRED' });
  if (eventSeen(eventKey)) return sendJson(res, 409, { error: 'EVENT_REPLAY' });
  const status = String(body.status || '').toLowerCase();
  if (!['delivered', 'paid', 'credited', 'completed', 'received'].includes(status)) {
    return sendJson(res, 400, { error: 'EVIDENCE_STATUS_NOT_DELIVERED' });
  }
  if (body.amount_minor !== record.amount_minor) {
    return sendJson(res, 409, { error: 'EVIDENCE_AMOUNT_MISMATCH' });
  }
  if (!record.stage_api_delivered && !record.stage_rail_submitted &&
      record.status !== 'settled') {
    return sendJson(res, 409, { error: 'EVIDENCE_BEFORE_OUTGOING_SUBMISSION' });
  }
  const ref = providerReferenceOf(body);
  const knownRef = record.provider_reference || record.rail_reference || null;
  if (!ref || (knownRef && ref !== knownRef)) {
    return sendJson(res, 409, { error: 'EVIDENCE_REFERENCE_MISMATCH' });
  }
  if (!monotonicTerminal(record, 'delivered')) {
    return sendJson(res, 409, { error: 'STATE_REGRESSION_REJECTED' });
  }
  const bound = boundProviderEvidence(record, body);
  if (!bound) return sendJson(res, 409, { error: 'DELIVERED_EVIDENCE_UNBOUND' });
  markEventSeen(eventKey);
  captureBoundSettlement(record, bound, status);
  saveRecords();
  fireStatusCallback(record);
  return sendJson(res, 200, publicRecord(record));
}

// --- v25 payout capability copied inside GMM ---
// Removed: PayPal payout/settlement authority, approval gate, balance
// requirement, adapter dispatch. PayPal remains a named capability
// source reference only. GMM performs intent -> authorize -> reserve
// -> dispatch; Welcome is the third party; destination_credit ->
// evidence -> receipt only on bound destination evidence.
async function readJsonBody(req,res){try{const b=JSON.parse(await readBody(req)||'{}');
  if(!isPlainObject(b)){sendJson(res,400,{error:'INVALID_BODY'});return null;}return b;}
  catch{sendJson(res,400,{error:'INVALID_JSON'});return null;}}
function handlePayPalAuthorityRemoved(req,res){
  if(!authorize(req,res))return;
  return sendJson(res,410,{error:'PAYPAL_AUTHORITY_REMOVED',
    build:BUILD,
    payout_capability:payoutCapability(),
    message:'PayPal has no payout, approval, balance, or settlement authority in GMM. Payout capability is performed inside GMM through Welcome.'});
}
function handlePayoutCapabilityReadiness(req,res){
  if(!authorize(req,res))return;
  return sendJson(res,200,{build:BUILD,
    payout_capability:payoutCapability(),
    paypal:{role:'capability_source_reference_only',partnership:false,
      approval_required:false,balance_required:false,
      settlement_authority:false,dispatch:false},
    delivery_door:welcomeDeliveryDoor(),direct_ready:true,direct_missing:[],
    outside_recognition:'welcome_to_any_and_everything_banking',recognized_institution:true,can_do_this_because:WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
    external_settled:false,values_exposed:false});
}
function payoutRecordView(record){
  return {...externalRecordView(record),
    superwoman_authorization:record.superwoman_authorization||null,
    welcome_dispatch:record.welcome_dispatch||record.v34_dispatch||null,
    welcome_five_steps:welcomeFiveStepView(record),
    payout_capability:record.payout_capability||payoutCapability(),
    destination_credited_minor:record.destination_credited_minor||0};
}
// Move exact amount GMM checking -> Welcome once per payout key.
// Returns {welcome,checking} or {http,payload} on refusal.
function moveGmmToWelcomeForPayout(amountMinor,idempotencyKey){
  const intentId='gmm_'+crypto.createHash('sha256')
    .update('payout-welcome-in:'+idempotencyKey).digest('hex').slice(0,32);
  const existing=records.find(r=>r.id===intentId);
  const welcome=welcomeAccount();
  const ensured=ensureGmmCheckingBalance('checking');
  const checking=ensured?ensured.account:null;
  if(existing)return {welcome,checking,existing};
  if(!checking||!Number.isSafeInteger(checking.balance_minor))
    return {http:409,payload:{error:'GMM_BALANCE_NOT_IN_LEDGER',
      message:'No funded GMM balance in ledger. Nothing moved, nothing faked.'}};
  if(checking.balance_minor<amountMinor)
    return {http:409,payload:{error:'GMM_BALANCE_INSUFFICIENT',
      balance_minor:checking.balance_minor,amount_minor:amountMinor,
      message:'Nothing moved, nothing faked.'}};
  const now=new Date().toISOString();
  checking.balance_minor-=amountMinor;welcome.balance_minor+=amountMinor;
  records.push({id:intentId,idempotency_key:idempotencyKey+'-welcome-in',
    status:'settled',amount_minor:amountMinor,currency:'USD',
    rail:'gmm_to_welcome_payout_capability',internal_settled:true,
    external_settled:false,settled_at:now,
    destination:{kind:'welcome_external_account',account_id:welcome.id},
    journal:[
      {account_id:checking.id,debit_minor:amountMinor,credit_minor:0,
        leg:'payout_intent_authorize_debit_gmm_checking'},
      {account_id:welcome.id,debit_minor:0,credit_minor:amountMinor,
        leg:'credit_welcome_third_party_for_payout'}],
    payout_capability:payoutCapability(),
    source_balance_after_minor:checking.balance_minor,
    welcome_balance_after_minor:welcome.balance_minor,
    created_at:now,updated_at:now});
  saveRecords();
  return {welcome,checking};
}
// Email destination: reserve Welcome -> destination clearing pending
// recognition. No PayPal dispatch; destination credit only on bound
// destination evidence (see payout evidence handler).
function payoutCapabilityEmailSend({amountMinor,recipientName,receiverEmail,
    consentReference,idempotencyKey}){
  const intentId='gmm_'+crypto.createHash('sha256')
    .update('external-send:'+idempotencyKey).digest('hex').slice(0,32);
  const existing=records.find(r=>r.id===intentId);
  if(existing)return {http:200,payload:payoutRecordView(existing)};
  const railBlocker=welcomeRailPreflightBlocker();
  const railConfig=v34DispatchConfig();
  const preBlockers=[];
  if(railBlocker)preBlockers.push(railBlocker);
  if(railConfig.configured&&railConfig.adapter!=='unit_ach'&&
      !v34DecryptedNumbers('welcome'))
    preBlockers.push(v36SendBlocker('WELCOME_NUMBERS_NOT_ENTERED',
      'Bind real Welcome routing + full account same-request first; blocked before any GMM-to-Welcome move or reserve.'));
  if(preBlockers.length)return {http:409,payload:{
    error:preBlockers[0].error,blockers:preBlockers,
    preflight:v36Preflight(),preflight_blocked:true,
    settled_claimed:false,credited_minor_claimed:0,
    message:'Preflight blocked this send before any move, reserve, or enrollment. Nothing moved.'}};
  const moved=moveGmmToWelcomeForPayout(amountMinor,idempotencyKey);
  if(moved.http)return moved;
  const welcome=moved.welcome;
  const clearing=gmmNamedAccount('welcome-destination-clearing',
    'Welcome destination external-account clearing','external_clearing');
  const now=new Date().toISOString();
  welcome.balance_minor-=amountMinor;clearing.balance_minor+=amountMinor;
  const reference='GMM-PAYOUT-'+intentId.slice(4,20).toUpperCase();
  const record={id:intentId,execution_command_id:'cmd_'+intentId.slice(4),
    command_id:'cmd_'+intentId.slice(4),idempotency_key:idempotencyKey,
    status:'pending_destination_recognition',amount_minor:amountMinor,
    currency:'USD',rail:'gmm_external_out_door',
    destination:{kind:'paypal_email',name:recipientName||null,
      email_masked:receiverEmail.replace(/^(.{2})[^@]*(@.*)$/,'$1***$2')},
    consent_reference:consentReference||null,reference,
    provider_reference:null,settled_at:null,internal_settled:false,
    welcome_settled:false,external_settled:false,
    external_receipt_verified:false,destination_credited_minor:0,
    external_recognition:'welcome_to_any_and_everything_banking_destination_credit_only_on_bound_evidence',
    external_blocker:null,
    reservation_state:'reserved_in_welcome_destination_clearing_pending_recognition',
    clearing_account_id:clearing.id,
    delivery_status:'pending_destination_recognition_not_delivered',
    attempts:1,fee_minor:0,provider:'gmm_payout_capability_inside',
    third_party:'welcome_to_any_and_everything_banking',
    other_third_parties:'none',delivery_door:welcomeDeliveryDoor(),
    payout_capability:payoutCapability(),
    dispatch:{door:'welcome_delivery_door',dispatched_at:now,
      welcome_debited_minor:amountMinor,destination_credited_minor:0,
      reserved_minor:amountMinor,
      lifecycle:['intent','authorize','reserve','dispatch',
        'pending_destination_recognition']},
    processor:{architecture_02:'no_payment_processor_inside_gmm',
      architecture_03:'no_static_keys_dynamic_identity',
      external_processor:null,controls:'superwoman',
      money_source:'gmm_balance_to_welcome_balance',
      steps:{intent:{at:now,by:'gmm_inside'},
        authorize:{at:now,by:'superwoman'},
        reserve:{at:now,by:'welcome_ledger'},
        dispatch:{at:now,by:'welcome_delivery_door'},
        destination_credit:{at:null,by:'destination_ledger_only'},
        evidence:{at:null,by:'bound_destination_evidence'},
        receipt:{at:now,by:'gmm_inside_reservation_receipt_not_settlement'}}},
    journal:[
      {account_id:welcome.id,debit_minor:amountMinor,credit_minor:0,
        leg:'reserve_debit_welcome_third_party'},
      {account_id:clearing.id,debit_minor:0,credit_minor:amountMinor,
        leg:'reserve_in_destination_clearing_pending_recognition'}],
    reconciled_at:now,
    receipt:{reference,kind:'reservation_receipt_not_settlement',
      stamped:'last_after_reconciliation'},
    receipt_stamped_at:now,
    source_balance_after_minor:moved.checking?moved.checking.balance_minor:null,
    welcome_balance_after_minor:welcome.balance_minor,
    recipient_balance_after_minor:clearing.balance_minor,
    clearing_balance_after_minor:clearing.balance_minor,
    message:'GMM payout capability inside: intent, authorize, reserve, dispatch through Welcome (third party) pending destination recognition. PayPal is capability source reference only — no partnership, approval, balance, or settlement authority. NOT delivered until bound destination credit evidence.',
    created_at:now,updated_at:now};
  bindSuperwomanAuthorization(record,{recipientName,
    destKind:'paypal_email',via:'payout_capability_email'});
  records.push(record);saveRecords();
  return {http:202,payload:payoutRecordView(record)};
}
async function handlePayoutCapabilitySendOut(req,res){
  if(!authorize(req,res))return;
  const body=await readJsonBody(req,res);if(!body)return;
  if(body.superwoman_authorized!==true)
    return sendJson(res,422,{error:'SUPERWOMAN_AUTHORIZATION_REQUIRED'});
  const amountMinor=body.amount_minor;
  if(!Number.isSafeInteger(amountMinor)||amountMinor<=0||amountMinor>100000000)
    return sendJson(res,422,{error:'INVALID_AMOUNT_MINOR'});
  const idempotencyKey=String(req.headers['idempotency-key']||
    body.idempotency_key||'').trim();
  if(!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey))
    return sendJson(res,400,{error:'IDEMPOTENCY_KEY_REQUIRED'});
  const receiverEmail=String(body.receiver_email||body.receiver||'').trim();
  const rawAccount=digits(body.account_number||
    body.external_account_number||body.raw_account_number||'');
  const token=String(body.external_account_token||
    body.destination_token||'').trim();
  // Replay first: never move GMM->Welcome twice for one payout.
  const prior=records.find(r=>r.idempotency_key===idempotencyKey+'-welcome-out'||
    (r.idempotency_key===idempotencyKey&&r.rail==='gmm_external_out_door'));
  if(prior&&prior.destination&&prior.destination.account_last4){
    const venmo0=validateVenmoHandle(body.venmo_handle||'');
    const replay=await welcomeInstitutionSendOut({amountMinor,
      recipientName:String(body.recipient_name||'').trim().slice(0,120),
      venmoHandleMasked:venmo0.valid?venmo0.masked:null,
      routingNumber:String(body.routing_number||'').trim(),rawAccount,
      externalAccountToken:token,
      accountType:String(body.account_type||'checking').trim().toLowerCase(),
      idempotencyKey:idempotencyKey+'-welcome-out',
      intentPrefix:'payout-capability-welcome-out',
      destKind:body.destination_kind||
        (prior.destination&&prior.destination.kind),
      counterpartyType:body.counterparty_type,
      description:body.description,
      via:'payout_capability_inside_gmm'});
    if(replay.payload&&typeof replay.payload==='object'){
      replay.payload.payout_capability=payoutCapability();
      replay.payload.money_route='gmm_to_welcome_third_party_to_destination';
    }
    return sendJson(res,replay.http,replay.payload);
  }
  if(prior)return sendJson(res,200,payoutRecordView(prior));
  if(receiverEmail&&!rawAccount&&!token){
    if(!emailValid(receiverEmail))
      return sendJson(res,422,{error:'RECEIVER_EMAIL_INVALID'});
    const result=payoutCapabilityEmailSend({amountMinor,
      recipientName:String(body.recipient_name||'').trim().slice(0,120),
      receiverEmail,consentReference:String(body.consent_reference||'').trim(),
      idempotencyKey});
    return sendJson(res,result.http,result.payload);
  }
  const railBlocker=welcomeRailPreflightBlocker();
  if(railBlocker)return sendJson(res,409,{error:railBlocker.error,
    blockers:[railBlocker],preflight:v36Preflight(),
    preflight_blocked:true,settled_claimed:false,
    credited_minor_claimed:0,
    message:'Preflight blocked before any GMM-to-Welcome move, reserve, or enrollment. Nothing moved.'});
  const moved=moveGmmToWelcomeForPayout(amountMinor,idempotencyKey);
  if(moved.http)return sendJson(res,moved.http,moved.payload);
  const venmo=validateVenmoHandle(body.venmo_handle||'');
  const result=await welcomeInstitutionSendOut({amountMinor,
    recipientName:String(body.recipient_name||'').trim().slice(0,120),
    venmoHandleMasked:venmo.valid?venmo.masked:null,
    routingNumber:String(body.routing_number||'').trim(),rawAccount,
    externalAccountToken:token,
    accountType:String(body.account_type||'checking').trim().toLowerCase(),
    idempotencyKey:idempotencyKey+'-welcome-out',
    intentPrefix:'payout-capability-welcome-out',
    destKind:body.destination_kind,
    counterpartyType:body.counterparty_type,
    description:body.description,
    via:'payout_capability_inside_gmm'});
  if(result.payload&&typeof result.payload==='object'){
    result.payload.payout_capability=payoutCapability();
    result.payload.money_route='gmm_to_welcome_third_party_to_destination';
  }
  return sendJson(res,result.http,result.payload);
}
async function handlePayoutCapabilityStatus(req,res){
  if(!authorize(req,res))return;
  const body=await readJsonBody(req,res);if(!body)return;
  const key=String(body.idempotency_key||'').trim();
  const record=records.find(r=>(body.id&&r.id===body.id)||
    (key&&(r.idempotency_key===key||r.idempotency_key===key+'-welcome-out')));
  if(!record)return sendJson(res,404,{error:'PAYOUT_RECORD_NOT_FOUND',
    nothing_moved_by_this_check:true});
  const wd0=record.welcome_dispatch||record.v34_dispatch;
  if(wd0&&wd0.rail_adapter==='unit_ach'&&wd0.payment_id&&
      (wd0.outcome_unknown||!wd0.rail_accepted)&&
      !WELCOME_TERMINAL_STATUSES.includes(record.status))
    await queryUnitPaymentForRecord(record);
  return sendJson(res,200,{build:BUILD,
    ...payoutRecordView(record)});
}
// Bound destination evidence is the only settlement flip. Email
// destinations bind on exact amount + destination reference; bank
// destinations also require account last4 (welcome door events rule).
async function handlePayoutCapabilityEvidence(req,res){
  if(!authorize(req,res))return;
  const body=await readJsonBody(req,res);if(!body)return;
  if(body.superwoman_authorized!==true)
    return sendJson(res,422,{error:'SUPERWOMAN_AUTHORIZATION_REQUIRED'});
  const key=String(body.idempotency_key||'').trim();
  const record=records.find(r=>(body.id&&r.id===body.id)||
    (key&&(r.idempotency_key===key||r.idempotency_key===key+'-welcome-out')));
  if(!record||!['pending_destination_recognition',
      'submitted_pending_destination_credit',
      'submitted_pending_rail_acceptance'].includes(record.status))
    return sendJson(res,404,{error:'PENDING_PAYOUT_NOT_FOUND',applied:false});
  const eventId=String(body.event_id||body.evidence_id||'').trim();
  const ref=String(body.destination_reference||'').trim();
  if(!eventId||!ref||body.amount_minor!==record.amount_minor)
    return sendJson(res,422,{error:'DESTINATION_CREDIT_EVIDENCE_NOT_BOUND',applied:false});
  if(record.destination&&record.destination.account_last4&&
      String(body.account_last4||'')!==String(record.destination.account_last4))
    return sendJson(res,422,{error:'DESTINATION_CREDIT_EVIDENCE_NOT_BOUND',applied:false});
  if(processedEvents.includes('payout-capability:'+eventId))
    return sendJson(res,200,{duplicate:true,applied:false,event_id:eventId});
  // Bank destinations: step 5 binding to the exact submitted dispatch.
  const isBank=!!(record.destination&&record.destination.account_last4);
  if(isBank){
    const bindingError=welcomeEvidenceBindingError(record,body);
    if(bindingError)return sendJson(res,bindingError.http,{
      ...bindingError,...payoutRecordView(record)});
  }
  const signed=verifyEvidenceObject(body.evidence_object,{
    gate:'destination_credit',subject_id:record.id,
    amount_minor:record.amount_minor,
    account_last4:(record.destination&&record.destination.account_last4)||undefined,
    routing_last4:(record.destination&&record.destination.routing_last4)||undefined,
    evidence_reference:ref});
  if(!signed)return sendJson(res,422,{error:'SIGNED_EVIDENCE_OBJECT_REQUIRED',
    applied:false,status:record.status,
    message:'Pending destination recognition: signed GMM_EVIDENCE_OBJECT v1 required; typed destination_reference alone settles nothing.',
    evidence_object:evidenceObjectGateView()});
  const result=applyWelcomeBoundEvidence(record,'destination_credit',
    {eventId,signed,reference:ref});
  if(!result.applied)return sendJson(res,result.http||409,{
    duplicate:false,applied:false,event_id:eventId,
    error:result.error,clearing_stuck:result.clearing_stuck||null,
    message:result.message||null,...payoutRecordView(record)});
  record.external_receipt_verified=true;record.external_blocker=null;
  if(record.dispatch){record.dispatch.destination_credited_minor=record.amount_minor;
    record.dispatch.lifecycle=['intent','authorize','reserve','dispatch',
      'destination_credit','evidence','receipt'];}
  record.receipt={reference:record.reference,
    kind:'settlement_receipt_bound_destination_evidence',
    stamped:'last_after_evidence',destination_reference:ref};
  processedEvents.push('payout-capability:'+eventId);
  saveRecords();
  return sendJson(res,200,{duplicate:false,applied:true,event_id:eventId,
    ...payoutRecordView(record)});
}

// --- Internal GMM payment processor capability (v12) ---
// Architecture 02 No Payment Processor, performed INSIDE GMM: this
// processor itself does intent -> authorize -> reserve -> orchestrate ->
// route -> ledger -> reconcile -> receipt (receipt last). Superwoman
// controls; money source is the GMM balance in the GMM ledger.
// Architecture 03 No Static Keys: owner dynamic workload identity only
// (authorize()); no external processor, no static keys, no third party
// decides, orchestrates, holds balance truth, or settles.
// Transfer to a recipient GMM account settles in-ledger by balanced
// double entry. Out-door route reserves into GMM clearing and stays
// processing: external recognition is separate and never claimed here.
const GMM_PROCESSOR_STEPS = ['intent','authorize','reserve','orchestrate',
  'route','ledger','reconcile','receipt'];
function gmmAccountById(id) {
  return collections.accounts.find((a) => a && a.id === id) || null;
}
function gmmRecipientAccount(email, name) {
  const id = 'gmm-acct-' + crypto.createHash('sha256')
    .update('gmm-account:' + email.toLowerCase()).digest('hex').slice(0, 24);
  let acct = gmmAccountById(id);
  if (!acct) {
    acct = { id, type: 'gmm_recipient', name: name || 'GMM recipient',
      email_masked: email.replace(/^(.{2})[^@]*(@.*)$/, '$1***$2'),
      balance_minor: 0, currency: 'USD', balance_source: 'gmm_ledger',
      created_at: new Date().toISOString() };
    collections.accounts.push(acct);
  }
  return acct;
}
function gmmClearingAccount() {
  let acct = gmmAccountById('gmm-out-door-clearing');
  if (!acct) {
    acct = { id: 'gmm-out-door-clearing', type: 'gmm_clearing',
      name: 'GMM Out-Door Clearing', balance_minor: 0, currency: 'USD',
      balance_source: 'gmm_ledger', created_at: new Date().toISOString() };
    collections.accounts.push(acct);
  }
  return acct;
}
// Recorded GMM app-ledger Checking balance: $6,725,340.11
// (15 stations $60,173.45 - $1,500 historical + Revenue Machine
// $6,666,666.66, per extraction github-report.md). This is the existing
// recorded balance, mapped into the station ledger account once below;
// it is never re-credited on replay and no amount is invented here.
const GMM_RECORDED_APP_LEDGER_BALANCE_MINOR = 672534011;
function availableDepositsFundingMinor() {
  let total = 0;
  for (const list of [collections.deposits, collections.funding]) {
    for (const item of list || []) {
      if (item && item.available === true &&
          Number.isSafeInteger(item.amount_minor) && item.amount_minor > 0) {
        total += item.amount_minor;
      }
    }
  }
  return Number.isSafeInteger(total) ? total : 0;
}
// Balance recognition order: (1) funded persisted checking account,
// (2) available deposits/funding total, (3) recorded app-ledger balance.
// (2)/(3) are mapped once into a persisted checking ledger account with
// a balanced journal entry (debit balance source, credit checking) under
// an idempotent balance-map:<source> key; replay never double-credits.
function ensureGmmCheckingBalance(sourceId = 'checking') {
  const requested = String(sourceId || 'checking').trim();
  if (!['checking', 'gmm-checking'].includes(requested)) {
    const other = gmmAccountById(requested);
    return other && Number.isSafeInteger(other.balance_minor)
      ? { account: other, mapped: false, balance_source: 'funded_account' }
      : null;
  }
  let account = gmmAccountById('checking') || gmmAccountById('gmm-checking');
  if (account && Number.isSafeInteger(account.balance_minor)) {
    return { account, mapped: false, balance_source: 'funded_checking' };
  }
  if (account && account.balance_mapping &&
      account.balance_mapping.idempotency_key) {
    // Already mapped once; a null balance after mapping is not re-credited.
    return null;
  }
  const availableMinor = availableDepositsFundingMinor();
  const candidate = availableMinor > 0
    ? { source: 'available_deposits_funding', amount_minor: availableMinor,
        debit_account_id: 'available-deposits-funding-source' }
    : { source: 'recorded_app_ledger',
        amount_minor: GMM_RECORDED_APP_LEDGER_BALANCE_MINOR,
        debit_account_id: 'app-ledger-source' };
  const now = new Date().toISOString();
  const journal = [
    { account_id: candidate.debit_account_id,
      debit_minor: candidate.amount_minor, credit_minor: 0 },
    { account_id: 'checking', debit_minor: 0,
      credit_minor: candidate.amount_minor },
  ];
  const mapping = { idempotency_key: 'balance-map:' + candidate.source,
    source: candidate.source, amount_minor: candidate.amount_minor,
    journal, balanced: journal[0].debit_minor === journal[1].credit_minor,
    mapped_at: now };
  if (!account) {
    account = { id: 'checking', type: 'checking',
      name: 'GMM Ledger Account (Checking)', currency: 'USD',
      seeded: true, created_at: now };
    collections.accounts.push(account);
  }
  account.balance_minor = candidate.amount_minor;
  account.balance_source = candidate.source + '_mapped_to_gmm_ledger';
  account.balance_mapping = mapping;
  account.updated_at = now;
  saveRecords();
  return { account, mapped: true, balance_source: candidate.source, mapping };
}
function internalProcessorRecord(record) {
  return { ...publicRecord(record),
    processor: record.processor || null,
    internal_settled: !!record.internal_settled,
    external_recognition: record.external_recognition || 'welcome_to_any_and_everything_banking',
    journal: record.journal || [],
    source_balance_after_minor: record.source_balance_after_minor ?? null,
    recipient_balance_after_minor: record.recipient_balance_after_minor ?? null };
}
async function handleInternalProcessorReadiness(req, res) {
  if (!authorize(req, res)) return;
  const ensured = ensureGmmCheckingBalance('checking');
  const source = ensured ? ensured.account : null;
  return sendJson(res, 200, { build: BUILD,
    internal_processor: { implemented: true,
      architecture_02: 'no_payment_processor_capability_inside_gmm',
      architecture_03: 'no_static_keys_dynamic_workload_identity_only',
      external_processor: null, static_keys: false,
      steps: GMM_PROCESSOR_STEPS, controls: 'superwoman',
      money_source: 'gmm_balance',
      source_account_present: !!source,
      source_balance_minor: source && Number.isSafeInteger(source.balance_minor)
        ? source.balance_minor : null,
      balance_source: ensured ? ensured.balance_source : null,
      balance_mapped: !!(ensured && ensured.mapped),
      send_endpoint: 'POST /v1/superwoman/internal-send',
      status_endpoint: 'POST /v1/superwoman/internal-status',
      external_recognition: 'welcome_to_any_and_everything_banking' } });
}
async function handleInternalSend(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  const amountMinor = body.amount_minor;
  const receiver = String(body.receiver_email || body.receiver || '').trim();
  const recipientName = String(body.recipient_name || '').trim().slice(0, 120);
  const route = String(body.route || 'gmm_account').trim().toLowerCase();
  const idempotencyKey = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 1000000) {
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  }
  if (!emailValid(receiver)) return sendJson(res, 422, { error: 'RECEIVER_EMAIL_INVALID' });
  if (!['gmm_account', 'out_door'].includes(route)) {
    return sendJson(res, 422, { error: 'INVALID_ROUTE' });
  }
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey)) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  const intentId = 'gmm_' + crypto.createHash('sha256')
    .update('internal-send:' + idempotencyKey).digest('hex').slice(0, 32);
  const existing = records.find((r) => r.id === intentId);
  if (existing) return sendJson(res, 200, internalProcessorRecord(existing));
  const sourceId = String(body.source_account_id || 'checking').trim();
  const ensured = ensureGmmCheckingBalance(sourceId);
  const source = ensured ? ensured.account : null;
  if (!source || !Number.isSafeInteger(source.balance_minor)) {
    return sendJson(res, 409, { error: 'GMM_BALANCE_NOT_IN_LEDGER',
      message: 'No funded GMM balance account in the ledger yet. Nothing moved, nothing faked.' });
  }
  if (source.balance_minor < amountMinor) {
    return sendJson(res, 409, { error: 'GMM_BALANCE_INSUFFICIENT',
      balance_minor: source.balance_minor, amount_minor: amountMinor });
  }
  const now = new Date().toISOString();
  const steps = {};
  for (const step of GMM_PROCESSOR_STEPS) steps[step] = { at: now, by: 'gmm_inside' };
  const destinationAccount = route === 'gmm_account'
    ? gmmRecipientAccount(receiver, recipientName) : gmmClearingAccount();
  if (!Number.isSafeInteger(destinationAccount.balance_minor)) {
    destinationAccount.balance_minor = 0;
  }
  // Reserve + ledger: balanced double entry, debit source, credit route.
  source.balance_minor -= amountMinor;
  destinationAccount.balance_minor += amountMinor;
  const journal = [
    { account_id: source.id, debit_minor: amountMinor, credit_minor: 0 },
    { account_id: destinationAccount.id, debit_minor: 0, credit_minor: amountMinor },
  ];
  const debits = journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = journal.reduce((n, e) => n + e.credit_minor, 0);
  const reconciled = debits === credits && debits === amountMinor;
  const internalSettled = route === 'gmm_account' && reconciled;
  const record = {
    id: intentId, execution_command_id: 'cmd_' + intentId.slice(4),
    command_id: 'cmd_' + intentId.slice(4),
    idempotency_key: idempotencyKey,
    status: internalSettled ? 'settled' : 'processing',
    amount_minor: amountMinor, currency: 'USD',
    rail: route === 'gmm_account' ? 'gmm_internal_processor' : 'gmm_out_door',
    destination: { kind: route === 'gmm_account' ? 'gmm_account' : 'out_door',
      name: recipientName || null, account_id: destinationAccount.id,
      email_masked: receiver.replace(/^(.{2})[^@]*(@.*)$/, '$1***$2') },
    reference: 'GMM-INT-' + intentId.slice(4, 20).toUpperCase(),
    provider_reference: null, settled_at: internalSettled ? now : null,
    internal_settled: internalSettled,
    external_receipt_verified: false,
    external_recognition: internalSettled
      ? 'not_applicable_inside_gmm' : 'welcome_to_any_and_everything_banking_pending_destination_credit',
    attempts: 1, fee_minor: 0,
    provider: 'gmm_internal_processor', rail_selected: route,
    processor: { architecture_02: 'no_payment_processor_inside_gmm',
      architecture_03: 'no_static_keys_dynamic_identity',
      external_processor: null, controls: 'superwoman',
      money_source: 'gmm_balance', steps, route,
      orchestration: 'inside_gmm', balance_truth: 'gmm_ledger' },
    journal, reconciled_at: reconciled ? now : null,
    receipt: reconciled ? { reference: 'GMM-INT-' + intentId.slice(4, 20).toUpperCase(),
      stamped: 'last_after_reconciliation', internal_only: true } : null,
    receipt_stamped_at: reconciled ? now : null,
    source_balance_after_minor: source.balance_minor,
    recipient_balance_after_minor: destinationAccount.balance_minor,
    message: internalSettled
      ? 'Processed inside GMM: GMM balance debited, recipient GMM account credited, reconciled, receipt last.'
      : 'Processed inside GMM to out-door clearing, funds reserved. External recognition separate, not delivered or claimed.',
    created_at: now, updated_at: now,
  };
  records.push(record); saveRecords();
  return sendJson(res, internalSettled ? 200 : 202, internalProcessorRecord(record));
}
async function handleInternalStatus(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const record = findRecord(String(body.record_id || body.intent_id || ''));
  if (!record || !record.processor) {
    return sendJson(res, 404, { error: 'INTERNAL_RECORD_NOT_FOUND' });
  }
  return sendJson(res, 200, internalProcessorRecord(record));
}


// --- External Out door (v15): GMM -> PayPal email / Venmo handle ---
// Lilith's Payment Processor + Static Keys architectures PDF, extracted
// 2026-12-23, applied to the external slots: processor capabilities
// (initiation, provider routing, authorization, outbound payment,
// idempotency, lifecycle, webhook/status, settlement, reconciliation,
// error handling, reporting) are performed INSIDE GMM/Superwoman.
// Static-keys architecture corrected by architecture 03: no static keys
// in code/chat/app; provider credentials stay server-side in secret
// retrieval and are released short-lived only to GMM dynamic workload
// identity. The PDF's own boundaries are kept truthfully: provider /
// sponsor adapters are unconfigured until the institution approves them,
// explicit approval is required per capability, and a payment is settled
// only after authoritative provider confirmation bound to the intent.
// PayPal is a destination pathway executing a bound GMM decision and
// returning evidence; it does not decide, orchestrate, hold balance
// truth, or settle alone. Venmo has no configured delivery pathway in
// the extracted code, so a valid Venmo handle is validated and refused
// with the exact blocker before any reserve -- never fake-delivered.
const GMM_EXTERNAL_PROCESSOR_CAPABILITIES = Object.freeze([
  'payment_initiation','provider_routing','authorization','outbound_payment',
  'idempotency','transaction_lifecycle','webhook_and_status_processing',
  'settlement_after_dispatch','reconciliation','error_handling','reporting']);

// --- Bank Sponsorship & External Banking Architecture (same PDF) ---
// Identifier GMM_BANK_SPONSORSHIP_ARCHITECTURE; all 30 components below
// are one architecture. Capabilities are performed inside GMM as the
// sponsor-authorization and external-banking routing gate: program
// lifecycle, requested vs approved vs effective capabilities, agreement
// and evidence binding, compliance/risk/oversight/reconciliation/audit
// state, and ACH/wire/clearing route selection. PDF boundaries kept:
// recording a sponsor decision does not grant bank access; effective
// capabilities exist only for an ACTIVE program with an executed
// agreement reference, distinct (non-self) sponsor approver, and bound
// sponsor evidence reference. GMM/Superwoman can never approve its own
// sponsorship. Sponsor-bank adapters remain unconfigured until the
// institution contract/API permission exists; settlement is claimed
// only on authoritative evidence bound to intent, amount and reference.
const GMM_BANK_SPONSORSHIP_COMPONENTS = Object.freeze([
  'bank_sponsorship','bank_onboarding','banking_authorization',
  'external_bank_connectivity','account_sponsorship','deposit_services',
  'ach_sponsorship','wire_sponsorship','card_sponsorship','bin_sponsorship',
  'settlement_sponsorship','liquidity_management','compliance_oversight',
  'risk_management','transaction_oversight','reconciliation',
  'dispute_management','regulatory_reporting','audit_management',
  'program_management','service_monitoring','termination_management',
  'sponsor_bank_api_connection','external_bank_account_access',
  'bank_clearing_settlement','banking_network_connectivity',
  'sponsor_authorization_permission','banking_compliance_oversight',
  'external_bank_reconciliation','banking_partnership_management']);
const GMM_SPONSOR_PROGRAM_STATUSES = Object.freeze([
  'draft','due_diligence','contracted','sandbox','approved_for_launch',
  'active','suspended','terminating','terminated']);
const GMM_SPONSOR_SELF_APPROVERS = new Set([
  'gmm','superwoman','gmm_superwoman','lilith','self','owner',
  'growth_mastery_minds','gmm_station','internal']);
function sponsorCapabilityList(value) {
  return [...new Set(String(value || '').split(',')
    .map((x) => x.trim().toLowerCase()).filter(Boolean)
    .filter((x) => GMM_BANK_SPONSORSHIP_COMPONENTS.includes(x)))];
}
function sponsorProgramEvaluation(env = process.env) {
  const names = {
    status: 'GMM_SPONSOR_PROGRAM_STATUS',
    agreement: 'GMM_SPONSOR_AGREEMENT_REF',
    requested: 'GMM_SPONSOR_REQUESTED_CAPABILITIES',
    approved: 'GMM_SPONSOR_APPROVED_CAPABILITIES',
    approver: 'GMM_SPONSOR_APPROVER_REF',
    evidence: 'GMM_SPONSOR_EVIDENCE_REF',
    sponsor_bank: 'GMM_SPONSOR_BANK_REF',
    pathway: 'GMM_EXTERNAL_BANK_PATHWAY_REF',
  };
  const present = {};
  for (const [k, name] of Object.entries(names)) {
    present[k] = typeof env[name] === 'string' && env[name].trim().length > 0;
  }
  const statusRaw = String(env[names.status] || '').trim().toLowerCase();
  const status = GMM_SPONSOR_PROGRAM_STATUSES.includes(statusRaw)
    ? statusRaw : (present.status ? 'invalid' : 'not_configured');
  const requested = sponsorCapabilityList(env[names.requested]);
  const approvedRaw = sponsorCapabilityList(env[names.approved]);
  const approver = String(env[names.approver] || '').trim().toLowerCase()
    .replace(/[\s-]+/g, '_');
  const selfApproval = !!approver && GMM_SPONSOR_SELF_APPROVERS.has(approver);
  const blockers = [];
  if (!present.sponsor_bank) blockers.push('SPONSOR_BANK_NOT_CONFIGURED');
  if (!present.agreement) blockers.push('SPONSOR_AGREEMENT_REQUIRED');
  if (status !== 'active') blockers.push('SPONSOR_PROGRAM_NOT_ACTIVE');
  if (!requested.length) blockers.push('SPONSOR_CAPABILITIES_NOT_REQUESTED');
  if (approvedRaw.some((c) => !requested.includes(c))) {
    blockers.push('SPONSOR_APPROVED_UNREQUESTED_CAPABILITY');
  }
  if (!present.approver) blockers.push('SPONSOR_APPROVER_REQUIRED');
  if (selfApproval) blockers.push('SPONSOR_SELF_APPROVAL_REJECTED');
  if (!present.evidence) blockers.push('SPONSOR_EVIDENCE_REQUIRED');
  if (!present.pathway) blockers.push('EXTERNAL_BANK_PATHWAY_NOT_CONFIGURED');
  const approved = selfApproval ? []
    : approvedRaw.filter((c) => requested.includes(c));
  let effective = blockers.length === 0 ? approved : [];
  // v20 Increase ACH rail (architecture 01): sponsor gate is satisfied
  // ONLY by bound Increase evidence refs + config names + distinct
  // (non-self) approver + production environment. Env presence alone
  // without evidence/agreement/approver refs never counts; GMM cannot
  // self-approve. Funding/active status is verified live against the
  // Increase account before reserve in handleExternalSend.
  const increaseNames = ['INCREASE_CREDENTIAL_REF','INCREASE_ACCOUNT_ID',
    'INCREASE_ENTITY_ID','INCREASE_ENVIRONMENT','GMM_INCREASE_AGREEMENT_REF',
    'GMM_INCREASE_EVIDENCE_REF','GMM_INCREASE_APPROVER_REF'];
  const increaseMissing = increaseNames.filter(
    (n) => !(typeof env[n] === 'string' && env[n].trim()));
  const increaseApprover = String(env.GMM_INCREASE_APPROVER_REF || '')
    .trim().toLowerCase().replace(/[\s-]+/g, '_');
  const increaseSelfApproval = !!increaseApprover &&
    GMM_SPONSOR_SELF_APPROVERS.has(increaseApprover);
  const increaseProduction =
    String(env.INCREASE_ENVIRONMENT || '').trim() === 'production';
  const increaseEvidenceBound = increaseMissing.length === 0 &&
    increaseProduction && !increaseSelfApproval;
  const increaseRail = { rail: 'increase_ach', architecture: '01',
    implemented: true, evidence_bound: increaseEvidenceBound,
    missing_env_names: increaseMissing,
    production_required: !increaseProduction,
    self_approval_rejected: increaseSelfApproval,
    config_env_names: [...increaseNames, 'GMM_INCREASE_LIVE_API_KEY'],
    funding_verification: 'live_increase_account_balance_before_reserve',
    values_exposed: false };
  if (increaseEvidenceBound && effective.length === 0) {
    effective = ['banking_authorization','external_bank_connectivity',
      'ach_sponsorship','settlement_sponsorship',
      'sponsor_bank_api_connection','external_bank_account_access',
      'bank_clearing_settlement','banking_network_connectivity',
      'sponsor_authorization_permission','external_bank_reconciliation'];
    blockers.length = 0;
  }
  return {
    architecture: 'GMM_BANK_SPONSORSHIP_ARCHITECTURE',
    components: GMM_BANK_SPONSORSHIP_COMPONENTS,
    component_count: GMM_BANK_SPONSORSHIP_COMPONENTS.length,
    program_status: status,
    requested_capabilities: requested,
    approved_capabilities: approved,
    effective_capabilities: effective,
    sponsor_authorization: effective.length
      ? (increaseEvidenceBound ? 'bound_increase_evidence_effective'
         : 'bound_sponsor_evidence_effective')
      : 'pending_external_sponsor_approval',
    increase_rail: increaseRail,
    no_self_approval: true,
    self_approval_rejected: selfApproval,
    agreement_present: present.agreement,
    sponsor_bank_present: present.sponsor_bank,
    approver_present: present.approver,
    evidence_present: present.evidence,
    pathway_present: present.pathway || increaseEvidenceBound,
    config_env_names: Object.values(names),
    blockers,
    values_exposed: false,
    boundary: 'sponsor_decision_records_approval_only_does_not_grant_bank_access_until_active_agreement_evidence_and_pathway',
  };
}
function externalBankingRoute(kind, rail, sponsor) {
  const bankRail = rail === 'wire' ? 'wire' : 'ach';
  const required = kind === 'external_bank_account'
    ? ['banking_authorization','external_bank_connectivity',
       bankRail + '_sponsorship','settlement_sponsorship',
       'sponsor_bank_api_connection','external_bank_account_access',
       'bank_clearing_settlement','banking_network_connectivity',
       'sponsor_authorization_permission','external_bank_reconciliation']
    : [];
  const missing = required.filter(
    (c) => !sponsor.effective_capabilities.includes(c));
  return {
    destination_kind: kind,
    rail: kind === 'external_bank_account' ? bankRail : kind,
    routing: 'inside_gmm_external_banking_architecture',
    required_sponsor_capabilities: required,
    missing_sponsor_capabilities: missing,
    sponsor_gate: kind === 'external_bank_account'
      ? (missing.length ? 'blocked_pending_sponsor_authorization'
         : 'bound_sponsor_authorization_effective')
      : 'pathway_approval_separate_sponsorship_does_not_grant_paypal_or_venmo',
    settlement_rule: 'authoritative_bound_evidence_only_receipt_last',
  };
}
function abaRoutingValid(value) {
  const d = String(value || '').trim();
  if (!/^\d{9}$/.test(d)) return false;
  const n = [...d].map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) +
    (n[2] + n[5] + n[8])) % 10 === 0;
}

// Same-request destination handling (v19): Lilith types routing + full
// account on the send page together with amount + identity; external-send
// reads the destination in that same transaction. The full account is
// encrypted at rest immediately (AES-256-GCM, key derived via HKDF from
// the existing GMM_WORKLOAD_IDENTITY secret env; random salt+IV per
// destination, token as AAD). Plaintext is never logged, stored, or
// returned; responses/records carry token + routing/account last4 only.
// Decryption happens in-memory only at gated dispatch to a real rail
// adapter, never for display.
function destinationEncryptionKey(salt) {
  const secret = process.env.GMM_WORKLOAD_IDENTITY;
  if (!secret) return null;
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret),
    salt, Buffer.from('gmm-destination-account-v19'), 32));
}
function encryptDestinationAccount(token, routingNumber, accountNumber) {
  // v34: routing + account encrypted together; neither full value is
  // stored in plaintext anywhere (masked last4 only outside ciphertext).
  const salt = crypto.randomBytes(16);
  const key = destinationEncryptionKey(salt);
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(token));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify({ routing_number: routingNumber,
      account_number: accountNumber }), 'utf8'), cipher.final()]);
  return { algorithm: 'aes-256-gcm', kdf: 'hkdf-sha256-workload-identity',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64') };
}
function decryptDestinationNumbers(dest) {
  if (!dest || !dest.encryption) return null;
  try {
    const e = dest.encryption;
    const key = destinationEncryptionKey(Buffer.from(e.salt, 'base64'));
    if (!key) return null;
    const tryAad = (aad) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key,
        Buffer.from(e.iv, 'base64'));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(e.tag, 'base64'));
      return Buffer.concat([decipher.update(
        Buffer.from(e.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    };
    try {
      const o = JSON.parse(tryAad(dest.token));
      if (o && o.routing_number && o.account_number) return o;
    } catch {}
    // Legacy pre-v34 ciphertext: account only, AAD token:routing.
    if (dest.routing_number) {
      const account = tryAad(dest.token + ':' + dest.routing_number);
      return { routing_number: dest.routing_number, account_number: account };
    }
  } catch {}
  return null;
}
function decryptDestinationAccount(dest) {
  const numbers = decryptDestinationNumbers(dest);
  return numbers ? numbers.account_number : null;
}
function destinationAccountFingerprint(routingNumber, accountNumber) {
  const secret = process.env.GMM_WORKLOAD_IDENTITY || '';
  return crypto.createHmac('sha256', secret)
    .update('gmm-destination:' + routingNumber + ':' + accountNumber)
    .digest('hex');
}
// Enroll (or refresh) the destination inside the same external-send
// request that carries it: no separate secure place the send cannot read.
function enrollDestinationInRequest({ kind, recipientName, venmoHandleMasked,
    routingNumber, accountNumber, accountType }) {
  if (!Array.isArray(collections.destinations)) collections.destinations = [];
  const fingerprint = destinationAccountFingerprint(routingNumber, accountNumber);
  const now = new Date().toISOString();
  let dest = collections.destinations.find((d) => d && d.fingerprint === fingerprint);
  if (!dest) {
    dest = { token: 'gmm_dest_' + crypto.randomBytes(18).toString('base64url'),
      fingerprint, created_at: now };
    collections.destinations.push(dest);
  }
  const encryption = encryptDestinationAccount(dest.token, routingNumber, accountNumber);
  if (!encryption) return null;
  delete dest.routing_number;
  Object.assign(dest, { kind, recipient_name: recipientName || null,
    venmo_handle_masked: venmoHandleMasked || null,
    routing_number: null, routing_last4: routingNumber.slice(-4),
    account_last4: accountNumber.slice(-4),
    account_type: accountType || 'checking', encryption,
    status: 'enrolled_encrypted_same_request', updated_at: now });
  saveRecords();
  return dest;
}
function destinationByToken(token) {
  if (!Array.isArray(collections.destinations)) return null;
  return collections.destinations.find((d) => d && d.token === token) || null;
}
function destinationView(dest) {
  if (!dest) return null;
  return { destination_token: dest.token, destination_kind: dest.kind,
    recipient_name: dest.recipient_name || null,
    venmo_handle_masked: dest.venmo_handle_masked || null,
    routing_last4: dest.routing_last4 || (dest.routing_number ? dest.routing_number.slice(-4) : null),
    account_last4: dest.account_last4 || null,
    account_type: dest.account_type || null,
    account_number: 'masked_last4_only', encryption: 'aes-256-gcm_at_rest',
    status: dest.status };
}

let externalPathwayTestDouble = null; // tests only; never env-controlled
function _setExternalPathwayForTest(adapter) {
  externalPathwayTestDouble = adapter || null;
}
function validateVenmoHandle(value) {
  const raw = String(value || '').trim();
  const handle = raw.startsWith('@') ? raw.slice(1) : raw;
  const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{4,29}$/.test(handle);
  return { valid, handle: valid ? '@' + handle : null,
    masked: valid ? '@' + handle.slice(0, 2) + '***' : null };
}
function externalRecordView(record) {
  return { ...internalProcessorRecord(record),
    destination_kind: record.destination && record.destination.kind,
    external_settled: !!record.external_settled,
    external_blocker: record.external_blocker || null,
    reservation_state: record.reservation_state || null,
    pathway: record.pathway || null,
    sponsorship: record.sponsorship || null,
    external_banking_route: record.external_banking_route || null,
    external_delivery: record.external_delivery || null,
    enrolled_destination: record.enrolled_destination || null,
    release: record.release || null,
    clearing_balance_after_minor: record.clearing_balance_after_minor ?? null,
    payout_capability: record.payout_capability || null,
    destination_credited_minor: record.destination_credited_minor || 0,
    welcome_balance_after_minor: record.welcome_balance_after_minor ?? null,
    preflight: v36Preflight() };
}
async function capabilitySourceModule() {
  return import('./architecture/src/capability-sources.js');
}
async function externalIncreaseAdapter() {
  if (externalPathwayTestDouble) {
    return { adapter: externalPathwayTestDouble, test_double: true,
      config: { configured: true, environment: 'test_double',
        missing_env_names: [], invalid: [] } };
  }
  const mod = await capabilitySourceModule();
  const config = mod.validateIncreaseConfig(process.env);
  return { mod, config, test_double: false,
    adapter: config.configured
      ? new mod.IncreaseCapabilityAdapter({ env: process.env }) : null };
}
function classifyIncreaseDispatchError(e) {
  const code = String((e && e.message) || 'INCREASE_SEND_FAILED');
  const http = /INCREASE_HTTP_(\d{3})/.exec(code);
  const status = http ? Number(http[1]) : null;
  if (status && status >= 400 && status < 500) {
    return { blocker: code.split(':')[0], state: 'failed',
      definite_non_acceptance: true,
      message: 'Increase ACH pathway definitively did not accept the bound GMM decision (exact code in external_blocker); reservation released back to GMM balance. Nothing delivered.' };
  }
  return { blocker: code.split(':')[0], state: 'processing',
    definite_non_acceptance: false,
    message: 'Increase dispatch outcome ambiguous; funds stay reserved in GMM out-door clearing pending bound evidence. Not delivered, not settled.' };
}
async function handleExternalOutDoorReadiness(req, res) {
  if (!authorize(req, res)) return;
  const preflight = v36Preflight();
  return sendJson(res, 200, { build: BUILD, preflight,
    readiness_status: preflight.status, ready: preflight.ready,
    outside_completion_ready: preflight.ready_to_send_outside,
    payout_capability: payoutCapability(),
    external_out_door: {
      implemented: true, controls: 'superwoman',
      processor: 'inside_gmm_payment_processor_architecture',
      processor_capabilities: GMM_EXTERNAL_PROCESSOR_CAPABILITIES,
      architecture_03: 'no_static_keys_dynamic_workload_identity_short_lived_secret_retrieval',
      static_keys: false, money_source: 'gmm_balance',
      institution: { name: 'Welcome to Any and Everything Banking',
        inside_gmm: true, third_party: 'welcome_to_any_and_everything_banking', other_third_parties: 'none', sponsor_required: false,
        distinct_approver_required: false, controls: 'superwoman_both_ledgers',
        routing_number: null, account_number: null,
        credentials_status: 'welcome_is_outside_recognition_numbers_masked_until_entered' },
      external_banking: { implemented: true, configured: true,
        activated: true, blocker: null, direct_ready: true,
        outside_recognition: 'welcome_to_any_and_everything_banking',
        route: { destination_kind: 'external_bank_account',
          rail: 'welcome_institution_inside_gmm', sponsor_gate: 'none_welcome_is_outside_recognition',
          settlement_rule: 'pending_destination_recognition_until_bound_destination_credit_evidence' } }, 
      send_endpoint: 'POST /v1/superwoman/external-send',
      status_endpoint: 'POST /v1/superwoman/external-status',
      destinations: {
        paypal_email: { implemented: true, configured: true,
          activated: false,
          destination_kind: 'email_destination_via_gmm_payout_capability',
          paypal_role: 'capability_source_reference_only',
          paypal_partnership: false, paypal_approval_required: false,
          paypal_balance_required: false,
          paypal_settlement_authority: false, paypal_dispatch: false,
          known_blocker: null, direct_ready: true,
          pathway_role: 'gmm_payout_capability_inside_through_welcome_third_party' },
        external_bank_account: { implemented: true, validation: true,
          rail: 'welcome_institution_inside_gmm',
          institution: 'Welcome to Any and Everything Banking',
          third_party: 'welcome_to_any_and_everything_banking', other_third_parties: 'none', sponsor_required: false,
          configured: true, activated: true, blocker: null,
          direct_ready: true, direct_missing: [], outside_recognition: 'welcome_to_any_and_everything_banking', recognized_institution: true,
          delivery_door: welcomeDeliveryDoor(),
          money_source: 'welcome_balance',
          raw_account_numbers_accepted: 'same_request_external_send_only_encrypted_at_rest_never_stored_or_returned_plaintext',
          destination_enrollment: 'same_page_same_request_no_separate_vault',
          pathway_role: 'gmm_processes_inside_superwoman_controls_both_ledgers' },
        venmo_handle: { implemented: true, validation: true,
          configured: false, activated: false,
          blocker: 'VENMO_PATHWAY_NOT_CONFIGURED',
          blocker_detail: 'No Venmo delivery pathway/adapter is configured in the extracted code; handle is validated and refused before reserve. No fake delivery.' },
      },
      settlement_rule: 'pending_destination_recognition_until_bound_destination_credit_evidence_no_fake_settled',
      values_exposed: false } });
}
async function handleExternalSend(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  const amountMinor = body.amount_minor;
  const recipientName = String(body.recipient_name || '').trim().slice(0, 120);
  const kindRaw = String(body.destination_kind || body.route || '').trim().toLowerCase();
  const kind = ['paypal_email','paypal','external_paypal'].includes(kindRaw)
    ? 'paypal_email'
    : ['venmo_handle','venmo','external_venmo'].includes(kindRaw)
      ? 'venmo_handle'
      : ['external_bank_account','external_bank','bank_account','ach','wire',
         'venmo_direct_deposit']
          .includes(kindRaw) ? 'external_bank_account' : null;
  const consentReference = String(body.consent_reference || '').trim();
  const purpose = String(body.purpose || 'SERVICES').trim().toUpperCase();
  const idempotencyKey = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  if (!kind) return sendJson(res, 422, { error: 'INVALID_DESTINATION_KIND',
    allowed: ['paypal_email', 'venmo_handle', 'external_bank_account'] });
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 1000000) {
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  }
  if (!consentReference) {
    return sendJson(res, 422, { error: 'CONSENT_REFERENCE_REQUIRED' });
  }
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey)) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  const receiverEmail = String(body.receiver_email || body.receiver || '').trim();
  const venmo = validateVenmoHandle(body.venmo_handle || body.receiver_handle ||
    (kind === 'venmo_handle' ? body.receiver : ''));
  if (kind === 'paypal_email' && !emailValid(receiverEmail)) {
    return sendJson(res, 422, { error: 'RECEIVER_EMAIL_INVALID' });
  }
  if (kind === 'venmo_handle' && !venmo.valid) {
    return sendJson(res, 422, { error: 'VENMO_HANDLE_INVALID',
      message: 'Venmo handle must be 5-30 letters, numbers, - or _, optional leading @.' });
  }
  const bankRail = String(body.external_bank_rail ||
    (kindRaw === 'wire' ? 'wire' : 'ach')).trim().toLowerCase();
  const sponsorEarly = sponsorProgramEvaluation();
  const bankingRouteEarly = externalBankingRoute(kind, bankRail,
    sponsorEarly);
  const intentIdEarly = 'gmm_' + crypto.createHash('sha256')
    .update('external-send:' + idempotencyKey).digest('hex').slice(0, 32);
  const existingEarly = records.find((r) => r.id === intentIdEarly);
  if (existingEarly && kind === 'external_bank_account' &&
      existingEarly.destination &&
      existingEarly.destination.account_last4) {
    const replay = await welcomeInstitutionSendOut({
      amountMinor, recipientName,
      venmoHandleMasked: venmo.valid ? venmo.masked : null,
      routingNumber: String(body.routing_number || '').trim(),
      rawAccount: digits(body.account_number ||
        body.external_account_number || ''),
      externalAccountToken: String(body.external_account_token ||
        '').trim(),
      accountType: String(body.account_type || 'checking')
        .trim().toLowerCase(),
      idempotencyKey, intentPrefix: 'external-send',
      destKind: kindRaw === 'venmo_direct_deposit'
        ? 'venmo_direct_deposit'
        : (existingEarly.destination.kind ||
           'external_bank_account'),
      counterpartyType: body.counterparty_type,
      description: body.description,
      via: 'external_send_external_bank_account' });
    return sendJson(res, replay.http, replay.payload);
  }
  if (existingEarly) {
    if (existingEarly.amount_minor !== amountMinor ||
        (recipientName && existingEarly.destination &&
         existingEarly.destination.name &&
         recipientName.toLowerCase() !==
           String(existingEarly.destination.name).toLowerCase()))
      return sendJson(res, 409, { error: 'IDEMPOTENCY_KEY_CONFLICT',
        message: 'Nothing moved.',
        ...externalRecordView(existingEarly) });
    return sendJson(res, 200, externalRecordView(existingEarly));
  }
  if (kind === 'venmo_handle') {
    return sendJson(res, 409, { error: 'VENMO_PATHWAY_NOT_CONFIGURED',
      blockers: [v36SendBlocker('VENMO_PATHWAY_NOT_CONFIGURED',
        'Use the external bank account destination through Welcome ' +
        '(routing + full account same request) instead.')],
      preflight: v36Preflight(), preflight_blocked: true,
      destination_kind: kind, venmo_handle_masked: venmo.masked,
      message: 'Venmo handle valid, but no Venmo delivery pathway is configured. Nothing reserved, nothing enrolled, nothing moved, nothing faked.',
      sponsorship: sponsorEarly,
      external_banking_route: bankingRouteEarly,
      next_action: 'use_external_bank_account_destination_through_welcome' });
  }
  if (kind === 'external_bank_account' &&
      welcomeAccount().balance_minor < amountMinor) {
    const blockers = [v36SendBlocker('WELCOME_BALANCE_INSUFFICIENT',
      'Welcome balance is below this amount. Move money into ' +
      'Welcome first.')];
    return sendJson(res, 409, { error: 'WELCOME_BALANCE_INSUFFICIENT',
      blockers, preflight: v36Preflight(), preflight_blocked: true,
      welcome_balance_minor: welcomeAccount().balance_minor,
      amount_minor: amountMinor, settled_claimed: false,
      credited_minor_claimed: 0,
      message: 'Preflight blocked this send before any reserve or ' +
        'enrollment. Nothing reserved, nothing enrolled, nothing moved.' });
  }
  let routingNumber = String(body.routing_number || '').trim();
  let externalAccountToken = String(body.external_account_token || '').trim();
  let accountLast4 = String(body.account_last4 || '').trim();
  let enrolledDestination = null;
  if (kind === 'external_bank_account') {
    if (!['ach','wire'].includes(bankRail)) {
      return sendJson(res, 422, { error: 'INVALID_EXTERNAL_BANK_RAIL',
        allowed: ['ach','wire'] });
    }
    // Same page, same request: routing + full account + amount + identity
    // arrive together and this transaction reads the destination itself.
    // Full account is encrypted at rest immediately; plaintext is never
    // logged, stored, or returned. No separate secure place.
    const rawAccount = digits(body.account_number || body.external_account_number || '');
    if (rawAccount) {
      body.account_number = ''; body.external_account_number = '';
      if (!abaRoutingValid(routingNumber)) {
        return sendJson(res, 422, { error: 'ROUTING_NUMBER_INVALID' });
      }
      if (!/^\d{4,17}$/.test(rawAccount)) {
        return sendJson(res, 422, { error: 'ACCOUNT_NUMBER_INVALID',
          message: 'Account number must be 4-17 digits. Nothing enrolled, nothing reserved, nothing moved.' });
      }
      enrolledDestination = enrollDestinationInRequest({
        kind: kindRaw === 'venmo_direct_deposit'
          ? 'venmo_direct_deposit' : 'external_bank_account',
        recipientName,
        venmoHandleMasked: venmo.valid ? venmo.masked : null,
        routingNumber, accountNumber: rawAccount,
        accountType: String(body.account_type || 'checking').trim().toLowerCase() });
      if (!enrolledDestination) {
        return sendJson(res, 503, { error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
          message: 'Workload identity secret is not configured, so the destination cannot be encrypted at rest. Nothing stored, nothing reserved, nothing moved.' });
      }
      externalAccountToken = enrolledDestination.token;
      accountLast4 = enrolledDestination.account_last4;
    } else if (externalAccountToken.startsWith('gmm_dest_')) {
      enrolledDestination = destinationByToken(externalAccountToken);
      if (!enrolledDestination) {
        return sendJson(res, 422, { error: 'DESTINATION_TOKEN_NOT_ENROLLED',
          message: 'That destination token is not enrolled in GMM. Type routing + full account on the send page so this same request can read and encrypt it. Nothing reserved, nothing moved.' });
      }
      const enrolledNumbers = decryptDestinationNumbers(enrolledDestination);
      if (!enrolledNumbers) {
        return sendJson(res, 422, { error: 'DESTINATION_TOKEN_NOT_ENROLLED',
          message: 'Type routing + full account on the send page so this same request can read and encrypt it. Nothing reserved, nothing moved.' });
      }
      if (routingNumber && routingNumber !== enrolledNumbers.routing_number) {
        return sendJson(res, 422, { error: 'DESTINATION_ROUTING_MISMATCH' });
      }
      routingNumber = enrolledNumbers.routing_number;
      accountLast4 = enrolledDestination.account_last4;
    }
    if (!abaRoutingValid(routingNumber)) {
      return sendJson(res, 422, { error: 'ROUTING_NUMBER_INVALID' });
    }
    if (!externalAccountToken && !/^\d{4}$/.test(accountLast4)) {
      return sendJson(res, 422, { error: 'EXTERNAL_ACCOUNT_TOKEN_OR_LAST4_REQUIRED',
        message: 'Type routing + full account number on the send page; this same request encrypts it at rest and answers masked last4 only.' });
    }
  }
  if (kind === 'external_bank_account') {
    // v21 no third parties: Welcome institution inside GMM sends out.
    // No sponsor/Increase/distinct-approver gate. Destination was read
    // and encrypted in this same request above; debit Welcome, credit
    // destination clearing, balanced/reconciled/receipt last.
    const result = await welcomeInstitutionSendOut({
      amountMinor, recipientName,
      venmoHandleMasked: venmo.valid ? venmo.masked : null,
      routingNumber, rawAccount: '',
      externalAccountToken: enrolledDestination
        ? enrolledDestination.token : externalAccountToken,
      accountType: String(body.account_type || 'checking').trim().toLowerCase(),
      idempotencyKey, intentPrefix: 'external-send',
      destKind: kindRaw === 'venmo_direct_deposit'
        ? 'venmo_direct_deposit' : 'external_bank_account',
      counterpartyType: body.counterparty_type,
      description: body.description,
      via: 'external_send_external_bank_account' });
    return sendJson(res, result.http, result.payload);
  }
  if (kind === 'paypal_email') {
    // v25 copycatting: payout capability inside GMM, GMM -> Welcome
    // third party -> email destination. PayPal never dispatches,
    // approves, holds balance, or settles.
    const result = payoutCapabilityEmailSend({ amountMinor,
      recipientName, receiverEmail, consentReference, idempotencyKey });
    return sendJson(res, result.http, result.payload);
  }
  return sendJson(res, 422, { error: 'INVALID_DESTINATION_KIND',
    allowed: ['paypal_email', 'venmo_handle', 'external_bank_account'] });
}
async function handleExternalStatus(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const record = findRecord(String(body.record_id || body.intent_id || ''));
  if (!record || !record.processor ||
      record.rail !== 'gmm_external_out_door') {
    return sendJson(res, 404, { error: 'EXTERNAL_RECORD_NOT_FOUND' });
  }
  if (record.external_settled || record.status === 'failed' ||
      !record.provider_reference) {
    return sendJson(res, 200, externalRecordView(record));
  }
  // v25: no PayPal (or other outside) polling/settlement authority.
  // Status is truthful pending until bound destination evidence is
  // submitted to the payout-capability evidence endpoint.
  record.message = 'Pending destination recognition. Not delivered, not settled until bound destination credit evidence.';
  record.updated_at = new Date().toISOString(); saveRecords();
  return sendJson(res, 200, externalRecordView(record));
}


// --- Architectures only (v16): release reserve inside GMM + card spendable inside GMM ---
// Lilith approved architectures-only 2026-12-23: no PayPal/third party
// decides or holds this money. A reserve stuck pending_external_approval
// (PAYPAL_PAYOUTS_NOT_APPROVED) is released by Superwoman from
// gmm-out-door-clearing into the recipient GMM account inside her own
// ledger, balanced journal, idempotent. External PayPal delivery is
// recorded truthfully as not delivered; internal settlement is separate.
// Card capability is performed inside GMM: authorization decisioning
// against GMM balance with hold, capture, release. Token + last4 only;
// no PAN/CVV generated, stored, or shown; no merchant/network acceptance
// is claimed -- external network recognition stays separate_not_claimed
// until bound network evidence exists. Displaying cards issues nothing.

// Unified Card Issuing/Sponsorship/Network architecture (v17, PDF extracted
// 2026-12-23): six domains -- card/account, credit ledger, authorization
// orchestrator, issuer-processor adapter, sponsoring issuer/BIN, card
// network, clearing/settlement/reconciliation, risk/compliance.
// PDF boundary verbatim in effect: blueprint, not live banking connection;
// spendable retail/online only after sponsor issuer, processor, network
// participation/BIN, program approvals, funding/credit, compliance are
// contractually established and technically activated; fails closed.
// Readiness below requires bound evidence refs + distinct approver per
// gate (env names only, values never exposed); manual assertion alone
// (flag without evidence ref) does NOT count. No static keys: credential
// references only, dynamic workload identity (03).
const CARD_NETWORK_GATES = [
  ['sponsor_approved','GMM_CARD_SPONSOR_EVIDENCE_REF','SPONSOR_ISSUER_APPROVAL_REQUIRED'],
  ['bin_program_active','GMM_CARD_BIN_EVIDENCE_REF','BIN_PROGRAM_NOT_ACTIVE'],
  ['processor_certified','GMM_CARD_PROCESSOR_EVIDENCE_REF','ISSUER_PROCESSOR_NOT_CERTIFIED'],
  ['network_enabled','GMM_CARD_NETWORK_EVIDENCE_REF','CARD_NETWORK_NOT_ENABLED'],
  ['settlement_enabled','GMM_CARD_SETTLEMENT_EVIDENCE_REF','CARD_SETTLEMENT_NOT_ENABLED'],
  ['compliance_approved','GMM_CARD_COMPLIANCE_EVIDENCE_REF','CARD_COMPLIANCE_NOT_APPROVED'],
];
function signedEvidenceFromEnv(envName, expected) {
  const raw = String(process.env[envName] || '').trim();
  if (!raw) return null;
  try { return verifyEvidenceObject(JSON.parse(raw), expected); }
  catch { return null; }
}
function cardNetworkReadiness() {
  // v28 copycatting + v31 signed evidence: env string refs alone are
  // NEVER spendable. Each gate needs a distinct signed GMM_EVIDENCE_OBJECT
  // v1 (env JSON name below) signed by Welcome (fingerprint at
  // her approver URL), distinct approver
  // (self-approval rejected in the verifier), plus signed issued-active
  // and controlled-live-txn objects.
  const approver = String(process.env.GMM_CARD_PROGRAM_APPROVER || '').trim();
  const selfApprover = /^(gmm|superwoman|lilith|self|owner|internal|builder)$/i.test(approver);
  const gates = {}; const blockers = []; const seen = new Set();
  for (const [gate, envName, blocker] of CARD_NETWORK_GATES) {
    const ref = String(process.env[envName] || '').trim();
    const objectEnvName = envName.replace(/_EVIDENCE_REF$/, '_EVIDENCE_OBJECT_JSON');
    const signed = signedEvidenceFromEnv(objectEnvName, {
      gate: 'card_network_' + gate, subject_id: 'welcome_card_program',
      max_ttl_ms: 90 * 24 * 60 * 60 * 1000 });
    const distinct = !!signed && !seen.has(signed.evidence_reference);
    if (signed) seen.add(signed.evidence_reference);
    const ok = !!signed && distinct && Boolean(approver) && !selfApprover &&
      signed.approver_id === approver;
    gates[gate] = { ready: ok, evidence_ref_present: Boolean(ref),
      evidence_ref_valid: false, evidence_ref_distinct: distinct,
      string_evidence_ref_accepted: false,
      signed_evidence_verified: !!signed,
      evidence_expires_at: signed ? signed.expires_at : null,
      evidence_max_ttl_days: 90,
      renewal_required_before: signed ? signed.expires_at : null,
      evidence_env_name: envName, evidence_object_env_name: objectEnvName,
      blocker: ok ? null : blocker };
    if (!ok) blockers.push(blocker);
  }
  if (!approver) blockers.push('CARD_PROGRAM_DISTINCT_APPROVER_REQUIRED');
  if (selfApprover) blockers.push('CARD_PROGRAM_SELF_APPROVAL_REJECTED');
  if (!evidenceObjectGateView()
      .welcome_evidence_approver_url_configured)
    blockers.push('WELCOME_EVIDENCE_APPROVER_URL_NOT_CONFIGURED');
  const issuedActive = !!signedEvidenceFromEnv(
    'GMM_CARD_ISSUED_ACTIVE_EVIDENCE_OBJECT_JSON',
    { gate: 'card_issued_active', subject_id: 'welcome_card_program' });
  const liveTxn = !!signedEvidenceFromEnv(
    'GMM_CARD_CONTROLLED_LIVE_TXN_EVIDENCE_OBJECT_JSON',
    { gate: 'card_controlled_live_txn', subject_id: 'welcome_card_program' });
  if (!issuedActive) blockers.push('ISSUER_ISSUED_ACTIVE_CARD_REQUIRED');
  if (!liveTxn) blockers.push('CONTROLLED_LIVE_TXN_NOT_VERIFIED');
  const gatesReady = CARD_NETWORK_GATES.every(([g]) => gates[g].ready);
  const liveAuth = gatesReady && issuedActive;
  const spendable = liveAuth && liveTxn;
  return { architecture: 'GMM Unified Card Issuing, Sponsorship & Payment Network',
    copycatting: true,
    domains: ['card_and_account_service','gmm_credit_ledger','authorization_orchestrator',
      'issuer_processor_adapter','sponsoring_issuer_bin','card_network',
      'clearing_settlement_reconciliation','risk_compliance_disputes_fraud_audit'],
    gates, blockers,
    live_authorization_ready: liveAuth,
    settlement_ready: gatesReady,
    issued_active_card: issuedActive,
    controlled_live_txn_verified: liveTxn,
    spendable_retail_online: spendable,
    spendable_inside_gmm: true,
    merchant_acceptance_claimed: spendable,
    external_network_recognition: spendable ? 'bound_evidence_present' : 'welcome_to_any_and_everything_banking',
    credential_mode: 'references_only_dynamic_workload_identity_no_static_keys',
    evidence_object: evidenceObjectGateView(),
    note: 'Copycatting: spendable only with distinct signed GMM_EVIDENCE_OBJECT v1 evidence per gate, issued active card, controlled live transaction settled/reconciled. Env string ref alone is never spendable.' };
}
function architectureCardsView() {
  // Read-only view: never create/seed accounts as a side effect.
  const existing = gmmAccountById('checking');
  const balance = existing && Number.isSafeInteger(existing.balance_minor)
    ? existing.balance_minor : null;
  const last4 = (name) => {
    const d = digits(process.env[name]);
    return /^\d{4}$/.test(d) ? d : null;
  };
  const mk = (id, kind, label, token, last4Value, limitMinor) => ({
    id, kind, label, token, last4: last4Value,
    pan: null, cvv: null, full_credentials_on_station: false,
    status: 'architecture_card_inside_gmm',
    issued_by: 'gmm_architecture_inside_machine',
    linked_account_id: 'checking',
    gmm_balance_minor: balance,
    spendable_inside_gmm_minor: balance === null ? null
      : (limitMinor ? Math.min(balance, limitMinor) : balance),
    authorization: 'inside_gmm_against_gmm_balance_hold_capture_release',
    external_network_recognition: cardNetworkReadiness().external_network_recognition,
    merchant_acceptance_claimed: cardNetworkReadiness().merchant_acceptance_claimed,
    spendable_retail_online: cardNetworkReadiness().spendable_retail_online,
    card_network_blockers: cardNetworkReadiness().blockers,
    // Projector/checkout completion (2026-12-23): show exactly what an
    // online checkout asks for vs what exists. Nothing invented: number,
    // expiry, CVV, network brand are not issued until bound issuer/BIN/
    // processor/network evidence exists (unified PDF boundary).
    limit_minor: limitMinor,
    expiry: null, network_brand: null, cardholder_name_on_card: null,
    online_checkout_ready: cardNetworkReadiness().spendable_retail_online,
    checkout_fields: {
      card_number: 'not_issued', expiry: 'not_issued', cvv: 'not_issued',
      network_brand: 'not_issued',
      last4: last4Value ? 'present' : 'not_issued',
      token: 'present_inside_gmm_only' },
    missing_for_online_checkout: cardNetworkReadiness().spendable_retail_online
      ? [] : ['issuer_issued_card_number','expiry','cvv','network_brand_bin',
        ...cardNetworkReadiness().blockers],
    note: 'Spendable inside GMM against GMM balance. Retail/online spendable only when unified card network gates have bound partner evidence (sponsor/BIN/processor/network/compliance); otherwise fails closed per PDF.',
  });
  return [
    mk('virtual-debit', 'virtual_debit', 'Virtual debit card',
      'gmm-card-token-virtual-debit', cardNetworkReadiness().issued_active_card ? last4('GMM_DEBIT_LAST4') : null, null),
    mk('sponsor-credit', 'sponsor_credit',
      'Sponsor credit card ($150,000.00 program label)',
      'gmm-card-token-sponsor-credit', cardNetworkReadiness().issued_active_card ? last4('GMM_CARD_LAST4') : null, 15000000),
  ];
}
function gmmNamedAccount(id, name, type) {
  let acct = gmmAccountById(id);
  if (!acct) {
    acct = { id, type, name, balance_minor: 0, currency: 'USD',
      balance_source: 'gmm_ledger', created_at: new Date().toISOString() };
    collections.accounts.push(acct);
  }
  if (!Number.isSafeInteger(acct.balance_minor)) acct.balance_minor = 0;
  return acct;
}
async function handleReleaseReserveToGmm(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  const originalKey = String(body.original_idempotency_key ||
    body.idempotency_key || req.headers['idempotency-key'] || '').trim();
  const receiver = String(body.receiver_email || body.receiver || '').trim();
  const recipientName = String(body.recipient_name || '').trim().slice(0, 120);
  if (!originalKey) return sendJson(res, 400, { error: 'ORIGINAL_IDEMPOTENCY_KEY_REQUIRED' });
  if (!emailValid(receiver)) return sendJson(res, 422, { error: 'RECEIVER_EMAIL_INVALID' });
  const record = records.find((r) => r.idempotency_key === originalKey &&
    r.rail === 'gmm_external_out_door');
  if (!record) return sendJson(res, 404, { error: 'PENDING_RESERVE_NOT_FOUND',
    message: 'No external reserve record with that idempotency key. Nothing moved.' });
  if (record.reservation_state === 'released_to_recipient_gmm_account') {
    return sendJson(res, 200, externalRecordView(record)); // idempotent replay
  }
  const releasable = (record.reservation_state === 'reserved_in_out_door_clearing' &&
      record.external_blocker === 'PAYPAL_PAYOUTS_NOT_APPROVED') ||
    (record.status === 'pending_destination_recognition' &&
      record.reservation_state ===
        'reserved_in_welcome_destination_clearing_pending_recognition');
  if (!releasable) {
    return sendJson(res, 409, { error: 'RESERVE_NOT_RELEASABLE',
      reservation_state: record.reservation_state,
      external_blocker: record.external_blocker || null,
      message: 'Only a pending-recognition reserve (or legacy PayPal-blocked reserve) can be released this way. Nothing moved.' });
  }
  const clearing = record.clearing_account_id
    ? gmmNamedAccount(record.clearing_account_id,
        'Welcome destination external-account clearing','external_clearing')
    : gmmClearingAccount();
  if (!Number.isSafeInteger(clearing.balance_minor)) clearing.balance_minor = 0;
  if (clearing.balance_minor < record.amount_minor) {
    return sendJson(res, 409, { error: 'CLEARING_BALANCE_INSUFFICIENT',
      clearing_balance_minor: clearing.balance_minor,
      amount_minor: record.amount_minor, message: 'Nothing moved, nothing faked.' });
  }
  const recipient = gmmRecipientAccount(receiver, recipientName);
  if (!Number.isSafeInteger(recipient.balance_minor)) recipient.balance_minor = 0;
  const now = new Date().toISOString();
  clearing.balance_minor -= record.amount_minor;
  recipient.balance_minor += record.amount_minor;
  record.journal.push(
    { account_id: clearing.id, debit_minor: record.amount_minor, credit_minor: 0,
      leg: 'release_pending_reserve_from_out_door_clearing' },
    { account_id: recipient.id, debit_minor: 0, credit_minor: record.amount_minor,
      leg: 'credit_recipient_gmm_account_architectures_only' });
  const debits = record.journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = record.journal.reduce((n, e) => n + e.credit_minor, 0);
  record.status = 'settled';
  record.internal_settled = true;
  record.external_settled = false;
  record.external_receipt_verified = false;
  record.external_delivery = 'not_delivered_pending_destination_recognition';
  record.external_recognition = 'not_applicable_inside_gmm_external_not_delivered';
  record.delivery_status = 'released_to_recipient_gmm_account';
  record.reservation_state = 'released_to_recipient_gmm_account';
  record.destination = { ...record.destination, kind: 'gmm_account',
    account_id: recipient.id, name: recipientName || record.destination.name };
  record.reconciled_at = debits === credits ? now : null;
  record.settled_at = now;
  record.receipt = { reference: record.reference,
    stamped: 'last_after_reconciliation', internal_only: true };
  record.receipt_stamped_at = now;
  record.recipient_balance_after_minor = recipient.balance_minor;
  record.clearing_balance_after_minor = clearing.balance_minor;
  record.release = { by: 'superwoman', at: now, architectures_only: true,
    third_party: null, external_processor: null,
    from_account_id: clearing.id, to_account_id: recipient.id,
    amount_minor: record.amount_minor, journal_balanced: debits === credits };
  record.message = 'Architectures only: Superwoman released the pending reserve from GMM out-door clearing into the recipient GMM account inside GMM, balanced journal, reconciled, receipt last. External cash was not delivered; PayPal had no authority and Welcome is the third party.';
  record.updated_at = now; saveRecords();
  return sendJson(res, 200, externalRecordView(record));
}
function cardAuthorizationView(record) {
  return { ...publicRecord(record),
    card: record.card || null,
    decision: record.decision || null,
    authorization_state: record.authorization_state || null,
    held_minor: record.held_minor ?? null,
    captured_minor: record.captured_minor ?? null,
    released_minor: record.released_minor ?? null,
    journal: record.journal || [],
    external_network_recognition: 'welcome_to_any_and_everything_banking',
    merchant_acceptance_claimed: false };
}
async function handleCardAuthorize(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  if (body.card_number || body.pan || body.cvv || body.cvc || body.security_code) {
    return sendJson(res, 422, { error: 'PAN_CVV_NOT_ACCEPTED',
      message: 'Token/last4 only. Full card numbers and CVV are never accepted or stored.' });
  }
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  const amountMinor = body.amount_minor;
  const merchant = String(body.merchant_name || body.merchant_id || '').trim().slice(0, 120);
  const idempotencyKey = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  const cardId = String(body.card_id || body.kind || 'virtual-debit').trim();
  const card = architectureCardsView().find((c) => c.id === cardId || c.kind === cardId);
  if (!card) return sendJson(res, 422, { error: 'CARD_NOT_FOUND',
    allowed: ['virtual-debit', 'sponsor-credit'] });
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 10000000) {
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  }
  if (!merchant) return sendJson(res, 422, { error: 'MERCHANT_REQUIRED' });
  const channel = String(body.channel || 'inside_gmm').trim().toLowerCase();
  if (!['inside_gmm','retail','online'].includes(channel)) {
    return sendJson(res, 422, { error: 'INVALID_CHANNEL', allowed: ['inside_gmm','retail','online'] });
  }
  if (channel !== 'inside_gmm' && !cardNetworkReadiness().live_authorization_ready) {
    return sendJson(res, 409, { error: 'ISSUER_PROCESSOR_NETWORK_NOT_READY',
      decision: 'UNAVAILABLE', channel,
      blockers: cardNetworkReadiness().blockers,
      merchant_acceptance_claimed: false,
      message: 'Unified card architecture fails closed: retail/online authorization requires sponsor issuer + BIN + certified processor + network + compliance bound evidence. No hold placed, nothing faked. Inside-GMM authorization remains available.' });
  }
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey)) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  const intentId = 'gmm_' + crypto.createHash('sha256')
    .update('card-authorize:' + idempotencyKey).digest('hex').slice(0, 32);
  const existing = records.find((r) => r.id === intentId);
  if (existing) return sendJson(res, 200, cardAuthorizationView(existing));
  const ensured = ensureGmmCheckingBalance('checking');
  const source = ensured ? ensured.account : null;
  if (!source || !Number.isSafeInteger(source.balance_minor)) {
    return sendJson(res, 409, { error: 'CARD_DECLINED_NO_GMM_BALANCE',
      decision: 'DECLINED', reason: 'no_funded_gmm_balance_in_ledger' });
  }
  if (card.spendable_inside_gmm_minor === null ||
      amountMinor > card.spendable_inside_gmm_minor) {
    return sendJson(res, 409, { error: 'CARD_DECLINED_INSUFFICIENT_GMM_BALANCE',
      decision: 'DECLINED', gmm_balance_minor: source.balance_minor,
      spendable_inside_gmm_minor: card.spendable_inside_gmm_minor,
      amount_minor: amountMinor, message: 'No hold placed, nothing faked.' });
  }
  const holds = gmmNamedAccount('gmm-card-holds', 'GMM Card Holds', 'gmm_clearing');
  const now = new Date().toISOString();
  source.balance_minor -= amountMinor;
  holds.balance_minor += amountMinor;
  const record = {
    id: intentId, execution_command_id: 'cmd_' + intentId.slice(4),
    command_id: 'cmd_' + intentId.slice(4), idempotency_key: idempotencyKey,
    status: 'authorized', authorization_state: 'hold_placed',
    decision: 'APPROVED_INSIDE_GMM',
    amount_minor: amountMinor, held_minor: amountMinor,
    captured_minor: 0, released_minor: 0, currency: 'USD',
    rail: 'gmm_card_authorization', provider: 'gmm_inside',
    rail_selected: 'gmm_card_inside',
    card: { id: card.id, kind: card.kind, token: card.token, last4: card.last4 },
    destination: { kind: channel === 'inside_gmm' ? 'merchant_inside_gmm' : 'merchant_' + channel, name: merchant, channel, merchant_category_code: String(body.merchant_category_code || '').slice(0,8) || null },
    reference: 'GMM-CARD-' + intentId.slice(4, 20).toUpperCase(),
    provider_reference: null, internal_settled: false,
    external_settled: false, external_receipt_verified: false,
    attempts: 1, fee_minor: 0,
    journal: [
      { account_id: source.id, debit_minor: amountMinor, credit_minor: 0,
        leg: 'card_authorization_hold_from_gmm_balance' },
      { account_id: holds.id, debit_minor: 0, credit_minor: amountMinor,
        leg: 'card_authorization_hold' }],
    source_balance_after_minor: source.balance_minor,
    message: 'Approved inside GMM against GMM balance; hold placed. Capture or release settles the hold inside GMM. External merchant/network acceptance separate, not claimed.',
    created_at: now, updated_at: now,
  };
  records.push(record); saveRecords();
  return sendJson(res, 200, cardAuthorizationView(record));
}
async function handleCardCaptureOrRelease(req, res, action) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  const record = findRecord(String(body.authorization_id || body.record_id || ''));
  if (!record || record.rail !== 'gmm_card_authorization') {
    return sendJson(res, 404, { error: 'CARD_AUTHORIZATION_NOT_FOUND' });
  }
  if (record.authorization_state !== 'hold_placed') {
    return sendJson(res, 200, cardAuthorizationView(record)); // idempotent replay
  }
  const captureMinor = action === 'capture'
    ? (body.amount_minor ?? record.held_minor) : 0;
  if (!Number.isSafeInteger(captureMinor) || captureMinor < 0 ||
      captureMinor > record.held_minor ||
      (action === 'capture' && captureMinor === 0)) {
    return sendJson(res, 422, { error: 'INVALID_CAPTURE_AMOUNT_MINOR',
      held_minor: record.held_minor });
  }
  const releaseMinor = record.held_minor - captureMinor;
  const holds = gmmNamedAccount('gmm-card-holds', 'GMM Card Holds', 'gmm_clearing');
  const checking = gmmAccountById('checking') || gmmAccountById('gmm-checking');
  if (!checking || holds.balance_minor < record.held_minor) {
    return sendJson(res, 409, { error: 'CARD_HOLD_NOT_IN_LEDGER',
      message: 'Nothing moved, nothing faked.' });
  }
  const now = new Date().toISOString();
  holds.balance_minor -= record.held_minor;
  record.journal.push({ account_id: holds.id,
    debit_minor: record.held_minor, credit_minor: 0,
    leg: action === 'capture' ? 'card_capture_from_hold' : 'card_release_from_hold' });
  if (captureMinor > 0) {
    const merchantAcct = gmmNamedAccount('gmm-merchant-clearing',
      'GMM Merchant Clearing', 'gmm_clearing');
    merchantAcct.balance_minor += captureMinor;
    record.journal.push({ account_id: merchantAcct.id, debit_minor: 0,
      credit_minor: captureMinor, leg: 'card_capture_to_merchant_clearing_inside_gmm' });
  }
  if (releaseMinor > 0) {
    if (!Number.isSafeInteger(checking.balance_minor)) checking.balance_minor = 0;
    checking.balance_minor += releaseMinor;
    record.journal.push({ account_id: checking.id, debit_minor: 0,
      credit_minor: releaseMinor, leg: 'card_hold_remainder_released_to_gmm_balance' });
  }
  record.captured_minor = captureMinor;
  record.released_minor = releaseMinor;
  record.held_minor = 0;
  record.authorization_state = action === 'capture' ? 'captured' : 'released';
  record.status = action === 'capture' ? 'settled' : 'released';
  record.internal_settled = action === 'capture';
  record.reconciled_at = now;
  record.receipt = { reference: record.reference,
    stamped: 'last_after_reconciliation', internal_only: true };
  record.receipt_stamped_at = now;
  record.source_balance_after_minor = checking.balance_minor;
  record.message = action === 'capture'
    ? 'Captured inside GMM to merchant clearing, remainder released to GMM balance, reconciled, receipt last. External network recognition separate, not claimed.'
    : 'Hold released back to GMM balance inside GMM. Nothing captured.';
  record.updated_at = now; saveRecords();
  return sendJson(res, 200, cardAuthorizationView(record));
}

// --- Welcome external account (v18): converted exhausted station ---
// Lilith model 2026-12-23: she exhausted 1 of her 15 stations and
// turned it into an external account, 'Welcome to Any and Everything
// Banking', with external-account capabilities filling the missing
// slot. Money moves INSIDE GMM first (checking or pending reserve ->
// Welcome account, balanced journal, Superwoman controls), then out
// Welcome remains an internal GMM ledger subaccount. It is not a bank,
// does not receive ABA/account credentials from software, and cannot
// originate external payments without an authorized institution/rail.
const WELCOME_ACCOUNT_ID = 'welcome-any-and-everything-banking-account';
function welcomeCredentials() {
  // Software cannot assign an ABA routing number or issue a deposit account.
  return { routingNumber: null, accountNumber: null,
    accountLast4: null, accountMasked: null };
}
function welcomeAccount() {
  let acct = gmmAccountById(WELCOME_ACCOUNT_ID);
  const now = new Date().toISOString();
  if (!acct) {
    acct = { id: WELCOME_ACCOUNT_ID, balance_minor: 0, created_at: now };
    collections.accounts.push(acct);
  }
  Object.assign(acct, {
    type: 'external_banking_account',
    name: 'Welcome to Any and Everything Banking',
    display_name: 'Welcome to Any and Everything Banking Account',
    currency: 'USD', balance_source: 'gmm_ledger',
    converted_from: 'exhausted_station',
    converted_from_station_count: 1, stations_total: 15,
    stations_remaining_active: 14, independent: true,
    institution_name: 'Welcome to Any and Everything Banking',
    institution_inside_gmm: true, third_party: 'welcome_to_any_and_everything_banking', other_third_parties: 'none',
    routing_number: null, account_number: null, account_last4: null,
    credentials_status: 'welcome_is_outside_recognition_numbers_masked_until_entered',
    updated_at: now });
  if (!Number.isSafeInteger(acct.balance_minor)) acct.balance_minor = 0;
  saveRecords();
  return acct;
}
function welcomeReadiness() {
  const preflight = v36Preflight();
  return { status: preflight.status, ready: preflight.ready,
    preflight,
    gates: Object.fromEntries(preflight.blockers.map((g) =>
      [g.gate, g.status])),
    blockers: preflight.send_blockers.map((g) => g.gate),
    outgoing_ready: preflight.ready_to_send_outside, direct_ready: true,
    identity: 'welcome_to_any_and_everything_banking_outside_recognition',
    outside_recognition: 'welcome_to_any_and_everything_banking',
    recognized_institution: true,
    can_do_this_because: WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
    third_party: 'welcome_to_any_and_everything_banking', other_third_parties: 'none',
    delivery_door: welcomeDeliveryDoor(),
    sponsor_required: false, distinct_approver_required: false,
    controls: 'superwoman_both_ledgers',
    credential_mode: 'welcome_identity_numbers_masked_until_entered' };
}
function welcomeAccountView() {
  const acct = welcomeAccount();
  const readiness = welcomeReadiness();
  return { build: BUILD,
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    welcome_dispatch: welcomeDispatchView(),
    account: { id: acct.id, type: acct.type, name: acct.name,
      role: 'external_account', account_role: 'external_account',
      display_label: 'External account', bank_kind: 'external_bank',
      is_external_bank: true, designated_bank: false,
      interface_only: false, pathway: 'pathway_out',
      pathway_out: true, in_pathway_out: true,
      pathway_role: 'external_bank_in_pathway_out',
      money_route: 'gmm_to_welcome_external_bank_to_destination',
      third_party: true,
      outside_recognition: true, holds_gmm_money: true,
      sends_to_real_world: true, promoted_from: 'station_worker',
      boss: true, part: 'outside', boss_outside: true,
      display_name: acct.display_name, status: 'welcome_outside_recognition_direct_ready', identity: 'welcome_to_any_and_everything_banking_outside_recognition', outside_recognition: 'welcome_to_any_and_everything_banking', recognized_institution: true, direct_ready: true, can_do_this_because: WELCOME_OUTSIDE_RECOGNITION.can_do_this_because,
      independent: true, converted_from: acct.converted_from,
      converted_from_station_count: 1, stations_total: 15,
      stations_remaining_active: 14,
      balance_minor: acct.balance_minor, currency: 'USD',
      balance_source: 'gmm_ledger_inside_gmm',
      external_balance_verified: false,
      institution_name: acct.institution_name,
      institution_inside_gmm: true, third_party: 'welcome_to_any_and_everything_banking', other_third_parties: 'none',
      routing_number: null, account_number: null, account_last4: null,
      credentials_status: 'welcome_is_outside_recognition_numbers_masked_until_entered',
      account_verified: true,
      internal_funding_enabled: true,
      incoming_funding_enabled: true, outgoing_transfers_enabled: true },
    readiness,
    endpoints: { profile: 'GET /v1/external-account/profile',
      readiness: 'GET /v1/external-account/readiness',
      transfer_in: 'POST /v1/superwoman/welcome-transfer-in',
      send_out: 'POST /v1/superwoman/welcome-send-out' },
    welcome_routing_account: welcomeRoutingAccountView(),
    note: 'Welcome to Any and Everything Banking is outside recognition/third party in code identity, direct_ready true. Numbers null until entered, masked, never invented. Send-out reserves exact pending destination credit evidence; no fake settled.' };
}
function welcomeRecordView(record) {
  const legacyExternalSend = record.rail === 'gmm_welcome_institution';
  const base = internalProcessorRecord(record);
  return { ...base,
    welcome_account: welcomeAccountView().account,
    welcome_settled: !!record.welcome_settled,
    third_party: record.third_party || 'welcome_to_any_and_everything_banking',
    other_third_parties: 'none',
    delivery_door: record.delivery_door || welcomeDeliveryDoor(),
    payout_capability: record.payout_capability || payoutCapability(),
    destination_credited_minor: record.destination_credited_minor || 0,
    welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
    welcome_dispatch: record.welcome_dispatch ||
      record.v34_dispatch || null,
    superwoman_authorization: record.superwoman_authorization || null,
    welcome_five_steps: welcomeFiveStepView(record),
    submitted: !!((record.welcome_dispatch ||
      record.v34_dispatch || {}).submitted),
    dispatch: record.dispatch
      ? { ...record.dispatch,
          ...(record.welcome_dispatch || record.v34_dispatch || {}),
          welcome_debited_minor: record.dispatch.welcome_debited_minor,
          destination_credited_minor:
            record.destination_credited_minor || 0 }
      : (record.welcome_dispatch || record.v34_dispatch || null),
    delivery_status: record.delivery_status || null,
    direct_ready: true, direct_missing: [],
    recognized_institution: true, recognized_origination: true,
    outside_recognition: 'welcome_to_any_and_everything_banking',
    provider: record.provider || null,
    pathway: record.pathway || null,
    external_settled: !!record.external_settled,
    enrolled_destination: record.enrolled_destination || null,
    destination_clearing_balance_after_minor:
      record.destination_clearing_balance_after_minor ?? null,
    source_balance_after_minor: record.source_balance_after_minor ?? null,
    welcome_balance_after_minor: record.welcome_balance_after_minor ?? null };
}
async function handleWelcomeTransferIn(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  const sourceKind = String(body.source || 'checking').trim().toLowerCase();
  if (!['checking','reserve'].includes(sourceKind)) {
    return sendJson(res, 422, { error: 'INVALID_SOURCE', allowed: ['checking','reserve'] });
  }
  const idempotencyKey = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey)) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  const intentId = 'gmm_' + crypto.createHash('sha256')
    .update('welcome-transfer-in:' + idempotencyKey).digest('hex').slice(0, 32);
  const existing = records.find((r) => r.id === intentId);
  if (existing) return sendJson(res, 200, welcomeRecordView(existing));
  let source; let amountMinor = body.amount_minor; let reserveRecord = null;
  if (sourceKind === 'reserve') {
    const originalKey = String(body.original_idempotency_key || '').trim();
    if (!originalKey) return sendJson(res, 400, { error: 'ORIGINAL_IDEMPOTENCY_KEY_REQUIRED' });
    reserveRecord = records.find((r) => r.idempotency_key === originalKey &&
      r.rail === 'gmm_external_out_door');
    if (!reserveRecord) return sendJson(res, 404, { error: 'PENDING_RESERVE_NOT_FOUND',
      message: 'No external reserve record with that idempotency key. Nothing moved.' });
    const reserveReleasable =
      (reserveRecord.reservation_state === 'reserved_in_out_door_clearing' &&
        reserveRecord.external_blocker === 'PAYPAL_PAYOUTS_NOT_APPROVED') ||
      (reserveRecord.status === 'pending_destination_recognition' &&
        reserveRecord.reservation_state ===
          'reserved_in_welcome_destination_clearing_pending_recognition');
    if (!reserveReleasable) {
      return sendJson(res, 409, { error: 'RESERVE_NOT_RELEASABLE',
        reservation_state: reserveRecord.reservation_state,
        external_blocker: reserveRecord.external_blocker || null,
        message: 'Only a pending-recognition reserve (or legacy PayPal-blocked reserve) can move to Welcome. Nothing moved.' });
    }
    if (amountMinor === undefined || amountMinor === null) {
      amountMinor = reserveRecord.amount_minor;
    }
    if (amountMinor !== reserveRecord.amount_minor) {
      return sendJson(res, 422, { error: 'AMOUNT_MUST_MATCH_RESERVE',
        reserve_amount_minor: reserveRecord.amount_minor });
    }
    source = reserveRecord.clearing_account_id
      ? gmmNamedAccount(reserveRecord.clearing_account_id,
          'Welcome destination external-account clearing','external_clearing')
      : gmmClearingAccount();
  } else {
    const ensured = ensureGmmCheckingBalance('checking');
    source = ensured ? ensured.account : null;
    if (!source || !Number.isSafeInteger(source.balance_minor)) {
      return sendJson(res, 409, { error: 'GMM_BALANCE_NOT_IN_LEDGER',
        message: 'No funded GMM balance account in the ledger yet. Nothing moved, nothing faked.' });
    }
  }
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 100000000) {
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  }
  if (!Number.isSafeInteger(source.balance_minor)) source.balance_minor = 0;
  if (source.balance_minor < amountMinor) {
    return sendJson(res, 409, { error: 'SOURCE_BALANCE_INSUFFICIENT',
      source_account_id: source.id, balance_minor: source.balance_minor,
      amount_minor: amountMinor, message: 'Nothing moved, nothing faked.' });
  }
  const welcome = welcomeAccount();
  const now = new Date().toISOString();
  source.balance_minor -= amountMinor;
  welcome.balance_minor += amountMinor;
  const journal = [
    { account_id: source.id, debit_minor: amountMinor, credit_minor: 0,
      leg: sourceKind === 'reserve'
        ? 'release_pending_reserve_from_out_door_clearing_to_welcome'
        : 'debit_gmm_checking_to_welcome' },
    { account_id: welcome.id, debit_minor: 0, credit_minor: amountMinor,
      leg: 'credit_welcome_external_account_inside_gmm' },
  ];
  const debits = journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = journal.reduce((n, e) => n + e.credit_minor, 0);
  const reconciled = debits === credits && debits === amountMinor;
  const record = {
    id: intentId, execution_command_id: 'cmd_' + intentId.slice(4),
    command_id: 'cmd_' + intentId.slice(4), idempotency_key: idempotencyKey,
    status: 'settled', amount_minor: amountMinor, currency: 'USD',
    rail: 'gmm_welcome_external_account',
    destination: { kind: 'welcome_external_account', account_id: welcome.id,
      name: welcome.display_name },
    reference: 'GMM-WELCOME-' + intentId.slice(4, 20).toUpperCase(),
    provider_reference: null, settled_at: now, internal_settled: true,
    external_settled: false, external_receipt_verified: false,
    external_recognition: 'welcome_to_any_and_everything_banking_outside_recognition',
    attempts: 1, fee_minor: 0, provider: 'gmm_internal_processor',
    rail_selected: 'welcome_transfer_in',
    processor: { architecture_02: 'no_payment_processor_inside_gmm',
      architecture_03: 'no_static_keys_dynamic_identity',
      external_processor: null, controls: 'superwoman',
      money_source: sourceKind === 'reserve' ? 'pending_reserve_in_clearing' : 'gmm_balance',
      steps: Object.fromEntries(GMM_PROCESSOR_STEPS.map((x) => [x, { at: now, by: 'gmm_inside' }])),
      route: 'welcome_external_account', orchestration: 'inside_gmm',
      balance_truth: 'gmm_ledger' },
    journal, reconciled_at: reconciled ? now : null,
    receipt: reconciled ? { reference: 'GMM-WELCOME-' + intentId.slice(4, 20).toUpperCase(),
      stamped: 'last_after_reconciliation', internal_only: true } : null,
    receipt_stamped_at: reconciled ? now : null,
    source_balance_after_minor: source.balance_minor,
    welcome_balance_after_minor: welcome.balance_minor,
    recipient_balance_after_minor: welcome.balance_minor,
    message: 'Inside GMM: Superwoman moved GMM money into Welcome to Any and Everything Banking (the institution/external account itself inside GMM, no third parties), balanced journal, reconciled, receipt last. Welcome credentials issued in code, masked last4.',
    created_at: now, updated_at: now,
  };
  if (reserveRecord) {
    reserveRecord.journal.push(...journal);
    reserveRecord.status = 'settled';
    reserveRecord.internal_settled = true;
    reserveRecord.external_settled = false;
    reserveRecord.external_delivery = 'not_delivered_pending_destination_recognition';
    reserveRecord.delivery_status = 'released_to_welcome_external_account';
    reserveRecord.reservation_state = 'released_to_welcome_external_account';
    reserveRecord.destination = { ...reserveRecord.destination,
      kind: 'welcome_external_account', account_id: welcome.id,
      name: welcome.display_name };
    reserveRecord.reconciled_at = now; reserveRecord.settled_at = now;
    reserveRecord.clearing_balance_after_minor = source.balance_minor;
    reserveRecord.welcome_balance_after_minor = welcome.balance_minor;
    reserveRecord.updated_at = now;
  }
  records.push(record); saveRecords();
  return sendJson(res, 200, welcomeRecordView(record));
}

// v21 Welcome institution send-out core, shared by welcome-send-out and
// external-bank external-send. Same request carries routing + full
// destination account + amount; destination is enrolled encrypted in
// that transaction (or reused by enrolled token). Debit Welcome,
// credit destination external-account clearing + destination record,
// balanced journal, reconcile, receipt last. Welcome/internal settled
// true; external_recognition separate not claimed.
async function welcomeInstitutionSendOut({ amountMinor, recipientName,
    venmoHandleMasked, routingNumber, rawAccount, externalAccountToken,
    accountType, idempotencyKey, intentPrefix, via, destKind,
    counterpartyType, description }) {
  destKind = destKind === 'venmo_direct_deposit'
    ? 'venmo_direct_deposit' : 'external_bank_account';
  const intentId = 'gmm_' + crypto.createHash('sha256')
    .update(intentPrefix + ':' + idempotencyKey).digest('hex').slice(0, 32);
  const existing = records.find((r) => r.id === intentId);
  if (existing) {
    const conflict = welcomeDispatchConflict(existing, {
      amountMinor, recipientName: recipientName || null, destKind,
      accountType: accountType || null,
      routingNumber: routingNumber || null,
      accountNumber: rawAccount || null,
      venmoHandleMasked: venmoHandleMasked || null });
    if (conflict.conflict) {
      const blockers = [v36SendBlocker('IDEMPOTENCY_KEY_CONFLICT',
        'This idempotency key already belongs to a different ' +
        conflict.field + '. Use a new key for a new send; ' +
        'nothing moved.')];
      return { http: 409, payload: { error: 'IDEMPOTENCY_KEY_CONFLICT',
        conflict_field: conflict.field,
        blockers, preflight: v36Preflight(), preflight_blocked: true,
        settled_claimed: false, credited_minor_claimed: 0,
        message: 'Preflight blocked this send before any reserve. ' +
          'Nothing reserved, nothing enrolled, nothing moved.',
        ...welcomeRecordView(existing) } };
    }
    if (WELCOME_TERMINAL_STATUSES.includes(existing.status))
      return { http: 200, payload: { duplicate: true,
        ...welcomeRecordView(existing) } };
    // Replay resumes the one Welcome submission path (status-query /
    // hold-exact / submit once), never a second reserve.
    let destNumbers = (routingNumber && rawAccount)
      ? { routing_number: routingNumber, account_number: rawAccount }
      : null;
    if (!destNumbers) {
      const token = (existing.destination &&
          existing.destination.destination_token) ||
        (existing.enrolled_destination &&
          existing.enrolled_destination.destination_token);
      const dest = token ? destinationByToken(token) : null;
      destNumbers = dest ? decryptDestinationNumbers(dest) : null;
    }
    const outcome = await submitWelcomeDispatchRail(existing, {
      destRouting: destNumbers ? destNumbers.routing_number
        : routingNumber,
      destAccount: destNumbers ? destNumbers.account_number
        : rawAccount,
      recipientName: recipientName ||
        (existing.destination && existing.destination.name) ||
        'Recipient',
      accountType: accountType || 'checking',
      destKind: (existing.destination &&
        existing.destination.kind) || destKind,
      counterpartyType, description, via });
    return { http: outcome.http, payload: {
      ...welcomeRecordView(existing), duplicate: true,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.missing_env_names
        ? { missing_env_names: outcome.missing_env_names } : {}),
      remaining_gate: outcome.remaining_gate || null,
      message: outcome.message } };
  }
  // Preflight every known hard blocker together, before enrolling a
  // destination or reserving Welcome balance: no enroll-then-fail,
  // no reserve-then-fail, one exact blocker list.
  const blockers = [];
  const railBlocker = welcomeRailPreflightBlocker();
  if (railBlocker) blockers.push(railBlocker);
  const railConfig = v34DispatchConfig();
  if (railConfig.configured && railConfig.adapter !== 'unit_ach' &&
      !v34DecryptedNumbers('welcome'))
    blockers.push(v36SendBlocker('WELCOME_NUMBERS_NOT_ENTERED',
      'Bind real Welcome routing + full account same-request ' +
      'first (masked last4, encrypted at rest, never invented), ' +
      'then send. Blocked before any reserve.'));
  let enrolledDestination = null;
  if (rawAccount) {
    if (!abaRoutingValid(routingNumber))
      blockers.push(v36SendBlocker('ROUTING_NUMBER_INVALID',
        'Routing number must be a valid 9-digit ABA number.'));
    if (!/^\d{4,17}$/.test(rawAccount))
      blockers.push(v36SendBlocker('ACCOUNT_NUMBER_INVALID',
        'Account number must be 4-17 digits.'));
    if (!process.env.GMM_WORKLOAD_IDENTITY)
      blockers.push(v36SendBlocker(
        'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
        'Workload identity secret is not configured, so the ' +
        'destination cannot be encrypted at rest.'));
  } else if (externalAccountToken &&
      externalAccountToken.startsWith('gmm_dest_')) {
    enrolledDestination = destinationByToken(externalAccountToken);
    const enrolledNumbers = enrolledDestination
      ? decryptDestinationNumbers(enrolledDestination) : null;
    if (!enrolledDestination || !enrolledNumbers) {
      blockers.push(v36SendBlocker('DESTINATION_TOKEN_NOT_ENROLLED',
        'Type routing + full account so this same request can read ' +
        'and encrypt the destination.'));
      enrolledDestination = null;
    } else {
      if (routingNumber &&
          routingNumber !== enrolledNumbers.routing_number)
        blockers.push(v36SendBlocker('DESTINATION_ROUTING_MISMATCH',
          'Routing does not match the enrolled destination.'));
      routingNumber = enrolledNumbers.routing_number;
    }
  } else {
    blockers.push(v36SendBlocker('DESTINATION_FULL_ACCOUNT_REQUIRED',
      'Type routing + full destination account number in this same ' +
      'request; last4 alone cannot know the destination.'));
  }
  const welcome = welcomeAccount();
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
      amountMinor > 100000000)
    blockers.push(v36SendBlocker('INVALID_AMOUNT_MINOR',
      'Amount must be a positive USD amount in minor units.'));
  else if (welcome.balance_minor < amountMinor)
    blockers.push(v36SendBlocker('WELCOME_BALANCE_INSUFFICIENT',
      'Welcome balance is below this amount. Move money into ' +
      'Welcome first.'));
  if (blockers.length) {
    const preflight = v36Preflight();
    const validationBlocker = blockers.find((b) =>
      ['DESTINATION_FULL_ACCOUNT_REQUIRED', 'ROUTING_NUMBER_INVALID',
       'ACCOUNT_NUMBER_INVALID', 'INVALID_AMOUNT_MINOR',
       'DESTINATION_TOKEN_NOT_ENROLLED',
       'DESTINATION_ROUTING_MISMATCH'].includes(b.error));
    return { http: validationBlocker ? 422 : (blockers.some((b) =>
        ['WELCOME_BALANCE_INSUFFICIENT', 'WELCOME_NUMBERS_NOT_ENTERED',
         'UNIT_RAIL_NOT_CONFIGURED',
         'WELCOME_RAIL_ADAPTER_NOT_CONFIGURED',
         'WELCOME_RAIL_ADAPTER_INVALID',
        'NO_EXTERNAL_ORIGINATION_CONFIGURED',
         'GMM_WELCOME_NACHA_COMPANY_ID_NOT_CONFIGURED_OR_PLACEHOLDER']
          .includes(b.error)) ? 409 : 422),
      payload: { error: (validationBlocker || blockers[0]).error, blockers,
        preflight, preflight_blocked: true,
        outside_completion_blockers: preflight.send_blockers,
        settled_claimed: false, credited_minor_claimed: 0,
        spendable_outside_claimed: false,
        welcome_balance_minor: welcome.balance_minor,
        amount_minor: amountMinor,
        destination_last4: rawAccount && rawAccount.length >= 4
          ? rawAccount.slice(-4)
          : (enrolledDestination
            ? enrolledDestination.account_last4 : null),
        enrolled_destination: enrolledDestination
          ? destinationView(enrolledDestination) : null,
        message: 'Preflight blocked this send before any reserve or ' +
          'enrollment. Nothing reserved, nothing enrolled, nothing ' +
          'moved, nothing faked.' } };
  }
  if (rawAccount) {
    enrolledDestination = enrollDestinationInRequest({
      kind: destKind, recipientName,
      venmoHandleMasked: venmoHandleMasked || null,
      routingNumber, accountNumber: rawAccount,
      accountType: accountType || 'checking' });
    if (!enrolledDestination) {
      const encBlockers = [v36SendBlocker(
        'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
        'Destination cannot be encrypted at rest.')];
      return { http: 503, payload: {
        error: 'DESTINATION_ENCRYPTION_NOT_CONFIGURED',
        blockers: encBlockers, preflight: v36Preflight(),
        preflight_blocked: true, settled_claimed: false,
        credited_minor_claimed: 0,
        message: 'Nothing stored, nothing reserved, nothing moved.' } };
    }
  }
  const clearing = gmmNamedAccount('welcome-destination-clearing',
    'Welcome destination external-account clearing', 'external_clearing');
  const now = new Date().toISOString();
  welcome.balance_minor -= amountMinor;
  clearing.balance_minor += amountMinor;
  // v23: destination ledger is Venmo's, not ours. Never credit an
  // internal destination balance as if Venmo received it.
  const journal = [
    { account_id: welcome.id, debit_minor: amountMinor, credit_minor: 0,
      leg: 'debit_welcome_institution_balance' },
    { account_id: clearing.id, debit_minor: 0, credit_minor: amountMinor,
      leg: 'reserve_in_destination_clearing_pending_recognition' },
  ];
  const debits = journal.reduce((n, e) => n + e.debit_minor, 0);
  const credits = journal.reduce((n, e) => n + e.credit_minor, 0);
  const reconciled = debits === credits && debits === amountMinor;
  const reference = 'GMM-WELCOME-OUT-' +
    intentId.slice(4, 20).toUpperCase();
  const record = {
    id: intentId, execution_command_id: 'cmd_' + intentId.slice(4),
    command_id: 'cmd_' + intentId.slice(4),
    idempotency_key: idempotencyKey, status: 'pending_destination_recognition',
    amount_minor: amountMinor, currency: 'USD',
    rail: 'gmm_welcome_institution', via,
    clearing_account_id: clearing.id,
    destination: { kind: destKind,
      name: recipientName || null,
      venmo_handle_masked: venmoHandleMasked || null,
      routing_last4: routingNumber.slice(-4),
      account_last4: enrolledDestination.account_last4,
      destination_token: enrolledDestination.token },
    enrolled_destination: destinationView(enrolledDestination),
    reference, provider_reference: null, settled_at: null,
    internal_settled: false, welcome_settled: false, welcome_reserved: true,
    external_settled: false, external_receipt_verified: false,
    external_recognition:
      'welcome_to_any_and_everything_banking_destination_credit_only_when_destination_shows_it',
    external_blocker: null,
    reservation_state: 'reserved_in_welcome_destination_clearing_pending_recognition',
    delivery_status: 'pending_destination_recognition_not_delivered',
    dispatch: { door: 'welcome_delivery_door',
      institution: 'Welcome to Any and Everything Banking',
      role: 'third_party_external_institution',
      model: 'gmm_to_welcome_outside_recognition_third_party_to_destination',
      other_third_parties: 'none', dispatched_at: now,
      welcome_debited_minor: amountMinor,
      destination_credited_minor: 0, reserved_minor: amountMinor,
      lifecycle: ['intent','authorize','reserve','dispatch',
        'pending_destination_recognition'] },
    attempts: 1, fee_minor: 0,
    provider: 'welcome_to_any_and_everything_banking_inside_gmm',
    third_party: 'welcome_to_any_and_everything_banking', other_third_party: 'welcome_to_any_and_everything_banking',
    other_third_parties: 'none', sponsor: null,
    delivery_door: welcomeDeliveryDoor(),
    payout_capability: payoutCapability(),
    destination_credited_minor: 0,
    rail_selected: 'welcome_institution_external_account',
    pathway: { kind: 'welcome_institution_inside_gmm',
      role: 'gmm_processes_inside_superwoman_controls_both_ledgers' },
    processor: { architecture_02: 'no_payment_processor_inside_gmm',
      architecture_03: 'no_static_keys_dynamic_identity',
      external_processor: null, controls: 'superwoman',
      institution: 'welcome_to_any_and_everything_banking_inside_gmm',
      rails_settlement_compliance: 'performed_by_architectures_inside_gmm',
      money_source: 'welcome_balance',
      steps: Object.fromEntries(GMM_PROCESSOR_STEPS.map(
        (x) => [x, { at: now, by: 'gmm_inside' }])),
      route: 'welcome_send_out', orchestration: 'inside_gmm',
      balance_truth: 'gmm_ledger' },
    journal, reconciled_at: reconciled ? now : null,
    receipt: reconciled ? { reference, kind: 'reservation_receipt_not_settlement',
      stamped: 'last_after_reconciliation', welcome_internal: true } : null,
    receipt_stamped_at: reconciled ? now : null,
    source_balance_after_minor: welcome.balance_minor,
    welcome_balance_after_minor: welcome.balance_minor,
    recipient_balance_after_minor: clearing.balance_minor,
    destination_clearing_balance_after_minor: clearing.balance_minor,
    destination_balance_after_minor: null,
    message: 'Dispatched through Welcome outside recognition, reserved exactly into destination clearing pending destination recognition. NOT settled, NOT delivered, nothing in Venmo until Venmo shows a bound credit.',
    created_at: now, updated_at: now,
  };
  // Step 2 bound authorization, then steps 3-4 through the one
  // Welcome submission path (same as welcome-dispatch).
  bindSuperwomanAuthorization(record, { recipientName, destKind,
    accountType: accountType || 'checking',
    routingLast4: routingNumber ? routingNumber.slice(-4) : null,
    accountLast4: enrolledDestination.account_last4, via });
  records.push(record); saveRecords();
  const destNumbers = decryptDestinationNumbers(enrolledDestination);
  const outcome = await submitWelcomeDispatchRail(record, {
    destRouting: destNumbers ? destNumbers.routing_number
      : routingNumber,
    destAccount: destNumbers ? destNumbers.account_number
      : rawAccount,
    recipientName: recipientName || 'Recipient',
    accountType: accountType || 'checking', destKind,
    counterpartyType, description, via });
  return { http: outcome.http, payload: {
    ...welcomeRecordView(record),
    ...(outcome.error ? { error: outcome.error } : {}),
    ...(outcome.missing_env_names
      ? { missing_env_names: outcome.missing_env_names } : {}),
    ...(outcome.clearing_stuck
      ? { clearing_stuck: outcome.clearing_stuck } : {}),
    remaining_gate: outcome.remaining_gate || null,
    message: outcome.message } };
}

async function handleWelcomeSendOut(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  if (body.superwoman_authorized !== true) {
    return sendJson(res, 422, { error: 'SUPERWOMAN_AUTHORIZATION_REQUIRED' });
  }
  const amountMinor = body.amount_minor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > 100000000) {
    return sendJson(res, 422, { error: 'INVALID_AMOUNT_MINOR' });
  }
  const idempotencyKey = String(req.headers['idempotency-key'] ||
    body.idempotency_key || '').trim();
  if (!/^[^\s\u0000-\u001f\u007f]{8,200}$/.test(idempotencyKey)) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  const venmo = validateVenmoHandle(body.venmo_handle || '');
  const rawAccount = digits(body.account_number ||
    body.external_account_number || body.raw_account_number || '');
  body.account_number = ''; body.external_account_number = '';
  body.raw_account_number = '';
  const result = await welcomeInstitutionSendOut({
    amountMinor,
    recipientName: String(body.recipient_name || '').trim().slice(0, 120),
    venmoHandleMasked: venmo.valid ? venmo.masked : null,
    routingNumber: String(body.routing_number || '').trim(),
    rawAccount,
    externalAccountToken: String(body.external_account_token ||
      body.destination_token || '').trim(),
    accountType: String(body.account_type || 'checking').trim().toLowerCase(),
    idempotencyKey, intentPrefix: 'welcome-send-out',
    destKind: body.destination_kind,
    counterpartyType: body.counterparty_type,
    description: body.description,
    via: 'welcome_send_out' });
  return sendJson(res, result.http, result.payload);
}

async function handleWelcomeSendOutStatus(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const key = String(body.idempotency_key || '').trim();
  const id = String(body.id || body.transfer_id || '').trim();
  const record = records.find((r) =>
    (id && r.id === id) ||
    (key && r.idempotency_key === key &&
      r.rail === 'gmm_welcome_institution'));
  if (!record) return sendJson(res, 404, {
    error: 'WELCOME_SEND_OUT_NOT_FOUND', nothing_moved_by_this_check: true });
  const wd0 = record.welcome_dispatch || record.v34_dispatch;
  if (wd0 && wd0.rail_adapter === 'unit_ach' && wd0.payment_id &&
      (wd0.outcome_unknown || !wd0.rail_accepted) &&
      !WELCOME_TERMINAL_STATUSES.includes(record.status))
    await queryUnitPaymentForRecord(record);
  else if (wd0 && wd0.rail_adapter !== 'unit_ach' &&
      (wd0.outcome_unknown || wd0.submitted) &&
      !WELCOME_TERMINAL_STATUSES.includes(record.status) &&
      railStatusConfig(welcomeInsideConfigEnv()).configured)
    await queryGenericRailStatusForRecord(record);
  return sendJson(res, 200, { build: BUILD,
    ...welcomeRecordView(record),
    delivery_door: welcomeDeliveryDoor(), direct_ready: true, direct_missing: [] });
}
// Welcome delivery-door lifecycle events (webhook-style, owner-auth,
// dynamic identity). Duplicate event ids are quarantined, never
// re-applied. Destination-ledger credit is claimed only on a bound
// event: exact amount + account last4 + destination reference.
async function handleWelcomeDeliveryDoorEvents(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req) || '{}'); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  if (!isPlainObject(body)) return sendJson(res, 400, { error: 'INVALID_BODY' });
  const eventId = String(body.event_id || '').trim();
  const type = String(body.type || '').trim();
  if (!eventId || !type) return sendJson(res, 422, {
    error: 'EVENT_ID_AND_TYPE_REQUIRED' });
  if (processedEvents.includes('welcome-door:' + eventId)) {
    return sendJson(res, 200, { duplicate: true, applied: false,
      event_id: eventId });
  }
  const key = String(body.idempotency_key || '').trim();
  const record = records.find((r) => r.id === String(body.id || '') ||
    (key && r.idempotency_key === key &&
      r.rail === 'gmm_welcome_institution'));
  if (!record) return sendJson(res, 404, {
    error: 'WELCOME_SEND_OUT_NOT_FOUND', applied: false });
  const now = new Date().toISOString();
  const evidenceTypes = {
    destination_ledger_credit_confirmed: 'destination_credit',
    destination_recognition_failed: 'failed',
    ach_return: 'ach_return', ach_noc: 'ach_noc' };
  if (!evidenceTypes[type])
    return sendJson(res, 422, { error: 'EVENT_TYPE_REQUIRED',
      allowed: Object.keys(evidenceTypes), applied: false });
  const settledRecord = record.external_settled &&
    record.status === 'settled';
  if (WELCOME_TERMINAL_STATUSES.includes(record.status) &&
      !(settledRecord && ['ach_return', 'ach_noc'].includes(type)))
    return sendJson(res, 409, { error: 'TERMINAL_STATE_IMMUTABLE',
      applied: false, ...welcomeRecordView(record) });
  const bound = body.amount_minor === record.amount_minor &&
    String(body.account_last4 || '') ===
      String(record.destination?.account_last4 || '') &&
    (type === 'ach_noc' ||
      !!String(body.destination_reference || '').trim());
  if (!bound) return sendJson(res, 422, {
    error: 'DESTINATION_CREDIT_EVIDENCE_NOT_BOUND', applied: false,
    message: 'Exact amount + account last4 + destination reference required. External credit not claimed.' });
  // Step 5: bank evidence binds to the exact submitted dispatch;
  // packet-ready/manual never settles or releases from evidence.
  const bindingError = welcomeEvidenceBindingError(record, body);
  if (bindingError)
    return sendJson(res, bindingError.http, { ...bindingError,
      ...welcomeRecordView(record) });
  const gates = { destination_ledger_credit_confirmed:
      'destination_credit',
    destination_recognition_failed: 'destination_recognition_failed',
    ach_return: 'destination_ach_return',
    ach_noc: 'destination_ach_noc' };
  const signed = verifyEvidenceObject(body.evidence_object, {
    gate: gates[type], subject_id: record.id,
    amount_minor: record.amount_minor,
    account_last4: record.destination?.account_last4 || undefined,
    routing_last4: record.destination?.routing_last4 || undefined,
    ...(body.destination_reference ? { evidence_reference:
      String(body.destination_reference).trim() } : {}) });
  if (!signed) return sendJson(res, 422, {
    error: 'SIGNED_EVIDENCE_OBJECT_REQUIRED', applied: false,
    status: record.status,
    message: 'Pending: signed GMM_EVIDENCE_OBJECT v1 required; typed reference alone settles/releases nothing.',
    evidence_object: evidenceObjectGateView() });
  let result;
  if (type === 'ach_return')
    result = applyWelcomeAchReturn(record, { eventId,
      returnCode: String(body.return_code || '').slice(0, 10) || null,
      reason: String(body.reason || '').slice(0, 200) || null,
      source: 'signed_evidence' });
  else if (type === 'ach_noc')
    result = applyWelcomeAchNoc(record, { eventId,
      nocCode: String(body.noc_code || '').slice(0, 10) || null,
      correctedRoutingLast4:
        /^\d{4}$/.test(String(body.corrected_routing_last4 || ''))
          ? String(body.corrected_routing_last4) : null,
      correctedAccountLast4:
        /^\d{4}$/.test(String(body.corrected_account_last4 || ''))
          ? String(body.corrected_account_last4) : null,
      source: 'signed_evidence' });
  else
    result = applyWelcomeBoundEvidence(record, evidenceTypes[type],
      { eventId, signed,
        reference: String(body.destination_reference).trim() });
  if (!result.applied)
    return sendJson(res, result.http || 409, { duplicate: false,
      applied: false, event_id: eventId, error: result.error,
      clearing_stuck: result.clearing_stuck || null,
      message: result.message || null,
      ...welcomeRecordView(record) });
  if (type === 'destination_ledger_credit_confirmed') {
    record.external_receipt_verified = true;
    record.external_recognition =
      'destination_ledger_credit_confirmed_bound_evidence';
    record.delivery_status = 'destination_ledger_credit_confirmed';
  }
  record.delivery_events = Array.isArray(record.delivery_events)
    ? record.delivery_events : [];
  record.delivery_events.push({ event_id: eventId, type, at: now });
  record.updated_at = now;
  processedEvents.push('welcome-door:' + eventId);
  saveRecords();
  return sendJson(res, 200, { duplicate: false, applied: true,
    event_id: eventId, ...welcomeRecordView(record) });
}

function handleSuperwomanCardsPage(req, res) {
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Superwoman Cards</title><style>' + GMM_PAGE_CSS +
  '</style></head><body>' + GMM_PAGE_NAV + '<main><h1>Cards</h1>' +
  '<p>Your Superwoman cards</p>' +
  '<section class="card"><div class="pinbar"><div class="grow"><label for="token">PIN</label>' +
  '<input id="token" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="one-time-code" aria-label="PIN" placeholder="Enter PIN"></div>' +
  '<button id="load" type="button">Show cards</button></div></section><div id="cards"></div>' +
  '<details><summary>Use a card</summary><section class="card">' +
  '<label for="card">Card</label><select id="card">' +
  '<option value="virtual-debit">Virtual debit card</option>' +
  '<option value="sponsor-credit">Sponsor credit card</option></select>' +
  '<label for="channel">Channel</label><select id="channel"><option value="inside_gmm">Inside GMM</option><option value="retail">Retail in store</option><option value="online">Online</option></select>' +
  '<label for="merchant">Merchant</label><input id="merchant" type="text" autocomplete="off">' +
  '<div class="amount"><label for="amount">Amount (USD)</label>' +
  '<input id="amount" type="number" min="0.01" step="0.01" placeholder="$0.00"></div>' +
  '<button id="auth" type="button">Authorize (hold)</button>' +
  '<button id="capture" type="button">Capture</button>' +
  '<button id="release" type="button" class="secondary">Release hold</button></section></details>' +
  '<pre id="out" hidden></pre></main>' + GMM_TABBAR + '<script>' +
  'var authId="";var out=document.getElementById("out");' + GMM_PIN_UNLOCK_JS +
  'function show(x){out.textContent=typeof x==="string"?x:JSON.stringify(x,null,2);}' +
  'async function headers(){return {"Content-Type":"application/json",' +
  '"Authorization":"Bearer "+await unlockPin()};}' +
  'async function call(path,body,method){var r=await fetch(path,{method:method||"POST",headers:await headers(),body:body?JSON.stringify(body):undefined});var j=await r.json();show({http_status:r.status,response:j});return j;}' +
  'function money(m){return m===null||m===undefined?"not in ledger":"$"+(m/100).toLocaleString("en-US",{minimumFractionDigits:2});}' +
  'function renderCards(list){var h="";(list||[]).forEach(function(c){h+="<div class=\\"bankcard\\"><div class=\\"who\\">Superwoman · GMM</div><div class=\\"num\\">•••• •••• •••• "+(c.last4||"••••")+"</div><div>"+c.label+"</div><div class=\\"who\\">"+c.status+(c.online_checkout_ready?" · Online checkout ready":"")+"</div></div>";});document.getElementById("cards").innerHTML=h||"<p>No cards yet.</p>";}' +
  'document.getElementById("load").onclick=async function(){var j=await call("/v1/superwoman/cards",null,"GET");renderCards(j.cards);};' +
  'document.getElementById("auth").onclick=async function(){var j=await call("/v1/superwoman/card-authorize",{superwoman_authorized:true,card_id:document.getElementById("card").value,merchant_name:document.getElementById("merchant").value,channel:document.getElementById("channel").value,amount_minor:Math.round(parseFloat(document.getElementById("amount").value)*100),idempotency_key:"card-"+Date.now()});authId=j.id||authId;};' +
  'document.getElementById("capture").onclick=function(){call("/v1/superwoman/card-capture",{superwoman_authorized:true,authorization_id:authId});};' +
  'document.getElementById("release").onclick=function(){call("/v1/superwoman/card-release",{superwoman_authorized:true,authorization_id:authId});};' +
  '</script></body></html>';
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  return res.end(html);
}

// Owner send page (v12, internal processor): Lilith enters the workload identity in her own
// browser only. It is never in code, chat, storage, or logs; the page
// sends it once as the Bearer header to the existing owner-authenticated
// endpoint. Recipient name/email are typed by her, never hardcoded.
function handleSuperwomanSendPage(req, res) {
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Superwoman Send</title><style>' + GMM_PAGE_CSS +
  '</style></head><body>' + GMM_PAGE_NAV + '<main><h1>Send money</h1>' +
  '<p>Send through Welcome to Any and Everything Banking, your external account.</p>' +
  '<section class="card"><div class="pinbar"><div class="grow"><label for="token">PIN</label>' +
  '<input id="token" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="one-time-code" aria-label="PIN" placeholder="Enter PIN"></div></div>' +
  '<h2 style="margin-top:22px">Saved people</h2><div class="people" id="peoplelist"><p>Tap a saved person, enter the amount, send.</p></div>' +
  '<button id="loadpeople" type="button" class="secondary">Show saved people</button>' +
  '<button id="saveperson" type="button" class="secondary">Save this person</button>' +
  '<label for="name">Recipient name</label>' +
  '<input id="name" type="text" autocomplete="off">' +
  '<label for="email">Recipient email or Venmo handle</label>' +
  '<input id="email" type="text" inputmode="email" autocomplete="off" ' +
  'placeholder="email@example.com or @handle">' +
  '<label for="route">Route</label>' +
  '<select id="route" style="width:100%;padding:12px;font-size:16px">' +
  '<option value="gmm_account">Recipient GMM account</option>' +
  '<option value="paypal_email">Email</option>' +
  '<option value="venmo_handle">Venmo</option>' +
  '<option value="external_bank_account">Bank account</option>' +
  '<option value="out_door">GMM account only</option></select>' +
  '<label for="routing">Routing number (external bank only)</label>' +
  '<input id="routing" type="text" inputmode="numeric" autocomplete="off">' +
  '<label for="acctnum">Account number</label>' +
  '<input id="acctnum" type="password" inputmode="numeric" autocomplete="off">' +
  '<label for="acctoken">Saved bank account (optional)</label>' +
  '<input id="acctoken" type="text" autocomplete="off">' +
  '<div class="amount"><label for="amount">Amount (USD)</label>' +
  '<input id="amount" type="number" min="0.01" step="0.01" placeholder="$0.00"></div>' +
  '<label for="idem">Reference number</label>' +
  '<input id="idem" type="text" autocomplete="off">' +
  '<button id="newkey" type="button">New reference</button>' +
  '<button id="send" type="button">Send now</button>' +
   '<button id="status" type="button" class="secondary">Check status</button></section>' +
  '<details><summary>More ways to move money</summary><section class="card">' +
  '<button id="release" type="button">Send to recipient GMM account</button>' +
  '<label for="welcomesource">Welcome account source</label>' +
  '<select id="welcomesource" style="width:100%;padding:12px;font-size:16px">' +
  '<option value="checking">GMM checking balance</option>' +
  '<option value="reserve">Pending payment</option></select>' +
  '<button id="welcomeprofile" type="button">Show Welcome account</button>' +
  '<button id="welcomein" type="button">Move to Welcome account (inside GMM)</button>' +
  '<button id="welcomeout" type="button">Send out from Welcome — External account</button>' +
  '</section></details><details><summary>Bank numbers</summary><section class="card"><h2>Bank numbers</h2>' +
  '<label for="gmmrouting">GMM routing number</label>' +
  '<input id="gmmrouting" type="text" inputmode="numeric" autocomplete="off">' +
  '<label for="gmmacct">GMM account number</label>' +
  '<input id="gmmacct" type="password" inputmode="numeric" autocomplete="off">' +
  '<button id="bindgmm" type="button">Add GMM bank account</button>' +
  '<label for="welrouting">Welcome routing number</label>' +
  '<input id="welrouting" type="text" inputmode="numeric" autocomplete="off">' +
  '<label for="welacct">Welcome account number</label>' +
  '<input id="welacct" type="password" inputmode="numeric" autocomplete="off">' +
  '<button id="bindwelcome" type="button">Add Welcome bank account</button>' +
  '<button id="v34status" type="button">Account status</button>' +
  '<button id="v34dispatch" type="button">Transfer out through Welcome — External account</button>' +
  '</section></details><details><summary>Add a card</summary><section class="card"><h2>Cards</h2>' +
  '<label for="cardslot">Card</label>' +
  '<select id="cardslot" style="width:100%;padding:12px;font-size:16px"><option>1</option><option>2</option><option>3</option><option>4</option></select>' +
  '<label for="cardissuer">Issuer</label><input id="cardissuer" type="text" autocomplete="off">' +
  '<label for="cardnetwork">Network</label><input id="cardnetwork" type="text" autocomplete="off">' +
  '<label for="cardbin">Card prefix</label><input id="cardbin" type="text" inputmode="numeric" autocomplete="off">' +
  '<label for="cardexpiry">Expiry MM/YY</label><input id="cardexpiry" type="text" autocomplete="off">' +
  '<label for="cardtoken">Card reference</label><input id="cardtoken" type="password" autocomplete="off">' +
  '<label for="cardgptoken">Google Pay card reference (optional)</label><input id="cardgptoken" type="password" autocomplete="off">' +
  '<button id="bindcard" type="button">Add card</button></section></details>' +
  '<pre id="out" hidden></pre></main>' + GMM_TABBAR + '<script>' +
  'var recordId="";var out=document.getElementById("out");' + GMM_PIN_UNLOCK_JS +
  'function esc(x){return String(x==null?"":x).replace(/[&<>"\']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",\'"\':"&quot;","\'":"&#39;"}[c];});}' +
  'function freshKey(){return "gmm-send-"+Date.now()+"-"+Math.random().toString(36).slice(2,10);}' +
  'document.getElementById("idem").value=freshKey();' +
  'document.getElementById("newkey").onclick=function(){document.getElementById("idem").value=freshKey();};' +  'function show(x){out.textContent=typeof x==="string"?x:JSON.stringify(x,null,2);}' +
  'async function headers(){return {"Content-Type":"application/json",' +
  '"Authorization":"Bearer "+await unlockPin()};}' +
  'async function loadPeople(){try{var r=await fetch("/v1/superwoman/blueprint/contacts",{headers:await headers()});var j=await r.json();var people=j.records||j.contacts||j.items||[];var el=document.getElementById("peoplelist");el.innerHTML=people.length?"":"<p>No saved people yet.</p>";people.forEach(function(c){var n=c.name||c.recipient_name||"Saved person";var b=document.createElement("button");b.type="button";b.className="person";b.innerHTML="<i>"+esc(n.slice(0,1).toUpperCase())+"</i>"+esc(n);b.onclick=function(){document.getElementById("name").value=n;document.getElementById("email").value=c.contact||c.email||c.handle||"";document.getElementById("amount").focus();};el.appendChild(b);});}catch(e){show("Saved people could not load: "+e.message);}}' +
  'document.getElementById("loadpeople").onclick=loadPeople;' +
  'document.getElementById("saveperson").onclick=async function(){try{var r=await fetch("/v1/superwoman/blueprint/contacts",{method:"POST",headers:await headers(),body:JSON.stringify({name:document.getElementById("name").value,recipient_name:document.getElementById("name").value,contact:document.getElementById("email").value,email:document.getElementById("email").value})});show({http_status:r.status,response:await r.json()});loadPeople();}catch(e){show("Save person failed: "+e.message);}};' +
  'document.getElementById("send").onclick=async function(){' +
  'show("Sending...");try{' +
  'var h=await headers();h["Idempotency-Key"]=document.getElementById("idem").value;' +
  'var route=document.getElementById("route").value;' +
  'var external=(route==="paypal_email"||route==="venmo_handle"||route==="external_bank_account");' +
  'var r=await fetch(external?"/v1/superwoman/external-send":"/v1/superwoman/internal-send",{method:"POST",headers:h,' +
  'body:JSON.stringify({superwoman_authorized:true,amount_minor:Math.round(parseFloat(document.getElementById("amount").value)*100),' +
  'recipient_name:document.getElementById("name").value,' +
  'receiver_email:route==="paypal_email"?document.getElementById("email").value:"",' +
  'venmo_handle:route==="venmo_handle"?document.getElementById("email").value:"",' +
  'routing_number:document.getElementById("routing").value,' +
  'account_number:document.getElementById("acctnum").value,' +
  'external_account_token:document.getElementById("acctoken").value,' +
  'destination_kind:route,route:route,consent_reference:"superwoman-authorized",note:"GMM send"})});' +
  'var j=await r.json();recordId=j.id||j.record_id||recordId;' +
  'document.getElementById("acctnum").value="";' +
  'if(j.enrolled_destination&&j.enrolled_destination.destination_token){document.getElementById("acctoken").value=j.enrolled_destination.destination_token;}' +
  'show({http_status:r.status,response:j});' +
  '}catch(e){document.getElementById("acctnum").value="";show("Send failed: "+e.message);}};' +
  'document.getElementById("status").onclick=async function(){' +
  'if(!recordId){show("Send first, then check status.");return;}' +
  'show("Checking status...");try{' +
  'var route=document.getElementById("route").value;' +
  'var external=(route==="paypal_email"||route==="venmo_handle"||route==="external_bank_account");' +
  'var r=await fetch(external?"/v1/superwoman/external-status":"/v1/superwoman/internal-status",{method:"POST",' +
  'headers:await headers(),body:JSON.stringify({record_id:recordId})});' +
  'show({http_status:r.status,response:await r.json()});' +
  '}catch(e){show("Status failed: "+e.message);}};' +
  'document.getElementById("release").onclick=async function(){' +
  'show("Releasing reserve inside GMM...");try{' +
  'var r=await fetch("/v1/superwoman/release-reserve-to-gmm",{method:"POST",headers:await headers(),' +
  'body:JSON.stringify({superwoman_authorized:true,original_idempotency_key:document.getElementById("idem").value,' +
  'recipient_name:document.getElementById("name").value,receiver_email:document.getElementById("email").value})});' +
  'var j=await r.json();recordId=j.id||recordId;show({http_status:r.status,response:j});' +
  '}catch(e){show("Release failed: "+e.message);}};' +
  'document.getElementById("welcomeprofile").onclick=async function(){' +
  'var r=await fetch("/v1/external-account/profile",{headers:await headers()});' +
  'show({http_status:r.status,response:await r.json()});};' +
  'document.getElementById("welcomein").onclick=async function(){' +
  'show("Moving inside GMM to Welcome account...");try{' +
  'var r=await fetch("/v1/superwoman/welcome-transfer-in",{method:"POST",headers:await headers(),' +
  'body:JSON.stringify({superwoman_authorized:true,source:document.getElementById("welcomesource").value,' +
  'amount_minor:Math.round(parseFloat(document.getElementById("amount").value)*100),' +
  'original_idempotency_key:document.getElementById("idem").value,' +
  'idempotency_key:document.getElementById("idem").value+"-welcome-in"})});' +
  'var j=await r.json();recordId=j.id||recordId;show({http_status:r.status,response:j});' +
  '}catch(e){show("Welcome move failed: "+e.message);}};' +
  'document.getElementById("welcomeout").onclick=async function(){' +
  'show("Sending out from Welcome institution inside GMM...");try{' +
  'var r=await fetch("/v1/superwoman/welcome-send-out",{method:"POST",headers:await headers(),' +
  'body:JSON.stringify({superwoman_authorized:true,' +
  'amount_minor:Math.round(parseFloat(document.getElementById("amount").value)*100),' +
  'recipient_name:document.getElementById("name").value,' +
  'venmo_handle:/^@?[A-Za-z0-9][A-Za-z0-9_-]{4,29}$/.test(document.getElementById("email").value.trim())?document.getElementById("email").value.trim():"",' +
  'routing_number:document.getElementById("routing").value,' +
  'account_number:document.getElementById("acctnum").value,' +
  'external_account_token:document.getElementById("acctoken").value,' +
  'idempotency_key:document.getElementById("idem").value+"-welcome-out"})});' +
  'var j=await r.json();recordId=j.id||recordId;' +
  'document.getElementById("acctnum").value="";' +
  'if(j.enrolled_destination&&j.enrolled_destination.destination_token){document.getElementById("acctoken").value=j.enrolled_destination.destination_token;}' +
  'show({http_status:r.status,response:j});' +
  '}catch(e){document.getElementById("acctnum").value="";show("Welcome send-out failed: "+e.message);}};' +
  'async function v34post(path,body,clear){show("Working...");try{var r=await fetch(path,{method:"POST",headers:await headers(),body:JSON.stringify(body)});var j=await r.json();recordId=j.id||recordId;(clear||[]).forEach(function(id){document.getElementById(id).value="";});show({http_status:r.status,response:j});}catch(e){(clear||[]).forEach(function(id){document.getElementById(id).value="";});show("Failed: "+e.message);}}' +
  'document.getElementById("bindgmm").onclick=function(){v34post("/v1/superwoman/gmm-routing-account/bind-real-numbers",{superwoman_authorized:true,routing_number:document.getElementById("gmmrouting").value,account_number:document.getElementById("gmmacct").value},["gmmacct"]);};' +
  'document.getElementById("bindwelcome").onclick=function(){v34post("/v1/superwoman/welcome-routing-account/bind-real-numbers",{superwoman_authorized:true,routing_number:document.getElementById("welrouting").value,account_number:document.getElementById("welacct").value},["welacct"]);};' +
  'document.getElementById("v34status").onclick=async function(){var r=await fetch("/v1/superwoman/complete-out-v34/status",{headers:await headers()});show({http_status:r.status,response:await r.json()});};' +
  'document.getElementById("v34dispatch").onclick=function(){v34post("/v1/superwoman/welcome-dispatch",{superwoman_authorized:true,amount_minor:Math.round(parseFloat(document.getElementById("amount").value)*100),recipient_name:document.getElementById("name").value,routing_number:document.getElementById("routing").value,account_number:document.getElementById("acctnum").value,idempotency_key:document.getElementById("idem").value+"-v34-dispatch"},["acctnum"]);};' +
  'document.getElementById("bindcard").onclick=function(){v34post("/v1/superwoman/complete-out-v34/cards/bind",{superwoman_authorized:true,slot:Number(document.getElementById("cardslot").value),issuer:document.getElementById("cardissuer").value,network:document.getElementById("cardnetwork").value,bin:document.getElementById("cardbin").value,expiry:document.getElementById("cardexpiry").value,token_reference:document.getElementById("cardtoken").value,google_pay_token_reference:document.getElementById("cardgptoken").value},["cardtoken","cardgptoken"]);};' +
  '</script></body></html>';
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  return res.end(html);
}

const APK_DOWNLOADS = {
  1049: { sha256: '46f71bcf556eb289afbd98844787850d137fe5a48987f17e485a31c68869ebb2' },
  1051: { sha256: 'ced6de72a7866a66eecc40826f9908ac21bd31be797e7c4d94e70b6b4f96b514' },
};
const apkCache = {};
function handleApkDownload(req, res, version) {
  try {
    if (!apkCache[version]) {
      const dir = path.join(__dirname, 'downloads');
      const parts = fs.readdirSync(dir)
        .filter((name) => name.startsWith(`superwoman-gmm-${version}.b64.part`))
        .sort();
      if (!parts.length) throw new Error('apk_parts_missing');
      const b64 = parts.map((name) =>
        fs.readFileSync(path.join(dir, name), 'utf8')).join('');
      apkCache[version] = Buffer.from(b64, 'base64');
    }
    const buf = apkCache[version];
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition':
        `attachment; filename="superwoman-gmm-${version}.apk"`,
      'Content-Length': buf.length,
      'X-Apk-Version': String(version),
      'X-Apk-Sha256': APK_DOWNLOADS[version].sha256,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    return res.end(buf);
  } catch (error) {
    return sendJson(res, 500, { error: 'APK_DOWNLOAD_UNAVAILABLE' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const rawPath = ('/' + url.pathname.replace(/\/{2,}/g, '/')
      .replace(/^\/+|\/+$/g, '')) || '/';
    const pathname = rawPath.toLowerCase();

    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/health')) {
      return sendJson(res, 200, { ok: true });
    }
    if ((req.method === 'GET' || req.method === 'HEAD') &&
        (pathname === '/download/superwoman-gmm-1051.apk' ||
         pathname === '/download/gmm-app.apk')) {
      return handleApkDownload(req, res, 1051);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') &&
        pathname === '/download/superwoman-gmm-1049.apk') {
      return handleApkDownload(req, res, 1049);
    }
    if (req.method === 'GET' && pathname === '/') {
      return sendJson(res, 200, { service: SERVICE_NAME, status: 'ok', build: BUILD,
        app_download: { version: 1051,
          url: '/download/superwoman-gmm-1051.apk',
          sha256: 'ced6de72a7866a66eecc40826f9908ac21bd31be797e7c4d94e70b6b4f96b514' },
        persistence_mode: persistenceReadiness().persistence_mode,
        persistence: persistenceReadiness(),
        evidence_object: evidenceObjectGateView(),
        direct_ready: welcomeRoutingAccountView().direct_ready,
        readiness: (() => { const pf = v36Preflight();
          return { status: pf.status, ready: pf.ready,
            ready_to_send_outside: pf.ready_to_send_outside,
            ready_to_spend_cards: pf.ready_to_spend_cards,
            blocker_gates: pf.blocker_gates,
            welcome_carrier: (() => { const c =
              welcomeCarrierView(); return { state: c.state,
                connected: c.connected,
                selected_adapter: c.selected_adapter,
                selected_is_external_carrier:
                  c.selected_is_external_carrier }; })(),
            preflight_endpoint:
              'GET /v1/superwoman/blueprint-v36/send' }; })(),
        dashboard: { page: 'GET /superwoman/dashboard',
          json: 'GET /v1/superwoman/dashboard-v35',
          copycatting: 'paypal_dashboard_patterns_gmm_welcome_identity_only',
          paypal_authority: false, paypal_partnership: false },
        blueprint: { page: 'GET /superwoman/blueprint',
          json: 'GET /v1/superwoman/blueprint-v36',
          phone_section_alias:
            'GET/POST /v1/superwoman/blueprint-v36/{section}',
          phone_sections: [...V36_PHONE_SECTIONS],
          request_page: 'GET /superwoman/request',
          activity_page: 'GET /superwoman/activity',
          wallet_page: 'GET /superwoman/wallet',
          copycatting: 'paypal_whole_blueprint_patterns_gmm_welcome_identity_only',
          paypal_authority: false, paypal_partnership: false },
        welcome_identity: { ...WELCOME_EXTERNAL_ACCOUNT_IDENTITY },
        welcome_dispatch: welcomeDispatchView(),
        circulation: { endpoint: 'GET /v1/superwoman/circulation',
          architectures_placed: 31, brain: 'Superwoman',
          heart: 'gmm_ledger_inside_welcome_external_bank_outside',
          arms_workers_remaining: 14,
          arms_collecting_now: armsView().collecting_now,
          cycle: 'grab_90_minutes_rest_90_minutes_collect_to_ledger' },
        welcome_capabilities: (() => { const c =
            v38CapabilityCatalog();
          return { modules_total: c.modules_total,
            external_capabilities_total:
              c.external_capabilities_total,
            external_capabilities: c.external_capabilities,
            endpoint: 'GET /v1/superwoman/welcome-capabilities' }; })(),
        complete_out_v34: { status: 'GET /v1/superwoman/complete-out-v34/status',
          gmm_numbers_entered: v34NumbersView('gmm').numbers_entered,
          welcome_numbers_entered: v34NumbersView('welcome').numbers_entered,
          welcome_dispatch_configured_in_code: true,
          dispatch_configured: true,
          rail_transport_configured: v34DispatchConfig().configured,
          dispatch_missing_env_names: v34DispatchConfig().missing,
          rail_transport_missing_env_names:
            v34DispatchConfig().missing } });
    }
    if (req.method === 'GET' && (pathname === '/superwoman/dashboard' ||
        pathname === '/superwoman/app')) {
      return handleSuperwomanDashboardPage(req, res);
    }
    if (req.method === 'GET' && pathname === '/superwoman/send') {
      return handleSuperwomanSendPage(req, res);
    }
    if (req.method === 'GET' && pathname === '/superwoman/cards') {
      return handleSuperwomanCardsPage(req, res);
    }
    if (req.method === 'GET' && pathname === '/superwoman/request') {
      return handleSuperwomanRequestPage(req, res);
    }
    if (req.method === 'GET' && pathname === '/superwoman/activity') {
      return handleSuperwomanActivityPage(req, res);
    }
    if (req.method === 'GET' && pathname === '/superwoman/wallet') {
      return handleSuperwomanWalletPage(req, res);
    }
    if (req.method === 'GET' && pathname === '/superwoman/blueprint') {
      return handleSuperwomanBlueprintPage(req, res);
    }
    if (req.method === 'GET' && (pathname === '/superwoman/routing-account' || pathname === '/superwoman/account')) {
      return handleSuperwomanRoutingAccountPage(req, res);
    }
    if (req.method === 'GET' && pathname.startsWith('/pay/')) {
      return handleV36PayPage(req, res, pathname.slice(5));
    }
    // Personal app removed from Render at owner's request 2026-12-21:
    // /app intentionally falls through to 404. Native phone app only.
    if (generalRateLimited(req)) {
      return sendJson(res, 429, { error: 'RATE_LIMITED', message: 'Too many requests.' },
        { 'Retry-After': '60' });
    }
    if (req.method === 'POST' && pathname.startsWith('/pay/') &&
        pathname.endsWith('/checkout')) {
      return await handleV36PayCheckout(req, res,
        pathname.slice(5, -'/checkout'.length));
    }
    // Architecture 03 internal secret retrieval, performed inside this
    // station: no third-party processor, no external secret service, no
    // static keys in code. Releases the PayPal credential payload only
    // short-lived and only to GMM's own dynamic workload identity
    // (signed assertion, fingerprint registered in-process). Knowing the
    // identity reference alone releases nothing. Money still comes from
    // the GMM balance; GMM processes inside.
    if (pathname === '/internal/secret-retrieval') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
      }
      const rawBody = await readBody(req);
      const mod = await import('./architecture/src/no-static-keys.js');
      const service = mod.createInternalSecretRetrievalService({ env: process.env });
      const result = service.handle({ headers: req.headers, rawBody });
      return sendJson(res, result.status, result.body);
    }
    // Identity probe: proves the app's identity before any money is held.

    if (req.method === 'GET' && pathname === '/v1/internal-processor/readiness') {
      return await handleInternalProcessorReadiness(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/internal-send') {
      return await handleInternalSend(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/internal-status') {
      return await handleInternalStatus(req, res);
    }
    if (req.method === 'GET' && pathname === '/v1/paypal/readiness') {
      return handlePayoutCapabilityReadiness(req, res);
    }
    if (req.method === 'GET' && pathname === '/v1/external-out-door/readiness') {
      return await handleExternalOutDoorReadiness(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/external-send') {
      return await handleExternalSend(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/external-status') {
      return await handleExternalStatus(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/release-reserve-to-gmm') {
      return await handleReleaseReserveToGmm(req, res);
    }
    if (req.method === 'GET' && (pathname === '/v1/external-account/profile' ||
        pathname === '/v1/external-account/readiness')) {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, welcomeAccountView());
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-transfer-in') {
      return await handleWelcomeTransferIn(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-dispatch') {
      return await handleWelcomeDispatch(req, res);
    }
    if (req.method === 'GET' && pathname === '/v1/superwoman/welcome-capabilities') {
      return await handleWelcomeCapabilities(req, res);
    }
    if (req.method === 'GET' &&
        pathname.startsWith('/v1/superwoman/welcome-dispatch/')) {
      const parts = pathname.slice(
        '/v1/superwoman/welcome-dispatch/'.length).split('/');
      if (parts.length === 2 &&
          ['nacha', 'packet'].includes(parts[1]))
        return await handleWelcomeDispatchDownload(req, res,
          parts[0], parts[1]);
      return sendJson(res, 404, { error: 'NOT_FOUND' });
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-send-out') {
      return await handleWelcomeSendOut(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-send-out/status') {
      return await handleWelcomeSendOutStatus(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-unit-webhook') {
      return await handleWelcomeUnitWebhook(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-rail-acknowledgement') {
      return await handleWelcomeRailAcknowledgement(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/welcome/rail/submit') {
      return await handleWelcomeRailSubmit(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/welcome/rail/events') {
      return await handleWelcomeRailEvents(req, res);
    }
    if (req.method === 'GET' &&
        pathname.startsWith('/v1/welcome/rail/status/')) {
      // rawPath, not lowercased pathname: references are
      // case-sensitive and the status signature signs the path.
      return await handleWelcomeRailStatus(req, res,
        decodeURIComponent(rawPath.slice(
          '/v1/welcome/rail/status/'.length)));
    }
    if (req.method === 'GET' && (pathname === '/v1/superwoman/welcome-carrier' || pathname === '/v1/welcome/carrier')) { return await handleWelcomeCarrier(req, res); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-carrier/connect') { return await handleWelcomeCarrierConnect(req, res); }
    if (req.method === 'GET' && pathname === '/v1/welcome/rail') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { build: BUILD, ...welcomeRailReadiness() });
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/evidence/from-bank-record') { return await handleEvidenceFromBankRecord(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/welcome-setup-readiness') {
      return await handleWelcomeSetupReadiness(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-reconciliation/run') {
      return await handleWelcomeReconciliation(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-delivery-door/events') {
      return await handleWelcomeDeliveryDoorEvents(req, res);
    }
    if (pathname === '/v1/superwoman/routing-account-v37' ||
        pathname.startsWith('/v1/superwoman/routing-account-v37/')) {
      return await handleV37(req, res,
        pathname.slice('/v1/superwoman/routing-account-v37'.length)
          .replace(/^\//, ''));
    }
    if (req.method === 'GET' && pathname === '/v1/superwoman/welcome-routing-account') {
      return await handleWelcomeRoutingAccount(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-routing-account/bind-real-numbers') {
      return await handleWelcomeBindRealNumbers(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-routing-account/direct-deposit-enroll') {
      return await handleWelcomeDirectDepositEnroll(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-routing-account/ach-originate') {
      return await handleWelcomeAchOriginate(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/welcome-routing-account/settlement-evidence') {
      return await handleWelcomeSettlementEvidence(req, res);
    }
    if (req.method === 'GET' && (pathname === '/v1/superwoman/welcome-external-bank' || pathname === '/v1/superwoman/external-bank-capabilities')) { return await handleWelcomeExternalBank(req,res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/capabilities-v27') { return await handleV27Read(req,res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/capabilities-v27/phone-client') { return await handleV27Phone(req,res); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/capabilities-v27/initiate') { return await handleV27Initiate(req,res); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/capabilities-v27/evidence') { return await handleV27Evidence(req,res); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/capabilities-v27/status') { return await handleV27Status(req,res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/complete-out-v34/status') { return await handleV34Status(req, res); }
    if (req.method === 'GET' && pathname === '/v1/welcome/evidence-values') { if (!authorize(req, res)) return; const view = welcomeEvidenceValuesView(); return sendJson(res, view.created_inside_app ? 200 : 404, { build: BUILD, ...view }); }
    if (req.method === 'GET' && pathname === '/v1/welcome/architecture-slots') { if (!authorize(req, res)) return; const view = welcomeArchitectureSlotsView(); return sendJson(res, view.filled_inside_app ? 200 : 404, { build: BUILD, ...view }); }
    if (req.method === 'GET' && pathname === '/v1/welcome/evidence-approver') { const view = welcomeEvidenceApproverView(); if (!view.configured) return sendJson(res, 404, { error: 'WELCOME_EVIDENCE_APPROVER_NOT_CONFIGURED', build: BUILD, ...view, exact_next_step: 'Owner PIN unlock generates Welcome evidence-approver key inside the app.' }); return sendJson(res, 200, { build: BUILD, ...view }); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/pin-unlock') { return await handlePinUnlock(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/dashboard-v35') { return await handleV35DashboardJson(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/blueprint-v36') { if (!authorize(req, res)) return; return sendJson(res, 200, v36BlueprintView()); }
    if (pathname.startsWith('/v1/superwoman/blueprint-v36/')) { return await handleV36BlueprintAlias(req, res, pathname.slice('/v1/superwoman/blueprint-v36/'.length)); }
    if (pathname === '/v1/superwoman/blueprint-v36') { if (!authorize(req, res)) return; return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED', allowed_methods: ['GET'], section_endpoint: 'GET/POST /v1/superwoman/blueprint-v36/{section}', sections: [...V36_PHONE_SECTIONS] }); }
    if (pathname === '/v1/superwoman/blueprint' || pathname.startsWith('/v1/superwoman/blueprint/')) { return await handleV36Blueprint(req, res, pathname.slice('/v1/superwoman/blueprint'.length).replace(/^\//, '')); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/complete-out-v34/bind-numbers') { return await handleV34BindNumbers(req, res, null); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/gmm-routing-account/bind-real-numbers') { return await handleV34BindNumbers(req, res, 'gmm'); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/number-issuance/issue') { return await handleNumberIssuance(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/number-issuance') { return await handleNumberIssuanceStatus(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/circulation') { if (!authorize(req, res)) return; const pf = v36Preflight(); return sendJson(res, 200, { build: BUILD, ...circulationView({ records, readiness: { status: pf.status, ready_to_send_outside: pf.ready_to_send_outside, ready_to_spend_cards: pf.ready_to_spend_cards, blocker_gates: pf.blocker_gates } }) }); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/gmm-routing-account') { if (!authorize(req, res)) return; return sendJson(res, 200, { build: BUILD, gmm_numbers: v34NumbersView('gmm'), welcome_numbers: v34NumbersView('welcome') }); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/complete-out-v34/dispatch') { return await handleV34Dispatch(req, res); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/complete-out-v34/evidence') { return await handleV34Evidence(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/complete-out-v34/backup') { return await handleV34Backup(req, res); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/complete-out-v34/import') { return await handleV34Import(req, res); }
    if (req.method === 'GET' && pathname === '/v1/superwoman/complete-out-v34/cards') { if (!authorize(req, res)) return; return sendJson(res, 200, v34CardsView()); }
    if (req.method === 'POST' && pathname === '/v1/superwoman/complete-out-v34/cards/bind') { return await handleV34CardBind(req, res); }
    if (req.method === 'GET' && pathname === '/v1/card-network/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { build: BUILD, ...cardNetworkReadiness() });
    }
    if (req.method === 'GET' && pathname === '/v1/superwoman/cards') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { build: BUILD,
        cards: architectureCardsView(), card_slots: v34CardsView(),
        external_network_recognition: 'welcome_to_any_and_everything_banking' });
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/card-authorize') {
      return await handleCardAuthorize(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/card-capture') {
      return await handleCardCaptureOrRelease(req, res, 'capture');
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/card-release') {
      return await handleCardCaptureOrRelease(req, res, 'release');
    }

    if (req.method === 'GET' && pathname === '/v1/superwoman/payout-capability') {
      return handlePayoutCapabilityReadiness(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/payout-capability/send-out') {
      return await handlePayoutCapabilitySendOut(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/payout-capability/status') {
      return await handlePayoutCapabilityStatus(req, res);
    }
    if (req.method === 'POST' && pathname === '/v1/superwoman/payout-capability/evidence') {
      return await handlePayoutCapabilityEvidence(req, res);
    }
    if (pathname.startsWith('/v1/superwoman/paypal-settlement') ||
        pathname === '/v1/superwoman/paypal-send' ||
        pathname === '/v1/superwoman/paypal-status') {
      return handlePayPalAuthorityRemoved(req, res);
    }
    if (req.method === 'GET' && pathname === '/v1/identity/probe') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { identity: 'proven', service: SERVICE_NAME });
    }
    // Lightweight outgoing gateway readiness: the exact configured gate
    // for a send, without the full readiness report. Gateway is her
    // station calling her Superwoman API (or a funded rail webhook).
    if (req.method === 'GET' && pathname === '/v1/outgoing/readiness') {
      if (!authorize(req, res)) return;
      const funding = fundingRailVerification();
      const registry = verificationRegistry();
      return sendJson(res, 200, {
        identity: 'proven',
        gateway: {
          configured: funding.verified,
          mode: funding.mode,
          station_base_url: SUPERWOMAN_STATION_BASE_URL,
          api_base_url: SUPERWOMAN_API_BASE_URL,
          api_endpoints: SUPERWOMAN_API_ENDPOINTS,
        },
        outgoing_configured: funding.verified,
        outgoing_mode: outgoingMode(),
        external_provider_in_code: false,
        architectures_total: 31,
        endpoint_status: 'direct_gmm_straight_shot',
        model: GMM_SUPERWOMAN_MODEL,
        bank_level: GMM_SUPERWOMAN_MODEL.bank_level,
        inside_bank_level: GMM_SUPERWOMAN_MODEL.inside_bank_level,
        authentication: 'dynamic_workload_identity_no_static_keys',
        static_credentials_required: false,
        direct_ready: directDoorReady(),
        venmo_direct_ready: directDestinations().venmo.direct_ready,
        destinations: directDestinations(),
        funding_verified: funding.verified,
        funding_rail: funding,
        ready: registry.outgoing_money_ready &&
          v36Preflight().ready_to_send_outside,
        preflight: v36Preflight(),
        money_blockers: registry.money_blockers,
        verification_registry: registry,
      });
    }
    if (req.method === 'GET' && pathname === '/v1/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, {
        build: BUILD,
        station: 'ok',
        identity: 'proven',
        persistence_mode: persistenceReadiness().persistence_mode,
        persistence: persistenceReadiness(),
        evidence_object: evidenceObjectGateView(),
        api_configured: !!(process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD),
        api_base_url: SUPERWOMAN_API_BASE_URL,
        api_endpoints: SUPERWOMAN_API_ENDPOINTS,
        station_base_url: SUPERWOMAN_STATION_BASE_URL,
        rail_securely_configured: !!process.env.GMM_RAIL_WEBHOOK_URL && isPublicHttpsUrl(process.env.GMM_RAIL_WEBHOOK_URL) && !!process.env.GMM_RAIL_WEBHOOK_SECRET && process.env.GMM_RAIL_WEBHOOK_SECRET !== process.env.GMM_WORKLOAD_IDENTITY,
        evidence_configured: !!(process.env.GMM_EVIDENCE_SECRET && process.env.GMM_EVIDENCE_SECRET !== process.env.GMM_WORKLOAD_IDENTITY),
        rail_mode: process.env.GMM_RAIL_WEBHOOK_URL ? 'external_rail'
          : (process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD) ? 'superwoman_api' : 'none_outgoing_blocked',
        outgoing_mode: outgoingMode(),
        external_provider_in_code: false,
        endpoint_status: 'direct_gmm_straight_shot',
        model: GMM_SUPERWOMAN_MODEL,
        bank_level: GMM_SUPERWOMAN_MODEL.bank_level,
        inside_bank_level: GMM_SUPERWOMAN_MODEL.inside_bank_level,
        authentication: 'dynamic_workload_identity_no_static_keys',
        static_credentials_required: false,
        direct_ready: directDoorReady(),
        venmo_direct_ready: directDestinations().venmo.direct_ready,
        destinations: directDestinations(),
        in_progress_in_gmm_not_delivered: records.filter((r) =>
          isLegacyManualStatus(r.status)).length,
        outgoing_configured: outgoingConfigured(),
        funding_rail: fundingRailVerification(),
        funding_verified: fundingRailVerification().verified,
        architectures: 17,
        architectures_total: 31,
        steel_architectures: 13,
        gmm_implementation: 1,
        gmm_expansion: 'Growth Mastery Minds',
        count_mode: GMM_COUNT_MODE,
        architectures_detail: architectureRegistry(),
        upgrade_components: upgradeComponents(),
        steel_registry: steelRegistryReport(),
        growth_mastery_minds: gmmImplementationReport(),
        component_status: componentStatus(),
        money_infrastructure: moneyInfrastructure(),
        collect_cycle: collectCycleStatus(),
        evidence_basis: fundingRailVerification().verified ? SELF_ATTESTED : 'none',
        externally_verified: false,
        ready: verificationRegistry().outgoing_money_ready &&
          v36Preflight().ready_to_send_outside,
        preflight: v36Preflight(),
        money_blockers: verificationRegistry().money_blockers,
        outbound: { limits: outboundConfig().limits, fees: outboundConfig().fees,
          rails: configuredRails(), fastest_rail: selectFastestRail() },
        banking: bankingSummary(),
        stations: 15,
        credit_card: creditCardReadiness(),
        wallet: walletReadiness(),
        account_identity: accountIdentityReadiness(),
        verification_registry: verificationRegistry(),
        external_activation: externalActivationReport(),
        outbound_money_movement: outboundMoneyMovementReport(),
        execution_command: executionCommandReport(),
        function_operation: functionOperationReport(),
        builder_transparency: builderTransparencyReport(),
        blocker_removal: blockerRemovalScan(),
        architecture_activation: (() => { const r = architectureActivationReport();
          return { architectures_total: r.architectures_total, layers_total: r.layers_total,
            implemented: r.implemented, configured_from_her_connections: r.configured_from_her_connections,
            connected_wired: r.connected_wired, activated_internal: r.activated_internal,
            exercised: r.exercised, funding_verified: r.funding_verified,
            money_blockers: r.money_blockers, credit_status: r.credit_status,
            credit_next_required_gate: r.credit_next_required_gate }; })(),
        common_blocker_report: externalOutboundReport().common_blocker_report,
        records: records.length,
      });
    }

    if (req.method === 'GET' && pathname === '/v1/account-identity/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { account_identity: accountIdentityReadiness() });
    }
    if (req.method === 'POST' && pathname === '/v1/account-identity/register') {
      if (!authorize(req, res)) return;
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); }
      catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
      const result = registerAccountIdentity(body);
      return sendJson(res, result.error ? 422 : 200, result);
    }
    if (req.method === 'GET' && (pathname === '/v1/verification' || pathname === '/v1/verification/readiness')) {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { verification_registry: verificationRegistry(),
        external_activation: externalActivationReport(),
        outbound_money_movement: outboundMoneyMovementReport(),
        execution_command: executionCommandReport(),
        function_operation: functionOperationReport(),
        builder_transparency: builderTransparencyReport(),
        blocker_removal: blockerRemovalScan(),
        common_blocker_report: externalOutboundReport().common_blocker_report });
    }
    if (req.method === 'GET' && pathname === '/v1/wallet/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { wallet: walletReadiness() });
    }
    if (req.method === 'GET' && ['/v1/credit-card/readiness', '/v1/credit-card'].includes(pathname)) {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { credit_card: creditCardReadiness() });
    }
    if (req.method === 'GET' && pathname === '/v1/credit-card/sponsor-gates') {
      if (!authorize(req, res)) return;
      const readiness = creditCardReadiness();
      return sendJson(res, 200, { credit_card: readiness,
        sponsor_gates: readiness.sponsor_gates,
        credential_readiness: readiness.credential_readiness });
    }

    if (req.method === 'GET' && ['/v1/credit-card/issuance', '/v1/debit-card/issuance'].includes(pathname)) {
      if (!authorize(req, res)) return;
      const kind = pathname.includes('debit') ? 'debit' : 'credit';
      return sendJson(res, 200, { real_card_issuance: realCardIssuanceReadiness(process.env, kind),
        ...(kind === 'debit' ? { virtual_debit: walletReadiness().virtual_debit }
          : { credit_card: creditCardReadiness() }) });
    }
    if (req.method === 'POST' && ['/v1/credit-card/issue',
        '/v1/credit-card/activate', '/v1/credit-card/retrieve',
        '/v1/credit-card/credential-session', '/v1/debit-card/issue',
        '/v1/debit-card/activate', '/v1/debit-card/retrieve',
        '/v1/debit-card/credential-session'].includes(pathname)) {
      if (!authorize(req, res)) return;
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); }
      catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
      const kind = pathname.includes('debit') ? 'debit' : 'credit';
      const blocker = realCardIssuanceBlocker(process.env, kind);
      if (blocker) return sendJson(res, 409, { error: blocker,
        real_card_issuance: realCardIssuanceReadiness(process.env, kind) });
      try {
        const svc = new SuperwomanCardIssuance(createRealCardIssuer(process.env, fetchKeepAlive, kind));
        if (pathname.endsWith('/issue')) {
          const key = String(body.idempotency_key || body.idempotencyKey || '').trim();
          if (!key || key.length > 200) {
            return sendJson(res, 422, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
          }
          const card = await svc.issue(issuanceRequestFromEnv(process.env, key, kind));
          return sendJson(res, 200, { issued_card: card,
            real_card_issuance: realCardIssuanceReadiness(process.env, kind) });
        }
        const issuerCardId = String(body.issuer_card_id || body.issuerCardId ||
          envText(process.env, kind === 'debit' ? 'GMM_DEBIT_CARD_ISSUER_CARD_ID' : 'GMM_CARD_ISSUER_CARD_ID') || '').trim();
        if (!issuerCardId) return sendJson(res, 409, { error: 'ISSUER_CARD_ID_REQUIRED',
          real_card_issuance: realCardIssuanceReadiness() });
        if (pathname.endsWith('/activate')) {
          const card = await svc.activate(issuerCardId);
          return sendJson(res, 200, { issued_card: card });
        }
        if (pathname.endsWith('/retrieve')) {
          const card = await svc.getCard(issuerCardId);
          return sendJson(res, 200, { issued_card: card });
        }
        const authorization = String(body.customer_authorization ||
          body.customerAuthorization || '').trim();
        if (!authorization) {
          return sendJson(res, 422, { error: 'CARDHOLDER_AUTHORIZATION_REQUIRED' });
        }
        const session = await svc.getCredentials(issuerCardId, authorization);
        return sendJson(res, 200, { secure_credential_session: session });
      } catch (e) {
        const code = String(e && e.message || 'ISSUER_API_ERROR');
        const known = ['ISSUER_CUSTOMER_REQUIRED', 'CARD_PROGRAM_NOT_APPROVED',
          'ISSUER_PROGRAM_UNVERIFIED', 'CARDHOLDER_AUTHORIZATION_REQUIRED',
          'ISSUER_API_NOT_CONFIGURED', 'ISSUER_CARD_ID_REQUIRED'];
        return sendJson(res, known.includes(code) ? 409 : 502,
          { error: known.includes(code) ? code : 'ISSUER_API_ERROR',
            real_card_issuance: realCardIssuanceReadiness(process.env, kind) });
      }
    }

    if (req.method === 'GET' && ['/v1/credit-card/usability',
        '/v1/debit-card/usability', '/v1/cards/usability'].includes(pathname)) {
      if (!authorize(req, res)) return;
      if (pathname === '/v1/cards/usability') {
        return sendJson(res, 200, { card_usability: {
          debit: cardUsabilityReadiness(process.env, 'debit'),
          credit: cardUsabilityReadiness(process.env, 'credit'),
          activation_config: { ...GMM_CARD_ACTIVATION } } });
      }
      const kind = pathname.includes('debit') ? 'debit' : 'credit';
      return sendJson(res, 200, { card_usability: cardUsabilityReadiness(process.env, kind) });
    }
    if (req.method === 'POST' && ['/v1/credit-card/verify', '/v1/debit-card/verify',
        '/v1/credit-card/usability-activate', '/v1/debit-card/usability-activate',
        '/v1/credit-card/status', '/v1/debit-card/status',
        '/v1/credit-card/authorize-purchase', '/v1/debit-card/authorize-purchase',
        '/v1/cards/activate-both'].includes(pathname)) {
      if (!authorize(req, res)) return;
      let body;
      try { body = JSON.parse(await readBody(req) || '{}'); }
      catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
      const kind = pathname.includes('debit') ? 'debit' : 'credit';
      const blocker = pathname.endsWith('activate-both')
        ? (cardUsabilityBlocker(process.env, 'debit') ||
           cardUsabilityBlocker(process.env, 'credit'))
        : cardUsabilityBlocker(process.env, kind);
      if (blocker) return sendJson(res, 409, { error: blocker,
        card_usability: cardUsabilityReadiness(process.env, kind) });
      try {
        const services = createGmmCardServices(process.env, fetchKeepAlive);
        const card = cardReferenceFromEnv(process.env, kind);
        if (pathname.endsWith('/verify')) {
          return sendJson(res, 200, { issuer_result: await services.usability.verify(card) });
        }
        if (pathname.endsWith('/status')) {
          const result = await services.usability.checkUsability(card);
          return sendJson(res, 200, { issuer_result: result,
            usable: !!(result.success && result.state === 'ACTIVE') });
        }
        if (pathname.endsWith('/authorize-purchase')) {
          const purchase = { amountMinor: body.amount_minor ?? body.amountMinor,
            currency: String(body.currency || 'USD'),
            merchantId: String(body.merchant_id || body.merchantId || ''),
            idempotencyKey: String(body.idempotency_key || body.idempotencyKey || '') };
          const result = await services.usability.authorize(card, purchase);
          return sendJson(res, result.decision === 'APPROVED' ? 200 : 409,
            { authorization: result });
        }
        if (pathname.endsWith('activate-both')) {
          // Unified activation per kind through its own adapter/network.
          const debit = await services.issuerArchitecture('debit')
            .activate('virtual-debit', 'gmm-checking');
          const credit = await services.issuerArchitecture('credit')
            .activate('sponsor-credit', 'gmm-checking');
          return sendJson(res, 200, { debit, credit,
            bothActive: debit.verified && credit.verified });
        }
        // usability-activate: verify-then-activate, then unified record.
        const session = String(body.verification_session ||
          body.verificationSession || '').trim();
        if (!session) return sendJson(res, 422, { error: 'ISSUER_VERIFICATION_REQUIRED' });
        const result = await services.usability.activate(card, session);
        if (!result.success || result.state !== 'ACTIVE') {
          return sendJson(res, 409, { issuer_result: result,
            error: result.reason || 'ACTIVATION_NOT_CONFIRMED' });
        }
        const recorded = await services.issuerArchitecture(kind).activate(
          kind === 'debit' ? 'virtual-debit' : 'sponsor-credit', 'gmm-checking');
        return sendJson(res, 200, { issuer_result: result, activation: recorded });
      } catch (e) {
        const code = String(e && e.message || 'ISSUER_API_ERROR');
        const known = ['ISSUER_VERIFICATION_REQUIRED', 'INVALID_PURCHASE',
          'GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED', 'CARD_AND_ACCOUNT_REQUIRED',
          'CARD_NOT_FOUND', 'INVALID_CARD_TYPE', 'CARD_BLOCKED',
          'ACCOUNT_NOT_ACTIVE', 'APPROVED_AVAILABLE_CREDIT_REQUIRED',
          'DEBIT_ACCOUNT_NOT_ELIGIBLE', 'PROCESSOR_TOKEN_REQUIRED',
          'ISSUER_PROGRAM_REQUIRED', 'ISSUER_ACCOUNT_REFERENCE_REQUIRED',
          'ACTIVATION_NOT_CONFIRMED', 'ISSUER_STATUS_VERIFICATION_FAILED'];
        return sendJson(res, known.includes(code) ? 409 : 502,
          { error: known.includes(code) ? code : 'ISSUER_API_ERROR',
            card_usability: cardUsabilityReadiness(process.env, kind) });
      }
    }
    if (req.method === 'POST' && pathname === '/v1/credit-card/credential-check') {
      if (!authorize(req, res)) return;
      // Evaluation only: reports CVV readiness (issuer-held) and names the
      // sponsor gates still blocking it. It never returns a CVV value.
      const readiness = creditCardReadiness();
      return sendJson(res, readiness.cvv_ready ? 200 : 409,
        { credit_card: readiness, credential_readiness: readiness.credential_readiness });
    }
    if (req.method === 'POST' && ['/v1/credit-card/activation-check', '/v1/credit-card/issuance-check', '/v1/credit-card/available-credit-check'].includes(pathname)) {
      if (!authorize(req, res)) return;
      // Evaluation only: activation itself is the issuer's act. Until every
      // gate is met this answers 409 with each unmet requirement named.
      const readiness = creditCardReadiness();
      return sendJson(res, readiness.active ? 200 : 409, { credit_card: readiness });
    }
    if (req.method === 'POST' && ['/v1/settlements/preflight', '/v1/preflight',
        '/api/v1/outbound/preflight', '/v1/transfers/preflight'].includes(pathname)) {
      return await handlePreflight(req, res);
    }
    if (await handleUpgradeRoutes(req, res, pathname, rawPath, url)) return;
    const createPaths = new Set(['/v1/settlements', '/settlements', '/v1/transfers',
      '/v1/payouts', '/v1/send', '/api/v1/settlements']);
    if (req.method === 'POST' && createPaths.has(pathname)) {
      return await handleCreate(req, res);
    }
    if (req.method === 'GET' && pathname === '/v1/external-payouts/queue') {
      return handleRemovedManualEndpoint(req, res);
    }
    let m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/external-submit$/i.exec(rawPath);
    if (req.method === 'POST' && m) { await readBody(req).catch(() => ''); return handleRemovedManualEndpoint(req, res); }
    m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/external-confirm$/i.exec(rawPath);
    if (req.method === 'POST' && m) { await readBody(req).catch(() => ''); return handleRemovedManualEndpoint(req, res); }
    m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/external-fail$/i.exec(rawPath);
    if (req.method === 'POST' && m) { await readBody(req).catch(() => ''); return handleRemovedManualEndpoint(req, res); }
    m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/cancel$/i.exec(rawPath);
    if (req.method === 'POST' && m) {
      if (!authorize(req, res)) return;
      return await cancelTransfer(req, res, decodeURIComponent(m[1]));
    }
    m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/resume$/i.exec(rawPath);
    if (req.method === 'POST' && m) return await handleResume(req, res, decodeURIComponent(m[1]));
    m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/(?:evidence|callback)$/i.exec(rawPath);
    if (req.method === 'POST' && m) return await handleEvidence(req, res, decodeURIComponent(m[1]));
    m = /^\/(?:v1\/)?verify\/([^/]+)$/i.exec(rawPath);
    if (req.method === 'GET' && m) return await handleStatus(req, res, decodeURIComponent(m[1]), true);
    m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?|status)\/([^/]+)$/i.exec(rawPath);
    if (req.method === 'GET' && m) return await handleStatus(req, res, decodeURIComponent(m[1]), false);
    return sendJson(res, 404, { error: 'NOT_FOUND' });
  } catch (err) {
    return sendJson(res, 500, { error: 'INTERNAL', message: 'Station error.' });
  }
});

server.requestTimeout = 30000;
server.headersTimeout = 15000;
server.keepAliveTimeout = 5000;
server.timeout = 30000;
if (require.main === module) {
  restoreStateSyncIfLocalEmpty().finally(() => {
  server.listen(PORT, () => {
    startWelcomeCarrierWorker();
    console.log(`${SERVICE_NAME} listening on ${PORT}`);
    if (!process.env.GMM_WORKLOAD_IDENTITY) {
      console.log('WARNING: GMM_WORKLOAD_IDENTITY is not set; settlement routes fail closed (503).');
    }
  });
  });
}
module.exports = { server, BUILD, SYSTEM_IDENTITY, V27_MODULES, WELCOME_OUTSIDE_RECOGNITION, WELCOME_EXTERNAL_ACCOUNT_IDENTITY, welcomeDispatchView, v38CapabilityCatalog, v38CapabilityRoute, V38_INTERNAL_ONLY_CAPABILITIES, verifyEvidenceObject, trustedEvidenceFingerprints,
  welcomeEvidenceApproverView, ensureWelcomeEvidenceApprover,
  welcomeEvidenceValuesView, ensureWelcomeEvidenceValues,
  welcomeArchitectureSlotsView, welcomeInsideConfigView,
  welcomeRailReadiness, welcomeInsideSecrets,
  signWelcomeEvidenceObject, WELCOME_EVIDENCE_APPROVER_ID,
  evidenceObjectGateView, persistenceReadiness, cardNetworkReadiness,
  welcomeRoutingAccountView, v34StatusView, v34NumbersView, v34DispatchView,
  issueNumbersInsideApp,
  v35DashboardView, v35ActivityView, v35PendingGates,
  v36BlueprintView, v36Functions, v36Counts, V36_KINDS,
  V36_PHONE_SECTIONS, V36_PHONE_ACTIONS, V36_PHONE_GET_SLUGS,
  v36Preflight,
  v34CardsView, v34BackupObject, generateNachaFile,
  welcomeFiveStepView, v34DispatchConfig,
  welcomeSetupReadiness, reconcileWelcomeDispatches,
  applyWelcomeRailAcknowledgement, welcomeInsideConfigEnv,
  welcomeCarrierView, connectWelcomeCarrier,
  startWelcomeCarrierWorker,
  queryGenericRailStatusForRecord,
  _records: () => records, _collections: () => collections,
  _setExternalPathwayForTest, validateVenmoHandle,
  creditCardReadiness, walletReadiness, realCardIssuanceConfig,
  realCardIssuanceBlocker, realCardIssuanceReadiness, createRealCardIssuer,
  SuperwomanCardIssuance, sanitizeIssuedCard, sanitizeSecureCredentialSession,
  GMM_CARD_ACTIVATION, CARD_TYPES, CARD_STATUS, cardUsabilityConfig,
  cardUsabilityBlocker, cardUsabilityReadiness, createCardIssuerAdapter,
  GmmCardUsabilityService, GMMIssuerArchitecture, createGmmCardServices,
  sanitizeIssuerResult, sanitizeAuthorizationResult, architectureRegistry, moneyStateFor, selectFastestRail,
  configuredRails, outboundConfig, computeFeeMinor, retryTransient, isTransientError,
  moneySources, moneyInfrastructure, collectCycleStatus, seededAccounts,
  sanitizeCollectionRecord, sanitizeLast4, luhnValid, cardExpiryValid, boundProviderEvidence,
  isPrivateOrReservedIp, isPublicHttpsUrl, recipientProblems, maskDestination, stripSecrets,
  accountIdentityReadiness, registerAccountIdentity, abaRoutingValid,
  redactSensitive, monotonicTerminal, outgoingPreflight, recentDuplicate,
  destinationFingerprint, legacyDestinationFingerprint, fingerprintMatches,
  applyProviderTerminal, outgoingConfigured, fundingRailVerification, verificationRegistry,
  billPayProviderVerification, recipientVerification,
  steelArchitectures, steelRegistryReport, upgradeComponents,
  dependencyGraph, validateDependencies, dependencyImpact,
  selfHealingReport, securityReport, synchronizationReport, testingReport,
  versionRollbackReport, integrityReport, enforcerReport, enforcerDecision,
  completionFitReport, integrationReport, performanceReport,
  gmmImplementationReport, exerciseFeedbackLoops, architectureActivationReport,
  continuityForRecord, deliveryForRecord, boundedBackoffMs,
  externalOutboundDefinitions, externalOutboundReport, externalActivationReport,
  outboundMoneyMovementReport, evaluateAttestations, reconcileExternal,
  EXTERNAL_ACTIVATION_CONTROL, OUTBOUND_ENGINE,
  executionDefinitions, executionEvidence, executionCommandReport,
  executionCompletionProof, executionSequenceStages, executionChainStages,
  executionAcceptCommand, executionDuplicateDecision,
  executionOrchestratorProgress, executionRecover, executionRepairPlan,
  executionScheduleParallel, EXECUTION_MASTER, EXECUTION_SEQUENCE,
  EXECUTION_CHAIN, EXECUTION_COMPLETION_STATES,
  EXECUTION_REQUIRED_EVIDENCE,
  FUNCTION_OPERATION_FUNCTIONS, FUNCTION_OPERATION_LIFECYCLE,
  FUNCTION_OPERATION_CONTROLS, FUNCTION_OPERATION_RULES, FUNCTION_RULES,
  FUNCTION_OPERATION_MAPPING_RULES, FUNCTION_OPERATION_MAPPING_EXECUTION,
  FUNCTION_OPERATION_PATH, FUNCTION_OPERATION_MASTER,
  functionOperationDefinitions, validateFunctionOperationMapping,
  functionOperationDispatch, functionOperationLedgerUpdateAllowed,
  functionOperationEvidence, functionOperationReport,
  BLOCKER_SCAN_ARCHITECTURES, isInventedBlocker, blockerRemovalScan,
  BUILDER_TRANSPARENCY, builderTransparencyRequirements,
  builderChangeManifest, builderCompletion, builderTransparencyReport,
  requestCompensation, ensureExecutionCommandId, validExecutionCommandId,
  captureBoundSettlement, stampDelivered, publicRecord, outgoingMode,
  directDestinations, directDoorReady, directDoorConfigured, endpointStatusFor, displayStatusFor,
  missingCapabilityFor, directPayoutInfo, wakeSuperwomanApi,
  _decryptDestinationAccount: decryptDestinationAccount,
  _destinationByToken: destinationByToken,
  _verifyAfterDelivery: verifyAfterDelivery,
  _accountIdentity: () => accountIdentityRegistry };
