'use strict';
/*
 * Welcome/GMM four-card-slot lifecycle. Exactly four slots drawing
 * on shared Welcome/GMM Checking (no per-card balance; $150,000
 * per-card limits and a NOT_ACTIVE sponsor credit limit are limits,
 * never balances). The Visa application is waiting for Visa's
 * decision: provisioning, wallet/Google enrollment, live spend and
 * production-live are all blocked, env values are never issuer/BIN
 * evidence, and stored status/token claims are never counted as
 * production or enrolled. No PAN/CVV is generated or returned.
 *//* (see header: fail-closed while Visa decision waits) */
const crypto = require('node:crypto');
const { binAuthorityConfig, WELCOME_GMM_CARD_PROGRAM } =
  require('./bin-authority.js');
const { cardIssuingConfig, issueVirtualCard, maskedCard } =
  require('./card-issuing.js');
const { ensureEnrollment, enrollmentView } =
  require('./enrollment-architecture.js');

const PROGRAM_CARD_COUNT = 4;
const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;

const LIFECYCLE_STAGES = Object.freeze([
  { id: 'architecture_ready', label: 'Architecture ready',
    phase: 'Design' },
  { id: 'issuer_authorization', label: 'Issuer authorization' },
  { id: 'bin_assignment', label: 'BIN assignment' },
  { id: 'production_credentials', label: 'Production credentials' },
  { id: 'card_provisioning', label: 'Card provisioning' },
  { id: 'wallet_enrollment', label: 'Wallet enrollment' },
  { id: 'live_spend_test', label: 'Live spend test' },
  { id: 'production_live', label: 'Production live' },
]);

const LIFECYCLE_ENV = Object.freeze([
  'GMM_ISSUER_AUTHORIZATION_REF', 'GMM_CARD_BIN',
  'GMM_BIN_ASSIGNMENT_REF', 'GMM_BIN_EFFECTIVE_DATE',
  'GMM_VISA_BID', 'GMM_VISA_MLE_KEY_ID',
  'GMM_VISA_MLE_PRIVATE_KEY_PEM', 'GMM_VISA_TWO_WAY_SSL_CERT_PEM',
  'GMM_VISA_TWO_WAY_SSL_KEY_PEM', 'GMM_GOOGLE_PAY_ISSUER_ID',
  'GMM_CARD_WEBHOOK_SECRET',
]);

function has(env, name) {
  return !!(env && env[name] && String(env[name]).trim());
}

function emptySlot(slot) {
  return {
    slot, status: 'empty', card_id: null, card_last4: null,
    card_fingerprint: null, bin: null, bin_assigned: false,
    wallet_enrollment: {
      provider: 'google_pay',
      status: 'blocked_pending_visa_decision',
      token_reference: null, enrolled_at: null,
    },
    limits: {
      per_transaction_minor: WELCOME_GMM_CARD_PROGRAM
        .per_card_per_transaction_limit_minor,
      daily_minor: WELCOME_GMM_CARD_PROGRAM
        .per_card_daily_limit_minor },
    limits_are_balances: false,
    balance_minor: null,
    provisioned_at: null, updated_at: null,
  };
}

/* (see header: fail-closed while Visa decision waits) */
function ensureCardProgram(collections) {
  if (!Array.isArray(collections.card_program)) {
    collections.card_program = [];
  }
  if (!collections.card_program[0] ||
      typeof collections.card_program[0] !== 'object') {
    collections.card_program[0] = {};
  }
  const program = collections.card_program[0];
  if (!Array.isArray(program.slots)) program.slots = [];
  for (let i = 1; i <= PROGRAM_CARD_COUNT; i++) {
    if (!program.slots.some((s) => s && s.slot === i)) {
      program.slots.push(emptySlot(i));
    }
  }
  program.slots = program.slots
    .filter((s) => s && s.slot >= 1 && s.slot <= PROGRAM_CARD_COUNT)
    .sort((a, b) => a.slot - b.slot);
  if (!Array.isArray(program.webhook_events)) {
    program.webhook_events = [];
  }
  if (program.live_spend_test === undefined) {
    program.live_spend_test = null;
  }
  ensureEnrollment(program);
  return program;
}

