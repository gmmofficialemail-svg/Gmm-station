'use strict';
/*
 * GMM enrollment architecture (issuer: GMM; authorization:
 * Superwoman; BIN authority: Visa).
 *
 * Makes enrollment a first-class, tracked system instead of a
 * loose slot:
 *   - issuer enrollment record: every enrollment step Visa/Google
 *     require, tracked submitted / pending / complete, with the
 *     reference recorded when a step is filed
 *   - cardholder enrollment for all four program cards, bound to
 *     the provisioned card in each slot
 *   - Google Pay wallet enrollment / push-provisioning flow with
 *     an ID&V step-up slot
 *   - token requestor / token lifecycle: provision, suspend,
 *     resume, delete
 *   - enrollment status per card, surfaced in the 4-card
 *     lifecycle and outside-store readiness
 *
 * Honesty: the enrollment architecture is ready and Lilith's
 * enrollment record exists and tracks every step. Actual Google
 * enrollment completes only with the production Google Pay
 * issuer id and Google tokenization on production cards; issuer
 * enrollment completes only when Visa authorizes the issuer,
 * assigns the BIN/BID, and production credentials are live.
 * Nothing here fakes an enrolled state or a token. Full PAN/CVV
 * are never stored or logged; enrollment binds last4 only.
 */
const { binAuthorityConfig } = require('./bin-authority.js');
const { maskedCard } = require('./card-issuing.js');
const { tokenizationConfig, provisionToken, setTokenStatus,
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

/* Enrollment state lives inside the card program record
 * (collections.card_program[0].enrollment), so it persists with
 * the program and the lifecycle can report it per card. */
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
        idv: { method: 'app', status: 'step_up_slot_ready',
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

function issuerStepComplete(stepId, env, authority, credentials) {
  switch (stepId) {
    case 'visa_developer_project': return true;
    case 'issuer_authorization':
      return has(env, 'GMM_ISSUER_AUTHORIZATION_REF') ||
        authority.bin_assigned;
    case 'bin_assignment': return authority.bin_assigned;
    case 'visa_bid': return has(env, 'GMM_VISA_BID');
    case 'production_credentials':
      return credentials.production_credentials_complete;
    case 'google_pay_issuer_id':
      return has(env, 'GMM_GOOGLE_PAY_ISSUER_ID');
    default: return false;
  }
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
    issuer: 'GMM',
    program: 'gmm_four_card_program',
    // The enrollment record exists and is tracking; completion is
    // Visa/Google's to grant, never claimed early.
    enrollment_record: 'created',
    status: complete ? 'enrolled_production'
      : 'enrollment_in_progress',
    enrolled_production: complete,
    steps,
    next_step: (steps.find((s) => s.status !== 'complete') || {})
      .id || null,
    created_at: enrollment.issuer.created_at,
  };
}

/* Records a filed enrollment step (e.g. Business Entity
 * Information submitted, callbacks submitted) with its reference.
 * Recording a filing never marks Visa's review approved:
 * completion is derived from the assigned values themselves. */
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
    status: entry.status,
    card: card ? maskedCard(card, env) : null,
    card_last4: entry.card_last4,
    bin_assigned: !!entry.bin_assigned,
    idv: { ...entry.idv },
    wallet_enrollment: slot
      ? { ...slot.wallet_enrollment } : null,
    enrolled_at: entry.enrolled_at,
    updated_at: entry.updated_at,
  };
}

