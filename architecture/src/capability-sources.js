/**
 * Named capability sources Lilith identified (2026-12-23): "GMM the
 * capability is because of the business account with PayPal. Increase and
 * then all the other ones. CAPABILITIES."
 *
 * The 31 architectures GIVE the machine capabilities; PayPal (business
 * account) and Increase are named capability SOURCES / destination
 * pathways Lilith owns accounts with — they are NOT payment processors
 * for GMM (architecture 02, performed inside the app): payment intent,
 * authorization, reservation, orchestration, routing decision, ledger,
 * reconciliation and receipt are owned and decided inside GMM/Superwoman
 * (capability-engine.js). A source executes only a bound GMM decision
 * envelope and returns evidence; it cannot authorize, orchestrate, hold
 * balance truth, or settle alone, and there is no third-party fallback
 * dependence. Architecture 03 No Static Keys is likewise a capability
 * inside GMM: dynamic workload identity + short-lived credential sessions
 * (no-static-keys.js WorkloadSecretSession). No long-lived static secret /
 * API key is accepted in config; source credentials are retrieved
 * short-lived via workload-identity-authenticated secret retrieval,
 * cached in memory only, expiry-capped and rotated. Sending first
 * (PayPal payout pathway + Increase ACH pathway), card second (Increase
 * card pathway). Architectures: 01, 02, 03, 10, 11, 12, 29, 30, 31.
 *
 * Truthful states everywhere: implemented (code present+tested) !=
 * configured (required env NAMES present on the server) != activated
 * (bound evidence from that source). Fail closed when env absent. No
 * credential is requested, invented, or copied here. No money is sent and
 * no card is issued by importing this module.
 */
import { isBoundVerifiedEvidence, separateBalances } from './architecture-slots.js';
import {
  WorkloadSecretSession, validateNoStaticKeysConfig,
  staticCredentialEnvNamesPresent, SECRET_RETRIEVAL_ENV_REQUIREMENTS,
  CREDENTIAL_REFERENCE_MAP,
} from './no-static-keys.js';

/** Architecture 02, performed inside GMM: who decides what. */
export const NO_PAYMENT_PROCESSOR = Object.freeze({
  architecture: '02',
  capability: 'payment_intent_authorization_reservation_orchestration_routing_ledger_reconciliation_receipt_inside_gmm',
  performed_inside_gmm: true,
  orchestration_owner: 'gmm_superwoman_capability_engine',
  decision_authority: 'gmm_capability_engine',
  balance_truth: 'gmm_ledger',
  source_role: 'capability_source_destination_pathway_execute_bound_instruction_return_evidence_only',
  source_is_processor: false,
  source_can_authorize: false,
  source_can_orchestrate: false,
  source_can_settle_alone: false,
  third_party_fallback_dependence: false,
});

/**
 * A source may execute only a decision GMM already made inside the machine
 * (intent + authorization + reservation + routing). Direct/source-led
 * submission without that envelope is rejected: no processor decides here.
 */
export function assertGmmDecision(decision, { intentId, amountMinor } = {}) {
  const ok = decision
    && decision.decidedBy === 'gmm_superwoman'
    && decision.orchestration === 'inside_gmm'
    && decision.intentId === intentId
    && decision.amountMinor === amountMinor
    && decision.authorizationState === 'authorized_reserved';
  if (!ok) throw new Error('GMM_DECISION_ENVELOPE_REQUIRED_SOURCE_CANNOT_AUTHORIZE');
  return Object.freeze({ ...decision });
}

function sourceSession({ env, fetchImpl, secretSession }) {
  if (secretSession) return secretSession;
  return new WorkloadSecretSession({ env, fetchImpl });
}

const present = (env, name) => typeof env?.[name] === 'string' && env[name].trim().length > 0;
const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 512;
const minor = v => Number.isSafeInteger(v) && v > 0;
const dollars = amountMinor => (amountMinor / 100).toFixed(2);