function slotView(slot, cards, env) {
  const card = slot.card_id
    ? cards.find((c) => c.id === slot.card_id) : null;
  return {
    slot: slot.slot,
    // Stored provisioned/enrolled claims are not evidence while
    // Visa's decision is waiting.
    status: slot.card_id
      ? 'blocked_pending_visa_decision' : 'empty',
    card: card ? maskedCard(card, env) : null,
    card_last4: slot.card_last4,
    bin: null,
    bin_assigned: false,
    spendable_on_network: false,
    limits: slot.limits || {
      per_transaction_minor: WELCOME_GMM_CARD_PROGRAM
        .per_card_per_transaction_limit_minor,
      daily_minor: WELCOME_GMM_CARD_PROGRAM
        .per_card_daily_limit_minor },
    limits_are_balances: false,
    balance_minor: null,
    wallet_enrollment: {
      provider: 'google_pay',
      status: 'blocked_pending_visa_decision',
      token_reference: null, enrolled_at: null },
    provisioned_at: null,
    updated_at: slot.updated_at,
  };
}

function cardProgramLifecycle({ program, cards = [],
  env = process.env } = {}) {
  const authority = binAuthorityConfig(env);
  const issuing = cardIssuingConfig(env);
  const slots = program && Array.isArray(program.slots)
    ? program.slots : [];
  const filled = slots.filter((s) => s.card_id);
  const productionCards = [];
  const enrolled = [];
  // A configured reference is not an issuer approval. No independent
  // Visa/sponsor evidence verifier is wired into this lifecycle yet.
  const issuerComplete = false;
  const binComplete = authority.bin_assigned;
  // Configured credential-shaped values are not evidence that Visa has
  // provisioned/activated the issuer connection. No live adapter is wired.
  const credentialsComplete = false;
  const productionReady = false;
  const provisioningComplete =
    productionCards.length === PROGRAM_CARD_COUNT;
  const walletComplete = enrolled.length === PROGRAM_CARD_COUNT;
  const test = program ? program.live_spend_test : null;
  const testComplete = false;
  const productionLive = issuerComplete && binComplete &&
    credentialsComplete && provisioningComplete && walletComplete &&
    testComplete;

  const stage = (id, status, detail, blockedBy) => {
    const def = LIFECYCLE_STAGES.find((s) => s.id === id);
    return { id, label: def.label,
      ...(def.phase ? { phase: def.phase } : {}),
      status, detail,
      ...(blockedBy ? { blocked_by: blockedBy } : {}) };
  };
  const stages = [
    stage('architecture_ready', 'complete',
      '4-card lifecycle, provisioning, wallet slot, webhook ' +
      'security and readiness tracking are built.'),
    issuerComplete
      ? stage('issuer_authorization', 'complete',
          'Issuer authorization reference configured.')
      : stage('issuer_authorization', 'pending',
          'Awaiting issuer authorization: Visa business entity ' +
          'and outbound callback review must clear first.',
          'visa_review'),
    binComplete
      ? stage('bin_assignment', 'complete',
          'Visa-assigned BIN configured with assignment reference.')
      : issuerComplete
        ? stage('bin_assignment', 'pending',
            'Actual BIN assignment pending from Visa.')
        : stage('bin_assignment', 'blocked',
            'Actual BIN assignment pending from Visa.',
            'issuer_authorization'),
    credentialsComplete
      ? stage('production_credentials', 'complete',
          'Production credential slots configured.')
      : stage('production_credentials',
          'pending',
          'Production credentials pending: ' +
          authority.production_readiness.missing.join(', ') + '.'),
    provisioningComplete
      ? stage('card_provisioning', 'complete',
          'All four cards provisioned on the assigned BIN.')
      : filled.length === PROGRAM_CARD_COUNT
        ? stage('card_provisioning', 'pending',
            'Stored slot records are not issued cards; provisioning ' +
            'is blocked while the Visa application is waiting.')
        : stage('card_provisioning', 'blocked',
            filled.length + ' of 4 card slots have stored records; ' +
            'none is an issued card' +
            (productionReady
              ? ' on the assigned BIN.'
              : ' as integration cards on the stand-in.')),
    walletComplete
      ? stage('wallet_enrollment', 'complete',
          'All four cards enrolled in Google Pay.')
      : stage('wallet_enrollment', 'blocked',
            'Google Pay enrollment is blocked while the Visa ' +
            'application is waiting.',
            'issuer_authorization'),
    testComplete
      ? stage('live_spend_test', 'complete',
          'Live spend test approved and recorded.')
      : stage('live_spend_test', 'blocked',
            'No live spend test yet; it runs only on production ' +
            'cards after wallet enrollment.',
            'wallet_enrollment'),
    productionLive
      ? stage('production_live', 'complete',
          'Production live: all four cards spendable.')
      : stage('production_live', 'blocked',
          'Not production live and not spendable on the network ' +
          'until every prior stage completes.'),
  ];
  // Production-live blocked_by is the first incomplete prior stage.
  const firstOpen = stages.find((s) => s.status !== 'complete');
  if (!productionLive && firstOpen) {
    stages[stages.length - 1].blocked_by = firstOpen.id;
  }

  return {
    program: 'gmm_four_card_program',
    issuer: 'Welcome/GMM',
    external_issuer_api: false,
    card_program: WELCOME_GMM_CARD_PROGRAM,
    visa_application_status: 'waiting_decision',
    env_is_issuer_or_bin_evidence: false,
    authorization_engine: 'superwoman',
    bin_authority: 'Visa',
    product: 'Welcome/GMM card slots (Visa application waiting)',
    project: 'Gmm',
    card_count: PROGRAM_CARD_COUNT,
    stages,
    next_stage: firstOpen ? firstOpen.id : null,
    slots: slots.map((s) => slotView(s, cards, env)),
    counts: {
      slots_filled: filled.length,
      production_cards: productionCards.length,
      wallet_enrolled: enrolled.length,
    },
    production_readiness_checklist: {
      architecture_ready: true,
      issuer_authorization: issuerComplete,
      visa_assigned_bin: binComplete,
      assignment_reference_configured:
        authority.slot.assignment_reference_configured,
      production_credentials_complete: credentialsComplete,
      google_pay_issuer_id_configured:
        issuing.google_pay.issuer_id_configured,
      four_cards_provisioned_on_assigned_bin: provisioningComplete,
      wallet_enrolled_all_four: walletComplete,
      live_spend_test_approved: testComplete,
      webhook_secret_configured: has(env, 'GMM_CARD_WEBHOOK_SECRET'),
    },
    enrollment: enrollmentView({ program, cards, env }),
    missing: authority.production_readiness.missing,
    live_spend_test: test
      ? { ...test } : { status: 'not_run', result: null },
    webhook_security: {
      signed_webhook_verification_slot: 'blocked_pending_visa_decision',
      secret_configured: has(env, 'GMM_CARD_WEBHOOK_SECRET'),
      signature_header: 'x-gmm-signature',
      signature_format: 'sha256=<hmac-sha256 hex of raw body>',
      timestamp_header: 'x-gmm-timestamp',
      replay_protection: {
        event_id_required: true,
        timestamp_window_seconds: WEBHOOK_REPLAY_WINDOW_SECONDS,
        duplicate_event_ids_rejected: true,
      },
      endpoint: 'POST /v1/cards/program/webhooks',
    },
    integration_entry: {
      lifecycle: 'GET /v1/cards/program',
      provision_card: 'POST /v1/cards/program/provision',
      wallet_enrollment:
        'POST /v1/cards/program/slots/:slot/wallet-enrollment',
      live_spend_test: 'POST /v1/cards/program/live-spend-test',
      webhooks: 'POST /v1/cards/program/webhooks',
      card_readiness: 'GET /v1/cards/readiness',
      outside_store_readiness:
        'GET /v1/cards/outside-store/readiness',
      enrollment: 'GET /v1/cards/enrollment',
      enroll_cardholder: 'POST /v1/cards/enrollment/cardholder',
      enroll_all_four: 'POST /v1/cards/enrollment/cardholder/all',
      wallet_push_provision:
        'POST /v1/cards/enrollment/wallet/push-provision',
      bin_authority_readiness: 'GET /v1/cards/bin-authority',
      visa_readiness: 'GET /visa/readiness',
    },
    production_swap: {
      available: false,
      env_swap_activates: false,
      rebuild_required: true,
      code_change_required: true,
      set_environment: [...LIFECYCLE_ENV],
    },
    awaiting_issuer_authorization: !issuerComplete,
    bin_assignment_pending: !binComplete,
    // BIN code integration with bin-authority.js: the BIN
    // Authority slot, BIN validation, and the seamless Visa
    // assignment swap. The stand-in/sample BIN code is labeled
    // not assigned until Visa assigns the production BIN code.
    bin_code: {
      active_bin_code: authority.active_bin,
      active_bin_code_kind: authority.active_bin_kind,
      bin_code_assigned: binComplete,
      bin_code_label: binComplete
        ? 'visa_assigned_bin_code'
        : 'stand_in_sample_bin_code_not_assigned',
      bin_authority_slot_status: authority.slot.status,
      bin_validation: authority.bin_validation,
      validate_endpoint: 'POST /v1/cards/bin/validate',
      bin_authority_readiness: 'GET /v1/cards/bin-authority',
      assignment_swap: authority.seamless_visa_assignment_swap,
    },
    active_bin: authority.active_bin,
    active_bin_kind: authority.active_bin_kind,
    bin_assigned: binComplete,
    stand_in_cards_spendable_on_network: false,
    spendable_on_network: false,
    production_live: false,
    secrets_in_code: false,
  };
}

