'use strict';
/**
 * Welcome/GMM card-slot architecture — FAIL-CLOSED.
 *
 * Four card slots draw on shared Welcome/GMM Checking (no per-card
 * balance; $150,000 limits, sponsor credit limit NOT_ACTIVE, are
 * limits never balances). The Visa application is waiting for
 * Visa's decision, so activation is always refused: there is no
 * external issuer/card-network API here, no local PAN/CVV/active
 * status, and no internal authorization. Dependencies passed by
 * old callers are ignored and never called.
 */
const CARD_TYPES = Object.freeze({ DEBIT: 'DEBIT', CREDIT: 'CREDIT' });
const CARD_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE', INACTIVE: 'INACTIVE',
  BLOCKED: 'BLOCKED', PENDING: 'PENDING'
});

class GMMIssuerArchitecture {
  constructor() {
    this.visaApplicationStatus = 'waiting_decision';
    this.slotCount = 4;
    this.externalIssuerApi = false;
  }

  async activate() {
    throw new Error(
      'CARD_ACTIVATION_BLOCKED_PENDING_VISA_DECISION');
  }

  async activateBoth() {
    throw new Error(
      'CARD_ACTIVATION_BLOCKED_PENDING_VISA_DECISION');
  }

  status() {
    return Object.freeze({
      issuer: 'Welcome/GMM',
      visaApplicationStatus: 'waiting_decision',
      slotCount: 4,
      perCardBalanceMinor: null,
      perCardLimitMinor: 15000000,
      sponsorCreditLimitMinor: 15000000,
      sponsorCreditLimitStatus: 'NOT_ACTIVE',
      limitsAreBalances: false,
      binAssigned: false,
      networkSpendable: false,
      googlePayProvisioned: false,
      externalIssuerApi: false
    });
  }
}

GMMIssuerArchitecture.CARD_TYPES = CARD_TYPES;
GMMIssuerArchitecture.CARD_STATUS = CARD_STATUS;
module.exports = GMMIssuerArchitecture;
