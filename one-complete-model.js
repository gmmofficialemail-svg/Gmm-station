'use strict';
// Lilith's one complete version model. Good code replacing removed
// third-party / static-key / payment-processor / false-delivery code.
// No third parties, no static keys, no payment processor.
// Welcome to Any and Everything is her external bank.
const RECORDED = Object.freeze({
  total_minor: 672534011,
  welcome_minor: 672484011,
  gmm_checking_minor: 50000,
  gmm_checking_note: 'pending her reverse/push-through choice',
  currency: 'USD',
});
const RULES = Object.freeze({
  third_parties: false, static_keys: false, payment_processor: false,
  external_bank: 'Welcome to Any and Everything',
  destinations_only: ['venmo','western_union','moneygram','cash_app','onepay','paypal_recipient','bank_account','debit_card'],
});
const WORKERS = Object.freeze({ count: 14, run_minutes: 90, sleep_minutes: 90,
  flow: 'worldwide revenue -> Superwoman bring-back check -> GMM holds -> GMM decides river or Superwoman',
  credit_rule: 'bound_evidence_only_no_invented_earnings' });
const RAILS = Object.freeze(['gmm','superwoman','welcome'].map((id) => Object.freeze({
  id, hold: true, take_all_the_way_out: true,
  external_activation: 'bound_destination_evidence_required',
  delivered_without_bound_proof: false,
})));
const CARDS = Object.freeze({ slots: 4, per_transaction_limit_minor: 15000000,
  daily_limit_minor: 15000000, sponsor_credit_limit_minor: 15000000,
  sponsor_credit_status: 'NOT_ACTIVE', loaded_balance_per_card: null,
  network_spendable: false, visa_partner_application: 'waiting_for_approval',
  local_pan_cvv_issuance: false, local_activation: false });
const REGISTRIES = Object.freeze({ architectures: 31,
  bank_capabilities: 120, welcome_modules: 92,
  claimed_173_is_code_count: false,
  note: '120 and 92 are named registries with evidence states; 173 double-counts overlaps.' });
function readiness(evidence) {
  const bound = !!(evidence && evidence.bound === true && evidence.reference &&
    !/^(GMM-EXEC|GMM-DOOR|GMM-WELCOME|SW)-/.test(String(evidence.reference)));
  return { ready: bound, activated: bound, recognized: bound,
    evidence_state: bound ? 'bound_external_evidence' : 'not_verified' };
}
module.exports = { RECORDED, RULES, WORKERS, RAILS, CARDS, REGISTRIES, readiness };
