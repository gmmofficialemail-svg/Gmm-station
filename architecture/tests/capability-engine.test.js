import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryLedgerStore, Ledger } from '../src/ledger.js';
import { GmmCapabilityEngine, CAPABILITY_MAP, capabilityMapReport } from '../src/capability-engine.js';

function engine(opts = {}) {
  const store = new MemoryLedgerStore();
  const ledger = new Ledger(store);
  return { store, ledger, engine: new GmmCapabilityEngine({ ledger, store, ...opts }) };
}
const evidence = (binding) => ({ verified: true, evidenceReference: 'ev-test-1', ...binding });

test('capability map covers all 31 architectures as performed capabilities', () => {
  assert.equal(Object.keys(CAPABILITY_MAP).length, 31);
  assert.equal(capabilityMapReport().total, 31);
  for (const id of ['01','02','04','06','07','09','10','15','27','29','30','31']) {
    assert.ok(CAPABILITY_MAP[id].performedBy.length > 0, id);
  }
});

test('06/01: account creation, numbering, routing resolution, idempotency', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0001' });
  assert.match(a.accountNumber, /^\d{10}$/);
  assert.match(a.internalRoutingCode, /^GMM\d{8}$/);
  assert.equal(a.capability, 'performed_inside_gmm');
  assert.equal(a.external_recognition, 'not_claimed');
  const again = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0001' });
  assert.equal(again.accountId, a.accountId);
  assert.equal(e.resolveRoutingCode(a.internalRoutingCode).accountId, a.accountId);
});

test('15: station funding credits only on bound evidence, never invented', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0002' });
  const held = await e.fundFromStation({ stationId: 1, accountId: a.accountId, amountMinor: 5000, reference: 'st-1', idempotencyKey: 'fund-key-0001' });
  assert.equal(held.credited, false);
  assert.equal((await e.balance(a.accountId)).postedMinor, 0);
  const credited = await e.fundFromStation({
    stationId: 1, accountId: a.accountId, amountMinor: 5000, reference: 'st-1',
    evidence: evidence({ stationId: 1, amountMinor: 5000, reference: 'st-1' }),
    idempotencyKey: 'fund-key-0001',
  });
  assert.equal(credited.credited, true);
  assert.equal((await e.balance(a.accountId)).availableMinor, 5000);
});

test('04/26: sponsorship approval workflow, no self-approval, trust logic', async () => {
  const { engine: e } = engine();
  e.registerSponsor({ sponsorId: 'sp-1', programId: 'gmm', permissions: ['send'], requestedBy: 'builder' });
  assert.throws(() => e.approveSponsor({ sponsorId: 'sp-1', approvedBy: 'builder' }), /SELF_APPROVAL/);
  assert.equal(e.verifySponsorTrust({ sponsorId: 'sp-1', permission: 'send' }).trusted_inside_gmm, false);
  e.approveSponsor({ sponsorId: 'sp-1', approvedBy: 'lilith' });
  const trust = e.verifySponsorTrust({ sponsorId: 'sp-1', permission: 'send' });
  assert.equal(trust.trusted_inside_gmm, true);
  assert.equal(trust.external_recognition, 'not_claimed');
  assert.equal(e.verifySponsorTrust({ sponsorId: 'sp-1', permission: 'card' }).trusted_inside_gmm, false);
});

test('09/10/29: authorize+reserve, internal delivery settles, receipt last', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0003' });
  const b = await e.openAccount({ ownerId: 'lilith', accountKind: 'savings', idempotencyKey: 'acct-key-0004' });
  await e.fundFromStation({
    stationId: 2, accountId: a.accountId, amountMinor: 10000, reference: 'st-2',
    evidence: evidence({ stationId: 2, amountMinor: 10000, reference: 'st-2' }),
    idempotencyKey: 'fund-key-0002',
  });
  const intent = await e.authorizeSend({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 2500,
    consentReference: 'consent-1', idempotencyKey: 'send-key-0001',
  });
  assert.equal(intent.state, 'authorized_reserved');
  assert.equal((await e.balance(a.accountId)).availableMinor, 7500);
  const done = await e.executeSend({
    intentId: intent.intentId,
    destination: { kind: 'gmm_internal', internalRoutingCode: b.internalRoutingCode },
  });
  assert.equal(done.delivered, true);
  assert.equal(done.internal_delivered, true);
  assert.equal(done.delivered_external, false);
  assert.equal(done.settlement_confirmed_external, false);
  assert.equal(done.external_recognition, 'internal_delivery');
  assert.equal(done.receipt.stamped, 'last_after_reconciliation');
  assert.equal((await e.balance(b.accountId)).postedMinor, 2500);
  assert.equal((await e.balance(a.accountId)).postedMinor, 7500);
});

