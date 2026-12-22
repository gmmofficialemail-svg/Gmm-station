import { ALL_GMM_ARCHITECTURES } from './architecture-manifest.js';

/**
 * GMM account capabilities.
 *
 * Lilith's corrected design: use the architecture/capabilities of a
 * business account that truly belongs to GMM (Growth Mastery Minds, sole
 * proprietorship) for her funded GMM account. The codes fit because the
 * account belongs to GMM. We do NOT use that outside account itself or its
 * money, and no third-party SDK, key, API call, or provider code is added
 * (no-payment-processor architecture 02 is preserved).
 *
 * Refined 2026-12-21 from a read-only inspection of that GMM-owned
 * account's architecture: capability structure only. No account IDs, full
 * numbers, customer identity, credentials, or secrets are recorded here;
 * linked instruments are modeled by type/status, never by number.
 *
 * Each capability is carried by existing counted architectures — the count
 * stays 31, none is added — spread across the places that need it, all
 * under Superwoman (master control, the API inside GMM).
 *
 * Cards and Google Pay (2026-12-21, from Lilith's phone app code): the
 * phone Wallet Cards & Google Pay surface, virtual debit linked to
 * Checking, sponsor credit NOT_ACTIVE behind its gates, RealCardIssuer,
 * CardUsability, WalletCompatibility and tap-to-pay Certification are
 * modeled as the `cards_and_google_pay` capability below. A card is
 * provisioned only after issuer verification plus tokenization evidence;
 * no PAN/CVV is generated or stored. External recognition stays pending
 * issuer program, Google tokenization and tap-to-pay certification.
 *
 * Capability preservation: every declared account capability remains
 * enabled as an application capability. Connection readiness, external
 * recognition, provisioning and settlement are separate runtime states;
 * a missing external connection must never disable the capability itself.
 * Honest boundary: `code_status` says what is configured/modeled in GMM
 * code, `observed_status` says what the inspection actually showed
 * (including unavailable/unknown), and `external_recognition` says what
 * outside networks have granted. Code cannot fabricate external
 * bank/network recognition, a charter, an ABA routing assignment, or a
 * sponsor-bank agreement, so `banking_rail_authorized` stays false and
 * outside delivery still requires bound outside proof. No self-certified
 * settlement.
 */
export const GMM_ACCOUNT_CAPABILITY_SOURCE = Object.freeze({
  owner: 'Growth Mastery Minds (GMM)',
  legal_form: 'sole proprietorship',
  source: 'gmm_owned_business_account_architecture',
  observed_structure_on: '2026-12-21',
  uses_outside_account_itself: false,
  uses_outside_account_money: false,
  third_party_in_code: false,
  controller: 'Superwoman'
});

/** Observed capability taxonomy (group -> capability names), structure only. */
export const GMM_ACCOUNT_CAPABILITY_TAXONOMY = Object.freeze({
  activity: Object.freeze(['activity', 'reports', 'tax']),
  sales: Object.freeze(['invoices', 'checkout', 'pay_later', 'point_of_sale', 'subscriptions', 'donations', 'payment_links', 'shipping']),
  finance: Object.freeze(['money', 'banks_and_cards', 'crypto', 'business_debit', 'cards_and_google_pay', 'working_capital', 'loan']),
  operations: Object.freeze(['disputes', 'customers', 'cross_border']),
  pay_and_get_paid: Object.freeze(['invoice', 'request_money', 'qr_code', 'virtual_terminal', 'payment_links', 'send_money', 'payouts']),
  growth: Object.freeze(['offers', 'ads', 'rewards'])
});

const PLACES = Object.freeze({
  phone: 'phone app',
  station: 'gmm-station',
  api: 'Superwoman API',
  ledger: 'ledger DB'
});
const ALL_PLACES = Object.freeze([PLACES.phone, PLACES.station, PLACES.api, PLACES.ledger]);
const BACKEND_PLACES = Object.freeze([PLACES.station, PLACES.api, PLACES.ledger]);

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

