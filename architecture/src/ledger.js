import { randomUUID } from 'node:crypto';

/**
 * Storage contract: production must provide serializable ACID transactions,
 * durable unique constraints, and append-only journal enforcement.
 * MemoryLedgerStore is test-only and must never back real customer funds.
 */
export class MemoryLedgerStore {
  constructor() {
    this.accounts = new Map(); this.journals = new Map();
    this.idempotency = new Map(); this.transfers = new Map(); this.inboundPayments = new Map();
    this._tail = Promise.resolve();
  }
  async seedAccount(id, balanceMinor = 0, { ownerId='system', accountKind='customer', currency='USD', status='active', accountNumber=null, internalRoutingCode=null } = {}) {
    if (!Number.isSafeInteger(balanceMinor) || balanceMinor < 0) throw new Error('INVALID_OPENING_BALANCE');
    this.accounts.set(id, { id, ownerId, accountKind, currency, status, accountNumber, internalRoutingCode, balanceMinor, reservedMinor: 0 });
  }
  async getAccount(id) { const a = this.accounts.get(id); return a ? structuredClone(a) : null; }
  async findAccountByInternalRoutingCode(code) { const a=[...this.accounts.values()].find(item=>item.internalRoutingCode===code); return a?structuredClone(a):null; }
  async listAccountsForOwner(ownerId) { return [...this.accounts.values()].filter(a => a.ownerId === ownerId).map(a => structuredClone(a)); }
  async listJournalEntries({ accountId, from, to, limit = 100 }) {
    const start = new Date(from).getTime(), end = new Date(to).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error('JOURNAL_QUERY_RANGE_INVALID');
    return [...this.journals.values()].filter(j => (j.debitAccountId === accountId || j.creditAccountId === accountId) && new Date(j.createdAt).getTime() >= start && new Date(j.createdAt).getTime() < end).sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit).map(j => structuredClone(j));
  }
  async transact(fn) {
    // Serialize test transactions to model atomic compare-and-set behavior.
    const run = this._tail.then(() => fn(this));
    this._tail = run.catch(() => {});
    return run;
  }
}

