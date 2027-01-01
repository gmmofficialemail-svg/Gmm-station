/**
 * Destination delivery doors (destinations only).
 *
 * Every recipient kind gets a represented door: bank, venmo, card,
 * western_union, moneygram, cash_app, onepay, plus gmm_account
 * (internal journal inside GMM). Naming a destination wires no
 * third party, no payment processor, and no static keys. The
 * three rails are GMM, Superwoman (API inside GMM), and Welcome
 * (external bank in the pathway out):
 *   GMM -> Superwoman -> Welcome -> destination.
 *
 * Honest states: a door is `configured` only when a public HTTPS
 * gateway endpoint is explicitly configured for that kind
 * (GMM_RAIL_WEBHOOK_URL + GMM_RAIL_SUPPORTED_DESTINATIONS naming
 * the kind). It is `recognized`/`activated`/`direct_ready` only
 * when bound outside-recognition evidence for that kind has been
 * supplied by the caller registry (recognitionKinds). Code
 * presence, a hardcoded URL, or an env list alone never
 * recognizes or activates a door. Dispatch is attempted only
 * when configured AND an adapter is registered; otherwise sends
 * fail closed before any debit/reserve. Delivered is reported
 * only on a terminal status with a provider reference bound to
 * transfer id + exact amount + USD + destination kind + recipient
 * reference. Never fabricated.
 *
 * Architecture 03 No Static Keys: dynamic workload identity with
 * short-lived signed assertions (no-static-keys.js).
 *   GMM_RAIL_WEBHOOK_URL            gateway HTTPS endpoint
 *   GMM_RAIL_SUPPORTED_DESTINATIONS comma list of kinds the
 *                                   gateway actually delivers to
 *   GMM_RAIL_STATUS_URL             optional status template {reference}
 */
import {
  DESTINATION_KINDS, missingCapability, normalizeDestinationKind,
} from './direct-straight-shot.js';
import { createDynamicWorkloadIdentity } from './no-static-keys.js';
import { withAbortTimeout } from './abort-timeout.js';

// Submitted/processing/accepted are dispatch states, never settlement.
// Only terminal provider statuses below can count as settled, and only
// with the bound evidence checked in this file.
import { DELIVERED_STATUSES as SETTLED, FAILED_STATUSES as FAILED,
  validProviderReference, DISPATCH_TIMEOUT_MS } from './dispatch-status.js';
export const EXTERNAL_DESTINATION_KINDS = Object.freeze(
  DESTINATION_KINDS.filter(k => k !== 'gmm_account'));

