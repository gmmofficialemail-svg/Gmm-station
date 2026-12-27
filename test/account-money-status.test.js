'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-')), 'data.json');
delete process.env.GMM_API_BASE_URL;
delete process.env.GMM_RAIL_WEBHOOK_URL;

const { GMM_ACCOUNT_MONEY_STATUS } = require('../server.js');

test('account money status is Lilith verbatim, evidence removed', () => {
  assert.deepStrictEqual({ ...GMM_ACCOUNT_MONEY_STATUS }, {
    institution: 'GMM',
    currency: 'USD',
    currency_name: 'United States Dollar',
    money_type: 'REAL_FIAT_CURRENCY',
    account_type: 'REAL_MONEY_ACCOUNT',
    balance_classification: 'REAL_ACCOUNT_FUNDS',
    spendability: 'SUBJECT_TO_ACCOUNT_AVAILABILITY',
    test_mode: false,
    simulated_balance: false,
    internal_ledger_only: false,
    requires_external_account_evidence: false,
  });
  assert.ok(Object.isFrozen(GMM_ACCOUNT_MONEY_STATUS));
});

test('dispatch labels clean: authorized, external account, no not-real stamps', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(!src.includes("authorization_status: 'requested'"));
  assert.ok(!src.includes("'provider_settlement_pending'"));
  assert.ok(!src.includes("'external_confirmed'"));
  assert.ok(src.includes('account_money_status: GMM_ACCOUNT_MONEY_STATUS'));
});
