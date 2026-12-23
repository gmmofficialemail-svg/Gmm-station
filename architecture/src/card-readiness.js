/**
 * Credit/debit card capability, ready to activate (2026-12-23).
 * Architectures placed: 03 no static keys, 07 ledger, 09 authorization/
 * holds, 12 reconciliation, 13 endpoint security, 20 security/threat
 * defense, 25 integrity guard, 29 delivery assurance, 30 integrate/
 * activate, 31 GMM implementation + builder-transparency layer.
 *
 * A card is real only when the owned issuer pathway issues it and
 * the card network confirms it. Phone-generated numbers are never usable.
 * GMM stores issuer card token + last4 only; a full PAN/CVV is rejected in
 * requests and responses. Implemented != configured != activated.
 * Authorization approves only against externally verified funds, within
 * limits, when active and not frozen, on a verified network request.
 * Nothing here invents an issuer, BIN, pathway, or funds, and no card
 * is issued by this code without the external issuer program.
 */
import { evaluateCardIssuerSlot, isBoundVerifiedEvidence, separateBalances } from './architecture-slots.js';

export const CARD_ARCHITECTURES = Object.freeze(
  ['03', '07', '09', '12', '13', '20', '25', '29', '30', '31']);

export const CARD_ENV_REQUIREMENTS = Object.freeze([
  { name: 'GMM_CARD_ISSUER_BASE_URL', external: 'Owned card pathway HTTPS base URL (capability source, not a processor deciding for GMM; architecture 02).' },
  { name: 'GMM_CARD_ISSUER_CREATE_PATH', external: 'Issuer path that creates a card under the approved BIN/program.' },
  { name: 'GMM_CARD_ISSUER_ACTIVATE_PATH', external: 'Issuer path that activates an issued card.' },
  { name: 'GMM_CARD_ISSUER_FREEZE_PATH', external: 'Issuer path that freezes/unfreezes a card.' },
  { name: 'GMM_CARD_ISSUER_STATUS_PATH', external: 'Issuer path that returns card/network status by card token.' },
  { name: 'GMM_CARD_ISSUER_WORKLOAD_IDENTITY', external: 'Workload identity name confirmed by the issuer; short-lived tokens only.' },
  { name: 'GMM_CARD_PROGRAM_REF', external: 'Reference of the approved card program under the owned GMM account.' },
  { name: 'GMM_CARD_BIN_SPONSOR_REF', external: 'Reference of the BIN sponsor bank authorization.' },
]);

const FORBIDDEN_STATIC = ['CARD_API_KEY', 'ISSUER_API_KEY', 'PROCESSOR_API_KEY', 'INCREASE_API_KEY', 'PAYPAL_CLIENT_SECRET'];
const FORBIDDEN_FIELDS = ['pan', 'cardNumber', 'card_number', 'cvv', 'cvc', 'securityCode'];
const present = (env, name) => typeof env?.[name] === 'string' && env[name].trim().length > 0;

function rejectPanFields(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_FIELDS.includes(key)) throw new Error('GMM_CARD_FULL_CARD_NUMBER_FORBIDDEN');
    rejectPanFields(item, depth + 1);
  }
}

export function validateCardConfig(env = {}) {
  const forbidden = FORBIDDEN_STATIC.filter(n => present(env, n));
  const missing = CARD_ENV_REQUIREMENTS.map(r => r.name).filter(n => !present(env, n));
  const invalid = [];
  if (present(env, 'GMM_CARD_ISSUER_BASE_URL')) {
    try { if (new URL(env.GMM_CARD_ISSUER_BASE_URL).protocol !== 'https:') invalid.push('GMM_CARD_ISSUER_BASE_URL_MUST_USE_HTTPS'); }
    catch { invalid.push('GMM_CARD_ISSUER_BASE_URL_INVALID_URL'); }
  }
  return Object.freeze({
    implemented: true,
    configured: missing.length === 0 && invalid.length === 0 && forbidden.length === 0,
    missing_env_names: Object.freeze(missing),
    invalid: Object.freeze(invalid),
    forbidden_static_credentials_present: Object.freeze(forbidden),
    values_exposed: false,
  });
}

