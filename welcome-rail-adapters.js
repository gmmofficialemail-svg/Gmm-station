'use strict';
/*
 * Welcome rail adapters (v38 audit follow-up).
 *
 * GMM inside -> Welcome to Any and Everything Banking (outside
 * recognition / third party / external bank in the pathway out, dispatch authority; not a designated bank, not interface-only)
 * -> destination. This module is ONLY the submission transport from
 * Welcome to a real rail. It never claims delivery: `submitted`
 * requires a bound acknowledgement (see validateRailAck), and
 * destination credit / settled still requires bound destination
 * evidence elsewhere. Unit, PayPal and Stripe are replaced by
 * GMM architecture slots (map slot 02 No payment processor; slots
 * 08-14, 29, 30): their adapters are not selectable and never
 * submit. Venmo is a recipient destination only, reached by ACH
 * to the recipient's direct-deposit numbers, never a processor.
 *
 * No secret values are returned by any view function: env NAMES and
 * missing-name lists only. Full account numbers appear only in the
 * in-memory submission body built for the configured rail endpoint.
 */
const crypto = require('node:crypto');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ADAPTER_IDS = Object.freeze([
  'manual_nacha_download',
  'unit_ach',
  'ach_nacha_https',
  'ach_nacha_sftp',
  'generic_bank_api',
  'venmo_ach_direct_deposit',
  'rtp_https',
  'fednow_https',
  'wire_https',
  'paypal_capability_only',
]);

// Replaced by architecture slots: kept in the registry only so
// legacy records/config are recognized and fail closed. They are
// never selectable as the outgoing route (see selectAdapterId).
const REPLACED_BY_ARCHITECTURE_ADAPTERS = Object.freeze([
  'unit_ach', 'paypal_capability_only']);
const SELECTABLE_ADAPTER_IDS = Object.freeze(ADAPTER_IDS.filter(
  (id) => !REPLACED_BY_ARCHITECTURE_ADAPTERS.includes(id)));

// Legacy Unit env names, recognized only to report them as
// replaced-by-architecture; they no longer select or configure
// an outgoing route. Welcome to
// Any and Everything Banking remains the external bank in the pathway out (not a designated bank, not interface-only) identity
// that holds GMM money and sends; Unit never replaces that identity,
// and no Unit value (token/customer/deposit/webhook secret) is ever
// returned by a view function -- env NAMES and missing lists only.
const UNIT_ENV_NAMES = Object.freeze([
  'UNIT_ENVIRONMENT', 'UNIT_API_TOKEN', 'UNIT_CUSTOMER_ID',
  'UNIT_DEPOSIT_ACCOUNT_ID', 'UNIT_WEBHOOK_SECRET']);
// No Unit base URL exists in this module: the Unit adapter path
// is removed, not merely unselected. Legacy UNIT_* names are
// recognized only so stale config fails closed with an exact
// reason and is never called, read for a credential, or echoed.
const UNIT_BASE_URLS = Object.freeze({});

// A Nacha company ID is issued by the ODFI/bank. The in-code
// placeholder keeps manual packet generation possible, but it must
// never be submitted: ach_nacha_https (and Venmo riding that file
// transport) fail closed until a real, non-placeholder ID is set.
const NACHA_COMPANY_ID_PLACEHOLDERS = new Set([
  '', 'WELCOME', 'PLACEHOLDER', 'COMPANYID', 'COMPANY_ID',
  '0000000000', '1111111111', '1234567890', 'XXXXXXXXXX']);
function nachaCompanyIdGate(env = {}) {
  const raw = String(env.GMM_WELCOME_NACHA_COMPANY_ID || '').trim();
  const placeholder = NACHA_COMPANY_ID_PLACEHOLDERS.has(
    raw.toUpperCase());
  const formatValid = /^[A-Za-z0-9]{1,10}$/.test(raw);
  const configured = !placeholder && formatValid;
  return { configured, placeholder,
    env_name: 'GMM_WELCOME_NACHA_COMPANY_ID',
    missing_env_names: configured ? []
      : ['GMM_WELCOME_NACHA_COMPANY_ID'],
    error: configured ? null
      : 'GMM_WELCOME_NACHA_COMPANY_ID_NOT_CONFIGURED_OR_PLACEHOLDER',
    exact_next_step: configured ? null
      : 'Set GMM_WELCOME_NACHA_COMPANY_ID to the real ' +
        'originator/company ID the ODFI/bank issued for the ' +
        'Welcome account (not the WELCOME placeholder). Nacha ' +
        'file submission is blocked before reserve until then; ' +
        'manual packet download remains truthfully not submitted.' };
}


/*
 * No static keys (architecture 03): HTTPS rail submissions carry
 * a short-lived Ed25519 dynamic workload assertion instead of a
 * static bearer token or HMAC signing key. The keypair is
 * ephemeral per process, generated in memory, never configured
 * by Lilith and never stored. A receiver trusts only public-key
 * fingerprints registered through GMM's own control plane
 * (GMM_WORKLOAD_TRUSTED_FINGERPRINTS, public values only) or,
 * inside this station, this process's own fingerprint. Static
 * credential env names are recognized only to fail closed with
 * an exact remove-this-name reason; their values are never
 * sent, signed with, or returned. Inside-created overlay values
 * injected by the server (marked _gmm_*_architecture_issued /
 * _gmm_rail_configured_inside_app) are likewise never sent:
 * the dynamic assertion replaces them.
 */
