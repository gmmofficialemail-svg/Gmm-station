'use strict';
/*
 * Welcome/GMM card-slot enrollment record. The Visa application is
 * waiting for Visa's decision (filings may be recorded as submitted,
 * never as approved); Google enrollment and token push-provisioning
 * are blocked, env values are never issuer/BIN/Google evidence, and
 * no cardholder is enrolled on a card that does not exist on the
 * network. Four slots, shared Welcome/GMM Checking, no per-card
 * balance; $150,000 limits are not balances.
 *//* (see header) */
const { binAuthorityConfig } = require('./bin-authority.js');
const { maskedCard } = require('./card-issuing.js');
const { tokenizationConfig, setTokenStatus,
  loadProductionCredentials } =
  require('./outside-store-spending.js');

const PROGRAM_CARD_COUNT = 4;
const IDV_METHODS = Object.freeze(['app', 'sms', 'email']);
const ISSUER_ENROLLMENT_STEPS = Object.freeze([
  { id: 'visa_developer_project',
    label: 'Visa Developer project (Gmm)' },
  { id: 'business_entity_information',
    label: 'Business Entity Information review' },
  { id: 'outbound_callbacks',
    label: 'Outbound callback configuration review' },
  { id: 'issuer_authorization', label: 'Issuer authorization' },
  { id: 'bin_assignment', label: 'BIN assignment' },
  { id: 'visa_bid', label: 'Visa Business ID (BID)' },
  { id: 'production_credentials', label: 'Production credentials' },
  { id: 'google_pay_issuer_id', label: 'Google Pay issuer id' },
]);

function has(env, name) {
  return !!(env && env[name] && String(env[name]).trim());
}

/* (see header) */
function ensureEnrollment(program) {
  if (!program.enrollment || typeof program.enrollment !== 'object') {
    program.enrollment = {};
  }
  const enrollment = program.enrollment;
  if (!enrollment.issuer || typeof enrollment.issuer !== 'object') {
    enrollment.issuer = { steps: {}, created_at: null };
  }
  if (!enrollment.issuer.steps ||
      typeof enrollment.issuer.steps !== 'object') {
    enrollment.issuer.steps = {};
  }
  if (!enrollment.issuer.created_at) {
    enrollment.issuer.created_at = new Date().toISOString();
  }
  if (!Array.isArray(enrollment.cardholders)) {
    enrollment.cardholders = [];
  }
  for (let slot = 1; slot <= PROGRAM_CARD_COUNT; slot++) {
    if (!enrollment.cardholders.some((c) => c && c.slot === slot)) {
      enrollment.cardholders.push({
        slot, status: 'not_enrolled', card_id: null,
        card_last4: null, bin_assigned: false,
        idv: { method: 'app', status: 'blocked_pending_visa_decision',
          reference: null },
        enrolled_at: null, updated_at: null,
      });
    }
  }
  enrollment.cardholders = enrollment.cardholders
    .filter((c) => c && c.slot >= 1 && c.slot <= PROGRAM_CARD_COUNT)
    .sort((a, b) => a.slot - b.slot);
  return enrollment;
}

function issuerStepComplete() {
  // No step is complete from env, a recording, or local state
  // while Visa's decision is waiting.
  return false;
}

function issuerEnrollmentView(program, env) {
  const enrollment = ensureEnrollment(program);
  const authority = binAuthorityConfig(env);
  const credentials = loadProductionCredentials(env);
  const steps = ISSUER_ENROLLMENT_STEPS.map((def) => {
    const recorded = enrollment.issuer.steps[def.id] || null;
    const complete = issuerStepComplete(
      def.id, env, authority, credentials);
    return {
      id: def.id, label: def.label,
      status: complete ? 'complete'
        : recorded ? recorded.status : 'pending',
      reference: recorded ? recorded.reference : null,
      recorded_at: recorded ? recorded.recorded_at : null,
    };
  });
  const complete = steps.every((s) => s.status === 'complete');
  return {
    issuer: 'Welcome/GMM',
    visa_application_status: 'waiting_decision',
    program: 'gmm_four_card_program',
    // The enrollment record exists and is tracking; completion is
    // Visa/Google's to grant, never claimed early.
    enrollment_record: 'created',
    status: 'application_waiting_decision',
    enrolled_production: false,
    steps,
    next_step: (steps.find((s) => s.status !== 'complete') || {})
      .id || null,
    created_at: enrollment.issuer.created_at,
  };
}

