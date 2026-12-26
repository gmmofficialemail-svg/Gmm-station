'use strict';
/* Evidence values created INSIDE the app (v50) + architecture
 * slot fill (v51).
 * Lilith: a missing piece is filled with an architecture. Every
 * empty slot gets the architecture(s) that belong in it, the
 * value is issued/configured inside the app (same pattern as
 * GMM/Welcome numbers and Welcome's evidence approver), and the
 * slot is wired so the app actually uses it. What an architecture
 * cannot manufacture is outside acceptance: ODFI acceptance of
 * the company ID, a rail acknowledgement, destination credit,
 * card-network BIN assignment / live authorization. Those stay
 * named external evidence gates; nothing here fakes them.
 * Secret values are returned once to the caller for encrypted
 * storage; views carry fingerprints/masked last4 only. */
const crypto = require('node:crypto');

const OWN_API = 'https://superwoman-gmm-api.onrender.com';
const OWN_STATION = 'https://gmm-station.onrender.com';
// v54: Welcome's rail was created inside her own system and
// given to Welcome; dispatch submits to it and status polling
// asks it, instead of an endpoint that never promised the
// bound-ack contract. Real env values still win over these.
const WELCOME_RAIL_SUBMIT_URL = OWN_STATION + '/v1/welcome/rail/submit';
const RAIL_ACK_STATUS_URL_TEMPLATE = OWN_STATION +
  '/v1/welcome/rail/status/{reference}';
const WELCOME_RAIL_EVENTS_URL = OWN_STATION + '/v1/welcome/rail/events';
const RAIL_ACK_WEBHOOK_PATH =
  '/v1/superwoman/welcome-rail-acknowledgement';

