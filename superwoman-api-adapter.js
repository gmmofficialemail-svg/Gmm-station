/**
 * Superwoman API adapter for the GMM delivery station.
 *
 * Owns the authenticated station -> Superwoman API transport. It does not
 * claim a destination rail is recognized or funded; those are separate gates.
 * Credentials are read only from server-side environment and never returned.
 */
'use strict';

const API_PATHS = Object.freeze({
  login: '/v1/superwoman/auth/login',
  resolveRoutingCode: '/v1/superwoman/accounts/resolve-routing-code',
  deliveries: '/api/source/v1/superwoman/deliveries',
  payoutDeliver: '/api/source/v1/superwoman/payouts/deliver',
  settlementTransfers: '/api/source/v1/superwoman/settlement-gateway/transfers',
});

function validToken(value) {
  return typeof value === 'string' && value.length >= 8 &&
    value.length <= 4096 && !/\\s/.test(value);
}

function safeTtlSeconds(body) {
  let ttl = Number(body?.expires_in);
  if (!Number.isFinite(ttl) && body?.expires_at) {
    ttl = Math.floor((Date.parse(body.expires_at) - Date.now()) / 1000);
  }
  return Math.min(3600, Math.max(60,
    Number.isFinite(ttl) && ttl > 0 ? ttl : 900));
}

function createSuperwomanApiAdapter({
  baseUrl,
  ownerId,
  password,
  fetchImpl = globalThis.fetch,
  validateBaseUrl = async () => {},
  timeoutMs = 60000,
  loginAttempts = 3,
  clock = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const base = String(baseUrl ?? '').trim().replace(/\\/+$/, '');
  if (!/^https:\\/\\//i.test(base)) throw new Error('GMM_API_BASE_URL_NOT_PUBLIC_HTTPS');
  if (typeof fetchImpl !== 'function') throw new Error('SUPERWOMAN_FETCH_REQUIRED');
  if (!ownerId || !password) throw new Error('GMM_API_OWNER_CREDENTIALS_REQUIRED');

  let cachedToken = null;
  let expiresAt = 0;
  let loginInFlight = null;

  async function fetchTimed(url, options = {}) {
    return fetchImpl(url, {
      ...options,
      redirect: 'manual',
      signal: options.signal || AbortSignal.timeout(timeoutMs),
    });
  }

  async function getAccessToken(forceRefresh = false) {
    const effectiveOwnerId = ownerId ?? env.GMM_OWNER_ID;\n    const effectivePassword = password ?? env.GMM_OWNER_PASSWORD;\n    if (!effectiveOwnerId || !effectivePassword) throw new Error('GMM_API_OWNER_CREDENTIALS_REQUIRED');\n    if (!forceRefresh && validToken(cachedToken) && expiresAt > clock() + 30000) {
      return cachedToken;
    }
    if (loginInFlight) return loginInFlight;
    loginInFlight = (async () => {
      await validateBaseUrl(base);
      let lastError;
      const attempts = Math.min(5, Math.max(1, Number(loginAttempts) || 3));
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const response = await fetchTimed(base + API_PATHS.login, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ owner_id: effectiveOwnerId, password: effectivePassword }),
          });
          if (!response.ok) {
            const error = new Error('GMM_API_LOGIN_FAILED_' + response.status);
            if (![408, 429, 502, 503, 504].includes(response.status) || attempt === attempts) throw error;
            lastError = error;
          } else {
            const body = await response.json().catch(() => ({}));
            if (!validToken(body.access_token)) throw new Error('GMM_API_TOKEN_INVALID');
            cachedToken = body.access_token.trim();
            expiresAt = clock() + safeTtlSeconds(body) * 1000;
            return cachedToken;
          }
        } catch (error) {
          lastError = error;
          const reason = String(error?.cause?.code || error?.code || error?.name || error?.message || error);
          const retryable = /TimeoutError|AbortError|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch failed/i.test(reason) ||
            /GMM_API_LOGIN_FAILED_(408|429|502|503|504)/.test(reason);
          if (!retryable || attempt === attempts) throw error;
        }
        await sleep(Math.min(2000, 250 * attempt));
      }
      throw lastError || new Error('GMM_API_LOGIN_FAILED');
    })();
    try { return await loginInFlight; }
    finally { loginInFlight = null; }
  }

  async function request(path, options = {}, allowSafeAuthRetry = true) {
    if (!Object.values(API_PATHS).includes(path) &&\n        !path.startsWith(API_PATHS.settlementTransfers + '?')) {
      throw new Error('SUPERWOMAN_API_PATH_NOT_ALLOWED');
    }
    const token = await getAccessToken();
    const response = await fetchTimed(base + path, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
        Authorization: 'Bearer ' + token,
      },
    });
    const safeToRetry = !options.method || options.method.toUpperCase() === 'GET' ||
      Boolean(options.headers?.['Idempotency-Key']);
    if (response.status === 401 && allowSafeAuthRetry && safeToRetry) {
      await getAccessToken(true);
      return request(path, options, false);
    }
    return response;
  }

  return Object.freeze({
    paths: API_PATHS,
    getAccessToken,
    health: () => fetchTimed(base + '/healthz', { method: 'GET' }),
    resolveSourceAccount: ({ routingCode }) => request(API_PATHS.resolveRoutingCode, {
      method: 'POST', body: JSON.stringify({ internal_routing_code: routingCode }),
    }),
    createDelivery: ({ idempotencyKey, body }) => request(API_PATHS.deliveries, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(body),
    }),
    deliverPayout: ({ idempotencyKey, body }) => request(API_PATHS.payoutDeliver, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify(body),
    }),
    getSettlementTransfer: transferId => request(
      API_PATHS.settlementTransfers + '?transfer_id=' + encodeURIComponent(transferId),
      { method: 'GET' }),
    request,
    clearToken: () => { cachedToken = null; expiresAt = 0; },
  });
}

module.exports = { createSuperwomanApiAdapter, SUPERWOMAN_API_PATHS: API_PATHS };