export const GMM_ACCOUNT_CAPABILITIES = deepFreeze([
  {
    key: 'institution_business_profile_identity',
    name: 'Institution / business profile identity',
    capability: 'GMM business profile, legal form, industry, statement name, owner/entity/account ownership and mandate identity for the funded GMM account',
    architecture_ids: ['04', '05', '16', '31'],
    places: ALL_PLACES,
    code_status: 'configured_in_code',
    observed_status: 'profile_present_verification_label_not_visible',
    external_recognition: 'pending_external_authority_evidence',
    evidence_required: 'charter or sponsor-bank agreement for external institution recognition; a GMM-owned business profile is not, by itself, bank recognition',
    structure: {
      legal_form: 'sole proprietorship',
      fields_present: ['industry', 'statement_name', 'contact', 'owner'],
      contact_owner_fields: 'present_masked',
      fields_not_provided: ['public_name', 'website', 'volume'],
      logo: 'not_added',
      explicit_verified_label_visible: false,
      identity_submission_outcome_visible: false,
      linked_banks_status: 'confirmed'
    }
  },
  {
    key: 'account_numbering_routing',
    name: 'Account numbering and routing capability',
    capability: 'GMM internal account numbers and internal routing codes resolving to ledger accounts under Superwoman',
    architecture_ids: ['01', '06', '15'],
    places: ALL_PLACES,
    code_status: 'configured_in_code_internal_only',
    observed_status: 'internal_only_no_external_routing_evidence',
    external_recognition: 'pending_aba_routing_assignment',
    evidence_required: 'assigned external ABA routing number via charter or sponsor bank; internal routing codes are labeled internal and are not ABA',
    structure: {
      internal_account_numbering: true,
      internal_routing_code: true,
      external_aba_routing_assigned: false
    }
  },
  {
    key: 'receive_money',
    name: 'Receive money capability',
    capability: 'Payment links, checkout, request money, QR, virtual terminal and invoicing intake shapes, evidence-gated before any GMM credit',
    architecture_ids: ['02', '08', '11', '13', '17', '29'],
    places: ALL_PLACES,
    code_status: 'modeled_in_code_evidence_gated_inbound',
    observed_status: 'receive_entry_points_present',
    external_recognition: 'pending_funded_external_door_or_network_access',
    evidence_required: 'bound inbound evidence verifier plus funded clearing account before inbound crediting is wired; owner attestation alone never credits',
    structure: {
      entry_points: ['payment_links', 'checkout', 'request_money', 'qr_code', 'virtual_terminal', 'invoicing'],
      checkout_accepts: ['wallet_balance', 'pay_later', 'linked_wallet_app', 'card'],
      sales_shapes: ['subscriptions', 'donations', 'point_of_sale', 'shipping'],
      inbound_credit_rule: 'evidence_gated_never_owner_attested'
    }
  },
  {
    key: 'send_money_and_payouts',
    name: 'Send money and payouts capability',
    capability: 'Idempotent payment intents, Superwoman authorization, GMM-controlled direct straight-shot outbound execution to the chosen destination, bound delivery evidence before settlement',
    architecture_ids: ['02', '08', '09', '10', '13', '29'],
    places: ALL_PLACES,
    code_status: 'modeled_in_code_direct_straight_shot_door_not_configured',
    observed_status: 'send_money_and_payouts_capability_enabled_external_delivery_connection_pending',
    external_recognition: 'pending_funded_external_door_or_network_access',
    evidence_required: 'configured direct delivery door per destination (per chosen destination kind) plus bound delivery evidence; until then sends fail closed before debit/reserve, never self-certified settlement',
    structure: {
      send_money_entry_point: 'present',
      payouts: {
        enabled: true,
        status: 'enabled_connection_pending',
        distinct_from_own_balance_withdrawal: true
      },
      outgoing_mode: 'direct_gmm_straight_shot',
      endpoint_status: 'direct_gmm_straight_shot',
      direct_ready: false,
      bound_delivery_evidence_required: true,
      self_certified_settlement: false
    }
  },
  {
    key: 'money_balances_currencies_linked_instruments',
    name: 'Money, balances, currencies and linked instruments capability',
    capability: 'Primary-currency balance, added currencies and conversion shapes, linked bank/card instrument registry by type and status, withdrawal destination routing',
    architecture_ids: ['05', '06', '07', '12', '15'],
    places: ALL_PLACES,
    code_status: 'modeled_in_code_masked_instruments_only',
    observed_status: 'usd_primary_linked_instruments_confirmed',
    external_recognition: 'pending_funded_external_door_or_network_access',
    evidence_required: 'funded GMM-named external account evidence before any outside balance is treated as GMM settlement funds',
    structure: {
      primary_currency: 'USD',
      add_currency: true,
      convert_currency: true,
      automatic_transfers_enabled: false,
      add_bank_or_card: true,
      linked_instruments: [
        { type: 'checking', status: 'confirmed' },
        { type: 'savings', status: 'confirmed' },
        { type: 'debit_card', status: 'preferred_online' }
      ],
      instant_withdraw_to_debit_route: 'present',
      instrument_numbers_recorded: false
    }
  },
  {
    key: 'cards_and_google_pay',
    name: 'Cards and Google Pay capability',
    capability: 'Phone Wallet Cards & Google Pay surface: virtual debit linked to Checking, sponsor credit behind its activation gates, RealCardIssuer issuance, CardUsability, WalletCompatibility and tap-to-pay Certification shapes, all under Superwoman; provisioning only after issuer verification plus tokenization evidence',
    architecture_ids: ['02', '03', '04', '05', '06', '07', '09', '12', '16', '17', '20', '23', '30', '31'],
    places: ALL_PLACES,
    code_status: 'modeled_in_code_evidence_gated_issuer_and_tokenization',
    observed_status: 'phone_wallet_cards_and_google_pay_present_virtual_debit_linked_checking_sponsor_credit_not_active',
    external_recognition: 'pending_issuer_program_google_tokenization_tap_to_pay_certification',
    evidence_required: 'issuer program approval and issuer-verified card issuance/activation, Google Pay tokenization/provisioning evidence, and tap-to-pay certification before any card is provisioned or tap-to-pay is enabled; no PAN or CVV is generated, recorded, or stored in GMM code',
    structure: {
      phone_surface: 'wallet_cards_and_google_pay',
      virtual_debit: {
        present_in_phone_code: true,
        linked_account: 'checking',
        issuer_verified_required: true,
        provisioned: false
      },
      sponsor_credit: {
        status: 'NOT_ACTIVE',
        activation_gates_required: true,
        provisioned: false
      },
      components: ['RealCardIssuer', 'CardUsability', 'WalletCompatibility', 'Certification'],
      google_pay: {
        provisioning_rule: 'issuer_verified_and_tokenization_only',
        tokenization_evidence_required: true,
        provisioned: false
      },
      tap_to_pay: {
        certification_required: true,
        certified: false,
        enabled: false
      },
      credentials: {
        pan_recorded: false,
        cvv_generated: false,
        cvv_stored: false,
        secure_credential_session_only: true
      },
      card_numbers_recorded: false
    }
  },
  {
    key: 'limits',
    name: 'Limits capability',
    capability: 'Sponsorship approval, mandate/limit/consent checks, per-channel withdrawal limit tiers enforced before dispatch',
    architecture_ids: ['04', '09', '20', '22'],
    places: ALL_PLACES,
    code_status: 'configured_in_code',
    observed_status: 'daily_limits_unlimited_withdrawal_tiers_present_unmapped',
    external_recognition: 'not_applicable_internal_control',
    evidence_required: 'channel-to-tier mapping evidence before any observed withdrawal tier is enforced as an external limit; tiers are not mapped to instruments here',
    structure: {
      sending_daily_limit: 'no_limit_observed',
      receiving_daily_limit: 'no_limit_observed',
      balance_daily_limit: 'no_limit_observed',
      withdrawal_limit_tiers: 'present_per_channel_unmapped'
    }
  },
  {
    key: 'activity_statement_search',
    name: 'Activity, statement and search capability',
    capability: 'Immutable double-entry activity, search/filter/download, beginning/ending balance and received/paid totals, gross/fee/net presentation kept separate',
    architecture_ids: ['07', '11', '12', '14', '21', '23'],
    places: BACKEND_PLACES,
    code_status: 'configured_in_code_bound_proof',
    observed_status: 'activity_search_and_statement_shapes_present',
    external_recognition: 'pending_external_statement_feed',
    evidence_required: 'external statement/settlement feed from a GMM-named account or sponsor bank; bound delivery evidence is required before settlement until then',
    structure: {
      tools: ['search', 'accounting_sync', 'download', 'filters', 'date_range', 'type_filter'],
      status_tabs: ['in_progress', 'paid', 'unpaid', 'archived'],
      currencies_filter: true,
      summary_fields: ['beginning_balance', 'ending_balance', 'total_received', 'total_paid'],
      row_fields: ['date', 'time', 'type', 'counterparty', 'transaction_reference', 'signed_amount'],
      amount_presentation: ['gross', 'fee', 'net'],
      reference_shapes: {
        transaction_reference: '17_character_alphanumeric',
        invoice_reference: 'U_prefix_plus_17_character_alphanumeric'
      },
      advanced_search: 'keyed_search_present'
    }
  },
  {
    key: 'receipt_transaction_detail',
    name: 'Receipt and transaction detail capability',
    capability: 'Payment detail and receipt stamped last after reconciliation: type, reference, gross/fee/net, status, protection and tracking shapes',
    architecture_ids: ['07', '11', '14', '23', '29'],
    places: ALL_PLACES,
    code_status: 'configured_in_code_receipt_last',
    observed_status: 'completed_payment_detail_shape_present',
    external_recognition: 'pending_external_statement_feed',
    evidence_required: 'bound outside proof matching amount, currency, destination kind and masked suffix and external reference before a receipt may say delivered',
    structure: {
      detail_fields: ['payment_received', 'date', 'time', 'timezone', 'type_goods_and_services', 'transaction_reference', 'gross', 'fee', 'net', 'status_completed'],
      shipping_confirmed_field: true,
      seller_protection_eligible_field: true,
      tracking_entry: true,
      paid_by_field: true,
      sender_verified_field: true,
      actions: ['refund', 'more', 'print', 'buy_shipping_label'],
      receipt_rule: 'stamped_last_after_reconciliation'
    }
  },
  {
    key: 'reports_reconciliation_tax',
    name: 'Reports, reconciliation and tax capability',
    capability: 'Activity/tax/statement/dispute/checkout/subscription/payout/balance reports, reconciliation and balance verification against outside evidence',
    architecture_ids: ['07', '12', '14', '21', '24'],
    places: BACKEND_PLACES,
    code_status: 'modeled_in_code_fail_closed_without_feed',
    observed_status: 'report_and_statement_shapes_present',
    external_recognition: 'pending_external_statement_feed',
    evidence_required: 'external statement/settlement feed; reconciliation stays fail-closed (STATEMENT_FEED_NOT_CONFIGURED) until then',
    structure: {
      report_types: ['activity', 'tax', 'statements', 'disputes', 'checkout', 'subscriptions', 'payouts', 'balance'],
      reconciliation_reports: ['reconciliation', 'settlement', 'balance_reconciliation', 'monthly_summary', 'annual_summary', 'fees', 'disputes'],
      statements: { formats: ['pdf'], cadences: ['monthly', 'custom'], scheduled: true }
    }
  },
  {
    key: 'fees_pricing',
    name: 'Fees and pricing capability',
    capability: 'Generic percentage-plus-fixed fee model with gross/fee/net ledger presentation; instant-withdrawal percentage with minimum/maximum; standard bank withdrawal free shape',
    architecture_ids: ['07', '09', '12'],
    places: BACKEND_PLACES,
    code_status: 'modeled_in_code_generic_fee_shape',
    observed_status: 'percentage_plus_fixed_fee_shape_present',
    external_recognition: 'not_applicable_internal_control',
    evidence_required: 'owner-approved GMM fee schedule before any fee is charged; observed example is structure evidence, not a GMM price',
    structure: {
      model: 'percentage_plus_fixed_fee',
      observed_example: { gross_minor: 6000, fee_minor: 179, net_minor: 5821, currency: 'USD', context: 'goods_and_services' },
      instant_withdrawal: 'percentage_with_minimum_and_maximum',
      standard_bank_withdrawal: 'free_shape',
      provider_hardcoded_in_code_path: false
    }
  },
  {
    key: 'notifications_ipn_webhooks',
    name: 'Notifications, IPN and webhooks capability',
    capability: 'Email/mobile notification toggles and instant-payment-notification shape with message history, resend and pause, under Superwoman callback control',
    architecture_ids: ['11', '14', '16', '20'],
    places: BACKEND_PLACES,
    code_status: 'modeled_in_code_callback_shape',
    observed_status: 'notification_toggles_present_ipn_present_enabled_unknown',
    external_recognition: 'pending_external_activation_evidence',
    evidence_required: 'verified callback endpoint evidence before any external notification is trusted as proof; notifications never substitute for bound outside proof',
    structure: {
      channels: ['email', 'mobile'],
      toggles: ['money_received', 'refunds', 'invoice_updates', 'policy', 'news', 'feedback'],
      ipn: {
        present: true,
        enabled: null,
        enabled_status: 'unknown_not_visible',
        url_recorded: false,
        tools: ['message_history', 'resend', 'pause']
      }
    }
  },
  {
    key: 'users_roles_approvals_security',
    name: 'Users, roles, approvals and security capability',
    capability: 'Owner authentication and sessions, user/role registry with approval management, security controls by name and status, no static keys',
    architecture_ids: ['03', '05', '16', '20', '26'],
    places: ALL_PLACES,
    code_status: 'configured_in_code_owner_auth_sessions',
    observed_status: 'zero_users_security_controls_present_by_name',
    external_recognition: 'not_applicable_internal_control',
    evidence_required: 'owner approval before any additional user, role, or approval authority is activated in GMM',
    structure: {
      users_count_observed: 0,
      add_user: true,
      manage_approvals: true,
      user_table: 'fields_present',
      security_controls: ['email', 'phone', 'password', 'login_pin', 'security_questions_not_set', 'two_step_verification', 'passkeys', 'stay_logged_in'],
      secret_values_recorded: false
    }
  },
  {
    key: 'developer_api_capability_names',
    name: 'Developer and API capability names',
    capability: 'Live/sandbox environments, apps and credentials registry shape, testing tools, event logs, webhook simulator/events, API access and secure file transfer — capability names only, no credentials, no third party in code',
    architecture_ids: ['13', '16', '19', '22', '27', '30'],
    places: BACKEND_PLACES,
    code_status: 'modeled_in_code_names_only_no_credentials',
    observed_status: 'developer_capability_names_present_credentials_not_opened',
    external_recognition: 'pending_external_activation_evidence',
    evidence_required: 'owner decision plus verified external activation evidence before any developer credential or external API access is created or used',
    structure: {
      environments: ['live', 'sandbox'],
      capability_names: ['apps_and_credentials', 'testing_tools', 'event_logs', 'webhook_simulator', 'webhook_events', 'api_access', 'secure_ftp'],
      credentials_opened: false,
      credentials_recorded: false
    }
  },
  {
    key: 'lifecycle_status_recovery',
    name: 'Lifecycle, status and recovery capability',
    capability: 'Account/transfer lifecycle and status registry, transaction continuity, operations shapes (disputes, customers, cross-border), self-healing/recovery that never dispatches a payment, integrate-wire-activate only after verification',
    architecture_ids: ['11', '18', '23', '24', '30', '31'],
    places: ALL_PLACES,
    code_status: 'configured_in_code',
    observed_status: 'operations_and_growth_taxonomy_present_not_wired_as_gates',
    external_recognition: 'pending_external_activation_evidence',
    evidence_required: 'verified external activation evidence before any automatic outside dispatch is enabled',
    structure: {
      operations_shapes: ['disputes', 'customers', 'cross_border'],
      growth_shapes: ['offers', 'ads', 'rewards'],
      finance_shapes: ['crypto', 'business_debit', 'working_capital', 'loan'],
      recovery_dispatches_payment: false
    }
  }
].map(x => ({
  ...x,
  under: 'Superwoman',
  third_party_in_code: false,
  counted_as_architecture: false,
  capability_enabled: true
}))));

