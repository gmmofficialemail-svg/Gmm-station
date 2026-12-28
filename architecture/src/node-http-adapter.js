import { createServer } from 'node:http';
import { URL } from 'node:url';
import { createSuperwomanRouteHandler } from './superwoman-routes.js';
import { createUnitExternalBankHandler } from './unit-external-bank.js';

// Aligned with the station server's default JSON body limit
// (server.js readBody: 256 * 1024). The previous 64 KiB cap rejected
// legitimate Superwoman API payloads with REQUEST_BODY_TOO_LARGE in
// production logs. Bodies are never truncated: over-limit requests
// fail closed with a clear 413 naming the limit.
export const MAX_BODY_BYTES = 256 * 1024;

/**
 * Creates the Superwoman API HTTP server. Owner authentication is supplied by
 * the GMM-native session module; the adapter refuses a memory-backed engine.
 */
export function createSuperwomanHttpServer({ gmm, pool, env = process.env, authenticateOwner, getReadiness, resolveSourceAccount, webhookInbox, gmmGateway = null, destinationEndpoints = null, superwomanExecutor = null, logger = (entry) => console.error(JSON.stringify(entry)) }) {
  const handle = createSuperwomanRouteHandler({ gmm, authenticateOwner, getReadiness, resolveSourceAccount, webhookInbox, gmmGateway, destinationEndpoints, superwomanExecutor });
  const handleUnitExternalBank = createUnitExternalBankHandler({ pool, env, authenticateOwner });
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const pathname = url.pathname.replace(/\/+$/, '') || '/';

      // Liveness is deliberately separate from readiness: Render must be able
      // to keep the process running while external banking rails are pending.
      if (req.method === 'GET' && pathname === '/healthz') {
        return sendJson(res, 200, { ok: true, service: 'superwoman-gmm-api' });
      }

      // Readiness includes durable DB and independently provisioned banking
      // dependencies. A 503 here must never be confused with process failure.
      if (req.method === 'GET' && pathname === '/readyz') {
        const readiness = typeof getReadiness === 'function' ? await getReadiness() : null;
        const ready = readiness?.ready === true;
        return sendJson(res, ready ? 200 : 503, {
          ready,
          banking_rail_authorized: readiness?.bankingRailAuthorized === true,
          settlement_feed_available: readiness?.settlementFeedAvailable === true,
        settlement_account_configured: readiness?.settlementAccountConfigured === true,
        webhook_secret_configured: readiness?.webhookSecretConfigured === true,
          detail: String(readiness?.detail ?? 'Readiness provider is not configured.')
        });
      }

      const parsed = await readRequestBody(req);
      const unitResult = await handleUnitExternalBank({ method:req.method, path:url.pathname, headers:req.headers, rawBody:parsed.rawBody, body:parsed.body });
      if (unitResult) return sendJson(res, unitResult.status, unitResult.body);
      const result = await handle({
        method: req.method,
        path: url.pathname,
        headers: req.headers,
        body:parsed.body,
        rawBody:parsed.rawBody,
        query: Object.fromEntries(url.searchParams.entries()),
        ip: req.socket?.remoteAddress ?? 'unknown'
      });
      return sendJson(res, result.status, result.body);
    } catch (error) {
      const code = error?.message === 'REQUEST_BODY_TOO_LARGE' ? 413
        : error?.message === 'INVALID_JSON_BODY' ? 400 : 500;
      logger({ event: 'superwoman_http_error', code: error?.message ?? 'UNKNOWN',
        method: req.method ?? null, path: (() => { try { return new URL(req.url ?? '/', 'http://localhost').pathname; } catch { return null; } })(),
        ...(code === 413 ? { max_body_bytes: MAX_BODY_BYTES } : {}) });
      sendJson(res, code, { error: code === 413 ? 'REQUEST_BODY_TOO_LARGE' : code === 400 ? 'INVALID_JSON_BODY' : 'INTERNAL_SERVER_ERROR',
        ...(code === 413 ? { max_body_bytes: MAX_BODY_BYTES } : {}) });
    }
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
}

async function readRequestBody(req) {
  if (!['POST', 'PUT', 'PATCH'].includes(String(req.method).toUpperCase())) return { body:{}, rawBody:'' };
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new Error('REQUEST_BODY_TOO_LARGE');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('REQUEST_BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (size === 0) return { body:{}, rawBody:'' };
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!['application/json','application/vnd.api+json'].includes(type)) throw new Error('INVALID_JSON_BODY');
  const rawBody = Buffer.concat(chunks).toString('utf8');
  try {
    const value = JSON.parse(rawBody);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('INVALID_JSON_BODY');
    return { body:value, rawBody };
  } catch { throw new Error('INVALID_JSON_BODY'); }
}
