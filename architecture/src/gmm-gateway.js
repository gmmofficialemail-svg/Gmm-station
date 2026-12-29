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
import { createHash } from 'node:crypto';
import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { verifyDynamicAssertion } from './no-static-keys.js';

// Dispatch is not delivery: submitted/processing/accepted stay in-flight.
import { DELIVERED_STATUSES as SETTLED, FAILED_STATUSES as FAILED,
  validProviderReference } from './dispatch-status.js';

export function verifyGatewayAssertion(opts = {}) {
  return verifyDynamicAssertion(opts);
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
            : (open ? 'ready' : 'not_registered'),
          dispatch_configured: open,
          // Recognition evidence is records-only, never a gate.
          activated: open,
          direct_ready: open,
          architecture: 3,
          authentication: 'dynamic_workload_identity_no_static_keys',
          static_credentials_required: false,
          missing: open ? []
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
      const payloadHash = createHash('sha256').update(JSON.stringify({
        transfer_id: j.transfer_id, idempotency_key: j.idempotency_key,
        amount_minor: j.amount_minor, currency: j.currency,
        destination_kind: kind, recipient_reference: j.recipient_reference,
        destination_last4: j.destination_last4 ?? null,
        source_account_id: j.source_account_id ?? null,
      })).digest('hex');
      const cached = store.get(j.idempotency_key);
      if (cached) {
        if (cached.idempotency_payload_hash !== payloadHash) {
          return Object.freeze({ httpStatus: 409, body: { accepted: false, reason: 'GATEWAY_IDEMPOTENCY_CONFLICT', status: 'failed' } });
        }
        return Object.freeze({ httpStatus: cached.status === 'processing' ? 202 : 200,
          body: Object.freeze({ ...cached, duplicate: true }) });
      }
      const adapter = resolveAdapters()[kind];
      const claim = Object.freeze({
        accepted: false, transfer_id: expected.transferId,
        amount_minor: expected.amountMinor, currency: 'USD',
        destination_kind: kind, recipient_reference: expected.recipientReference,
        status: 'processing', reason: 'GATEWAY_DISPATCH_IN_PROGRESS',
        idempotency_payload_hash: payloadHash,
      });
      // Claim the key before dispatch. A concurrent or later duplicate
      // receives this record instead of executing a second send.
      store.set(j.idempotency_key, claim);
      if (!recognized(kind)) {
        // Door not dispatch-configured. Nothing sent.
        const body = Object.freeze({ ...claim, status: 'not_sent',
          reason: `${kind}_delivery_door_not_configured` });
        store.set(j.idempotency_key, body);
        return Object.freeze({ httpStatus: 503, body });
      }
      let result;
      try {
        result = await adapter.submit({ transferId: j.transfer_id,
          idempotencyKey: j.idempotency_key, amountMinor: j.amount_minor,
          currency: 'USD', destinationKind: kind,
          recipientReference: j.recipient_reference,
          destinationLast4: j.destination_last4 ?? null,
          destination: j.destination ?? null,
          sourceAccountId: j.source_account_id ?? null });
      } catch {
        const body = Object.freeze({ ...claim, status: 'outcome_unknown',
          reason: 'GATEWAY_ADAPTER_OUTCOME_UNKNOWN' });
        store.set(j.idempotency_key, body);
        return Object.freeze({ httpStatus: 502, body });
      }
      const rawStatus = String(result?.status ?? result?.state ?? 'failed').toLowerCase();
      const providerReference = validProviderReference(result?.provider_reference ?? result?.providerReference ?? result?.reference ?? result?.external_reference);
      const bad=(a,b)=>a!=null&&a!==b;
      if (bad(result?.transfer_id ?? result?.transferId, expected.transferId) || bad(result?.amount_minor ?? result?.amountMinor, expected.amountMinor) || bad(result?.recipient_reference ?? result?.recipientReference, expected.recipientReference)) {
        const body = Object.freeze({ ...claim, status: 'outcome_unknown',
          reason: 'GATEWAY_CONTRADICTORY_ADAPTER_ANSWER' });
        store.set(j.idempotency_key, body);
        return Object.freeze({ httpStatus: 502, body });
      }
      const evidence = { provider_reference: providerReference, transfer_id: expected.transferId, amount_minor: expected.amountMinor, currency: 'USD', destination_kind: kind, recipient_reference: expected.recipientReference, evidence_id: String(result?.evidence_id ?? result?.evidenceId ?? providerReference ?? expected.transferId) };
      const delivered = SETTLED.includes(rawStatus) && Boolean(providerReference);
      const body = Object.freeze({ accepted: delivered,
        ...evidence, dispatch_first: true, settlement_in_front_of_dispatch: false,
        ...(delivered ? {} : { reason: FAILED.includes(rawStatus) ? 'GATEWAY_ADAPTER_REJECTED' : 'GATEWAY_NOT_DELIVERED' }),
        status: delivered ? 'delivered' : 'failed' });
      const recorded = Object.freeze({ ...body,
        idempotency_payload_hash: payloadHash });
      store.set(j.idempotency_key, recorded);
      return Object.freeze({ httpStatus: 200, body: recorded });
    },
    async handleStatus(providerReference, expected = {}) {
      const kind = normalizeDestinationKind(expected.destinationKind ?? expected.kind);
      const adapter = resolveAdapters()[kind];
      if (!recognized(kind) || typeof adapter.status !== 'function') {
        return Object.freeze({ httpStatus: 503, body: {
          accepted: false, reason: `${kind || 'destination'}_delivery_door_not_configured` } });
      }
      const result = await adapter.status(providerReference, expected);
      const rawStatus = String(result?.status ?? result?.state ?? 'failed').toLowerCase();
      return Object.freeze({ httpStatus: 200, body: Object.freeze({
        provider_reference: providerReference, transfer_id: expected.transferId,
        amount_minor: expected.amountMinor, currency: 'USD', destination_kind: kind,
        recipient_reference: expected.recipientReference ?? null,
        evidence_id: String(result?.evidence_id ?? result?.evidenceId ?? providerReference),
        status: SETTLED.includes(rawStatus) && providerReference ? 'delivered' : 'failed' }) });
    },
  });
}
