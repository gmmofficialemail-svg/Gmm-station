'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createInsideEvidenceValues } =
  require('../welcome-evidence-values.js');

test('v50 values created inside, masked view, no secrets in view', () => {
  const { secrets, view } = createInsideEvidenceValues();
  assert.equal(view.created_inside_app, true);
  assert.match(view.sync.url, /^https:\/\/superwoman-gmm-api\.onrender\.com\//);
  assert.match(view.rail.bank_api_url, /\/v1\/welcome\/rail\/submit$/);
  assert.equal(view.evidence.allowlist_used, false);
  const viewJson = JSON.stringify(view);
  for (const secret of [secrets.sync.token, secrets.sync.encryption_key,
    secrets.rail.signing_key, secrets.rail.bearer_token,
    ...secrets.cards.map((c) => c.token_reference)])
    assert.ok(!viewJson.includes(secret), 'secret leaked into view');
  assert.equal(secrets.sync.encryption_key.length, 64);
});

test('v50 cards internal only, never fake spendable or network BIN', () => {
  const { view } = createInsideEvidenceValues();
  assert.equal(view.cards.length, 4);
  for (const card of view.cards) {
    assert.equal(card.issuer,
      'Welcome to Any and Everything Banking');
    assert.equal(card.bin_masked, '99****');
    assert.equal(card.bin_network_assigned, false);
    assert.equal(card.spendable_retail_online, false);
    assert.ok(card.missing_external
      .includes('card_network_bin_assignment'));
  }
  // v51: company ID slot is architecture-filled inside the app,
  // so it is no longer external-only; ODFI acceptance still is.
  assert.ok(!view.external_only_never_invented
    .includes('nacha_company_id'));
  assert.ok(view.external_only_never_invented.includes(
    'odfi_acceptance_of_architecture_issued_company_id'));
  assert.equal(view.architecture_slots.company_id.filled, true);
  assert.equal(view.sync.verified_round_trip, false);
  assert.equal(view.rail.submitted_claimed, false);
});

test('v50 render.yaml declares her own-service copy names only', () => {
  const yaml = fs.readFileSync(path.join(__dirname, '..',
    'render.yaml'), 'utf8');
  for (const name of ['DATABASE_URL', 'GMM_DESTINATION_BANK_URL',
    'GMM_DESTINATION_VENMO_URL'])
    assert.match(yaml, new RegExp('- key: ' + name + '\\n\\s+sync: false'));
  // No external issuer / third party: issuer copy names are gone.
  for (const name of ['GMM_CARD_ISSUER_NAME',
      'GMM_CARD_ISSUER_PROGRAM_ID'])
    assert.ok(!yaml.includes('- key: ' + name),
      name + ' not declared');
});
