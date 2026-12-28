'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { welcomeRailView, resolveWelcomeRail, buildRailSubmission,
  validateRailAck, validateRailUrl, verifyWorkloadAssertion,
  unitRailView, submitUnitAchPayment } =
  require('../welcome-rail-adapters.js');
const srv = require('../server.js');

const packet = { reference: 'WELCOME-OUT-TEST', idempotency_key: 'k-1',
  amount_minor: 12345, currency: 'USD', nacha_file: '1'.repeat(94) + '\n',
  nacha_sha256: 'a'.repeat(64), entry_trace_number: '011000011234567',
  json_payload: { reference: 'WELCOME-OUT-TEST', amount_minor: 12345 } };

test('default: manual download, nothing configured to submit, no secrets in view', () => {
  const v = welcomeRailView({});
  assert.equal(v.selected_adapter, 'manual_nacha_download');
  assert.equal(v.configured, false);
  assert.equal(v.adapters.paypal_capability_only.paypal_authority, false);
  assert.equal(v.adapters.paypal_capability_only.submits, false);
  // Unit/PayPal/Stripe replaced by architecture slots: never
  // selectable, never configured, UNIT_* env selects nothing.
  for (const id of ['unit_ach', 'paypal_capability_only']) {
    assert.equal(v.adapters[id].replaced_by_architecture, true, id);
    assert.equal(v.adapters[id].selectable, false, id);
    assert.equal(v.adapters[id].configured, false, id);
    assert.ok(!v.allowed_adapters.includes(id), id);
    const sel = welcomeRailView(
      { GMM_WELCOME_RAIL_ADAPTER: id, UNIT_API_TOKEN: 'x' });
    assert.equal(sel.selected_adapter, null, id);
    assert.equal(sel.selection_invalid, true, id);
    assert.equal(sel.selection_replaced_by_architecture, true, id);
    assert.equal(sel.configured, false, id);
  }
  const legacyUnit = welcomeRailView({ UNIT_API_TOKEN: 'x',
    UNIT_ENVIRONMENT: 'live' });
  assert.equal(legacyUnit.selected_adapter, null);
  assert.equal(legacyUnit.selection_replaced_by_architecture, true);
  assert.equal(legacyUnit.configured, false);
  assert.equal(welcomeRailView({ GMM_WELCOME_RAIL_ADAPTER: 'stripe' })
    .selection_invalid, true);
  // Unit path removed: no base URL, never called, stub fails closed.
  assert.equal(unitRailView({ UNIT_API_TOKEN: 'x' }).base_url, null);
  assert.equal(unitRailView({}).unit_called, false);
  assert.equal(v.adapters.unit_ach.unit_adapter_path_removed, true);
  assert.equal(v.static_credentials_accepted, false);
  assert.equal(v.auth_mode,
    'none_authenticated_download_only_packet_ready_not_sent');
  assert.equal(v.adapters.ach_nacha_sftp.transport_implemented, true);
  assert.throws(() => buildRailSubmission({}, packet),
    /WELCOME_RAIL_ADAPTER_NOT_CONFIGURED/);
  assert.throws(() => buildRailSubmission(
    { GMM_WELCOME_RAIL_ADAPTER: 'paypal_capability_only' }, packet),
    /WELCOME_RAIL_ADAPTER_NOT_CONFIGURED/);
  assert.throws(() => buildRailSubmission(
    { GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_sftp',
      GMM_WELCOME_ACH_SFTP_HOST: 'sftp.bank.example',
      GMM_WELCOME_ACH_SFTP_USERNAME: 'u',
      GMM_WELCOME_ACH_SFTP_REMOTE_DIR: '/in',
      GMM_WELCOME_ACH_SFTP_HOST_KEY_SHA256: 'SHA256:x',
      GMM_WELCOME_ACH_SFTP_PRIVATE_KEY_REF: 'ref' }, packet),
    /WELCOME_RAIL_ADAPTER_NOT_CONFIGURED/);
});

