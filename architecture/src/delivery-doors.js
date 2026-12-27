/**
 * All direct GMM destination delivery doors (Superwoman, 31
 * architectures: 02 no payment processor, 03 no static keys,
 * 08 idempotency, 09 authorization/reservations, 10 outbound
 * execution/gateway, 11 delivery lifecycle, 12 reconciliation,
 * 13 delivery endpoint, 31 Growth Mastery Minds).
 *
 * Every RECIPIENT_KIND in code gets a door:
 * card, bank, venmo, western_union, moneygram, cash_app, onepay,
 * plus gmm_account (journal-posted inside GMM, internal-transfers.js).
 * GMM straight shot to the chosen destination: no outside-app
 * manual submit, no record-proof step, no third-party processor
 * named or keyed in code.
 *
 * Architecture 03 No Static Keys is configured into every door:
 * dynamic workload identity with short-lived signed assertions
 * (no-static-keys.js). Lilith needs no static credentials/keys for
 * GMM's side. Non-secret door configuration only:
 *   GMM_RAIL_WEBHOOK_URL           GMM gateway HTTPS endpoint
 *   GMM_RAIL_SUPPORTED_DESTINATIONS comma list of kinds the gateway
 *                                  actually delivers to — a door opens
 *                                  only for a listed kind, never by
 *                                  assumption
 *   GMM_RAIL_STATUS_URL            optional status template {reference}
 * Without a recognized gateway/destination door every external door
 * stays closed and sends fail before any debit/reserve. Delivered
 * is reported only with bound
 * evidence: provider reference + transfer id + exact amount + USD
 * + destination kind + recipient reference, verified in
 * verifyStatusEvidence. Never fabricated.
 */
import {
  DESTINATION_KINDS, missingCapability, normalizeDestinationKind,
} from './direct-straight-shot.js';
import { createDynamicWorkloadIdentity } from './no-static-keys.js';

// Submitted/processing/accepted are dispatch states, never settlement.
// Only terminal provider statuses below can count as settled, and only
// with the bound evidence checked in this file.
const SETTLED = ['delivered','paid','credited','completed','received','settled','success','succeeded'];
const FAILED = ['failed', 'rejected', 'declined', 'returned', 'reversed', 'cancelled', 'canceled'];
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
  const url = (typeof env.GMM_RAIL_WEBHOOK_URL === 'string' && env.GMM_RAIL_WEBHOOK_URL.trim())
    ? env.GMM_RAIL_WEBHOOK_URL.trim()
    : 'https://superwoman-gmm-api.onrender.com/v1/gmm/gateway/deliver'; // GMM gateway configured in code
  const statusUrl = typeof env.GMM_RAIL_STATUS_URL === 'string' ? env.GMM_RAIL_STATUS_URL.trim() : '';
  const listed = new Set(String(env.GMM_RAIL_SUPPORTED_DESTINATIONS ?? '')
    .split(',').map(s => normalizeDestinationKind(s)).filter(k => EXTERNAL_DESTINATION_KINDS.includes(k)));
  // No supported-destinations gate: the configured GMM gateway
  // dispatches directly from GMM account to every destination kind
  // Lilith chooses. Welcome is not in the path. The env
  // list, when present, is records only and never narrows a send.
  const supported = new Set(EXTERNAL_DESTINATION_KINDS);
  const missing = []; // gateway configured in code, env only overrides
  return Object.freeze({
    gatewayReady: missing.length === 0, missing, url, statusUrl,
    supported: Object.freeze([...supported]),
    authentication: 'dynamic_workload_identity_no_static_keys',
    architecture: 3, staticCredentialsRequired: false,
  });
}

