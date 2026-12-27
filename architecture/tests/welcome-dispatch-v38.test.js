import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v38 Welcome outside delivery connection: Welcome to Any and
// Everything Banking is literally the external account / third party
// / outside recognition holding GMM money and sending to the real
// world. Welcome dispatch is configured in code; the old missing-env
// 503 gate is gone. Rail transport env is submission transport only.
// Every external capability routes GMM account -> destination directly;
// Welcome is external-account record/station only, not in send path.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)),
  '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('v38 build + literal external account identity in code', () => {
  assert.ok(server.includes(
    "const BUILD = 'gmm-carrier-auto-establish-v63'"));
  assert.ok(server.includes('WELCOME_EXTERNAL_ACCOUNT_IDENTITY'));
  for (const literal of ["role: 'external_account'",
      "account_role: 'external_account'",
      "display_label: 'External account'", 'third_party: true',
      'outside_recognition: true', 'holds_gmm_money: true',
      'sends_to_real_world: true',
      "promoted_from: 'station_worker'", 'boss: true',
      "part: 'outside'", 'boss_outside: true',
      'dispatch_authority: true'])
    assert.ok(server.includes(literal), literal);
  assert.ok(server.includes('External account'));
});

test('v38 dispatch: Welcome authority, no missing-env 503 gate', () => {
  assert.ok(!server.includes('OUTSIDE_DISPATCH_NOT_CONFIGURED'));
  assert.ok(!server.includes('outside_dispatch_not_configured'));
  assert.ok(server.includes(
    "'POST /v1/superwoman/welcome-dispatch'") ||
    server.includes('"/v1/superwoman/welcome-dispatch"') ||
    server.includes("pathname === '/v1/superwoman/welcome-dispatch'"));
  assert.ok(server.includes('welcome_dispatch_configured_in_code: true'));
  assert.ok(server.includes(
    'welcome_dispatched_packet_ready_rail_submission_not_configured'));
  assert.ok(server.includes('rail_transport_not_configured'));
  assert.ok(server.includes('handleWelcomeDispatchDownload'));
  assert.ok(server.includes('nacha_encryption'));
  assert.ok(server.includes('encrypted_at_rest_only'));
  assert.ok(server.includes(
    'submitted_only_on_rail_acknowledgement_with_reference'));
  assert.ok(server.includes('paypal_authority: false'));
  for (const name of ['GMM_OUTSIDE_DISPATCH_URL',
      'GMM_OUTSIDE_DISPATCH_SIGNING_KEY'])
    assert.ok(server.includes(name), name);
});

test('v38 catalog: every external capability module present', () => {
  for (const id of ['ach', 'ach_receive', 'wires', 'rtp', 'fednow',
      'p2p_payments', 'checkout', 'payment_links', 'invoices',
      'bill_pay', 'cards', 'card_network', 'google_pay',
      'direct_deposit', 'routing_account_issuance',
      'dispute_chargeback', 'refunds', 'recurring_subscriptions',
      'crypto', 'fx_exchange', 'international_wires', 'remittance',
      'atm', 'cash_in_out', 'checks', 'check_deposit', 'statements',
      'tax_reporting', 'notifications', 'webhooks_events', 'fraud',
      'compliance_kyc', 'sanctions_screening', 'limits',
      'settlement', 'reconciliation', 'treasury_management',
      'merchant_services', 'merchant_pos_qr_tap_to_pay',
      'pay_in_4_credit', 'savings_accounts', 'savings_yield',
      'gift_cards', 'donations', 'split_payments',
      'external_transfers', 'debit_cards', 'credit_cards',
      'virtual_cards'])
    assert.ok(server.includes(id + ':{') ||
      server.includes("'" + id + "'"), id);
  assert.ok(server.includes('v38CapabilityCatalog'));
  assert.ok(server.includes('v38CapabilityRoute'));
  assert.ok(server.includes(
    'every_external_capability_routes_direct_from_gmm_account_welcome_not_in_path'));
  assert.ok(server.includes(
    "pathname === '/v1/superwoman/welcome-capabilities'"));
});
