'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { syncPush, syncPull, syncView, encryptState, decryptState } =
  require('../welcome-state-sync.js');
const { resolveWelcomeRail } = require('../welcome-rail-adapters.js');

const key = crypto.randomBytes(32).toString('hex');
const env = { GMM_STATE_SYNC_URL: 'https://store.example/state',
  GMM_STATE_SYNC_TOKEN: 'test-token',
  GMM_STATE_ENCRYPTION_KEY: key };

test('free sync encrypts, round-trips, verifies hash', async () => {
  let stored = null;
  const fakeFetch = async (url, opts = {}) => {
    if (opts.method === 'PUT') { stored = opts.body;
      return { ok: true, status: 200, text: async () => '' }; }
    return { ok: !!stored, status: stored ? 200 : 404,
      text: async () => stored };
  };
  const r = await syncPush('{"records":[1]}', env, fakeFetch);
  assert.equal(r.ok, true);
  assert.equal(r.verified_round_trip, true);
  assert.ok(!stored.includes('records'));
  const back = await syncPull(env, fakeFetch);
  assert.equal(back.plaintext, '{"records":[1]}');
});

test('sync readiness only after verified round trip', () => {
  assert.equal(syncView(env, false).survives_deploy_restart, false);
  assert.equal(syncView(env, true).survives_deploy_restart, true);
  assert.equal(syncView({}, true).configured, false);
  assert.deepEqual(syncView({}, true).missing_env_names,
    ['GMM_STATE_SYNC_URL', 'GMM_STATE_SYNC_TOKEN',
     'GMM_STATE_ENCRYPTION_KEY']);
});

test('tampered envelope fails closed', () => {
  const e = JSON.parse(encryptState('x', Buffer.from(key, 'hex')));
  e.ciphertext = Buffer.from('tampered!!').toString('base64url');
  assert.throws(() => decryptState(JSON.stringify(e),
    Buffer.from(key, 'hex')));
});

test('rail auto-selects from issued env presence', () => {
  assert.equal(resolveWelcomeRail(
    { GMM_WELCOME_RTP_URL: 'https://bank.example/rtp' })
    .selected_adapter, 'rtp_https');
  assert.equal(resolveWelcomeRail({})
    .selected_adapter, 'manual_nacha_download');
  assert.equal(resolveWelcomeRail({}).configured, false);
});