const STATIC_CREDENTIAL_ENV_NAMES = Object.freeze({
  ach_nacha_https: Object.freeze(['GMM_WELCOME_ACH_SIGNING_KEY',
    'GMM_WELCOME_ACH_BEARER_TOKEN']),
  generic_bank_api: Object.freeze([
    'GMM_WELCOME_BANK_API_SIGNING_KEY',
    'GMM_WELCOME_BANK_API_BEARER_TOKEN',
    'GMM_OUTSIDE_DISPATCH_SIGNING_KEY']),
  venmo_ach_direct_deposit: Object.freeze([
    'GMM_WELCOME_BANK_API_SIGNING_KEY',
    'GMM_WELCOME_BANK_API_BEARER_TOKEN',
    'GMM_OUTSIDE_DISPATCH_SIGNING_KEY',
    'GMM_WELCOME_ACH_SIGNING_KEY',
    'GMM_WELCOME_ACH_BEARER_TOKEN']),
  rtp_https: Object.freeze(['GMM_WELCOME_RTP_SIGNING_KEY',
    'GMM_WELCOME_RTP_BEARER_TOKEN']),
  fednow_https: Object.freeze(['GMM_WELCOME_FEDNOW_SIGNING_KEY',
    'GMM_WELCOME_FEDNOW_BEARER_TOKEN']),
  wire_https: Object.freeze(['GMM_WELCOME_WIRE_SIGNING_KEY',
    'GMM_WELCOME_WIRE_BEARER_TOKEN']),
});
const WORKLOAD_ISSUER = 'gmm-superwoman-workload';
const WORKLOAD_SUBJECT = 'superwoman-workload';
const ASSERTION_TTL_SECONDS = 60;
let _workloadPair = null;
function workloadPair() {
  if (!_workloadPair)
    _workloadPair = crypto.generateKeyPairSync('ed25519');
  return _workloadPair;
}
function workloadPublicKey() {
  return workloadPair().publicKey.export(
    { type: 'spki', format: 'der' }).toString('base64url');
}
function workloadFingerprint(publicKeyB64url) {
  return crypto.createHash('sha256')
    .update(Buffer.from(String(publicKeyB64url || ''), 'base64url'))
    .digest('hex');
}
function dynamicWorkloadIdentityView() {
  const publicKey = workloadPublicKey();
  return { mode: 'dynamic_workload_identity_ed25519_assertion',
    issuer: WORKLOAD_ISSUER, subject: WORKLOAD_SUBJECT,
    public_key: publicKey,
    fingerprint: workloadFingerprint(publicKey),
    assertion_ttl_seconds: ASSERTION_TTL_SECONDS,
    static_credentials_required: false,
    static_credentials_accepted: false };
}
function signWorkloadAssertion({ audience = '', adapter = '',
    reference = '', idempotencyKey = '', amountMinor = null,
    currency = 'USD', payload = '', path: payloadPath = '',
    now = new Date() } = {}) {
  const material = payloadPath || String(payload || '');
  const iat = Math.floor(now.getTime() / 1000);
  const claims = { iss: WORKLOAD_ISSUER, sub: WORKLOAD_SUBJECT,
    aud: String(audience || ''), iat,
    exp: iat + ASSERTION_TTL_SECONDS,
    jti: crypto.randomUUID(), adapter: String(adapter || ''),
    reference: String(reference || ''),
    idempotency_key: String(idempotencyKey || ''),
    amount_minor: amountMinor, currency,
    payload_sha256: crypto.createHash('sha256')
      .update(material).digest('hex') };
  const encoded = Buffer.from(JSON.stringify(claims))
    .toString('base64url');
  const signature = crypto.sign(null, Buffer.from(encoded),
    workloadPair().privateKey).toString('base64url');
  const publicKey = workloadPublicKey();
  return { 'X-GMM-Workload-Assertion': encoded + '.' + signature,
    'X-GMM-Workload-Public-Key': publicKey,
    'X-GMM-Workload-Fingerprint': workloadFingerprint(publicKey),
    'X-GMM-Dispatch-Signature-Algorithm':
      'ed25519-dynamic-workload-assertion' };
}
const _assertionReplay = new Map();
function verifyWorkloadAssertion({ headers = {}, rawBody = '',
    path: payloadPath = '', trustedFingerprints = null,
    now = Date.now() } = {}) {
  const fail = (error) => ({ ok: false, configured: true,
    mode: 'dynamic_workload_identity_ed25519_assertion', error });
  const assertion = String(
    headers['x-gmm-workload-assertion'] || '');
  const publicKey = String(
    headers['x-gmm-workload-public-key'] || '');
  if (!assertion || !publicKey)
    return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_REQUIRED');
  const fingerprint = workloadFingerprint(publicKey);
  const trusted = new Set(trustedFingerprints ||
    [dynamicWorkloadIdentityView().fingerprint,
     ...String(process.env.GMM_WORKLOAD_TRUSTED_FINGERPRINTS || '')
       .split(',').map((x) => x.trim().toLowerCase())
       .filter((x) => /^[0-9a-f]{64}$/.test(x))]);
  if (!trusted.has(fingerprint))
    return fail('WELCOME_RAIL_WORKLOAD_FINGERPRINT_NOT_TRUSTED');
  const parts = assertion.split('.');
  if (parts.length !== 2)
    return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_INVALID');
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[0], 'base64url')
      .toString('utf8'));
    const key = crypto.createPublicKey({ key:
      Buffer.from(publicKey, 'base64url'),
      type: 'spki', format: 'der' });
    if (!crypto.verify(null, Buffer.from(parts[0]), key,
        Buffer.from(parts[1], 'base64url')))
      return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_INVALID');
  } catch {
    return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_INVALID');
  }
  const nowSec = Math.floor(now / 1000);
  if (claims.iss !== WORKLOAD_ISSUER ||
      claims.sub !== WORKLOAD_SUBJECT ||
      !Number.isFinite(claims.exp) || claims.exp < nowSec ||
      claims.exp - claims.iat > 120)
    return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_EXPIRED_OR_INVALID');
  // POST binds the exact body; GET status binds the path.
  const material = String(rawBody || '') || payloadPath;
  const expectedHash = crypto.createHash('sha256')
    .update(material).digest('hex');
  if (claims.payload_sha256 !== expectedHash)
    return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_NOT_BOUND_PAYLOAD');
  for (const [jti, exp] of _assertionReplay)
    if (exp < nowSec) _assertionReplay.delete(jti);
  if (!claims.jti || _assertionReplay.has(claims.jti))
    return fail('WELCOME_RAIL_DYNAMIC_ASSERTION_REPLAYED');
  _assertionReplay.set(claims.jti, claims.exp);
  return { ok: true, configured: true,
    mode: 'dynamic_workload_identity_ed25519_assertion',
    fingerprint, claims };
}
function staticCredentialNamesPresent(id, env = {}) {
  // Inside-created overlay credentials are never sent (dynamic
  // assertion replaces them), so they do not fail the route;
  // a real static credential in env fails closed by name.
  if (env._gmm_rail_configured_inside_app ||
      env._gmm_carrier_credentials_architecture_issued)
    return [];
  return (STATIC_CREDENTIAL_ENV_NAMES[id] || []).filter(
    (n) => String(env[n] || '').trim());
}

