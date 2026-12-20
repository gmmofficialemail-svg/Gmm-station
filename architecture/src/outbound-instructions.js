import { randomUUID } from 'node:crypto';
import { idempotentCreate, getOwned, requireIdempotencyKey, requireUsdAmount, requireVerifiedEvidence, transition } from './capability-records.js';

/**
 * Shared GMM outbound-instruction lifecycle used by rail-specific transfers
 * (ACH, wire, RTP, FedNow) and mailed checks.
 *
 * created -> authorizing -> reserved -> submitted -> settled
 *                       \-> failed      \-> ambiguous -> settled | failed
 * created -> canceled
 *
 * - Funds are held in the GMM ledger before anything leaves GMM.
 * - Dispatch only goes through an injected institution gateway (for example
 *   InstitutionRailAdapter). With no gateway the instruction fails closed.
 * - A record is only SETTLED after injected, independently verified evidence
 *   matches provider reference, amount and currency. Gateway "accepted" alone
 *   never settles anything. Failure evidence releases the hold.
 * - No static keys, no payment processor, no fabricated references.
 */
export const OUTBOUND_TRANSITIONS = Object.freeze({
  created: ['authorizing','canceled'],
  authorizing: ['reserved','failed'],
  reserved: ['submitted','ambiguous','failed'],
  submitted: ['settled','failed','ambiguous'],
  ambiguous: ['submitted','settled','failed'],
  settled: [], failed: [], canceled: []
});

export class GmmOutboundInstructionEngine {
  constructor({ records, collection, scope, codePrefix, accountStore, ledger, gateway = null, authorizeInstruction = null, verifySettlementEvidence = null, settlementAccountId = null, clock = () => new Date() }) {
    if (!records || typeof records.transact !== 'function' || !records[collection]) throw new Error(`${codePrefix}_RECORD_STORE_REQUIRED`);
    if (!accountStore || typeof accountStore.getAccount !== 'function') throw new Error(`${codePrefix}_ACCOUNT_STORE_REQUIRED`);
    if (!ledger || typeof ledger.reserve !== 'function' || typeof ledger.release !== 'function' || typeof ledger.settleReservation !== 'function') throw new Error(`${codePrefix}_LEDGER_REQUIRED`);
    if (gateway && typeof gateway.submit !== 'function') throw new Error(`${codePrefix}_GATEWAY_INVALID`);
    Object.assign(this, { records, collection, scope, codePrefix, accountStore, ledger, gateway, authorizeInstruction, verifySettlementEvidence, settlementAccountId, clock });
  }

  get activation() {
    return {
      institution_gateway: this.gateway ? 'provisioned' : 'not_provisioned',
      authorization_policy: typeof this.authorizeInstruction === 'function' ? 'configured' : 'not_configured',
      settlement_evidence: typeof this.verifySettlementEvidence === 'function' && this.settlementAccountId ? 'configured' : 'not_configured'
    };
  }

  async create({ ownerId, sourceAccountId, amountMinor, currency = 'USD', idempotencyKey, kind, details, fingerprintDetails }) {
    const p = this.codePrefix;
    if (!ownerId || !sourceAccountId || !kind || !details) throw new Error(`${p}_FIELDS_REQUIRED`);
    requireIdempotencyKey(idempotencyKey, `${p}_IDEMPOTENCY_KEY_INVALID`);
    requireUsdAmount(amountMinor, currency, `${p}_AMOUNT_INVALID`);
    const account = await this.accountStore.getAccount(sourceAccountId);
    if (!account || account.ownerId !== ownerId || account.status !== 'active' || account.currency !== currency) throw new Error(`${p}_SOURCE_ACCOUNT_INVALID`);
    const requestFingerprint = JSON.stringify({ ownerId, sourceAccountId, amountMinor, currency, kind, fingerprintDetails: fingerprintDetails ?? details });
    return idempotentCreate(this.records, {
      scope: this.scope, ownerId, idempotencyKey, requestFingerprint, collection: this.collection, conflictCode: `${p}_IDEMPOTENCY_CONFLICT`,
      build: ({ idempotencyHash }) => {
        const now = this.clock().toISOString();
        return { id: randomUUID(), ownerId, sourceAccountId, amountMinor, currency, kind, details: structuredClone(details), state: 'created', idempotencyHash, requestFingerprint, providerReference: null, evidenceReference: null, lastErrorCode: null, createdAt: now, updatedAt: now, history: [{ state: 'created', at: now }] };
      }
    });
  }

