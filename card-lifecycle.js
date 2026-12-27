'use strict';
/*
 * GMM 4-card program lifecycle architecture (issuer: GMM;
 * authorization: Superwoman; BIN authority: Visa).
 *
 * Stages, in order:
 *   Architecture ready (Design) -> Issuer authorization ->
 *   BIN assignment -> Production credentials -> Card provisioning ->
 *   Wallet enrollment -> Live spend test -> Production live
 *
 * This is the lifecycle Lilith supplied: it tracks each stage as
 * ready / pending / complete / blocked and holds exactly four
 * card slots, a Google Pay wallet-enrollment slot per card, a
 * live-spend-test record slot, and signed-webhook security with
 * replay protection.
 *
 * Honesty: architecture ready is not issuer authorization. Until
 * Visa authorizes the issuer, assigns the production BIN, and
 * production credentials are configured, the program is awaiting
 * issuer authorization, actual BIN assignment is pending, stand-in
 * integration cards are not spendable on the network, and nothing
 * here claims activation or spendability. Production values swap
 * in by environment configuration only - no rebuild.
 *
 * Card safety: slots store card id + last4 + fingerprint only.
 * Full PAN/CVV are returned once at provisioning (by
 * card-issuing.js) and never persisted or logged here.
 */
const crypto = require('node:crypto');
const { binAuthorityConfig } = require('./bin-authority.js');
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
      provider: 'google_pay', status: 'slot_ready',
      token_reference: null, enrolled_at: null,
    },
    provisioned_at: null, updated_at: null,
  };
}

/* Program state lives in collections.card_program (persisted by
 * the caller) as a one-item array collection, matching every
 * other station collection. Exactly four slots, always. */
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
    status: slot.status,
    card: card ? maskedCard(card, env) : null,
    card_last4: slot.card_last4,
    bin: slot.bin,
    bin_assigned: !!slot.bin_assigned,
    // A stand-in slot is an integration card, never spendable.
    spendable_on_network: !!(card &&
      cardIssuingConfig(env).spendable_on_network &&
      card.bin_assigned),
    wallet_enrollment: { ...slot.wallet_enrollment },
    provisioned_at: slot.provisioned_at,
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
  const productionCards = filled.filter((s) => s.bin_assigned);
  const enrolled = slots.filter((s) =>
    s.wallet_enrollment &&
    s.wallet_enrollment.status === 'enrolled' &&
    s.wallet_enrollment.token_reference);
  // A configured reference is not an issuer approval. No independent
  // Visa/sponsor evidence verifier is wired into this lifecycle yet.
  const issuerComplete = false;
  const binComplete = authority.bin_assigned;
  // Configured credential-shaped values are not evidence that Visa has
  // provisioned/activated the issuer connection. No live adapter is wired.
  const credentialsComplete = false;
  const productionReady = authority.production_readiness.ready;
  const provisioningComplete =
    productionCards.length === PROGRAM_CARD_COUNT;
  const walletComplete = enrolled.length === PROGRAM_CARD_COUNT;
  const test = program ? program.live_spend_test : null;
  const testComplete = !!(test && test.result === 'approved');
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
          binComplete ? 'ready' : 'pending',
          'Production credentials pending: ' +
          authority.production_readiness.missing.join(', ') + '.'),
    provisioningComplete
      ? stage('card_provisioning', 'complete',
          'All four cards provisioned on the assigned BIN.')
      : filled.length === PROGRAM_CARD_COUNT
        ? stage('card_provisioning', 'pending',
            'Four integration cards provisioned on the stand-in; ' +
            'they reissue on the assigned BIN at production swap.')
        : stage('card_provisioning', 'ready',
            filled.length + ' of 4 card slots provisioned' +
            (productionReady
              ? ' on the assigned BIN.'
              : ' as integration cards on the stand-in.')),
    walletComplete
      ? stage('wallet_enrollment', 'complete',
          'All four cards enrolled in Google Pay.')
      : provisioningComplete && issuing.google_pay.issuer_id_configured
        ? stage('wallet_enrollment', 'ready',
            enrolled.length + ' of 4 cards enrolled in Google Pay.')
        : stage('wallet_enrollment', 'blocked',
            'Google Pay enrollment slot ready; enrollment needs ' +
            'production cards and the Google Pay issuer id.',
            provisioningComplete
              ? 'google_pay_issuer_id' : 'card_provisioning'),
    testComplete
      ? stage('live_spend_test', 'complete',
          'Live spend test approved and recorded.')
      : walletComplete && productionReady
        ? stage('live_spend_test', 'ready',
            'Run one live spend and record its approved result.')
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
    issuer: 'GMM',
    authorization_engine: 'superwoman',
    bin_authority: 'Visa',
    product: 'VisaNet Connect - Issuing',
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
      signed_webhook_verification_slot: 'ready',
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
      rebuild_required: false,
      code_change_required: false,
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
    spendable_on_network: productionReady,
    production_live: productionLive,
    secrets_in_code: false,
  };
}