// Per-adapter env contract. `required` names must all be set
// before that adapter can submit. HTTPS adapters authenticate
// with the dynamic workload assertion above: no static bearer
// token, no HMAC signing key, no credential env name at all.
const ADAPTERS = Object.freeze({
  manual_nacha_download: Object.freeze({
    label: 'Manual Nacha file download (default, configured in code)',
    submits: false,
    required: [],
    optional: [],
    auth: 'none_authenticated_download_only',
    exact_next_step: 'Download the Nacha file/packet from the ' +
      'authenticated welcome-dispatch endpoint and submit it through ' +
      'the ODFI/bank channel that issued the Welcome numbers. ' +
      'Nothing is submitted by this server in this mode.',
  }),
  unit_ach: Object.freeze({
    label: 'Unit (replaced by GMM architecture slots; not selectable)',
    submits: false,
    replaced_by_architecture: true,
    rail_under_welcome: true,
    external_bank_identity:
      'welcome_to_any_and_everything_banking',
    required: [],
    optional: [],
    body: 'none: Unit adapter path removed, never called',
    exact_next_step: 'Unit is replaced by GMM architecture ' +
      'slots and is not selectable. UNIT_* env values are ' +
      'ignored for route selection; remove them from Render. ' +
      'External credit still requires recipient-institution ' +
      'evidence and is not claimed by internal architecture.',
  }),
  ach_nacha_https: Object.freeze({
    label: 'ACH/Nacha file submission to ODFI/bank HTTPS file endpoint',
    submits: true,
    required: ['GMM_WELCOME_ACH_FILE_URL',
      'GMM_WELCOME_NACHA_COMPANY_ID'],
    auth: 'dynamic_workload_identity_ed25519_assertion',
    optional: [
      'GMM_WELCOME_NACHA_COMPANY_NAME', 'GMM_WELCOME_NACHA_SEC_CODE',
      'GMM_WELCOME_NACHA_ENTRY_DESCRIPTION',
      'GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS',
      'GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'text/plain Nacha file (94-char records), metadata in headers',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=ach_nacha_https, ' +
      'the ODFI/bank file-submission HTTPS URL, and the auth that ' +
      'bank issued (HMAC signing key or bearer token). The bank ' +
      'must also have issued the originator/company ID and approved ' +
      'ACH origination for the Welcome account; code cannot grant that.',
  }),
  ach_nacha_sftp: Object.freeze({
    label: 'ACH/Nacha file submission to ODFI/bank SFTP drop',
    submits: true,
    transport_implemented: true,
    required: ['GMM_WELCOME_ACH_SFTP_HOST', 'GMM_WELCOME_ACH_SFTP_USERNAME',
      'GMM_WELCOME_ACH_SFTP_REMOTE_DIR',
      'GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256',
      'GMM_WELCOME_ACH_SFTP_KNOWN_HOSTS_PATH',
      'GMM_WELCOME_NACHA_COMPANY_ID'],
    oneOfAuth: ['GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_PATH'],
    optional: ['GMM_WELCOME_ACH_SFTP_PORT',
      'GMM_WELCOME_NACHA_SEC_CODE',
      'GMM_WELCOME_NACHA_EFFECTIVE_OFFSET_DAYS',
      'GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'Nacha file uploaded by OpenSSH sftp, atomic rename',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=ach_nacha_sftp, ' +
      'bank-issued host/username/remote dir, pinned host-key ' +
      'SHA256 fingerprint, known-hosts file path, private-key ' +
      'FILE PATH (key itself in secret store, never env/chat/git), ' +
      'and real Nacha company ID. Upload success is submitted to ' +
      'the bank drop only, not accepted or credited.',
  }),
  generic_bank_api: Object.freeze({
    label: 'Generic bank API (signed JSON transfer packet)',
    submits: true,
    required: ['GMM_WELCOME_BANK_API_URL'],
    auth: 'dynamic_workload_identity_ed25519_assertion',
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    // Legacy v34/v38 names map onto this adapter when no adapter is
    // selected explicitly, so existing Render config keeps working.
    legacy: Object.freeze({ url: 'GMM_OUTSIDE_DISPATCH_URL',
      timeout: 'GMM_OUTSIDE_DISPATCH_TIMEOUT_MS' }),
    body: 'application/json welcome_dispatch_packet incl. Nacha file',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=generic_bank_api, ' +
      'the bank API HTTPS URL. Authentication is the dynamic ' +
      'workload assertion; no static credential name is set. The ' +
      'endpoint must acknowledge with a bound ack (see ack contract) ' +
      'or nothing is marked submitted.',
  }),
  venmo_ach_direct_deposit: Object.freeze({
    label: 'Venmo via ACH direct-deposit routing/account numbers',
    submits: true,
    via: 'ach_nacha_https_or_generic_bank_api_transport',
    required: [],
    optional: [],
    exact_next_step: 'Venmo has no third-party payout API a handle ' +
      'can be paid through from here, so a Venmo handle alone fails ' +
      'closed. The real path is ACH to the recipient Venmo ' +
      'direct-deposit routing + full account numbers, typed in the ' +
      'same dispatch request with destination_kind=' +
      'venmo_direct_deposit, submitted through the configured ACH/' +
      'generic rail transport. Destination credit only when it ' +
      'shows in Venmo (bound evidence), never on dispatch.',
  }),
  rtp_https: Object.freeze({
    label: 'RTP instant payment via bank HTTPS API under Welcome',
    submits: true, rail: 'rtp', message_format: 'iso20022_pacs008',
    required: ['GMM_WELCOME_RTP_URL'],
    auth: 'dynamic_workload_identity_ed25519_assertion',
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'signed JSON pacs.008 credit transfer packet',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=rtp_https, the ' +
      'RTP participant/bank HTTPS URL and issued auth. Welcome ' +
      'remains external bank; ack is submission only, credit ' +
      'only on bound destination evidence.',
  }),
  fednow_https: Object.freeze({
    label: 'FedNow instant payment via bank HTTPS API under Welcome',
    submits: true, rail: 'fednow', message_format: 'iso20022_pacs008',
    required: ['GMM_WELCOME_FEDNOW_URL'],
    auth: 'dynamic_workload_identity_ed25519_assertion',
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'signed JSON pacs.008 credit transfer packet',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=fednow_https, ' +
      'the FedNow participant/bank HTTPS URL and issued auth. ' +
      'Ack is submission only, credit only on bound evidence.',
  }),
  wire_https: Object.freeze({
    label: 'Wire transfer via bank HTTPS API under Welcome',
    submits: true, rail: 'wire', message_format: 'fedwire_funds_service',
    required: ['GMM_WELCOME_WIRE_URL'],
    auth: 'dynamic_workload_identity_ed25519_assertion',
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'signed JSON wire credit transfer packet',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=wire_https, ' +
      'the bank wire HTTPS URL (dynamic workload assertion ' +
      'auth, no static credential). Ack (IMAD/OMAD ' +
      'reference) is submission only, credit only on bound evidence.',
  }),
  paypal_capability_only: Object.freeze({
    label: 'PayPal (replaced by GMM architecture slots; ' +
      'recipient destination only, never a dispatch rail)',
    submits: false,
    replaced_by_architecture: true,
    paypal_authority: false,
    required: [],
    optional: [],
    exact_next_step: 'PayPal is replaced by GMM architecture ' +
      'slots and is not selectable as a rail or processor. ' +
      'PayPal may only be a recipient destination. Internal ' +
      'architecture does not claim external settlement.',
  }),
});

const ACK_CONTRACT = Object.freeze({
  submitted_only_on: 'bound_acknowledgement_with_reference',
  required_fields: ['acknowledged:true or status in ' +
    'accepted|submitted|acknowledged', 'ack_reference (or ' +
    'provider_reference)', 'reference or idempotency_key echoing ' +
    'this dispatch', 'amount_minor echoing this dispatch'],
  nacha_sha256: 'if present must match this dispatch file hash; ' +
    'required echo for ach_nacha_https file submission',
  unbound_ack: 'rejected_not_submitted_reserve_held_exact',
  credit_rule: 'ack_is_submission_only_destination_credit_and_' +
    'settled_only_on_bound_destination_evidence',
});

function isPrivateOrReservedIp(host) {
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 88 || b === 168)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0);
  }
  if (net.isIPv6(host)) {
    const v = host.toLowerCase();
    return v === '::1' || v === '::' || v.startsWith('fe8') ||
      v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') ||
      v.startsWith('fc') || v.startsWith('fd') || v.startsWith('ff') ||
      v.startsWith('2001:db8') ||
      /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.test(v) &&
        isPrivateOrReservedIp(v.slice(7));
  }
  return true;
}

