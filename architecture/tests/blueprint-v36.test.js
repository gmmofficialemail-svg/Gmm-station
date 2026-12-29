import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v36 whole-blueprint architecture checks: complete function set inside
// GMM/Welcome, PayPal authority false, no partnership, clean UI labels,
// ledger-backed pending records, no fake settled/credited/spendable.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const fiveScreen = fs.readFileSync(
  path.join(root, 'five-screen-app.js'), 'utf8');

test('v36 build, pages, and blueprint routes are in code', () => {
  assert.ok(server.includes("const BUILD = 'gmm-carrier-auto-establish-v63'"));
  for (const route of ['/superwoman/request', '/superwoman/activity',
      '/superwoman/wallet', '/superwoman/blueprint',
      '/v1/superwoman/blueprint-v36', '/v1/superwoman/blueprint/'])
    assert.ok(server.includes(route), route);
  assert.ok(server.includes('handleV36Blueprint'));
  assert.ok(server.includes('handleSuperwomanRequestPage'));
});

test('v36 function set covers the whole blueprint', () => {
  for (const id of ['dashboard', 'send', 'request', 'receive', 'activity',
      'wallet', 'balance', 'transfer_in', 'transfer_out', 'pay_bill',
      'checkout', 'invoices', 'payment_links', 'contacts',
      'notifications', 'statements', 'disputes', 'refunds', 'recurring',
      'savings_goals', 'crypto', 'cards', 'settings', 'profile',
      'security', 'help'])
    assert.ok(server.includes("'" + id + "'"), id);
  assert.ok(server.includes(
    'paypal_whole_blueprint_layout_function_capabilities_operation_patterns'));
  assert.ok(server.includes('paypal_authority: false'));
  assert.ok(server.includes('workers_remaining: 14'));
});

test('v36 records are ledger-backed and truthful pending', () => {
  assert.ok(server.includes('memo_pending_no_balance_movement'));
  assert.ok(server.includes('pending_payer_payment_evidence'));
  assert.ok(server.includes('pending_original_settlement_evidence'));
  assert.ok(server.includes('pending_merchant_acceptance_evidence'));
  assert.ok(server.includes('pending_setup_not_held'));
  assert.ok(server.includes('queued_not_delivered'));
  assert.ok(server.includes('settled_claimed: false'));
  assert.ok(server.includes('credited_minor_claimed: 0'));
  assert.ok(!server.includes('request_money_no_dedicated_endpoint'));
});

test('v36 UI labels are clean product labels', () => {
  // v55: her exact 5-screen app is the dashboard surface.
  const ui = fiveScreen;
  assert.ok(!/lilith/i.test(ui));
  assert.ok(!ui.includes('inside man'));
  assert.ok(!ui.includes('outside man'));
  for (const label of ['Banking', 'Cash Card', 'Investing', 'Activity',
      'Request', 'Pay'])
    assert.ok(ui.includes(label), label);
});

test('v36 phone 1047 alias covers all 21 sections and actions', () => {
  assert.ok(server.includes('handleV36BlueprintAlias'));
  assert.ok(server.includes(
    "'GET/POST /v1/superwoman/blueprint-v36/{section}'"));
  for (const section of ['dashboard', 'send', 'request', 'receive',
      'activity', 'wallet', 'transfer', 'bill-pay', 'checkout',
      'invoices', 'payment-links', 'contacts', 'notifications',
      'statements', 'disputes', 'refunds', 'recurring', 'savings',
      'settings', 'security', 'help'])
    assert.ok(server.includes("'" + section + "'"), section);
  for (const action of ['create_request', 'create_receive', 'add_bank',
      'pay_bill', 'create_invoice', 'create_link', 'add_contact',
      'mark_read', 'request_statement', 'open_dispute',
      'create_recurring', 'transfer_to_savings', 'update_settings',
      'security_check', 'contact_support'])
    assert.ok(server.includes("'" + action + "'"), action);
});

test('v36 phone alias dispatches existing handlers, truthful pending', () => {
  // Send/transfer reuse the welcome-send-out core; wallet add-bank
  // enrolls encrypted/masked and never binds GMM/Welcome numbers;
  // help/security claim no sent message or change.
  assert.ok(server.includes('welcomeInstitutionSendOut({'));
  assert.ok(server.includes("alias_of: 'POST /v1/superwoman/welcome-send-out'"));
  assert.ok(server.includes(
    'bank_enrolled_encrypted_masked_pending_bank_verification'));
  assert.ok(server.includes('bank_verification_claimed: false'));
  assert.ok(server.includes('received_pending_response_channel'));
  assert.ok(server.includes('message_sent_claimed: false'));
  assert.ok(server.includes('BLUEPRINT_SECTION_NOT_FOUND'));
  assert.ok(server.includes('ACTION_NOT_SUPPORTED'));
});

test('v36 preflight truth: NOT READY exact blockers, no false ready', () => {
  assert.ok(server.includes('function v36Preflight'));
  assert.ok(server.includes("'NOT_READY'"));
  assert.ok(server.includes('ready_to_send_outside'));
  assert.ok(server.includes('ready_to_spend_cards'));
  assert.ok(server.includes(
    'welcome_outside_recognition_direct_ready: false'));
  assert.ok(!server.includes('gmm-live-20261223-1500-001'));
  assert.ok(!server.includes('value="1500"'));
  assert.ok(!server.includes('>Ready.</pre>'));
  // No inside/blocker wording on her front (v47/v55 correction).
  assert.ok(!fiveScreen.includes('Not ready yet'));
  assert.ok(server.includes('preflight_blocked: true'));
  // Hard blockers are collected before reserve/enrollment.
  assert.ok(server.includes(
    'Preflight blocked this send before any reserve'));
  assert.ok(server.includes(
    'Preflight blocked dispatch before any reserve'));
});

test('v36 missing-message audit: wiring present, external gates exact', () => {
  // Wiring fixed in code: phone alias, public checkout order,
  // support request record, profile masked contact, security session.
  assert.ok(server.includes('handleV36PayCheckout'));
  assert.ok(server.includes('pending_payer_payment_evidence'));
  assert.ok(!server.includes(
    'public_payment_link_checkout_pending_setup'));
  assert.ok(server.includes('received_pending_response_channel'));
  assert.ok(server.includes('entered_masked_hash_only'));
  assert.ok(server.includes('identity_proven_this_request'));
  assert.ok(server.includes('component_present_inside_gmm'));
  // Genuine external gates kept, never faked away.
  for (const gate of ['gmm_numbers_not_entered',
      'welcome_numbers_not_entered', 'rail_transport_not_configured',
      'persistence_disk_not_mounted',
      // v48: Welcome approver by URL, allowlist deleted (owner correction).
      'independent_external_evidence_verifier_not_configured',
      'destination_credit_pending_bound_evidence',
      'crypto_holdings_not_held_pending_setup',
      'notification_channel_delivery_pending'])
    assert.ok(server.includes(gate), gate);
  assert.ok(server.includes('architectures_total: 31'));
  assert.ok(server.includes('remaining: 14'));
});