function isPublicHttpsUrl(value) {
  try {
    const u = new URL(String(value ?? ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host !== 'localhost' && !host.endsWith('.local') &&
      !/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  } catch { return false; }
}

export function deliveryDoorConfig(env = {}) {
  const rawUrl = typeof env.GMM_RAIL_WEBHOOK_URL === 'string'
    ? env.GMM_RAIL_WEBHOOK_URL.trim() : '';
  const url = rawUrl && isPublicHttpsUrl(rawUrl) ? rawUrl : null;
  const rawStatus = typeof env.GMM_RAIL_STATUS_URL === 'string'
    ? env.GMM_RAIL_STATUS_URL.trim() : '';
  const statusUrl = rawStatus && isPublicHttpsUrl(rawStatus.replace('{reference}', 'ref'))
    ? rawStatus : '';
  const supported = new Set(String(env.GMM_RAIL_SUPPORTED_DESTINATIONS ?? '')
    .split(',').map(x => normalizeDestinationKind(x))
    .filter(k => EXTERNAL_DESTINATION_KINDS.includes(k)));
  const missing = [];
  if (!url) missing.push('GMM_RAIL_WEBHOOK_URL');
  if (supported.size === 0) missing.push('GMM_RAIL_SUPPORTED_DESTINATIONS');
  return Object.freeze({
    // Endpoint configured != recognized/activated/ready.
    gatewayReady: Boolean(url) && supported.size > 0,
    gatewayConfigured: Boolean(url) && supported.size > 0,
    recognized: false, activated: false,
    missing: Object.freeze(missing), url, statusUrl,
    supported: Object.freeze([...supported]),
    rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
    welcomeInPath: true,
    authentication: 'dynamic_workload_identity_no_static_keys',
    architecture: 3, staticCredentialsRequired: false,
  });
}


export function buildDeliveryDoors(env = {}, { fetchImpl = globalThis.fetch,
  identity = createDynamicWorkloadIdentity(), adapterKinds = [],
  recognitionKinds = [] } = {}) {
  const registeredAdapters = () => new Set(
    [...(typeof adapterKinds === 'function' ? adapterKinds() : adapterKinds)]
      .map(k => normalizeDestinationKind(k))
      .filter(k => EXTERNAL_DESTINATION_KINDS.includes(k)));
  const config = deliveryDoorConfig(env);
  const assertionHeaders = (payload, kind, transferId, idempotencyKey) => {
    const a = identity.signAssertion({ destinationKind: kind,
      transferId, idempotencyKey, payload });
    return { 'X-GMM-Assertion': a.assertion,
      'X-GMM-Workload-Public-Key': a.publicKey,
      'X-GMM-Workload-Fingerprint': a.fingerprint };
  };
  const doorConfigured = kind => {
    const k = normalizeDestinationKind(kind);
    return EXTERNAL_DESTINATION_KINDS.includes(k)
      && Boolean(config.url) && config.supported.includes(k);
  };
  // Recognized only on bound outside-recognition evidence supplied
  // by the caller registry for that exact kind.
  const recognizedAdapters = () => new Set(
    [...(typeof recognitionKinds === 'function' ? recognitionKinds() : recognitionKinds)]
      .map(k => normalizeDestinationKind(k))
      .filter(k => EXTERNAL_DESTINATION_KINDS.includes(k)));
  // Dispatch may be attempted when configured AND an adapter is
  // registered; that attempt is how bound proof can exist. It is
  // NOT activation/readiness. Settlement evidence is post-dispatch
  // and is never a pre-dispatch gate.
  const dispatchConfigured = kind => doorConfigured(kind)
    && registeredAdapters().has(normalizeDestinationKind(kind));
  const doorActivated = kind => dispatchConfigured(kind)
    && recognizedAdapters().has(normalizeDestinationKind(kind));
  const doorReady = kind => normalizeDestinationKind(kind) === 'gmm_account'
    ? true : doorActivated(kind);
  const doors = {
    railType: 'institution',
    providerId: 'direct_gmm_straight_shot',
    gatewayReady: config.gatewayReady,
    authentication: config.authentication,
    architecture: 3, staticCredentialsRequired: false,
    workloadFingerprint: identity.fingerprint,
    missingEnv: config.missing,
    supportedDestinations: config.supported,
    get registeredAdapterKinds() { return Object.freeze([...registeredAdapters()]); },
    gatewayWired: config.gatewayConfigured,
    gatewayConfigured: config.gatewayConfigured,
    rails: config.rails, welcomeInPath: true,
    get readyKinds() { return Object.freeze(EXTERNAL_DESTINATION_KINDS.filter(k => doorActivated(k))); },
    get dispatchConfiguredKinds() { return Object.freeze(EXTERNAL_DESTINATION_KINDS.filter(k => dispatchConfigured(k))); },
    directDeliveryReady: doorReady,
    doorReport() {
      const out = {};
      for (const kind of DESTINATION_KINDS) {
        const internal = kind === 'gmm_account';
        const configured = internal ? false : doorConfigured(kind);
        const dispatch = internal ? false : dispatchConfigured(kind);
        const recognized = internal ? false : recognizedAdapters().has(kind);
        const activated = internal ? false : doorActivated(kind);
        const missing = [];
        if (internal) missing.push('internal_ledger_transfer_evidence_per_transfer');
        else {
          if (!configured) missing.push(missingCapability(kind));
          if (configured && !registeredAdapters().has(kind)) missing.push(`${kind}_destination_adapter_not_registered`);
          if (!recognized) missing.push(`${kind}_outside_recognition_evidence_missing`);
        }
        out[kind] = Object.freeze({
          destination_kind: kind,
          endpoint_status: internal ? 'internal_gmm_ledger' : `gmm_superwoman_welcome_to_${kind}`,
          code_open: true, architecture: 3,
          rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
          welcome_in_path: !internal,
          destination_only: !internal,
          third_party_wired: false,
          authentication: 'dynamic_workload_identity_no_static_keys',
          static_credentials_required: false,
          configured,
          gateway_wired: config.gatewayConfigured,
          gateway_configured: config.gatewayConfigured,
          adapter_registered: internal ? false : registeredAdapters().has(kind),
          dispatch_configured: dispatch,
          recognition_verified: recognized,
          recognition_status: recognized ? 'bound_evidence_verified' : 'not_recognized',
          recognized,
          activated,
          // Internal GMM journal door only; external direct_ready
          // requires bound recognition evidence (activated above).
          direct_ready: internal ? true : activated,
          direct_ready_scope: internal ? 'internal_ledger_only' : (activated ? 'external_bound_evidence' : 'not_ready'),
          evidence_state: activated ? 'bound_evidence_verified'
            : internal ? 'internal_ledger' : 'represented_not_externally_verified',
          missing: Object.freeze(missing),
          missing_env: internal ? Object.freeze([]) : config.missing,
        });
      }
      return Object.freeze(out);
    },
    async submit({ transferId, sourceAccountId, amountMinor, currency = 'USD',
      recipientReference, idempotencyKey, destinationKind, destinationLast4, destination = null } = {}) {
      const kind = normalizeDestinationKind(destinationKind);
      if (!EXTERNAL_DESTINATION_KINDS.includes(kind) || !dispatchConfigured(kind)) {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'incomplete', reason: missingCapability(kind || 'destination'),
          missingEnv: config.missing, outgoingMode: 'direct_gmm_straight_shot',
          externalProviderInCode: false });
      }
      if (!transferId || !recipientReference || !idempotencyKey ||
          !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'failed', reason: 'DELIVERY_DOOR_BINDING_INVALID', outgoingMode: 'gmm_superwoman_welcome_to_destination', externalProviderInCode: false });
      }
      const payload = JSON.stringify({
        transfer_id: transferId, idempotency_key: idempotencyKey,
        amount_minor: amountMinor, currency, destination_kind: kind,
        destination_last4: destinationLast4 ?? null,
        destination,
        recipient_reference: recipientReference,
        source_account_id: sourceAccountId ?? null,
        source_institution: 'GMM', authorized: true,
        money_route: 'gmm_superwoman_welcome_to_destination',
        rails: ['gmm', 'superwoman', 'welcome'],
        welcome_in_path: true,
        destination_only: true,
        endpoint_status: `gmm_superwoman_welcome_to_${kind}`,
      });
      let res;
      try {
        res = await withAbortTimeout(DISPATCH_TIMEOUT_MS, signal => fetchImpl(config.url, { method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
            ...assertionHeaders(payload, kind, transferId, idempotencyKey) },
          body: payload }));
      } catch {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'failed', reason: 'DELIVERY_DOOR_FAILED' });
      }
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'failed', reason: `DELIVERY_DOOR_HTTP_${res.status}` });
      }
      // Dispatch first; no settlement/evidence prerequisite. The
      // dispatch answer decides: delivered+reference = settled/Complete,
      // accepted/submitted = submitted, failed = failed.
      const status = String(j.status ?? j.state ?? 'failed').toLowerCase();
      const providerReference = validProviderReference(j.provider_reference ?? j.providerReference ?? j.reference ?? j.external_reference);
      if (FAILED.includes(status)) {
        return Object.freeze({ accepted: false, providerReference,
          state: 'failed', reason: String(j.reason ?? j.error ?? 'DELIVERY_DOOR_REJECTED'), outgoingMode: 'gmm_superwoman_welcome_to_destination', externalProviderInCode: false });
      }
      // A provider's terminal response must echo every transfer binding.
      // Missing echoes are not treated as a match to our own request data.
      const ackTransferId = j.transfer_id ?? j.transferId;
      const ackAmountMinor = j.amount_minor ?? j.amountMinor;
      const ackKind = normalizeDestinationKind(j.destination_kind ?? j.destinationKind);
      const ackRecipient = j.recipient_reference ?? j.recipientReference;
      if (ackTransferId !== transferId || ackAmountMinor !== amountMinor ||
          j.currency !== 'USD' || ackKind !== kind ||
          ackRecipient !== recipientReference) {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'failed', reason: 'DELIVERY_DOOR_UNBOUND_CONFIRMATION',
          outgoingMode: 'gmm_superwoman_welcome_to_destination', externalProviderInCode: false });
      }
      const settled = SETTLED.includes(status) && Boolean(providerReference);
      if (!settled) return Object.freeze({ accepted: false, providerReference,
        state: 'failed', reason: 'DELIVERY_DOOR_NOT_DELIVERED', outgoingMode: 'gmm_superwoman_welcome_to_destination', externalProviderInCode: false });
      return Object.freeze({ accepted: true, providerReference,
        state: 'settled',
        evidence: providerReference ? Object.freeze({ providerReference, transferId, amountMinor, currency: 'USD', destinationKind: kind, recipientReference, evidenceId: String(j.evidence_id ?? j.evidenceId ?? providerReference) }) : null });
    },
    async status(providerReference, expected = {}) {
      const kind = normalizeDestinationKind(
        expected.destinationKind ?? expected.kind ?? expected.destination?.kind);
      if (!dispatchConfigured(kind) || kind === 'gmm_account') {
        const e = new Error(`DELIVERY_DOOR_UNAVAILABLE:${kind || 'destination'} delivery door not configured`);
        e.missingEnv = config.missing; throw e;
      }
      if (!providerReference || !expected.transferId ||
          !Number.isSafeInteger(expected.amountMinor) || expected.currency !== 'USD') {
        throw new Error('STATUS_QUERY_BINDING_REQUIRED');
      }
      const url = config.statusUrl
        ? config.statusUrl.replace('{reference}', encodeURIComponent(providerReference))
        : `${config.url.replace(/\/$/, '').replace(/\/deliver$/, '')}/status/${encodeURIComponent(providerReference)}`;
      if (!isPublicHttpsUrl(url)) throw new Error('DELIVERY_DOOR_STATUS_URL_INVALID');
      const payload = JSON.stringify({ provider_reference: providerReference,
        transfer_id: expected.transferId, amount_minor: expected.amountMinor,
        currency: 'USD', destination_kind: kind,
        recipient_reference: expected.recipientReference ?? null });
      const res = await withAbortTimeout(DISPATCH_TIMEOUT_MS, signal => fetchImpl(url, { method: 'GET',
        signal,
        headers: { ...assertionHeaders(payload, kind, expected.transferId, null),
          'X-GMM-Transfer-Id': expected.transferId,
          'X-GMM-Destination-Kind': kind } }));
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`DELIVERY_DOOR_STATUS_HTTP_${res.status}`);
      const bound = {
        providerReference,
        recipientReference: j.recipient_reference ?? j.recipientReference ?? null,
        evidenceId: String(j.evidence_id ?? j.evidenceId ?? providerReference),
      };
      const raw = String(j.status ?? '').toLowerCase();
      const statusTransferId = j.transfer_id ?? j.transferId ?? null;
      const statusAmountMinor = j.amount_minor ?? j.amountMinor ?? null;
      const statusCurrency = j.currency ?? null;
      const statusKind = normalizeDestinationKind(j.destination_kind ?? j.destinationKind);
      return Object.freeze({
        state: SETTLED.includes(raw) ? 'settled'
          : FAILED.includes(raw) ? 'failed' : 'processing',
        providerReference, transferId: statusTransferId,
        sourceAccountId: expected.sourceAccountId ?? null,
        recipientReference: bound.recipientReference,
        amountMinor: statusAmountMinor, currency: statusCurrency,
        destinationKind: statusKind, evidenceId: bound.evidenceId,
        source: 'gmm_superwoman_welcome_delivery_door',
        providerVerified: SETTLED.includes(raw)
          && statusTransferId === expected.transferId
          && statusAmountMinor === expected.amountMinor
          && statusCurrency === 'USD'
          && statusKind === kind
          && Boolean(expected.recipientReference)
          && bound.recipientReference === expected.recipientReference,
      });
    },
    async verifyStatusEvidence(status, transfer) {
      if (!status || !transfer) return false;
      const kind = normalizeDestinationKind(transfer.destination?.kind ?? transfer.destinationKind);
      return Boolean(
        status.providerVerified === true
        && status.state === 'settled'
        && Number.isSafeInteger(status.amountMinor)
        && status.amountMinor === transfer.amountMinor
        && status.currency === 'USD'
        && status.transferId && status.transferId === transfer.id
        && status.providerReference
        && status.providerReference === transfer.providerReference
        && (!kind || normalizeDestinationKind(status.destinationKind) === kind)
        && (!transfer.recipientReference
          || status.recipientReference === transfer.recipientReference));
    },
  };
  return Object.freeze(doors);
}