function loopbackTestAllowed(env) {
  // Loopback HTTP is a local-test convenience only. It must be opted
  // into explicitly and can never apply in production, so a stray
  // env value cannot point Welcome dispatch at an internal service.
  return String(env.GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST || '') === '1' &&
    String(env.NODE_ENV || '').toLowerCase() !== 'production';
}

function validateRailUrl(raw, env = {}) {
  const value = String(raw || '').trim();
  if (!value) return { ok: false, missing: true, loopback: false };
  let u;
  try { u = new URL(value); } catch { return { ok: false, loopback: false }; }
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (u.username || u.password) return { ok: false, loopback };
  if (loopback) {
    return { ok: loopbackTestAllowed(env) &&
      ['https:', 'http:'].includes(u.protocol), loopback: true };
  }
  if (u.protocol !== 'https:') return { ok: false, loopback };
  if (u.port && u.port !== '443') return { ok: false, loopback };
  if (!host || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || host === 'metadata.google.internal')
    return { ok: false, loopback };
  if (net.isIP(host)) return { ok: !isPrivateOrReservedIp(host), loopback };
  if (!host.includes('.')) return { ok: false, loopback };
  return { ok: true, loopback };
}

function timeoutMs(env) {
  const n = Number(env.GMM_WELCOME_RAIL_TIMEOUT_MS ||
    env.GMM_OUTSIDE_DISPATCH_TIMEOUT_MS || 15000) || 15000;
  return Math.min(60000, Math.max(1000, n));
}

