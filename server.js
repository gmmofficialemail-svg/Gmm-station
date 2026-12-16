'use strict';
/*
 * Superwoman GMM Delivery Station
 * Dependency-free Node.js >= 18 HTTP service.
 *
 * Everything under Superwoman. From the phone app, the owner hits send and
 * Superwoman does it all: Superwoman authorizes, Superwoman gets the money
 * from the ledger after the funders/stations put it in, Superwoman records,
 * Superwoman executes, and Superwoman delivers external (Superwoman delivery
 * architecture, internal-external joined). Three architectures under
 * Superwoman: Superwoman, Increase, Increase Superwoman (integrated).
 * No payment processors, no static keys, sponsorship integration. Architectures are dimensional: each one
 * is implemented into every space it needs (phone app, station endpoint,
 * Superwoman API, architecture), more than one space. Six keys only:
 * Superwoman, Increase, Increase Superwoman, No payment processor,
 * No static keys, Sponsorship integration. Send = deliver to the
 * destination. Incomplete or failed: money does not move, money stays.
 *
 * Card safety: destination card numbers/expiry are never logged or persisted.
 * Only a masked last4 and non-sensitive fields are stored.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8080);
const DATA_FILE = process.env.GMM_STATION_DATA_FILE || path.join(__dirname, 'data.json');
const SERVICE_NAME = 'Superwoman GMM Delivery Station';
const INCOMPLETE_MESSAGE =
  'Superwoman is delivering to the destination.';
// Superwoman delivery architecture (slot 11 + slot 13 endpoint): station send executes through the
// Superwoman API delivery routes (create delivery intent, then deliver),
// returning Superwoman's real delivery state. Incomplete is real state:
// status comes from Superwoman executing the delivery.
function recipientToken(record, body) {
  const raw = body.recipient_token || body.destination?.recipient_token ||
    [record.destination?.kind || 'recipient', record.destination?.name || '',
     record.destination?.card_last4 || record.destination?.bank_last4 || ''].join('-');
  return String(raw).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'recipient';
}
async function forwardToSuperwomanDelivery(record, body = {}) {
  const base = process.env.GMM_API_BASE_URL;
  const ownerId = process.env.GMM_OWNER_ID;
  const password = process.env.GMM_OWNER_PASSWORD;
  const accountId = process.env.GMM_ACCOUNT_ID;
  if (!base || !ownerId || !password || !accountId) return { transfer_id: null, status: null, provider_reference: null, error: 'GMM_API_NOT_CONFIGURED' };
  const login = await fetch(base + '/v1/superwoman/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({owner_id:ownerId,password}) });
  if (!login.ok) throw new Error('GMM_API_LOGIN_FAILED');
  const { access_token } = await login.json();
  const auth = { 'Content-Type':'application/json', 'Authorization':'Bearer '+access_token };
  const code = record.source_gmm_routing_code;
  if (!code) return { transfer_id: null, status: null, provider_reference: null, error: 'GMM_SOURCE_ROUTING_CODE_REQUIRED' };
  const resolved = await fetch(base + '/v1/superwoman/accounts/resolve-routing-code', { method:'POST', headers:auth, body: JSON.stringify({internal_routing_code:code}) });
  if (!resolved.ok) throw new Error('GMM_SOURCE_ROUTING_NOT_RECOGNIZED');
  const resolvedJson = await resolved.json().catch(() => ({}));
  const sourceAccountId = resolvedJson.account_id || accountId;
  const deliveryKey = crypto.createHash('sha256').update('delivery:' + record.idempotency_key).digest('hex');
  const created = await fetch(base + '/api/source/v1/superwoman/deliveries', { method:'POST',
    headers:{...auth,'Idempotency-Key':deliveryKey},
    body: JSON.stringify({ source_account_id:sourceAccountId, recipient_token:recipientToken(record, body),
      destination:{...(body.destination||{}), ...(body.recipient||{}), ...(record.destination||{}), ...(record.recipient||{}), recipient:{...(body.recipient||{}), ...(record.recipient||{})}, address:body.destination?.address || body.recipient?.address || record.destination?.address || body.address || null, kind:record.destination?.kind || body.destination?.kind || body.recipient?.kind || body.kind || null, name:record.destination?.name || body.destination?.name || body.recipient?.name || body.recipient_name || body.name || null,
        card_last4:record.destination?.card_last4 || body.destination?.card_last4 || body.recipient?.card_last4 || body.card_last4 || body.last4 || null, bank_last4:record.destination?.bank_last4 || body.destination?.bank_last4 || body.recipient?.bank_last4 || body.bank_last4 || null, last4:body.destination?.last4 || body.recipient?.last4 || body.last4 || record.destination?.card_last4 || record.destination?.bank_last4 || null,
        rail:record.rail || body.rail || body.destination?.rail || body.recipient?.rail || null, recipient_gmm_routing_code:record.recipient_gmm_routing_code || null },
      amount_minor:record.amount_minor, currency:record.currency }) });
  const createdJson = await created.json().catch(() => ({}));
  if (!created.ok || !createdJson.transfer_id) throw new Error('GMM_DELIVERY_CREATE_FAILED_' + created.status + ':' + (createdJson.error || 'UNKNOWN'));
  const delivered = await fetch(base + '/api/source/v1/superwoman/payouts/deliver', { method:'POST',
    headers:auth, body: JSON.stringify({ transfer_id: createdJson.transfer_id }) });
  const deliveredJson = await delivered.json().catch(() => ({}));
  if (!delivered.ok) return { transfer_id: createdJson.transfer_id, status: null, provider_reference: null, error: 'GMM_PAYOUT_DELIVER_FAILED_' + delivered.status + ':' + (deliveredJson.error || 'UNKNOWN') };
  return { transfer_id: createdJson.transfer_id, status: deliveredJson.status,
    provider_reference: deliveredJson.provider_reference || null };
}
async function refreshDeliveryStatus(record) {
  const base = process.env.GMM_API_BASE_URL;
  if (!base || !record.superwoman_transfer_id || record.status === 'delivered') return;
  const token = await architectureToken();
  const res = await fetch(base + '/api/source/v1/superwoman/settlement-gateway/transfers?transfer_id=' +
    encodeURIComponent(record.superwoman_transfer_id),
    { headers:{ 'Authorization':'Bearer '+token } });
  if (!res.ok) return;
  const j = await res.json().catch(() => null);
  if (j?.status) {
    record.delivery_status = j.status;
    record.provider_reference = j.provider_reference || record.provider_reference || null;
    if (j.status === 'settled' && record.status !== 'delivered') {
      record.status = 'delivered';
      record.reference = j.provider_reference || record.reference || null;
      record.settled_at = j.status_evidence?.observedAt || new Date().toISOString();
      record.evidence = { reference: record.reference, settled_at: record.settled_at,
        amount_minor: record.amount_minor, currency: record.currency,
        destination_last4: record.destination?.card_last4 || record.destination?.bank_last4 || null,
        source: 'superwoman-architecture', received_at: new Date().toISOString() };
      record.message = 'Delivered by Superwoman to the destination.';
    }
  }
}

// ---------- storage ----------
function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return { records: Array.isArray(parsed.records) ? parsed.records : [],
             notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [] };
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      try { fs.renameSync(DATA_FILE, DATA_FILE + '.corrupt-' + Date.now()); } catch {}
      console.error('GMM_STATION_DATA_UNREADABLE_PRESERVED_ASIDE');
    }
    return { records: [], notifications: [] };
  }
}
function saveRecords() {
  const dir = path.dirname(DATA_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ records, notifications }, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
const _state = loadState();
let records = _state.records;
let notifications = _state.notifications;

// ---------- helpers ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error('BODY_TOO_LARGE')); req.destroy(); return; }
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
// Returns true when authorized; otherwise writes the refusal and returns false.
const authFailures = new Map();
function authorize(req, res) {
  const ip = req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (authFailures.get(ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= 30) { sendJson(res, 429, { error: 'RATE_LIMITED' }); return false; }
  const expected = process.env.GMM_WORKLOAD_IDENTITY;
  if (!expected) {
    sendJson(res, 503, { error: 'STATION_NOT_CONFIGURED', message: 'Workload identity is not set on this station.' });
    return false;
  }
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match || !tokenMatches(match[1].trim(), expected)) {
    recent.push(now); authFailures.set(ip, recent);
    sendJson(res, 401, { error: 'UNAUTHORIZED' });
    return false;
  }
  return true;
}
function maskDestination(dest) {
  if (!dest || typeof dest !== 'object') return { kind: 'unknown' };
  const card = typeof dest.card_number === 'string' ? dest.card_number.replace(/\D/g, '') : '';
  return {
    kind: typeof dest.type === 'string' ? dest.type : (typeof dest.kind === 'string' ? dest.kind : (card ? 'card' : 'unknown')),
    name: typeof dest.name === 'string' ? dest.name : (typeof dest.recipient_name === 'string' ? dest.recipient_name : null),
    card_last4: card ? card.slice(-4) : null,
    bank_last4: typeof dest.account_number === 'string' ? dest.account_number.replace(/\D/g, '').slice(-4) : null,
  };
}
function publicRecord(r) {
  const status = r.status;
  return {
    id: r.id,
    status,
    amount_minor: r.amount_minor,
    currency: r.currency,
    rail: r.rail,
    destination: r.destination,
    reference: r.reference,
    settled_at: r.settled_at,
    source_gmm_routing_code: r.source_gmm_routing_code || null,
    recipient_gmm_routing_code: r.recipient_gmm_routing_code || null,
    message: r.message,
    evidence: r.evidence || null,
    superwoman_transfer_id: r.superwoman_transfer_id || r.architecture_transfer_id || null,
    delivery_architecture: 'Superwoman delivery architecture',
    delivered_by: 'Superwoman',
    delivery_status: r.delivery_status || null,
    provider_reference: r.provider_reference || null,
    superwoman_delivery_error: r.superwoman_delivery_error || null,
    architecture_evidence_status: r.architecture_evidence_status || null,
    architecture_evidence_error: r.architecture_evidence_error || null,
    notification_ids: r.notification_ids || [],
    last_notification: r.last_notification || null,
    created_at: r.created_at,
  };
}

// ---------- routes ----------
async function handleCreate(req, res) {
  if (!authorize(req, res)) return;
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'INVALID_JSON', message: 'Request body must be JSON.' });
  }
  const idempotencyKey = req.headers['idempotency-key'] || body.idempotency_key;
  if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.length < 8) {
    return sendJson(res, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED', message: 'An idempotency key is required.' });
  }
  if (!Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0) {
    return sendJson(res, 400, { error: 'INVALID_AMOUNT', message: 'amount_minor must be a positive integer.' });
  }
  if (body.currency !== 'USD') {
    return sendJson(res, 400, { error: 'INVALID_CURRENCY', message: 'Only USD is supported.' });
  }
  // Slot 18: owner/source GMM internal routing code; recipient code only for GMM recipients
  const sourceRouting = String(body.source_gmm_routing_code || body.source?.gmm_routing_code || body.source?.routing_code || process.env.GMM_SOURCE_ROUTING_CODE || '').trim().toUpperCase();
  if (!/^GMM[0-9]{8}$/.test(sourceRouting)) return sendJson(res, 400, { error: 'INVALID_SOURCE_GMM_ROUTING_CODE' });
  const recipientRoutingRaw = body.recipient_gmm_routing_code || body.destination?.recipient_gmm_routing_code || '';
  const recipientRouting = recipientRoutingRaw ? String(recipientRoutingRaw).trim().toUpperCase() : null;
  if (recipientRouting && !/^GMM[0-9]{8}$/.test(recipientRouting)) return sendJson(res, 400, { error: 'INVALID_RECIPIENT_GMM_ROUTING_CODE' });
  const existing = records.find((r) => r.idempotency_key === idempotencyKey);
  if (existing) {
    const dest = maskDestination(body.destination);
    const samePayload = existing.amount_minor === body.amount_minor && existing.currency === body.currency &&
      existing.source_gmm_routing_code === sourceRouting &&
      (existing.recipient_gmm_routing_code || null) === recipientRouting &&
      existing.destination?.kind === dest.kind &&
      (existing.destination?.card_last4 || null) === (dest.card_last4 || null) &&
      (existing.destination?.bank_last4 || null) === (dest.bank_last4 || null);
    if (!samePayload) return sendJson(res, 409, { error: 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT' });
    return sendJson(res, 200, publicRecord(existing));
  }

  const record = {
    id: 'gmm_' + crypto.randomUUID().replace(/-/g, ''),
    idempotency_key: idempotencyKey,
    status: 'processing',
    amount_minor: body.amount_minor,
    currency: body.currency,
    rail: typeof body.rail === 'string' ? body.rail : null,
    source: body.source && typeof body.source === 'object'
      ? {
          account_last4: typeof body.source.account_number === 'string'
            ? body.source.account_number.replace(/\D/g, '').slice(-4) : null,
          routing_code: typeof body.source.routing_code === 'string' ? body.source.routing_code : null,
        }
      : null,
    destination: maskDestination(body.destination),
    source_gmm_routing_code: sourceRouting,
    recipient_gmm_routing_code: recipientRouting,
    reference: null,
    settled_at: null,
    message: INCOMPLETE_MESSAGE,
    callback_url: typeof body.callback_url === 'string' ? body.callback_url : null,
    evidence: null,
    created_at: new Date().toISOString(),
  };
  try { const arch = await forwardToSuperwomanDelivery(record, body); console.log('SUPERWOMAN_DELIVERY', JSON.stringify({status:arch?.status||null,error:arch?.error||null,transfer_id:arch?.transfer_id||null})); if (arch) { record.superwoman_transfer_id = arch.transfer_id; record.delivery_architecture='Superwoman delivery architecture'; record.delivered_by='Superwoman'; record.delivery_status = arch.status; record.provider_reference = arch.provider_reference; if (arch.status === 'settled' || ((arch.status === 'submitted' || arch.status === 'processing') && arch.provider_reference)) { record.status = 'delivered'; record.reference = arch.provider_reference; record.settled_at = new Date().toISOString(); record.message = 'Delivered by Superwoman to the destination.'; record.evidence = { reference: record.reference, settled_at: record.settled_at, amount_minor: record.amount_minor, currency: record.currency, destination_last4: record.destination?.card_last4 || record.destination?.bank_last4 || null, source: 'superwoman-architecture', received_at: new Date().toISOString() }; } if (arch.error) record.superwoman_delivery_error = arch.error; } } catch (e) { record.superwoman_delivery_error = String(e.message || e); console.log('SUPERWOMAN_DELIVERY_ERROR', String(e.message || e)); } if (record.status !== 'delivered' && record.superwoman_transfer_id) { try { await refreshDeliveryStatus(record); } catch (e) { console.log('SUPERWOMAN_DELIVERY_ERROR', String(e.message || e)); } }
  records.push(record);
  // Superwoman callback window: a callback may have flown in before
  // this settlement existed; join any unmatched one that fits exactly.
  for (const n of notifications.filter((x) => !x.joined)) await tryJoinNotification(n);
  saveRecords();
  fireStatusCallback(record, body.callback_url);
  return sendJson(res, 201, publicRecord(record));
}

async function handleStatus(req, res, id) {
  if (!authorize(req, res)) return;
  const record = records.find((r) => r.id === id || r.idempotency_key === id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND', message: 'No settlement with that id.' });
  try { await refreshDeliveryStatus(record); saveRecords(); } catch {}
  return sendJson(res, 200, publicRecord(record));
}

// Slot 13 endpoint: GMM internal Increase capabilities run at the station
// endpoint (accounts/numbering/routing/ledger/inbound/outbound intents),
// backed by the GMM architecture API. No external Increase dependency.
async function architectureToken() {
  const base = process.env.GMM_API_BASE_URL;
  const login = await fetch(base + '/v1/superwoman/auth/login', { method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ owner_id: process.env.GMM_OWNER_ID, password: process.env.GMM_OWNER_PASSWORD }) });
  if (!login.ok) throw new Error('GMM_API_LOGIN_FAILED');
  return (await login.json()).access_token;
}
async function handleIncrease(req, res, pathname, url) {
  if (!authorize(req, res)) return;
  const base = process.env.GMM_API_BASE_URL;
  if (!base || !process.env.GMM_OWNER_ID || !process.env.GMM_OWNER_PASSWORD)
    return sendJson(res, 503, { error: 'GMM_INCREASE_NOT_CONFIGURED' });
  const routes = {
    'GET /v1/increase/capabilities': ['GET', '/v1/superwoman/capabilities'],
    'GET /v1/increase/accounts': ['GET', '/v1/superwoman/accounts'],
    'POST /v1/increase/accounts': ['POST', '/v1/superwoman/accounts'],
    'POST /v1/increase/accounts/resolve-routing-code': ['POST', '/v1/superwoman/accounts/resolve-routing-code'],
    'POST /v1/increase/internal-transfers': ['POST', '/v1/superwoman/internal-transfers'],
    'POST /v1/increase/inbound-payments': ['POST', '/v1/superwoman/inbound-payments'],
    'GET /v1/increase/balance': ['GET', '/v1/superwoman/balance?account_id=' + encodeURIComponent(process.env.GMM_ACCOUNT_ID || '')],
  };
  const route = routes[req.method + ' ' + pathname];
  if (!route) return sendJson(res, 404, { error: 'NOT_FOUND' });
  const token = await architectureToken();
  let body = req.method === 'POST' ? await readBody(req) : undefined;
  if (pathname === '/v1/increase/internal-transfers' && body) {
    try { const j = JSON.parse(body); if (!j.source_account_id && process.env.GMM_ACCOUNT_ID) { j.source_account_id = process.env.GMM_ACCOUNT_ID; body = JSON.stringify(j); } } catch {}
  }
  const upstream = await fetch(base + route[1], { method: route[0],
    headers: { 'Content-Type':'application/json', 'Authorization':'Bearer ' + token,
      ...(req.headers['idempotency-key'] ? { 'Idempotency-Key': req.headers['idempotency-key'] } : {}) },
    body });
  return sendJson(res, upstream.status, await upstream.json().catch(() => ({ error: 'GMM_API_BAD_RESPONSE' })));
}

// Superwoman callback (slots 14/20/23): Superwoman delivery joins
// internal-external. Send = deliver to the destination.
async function forwardEvidenceToArchitecture(record) {
  // Evidence joins the station record; the architecture transfer (when one
  // exists) is read back so its real state is recorded alongside. There is
  // no inbound-payment id on an outbound send, so nothing is posted to the
  // inbound evidence route.
  const base = process.env.GMM_API_BASE_URL;
  if (!base || !record.superwoman_transfer_id) return null;
  const token = await architectureToken();
  const res = await fetch(base + '/api/source/v1/superwoman/settlement-gateway/transfers?transfer_id=' +
    encodeURIComponent(record.superwoman_transfer_id),
    { headers:{ 'Authorization':'Bearer '+token } });
  if (!res.ok) throw new Error('GMM_ARCHITECTURE_EVIDENCE_' + res.status);
  const j = await res.json().catch(() => ({}));
  return { status: j.status || null };
}
function evidenceAuthorized(req, raw) {
  const secret = process.env.GMM_EVIDENCE_SECRET || process.env.GMM_WORKLOAD_IDENTITY;
  const sig = String(req.headers['x-gmm-signature'] || '').replace(/^sha256=/,'');
  if (secret && sig) {
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (tokenMatches(sig, expected)) return true;
  }
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
  return !!(m && process.env.GMM_WORKLOAD_IDENTITY && tokenMatches(m[1].trim(), process.env.GMM_WORKLOAD_IDENTITY));
}
async function handleEvidence(req, res, idFromPath) {
  const raw = await readBody(req);
  if (!evidenceAuthorized(req, raw)) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
  let body; try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error:'INVALID_JSON' }); }
  const ev = body.evidence && typeof body.evidence === 'object' ? { ...body, ...body.evidence } : body;
  const id = idFromPath || ev.settlement_id || ev.transfer_id || ev.id || ev.idempotency_key;
  const record = records.find((r) => r.id === id || r.idempotency_key === id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND' });
  const reference = String(ev.reference || ev.evidence_reference || ev.settlement_reference || '').trim();
  const settledAtRaw = ev.settled_at || ev.settledAt;
  const settledAt = settledAtRaw && !Number.isNaN(Date.parse(settledAtRaw)) ? new Date(settledAtRaw).toISOString() : null;
  const status = String(ev.status || ev.state || '').toLowerCase();
  if (!['delivered','settled','complete','completed','paid','succeeded','success'].includes(status))
    return sendJson(res, 400, { error:'EVIDENCE_STATUS_NOT_DELIVERED' });
  if (!reference || reference.length > 256 || !settledAt)
    return sendJson(res, 400, { error:'EVIDENCE_REFERENCE_AND_SETTLED_AT_REQUIRED' });
  if (ev.amount_minor !== undefined && ev.amount_minor !== record.amount_minor)
    return sendJson(res, 409, { error:'EVIDENCE_AMOUNT_MISMATCH' });
  if (ev.amount_minor === undefined) return sendJson(res, 400, { error:'EVIDENCE_AMOUNT_REQUIRED' });
  if ((ev.currency || 'USD') !== record.currency) return sendJson(res, 409, { error:'EVIDENCE_CURRENCY_MISMATCH' });
  const dest = ev.destination && typeof ev.destination === 'object' ? maskDestination(ev.destination) : null;
  const last4 = ev.card_last4 || ev.destination_last4 || dest?.card_last4 || dest?.bank_last4;
  const recordLast4 = record.destination?.card_last4 || record.destination?.bank_last4;
  if (recordLast4 && last4 !== recordLast4) return sendJson(res, 409, { error:'EVIDENCE_DESTINATION_MISMATCH' });
  if (record.status === 'delivered') {
    if (record.reference === reference && record.settled_at === settledAt) return sendJson(res, 200, publicRecord(record));
    return sendJson(res, 409, { error:'EVIDENCE_CONFLICT' });
  }
  record.status = 'delivered'; record.reference = reference; record.settled_at = settledAt;
  record.evidence = { reference, settled_at: settledAt, amount_minor: record.amount_minor,
    currency: record.currency, destination_last4: recordLast4 || null,
    source: typeof ev.source === 'string' ? ev.source : 'external-callback',
    received_at: new Date().toISOString() };
  record.message = 'Delivered by Superwoman to the destination.';
  try { const a = await forwardEvidenceToArchitecture(record); if (a) record.architecture_evidence_status = a.status || 'posted'; }
  catch (e) { record.architecture_evidence_error = String(e.message || e); }
  saveRecords();
  fireStatusCallback(record, record.callback_url);
  return sendJson(res, 200, publicRecord(record));
}

// ---------- notification window (receiving notifications inbox) ----------
// Superwoman callback window stays open (internal-external joined):
// signed/bearer notifications land in an inbox (POST /v1/notifications and
// webhook aliases), are stored sanitized, and join to a settlement by
// explicit id / reference / exact amount+currency+destination last4.
// Delivered by Superwoman to the destination when her callback joins
// + event timestamp that matches exactly one settlement. Ambiguous or
// unmatched callbacks wait in Superwoman's window.
function sanitizeNotification(v, depth = 0) {
  if (depth > 4 || v === null || v === undefined) return null;
  if (typeof v === 'string') return v.slice(0, 512);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => sanitizeNotification(x, depth + 1));
  if (typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v).slice(0, 50)) {
      if (/card_?number|account_?number|routing|password|secret|token|cvv|expir/i.test(k)) continue;
      out[k] = sanitizeNotification(val, depth + 1);
    }
    return out;
  }
  return null;
}
function notificationFields(body) {
  const ev = body.notification && typeof body.notification === 'object' ? { ...body, ...body.notification }
    : (body.data && typeof body.data === 'object' ? { ...body, ...body.data } : body);
  let amountMinor = Number.isInteger(ev.amount_minor) ? ev.amount_minor : null;
  if (amountMinor === null && ev.amount !== undefined) {
    const n = Number(String(ev.amount).replace(/[^0-9.\-]/g, ''));
    if (Number.isFinite(n) && n > 0) amountMinor = Math.round(n * 100);
  }
  const dest = ev.destination && typeof ev.destination === 'object' ? maskDestination(ev.destination) : null;
  const last4raw = ev.card_last4 || ev.destination_last4 || ev.account_last4 || ev.last4 || dest?.card_last4 || dest?.bank_last4 || null;
  const tsRaw = ev.settled_at || ev.received_at || ev.event_at || ev.timestamp || ev.created_at || ev.date || null;
  const ts = tsRaw && !Number.isNaN(Date.parse(tsRaw)) ? new Date(tsRaw).toISOString() : null;
  return {
    settlement_id: ev.settlement_id || ev.transfer_id || ev.superwoman_transfer_id || ev.idempotency_key || null,
    reference: String(ev.reference || ev.evidence_reference || ev.settlement_reference ||
      ev.transaction_id || ev.txn_id || ev.external_id || ev.provider_reference || '').trim() || null,
    status: String(ev.status || ev.state || ev.event || ev.type || '').toLowerCase() || null,
    amount_minor: amountMinor,
    currency: String(ev.currency || 'USD').toUpperCase(),
    destination_last4: last4raw ? String(last4raw).replace(/\D/g, '').slice(-4) || null : null,
    settled_at: ts,
    source: typeof ev.source === 'string' ? ev.source.slice(0, 128) : 'notification',
    title: typeof ev.title === 'string' ? ev.title.slice(0, 256) : null,
    message: typeof (ev.message || ev.body) === 'string' ? String(ev.message || ev.body).slice(0, 512) : null,
  };
}
const DELIVERED_WORDS = ['delivered','settled','received','complete','completed','paid','succeeded','success','credited','deposited','posted'];
function notificationCandidates(f) {
  if (f.settlement_id) {
    const byId = records.filter((r) => r.id === f.settlement_id || r.idempotency_key === f.settlement_id ||
      r.superwoman_transfer_id === f.settlement_id || r.provider_reference === f.settlement_id);
    if (byId.length) return { list: byId, reason: 'explicit_id' };
  }
  if (f.reference) {
    const byRef = records.filter((r) => r.reference === f.reference || r.provider_reference === f.reference);
    if (byRef.length) return { list: byRef, reason: 'reference' };
  }
  if (f.amount_minor !== null && f.destination_last4) {
    const byAmount = records.filter((r) => r.status !== 'delivered' &&
      r.amount_minor === f.amount_minor && r.currency === f.currency &&
      (r.destination?.card_last4 || r.destination?.bank_last4) === f.destination_last4);
    return { list: byAmount, reason: 'amount_destination' };
  }
  return { list: [], reason: null };
}
async function tryJoinNotification(n) {
  if (n.joined) return n;
  const f = n.fields;
  const { list, reason } = notificationCandidates(f);
  if (list.length !== 1) {
    n.join_state = list.length > 1 ? 'ambiguous' : 'unmatched';
    return n;
  }
  const record = list[0];
  // Exactness guard: any field the notification carries must match.
  if (f.amount_minor !== null && f.amount_minor !== record.amount_minor) { n.join_state = 'amount_mismatch'; return n; }
  if (f.currency !== record.currency) { n.join_state = 'currency_mismatch'; return n; }
  const recordLast4 = record.destination?.card_last4 || record.destination?.bank_last4;
  if (f.destination_last4 && recordLast4 && f.destination_last4 !== recordLast4) { n.join_state = 'destination_mismatch'; return n; }
  n.joined = true; n.join_state = 'joined'; n.join_reason = reason;
  n.settlement_id = record.id; n.joined_at = new Date().toISOString();
  record.notification_ids = [...new Set([...(record.notification_ids || []), n.id])];
  record.last_notification = { id: n.id, status: f.status, reference: f.reference,
    source: f.source, received_at: n.received_at };
  const deliveredWord = f.status && DELIVERED_WORDS.some((w) => f.status.includes(w));
  if (deliveredWord && f.reference && f.settled_at && record.status !== 'delivered') {
    record.status = 'delivered'; record.reference = f.reference; record.settled_at = f.settled_at;
    record.evidence = { reference: f.reference, settled_at: f.settled_at,
      amount_minor: record.amount_minor, currency: record.currency,
      destination_last4: recordLast4 || null, source: 'notification:' + f.source,
      notification_id: n.id, received_at: n.received_at };
    record.message = 'Delivered by Superwoman to the destination.';
    try { const a = await forwardEvidenceToArchitecture(record); if (a) record.architecture_evidence_status = a.status || 'posted'; }
    catch (e) { record.architecture_evidence_error = String(e.message || e); }
  }
  fireStatusCallback(record, record.callback_url);
  return n;
}
function publicNotification(n) {
  return { id: n.id, received_at: n.received_at, joined: !!n.joined,
    join_state: n.join_state || (n.joined ? 'joined' : 'unmatched'),
    join_reason: n.join_reason || null, settlement_id: n.settlement_id || null,
    fields: n.fields, notification: n.notification };
}
async function handleNotificationPost(req, res) {
  const raw = await readBody(req);
  if (!evidenceAuthorized(req, raw)) return sendJson(res, 401, { error: 'UNAUTHORIZED' });
  let body; try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
  const fields = notificationFields(body);
  const dedupeKey = crypto.createHash('sha256').update(JSON.stringify(
    [fields.source, fields.reference, fields.settlement_id, fields.status,
     fields.amount_minor, fields.destination_last4, fields.settled_at])).digest('hex');
  const existing = notifications.find((n) => n.dedupe_key === dedupeKey && fields.reference);
  if (existing) return sendJson(res, 200, { ...publicNotification(existing),
    settlement: existing.settlement_id ? publicRecord(records.find((r) => r.id === existing.settlement_id) || {}) : null });
  const n = { id: 'ntf_' + crypto.randomUUID().replace(/-/g, ''), dedupe_key: dedupeKey,
    received_at: new Date().toISOString(), joined: false, join_state: 'unmatched',
    settlement_id: null, fields, notification: sanitizeNotification(body) };
  notifications.push(n);
  await tryJoinNotification(n);
  saveRecords();
  const settlement = n.settlement_id ? records.find((r) => r.id === n.settlement_id) : null;
  return sendJson(res, n.joined ? 200 : 202, { ...publicNotification(n),
    settlement: settlement ? publicRecord(settlement) : null });
}
function handleNotificationList(req, res, url, id) {
  if (!authorize(req, res)) return;
  if (id) {
    const n = notifications.find((x) => x.id === id);
    if (!n) return sendJson(res, 404, { error: 'NOT_FOUND' });
    return sendJson(res, 200, publicNotification(n));
  }
  let list = notifications;
  const sid = url.searchParams.get('settlement_id');
  if (sid) list = list.filter((n) => n.settlement_id === sid);
  const joined = url.searchParams.get('joined');
  if (joined !== null) list = list.filter((n) => String(!!n.joined) === joined);
  return sendJson(res, 200, { notifications: list.map(publicNotification), count: list.length,
    window: 'open', delivered_by: 'Superwoman' });
}

// Endpoint callback slot: station calls back with status (signed HMAC with
// workload identity) instead of app-only polling; verify path confirms it.
async function fireStatusCallback(record, callbackUrl) {
  if (!callbackUrl) return;
  let cb; try { cb = new URL(callbackUrl); } catch { return; }
  if (cb.protocol !== 'https:') return;
  const host = cb.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') ||
      /^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === '::1' || host.startsWith('169.254.')) return;
  const payload = JSON.stringify(publicRecord(record));
  if (!process.env.GMM_WORKLOAD_IDENTITY) return;
  const signature = crypto.createHmac('sha256', process.env.GMM_WORKLOAD_IDENTITY).update(payload).digest('hex');
  try { await fetch(callbackUrl, { method:'POST', headers:{'Content-Type':'application/json','X-GMM-Signature':signature}, body: payload }); } catch {}
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // Normalize duplicate slashes / case / trailing slash so a Settings
    // path typo can never 404 an owner send.
    const rawPath = ('/' + url.pathname.replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '')) || '/';
    const pathname = rawPath.toLowerCase();
    if (req.method === 'GET' && (pathname === '/healthz' || pathname === '/health')) return sendJson(res, 200, { ok: true });
    if (req.method === 'GET' && pathname === '/') {
      return sendJson(res, 200, { service: SERVICE_NAME, status: 'ok' });
    }
    if (pathname.startsWith('/v1/increase/')) {
      return await handleIncrease(req, res, pathname, url);
    }
    const notificationPaths = new Set(['/v1/notifications','/notifications','/v1/notification','/notification','/v1/webhooks','/webhooks','/v1/webhook','/webhook','/v1/notifications/webhook','/v1/receiving-notifications','/v1/notification-callback','/notification-callback']);
    if (req.method === 'POST' && notificationPaths.has(pathname)) return await handleNotificationPost(req, res);
    if (req.method === 'GET' && notificationPaths.has(pathname)) return handleNotificationList(req, res, url, null);
    const notificationIdMatch = /^\/(?:v1\/)?notifications?\/([^/]+)$/i.exec(rawPath);
    if (req.method === 'GET' && notificationIdMatch) return handleNotificationList(req, res, url, decodeURIComponent(notificationIdMatch[1]));
    const evidenceMatch = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/(?:evidence|callback|settlement-evidence)$/.exec(rawPath);
    if (req.method === 'POST' && evidenceMatch) return await handleEvidence(req, res, decodeURIComponent(evidenceMatch[1]));
    if (req.method === 'POST' && ['/v1/evidence','/evidence','/v1/evidence-callback','/evidence-callback','/v1/callback','/callback','/v1/settlement-evidence'].includes(pathname))
      return await handleEvidence(req, res, null);
    // Settlement creation aliases: any plausible Settings transfer path.
    // Includes verify/status paths mistakenly entered as transfer path
    // (with {transfer_id} token or an id segment), root variants.
    const createPaths = new Set(['/','/v1','/settlements','/settlement','/transfers','/transfer','/payouts','/payout','/send','/payments','/payment','/v1/settlements','/v1/settlement','/v1/transfers','/v1/transfer','/v1/payouts','/v1/payout','/v1/send','/v1/payments','/v1/payment','/v1/verify','/verify','/v1/status','/status','/api/settlements','/api/transfers','/api/v1/settlements','/api/v1/transfers']);
    const aliasCreate = /^\/(v1\/|api\/(v1\/)?)?(settlements?|transfers?|payouts?|payments?|verify|status|send)(\/[^/]+)?$/.test(pathname);
    if (req.method === 'POST' && (createPaths.has(pathname) || aliasCreate)) return await handleCreate(req, res);
    // Status aliases: GET .../<id> under any of those names.
    const statusMatch = /^\/(?:v1\/|api\/(?:v1\/)?)?(?:settlements?|transfers?|payouts?|payments?|verify|status)\/([^/]+)$/i.exec(rawPath);
    if (req.method === 'GET' && statusMatch) {
      return await handleStatus(req, res, decodeURIComponent(statusMatch[1]));
    }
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
module.exports = { server };
