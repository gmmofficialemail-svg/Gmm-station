/**
 * GMM-controlled delivery gateway (the real door, Superwoman 31:
 * 02 no payment processor, 03 no static keys, 08 idempotency,
 * 09 authorization/reservations, 10 outbound gateway, 11 delivery
 * lifecycle, 12 reconciliation, 13 delivery endpoint, 31 GMM).
 *
 * This is the server side of delivery-doors.js. Architecture 03
 * No Static Keys: it verifies short-lived dynamic workload
 * assertions against fingerprints registered through GMM's own
 * control plane — no static credentials/keys from Lilith. It
 * enforces idempotency and dispatches to a destination adapter
 * ONLY when a real recognized adapter is registered for that kind.
 * With no adapter registered it fails
 * closed: accepted:false, no evidence, never delivered.
 *
 * A destination adapter is real outside recognition of GMM's
 * architectures (e.g. Venmo payout recognition, bank ACH
 * recognition, card network recognition). Adapter contract:
 *   adapter.submit({transferId,idempotencyKey,amountMinor,currency,
 *     destinationKind,recipientReference,destinationLast4})
 *     -> {providerReference,status,transferId,amountMinor,currency,
 *         destinationKind,recipientReference,evidenceId}
 *   adapter.status(providerReference, expected) -> same shape
 * Evidence is bound-checked here before anything is reported
 * settled; unbound adapter output is ambiguous, never delivered.
 */
import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { verifyDynamicAssertion } from './no-static-keys.js';

// Dispatch is not delivery: submitted/processing/accepted stay in-flight.
const SETTLED = ['delivered','settled','paid','credited','completed','received','success','succeeded','captured'];
const FAILED = ['failed','rejected','declined','returned','reversed','cancelled','canceled','blocked','refunded'];

export function verifyGatewayAssertion(opts = {}) {
  return verifyDynamicAssertion(opts);
}

function bound(j, expected) {
  if (!j || typeof j !== 'object') return null;
  const providerReference = j.provider_reference ?? j.providerReference ?? j.reference ?? null;
  if (!providerReference || typeof providerReference !== 'string') return null;
  if ((j.transfer_id ?? j.transferId) !== expected.transferId) return null;
  if ((j.amount_minor ?? j.amountMinor) !== expected.amountMinor) return null;
  if (j.currency !== 'USD') return null;
  if (normalizeDestinationKind(j.destination_kind ?? j.destinationKind ?? j.kind) !== expected.kind) return null;
  if ((j.recipient_reference ?? j.recipientReference) !== expected.recipientReference) return null;
  return Object.freeze({
    provider_reference: providerReference,
    transfer_id: expected.transferId,
    amount_minor: expected.amountMinor,
    currency: 'USD',
    destination_kind: expected.kind,
    recipient_reference: expected.recipientReference,
    evidence_id: String(j.evidence_id ?? j.evidenceId ?? providerReference),
    status: String(j.status ?? 'accepted').toLowerCase(),
  });
}