function adapterConfig(id, env = {}) {
  const spec = ADAPTERS[id];
  const get = (name) => String(env[name] || '').trim();
  let url = '';
  let urlEnvName = null;
  // Static credential values are never read into a submission:
  // signingKey/bearerToken stay empty for every adapter so no
  // caller can HMAC-sign or bearer-authenticate with them.
  const signingKey = '';
  const bearerToken = '';
  const unit = null;
  const staticPresent = staticCredentialNamesPresent(id, env);
  const missing = [];
  if (id === 'unit_ach') {
    missing.push('UNIT_REPLACED_BY_ARCHITECTURE_NOT_SELECTABLE');
  } else if (['rtp_https','fednow_https','wire_https'].includes(id)) {
    const prefix = id === 'rtp_https' ? 'GMM_WELCOME_RTP'
      : id === 'fednow_https' ? 'GMM_WELCOME_FEDNOW' : 'GMM_WELCOME_WIRE';
    urlEnvName = prefix + '_URL'; url = get(urlEnvName);
  } else if (id === 'ach_nacha_sftp') {
    const host = get('GMM_WELCOME_ACH_SFTP_HOST');
    const user = get('GMM_WELCOME_ACH_SFTP_USERNAME');
    const dir = get('GMM_WELCOME_ACH_SFTP_REMOTE_DIR');
    const fp = get('GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256');
    const kh = get('GMM_WELCOME_ACH_SFTP_KNOWN_HOSTS_PATH');
    const keyPath = get('GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_PATH');
    const portRaw = get('GMM_WELCOME_ACH_SFTP_PORT') || '22';
    if (!host || net.isIP(host) && isPrivateOrReservedIp(host) ||
        /[\s/@:]/.test(host) || !host.includes('.'))
      missing.push('GMM_WELCOME_ACH_SFTP_HOST');
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(user))
      missing.push('GMM_WELCOME_ACH_SFTP_USERNAME');
    if (!/^\/[A-Za-z0-9._\/-]{0,200}$/.test(dir) || dir.includes('..'))
      missing.push('GMM_WELCOME_ACH_SFTP_REMOTE_DIR');
    if (!/^(SHA256:)?[A-Za-z0-9+/=_-]{20,100}$/.test(fp))
      missing.push('GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256');
    if (!kh.startsWith('/')) missing.push('GMM_WELCOME_ACH_SFTP_KNOWN_HOSTS_PATH');
    if (!keyPath.startsWith('/')) missing.push('GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_PATH');
    if (!/^\d{1,5}$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535)
      missing.push('GMM_WELCOME_ACH_SFTP_PORT');
    for (const n of nachaCompanyIdGate(env).missing_env_names)
      if (!missing.includes(n)) missing.push(n);
    url = host ? 'sftp://' + host : '';
    var sftp = { host, username: user, remote_dir: dir,
      host_key_sha256: fp, known_hosts_path: kh,
      private_key_path: keyPath, port: Number(portRaw) || 22 };
  } else if (id === 'ach_nacha_https') {
    urlEnvName = 'GMM_WELCOME_ACH_FILE_URL';
    url = get(urlEnvName);
  } else if (id === 'generic_bank_api' ||
      id === 'venmo_ach_direct_deposit') {
    // Venmo rides the same transport; its own config is the numbers
    // typed same-request, checked at dispatch, not env.
    urlEnvName = get('GMM_WELCOME_BANK_API_URL')
      ? 'GMM_WELCOME_BANK_API_URL' : 'GMM_OUTSIDE_DISPATCH_URL';
    url = get('GMM_WELCOME_BANK_API_URL') || get('GMM_OUTSIDE_DISPATCH_URL');
    if (id === 'venmo_ach_direct_deposit' && !url &&
        get('GMM_WELCOME_ACH_FILE_URL')) {
      urlEnvName = 'GMM_WELCOME_ACH_FILE_URL';
      url = get(urlEnvName);
    }
  } else {
    for (const name of spec.required) if (!get(name)) missing.push(name);
  }
  let urlValid = false;
  let loopback = false;
  // A static credential name in env fails closed by exact name:
  // not sent, packet-ready/not-sent until it is removed. The
  // dynamic workload assertion needs no credential env at all.
  for (const n of staticPresent)
    missing.push('REMOVE_STATIC_CREDENTIAL_ENV:' + n);
  if (urlEnvName) {
    const v = validateRailUrl(url, env);
    urlValid = v.ok; loopback = v.loopback;
    if (!url) missing.push(urlEnvName);
    else if (!urlValid) missing.push(urlEnvName + '_MUST_BE_PUBLIC_HTTPS');
    // Her own station/API URL is internal acceptance only, never
    // external origination: packet-ready/not-sent, plain reason.
    else if (isOwnServiceUrl(url, env))
      missing.push(
        'EXTERNAL_ORIGINATION_TRANSPORT_NOT_CONFIGURED_' +
        'OWN_SERVICE_URL_IS_INTERNAL_ONLY');
    // Nacha file submission (direct, or Venmo riding the file
    // transport) is gated on a real company ID, never the
    // placeholder. Generic JSON transport does not submit a file.
    if (id === 'ach_nacha_https' ||
        (id === 'venmo_ach_direct_deposit' &&
          urlEnvName === 'GMM_WELCOME_ACH_FILE_URL')) {
      for (const name of nachaCompanyIdGate(env).missing_env_names)
        if (!missing.includes(name)) missing.push(name);
    }
  }
  const configured = !!spec.submits &&
    !REPLACED_BY_ARCHITECTURE_ADAPTERS.includes(id) &&
    missing.length === 0;
  return { id, spec, url, url_env_name: urlEnvName, url_valid: urlValid,
    loopback_local_test_only: loopback, signingKey, bearerToken,
    static_credential_env_names_present: staticPresent,
    unit, sftp: typeof sftp !== 'undefined' ? sftp : null,
    auth_mode: id === 'unit_ach' || id === 'paypal_capability_only'
      ? 'none_replaced_by_architecture_not_selectable'
      : id === 'manual_nacha_download'
        ? 'none_authenticated_download_only_packet_ready_not_sent'
      : id === 'ach_nacha_sftp' ? 'sftp_private_key_file_pinned_host_key'
      : 'dynamic_workload_identity_ed25519_assertion',
    missing, configured, timeout_ms: timeoutMs(env) };
}

// v57: Welcome's rail created inside her own station accepts and
// records a dispatch; it cannot originate an ACH credit to the
// receiving bank. A submission URL pointing back at that rail is
// internal acceptance only, never external submission. External
// origination exists only when a real outside transport is
// configured (ODFI Nacha HTTPS/SFTP, RTP, FedNow, wire, or a
// generic bank API that is not her own station). Unit/PayPal/
// Stripe are replaced by architecture slots, never transports.
const OWN_SERVICE_HOSTS = new Set([
  'gmm-station.onrender.com', 'superwoman-gmm-api.onrender.com']);
function isOwnServiceUrl(url, env = {}) {
  try {
    const u = new URL(String(url || ''));
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (OWN_SERVICE_HOSTS.has(host)) return true;
    const base = String(env.GMM_PUBLIC_BASE_URL || '').trim();
    if (base) {
      try {
        if (new URL(base).hostname.toLowerCase() === host)
          return true;
      } catch {}
    }
    return false;
  } catch { return false; }
}
function isOwnStationRailUrl(url, env = {}) {
  return isOwnServiceUrl(url, env);
}
function externalOriginationView(env = {}) {
  const externalIds = ['ach_nacha_https',
    'ach_nacha_sftp', 'rtp_https', 'fednow_https', 'wire_https'];
  const configured = externalIds.filter((id) => {
    const c = adapterConfig(id, env);
    return c.configured && !isOwnServiceUrl(c.url, env) &&
      !(c.sftp && OWN_SERVICE_HOSTS.has(
        String(c.sftp.host || '').toLowerCase()));
  });
  const generic = adapterConfig('generic_bank_api', env);
  const genericExternal = generic.configured &&
    !isOwnServiceUrl(generic.url, env);
  if (genericExternal) configured.push('generic_bank_api');
  return {
    configured: configured.length > 0,
    configured_external_adapters: configured,
    selected_url_is_own_station_rail:
      isOwnServiceUrl(generic.url, env),
    own_service_hosts_are_external: false,
    destination_endpoints_on_own_service_are_executor: false,
    internal_acceptance_is_external_submission: false,
    missing_env_names: configured.length ? [] :
      ['GMM_WELCOME_ACH_FILE_URL',
       'GMM_WELCOME_NACHA_COMPANY_ID (ODFI-issued)',
       'EXTERNAL_ORIGINATION_TRANSPORT_NOT_CONFIGURED'],
    exact_next_step: configured.length
      ? 'External origination transport is configured; ' +
        'destination credit still requires bound evidence.'
      : 'No external origination transport is configured. ' +
        'Welcome rail acceptance inside the station does not ' +
        'reach the receiving bank. Configure an ODFI Nacha ' +
        'HTTPS/SFTP endpoint (or RTP/FedNow/wire under ' +
        'Welcome; dynamic workload assertion auth, no static ' +
        'credential) and a funded Welcome ' +
        'settlement account; code cannot manufacture ODFI ' +
        'acceptance or settlement funds.',
  };
}