export function assertGmmAccountCapabilityCoverage() {
  const known = new Set(ALL_GMM_ARCHITECTURES.map(x => x.id));
  if (ALL_GMM_ARCHITECTURES.length !== 31) throw new Error('ACCOUNT_CAPABILITY_ARCHITECTURE_COUNT_INVALID');
  const keys = new Set();
  for (const capability of GMM_ACCOUNT_CAPABILITIES) {
    if (keys.has(capability.key)) throw new Error('ACCOUNT_CAPABILITY_DUPLICATE');
    keys.add(capability.key);
    if (capability.under !== 'Superwoman') throw new Error('ACCOUNT_CAPABILITY_NOT_UNDER_SUPERWOMAN');
    if (capability.third_party_in_code !== false) throw new Error('ACCOUNT_CAPABILITY_THIRD_PARTY_FORBIDDEN');
    if (capability.counted_as_architecture !== false) throw new Error('ACCOUNT_CAPABILITY_MUST_NOT_ADD_ARCHITECTURE');
    if (!capability.architecture_ids.length || !capability.places.length) throw new Error('ACCOUNT_CAPABILITY_PLACEMENT_REQUIRED');
    if (!capability.observed_status || !capability.structure) throw new Error('ACCOUNT_CAPABILITY_OBSERVED_STRUCTURE_REQUIRED');
    for (const id of capability.architecture_ids) {
      if (!known.has(id)) throw new Error(`ACCOUNT_CAPABILITY_UNKNOWN_ARCHITECTURE_${id}`);
    }
  }
  return GMM_ACCOUNT_CAPABILITIES;
}

