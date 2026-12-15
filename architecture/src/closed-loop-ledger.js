import { randomUUID } from 'node:crypto';

/**
 * Closed-loop double-entry ledger (video code, tweaked for Superwoman GMM).
 * Omnibus custody: OMNIBUS_CASH is an ASSET (debit increases), each customer
 * balance is a LIABILITY owed to the customer (credit increases). Outside
 * money enters/leaves only through bank/settlement rails mapped to the
 * omnibus account; book transfers need no external network call.
 * Append-only journals, balanced legs (debits = credits, zero-sum),
 * idempotency by journal reference, BIGINT minor units (safe integers),
 * pending (reserved/hold) vs posted balances.
 */
export const OMNIBUS_CASH_ACCOUNT_ID = 'gmm-omnibus-cash';
export const ACCOUNT_PURPOSES = Object.freeze({
  OMNIBUS_CASH: 'OMNIBUS_CASH', USER_AVAILABLE: 'USER_AVAILABLE', USER_HOLD: 'USER_HOLD',
});
const isAsset = a => a.accountKind === 'omnibus_cash' || a.accountKind === 'internal_clearing' || a.purpose === 'OMNIBUS_CASH';

export class ClosedLoopLedger {
  constructor(store) { if (!store) throw new Error('A ledger store is required'); this.store = store; }

  /** Balanced multi-leg journal. Legs: [{accountId, direction:'DEBIT'|'CREDIT', amountMinor, purpose}] */
  async postBalancedJournal({ reference, kind, legs }) {
    if (!reference || !Array.isArray(legs) || legs.length < 2) throw new Error('INVALID_JOURNAL');
    let debits = 0, credits = 0;
    for (const leg of legs) {
      if (!Number.isSafeInteger(leg.amountMinor) || leg.amountMinor <= 0) throw new Error('INVALID_AMOUNT');
      if (leg.direction === 'DEBIT') debits += leg.amountMinor;
      else if (leg.direction === 'CREDIT') credits += leg.amountMinor;
      else throw new Error('INVALID_JOURNAL_DIRECTION');
    }
    if (debits !== credits) throw new Error('JOURNAL_NOT_BALANCED');
    // Deterministic lock/apply order (sorted account ids) prevents deadlocks.
    const ordered = [...legs].sort((a, b) => String(a.accountId).localeCompare(String(b.accountId)));
    return this.store.transact(async tx => {
      const prior = tx.journals.get(reference);
      if (prior) {
        const same = prior.kind === kind && prior.amountMinor === debits &&
          JSON.stringify(prior.legs ?? []) === JSON.stringify(ordered);
        if (!same) throw new Error('JOURNAL_REFERENCE_CONFLICT');
        return structuredClone(prior);
      }
      for (const leg of ordered) {
        const a = tx.accounts.get(leg.accountId);
        if (!a) throw new Error('ACCOUNT_NOT_FOUND');
        const delta = isAsset(a)
          ? (leg.direction === 'DEBIT' ? leg.amountMinor : -leg.amountMinor)
          : (leg.direction === 'CREDIT' ? leg.amountMinor : -leg.amountMinor);
        if (a.balanceMinor + delta < 0) throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
        if (!isAsset(a) && leg.direction === 'DEBIT' && a.balanceMinor - a.reservedMinor < leg.amountMinor)
          throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
        a.balanceMinor += delta;
      }
      const debit = ordered.find(l => l.direction === 'DEBIT');
      const credit = ordered.find(l => l.direction === 'CREDIT');
      const entry = { id: randomUUID(), reference, kind, amountMinor: debits, currency: 'USD',
        debitAccountId: debit.accountId, creditAccountId: credit.accountId,
        legs: ordered, createdAt: new Date().toISOString(), immutable: true };
      tx.journals.set(reference, entry);
      return structuredClone(entry);
    });
  }

  /** Deposit settles: DEBIT OMNIBUS_CASH (ASSET), CREDIT USER_AVAILABLE (LIABILITY). */
  postDeposit({ accountId, amountMinor, reference, omnibusAccountId = OMNIBUS_CASH_ACCOUNT_ID }) {
    return this.postBalancedJournal({ reference, kind: 'deposit_settled', legs: [
      { accountId: omnibusAccountId, direction: 'DEBIT', amountMinor, purpose: 'OMNIBUS_CASH' },
      { accountId, direction: 'CREDIT', amountMinor, purpose: 'USER_AVAILABLE' },
    ]});
  }

