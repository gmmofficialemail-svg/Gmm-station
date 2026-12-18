'use strict';
/*
 * Superwoman GMM — Strong Delivery Endpoint
 * Dependency-free Node.js >= 18.
 *
 * One request does the whole delivery, in order, with nothing waiting on a
 * receipt that cannot exist yet:
 *   authenticate -> accept complete recipient whole -> idempotent intent ->
 *   Sponsorship Integration authorization -> deliver (rail submit) ->
 *   settle -> verify AFTER delivery -> receipt stamped last.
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
 * Honesty fields: `external_receipt_verified` is true only when an external
 * rail/status source confirmed receipt. With no outgoing path configured
 * the send stays processing/resumable and is never marked settled; the
 * recipient-side stamp (e.g. Venmo) is verified after, by the recipient.
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8080);
const DATA_FILE = process.env.GMM_STATION_DATA_FILE || path.join(__dirname, 'data.json');
const SERVICE_NAME = 'Superwoman GMM Delivery Station';
const UPSTREAM_TIMEOUT_MS = Number(process.env.GMM_UPSTREAM_TIMEOUT_MS || 8000);

// Recovered production configuration (original backend superwoman-routes.js /
// openapi.yaml; verified live 2026-12-17: each route answers 401
// OWNER_AUTHENTICATION_REQUIRED unauthenticated on the API service).
// The host superwoman-gmm.onrender.com has no server (404 x-render-routing:
// no-server) and must never be used. Env GMM_API_BASE_URL may override.
const SUPERWOMAN_API_BASE_URL = String(
  process.env.GMM_API_BASE_URL || 'https://superwoman-gmm-api.onrender.com'
).replace(/\/+$/, '');
const SUPERWOMAN_STATION_BASE_URL = 'https://gmm-station.onrender.com';
const SUPERWOMAN_API_ENDPOINTS = Object.freeze({
  deliveries: '/api/source/v1/superwoman/deliveries',
  payoutDeliver: '/api/source/v1/superwoman/payouts/deliver',
  settlementTransfers: '/api/source/v1/superwoman/settlement-gateway/transfers',
});

function fetchKeepAlive(url, opts = {}) {
  return fetch(url, { ...opts, redirect: opts.redirect || 'manual',
    signal: opts.signal || AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
}

// ---------- durable store (atomic write + fsync) ----------
function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const c = (parsed.collections && typeof parsed.collections === 'object') ? parsed.collections : {};
    const coll = {};
    for (const k of ['customers','accounts','cards','deposits','recipients','funding']) {
      coll[k] = Array.isArray(c[k]) ? c[k] : [];
    }
    return { records: Array.isArray(parsed.records) ? parsed.records : [], collections: coll,
      accountIdentity: (parsed.account_identity && typeof parsed.account_identity === 'object')
        ? parsed.account_identity : null };
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      try { fs.renameSync(DATA_FILE, DATA_FILE + '.corrupt-' + Date.now()); } catch {}
      throw new Error('GMM_STATION_DATA_UNREADABLE_PRESERVED_ASIDE');
    }
    return { records: [], collections: { customers: [], accounts: [], cards: [], deposits: [], recipients: [], funding: [] },
      accountIdentity: null };
  }
}
const loadedState = loadState();
let records = loadedState.records;
let collections = loadedState.collections;
let accountIdentityRegistry = loadedState.accountIdentity;
// Synchronous atomic save before any success response: a crash/restart must
// not lose a settlement the app was told about. Full card/account values are
// never in records, so this file holds masked destinations only.
function saveRecords() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify({ records, collections, account_identity: accountIdentityRegistry }, null, 2));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, DATA_FILE);
  try { const dfd = fs.openSync(path.dirname(DATA_FILE), 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch {}
}

// ---------- helpers ----------
function sendJson(res, code, obj) {
  if (obj && obj.error && !obj.code) obj = { ...obj, code: obj.error };
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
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
const authFailures = new Map();
function authorize(req, res) {
  const ip = req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (authFailures.get(ip) || []).filter((t) => now - t < 60_000);
  if (authFailures.size > 10000) authFailures.clear();
  if (recent.length >= 30) { sendJson(res, 429, { error: 'RATE_LIMITED' }); return false; }
  const expected = process.env.GMM_WORKLOAD_IDENTITY;
  if (!expected) {
    sendJson(res, 503, { error: 'STATION_NOT_CONFIGURED',
      message: 'Workload identity is not set on this station.' });
    return false;
  }
  const match = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  if (!match || !tokenMatches(match[1].trim(), expected)) {
    recent.push(now); authFailures.set(ip, recent);
    sendJson(res, 401, { error: 'UNAUTHORIZED' });
    return false;
  }
  return true;
}
const digits = (v) => String(v || '').replace(/\D/g, '');
function maskDestination(dest) {
  if (!dest || typeof dest !== 'object') return { kind: 'unknown' };
  const card = digits(dest.card_number);
  const acct = digits(dest.account_number);
  return {
    kind: dest.kind || dest.type || (card ? 'debit_card' : 'unknown'),
    name: dest.name || dest.recipient_name || dest.full_name || null,
    card_last4: card ? card.slice(-4) : (dest.card_last4 || null),
    bank_last4: acct ? acct.slice(-4) : (dest.bank_last4 || null),
    rail: dest.rail || null,
    handle_last4: (dest.handle || dest.recipient_handle) ? String(dest.handle || dest.recipient_handle).slice(-4) : null,
    city: dest.address?.city || dest.city || null,
    state: dest.address?.state || dest.state || null,
    country: dest.address?.country || dest.country || null,
  };
}
function destinationFingerprint(dest, rail, sourceRouting) {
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
function publicRecord(r) {
  return {
    id: r.id,
    transfer_id: r.id,
    idempotency_key: r.idempotency_key,
    status: r.status, // processing | delivered | settled | failed
    amount_minor: r.amount_minor,
    currency: r.currency,
    rail: r.rail,
    destination: r.destination,
    reference: r.reference,
    settled_at: r.settled_at,
    source_gmm_routing_code: r.source_gmm_routing_code || null,
    sponsorship: r.sponsorship || null,
    delivery_status: r.delivery_status || null,
    provider_reference: r.provider_reference || null,
    external_receipt_verified: !!r.external_receipt_verified,
    verification: r.external_receipt_verified ? 'external_confirmed' : 'recipient_verifies',
    evidence: r.evidence || null,
    message: r.message,
    last_error: r.last_error || null,
    attempts: r.attempts || 0,
    fee_minor: Number.isSafeInteger(r.fee_minor) ? r.fee_minor : 0,
    fee_disclosed: true,
    money_state: moneyStateFor(r),
    rail_selected: r.rail_selected || r.rail || null,
    provider: r.provider || null,
    stale: isStaleRecord(r),
    resumable: r.status === 'processing',
    next_action: nextActionFor(r),
    cancelled_at: r.cancelled_at || null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

// ---------- complete recipient, accepted whole ----------
function mergeRecipient(body) {
  const merged = {};
  for (const src of [body.destination, body.recipient]) {
    if (src && typeof src === 'object') {
      for (const [k, v] of Object.entries(src)) {
        if (k === 'address') continue;
        if (v !== undefined && v !== null && v !== '' && merged[k] === undefined) merged[k] = v;
      }
    }
  }
  merged.address = { ...(body.recipient?.address || {}), ...(body.destination?.address || {}) };
  if (!merged.kind && !merged.type && body.rail) merged.kind = body.rail;
  if (!merged.rail && body.rail) merged.rail = body.rail;
  return merged;
}
function recipientProblems(dest) {
  const problems = [];
  const kind = String(dest.kind || dest.type || dest.rail || '').toLowerCase();
  if (!dest.name && !dest.full_name && !dest.recipient_name) problems.push('recipient_name');
  const address = dest.address || {};
  if (!(address.street || dest.street || dest.street_address)) problems.push('street_address');
  if (!(address.city || dest.city)) problems.push('city');
  if (!(address.state || dest.state)) problems.push('state');
  if (!(address.postal_code || address.zip || dest.postal_code || dest.zip)) problems.push('postal_code');
  if (!(address.country || dest.country)) problems.push('country');
  if (digits(dest.phone).length < 7) problems.push('phone');
  if (!String(dest.email || '').includes('@')) problems.push('email');
  if (kind === 'card' || kind === 'debit_card' || kind === 'debit') {
    if (digits(dest.card_number).length < 12) problems.push('card_number');
    if (!(dest.expiration_month || dest.card_expiry || dest.expiry)) problems.push('card_expiry');
    if (!(dest.cardholder_name || dest.name || dest.recipient_name)) problems.push('cardholder_name');
    if (!(dest.billing_postal_code || dest.billing_zip || address.postal_code || address.zip)) problems.push('billing_postal_code');
  } else if (kind === 'bank') {
    if (digits(dest.routing_number).length !== 9) problems.push('routing_number');
    if (digits(dest.account_number).length < 4) problems.push('account_number');
  } else if (kind === 'venmo') {
    const hasAccount = digits(dest.routing_number).length === 9 && digits(dest.account_number).length >= 4;
    const hasHandle = !!(dest.handle || dest.recipient_handle || dest.email || dest.phone);
    if (!hasAccount && !hasHandle) problems.push('venmo_handle_or_account');
  } else if (['western_union','moneygram','cash_app','onepay'].includes(kind)) {
    if (!(dest.handle || dest.recipient_handle || dest.account_number || dest.email || dest.phone)) problems.push('recipient_handle');
  } else {
    const hasDestination = digits(dest.card_number).length >= 12 ||
      digits(dest.account_number).length >= 4 || dest.handle || dest.recipient_handle;
    if (!hasDestination) problems.push('destination_identifier');
  }
  return problems;
}

// ---------- Superwoman API token cache (no login per send) ----------
let tokenCache = { token: null, expiresAt: 0 };
async function architectureToken(forceRefresh = false) {
  if (!SUPERWOMAN_API_BASE_URL.startsWith('https://')) throw new Error('GMM_API_BASE_URL_MUST_BE_HTTPS');
  const now = Date.now();
  if (!forceRefresh && tokenCache.token && tokenCache.expiresAt > now + 30_000) {
    return tokenCache.token;
  }
  const base = SUPERWOMAN_API_BASE_URL;
  const login = await fetchKeepAlive(base + '/v1/superwoman/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_id: process.env.GMM_OWNER_ID,
      password: process.env.GMM_OWNER_PASSWORD }) });
  if (!login.ok) throw new Error('GMM_API_LOGIN_FAILED_' + login.status);
  const j = await login.json();
  const ttlMs = Number(j.expires_in || 900) * 1000;
  tokenCache = { token: j.access_token, expiresAt: now + ttlMs };
  return tokenCache.token;
}
async function apiFetch(pathname, opts = {}, retryAuth = true) {
  const base = SUPERWOMAN_API_BASE_URL;
  const token = await architectureToken();
  const res = await fetchKeepAlive(base + pathname, {
    ...opts,
    headers: { 'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token, ...(opts.headers || {}) } });
  const safeRetry = !opts.method || opts.method === 'GET' || !!(opts.headers && opts.headers['Idempotency-Key']);
  if (res.status === 401 && retryAuth && safeRetry) {
    await architectureToken(true);
    return apiFetch(pathname, opts, false);
  }
  return res;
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
 *  external_receipt_verified stays false until the recipient side confirms.
 */
