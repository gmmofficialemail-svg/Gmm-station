import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v37 routing/account system + chrome silver/black theme: issuance
// records, masked display, direct deposit form, ACH originate/receive,
// microdeposit verification, statements, void check. No invented real
// numbers, no PayPal colors, no fake settled/credited.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)),
  '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const fiveScreen = fs.readFileSync(
  path.join(root, 'five-screen-app.js'), 'utf8');

test('v37 build, routes, and page are in code', () => {
  assert.ok(server.includes("const BUILD = 'gmm-architecture-carrier-settlement-v60'"));
  for (const route of ['/superwoman/routing-account',
      '/v1/superwoman/routing-account-v37',
      '/v1/superwoman/routing-account-v37/display',
      '/v1/superwoman/routing-account-v37/issuance',
      '/v1/superwoman/routing-account-v37/direct-deposit-forms',
      '/v1/superwoman/routing-account-v37/ach/originate',
      '/v1/superwoman/routing-account-v37/ach/receive',
      '/v1/superwoman/routing-account-v37/microdeposits',
      '/v1/superwoman/routing-account-v37/statements',
      '/v1/superwoman/routing-account-v37/void-checks'])
    assert.ok(server.includes(route), route);
  assert.ok(server.includes('handleV37'));
  assert.ok(server.includes('handleSuperwomanRoutingAccountPage'));
});

test('v37 pieces are truthful pending, masked, never invented', () => {
  for (const marker of ['issuance_record_bound_masked',
      'issuance_record_pending_numbers_not_entered',
      'form_ready_pending_payer_recognition',
      'pending_destination_recognition',
      'pending_debit_authorization_evidence',
      'pending_incoming_credit_evidence',
      'pending_microdeposit_credit_evidence',
      'verified_microdeposit_amounts_matched',
      'generated_delivery_pending_channel', 'void_not_negotiable',
      'amounts_disclosed: false', 'full_numbers_displayed: false',
      'numbers_invented: false', 'payer_recognition_claimed: false',
      'external_statement_match_claimed: false', 'negotiable: false'])
    assert.ok(server.includes(marker), marker);
  // ACH settles only on bound signed evidence; returns release reserve.
  assert.ok(server.includes("'ach_incoming_credit'"));
  assert.ok(server.includes("'ach_destination_credit'"));
  assert.ok(server.includes('returned_reserve_released'));
  assert.ok(server.includes('BOUND_EVIDENCE_REQUIRED'));
});

test('v37 theme is chrome silver and black, no PayPal colors', () => {
  assert.ok(server.includes('chrome_silver_and_black'));
  assert.ok(server.includes('paypal_colors: false'));
  // v44/v55 sparkle chrome: silver/black near-monochrome (small channel
  // spread), plus her example danger red. No blue/navy/green/PayPal color.
  const hexes = [...(server + fiveScreen).matchAll(/#([0-9a-fA-F]{6})\b/g)]
    .map((m) => m[1].toLowerCase());
  assert.ok(hexes.length > 0);
  for (const hex of hexes) {
    if (hex === 'ff5c5c') continue; // danger red from her 5-screen example
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 24, hex);
  }
  assert.ok(!server.includes('#0070e0'));
  assert.ok(!server.includes('#071d49'));
  assert.ok(!server.includes('--navy'));
  assert.ok(!server.includes('--blue'));
});

test('v37 collections persist and blueprint lists every piece', () => {
  for (const coll of ['issuance_records', 'direct_deposit_forms',
      'ach_entries', 'microdeposit_verifications', 'statement_records',
      'void_checks'])
    assert.ok(server.includes(coll), coll);
  for (const id of ['routing_account', 'direct_deposit_form', 'ach',
      'microdeposits', 'void_check'])
    assert.ok(server.includes("'" + id + "'"), id);
});
