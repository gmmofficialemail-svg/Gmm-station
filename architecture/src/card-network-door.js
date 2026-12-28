/**
 * Welcome/GMM card network door — FAIL-CLOSED.
 * Four slots draw on shared Welcome/GMM Checking (no per-card
 * balance; $150,000 limits, sponsor credit limit NOT_ACTIVE, are
 * not balances). The Visa application is waiting for Visa's
 * decision. Env JSON / sponsor / BIN / approval strings are NEVER
 * evidence and never configure this door: authorization, clearing,
 * settlement evidence and Google tokenization all stay closed,
 * and clearing can never be driven negative.
 */
export const CARD_NETWORK_APPLICATION_CHECKLIST = Object.freeze([
  'Visa decides the pending application (waiting)',
  'Welcome/GMM four card slots on shared Welcome/GMM Checking',
  'Per-card $150,000 limits are limits, not balances',
  'Sponsor credit limit $150,000 remains NOT_ACTIVE',
  'No BIN is assigned and no card is network-spendable',
  'No Google Pay tokenization until Visa decision + bound evidence',
  'Env values are never issuer, BIN, sponsor or Google evidence',
  'Any future opening requires Lilith explicit approval'
]);
export function parseCardNetworkConfig() {
  // Env is never approval evidence.
  return null;
}
export function createCardNetworkDoor() {
  const closed = what => {
    const e = new Error('GMM_CARD_NETWORK_DOOR_CLOSED:' + what);
    e.code = 'GMM_CARD_NETWORK_DOOR_CLOSED';
    throw e;
  };
  return Object.freeze({
    status: () => Object.freeze({
      slot: '24-25',
      virtual_card: 'welcome_gmm_card_slots',
      slot_count: 4,
      per_card_balance_minor: null,
      per_card_limit_minor: 15000000,
      sponsor_credit_limit_minor: 15000000,
      sponsor_credit_limit_status: 'NOT_ACTIVE',
      limits_are_balances: false,
      visa_application_status: 'waiting_decision',
      env_is_evidence: false,
      network_door: 'closed_pending_visa_decision',
      google_pay: 'not_available',
      store_use: 'not_available',
      checklist: CARD_NETWORK_APPLICATION_CHECKLIST
    }),
    authorize: async () => closed('authorization_visa_application_waiting'),
    clearing: async () => closed('clearing_visa_application_waiting'),
    settlementEvidence: async () => Object.freeze({
      verified: false,
      reason: 'visa_application_waiting',
      clearing_touched: false
    }),
    tokenize: async () => closed('tokenization_visa_application_waiting')
  });
}
