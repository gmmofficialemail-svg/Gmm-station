'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isOwnServiceUrl, externalOriginationView } =
  require('../welcome-rail-adapters');

test('v58 own services never count as external origination', () => {
  for (const url of [
    'https://gmm-station.onrender.com/anything',
    'https://superwoman-gmm-api.onrender.com/v1/gmm/' +
      'destinations/venmo/deliver',
    'https://superwoman-gmm-api.onrender.com/api/source/v1/' +
      'superwoman/payouts/deliver',
  ]) assert.equal(isOwnServiceUrl(url), true, url);
  assert.equal(isOwnServiceUrl('https://odfi.example.com/ach'),
    false);
  // Generic API at her own API service: not external.
  assert.equal(externalOriginationView({
    GMM_WELCOME_BANK_API_URL:
      'https://superwoman-gmm-api.onrender.com/deliver',
    GMM_WELCOME_BANK_API_BEARER_TOKEN: 'test-token',
  }).configured, false);
  // ACH file URL at her own station: not external either.
  assert.equal(externalOriginationView({
    GMM_WELCOME_ACH_FILE_URL:
      'https://gmm-station.onrender.com/ach/files',
    GMM_WELCOME_ACH_BEARER_TOKEN: 'test-token',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789',
  }).configured, false);
  // Real outside ODFI endpoint still configures.
  const ext = externalOriginationView({
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example.com/ach/files',
    GMM_WELCOME_ACH_BEARER_TOKEN: 'test-token',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789',
  });
  assert.equal(ext.configured, true);
  assert.equal(ext.own_service_hosts_are_external, false);
  assert.equal(
    ext.destination_endpoints_on_own_service_are_executor, false);
});
