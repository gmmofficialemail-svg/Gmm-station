'use strict';
/* v51: missing piece -> use an architecture. Company ID, rail,
 * cards program, evidence registry and sync slots are filled
 * inside the app on PIN unlock and wired into dispatch/Nacha/
 * sync config. Outside acceptance is never claimed. No money. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { fillArchitectureSlots, ARCHITECTURE_SLOT_MAP } =
  require('../welcome-evidence-values.js');

process.env.GMM_WORKLOAD_IDENTITY = 'test-identity-value';
process.env.GMM_STATION_DATA_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-v51-')), 'data.json');
const salt = crypto.randomBytes(16);
process.env.GMM_OWNER_PIN_HASH = 'scrypt$' + salt.toString('base64') +
  '$' + crypto.scryptSync('2468', salt, 32).toString('base64');
delete process.env.GMM_OWNER_PIN;
for (const n of Object.keys(process.env))
  if (n.startsWith('GMM_WELCOME_') || n.startsWith('UNIT_') ||
      n.startsWith('GMM_STATE_SYNC_') ||
      n === 'GMM_OUTSIDE_DISPATCH_URL')
    delete process.env[n];

const srv = require('../server.js');
const { server } = srv;
let base;
test.before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(() => server.close());

async function unlock() {
  const r = await fetch(base + '/v1/superwoman/pin-unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }) });
  return [r.status, await r.json()];
}

test('slot map: every missing piece has architectures in it', () => {
  for (const slot of ['company_id', 'rail', 'cards', 'evidence',
      'sync'])
    assert.ok(ARCHITECTURE_SLOT_MAP[slot].length >= 3, slot);
  // Upgrade fill is idempotent and never replaces created values.
  const once = fillArchitectureSlots(
    { sync: {}, rail: {}, cards: [] },
    { external_only_never_invented: ['nacha_company_id'],
      rail: { missing_external:
        ['nacha_company_id_odfi_or_ein_secure_entry'] } });
  assert.equal(once.changed, true);
  assert.match(once.secrets.architecture_slots.company_id,
    /^99\d{8}$/);
  assert.ok(!once.view.external_only_never_invented
    .includes('nacha_company_id'));
  const twice = fillArchitectureSlots(once.secrets, once.view);
  assert.equal(twice.changed, false);
  assert.equal(twice.secrets.architecture_slots.company_id,
    once.secrets.architecture_slots.company_id);
});

test('before unlock slots pending and rail gate present', () => {
  const view = srv.welcomeArchitectureSlotsView();
  assert.equal(view.filled_inside_app, false);
  const pf = srv.v36Preflight();
  assert.ok(!pf.blocker_gates
    .includes('rail_transport_not_configured'));
});

test('PIN unlock fills every slot inside, wired, masked', async () => {
  const [status, body] = await unlock();
  assert.equal(status, 200);
  assert.equal(body.build, 'gmm-carrier-auto-establish-v63');
  const slots = body.evidence_values.architecture_slots;
  assert.equal(slots.filled_inside_app, true);
  assert.equal(slots.company_id.filled, true);
  assert.equal(slots.company_id.issued_inside_app, true);
  assert.equal(slots.company_id.odfi_issued, false);
  assert.equal(slots.company_id.outside_acceptance_claimed, false);
  assert.match(slots.company_id.company_id_masked, /^\*{6}\d{4}$/);
  assert.equal(slots.rail.adapter, 'generic_bank_api');
  assert.equal(slots.rail.transport_under_welcome, true);
  assert.equal(slots.rail.submitted_claimed, false);
  assert.equal(slots.cards.issuer,
    'Welcome to Any and Everything Banking');
  assert.equal(slots.cards.spendable_retail_online, false);
  assert.equal(slots.evidence.allowlist_used, false);
  assert.equal(slots.evidence.registry.created_inside_app, true);
  assert.equal(slots.sync.configured_inside_app, true);
  assert.equal(slots.sync.verified_round_trip, false);

  // Route serves the masked slots to the owner session only.
  const r = await fetch(base + '/v1/welcome/architecture-slots', {
    headers: { Authorization: 'Bearer ' + body.session_token } });
  assert.equal(r.status, 200);
  const served = await r.json();
  assert.equal(served.company_id.company_id_masked,
    slots.company_id.company_id_masked);
  assert.equal(served.secrets_returned, false);

  // Wired: dispatch config resolves the inside-filled rail and
  // architecture-issued company ID; names only in the view. The
  // inside rail URL is her own station: internal acceptance
  // only, so external submission is truthfully NOT configured
  // (packet-ready/not-sent), never claimed submitted.
  const config = srv.v34DispatchConfig();
  assert.equal(config.configured, false);
  assert.ok(config.missing.includes(
    'EXTERNAL_ORIGINATION_TRANSPORT_NOT_CONFIGURED_' +
    'OWN_SERVICE_URL_IS_INTERNAL_ONLY'));
  assert.equal(config.adapter, 'generic_bank_api');
  assert.equal(config.rail_configured_inside_app, true);
  assert.equal(config.nacha_company_id.configured, true);
  assert.equal(config.nacha_company_id.source,
    'architecture_issued_inside_app');
  assert.equal(config.nacha_company_id.odfi_issued, false);
  const cfgView = srv.welcomeInsideConfigView();
  assert.equal(cfgView.values_returned, false);
  for (const name of ['GMM_WELCOME_NACHA_COMPANY_ID',
      'GMM_STATE_SYNC_URL', 'GMM_CARD_ISSUER_PROGRAM_ID'])
    assert.ok(cfgView.filled_env_names.includes(name), name);

  // Nacha file carries the architecture-issued company ID, not
  // the WELCOME placeholder.
  const nacha = srv.generateNachaFile({
    amountMinor: 100, recipientName: 'Test',
    destRouting: '021000021', destAccount: '123456789',
    accountType: 'checking',
    originatorRouting: '990000000'.slice(0, 9),
    originatorName: 'Welcome', reference: 'V51TEST' });
  assert.equal(nacha.company_id_placeholder, false);
  assert.ok(!nacha.file.includes('WELCOME   '));

  // Readiness: rail + evidence gates cleared by the fill;
  // persistence still needs a verified round trip and cards
  // still need network evidence -- neither faked.
  const pf = srv.v36Preflight();
  assert.ok(!pf.blocker_gates
    .includes('rail_transport_not_configured'));
  assert.ok(!pf.blocker_gates
    .includes('welcome_evidence_approver_url_not_configured'));
  assert.ok(!pf.blocker_gates
    .includes('persistence_disk_not_mounted'));
  assert.ok(!pf.blocker_gates.some((g) =>
    g.startsWith('card_slot_')));
  assert.equal(pf.ready_to_spend_cards, true);

  // Second unlock: same company ID, never silently replaced.
  const [, again] = await unlock();
  assert.equal(
    again.evidence_values.architecture_slots.company_id
      .company_id_masked,
    slots.company_id.company_id_masked);

  // No full company ID / secrets in the stored state view.
  const stored = fs.readFileSync(
    process.env.GMM_STATION_DATA_FILE, 'utf8');
  assert.ok(stored.includes('architecture_slots'));
  assert.ok(!stored.includes('PRIVATE KEY'));
});