  /** Book transfer between users: DEBIT sender, CREDIT recipient, no external call. */
  postBookTransfer({ fromAccountId, toAccountId, amountMinor, reference }) {
    if (fromAccountId === toAccountId) throw new Error('INVALID_JOURNAL');
    return this.postBalancedJournal({ reference, kind: 'book_transfer', legs: [
      { accountId: fromAccountId, direction: 'DEBIT', amountMinor, purpose: 'USER_AVAILABLE' },
      { accountId: toAccountId, direction: 'CREDIT', amountMinor, purpose: 'USER_AVAILABLE' },
    ]});
  }

  /** Withdrawal hold before bank payout: pending hold, money does not leave. */
  async placeWithdrawalHold({ accountId, amountMinor, transferId }) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || !transferId) throw new Error('INVALID_RESERVATION');
    return this.store.transact(async tx => {
      const a = tx.accounts.get(accountId); if (!a) throw new Error('ACCOUNT_NOT_FOUND');
      const existing = tx.idempotency.get(`reserve:${transferId}`);
      if (existing) {
        if (existing.accountId !== accountId || existing.amountMinor !== amountMinor) throw new Error('RESERVATION_REFERENCE_CONFLICT');
        return structuredClone(existing);
      }
      if (a.balanceMinor - a.reservedMinor < amountMinor) throw new Error('INSUFFICIENT_AVAILABLE_FUNDS');
      a.reservedMinor += amountMinor;
      const hold = { transferId, accountId, amountMinor, status: 'reserved', purpose: 'USER_HOLD', createdAt: new Date().toISOString() };
      tx.idempotency.set(`reserve:${transferId}`, hold);
      return structuredClone(hold);
    });
  }

  /** Bank confirms settlement: DEBIT USER_HOLD, CREDIT OMNIBUS_CASH. Only on real evidence. */
  async settleWithdrawal({ transferId, reference, omnibusAccountId = OMNIBUS_CASH_ACCOUNT_ID }) {
    return this.store.transact(async tx => {
      const r = tx.idempotency.get(`reserve:${transferId}`);
      if (!r) throw new Error('RESERVATION_NOT_FOUND');
      if (r.status === 'settled') return structuredClone(tx.journals.get(r.settlementJournalReference));
      if (r.status !== 'reserved') throw new Error('RESERVATION_NOT_SETTLEABLE');
      const user = tx.accounts.get(r.accountId), omnibus = tx.accounts.get(omnibusAccountId);
      if (!user || !omnibus) throw new Error('ACCOUNT_NOT_FOUND');
      if (user.reservedMinor < r.amountMinor || user.balanceMinor < r.amountMinor || omnibus.balanceMinor < r.amountMinor)
        throw new Error('RESERVATION_LEDGER_INVARIANT_BROKEN');
      user.reservedMinor -= r.amountMinor; user.balanceMinor -= r.amountMinor; omnibus.balanceMinor -= r.amountMinor;
      const entry = { id: randomUUID(), reference, kind: 'withdrawal_settled', amountMinor: r.amountMinor, currency: 'USD',
        debitAccountId: r.accountId, creditAccountId: omnibusAccountId,
        legs: [
          { accountId: r.accountId, direction: 'DEBIT', amountMinor: r.amountMinor, purpose: 'USER_HOLD' },
          { accountId: omnibusAccountId, direction: 'CREDIT', amountMinor: r.amountMinor, purpose: 'OMNIBUS_CASH' },
        ].sort((a, b) => String(a.accountId).localeCompare(String(b.accountId))),
        createdAt: new Date().toISOString(), immutable: true };
      tx.journals.set(reference, entry);
      r.status = 'settled'; r.settlementJournalReference = reference;
      return structuredClone(entry);
    });
  }

  /**
   * Daily invariant: SUM(USER_AVAILABLE + USER_HOLD) across customer
   * LIABILITY accounts must equal OMNIBUS_CASH. Posted balance already
   * includes holds, so liability total = sum(posted) for customer accounts.
   */
  async dailyInvariantCheck({ omnibusAccountId = OMNIBUS_CASH_ACCOUNT_ID } = {}) {
    return this.store.transact(async tx => {
      const omnibus = tx.accounts.get(omnibusAccountId);
      if (!omnibus) throw new Error('OMNIBUS_ACCOUNT_NOT_FOUND');
      let liabilityMinor = 0, holdMinor = 0;
      for (const a of tx.accounts.values()) {
        if (isAsset(a)) continue;
        liabilityMinor += a.balanceMinor; holdMinor += a.reservedMinor;
      }
      return Object.freeze({ ok: liabilityMinor === omnibus.balanceMinor,
        omnibusCashMinor: omnibus.balanceMinor, liabilityMinor, holdMinor,
        availableMinor: liabilityMinor - holdMinor, checkedAt: new Date().toISOString() });
    });
  }
}
