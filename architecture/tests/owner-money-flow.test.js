import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createOwnerMoneyFlow, RECORDED_OWNER_MONEY,
} from '../src/owner-money-flow.js';

const boundAnswer = send => ({
  status: 'delivered',
  provider_reference: 'WELCOME-EXT-2026-0001',
  evidence: {
    verified: true, status: 'delivered',
    provider_reference: 'WELCOME-EXT-2026-0001',
    evidence_reference: 'EXT-EVIDENCE-0001',
    transfer_id: send.sendId,
    amount_minor: send.amountMinor, currency: 'USD',
    destination_kind: send.destinationKind,
    recipient_reference: send.recipientReference,
  },
});

test('owner picture: exact recorded balances, plain', () => {
  const flow = createOwnerMoneyFlow();
  const pic = flow.getOwnerMoneyPicture();
  assert.equal(pic.status, 'ready');
  assert.equal(pic.welcomeMinor, 672484011);
  assert.equal(pic.welcome.amount, '$6,724,840.11');
  assert.equal(pic.gmmCheckingMinor, 50000);
  assert.equal(pic.gmmChecking.amount, '$500.00');
  assert.match(pic.gmmChecking.status, /pending_owner_choice/);
  assert.equal(pic.totalMinor, 672534011);
  assert.equal(pic.total, '$6,725,340.11');
  assert.equal(RECORDED_OWNER_MONEY.welcomeMinor +
    RECORDED_OWNER_MONEY.gmmCheckingMinor, RECORDED_OWNER_MONEY.totalMinor);
  assert.deepEqual([...pic.purposes], ['send_money', 'pay_bill']);
  assert.ok(pic.destinationKinds.includes('bill_payee'));
  assert.equal(pic.third_party_wired, false);
  assert.equal(pic.payment_processor, 'none');
  // Locked: no balances before unlock.
  const locked = flow.getOwnerMoneyPicture({ authenticated: false });
  assert.equal(locked.status, 'locked');
  assert.equal(locked.totalMinor, null);
});

test('prepare: one plain confirmation, nothing sent or taken', () => {
  const flow = createOwnerMoneyFlow();
  const ready = flow.prepareSend({
    amount: '350.00', purpose: 'send_money',
    destination: { kind: 'venmo', recipientReference: 'venmo:••1234' },
    idempotencyKey: 'owner-send-1',
  });
  assert.equal(ready.status, 'ready_to_confirm');
  assert.equal(ready.sent, false);
  assert.equal(ready.amountMinor, 35000);
  assert.equal(ready.amount, '$350.00');
  assert.equal(ready.debit, 'none');
  assert.match(ready.message, /Confirm once/);
  // Same key + same send: same prepared send, no duplicate.
  const again = flow.prepareSend({
    amountMinor: 35000,
    destination: { kind: 'venmo', recipientReference: 'venmo:••1234' },
    idempotencyKey: 'owner-send-1',
  });
  assert.equal(again.sendId, ready.sendId);
  // Invalid input is plain not_sent with the exact reason.
  assert.equal(flow.prepareSend({ amountMinor: 0,
    destination: { kind: 'venmo', recipientReference: 'x' } }).reason,
    'amount_invalid');
  assert.equal(flow.prepareSend({ amountMinor: 100,
    destination: { kind: 'venmo' } }).reason,
    'destination_recipient_missing');
  assert.equal(flow.prepareSend({ amountMinor: 100,
    destination: { kind: 'paypal', recipientReference: 'x' } }).reason,
    'destination_kind_not_supported');
  const tooMuch = flow.prepareSend({
    amountMinor: RECORDED_OWNER_MONEY.totalMinor + 1,
    destination: { kind: 'bank', recipientReference: 'acct-1' } });
  assert.equal(tooMuch.status, 'not_sent');
  assert.equal(tooMuch.reason, 'amount_exceeds_recorded_balance');
  assert.equal(tooMuch.reservation, 'released');
  assert.equal(tooMuch.debit, 'none');
});