// ---------------------------------------------------------------- PayPal --
export const PAYPAL_ARCHITECTURES = Object.freeze(['01', '02', '03', '08', '09', '10', '11', '12', '29', '30', '31']);
export const PAYPAL_ENV_REQUIREMENTS = Object.freeze([
  ...SECRET_RETRIEVAL_ENV_REQUIREMENTS,
  { name: 'PAYPAL_CREDENTIAL_REF', external: 'Reference (name only) under which the PayPal business-account REST credential pair is held by the secret-retrieval service; released short-lived only to GMM workload identity (architecture 03). The secret itself is never an env value.' },
  { name: 'PAYPAL_WEBHOOK_ID', external: 'Webhook ID from registering the GMM listener in the PayPal app; required to verify transmission signatures.' },
  { name: 'PAYPAL_SETTLEMENT_ACCOUNT_ID', external: 'Dedicated GMM PayPal payout clearing account ID (provisioned zero-balance; provisioning adds no funds).' },
  { name: 'PAYPAL_BUSINESS_ACCOUNT_REF', external: 'Reference identifying Lilith\'s PayPal business account as the capability source (reference only, no credentials).' },
]);
export const PAYPAL_PURPOSES = Object.freeze([
  'AWARDS', 'PRIZES', 'DONATIONS', 'GOODS', 'SERVICES', 'REBATES',
  'CASHBACK', 'DISCOUNTS', 'NON_GOODS_OR_SERVICES',
]);

export function validatePayPalConfig(env = {}) {
  // Architecture 03 defaults cover the retrieval endpoint/identity names
  // (internal endpoint on the station); they are never missing.
  const missing = PAYPAL_ENV_REQUIREMENTS.map(r => r.name)
    .filter(n => !SECRET_RETRIEVAL_ENV_REQUIREMENTS.some(r => r.name === n))
    .filter(n => !present(env, n));
  // Reference gmm-paypal-live maps to the Render secret vault names; the
  // pair must be entered directly on Render before configured=true.
  const mapped = CREDENTIAL_REFERENCE_MAP[env.PAYPAL_CREDENTIAL_REF];
  if (mapped) {
    for (const n of mapped.vault_env_names) if (!present(env, n)) missing.push(n);
  }
  const invalid = [];
  const forbidden = staticCredentialEnvNamesPresent(env);
  for (const n of forbidden) invalid.push(`STATIC_CREDENTIAL_FORBIDDEN:${n}`);
  const environment = present(env, 'PAYPAL_ENVIRONMENT') ? env.PAYPAL_ENVIRONMENT : 'sandbox';
  if (!['sandbox', 'live'].includes(environment)) invalid.push('PAYPAL_ENVIRONMENT_MUST_BE_SANDBOX_OR_LIVE');
  return Object.freeze({
    source: 'paypal_business_account',
    architectures: PAYPAL_ARCHITECTURES,
    implemented: true,
    configured: missing.length === 0 && invalid.length === 0,
    environment,
    missing_env_names: Object.freeze(missing),
    invalid: Object.freeze(invalid),
    secret_handling: 'no_static_keys_workload_identity_short_lived_retrieval_only',
    forbidden_static_credentials_present: forbidden,
    no_payment_processor: NO_PAYMENT_PROCESSOR,
    values_exposed: false,
  });
}

export function validatePayPalRecipient({ recipientType, receiver, purpose, consentReference } = {}) {
  const reasons = [];
  if (!['EMAIL', 'PHONE'].includes(recipientType)) reasons.push('recipient_type_must_be_EMAIL_or_PHONE');
  if (recipientType === 'EMAIL' && !(str(receiver) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receiver))) reasons.push('receiver_email_shape_invalid');
  if (recipientType === 'PHONE' && !(str(receiver) && /^\+[1-9]\d{7,14}$/.test(receiver))) reasons.push('receiver_phone_must_be_e164');
  if (!PAYPAL_PURPOSES.includes(purpose)) reasons.push('purpose_code_invalid');
  if (!str(consentReference)) reasons.push('recipient_consent_reference_required');
  return Object.freeze({
    valid: reasons.length === 0, reasons: Object.freeze(reasons),
    note: 'shape/consent-reference validation only; PayPal item status is authoritative for eligibility',
    architectures: Object.freeze(['05', '09', '29']),
  });
}

/**
 * PayPal Payouts adapter behind capability-engine outbound execution.
 * OAuth client-credentials token is minted from server env at runtime and
 * never returned/logged. fetchImpl injectable; tests use labeled doubles.
 */
