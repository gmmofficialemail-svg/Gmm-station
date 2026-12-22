import test from 'node:test';
import assert from 'node:assert/strict';
import { ALL_GMM_ARCHITECTURES, GMM_ACCOUNT_CAPABILITIES, GMM_ACCOUNT_CAPABILITY_TAXONOMY, assertGmmAccountCapabilityCoverage, gmmAccountCapabilities } from '../src/index.js';
import { createSuperwomanRouteHandler, SUPERWOMAN_ROUTE_PATHS } from '../src/superwoman-routes.js';

const EXPECTED_KEYS = [
  'institution_business_profile_identity',
  'account_numbering_routing',
  'receive_money',
  'send_money_and_payouts',
  'money_balances_currencies_linked_instruments',
  'cards_and_google_pay',
  'limits',
  'activity_statement_search',
  'receipt_transaction_detail',
  'reports_reconciliation_tax',
  'fees_pricing',
  'notifications_ipn_webhooks',
  'users_roles_approvals_security',
  'developer_api_capability_names',
  'lifecycle_status_recovery'
];

test('GMM account capabilities are carried by existing architectures, count stays 31, Superwoman controls', () => {
  assert.equal(ALL_GMM_ARCHITECTURES.length, 31);
  assert.equal(assertGmmAccountCapabilityCoverage().length, EXPECTED_KEYS.length);
  const known = new Set(ALL_GMM_ARCHITECTURES.map(x => x.id));
  for (const capability of GMM_ACCOUNT_CAPABILITIES) {
    assert.equal(capability.under, 'Superwoman');
    assert.equal(capability.capability_enabled, true);
    assert.equal(capability.counted_as_architecture, false);
    assert.ok(capability.architecture_ids.length >= 3);
    assert.ok(capability.architecture_ids.every(id => known.has(id)));
    assert.ok(capability.places.includes('Superwoman API'));
    assert.ok(/^(configured|modeled)_in_code/.test(capability.code_status), capability.key);
    assert.ok(capability.observed_status.length > 0);
    assert.ok(capability.structure && typeof capability.structure === 'object');
    assert.ok(capability.evidence_required.length > 0);
    assert.ok(Object.isFrozen(capability));
  }
  assert.deepEqual(GMM_ACCOUNT_CAPABILITIES.map(x => x.key), EXPECTED_KEYS);
  // Sponsorship Integration (04), ledger (07), outbound (10), receipt/
  // delivery assurance (29) and GMM itself (31) carry account capabilities.
  const carriers = new Set(GMM_ACCOUNT_CAPABILITIES.flatMap(x => x.architecture_ids));
  for (const id of ['02', '04', '06', '07', '10', '12', '29', '31']) assert.ok(carriers.has(id), id);
  assert.deepEqual(Object.keys(GMM_ACCOUNT_CAPABILITY_TAXONOMY),
    ['activity', 'sales', 'finance', 'operations', 'pay_and_get_paid', 'growth']);
});