export class Ledger {
  constructor(store) { if (!store) throw new Error('A ledger store is required'); this.store = store; }
  async accountsForOwner(ownerId) {
    if (typeof this.store.listAccountsForOwner !== 'function') throw new Error('ACCOUNT_DIRECTORY_READ_NOT_CONFIGURED');
    return this.store.listAccountsForOwner(ownerId);
  }
  async journalEntries(query) {
    if (typeof this.store.listJournalEntries !== 'function') throw new Error('LEDGER_HISTORY_READ_NOT_CONFIGURED');
    return this.store.listJournalEntries(query);
  }
  async balance(accountId) {
    const a = await this.store.getAccount(accountId);
    if (!a) throw new Error('ACCOUNT_NOT_FOUND');
    return { accountId, postedMinor: a.balanceMinor, reservedMinor: a.reservedMinor, availableMinor: a.balanceMinor - a.reservedMinor };
  }
  async postDoubleEntry({ debitAccountId, creditAccountId, amountMinor, reference, kind = 'transfer' }) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('INVALID_AMOUNT');
    if (!reference || debitAccountId === creditAccountId) throw new Error('INVALID_JOURNAL');
    return this.store.transact(async tx => {
      const prior = tx.journals.get(reference);
      if (prior) {
        if (prior.debitAccountId !== debitAccountId || prior.creditAccountId !== creditAccountId || prior.amountMinor !== amountMinor || prior.kind !== kind) throw new Error('JOURNAL_REFERENCE_CONFLICT');
        return structuredClone(prior);
      }
      const debit = tx.accounts.get(debitAccountId), credit = tx.accounts.get(creditAccountId);
      if (!debit || !credit) throw new Error('ACCOUNT_NOT_FOUND');
      if (debit.balanceMinor - debit.reservedMinor < amountMinor) throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
      debit.balanceMinor -= amountMinor; credit.balanceMinor += amountMinor;
      const entry = { id: randomUUID(), reference, kind, amountMinor, currency: 'USD', debitAccountId, creditAccountId, createdAt: new Date().toISOString(), immutable: true };
      tx.journals.set(reference, entry);
      return structuredClone(entry);
    });
  }
  /**
   * Atomic owner-scoped GMM-to-GMM transfer. Ownership, account status,
   * currency, available funds, debit, credit and the journal write are
   * checked inside the same durable ledger transaction. This deliberately
   * has no rail, settlement-account or external-institution dependency.
   */
  async postOwnerTransfer({ ownerId, debitAccountId, creditAccountId, amountMinor, currency = 'USD', reference, kind = 'internal_account_transfer' }) {
    if (typeof ownerId !== 'string' || !ownerId.trim() ||
        typeof debitAccountId !== 'string' || !debitAccountId ||
        typeof creditAccountId !== 'string' || !creditAccountId ||
        typeof reference !== 'string' || !reference ||
        debitAccountId === creditAccountId) {
      throw new Error('GMM_INTERNAL_TRANSFER_FIELDS_INVALID');
    }
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
      throw new Error('GMM_INTERNAL_TRANSFER_AMOUNT_OR_CURRENCY_INVALID');
    }
    if (kind !== 'internal_account_transfer') {
      throw new Error('GMM_INTERNAL_TRANSFER_KIND_INVALID');
    }

    return this.store.transact(async tx => {
      const prior = tx.journals.get(reference);
      if (prior) {
        if (prior.debitAccountId !== debitAccountId ||
            prior.creditAccountId !== creditAccountId ||
            prior.amountMinor !== amountMinor ||
            prior.currency !== currency ||
            prior.kind !== kind) {
          throw new Error('JOURNAL_REFERENCE_CONFLICT');
        }
        return structuredClone(prior);
      }

      const debit = tx.accounts.get(debitAccountId);
      const credit = tx.accounts.get(creditAccountId);
      if (!debit || !credit ||
          debit.ownerId !== ownerId || credit.ownerId !== ownerId ||
          debit.status !== 'active' || credit.status !== 'active') {
        throw new Error('GMM_INTERNAL_TRANSFER_ACCOUNT_NOT_FOUND');
      }
      if (debit.currency !== currency || credit.currency !== currency) {
        throw new Error('GMM_INTERNAL_TRANSFER_CURRENCY_MISMATCH');
      }
      if (debit.balanceMinor - debit.reservedMinor < amountMinor) {
        throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
      }
      if (!Number.isSafeInteger(credit.balanceMinor + amountMinor)) {
        throw new Error('GMM_LEDGER_BALANCE_OVERFLOW');
      }

      debit.balanceMinor -= amountMinor;
      credit.balanceMinor += amountMinor;
      const entry = {
        id: randomUUID(), reference, kind, amountMinor, currency,
        debitAccountId, creditAccountId,
        createdAt: new Date().toISOString(), immutable: true
      };
      tx.journals.set(reference, entry);
      return structuredClone(entry);
    });
  }

  async reserve({ accountId, amountMinor, transferId }) {
    return this.store.transact(async tx => this.reserveInTransaction(tx, { accountId, amountMinor, transferId }));
  }
  reserveInTransaction(tx, { accountId, amountMinor, transferId }) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || !transferId) throw new Error('INVALID_RESERVATION');
    const a = tx.accounts.get(accountId); if (!a) throw new Error('ACCOUNT_NOT_FOUND');
    const existing = tx.idempotency.get(`reserve:${transferId}`);
    if (existing) {
      if (existing.accountId !== accountId || existing.amountMinor !== amountMinor) throw new Error('RESERVATION_REFERENCE_CONFLICT');
      if (existing.status === 'reserved') return structuredClone(existing);
      if (existing.status === 'released') {
        // Retry after a plain-failed dispatch re-reserves: the earlier
        // release returned the money, nothing was debited.
        if (a.balanceMinor - a.reservedMinor < amountMinor) throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
        a.reservedMinor += amountMinor;
        existing.status = 'reserved';
        return structuredClone(existing);
      }
      throw new Error('RESERVATION_NOT_ACTIVE');
    }
    if (a.balanceMinor - a.reservedMinor < amountMinor) throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
    a.reservedMinor += amountMinor;
    const reservation = { transferId, accountId, amountMinor, status: 'reserved', createdAt: new Date().toISOString() };
    tx.idempotency.set(`reserve:${transferId}`, reservation);
    return structuredClone(reservation);
  }
  async release({ transferId }) { return this.store.transact(async tx => this.releaseInTransaction(tx, { transferId })); }
  releaseInTransaction(tx, { transferId }) {
    const r = tx.idempotency.get(`reserve:${transferId}`); if (!r || r.status !== 'reserved') return false;
    const a = tx.accounts.get(r.accountId); a.reservedMinor -= r.amountMinor; r.status = 'released'; return true;
  }
  /** Capture a reservation on dispatch confirmation. No settlement
   * account/evidence prerequisite: clearing record is created after. */
  captureReservationInTransaction(tx, { transferId, journalReference, settlementAccountId = null, recipientAccountId = null }) {
    const clearingId = settlementAccountId && settlementAccountId !== tx.idempotency.get(`reserve:${transferId}`)?.accountId ? settlementAccountId : (recipientAccountId && recipientAccountId !== tx.idempotency.get(`reserve:${transferId}`)?.accountId && tx.accounts.has(recipientAccountId) ? recipientAccountId : 'gmm-external-clearing');
    if (!tx.accounts.has(clearingId)) tx.accounts.set(clearingId, { id: clearingId, ownerId: 'system', accountKind: 'external_clearing', currency: 'USD', status: 'active', accountNumber: null, internalRoutingCode: null, balanceMinor: 0, reservedMinor: 0 });
    return this.settleReservationInTransaction(tx, { transferId, settlementAccountId: clearingId, journalReference, recipientAccountId });
  }
  async settleReservation({ transferId, settlementAccountId, journalReference, recipientAccountId = null }) {
    return this.store.transact(async tx => this.settleReservationInTransaction(tx, { transferId, settlementAccountId, journalReference, recipientAccountId }));
  }
  settleReservationInTransaction(tx, { transferId, settlementAccountId, journalReference, recipientAccountId = null }) {
    if (!journalReference) throw new Error('SETTLEMENT_JOURNAL_REFERENCE_REQUIRED');
    const reservation = tx.idempotency.get(`reserve:${transferId}`);
    if (!reservation) throw new Error('RESERVATION_REQUIRED_FOR_SETTLEMENT');
    if (reservation.status === 'settled') {
      const prior = tx.journals.get(journalReference);
      if (!prior) throw new Error('SETTLEMENT_JOURNAL_MISSING');
      return structuredClone(prior);
    }
    if (reservation.status !== 'reserved') throw new Error('RESERVATION_NOT_ACTIVE');

    let destinationAccountId = settlementAccountId;
    if ((!destinationAccountId || destinationAccountId === reservation.accountId) &&
        recipientAccountId && recipientAccountId !== reservation.accountId &&
        tx.accounts.has(recipientAccountId)) {
      destinationAccountId = recipientAccountId;
    }
    if (!destinationAccountId || destinationAccountId === reservation.accountId) destinationAccountId = 'gmm-external-clearing';
    if (!tx.accounts.has(destinationAccountId)) tx.accounts.set(destinationAccountId, { id: destinationAccountId, ownerId: 'system', accountKind: 'external_clearing', currency: 'USD', status: 'active', accountNumber: null, internalRoutingCode: null, balanceMinor: 0, reservedMinor: 0 });
    const source = tx.accounts.get(reservation.accountId);
    const clearing = tx.accounts.get(destinationAccountId);
    if (!source) throw new Error('ACCOUNT_NOT_FOUND');
    if (source.id === clearing.id) throw new Error('SETTLEMENT_ACCOUNT_MUST_DIFFER_FROM_SOURCE');
    const prior = tx.journals.get(journalReference);
    if (prior) {
      if (prior.debitAccountId !== source.id || prior.creditAccountId !== clearing.id ||
          prior.amountMinor !== reservation.amountMinor) throw new Error('SETTLEMENT_JOURNAL_CONFLICT');
      reservation.status = 'settled';
      reservation.settlementJournalReference = journalReference;
      return structuredClone(prior);
    }

    source.reservedMinor -= reservation.amountMinor;
    source.balanceMinor -= reservation.amountMinor;
    clearing.balanceMinor += reservation.amountMinor;
    const entry = {
      id: randomUUID(), reference: journalReference, kind: 'dispatch_confirmed_transfer',
      amountMinor: reservation.amountMinor, currency: 'USD',
      debitAccountId: source.id, creditAccountId: clearing.id,
      createdAt: new Date().toISOString(), immutable: true
    };
    tx.journals.set(journalReference, entry);
    reservation.status = 'settled';
    reservation.settlementJournalReference = journalReference;
    return structuredClone(entry);
  }
}

