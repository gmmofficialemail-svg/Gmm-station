'use strict';
const test = require('node:test');
const assert = require('node:assert');

const { validateBin, binAuthorityConfig } =
  require('../bin-authority.js');
const { cardIssuingConfig, issueVirtualCard } =
  require('../card-issuing.js');

const PRODUCTION_ENV = {
  GMM_CARD_BIN: '41234567',
  GMM_BIN_ASSIGNMENT_REF: 'visa-assignment-ref',
  GMM_VISA_BID: 'bid',
  GMM_VISA_MLE_KEY_ID: 'k',
  GMM_VISA_MLE_PRIVATE_KEY_PEM: 'p',
  GMM_VISA_TWO_WAY_SSL_CERT_PEM: 'c',
  GMM_VISA_TWO_WAY_SSL_KEY_PEM: 'k2',
};

test('BIN validation: shape only, never assignment', () => {
  assert.strictEqual(validateBin('41234567').shape_valid, true);
  assert.strictEqual(validateBin('41234567').assignable, false);
  assert.strictEqual(validateBin('41234567').assigned, false);
  assert.strictEqual(validateBin('412345').shape_valid, true);
  assert.ok(validateBin('00000000').reasons
    .includes('BIN_SAMPLE_STANDIN_NOT_ASSIGNED'));
  assert.strictEqual(validateBin('00000000').assignable, false);
  assert.ok(validateBin('51234567').reasons
    .includes('BIN_VISA_PREFIX_REQUIRED'));
  assert.ok(validateBin('41234').reasons
    .includes('BIN_LENGTH_6_OR_8'));
  assert.ok(validateBin('4123abcd').reasons
    .includes('BIN_DIGITS_ONLY'));
  assert.ok(validateBin('').reasons.includes('BIN_REQUIRED'));
});

test('stand-in slot: no fake assigned BIN', () => {
  const cfg = binAuthorityConfig({});
  assert.strictEqual(cfg.infrastructure,
    'welcome_gmm_card_slot_bin_gate');
  assert.strictEqual(cfg.issuer, 'Welcome/GMM');
  assert.strictEqual(cfg.visa_application_status, 'waiting_decision');
  assert.strictEqual(cfg.card_program.slot_count, 4);
  assert.strictEqual(cfg.card_program.per_card_balance_minor, null);
  assert.strictEqual(cfg.card_program.sponsor_credit_limit_status, 'NOT_ACTIVE');
  assert.strictEqual(cfg.card_program.limits_are_balances, false);
  assert.strictEqual(cfg.bin_authority, 'Visa');
  assert.strictEqual(cfg.slot.status,
    'stand_in_until_visa_assignment');
  assert.strictEqual(cfg.active_bin, '00000000');
  assert.strictEqual(cfg.active_bin_kind, 'stand_in_sample');
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.production_readiness.ready, false);
  assert.ok(cfg.production_readiness.missing
    .includes('visa_assigned_bin'));
  assert.ok(cfg.production_readiness.missing
    .includes('GMM_BIN_ASSIGNMENT_REF'));
  assert.strictEqual(
    cfg.seamless_visa_assignment_swap.rebuild_required, true);
  assert.strictEqual(cfg.seamless_visa_assignment_swap.env_swap_activates, false);
  assert.strictEqual(cfg.secrets_in_code, false);
});

test('typed BIN without assignment reference is not assigned', () => {
  const cfg = binAuthorityConfig({ GMM_CARD_BIN: '41234567' });
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.slot.status,
    'assignment_incomplete_or_invalid');
  // Issuing stays on the stand-in until assignment validates.
  assert.strictEqual(cfg.active_bin, '00000000');
  assert.strictEqual(cfg.production_readiness.ready, false);
});

test('invalid assignment falls back to stand-in', () => {
  const cfg = binAuthorityConfig({
    GMM_CARD_BIN: '51234567',
    GMM_BIN_ASSIGNMENT_REF: 'ref',
  });
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.active_bin, '00000000');
  assert.ok(cfg.bin_validation.reasons
    .includes('BIN_VISA_PREFIX_REQUIRED'));
});

test('configured Visa assignment references remain unverified until external proof exists', () => {
  const cfg = binAuthorityConfig(PRODUCTION_ENV);
  assert.strictEqual(cfg.slot.status, 'assignment_configured_unverified');
  assert.strictEqual(cfg.active_bin, '00000000');
  assert.strictEqual(cfg.active_bin_kind, 'stand_in_sample');
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.production_readiness.ready, false);
  assert.strictEqual(cfg.production_readiness.spendable_on_network, false);
  assert.ok(cfg.production_readiness.missing.includes('bound_visa_bin_assignment_evidence'));
  assert.strictEqual(cfg.slot.assignment_reference_echoed, false);
  assert.ok(!JSON.stringify(cfg).includes('visa-assignment-ref'));

  const issuing = cardIssuingConfig(PRODUCTION_ENV);
  assert.strictEqual(issuing.mode, 'stand_in_until_production');
  assert.strictEqual(issuing.bin, '00000000');
  assert.strictEqual(issuing.bin_authority.bin_assigned, false);
  assert.strictEqual(issuing.spendable_on_network, false);
  assert.strictEqual(issuing.issuer_adapter_connected, false);

  const store = [];
  const issued = issueVirtualCard({ store, env: PRODUCTION_ENV,
    body: { cardholder_name: 'GMM Cardholder' } });
  assert.strictEqual(issued.http, 503);
  assert.strictEqual(store.length, 0);
  assert.strictEqual(issued.payload.pan_returned, false);
});
test('assigned BIN with credentials pending is not ready', () => {
  const cfg = binAuthorityConfig({
    GMM_CARD_BIN: '41234567',
    GMM_BIN_ASSIGNMENT_REF: 'ref',
  });
  assert.strictEqual(cfg.bin_assigned, false);
  assert.strictEqual(cfg.production_readiness.ready, false);
  assert.ok(cfg.production_readiness.missing.includes('bound_visa_bin_assignment_evidence'));
  assert.ok(cfg.production_readiness.missing
    .includes('GMM_VISA_BID'));
  const issuing = cardIssuingConfig({
    GMM_CARD_BIN: '41234567',
    GMM_BIN_ASSIGNMENT_REF: 'ref',
  });
  assert.strictEqual(issuing.mode,
    'stand_in_until_production');
  assert.strictEqual(issuing.spendable_on_network, false);
});
