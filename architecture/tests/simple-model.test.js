import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { GmmCapabilityEngine } from '../src/capability-engine.js';
import { stationCycleState, allStationCycles, configureUsedOnly, EMPTY_SLOT_ARCHITECTURES } from '../src/simple-model.js';

function engine(opts = {}) {
  const store = new MemoryLedgerStore();
  return new GmmCapabilityEngine({ ledger: new Ledger(store), store, ...opts });
}
const evidence = b => ({ verified: true, evidenceReference: 'ev-simple-1', ...b });
const epoch = new Date('2026-12-23T00:00:00Z');

test('90/90 cycle: 90 collecting, 90 resting, repeats, all 15 stations', () => {
  assert.equal(stationCycleState({ stationId: 1, at: new Date(epoch.getTime() + 0), epoch }).phase, 'collecting');
  assert.equal(stationCycleState({ stationId: 1, at: new Date(epoch.getTime() + 89 * 60000), epoch }).phase, 'collecting');
  const rest = stationCycleState({ stationId: 1, at: new Date(epoch.getTime() + 90 * 60000), epoch });
  assert.equal(rest.phase, 'resting'); assert.equal(rest.minutesUntilNextPhase, 90);
  assert.equal(stationCycleState({ stationId: 1, at: new Date(epoch.getTime() + 179 * 60000), epoch }).phase, 'resting');
  const next = stationCycleState({ stationId: 1, at: new Date(epoch.getTime() + 180 * 60000), epoch });
  assert.equal(next.phase, 'collecting'); assert.equal(next.cycleIndex, 1);
  assert.equal(allStationCycles({ at: epoch, epoch }).length, 15);
});

test('collect -> ledger/account holds until Superwoman chooses; credit on evidence', async () => {
  const e = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'simple-acct-01' });
  const held = await e.collectFromStation({
    stationId: 1, accountId: a.accountId, amountMinor: 5000, reference: 'collect-1',
    at: new Date(epoch.getTime() + 10 * 60000), epoch, idempotencyKey: 'collect-key-01',
  });
  assert.equal(held.collectedDuringPhase, 'collecting');
  assert.equal(held.givenTo, 'ledger_account');
  assert.match(held.holdState, /until_superwoman_sends_or_chooses/);
  assert.equal(held.credited, false); // no invented income
  assert.equal((await e.balance(a.accountId)).postedMinor, 0);
  const credited = await e.collectFromStation({
    stationId: 2, accountId: a.accountId, amountMinor: 7000, reference: 'collect-2',
    evidence: evidence({ stationId: 2, amountMinor: 7000, reference: 'collect-2' }),
    at: new Date(epoch.getTime() + 20 * 60000), epoch, idempotencyKey: 'collect-key-02',
  });
  assert.equal(credited.credited, true); assert.equal(credited.spendable, true);
  assert.equal(credited.holdState, 'held_in_ledger_account_until_superwoman_sends_or_chooses');
  assert.equal((await e.balance(a.accountId)).availableMinor, 7000);
});

test('configure only used-for-empty-slots; unused architectures never block', () => {
  const used = [...new Set(Object.values(EMPTY_SLOT_ARCHITECTURES).flat())];
  const audit = configureUsedOnly({ configuredArchitectures: used });
  assert.equal(audit.transfer_blocked_by_configuration, false);
  assert.equal(audit.unused_block_transfer, false);
  assert.ok(audit.unused_architectures.length > 0);
  assert.ok(used.length < 31);
  const none = configureUsedOnly({ configuredArchitectures: [] });
  assert.deepEqual([...none.missing_used_architectures].sort(), [...used].sort());
  assert.ok(!none.missing_used_architectures.some(id => audit.unused_architectures.includes(id)));
});

test('Superwoman transfer: one simple path, unused architectures do not block', async () => {
  const e = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'simple-acct-02' });
  const b = await e.openAccount({ ownerId: 'lilith', accountKind: 'savings', idempotencyKey: 'simple-acct-03' });
  await e.collectFromStation({
    stationId: 3, accountId: a.accountId, amountMinor: 10000, reference: 'collect-3',
    evidence: evidence({ stationId: 3, amountMinor: 10000, reference: 'collect-3' }),
    at: epoch, epoch, idempotencyKey: 'collect-key-03',
  });
  // Deliberately configure nothing: transfer path itself is not gated by
  // unused architectures or identity-crisis checks.
  const done = await e.superwomanTransfer({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 2500,
    destination: { kind: 'gmm_internal', internalRoutingCode: b.internalRoutingCode },
    consentReference: 'superwoman-decision-1', idempotencyKey: 'transfer-key-01',
  });
  assert.equal(done.delivered, true);
  assert.equal(done.decision, 'superwoman_sends_when_she_wants');
  assert.equal(done.paymentProcessor, 'gmm_inside_architecture_02');
  assert.equal(done.outDoor, 'already_a_capability');
  assert.equal(done.unusedArchitecturesBlockTransfer, false);
  assert.equal(done.receipt.stamped, 'last_after_reconciliation');
  assert.equal((await e.balance(b.accountId)).postedMinor, 2500);
});

test('external transfer truthful: prepared without pathway, never fake delivered', async () => {
  const e = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'simple-acct-04' });
  await e.collectFromStation({
    stationId: 4, accountId: a.accountId, amountMinor: 3000, reference: 'collect-4',
    evidence: evidence({ stationId: 4, amountMinor: 3000, reference: 'collect-4' }),
    at: epoch, epoch, idempotencyKey: 'collect-key-04',
  });
  const r = await e.superwomanTransfer({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 1000,
    destination: { kind: 'external_bank', source: 'increase' },
    consentReference: 'superwoman-decision-2', idempotencyKey: 'transfer-key-02',
  });
  assert.equal(r.delivered, false); assert.equal(r.settlement_confirmed, false);
  assert.equal(r.state, 'prepared_awaiting_external_recognition');
});
