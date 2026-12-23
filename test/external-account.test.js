'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'external-account-test-identity';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'external-account-')), 'data.json');

const { server, _collections } = require('../server.js');
let base;

test.before(async () => {
  await new Promise((resolve) => server.listen(0, resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

test('external account profile is named and remains separate from legacy balances', async () => {
  const before = JSON.stringify(_collections());
  const response = await fetch(base + '/v1/external-account/profile', {
    headers: { Authorization: 'Bearer external-account-test-identity' },
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  const account = payload.external_account;
  assert.equal(account.display_name, 'Welcome to Any and Everything Banking Account');
  assert.equal(account.account_type, 'external_account');
  assert.equal(account.opening_balance.amount_minor, 0);
  assert.equal(account.opening_balance.policy, 'zero_without_import');
  assert.equal(account.balance.amount_minor, null);
  assert.equal(account.connection.connected, false);
  assert.equal(account.connection.externally_verified, false);
  assert.equal(account.connection.live_transfers_enabled, false);
  assert.equal(account.separation.legacy_station_balance_imported, false);
  assert.equal(account.separation.legacy_ledger_linked, false);
  assert.equal(account.separation.ledger_transfer_on_setup, false);
  assert.equal(JSON.stringify(_collections()), before);
});

test('external account profile requires the existing service authorization', async () => {
  const response = await fetch(base + '/v1/external-account/profile');
  assert.equal(response.status, 401);
});
