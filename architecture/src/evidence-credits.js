import { randomUUID } from 'node:crypto';
import { idempotentCreate, getOwned, findRecord, requireIdempotencyKey, requireUsdAmount, requireVerifiedEvidence, transition } from './capability-records.js';

/**
 * Shared evidence-gated inbound crediting used by check deposits and lockbox
 * (mailed) payments. Same rule as inbound-payments.js: an intent stays
 * pending until an injected verifier confirms the real item; the owner can
 * never self-assert evidence. Posting is one balanced journal from a funded
 * GMM internal-clearing account.
 */
export const INBOUND_TRANSITIONS = Object.freeze({ pending_evidence: ['posted','rejected'], posted: [], rejected: [] });

export class GmmEvidenceCreditEngine {
  constructor({ records, collection, scope, codePrefix, accountStore, ledger, clearingAccountId = null, verifyEvidence = null, clock = () => new Date() }) {
    if (!records || typeof records.transact !== 'function' || !records[collection]) throw new Error(`${codePrefix}_RECORD_STORE_REQUIRED`);
    if (!accountStore || typeof accountStore.getAccount !== 'function') throw new Error(`${codePrefix}_ACCOUNT_STORE_REQUIRED`);
    if (!ledger || typeof ledger.postDoubleEntry !== 'function') throw new Error(`${codePrefix}_LEDGER_REQUIRED`);
    if (Boolean(clearingAccountId) !== Boolean(verifyEvidence)) throw new Error(`${codePrefix}_ACTIVATION_INPUTS_INCOMPLETE`);
    Object.assign(this, { records, collection, scope, codePrefix, accountStore, ledger, clearingAccountId, verifyEvidence, clock });
  }

  get activation() { return { evidence_verifier: this.verifyEvidence ? 'configured' : 'not_configured', clearing_account: this.clearingAccountId ? 'configured' : 'not_configured' }; }

  async createIntent({ ownerId, accountId, amountMinor, currency = 'USD', sourceReference, idempotencyKey, details = {}, fingerprintDetails }) {
    const p = this.codePrefix;
    if (!ownerId || !accountId || typeof sourceReference !== 'string' || sourceReference.length < 1 || sourceReference.length > 256) throw new Error(`${p}_FIELDS_REQUIRED`);
    requireIdempotencyKey(idempotencyKey, `${p}_IDEMPOTENCY_KEY_INVALID`);
    requireUsdAmount(amountMinor, currency, `${p}_AMOUNT_INVALID`);
    const account = await this.accountStore.getAccount(accountId);
    if (!account || account.ownerId !== ownerId || account.status !== 'active') throw new Error(`${p}_DESTINATION_ACCOUNT_INVALID`);
    const requestFingerprint = JSON.stringify({ ownerId, accountId, amountMinor, currency, sourceReference, fingerprintDetails: fingerprintDetails ?? details });
    const priorSource = await findRecord(this.records, this.collection, item => item.sourceReference === sourceReference);
    if (priorSource && priorSource.requestFingerprint !== requestFingerprint) throw new Error(`${p}_SOURCE_REFERENCE_CONFLICT`);
    if (priorSource) return priorSource;
    return idempotentCreate(this.records, {
      scope: this.scope, ownerId, idempotencyKey, requestFingerprint, collection: this.collection, conflictCode: `${p}_IDEMPOTENCY_CONFLICT`,
      build: () => {
        const now = this.clock().toISOString();
        return { id: randomUUID(), ownerId, accountId, amountMinor, currency, sourceReference, details: structuredClone(details), state: 'pending_evidence', requestFingerprint, evidenceReference: null, journalReference: null, rejectionCode: null, createdAt: now, updatedAt: now, history: [{ state: 'pending_evidence', at: now }] };
      }
    });
  }

  async applyVerifiedEvidence(id, evidence) {
    const p = this.codePrefix;
    if (!this.verifyEvidence) throw new Error(`${p}_EVIDENCE_NOT_CONFIGURED`);
    const record = await this.get(null, id);
    const verified = requireVerifiedEvidence(await this.verifyEvidence(evidence, structuredClone(record)), { sourceReference: record.sourceReference, amountMinor: record.amountMinor, currency: record.currency }, `${p}_EVIDENCE_INVALID`);
    const outcome = verified.outcome ?? 'credited';
    if (!['credited','rejected'].includes(outcome)) throw new Error(`${p}_EVIDENCE_INVALID`);
    const target = outcome === 'credited' ? 'posted' : 'rejected';
    if (record.state !== 'pending_evidence') {
      if (record.state !== target || record.evidenceReference !== verified.evidenceReference) throw new Error(`${p}_EVIDENCE_CONFLICT`);
      return record;
    }
    let journalReference = null;
    if (target === 'posted') {
      const clearing = await this.accountStore.getAccount(this.clearingAccountId);
      const destination = await this.accountStore.getAccount(record.accountId);
      if (!clearing || clearing.accountKind !== 'internal_clearing' || clearing.status !== 'active' || !destination || destination.ownerId !== record.ownerId || destination.status !== 'active') throw new Error(`${p}_LEDGER_ACCOUNT_INVALID`);
      try {
        const journal = await this.ledger.postDoubleEntry({ debitAccountId: this.clearingAccountId, creditAccountId: record.accountId, amountMinor: record.amountMinor, reference: `${this.scope}:${id}`, kind: `verified_${this.scope.replaceAll('-', '_')}` });
        journalReference = journal.reference;
      } catch (error) {
        if (error.message === 'INSUFFICIENT_AVAILABLE_FUNDS') throw new Error(`${p}_CLEARING_FUNDS_NOT_AVAILABLE`);
        throw error;
      }
    }
    return this.records.transact(async tx => {
      const current = tx[this.collection].get(id);
      if (current.state === target && current.evidenceReference === verified.evidenceReference) return structuredClone(current);
      transition(current, INBOUND_TRANSITIONS, target, `${p}_TRANSITION_INVALID`, this.clock);
      current.evidenceReference = verified.evidenceReference; current.journalReference = journalReference;
      if (target === 'rejected') current.rejectionCode = typeof verified.reasonCode === 'string' ? verified.reasonCode.slice(0, 64) : 'VERIFIED_REJECTION';
      return structuredClone(current);
    });
  }

  get(ownerId, id) { return getOwned(this.records, this.collection, ownerId, id, `${this.codePrefix}_NOT_FOUND`); }
}