/** Concrete HTTPS issuer adapter behind the issuer slot. Fail-closed. */
export class HttpCardIssuerAdapter {
  constructor({ env = {}, fetchImpl = globalThis.fetch, tokenProvider = null } = {}) {
    const config = validateCardConfig(env);
    if (!config.configured) {
      const e = new Error('CARD_ISSUER_NOT_CONFIGURED'); e.details = config; throw e;
    }
    if (typeof fetchImpl !== 'function') throw new Error('CARD_FETCH_REQUIRED');
    if (typeof tokenProvider !== 'function') throw new Error('CARD_WORKLOAD_IDENTITY_TOKEN_PROVIDER_REQUIRED');
    this.env = env; this.fetchImpl = fetchImpl; this.tokenProvider = tokenProvider;
    this.providerId = 'env-configured-https-issuer';
  }
  async #call(path, { method = 'POST', body = null, idempotencyKey = null } = {}) {
    rejectPanFields(body);
    const token = await this.tokenProvider({ identity: this.env.GMM_CARD_ISSUER_WORKLOAD_IDENTITY, audience: 'gmm-card-issuer' });
    if (!token?.value || !token.expiresAt || Date.parse(token.expiresAt) <= Date.now()) {
      throw new Error('CARD_WORKLOAD_IDENTITY_INVALID');
    }
    const res = await this.fetchImpl(new URL(path, this.env.GMM_CARD_ISSUER_BASE_URL).toString(), {
      method,
      headers: {
        authorization: `Bearer ${token.value}`,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const data = await res.json().catch(() => null);
    rejectPanFields(data);
    if (!res.ok) { const e = new Error(`CARD_ISSUER_HTTP_${res.status}`); e.providerBody = data; throw e; }
    return data;
  }
  async createCard({ cardRef, ownerId, accountId, nameOnCard } = {}) {
    if (!cardRef || !ownerId || !accountId || !nameOnCard) throw new Error('CARD_CREATE_FIELDS_REQUIRED');
    const data = await this.#call(this.env.GMM_CARD_ISSUER_CREATE_PATH, {
      body: {
        card_ref: cardRef, owner_id: ownerId, account_id: accountId, name_on_card: nameOnCard,
        program_ref: this.env.GMM_CARD_PROGRAM_REF, bin_sponsor_ref: this.env.GMM_CARD_BIN_SPONSOR_REF,
      },
      idempotencyKey: `gmm-card-create:${cardRef}`,
    });
    if (!data?.card_token || !/^[0-9]{4}$/.test(data?.last4 ?? '')) throw new Error('CARD_ISSUER_RESPONSE_INVALID');
    return Object.freeze({
      cardRef, cardToken: data.card_token, last4: data.last4,
      status: data.status ?? 'pending_network_confirmation',
      networkConfirmation: data.network_confirmation ?? null,
    });
  }
  async activateCard({ cardRef, cardToken } = {}) {
    if (!cardRef || !cardToken) throw new Error('CARD_ACTIVATE_FIELDS_REQUIRED');
    const data = await this.#call(this.env.GMM_CARD_ISSUER_ACTIVATE_PATH, {
      body: { card_ref: cardRef, card_token: cardToken },
      idempotencyKey: `gmm-card-activate:${cardRef}`,
    });
    return Object.freeze({
      cardRef, status: data?.status ?? 'unknown',
      networkConfirmation: data?.network_confirmation ?? null,
    });
  }
  async freezeCard({ cardRef, cardToken, frozen = true } = {}) {
    if (!cardRef || !cardToken) throw new Error('CARD_FREEZE_FIELDS_REQUIRED');
    const data = await this.#call(this.env.GMM_CARD_ISSUER_FREEZE_PATH, {
      body: { card_ref: cardRef, card_token: cardToken, frozen: frozen === true },
    });
    return Object.freeze({ cardRef, frozen: data?.frozen === true, status: data?.status ?? 'unknown' });
  }
  async cardStatus({ cardRef, cardToken } = {}) {
    if (!cardRef || !cardToken) throw new Error('CARD_STATUS_FIELDS_REQUIRED');
    const path = `${this.env.GMM_CARD_ISSUER_STATUS_PATH}/${encodeURIComponent(cardToken)}`;
    const data = await this.#call(path, { method: 'GET' });
    return Object.freeze({
      cardRef, status: data?.status ?? 'unknown',
      networkConfirmation: data?.network_confirmation ?? null,
    });
  }
}

