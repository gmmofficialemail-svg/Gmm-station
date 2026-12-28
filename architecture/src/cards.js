import { randomUUID } from 'node:crypto';
import { idempotentCreate, getOwned, listRecords, requireIdempotencyKey, requireUsdAmount, requireVerifiedEvidence } from './capability-records.js';

/**
 * Welcome/GMM card slots — FAIL-CLOSED while the Visa application
 * is waiting for Visa's decision.
 *  - Slot records only: no PAN/CVV anywhere, no issuer token, no
 *    active status, no Google tokenization.
 *  - Injected verifiers/adapters are IGNORED (external issuer API
 *    removed): issuance evidence can never activate a slot.
 *  - Authorization always declines (unknown cards included), never
 *    places a ledger hold, and clearing/settlement evidence can
 *    never capture or drive clearing negative.
 *  - Four slots draw on shared Welcome/GMM Checking; no per-card
 *    balance. $150,000 per-card limits and the NOT_ACTIVE sponsor
 *    credit limit are limits, never balances.
 */
const CARD_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const LAST4 = /^[0-9]{4}$/;
const MCC = /^[0-9]{4}$/;
const LOOKS_LIKE_PAN = /(?<![0-9A-Za-z-])(?:\d{13,19}|\d{4}(?: \d{4}){2,3}(?: \d{1,3})?|\d{4}(?:-\d{4}){3})(?![0-9A-Za-z-])/;
const FORBIDDEN_KEYS = ['pan','cardNumber','card_number','cvv','cvc','securityCode'];

function rejectPan(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') { if (LOOKS_LIKE_PAN.test(value)) throw new Error('GMM_CARD_FULL_CARD_NUMBER_FORBIDDEN'); return; }
  if (typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.includes(key)) throw new Error('GMM_CARD_FULL_CARD_NUMBER_FORBIDDEN');
    rejectPan(item, depth + 1);
  }
}

function normalizeControls(controls = {}) {
  const out = { frozen: false, perAuthorizationLimitMinor: null, dailyLimitMinor: null, blockedMerchantCategoryCodes: [] };
  if (controls.perAuthorizationLimitMinor !== undefined && controls.perAuthorizationLimitMinor !== null) {
    if (!Number.isSafeInteger(controls.perAuthorizationLimitMinor) || controls.perAuthorizationLimitMinor <= 0 || controls.perAuthorizationLimitMinor > 15000000) throw new Error('GMM_CARD_LIMIT_INVALID');
    out.perAuthorizationLimitMinor = controls.perAuthorizationLimitMinor;
  }
  if (controls.dailyLimitMinor !== undefined && controls.dailyLimitMinor !== null) {
    if (!Number.isSafeInteger(controls.dailyLimitMinor) || controls.dailyLimitMinor <= 0 || controls.dailyLimitMinor > 15000000) throw new Error('GMM_CARD_LIMIT_INVALID');
    out.dailyLimitMinor = controls.dailyLimitMinor;
  }
  if (controls.blockedMerchantCategoryCodes !== undefined) {
    if (!Array.isArray(controls.blockedMerchantCategoryCodes) || controls.blockedMerchantCategoryCodes.length > 200 || !controls.blockedMerchantCategoryCodes.every(code => typeof code === 'string' && MCC.test(code))) throw new Error('GMM_CARD_MCC_INVALID');
    out.blockedMerchantCategoryCodes = [...new Set(controls.blockedMerchantCategoryCodes)].sort();
  }
  return out;
}

export class GmmCardService {
  constructor({ records, accountStore, ledger, verifyCardIssuance = null, verifyAuthorizationRequest = null, verifySettlementEvidence = null, settlementAccountId = null, clock = () => new Date() }) {
    if (!records?.cards || !records?.cardAuthorizations || typeof records.transact !== 'function') throw new Error('GMM_CARD_RECORD_STORE_REQUIRED');
    if (!accountStore || typeof accountStore.getAccount !== 'function') throw new Error('GMM_CARD_ACCOUNT_STORE_REQUIRED');
    if (!ledger || typeof ledger.reserve !== 'function' || typeof ledger.release !== 'function' || typeof ledger.settleReservation !== 'function') throw new Error('GMM_CARD_LEDGER_REQUIRED');
    Object.assign(this, { records, accountStore, ledger, clock });
    this.visaApplicationStatus = 'waiting_decision';
  }

