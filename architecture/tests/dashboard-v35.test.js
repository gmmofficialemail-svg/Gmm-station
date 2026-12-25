import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v35 PayPal-copycat dashboard architecture checks: layout/function/
// capabilities/operation copycatting PayPal dashboard patterns, GMM/
// Welcome identity only, PayPal authority false, no partnership, GMM
// inside man, Superwoman woman controls, Welcome outside man/third
// party/outside recognition, 14 station workers, masked/not invented,
// no fake settled/spendable.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('v35 build and dashboard routes are in code', () => {
  assert.ok(server.includes(
    "const BUILD = 'gmm-paypal-copycat-dashboard-v35'"));
  assert.ok(server.includes("pathname === '/superwoman/dashboard'"));
  assert.ok(server.includes("pathname === '/v1/superwoman/dashboard-v35'"));
  assert.ok(server.includes('handleSuperwomanDashboardPage'));
  assert.ok(server.includes('handleV35DashboardJson'));
  assert.ok(server.includes("dashboard: { page: 'GET /superwoman/dashboard'"));
});

test('v35 identity: copycat patterns, GMM/Welcome only, no PayPal authority', () => {
  assert.ok(server.includes(
    'paypal_dashboard_layout_function_capabilities_operation_patterns'));
  assert.ok(server.includes("identity_only: 'gmm_welcome'"));
  assert.ok(server.includes('paypal_authority: false'));
  assert.ok(server.includes('paypal_partnership: false'));
  assert.ok(server.includes('workers_remaining: 14'));
  assert.ok(server.includes("role: 'outside_recognition_third_party'"));
  assert.ok(server.includes('controls_everything_sends_chooses'));
});

test('v35 dashboard aggregates v34 status, v27 modules, records activity', () => {
  assert.ok(server.includes('complete_out_v34: status'));
  assert.ok(server.includes('const status = v34StatusView()'));
  assert.ok(server.includes("source: 'v27_modules'"));
  assert.ok(server.includes("source: 'records_store'"));
  assert.ok(server.includes('by_category: byCategory'));
  assert.ok(server.includes('quick_actions: {'));
  assert.ok(server.includes("page: '/superwoman/send#request'"));
  assert.ok(server.includes('pending_gates: pendingGates'));
});

test('v35 truth rules: masked, not invented, no fake settled/spendable', () => {
  assert.ok(server.includes('numbers_masked_only: true'));
  assert.ok(server.includes('full_numbers_invented: false'));
  assert.ok(server.includes('external_settled_claimed: settledClaimed'));
  assert.ok(server.includes('spendable_outside_claimed: false'));
  assert.ok(server.includes(
    'no_fake_settled_no_fake_spendable'));
  // Dashboard JSON is authorized; HTML shell carries no balance data.
  assert.ok(server.includes(
    'async function handleV35DashboardJson(req, res) {\n' +
    '  if (!authorize(req, res)) return;'));
});