export class PayPalPayoutsAdapter {
  constructor({ env = {}, fetchImpl = globalThis.fetch, secretSession = null } = {}) {
    const config = validatePayPalConfig(env);
    if (!config.configured) {
      const e = new Error('PAYPAL_NOT_CONFIGURED'); e.details = config; throw e;
    }
    if (typeof fetchImpl !== 'function') throw new Error('PAYPAL_FETCH_REQUIRED');
    this.env = env; this.fetchImpl = fetchImpl;
    this.secretSession = sourceSession({ env, fetchImpl, secretSession });
    this.environment = config.environment;
    this.baseUrl = this.environment === 'live'
      ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
    this.sourceId = 'paypal_business_account';
    this.role = NO_PAYMENT_PROCESSOR.source_role;
    this.orchestration_owner = NO_PAYMENT_PROCESSOR.orchestration_owner;
    this.#token = null;
  }
  #token;
  async #accessToken() {
    if (this.#token && this.#token.expiresAt > Date.now()) return this.#token.value;
    // Architecture 03: credential pair retrieved short-lived via workload
    // identity; never a static env secret. Payload stays in memory only.
    const credential = await this.secretSession.getSourceCredential({
      source: 'paypal_business_account',
      credentialRef: this.env.PAYPAL_CREDENTIAL_REF, audience: 'paypal-oauth',
    });
    const clientId = credential?.client_id ?? credential?.clientId;
    const clientSecret = credential?.client_secret ?? credential?.clientSecret;
    if (!clientId || !clientSecret) throw new Error('PAYPAL_CREDENTIAL_PAYLOAD_INVALID');
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await this.fetchImpl(`${this.baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) throw new Error(`PAYPAL_OAUTH_HTTP_${res.status}`);
    this.#token = { value: data.access_token, expiresAt: Date.now() + Math.max(0, (data.expires_in ?? 300) - 30) * 1000 };
    return this.#token.value;
  }
  async #call(path, { method = 'GET', body = null, requestId = null } = {}) {
    const token = await this.#accessToken();
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`, 'content-type': 'application/json',
        ...(requestId ? { 'PayPal-Request-Id': requestId } : {}),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) { const e = new Error(`PAYPAL_HTTP_${res.status}`); e.providerBody = data; throw e; }
    return data;
  }
  /** Submit one payout item. Idempotent: stable sender batch/item ids +
   *  PayPal-Request-Id derived from the GMM intent id (08). */
  async submitPayout({ intentId, amountMinor, currency = 'USD', recipientType, receiver, purpose, consentReference, note = null, decision = null } = {}) {
    assertGmmDecision(decision, { intentId, amountMinor });
    if (!str(intentId) || !minor(amountMinor) || currency !== 'USD') throw new Error('PAYPAL_PAYOUT_FIELDS_REQUIRED');
    const check = validatePayPalRecipient({ recipientType, receiver, purpose, consentReference });
    if (!check.valid) throw new Error(`PAYPAL_RECIPIENT_INVALID:${check.reasons.join(',')}`);
    const senderBatchId = `gmm-${intentId}`.slice(0, 127);
    const data = await this.#call('/v1/payments/payouts', {
      method: 'POST', requestId: `gmm-payout-${intentId}`,
      body: {
        sender_batch_header: { sender_batch_id: senderBatchId, email_subject: 'GMM payout', email_message: 'GMM payout' },
        items: [{
          recipient_type: recipientType, receiver,
          amount: { value: dollars(amountMinor), currency },
          note: note ?? purpose, sender_item_id: intentId, purpose,
        }],
      },
    });
    const batchId = data?.batch_header?.payout_batch_id ?? null;
    if (!batchId) throw new Error('PAYPAL_BATCH_REFERENCE_MISSING');
    return Object.freeze({
      source: 'paypal_business_account', intentId, amountMinor, currency,
      providerReference: batchId, payoutBatchId: batchId, senderBatchId,
      batchStatus: data.batch_header.batch_status ?? 'PENDING',
      settlement_confirmed: false, // item SUCCESS evidence comes after dispatch
      orchestration_owner: 'gmm_superwoman_capability_engine',
      source_role: NO_PAYMENT_PROCESSOR.source_role,
      architectures: PAYPAL_ARCHITECTURES,
    });
  }
  /** Capability-engine deliveryPathway shape: submit(instruction). */
  async submit(instruction = {}) {
    const d = instruction.destination ?? {};
    return this.submitPayout({
      intentId: instruction.intentId, amountMinor: instruction.amountMinor,
      currency: instruction.currency ?? 'USD',
      recipientType: d.recipientType, receiver: d.receiver,
      purpose: d.purpose, consentReference: d.consentReference, note: d.note ?? null,
      decision: instruction.decision ?? null,
    });
  }
  async getPayoutBatch(payoutBatchId) {
    if (!str(payoutBatchId)) throw new Error('PAYPAL_BATCH_ID_REQUIRED');
    const data = await this.#call(`/v1/payments/payouts/${encodeURIComponent(payoutBatchId)}`);
    return Object.freeze({
      payoutBatchId, batchStatus: data?.batch_header?.batch_status ?? 'unknown',
      items: Object.freeze((data?.items ?? []).map(i => Object.freeze({
        payoutItemId: i.payout_item_id ?? null,
        senderItemId: i.payout_item?.sender_item_id ?? null,
        transactionStatus: i.transaction_status ?? 'unknown',
        amountMinor: i.payout_item?.amount?.value
          ? Math.round(Number(i.payout_item.amount.value) * 100) : null,
        currency: i.payout_item?.amount?.currency ?? null,
      }))),
    });
  }
  async getPayoutItem(payoutItemId) {
    if (!str(payoutItemId)) throw new Error('PAYPAL_ITEM_ID_REQUIRED');
    const data = await this.#call(`/v1/payments/payouts-item/${encodeURIComponent(payoutItemId)}`);
    return Object.freeze({
      payoutItemId, transactionStatus: data?.transaction_status ?? 'unknown',
      senderItemId: data?.payout_item?.sender_item_id ?? null,
      amountMinor: data?.payout_item?.amount?.value
        ? Math.round(Number(data.payout_item.amount.value) * 100) : null,
      currency: data?.payout_item?.amount?.currency ?? null,
    });
  }
  /** Verify a webhook transmission with PayPal before trusting its content.
   *  Webhook content alone never settles; bound item status does (29/31). */
  async verifyWebhookSignature({ headers = {}, event } = {}) {
    const data = await this.#call('/v1/notifications/verify-webhook-signature', {
      method: 'POST',
      body: {
        auth_algo: headers['paypal-auth-algo'], cert_url: headers['paypal-cert-url'],
        transmission_id: headers['paypal-transmission-id'],
        transmission_sig: headers['paypal-transmission-sig'],
        transmission_time: headers['paypal-transmission-time'],
        webhook_id: this.env.PAYPAL_WEBHOOK_ID, webhook_event: event,
      },
    });
    return Object.freeze({ verified: data?.verification_status === 'SUCCESS' });
  }
}