test('existing capabilities remain enabled while connection and external verification states stay distinct', () => {
  const summary = gmmAccountCapabilities();
  const byKey = Object.fromEntries(summary.capabilities.map(x => [x.key, x]));

  assert.equal(summary.verification_label_visible, false);
  assert.equal(byKey.institution_business_profile_identity.structure.explicit_verified_label_visible, false);
  assert.equal(byKey.institution_business_profile_identity.structure.linked_banks_status, 'confirmed');
  assert.deepEqual(byKey.institution_business_profile_identity.structure.fields_not_provided,
    ['public_name', 'website', 'volume']);

  assert.equal(summary.capabilities_enabled, true);
  assert.equal(summary.payouts_enabled, true);
  assert.equal(summary.payouts_status, 'enabled_connection_pending');
  assert.equal(byKey.send_money_and_payouts.capability_enabled, true);
  assert.equal(byKey.send_money_and_payouts.structure.payouts.enabled, true);
  assert.equal(byKey.send_money_and_payouts.structure.payouts.status, 'enabled_connection_pending');
  assert.equal(byKey.send_money_and_payouts.structure.payouts.distinct_from_own_balance_withdrawal, true);
  assert.equal(byKey.send_money_and_payouts.structure.send_money_entry_point, 'present');

  assert.equal(summary.ipn_enabled, null);
  assert.equal(summary.ipn_enabled_status, 'unknown_not_visible');
  assert.equal(byKey.notifications_ipn_webhooks.structure.ipn.present, true);
  assert.equal(byKey.notifications_ipn_webhooks.structure.ipn.enabled, null);
  assert.equal(byKey.notifications_ipn_webhooks.structure.ipn.url_recorded, false);

  assert.equal(byKey.money_balances_currencies_linked_instruments.structure.primary_currency, 'USD');
  assert.equal(byKey.money_balances_currencies_linked_instruments.structure.automatic_transfers_enabled, false);
  assert.equal(byKey.money_balances_currencies_linked_instruments.structure.instrument_numbers_recorded, false);
  assert.deepEqual(
    byKey.money_balances_currencies_linked_instruments.structure.linked_instruments.map(x => x.type),
    ['checking', 'savings', 'debit_card']);

  assert.equal(byKey.limits.structure.sending_daily_limit, 'no_limit_observed');
  assert.equal(byKey.limits.structure.withdrawal_limit_tiers, 'present_per_channel_unmapped');
  assert.equal(byKey.activity_statement_search.structure.reference_shapes.transaction_reference,
    '17_character_alphanumeric');
  assert.deepEqual(byKey.fees_pricing.structure.observed_example,
    { gross_minor: 6000, fee_minor: 179, net_minor: 5821, currency: 'USD', context: 'goods_and_services' });
  assert.equal(byKey.fees_pricing.structure.provider_hardcoded_in_code_path, false);
  assert.equal(byKey.users_roles_approvals_security.structure.users_count_observed, 0);
  assert.equal(byKey.developer_api_capability_names.structure.credentials_opened, false);
  assert.equal(byKey.developer_api_capability_names.structure.credentials_recorded, false);
});

test('cards and Google Pay capability is explicit, mapped to existing architectures in every place, gates honest', () => {
  const summary = gmmAccountCapabilities();
  const cards = summary.capabilities.find(x => x.key === 'cards_and_google_pay');
  assert.ok(cards);
  assert.equal(cards.under, 'Superwoman');
  assert.equal(cards.counted_as_architecture, false);
  assert.equal(cards.third_party_in_code, false);
  assert.deepEqual(cards.architecture_ids,
    ['02', '03', '04', '05', '06', '07', '09', '12', '16', '17', '20', '23', '30', '31']);
  assert.deepEqual(cards.places, ['phone app', 'gmm-station', 'Superwoman API', 'ledger DB']);
  assert.ok(GMM_ACCOUNT_CAPABILITY_TAXONOMY.finance.includes('cards_and_google_pay'));
  assert.equal(cards.structure.phone_surface, 'wallet_cards_and_google_pay');
  assert.equal(cards.structure.virtual_debit.present_in_phone_code, true);
  assert.equal(cards.structure.virtual_debit.linked_account, 'checking');
  assert.equal(cards.structure.virtual_debit.provisioned, false);
  assert.equal(cards.structure.sponsor_credit.status, 'NOT_ACTIVE');
  assert.equal(cards.structure.sponsor_credit.provisioned, false);
  assert.deepEqual(cards.structure.components,
    ['RealCardIssuer', 'CardUsability', 'WalletCompatibility', 'Certification']);
  assert.equal(cards.structure.google_pay.provisioning_rule, 'issuer_verified_and_tokenization_only');
  assert.equal(cards.structure.google_pay.tokenization_evidence_required, true);
  assert.equal(cards.structure.google_pay.provisioned, false);
  assert.equal(cards.structure.tap_to_pay.certification_required, true);
  assert.equal(cards.structure.tap_to_pay.certified, false);
  assert.equal(cards.structure.tap_to_pay.enabled, false);
  assert.equal(cards.structure.credentials.pan_recorded, false);
  assert.equal(cards.structure.credentials.cvv_generated, false);
  assert.equal(cards.structure.credentials.cvv_stored, false);
  assert.equal(cards.structure.card_numbers_recorded, false);
  assert.equal(cards.external_recognition,
    'pending_issuer_program_google_tokenization_tap_to_pay_certification');
  assert.match(cards.evidence_required, /issuer program approval/);
  assert.match(cards.evidence_required, /Google Pay tokenization/);
  assert.match(cards.evidence_required, /tap-to-pay certification/);
  assert.match(cards.evidence_required, /no PAN or CVV is generated, recorded, or stored/);
  assert.equal(summary.cards_and_google_pay.provisioned, false);
  assert.equal(summary.cards_and_google_pay.sponsor_credit_status, 'NOT_ACTIVE');
  assert.equal(summary.cards_and_google_pay.tap_to_pay_certified, false);
  assert.equal(summary.cards_and_google_pay.tap_to_pay_enabled, false);
  assert.equal(summary.payouts_enabled, true);
  assert.equal(summary.banking_rail_authorized, false);
  assert.equal(summary.architectures_total, 31);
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
  assert.ok(!serialized.includes('venmo'));
  assert.ok(!serialized.includes('client_id'));
  assert.ok(!serialized.includes('api_key'));
  assert.ok(!serialized.includes('last4'));
});