test('legacy dispatch URL maps to generic; static key fails closed, dynamic assertion instead', async () => {
  const staticEnv = {
    GMM_OUTSIDE_DISPATCH_URL: 'https://bank.example/dispatch',
    GMM_OUTSIDE_DISPATCH_SIGNING_KEY: 'secret-value-never-shown' };
  let v = welcomeRailView(staticEnv);
  assert.equal(v.selected_adapter, 'generic_bank_api');
  // No static keys: a signing-key env name is never used; the
  // route is packet-ready/not-sent with the exact remove reason.
  assert.equal(v.configured, false);
  assert.deepEqual(v.missing_env_names,
    ['REMOVE_STATIC_CREDENTIAL_ENV:' +
     'GMM_OUTSIDE_DISPATCH_SIGNING_KEY']);
  assert.ok(!JSON.stringify(v).includes('secret-value-never-shown'));
  assert.ok(!JSON.stringify(v).includes('bank.example'));
  assert.throws(() => buildRailSubmission(staticEnv, packet),
    /STATIC_CREDENTIAL_NOT_ACCEPTED_REMOVE_ENV/);
  const unitResult = await submitUnitAchPayment(
    { env: { UNIT_API_TOKEN: 'x' } });
  assert.equal(unitResult.outcome, 'definite_not_submitted');
  assert.equal(unitResult.unit_called, false);

  const env = {
    GMM_OUTSIDE_DISPATCH_URL: 'https://bank.example/dispatch' };
  v = welcomeRailView(env);
  assert.equal(v.selected_adapter, 'generic_bank_api');
  assert.equal(v.configured, true);
  assert.equal(v.auth_mode,
    'dynamic_workload_identity_ed25519_assertion');
  const sub = buildRailSubmission(env, packet,
    new Date('2026-12-25T00:00:00Z'));
  assert.equal(sub.adapter, 'generic_bank_api');
  assert.equal(sub.headers.Authorization, undefined);
  assert.equal(sub.headers['X-GMM-Dispatch-Signature'], undefined);
  assert.equal(sub.headers['X-GMM-Dispatch-Reference'],
    packet.reference);
  const lower = {};
  for (const [k, val] of Object.entries(sub.headers))
    lower[k.toLowerCase()] = val;
  const verified = verifyWorkloadAssertion(
    { headers: lower, rawBody: sub.body,
      now: Date.parse('2026-12-25T00:00:30Z') });
  assert.equal(verified.ok, true);
  assert.equal(verified.claims.reference, packet.reference);
  assert.equal(verified.claims.amount_minor, packet.amount_minor);
  // Single-use: replaying the same assertion is refused.
  assert.equal(verifyWorkloadAssertion(
    { headers: lower, rawBody: sub.body,
      now: Date.parse('2026-12-25T00:00:30Z') }).ok, false);
});

