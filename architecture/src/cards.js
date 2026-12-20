import { randomUUID } from 'node:crypto';
import { idempotentCreate, getOwned, listRecords, requireIdempotencyKey, requireUsdAmount, requireVerifiedEvidence } from './capability-records.js';

/**
 * Debit cards inside GMM.
 *  - Card records are tied to an owner GMM account. GMM stores only the
 *    issuer's card token and last four digits; a full card number (PAN) is
 *    rejected everywhere in this module.
 *  - A card becomes active only when the injected issuance verifier confirms
 *    the card was really issued by the authorized card-issuing institution.
 *  - Controls: freeze/unfreeze, per-authorization and daily spending limits,
 *    and blocked merchant category codes.
 *  - Authorization decisions place a GMM ledger hold. Capture consumes the
 *    hold only on verified settlement evidence; reversal releases it.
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
    if (!Number.isSafeInteger(controls.perAuthorizationLimitMinor) || controls.perAuthorizationLimitMinor <= 0) throw new Error('GMM_CARD_LIMIT_INVALID');
    out.perAuthorizationLimitMinor = controls.perAuthorizationLimitMinor;
  }
  if (controls.dailyLimitMinor !== undefined && controls.dailyLimitMinor !== null) {
    if (!Number.isSafeInteger(controls.dailyLimitMinor) || controls.dailyLimitMinor <= 0) throw new Error('GMM_CARD_LIMIT_INVALID');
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
    Object.assign(this, { records, accountStore, ledger, verifyCardIssuance, verifyAuthorizationRequest, verifySettlementEvidence, settlementAccountId, clock });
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
      build: () => { const now = this.clock().toISOString(); return { id: randomUUID(), ownerId, accountId, nameOnCard, status: 'pending_issuance', cardToken: null, last4: null, expirationMonth: null, expirationYear: null, issuanceEvidenceReference: null, controls: normalized, createdAt: now, updatedAt: now }; }
    });
  }

  async applyIssuanceEvidence(cardId, evidence) {
    if (typeof this.verifyCardIssuance !== 'function') throw new Error('GMM_CARD_ISSUANCE_NOT_PROVISIONED');
    rejectPan(evidence);
    const card = await this.getCard(null, cardId);
    const verified = requireVerifiedEvidence(await this.verifyCardIssuance(evidence, structuredClone(card)), { cardId }, 'GMM_CARD_ISSUANCE_EVIDENCE_INVALID');
    rejectPan({ cardToken: verified.cardToken, last4: verified.last4 });
    if (typeof verified.cardToken !== 'string' || !CARD_TOKEN.test(verified.cardToken) || typeof verified.last4 !== 'string' || !LAST4.test(verified.last4) || !Number.isInteger(verified.expirationMonth) || verified.expirationMonth < 1 || verified.expirationMonth > 12 || !Number.isInteger(verified.expirationYear) || verified.expirationYear < 2000) throw new Error('GMM_CARD_ISSUANCE_EVIDENCE_INVALID');
    return this.records.transact(async tx => {
      const current = tx.cards.get(cardId);
      if (current.status !== 'pending_issuance') {
        if (current.cardToken !== verified.cardToken) throw new Error('GMM_CARD_ISSUANCE_CONFLICT');
        return structuredClone(current);
      }
      if ([...tx.cards.values()].some(item => item.cardToken === verified.cardToken)) throw new Error('GMM_CARD_TOKEN_ALREADY_BOUND');
      Object.assign(current, { status: 'active', cardToken: verified.cardToken, last4: verified.last4, expirationMonth: verified.expirationMonth, expirationYear: verified.expirationYear, issuanceEvidenceReference: verified.evidenceReference, updatedAt: this.clock().toISOString() });
      return structuredClone(current);
    });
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
  unfreeze(ownerId, cardId) { return this.#setFrozen(ownerId, cardId, false); }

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

  /**
   * Decide a card authorization. The request must arrive through the
   * institution's card network path and pass the injected verifier.
   * Returns a decision record; approvals hold funds in the GMM ledger.
   */
  async authorize(request) {
    rejectPan(request);
    const { cardToken, amountMinor, currency = 'USD', merchantCategoryCode, merchantReference, networkAuthorizationReference } = request ?? {};
    if (typeof this.verifyAuthorizationRequest !== 'function') throw new Error('GMM_CARD_NETWORK_NOT_PROVISIONED');
    requireUsdAmount(amountMinor, currency, 'GMM_CARD_AUTHORIZATION_AMOUNT_INVALID');
    if (typeof cardToken !== 'string' || !CARD_TOKEN.test(cardToken) || typeof merchantCategoryCode !== 'string' || !MCC.test(merchantCategoryCode) || typeof networkAuthorizationReference !== 'string' || !networkAuthorizationReference || networkAuthorizationReference.length > 128 || (merchantReference !== undefined && (typeof merchantReference !== 'string' || merchantReference.length > 140))) throw new Error('GMM_CARD_AUTHORIZATION_FIELDS_INVALID');
    const verified = await this.verifyAuthorizationRequest(structuredClone(request)).catch(() => null);
    if (!verified?.verified || verified.networkAuthorizationReference !== networkAuthorizationReference || verified.amountMinor !== amountMinor || verified.cardToken !== cardToken) throw new Error('GMM_CARD_AUTHORIZATION_REQUEST_NOT_VERIFIED');
    const now = this.clock();
    const day = now.toISOString().slice(0, 10);
    const { prior, card, spent } = await this.records.transact(async tx => {
      const priorAuth = [...tx.cardAuthorizations.values()].find(item => item.networkAuthorizationReference === networkAuthorizationReference);
      const boundCard = [...tx.cards.values()].find(item => item.cardToken === cardToken);
      const spentToday = boundCard ? [...tx.cardAuthorizations.values()].filter(item => item.cardId === boundCard.id && ['held','captured'].includes(item.state) && item.createdAt.slice(0, 10) === day).reduce((sum, item) => sum + item.amountMinor, 0) : 0;
      return { prior: priorAuth ? structuredClone(priorAuth) : null, card: boundCard ? structuredClone(boundCard) : null, spent: spentToday };
    });
    if (prior) {
      if (prior.cardToken !== cardToken || prior.amountMinor !== amountMinor) throw new Error('GMM_CARD_AUTHORIZATION_REFERENCE_CONFLICT');
      return prior;
    }
    const base = { id: randomUUID(), cardId: card?.id ?? null, ownerId: card?.ownerId ?? null, cardToken, amountMinor, currency, merchantCategoryCode, merchantReference: merchantReference ?? null, networkAuthorizationReference, createdAt: now.toISOString(), updatedAt: now.toISOString(), evidenceReference: null };
    const decline = async reason => this.records.transact(async tx => { const record = { ...base, decision: 'declined', declineReason: reason, state: 'declined' }; tx.cardAuthorizations.set(record.id, record); return structuredClone(record); });
    if (!card || card.status !== 'active') return decline('CARD_NOT_ACTIVE');
    if (card.controls.frozen) return decline('CARD_FROZEN');
    if (card.controls.blockedMerchantCategoryCodes.includes(merchantCategoryCode)) return decline('MERCHANT_CATEGORY_BLOCKED');
    if (card.controls.perAuthorizationLimitMinor !== null && amountMinor > card.controls.perAuthorizationLimitMinor) return decline('PER_AUTHORIZATION_LIMIT_EXCEEDED');
    if (card.controls.dailyLimitMinor !== null) {
      if (spent + amountMinor > card.controls.dailyLimitMinor) return decline('DAILY_LIMIT_EXCEEDED');
    }
    try { await this.ledger.reserve({ accountId: card.accountId, amountMinor, transferId: `gmm-card-authorization:${base.id}` }); }
    catch (error) { if (error.message === 'INSUFFICIENT_AVAILABLE_FUNDS') return decline('INSUFFICIENT_AVAILABLE_FUNDS'); throw error; }
    return this.records.transact(async tx => { const record = { ...base, accountId: card.accountId, decision: 'approved', declineReason: null, state: 'held' }; tx.cardAuthorizations.set(record.id, record); return structuredClone(record); });
  }

  async applyAuthorizationEvidence(authorizationId, evidence) {
    if (typeof this.verifySettlementEvidence !== 'function' || !this.settlementAccountId) throw new Error('GMM_CARD_SETTLEMENT_EVIDENCE_NOT_CONFIGURED');
    const auth = await getOwned(this.records, 'cardAuthorizations', null, authorizationId, 'GMM_CARD_AUTHORIZATION_NOT_FOUND');
    if (auth.decision !== 'approved') throw new Error('GMM_CARD_AUTHORIZATION_NOT_HELD');
    const verified = requireVerifiedEvidence(await this.verifySettlementEvidence(evidence, structuredClone(auth)), { networkAuthorizationReference: auth.networkAuthorizationReference, amountMinor: auth.amountMinor, currency: auth.currency }, 'GMM_CARD_EVIDENCE_INVALID');
    if (!['captured','reversed'].includes(verified.outcome)) throw new Error('GMM_CARD_EVIDENCE_INVALID');
    if (auth.state !== 'held') {
      if (auth.state !== verified.outcome || auth.evidenceReference !== verified.evidenceReference) throw new Error('GMM_CARD_EVIDENCE_CONFLICT');
      return auth;
    }
    const holdId = `gmm-card-authorization:${auth.id}`;
    if (verified.outcome === 'captured') await this.ledger.settleReservation({ transferId: holdId, settlementAccountId: this.settlementAccountId, journalReference: `gmm-card-capture:${auth.id}` });
    else await this.ledger.release({ transferId: holdId });
    return this.records.transact(async tx => { const current = tx.cardAuthorizations.get(authorizationId); current.state = verified.outcome; current.evidenceReference = verified.evidenceReference; current.updatedAt = this.clock().toISOString(); return structuredClone(current); });
  }

  getCard(ownerId, id) { return getOwned(this.records, 'cards', ownerId, id, 'GMM_CARD_NOT_FOUND'); }
  listCards(ownerId) { return listRecords(this.records, 'cards', item => item.ownerId === ownerId); }
  getAuthorization(ownerId, id) { return getOwned(this.records, 'cardAuthorizations', ownerId, id, 'GMM_CARD_AUTHORIZATION_NOT_FOUND'); }
  inspect() {
    return Object.freeze({
      card_issuance: typeof this.verifyCardIssuance === 'function' ? 'configured' : 'not_provisioned',
      card_network_authorizations: typeof this.verifyAuthorizationRequest === 'function' ? 'configured' : 'not_provisioned',
      settlement_evidence: typeof this.verifySettlementEvidence === 'function' && this.settlementAccountId ? 'configured' : 'not_configured',
      full_card_numbers_stored: false
    });
  }
}
