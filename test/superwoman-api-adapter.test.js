'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSuperwomanApiAdapter } = require('../superwoman-api-adapter.js');

function response(status, body) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

test('adapter authenticates once and reuses the short-lived access token', async () => {
  const calls = [];
  const adapter = createSuperwomanApiAdapter({
    baseUrl: 'https://superwoman-gmm-api.onrender.com',
    ownerId: 'owner-test', password: 'secret-test',
    validateBaseUrl: async () => {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/v1/superwoman/auth/login')) {
        return response(200, { access_token: 'access-token-test', expires_in: 600 });
      }
      return response(200, { ok: true });
    },
  });
  const [a, b] = await Promise.all([adapter.getAccessToken(), adapter.getAccessToken()]);
  assert.equal(a, 'access-token-test');
  assert.equal(b, a);
  assert.equal(calls.filter(c => c.url.endsWith('/v1/superwoman/auth/login')).length, 1);
  const result = await adapter.resolveSourceAccount({ routingCode: 'GMM-ROUTE-TEST' });
  assert.equal(result.status, 200);
  assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer access-token-test');
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), {
    internal_routing_code: 'GMM-ROUTE-TEST',
  });
});

test('adapter refreshes an expired token for an idempotent request', async () => {
  let logins = 0;
  let creates = 0;
  const adapter = createSuperwomanApiAdapter({
    baseUrl: 'https://superwoman-gmm-api.onrender.com',
    ownerId: 'owner-test', password: 'secret-test',
    validateBaseUrl: async () => {},
    fetchImpl: async url => {
      if (url.endsWith('/v1/superwoman/auth/login')) {
        logins++;
        return response(200, { access_token: 'access-token-' + logins, expires_in: 600 });
      }
      if (url.endsWith('/api/source/v1/superwoman/deliveries')) {
        creates++;
        return response(401, { error: 'expired' });
      }
      return response(200, {});
    },
  });
  const result = await adapter.createDelivery({
    idempotencyKey: 'stable-idempotency-key',
    body: { transfer_id: 'transfer-test' },
  });
  assert.equal(result.status, 401);
  assert.equal(logins, 2);
  assert.equal(creates, 2);
});

test('adapter never retries a non-idempotent POST after 401', async () => {
  let logins = 0;
  let posts = 0;
  const adapter = createSuperwomanApiAdapter({
    baseUrl: 'https://superwoman-gmm-api.onrender.com',
    ownerId: 'owner-test', password: 'secret-test',
    validateBaseUrl: async () => {},
    fetchImpl: async url => {
      if (url.endsWith('/v1/superwoman/auth/login')) {
        logins++;
        return response(200, { access_token: 'access-token-test', expires_in: 600 });
      }
      posts++;
      return response(401, {});
    },
  });
  const result = await adapter.request('/api/source/v1/superwoman/payouts/deliver', {
    method: 'POST', body: '{}',
  });
  assert.equal(result.status, 401);
  assert.equal(logins, 1);
  assert.equal(posts, 1);
});

test('adapter rejects insecure API base URLs and unlisted paths', async () => {
  assert.throws(() => createSuperwomanApiAdapter({
    baseUrl: 'http://example.com', ownerId: 'owner', password: 'password',
  }), /GMM_API_BASE_URL_NOT_PUBLIC_HTTPS/);
  const adapter = createSuperwomanApiAdapter({
    baseUrl: 'https://superwoman-gmm-api.onrender.com',
    ownerId: 'owner', password: 'password', validateBaseUrl: async () => {},
    fetchImpl: async () => response(200, { access_token: 'access-token-test', expires_in: 600 }),
  });
  await assert.rejects(() => adapter.request('/arbitrary/path'), /SUPERWOMAN_API_PATH_NOT_ALLOWED/);
});

test('adapter permits the existing payout-cancel and settlement lookup routes', async () => {
  const calls = [];
  const adapter = createSuperwomanApiAdapter({
    baseUrl: 'https://superwoman-gmm-api.onrender.com',
    ownerId: 'owner-test', password: 'secret-test',
    validateBaseUrl: async () => {},
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return url.endsWith('/v1/superwoman/auth/login')
        ? response(200, { access_token: 'access-token-test', expires_in: 600 })
        : response(200, { ok: true });
    },
  });
  const cancel = await adapter.request('/api/source/v1/superwoman/payouts/external-cancel', {
    method: 'POST', body: '{}',
  });
  const status = await adapter.getSettlementTransfer('transfer/one');
  assert.equal(cancel.status, 200);
  assert.equal(status.status, 200);
  assert.ok(calls.some(call => call.url.endsWith('/payouts/external-cancel')));
  assert.ok(calls.some(call => call.url.endsWith('/settlement-gateway/transfers?transfer_id=transfer%2Fone')));
});

test('adapter can be constructed before station credentials are injected', async () => {
  const env = {};
  const adapter = createSuperwomanApiAdapter({
    baseUrl: 'https://superwoman-gmm-api.onrender.com', env,
    validateBaseUrl: async () => {}, fetchImpl: async url => url.endsWith('/v1/superwoman/auth/login')
      ? response(200, { access_token: 'access-token-test', expires_in: 600 })
      : response(200, {}),
  });
  await assert.rejects(() => adapter.getAccessToken(), /GMM_API_OWNER_CREDENTIALS_REQUIRED/);
  env.GMM_OWNER_ID = 'owner-test';
  env.GMM_OWNER_PASSWORD = 'secret-test';
  const token = await adapter.getAccessToken();
  assert.equal(token, 'access-token-test');
});