  async requestCard({ ownerId, accountId, nameOnCard, controls = {}, idempotencyKey }) {
    rejectPan({ nameOnCard, controls });
    requireIdempotencyKey(idempotencyKey, 'GMM_CARD_IDEMPOTENCY_KEY_INVALID');
    if (typeof nameOnCard !== 'string' || !nameOnCard.trim() || nameOnCard.length > 26) throw new Error('GMM_CARD_NAME_INVALID');
    const account = await this.accountStore.getAccount(accountId);
    if (!ownerId || !account || account.ownerId !== ownerId || account.status !== 'active') throw new Error('GMM_CARD_ACCOUNT_INVALID');
    const normalized = normalizeControls(controls);
    return idempotentCreate(this.records, {
      scope: 'gmm-card', ownerId, idempotencyKey, collection: 'cards', conflictCode: 'GMM_CARD_IDEMPOTENCY_CONFLICT',
      requestFingerprint: JSON.stringify({ ownerId, accountId, nameOnCard, normalized }),
      build: () => { const now = this.clock().toISOString(); return { id: randomUUID(), ownerId, accountId, nameOnCard, status: 'pending_issuance', visaApplicationStatus: 'waiting_decision', cardToken: null, last4: null, balanceMinor: null, limitsAreBalances: false, sponsorCreditLimitMinor: 15000000, sponsorCreditLimitStatus: 'NOT_ACTIVE', spendableOnNetwork: false, googlePayProvisioned: false, expirationMonth: null, expirationYear: null, issuanceEvidenceReference: null, controls: normalized, createdAt: now, updatedAt: now }; }
    });
  }

  async applyIssuanceEvidence(cardId, evidence) {
    rejectPan(evidence);
    throw new Error('GMM_CARD_ISSUANCE_NOT_PROVISIONED_PENDING_VISA_DECISION');
  }

  async updateControls(ownerId, cardId, controls) {
    rejectPan(controls);
    return this.records.transact(async tx => {
      const card = tx.cards.get(cardId);
      if (!card || card.ownerId !== ownerId) throw new Error('GMM_CARD_NOT_FOUND');
      if (card.status === 'closed') throw new Error('GMM_CARD_CLOSED');
      const merged = normalizeControls({ ...card.controls, ...controls });
      merged.frozen = card.controls.frozen;
      card.controls = merged; card.updatedAt = this.clock().toISOString();
      return structuredClone(card);
    });
  }

  freeze(ownerId, cardId) { return this.#setFrozen(ownerId, cardId, true); }
  async unfreeze() { throw new Error('GMM_CARD_UNFREEZE_BLOCKED_PENDING_VISA_DECISION'); }

  async close(ownerId, cardId) {
    return this.records.transact(async tx => {
      const card = tx.cards.get(cardId);
      if (!card || card.ownerId !== ownerId) throw new Error('GMM_CARD_NOT_FOUND');
      card.status = 'closed'; card.updatedAt = this.clock().toISOString();
      return structuredClone(card);
    });
  }

  async #setFrozen(ownerId, cardId, frozen) {
    return this.records.transact(async tx => {
      const card = tx.cards.get(cardId);
      if (!card || card.ownerId !== ownerId) throw new Error('GMM_CARD_NOT_FOUND');
      if (card.status === 'closed') throw new Error('GMM_CARD_CLOSED');
      card.controls.frozen = frozen; card.updatedAt = this.clock().toISOString();
      return structuredClone(card);
    });
  }

  /** Always declines; never holds, debits, or touches clearing. */
  async authorize(request) {
    rejectPan(request);
    const cardToken = request?.cardToken ?? null;
    const known = typeof cardToken === 'string' &&
      [...this.records.cards.values()]
        .some(item => item.cardToken === cardToken);
    return Object.freeze({
      id: randomUUID(),
      cardId: null,
      ownerId: null,
      cardToken,
      amountMinor: Number.isSafeInteger(request?.amountMinor)
        ? request.amountMinor : null,
      currency: 'USD',
      decision: 'declined',
      declineReason: known
        ? 'VISA_APPLICATION_WAITING_DECISION'
        : 'UNKNOWN_CARD_BLOCKED',
      state: 'declined',
      holdPlaced: false,
      debitedMinor: 0,
      clearingTouched: false,
      createdAt: this.clock().toISOString()
    });
  }

  async applyAuthorizationEvidence() {
    throw new Error(
      'GMM_CARD_CLEARING_BLOCKED_PENDING_VISA_DECISION');
  }

  getCard(ownerId, id) { return getOwned(this.records, 'cards', ownerId, id, 'GMM_CARD_NOT_FOUND'); }
  listCards(ownerId) { return listRecords(this.records, 'cards', item => item.ownerId === ownerId); }
  getAuthorization(ownerId, id) { return getOwned(this.records, 'cardAuthorizations', ownerId, id, 'GMM_CARD_AUTHORIZATION_NOT_FOUND'); }
  inspect() {
    return Object.freeze({
      card_issuance: 'not_provisioned',
      card_network_authorizations: 'not_provisioned',
      settlement_evidence: 'not_configured',
      visa_application_status: 'waiting_decision',
      slot_count: 4,
      per_card_balance_minor: null,
      per_card_limit_minor: 15000000,
      sponsor_credit_limit_minor: 15000000,
      sponsor_credit_limit_status: 'NOT_ACTIVE',
      limits_are_balances: false,
      external_issuer_api: false,
      google_pay_provisioned: false,
      full_card_numbers_stored: false
    });
  }
}