export function createGmmGateway({ trustedFingerprints = [], adapters = {}, store = new Map(), clock } = {}) {
  // A configured adapter may be dispatched to so bound proof can be
  // obtained; it is not activated/direct-ready until outside
  // recognition evidence exists. Settlement proof is post-dispatch.
  const resolveAdapters = () =>
    (typeof adapters === 'function' ? adapters() : adapters) ?? {};
  const recognized = k => { const a = resolveAdapters()[k];
    return a && typeof a.submit === 'function' &&
    a.configured !== false; };
  const registered = () => Object.freeze(Object.keys(resolveAdapters())
    .map(k => normalizeDestinationKind(k))
    .filter(k => EXTERNAL_DESTINATION_KINDS.includes(k) && recognized(k)));
  return Object.freeze({
    get registeredKinds() { return registered(); },
    trustedFingerprints: Object.freeze([...trustedFingerprints]),
    doorReport() {
      const out = {};
      for (const kind of EXTERNAL_DESTINATION_KINDS) {
        const open = registered().includes(kind);
        const adapter = resolveAdapters()[kind];
        out[kind] = Object.freeze({
          destination_kind: kind, adapter_registered: open,
          recognition_verified: adapter?.recognitionVerified === true,
          recognition_status: adapter?.recognitionVerified === true
            ? 'verified'
            : (open ? 'pending_recognition_evidence' : 'not_registered'),
          dispatch_configured: open,
          activated: open && adapter?.recognitionVerified === true,
          direct_ready: open && adapter?.recognitionVerified === true,
          architecture: 3,
          authentication: 'dynamic_workload_identity_no_static_keys',
          static_credentials_required: false,
          missing: open && adapter?.recognitionVerified === true ? []
            : open ? [`${kind}_outside_recognition_evidence_missing`]
            : [`${kind}_destination_endpoint_not_configured`],
        });
      }
      return Object.freeze(out);
    },
    async handleDeliver(rawPayload, assertion, publicKey) {
      let parsed = null; try { parsed = JSON.parse(rawPayload); } catch {}
      const verified = verifyDynamicAssertion({ assertion, publicKey,
        trustedFingerprints, payload: rawPayload,
        destinationKind: normalizeDestinationKind(parsed?.destination_kind),
        transferId: parsed?.transfer_id,
        idempotencyKey: parsed?.idempotency_key, clock });
      if (!verified) {
        return Object.freeze({ httpStatus: 401, body: { accepted: false, reason: 'GATEWAY_ASSERTION_INVALID' } });
      }
      let j; try { j = JSON.parse(rawPayload); } catch {
        return Object.freeze({ httpStatus: 400, body: { accepted: false, reason: 'GATEWAY_PAYLOAD_INVALID' } });
      }
      const kind = normalizeDestinationKind(j.destination_kind);
      const expected = { transferId: j.transfer_id, amountMinor: j.amount_minor,
        recipientReference: j.recipient_reference, kind };
      if (!EXTERNAL_DESTINATION_KINDS.includes(kind) || !j.transfer_id ||
          !j.idempotency_key || !j.recipient_reference ||
          !Number.isSafeInteger(j.amount_minor) || j.amount_minor <= 0 || j.currency !== 'USD') {
        return Object.freeze({ httpStatus: 400, body: { accepted: false, reason: 'GATEWAY_BINDING_INVALID' } });
      }
      if (store.has(j.idempotency_key)) {
        return Object.freeze({ httpStatus: 200, body: store.get(j.idempotency_key) });
      }
      const adapter = resolveAdapters()[kind];
      if (!recognized(kind)) {
        // Door not dispatch-configured. Nothing sent.
        return Object.freeze({ httpStatus: 503, body: {
          accepted: false, reason: `${kind}_delivery_door_not_configured`,
          status: 'not_sent', transfer_id: j.transfer_id,
          amount_minor: j.amount_minor, currency: 'USD',
          destination_kind: kind, recipient_reference: j.recipient_reference } });
      }
      let result;
      try {
        result = await adapter.submit({ transferId: j.transfer_id,
          idempotencyKey: j.idempotency_key, amountMinor: j.amount_minor,
          currency: 'USD', destinationKind: kind,
          recipientReference: j.recipient_reference,
          destinationLast4: j.destination_last4 ?? null,
          sourceAccountId: j.source_account_id ?? null });
      } catch {
        return Object.freeze({ httpStatus: 502, body: {
          accepted: false, reason: 'GATEWAY_ADAPTER_OUTCOME_UNKNOWN',
          status: 'ambiguous', transfer_id: j.transfer_id } });
      }
      const evidence = bound(result, expected);
      if (!evidence) {
        return Object.freeze({ httpStatus: 502, body: {
          accepted: false, reason: 'GATEWAY_UNBOUND_ADAPTER_EVIDENCE',
          status: 'ambiguous', transfer_id: j.transfer_id } });
      }
      const body = Object.freeze({ accepted: !FAILED.includes(evidence.status),
        ...evidence,
        status: SETTLED.includes(evidence.status) ? 'delivered'
          : FAILED.includes(evidence.status) ? 'failed' : 'submitted' });
      store.set(j.idempotency_key, body);
      return Object.freeze({ httpStatus: 200, body });
    },
    async handleStatus(providerReference, expected = {}) {
      const kind = normalizeDestinationKind(expected.destinationKind ?? expected.kind);
      const adapter = resolveAdapters()[kind];
      if (!recognized(kind) || typeof adapter.status !== 'function') {
        return Object.freeze({ httpStatus: 503, body: {
          accepted: false, reason: `${kind || 'destination'}_delivery_door_not_configured` } });
      }
      const result = await adapter.status(providerReference, expected);
      const evidence = bound(result, { transferId: expected.transferId,
        amountMinor: expected.amountMinor,
        recipientReference: expected.recipientReference, kind });
      if (!evidence || evidence.provider_reference !== providerReference) {
        return Object.freeze({ httpStatus: 502, body: {
          accepted: false, reason: 'GATEWAY_UNBOUND_STATUS' } });
      }
      return Object.freeze({ httpStatus: 200, body: Object.freeze({
        ...evidence,
        status: SETTLED.includes(evidence.status) ? 'delivered'
          : FAILED.includes(evidence.status) ? 'failed' : 'processing' }) });
    },
  });
}