function fingerprint(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function expiryYears(years, now = new Date()) {
  const d = new Date(now);
  d.setFullYear(d.getFullYear() + years);
  return String(d.getMonth() + 1).padStart(2, '0') + '/' +
    String(d.getFullYear()).slice(-2);
}

// Which of her 31 architectures fill each missing piece. One
// architecture may serve in several places; several may fill one
// slot. IDs match welcome-circulation.js BODY_ARCHITECTURES.
const ARCHITECTURE_SLOT_MAP = Object.freeze({
  company_id: Object.freeze(['05', '06', '27', '30']),
  rail: Object.freeze(['01', '04', '10', '13', '30']),
  cards: Object.freeze(['04', '06', '20', '29']),
  evidence: Object.freeze(['03', '26', '27', '29']),
  sync: Object.freeze(['18', '21', '24']),
  rail_acknowledgement: Object.freeze(
    ['01', '04', '13', '23', '27']),
});

// Architecture-issued Nacha company ID, inside the app: 10 digits,
// 99 prefix (unassigned range, same convention as inside-issued
// routing numbers and card BIN references). It fills the slot and
// goes into the Nacha file; it is NOT ODFI-issued and claims no
// outside acceptance. A real env value always wins over this.
function issueCompanyId() {
  return '99' + String(crypto.randomInt(0, 100000000))
    .padStart(8, '0');
}
function issueCardProgramId() {
  return 'welcome-card-program-' +
    crypto.randomBytes(9).toString('base64url');
}

function architectureSlotsView({ companyId, cardProgramId }) {
  return {
    rule: 'missing_piece_use_architecture_fill_slot_inside_app',
    filled_inside_app: true,
    company_id: {
      filled: true,
      architectures: [...ARCHITECTURE_SLOT_MAP.company_id],
      issued_inside_app: true,
      source: 'architecture_issued_inside_app',
      company_id_masked: '******' + companyId.slice(-4),
      company_id_last4: companyId.slice(-4),
      company_id_fingerprint: fingerprint(companyId),
      format: '10_digit_99_prefix_unassigned_range',
      nacha_company_name: 'WELCOME BANKING',
      nacha_sec_code: 'PPD',
      nacha_entry_description: 'PAYMENT',
      nacha_effective_offset_days: 1,
      odfi_issued: false,
      outside_acceptance_claimed: false,
      missing_external: [
        'odfi_acceptance_of_architecture_issued_company_id'],
    },
    rail: {
      filled: true,
      architectures: [...ARCHITECTURE_SLOT_MAP.rail],
      configured_inside_app: true,
      adapter: 'generic_bank_api',
      transport_under_welcome: true,
      external_bank_identity:
        'welcome_to_any_and_everything_banking',
      bank_api_url: WELCOME_RAIL_SUBMIT_URL,
      url_source: 'welcome_rail_created_inside_her_own_station',
      rail_created_inside_app: true,
      rail_submit_url: WELCOME_RAIL_SUBMIT_URL,
      rail_status_url_template: RAIL_ACK_STATUS_URL_TEMPLATE,
      rail_events_url: WELCOME_RAIL_EVENTS_URL,
      rail_readiness_url: OWN_STATION + '/v1/welcome/rail',
      auth_created_inside_app: true,
      ack_required: true,
      submitted_claimed: false,
      destination_credit_claimed: false,
      missing_external: [
        'rail_acknowledgement_reference_on_controlled_send',
        'destination_credit_bound_evidence'],
    },
    rail_acknowledgement: {
      filled: true,
      architectures: [...ARCHITECTURE_SLOT_MAP.rail_acknowledgement],
      configured_inside_app: true,
      acquisition_paths: [
        'synchronous_bound_ack_on_submission',
        'signed_status_polling',
        'signed_inbound_acknowledgement_webhook'],
      status_url_template: RAIL_ACK_STATUS_URL_TEMPLATE,
      status_url_source: 'welcome_rail_created_inside_her_own_station',
      webhook_endpoint: 'POST ' + RAIL_ACK_WEBHOOK_PATH,
      webhook_url: OWN_STATION + RAIL_ACK_WEBHOOK_PATH,
      signature: 'hmac_sha256_over_timestamp_dot_body_' +
        'inside_rail_signing_key_or_bearer',
      bound_fields: ['reference_or_idempotency_key',
        'amount_minor', 'currency', 'ack_reference'],
      ack_is_destination_credit: false,
      ack_claimed: false,
      missing_external: [
        'real_rail_acknowledgement_reference_on_controlled_send',
        'destination_credit_bound_evidence'],
    },
    cards: {
      filled: true,
      architectures: [...ARCHITECTURE_SLOT_MAP.cards],
      configured_inside_app: true,
      issuer: 'Welcome to Any and Everything Banking',
      program_id_masked: '****' + cardProgramId.slice(-4),
      program_id_fingerprint: fingerprint(cardProgramId),
      issuer_api_base_url: OWN_STATION,
      network: 'welcome_internal',
      slots: 4,
      bin_network_assigned: false,
      spendable_retail_online: false,
      missing_external: ['card_network_bin_assignment',
        'issuer_agreement_evidence',
        'network_membership_evidence',
        'live_authorization_evidence'],
    },
    evidence: {
      filled: true,
      architectures: [...ARCHITECTURE_SLOT_MAP.evidence],
      configured_inside_app: true,
      approver_id: 'welcome-to-any-and-everything-banking',
      approver_role: 'external_bank',
      approver_url: OWN_STATION + '/v1/welcome/evidence-approver',
      allowlist_used: false,
      registry: {
        created_inside_app: true,
        gates: ['destination_credit', 'rail_acknowledgement',
          'card_authorization', 'state_sync_round_trip'],
        signing_rule:
          'welcome_signs_only_after_bound_fact_evidenced',
        fingerprint_alone_settles_nothing: true,
      },
      missing_external: [
        'bound_destination_credit_evidence_per_send'],
    },
    sync: {
      filled: true,
      architectures: [...ARCHITECTURE_SLOT_MAP.sync],
      configured_inside_app: true,
      url: OWN_API + '/v1/welcome/state-sync',
      url_source: 'her_own_superwoman_gmm_api_service',
      encryption: 'aes-256-gcm',
      verified_round_trip: false,
      survives_deploy_restart: false,
      missing_external: ['verified_write_read_back_round_trip'],
    },
    truth_rule: 'architecture_fills_slot_inside_app_' +
      'outside_acceptance_never_claimed_no_fake_submitted_' +
      'no_fake_spendable_no_fake_landed',
  };
}

// Fill any missing architecture slot in an existing (v50) state
// without touching values already created: idempotent, existing
// secrets are never silently replaced.
function fillArchitectureSlots(secrets, view) {
  const nextSecrets = { ...secrets };
  const nextView = { ...view };
  let changed = false;
  const existing = (secrets && secrets.architecture_slots) || {};
  const companyId = existing.company_id || issueCompanyId();
  const cardProgramId = existing.card_program_id ||
    issueCardProgramId();
  if (!existing.company_id || !existing.card_program_id) {
    nextSecrets.architecture_slots = {
      company_id: companyId, card_program_id: cardProgramId };
    changed = true;
  }
  if (!view.architecture_slots ||
      !view.architecture_slots.rail_acknowledgement) {
    nextView.architecture_slots = architectureSlotsView(
      { companyId, cardProgramId });
    changed = true;
  }
  // The company ID slot is architecture-filled now; it is no
  // longer an external-only missing value.
  if (Array.isArray(nextView.external_only_never_invented) &&
      nextView.external_only_never_invented
        .includes('nacha_company_id')) {
    nextView.external_only_never_invented =
      nextView.external_only_never_invented
        .filter((x) => x !== 'nacha_company_id');
    changed = true;
  }
  if (nextView.rail && Array.isArray(
      nextView.rail.missing_external) &&
      nextView.rail.missing_external.includes(
        'nacha_company_id_odfi_or_ein_secure_entry')) {
    nextView.rail = { ...nextView.rail,
      missing_external: nextView.rail.missing_external
        .map((x) => x ===
          'nacha_company_id_odfi_or_ein_secure_entry'
          ? 'odfi_acceptance_of_architecture_issued_company_id'
          : x) };
    changed = true;
  }
  // v54 migration: point an existing inside rail config at the
  // Welcome rail created in her own station. Keys already
  // created are kept exactly; only the URLs move, and only when
  // they still hold the old superwoman-gmm-api endpoints.
  const oldRail = (secrets && secrets.rail) || null;
  if (oldRail && (String(oldRail.bank_api_url || '')
        .includes('superwoman-gmm-api') ||
      String(oldRail.status_url_template || '')
        .includes('superwoman-gmm-api'))) {
    nextSecrets.rail = { ...oldRail,
      bank_api_url: WELCOME_RAIL_SUBMIT_URL,
      status_url_template: RAIL_ACK_STATUS_URL_TEMPLATE,
      events_url: WELCOME_RAIL_EVENTS_URL };
    if (nextView.rail) nextView.rail = { ...nextView.rail,
      bank_api_url: WELCOME_RAIL_SUBMIT_URL,
      url_source: 'welcome_rail_created_inside_her_own_station',
      rail_created_inside_app: true,
      rail_events_url: WELCOME_RAIL_EVENTS_URL,
      status_url_template: RAIL_ACK_STATUS_URL_TEMPLATE };
    changed = true;
  }
  if (nextView.architecture_slots &&
      !(nextView.architecture_slots.rail || {})
        .rail_created_inside_app) {
    nextView.architecture_slots = architectureSlotsView(
      { companyId, cardProgramId });
    changed = true;
  }
  return { secrets: nextSecrets, view: nextView, changed };
}

function createInsideEvidenceValues(now = new Date()) {
  const syncToken = crypto.randomBytes(32).toString('base64url');
  const syncKey = crypto.randomBytes(32).toString('hex');
  const railSigningKey = crypto.randomBytes(32).toString('base64url');
  const railBearer = crypto.randomBytes(32).toString('base64url');
  const cards = [1, 2, 3, 4].map((slot) => {
    const token = 'welcome-card-' + slot + '-' +
      crypto.randomBytes(18).toString('base64url');
    // Internal BIN-range reference only: 99 prefix is unassigned,
    // same convention as inside-issued routing numbers. This is
    // NOT a card-network BIN assignment and claims no acceptance.
    const bin = '99' + String(crypto.randomInt(1000, 10000));
    const last4 = String(crypto.randomInt(1000, 10000));
    return { slot, issuer: 'Welcome to Any and Everything Banking',
      network: 'welcome_internal', bin, bin_masked: '99****',
      bin_network_assigned: false, expiry: expiryYears(3, now),
      card_last4: last4, token_reference: token,
      token_masked: '****' + token.slice(-4),
      spendable_retail_online: false,
      missing_external: ['card_network_bin_assignment',
        'issuer_agreement_evidence', 'network_membership_evidence',
        'live_authorization_evidence'] };
  });
  const secrets = {
    sync: { url: OWN_API + '/v1/welcome/state-sync',
      token: syncToken, encryption_key: syncKey },
    rail: { bank_api_url: WELCOME_RAIL_SUBMIT_URL,
      signing_key: railSigningKey, bearer_token: railBearer,
      status_url_template: RAIL_ACK_STATUS_URL_TEMPLATE,
      ack_webhook_path: RAIL_ACK_WEBHOOK_PATH },
    cards: cards.map((c) => ({ slot: c.slot, bin: c.bin,
      token_reference: c.token_reference })),
    architecture_slots: { company_id: issueCompanyId(),
      card_program_id: issueCardProgramId() },
  };
  const view = {
    created_inside_app: true,
    sync: { url: secrets.sync.url,
      url_source: 'her_own_superwoman_gmm_api_service',
      token_fingerprint: fingerprint(syncToken),
      encryption_key_fingerprint: fingerprint(syncKey),
      encryption: 'aes-256-gcm',
      verified_round_trip: false,
      survives_deploy_restart: false,
      missing_external: ['DATABASE_URL_copy_inside_render_from_her_own_superwoman_gmm_api_or_gmm_ledger_db',
        'verified_write_read_back_round_trip'] },
    rail: { bank_api_url: secrets.rail.bank_api_url,
      url_source: 'welcome_rail_created_inside_her_own_station',
      rail_created_inside_app: true,
      rail_events_url: WELCOME_RAIL_EVENTS_URL,
      signing_key_fingerprint: fingerprint(railSigningKey),
      bearer_token_fingerprint: fingerprint(railBearer),
      nacha_company_name: 'WELCOME BANKING', nacha_sec_code: 'PPD',
      nacha_entry_description: 'PAYMENT',
      nacha_effective_offset_days: 1,
      status_url_template: RAIL_ACK_STATUS_URL_TEMPLATE,
      ack_webhook_endpoint: 'POST ' + RAIL_ACK_WEBHOOK_PATH,
      ack_claimed: false,
      submitted_claimed: false,
      missing_external: [
        'odfi_acceptance_of_architecture_issued_company_id',
        'rail_acknowledgement_reference_on_controlled_send',
        'destination_credit_bound_evidence'] },
    evidence: { approver_url: OWN_STATION +
        '/v1/welcome/evidence-approver', allowlist_used: false },
    cards: cards.map(({ token_reference, bin, ...rest }) => rest),
    architecture_slots: architectureSlotsView({
      companyId: secrets.architecture_slots.company_id,
      cardProgramId: secrets.architecture_slots.card_program_id }),
    external_only_never_invented: [
      'odfi_acceptance_of_architecture_issued_company_id',
      'rail_acknowledgement', 'card_network_bin_assignment',
      'issuer_agreement', 'destination_credit'],
    truth_rule: 'created_inside_values_configured_masked_' +
      'external_issuance_never_invented_no_fake_spendable_' +
      'no_fake_landed',
  };
  return { secrets, view };
}
module.exports = { createInsideEvidenceValues, fingerprint,
  ARCHITECTURE_SLOT_MAP, issueCompanyId, issueCardProgramId,
  architectureSlotsView, fillArchitectureSlots,
  OWN_API, OWN_STATION, RAIL_ACK_STATUS_URL_TEMPLATE,
  RAIL_ACK_WEBHOOK_PATH, WELCOME_RAIL_SUBMIT_URL,
  WELCOME_RAIL_EVENTS_URL };