/* (see header) */
function recordIssuerEnrollmentStep({ program, body = {},
  env = process.env, save = () => {} }) {
  const enrollment = ensureEnrollment(program);
  const step = String(body.step || '').trim();
  if (!ISSUER_ENROLLMENT_STEPS.some((s) => s.id === step)) {
    return { http: 422, payload: { error: 'STEP_INVALID',
      steps: ISSUER_ENROLLMENT_STEPS.map((s) => s.id) } };
  }
  const reference = String(body.reference || '').trim().slice(0, 200);
  enrollment.issuer.steps[step] = {
    status: 'submitted',
    reference: reference || null,
    recorded_at: new Date().toISOString(),
  };
  save();
  return { http: 200, payload: {
    issuer_enrollment: issuerEnrollmentView(program, env),
    note: 'Filing recorded. Approval is Visa/Google\'s to ' +
      'grant and is never claimed from a recording.',
  } };
}

function cardholderView(entry, program, cards, env) {
  const slot = program.slots.find((s) => s.slot === entry.slot);
  const card = entry.card_id
    ? cards.find((c) => c.id === entry.card_id) : null;
  return {
    slot: entry.slot,
    status: 'blocked_pending_visa_decision',
    card: card ? maskedCard(card, env) : null,
    card_last4: entry.card_last4,
    bin_assigned: false,
    idv: { ...entry.idv },
    wallet_enrollment: {
      provider: 'google_pay',
      status: 'blocked_pending_visa_decision',
      token_reference: null, enrolled_at: null },
    enrolled_at: null,
    updated_at: entry.updated_at,
  };
}

function enrollmentView({ program, cards = [], tokens = [],
  env = process.env } = {}) {
  const enrollment = ensureEnrollment(program);
  const tokenization = tokenizationConfig(env);
  const cardholders = enrollment.cardholders.map((entry) =>
    cardholderView(entry, program, cards, env));
  const enrolled = [];
  const walletEnrolled = [];
  return {
    architecture: 'gmm_enrollment',
    issuer: 'Welcome/GMM',
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    authorization_engine: 'superwoman',
    bin_authority: 'Visa',
    enrollment_architecture_ready: false,
    issuer_enrollment: issuerEnrollmentView(program, env),
    cardholder_enrollment: {
      card_count: PROGRAM_CARD_COUNT,
      enrolled_count: enrolled.length,
      cards: cardholders,
    },
    wallet_enrollment: {
      provider: 'google_pay',
      tokenization,
      push_provisioning_slot: 'blocked_pending_visa_decision',
      idv_step_up_slot: 'blocked_pending_visa_decision',
      idv_methods: [...IDV_METHODS],
      enrolled_count: walletEnrolled.length,
      tokens: [],
      token_lifecycle: ['provision', 'suspend', 'resume', 'delete'],
      actual_google_enrollment_requires: [
        'google_pay_issuer_id', 'production_cards_on_assigned_bin',
        'google_tokenization'],
      no_fake_enrolled_claim: true,
      no_fake_token: true,
    },
    integration_entry: {
      enrollment: 'GET /v1/cards/enrollment',
      record_issuer_step: 'POST /v1/cards/enrollment/issuer/record',
      enroll_cardholder: 'POST /v1/cards/enrollment/cardholder',
      enroll_all_four: 'POST /v1/cards/enrollment/cardholder/all',
      wallet_push_provision:
        'POST /v1/cards/enrollment/wallet/push-provision',
      token_status: 'POST /v1/cards/enrollment/token/:id/status',
    },
    secrets_in_code: false,
  };
}