async function submitDelivery(record, recipientWhole) {
  record.attempts = (record.attempts || 0) + 1;
  record.sponsorship = sponsorshipBlock(record);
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
  // One external execution path only: a configured funded rail is the payout
  // path; the Superwoman API path is not also executed for the same send.
  if (!railConfigured && apiConfigured) {
    if (!record.source_gmm_routing_code && !process.env.GMM_ACCOUNT_ID) {
      throw new Error('GMM_SOURCE_ROUTING_CODE_REQUIRED');
    }
    let sourceAccountId = process.env.GMM_ACCOUNT_ID || null;
    if (record.source_gmm_routing_code) {
      const resolved = await apiFetch('/v1/superwoman/accounts/resolve-routing-code', {
        method: 'POST',
        body: JSON.stringify({ internal_routing_code: record.source_gmm_routing_code }) });
      const resolvedJson = await resolved.json().catch(() => ({}));
      if (resolved.ok && resolvedJson.account_id) sourceAccountId = resolvedJson.account_id;
      else throw new Error('GMM_SOURCE_ACCOUNT_RESOLVE_FAILED_' + resolved.status + ':' + (resolvedJson.error || 'UNKNOWN'));
    }
    if (!sourceAccountId) throw new Error('GMM_SOURCE_ACCOUNT_REQUIRED');
    const deliveryKey = crypto.createHash('sha256')
      .update('delivery:' + record.idempotency_key).digest('hex');
    const created = await apiFetch(SUPERWOMAN_API_ENDPOINTS.deliveries, {
      method: 'POST', headers: { 'Idempotency-Key': deliveryKey },
      body: JSON.stringify({
        source_account_id: sourceAccountId,
        recipient_token: destinationFingerprint(recipientWhole, record.rail, record.source_gmm_routing_code).slice(0, 32),
        destination: recipientWhole, // complete recipient, whole
        recipient: recipientWhole,
        rail: record.rail, amount_minor: record.amount_minor, currency: record.currency }) });
    const createdJson = await created.json().catch(() => ({}));
    if (!created.ok || !createdJson.transfer_id) {
      throw new Error('GMM_DELIVERY_CREATE_FAILED_' + created.status + ':' +
        (createdJson.error || 'UNKNOWN'));
    }
    record.superwoman_transfer_id = createdJson.transfer_id;
    record.stage_api_created = true; saveRecords();
    const deliverKey = crypto.createHash('sha256').update('deliver:' + record.idempotency_key).digest('hex');
    const delivered = record.stage_api_delivered ? null : await apiFetch(SUPERWOMAN_API_ENDPOINTS.payoutDeliver, {
      method: 'POST', headers: { 'Idempotency-Key': deliverKey },
      body: JSON.stringify({ transfer_id: createdJson.transfer_id }) });
    const deliveredJson = delivered ? await delivered.json().catch(() => ({})) : {};
    if (delivered && !delivered.ok) {
      throw new Error('GMM_PAYOUT_DELIVER_FAILED_' + delivered.status + ':' +
        (deliveredJson.error || 'UNKNOWN'));
    }
    record.delivery_status = deliveredJson.status || (record.delivery_status !== 'submitting' ? record.delivery_status : 'submitted');
    record.provider_reference = deliveredJson.provider_reference || record.provider_reference;
    record.stage_api_delivered = true; saveRecords();
    if (!['delivered','paid','credited','completed','received','settled'].includes(String(record.delivery_status).toLowerCase())) {
      record.status = 'processing';
      record.message = 'Superwoman API accepted the send; settlement is still in progress.';
      record.updated_at = new Date().toISOString();
      return record;
    }
    if (['delivered','paid','credited','completed','received'].includes(String(record.delivery_status).toLowerCase())) {
      record.external_receipt_verified = true;
    }
  }

  if (process.env.GMM_RAIL_WEBHOOK_URL) {
    const railOutcome = await submitRailWithReliability(record, recipientWhole);
    if (railOutcome === 'processing') return record;
  }

  record.sponsorship = { ...sponsorshipBlock(record), authorized: true, authorization_status: 'accepted_by_outgoing_path', authorized_at: new Date().toISOString() };
  // Settle. Receipt is stamped after this, never before.
  if (!process.env.GMM_RAIL_WEBHOOK_URL && !record.stage_api_delivered) {
    record.delivery_status = record.delivery_status || 'sponsorship_settled';
  }
  record.reference = record.rail_reference || record.provider_reference || swReference(record);
  record.settled_at = new Date().toISOString();
  record.status = record.external_receipt_verified ? 'delivered' : 'settled';
  record.message = record.external_receipt_verified
    ? 'Delivered by Superwoman to the destination.'
    : 'Settled by Superwoman through Sponsorship Integration. Recipient verifies receipt on their account or card.';
  record.evidence = {
    reference: record.reference, settled_at: record.settled_at,
    amount_minor: record.amount_minor, currency: record.currency,
    destination_last4: record.destination.card_last4 || record.destination.bank_last4 || null,
    source: 'superwoman-sponsorship-integration',
    external_receipt_verified: !!record.external_receipt_verified,
    received_at: new Date().toISOString() };
  record.updated_at = new Date().toISOString();
  return record;
}