test('honest boundary: external recognition pending, banking rail false, bound proof required, no self-certified settlement', () => {
  const summary = gmmAccountCapabilities();
  assert.equal(summary.architectures_total, 31);
  assert.equal(summary.banking_rail_authorized, false);
  assert.equal(summary.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(summary.endpoint_status, 'direct_gmm_straight_shot');
  assert.equal(summary.direct_ready, false);
  assert.equal(summary.bound_delivery_evidence_required, true);
  assert.equal(summary.self_certified_settlement, false);
  const byKey = Object.fromEntries(summary.capabilities.map(x => [x.key, x]));
  assert.equal(byKey.institution_business_profile_identity.external_recognition, 'pending_external_authority_evidence');
  assert.equal(byKey.account_numbering_routing.external_recognition, 'pending_aba_routing_assignment');
  assert.equal(byKey.send_money_and_payouts.external_recognition, 'pending_funded_external_door_or_network_access');
  assert.match(byKey.send_money_and_payouts.evidence_required, /bound delivery evidence/);
  assert.match(byKey.send_money_and_payouts.evidence_required, /never self-certified/);
  assert.match(byKey.receive_money.evidence_required, /bound inbound evidence/);
  assert.match(byKey.reports_reconciliation_tax.evidence_required, /STATEMENT_FEED_NOT_CONFIGURED/);
});

test('readiness and architectures endpoints surface account_capabilities honestly', async () => {
  const handler = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    authenticateOwner: async () => ({ authenticated: true, ownerId: 'owner-1' }),
    getReadiness: async () => ({ ready: true, bankingRailAuthorized: false, settlementFeedAvailable: false, directReady: false, detail: 'Direct GMM straight shot: delivery door not configured.' })
  });
  const readiness = await handler({ method: 'GET', path: SUPERWOMAN_ROUTE_PATHS.readiness });
  assert.equal(readiness.status, 200);
  assert.equal(readiness.body.architectures_total, 31);
  assert.equal(readiness.body.banking_rail_authorized, false);
  assert.equal(readiness.body.external_provider_in_code, false);
  assert.equal(readiness.body.account_capabilities.controller, 'Superwoman');
  assert.equal(readiness.body.account_capabilities.capabilities.length, EXPECTED_KEYS.length);
  assert.equal(readiness.body.outgoing_mode, 'direct_gmm_straight_shot');
  assert.equal(readiness.body.direct_ready, false);
  assert.equal(readiness.body.destinations.venmo.missing[0], 'venmo_delivery_door_not_configured');
  assert.equal(readiness.body.account_capabilities.bound_delivery_evidence_required, true);
  assert.equal(readiness.body.account_capabilities.capabilities_enabled, true);
  assert.equal(readiness.body.account_capabilities.payouts_enabled, true);
  assert.equal(readiness.body.account_capabilities.capabilities.every(x => x.capability_enabled), true);
  assert.equal(readiness.body.account_capabilities.cards_and_google_pay.provisioned, false);
  assert.equal(readiness.body.account_capabilities.cards_and_google_pay.sponsor_credit_status, 'NOT_ACTIVE');
  assert.equal(readiness.body.account_capabilities.ipn_enabled, null);

  const architectures = await handler({ method: 'GET', path: SUPERWOMAN_ROUTE_PATHS.architectures, headers: { authorization: 'Bearer test' } });
  assert.equal(architectures.status, 200);
  assert.equal(architectures.body.architectures_total, 31);
  assert.equal(architectures.body.account_capabilities.architectures_total, 31);
  assert.equal(architectures.body.account_capabilities.uses_outside_account_money, false);
  assert.equal(architectures.body.account_capabilities.verification_label_visible, false);
});
