/**
 * Seven external destination endpoint routes for the Superwoman API.
 *
 *   POST /v1/gmm/destinations/:kind/deliver
 *   GET  /v1/gmm/destinations/:kind/status/:reference
 *   POST /v1/gmm/destinations/:kind/recognition
 *   GET  /v1/gmm/destinations/:kind
 *   GET  /v1/gmm/destinations
 *
 * These are the URLs GMM_DESTINATION_<KIND>_URL points at. They match
 * the destination-adapters.js contract exactly, including the derived
 * status/recognition URLs (…/deliver -> …/status/:reference and
 * …/recognition).
 *
 * Honesty contract: creating an endpoint does not credit an outside
 * Venmo/bank/card/Cash App/Western Union/MoneyGram/OnePay account.
 * Without a real external executor injected behind the endpoint, a
 * deliver call is validated, recorded idempotently, and answered with
 * bound `failed` / not_sent evidence — never `delivered`, never a
 * fabricated provider reference presented as outside settlement.
 * Recognition likewise reports recognized:false until a real outside
 * recognition provider is injected; this endpoint never signs its own
 * recognition. When an executor/recognition provider is wired in,
 * the same URLs become the live doors with no env change.
 */
import { createHash } from 'node:crypto';
import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { verifyDynamicAssertion } from './no-static-keys.js';
import { isDeliveredStatus, isFailedStatus, validProviderReference } from './dispatch-status.js';

export const DESTINATION_ENDPOINT_BASE = '/v1/gmm/destinations';

export function destinationEndpointPaths(kind) {
  const k = normalizeDestinationKind(kind);
  if (!EXTERNAL_DESTINATION_KINDS.includes(k)) return null;
  const base = `${DESTINATION_ENDPOINT_BASE}/${k}`;
  return Object.freeze({
    kind: k,
    adapter_id: `gmm-${k}-adapter`,
    info: base,
    deliver: `${base}/deliver`,
    status: `${base}/status/{reference}`,
    recognition: `${base}/recognition`,
  });
}

const str = (v, max = 256) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const response = (status, body) => Object.freeze({ status, body });
const header = (headers, name) => {
  const key = Object.keys(headers ?? {}).find(k => k.toLowerCase() === name);
  return key ? String(headers[key]) : '';
};

function boundBody(record, status) {
  return {
    accepted: status === 'delivered' || status === 'submitted',
    // Binding reference for this record. When no outside executor has
    // confirmed delivery it is an internal GMM reference, never
    // presented as an outside provider/settlement reference.
    provider_reference: validProviderReference(record.providerReference),
    internal_reference: record.internalReference ?? record.providerReference,
    provider_reference_is_external: status === 'delivered' &&
      Boolean(validProviderReference(record.providerReference)),
    transfer_id: record.transferId,
    amount_minor: record.amountMinor,
    currency: 'USD',
    destination_kind: record.kind,
    recipient_reference: record.recipientReference,
    evidence_id: validProviderReference(record.providerReference) ?? record.internalReference ?? null,
    status,
  };
}