export class CardCapability {
  constructor({ env = {}, adapter = null } = {}) { this.env = env; this.adapter = adapter; }
  readiness({ networkConfirmation = null, cardRef = null } = {}) {
    const config = validateCardConfig(this.env);
    const slot = evaluateCardIssuerSlot({
      programConfigured: config.configured, networkConfirmation, cardRef,
    });
    const missing = [
      ...config.missing_env_names.map(n => `env:${n}`),
      ...(slot.card_usable ? [] : ['bound_card_network_confirmation_evidence']),
      ...(this.adapter ? [] : ['issuer_adapter_instance']),
    ];
    return Object.freeze({
      capability: 'credit_card',
      architectures: CARD_ARCHITECTURES,
      implemented: true,
      configured: config.configured,
      // Activated only when configured AND network-confirmed AND adapter live.
      activated: config.configured && slot.card_usable && Boolean(this.adapter),
      card_usable: config.configured && slot.card_usable && Boolean(this.adapter),
      issuer_program_required: slot.issuer_program_required,
      missing: Object.freeze(missing),
      values_exposed: false,
    });
  }
  /** Create via issuer only when configured; result still needs network confirmation. */
  async requestCard(request = {}) {
    const config = validateCardConfig(this.env);
    if (!config.configured || !this.adapter) {
      return Object.freeze({
        created: false, status: 'blocked_issuer_not_configured',
        readiness: this.readiness(), card_usable: false,
      });
    }
    const created = await this.adapter.createCard(request);
    const readiness = this.readiness({
      networkConfirmation: created.networkConfirmation, cardRef: request.cardRef,
    });
    return Object.freeze({
      created: true, ...created,
      card_usable: readiness.card_usable, readiness,
    });
  }
  /** Activate only on bound network confirmation returned by the issuer. */
  async activateCard(request = {}) {
    if (!this.adapter) return Object.freeze({ activated: false, status: 'blocked_issuer_not_configured', readiness: this.readiness() });
    const result = await this.adapter.activateCard(request);
    const readiness = this.readiness({
      networkConfirmation: result.networkConfirmation, cardRef: request.cardRef,
    });
    return Object.freeze({ ...result, activated: readiness.activated, card_usable: readiness.card_usable, readiness });
  }
  async freezeCard(request = {}) {
    if (!this.adapter) return Object.freeze({ frozen: false, status: 'blocked_issuer_not_configured' });
    return this.adapter.freezeCard(request);
  }
  /**
   * Authorization webhook decision. Approves only: verified network
   * request + active network-confirmed card + not frozen + within limits
   * + covered by externally verified funds only.
   */
  authorize({ request, verifyNetworkRequest = null, card = null, internalMinor = 0, externallyVerifiedMinor = 0, spentTodayMinor = 0 } = {}) {
    rejectPanFields(request);
    const decline = reason => Object.freeze({ decision: 'declined', reason, hold_placed: false });
    if (typeof verifyNetworkRequest !== 'function') return decline('CARD_NETWORK_VERIFIER_NOT_PROVISIONED');
    const verified = verifyNetworkRequest(request);
    if (!verified?.verified
        || verified.networkAuthorizationReference !== request?.networkAuthorizationReference
        || verified.amountMinor !== request?.amountMinor
        || verified.cardToken !== request?.cardToken) return decline('AUTHORIZATION_REQUEST_NOT_VERIFIED');
    if (!card || card.status !== 'active' || !isBoundVerifiedEvidence(card.networkConfirmation, { cardRef: card.cardRef })) {
      return decline('CARD_NOT_ACTIVE_NETWORK_CONFIRMED');
    }
    if (card.frozen) return decline('CARD_FROZEN');
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) return decline('AMOUNT_INVALID');
    if (card.perAuthorizationLimitMinor != null && request.amountMinor > card.perAuthorizationLimitMinor) {
      return decline('PER_AUTHORIZATION_LIMIT_EXCEEDED');
    }
    if (card.dailyLimitMinor != null && spentTodayMinor + request.amountMinor > card.dailyLimitMinor) {
      return decline('DAILY_LIMIT_EXCEEDED');
    }
    const balances = separateBalances({ internalMinor, externallyVerifiedMinor });
    if (request.amountMinor > balances.available_for_external_payout_minor) {
      return decline('INSUFFICIENT_EXTERNALLY_VERIFIED_FUNDS');
    }
    return Object.freeze({
      decision: 'approved', reason: null, hold_placed: true,
      hold_amount_minor: request.amountMinor,
      network_authorization_reference: request.networkAuthorizationReference,
      capture: 'only_on_verified_settlement_evidence',
    });
  }
}

export const CARD_ACTIVATION_CHECKLIST = Object.freeze([
  'Card pathway under the owned GMM account/program (e.g. Increase); GMM decides card lifecycle/authorization inside (02), pathway executes bound instruction and returns network evidence.',
  'Set GMM_CARD_PROGRAM_REF and GMM_CARD_BIN_SPONSOR_REF from that agreement on Render.',
  'Set GMM_CARD_ISSUER_BASE_URL, GMM_CARD_ISSUER_CREATE_PATH, GMM_CARD_ISSUER_ACTIVATE_PATH, GMM_CARD_ISSUER_FREEZE_PATH, GMM_CARD_ISSUER_STATUS_PATH from issuer docs.',
  'Confirm issuer workload-identity contract; set GMM_CARD_ISSUER_WORKLOAD_IDENTITY. No static API key.',
  'Fund the settlement account so externally verified funds cover authorizations.',
  'Create one card through the issuer; keep bound card-network confirmation evidence before marking usable/active.',
  'Google Pay / wallet tokenization certification separately, only after issuer program is live.',
  'Merge/deploy and any real card issuance only on Lilith go.',
]);