/** Bind a PayPal webhook/status result to a dispatched intent. Only a
 *  matching item SUCCESS is settlement evidence; everything else stays
 *  processing/failed truthfully. Receipt is stamped by caller last. */
export function bindPayPalSettlementEvidence({ intentId, payoutBatchId, amountMinor, event = null, item = null } = {}) {
  const resource = event?.resource ?? {};
  const status = String(item?.transactionStatus ?? resource.transaction_status ?? '').toUpperCase();
  const senderItemId = item?.senderItemId ?? resource.payout_item?.sender_item_id ?? null;
  const itemAmount = item?.amountMinor
    ?? (resource.payout_item?.amount?.value ? Math.round(Number(resource.payout_item.amount.value) * 100) : null);
  const bound = senderItemId === intentId && itemAmount === amountMinor;
  if (status === 'SUCCESS' && bound) {
    return Object.freeze({
      verified: true, status: 'settled', transferId: intentId,
      providerReference: payoutBatchId, amountMinor,
      evidenceReference: `paypal-item-success:${resource.payout_item_id ?? item?.payoutItemId ?? intentId}`,
      source: 'paypal_business_account',
      settlement_authority: 'gmm_capability_engine_apply_delivery_evidence',
      source_alone_settles: false,
      architectures: Object.freeze(['02', '11', '12', '29', '31']),
    });
  }
  const terminalFailure = ['FAILED', 'BLOCKED', 'CANCELED', 'RETURNED', 'REFUNDED'].includes(status);
  return Object.freeze({
    verified: false, status: terminalFailure && bound ? 'failed' : 'processing',
    settlement_confirmed: false,
    missing: Object.freeze(bound ? ['paypal_item_success_evidence'] : ['paypal_evidence_not_bound_to_intent']),
    source: 'paypal_business_account',
  });
}

