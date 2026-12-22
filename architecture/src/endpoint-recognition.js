import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { createDynamicWorkloadIdentity } from './no-static-keys.js';
import { EVIDENCE_AUDIENCES, parseTrustedFingerprints, verifyBoundEvidence } from './evidence-gates.js';
import { destinationAdapterConfig } from './destination-adapters.js';

const recognitionEnvName = kind => `GMM_DESTINATION_${kind.toUpperCase()}_RECOGNITION_URL`;
const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 256;

function httpsUrl(value) {
  try {
    const u = new URL(String(value ?? '').trim());
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') ||
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return null;
    return u.toString();
  } catch { return null; }
}

export function endpointRecognitionConfig(env = {}) {
  const adapters = destinationAdapterConfig(env);
  const trustedFingerprints = parseTrustedFingerprints(env);
  const out = {};
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const endpointUrl = adapters[kind].url;
    const recognitionUrl = httpsUrl(env[recognitionEnvName(kind)]) ??
      (endpointUrl
        ? `${endpointUrl.replace(/\/$/, '').replace(/\/deliver$/, '')}/recognition`
        : null);
    const missing = [
      ...(!endpointUrl ? [`GMM_DESTINATION_${kind.toUpperCase()}_URL`] : []),
      ...(trustedFingerprints.length ? [] : ['GMM_EVIDENCE_TRUSTED_FINGERPRINTS']),
      ...(!env.GMM_DOOR_RECOGNITION_EVIDENCE_JSON && !env[recognitionEnvName(kind)]
        ? ['GMM_DOOR_RECOGNITION_EVIDENCE_JSON'] : []),
    ];
    out[kind] = Object.freeze({
      destination_kind: kind,
      adapter_id: adapters[kind].adapter_id,
      endpoint_configured: Boolean(endpointUrl),
      endpoint_url: endpointUrl,
      recognition_url: recognitionUrl,
      recognition_configured: Boolean(endpointUrl && trustedFingerprints.length &&
        (env.GMM_DOOR_RECOGNITION_EVIDENCE_JSON || env[recognitionEnvName(kind)])),
      trusted_fingerprint_count: trustedFingerprints.length,
      missing_env: Object.freeze(missing),
      authentication: 'dynamic_workload_identity_no_static_keys',
      static_credentials_required: false,
    });
  }
  return Object.freeze(out);
}

export function verifyEndpointRecognition(kind, envelope, {
  env = {}, trustedFingerprints = parseTrustedFingerprints(env), clock,
} = {}) {
  const k = normalizeDestinationKind(kind);
  if (!EXTERNAL_DESTINATION_KINDS.includes(k)) return null;
  const config = endpointRecognitionConfig(env)[k];
  if (!config.endpoint_configured) return null;
  const p = verifyBoundEvidence(envelope, {
    audience: EVIDENCE_AUDIENCES.doorRecognition, trustedFingerprints,
    destinationKind: k, clock });
  if (!p || normalizeDestinationKind(p.destination_kind) !== k ||
      p.recognized !== true || !str(p.recognition_reference) ||
      p.adapter_id !== config.adapter_id ||
      !Array.isArray(p.capabilities) || !p.capabilities.includes('deliver') ||
      httpsUrl(p.endpoint_url) !== config.endpoint_url) return null;
  return Object.freeze({
    destinationKind: k, adapterId: config.adapter_id,
    recognitionReference: p.recognition_reference,
    endpointUrl: config.endpoint_url,
    signerFingerprint: p.signer_fingerprint,
  });
}

export async function fetchEndpointRecognition(kind, {
  env = {}, fetchImpl = globalThis.fetch,
  identity = createDynamicWorkloadIdentity(), clock,
} = {}) {
  const k = normalizeDestinationKind(kind);
  const config = endpointRecognitionConfig(env)[k];
  if (!config?.endpoint_configured || !config.recognition_url ||
      config.trusted_fingerprint_count === 0) {
    throw new Error(`${String(k || 'destination').toUpperCase()}_ENDPOINT_RECOGNITION_NOT_CONFIGURED`);
  }
  const payload = JSON.stringify({
    destination_kind: k, adapter_id: config.adapter_id,
    endpoint_url: config.endpoint_url,
  });
  const a = identity.signAssertion({ destinationKind: k, payload });
  const res = await fetchImpl(config.recognition_url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GMM-Assertion': a.assertion,
      'X-GMM-Workload-Public-Key': a.publicKey,
      'X-GMM-Workload-Fingerprint': a.fingerprint,
      'X-GMM-Destination-Kind': k,
      'X-GMM-Adapter-Id': config.adapter_id,
    },
    body: payload,
  });
  const j = await res.json().catch(() => null);
  if (!res?.ok) throw new Error(`${k.toUpperCase()}_ENDPOINT_RECOGNITION_HTTP_${res?.status ?? 'UNKNOWN'}`);
  const verified = verifyEndpointRecognition(k, j, { env, clock });
  if (!verified) throw new Error(`${k.toUpperCase()}_ENDPOINT_RECOGNITION_UNBOUND`);
  return verified;
}