function selectAdapterId(env = {}) {
  const wanted = String(env.GMM_WELCOME_RAIL_ADAPTER || '').trim()
    .toLowerCase();
  // Unit/PayPal (and Stripe, which has no adapter here) are
  // replaced by architecture slots: selecting one is invalid and
  // fails closed before any reserve. UNIT_* env alone no longer
  // selects anything.
  if (wanted) return SELECTABLE_ADAPTER_IDS.includes(wanted)
    ? wanted : null;
  // Legacy UNIT_* env with no explicit selectable adapter is a
  // replaced-by-architecture configuration: fail closed instead
  // of silently falling back to a manual packet reserve.
  if (UNIT_ENV_NAMES.some((n) => String(env[n] || '').trim()))
    return null;
  // Any rail-specific env present selects that rail so a partial
  // config fails closed with exact missing names instead of
  // silently falling back to manual (which submits nothing).
  // Back-compat: legacy v34/v38 dispatch env = generic bank API.
  const anyOf = (names) => names.some(
    (n) => String(env[n] || '').trim());
  if (anyOf(['GMM_OUTSIDE_DISPATCH_URL',
    'GMM_OUTSIDE_DISPATCH_SIGNING_KEY', 'GMM_WELCOME_BANK_API_URL',
    'GMM_WELCOME_BANK_API_SIGNING_KEY',
    'GMM_WELCOME_BANK_API_BEARER_TOKEN']))
    return 'generic_bank_api';
  if (anyOf(['GMM_WELCOME_ACH_FILE_URL',
    'GMM_WELCOME_ACH_SIGNING_KEY', 'GMM_WELCOME_ACH_BEARER_TOKEN']))
    return 'ach_nacha_https';
  if (anyOf(['GMM_WELCOME_RTP_URL', 'GMM_WELCOME_RTP_SIGNING_KEY',
    'GMM_WELCOME_RTP_BEARER_TOKEN'])) return 'rtp_https';
  if (anyOf(['GMM_WELCOME_FEDNOW_URL',
    'GMM_WELCOME_FEDNOW_SIGNING_KEY',
    'GMM_WELCOME_FEDNOW_BEARER_TOKEN'])) return 'fednow_https';
  if (anyOf(['GMM_WELCOME_WIRE_URL', 'GMM_WELCOME_WIRE_SIGNING_KEY',
    'GMM_WELCOME_WIRE_BEARER_TOKEN'])) return 'wire_https';
  if (Object.keys(env).some((n) =>
    n.startsWith('GMM_WELCOME_ACH_SFTP_') &&
    String(env[n] || '').trim()))
    return 'ach_nacha_sftp';
  return 'manual_nacha_download';
}

function resolveWelcomeRail(env = process.env) {
  const selectedId = selectAdapterId(env);
  const adapters = {};
  for (const id of ADAPTER_IDS) {
    const c = adapterConfig(id, env);
    adapters[id] = {
      label: c.spec.label,
      submits: !!c.spec.submits,
      configured: c.configured,
      required_env_names: [...(c.spec.required || [])],
      one_of_auth_env_names: [...(c.spec.oneOfAuth || [])],
      optional_env_names: [...(c.spec.optional || [])],
      missing_env_names: c.missing,
      auth_mode: c.auth_mode,
      ...(c.spec.legacy ? { legacy_env_names: { ...c.spec.legacy } } : {}),
      ...(c.spec.paypal_authority === false
        ? { paypal_authority: false } : {}),
      ...(c.spec.transport_implemented != null
        ? { transport_implemented: !!c.spec.transport_implemented }
        : {}),
      ...(c.spec.rail_under_welcome
        ? { rail_under_welcome: false,
            external_bank_identity: c.spec.external_bank_identity,
            unit_adapter_path_removed: true,
            unit_called: false } : {}),
      static_credential_env_names_present:
        c.static_credential_env_names_present || [],
      static_credentials_accepted: false,
      ...(REPLACED_BY_ARCHITECTURE_ADAPTERS.includes(id)
        ? { replaced_by_architecture: true, selectable: false }
        : { selectable: true }),
      exact_next_step: c.spec.exact_next_step,
    };
  }
  const selected = selectedId ? adapterConfig(selectedId, env) : null;
  return {
    selected_adapter: selectedId,
    selection_env_name: 'GMM_WELCOME_RAIL_ADAPTER',
    selection_invalid: selectedId === null,
    selection_replaced_by_architecture:
      REPLACED_BY_ARCHITECTURE_ADAPTERS.includes(
        String(env.GMM_WELCOME_RAIL_ADAPTER || '').trim()
          .toLowerCase()) ||
      (!String(env.GMM_WELCOME_RAIL_ADAPTER || '').trim() &&
        UNIT_ENV_NAMES.some((n) => String(env[n] || '').trim())),
    replaced_by_architecture_adapters:
      [...REPLACED_BY_ARCHITECTURE_ADAPTERS],
    allowed_adapters: [...SELECTABLE_ADAPTER_IDS],
    // `configured` = the selected adapter can actually submit now.
    // Manual/PayPal/SFTP-config-only never report configured.
    configured: !!(selected && selected.configured),
    missing_env_names: selected ? selected.missing : [],
    auth_mode: selected ? selected.auth_mode : 'none',
    loopback_local_test_only: !!(selected &&
      selected.loopback_local_test_only),
    loopback_requires_env_name: 'GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST',
    https_required: true,
    ack_contract: { ...ACK_CONTRACT },
    dynamic_workload_identity: dynamicWorkloadIdentityView(),
    static_credentials_accepted: false,
    third_parties: false, payment_processor: false,
    external_origination: externalOriginationView(env),
    adapters,
    _selected: selected,
  };
}

// Public view: names/status only, never URL credentials or secrets.
function welcomeRailView(env = process.env) {
  const r = resolveWelcomeRail(env);
  const { _selected, ...view } = r;
  return view;
}

/*
 * Build the in-memory submission for the selected adapter.
 * packet: { reference, idempotency_key, amount_minor, currency,
 *   nacha_file, nacha_sha256, entry_trace_number, json_payload }
 * Returns { url, method, headers, body, timeout_ms } or throws an
 * Error with .code for adapters that must not submit.
 */
