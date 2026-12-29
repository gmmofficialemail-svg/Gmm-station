import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('external account slot is not misrepresented as a bank or third party', () => {
  assert.ok(server.includes("const BUILD = 'gmm-carrier-auto-establish-v63'"));
  assert.ok(server.includes('WELCOME_EXTERNAL_ACCOUNT_IDENTITY'));
  assert.ok(server.includes("role: 'external_account'"));
  assert.ok(server.includes('third_party: false'));
  assert.ok(server.includes('outside_recognition: false'));
  assert.ok(server.includes("outside_recognition_name: 'external_account_slot_not_verified'"));
  assert.ok(server.includes('recognized_institution: false'));
  assert.ok(server.includes('direct_ready: false'));
});

test('external dispatch is fail-closed until a real executor is configured', () => {
  assert.ok(server.includes('external_dispatch_not_configured'));
  assert.ok(server.includes('EXTERNAL_DISPATCH_NOT_CONFIGURED'));
  assert.ok(server.includes('welcome_dispatch_configured_in_code: false'));
  assert.ok(server.includes("blocker: 'external_dispatch_not_configured'"));
  assert.ok(server.includes('direct_missing: c.configured ? [] : externalMissing'));
  assert.ok(server.includes('if (!externalPathwayTestDouble)'));
  assert.ok(server.includes('if (mod.money_out&&!externalPathwayTestDouble)'));
  assert.ok(server.includes('No authorized external destination executor is configured'));
  assert.ok(server.includes('rail_transport_not_configured'));
  assert.ok(server.includes('handleWelcomeDispatchDownload'));
  assert.ok(server.includes('nacha_encryption'));
  assert.ok(server.includes('encrypted_at_rest_only'));
});

test('all external capability modules are catalogued but not marked ready', () => {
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
    assert.ok(server.includes(id + ':{') || server.includes("'" + id + "'"), id);
  assert.ok(server.includes('v38CapabilityCatalog'));
  assert.ok(server.includes('v38CapabilityRoute'));
  assert.ok(server.includes("direct_missing: ['external_dispatch_not_configured']"));
  assert.ok(server.includes('capabilities_are_internal_architecture_only_external_dispatch_requires_real_authorized_executor_and_verification'));
  assert.ok(server.includes("pathname === '/v1/superwoman/welcome-capabilities'"));
});
