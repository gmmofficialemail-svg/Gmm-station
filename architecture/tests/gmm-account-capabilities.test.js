import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_GMM_ARCHITECTURES, GMM_ACCOUNT_CAPABILITIES, assertGmmAccountCapabilityCoverage, gmmAccountCapabilities } from '../src/index.js';
import { createSuperwomanRouteHandler, SUPERWOMAN_ROUTE_PATHS } from '../src/superwoman-routes.js';

test('GMM account capabilities are carried by existing architectures, count stays 31, Superwoman controls', () => {
  assert.equal(ALL_GMM_ARCHITECTURES.length, 31);
  assert.equal(assertGmmAccountCapabilityCoverage().length, 6);
  const known = new Set(ALL_GMM_ARCHITECTURES.map(x => x.id));
  for (const capability of GMM_ACCOUNT_CAPABILITIES) {
    assert.equal(capability.under, 'Superwoman');
    assert.equal(capability.counted_as_architecture, false);
    assert.ok(capability.architecture_ids.length >= 3);
    assert.ok(capability.architecture_ids.every(id => known.has(id)));
    assert.ok(capability.places.includes('Superwoman API'));
    assert.ok(capability.code_status.startsWith('configured_in_code'));
    assert.ok(capability.evidence_required.length > 0);
  }
  const keys = GMM_ACCOUNT_CAPABILITIES.map(x => x.key);
  assert.deepEqual(keys, [
    'institution_business_profile_identity',
    'account_numbering_routing',
    'send_receive_rails',
    'statement_proof_reconciliation',
    'limits_verification_receipt',
    'lifecycle_status_recovery'
  ]);
  // Sponsorship Integration (04), ledger (07), outbound (10), receipt/
  // delivery assurance (29) and GMM itself (31) carry account capabilities.
  const carriers = new Set(GMM_ACCOUNT_CAPABILITIES.flatMap(x => x.architecture_ids));
  for (const id of ['02', '04', '06', '07', '10', '12', '29', '31']) assert.ok(carriers.has(id), id);
});

test('account capabilities use GMM-owned account architecture, not the outside account or its money, no third party in code', () => {
  const summary = gmmAccountCapabilities();
  assert.equal(summary.owner, 'Growth Mastery Minds (GMM)');
  assert.equal(summary.legal_form, 'sole proprietorship');
  assert.equal(summary.source, 'gmm_owned_business_account_architecture');
  assert.equal(summary.uses_outside_account_itself, false);
  assert.equal(summary.uses_outside_account_money, false);
  assert.equal(summary.third_party_in_code, false);
  assert.equal(summary.external_provider_in_code, false);
  assert.equal(summary.controller, 'Superwoman');
  assert.ok(summary.capabilities.every(x => x.third_party_in_code === false));
  const serialized = JSON.stringify(summary).toLowerCase();
  assert.ok(!serialized.includes('paypal'));
  assert.ok(!serialized.includes('client_id'));
  assert.ok(!serialized.includes('api_key'));
});

test('honest boundary: external recognition pending, banking rail false, bound proof required, no self-certified settlement', () => {
  const summary = gmmAccountCapabilities();
  assert.equal(summary.architectures_total, 31);
  assert.equal(summary.banking_rail_authorized, false);
  assert.equal(summary.outgoing_mode, 'manual_external_submit');
  assert.equal(summary.bound_outside_proof_required, true);
  assert.equal(summary.self_certified_settlement, false);
  const byKey = Object.fromEntries(summary.capabilities.map(x => [x.key, x]));
  assert.equal(byKey.institution_business_profile_identity.external_recognition, 'pending_external_authority_evidence');
  assert.equal(byKey.account_numbering_routing.external_recognition, 'pending_aba_routing_assignment');
  assert.equal(byKey.send_receive_rails.external_recognition, 'pending_funded_external_door_or_network_access');
  assert.match(byKey.send_receive_rails.evidence_required, /bound outside proof/);
  assert.match(byKey.send_receive_rails.evidence_required, /never self-certified/);
});

test('readiness and architectures endpoints surface account_capabilities honestly', async () => {
  const handler = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    authenticateOwner: async () => ({ authenticated: true, ownerId: 'owner-1' }),
    getReadiness: async () => ({ ready: true, bankingRailAuthorized: false, settlementFeedAvailable: false, manualExternalSubmitReady: true, detail: 'Manual external submit ready.' })
  });
  const readiness = await handler({ method: 'GET', path: SUPERWOMAN_ROUTE_PATHS.readiness });
  assert.equal(readiness.status, 200);
  assert.equal(readiness.body.architectures_total, 31);
  assert.equal(readiness.body.banking_rail_authorized, false);
  assert.equal(readiness.body.external_provider_in_code, false);
  assert.equal(readiness.body.account_capabilities.controller, 'Superwoman');
  assert.equal(readiness.body.account_capabilities.capabilities.length, 6);
  assert.equal(readiness.body.account_capabilities.bound_outside_proof_required, true);

  const architectures = await handler({ method: 'GET', path: SUPERWOMAN_ROUTE_PATHS.architectures, headers: { authorization: 'Bearer test' } });
  assert.equal(architectures.status, 200);
  assert.equal(architectures.body.architectures_total, 31);
  assert.equal(architectures.body.account_capabilities.architectures_total, 31);
  assert.equal(architectures.body.account_capabilities.uses_outside_account_money, false);
});