/** Summary Superwoman surfaces in readiness / architectures / inspect(). */
export function gmmAccountCapabilities() {
  assertGmmAccountCapabilityCoverage();
  return deepFreeze({
    ...GMM_ACCOUNT_CAPABILITY_SOURCE,
    architectures_total: ALL_GMM_ARCHITECTURES.length,
    capabilities_enabled: true,
    banking_rail_authorized: false,
    external_provider_in_code: false,
    outgoing_mode: 'direct_gmm_straight_shot',
    endpoint_status: 'direct_gmm_straight_shot',
    direct_ready: false,
    bound_delivery_evidence_required: true,
    self_certified_settlement: false,
    verification_label_visible: false,
    payouts_enabled: true,
    payouts_status: 'enabled_connection_pending',
    cards_and_google_pay: {
      provisioned: false,
      sponsor_credit_status: 'NOT_ACTIVE',
      tap_to_pay_certified: false,
      tap_to_pay_enabled: false,
      external_recognition: 'pending_issuer_program_google_tokenization_tap_to_pay_certification',
      evidence_required: 'issuer program approval and issuer-verified card issuance/activation, Google Pay tokenization/provisioning evidence, and tap-to-pay certification'
    },
    ipn_enabled: null,
    ipn_enabled_status: 'unknown_not_visible',
    taxonomy: GMM_ACCOUNT_CAPABILITY_TAXONOMY,
    capabilities: GMM_ACCOUNT_CAPABILITIES
  });
}