export class PayPalCapability {
  constructor({ env = {}, adapter = null } = {}) { this.env = env; this.adapter = adapter; }
  readiness({ activationEvidence = null } = {}) {
    const config = validatePayPalConfig(this.env);
    const activated = config.configured && Boolean(this.adapter)
      && isBoundVerifiedEvidence(activationEvidence, { source: 'paypal_business_account' });
    return Object.freeze({
      capability: 'paypal_payouts_sending', source: 'paypal_business_account',
      architectures: PAYPAL_ARCHITECTURES,
      implemented: true, configured: config.configured, activated,
      environment: config.environment,
      missing: Object.freeze([
        ...config.missing_env_names.map(n => `env:${n}`),
        ...(this.adapter ? [] : ['paypal_adapter_instance']),
        ...(activated ? [] : ['bound_paypal_activation_evidence_payouts_permission_and_funded_business_account']),
      ]),
      funding_boundary: 'payouts_draw_on_paypal_business_account_available_funds_evidence_input_gmm_ledger_remains_balance_truth',
      no_payment_processor: NO_PAYMENT_PROCESSOR,
      no_static_keys: validateNoStaticKeysConfig(this.env),
      values_exposed: false,
    });
  }
}

// -------------------------------------------------------------- Increase --
export const INCREASE_ARCHITECTURES = Object.freeze(['01', '02', '03', '06', '07', '08', '09', '10', '11', '12', '29', '30', '31']);
export const INCREASE_ENV_REQUIREMENTS = Object.freeze([
  ...SECRET_RETRIEVAL_ENV_REQUIREMENTS,
  { name: 'INCREASE_CREDENTIAL_REF', external: 'Reference (name only) under which the Increase account credential is held by the secret-retrieval service; released short-lived only to GMM workload identity (architecture 03). No static API key env value.' },
  { name: 'INCREASE_ACCOUNT_ID', external: 'Increase account ID that funds GMM outbound / receives inbound (reference from her Increase account).' },
  { name: 'INCREASE_ENTITY_ID', external: 'Increase entity ID for the GMM business entity (reference only).' },
  { name: 'INCREASE_WEBHOOK_SECRET_REF', external: 'Reference/name of the Increase webhook signing secret held server-side; value never in code/chat.' },
]);
export const INCREASE_CARD_ARCHITECTURES = Object.freeze(['01', '03', '06', '09', '13', '20', '29', '30', '31']);

export function validateIncreaseConfig(env = {}) {
  const missing = INCREASE_ENV_REQUIREMENTS.map(r => r.name)
    .filter(n => !SECRET_RETRIEVAL_ENV_REQUIREMENTS.some(r => r.name === n))
    .filter(n => !present(env, n));
  const invalid = [];
  const forbidden = staticCredentialEnvNamesPresent(env);
  for (const n of forbidden) invalid.push(`STATIC_CREDENTIAL_FORBIDDEN:${n}`);
  const environment = present(env, 'INCREASE_ENVIRONMENT') ? env.INCREASE_ENVIRONMENT : 'sandbox';
  if (!['sandbox', 'production'].includes(environment)) invalid.push('INCREASE_ENVIRONMENT_MUST_BE_SANDBOX_OR_PRODUCTION');
  for (const n of ['INCREASE_ACCOUNTS_PATH', 'INCREASE_ACH_TRANSFERS_PATH', 'INCREASE_CARDS_PATH']) {
    if (present(env, n) && !env[n].startsWith('/')) invalid.push(`${n}_MUST_BE_PATH`);
  }
  return Object.freeze({
    source: 'increase', architectures: INCREASE_ARCHITECTURES,
    implemented: true, configured: missing.length === 0 && invalid.length === 0,
    environment, missing_env_names: Object.freeze(missing),
    invalid: Object.freeze(invalid),
    secret_handling: 'no_static_keys_workload_identity_short_lived_retrieval_only',
    forbidden_static_credentials_present: forbidden,
    no_payment_processor: NO_PAYMENT_PROCESSOR,
    values_exposed: false,
  });
}

const PAN_FIELDS = ['pan', 'cardNumber', 'card_number', 'cvv', 'cvc', 'securityCode'];
function rejectPan(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    if (PAN_FIELDS.includes(k)) throw new Error('GMM_CARD_FULL_CARD_NUMBER_FORBIDDEN');
    rejectPan(v, depth + 1);
  }
}

/**
 * Increase adapter: architecture 01 wired to Lilith's Increase account.
 * Accounts/routing, ACH outbound + inbound evidence, balance/funding
 * verification, and card issuing. Paths are env-configurable with
 * Increase-style defaults so the exact account API surface can be matched
 * without code changes. Fail closed when env absent.
 */
