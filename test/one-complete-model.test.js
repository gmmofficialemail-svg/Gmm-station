'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../one-complete-model.js');
test('recorded money is exact', () => {
  assert.equal(m.RECORDED.welcome_minor + m.RECORDED.gmm_checking_minor, m.RECORDED.total_minor);
  assert.equal(m.RECORDED.total_minor, 672534011);
});
test('her rules and rails', () => {
  assert.equal(m.RULES.third_parties, false);
  assert.equal(m.RULES.static_keys, false);
  assert.equal(m.RULES.payment_processor, false);
  assert.deepEqual(m.RAILS.map(r => r.id), ['gmm','superwoman','welcome']);
  assert.equal(m.WORKERS.count, 14);
});
test('cards are slots and limits, not loaded balances', () => {
  assert.equal(m.CARDS.slots, 4);
  assert.equal(m.CARDS.loaded_balance_per_card, null);
  assert.equal(m.CARDS.network_spendable, false);
});
test('internal references never prove readiness', () => {
  assert.equal(m.readiness({bound:true, reference:'GMM-EXEC-BANK-1'}).ready, false);
  assert.equal(m.readiness({bound:true, reference:'welcome-bound-1'}).ready, true);
  assert.equal(m.REGISTRIES.claimed_173_is_code_count, false);
});
