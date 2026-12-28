'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const rail = require('../welcome-rail-adapters.js');
const ops = require('../welcome-backend-ops.js');

const packet = { reference: 'GMM-TEST-1', idempotency_key: 'k1',
  amount_minor: 1234, currency: 'USD',
  nacha_file: '101 021000089\n', nacha_sha256: 'a'.repeat(64),
  entry_trace_number: '021000890000001',
  json_payload: { type: 'welcome_dispatch_packet',
    reference: 'GMM-TEST-1', amount_minor: 1234 } };

test('rtp/fednow/wire adapters configured with url + dynamic assertion, pacs008/fedwire body', () => {
  for (const [id, prefix, fmt] of [
    ['rtp_https', 'GMM_WELCOME_RTP', 'iso20022_pacs008'],
    ['fednow_https', 'GMM_WELCOME_FEDNOW', 'iso20022_pacs008'],
    ['wire_https', 'GMM_WELCOME_WIRE', 'fedwire_funds_service']]) {
    const env = { GMM_WELCOME_RAIL_ADAPTER: id,
      [prefix + '_URL']: 'https://bank.example.com/pay' };
    const view = rail.welcomeRailView(env);
    assert.equal(view.selected_adapter, id);
    assert.equal(view.configured, true, id);
    const sub = rail.buildRailSubmission(env, packet);
    const body = JSON.parse(sub.body);
    assert.equal(body.message_format, fmt);
    assert.equal(body.amount_minor, 1234);
    assert.ok(sub.headers['X-GMM-Workload-Assertion']);
    assert.equal(sub.headers.Authorization, undefined);
    // Static signing-key env fails closed, never used.
    const staticView = rail.welcomeRailView({ ...env,
      [prefix + '_SIGNING_KEY']: 'test-signing-key' });
    assert.equal(staticView.configured, false);
    assert.ok(staticView.missing_env_names.includes(
      'REMOVE_STATIC_CREDENTIAL_ENV:' + prefix + '_SIGNING_KEY'));
    const bare = rail.welcomeRailView(
      { GMM_WELCOME_RAIL_ADAPTER: id });
    assert.equal(bare.configured, false);
    assert.ok(bare.missing_env_names.includes(prefix + '_URL'));
  }
});

test('sftp adapter real transport: config gate + mocked upload submitted-to-drop only', async () => {
  const env = { GMM_WELCOME_ACH_SFTP_HOST: 'sftp.bank.example.com',
    GMM_WELCOME_ACH_SFTP_USERNAME: 'welcome',
    GMM_WELCOME_ACH_SFTP_REMOTE_DIR: '/incoming',
    GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256: 'SHA256:abcDEF1234567890abcDEF1234567890',
    GMM_WELCOME_ACH_SFTP_KNOWN_HOSTS_PATH: '/etc/gmm/known_hosts',
    GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_PATH: '/etc/gmm/sftp_key',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789' };
  const view = rail.welcomeRailView(
    { ...env, GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_sftp' });
  assert.equal(view.configured, true);
  assert.equal(view.adapters.ach_nacha_sftp.transport_implemented, true);
  let seen = null;
  const up = await rail.submitSftpNacha({ env, packet,
    execImpl: (cmd, args, opts, cb) => {
      seen = { cmd, args };
      const { EventEmitter } = require('node:events');
      const child = new EventEmitter();
      child.stdin = { end: (batch) => { seen.batch = batch;
        setImmediate(() => cb(null, '', '')); } };
      return child;
    } });
  assert.equal(seen.cmd, 'sftp');
  assert.ok(seen.args.includes('StrictHostKeyChecking=yes'));
  assert.ok(seen.batch.includes('rename'));
  assert.equal(up.outcome, 'submitted_to_bank_drop');
  assert.equal(up.rail_accepted, false);
  assert.equal(up.destination_credited, false);
  const bad = await rail.submitSftpNacha({ env: {}, packet });
  assert.equal(bad.outcome, 'definite_not_submitted');
});

test('bank record converter binds amount/last4, refuses mismatch, never settles', () => {
  const dispatch = { reference: 'GMM-TEST-1', amount_minor: 1234,
    destination: { account_last4: '7790', routing_last4: '1279' } };
  const ok = ops.bankRecordToEvidenceDraft(
    { amount_minor: 1234, credit_reference: 'CR-1',
      account_last4: '7790', routing_last4: '1279',
      status: 'credited' }, dispatch);
  assert.equal(ok.ok, true);
  assert.equal(ok.unsigned_draft.gate, 'destination_credit');
  assert.equal(ok.settled_claimed, false);
  const bad = ops.bankRecordToEvidenceDraft(
    { amount_minor: 999, credit_reference: 'CR-2' }, dispatch);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.includes('BANK_RECORD_AMOUNT_MISMATCH'));
});