test('confirm once: bound evidence => sent, dispatch exactly once', async () => {
  let dispatches = 0;
  const flow = createOwnerMoneyFlow({
    dispatch: async instruction => {
      dispatches++;
      return boundAnswer(instruction);
    },
    verifyEvidence: async () => ({ verified: true }),
  });
  const ready = flow.prepareSend({
    amountMinor: 25000, purpose: 'pay_bill',
    destination: { kind: 'bill_payee', recipientReference: 'electric-company' },
  });
  assert.equal(ready.purpose, 'pay_bill');
  const [first, second] = await Promise.all([
    flow.confirmSendOnce(ready), flow.confirmSendOnce(ready.sendId)]);
  const third = await flow.confirmSendOnce(ready.sendId);
  assert.equal(dispatches, 1);
  assert.equal(first.status, 'sent');
  assert.equal(first.sent, true);
  assert.equal(first.externalReference, 'WELCOME-EXT-2026-0001');
  assert.equal(second, first);
  assert.equal(third, first);
});

test('confirm with no dispatch wired: not_sent, exact reason, no debit', async () => {
  const flow = createOwnerMoneyFlow();
  const ready = flow.prepareSend({
    amountMinor: 10000,
    destination: { kind: 'bank', recipientReference: '123456789' },
  });
  assert.equal(ready.recipient, '••6789'); // never echo full account
  const result = await flow.confirmSendOnce(ready);
  assert.equal(result.status, 'not_sent');
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'no_dispatch_pathway_wired');
  assert.equal(result.reservation, 'released');
  assert.equal(result.debit, 'none');
  assert.equal(result.externalReference, null);
  // Confirming something never prepared is also plain not_sent.
  assert.equal((await flow.confirmSendOnce('nope')).reason, 'send_not_prepared');
});

test('internal GMM-EXEC reference is not proof: not_sent', async () => {
  const flow = createOwnerMoneyFlow({
    dispatch: async () => ({
      status: 'delivered', provider_reference: 'GMM-EXEC-1234',
      evidence: { verified: true, status: 'delivered' },
    }),
    verifyEvidence: async () => ({ verified: true }),
  });
  const ready = flow.prepareSend({
    amountMinor: 35000,
    destination: { kind: 'venmo', recipientReference: 'venmo:••1234' },
  });
  const result = await flow.confirmSendOnce(ready);
  assert.equal(result.status, 'not_sent');
  assert.equal(result.sent, false);
  assert.equal(result.reason, 'internal_reference_is_not_external_proof');
  assert.equal(result.reservation, 'released');
  assert.equal(result.debit, 'none');
});

test('explicit rejection => not_sent exact reason; throw/unbound => outcome_unknown', async () => {
  const rejected = createOwnerMoneyFlow({
    dispatch: async () => ({ status: 'failed',
      reason: 'venmo_delivery_door_not_configured' }),
  });
  const r1 = rejected.prepareSend({ amountMinor: 500,
    destination: { kind: 'venmo', recipientReference: 'someone' } });
  const out1 = await rejected.confirmSendOnce(r1);
  assert.equal(out1.status, 'not_sent');
  assert.equal(out1.reason, 'venmo_delivery_door_not_configured');
  assert.equal(out1.reservation, 'released');

  const throwing = createOwnerMoneyFlow({
    dispatch: async () => { throw new Error('socket timeout'); },
  });
  const r2 = throwing.prepareSend({ amountMinor: 500,
    destination: { kind: 'bank', recipientReference: 'acct-9' } });
  const out2 = await throwing.confirmSendOnce(r2);
  assert.equal(out2.status, 'outcome_unknown');
  assert.equal(out2.reservation, 'held_until_bound_evidence');
  assert.match(out2.message, /Do not send again/);

  // Delivered claim with evidence bound to a different amount: never sent.
  const unbound = createOwnerMoneyFlow({
    dispatch: async instruction => {
      const answer = boundAnswer(instruction);
      answer.evidence.amount_minor = instruction.amountMinor + 1;
      return answer;
    },
    verifyEvidence: async () => ({ verified: true }),
  });
  const r3 = unbound.prepareSend({ amountMinor: 500,
    destination: { kind: 'bank', recipientReference: 'acct-9' } });
  const out3 = await unbound.confirmSendOnce(r3);
  assert.equal(out3.status, 'outcome_unknown');
  assert.equal(out3.reason, 'external_evidence_amount_mismatch');

  // No verifier wired: a delivered claim alone never reads as sent.
  const noVerifier = createOwnerMoneyFlow({
    dispatch: async instruction => boundAnswer(instruction),
  });
  const r4 = noVerifier.prepareSend({ amountMinor: 500,
    destination: { kind: 'bank', recipientReference: 'acct-9' } });
  const out4 = await noVerifier.confirmSendOnce(r4);
  assert.equal(out4.status, 'outcome_unknown');
  assert.equal(out4.reason, 'evidence_verifier_not_wired');
});