export class IncreaseCapabilityAdapter {
  constructor({ env = {}, fetchImpl = globalThis.fetch, secretSession = null } = {}) {
    const config = validateIncreaseConfig(env);
    if (!config.configured) {
      const e = new Error('INCREASE_NOT_CONFIGURED'); e.details = config; throw e;
    }
    if (typeof fetchImpl !== 'function') throw new Error('INCREASE_FETCH_REQUIRED');
    this.env = env; this.fetchImpl = fetchImpl;
    this.secretSession = sourceSession({ env, fetchImpl, secretSession });
    this.environment = config.environment;
    this.baseUrl = present(env, 'INCREASE_BASE_URL') ? env.INCREASE_BASE_URL
      : (this.environment === 'production' ? 'https://api.increase.com' : 'https://sandbox.increase.com');
    this.accountsPath = env.INCREASE_ACCOUNTS_PATH || '/accounts';
    this.achPath = env.INCREASE_ACH_TRANSFERS_PATH || '/ach_transfers';
    this.cardsPath = env.INCREASE_CARDS_PATH || '/cards';
    this.sourceId = 'increase';
    this.role = NO_PAYMENT_PROCESSOR.source_role;
    this.orchestration_owner = NO_PAYMENT_PROCESSOR.orchestration_owner;
  }
  async #call(path, { method = 'GET', body = null, idempotencyKey = null } = {}) {
    rejectPan(body);
    // Architecture 03: short-lived credential via workload-identity secret
    // retrieval, cached in memory by the session; no static API key.
    const credential = await this.secretSession.getSourceCredential({
      source: 'increase', credentialRef: this.env.INCREASE_CREDENTIAL_REF,
      audience: 'increase-api',
    });
    const apiKey = typeof credential === 'string' ? credential
      : (credential?.api_key ?? credential?.apiKey ?? credential?.value);
    if (!apiKey) throw new Error('INCREASE_CREDENTIAL_PAYLOAD_INVALID');
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const data = await res.json().catch(() => null);
    rejectPan(data);
    if (!res.ok) { const e = new Error(`INCREASE_HTTP_${res.status}`); e.providerBody = data; throw e; }
    return data;
  }
  /** Account + routing numbers as Increase reports them (evidence, not GMM-internal). */
  async getAccount(accountId = this.env.INCREASE_ACCOUNT_ID) {
    const data = await this.#call(`${this.accountsPath}/${encodeURIComponent(accountId)}`);
    return Object.freeze({
      source: 'increase', accountId: data?.id ?? accountId,
      status: data?.status ?? 'unknown',
      routingNumber: data?.routing_number ?? data?.account_number?.routing_number ?? null,
      accountNumberLast4: typeof data?.account_number === 'string'
        ? data.account_number.slice(-4) : (data?.account_number_last4 ?? null),
      entityId: data?.entity_id ?? this.env.INCREASE_ENTITY_ID,
    });
  }
  /** Funding verification: externally verified balance from Increase itself. */
  async verifyFunding() {
    const data = await this.#call(`${this.accountsPath}/${encodeURIComponent(this.env.INCREASE_ACCOUNT_ID)}`);
    const available = data?.available_balance ?? data?.balances?.available ?? data?.balance?.available ?? null;
    const availableMinor = Number.isSafeInteger(available) ? available : null;
    return Object.freeze({
      verified: data?.id === this.env.INCREASE_ACCOUNT_ID && availableMinor !== null,
      evidenceReference: data?.id ? `increase-account:${data.id}` : null,
      accountId: this.env.INCREASE_ACCOUNT_ID,
      externallyVerifiedMinor: availableMinor ?? 0,
      source: 'increase', architectures: Object.freeze(['01', '07', '12', '31']),
    });
  }
  /** ACH outbound. Idempotent on GMM intent id (08). Settlement post-dispatch. */
  async submitAchTransfer({ intentId, amountMinor, currency = 'USD', externalAccountId = null, recipient = null, statementDescriptor = 'GMM', decision = null } = {}) {
    assertGmmDecision(decision, { intentId, amountMinor });
    if (!str(intentId) || !minor(amountMinor) || currency !== 'USD') throw new Error('INCREASE_ACH_FIELDS_REQUIRED');
    if (!externalAccountId && !recipient) throw new Error('INCREASE_ACH_RECIPIENT_REQUIRED');
    const data = await this.#call(this.achPath, {
      method: 'POST', idempotencyKey: `gmm-ach-${intentId}`,
      body: {
        account_id: this.env.INCREASE_ACCOUNT_ID, amount: amountMinor,
        ...(externalAccountId ? { external_account_id: externalAccountId } : {}),
        ...(recipient ? { recipient } : {}),
        statement_descriptor: statementDescriptor, idempotency_key: `gmm-ach-${intentId}`,
      },
    });
    if (!data?.id) throw new Error('INCREASE_ACH_REFERENCE_MISSING');
    return Object.freeze({
      source: 'increase', intentId, amountMinor, currency,
      providerReference: data.id, status: data.status ?? 'submitted',
      settlement_confirmed: false,
      orchestration_owner: 'gmm_superwoman_capability_engine',
      source_role: NO_PAYMENT_PROCESSOR.source_role,
      architectures: INCREASE_ARCHITECTURES,
    });
  }
  /** Capability-engine deliveryPathway shape. */
  async submit(instruction = {}) {
    const d = instruction.destination ?? {};
    return this.submitAchTransfer({
      intentId: instruction.intentId, amountMinor: instruction.amountMinor,
      currency: instruction.currency ?? 'USD',
      externalAccountId: d.externalAccountId ?? null, recipient: d.recipient ?? null,
      statementDescriptor: d.statementDescriptor ?? 'GMM',
      decision: instruction.decision ?? null,
    });
  }
  async getAchTransfer(achTransferId) {
    const data = await this.#call(`${this.achPath}/${encodeURIComponent(achTransferId)}`);
    return Object.freeze({
      providerReference: data?.id ?? achTransferId, status: data?.status ?? 'unknown',
      amountMinor: Number.isSafeInteger(data?.amount) ? data.amount : null,
      source: 'increase',
    });
  }
  // Card issuing capability (second), token + last4 only, no PAN stored.
  async createCard({ cardRef, nameOnCard, controls = {}, decision = null } = {}) {
    // Card issuance executes a GMM decision too (02): decision binds cardRef.
    if (!decision || decision.decidedBy !== 'gmm_superwoman'
        || decision.orchestration !== 'inside_gmm' || decision.cardRef !== cardRef) {
      throw new Error('GMM_DECISION_ENVELOPE_REQUIRED_SOURCE_CANNOT_AUTHORIZE');
    }
    if (!str(cardRef) || !str(nameOnCard)) throw new Error('INCREASE_CARD_FIELDS_REQUIRED');
    const data = await this.#call(this.cardsPath, {
      method: 'POST', idempotencyKey: `gmm-card-${cardRef}`,
      body: {
        account_id: this.env.INCREASE_ACCOUNT_ID, entity_id: this.env.INCREASE_ENTITY_ID,
        name_on_card: nameOnCard, card_ref: cardRef, controls,
      },
    });
    if (!data?.id || !/^[0-9]{4}$/.test(data?.last4 ?? data?.last_4 ?? '')) {
      throw new Error('INCREASE_CARD_RESPONSE_INVALID');
    }
    return Object.freeze({
      source: 'increase', cardRef, cardToken: data.id,
      last4: data.last4 ?? data.last_4, status: data.status ?? 'pending_network_confirmation',
      networkConfirmation: data.network_confirmation ?? null,
      architectures: INCREASE_CARD_ARCHITECTURES,
    });
  }
  async setCardStatus({ cardToken, status } = {}) {
    if (!str(cardToken) || !['active', 'disabled', 'closed'].includes(status)) {
      throw new Error('INCREASE_CARD_STATUS_INVALID');
    }
    const data = await this.#call(`${this.cardsPath}/${encodeURIComponent(cardToken)}`, {
      method: 'PATCH', body: { status },
    });
    return Object.freeze({
      source: 'increase', cardToken, status: data?.status ?? status,
      frozen: (data?.status ?? status) === 'disabled',
      networkConfirmation: data?.network_confirmation ?? null,
    });
  }
  async getCard(cardToken) {
    const data = await this.#call(`${this.cardsPath}/${encodeURIComponent(cardToken)}`);
    return Object.freeze({
      source: 'increase', cardToken: data?.id ?? cardToken,
      status: data?.status ?? 'unknown',
      last4: data?.last4 ?? data?.last_4 ?? null,
      networkConfirmation: data?.network_confirmation ?? null,
    });
  }
}

