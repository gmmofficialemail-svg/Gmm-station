import { createServer } from 'node:http';
import { URL } from 'node:url';
import { createSuperwomanRouteHandler } from './superwoman-routes.js';

const MAX_BODY_BYTES = 64 * 1024;

/**
 * Creates the Superwoman API HTTP server. Owner authentication is supplied by
 * the GMM-native session module; the adapter refuses a memory-backed engine.
 */
export function createSuperwomanHttpServer({ gmm, authenticateOwner, getReadiness, resolveSourceAccount, webhookInbox, logger = (entry) => console.error(JSON.stringify(entry)) }) {
  const handle = createSuperwomanRouteHandler({ gmm, authenticateOwner, getReadiness, resolveSourceAccount, webhookInbox });
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parsed = await readRequestBody(req);
      const result = await handle({
        method: req.method,
        path: url.pathname,
        headers: req.headers,
        body:parsed.body,
        rawBody:parsed.rawBody,
        query: Object.fromEntries(url.searchParams.entries()),
        ip: req.socket?.remoteAddress ?? 'unknown'
      });
      res.writeHead(result.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(result.body));
    } catch (error) {
      const code = error?.message === 'REQUEST_BODY_TOO_LARGE' ? 413
        : error?.message === 'INVALID_JSON_BODY' ? 400 : 500;
      logger({ event: 'superwoman_http_error', code: error?.message ?? 'UNKNOWN' });
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: code === 413 ? 'REQUEST_BODY_TOO_LARGE' : code === 400 ? 'INVALID_JSON_BODY' : 'INTERNAL_SERVER_ERROR' }));
    }
  });
}

async function readRequestBody(req) {
  if (!['POST', 'PUT', 'PATCH'].includes(String(req.method).toUpperCase())) return { body:{}, rawBody:'' };
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('REQUEST_BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  if (size === 0) return { body:{}, rawBody:'' };
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new Error('INVALID_JSON_BODY');
  const rawBody = Buffer.concat(chunks).toString('utf8');
  try {
    const value = JSON.parse(rawBody);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('INVALID_JSON_BODY');
    return { body:value, rawBody };
  } catch { throw new Error('INVALID_JSON_BODY'); }
}