/* (see header) */
function enrollCardholder({ program, cards, body = {},
  env = process.env, save = () => {} }) {
  const enrollment = ensureEnrollment(program);
  const slotNumber = body.slot;
  if (!Number.isSafeInteger(slotNumber) ||
      slotNumber < 1 || slotNumber > PROGRAM_CARD_COUNT) {
    return { http: 422, payload: { error: 'SLOT_INVALID',
      message: 'Slot must be 1 to 4.' } };
  }
  const slot = program.slots.find((s) => s.slot === slotNumber);
  if (!slot || !slot.card_id) {
    return { http: 409, payload: { error: 'SLOT_EMPTY',
      message: 'Provision this card slot before cardholder ' +
        'enrollment.' } };
  }
  const card = cards.find((c) => c.id === slot.card_id);
  if (!card) {
    return { http: 404, payload: { error: 'CARD_NOT_FOUND' } };
  }
  return { http: 409, payload: {
    error: 'CARDHOLDER_ENROLLMENT_BLOCKED_PENDING_VISA_DECISION',
    message: 'No cardholder enrollment on a non-network card ' +
      'while the Visa application is waiting.',
    visa_application_status: 'waiting_decision',
    enrollment: enrollmentView({ program, cards, env }) } };
}

function enrollAllCardholders({ program, cards, body = {},
  env = process.env, save = () => {} }) {
  const results = [];
  for (let slot = 1; slot <= PROGRAM_CARD_COUNT; slot++) {
    const r = enrollCardholder({ program, cards,
      body: { ...body, slot }, env, save });
    results.push({ slot, http: r.http,
      status: r.payload.cardholder
        ? r.payload.cardholder.status : r.payload.error });
  }
  return { http: 200, payload: {
    results,
    enrollment: enrollmentView({ program, cards, env }),
  } };
}

/* (see header) */
function walletPushProvision({ program, cards, tokens, body = {},
  env = process.env, save = () => {} }) {
  const enrollment = ensureEnrollment(program);
  const slotNumber = body.slot;
  if (!Number.isSafeInteger(slotNumber) ||
      slotNumber < 1 || slotNumber > PROGRAM_CARD_COUNT) {
    return { http: 422, payload: { error: 'SLOT_INVALID' } };
  }
  const slot = program.slots.find((s) => s.slot === slotNumber);
  if (!slot || !slot.card_id) {
    return { http: 409, payload: { error: 'SLOT_EMPTY',
      message: 'Provision this card slot before wallet ' +
        'enrollment.' } };
  }
  return { http: 409, payload: {
    error: 'WALLET_ENROLLMENT_NOT_LIVE',
    message: 'Google push-provisioning is blocked while the Visa ' +
      'application is waiting. Nothing enrolled, no token faked.',
    missing: ['visa_application_decision'],
    visa_application_status: 'waiting_decision',
    enrollment: enrollmentView({ program, cards, tokens, env }) } };
}

/* (see header) */
function enrollmentTokenStatus({ program, cards, tokens, id,
  status, env = process.env, save = () => {} }) {
  const mapped = status === 'resume' ? 'active'
    : status === 'suspend' ? 'suspended'
      : status === 'delete' ? 'deleted' : status;
  const result = setTokenStatus({ tokens, id, status: mapped, save });
  if (result.http !== 200) return result;
  return { http: 200, payload: { ...result.payload,
    enrollment: enrollmentView({ program, cards, tokens, env }) } };
}

module.exports = {
  ISSUER_ENROLLMENT_STEPS, IDV_METHODS, ensureEnrollment,
  issuerEnrollmentView, recordIssuerEnrollmentStep,
  enrollmentView, enrollCardholder, enrollAllCardholders,
  walletPushProvision, enrollmentTokenStatus,
};