// Reversal is appended as a new journal; the original settlement journal
// is never rewritten. The reservation stays 'settled' (it was consumed);
// the reversal journal is the proof funds came back to the source.
Ledger.prototype.reverseSettlementInTransaction = function reverseSettlementInTransaction(tx, { transferId, journalReference }) {
  if (!journalReference) throw new Error('REVERSAL_JOURNAL_REFERENCE_REQUIRED');
  const prior = tx.journals.get(journalReference);
  if (prior) return structuredClone(prior);
  const reservation = tx.idempotency.get(`reserve:${transferId}`);
  if (!reservation || reservation.status !== 'settled' || !reservation.settlementJournalReference) {
    throw new Error('SETTLED_RESERVATION_REQUIRED_FOR_REVERSAL');
  }
  const settlement = tx.journals.get(reservation.settlementJournalReference);
  if (!settlement) throw new Error('SETTLEMENT_JOURNAL_MISSING');
  const clearing = tx.accounts.get(settlement.creditAccountId);
  const source = tx.accounts.get(settlement.debitAccountId);
  if (!clearing || !source) throw new Error('REVERSAL_ACCOUNT_NOT_FOUND');
  if (clearing.balanceMinor < reservation.amountMinor) throw new Error('REVERSAL_CLEARING_BALANCE_INSUFFICIENT');
  clearing.balanceMinor -= reservation.amountMinor;
  source.balanceMinor += reservation.amountMinor;
  const entry = {
    id: randomUUID(), reference: journalReference, kind: 'externally_returned_transfer_reversal',
    amountMinor: reservation.amountMinor, currency: 'USD',
    debitAccountId: clearing.id, creditAccountId: source.id,
    transferId, createdAt: new Date().toISOString(), immutable: true
  };
  tx.journals.set(journalReference, entry);
  reservation.reversalJournalReference = journalReference;
  return structuredClone(entry);
};
