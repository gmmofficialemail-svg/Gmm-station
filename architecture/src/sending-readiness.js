/**
 * Sending / payout capability, ready to activate (2026-12-23).
 * Architectures placed: 01 capability source pathway, 02 no payment
 * processor (GMM decides/orchestrates inside; source executes bound
 * instruction and returns evidence only), 03 no static keys
 * (dynamic workload identity, short-lived sessions), 04 sponsorship,
 * 05 ownership, 07 ledger, 08 idempotency, 09 authorization/holds,
 * 10 outbound execution, 11 lifecycle/webhooks, 12 reconciliation,
 * 13 endpoint security, 29 delivery assurance, 30 integrate/activate,
 * 31 GMM implementation + builder-transparency layer.
 *
 * Pattern extracted from the Dec-12 Increase ACH code: real HTTPS provider
 * calls, gated on a confirmed workload-identity contract, never a static
 * API key. This adapter is provider-agnostic and driven entirely by
 * server-side env NAMES; no endpoint or credential is hardcoded and no
 * endpoint is claimed live. Implemented != configured != activated:
 *  - implemented: this code exists and is tested
 *  - configured: every required env NAME is present (values never exposed)
 *  - activated: bound external evidence (funding + sponsor + recipient +
 *    destination recognition) verified; only then may dispatch occur.
 * Settlement evidence is post-dispatch only. Receipt is stamped last,
 * after settlement + reconciliation. Nothing here invents a funded
 * institution, rail agreement, sponsor, recipient, or funds.
 */
import {
  ARCHITECTURE_SLOT_MAP, evaluateFundingSource, evaluateSponsorAuthorization,
  separateBalances, ingestSettlementEvidence, isBoundVerifiedEvidence,
} from './architecture-slots.js';

export const SENDING_ARCHITECTURES = Object.freeze(
  ['01', '02', '03', '04', '05', '07', '08', '09', '10', '11', '12', '13', '29', '30', '31']);

/** Env NAMES only. Each names the external thing Lilith/provider must supply. */
export const SENDING_ENV_REQUIREMENTS = Object.freeze([
  { name: 'GMM_STATION_API_BASE_URL', external: 'Authorized rail/provider HTTPS base URL from the rail agreement (e.g. Increase or sponsor gateway).' },
  { name: 'GMM_STATION_VERIFY_PATH', external: 'Provider path that verifies the funded source account.' },
  { name: 'GMM_STATION_TRANSFER_PATH', external: 'Provider path that submits an outbound transfer.' },
  { name: 'GMM_STATION_STATUS_PATH', external: 'Provider path that returns transfer status by provider reference.' },
  { name: 'RAIL_WORKLOAD_IDENTITY', external: 'Optional override; defaults to gmm-station-live (architecture 03 internal identity). Short-lived tokens only, no static key.' },
  { name: 'SETTLEMENT_RAIL_BASE_URL', external: 'Settlement feed / statement HTTPS base URL from the provider.' },
  { name: 'RAIL_GATEWAY_URL', external: 'Rail gateway HTTPS URL named in the authorized rail agreement.' },
  { name: 'GMM_FUNDING_SOURCE_ACCOUNT_REF', external: 'Reference of the funded institution source account (account itself opened/funded outside code).' },
  { name: 'GMM_SPONSOR_AUTHORIZATION_REF', external: 'Reference of the sponsor bank / BaaS authorization agreement.' },
  { name: 'GMM_RECIPIENT_ENROLLMENT_PATH', external: 'Provider path that enrolls/verifies an external recipient account.' },
]);

const FORBIDDEN_STATIC = ['RAIL_API_KEY', 'GMM_API_KEY', 'PAYMENT_PROCESSOR_API_KEY', 'INCREASE_API_KEY', 'PAYPAL_CLIENT_SECRET'];
const present = (env, name) => typeof env?.[name] === 'string' && env[name].trim().length > 0;

