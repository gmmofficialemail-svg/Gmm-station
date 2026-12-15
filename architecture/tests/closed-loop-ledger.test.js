import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore } from '../src/ledger.js';
import { ClosedLoopLedger, OMNIBUS_CASH_ACCOUNT_ID } from '../src/closed-loop-ledger.js';

async function setup() {
  const store = new MemoryLedgerStore();
  await store.seedAccount(OMNIBUS_CASH_ACCOUNT_ID, 0, { ownerId: 'superwoman-owner', accountKind: 'omnibus_cash' });
  await store.seedAccount('user-a', 0, { ownerId: 'superwoman-owner' });
  await store.seedAccount('user-b', 0, { ownerId: 'superwoman-owner' });
  return { store, ledger: new ClosedLoopLedger(store) };
}

test('deposit, book transfer, withdrawal hold/settle, invariant', async () => {
  const { store, ledger } = await setup();
  await ledger.postDeposit({ accountId: 'user-a', amountMinor: 10000, reference: 'dep-1' });
  await ledger.postDeposit({ accountId: 'user-a', amountMinor: 10000, reference: 'dep-1' }); // idempotent
  assert.equal((await store.getAccount('user-a')).balanceMinor, 10000);
  assert.equal((await store.getAccount(OMNIBUS_CASH_ACCOUNT_ID)).balanceMinor, 10000);

  await ledger.postBookTransfer({ fromAccountId: 'user-a', toAccountId: 'user-b', amountMinor: 2500, reference: 'book-1' });
  assert.equal((await store.getAccount('user-a')).balanceMinor, 7500);
  assert.equal((await store.getAccount('user-b')).balanceMinor, 2500);

  await ledger.placeWithdrawalHold({ accountId: 'user-a', amountMinor: 4000, transferId: 'wd-1' });
  let a = await store.getAccount('user-a');
  assert.equal(a.balanceMinor, 7500); assert.equal(a.reservedMinor, 4000); // pending, not posted out
  let inv = await ledger.dailyInvariantCheck();
  assert.equal(inv.ok, true); assert.equal(inv.holdMinor, 4000);

  await ledger.settleWithdrawal({ transferId: 'wd-1', reference: 'wd-1-settled' });
  await ledger.settleWithdrawal({ transferId: 'wd-1', reference: 'wd-1-settled' }); // idempotent
  a = await store.getAccount('user-a');
  assert.equal(a.balanceMinor, 3500); assert.equal(a.reservedMinor, 0);
  assert.equal((await store.getAccount(OMNIBUS_CASH_ACCOUNT_ID)).balanceMinor, 6000);
  inv = await ledger.dailyInvariantCheck();
  assert.equal(inv.ok, true); assert.equal(inv.liabilityMinor, 6000);
});

test('unbalanced journal and overdraft rejected, nothing posts', async () => {
  const { store, ledger } = await setup();
  await assert.rejects(() => ledger.postBalancedJournal({ reference: 'x', kind: 'bad', legs: [
    { accountId: OMNIBUS_CASH_ACCOUNT_ID, direction: 'DEBIT', amountMinor: 100 },
    { accountId: 'user-a', direction: 'CREDIT', amountMinor: 99 },
  ]}), /JOURNAL_NOT_BALANCED/);
  await assert.rejects(() => ledger.postBookTransfer(
    { fromAccountId: 'user-a', toAccountId: 'user-b', amountMinor: 1, reference: 'book-x' }),
    /INSUFFICIENT_AVAILABLE_FUNDS/);
  assert.equal((await store.getAccount('user-a')).balanceMinor, 0);
});