test('10/29/31: external send without pathway stays prepared, never faked', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0005' });
  await e.fundFromStation({
    stationId: 3, accountId: a.accountId, amountMinor: 3000, reference: 'st-3',
    evidence: evidence({ stationId: 3, amountMinor: 3000, reference: 'st-3' }),
    idempotencyKey: 'fund-key-0003',
  });
  const intent = await e.authorizeSend({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 100,
    consentReference: 'consent-2', idempotencyKey: 'send-key-0002',
  });
  const prepared = await e.executeSend({ intentId: intent.intentId, destination: { kind: 'external_bank' } });
  assert.equal(prepared.dispatched, false);
  assert.equal(prepared.delivered, false);
  assert.equal(prepared.internal_delivered, false);
  assert.equal(prepared.delivered_external, false);
  assert.equal(prepared.settlement_confirmed, false);
  assert.equal(prepared.capability, 'performed_inside_gmm');
  const cancelled = await e.cancelSend({ intentId: intent.intentId });
  assert.equal(cancelled.state, 'cancelled_released');
  assert.equal((await e.balance(a.accountId)).availableMinor, 3000);
});

test('10/29: external dispatch via wired pathway, settlement only on bound evidence', async () => {
  const pathway = { submit: async () => ({ providerReference: 'prov-123' }) }; // test double, labeled
  const { engine: e } = engine({ deliveryPathway: pathway });
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0006' });
  await e.fundFromStation({
    stationId: 4, accountId: a.accountId, amountMinor: 4000, reference: 'st-4',
    evidence: evidence({ stationId: 4, amountMinor: 4000, reference: 'st-4' }),
    idempotencyKey: 'fund-key-0004',
  });
  const intent = await e.authorizeSend({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 100,
    consentReference: 'consent-3', idempotencyKey: 'send-key-0003',
  });
  const submitted = await e.executeSend({ intentId: intent.intentId, destination: { kind: 'external_bank' } });
  assert.equal(submitted.dispatched, true);
  assert.equal(submitted.settlement_confirmed, false);
  const unbound = await e.applyDeliveryEvidence({ intentId: intent.intentId, evidence: { verified: true, evidenceReference: 'x', status: 'settled' } });
  assert.equal(unbound.settlement_confirmed, false);
  const settled = await e.applyDeliveryEvidence({
    intentId: intent.intentId,
    evidence: evidence({ transferId: intent.intentId, providerReference: 'prov-123', amountMinor: 100, status: 'settled' }),
  });
  assert.equal(settled.settlement_confirmed, true);
  assert.equal(settled.delivered_external, true);
  assert.equal(settled.internal_delivered, false);
  assert.equal(settled.receipt.stamped, 'last_after_reconciliation');
});

test('card capability: internal lifecycle, decisioning, freeze, no PAN, network separate', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0007' });
  await e.fundFromStation({
    stationId: 5, accountId: a.accountId, amountMinor: 2000, reference: 'st-5',
    evidence: evidence({ stationId: 5, amountMinor: 2000, reference: 'st-5' }),
    idempotencyKey: 'fund-key-0005',
  });
  const card = await e.createCard({
    ownerId: 'lilith', accountId: a.accountId, nameOnCard: 'LILITH',
    controls: { perAuthorizationLimitMinor: 1000 }, idempotencyKey: 'card-key-0001',
  });
  assert.equal(card.status, 'recorded_not_network_active');
  assert.equal(card.activated, false);
  assert.equal(card.last4, null);
  assert.equal(card.network_confirmed, false);
  assert.ok(!/\d{13,19}/.test(card.cardToken));
  const over = await e.authorizeCard({ cardId: card.cardId, amountMinor: 1500 });
  assert.equal(over.decision, 'declined');
  // Not network-confirmed: no authorization approval, no hold.
  const unconfirmed = await e.authorizeCard({ cardId: card.cardId, amountMinor: 500 });
  assert.equal(unconfirmed.decision, 'declined');
  assert.equal(unconfirmed.declineReason, 'CARD_NOT_NETWORK_CONFIRMED');
  assert.equal((await e.balance(a.accountId)).availableMinor, 2000);
  const confirmed = e.applyCardNetworkConfirmation({
    cardId: card.cardId, evidence: evidence({ cardId: card.cardId, last4: '4242' }),
  });
  assert.equal(confirmed.network_confirmed, true);
  assert.equal(confirmed.status, 'network_confirmed_bound_evidence');
  assert.equal(confirmed.last4, '4242');
  const ok = await e.authorizeCard({ cardId: card.cardId, amountMinor: 500 });
  assert.equal(ok.decision, 'approved_inside_gmm');
  assert.equal((await e.balance(a.accountId)).availableMinor, 1500);
  e.setCardFrozen({ ownerId: 'lilith', cardId: card.cardId, frozen: true });
  const frozen = await e.authorizeCard({ cardId: card.cardId, amountMinor: 100 });
  assert.equal(frozen.declineReason, 'CARD_FROZEN');
});

