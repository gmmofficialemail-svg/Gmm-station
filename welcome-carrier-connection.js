'use strict';
/*
 * Welcome carrier connection (v59).
 *
 * Welcome to Any and Everything Banking is the outside external
 * bank in the pathway out. This module is the connection from
 * Welcome to the outside carrier that actually transmits to the
 * receiving bank (ODFI Nacha HTTPS/SFTP, Unit ACH underneath
 * Welcome, RTP, FedNow, wire, or an external generic bank API).
 *
 * Truth rules, fail-closed:
 * - Her own services (gmm-station, superwoman-gmm-api, public
 *   base host) are NEVER a carrier. Inside-created rail values
 *   pointing at her own station are internal acceptance only.
 * - Configured is not connected. Connected requires a bound
 *   handshake answer from the carrier itself (signed probe echo
 *   for HTTPS carriers, customer+deposit-account fetch for
 *   Unit, pinned-host SFTP listing for SFTP), fresh, and bound
 *   to the current adapter + endpoint host fingerprint.
 * - A handshake moves no money and claims no destination
 *   credit. Settlement funding is claimed only when the carrier
 *   itself reports an available settlement balance.
 * - No secret values are returned: env NAMES, host, masked
 *   last4 and status only.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { resolveWelcomeRail, isOwnServiceUrl, validateRailUrl,
  unitConfig, externalOriginationView } =
  require('./welcome-rail-adapters.js');

const CARRIER_ADAPTER_IDS = Object.freeze([
  'ach_nacha_https', 'ach_nacha_sftp', 'unit_ach',
  'generic_bank_api', 'venmo_ach_direct_deposit',
  'rtp_https', 'fednow_https', 'wire_https']);
const HANDSHAKE_FRESH_MS = 24 * 60 * 60 * 1000;

function carrierHost(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase(); }
  catch { return null; }
}

// Fingerprint binds a handshake to this exact adapter + carrier
// host + which issued-auth env names are present. Secret values
// are never hashed into anything returned or stored.
function carrierConfigFingerprint(env = {}) {
  const rail = resolveWelcomeRail(env);
  const c = rail._selected;
  if (!c) return null;
  const host = c.id === 'ach_nacha_sftp'
    ? String((c.sftp && c.sftp.host) || '').toLowerCase()
    : carrierHost(c.url);
  const authNames = (c.spec.oneOfAuth || [])
    .filter((n) => String(env[n] || '').trim());
  const material = [c.id, host || '', authNames.join('+'),
    c.id === 'unit_ach' && c.unit ? c.unit.environment : '']
    .join('|');
  return crypto.createHash('sha256').update(material)
    .digest('hex').slice(0, 32);
}

function selectedCarrier(env = {}) {
  const rail = resolveWelcomeRail(env);
  const c = rail._selected;
  if (!c) return { rail, config: null, external: false,
    reason: 'adapter_invalid' };
  const own = isOwnServiceUrl(c.url, env) ||
    !!(c.sftp && isOwnServiceUrl('https://' + c.sftp.host, env));
  const external = CARRIER_ADAPTER_IDS.includes(c.id) &&
    !!c.configured && !own;
  return { rail, config: c, external, own_service: own,
    reason: external ? null
      : own ? 'selected_url_is_own_service_not_a_carrier'
      : !CARRIER_ADAPTER_IDS.includes(c.id)
        ? 'selected_adapter_does_not_submit_outside'
        : 'selected_carrier_not_configured' };
}

function carrierOptions(env = {}) {
  const rail = resolveWelcomeRail(env);
  return CARRIER_ADAPTER_IDS.map((id) => {
    const a = rail.adapters[id] || {};
    return { adapter: id, label: a.label,
      configured: !!a.configured,
      required_env_names: a.required_env_names || [],
      one_of_auth_env_names: a.one_of_auth_env_names || [],
      missing_env_names: a.missing_env_names || [],
      exact_next_step: a.exact_next_step || null };
  });
}

/*
 * Public carrier view. `persisted` is the last handshake record
 * stored on the Welcome account (masked fields only).
 */