function enrollmentView({ program, cards = [], tokens = [],
  env = process.env } = {}) {
  const enrollment = ensureEnrollment(program);
  const tokenization = tokenizationConfig(env);
  const cardholders = enrollment.cardholders.map((entry) =>
    cardholderView(entry, program, cards, env));
  const enrolled = cardholders.filter((c) =>
    c.status.startsWith('enrolled'));
  const walletEnrolled = cardholders.filter((c) =>
    c.wallet_enrollment &&
    c.wallet_enrollment.status === 'enrolled');
  return {
    architecture: 'gmm_enrollment',
    issuer: 'GMM',
    authorization_engine: 'superwoman',
    bin_authority: 'Visa',
    enrollment_architecture_ready: true,
    issuer_enrollment: issuerEnrollmentView(program, env),
    cardholder_enrollment: {
      card_count: PROGRAM_CARD_COUNT,
      enrolled_count: enrolled.length,
      cards: cardholders,
    },
    wallet_enrollment: {
      provider: 'google_pay',
      tokenization,
      push_provisioning_slot: 'ready',
      idv_step_up_slot: 'ready',
      idv_methods: [...IDV_METHODS],
      enrolled_count: walletEnrolled.length,
      tokens: tokens.map((t) => ({
        id: t.id, card_last4: t.card_last4,
        token_last4: t.token_last4, status: t.status })),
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

/* Enrolls the cardholder for one provisioned program slot.
 * Stand-in cards enroll as integration enrollment; production
 * enrollment is recorded only on an assigned-BIN card with
 * production configured. ID&V stays a step-up slot until a real
 * ID&V reference from the production flow is presented. */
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
  const authority = binAuthorityConfig(env);
  const production = card.bin_assigned &&
    authority.production_readiness.ready;
  const entry = enrollment.cardholders
    .find((c) => c.slot === slotNumber);
  const now = new Date().toISOString();
  const idvMethod = IDV_METHODS.includes(body.idv_method)
    ? body.idv_method : 'app';
  const idvReference = String(body.idv_reference || '')
    .trim().slice(0, 200);
  entry.status = production
    ? 'enrolled_production' : 'enrolled_integration';
  entry.card_id = card.id;
  entry.card_last4 = card.card_last4;
  entry.bin_assigned = !!card.bin_assigned;
  entry.idv = {
    method: idvMethod,
    status: production && idvReference
      ? 'step_up_recorded' : 'step_up_slot_ready',
    reference: production && idvReference ? idvReference : null,
  };
  if (!entry.enrolled_at) entry.enrolled_at = now;
  entry.updated_at = now;
  save();
  return { http: 200, payload: {
    cardholder: cardholderView(entry, program, cards, env),
    enrollment: enrollmentView({ program, cards, env }),
  } };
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

/*
 * Google Pay push-provisioning flow slot for one enrolled card.
 * With a real Google token reference it records the token through
 * the tokenization adapter (which refuses until production).
 * Without one it reports the push-provisioning state plainly:
 * ready to push only with issuer id + production card +
 * cardholder enrollment, blocked with the exact missing items
 * otherwise. ID&V step-up is part of the flow, never faked.
 */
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
  const entry = enrollment.cardholders
    .find((c) => c.slot === slotNumber);
  const tokenization = tokenizationConfig(env);
  const missing = [];
  if (!entry || !entry.status.startsWith('enrolled')) {
    missing.push('cardholder_enrollment');
  }
  if (!tokenization.issuer_id_configured) {
    missing.push('google_pay_issuer_id');
  }
  if (!tokenization.production_ready || !slot.bin_assigned) {
    missing.push('production_card_on_assigned_bin');
  }
  const idv = {
    method: IDV_METHODS.includes(body.idv_method)
      ? body.idv_method : 'app',
    status: missing.length === 0
      ? 'step_up_ready' : 'step_up_slot_ready',
  };
  if (body.token_reference) {
    if (missing.length > 0) {
      return { http: 409, payload: {
        error: 'WALLET_ENROLLMENT_NOT_LIVE',
        message: 'Push provisioning records only when every ' +
          'enrollment item is in place. Nothing enrolled, ' +
          'no token faked.',
        missing, idv,
        enrollment: enrollmentView(
          { program, cards, tokens, env }) } };
    }
    const provisioned = provisionToken({ tokens, cards,
      body: { card_id: slot.card_id,
        token_reference: body.token_reference,
        token_last4: body.token_last4,
        idv_method: idv.method }, env, save });
    if (provisioned.http === 201 || provisioned.http === 200) {
      slot.wallet_enrollment = {
        provider: 'google_pay', status: 'enrolled',
        token_reference: String(body.token_reference)
          .trim().slice(0, 200),
        enrolled_at: new Date().toISOString(),
      };
      slot.updated_at = new Date().toISOString();
      save();
    }
    return { http: provisioned.http, payload: {
      ...provisioned.payload, idv,
      enrollment: enrollmentView({ program, cards, tokens, env }),
    } };
  }
  return { http: 200, payload: {
    slot: slotNumber,
    card_last4: slot.card_last4,
    push_provisioning: {
      slot_ready: true,
      status: missing.length === 0
        ? 'ready_to_push' : 'blocked_visa_google_values_pending',
      missing,
    },
    idv,
    wallet_enrollment: { ...slot.wallet_enrollment },
    enrollment: enrollmentView({ program, cards, tokens, env }),
  } };
}

/* Token lifecycle under the enrollment architecture:
 * provision (above), suspend, resume, delete. */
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
