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
const UNIT_BASE_URLS = Object.freeze({
  sandbox: 'https://api.s.unit.sh',
  live: 'https://api.unit.co',
});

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

// Per-adapter env contract. `required` names must all be set (values
// live in Render env, never in code/git/chat) before that adapter can
// submit. `oneOfAuth` = exactly the auth the receiving rail issued:
// an HMAC signing key (Welcome signs timestamp.body) OR a bearer
// token the bank issued for its API. Neither is invented here.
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
    required: [...UNIT_ENV_NAMES],
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'JSON:API counterparty + achPayment (Credit)',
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
    oneOfAuth: ['GMM_WELCOME_ACH_SIGNING_KEY', 'GMM_WELCOME_ACH_BEARER_TOKEN'],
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
    oneOfAuth: ['GMM_WELCOME_BANK_API_SIGNING_KEY',
      'GMM_WELCOME_BANK_API_BEARER_TOKEN'],
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    // Legacy v34/v38 names map onto this adapter when no adapter is
    // selected explicitly, so existing Render config keeps working.
    legacy: Object.freeze({ url: 'GMM_OUTSIDE_DISPATCH_URL',
      signing_key: 'GMM_OUTSIDE_DISPATCH_SIGNING_KEY',
      timeout: 'GMM_OUTSIDE_DISPATCH_TIMEOUT_MS' }),
    body: 'application/json welcome_dispatch_packet incl. Nacha file',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=generic_bank_api, ' +
      'the bank API HTTPS URL, and the auth that bank issued. The ' +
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
    oneOfAuth: ['GMM_WELCOME_RTP_SIGNING_KEY', 'GMM_WELCOME_RTP_BEARER_TOKEN'],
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
    oneOfAuth: ['GMM_WELCOME_FEDNOW_SIGNING_KEY', 'GMM_WELCOME_FEDNOW_BEARER_TOKEN'],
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
    oneOfAuth: ['GMM_WELCOME_WIRE_SIGNING_KEY', 'GMM_WELCOME_WIRE_BEARER_TOKEN'],
    optional: ['GMM_WELCOME_RAIL_TIMEOUT_MS'],
    body: 'signed JSON wire credit transfer packet',
    exact_next_step: 'Set GMM_WELCOME_RAIL_ADAPTER=wire_https, ' +
      'the bank wire HTTPS URL and issued auth. Ack (IMAD/OMAD ' +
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
  let signingKey = '';
  let bearerToken = '';
  let unit = null;
  const missing = [];
  if (id === 'unit_ach') {
    unit = unitConfig(env);
    missing.push(...unit.missing_env_names);
    url = unit.base_url || '';
  } else if (['rtp_https','fednow_https','wire_https'].includes(id)) {
    const prefix = id === 'rtp_https' ? 'GMM_WELCOME_RTP'
      : id === 'fednow_https' ? 'GMM_WELCOME_FEDNOW' : 'GMM_WELCOME_WIRE';
    urlEnvName = prefix + '_URL'; url = get(urlEnvName);
    signingKey = get(prefix + '_SIGNING_KEY');
    bearerToken = get(prefix + '_BEARER_TOKEN');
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
    signingKey = get('GMM_WELCOME_ACH_SIGNING_KEY');
    bearerToken = get('GMM_WELCOME_ACH_BEARER_TOKEN');
  } else if (id === 'generic_bank_api' ||
      id === 'venmo_ach_direct_deposit') {
    // Venmo rides the same transport; its own config is the numbers
    // typed same-request, checked at dispatch, not env.
    urlEnvName = get('GMM_WELCOME_BANK_API_URL')
      ? 'GMM_WELCOME_BANK_API_URL' : 'GMM_OUTSIDE_DISPATCH_URL';
    url = get('GMM_WELCOME_BANK_API_URL') || get('GMM_OUTSIDE_DISPATCH_URL');
    signingKey = get('GMM_WELCOME_BANK_API_SIGNING_KEY') ||
      get('GMM_OUTSIDE_DISPATCH_SIGNING_KEY');
    bearerToken = get('GMM_WELCOME_BANK_API_BEARER_TOKEN');
    if (id === 'venmo_ach_direct_deposit' && !url &&
        get('GMM_WELCOME_ACH_FILE_URL')) {
      urlEnvName = 'GMM_WELCOME_ACH_FILE_URL';
      url = get(urlEnvName);
      signingKey = get('GMM_WELCOME_ACH_SIGNING_KEY');
      bearerToken = get('GMM_WELCOME_ACH_BEARER_TOKEN');
    }
  } else {
    for (const name of spec.required) if (!get(name)) missing.push(name);
  }
  let urlValid = id === 'unit_ach' ? !!(unit && unit.base_url)
    : false;
  let loopback = false;
  if (urlEnvName) {
    const v = validateRailUrl(url, env);
    urlValid = v.ok; loopback = v.loopback;
    if (!url) missing.push(urlEnvName);
    else if (!urlValid) missing.push(urlEnvName + '_MUST_BE_PUBLIC_HTTPS');
    if (!signingKey && !bearerToken)
      missing.push(...(spec.oneOfAuth ||
        ['GMM_OUTSIDE_DISPATCH_SIGNING_KEY']));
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
    unit, sftp: typeof sftp !== 'undefined' ? sftp : null,
    auth_mode: id === 'unit_ach'
      ? 'unit_bearer_token_rail_under_welcome'
      : id === 'ach_nacha_sftp' ? 'sftp_private_key_file_pinned_host_key'
      : signingKey ? 'hmac_sha256_timestamp_body'
      : bearerToken ? 'bearer_token_issued_by_bank' : 'none',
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
       'GMM_WELCOME_ACH_SIGNING_KEY or ' +
       'GMM_WELCOME_ACH_BEARER_TOKEN',
       'GMM_WELCOME_NACHA_COMPANY_ID (ODFI-issued)'],
    exact_next_step: configured.length
      ? 'External origination transport is configured; ' +
        'destination credit still requires bound evidence.'
      : 'No external origination transport is configured. ' +
        'Welcome rail acceptance inside the station does not ' +
        'reach the receiving bank. Configure an ODFI Nacha ' +
        'HTTPS/SFTP endpoint (or RTP/FedNow/wire under ' +
        'Welcome) with issued auth and a funded Welcome ' +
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
        ? { rail_under_welcome: true,
            external_bank_identity: c.spec.external_bank_identity,
            unit_environment: c.unit ? c.unit.environment : null,
            unit_base_url: c.unit ? c.unit.base_url : null,
            webhook_endpoint:
              'POST /v1/superwoman/welcome-unit-webhook',
            webhook_signature:
              'hmac_sha1_raw_body_base64_x_unit_signature' } : {}),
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
    const e = new Error('WELCOME_RAIL_ADAPTER_NOT_CONFIGURED');
    e.code = 'WELCOME_RAIL_ADAPTER_NOT_CONFIGURED';
    e.adapter = r.selected_adapter;
    e.missing_env_names = r.missing_env_names;
    throw e;
  }
  if (c.id === 'unit_ach') {
    // Unit is a two-step counterparty -> achPayment submission;
    // it must never receive the generic dispatch packet.
    const e = new Error('UNIT_ACH_TWO_STEP_SUBMISSION');
    e.code = 'UNIT_ACH_TWO_STEP_SUBMISSION';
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
  if (c.signingKey) {
    // Sign timestamp.body so a captured request cannot be replayed
    // as-is; the receiving rail must reject stale timestamps.
    headers['X-GMM-Dispatch-Signature'] = 'sha256=' +
      crypto.createHmac('sha256', c.signingKey)
        .update(timestamp + '.' + body).digest('hex');
    headers['X-GMM-Dispatch-Signature-Algorithm'] =
      'hmac-sha256-over-timestamp-dot-body';
  }
  if (c.bearerToken)
    headers.Authorization = 'Bearer ' + c.bearerToken;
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
 * Unit ACH rail underneath Welcome.
 *
 * Five-step truth: creating a Unit payment is step 3/4 transport
 * only. Pending/PendingReview is submitted-to-rail but NOT
 * accepted and NOT delivered. Sent is rail/network acceptance,
 * still pending destination credit. Destination credited/settled
 * is step 5 and requires bound destination evidence elsewhere;
 * nothing here ever claims it. Full destination numbers exist
 * only in the in-memory counterparty request body of this call.
 */
function unitConfig(env = {}) {
  const get = (name) => String(env[name] || '').trim();
  const environmentRaw = get('UNIT_ENVIRONMENT').toLowerCase();
  const environment = Object.prototype.hasOwnProperty.call(
    UNIT_BASE_URLS, environmentRaw) ? environmentRaw : null;
  const missing = [];
  if (!environmentRaw) missing.push('UNIT_ENVIRONMENT');
  else if (!environment)
    missing.push('UNIT_ENVIRONMENT_MUST_BE_SANDBOX_OR_LIVE');
  for (const name of UNIT_ENV_NAMES.slice(1))
    if (!get(name)) missing.push(name);
  return { environment,
    base_url: environment ? UNIT_BASE_URLS[environment] : null,
    api_token: get('UNIT_API_TOKEN'),
    customer_id: get('UNIT_CUSTOMER_ID'),
    deposit_account_id: get('UNIT_DEPOSIT_ACCOUNT_ID'),
    webhook_secret: get('UNIT_WEBHOOK_SECRET'),
    missing_env_names: missing,
    configured: missing.length === 0,
    timeout_ms: timeoutMs(env) };
}

// Public view: environment/base only, never token or account ids.
function unitRailView(env = {}) {
  const c = unitConfig(env);
  return { adapter: 'unit_ach', rail_under_welcome: true,
    external_bank_identity:
      'welcome_to_any_and_everything_banking',
    environment: c.environment, base_url: c.base_url,
    configured: c.configured,
    required_env_names: [...UNIT_ENV_NAMES],
    missing_env_names: c.missing_env_names,
    webhook_endpoint: 'POST /v1/superwoman/welcome-unit-webhook',
    webhook_signature:
      'hmac_sha1_raw_body_base64_x_unit_signature',
    status_rule: 'pending_pendingreview_not_accepted_sent_is_' +
      'rail_acceptance_pending_destination_credit_never_settled' };
}

function unitAccountType(value) {
  return String(value || '').trim().toLowerCase() === 'savings'
    ? 'Savings' : 'Checking';
}
function unitCounterpartyType(value) {
  return String(value || '').trim().toLowerCase() === 'business'
    ? 'Business' : 'Person';
}
function buildUnitCounterpartyBody({ name, routingNumber,
    accountNumber, accountType, counterpartyType, customerId }) {
  return { data: { type: 'counterparty',
    attributes: { name: String(name || '').trim().slice(0, 120),
      routingNumber: String(routingNumber || ''),
      accountNumber: String(accountNumber || ''),
      accountType: unitAccountType(accountType),
      type: unitCounterpartyType(counterpartyType),
      permissions: 'CreditOnly' },
    relationships: { customer: { data: { type: 'customer',
      id: String(customerId || '') } } } } };
}
function buildUnitPaymentBody({ amountMinor, description,
    idempotencyKey, depositAccountId, counterpartyId }) {
  const desc = String(description || 'WELCOME')
    .replace(/[^\x20-\x7e]/g, '').trim().slice(0, 10) || 'WELCOME';
  return { data: { type: 'achPayment',
    attributes: { amount: amountMinor, direction: 'Credit',
      description: desc, idempotencyKey: String(idempotencyKey || '') },
    relationships: {
      account: { data: { type: 'depositAccount',
        id: String(depositAccountId || '') } },
      counterparty: { data: { type: 'counterparty',
        id: String(counterpartyId || '') } } } } };
}

function mapUnitPaymentStatus(status) {
  const s = String(status || '').trim();
  const base = { unit_status: s || null,
    destination_credited: false, settled: false };
  if (s === 'Pending' || s === 'PendingReview')
    return { ...base, rail_state: 'pending_not_accepted',
      submitted_to_rail: true, rail_accepted: false,
      terminal_failure: false, outcome_unknown: false };
  if (s === 'Sent')
    return { ...base,
      rail_state: 'accepted_pending_destination_credit',
      submitted_to_rail: true, rail_accepted: true,
      terminal_failure: false, outcome_unknown: false };
  if (s === 'Rejected' || s === 'Returned' || s === 'Canceled' ||
      s === 'Cancelled')
    return { ...base, rail_state: s.toLowerCase(),
      submitted_to_rail: true, rail_accepted: false,
      terminal_failure: true, outcome_unknown: false };
  return { ...base, rail_state: 'unknown',
    submitted_to_rail: 'unknown', rail_accepted: false,
    terminal_failure: false, outcome_unknown: true };
}

function parseUnitPayment(json) {
  const data = json && !Array.isArray(json) ? json.data : null;
  if (!data || typeof data !== 'object') return null;
  const attrs = data.attributes || {};
  const rel = data.relationships || {};
  const relId = (k) => rel[k] && rel[k].data && rel[k].data.id
    ? String(rel[k].data.id) : null;
  return { payment_id: data.id ? String(data.id) : null,
    status: attrs.status ? String(attrs.status) : null,
    amount_minor: Number.isSafeInteger(attrs.amount)
      ? attrs.amount : null,
    direction: attrs.direction ? String(attrs.direction) : null,
    description: attrs.description
      ? String(attrs.description).slice(0, 10) : null,
    idempotency_key: attrs.idempotencyKey
      ? String(attrs.idempotencyKey) : null,
    trace_number: attrs.traceNumber
      ? String(attrs.traceNumber).slice(0, 40) : null,
    counterparty_id: relId('counterparty'),
    account_id: relId('account') };
}

async function unitRequest(config, fetchImpl, method, pathSuffix,
    body) {
  const resp = await fetchImpl(config.base_url + pathSuffix, {
    method,
    headers: { 'Authorization': 'Bearer ' + config.api_token,
      'Content-Type': 'application/vnd.api+json',
      'Accept': 'application/vnd.api+json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
    timeoutMs: config.timeout_ms });
  let json = null;
  try { json = JSON.parse(await resp.text() || '{}'); }
  catch { json = null; }
  return { http_status: resp.status, ok: !!resp.ok, json };
}

/*
 * Submit one ACH credit through Unit under Welcome. Never throws
 * for a rail outcome; returns an exact classification:
 *  - definite_not_submitted: no payment was created (config /
 *    counterparty validation / payment 4xx validation). Safe to
 *    retry after fixing the named cause, except validation
 *    rejections which the caller releases as terminal failure.
 *  - outcome_unknown: payment POST may have been created
 *    (network/timeout/5xx/unparseable 2xx). Caller must hold
 *    exact and never blind-repost; status-query by payment id
 *    when one is known.
 *  - payment: parsed Unit payment + mapped status.
 * Error details from Unit are never echoed (they can carry
 * destination data); only stage + HTTP status + our code.
 */
async function submitUnitAchPayment({ env = {}, fetchImpl,
    recipientName, routingNumber, accountNumber, accountType,
    counterpartyType, amountMinor, description, idempotencyKey }) {
  const config = unitConfig(env);
  if (!config.configured)
    return { outcome: 'definite_not_submitted', stage: 'config',
      error_code: 'UNIT_RAIL_NOT_CONFIGURED',
      missing_env_names: config.missing_env_names,
      payment: null, http_status: null };
  const doFetch = fetchImpl || fetch;
  let counterpartyId = null;
  try {
    const cp = await unitRequest(config, doFetch, 'POST',
      '/counterparties', buildUnitCounterpartyBody({
        name: recipientName, routingNumber, accountNumber,
        accountType, counterpartyType,
        customerId: config.customer_id }));
    counterpartyId = cp.json && cp.json.data && cp.json.data.id
      ? String(cp.json.data.id) : null;
    if (!cp.ok || !counterpartyId) {
      const validation = [400, 422].includes(cp.http_status);
      return { outcome: 'definite_not_submitted',
        stage: 'counterparty',
        error_code: validation
          ? 'UNIT_COUNTERPARTY_REJECTED'
          : 'UNIT_COUNTERPARTY_HTTP_' + cp.http_status,
        terminal_failure: validation,
        payment: null, http_status: cp.http_status };
    }
  } catch (e) {
    // No payment POST was made yet: nothing can have moved.
    return { outcome: 'definite_not_submitted',
      stage: 'counterparty', error_code: 'UNIT_COUNTERPARTY_NETWORK_ERROR',
      terminal_failure: false, payment: null, http_status: null };
  }
  let pay;
  try {
    pay = await unitRequest(config, doFetch, 'POST', '/payments',
      buildUnitPaymentBody({ amountMinor, description,
        idempotencyKey,
        depositAccountId: config.deposit_account_id,
        counterpartyId }));
  } catch (e) {
    return { outcome: 'outcome_unknown', stage: 'payment_create',
      error_code: 'UNIT_PAYMENT_OUTCOME_UNKNOWN',
      payment: null, payment_id: null, counterparty_id: counterpartyId,
      http_status: null };
  }
  if (!pay.ok) {
    if (pay.http_status >= 500 || pay.http_status === 409)
      return { outcome: 'outcome_unknown', stage: 'payment_create',
        error_code: 'UNIT_PAYMENT_OUTCOME_UNKNOWN',
        payment: null, payment_id: null,
        counterparty_id: counterpartyId,
        http_status: pay.http_status };
    const validation = [400, 422].includes(pay.http_status);
    return { outcome: 'definite_not_submitted',
      stage: 'payment_create',
      error_code: validation ? 'UNIT_PAYMENT_REJECTED'
        : 'UNIT_PAYMENT_HTTP_' + pay.http_status,
      terminal_failure: validation,
      payment: null, counterparty_id: counterpartyId,
      http_status: pay.http_status };
  }
  const payment = parseUnitPayment(pay.json);
  if (!payment || !payment.payment_id || !payment.status ||
      (payment.amount_minor != null &&
        payment.amount_minor !== amountMinor) ||
      (payment.direction && payment.direction !== 'Credit') ||
      (payment.idempotency_key &&
        payment.idempotency_key !== String(idempotencyKey || '')))
    return { outcome: 'outcome_unknown', stage: 'payment_create',
      error_code: 'UNIT_PAYMENT_RESPONSE_UNBOUND',
      payment: null,
      payment_id: payment ? payment.payment_id : null,
      counterparty_id: counterpartyId,
      http_status: pay.http_status };
  return { outcome: 'payment', stage: 'payment_create',
    error_code: null, payment,
    mapped: mapUnitPaymentStatus(payment.status),
    counterparty_id: counterpartyId,
    http_status: pay.http_status };
}

async function getUnitPayment({ env = {}, fetchImpl, paymentId }) {
  const config = unitConfig(env);
  if (!config.configured)
    return { outcome: 'definite_not_submitted', stage: 'config',
      error_code: 'UNIT_RAIL_NOT_CONFIGURED',
      missing_env_names: config.missing_env_names,
      payment: null, http_status: null };
  let resp;
  try {
    resp = await unitRequest(config, fetchImpl || fetch, 'GET',
      '/payments/' + encodeURIComponent(String(paymentId || '')));
  } catch (e) {
    return { outcome: 'outcome_unknown', stage: 'payment_status',
      error_code: 'UNIT_PAYMENT_STATUS_QUERY_FAILED',
      payment: null, payment_id: String(paymentId || ''),
      http_status: null };
  }
  if (!resp.ok)
    return { outcome: 'outcome_unknown', stage: 'payment_status',
      error_code: 'UNIT_PAYMENT_STATUS_HTTP_' + resp.http_status,
      payment: null, payment_id: String(paymentId || ''),
      http_status: resp.http_status };
  const payment = parseUnitPayment(resp.json);
  if (!payment || payment.payment_id !== String(paymentId || '') ||
      !payment.status)
    return { outcome: 'outcome_unknown', stage: 'payment_status',
      error_code: 'UNIT_PAYMENT_STATUS_RESPONSE_UNBOUND',
      payment: null, payment_id: String(paymentId || ''),
      http_status: resp.http_status };
  return { outcome: 'payment', stage: 'payment_status',
    error_code: null, payment,
    mapped: mapUnitPaymentStatus(payment.status),
    http_status: resp.http_status };
}

function verifyUnitWebhookSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const provided = String(signature).trim()
    .replace(/^sha1=/i, '');
  const expected = crypto.createHmac('sha1', String(secret))
    .update(String(rawBody || '')).digest('base64');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/*
 * Normalize Unit webhook payloads (single object or data array).
 * Only ids/type/status/amount are extracted; raw payloads are
 * never stored or returned.
 */
function parseUnitWebhookEvents(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const items = Array.isArray(payload.data) ? payload.data
    : payload.data && typeof payload.data === 'object'
      ? [payload.data]
      : [payload];
  return items.map((item) => {
    if (!item || typeof item !== 'object') return null;
    const attrs = item.attributes || {};
    const rel = item.relationships || {};
    const paymentRel = rel.payment && rel.payment.data;
    const eventType = String(attrs.eventType || attrs.type ||
      item.event_type || item.eventType ||
      (String(item.type || '').includes('.') ? item.type : '') ||
      '').trim().toLowerCase();
    const paymentId = paymentRel && paymentRel.id
      ? String(paymentRel.id)
      : attrs.paymentId ? String(attrs.paymentId)
      : item.payment_id ? String(item.payment_id)
      : eventType.startsWith('payment.') && item.id &&
          item.type === 'achPayment' ? String(item.id) : null;
    return { event_id: item.id && paymentId !== String(item.id)
        ? String(item.id)
        : String(item.event_id || attrs.eventId || ''),
      event_type: eventType || null,
      payment_id: paymentId,
      status: attrs.status ? String(attrs.status) : null,
      amount_minor: Number.isSafeInteger(attrs.amount)
        ? attrs.amount : null,
      trace_number: attrs.traceNumber
        ? String(attrs.traceNumber).slice(0, 40) : null };
  }).filter((e) => e && (e.event_id || e.event_type));
}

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
  unitConfig, unitRailView, buildUnitCounterpartyBody,
  buildUnitPaymentBody, mapUnitPaymentStatus, parseUnitPayment,
  submitUnitAchPayment, getUnitPayment,
  verifyUnitWebhookSignature, parseUnitWebhookEvents,
  submitSftpNacha };