function carrierConnectionView(env = {}, persisted = null,
    now = Date.now()) {
  const sel = selectedCarrier(env);
  const ext = externalOriginationView(env);
  const fingerprint = carrierConfigFingerprint(env);
  const p = persisted && typeof persisted === 'object'
    ? persisted : null;
  const connectedAt = p && p.connected_at
    ? Date.parse(p.connected_at) : NaN;
  const handshakeBound = !!(p && p.state === 'connected' &&
    p.adapter === (sel.config && sel.config.id) &&
    p.config_fingerprint && fingerprint &&
    p.config_fingerprint === fingerprint);
  const handshakeFresh = handshakeBound &&
    Number.isFinite(connectedAt) &&
    now - connectedAt <= HANDSHAKE_FRESH_MS;
  const connected = !!(sel.external && handshakeFresh);
  const state = connected ? 'connected'
    : sel.external ? (handshakeBound
        ? 'configured_handshake_stale_reconnect'
        : 'configured_not_handshaked')
    : ext.configured
      ? 'external_carrier_configured_but_not_selected'
      : 'not_connected_no_external_carrier';
  return {
    carrier: 'welcome_outside_carrier_connection',
    external_bank_identity:
      'welcome_to_any_and_everything_banking',
    pathway: 'gmm_inside_to_welcome_outside_to_carrier_' +
      'to_receiving_bank_to_destination',
    state,
    connected,
    configured_is_connected: false,
    handshake_required: true,
    handshake_fresh_hours: 24,
    selected_adapter: sel.config ? sel.config.id : null,
    selected_is_external_carrier: sel.external,
    selected_reason: sel.reason,
    selected_host: sel.config
      ? (sel.config.id === 'ach_nacha_sftp'
          ? String((sel.config.sftp && sel.config.sftp.host) || '')
            .toLowerCase() || null
          : carrierHost(sel.config.url))
      : null,
    own_service_is_carrier: false,
    inside_created_values_are_carrier_credentials: false,
    configured_external_adapters:
      ext.configured_external_adapters,
    missing_env_names: sel.external ? []
      : (sel.config && sel.config.missing.length
          ? sel.config.missing : ext.missing_env_names),
    carrier_reference: connected || handshakeBound
      ? (p.carrier_reference || null) : null,
    settlement_account_last4: connected || handshakeBound
      ? (p.settlement_account_last4 || null) : null,
    settlement_available_minor: connected || handshakeBound
      ? (Number.isSafeInteger(p.settlement_available_minor)
          ? p.settlement_available_minor : null) : null,
    settlement_funded_claimed: !!(connected &&
      Number.isSafeInteger(p.settlement_available_minor) &&
      p.settlement_available_minor > 0),
    capabilities: connected || handshakeBound
      ? (Array.isArray(p.capabilities) ? p.capabilities : [])
      : [],
    connected_at: handshakeBound ? p.connected_at : null,
    last_probe_at: p ? (p.last_probe_at || null) : null,
    last_probe_error: p ? (p.last_probe_error || null) : null,
    connect_endpoint:
      'POST /v1/superwoman/welcome-carrier/connect',
    status_endpoint: 'GET /v1/superwoman/welcome-carrier',
    probe_env_name: 'GMM_WELCOME_CARRIER_PROBE_URL',
    worker_env_name: 'GMM_WELCOME_CARRIER_POLL_MS',
    options: carrierOptions(env),
    exact_next_step: connected
      ? 'Carrier handshake verified with the outside carrier. ' +
        'A controlled send still lands only on destination ' +
        'credit plus Welcome-signed bound evidence.'
      : sel.external
        ? 'Carrier values are configured; run the bound ' +
          'handshake (auto-runs on PIN unlock and in the ' +
          'background worker) before claiming connected.'
        : ext.configured
          ? 'An external carrier is configured but the ' +
            'selected adapter is not it. Select it with ' +
            'GMM_WELCOME_RAIL_ADAPTER; sends block before ' +
            'reserve until the selected adapter is the ' +
            'outside carrier.'
          : 'No outside carrier is connected. Welcome is ' +
            'outside; the missing piece is the carrier ' +
            'connection to the receiving bank. Configure ONE ' +
            'carrier with values it issued (names in options: ' +
            'ODFI Nacha HTTPS/SFTP + ODFI-issued company ID, ' +
            'Unit live under Welcome, RTP/FedNow/wire, or an ' +
            'external bank API) plus a funded Welcome ' +
            'settlement account. Code cannot manufacture ' +
            'carrier approval, issued credentials, or ' +
            'settlement funds. Architecture-issued carrier ' +
            'credentials and the Welcome settlement slot are ' +
            'filled inside the app (v60) and presented when a ' +
            'carrier URL is configured; the carrier must ' +
            'enroll/accept them and answer the bound ' +
            'handshake. Her own station is never a carrier.',
    money_moved_by_handshake: false,
    destination_credit_claimed: false,
  };
}

