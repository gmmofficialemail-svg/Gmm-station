'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isOwnStationRailUrl, externalOriginationView,
  welcomeRailView } = require('../welcome-rail-adapters');

test('v57 own station rail url is internal acceptance only', () => {
  assert.equal(isOwnStationRailUrl(
    'https://gmm-station.onrender.com/v1/welcome/rail/submit'), true);
  assert.equal(isOwnStationRailUrl(
    'https://bank.example.com/ach/submit'), false);
  const insideOnly = externalOriginationView({
    GMM_WELCOME_BANK_API_URL:
      'https://gmm-station.onrender.com/v1/welcome/rail/submit',
  });
  assert.equal(insideOnly.configured, false);
  assert.equal(insideOnly.selected_url_is_own_station_rail, true);
  assert.equal(
    insideOnly.internal_acceptance_is_external_submission, false);
  assert.ok(insideOnly.missing_env_names.length > 0);
});

test('v57 real external origination configures landing path', () => {
  const ext = externalOriginationView({
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example.com/ach/files',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789',
  });
  assert.equal(ext.configured, true);
  assert.deepEqual(ext.configured_external_adapters,
    ['ach_nacha_https']);
  // Static bearer env fails closed: not external origination.
  assert.equal(externalOriginationView({
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example.com/ach/files',
    GMM_WELCOME_ACH_BEARER_TOKEN: 'test-token',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789',
  }).configured, false);
  const view = welcomeRailView({});
  assert.equal(view.external_origination.configured, false);
});
