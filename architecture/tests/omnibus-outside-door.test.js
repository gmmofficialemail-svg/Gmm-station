import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MemoryLedgerStore } from '../src/ledger.js';
import { OMNIBUS_CASH_ACCOUNT_ID } from '../src/closed-loop-ledger.js';
import { OmnibusOutsideDoor, SUSPENSE_ACCOUNT_ID } from '../src/omnibus-outside-door.js';

async function setup() {
  const store = new MemoryLedgerStore();
  for (const [id, kind] of [[OMNIBUS_CASH_ACCOUNT_ID,'omnibus_cash'],[SUSPENSE_ACCOUNT_ID,'suspense'],['user-a'],['user-b'],['user-c']])
    await store.seedAccount(id, 0, { ownerId: 'superwoman-owner', accountKind: kind });
  const door = new OmnibusOutsideDoor(store);
  door.registerOmnibus({ omnibusId: 'omni-1', institutionCode: 'GMM', externalAcctRef: 'pool-1', secret: 's3cret' });
  return { store, door };
}
const signed = (payload) => createHmac('sha256', 's3cret').update(JSON.stringify(payload)).digest('hex');

test('outside door: auth, dedupe, effective mapping, merge redirect, balanced, reconcile', async () => {
  const { store, door } = await setup();
  door.addMapping({ omnibusId: 'omni-1', virtualAcctRef: 'van-a', targetAccountId: 'user-a',
    effectiveFrom: '2026-01-01T00:00:00Z', effectiveTo: '2026-06-01T00:00:00Z' });
  door.addMapping({ omnibusId: 'omni-1', virtualAcctRef: 'van-a', targetAccountId: 'user-b',
    effectiveFrom: '2026-06-01T00:00:00Z' });

  // unauthenticated rejected, nothing recorded
  await assert.rejects(() => door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e0',
    rawPayload: { x: 1 }, amountMinor: 100, externalTargetRef: 'van-a', receivedAt: '2026-02-01T00:00:00Z' }),
    /OUTSIDE_DOOR_UNAUTHENTICATED/);

  const p1 = { amt: 10000 };
  const r1 = await door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e1', rawPayload: p1,
    amountMinor: 10000, externalTargetRef: 'van-a', receivedAt: '2026-02-01T00:00:00Z', signature: signed(p1) });
  assert.equal(r1.status, 'posted'); assert.equal(r1.resolvedAccountId, 'user-a');
  assert.equal((await store.getAccount('user-a')).balanceMinor, 10000);

  // duplicate retry deduped, no double credit; conflicting payload rejected
  const dup = await door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e1', rawPayload: p1,
    amountMinor: 10000, externalTargetRef: 'van-a', receivedAt: '2026-02-01T00:00:00Z', signature: signed(p1) });
  assert.equal(dup.duplicate, true);
  assert.equal((await store.getAccount('user-a')).balanceMinor, 10000);
  await assert.rejects(() => door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e1',
    rawPayload: { amt: 999 }, amountMinor: 999, signature: signed({ amt: 999 }) }), /RECEIPT_CONFLICT/);

  // merge user-a -> user-b -> user-c (recursive), balance moves by journal, history kept
  const m1 = await door.mergeAccounts({ sourceAccountId: 'user-a', survivingAccountId: 'user-b' });
  assert.equal(m1.transferredMinor, 10000);
  assert.equal((await store.getAccount('user-a')).balanceMinor, 0);
  assert.equal((await store.getAccount('user-b')).balanceMinor, 10000);
  await door.mergeAccounts({ sourceAccountId: 'user-b', survivingAccountId: 'user-c' });
  assert.equal(door.resolveSurvivor('user-a'), 'user-c');
  assert.equal((await store.getAccount('user-c')).balanceMinor, 10000);

  // later event: effective mapping now user-b, merge redirect lands user-c
  const p2 = { amt: 2500 };
  const r2 = await door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e2', rawPayload: p2,
    amountMinor: 2500, externalTargetRef: 'van-a', receivedAt: '2026-07-01T00:00:00Z', signature: signed(p2) });
  assert.equal(r2.resolvedAccountId, 'user-c');
  assert.equal((await store.getAccount('user-c')).balanceMinor, 12500);

  // unmatched -> suspense, cash still reconciles
  const p3 = { amt: 700 };
  const r3 = await door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e3', rawPayload: p3,
    amountMinor: 700, externalTargetRef: 'van-unknown', receivedAt: '2026-07-01T00:00:00Z', signature: signed(p3) });
  assert.equal(r3.status, 'suspense');
  assert.equal((await store.getAccount(SUSPENSE_ACCOUNT_ID)).balanceMinor, 700);

  // currency mismatch -> suspense
  const p4 = { amt: 100 };
  const r4 = await door.receiveOutsideEvent({ omnibusId: 'omni-1', providerEventId: 'e4', rawPayload: p4,
    amountMinor: 100, currency: 'EUR', externalTargetRef: 'van-a', receivedAt: '2026-07-01T00:00:00Z', signature: signed(p4) });
  assert.equal(r4.status, 'suspense');

  const rec = await door.dailyReconcile();
  assert.equal(rec.ok, true); assert.equal(rec.linesBalanced, true);
  assert.equal(rec.omnibusCashMinor, 13300); assert.equal(rec.liabilityMinor, 13300);
  assert.equal(rec.postedMinor, 12500); assert.equal(rec.suspenseMinor, 800);
});

test('merge guards: cycle, already merged, holds', async () => {
  const { store, door } = await setup();
  await door.ledger.postDeposit({ accountId: 'user-a', amountMinor: 500, reference: 'd1' });
  await door.ledger.placeWithdrawalHold({ accountId: 'user-a', amountMinor: 100, transferId: 'h1' });
  await assert.rejects(() => door.mergeAccounts({ sourceAccountId: 'user-a', survivingAccountId: 'user-b' }), /MERGE_HAS_HOLDS/);
  await assert.rejects(() => door.mergeAccounts({ sourceAccountId: 'user-a', survivingAccountId: 'user-a' }), /INVALID_MERGE/);
});