/* (see header: fail-closed while Visa decision waits) */
function provisionProgramCard({ program, cards, body = {},
  env = process.env, save = () => {} }) {
  let slot = null;
  if (body.slot !== undefined && body.slot !== null) {
    if (!Number.isSafeInteger(body.slot) ||
        body.slot < 1 || body.slot > PROGRAM_CARD_COUNT) {
      return { http: 422, payload: { error: 'SLOT_INVALID',
        message: 'Slot must be 1 to 4.' } };
    }
    slot = program.slots.find((s) => s.slot === body.slot);
    if (slot.card_id) {
      return { http: 409, payload: { error: 'SLOT_ALREADY_FILLED',
        slot: slot.slot, card_last4: slot.card_last4 } };
    }
  } else {
    slot = program.slots.find((s) => !s.card_id) || null;
    if (!slot) {
      return { http: 409, payload: {
        error: 'PROGRAM_SLOTS_FULL',
        message: 'All four GMM program card slots are filled.' } };
    }
  }
  return issueVirtualCard({ store: cards, body, env, save });
}

/* (see header: fail-closed while Visa decision waits) */
function enrollProgramCardWallet({ program, cards, slotNumber,
  body = {}, env = process.env, save = () => {} }) {
  const slot = program.slots.find((s) => s.slot === slotNumber);
  if (!slot) {
    return { http: 404, payload: { error: 'SLOT_NOT_FOUND' } };
  }
  if (!slot.card_id) {
    return { http: 409, payload: { error: 'SLOT_EMPTY',
      message: 'Provision this card slot before wallet enrollment.' } };
  }
  return { http: 409, payload: {
    error: 'WALLET_ENROLLMENT_NOT_LIVE',
    message: 'Google Pay enrollment is blocked while the Visa ' +
      'application is waiting. Nothing enrolled, no token faked.',
    visa_application_status: 'waiting_decision',
    slot: slotView(slot, cards, env),
    lifecycle: cardProgramLifecycle({ program, cards, env }),
  } };
}