test('ach_nacha_https: file body, dynamic assertion, exact missing names', () => {
  let v = welcomeRailView({ GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_https' });
  assert.equal(v.configured, false);
  assert.deepEqual(v.missing_env_names,
    ['GMM_WELCOME_ACH_FILE_URL',
     'GMM_WELCOME_NACHA_COMPANY_ID']);
  const env = { GMM_WELCOME_RAIL_ADAPTER: 'ach_nacha_https',
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example/nacha',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789' };
  v = welcomeRailView(env);
  assert.equal(v.configured, true);
  assert.equal(v.auth_mode,
    'dynamic_workload_identity_ed25519_assertion');
  const sub = buildRailSubmission(env, packet);
  assert.equal(sub.body, packet.nacha_file);
  assert.match(sub.headers['Content-Type'], /text\/plain/);
  assert.equal(sub.headers.Authorization, undefined);
  assert.ok(sub.headers['X-GMM-Workload-Assertion']);
  assert.equal(sub.headers['X-GMM-Dispatch-Nacha-Sha256'],
    packet.nacha_sha256);
  // A bearer-token env name fails closed, never sent.
  const bearerEnv = { ...env,
    GMM_WELCOME_ACH_BEARER_TOKEN: 'bank-issued-token' };
  v = welcomeRailView(bearerEnv);
  assert.equal(v.configured, false);
  assert.ok(v.missing_env_names.includes(
    'REMOVE_STATIC_CREDENTIAL_ENV:GMM_WELCOME_ACH_BEARER_TOKEN'));
  assert.ok(!JSON.stringify(v).includes('bank-issued-token'));
});

test('venmo adapter rides ACH transport; handle-only has no env path', () => {
  const env = { GMM_WELCOME_RAIL_ADAPTER: 'venmo_ach_direct_deposit',
    GMM_WELCOME_ACH_FILE_URL: 'https://odfi.example/nacha',
    GMM_WELCOME_NACHA_COMPANY_ID: '123456789' };
  const v = welcomeRailView(env);
  assert.equal(v.configured, true);
  assert.match(v.adapters.venmo_ach_direct_deposit.exact_next_step,
    /handle alone fails closed/);
  assert.equal(buildRailSubmission(env, packet).body, packet.nacha_file);
});

test('url guard: private/http/credentialed rejected; loopback needs opt-in, never prod', () => {
  for (const bad of ['http://bank.example/x', 'https://10.0.0.5/x',
      'https://user:pass@bank.example/x', 'https://bank.example:8443/x',
      'https://metadata.google.internal/x', 'https://localhost/x'])
    assert.equal(validateRailUrl(bad, {}).ok, false, bad);
  assert.equal(validateRailUrl('http://127.0.0.1:9/x', {}).ok, false);
  assert.equal(validateRailUrl('http://127.0.0.1:9/x',
    { GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST: '1' }).ok, true);
  assert.equal(validateRailUrl('http://127.0.0.1:9/x',
    { GMM_WELCOME_RAIL_ALLOW_LOOPBACK_TEST: '1',
      NODE_ENV: 'production' }).ok, false);
  const v = welcomeRailView({ GMM_WELCOME_RAIL_ADAPTER: 'bogus' });
  assert.equal(v.selection_invalid, true);
  assert.equal(v.configured, false);
});

test('ack binding: bare accepted rejected, bound accepted ok', () => {
  const exp = { reference: 'R1', idempotency_key: 'k-1',
    amount_minor: 100, currency: 'USD', nacha_sha256: 'a'.repeat(64) };
  assert.equal(validateRailAck({ acknowledged: true,
    status: 'accepted', ack_reference: 'x' }, exp).ok, false);
  assert.equal(validateRailAck({ acknowledged: true,
    ack_reference: 'x', reference: 'R1', amount_minor: 999 }, exp)
    .reason, 'DISPATCH_ACK_NOT_BOUND_AMOUNT');
  assert.equal(validateRailAck({ acknowledged: true,
    ack_reference: 'x', reference: 'OTHER', amount_minor: 100 }, exp)
    .reason, 'DISPATCH_ACK_NOT_BOUND_REFERENCE');
  assert.equal(validateRailAck({ acknowledged: true,
    ack_reference: 'x', reference: 'R1', amount_minor: 100,
    nacha_sha256: 'b'.repeat(64) }, exp).ok, false);
  assert.equal(validateRailAck({ acknowledged: true,
    ack_reference: 'x', idempotency_key: 'k-1', amount_minor: 100 },
    { ...exp, require_nacha_sha256_echo: true }).ok, false);
  const ok = validateRailAck({ acknowledged: true,
    ack_reference: 'x', reference: 'R1', amount_minor: 100,
    currency: 'USD', nacha_sha256: 'a'.repeat(64) }, exp);
  assert.equal(ok.ok, true);
  assert.equal(ok.ack_reference, 'x');
});

test('nacha file: ODFI immediate destination, service class, unique trace, next banking day', () => {
  const base = { amountMinor: 10000, recipientName: 'Dest Person',
    destRouting: '021000021', destAccount: '444555666777',
    accountType: 'checking', originatorRouting: '011000015',
    originatorName: 'Welcome', reference: 'WELCOME-OUT-AAA',
    now: '2026-12-25T12:00:00Z' }; // Friday
  const n = srv.generateNachaFile(base);
  const lines = n.file.trimEnd().split('\n');
  assert.ok(lines.every((l) => l.length === 94));
  assert.equal(lines.length % 10, 0);
  assert.equal(lines[0].slice(3, 13), ' 011000015'); // immediate dest = ODFI
  assert.equal(lines[1].slice(1, 4), '220'); // credits only
  assert.equal(lines[1].slice(69, 75), '261228'); // Mon effective
  assert.equal(n.effective_entry_date, '261228');
  assert.equal(lines[2].slice(87, 94), n.entry_trace_number.slice(8));
  assert.notEqual(n.entry_trace_number.slice(8), '0000001');
  const n2 = srv.generateNachaFile({ ...base,
    reference: 'WELCOME-OUT-BBB' });
  assert.notEqual(n2.entry_trace_number, n.entry_trace_number);
  const debit = srv.generateNachaFile({ ...base, direction: 'debit' });
  assert.equal(debit.file.split('\n')[1].slice(1, 4), '225');
  assert.equal(debit.total_debit_minor, 10000);
});
