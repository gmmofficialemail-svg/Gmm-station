import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// v34 complete-out architecture checks: the station code itself must
// carry the truth rules (copycatting, Welcome outside recognition /
// third party, no PayPal authority, no invented numbers, submitted
// only on ack, credit only on bound evidence, no fake spendable).
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const renderYaml = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
const railAdapters = fs.readFileSync(
  path.join(root, 'welcome-rail-adapters.js'), 'utf8');

test('v34 build and model are in code', () => {
  assert.ok(server.includes("const BUILD = 'gmm-architecture-carrier-settlement-v60'"));
  assert.ok(server.includes(
    'gmm_inside_to_welcome_outside_recognition_third_party_to_destination'));
  assert.ok(server.includes('paypal_authority: false'));
});

test('v34 numbers: GMM+Welcome bind, masked, no invented originator', () => {
  assert.ok(server.includes('/v1/superwoman/gmm-routing-account/bind-real-numbers'));
  assert.ok(server.includes('/v1/superwoman/welcome-routing-account/bind-real-numbers'));
  assert.ok(server.includes('not_entered_not_invented'));
  assert.ok(server.includes('ORIGINATOR_ROUTING_REQUIRED_NOT_INVENTED'));
  assert.ok(!server.includes("originatorRouting || '000000000'"));
  assert.ok(server.includes('full_numbers_stored: false'));
});

test('v34 dispatch: env names only, signed, ack-only submitted', () => {
  for (const name of ['GMM_OUTSIDE_DISPATCH_URL',
      'GMM_OUTSIDE_DISPATCH_SIGNING_KEY', 'GMM_OUTSIDE_DISPATCH_TIMEOUT_MS'])
    assert.ok(server.includes(name), name);
  assert.ok(!server.includes('OUTSIDE_DISPATCH_NOT_CONFIGURED'));
  assert.ok(server.includes('welcome_dispatched_packet_ready_rail_submission_not_configured'));
  assert.ok(server.includes('submitted_only_on_rail_acknowledgement_with_reference'));
  assert.ok(server.includes('destination_credited_only_on_bound_signed_evidence'));
  assert.ok(railAdapters.includes('X-GMM-Dispatch-Signature'));
});

test('v34 persistence: render.yaml free no disk + backup/import', () => {
  assert.ok(renderYaml.includes('plan: free'));
  assert.ok(!renderYaml.includes('plan: starter'));
  assert.ok(!renderYaml.includes('mountPath: /var/data'));
  assert.ok(renderYaml.includes('GMM_STATE_SYNC_URL'));
  assert.ok(renderYaml.includes('sync: false'));
  assert.ok(server.includes('BACKUP_HASH_MISMATCH'));
  assert.ok(server.includes('paid instance'));
});

test('v34 cards: 4 slots, PAN/CVV refused, no fake spendable', () => {
  assert.ok(server.includes('slot_count: 4'));
  assert.ok(server.includes('PAN_CVV_NOT_ACCEPTED'));
  assert.ok(server.includes('google_pay_token_masked'));
  assert.ok(server.includes('no_pan_no_cvv_no_fake_issued_no_fake_spendable'));
});