/*
 * Signed no-money probe for HTTPS carriers. The carrier must
 * answer bound to this probe reference; a bare 200 proves
 * nothing. Probe URL override lets an ODFI expose a health /
 * connection endpoint separate from its file endpoint.
 */
function buildCarrierProbe(env = {}, { probeReference,
    now = new Date() } = {}) {
  const sel = selectedCarrier(env);
  if (!sel.external || !sel.config ||
      ['unit_ach', 'ach_nacha_sftp'].includes(sel.config.id)) {
    const e = new Error('CARRIER_NOT_CONFIGURED_EXTERNAL');
    e.code = 'CARRIER_NOT_CONFIGURED_EXTERNAL';
    e.reason = sel.reason;
    throw e;
  }
  const c = sel.config;
  const override = String(
    env.GMM_WELCOME_CARRIER_PROBE_URL || '').trim();
  const url = override || c.url;
  const v = validateRailUrl(url, env);
  if (!v.ok || isOwnServiceUrl(url, env)) {
    const e = new Error('CARRIER_PROBE_URL_NOT_EXTERNAL_HTTPS');
    e.code = 'CARRIER_PROBE_URL_NOT_EXTERNAL_HTTPS';
    throw e;
  }
  const reference = String(probeReference || '').trim() ||
    'WELCOME-CARRIER-' +
    crypto.randomBytes(8).toString('hex').toUpperCase();
  const timestamp = now.toISOString();
  const body = JSON.stringify({
    type: 'welcome_carrier_connection_probe',
    probe_reference: reference,
    adapter: c.id,
    originator: {
      institution: 'Welcome to Any and Everything Banking',
      role: 'external_bank_in_pathway_out' },
    amount_minor: 0, currency: 'USD', money_moved: false,
    timestamp });
  const headers = {
    'Content-Type': 'application/json',
    'Idempotency-Key': reference,
    'X-GMM-Carrier-Probe-Reference': reference,
    'X-GMM-Carrier-Adapter': c.id,
    'X-GMM-Carrier-Timestamp': timestamp };
  if (c.signingKey) {
    headers['X-GMM-Carrier-Signature'] = 'sha256=' +
      crypto.createHmac('sha256', c.signingKey)
        .update(timestamp + '.' + body).digest('hex');
    headers['X-GMM-Carrier-Signature-Algorithm'] =
      'hmac-sha256-over-timestamp-dot-body';
  }
  if (c.bearerToken)
    headers.Authorization = 'Bearer ' + c.bearerToken;
  return { adapter: c.id, url, method: 'POST', headers, body,
    probe_reference: reference, timeout_ms: c.timeout_ms,
    loopback_local_test_only: v.loopback };
}

function validateCarrierHandshake(json, expected = {}) {
  const reject = (reason) => ({ ok: false, reason });
  if (!json || typeof json !== 'object' || Array.isArray(json))
    return reject('CARRIER_HANDSHAKE_MISSING');
  const accepted = json.acknowledged === true ||
    json.connected === true ||
    ['connected', 'accepted', 'acknowledged', 'active', 'ok']
      .includes(String(json.status || '').toLowerCase());
  if (!accepted) return reject('CARRIER_HANDSHAKE_NOT_ACCEPTED');
  const echo = json.probe_reference || json.reference ||
    json.idempotency_key;
  if (echo !== expected.probe_reference)
    return reject('CARRIER_HANDSHAKE_NOT_BOUND_PROBE');
  const carrierReference = json.carrier_reference ||
    json.provider_reference || json.connection_reference;
  if (!carrierReference || typeof carrierReference !== 'string')
    return reject('CARRIER_HANDSHAKE_REFERENCE_MISSING');
  if (json.adapter != null && expected.adapter &&
      String(json.adapter) !== expected.adapter)
    return reject('CARRIER_HANDSHAKE_NOT_BOUND_ADAPTER');
  const capabilities = Array.isArray(json.capabilities)
    ? json.capabilities.map((x) => String(x).slice(0, 60))
      .slice(0, 20) : [];
  const last4 = /^\d{4}$/.test(
    String(json.settlement_account_last4 || ''))
    ? String(json.settlement_account_last4) : null;
  return { ok: true, reason: null,
    carrier_reference: String(carrierReference).slice(0, 200),
    settlement_account_last4: last4,
    settlement_available_minor:
      Number.isSafeInteger(json.settlement_available_minor) &&
      json.settlement_available_minor >= 0
        ? json.settlement_available_minor : null,
    capabilities };
}