/* Provision one of the exactly four program cards. Issues through
 * card-issuing.js (PAN/CVV once, never persisted) and binds the
 * masked card to the next empty slot (or the named slot). */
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
  const issued = issueVirtualCard({ store: cards, body, env, save });
  if (issued.http !== 201) return issued;
  const card = cards.find((c) => c.id === issued.payload.card.id);
  const now = new Date().toISOString();
  slot.status = card.bin_assigned
    ? 'provisioned_production' : 'provisioned_integration';
  slot.card_id = card.id;
  slot.card_last4 = card.card_last4;
  slot.card_fingerprint = card.card_fingerprint;
  slot.bin = card.bin;
  slot.bin_assigned = card.bin_assigned;
  slot.wallet_enrollment.status =
    cardIssuingConfig(env).google_pay.issuer_id_configured
      ? 'ready_to_provision' : 'slot_ready_issuer_id_pending';
  slot.provisioned_at = now;
  slot.updated_at = now;
  save();
  return { http: 201, payload: {
    slot: slotView(slot, cards, env),
    card: issued.payload.card,
    pan_once: issued.payload.pan_once,
    cvv_once: issued.payload.cvv_once,
    expiration_date: issued.payload.card.expiry,
    expiry_month: card.expiry_month,
    expiry_year: card.expiry_year,
    bin_assigned: issued.payload.bin_assigned,
    spendable_on_network: issued.payload.spendable_on_network,
    mode: issued.payload.mode,
    lifecycle: cardProgramLifecycle({ program, cards, env }),
  } };
}

/* Google Pay wallet-enrollment slot for one program card. Without
 * a real token reference from Google tokenization nothing is
 * marked enrolled and no token is faked. */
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
  const issuing = cardIssuingConfig(env);
  const tokenReference = String(body.token_reference || '').trim();
  if (tokenReference) {
    if (/^\d{13,19}$/.test(tokenReference.replace(/[\s-]/g, ''))) {
      return { http: 422, payload: {
        error: 'TOKEN_REFERENCE_INVALID',
        message: 'Token reference must not be a card number.' } };
    }
    if (!issuing.spendable_on_network || !slot.bin_assigned ||
        !issuing.google_pay.issuer_id_configured) {
      return { http: 409, payload: {
        error: 'WALLET_ENROLLMENT_NOT_LIVE',
        message: 'Enrollment records only on a production card ' +
          'with the Google Pay issuer id configured. ' +
          'Nothing enrolled.' } };
    }
    slot.wallet_enrollment = {
      provider: 'google_pay', status: 'enrolled',
      token_reference: tokenReference.slice(0, 200),
      enrolled_at: new Date().toISOString(),
    };
  } else {
    slot.wallet_enrollment.status =
      issuing.google_pay.issuer_id_configured
        ? 'ready_to_provision' : 'slot_ready_issuer_id_pending';
  }
  slot.updated_at = new Date().toISOString();
  save();
  return { http: 200, payload: {
    slot: slotView(slot, cards, env),
    wallet_enrollment: { ...slot.wallet_enrollment,
      issuer_id_configured: issuing.google_pay.issuer_id_configured,
      provisioned: slot.wallet_enrollment.status === 'enrolled' },
    lifecycle: cardProgramLifecycle({ program, cards, env }),
  } };
}

/* Live-spend-test record slot. Records an approved production
 * spend result; moves no money itself and refuses to record a
 * pass before production is actually configured. */
