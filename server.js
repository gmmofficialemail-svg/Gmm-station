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
    return { records: Array.isArray(parsed.records) ? parsed.records : [] };
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      try { fs.renameSync(DATA_FILE, DATA_FILE + '.corrupt-' + Date.now()); } catch {}
      throw new Error('GMM_STATION_DATA_UNREADABLE_PRESERVED_ASIDE');
    }
    return { records: [] };
  }
}
let records = loadState().records;
// Synchronous atomic save before any success response: a crash/restart must
// not lose a settlement the app was told about. Full card/account values are
// never in records, so this file holds masked destinations only.
function saveRecords() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp-' + process.pid;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify({ records }, null, 2));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, DATA_FILE);
  try { const dfd = fs.openSync(path.dirname(DATA_FILE), 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch {}
}

// ---------- helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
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
    if (!process.env.GMM_RAIL_WEBHOOK_URL.startsWith('https://') || !process.env.GMM_RAIL_WEBHOOK_SECRET) {
      throw new Error('GMM_RAIL_NOT_SECURELY_CONFIGURED');
    }
    if (record.stage_rail_submitted && record.rail_reference) {
      record.delivery_status = (record.delivery_status && record.delivery_status !== 'submitting') ? record.delivery_status : 'accepted';
    } else {
    const payload = JSON.stringify({
      idempotency_key: record.idempotency_key,
      amount_minor: record.amount_minor, currency: record.currency,
      rail: record.rail, recipient: recipientWhole,
      sponsorship: record.sponsorship,
      reference: swReference(record) });
    const headers = { 'Content-Type': 'application/json',
      'Idempotency-Key': record.idempotency_key,
      'X-GMM-Signature': crypto.createHmac('sha256',
        process.env.GMM_RAIL_WEBHOOK_SECRET).update(payload).digest('hex') };
    const res = await fetchKeepAlive(process.env.GMM_RAIL_WEBHOOK_URL,
      { method: 'POST', headers, body: payload });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('GMM_RAIL_SUBMIT_FAILED_' + res.status + ':' + (j.error || 'UNKNOWN'));
    record.rail_reference = j.reference || j.provider_reference || null;
    record.rail_status_url = j.status_url || null;
    record.delivery_status = j.status || 'accepted';
    record.stage_rail_submitted = true; saveRecords();
    if (['delivered', 'paid', 'credited', 'completed', 'received'].includes(
        String(j.status || '').toLowerCase())) {
      record.external_receipt_verified = true;
    }
    }
    if (!record.external_receipt_verified &&
        !['settled'].includes(String(record.delivery_status).toLowerCase())) {
      record.status = 'processing';
      record.reference = record.rail_reference || record.reference;
      record.message = 'Funded rail accepted the send; settlement is still in progress.';
      record.updated_at = new Date().toISOString();
      return record;
    }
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
      await submitDelivery(record, recipientWhole);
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

// ---------- routes ----------
async function handleCreate(req, res) {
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
  const recipientWhole = mergeRecipient(body);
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
        stations: 15,
        credit_card: creditCardReadiness(),
        records: records.length,
      });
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
module.exports = { server, _records: () => records, creditCardReadiness };