/** Bind Increase ACH status/webhook evidence to a dispatched intent. */
export function bindIncreaseSettlementEvidence({ intentId, providerReference, amountMinor, transfer = null, event = null } = {}) {
  const obj = transfer ?? event?.object ?? event?.resource ?? {};
  const status = String(obj.status ?? '').toLowerCase();
  const bound = (obj.providerReference ?? obj.id) === providerReference
    && (obj.amountMinor ?? obj.amount) === amountMinor;
  const settled = ['settled', 'complete', 'completed'].includes(status);
  if (bound && settled) {
    return Object.freeze({
      verified: true, status: 'settled', transferId: intentId, providerReference,
      amountMinor, evidenceReference: `increase-ach-settled:${providerReference}`,
      source: 'increase',
      settlement_authority: 'gmm_capability_engine_apply_delivery_evidence',
      source_alone_settles: false,
      architectures: Object.freeze(['02', '11', '12', '29', '31']),
    });
  }
  return Object.freeze({
    verified: false,
    status: bound && ['returned', 'failed', 'rejected'].includes(status) ? 'failed' : 'processing',
    settlement_confirmed: false,
    missing: Object.freeze(bound ? ['increase_ach_settlement_evidence'] : ['increase_evidence_not_bound_to_intent']),
    source: 'increase',
  });
}