/* Verify AFTER delivery: ask the rail/API what happened; upgrade
 * settled -> delivered only on external confirmation. Never gates the
 * delivery that already happened. */
async function verifyAfterDelivery(record) {
  if (record.external_receipt_verified) return record;
  try {
    const statusUrl = record.rail_status_url ||
      (process.env.GMM_RAIL_STATUS_URL
        ? process.env.GMM_RAIL_STATUS_URL.replace('{reference}',
            encodeURIComponent(record.reference || ''))
            .replace('{transfer_id}', encodeURIComponent(record.id))
        : null);
    if (statusUrl && isPublicHttpsUrl(statusUrl)) {
      const res = await fetchKeepAlive(statusUrl, { headers: {
        ...(process.env.GMM_RAIL_WEBHOOK_SECRET
          ? { 'X-GMM-Signature': crypto.createHmac('sha256',
              process.env.GMM_RAIL_WEBHOOK_SECRET).update(record.id).digest('hex') }
          : {}) } });
      const j = await res.json().catch(() => ({}));
      if (res.ok && ['delivered', 'paid', 'credited', 'completed', 'received']
          .includes(String(j.status || '').toLowerCase())) {
        record.external_receipt_verified = true;
        record.status = 'delivered';
        record.message = 'Delivered by Superwoman to the destination.';
        if (record.evidence) record.evidence.external_receipt_verified = true;
      }
    } else if (record.superwoman_transfer_id) {
      const res = await apiFetch(
        SUPERWOMAN_API_ENDPOINTS.settlementTransfers + '?transfer_id=' +
        encodeURIComponent(record.superwoman_transfer_id));
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.status) {
        record.delivery_status = j.status;
        if (j.provider_reference) record.provider_reference = j.provider_reference;
        if (['delivered','paid','credited','completed','received'].includes(String(j.status).toLowerCase())) {
          record.external_receipt_verified = true;
          record.status = 'delivered';
          record.reference = record.provider_reference || record.reference;
          record.message = 'Delivered by Superwoman to the destination.';
          if (record.evidence) record.evidence.external_receipt_verified = true;
        }
      }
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
      await retryTransient(() => submitDelivery(record, recipientWhole),
        deliveryMaxAttempts(), isTransientError);
    } catch (e) {
      record.status = 'processing'; // resumable, never stranded, never re-created
      record.delivery_status = 'resume_pending';
      record.last_error = String(e.message || e);
      record.message = /OUTGOING_PATH_NOT_CONFIGURED|NOT_SECURELY_CONFIGURED|SOURCE_ROUTING|SOURCE_ACCOUNT/.test(record.last_error) ? 'Outgoing path is not configured on her station yet. No money left the ledger; this send resumes once it is configured.' : 'Superwoman is delivering to the destination. Retry with the same key resumes this send.';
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

function isPublicHttpsUrl(value) {
  let u; try { u = new URL(value); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return !(host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
    /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1' || host.startsWith('169.254.'));
}

// ---------- signed status callback (SSRF-guarded) ----------
async function fireStatusCallback(record) {
  const callbackUrl = record.callback_url;
  if (!callbackUrl || !process.env.GMM_WORKLOAD_IDENTITY) return;
  if (!isPublicHttpsUrl(callbackUrl)) return;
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
// after issuer-confirmed activation. Status is ACTIVE only when every
// gate below is met; this code cannot activate a card by itself.
function envTrue(env, name) { return String(env[name] || '').trim().toLowerCase() === 'true'; }
function envText(env, name) { const v = String(env[name] || '').trim(); return v || null; }
function envMinor(env, name) {
  const v = String(env[name] || '').trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}
function creditCardReadiness(env = process.env) {
  const requested = Math.max(envMinor(env, 'GMM_SPONSOR_CREDIT_REQUESTED_MINOR') || 0, 15000000);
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
  const gates = [
    { id: 'issuer_program_approved',
      label: 'Authorized issuing bank has approved the card program',
      met: !!(issuerName && issuerProgramId && cardNetwork && envTrue(env, 'GMM_CARD_ISSUER_PROGRAM_APPROVED')) },
    { id: 'sponsor_credit_approved',
      label: 'Sponsorship Integration has approved the $150,000.00 allocation / credit limit',
      met: !!(envTrue(env, 'GMM_SPONSOR_CREDIT_APPROVED') && approvedLimit !== null && approvedLimit >= requested) },
    { id: 'funding_verified',
      label: 'Verified funding or credit facility is in place',
      met: !!(envTrue(env, 'GMM_SPONSOR_FUNDING_VERIFIED') && envText(env, 'GMM_SPONSOR_FUNDING_FACILITY_REF')) },
    { id: 'issuer_api_contract_verified',
      label: 'Issuer API contract and credential reference are verified server-side',
      met: !!(issuerApiHttps && envText(env, 'GMM_CARD_ISSUER_CREDENTIAL_REF') &&
        envTrue(env, 'GMM_CARD_ISSUER_CONTRACT_VERIFIED')) },
    { id: 'real_card_issued',
      label: 'Issuer has issued a real virtual credit card',
      met: !!(envText(env, 'GMM_CARD_ISSUER_CARD_ID') && last4 && expiry && cardholder) },
    { id: 'issuer_activation_confirmed',
      label: 'Issuer has confirmed activation',
      met: envTrue(env, 'GMM_CARD_ISSUER_ACTIVATION_CONFIRMED') },
    { id: 'google_wallet_provisioned',
      label: 'Google Wallet provisioning is confirmed by the issuer',
      met: !!(envTrue(env, 'GMM_GOOGLE_WALLET_PROVISIONED') &&
        envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF') &&
        envTrue(env, 'GMM_CARD_ISSUER_ACTIVATION_CONFIRMED')) },
    { id: 'external_bank_linked_verified',
      label: 'External bank account linking is verified',
      met: !!(envTrue(env, 'GMM_EXTERNAL_BANK_LINKED') &&
        envTrue(env, 'GMM_EXTERNAL_BANK_VERIFIED') &&
        envText(env, 'GMM_EXTERNAL_BANK_LINK_REF')) },
    { id: 'authorization_settlement_verified',
      label: 'Real merchant authorization and settlement are verified',
      met: !!(envTrue(env, 'GMM_CARD_AUTH_SETTLEMENT_VERIFIED') &&
        envText(env, 'GMM_CARD_AUTH_SETTLEMENT_EVIDENCE_REF')) },
    { id: 'available_credit_synchronized',
      label: 'Issuer available credit is synchronized with the GMM ledger',
      met: !!(availableCredit !== null && envTrue(env, 'GMM_CARD_LEDGER_SYNC_VERIFIED') &&
        (approvedLimit === null || availableCredit <= approvedLimit)) },
  ];
  const active = gates.every((g) => g.met);
  const displayAllowed = !!(active && last4 && expiry && cardholder);
  return {
    system: 'SUPERWOMAN_REAL_SPONSOR_FUNDED_CREDIT_CARD',
    status: active ? 'ACTIVE' : 'NOT_ACTIVE',
    active,
    requested_amount_minor: requested,
    currency: 'USD',
    funding_source: 'EXISTING_SPONSORSHIP_INTEGRATION',
    // Config registry: names/refs only, never secret values.
    issuer_name: issuerName,
    issuer_program_configured: !!issuerProgramId,
    card_network: cardNetwork,
    issuer_api_base_url: issuerApiHttps ? issuerApiBase.replace(/\/+$/, '') : null,
    issuer_credential_ref_configured: !!envText(env, 'GMM_CARD_ISSUER_CREDENTIAL_REF'),
    google_wallet_token_ref_configured: !!envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF'),
    issuer_card_ref_configured: !!envText(env, 'GMM_CARD_ISSUER_CARD_ID'),
    credential_verified: !!(envTrue(env, 'GMM_CARD_CREDENTIAL_VERIFIED') &&
      envText(env, 'GMM_CARD_VERIFICATION_REF')),
    activation_confirmed: envTrue(env, 'GMM_CARD_ISSUER_ACTIVATION_CONFIRMED'),
    tokenization_status: (envTrue(env, 'GMM_GOOGLE_WALLET_PROVISIONED') &&
      envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF') &&
      envTrue(env, 'GMM_CARD_ISSUER_ACTIVATION_CONFIRMED')) ? 'provisioned'
      : (envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF') ? 'issuer_pending' : 'not_started'),
    google_wallet_provisioned: !!(envTrue(env, 'GMM_GOOGLE_WALLET_PROVISIONED') &&
      envText(env, 'GMM_GOOGLE_WALLET_TOKEN_REF') &&
      envTrue(env, 'GMM_CARD_ISSUER_ACTIVATION_CONFIRMED')),
    verification_ref: envText(env, 'GMM_CARD_VERIFICATION_REF'),
    verified_at: envText(env, 'GMM_CARD_VERIFIED_AT'),
    external_bank_link_ref_configured: !!envText(env, 'GMM_EXTERNAL_BANK_LINK_REF'),
    approved_limit_minor: approvedLimit,
    available_credit_minor: gates.find((g) => g.id === 'available_credit_synchronized').met
      ? availableCredit : null,
    gates,
    unmet_requirements: gates.filter((g) => !g.met).map((g) => g.id),
    card_display: {
      display_allowed: displayAllowed,
      last4: displayAllowed ? last4 : null,
      expiry: displayAllowed ? expiry : null,
      cardholder_name: displayAllowed ? cardholder : null,
      full_credentials_on_station: false,
    },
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
  const issuerVerified = !!(credentialVerified && activationConfirmed && cardRef &&
    issuerName && programId && cardNetwork && verificationRef);
  const googleWalletProvisioned = !!(issuerVerified &&
    (envTrue(env, prefix + '_GOOGLE_WALLET_PROVISIONED') ||
      (kind === 'sponsor_credit' && envTrue(env, 'GMM_GOOGLE_WALLET_PROVISIONED'))) &&
    tokenRefConfigured);
  const displayAllowed = !!(issuerVerified && last4 && expiry && cardholder);
  return {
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
    credit_status: credit.status,
    google_wallet_provisioned: creditProvisioned,
    tokenization_status: creditProvisioned ? 'provisioned'
      : creditEvidence.tokenization_status === 'provisioned' ? 'issuer_pending'
      : creditEvidence.tokenization_status,
    instant_use_ready: creditProvisioned,
  };
  return {
    system: 'SUPERWOMAN_WALLET_COMPATIBILITY',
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
  const abaVerified = !!(envTrue(env, 'GMM_EXTERNAL_ABA_VERIFIED') && abaRoutingValid(abaRaw));
  const increaseRefConfigured = !!envText(env, 'GMM_INCREASE_ACCOUNT_REF');
  const increaseVerified = !!(envTrue(env, 'GMM_INCREASE_EXTERNAL_VERIFIED') && increaseRefConfigured);
  const sponsorName = envText(env, 'GMM_SPONSOR_NAME');
  const sponsorRefConfigured = !!envText(env, 'GMM_SPONSOR_REF');
  const sponsorVerified = !!(envTrue(env, 'GMM_SPONSOR_VERIFIED') && sponsorRefConfigured);
  const reg = registered && typeof registered === 'object' ? registered : null;
  return {
    system: 'SUPERWOMAN_ARCHITECTURE_ACCOUNT_IDENTITY',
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
    ],
  };
}
function registerAccountIdentity(body) {
  const accountLast4 = digits(body?.account_last4).slice(-4);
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
  const now = new Date().toISOString();
  const prior = accountIdentityRegistry;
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

// ---------- upgrade architectures: 4 new + existing 17 ----------
// FULL_SERVICE_BANKING_OPERATING_PLATFORM, OUTBOUND_MONEY_MOVEMENT_ENGINE,
// OUTBOUND_TRANSFER_RELIABILITY, REAL_WORLD_MONEY_INFRASTRUCTURE join the
// existing 17. Registry status is derived from real configuration: station
// machinery that runs here is active; anything needing an outside issuer,
// sponsor bank, funded rail or custody evidence says so and is never
// reported active on code alone. The ledger records money; it does not
// create money (ledger_creates_money: false everywhere below).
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
function outgoingConfigured(env = process.env) {
  return !!((env.GMM_RAIL_WEBHOOK_URL && String(env.GMM_RAIL_WEBHOOK_URL).startsWith('https://') &&
      env.GMM_RAIL_WEBHOOK_SECRET) ||
    (env.GMM_OWNER_ID && env.GMM_OWNER_PASSWORD));
}
function architectureRegistry(env = process.env) {
  const outgoing = outgoingConfigured(env);
  const credit = creditCardReadiness(env);
  const custodyVerified = moneySources(env).some((m) => m.verified);
  const upgrade = [
    { id: 'FULL_SERVICE_BANKING_OPERATING_PLATFORM', name: 'Full-Service Banking Operating Platform',
      group: 'upgrade', status: credit.active ? 'active' : 'active_machinery_external_gates_pending',
      components: ['customers', 'accounts', 'cards', 'transfers', 'deposits', 'recipients',
        'sponsors', 'funding', 'credit_facilities', 'settlements', 'reconciliation',
        'compliance', 'admin', 'health'],
      external_dependencies: credit.active ? [] : credit.unmet_requirements },
    { id: 'OUTBOUND_MONEY_MOVEMENT_ENGINE', name: 'Outbound Money Movement Engine',
      group: 'upgrade', status: outgoing ? 'active' : 'active_machinery_awaiting_funded_outgoing_path',
      components: ['transfers', 'debit_card_payouts', 'bank_payouts', 'wires',
        'merchant_payouts', 'recipients', 'recipient_verification', 'limits', 'fees',
        'provider_webhooks', 'cancel', 'health'],
      external_dependencies: outgoing ? [] : ['funded_rail_webhook_or_superwoman_api_owner_credentials'] },
    { id: 'OUTBOUND_TRANSFER_RELIABILITY', name: 'Outbound Transfer Reliability',
      group: 'upgrade', status: 'active',
      components: ['idempotent_resume', 'transient_retry_same_idempotency_key',
        'alternate_provider_failover', 'fastest_rail_selection', 'stale_detection',
        'status_reconciliation', 'no_silent_failure'],
      external_dependencies: env.GMM_RAIL_WEBHOOK_URL_2 ? [] : ['alternate_provider_not_configured'] },
    { id: 'REAL_WORLD_MONEY_INFRASTRUCTURE', name: 'Real-World Money Infrastructure',
      group: 'upgrade', status: custodyVerified ? 'active' : 'active_machinery_awaiting_custody_evidence',
      components: ['money_sources', 'custody_registry', 'availability', 'money_states',
        'sponsor_bank_issuer_processor_refs'],
      external_dependencies: custodyVerified ? [] : ['verified_sponsor_bank_issuer_or_processor_custody_evidence'],
      ledger_creates_money: false },
  ];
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
      ? (outgoing ? 'active' : 'active_machinery_awaiting_funded_outgoing_path') : 'active',
    components: identityComponents[id] || [],
    external_dependencies: id === 'GMM_OWNED_INCREASE_CAPABILITY'
      ? identity.external_confirmation_pending : [],
  }));
  return [...upgrade, ...existing];
}
function componentStatus(env = process.env) {
  const out = {};
  for (const a of architectureRegistry(env)) {
    out[a.id] = a.status;
    for (const c of a.components) out[a.id + ':' + c] = a.status;
  }
  return out;
}

// ---------- real-world money: sources, custody, states ----------
function moneySources(env = process.env) {
  const defs = [
    ['sponsor', 'GMM_SPONSOR_NAME', 'GMM_SPONSOR_REF', 'GMM_SPONSOR_VERIFIED'],
    ['custodial_bank', 'GMM_CUSTODIAL_BANK_NAME', 'GMM_CUSTODIAL_BANK_REF', 'GMM_CUSTODIAL_BANK_VERIFIED'],
    ['sponsor_bank', 'GMM_SPONSOR_BANK_NAME', 'GMM_SPONSOR_BANK_REF', 'GMM_SPONSOR_BANK_VERIFIED'],
    ['card_issuer', 'GMM_CARD_ISSUER_NAME', 'GMM_CARD_ISSUER_PROGRAM_ID', 'GMM_CARD_ISSUER_PROGRAM_APPROVED'],
    ['processor', 'GMM_PROCESSOR_NAME', 'GMM_PROCESSOR_REF', 'GMM_PROCESSOR_VERIFIED'],
    ['funding_facility', null, 'GMM_SPONSOR_FUNDING_FACILITY_REF', 'GMM_SPONSOR_FUNDING_VERIFIED'],
    ['external_rail', null, 'GMM_RAIL_PROVIDER_REF', null],
  ];
  return defs.map(([kind, nameEnv, refEnv, verifiedEnv]) => {
    const ref = envText(env, refEnv) ||
      (kind === 'external_rail' && env.GMM_RAIL_WEBHOOK_URL ? 'configured_rail_webhook' : null);
    return { kind, name: nameEnv ? envText(env, nameEnv) : null,
      ref_configured: !!ref, // ref value itself is not echoed for custody refs
      verified: !!(ref && verifiedEnv && envTrue(env, verifiedEnv)),
      status: ref ? ((verifiedEnv && envTrue(env, verifiedEnv)) ? 'verified' : 'configured_unverified')
        : 'not_configured' };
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
  if (r.stage_rail_submitted || r.stage_api_delivered ||
      ['accepted', 'submitted'].includes(String(r.delivery_status || '').toLowerCase())) return 'submitted';
  if (r.sponsorship && r.sponsorship.authorized) return 'authorized';
  return 'reserved';
}
function moneyInfrastructure(env = process.env) {
  const sources = moneySources(env);
  const counts = {};
  for (const st of MONEY_STATES) counts[st] = 0;
  for (const r of records) counts[moneyStateFor(r)]++;
  return { ledger_creates_money: false,
    sources, custody_verified: sources.some((m) => m.verified),
    outgoing_configured: outgoingConfigured(env),
    credit_card_status: creditCardReadiness(env).status,
    money_states: MONEY_STATES, record_counts_by_money_state: counts };
}

// ---------- outbound config: limits, fees, rails ----------
function outboundConfig(env = process.env) {
  const max = envMinor(env, 'GMM_OUTBOUND_LIMIT_MINOR');
  const feeBps = envMinor(env, 'GMM_OUTBOUND_FEE_BPS');
  const feeFlat = envMinor(env, 'GMM_OUTBOUND_FEE_FLAT_MINOR');
  return {
    limits: { configured: max !== null, max_amount_minor: max, currency: 'USD' },
    fees: { configured: feeBps !== null || feeFlat !== null,
      fee_bps: feeBps || 0, fee_flat_minor: feeFlat || 0, currency: 'USD',
      disclosure: (feeBps || feeFlat) ? 'fee_minor is computed and disclosed on every record'
        : 'no fee configured; fee_minor is 0 and disclosed as 0' },
  };
}
function computeFeeMinor(amountMinor, env = process.env) {
  const { fees } = outboundConfig(env);
  return Math.floor(amountMinor * fees.fee_bps / 10000) + fees.fee_flat_minor;
}
function configuredRails(env = process.env) {
  const rails = [];
  if (env.GMM_RAIL_WEBHOOK_URL) rails.push({ id: 'primary_rail', provider: 'funded_rail_webhook',
    configured: String(env.GMM_RAIL_WEBHOOK_URL).startsWith('https://') && !!env.GMM_RAIL_WEBHOOK_SECRET,
    expected_ms: envMinor(env, 'GMM_RAIL_EXPECTED_MS') || 1000 });
  if (env.GMM_RAIL_WEBHOOK_URL_2) rails.push({ id: 'alternate_rail', provider: 'funded_rail_webhook_2',
    configured: String(env.GMM_RAIL_WEBHOOK_URL_2).startsWith('https://') &&
      !!(env.GMM_RAIL_WEBHOOK_SECRET_2 || env.GMM_RAIL_WEBHOOK_SECRET),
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
  if (/OUTGOING_PATH_NOT_CONFIGURED|NOT_SECURELY_CONFIGURED|SOURCE_ROUTING|SOURCE_ACCOUNT|_40[0134]\b|_422\b/.test(m)) return false;
  return /fetch failed|network|ECONN|ETIMEDOUT|EAI_AGAIN|timeout|aborted|_429\b|_5\d\d\b|TRANSIENT/i.test(m);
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
  if (r.status === 'delivered') return 'none_recipient_confirmed';
  if (r.status === 'settled') return 'recipient_verifies_receipt';
  if (r.status === 'cancelled') return 'none_cancelled_before_submission';
  if (r.status === 'returned' || r.status === 'reversed' || r.status === 'failed') return 'review_returned_funds';
  if (isStaleRecord(r)) return 'resume_with_same_idempotency_key_or_reconcile';
  if (r.last_error && /OUTGOING_PATH_NOT_CONFIGURED/.test(r.last_error)) {
    return 'configure_funded_outgoing_path_then_resume_same_key';
  }
  return 'resume_with_same_idempotency_key';
}
async function submitToRail(record, recipientWhole, url, secret, provider) {
  const payload = JSON.stringify({
    idempotency_key: record.idempotency_key,
    amount_minor: record.amount_minor, currency: record.currency,
    fee_minor: record.fee_minor || 0,
    rail: record.rail, recipient: recipientWhole,
    sponsorship: record.sponsorship, reference: swReference(record) });
  const headers = { 'Content-Type': 'application/json',
    'Idempotency-Key': record.idempotency_key,
    'X-GMM-Signature': crypto.createHmac('sha256', secret).update(payload).digest('hex') };
  let res;
  try {
    res = await fetchKeepAlive(url, { method: 'POST', headers, body: payload });
  } catch (e) { throw new Error('GMM_RAIL_NETWORK_TRANSIENT:' + String(e.message || e)); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('GMM_RAIL_SUBMIT_FAILED_' + res.status + ':' + (j.error || 'UNKNOWN'));
  record.rail_reference = j.reference || j.provider_reference || null;
  record.rail_status_url = j.status_url || null;
  record.delivery_status = j.status || 'accepted';
  record.provider = provider;
  record.rail_selected = provider === 'funded_rail_webhook_2' ? 'alternate_rail' : 'primary_rail';
  record.stage_rail_submitted = true; saveRecords();
  if (['delivered', 'paid', 'credited', 'completed', 'received'].includes(
      String(j.status || '').toLowerCase())) {
    record.external_receipt_verified = true;
  }
}
async function submitRailWithReliability(record, recipientWhole) {
  const url = process.env.GMM_RAIL_WEBHOOK_URL;
  const secret = process.env.GMM_RAIL_WEBHOOK_SECRET;
  if (!url.startsWith('https://') || !secret) throw new Error('GMM_RAIL_NOT_SECURELY_CONFIGURED');
  if (record.stage_rail_submitted && record.rail_reference) {
    record.delivery_status = (record.delivery_status && record.delivery_status !== 'submitting')
      ? record.delivery_status : 'accepted';
  } else {
    try {
      // Same idempotency key on every retry: the rail dedupes, no double pay.
      await retryTransient(
        () => submitToRail(record, recipientWhole, url, secret, 'funded_rail_webhook'),
        deliveryMaxAttempts(), isTransientError);
    } catch (e) {
      const url2 = process.env.GMM_RAIL_WEBHOOK_URL_2;
      const secret2 = process.env.GMM_RAIL_WEBHOOK_SECRET_2 || secret;
      if (!isTransientError(e) || !url2 || !String(url2).startsWith('https://')) throw e;
      record.last_error = 'PRIMARY_RAIL_TRANSIENT_FAILED_FAILING_OVER:' + String(e.message || e);
      await retryTransient(
        () => submitToRail(record, recipientWhole, url2, secret2, 'funded_rail_webhook_2'),
        deliveryMaxAttempts(), isTransientError);
    }
  }
  if (!record.external_receipt_verified &&
      !['settled'].includes(String(record.delivery_status).toLowerCase())) {
    record.status = 'processing';
    record.reference = record.rail_reference || record.reference;
    record.message = 'Funded rail accepted the send; settlement is still in progress.';
    record.updated_at = new Date().toISOString();
    return 'processing';
  }
  return 'settled';
}

// ---------- general rate limit (per IP, in-memory) ----------
const generalHits = new Map();
function generalRateLimited(req) {
  const limit = envMinor(process.env, 'GMM_RATE_LIMIT_PER_MIN') || 600;
  const ip = req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  if (generalHits.size > 10000) generalHits.clear();
  const recent = (generalHits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now); generalHits.set(ip, recent);
  return recent.length > limit;
}

// ---------- banking collections (masked only; no PAN/CVV ever stored) ----------
function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/cvv|cvc|password|secret|token|full_pan|card_number|account_number|routing_number|ssn|pin_code/i.test(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return value;
}
function newId(prefix) { return prefix + '_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24); }
function seededAccounts() {
  const out = [{ id: 'checking', type: 'checking', name: 'GMM Ledger Account (Checking)',
    balance_minor: null, balance_source: 'app_ledger', currency: 'USD', seeded: true }];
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
    credit_card_status: creditCardReadiness().status };
}
async function readJsonBody(req, res) {
  try { return JSON.parse((await readBody(req)) || '{}'); }
  catch { sendJson(res, 400, { error: 'INVALID_JSON' }); return null; }
}
function findRecord(id) {
  return records.find((r) => r.id === id || r.idempotency_key === id) || null;
}
function recipientVerification(destWhole) {
  const missing = recipientProblems(destWhole || {});
  const providerConfigured = envTrue(process.env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED');
  return { format_valid: missing.length === 0, missing,
    provider_verified: false, provider_verifier_configured: providerConfigured,
    status: missing.length ? 'incomplete' : 'format_valid_provider_verification_pending' };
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

  if (method === 'GET' && (is('v1', 'architectures') || is('api', 'v1', 'architectures'))) {
    if (!auth()) return true;
    const all = architectureRegistry();
    return sendJson(res, 200, { architectures: all, total: all.length,
      existing: 17, upgrade: 4, component_status: componentStatus() }), true;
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
      return sendJson(res, 200, recipientVerification(whole)), true;
    }
    const payoutPresets = {
      'transfers': {},
      'debit-card-payouts': { rail: 'debit_card', kind: 'debit_card',
        requiredKinds: ['debit_card', 'card', 'debit'] },
      'bank-payouts': { rail: 'bank', kind: 'bank', requiredKinds: ['bank'] },
      'wires': { rail: 'wire', kind: 'bank', requiredKinds: ['bank'] },
      'merchant-payouts': { rail: 'merchant', kind: 'merchant',
        requiredKinds: ['merchant', 'bank', 'debit_card', 'card'] },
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
    'reconciliation', 'compliance', 'admin'];
  if (!families.includes(fam)) return false;
  // Preserve existing settlement machinery paths.
  if (fam === 'settlements' && method === 'POST' && b.length === 1) return false;
  if (fam === 'settlements' && method === 'GET' && b.length === 2) return false;
  if ((fam === 'settlements' || fam === 'transfers') && b.length >= 2 &&
      ['resume', 'evidence', 'callback'].includes((b[2] || '').toLowerCase())) return false;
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
        email: body.email || null, phone_last4: digits(body.phone).slice(-4) || null,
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
        envTrue(process.env, 'GMM_KYC_VERIFIER_CONFIGURED') && body.evidence_ref);
      c.status = providerVerified ? 'verified'
        : formatValid ? 'format_valid_provider_verification_pending' : 'incomplete';
      c.provider_verified = providerVerified; saveRecords();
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
      const a = { id: newId('acct'), type: body.type || 'checking',
        name: body.name || 'Account', customer_id: body.customer_id || null,
        balance_minor: body.balance_minor ?? 0, balance_source: 'station_record',
        currency: 'USD', status: 'recorded', created_at: new Date().toISOString() };
      collections.accounts.push(stripSecrets(a)); saveRecords();
      return sendJson(res, 201, a), true;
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
      const card = { id: newId('card'), type, customer_id: body.customer_id || null,
        account_id: body.account_id || null,
        card_last4: digits(body.card_number).slice(-4) || body.card_last4 || null,
        expiry: body.expiry || body.card_expiry || null,
        cardholder_name: body.cardholder_name || body.name || null,
        status: type === 'credit' ? 'pending_issuer_activation' : 'virtual_debit_recorded',
        issuer_activation_confirmed: false, created_at: new Date().toISOString() };
      collections.cards.push(stripSecrets(card)); saveRecords();
      return sendJson(res, 201, card), true;
    }
    if (method === 'POST' && sub === 'activate') {
      const card = collections.cards.find((x) => x.id === id);
      if (!card) return sendJson(res, 404, { error: 'NOT_FOUND' }), true;
      if (card.type === 'credit' && !creditCardReadiness().active) {
        return sendJson(res, 409, { error: 'CREDIT_CARD_NOT_ACTIVE',
          credit_card: creditCardReadiness() }), true;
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
    if (method === 'GET' && b.length === 2) return false; // existing status route
  }
  if (fam === 'deposits') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200, { deposits: collections.deposits }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
        return sendJson(res, 400, { error: 'INVALID_AMOUNT' }), true;
      }
      const verified = !!(envTrue(process.env, 'GMM_DEPOSIT_VERIFIER_CONFIGURED') && body.evidence_ref);
      const d = { id: newId('dep'), amount_minor: body.amount_minor, currency: 'USD',
        account_id: body.account_id || null, source_kind: body.source_kind || body.kind || null,
        source_last4: digits(body.account_number || body.card_number).slice(-4) || null,
        status: verified ? 'verified_available' : 'pending_verification',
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
        envTrue(process.env, 'GMM_RECIPIENT_VERIFIER_CONFIGURED') && body.evidence_ref);
      r.provider_verified = providerVerified;
      r.status = providerVerified ? 'provider_verified'
        : r.format_valid ? 'format_valid_provider_verification_pending' : 'incomplete';
      saveRecords();
      return sendJson(res, 200, r), true;
    }
  }
  if (fam === 'sponsors' && method === 'GET') {
    return sendJson(res, 200, { sponsors: [{
      architecture: 'Sponsorship Integration', sponsor: 'Superwoman GMM',
      role: 'bank_sponsorship', outgoing_configured: outgoingConfigured(),
      sources: moneySources().filter((m) => /sponsor/.test(m.kind)) }] }), true;
  }
  if (fam === 'funding') {
    if (method === 'GET' && b.length === 1) return sendJson(res, 200,
      { funding: collections.funding, sources: moneySources(),
        ledger_creates_money: false }), true;
    if (method === 'POST' && b.length === 1) {
      const body = await readJsonBody(req, res); if (!body) return true;
      if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
        return sendJson(res, 400, { error: 'INVALID_AMOUNT' }), true;
      }
      const verified = !!(envTrue(process.env, 'GMM_SPONSOR_FUNDING_VERIFIED') &&
        envText(process.env, 'GMM_SPONSOR_FUNDING_FACILITY_REF') && body.evidence_ref);
      const f = { id: newId('fund'), amount_minor: body.amount_minor, currency: 'USD',
        source_kind: body.source_kind || null,
        status: verified ? 'verified' : 'pending_verification',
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
          if (r.external_receipt_verified && !r.reconciled_at) {
            r.reconciled_at = new Date().toISOString();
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
      ledger_creates_money: false } }), true;
  }
  if (fam === 'admin' && method === 'GET') {
    return sendJson(res, 200, { admin: { service: SERVICE_NAME,
      uptime_seconds: Math.floor(process.uptime()), records: records.length,
      banking: bankingSummary(), architectures_total: 21,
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
async function cancelTransfer(req, res, id) {
  const r = findRecord(id);
  if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' });
  await readBody(req).catch(() => '');
  if (r.status !== 'processing' || r.stage_rail_submitted || r.stage_api_delivered) {
    return sendJson(res, 409, { error: 'CANNOT_CANCEL',
      message: 'Only a processing transfer not yet submitted outside can be cancelled.',
      status: r.status, money_state: moneyStateFor(r) });
  }
  r.status = 'cancelled'; r.delivery_status = 'cancelled';
  r.cancelled_at = new Date().toISOString();
  r.message = 'Cancelled before submission outside the station. No money was sent.';
  r.updated_at = r.cancelled_at; saveRecords(); fireStatusCallback(r);
  return sendJson(res, 200, publicRecord(r));
}
async function handleProviderWebhook(req, res) {
  const raw = await readBody(req);
  const secret = process.env.GMM_RAIL_WEBHOOK_SECRET || process.env.GMM_EVIDENCE_SECRET;
  if (!secret) return sendJson(res, 503, { error: 'PROVIDER_WEBHOOK_NOT_CONFIGURED' });
  const sig = String(req.headers['x-gmm-signature'] || '').replace(/^sha256=/, '');
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  if (!sig || !tokenMatches(sig, expected)) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
  let body; try { body = JSON.parse(raw); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const r = findRecord(body.transfer_id || body.id || body.idempotency_key || '');
  if (!r) return sendJson(res, 404, { error: 'NOT_FOUND' });
  if (body.amount_minor !== r.amount_minor) {
    return sendJson(res, 409, { error: 'WEBHOOK_AMOUNT_MISMATCH' });
  }
  const status = String(body.status || '').toLowerCase();
  const deliveredLike = ['delivered', 'paid', 'credited', 'completed', 'received'].includes(status);
  if (deliveredLike) {
    if (!body.reference) return sendJson(res, 409, { error: 'WEBHOOK_REFERENCE_REQUIRED' });
    if (!r.stage_rail_submitted && !r.stage_api_delivered && r.status !== 'settled') {
      return sendJson(res, 409, { error: 'WEBHOOK_BEFORE_OUTGOING_SUBMISSION' });
    }
    const known = r.provider_reference || r.rail_reference || r.reference;
    if (known && body.reference !== known) {
      return sendJson(res, 409, { error: 'WEBHOOK_REFERENCE_MISMATCH' });
    }
    r.provider_reference = body.reference; r.reference = r.reference || body.reference;
    r.external_receipt_verified = true; r.status = 'delivered';
    r.delivery_status = status;
    r.settled_at = r.settled_at || new Date().toISOString();
    r.message = 'Delivered by Superwoman to the destination.';
    if (r.evidence) r.evidence.external_receipt_verified = true;
  } else if (['returned', 'reversed', 'failed'].includes(status)) {
    r.status = status === 'failed' ? 'failed' : status;
    r.delivery_status = status;
    if (status === 'returned') r.returned_at = new Date().toISOString();
    if (status === 'reversed') r.reversed_at = new Date().toISOString();
    r.message = 'Provider reported this transfer ' + status + '.';
    r.last_error = body.reason || ('PROVIDER_' + status.toUpperCase());
  } else if (['accepted', 'submitted', 'processing', 'settled'].includes(status)) {
    r.delivery_status = status;
    if (body.reference) r.provider_reference = body.reference;
    if (status === 'settled' && r.status === 'processing') {
      r.status = 'settled'; r.settled_at = r.settled_at || new Date().toISOString();
      r.reference = r.reference || body.reference || null;
    }
  } else {
    return sendJson(res, 400, { error: 'WEBHOOK_STATUS_UNKNOWN' });
  }
  r.updated_at = new Date().toISOString(); saveRecords(); fireStatusCallback(r);
  return sendJson(res, 200, publicRecord(r));
}

// ---------- routes ----------
async function handleCreate(req, res, preset = {}) {
  if (!authorize(req, res)) return;
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }

  const idempotencyKey = req.headers['idempotency-key'] || body.idempotency_key;
  if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.length < 8) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
  }
  if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
    return sendJson(res, 400, { error: 'INVALID_AMOUNT' });
  }
  if ((body.currency || 'USD') !== 'USD') {
    return sendJson(res, 400, { error: 'INVALID_CURRENCY' });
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
      existing.destination_fingerprint === fingerprint;
    if (!same) return sendJson(res, 409, { error: 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT' });
    if (existing.status === 'processing') {
      await executeOnce(existing, recipientWhole); // resume, same intent
    } else {
      await verifyAfterDelivery(existing);
    }
    saveRecords();
    return sendJson(res, existing.status === 'processing' ? 202 : 200, publicRecord(existing));
  }

  const record = {
    id: 'gmm_' + crypto.randomUUID().replace(/-/g, ''),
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
    rail_selected: selectFastestRail().id,
    provider: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  records.push(record);
  saveRecords();
  await executeOnce(record, recipientWhole);
  // Verify after delivery, without holding the response hostage to a slow
  // external check: run it, but cap the wait.
  await Promise.race([verifyAfterDelivery(record).then(() => saveRecords()),
    new Promise((r) => setTimeout(r, 1500))]);
  saveRecords();
  return sendJson(res, record.status === 'processing' ? 202 : 201, publicRecord(record));
}

async function handleStatus(req, res, id, verify) {
  if (!authorize(req, res)) return;
  const record = records.find((r) => r.id === id || r.idempotency_key === id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  if (verify) { await verifyAfterDelivery(record); saveRecords(); }
  return sendJson(res, 200, publicRecord(record));
}
async function handleResume(req, res, id) {
  if (!authorize(req, res)) return;
  const record = records.find((r) => r.id === id || r.idempotency_key === id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  if (record.status === 'processing') {
    let body = {};
    try { body = JSON.parse(await readBody(req) || '{}'); } catch {}
    const recipientWhole = mergeRecipient(body);
    const needsWhole = !!(process.env.GMM_RAIL_WEBHOOK_URL ||
      (process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD));
    if (needsWhole && recipientProblems(recipientWhole).length) {
      return sendJson(res, 422, { error: 'RESUME_RECIPIENT_INCOMPLETE',
        missing: recipientProblems(recipientWhole) });
    }
    if (needsWhole) {
      const fp = destinationFingerprint(recipientWhole, record.rail, record.source_gmm_routing_code);
      if (fp !== record.destination_fingerprint) {
        return sendJson(res, 409, { error: 'RESUME_RECIPIENT_MISMATCH' });
      }
      if (body.amount_minor != null && body.amount_minor !== record.amount_minor) {
        return sendJson(res, 409, { error: 'RESUME_AMOUNT_MISMATCH' });
      }
    }
    await executeOnce(record, recipientWhole);
  } else {
    await verifyAfterDelivery(record);
  }
  saveRecords();
  return sendJson(res, record.status === 'processing' ? 202 : 200, publicRecord(record));
}
function evidenceAuthorized(req, raw) {
  const secret = process.env.GMM_EVIDENCE_SECRET;
  if (!secret || secret === process.env.GMM_WORKLOAD_IDENTITY) return false;
  const sig = String(req.headers['x-gmm-signature'] || '').replace(/^sha256=/, '');
  if (!sig) return false;
  const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  return tokenMatches(sig, expected);
}
async function handleEvidence(req, res, id) {
  const raw = await readBody(req);
  if (!process.env.GMM_EVIDENCE_SECRET || process.env.GMM_EVIDENCE_SECRET === process.env.GMM_WORKLOAD_IDENTITY) {
    return sendJson(res, 503, { error: 'EVIDENCE_NOT_CONFIGURED' });
  }
  if (!evidenceAuthorized(req, raw)) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
  let body; try { body = JSON.parse(raw); }
  catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const record = records.find((r) => r.id === id || r.idempotency_key === id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  const status = String(body.status || '').toLowerCase();
  if (!['delivered', 'paid', 'credited', 'completed', 'received'].includes(status)) {
    return sendJson(res, 400, { error: 'EVIDENCE_STATUS_NOT_DELIVERED' });
  }
  if (body.amount_minor !== record.amount_minor) {
    return sendJson(res, 409, { error: 'EVIDENCE_AMOUNT_MISMATCH' });
  }
  if (!record.stage_api_delivered && !record.stage_rail_submitted && record.status !== 'settled') {
    return sendJson(res, 409, { error: 'EVIDENCE_BEFORE_OUTGOING_SUBMISSION' });
  }
  const knownRef = record.provider_reference || record.rail_reference || record.reference;
  if (!body.reference || !knownRef || body.reference !== knownRef) {
    return sendJson(res, 409, { error: 'EVIDENCE_REFERENCE_MISMATCH' });
  }
  record.external_receipt_verified = true;
  record.status = 'delivered';
  record.reference = record.reference || body.reference || null;
  record.settled_at = record.settled_at || body.settled_at || new Date().toISOString();
  record.message = 'Delivered by Superwoman to the destination.';
  if (record.evidence) {
    record.evidence.external_receipt_verified = true;
    record.evidence.reference = record.reference;
  }
  record.updated_at = new Date().toISOString();
  saveRecords();
  fireStatusCallback(record);
  return sendJson(res, 200, publicRecord(record));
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
    if (req.method === 'GET' && pathname === '/') {
      return sendJson(res, 200, { service: SERVICE_NAME, status: 'ok' });
    }
    if (generalRateLimited(req)) {
      return sendJson(res, 429, { error: 'RATE_LIMITED', message: 'Too many requests.' });
    }
    // Identity probe: proves the app's identity before any money is held.
    if (req.method === 'GET' && pathname === '/v1/identity/probe') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { identity: 'proven', service: SERVICE_NAME });
    }
    if (req.method === 'GET' && pathname === '/v1/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, {
        station: 'ok',
        identity: 'proven',
        api_configured: !!(process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD),
        api_base_url: SUPERWOMAN_API_BASE_URL,
        api_endpoints: SUPERWOMAN_API_ENDPOINTS,
        station_base_url: SUPERWOMAN_STATION_BASE_URL,
        rail_securely_configured: !process.env.GMM_RAIL_WEBHOOK_URL || (process.env.GMM_RAIL_WEBHOOK_URL.startsWith('https://') && !!process.env.GMM_RAIL_WEBHOOK_SECRET),
        evidence_configured: !!(process.env.GMM_EVIDENCE_SECRET && process.env.GMM_EVIDENCE_SECRET !== process.env.GMM_WORKLOAD_IDENTITY),
        rail_mode: process.env.GMM_RAIL_WEBHOOK_URL ? 'external_rail'
          : (process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD) ? 'superwoman_api' : 'none_outgoing_blocked',
        outgoing_configured: !!((process.env.GMM_RAIL_WEBHOOK_URL && process.env.GMM_RAIL_WEBHOOK_URL.startsWith('https://') && process.env.GMM_RAIL_WEBHOOK_SECRET) ||
          (process.env.GMM_OWNER_ID && process.env.GMM_OWNER_PASSWORD && SUPERWOMAN_API_BASE_URL.startsWith('https://'))),
        architectures: 17,
        architectures_total: 21,
        architectures_detail: architectureRegistry(),
        component_status: componentStatus(),
        money_infrastructure: moneyInfrastructure(),
        outbound: { limits: outboundConfig().limits, fees: outboundConfig().fees,
          rails: configuredRails(), fastest_rail: selectFastestRail() },
        banking: bankingSummary(),
        stations: 15,
        credit_card: creditCardReadiness(),
        wallet: walletReadiness(),
        account_identity: accountIdentityReadiness(),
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
    if (req.method === 'GET' && pathname === '/v1/wallet/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { wallet: walletReadiness() });
    }
    if (req.method === 'GET' && pathname === '/v1/credit-card/readiness') {
      if (!authorize(req, res)) return;
      return sendJson(res, 200, { credit_card: creditCardReadiness() });
    }
    if (req.method === 'POST' && pathname === '/v1/credit-card/activation-check') {
      if (!authorize(req, res)) return;
      // Evaluation only: activation itself is the issuer's act. Until every
      // gate is met this answers 409 with each unmet requirement named.
      const readiness = creditCardReadiness();
      return sendJson(res, readiness.active ? 200 : 409, { credit_card: readiness });
    }
    if (await handleUpgradeRoutes(req, res, pathname, rawPath, url)) return;
    const createPaths = new Set(['/v1/settlements', '/settlements', '/v1/transfers',
      '/v1/payouts', '/v1/send', '/api/v1/settlements']);
    if (req.method === 'POST' && createPaths.has(pathname)) {
      return await handleCreate(req, res);
    }
    let m = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/resume$/i.exec(rawPath);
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

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`${SERVICE_NAME} listening on ${PORT}`);
    if (!process.env.GMM_WORKLOAD_IDENTITY) {
      console.log('WARNING: GMM_WORKLOAD_IDENTITY is not set; settlement routes fail closed (503).');
    }
  });
}
module.exports = { server, _records: () => records, _collections: () => collections,
  creditCardReadiness, walletReadiness, architectureRegistry, moneyStateFor, selectFastestRail,
  configuredRails, outboundConfig, computeFeeMinor, retryTransient, isTransientError,
  moneySources, moneyInfrastructure, seededAccounts,
  accountIdentityReadiness, registerAccountIdentity, abaRoutingValid,
  _accountIdentity: () => accountIdentityRegistry };