/* (see header: fail-closed while Visa decision waits) */
function recordLiveSpendTest({ env = process.env } = {}) {
  const authority = binAuthorityConfig(env);
  return { http: 409, payload: {
    error: 'LIVE_SPEND_TEST_BLOCKED',
    message: 'Live spend test is blocked while the Visa ' +
      'application is waiting. Nothing recorded as passed.',
    visa_application_status: 'waiting_decision',
    missing: authority.production_readiness.missing } };
}

function parseSignatureHeader(header) {
  const raw = String(header || '').trim();
  if (!raw) return {};
  if (/^sha256=/i.test(raw)) {
    return { signature: raw.slice('sha256='.length).trim() };
  }
  if (raw.includes('=')) {
    const parts = {};
    for (const piece of raw.split(',')) {
      const [k, v] = piece.split('=').map((s) => s && s.trim());
      if (k && v) parts[k] = v;
    }
    return { signature: parts.v1 || parts.sha256 || null,
      timestamp: parts.t || null };
  }
  return { signature: raw };
}

/* (see header: fail-closed while Visa decision waits) */
function handleCardProgramWebhook() {
  // No external issuer webhook is accepted while Visa's decision
  // is waiting; a signed payload is not issuer evidence and no
  // event record is stored that could be replayed as approval.
  return { http: 503, payload: {
    error: 'CARD_WEBHOOK_BLOCKED_PENDING_VISA_DECISION',
    received: false,
    visa_application_status: 'waiting_decision' } };
}

module.exports = {
  PROGRAM_CARD_COUNT, LIFECYCLE_STAGES, LIFECYCLE_ENV,
  WEBHOOK_REPLAY_WINDOW_SECONDS, ensureCardProgram,
  cardProgramLifecycle, provisionProgramCard,
  enrollProgramCardWallet, recordLiveSpendTest,
  handleCardProgramWebhook,
};