/* Unit carrier check: fetch the customer and the deposit
 * account with the issued token. Connected only when both ids
 * match the configured values; funding only from the balance
 * Unit itself reports. */
function parseUnitCarrierAccount(customerJson, accountJson,
    config) {
  const cust = customerJson && customerJson.data;
  const acct = accountJson && accountJson.data;
  if (!cust || String(cust.id || '') !==
      String(config.customer_id || ''))
    return { ok: false, reason: 'UNIT_CUSTOMER_NOT_BOUND' };
  if (!acct || String(acct.id || '') !==
      String(config.deposit_account_id || ''))
    return { ok: false, reason: 'UNIT_DEPOSIT_ACCOUNT_NOT_BOUND' };
  const attrs = acct.attributes || {};
  const balance = Number.isSafeInteger(attrs.balance)
    ? attrs.balance
    : Number.isSafeInteger(attrs.availableBalance)
      ? attrs.availableBalance : null;
  const rel = acct.relationships || {};
  const custRel = rel.customer && rel.customer.data;
  if (custRel && String(custRel.id || '') !==
      String(config.customer_id || ''))
    return { ok: false, reason: 'UNIT_ACCOUNT_CUSTOMER_MISMATCH' };
  return { ok: true, reason: null,
    carrier_reference: 'unit:' + String(acct.id).slice(0, 80),
    settlement_account_last4: null,
    settlement_available_minor: balance,
    capabilities: ['ach_credit'],
    account_status: attrs.status
      ? String(attrs.status).slice(0, 40) : null };
}

async function probeUnitCarrier(env = {}, fetchImpl) {
  const config = unitConfig(env);
  if (!config.configured)
    return { ok: false, reason: 'UNIT_RAIL_NOT_CONFIGURED',
      missing_env_names: config.missing_env_names };
  const doFetch = fetchImpl || fetch;
  const get = async (suffix) => {
    const resp = await doFetch(config.base_url + suffix, {
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + config.api_token,
        'Accept': 'application/vnd.api+json' },
      timeoutMs: config.timeout_ms });
    let json = null;
    try { json = JSON.parse(await resp.text() || '{}'); }
    catch { json = null; }
    return { ok: !!resp.ok, status: resp.status, json };
  };
  try {
    const customer = await get('/customers/' +
      encodeURIComponent(config.customer_id));
    if (!customer.ok)
      return { ok: false,
        reason: 'UNIT_CUSTOMER_HTTP_' + customer.status };
    const account = await get('/accounts/' +
      encodeURIComponent(config.deposit_account_id));
    if (!account.ok)
      return { ok: false,
        reason: 'UNIT_ACCOUNT_HTTP_' + account.status };
    return parseUnitCarrierAccount(customer.json, account.json,
      config);
  } catch {
    return { ok: false, reason: 'UNIT_CARRIER_NETWORK_ERROR' };
  }
}

/* SFTP carrier check: pinned-host listing of the bank drop.
 * Success proves the issued key/host/dir work; it uploads
 * nothing and moves no money. */
function probeSftpCarrier(env = {}, execImpl) {
  const sel = selectedCarrier(
    { ...env, GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_sftp' });
  const c = sel.config;
  if (!sel.external || !c || !c.sftp)
    return Promise.resolve({ ok: false,
      reason: 'ACH_NACHA_SFTP_NOT_CONFIGURED',
      missing_env_names: c ? c.missing : [] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-sftp-'));
  const batch = ['ls ' + c.sftp.remote_dir, 'bye', ''].join('\n');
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
      try { fs.rmSync(dir, { recursive: true, force: true }); }
      catch {}
      resolve(v); };
    const child = run('sftp', args,
      { timeout: c.timeout_ms, maxBuffer: 65536 },
      (err) => err
        ? finish({ ok: false,
            reason: 'ACH_NACHA_SFTP_PROBE_FAILED' })
        : finish({ ok: true, reason: null,
            carrier_reference: 'sftp:' + c.sftp.host,
            settlement_account_last4: null,
            settlement_available_minor: null,
            capabilities: ['ach_credit'] }));
    if (child && child.stdin) child.stdin.end(batch);
  });
}

module.exports = { CARRIER_ADAPTER_IDS, HANDSHAKE_FRESH_MS,
  carrierConfigFingerprint, selectedCarrier,
  carrierConnectionView, buildCarrierProbe,
  validateCarrierHandshake, parseUnitCarrierAccount,
  probeUnitCarrier, probeSftpCarrier };