export function createDestinationEndpoints({
  trustedFingerprints = [],
  executor = null,
  recognitionProvider = null,
  configuredKinds = null,
  deliveredProofKinds = null,
  store = new Map(),
  clock,
} = {}) {
  const trusted = Object.freeze([...trustedFingerprints]);
  const executorFor = kind =>
    typeof executor === 'function' ? executor
      : (executor && typeof executor.execute === 'function'
          ? (k, body) => executor.execute(k, body)
          : (executor && typeof executor[kind] === 'function'
              ? executor[kind] : null));
  const proofKinds = () => {
    const kinds = typeof deliveredProofKinds === 'function'
      ? deliveredProofKinds() : deliveredProofKinds;
    return new Set(kinds ?? []);
  };

  const report = () => Object.freeze(Object.fromEntries(
    EXTERNAL_DESTINATION_KINDS.map(kind => {
      const executorPresent = Boolean(executorFor(kind));
      const kindConfigured = Array.isArray(configuredKinds)
        ? configuredKinds.map(k => normalizeDestinationKind(k)).includes(kind)
        : false;
      // Configured requires both an explicitly configured kind and
      // a real executor behind the endpoint. Recognized/activated
      // require bound delivered-proof/recognition evidence.
      const configured = executorPresent && kindConfigured;
      const recognized = proofKinds().has(kind);
      const activated = configured && recognized;
      const missing = [];
      if (!executorPresent) missing.push(`${kind}_destination_executor_not_configured`);
      if (!kindConfigured) missing.push(`${kind}_destination_endpoint_not_configured`);
      if (!recognized) missing.push(`${kind}_outside_recognition_evidence_missing`);
      return [kind, Object.freeze({
        ...destinationEndpointPaths(kind),
        endpoint_in_code: true,
        configured,
        executor_present: executorPresent,
        executor: executorPresent
          ? (executor?.executor ?? 'configured_executor') : null,
        recognition_provider_present: typeof recognitionProvider === 'function',
        recognition_status: recognized ? 'bound_evidence_verified' : 'not_recognized',
        recognition_verified: recognized,
        recognized,
        dispatch_configured: configured,
        activated,
        direct_ready: activated,
        evidence_state: activated ? 'bound_evidence_verified'
          : 'represented_not_externally_verified',
        rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
        welcome_in_path: true,
        destination_only: true,
        third_party_wired: false,
        authentication: 'dynamic_workload_identity_no_static_keys',
        static_credentials_required: false,
        missing: Object.freeze(missing),
      })];
    })));

  const verifyCaller = ({ headers, rawBody, kind, transferId, idempotencyKey, bindPayload = true }) => {
    if (trusted.length === 0) return { error: 'DESTINATION_ENDPOINT_AUTH_NOT_CONFIGURED', status: 503 };
    const verified = verifyDynamicAssertion({
      assertion: header(headers, 'x-gmm-assertion'),
      publicKey: header(headers, 'x-gmm-workload-public-key'),
      trustedFingerprints: trusted,
      destinationKind: kind,
      transferId: transferId ?? undefined,
      idempotencyKey: idempotencyKey ?? undefined,
      payload: bindPayload ? rawBody : null,
      clock,
    });
    return verified ? { verified } : { error: 'DESTINATION_ENDPOINT_ASSERTION_INVALID', status: 401 };
  };

  async function deliver(kind, { headers, body, rawBody }) {
    const auth = verifyCaller({
      headers, rawBody, kind,
      transferId: body?.transfer_id, idempotencyKey: body?.idempotency_key,
    });
    if (auth.error) return response(auth.status, { accepted: false, error: auth.error, status: 'not_sent' });

    const valid = body && typeof body === 'object' &&
      normalizeDestinationKind(body.destination_kind) === kind &&
      str(body.transfer_id) && str(body.idempotency_key) &&
      str(body.recipient_reference) &&
      Number.isSafeInteger(body.amount_minor) && body.amount_minor > 0 &&
      body.currency === 'USD' &&
      (body.adapter_id == null || body.adapter_id === `gmm-${kind}-adapter`) &&
      (body.destination_last4 == null ||
        (typeof body.destination_last4 === 'string' && body.destination_last4.length <= 8));
    if (!valid) {
      return response(400, { accepted: false, error: 'DESTINATION_ENDPOINT_BINDING_INVALID', status: 'not_sent' });
    }
    if (header(headers, 'idempotency-key') &&
        header(headers, 'idempotency-key') !== body.idempotency_key) {
      return response(400, { accepted: false, error: 'DESTINATION_ENDPOINT_IDEMPOTENCY_MISMATCH', status: 'not_sent' });
    }

    const payloadHash = createHash('sha256').update(String(rawBody ?? '')).digest('hex');
    const existing = store.get(body.idempotency_key);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        return response(409, { accepted: false, error: 'DESTINATION_ENDPOINT_IDEMPOTENCY_CONFLICT', status: 'not_sent' });
      }
      // A key identifies one dispatch attempt, not a retry loop. Replay
      // its recorded state for every duplicate, including failed and
      // outcome-unknown attempts. Never dispatch twice under one key.
      return response(existing.status === 'processing' ? 202 : 200, {
        ...boundBody(existing, existing.status),
        reason: existing.reason,
        external_delivery: existing.status === 'delivered',
        duplicate: true,
      });
    }

    const record = {
      kind,
      transferId: body.transfer_id,
      idempotencyKey: body.idempotency_key,
      amountMinor: body.amount_minor,
      recipientReference: body.recipient_reference,
      destinationLast4: body.destination_last4 ?? null,
      sourceAccountId: body.source_account_id ?? null,
      providerReference: null,
      internalReference: `gmm-endpoint-${kind}-` +
        createHash('sha256').update(body.idempotency_key).digest('hex').slice(0, 16).toLowerCase(),
      payloadHash,
      status: 'processing',
      reason: 'DESTINATION_ENDPOINT_DISPATCH_IN_PROGRESS',
      createdAt: new Date().toISOString(),
    };

    // Persist the idempotency claim before calling the outside executor.
    // Concurrent duplicates now see this record and cannot dispatch again.
    if (store.size >= 1000) store.delete(store.keys().next().value);
    store.set(record.idempotencyKey, record);

    const run = executorFor(kind);
    if (run) {
      let result;
      try {
        result = await run(kind, Object.freeze({ ...body }));
      } catch {
        record.status = 'outcome_unknown';
        record.reason = 'DESTINATION_ENDPOINT_EXECUTOR_OUTCOME_UNKNOWN';
        if (store.size < 1000) store.set(record.idempotencyKey, record);
        return response(502, { ...boundBody(record, 'failed'),
          accepted: false, reason: record.reason, external_delivery: false });
      }
      // Dispatch already happened above; record follows its answer.
      // No settlement/evidence binding gate in front of dispatch.
      const ref = validProviderReference(result?.provider_reference ?? result?.providerReference ?? result?.external_reference);
      const bad = (a, b) => a != null && a !== b;
      if (bad(result?.transfer_id ?? result?.transferId, record.transferId)
          || bad(result?.amount_minor ?? result?.amountMinor, record.amountMinor)
          || bad(result?.currency, 'USD')
          || bad(normalizeDestinationKind(result?.destination_kind ?? result?.destinationKind ?? kind), kind)
          || bad(result?.recipient_reference ?? result?.recipientReference, record.recipientReference)) {
        record.status = 'outcome_unknown';
        record.reason = 'DESTINATION_ENDPOINT_UNBOUND_CONFIRMATION';
        if (store.size >= 1000) store.delete(store.keys().next().value);
        store.set(record.idempotencyKey, record);
        return response(200, { ...boundBody(record, 'failed'),
          accepted: false, reason: record.reason, external_delivery: false });
      }
      if (ref) record.providerReference = ref;
      record.status = String(result?.status ?? result?.state ?? 'failed').toLowerCase();
      if (isDeliveredStatus(record.status)) {
        if (ref) record.status = 'delivered';
        else { record.status = 'failed'; record.reason = 'DESTINATION_ENDPOINT_REFERENCE_MISSING'; }
      } else if (isFailedStatus(record.status)) {
        record.status = 'failed'; record.reason = result?.reason ?? result?.failure_reason ?? 'DESTINATION_ENDPOINT_REJECTED';
      } else {
        // Submitted/processing is not proof of delivery. Preserve the
        // attempt as outcome-unknown; duplicates must not dispatch again.
        record.status = 'outcome_unknown'; record.reason = 'DESTINATION_ENDPOINT_NOT_DELIVERED';
      }
    }

    if (!run) {
      // No executor means no dispatch was attempted. Close the record as
      // failed/not_sent immediately; never leave a permanent processing state.
      record.status = 'failed';
      record.reason = 'DESTINATION_ENDPOINT_EXECUTOR_NOT_CONFIGURED';
    }
    if (store.size >= 1000) store.delete(store.keys().next().value);
    store.set(record.idempotencyKey, record); // status-readable; retry deletes+re-executes above
    return response(200, { ...boundBody(record, record.status),
      accepted: record.status === 'delivered' || record.status === 'submitted',
      reason: record.reason,
      external_delivery: record.status === 'delivered' });
  }

  async function status(kind, reference, { headers }) {
    const auth = verifyCaller({
      headers, kind, bindPayload: false,
      transferId: header(headers, 'x-gmm-transfer-id') || undefined,
    });
    if (auth.error) return response(auth.status, { accepted: false, error: auth.error });
    if (executor && typeof executor.status === 'function') {
      const executed = await executor.status(reference, {
        transferId: header(headers, 'x-gmm-transfer-id') || undefined,
        destinationKind: kind,
      });
      if (executed) {
        return response(200, {
          ...executed,
          accepted: executed.status === 'delivered' ||
            executed.status === 'submitted' ||
            executed.status === 'processing',
          external_delivery: executed.status === 'delivered',
        });
      }
    }
    const record = [...store.values()].find(r =>
      r.kind === kind && (r.providerReference === reference ||
        r.internalReference === reference));
    if (!record) return response(404, { accepted: false, error: 'DESTINATION_ENDPOINT_REFERENCE_NOT_FOUND' });
    if (header(headers, 'x-gmm-transfer-id') &&
        header(headers, 'x-gmm-transfer-id') !== record.transferId) {
      return response(404, { accepted: false, error: 'DESTINATION_ENDPOINT_REFERENCE_NOT_FOUND' });
    }
    return response(200, { ...boundBody(record, record.status),
      accepted: record.status === 'delivered' || record.status === 'submitted',
      reason: record.reason,
      external_delivery: record.status === 'delivered' });
  }

  async function recognition(kind, { headers, body, rawBody }) {
    const auth = verifyCaller({ headers, rawBody, kind });
    if (auth.error) return response(auth.status, { recognized: false, error: auth.error });
    const paths = destinationEndpointPaths(kind);
    const valid = body && typeof body === 'object' &&
      normalizeDestinationKind(body.destination_kind) === kind &&
      body.adapter_id === paths.adapter_id &&
      typeof body.endpoint_url === 'string' &&
      body.endpoint_url.replace(/\/+$/, '').endsWith(paths.deliver);
    if (!valid) return response(400, { recognized: false, error: 'DESTINATION_ENDPOINT_RECOGNITION_BINDING_INVALID' });
    if (typeof recognitionProvider === 'function') {
      const evidence = await recognitionProvider(kind, Object.freeze({ ...body }));
      const bound = evidence && evidence.recognized === true
        && typeof evidence.recognition_reference === 'string'
        && evidence.recognition_reference.trim().length > 0
        && evidence.adapter_id === paths.adapter_id
        && normalizeDestinationKind(evidence.destination_kind ?? kind) === kind
        && typeof evidence.endpoint_url === 'string'
        && evidence.endpoint_url.replace(/\/+$/, '').endsWith(paths.deliver);
      if (bound) {
        return response(200, {
          recognized: true,
          recognition_status: 'bound_evidence_verified',
          recognition_reference: evidence.recognition_reference,
          activated: true,
          direct_ready: true,
          destination_kind: kind,
          adapter_id: paths.adapter_id,
          endpoint_url: body.endpoint_url,
          missing: [],
        });
      }
    }
    // No self-certification: without bound outside recognition
    // evidence this door is not recognized or activated.
    return response(200, {
      recognized: false,
      recognition_status: 'not_recognized',
      recognition_reference: null,
      activated: false,
      direct_ready: false,
      destination_kind: kind,
      adapter_id: paths.adapter_id,
      endpoint_url: body.endpoint_url,
      evidence_state: 'represented_not_externally_verified',
      missing: [`${kind}_outside_recognition_evidence_missing`],
    });
  }

  async function handle({ method = 'GET', path, headers = {}, body = {}, rawBody = '' } = {}) {
    const route = String(path ?? '').split('?')[0].replace(/\/+$/, '') || '/';
    const verb = String(method).toUpperCase();
    if (route === DESTINATION_ENDPOINT_BASE) {
      if (verb !== 'GET') return response(405, { error: 'METHOD_NOT_ALLOWED' });
      return response(200, {
        destinations: report(),
        kinds: [...EXTERNAL_DESTINATION_KINDS],
        architectures_total: 31,
      });
    }
    const match = route.match(/^\/v1\/gmm\/destinations\/([a-z_]+)(?:\/(deliver|recognition|status\/([^/]+)))?$/);
    if (!match) return null;
    const kind = normalizeDestinationKind(match[1]);
    if (!EXTERNAL_DESTINATION_KINDS.includes(kind)) {
      return response(404, { error: 'DESTINATION_KIND_NOT_FOUND' });
    }
    const action = match[2] ?? null;
    if (!action) {
      if (verb !== 'GET') return response(405, { error: 'METHOD_NOT_ALLOWED' });
      return response(200, report()[kind]);
    }
    if (action === 'deliver') {
      if (verb !== 'POST') return response(405, { error: 'METHOD_NOT_ALLOWED' });
      return deliver(kind, { headers, body, rawBody });
    }
    if (action === 'recognition') {
      if (verb !== 'POST') return response(405, { error: 'METHOD_NOT_ALLOWED' });
      return recognition(kind, { headers, body, rawBody });
    }
    if (verb !== 'GET') return response(405, { error: 'METHOD_NOT_ALLOWED' });
    return status(kind, decodeURIComponent(match[3]), { headers });
  }

  return Object.freeze({ handle, report, paths: destinationEndpointPaths });
}