function buildRailSubmission(env, packet, now = new Date()) {
  const r = resolveWelcomeRail(env);
  const c = r._selected;
  if (!c || !c.configured) {
    const staticPresent = c &&
      (c.static_credential_env_names_present || []).length > 0;
    const code = staticPresent
      ? 'STATIC_CREDENTIAL_NOT_ACCEPTED_REMOVE_ENV'
      : 'WELCOME_RAIL_ADAPTER_NOT_CONFIGURED';
    const e = new Error(code);
    e.code = code;
    e.adapter = r.selected_adapter;
    e.missing_env_names = r.missing_env_names;
    throw e;
  }
  if (c.id === 'unit_ach') {
    // Unit adapter path removed: never called, never submitted.
    const e = new Error(
      'UNIT_REPLACED_BY_ARCHITECTURE_NOT_SELECTABLE');
    e.code = 'UNIT_REPLACED_BY_ARCHITECTURE_NOT_SELECTABLE';
    e.adapter = c.id;
    throw e;
  }
  if (c.id === 'ach_nacha_sftp') {
    const body = String(packet.nacha_file || '');
    if (!body) { const e = new Error('NACHA_FILE_MISSING');
      e.code = 'NACHA_FILE_MISSING'; throw e; }
    const safeRef = String(packet.reference || 'welcome')
      .replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    return { adapter: c.id, transport: 'sftp', method: 'SFTP_PUT',
      sftp: c.sftp, filename: safeRef + '.nacha',
      headers: {}, body, timeout_ms: c.timeout_ms,
      body_sha256: crypto.createHash('sha256').update(body).digest('hex') };
  }
  const isAchFile = c.id === 'ach_nacha_https' ||
    (c.id === 'venmo_ach_direct_deposit' &&
      c.url_env_name === 'GMM_WELCOME_ACH_FILE_URL');
  const instant = ['rtp_https','fednow_https','wire_https'].includes(c.id);
  const body = isAchFile ? String(packet.nacha_file || '')
    : JSON.stringify(instant ? { ...(packet.json_payload || {}),
        rail: c.spec.rail, message_format: c.spec.message_format,
        message: { type: c.spec.message_format,
          reference: packet.reference,
          idempotency_key: packet.idempotency_key,
          amount_minor: packet.amount_minor,
          currency: packet.currency || 'USD' } }
      : packet.json_payload);
  if (isAchFile && !body) {
    const e = new Error('NACHA_FILE_MISSING');
    e.code = 'NACHA_FILE_MISSING';
    throw e;
  }
  const timestamp = now.toISOString();
  const headers = {
    'Content-Type': isAchFile ? 'text/plain; charset=utf-8'
      : 'application/json',
    'Idempotency-Key': packet.idempotency_key,
    'X-GMM-Dispatch-Idempotency-Key': packet.idempotency_key,
    'X-GMM-Dispatch-Reference': packet.reference,
    'X-GMM-Dispatch-Amount-Minor': String(packet.amount_minor),
    'X-GMM-Dispatch-Currency': packet.currency || 'USD',
    'X-GMM-Dispatch-Nacha-Sha256': packet.nacha_sha256 || '',
    'X-GMM-Dispatch-Entry-Trace-Number':
      packet.entry_trace_number || '',
    'X-GMM-Dispatch-Adapter': c.id,
    'X-GMM-Dispatch-Timestamp': timestamp,
  };
  // Dynamic workload assertion bound to this exact body,
  // reference, idempotency key and amount. No bearer token,
  // no HMAC signing key, nothing static leaves the station.
  let audience = '';
  try { audience = new URL(c.url).origin; } catch {}
  Object.assign(headers, signWorkloadAssertion({
    audience, adapter: c.id, reference: packet.reference,
    idempotencyKey: packet.idempotency_key,
    amountMinor: packet.amount_minor,
    currency: packet.currency || 'USD', payload: body,
    now }));
  return { adapter: c.id, url: c.url, method: 'POST', headers, body,
    timeout_ms: c.timeout_ms,
    loopback_local_test_only: c.loopback_local_test_only,
    body_sha256: crypto.createHash('sha256').update(body).digest('hex') };
}

/*
 * A rail acknowledgement counts as `submitted` ONLY when bound to
 * this dispatch. An endpoint (or a misconfigured webhook) answering
 * a bare {status:'accepted', ack_reference:'x'} proves nothing
 * about this amount/reference and must not flip submitted.
 */
function validateRailAck(ack, expected) {
  const reject = (reason) => ({ ok: false, reason,
    ack_reference: null });
  if (!ack || typeof ack !== 'object' || Array.isArray(ack))
    return reject('DISPATCH_ACK_MISSING_OR_NOT_ACCEPTED');
  const accepted = ack.acknowledged === true ||
    ['accepted', 'submitted', 'acknowledged'].includes(
      String(ack.status || '').toLowerCase());
  if (!accepted) return reject('DISPATCH_ACK_MISSING_OR_NOT_ACCEPTED');
  const ackReference = ack.ack_reference || ack.provider_reference;
  if (!ackReference || typeof ackReference !== 'string')
    return reject('DISPATCH_ACK_REFERENCE_MISSING');
  const refEcho = ack.reference || ack.dispatch_reference;
  const idemEcho = ack.idempotency_key;
  if (refEcho !== expected.reference &&
      idemEcho !== expected.idempotency_key)
    return reject('DISPATCH_ACK_NOT_BOUND_REFERENCE');
  if (ack.amount_minor !== expected.amount_minor)
    return reject('DISPATCH_ACK_NOT_BOUND_AMOUNT');
  if (ack.currency != null && ack.currency !== (expected.currency || 'USD'))
    return reject('DISPATCH_ACK_NOT_BOUND_CURRENCY');
  if (expected.require_nacha_sha256_echo &&
      ack.nacha_sha256 !== expected.nacha_sha256)
    return reject('DISPATCH_ACK_NOT_BOUND_NACHA_SHA256');
  if (ack.nacha_sha256 != null &&
      ack.nacha_sha256 !== expected.nacha_sha256)
    return reject('DISPATCH_ACK_NOT_BOUND_NACHA_SHA256');
  return { ok: true, reason: null,
    ack_reference: String(ackReference).slice(0, 200) };
}

