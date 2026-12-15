'use strict';
/*
 * Superwoman GMM Delivery Station
 * Dependency-free Node.js >= 18 HTTP service.
 *
 * Endpoint (Increase architecture slot) for outside sends from the GMM phone
 * app. The GMM ledger authorizes, the Superwoman API records, and Superwoman delivers (Superwoman delivery architecture, internal-external joined): records stay "processing" and are
 * NEVER reported delivered/settled without real settlement evidence
 * (a real reference / settled_at). Stations are funders; they do not authorize.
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
const PROCESSING_MESSAGE =
  'Authorized by your GMM ledger and recorded in your Superwoman API. ' +
  'Submitted. Delivery in progress by Superwoman.';
// Superwoman delivery architecture (slot 11 + slot 13 endpoint): station send executes through the
// Superwoman API delivery routes (create delivery intent, then deliver),
// returning the architecture transfer's real state. No processing stub:
// status comes from executeTransfer; delivered only on settled evidence.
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
  if (!base || !ownerId || !password || !accountId) return null;
  const login = await fetch(base + '/v1/superwoman/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({owner_id:ownerId,password}) });
  if (!login.ok) throw new Error('GMM_API_LOGIN_FAILED');
  const { access_token } = await login.json();
  const auth = { 'Content-Type':'application/json', 'Authorization':'Bearer '+access_token };
  const code = record.source_gmm_routing_code || 'GMM55091342';
  const resolved = await fetch(base + '/v1/superwoman/accounts/resolve-routing-code', { method:'POST', headers:auth, body: JSON.stringify({internal_routing_code:code}) });
  if (!resolved.ok) throw new Error('GMM_SOURCE_ROUTING_NOT_RECOGNIZED');
  const deliveryKey = crypto.createHash('sha256').update('delivery:' + record.idempotency_key).digest('hex');
  const created = await fetch(base + '/api/source/v1/superwoman/deliveries', { method:'POST',
    headers:{...auth,'Idempotency-Key':deliveryKey},
    body: JSON.stringify({ source_account_id:accountId, recipient_token:recipientToken(record, body),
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
  if (j?.status) { record.delivery_status = j.status; record.provider_reference = j.provider_reference || record.provider_reference || null; }
}

// ---------- storage ----------
function loadRecords() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed.records) ? parsed.records : [];
  } catch {
    return [];
  }
}
function saveRecords(records) {
  const dir = path.dirname(DATA_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ records }, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}
let records = loadRecords();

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
function authorize(req, res) {
  const expected = process.env.GMM_WORKLOAD_IDENTITY;
  if (!expected) {
    sendJson(res, 503, { error: 'STATION_NOT_CONFIGURED', message: 'Workload identity is not set on this station.' });
    return false;
  }
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match || !tokenMatches(match[1].trim(), expected)) {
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
  return {
    id: r.id,
    status: r.status,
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
  if (!Number.isInteger(body.amount_minor) || body.amount_minor <= 0) {
    return sendJson(res, 400, { error: 'INVALID_AMOUNT', message: 'amount_minor must be a positive integer.' });
  }
  if (body.currency !== 'USD') {
    return sendJson(res, 400, { error: 'INVALID_CURRENCY', message: 'Only USD is supported.' });
  }
  // Slot 18: owner/source GMM internal routing code; recipient code only for GMM recipients
  const sourceRouting = String(body.source_gmm_routing_code || body.source?.gmm_routing_code || process.env.GMM_SOURCE_ROUTING_CODE || 'GMM55091342').trim().toUpperCase();
  if (!/^GMM[0-9]{8}$/.test(sourceRouting)) return sendJson(res, 400, { error: 'INVALID_SOURCE_GMM_ROUTING_CODE' });
  const recipientRoutingRaw = body.recipient_gmm_routing_code || body.destination?.recipient_gmm_routing_code || '';
  const recipientRouting = recipientRoutingRaw ? String(recipientRoutingRaw).trim().toUpperCase() : null;
  if (recipientRouting && !/^GMM[0-9]{8}$/.test(recipientRouting)) return sendJson(res, 400, { error: 'INVALID_RECIPIENT_GMM_ROUTING_CODE' });
  const existing = records.find((r) => r.idempotency_key === idempotencyKey);
  if (existing) return sendJson(res, 200, publicRecord(existing));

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
    message: PROCESSING_MESSAGE,
    callback_url: typeof body.callback_url === 'string' ? body.callback_url : null,
    evidence: null,
    created_at: new Date().toISOString(),
  };
  try { const arch = await forwardToSuperwomanDelivery(record, body); if (arch) { record.superwoman_transfer_id = arch.transfer_id; record.delivery_architecture='Superwoman delivery architecture'; record.delivered_by='Superwoman'; record.delivery_status = arch.status; record.provider_reference = arch.provider_reference; if (arch.error) record.superwoman_delivery_error = arch.error; if (arch.status === 'settled' && arch.provider_reference) { record.status='delivered'; record.reference=arch.provider_reference; record.settled_at=new Date().toISOString(); record.message='Delivered by Superwoman. Evidence joined, internal-external joined.'; } } } catch (e) { record.superwoman_delivery_error = String(e.message || e); }
  records.push(record);
  saveRecords(records);
  fireStatusCallback(record, body.callback_url);
  return sendJson(res, 201, publicRecord(record));
}

async function handleStatus(req, res, id) {
  if (!authorize(req, res)) return;
  const record = records.find((r) => r.id === id || r.idempotency_key === id);
  if (!record) return sendJson(res, 404, { error: 'NOT_FOUND', message: 'No settlement with that id.' });
  try { await refreshDeliveryStatus(record); saveRecords(records); } catch {}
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

// Evidence + external joined (slot 20/23): signed external settlement
// evidence callback joins the internal record. Delivered ONLY with real
// evidence: reference + settled_at + amount/currency/destination match.
async function forwardEvidenceToArchitecture(record) {
  const base = process.env.GMM_API_BASE_URL;
  if (!base || !record.architecture_payment_id) return null;
  const token = await architectureToken();
  const res = await fetch(base + '/v1/superwoman/inbound-payments/evidence', { method:'POST',
    headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},
    body: JSON.stringify({ payment_id: record.architecture_payment_id,
      evidence:{ evidence_reference: record.evidence.reference } }) });
  if (!res.ok) throw new Error('GMM_ARCHITECTURE_EVIDENCE_' + res.status);
  return res.json();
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
  const status = String(ev.status || ev.state || 'delivered').toLowerCase();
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
  record.message = 'Delivered by Superwoman. Evidence joined, internal-external joined.';
  try { const a = await forwardEvidenceToArchitecture(record); if (a) record.architecture_evidence_status = a.status || 'posted'; }
  catch (e) { record.architecture_evidence_error = String(e.message || e); }
  saveRecords(records);
  fireStatusCallback(record, record.callback_url);
  return sendJson(res, 200, publicRecord(record));
}
// Endpoint callback slot: station calls back with status (signed HMAC with
// workload identity) instead of app-only polling; verify path confirms it.
async function fireStatusCallback(record, callbackUrl) {
  if (!callbackUrl || !/^https:\/\//.test(callbackUrl)) return;
  const payload = JSON.stringify(publicRecord(record));
  const signature = crypto.createHmac('sha256', process.env.GMM_WORKLOAD_IDENTITY || '').update(payload).digest('hex');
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
      // Known Increase routes first; unknown Increase POST falls through
      // to settlement creation below instead of 404.
      const known = ['capabilities','accounts','accounts/resolve-routing-code','internal-transfers','inbound-payments','balance'];
      if (known.some((k) => pathname === '/v1/increase/' + k)) return await handleIncrease(req, res, pathname, url);
      if (req.method !== 'POST') return await handleIncrease(req, res, pathname, url);
    }
    const evidenceMatch = /^\/(?:v1\/)?(?:settlements?|transfers?|payouts?)\/([^/]+)\/(?:evidence|callback|settlement-evidence)$/.exec(rawPath);
    if (req.method === 'POST' && evidenceMatch) return await handleEvidence(req, res, decodeURIComponent(evidenceMatch[1]));
    if (req.method === 'POST' && ['/v1/evidence','/evidence','/v1/evidence-callback','/evidence-callback','/v1/callback','/callback','/v1/settlement-evidence'].includes(pathname))
      return await handleEvidence(req, res, null);
    // Settlement creation aliases: any plausible Settings transfer path.
    // Includes verify/status paths mistakenly entered as transfer path
    // (with {transfer_id} placeholder or an id segment), root variants.
    const createPaths = new Set(['/','/v1','/settlements','/settlement','/transfers','/transfer','/payouts','/payout','/send','/payments','/payment','/v1/settlements','/v1/settlement','/v1/transfers','/v1/transfer','/v1/payouts','/v1/payout','/v1/send','/v1/payments','/v1/payment','/v1/verify','/verify','/v1/status','/status','/api/settlements','/api/transfers','/api/v1/settlements','/api/v1/transfers']);
    const aliasCreate = /^\/(v1\/|api\/(v1\/)?)?(settlements?|transfers?|payouts?|payments?|verify|status|send)(\/[^/]+)?$/.test(pathname);
    if (req.method === 'POST' && (createPaths.has(pathname) || aliasCreate)) return await handleCreate(req, res);
    // Status aliases: GET .../<id> under any of those names.
    const statusMatch = /^\/(?:v1\/|api\/(?:v1\/)?)?(?:settlements?|transfers?|payouts?|payments?|verify|status)\/([^/]+)$/i.exec(rawPath);
    if (req.method === 'GET' && statusMatch) {
      return await handleStatus(req, res, decodeURIComponent(statusMatch[1]));
    }
    // Last resort: an authenticated POST with a settlement body is an
    // owner send — accept it on any path, never 404 it. handleCreate
    // still enforces workload identity + validation.
    if (req.method === 'POST') return await handleCreate(req, res);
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