test('all three outgoing rails connected to destinations, bound evidence only', async () => {
  for (const [rail, kind, recipient] of [
    ['gmm', 'venmo', 'venmo:••1234'],
    ['superwoman', 'bank', 'bank:••5678'],
    ['welcome', 'bill_payee', 'Electric bill'],
  ]) {
    const seen = [];
    const flow = createOwnerMoneyFlow({
      dispatch: async instruction => { seen.push(instruction); return boundAnswer(instruction); },
      verifyEvidence: async () => true,
    });
    const pic = flow.getOwnerMoneyPicture();
    assert.deepEqual(pic.railDetails.map(r => r.id), ['gmm', 'superwoman', 'welcome']);
    assert.ok(pic.railDetails.every(r =>
      r.connectedToDestinations.includes(kind) && r.destinationOnly === true &&
      r.dispatchWired === true));
    const ready = flow.prepareSend({ amountMinor: 35000, rail,
      purpose: kind === 'bill_payee' ? 'pay_bill' : 'send_money',
      destination: { kind, recipientReference: recipient } });
    assert.equal(ready.status, 'ready_to_confirm');
    assert.equal(ready.rail, rail);
    assert.deepEqual([...ready.route], ['gmm', 'superwoman', 'welcome', kind]);
    const result = await flow.confirmSendOnce(ready.sendId);
    assert.equal(result.status, 'sent', rail);
    assert.equal(result.rail, rail);
    assert.deepEqual([...result.route], ['gmm', 'superwoman', 'welcome', kind]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].rail, rail);
    assert.deepEqual([...seen[0].route], ['gmm', 'superwoman', 'welcome', kind]);
    assert.equal(seen[0].destination_only, true);
  }
  // No dispatch wired: every rail answers plain not_sent, exact reason.
  for (const rail of ['gmm', 'superwoman', 'welcome']) {
    const flow = createOwnerMoneyFlow();
    const ready = flow.prepareSend({ amountMinor: 100, rail,
      destination: { kind: 'venmo', recipientReference: 'venmo:••1234' } });
    const result = await flow.confirmSendOnce(ready.sendId);
    assert.equal(result.status, 'not_sent', rail);
    assert.equal(result.reason, 'no_dispatch_pathway_wired');
    assert.equal(result.rail, rail);
    assert.deepEqual([...result.route], ['gmm', 'superwoman', 'welcome', 'venmo']);
    assert.equal(result.debit, 'none');
  }
  // Unknown rail: plain not_sent, nothing moved.
  const bad = createOwnerMoneyFlow().prepareSend({ amountMinor: 100, rail: 'paypal',
    destination: { kind: 'venmo', recipientReference: 'venmo:••1234' } });
  assert.equal(bad.status, 'not_sent');
  assert.equal(bad.reason, 'rail_not_supported');
});
