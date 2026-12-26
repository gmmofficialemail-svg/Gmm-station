'use strict';
/*
 * Welcome / GMM number issuance inside the app (v42).
 *
 * Lilith directed building Welcome's own in-app number issuance
 * (2026-12-26) because no real GMM/Welcome routing/account numbers
 * were ever issued or entered, and she changes her numbers inside
 * her app. This module issues numbers inside GMM/Welcome only:
 *
 * - Routing: 9 digits, ABA checksum-valid, prefix 99. Prefix 99 is
 *   not an assigned Federal Reserve district / thrift / electronic
 *   prefix, so an issued routing number never impersonates a real
 *   bank's routing number. It is Welcome/GMM's own routing identity
 *   inside the app until outside network registration exists.
 * - Account: 12 digits, institution code + random digits + Luhn
 *   check digit, generated with crypto randomness.
 *
 * Truth rules (mandatory builder code): issuance inside the app is
 * NOT outside network acceptance. outside_network_registered stays
 * false, no destination credit is claimed, and money-out readiness
 * still requires a real submitting rail + bound evidence. When
 * real issued numbers exist later, the existing rebind guard
 * (confirm old account last4) replaces these.
 */
const crypto = require('node:crypto');

const INSTITUTIONS = Object.freeze({
  gmm: Object.freeze({
    institution_name: 'Growth Mastery Minds',
    routing_prefix: '99',
    // Deterministic routing body per institution: routing numbers
    // are public identifiers; the account number carries entropy.
    routing_body: '99007101',
    account_code: '71',
  }),
  welcome: Object.freeze({
    institution_name: 'Welcome to Any and Everything Banking',
    routing_prefix: '99',
    routing_body: '99009102',
    account_code: '91',
  }),
});

function abaCheckDigit(first8) {
  const d = String(first8 || '');
  if (!/^\d{8}$/.test(d)) return null;
  const n = [...d].map(Number);
  const sum = 3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) +
    (n[2] + n[5]);
  return String((10 - (sum % 10)) % 10);
}

function abaRoutingValid(value) {
  const d = String(value || '').trim();
  if (!/^\d{9}$/.test(d)) return false;
  const n = [...d].map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) +
    (n[2] + n[5] + n[8])) % 10 === 0;
}

function routingNumberFor(which) {
  const inst = INSTITUTIONS[which];
  if (!inst) return null;
  return inst.routing_body + abaCheckDigit(inst.routing_body);
}

function luhnCheckDigit(body) {
  const d = String(body || '');
  if (!/^\d+$/.test(d)) return null;
  let sum = 0;
  let alt = true; // check digit will be appended; first body digit doubles
  for (let i = d.length - 1; i >= 0; i--) {
    let n = d.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return String((10 - (sum % 10)) % 10);
}

function luhnValid(value) {
  const d = String(value || '');
  if (!/^\d{4,17}$/.test(d)) return false;
  return luhnCheckDigit(d.slice(0, -1)) === d.slice(-1);
}

function randomDigits(count, randomInt = crypto.randomInt) {
  let out = '';
  for (let i = 0; i < count; i++) out += String(randomInt(0, 10));
  return out;
}

// Issue fresh numbers for one institution. Pure generation only:
// binding/encryption/audit happen in server.js through the existing
// bound-numbers path. Full numbers are returned to the caller in
// memory only and must never be logged, stored plaintext, or sent
// back in an API response (masked last4 only).
function issueNumbers(which, { randomInt } = {}) {
  const inst = INSTITUTIONS[which];
  if (!inst) return null;
  const routing = routingNumberFor(which);
  const body = inst.account_code + randomDigits(9, randomInt);
  const account = body + luhnCheckDigit(body);
  return {
    institution: which,
    institution_name: inst.institution_name,
    routing_number: routing,
    account_number: account,
    routing_last4: routing.slice(-4),
    account_last4: account.slice(-4),
    account_type: 'checking',
    source: 'issued_inside_app',
    routing_prefix_unassigned: true,
    outside_network_registered: false,
    outside_acceptance_claimed: false,
  };
}

function issuanceView(which, numbersView) {
  const entered = !!(numbersView && numbersView.numbers_entered);
  const issued = !!(numbersView &&
    numbersView.source === 'issued_inside_app');
  return {
    institution: which,
    status: entered
      ? (issued ? 'issued_inside_app_masked_last4'
        : 'bound_masked_last4')
      : 'not_issued_yet',
    numbers_entered: entered,
    issued_inside_app: issued,
    routing_last4: numbersView ? numbersView.routing_last4 : null,
    account_last4: numbersView ? numbersView.account_last4 : null,
    outside_network_registered: false,
    outside_acceptance_claimed: false,
    issue_endpoint: 'POST /v1/superwoman/number-issuance/issue',
    replace_with_real_numbers_endpoint: which === 'welcome'
      ? 'POST /v1/superwoman/welcome-routing-account/bind-real-numbers'
      : 'POST /v1/superwoman/gmm-routing-account/bind-real-numbers',
    truth_rule: 'issued_inside_app_is_not_outside_network_' +
      'acceptance_money_out_still_needs_real_rail_and_bound_evidence',
  };
}

module.exports = {
  INSTITUTIONS,
  abaCheckDigit,
  abaRoutingValid,
  routingNumberFor,
  luhnCheckDigit,
  luhnValid,
  issueNumbers,
  issuanceView,
};