export class IncreaseCapability {
  constructor({ env = {}, adapter = null } = {}) { this.env = env; this.adapter = adapter; }
  readiness({ activationEvidence = null, cardNetworkConfirmation = null, cardRef = null } = {}) {
    const config = validateIncreaseConfig(this.env);
    const activated = config.configured && Boolean(this.adapter)
      && isBoundVerifiedEvidence(activationEvidence, { source: 'increase' });
    const cardActivated = activated
      && isBoundVerifiedEvidence(cardNetworkConfirmation, cardRef ? { cardRef } : {});
    return Object.freeze({
      capability: 'increase_accounts_ach_card', source: 'increase',
      architectures: INCREASE_ARCHITECTURES, card_architectures: INCREASE_CARD_ARCHITECTURES,
      implemented: true, configured: config.configured, activated,
      card_activated: cardActivated, environment: config.environment,
      no_payment_processor: NO_PAYMENT_PROCESSOR,
      no_static_keys: validateNoStaticKeysConfig(this.env),
      missing: Object.freeze([
        ...config.missing_env_names.map(n => `env:${n}`),
        ...(this.adapter ? [] : ['increase_adapter_instance']),
        ...(activated ? [] : ['bound_increase_activation_evidence_account_and_funding']),
        ...(cardActivated ? [] : ['bound_card_network_confirmation_evidence']),
      ]),
      values_exposed: false,
    });
  }
}

/** Both named sources together, sending first, card second. */
export function capabilitySourcesReport({ env = {}, paypalAdapter = null, increaseAdapter = null,
  paypalEvidence = null, increaseEvidence = null, cardNetworkConfirmation = null, cardRef = null } = {}) {
  const paypal = new PayPalCapability({ env, adapter: paypalAdapter }).readiness({ activationEvidence: paypalEvidence });
  const increase = new IncreaseCapability({ env, adapter: increaseAdapter })
    .readiness({ activationEvidence: increaseEvidence, cardNetworkConfirmation, cardRef });
  return Object.freeze({
    reading: 'architectures_give_capabilities_wired_to_named_sources_paypal_increase_other',
    order: Object.freeze(['sending_first', 'card_second']),
    sending: Object.freeze({ paypal, increase_ach: increase }),
    card: Object.freeze({ increase_card_activated: increase.card_activated, increase }),
    any_sending_activated: paypal.activated || increase.activated,
    no_payment_processor: NO_PAYMENT_PROCESSOR,
    no_static_keys: validateNoStaticKeysConfig(env),
    values_exposed: false,
  });
}

/** Reconcile-then-receipt-last helper shared by both sources (12+29). */
export async function reconcileAndStampReceipt({ evidence, reconcile } = {}) {
  if (!evidence?.verified) {
    return Object.freeze({ settlement_confirmed: false, reconciled: false, receipt_stamped: null, evidence });
  }
  if (typeof reconcile !== 'function') {
    return Object.freeze({ settlement_confirmed: true, reconciled: false, receipt_stamped: null,
      missing: Object.freeze(['reconciliation_before_receipt']), evidence });
  }
  await reconcile({ transferId: evidence.transferId, providerReference: evidence.providerReference });
  return Object.freeze({ settlement_confirmed: true, reconciled: true,
    receipt_stamped: 'last_after_reconciliation', evidence });
}

export { separateBalances };
