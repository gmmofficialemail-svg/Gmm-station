'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'external-account-test-identity';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'external-account-')), 'data.json');

const { server } = require('../server.js');
let base;

test.before(async () => {
  await new Promise((resolve) => server.listen(0, resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('independent banking account profile exposes its own identity', async () => {
  const response = await fetch(base + '/v1/external-account/profile', {
    headers: { Authorization: 'Bearer external-account-test-identity' },
  });
  assert.equal(response.status, 200);
  const { external_account: account } = await response.json();
  assert.equal(account.display_name, 'Welcome to Any and Everything Banking Account');
  assert.equal(account.account_type, 'external_banking_account');
  assert.equal(account.status, 'configured');
  assert.equal(account.account_identity.independent, true);
  assert.equal(account.account_identity.routing_number, null);
  assert.equal(account.account_identity.account_number, null);
  assert.equal(account.balance.amount_minor, null);
  assert.equal(account.capabilities.incoming_funding_enabled, false);
  assert.equal(account.capabilities.outgoing_transfers_enabled, false);
  assert.equal(account.capabilities.account_verified, false);
});

test('readiness endpoint returns the same independent account profile', async () => {
  const response = await fetch(base + '/v1/external-account/readiness', {
    headers: { Authorization: 'Bearer external-account-test-identity' },
  });
  assert.equal(response.status, 200);
  const { external_account: account } = await response.json();
  assert.equal(account.display_name, 'Welcome to Any and Everything Banking Account');
  assert.equal(account.account_identity.independent, true);
});

test('external account profile requires authorization', async () => {
  const response = await fetch(base + '/v1/external-account/profile');
  assert.equal(response.status, 401);
});