export function validateSendingConfig(env = {}) {
  const forbidden = FORBIDDEN_STATIC.filter(n => present(env, n));
  const missing = SENDING_ENV_REQUIREMENTS.map(r => r.name)
    .filter(n => n !== 'RAIL_WORKLOAD_IDENTITY')
    .filter(n => !present(env, n));
  const invalid = [];
  for (const n of ['GMM_STATION_API_BASE_URL', 'SETTLEMENT_RAIL_BASE_URL', 'RAIL_GATEWAY_URL']) {
    if (!present(env, n)) continue;
    try { if (new URL(env[n]).protocol !== 'https:') invalid.push(`${n}_MUST_USE_HTTPS`); }
    catch { invalid.push(`${n}_INVALID_URL`); }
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

/**
 * Concrete HTTPS provider adapter behind the host-adapter slot.
 * fetchImpl and tokenProvider are injected; in production tokenProvider
 * mints short-lived workload-identity tokens. Tests inject labeled
 * test doubles. Throws fail-closed when unconfigured.
 */
export class HttpSendingProviderAdapter {
  constructor({ env = {}, fetchImpl = globalThis.fetch, tokenProvider = null } = {}) {
    const config = validateSendingConfig(env);
    if (!config.configured) {
      const e = new Error('SENDING_PROVIDER_NOT_CONFIGURED'); e.details = config; throw e;
    }
    if (typeof fetchImpl !== 'function') throw new Error('SENDING_FETCH_REQUIRED');
    if (typeof tokenProvider !== 'function') throw new Error('SENDING_WORKLOAD_IDENTITY_TOKEN_PROVIDER_REQUIRED');
    this.env = env; this.fetchImpl = fetchImpl; this.tokenProvider = tokenProvider;
    this.providerId = 'env-configured-https-rail';
  }
  async #call(path, { method = 'POST', body = null, idempotencyKey = null } = {}) {
    const token = await this.tokenProvider({ identity: this.env.RAIL_WORKLOAD_IDENTITY || 'gmm-station-live', audience: 'gmm-sending' });
    if (!token?.value || !token.expiresAt || Date.parse(token.expiresAt) <= Date.now()) {
      throw new Error('SENDING_WORKLOAD_IDENTITY_INVALID');
    }
    const url = new URL(path, this.env.GMM_STATION_API_BASE_URL).toString();
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token.value}`,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      ...(body === null ? {} : { body: JSON.stringify(body) }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const e = new Error(`SENDING_PROVIDER_HTTP_${res.status}`); e.providerBody = data; throw e;
    }
    return data;
  }
  /** Funding-source verification: provider answer, bound to source ref. */
  async verifyFundingSource() {
    const data = await this.#call(this.env.GMM_STATION_VERIFY_PATH, {
      body: { source_account_ref: this.env.GMM_FUNDING_SOURCE_ACCOUNT_REF },
    });
    return Object.freeze({
      verified: data?.verified === true
        && data?.source_account_ref === this.env.GMM_FUNDING_SOURCE_ACCOUNT_REF,
      evidenceReference: data?.evidence_reference ?? null,
      externallyVerifiedMinor: Number.isSafeInteger(data?.externally_verified_minor)
        ? data.externally_verified_minor : 0,
      accountId: this.env.GMM_FUNDING_SOURCE_ACCOUNT_REF,
    });
  }
  /** Recipient enrollment: provider verifies; internal record never does. */
  async enrollRecipient({ recipientId, destinationKind, externalAccountRef } = {}) {
    if (!recipientId || !destinationKind || !externalAccountRef) throw new Error('RECIPIENT_ENROLLMENT_FIELDS_REQUIRED');
    const data = await this.#call(this.env.GMM_RECIPIENT_ENROLLMENT_PATH, {
      body: { recipient_id: recipientId, destination_kind: destinationKind, external_account_ref: externalAccountRef },
      idempotencyKey: `gmm-recipient:${recipientId}`,
    });
    return Object.freeze({
      verified: data?.verified === true && data?.recipient_id === recipientId,
      evidenceReference: data?.evidence_reference ?? null,
      recipientId,
    });
  }
  /** Dispatch once, idempotently. Returns provider reference or throws. */
  async submit(instruction = {}) {
    const { transferId, amountMinor, currency = 'USD', recipientId } = instruction;
    if (!transferId || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD' || !recipientId) {
      throw new Error('SENDING_INSTRUCTION_FIELDS_REQUIRED');
    }
    const data = await this.#call(this.env.GMM_STATION_TRANSFER_PATH, {
      body: {
        transfer_id: transferId, amount_minor: amountMinor, currency,
        recipient_id: recipientId,
        source_account_ref: this.env.GMM_FUNDING_SOURCE_ACCOUNT_REF,
        sponsor_authorization_ref: this.env.GMM_SPONSOR_AUTHORIZATION_REF,
      },
      idempotencyKey: `gmm-transfer:${transferId}`,
    });
    const providerReference = data?.provider_reference ?? data?.id ?? null;
    if (!providerReference) throw new Error('SENDING_PROVIDER_REFERENCE_MISSING');
    return Object.freeze({ providerReference, status: data?.status ?? 'submitted' });
  }
  /** Status poll, bound to the dispatched transfer. */
  async pollStatus({ transferId, providerReference, amountMinor, currency = 'USD' } = {}) {
    if (!transferId || !providerReference) throw new Error('SENDING_STATUS_BINDING_REQUIRED');
    const path = `${this.env.GMM_STATION_STATUS_PATH}/${encodeURIComponent(providerReference)}`;
    const data = await this.#call(path, { method: 'GET' });
    return Object.freeze({
      verified: data?.provider_reference === providerReference,
      evidenceReference: data?.evidence_reference ?? null,
      transferId, providerReference,
      amountMinor: data?.amount_minor ?? amountMinor,
      currency: data?.currency ?? currency,
      status: data?.status ?? 'unknown',
    });
  }
}

export class SendingCapability {
  constructor({ env = {}, adapter = null } = {}) {
    this.env = env; this.adapter = adapter;
  }
  readiness({ fundingEvidence = null, sponsorEvidence = null, recipient = null, recognitionEvidence = null, destinationKind = null } = {}) {
    const config = validateSendingConfig(this.env);
    const funding = evaluateFundingSource({
      configured: present(this.env, 'GMM_FUNDING_SOURCE_ACCOUNT_REF'),
      evidence: fundingEvidence,
      accountId: this.env.GMM_FUNDING_SOURCE_ACCOUNT_REF ?? null,
    });
    const sponsor = evaluateSponsorAuthorization({
      recordConfigured: present(this.env, 'GMM_SPONSOR_AUTHORIZATION_REF'),
      evidence: sponsorEvidence,
    });
    const recognized = isBoundVerifiedEvidence(recognitionEvidence,
      destinationKind ? { destinationKind } : {});
    const missing = [
      ...config.missing_env_names.map(n => `env:${n}`),
      ...(funding.funding_verified ? [] : ['bound_external_funding_evidence']),
      ...(sponsor.sponsor_approval_active ? [] : ['bound_sponsor_authorization_evidence']),
      ...(recipient?.verified === true ? [] : ['bound_recipient_provider_verification_evidence']),
      ...(recognized ? [] : ['bound_destination_recognition_evidence']),
      ...(this.adapter ? [] : ['provider_adapter_instance']),
    ];
    const activated = config.configured && funding.funding_verified
      && sponsor.sponsor_approval_active && recipient?.verified === true
      && recognized && Boolean(this.adapter);
    return Object.freeze({
      capability: 'sending_payout',
      architectures: SENDING_ARCHITECTURES,
      implemented: true,
      configured: config.configured,
      activated,
      missing: Object.freeze(missing),
      funding, sponsor,
      recipient_verified: recipient?.verified === true,
      destination_recognized: recognized,
      settlement_gate: 'post_dispatch_only_never_pre_dispatch',
      values_exposed: false,
    });
  }
  /**
   * Full send path up to the stop point. Fail-closed unless activated and
   * amount is covered by externally verified funds only (06+07+12+25).
   * Receipt stamped last: only after settlement evidence + reconciliation.
   */
  async send({ instruction, readinessInput = {}, internalMinor = 0, externallyVerifiedMinor = 0, reconcile = null } = {}) {
    const readiness = this.readiness(readinessInput);
    if (!readiness.activated) {
      return Object.freeze({
        dispatched: false, status: 'blocked', readiness,
        provider_reference: null, settlement_confirmed: false, receipt_stamped: null,
      });
    }
    const balances = separateBalances({ internalMinor, externallyVerifiedMinor });
    if (!Number.isSafeInteger(instruction?.amountMinor)
        || instruction.amountMinor > balances.available_for_external_payout_minor) {
      return Object.freeze({
        dispatched: false, status: 'blocked_insufficient_externally_verified_funds',
        readiness, balances, provider_reference: null,
        settlement_confirmed: false, receipt_stamped: null,
      });
    }
    const submitted = await this.adapter.submit(instruction);
    return Object.freeze({
      dispatched: true, status: 'submitted', readiness,
      transfer_id: instruction.transferId,
      amount_minor: instruction.amountMinor,
      currency: instruction.currency ?? 'USD',
      provider_reference: submitted.providerReference,
      provider_reference_is_external: true,
      settlement_confirmed: false, receipt_stamped: null,
      next: 'poll_or_webhook_settlement_evidence_then_reconcile_then_receipt_last',
      reconcile: typeof reconcile === 'function' ? 'callback_supplied' : 'required_before_receipt',
    });
  }
  /** Webhook/poll settlement ingestion, bound; receipt only after reconcile. */
  async ingestSettlement({ dispatch, evidence, reconcile = null } = {}) {
    const ingested = ingestSettlementEvidence({ dispatch, evidence });
    if (!ingested.accepted) return Object.freeze({ ...ingested, receipt_stamped: null });
    if (typeof reconcile !== 'function') {
      return Object.freeze({ ...ingested, reconciled: false, receipt_stamped: null,
        missing: Object.freeze(['reconciliation_before_receipt']) });
    }
    await reconcile({ transferId: dispatch.transfer_id, providerReference: dispatch.provider_reference });
    return Object.freeze({ ...ingested, reconciled: true, receipt_stamped: 'last_after_reconciliation' });
  }
}

export const SENDING_ACTIVATION_CHECKLIST = Object.freeze([
  'Open/fund the institution source account (outside code); put its reference in GMM_FUNDING_SOURCE_ACCOUNT_REF on Render.',
  'Sign the authorized rail/gateway agreement (e.g. Increase ACH or sponsor gateway); set GMM_STATION_API_BASE_URL, GMM_STATION_VERIFY_PATH, GMM_STATION_TRANSFER_PATH, GMM_STATION_STATUS_PATH, GMM_RECIPIENT_ENROLLMENT_PATH, SETTLEMENT_RAIL_BASE_URL, RAIL_GATEWAY_URL from that agreement.',
  'Confirm workload identity + secret-retrieval session (GMM_SECRET_RETRIEVAL_ENDPOINT/IDENTITY names only); short-lived credentials only, static keys rejected (03). GMM orchestrates; source is a pathway, not a processor (02).',
  'Obtain sponsor bank / BaaS authorization; set GMM_SPONSOR_AUTHORIZATION_REF and supply bound sponsor evidence.',
  'Enroll one external recipient through the provider; keep its bound verification evidence.',
  'Obtain destination recognition evidence for the first destination kind.',
  'Verify funding through the provider so externally verified balance > 0.',
  'Merge/deploy only on Lilith go; then one small recipient-verified test send only on Lilith go; settlement confirmed by provider evidence, receipt last.',
]);
