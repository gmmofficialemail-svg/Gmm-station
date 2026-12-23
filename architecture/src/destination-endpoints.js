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
    provider_reference: record.providerReference,
    internal_reference: record.providerReference,
    provider_reference_is_external: status === 'delivered' &&
      !String(record.providerReference).startsWith('GMM-DOOR-') &&
      !String(record.providerReference).startsWith('GMM-EXEC-'),
    transfer_id: record.transferId,
    amount_minor: record.amountMinor,
    currency: 'USD',
    destination_kind: record.kind,
    recipient_reference: record.recipientReference,
    evidence_id: record.providerReference,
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
      const configured = configuredKinds == null
        ? false : configuredKinds.includes(kind);
      return [kind, Object.freeze({
        ...destinationEndpointPaths(kind),
        endpoint_in_code: true,
        configured,
        executor_present: Boolean(executorFor(kind)),
        executor: executorFor(kind)
          ? (executor?.executor ?? 'configured_executor') : null,
        recognition_provider_present: typeof recognitionProvider === 'function',
        recognition_status: proofKinds().has(kind) ? 'verified'
          : (configured ? 'pending_recognition_evidence' : 'not_configured'),
        recognition_verified: proofKinds().has(kind),
        dispatch_configured: configured,
        activated: configured && proofKinds().has(kind),
        direct_ready: configured && proofKinds().has(kind),
        authentication: 'dynamic_workload_identity_no_static_keys',
        static_credentials_required: false,
        missing: configured && proofKinds().has(kind) ? []
          : configured ? [`${kind}_outside_recognition_evidence_missing`]
          : [`${kind}_destination_endpoint_not_configured`],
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
      return response(200, { ...boundBody(existing, existing.status),
        reason: existing.reason, external_delivery: existing.status === 'delivered',
        duplicate: true });
    }

    const record = {
      kind,
      transferId: body.transfer_id,
      idempotencyKey: body.idempotency_key,
      amountMinor: body.amount_minor,
      recipientReference: body.recipient_reference,
      destinationLast4: body.destination_last4 ?? null,
      sourceAccountId: body.source_account_id ?? null,
      providerReference: `GMM-DOOR-${kind.toUpperCase()}-` +
        createHash('sha256').update(body.idempotency_key).digest('hex').slice(0, 16).toUpperCase(),
      payloadHash,
      status: 'failed',
      reason: `${kind}_outside_executor_or_evidence_missing`,
      createdAt: new Date().toISOString(),
    };

    const run = executorFor(kind);
    if (run) {
      let result;
      try {
        result = await run(kind, Object.freeze({ ...body }));
      } catch {
        record.status = 'failed';
        record.reason = 'DESTINATION_ENDPOINT_EXECUTOR_OUTCOME_UNKNOWN';
        if (store.size < 1000) store.set(record.idempotencyKey, record);
        return response(502, { ...boundBody(record, 'failed'),
          accepted: false, reason: record.reason, external_delivery: false });
      }
      const bound = result && typeof result === 'object' &&
        str(result.provider_reference ?? result.providerReference) &&
        (result.transfer_id ?? result.transferId) === record.transferId &&
        (result.amount_minor ?? result.amountMinor) === record.amountMinor &&
        result.currency === 'USD' &&
        normalizeDestinationKind(result.destination_kind ?? result.destinationKind ?? result.kind) === kind &&
        (result.recipient_reference ?? result.recipientReference) === record.recipientReference;
      if (!bound) {
        record.reason = 'DESTINATION_ENDPOINT_UNBOUND_EXECUTOR_EVIDENCE';
        if (store.size < 1000) store.set(record.idempotencyKey, record);
        return response(502, { ...boundBody(record, 'failed'),
          accepted: false, reason: record.reason, external_delivery: false });
      }
      record.providerReference = result.provider_reference ?? result.providerReference;
      record.status = String(result.status ?? 'submitted').toLowerCase();
      record.reason = null;
    }

    if (store.size < 1000) store.set(record.idempotencyKey, record);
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
      r.kind === kind && r.providerReference === reference);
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
      if (evidence) return response(200, evidence);
    }
    // No self-certification is issued here: without an outside
    // recognition provider this door is not recognized or activated.
    return response(202, {
      recognized: false,
      recognition_status: 'pending_recognition_evidence',
      activated: false,
      direct_ready: false,
      destination_kind: kind,
      adapter_id: paths.adapter_id,
      endpoint_url: body.endpoint_url,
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
