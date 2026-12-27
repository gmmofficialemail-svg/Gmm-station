'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { ensureCardProgram, cardProgramLifecycle,
  provisionProgramCard, enrollProgramCardWallet,
  recordLiveSpendTest, handleCardProgramWebhook } =
  require('../card-lifecycle.js');

const PRODUCTION_ENV = {
  GMM_ISSUER_AUTHORIZATION_REF: 'issuer-auth-ref',
  GMM_CARD_BIN: '41234567',
  GMM_BIN_ASSIGNMENT_REF: 'visa-assignment-ref',
  GMM_VISA_BID: 'bid',
  GMM_VISA_MLE_KEY_ID: 'k',
  GMM_VISA_MLE_PRIVATE_KEY_PEM: 'p',
  GMM_VISA_TWO_WAY_SSL_CERT_PEM: 'c',
  GMM_VISA_TWO_WAY_SSL_KEY_PEM: 'k2',
  GMM_GOOGLE_PAY_ISSUER_ID: 'gpay-issuer',
  GMM_CARD_WEBHOOK_SECRET: 'webhook-secret',
};

function fresh(env = {}) {
  const collections = {};
  const program = ensureCardProgram(collections);
  return { collections, program, cards: [], env };
}
function stage(lifecycle, id) {
  return lifecycle.stages.find((s) => s.id === id);
}

test('lifecycle stages in order, honest pending/blocked states', () => {
  const { program, cards } = fresh();
  const lc = cardProgramLifecycle({ program, cards, env: {} });
  assert.deepStrictEqual(lc.stages.map((s) => s.id), [
    'architecture_ready', 'issuer_authorization', 'bin_assignment',
    'production_credentials', 'card_provisioning',
    'wallet_enrollment', 'live_spend_test', 'production_live',
  ]);
  assert.strictEqual(stage(lc, 'architecture_ready').status,
    'complete');
  assert.strictEqual(stage(lc, 'architecture_ready').phase,
    'Design');
  assert.strictEqual(stage(lc, 'issuer_authorization').status,
    'pending');
  assert.match(stage(lc, 'issuer_authorization').detail,
    /Awaiting issuer authorization/);
  assert.strictEqual(stage(lc, 'bin_assignment').status, 'blocked');
  assert.match(stage(lc, 'bin_assignment').detail,
    /Actual BIN assignment pending/);
  assert.strictEqual(stage(lc, 'wallet_enrollment').status,
    'blocked');
  assert.strictEqual(stage(lc, 'live_spend_test').status, 'blocked');
  assert.strictEqual(stage(lc, 'production_live').status, 'blocked');
  assert.strictEqual(stage(lc, 'production_live').blocked_by,
    'issuer_authorization');
  assert.strictEqual(lc.next_stage, 'issuer_authorization');
  assert.strictEqual(lc.awaiting_issuer_authorization, true);
  assert.strictEqual(lc.bin_assignment_pending, true);
  assert.strictEqual(lc.bin_assigned, false);
  // BIN code integration: stand-in/sample labeled not assigned.
  assert.strictEqual(lc.bin_code.active_bin_code_kind,
    'stand_in_sample');
  assert.strictEqual(lc.bin_code.bin_code_assigned, false);
  assert.strictEqual(lc.bin_code.bin_code_label,
    'stand_in_sample_bin_code_not_assigned');
  assert.strictEqual(lc.bin_code.validate_endpoint,
    'POST /v1/cards/bin/validate');
  assert.strictEqual(
    lc.bin_code.assignment_swap.rebuild_required, false);
  assert.strictEqual(lc.spendable_on_network, false);
  assert.strictEqual(lc.production_live, false);
  assert.strictEqual(lc.card_count, 4);
  assert.strictEqual(lc.slots.length, 4);
  assert.strictEqual(
    lc.production_readiness_checklist.architecture_ready, true);
  assert.strictEqual(
    lc.production_readiness_checklist.issuer_authorization, false);
  assert.strictEqual(lc.secrets_in_code, false);
});

test('card provisioning fails closed until an external issuer is connected', () => {
  const { program, cards } = fresh();
  for (let i = 1; i <= 4; i++) {
    const r = provisionProgramCard({ program, cards,
      body: { cardholder_name: 'GMM Cardholder', slot: i }, env: {} });
    assert.strictEqual(r.http, 503);
    assert.strictEqual(r.payload.error, 'REAL_CARD_ISSUER_NOT_CONNECTED');
    assert.strictEqual(r.payload.pan_returned, false);
    assert.strictEqual(r.payload.cvv_returned, false);
    assert.strictEqual(program.slots[i - 1].card_id, null);
  }
  assert.strictEqual(cards.length, 0);
  const lc = cardProgramLifecycle({ program, cards, env: {} });
  assert.strictEqual(lc.counts.slots_filled, 0);
  assert.strictEqual(lc.spendable_on_network, false);
  assert.strictEqual(lc.production_live, false);
});