test('27/30/31/26: fit check, wire, activation only after verification+approval', async () => {
  const { engine: e } = engine();
  const fit = e.fitCheck();
  assert.equal(fit.architectures_total, 31);
  assert.deepEqual(fit.missing_architectures, []);
  assert.equal(fit.outgoing_capability_preserved, 'represented_not_activated_without_bound_evidence');
  e.wireComponent({ name: 'delivery-pathway', slot: 'outbound_execution', architectures: ['10', '29', '30'] });
  const noEvidence = e.activateComponent({ name: 'delivery-pathway', approvedBy: 'lilith', requestedBy: 'builder' });
  assert.equal(noEvidence.activated, false);
  assert.throws(
    () => e.activateComponent({ name: 'delivery-pathway', approvedBy: 'builder', requestedBy: 'builder', verificationEvidence: evidence({ component: 'delivery-pathway' }) }),
    /SELF_APPROVAL/,
  );
  const active = e.activateComponent({
    name: 'delivery-pathway', approvedBy: 'lilith', requestedBy: 'builder',
    verificationEvidence: evidence({ component: 'delivery-pathway' }),
  });
  assert.equal(active.activated, true);
});

test('11/21: webhook duplicate quarantine; 12 reconciliation exceptions', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-0008' });
  assert.equal((await e.ingestWebhookEvent({ eventId: 'wh-1', kind: 'status' })).accepted, true);
  assert.equal((await e.ingestWebhookEvent({ eventId: 'wh-1', kind: 'status' })).accepted, false);
  const recon = await e.reconcile({ accountId: a.accountId, expected: [{ accountId: a.accountId, postedMinor: 999 }] });
  assert.equal(recon.exceptions[0].kind, 'balance_mismatch');
});

test('15 workers report: 14 arms, GMM river/Superwoman decision recorded', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-workers' });
  const intake = e.registerPassiveIncomeIntake({
    stationId: 5, accountId: a.accountId, amountMinor: 900,
    reference: 'worker-rev-1', idempotencyKey: 'intake-workers-1',
  });
  assert.equal(e.gmmDecidePassiveIncomeRoute({ intakeId: intake.intakeId }).decision.route, null);
  const decided = e.gmmDecidePassiveIncomeRoute({ intakeId: intake.intakeId, decision: 'superwoman' });
  assert.equal(decided.route, 'superwoman');
  const report = e.passiveIncomeReport();
  assert.equal(report.arms.length, 14);
  assert.equal(report.catalog_mappings.length, 15);
  assert.equal(report.workers.workersRemaining, 14);
  assert.equal(report.workers.convertedToWelcome, 1);
  assert.equal(e.inspect().registries.architectures_total, 31);
  assert.equal(e.inspect().registries.bank_capabilities_total, 120);
  assert.equal(e.inspect().registries.welcome_modules_total, 92);
  assert.equal(e.inspect().registries.counts_summed, false);
});

test('external pathway: third-party source rejected, Welcome in pathway', async () => {
  const { engine: e } = engine();
  const a = await e.openAccount({ ownerId: 'lilith', idempotencyKey: 'acct-key-3p' });
  await e.fundFromStation({
    stationId: 6, accountId: a.accountId, amountMinor: 1000, reference: 'st-3p',
    evidence: evidence({ stationId: 6, amountMinor: 1000, reference: 'st-3p' }),
    idempotencyKey: 'fund-key-3p',
  });
  const intent = await e.authorizeSend({
    ownerId: 'lilith', sourceAccountId: a.accountId, amountMinor: 100,
    consentReference: 'consent-3p', idempotencyKey: 'send-key-3p',
  });
  const result = await e.executeSend({ intentId: intent.intentId, destination: { kind: 'bank', source: 'paypal' } });
  assert.equal(result.status, 'not_sent');
  assert.equal(result.state, 'not_sent');
  assert.equal(result.reason, 'THIRD_PARTY_PATHWAY_FORBIDDEN_NO_THIRD_PARTIES');
  assert.equal(result.delivered, false);
  assert.equal(result.reservation, 'released');
  assert.equal((await e.balance(a.accountId)).availableMinor, 1000);
});