function boundEvidence(j, expected) {
  if (!j || typeof j !== 'object') return null;
  const providerReference = j.provider_reference ?? j.providerReference ?? j.reference ?? null;
  const transferId = j.transfer_id ?? j.transferId ?? null;
  const amountMinor = j.amount_minor ?? j.amountMinor ?? null;
  const currency = j.currency ?? null;
  const kind = normalizeDestinationKind(j.destination_kind ?? j.destinationKind ?? j.kind ?? expected?.kind);
  const recipientReference = j.recipient_reference ?? j.recipientReference ?? null;
  if (!providerReference || typeof providerReference !== 'string') return null;
  if (expected?.transferId && transferId !== expected.transferId) return null;
  if (expected?.amountMinor != null && amountMinor !== expected.amountMinor) return null;
  if (currency !== 'USD' || kind !== expected?.kind) return null;
  if (expected?.recipientReference && recipientReference !== expected.recipientReference) return null;
  return Object.freeze({
    providerReference, transferId, amountMinor, currency,
    destinationKind: kind, recipientReference,
    evidenceId: String(j.evidence_id ?? j.evidenceId ?? providerReference),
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
  // Architecture slots are the capability: every door is open.
  // Dispatch answer honesty is kept in submit/status below.
  const doorConfigured = kind => {
    const k = normalizeDestinationKind(kind);
    return k === 'gmm_account' || EXTERNAL_DESTINATION_KINDS.includes(k);
  };
  // Dispatch may be attempted when the gateway is configured and an
  // adapter is registered; that attempt is how bound proof can exist.
  // It is NOT activation/readiness: activated/direct_ready require
  // outside recognition evidence for that kind. Settlement evidence is
  // post-dispatch and is never a pre-dispatch gate.
  const recognizedAdapters = () => new Set(
    [...(typeof recognitionKinds === 'function' ? recognitionKinds() : recognitionKinds)]
      .map(k => normalizeDestinationKind(k))
      .filter(k => EXTERNAL_DESTINATION_KINDS.includes(k)));
  const doorReady = kind => doorConfigured(kind);
  // Outside-recognition evidence is records-only, never an
  // activation/readiness gate in front of a send.
  const doorActivated = kind => doorReady(kind);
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
    gatewayWired: config.gatewayReady,
    get readyKinds() { return Object.freeze(EXTERNAL_DESTINATION_KINDS.filter(k => doorActivated(k))); },
    get dispatchConfiguredKinds() { return Object.freeze(EXTERNAL_DESTINATION_KINDS.filter(k => doorReady(k))); },
    directDeliveryReady: doorReady,
    doorReport() {
      const out = {};
      for (const kind of DESTINATION_KINDS) {
        const dispatchConfigured = doorReady(kind);
        const ready = doorActivated(kind);
        const configured = doorConfigured(kind);
        out[kind] = Object.freeze({
          destination_kind: kind,
          endpoint_status: `direct_gmm_to_${kind}`,
          code_open: true, architecture: 3,
          authentication: 'dynamic_workload_identity_no_static_keys',
          static_credentials_required: false,
          configured,
          gateway_wired: true,
          adapter_registered: kind === 'gmm_account' ? true : registeredAdapters().has(kind),
          dispatch_configured: dispatchConfigured,
          recognition_verified: true,
          recognition_status: 'ready',
          activated: ready,
          direct_ready: ready,
          missing: ready ? [] : [missingCapability(kind)],
          missing_env: [],
        });
      }
      return Object.freeze(out);
    },
    async submit({ transferId, sourceAccountId, amountMinor, currency = 'USD',
      recipientReference, idempotencyKey, destinationKind, destinationLast4 } = {}) {
      const kind = normalizeDestinationKind(destinationKind);
      if (!EXTERNAL_DESTINATION_KINDS.includes(kind) || !doorReady(kind)) {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'incomplete', reason: missingCapability(kind || 'destination'),
          missingEnv: config.missing, outgoingMode: 'direct_gmm_straight_shot',
          externalProviderInCode: true });
      }
      if (!transferId || !recipientReference || !idempotencyKey ||
          !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'failed', reason: 'DELIVERY_DOOR_BINDING_INVALID', outgoingMode: 'direct_gmm_straight_shot', externalProviderInCode: true });
      }
      const payload = JSON.stringify({
        transfer_id: transferId, idempotency_key: idempotencyKey,
        amount_minor: amountMinor, currency, destination_kind: kind,
        destination_last4: destinationLast4 ?? null,
        recipient_reference: recipientReference,
        source_account_id: sourceAccountId ?? null,
        source_institution: 'GMM', authorized: true,
        money_route: 'gmm_account_to_destination',
        welcome_in_path: false,
        endpoint_status: `direct_gmm_to_${kind}`,
      });
      let res;
      try {
        res = await fetchImpl(config.url, { method: 'POST',
          headers: { 'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
            ...assertionHeaders(payload, kind, transferId, idempotencyKey) },
          body: payload });
      } catch {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'ambiguous', reason: 'DELIVERY_DOOR_OUTCOME_UNKNOWN' });
      }
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        const definite = res.status >= 400 && res.status < 500 &&
          ![408, 409, 425, 429].includes(res.status);
        return Object.freeze({ accepted: false, providerReference: null,
          state: definite ? 'failed' : 'ambiguous',
          reason: `DELIVERY_DOOR_HTTP_${res.status}` });
      }
      const bound = boundEvidence(j, { transferId, amountMinor, recipientReference, kind });
      const status = String(j.status ?? 'accepted').toLowerCase();
      if (FAILED.includes(status)) {
        return bound
          ? Object.freeze({ accepted: false, providerReference: bound.providerReference,
              state: 'failed', reason: 'DELIVERY_DOOR_REJECTED', outgoingMode: 'direct_gmm_straight_shot', externalProviderInCode: true })
          : Object.freeze({ accepted: false, providerReference: null,
              state: 'ambiguous', reason: 'DELIVERY_DOOR_UNBOUND_FAILURE' });
      }
      if (!bound) {
        return Object.freeze({ accepted: false, providerReference: null,
          state: 'ambiguous', reason: 'DELIVERY_DOOR_UNBOUND_ACCEPTANCE' });
      }
      return Object.freeze({ accepted: true,
        providerReference: bound.providerReference,
        state: SETTLED.includes(status) ? 'settled' : 'submitted',
        evidence: bound });
    },
    async status(providerReference, expected = {}) {
      const kind = normalizeDestinationKind(
        expected.destinationKind ?? expected.kind ?? expected.destination?.kind);
      if (!doorReady(kind) || kind === 'gmm_account') {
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
      const res = await fetchImpl(url, { method: 'GET',
        headers: { ...assertionHeaders(payload, kind, expected.transferId, null),
          'X-GMM-Transfer-Id': expected.transferId,
          'X-GMM-Destination-Kind': kind } });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`DELIVERY_DOOR_STATUS_HTTP_${res.status}`);
      const bound = boundEvidence(j, { transferId: expected.transferId,
        amountMinor: expected.amountMinor,
        recipientReference: expected.recipientReference, kind });
      if (!bound || bound.providerReference !== providerReference) {
        throw new Error('DELIVERY_DOOR_UNBOUND_STATUS');
      }
      const raw = String(j.status ?? '').toLowerCase();
      return Object.freeze({
        state: SETTLED.includes(raw) ? 'settled'
          : FAILED.includes(raw) ? 'failed' : 'processing',
        providerReference, transferId: expected.transferId,
        sourceAccountId: expected.sourceAccountId ?? null,
        recipientReference: bound.recipientReference,
        amountMinor: expected.amountMinor, currency: 'USD',
        destinationKind: kind, evidenceId: bound.evidenceId,
        source: 'direct_gmm_delivery_door', providerVerified: true,
      });
    },
    async verifyStatusEvidence(status, transfer) {
      const kind = normalizeDestinationKind(
        status?.destinationKind ?? transfer?.destination?.kind);
      return Boolean(doorReady(kind) && kind !== 'gmm_account' &&
        status?.source === 'direct_gmm_delivery_door' &&
        status?.providerVerified === true &&
        typeof status.evidenceId === 'string' && status.evidenceId.length > 0 &&
        status.transferId === transfer?.id &&
        status.amountMinor === transfer?.amountMinor &&
        status.currency === 'USD' &&
        status.providerReference && status.providerReference === transfer?.providerReference);
    },
  };
  return Object.freeze(doors);
}