test('named slot remains empty; invalid slot is rejected', () => {
  const { program, cards } = fresh();
  const r = provisionProgramCard({ program, cards,
    body: { cardholder_name: 'GMM Cardholder', slot: 3 }, env: {} });
  assert.strictEqual(r.http, 503);
  assert.strictEqual(program.slots[2].card_id, null);
  const again = provisionProgramCard({ program, cards,
    body: { cardholder_name: 'GMM Cardholder', slot: 3 }, env: {} });
  assert.strictEqual(again.http, 503);
  const bad = provisionProgramCard({ program, cards,
    body: { cardholder_name: 'GMM Cardholder', slot: 5 }, env: {} });
  assert.strictEqual(bad.http, 422);
});

test('wallet enrollment cannot proceed without an issuer-created card', () => {
  const { program, cards } = fresh();
  const empty = enrollProgramCardWallet({ program, cards,
    slotNumber: 1, body: {}, env: {} });
  assert.strictEqual(empty.http, 409);
  const provision = provisionProgramCard({ program, cards,
    body: { cardholder_name: 'GMM Cardholder' }, env: {} });
  assert.strictEqual(provision.http, 503);
  const slot = enrollProgramCardWallet({ program, cards,
    slotNumber: 1, body: {}, env: {} });
  assert.strictEqual(slot.http, 409);
});

test('live spend test is blocked without an issuer-created card', () => {
  const { program, cards } = fresh();
  const r = recordLiveSpendTest({ program, cards,
    body: { slot: 1, reference: 'test-1', amount_minor: 100,
      result: 'approved' }, env: {} });
  assert.strictEqual(r.http, 409);
  assert.strictEqual(r.payload.error, 'LIVE_SPEND_TEST_BLOCKED');
  assert.strictEqual(program.live_spend_test, null);
});

test('production-looking environment values cannot create production cards', () => {
  const { program, cards } = fresh(PRODUCTION_ENV);
  for (let i = 1; i <= 4; i++) {
    const r = provisionProgramCard({ program, cards,
      body: { cardholder_name: 'GMM Cardholder', slot: i },
      env: PRODUCTION_ENV });
    assert.strictEqual(r.http, 503);
    assert.strictEqual(r.payload.error, 'REAL_CARD_ISSUER_NOT_CONNECTED');
  }
  const lc = cardProgramLifecycle({ program, cards, env: PRODUCTION_ENV });
  assert.strictEqual(stage(lc, 'issuer_authorization').status, 'pending');
  assert.strictEqual(stage(lc, 'bin_assignment').status, 'blocked');
  assert.strictEqual(stage(lc, 'card_provisioning').status, 'ready');
  assert.strictEqual(stage(lc, 'wallet_enrollment').status, 'blocked');
  assert.strictEqual(stage(lc, 'production_live').status, 'blocked');
  assert.strictEqual(lc.production_live, false);
  assert.strictEqual(cards.length, 0);
  assert.strictEqual(program.live_spend_test, null);
});

test('signed webhook slot: verify, replay, stale, unconfigured', () => {
  const { program } = fresh();
  const now = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({ event_id: 'evt-1',
    type: 'card.provisioned', timestamp: now });
  const sig = 'sha256=' + crypto
    .createHmac('sha256', 'webhook-secret').update(raw)
    .digest('hex');
  const headers = { 'x-gmm-signature': sig,
    'x-gmm-timestamp': String(now) };

  const unconfigured = handleCardProgramWebhook(
    { program, rawBody: raw, headers, env: {}, nowSeconds: now });
  assert.strictEqual(unconfigured.http, 503);
  assert.strictEqual(unconfigured.payload.error,
    'WEBHOOK_SECRET_NOT_CONFIGURED');

  const bad = handleCardProgramWebhook({ program, rawBody: raw,
    headers: { ...headers, 'x-gmm-signature': 'sha256=00' },
    env: PRODUCTION_ENV, nowSeconds: now });
  assert.strictEqual(bad.http, 401);

  const ok = handleCardProgramWebhook({ program, rawBody: raw,
    headers, env: PRODUCTION_ENV, nowSeconds: now });
  assert.strictEqual(ok.http, 200);
  assert.strictEqual(ok.payload.duplicate, false);
  // Payload itself is never stored, only id/type/hash.
  assert.strictEqual(program.webhook_events.length, 1);
  assert.strictEqual(program.webhook_events[0].event_id, 'evt-1');
  assert.ok(program.webhook_events[0].body_sha256);

  const replay = handleCardProgramWebhook({ program, rawBody: raw,
    headers, env: PRODUCTION_ENV, nowSeconds: now });
  assert.strictEqual(replay.http, 200);
  assert.strictEqual(replay.payload.duplicate, true);
  assert.strictEqual(program.webhook_events.length, 1);

  const staleRaw = JSON.stringify({ event_id: 'evt-2',
    type: 'card.provisioned', timestamp: now - 3600 });
  const staleSig = 'sha256=' + crypto
    .createHmac('sha256', 'webhook-secret').update(staleRaw)
    .digest('hex');
  const stale = handleCardProgramWebhook({ program,
    rawBody: staleRaw,
    headers: { 'x-gmm-signature': staleSig,
      'x-gmm-timestamp': String(now - 3600) },
    env: PRODUCTION_ENV, nowSeconds: now });
  assert.strictEqual(stale.http, 422);
  assert.strictEqual(stale.payload.error,
    'TIMESTAMP_OUTSIDE_REPLAY_WINDOW');
});