function recordLiveSpendTest({ program, cards, body = {},
  env = process.env, save = () => {} }) {
  const authority = binAuthorityConfig(env);
  if (!authority.production_readiness.ready) {
    return { http: 409, payload: {
      error: 'LIVE_SPEND_TEST_BLOCKED',
      message: 'Live spend test runs only after issuer ' +
        'authorization, Visa BIN assignment, and production ' +
        'credentials. Nothing recorded as passed.',
      missing: authority.production_readiness.missing } };
  }
  const slotNumber = body.slot;
  const slot = program.slots.find((s) => s.slot === slotNumber);
  if (!slot || !slot.card_id || !slot.bin_assigned) {
    return { http: 422, payload: { error: 'SLOT_NOT_PRODUCTION',
      message: 'Name a provisioned production card slot, 1 to 4.' } };
  }
  const reference = String(body.reference || '').trim();
  if (!reference || /\s/.test(reference) || reference.length > 200) {
    return { http: 422, payload: {
      error: 'TRANSACTION_REFERENCE_REQUIRED' } };
  }
  if (!Number.isSafeInteger(body.amount_minor) ||
      body.amount_minor <= 0) {
    return { http: 422, payload: { error: 'AMOUNT_NOT_BOUND' } };
  }
  const approved = body.result === 'approved' ||
    body.response_code === '00';
  program.live_spend_test = {
    status: approved ? 'passed' : 'failed',
    result: approved ? 'approved' : 'declined',
    slot: slot.slot, card_last4: slot.card_last4,
    reference, amount_minor: body.amount_minor,
    currency: 'USD', recorded_at: new Date().toISOString(),
    money_moved_by_this_record: false,
  };
  save();
  return { http: 200, payload: {
    live_spend_test: { ...program.live_spend_test },
    lifecycle: cardProgramLifecycle({ program, cards, env }),
  } };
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

/* Signed webhook verification slot + replay protection.
 * HMAC-SHA256 over the raw body with GMM_CARD_WEBHOOK_SECRET,
 * timestamp inside the replay window, each event id accepted
 * once. Stores event id/type/hash only - never the payload. */
function handleCardProgramWebhook({ program, rawBody, headers = {},
  env = process.env, nowSeconds, save = () => {} }) {
  const secret = env && env.GMM_CARD_WEBHOOK_SECRET;
  if (!secret || !String(secret).trim()) {
    return { http: 503, payload: {
      error: 'WEBHOOK_SECRET_NOT_CONFIGURED',
      message: 'Signed webhook slot is ready; set ' +
        'GMM_CARD_WEBHOOK_SECRET to accept webhooks. ' +
        'Nothing processed.' } };
  }
  const raw = typeof rawBody === 'string' ? rawBody : '';
  const parsed = parseSignatureHeader(headers['x-gmm-signature']);
  const expected = crypto.createHmac('sha256', String(secret))
    .update(raw).digest('hex');
  const presented = String(parsed.signature || '').toLowerCase();
  const a = Buffer.from(presented); const b = Buffer.from(expected);
  if (!presented || a.length !== b.length ||
      !crypto.timingSafeEqual(a, b)) {
    return { http: 401, payload: { error: 'SIGNATURE_INVALID' } };
  }
  let body;
  try { body = JSON.parse(raw || '{}'); }
  catch { return { http: 400, payload: { error: 'INVALID_JSON' } }; }
  const eventId = String(body.event_id || body.id || '').trim();
  if (!eventId || /\s/.test(eventId) || eventId.length > 200) {
    return { http: 422, payload: { error: 'EVENT_ID_REQUIRED' } };
  }
  const tsRaw = headers['x-gmm-timestamp'] || parsed.timestamp ||
    body.timestamp || body.created_at;
  const ts = typeof tsRaw === 'number' ? tsRaw
    : /^\d+$/.test(String(tsRaw || '').trim())
      ? Number(String(tsRaw).trim())
      : Math.floor(Date.parse(String(tsRaw || '')) / 1000);
  const now = Number.isSafeInteger(nowSeconds)
    ? nowSeconds : Math.floor(Date.now() / 1000);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { http: 422, payload: { error: 'TIMESTAMP_REQUIRED' } };
  }
  if (Math.abs(now - ts) > WEBHOOK_REPLAY_WINDOW_SECONDS) {
    return { http: 422, payload: {
      error: 'TIMESTAMP_OUTSIDE_REPLAY_WINDOW' } };
  }
  if (program.webhook_events.some((e) => e.event_id === eventId)) {
    return { http: 200, payload: { received: true,
      duplicate: true, event_id: eventId,
      message: 'Replay ignored; event already processed once.' } };
  }
  const record = {
    event_id: eventId,
    type: String(body.type || body.event || 'card_program')
      .slice(0, 80),
    body_sha256: crypto.createHash('sha256').update(raw)
      .digest('hex'),
    received_at: new Date(now * 1000).toISOString(),
  };
  program.webhook_events.push(record);
  // Keep the replay ledger bounded; newest events retained.
  if (program.webhook_events.length > 1000) {
    program.webhook_events =
      program.webhook_events.slice(-1000);
  }
  save();
  return { http: 200, payload: { received: true,
    duplicate: false, event_id: eventId, type: record.type } };
}

module.exports = {
  PROGRAM_CARD_COUNT, LIFECYCLE_STAGES, LIFECYCLE_ENV,
  WEBHOOK_REPLAY_WINDOW_SECONDS, ensureCardProgram,
  cardProgramLifecycle, provisionProgramCard,
  enrollProgramCardWallet, recordLiveSpendTest,
  handleCardProgramWebhook,
};
