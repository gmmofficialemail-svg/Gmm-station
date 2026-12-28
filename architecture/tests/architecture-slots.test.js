import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHITECTURE_SLOT_MAP, assertAllArchitecturesPlaced,
  evaluateFundingSource, separateBalances, evaluateSponsorAuthorization,
  RecipientEnrollment, DestinationAdapterRegistry, dispatchThroughHostAdapter,
  ingestSettlementEvidence, evaluateCardIssuerSlot,
  fifteenStationConnectionState, renderEnvPresence, architectureSlotReport,
} from '../src/architecture-slots.js';

// Test-only evidence doubles, labeled as such. They stand in for what the
// bound-evidence gates return after verifying a signed external envelope;
// they are never a real integration.
const testEvidence = (extra = {}) => ({
  verified: true, evidenceReference: 'TEST-ONLY-EVIDENCE-REF', ...extra,
});

test('all 31 architectures are placed in at least one missing place', () => {
  const { placed, total } = assertAllArchitecturesPlaced();
  assert.equal(total, 31);
  assert.equal(placed.length, 31);
  for (const ids of Object.values(ARCHITECTURE_SLOT_MAP)) {
    assert.ok(ids.length >= 1);
  }
});

test('funding and sponsor fail closed without bound evidence', () => {
  assert.equal(evaluateFundingSource({ configured: true }).funding_verified, false);
  assert.equal(evaluateFundingSource({
    configured: true, accountId: 'acct-1',
    evidence: testEvidence({ accountId: 'acct-1' }),
  }).funding_verified, true);
  assert.equal(evaluateFundingSource({
    accountId: 'acct-1', evidence: testEvidence({ accountId: 'other' }),
  }).funding_verified, false);
  assert.equal(evaluateSponsorAuthorization({ recordConfigured: true })
    .sponsor_approval_active, false);
});

test('internal journal balance is never externally available', () => {
  const b = separateBalances({ internalMinor: 672534011, externallyVerifiedMinor: 0 });
  assert.equal(b.available_for_external_payout_minor, 0);
  assert.equal(b.evidence_state, 'internal_journal_separated_from_externally_verified');
});

test('recipient enrollment verifies only on bound provider evidence', () => {
  const r = new RecipientEnrollment({ recipientId: 'rec-1', destinationKind: 'bank' });
  r.submit();
  assert.equal(r.applyProviderEvidence({ verified: true }).verified, false);
  assert.equal(r.applyProviderEvidence(testEvidence({ recipientId: 'rec-1' })).verified, true);
});

test('destination adapter activates only on recognition evidence', () => {
  const registry = new DestinationAdapterRegistry();
  const testOnlyAdapter = { submit: async () => ({ providerReference: 'TEST-ONLY-REF' }) };
  assert.equal(registry.register('bank', testOnlyAdapter).activated, false);
  assert.equal(registry.activeAdapter('bank'), null);
  registry.register('bank', testOnlyAdapter, testEvidence({ destinationKind: 'bank' }));
  assert.equal(registry.snapshot('bank').activated, true);
});

test('host adapter dispatch fails closed naming missing pieces, no fake reference', async () => {
  const out = await dispatchThroughHostAdapter({
    registry: new DestinationAdapterRegistry(), destinationKind: 'bank',
    funding: evaluateFundingSource(), sponsor: evaluateSponsorAuthorization(),
    recipient: { verified: false }, instruction: {},
  });
  assert.equal(out.dispatched, false);
  assert.equal(out.provider_reference, null);
  assert.equal(out.settlement_confirmed, false);
  assert.equal(out.missing.length, 4);
});

test('dispatch with bound evidence submits; settlement is not claimed', async () => {
  const registry = new DestinationAdapterRegistry();
  registry.register('bank',
    { submit: async () => ({ providerReference: 'TEST-ONLY-PROVIDER-REF' }) },
    testEvidence({ destinationKind: 'bank' }));
  const out = await dispatchThroughHostAdapter({
    registry, destinationKind: 'bank',
    funding: evaluateFundingSource({ evidence: testEvidence() }),
    sponsor: evaluateSponsorAuthorization({ evidence: testEvidence() }),
    recipient: { verified: true }, instruction: { amountMinor: 100 },
  });
  assert.equal(out.dispatched, true);
  assert.equal(out.status, 'submitted');
  assert.equal(out.settlement_confirmed, false);
});

test('settlement evidence accepted only post-dispatch and bound', () => {
  const dispatch = {
    transfer_id: 't-1', provider_reference: 'TEST-ONLY-PROVIDER-REF',
    amount_minor: 100, currency: 'USD',
  };
  const evidence = testEvidence({
    transferId: 't-1', providerReference: 'TEST-ONLY-PROVIDER-REF',
    amountMinor: 100, currency: 'USD', status: 'settled',
  });
  assert.equal(ingestSettlementEvidence({ dispatch: null, evidence }).accepted, false);
  assert.equal(ingestSettlementEvidence({
    dispatch, evidence: { ...evidence, amountMinor: 999 },
  }).accepted, false);
  const ok = ingestSettlementEvidence({ dispatch, evidence });
  assert.equal(ok.accepted, true);
  assert.equal(ok.settlement_confirmed, true);
});

test('card issuer slot, 15 stations, env presence stay truthful', () => {
  assert.equal(evaluateCardIssuerSlot({ programConfigured: true }).card_usable, false);
  const stations = fifteenStationConnectionState();
  assert.equal(stations.total, 15);
  assert.equal(stations.connected_count, 0);
  assert.equal(stations.workers_remaining, 14);
  assert.equal(stations.converted_to_welcome, 1);
  assert.equal(stations.workers_connected_count, 0);
  const env = renderEnvPresence({ DATABASE_URL: 'present-but-never-exposed' });
  assert.equal(env.presence.DATABASE_URL, true);
  assert.equal(env.values_exposed, false);
  assert.ok(!JSON.stringify(env).includes('present-but-never-exposed'));
});

test('slot report fails closed by default', () => {
  const report = architectureSlotReport();
  assert.equal(report.architectures_total, 31);
  assert.equal(report.funding.funding_verified, false);
  assert.equal(report.sponsor.sponsor_approval_active, false);
  assert.equal(report.card_issuer.card_usable, false);
  assert.equal(report.fifteen_stations.connected_count, 0);
  assert.equal(report.settlement_gate, 'post_dispatch_only_never_pre_dispatch');
});