  async submit(ownerId, id) {
    const p = this.codePrefix;
    const claimed = await this.records.transact(async tx => {
      const current = tx[this.collection].get(id);
      if (!current || current.ownerId !== ownerId) throw new Error(`${p}_NOT_FOUND`);
      if (current.state !== 'created') return null;
      transition(current, OUTBOUND_TRANSITIONS, 'authorizing', `${p}_TRANSITION_INVALID`, this.clock);
      return structuredClone(current);
    });
    if (!claimed) return this.get(ownerId, id);
    const failBeforeHold = async code => {
      await this.records.transact(async tx => { const current = tx[this.collection].get(id); transition(current, OUTBOUND_TRANSITIONS, 'failed', `${p}_TRANSITION_INVALID`, this.clock); current.lastErrorCode = code; });
      throw new Error(code);
    };
    if (!this.gateway) return failBeforeHold('EXTERNAL_INSTITUTION_GATEWAY_NOT_PROVISIONED');
    if (typeof this.authorizeInstruction !== 'function') return failBeforeHold(`${p}_AUTHORIZATION_POLICY_NOT_CONFIGURED`);
    const authorization = await this.authorizeInstruction(structuredClone(claimed)).catch(() => null);
    if (!authorization?.approved || typeof authorization.authorizationReference !== 'string' || !authorization.authorizationReference) return failBeforeHold(`${p}_NOT_AUTHORIZED`);
    try { await this.ledger.reserve({ accountId: claimed.sourceAccountId, amountMinor: claimed.amountMinor, transferId: `${this.scope}:${id}` }); }
    catch (error) { return failBeforeHold(error.message === 'INSUFFICIENT_AVAILABLE_FUNDS' ? 'INSUFFICIENT_AVAILABLE_FUNDS' : `${p}_RESERVATION_FAILED`); }
    await this.records.transact(async tx => { const current = tx[this.collection].get(id); transition(current, OUTBOUND_TRANSITIONS, 'reserved', `${p}_TRANSITION_INVALID`, this.clock); current.authorizationReference = authorization.authorizationReference; });
    let result = null; let dispatchError = null;
    try {
      result = await this.gateway.submit({ instructionId: id, instructionKind: claimed.kind, sourceAccountId: claimed.sourceAccountId, amountMinor: claimed.amountMinor, currency: claimed.currency, details: structuredClone(claimed.details), idempotencyKey: claimed.idempotencyHash });
    } catch (error) { dispatchError = error; }
    return this.records.transact(async tx => {
      const current = tx[this.collection].get(id);
      if (!dispatchError && result?.accepted === true && typeof result.providerReference === 'string' && result.providerReference) {
        current.providerReference = result.providerReference;
        transition(current, OUTBOUND_TRANSITIONS, 'submitted', `${p}_TRANSITION_INVALID`, this.clock);
      } else {
        // Unknown outcome after a hold: never retry blindly, never release blindly.
        transition(current, OUTBOUND_TRANSITIONS, 'ambiguous', `${p}_TRANSITION_INVALID`, this.clock);
        current.lastErrorCode = dispatchError ? 'INSTITUTION_DISPATCH_OUTCOME_UNKNOWN' : 'INSTITUTION_ACCEPTANCE_UNCONFIRMED';
      }
      return structuredClone(current);
    });
  }

  async applyEvidence(id, evidence) {
    const p = this.codePrefix;
    if (typeof this.verifySettlementEvidence !== 'function' || !this.settlementAccountId) throw new Error(`${p}_SETTLEMENT_EVIDENCE_NOT_CONFIGURED`);
    const record = await this.get(null, id);
    if (!['submitted','ambiguous','settled','failed'].includes(record.state)) throw new Error(`${p}_STATE_NOT_SETTLEABLE`);
    const verified = requireVerifiedEvidence(await this.verifySettlementEvidence(evidence, structuredClone(record)), { amountMinor: record.amountMinor, currency: record.currency }, `${p}_EVIDENCE_INVALID`);
    if (typeof verified.providerReference !== 'string' || !verified.providerReference) throw new Error(`${p}_EVIDENCE_INVALID`);
    if (record.providerReference && verified.providerReference !== record.providerReference) throw new Error(`${p}_EVIDENCE_INVALID`);
    if (!['settled','failed'].includes(verified.outcome)) throw new Error(`${p}_EVIDENCE_INVALID`);
    if (record.state === 'settled' || record.state === 'failed') {
      if (record.evidenceReference !== verified.evidenceReference || record.state !== verified.outcome) throw new Error(`${p}_EVIDENCE_CONFLICT`);
      return record;
    }
    const holdId = `${this.scope}:${id}`;
    if (verified.outcome === 'settled') await this.ledger.settleReservation({ transferId: holdId, settlementAccountId: this.settlementAccountId, journalReference: `${this.scope}-settled:${id}` });
    else await this.ledger.release({ transferId: holdId });
    return this.records.transact(async tx => {
      const current = tx[this.collection].get(id);
      if (!current.providerReference) current.providerReference = verified.providerReference;
      transition(current, OUTBOUND_TRANSITIONS, verified.outcome, `${p}_TRANSITION_INVALID`, this.clock);
      current.evidenceReference = verified.evidenceReference;
      if (verified.outcome === 'failed') current.lastErrorCode = typeof verified.reasonCode === 'string' ? verified.reasonCode.slice(0, 64) : 'INSTITUTION_REPORTED_FAILURE';
      return structuredClone(current);
    });
  }

  async cancel(ownerId, id) {
    const p = this.codePrefix;
    return this.records.transact(async tx => {
      const current = tx[this.collection].get(id);
      if (!current || current.ownerId !== ownerId) throw new Error(`${p}_NOT_FOUND`);
      if (current.state === 'canceled') return structuredClone(current);
      if (current.state !== 'created') throw new Error(`${p}_CANCEL_ONLY_BEFORE_SUBMISSION`);
      transition(current, OUTBOUND_TRANSITIONS, 'canceled', `${p}_TRANSITION_INVALID`, this.clock);
      return structuredClone(current);
    });
  }

  get(ownerId, id) { return getOwned(this.records, this.collection, ownerId, id, `${this.codePrefix}_NOT_FOUND`); }
}