/*
 * Unit adapter path REMOVED (no third parties). These exports
 * remain only as fail-closed compatibility stubs for stale
 * callers in server.js / welcome-carrier-connection.js: no Unit
 * URL, token, customer, deposit account or webhook secret is
 * read, called, signed with, or returned. Welcome to Any and
 * Everything Banking is the external bank; nothing goes behind
 * her or instead of her.
 */
const UNIT_REMOVED = 'UNIT_REPLACED_BY_ARCHITECTURE_NOT_SELECTABLE';
function unitConfig(env = {}) {
  return { environment: null, base_url: null, api_token: '',
    customer_id: '', deposit_account_id: '', webhook_secret: '',
    missing_env_names: [UNIT_REMOVED], configured: false,
    replaced_by_architecture: true, unit_called: false,
    timeout_ms: timeoutMs(env) };
}
function unitRailView(env = {}) {
  return { adapter: 'unit_ach', rail_under_welcome: false,
    external_bank_identity:
      'welcome_to_any_and_everything_banking',
    environment: null, base_url: null, configured: false,
    replaced_by_architecture: true, selectable: false,
    unit_called: false, required_env_names: [],
    missing_env_names: [UNIT_REMOVED],
    exact_next_step: 'Unit is replaced by GMM architecture ' +
      'slots and is not selectable. Remove UNIT_* env names; ' +
      'Welcome is the external bank and destinations are ' +
      'destinations only.' };
}
function buildUnitCounterpartyBody() {
  return { replaced_by_architecture: true, error: UNIT_REMOVED };
}
function buildUnitPaymentBody() {
  return { replaced_by_architecture: true, error: UNIT_REMOVED };
}
function mapUnitPaymentStatus(status) {
  return { unit_status: status ? String(status) : null,
    rail_state: 'not_submitted_unit_removed',
    submitted_to_rail: false, rail_accepted: false,
    destination_credited: false, settled: false,
    terminal_failure: false, outcome_unknown: false };
}
function parseUnitPayment() { return null; }
async function submitUnitAchPayment() {
  return { outcome: 'definite_not_submitted', stage: 'config',
    error_code: UNIT_REMOVED, missing_env_names: [UNIT_REMOVED],
    payment: null, http_status: null, unit_called: false };
}
async function getUnitPayment() {
  return { outcome: 'definite_not_submitted', stage: 'config',
    error_code: UNIT_REMOVED, missing_env_names: [UNIT_REMOVED],
    payment: null, http_status: null, unit_called: false };
}
function verifyUnitWebhookSignature() { return false; }
function parseUnitWebhookEvents() { return []; }

/* Real SFTP transport via OpenSSH sftp (no bundled dependency).
 * Upload to a temp name then atomic rename; host key pinned via
 * known-hosts file + StrictHostKeyChecking. Private key is a file
 * path from secret store; contents never read/logged here. Success
 * = file in bank drop (submitted), NOT accepted/credited. */
function submitSftpNacha({ env = {}, packet, execImpl } = {}) {
  const r = resolveWelcomeRail({ ...env,
    GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_sftp' });
  const c = r._selected;
  if (!c || !c.configured)
    return Promise.resolve({ outcome: 'definite_not_submitted',
      error_code: 'ACH_NACHA_SFTP_NOT_CONFIGURED',
      missing_env_names: r.missing_env_names });
  let sub;
  try { sub = buildRailSubmission({ ...env,
    GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_sftp' }, packet); }
  catch (e) { return Promise.resolve({
    outcome: 'definite_not_submitted',
    error_code: e.code || 'NACHA_FILE_MISSING' }); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-sftp-'));
  const local = path.join(dir, sub.filename);
  fs.writeFileSync(local, sub.body, { mode: 0o600 });
  const remoteTmp = c.sftp.remote_dir.replace(/\/$/, '') + '/' +
    sub.filename + '.tmp';
  const remoteFinal = c.sftp.remote_dir.replace(/\/$/, '') + '/' +
    sub.filename;
  const batch = ['put ' + local + ' ' + remoteTmp,
    'rename ' + remoteTmp + ' ' + remoteFinal, 'bye', ''].join('\n');
  const args = ['-b', '-', '-P', String(c.sftp.port),
    '-i', c.sftp.private_key_path,
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UserKnownHostsFile=' + c.sftp.known_hosts_path,
    '-o', 'ConnectTimeout=15',
    c.sftp.username + '@' + c.sftp.host];
  const run = execImpl || ((cmd, a, opts, cb) =>
    execFile(cmd, a, opts, cb));
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      resolve(v); };
    const child = run('sftp', args,
      { timeout: c.timeout_ms, maxBuffer: 65536 },
      (err) => {
        if (err) return finish({ outcome: 'outcome_unknown',
          error_code: 'ACH_NACHA_SFTP_UPLOAD_OUTCOME_UNKNOWN',
          filename: sub.filename, body_sha256: sub.body_sha256 });
        finish({ outcome: 'submitted_to_bank_drop',
          ack_reference: 'sftp:' + sub.filename + ':' +
            sub.body_sha256.slice(0, 16),
          filename: sub.filename, body_sha256: sub.body_sha256,
          rail_accepted: false, destination_credited: false });
      });
    if (child && child.stdin) { child.stdin.end(batch); }
    else if (execImpl) { /* mock execImpl calls back itself */ }
  });
}

module.exports = { ADAPTER_IDS, SELECTABLE_ADAPTER_IDS,
  REPLACED_BY_ARCHITECTURE_ADAPTERS, ADAPTERS, ACK_CONTRACT,
  UNIT_ENV_NAMES, UNIT_BASE_URLS, nachaCompanyIdGate,
  resolveWelcomeRail, welcomeRailView, buildRailSubmission,
  isOwnStationRailUrl, isOwnServiceUrl, externalOriginationView,
  validateRailAck, validateRailUrl, loopbackTestAllowed,
  STATIC_CREDENTIAL_ENV_NAMES, dynamicWorkloadIdentityView,
  signWorkloadAssertion, verifyWorkloadAssertion,
  staticCredentialNamesPresent,
  unitConfig, unitRailView, buildUnitCounterpartyBody,
  buildUnitPaymentBody, mapUnitPaymentStatus, parseUnitPayment,
  submitUnitAchPayment, getUnitPayment,
  verifyUnitWebhookSignature, parseUnitWebhookEvents,
  submitSftpNacha };
