import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { createDynamicWorkloadIdentity } from './no-static-keys.js';

const envName = kind => `GMM_DESTINATION_${kind.toUpperCase()}_URL`;
const statusEnvName = kind => `GMM_DESTINATION_${kind.toUpperCase()}_STATUS_URL`;
// Direct GMM-account delivery endpoints are configured in code;
// Welcome is not a hop/gate. Env values only override, never gate a send.
export const GMM_API_BASE_URL = 'https://superwoman-gmm-api.onrender.com';
export const defaultDestinationUrl = kind => `${GMM_API_BASE_URL}/v1/gmm/destinations/${kind}/deliver`;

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

export function destinationAdapterConfig(env = {}) {
  const out = {};
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const url = httpsUrl(env[envName(kind)]) ?? defaultDestinationUrl(kind);
    const statusUrl = httpsUrl(env[statusEnvName(kind)]);
    out[kind] = Object.freeze({
      destination_kind: kind,
      adapter_id: `gmm-${kind}-adapter`,
      configured: true,
      url,
      status_url: statusUrl,
      missing_env: [],
      authentication: 'dynamic_workload_identity_no_static_keys',
      static_credentials_required: false,
      money_route: 'gmm_account_to_destination',
      welcome_in_path: false,
      authorized: true,
    });
  }
  return Object.freeze(out);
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
    providerReference,
    transferId: expected.transferId,
    amountMinor: expected.amountMinor,
    currency: 'USD',
    destinationKind: expected.kind,
    recipientReference: expected.recipientReference,
    evidenceId: String(j.evidence_id ?? j.evidenceId ?? providerReference),
    status: String(j.status ?? 'accepted').toLowerCase(),
  });
}

export function buildDestinationAdapters(env = {}, {
  fetchImpl = globalThis.fetch,
  identity = createDynamicWorkloadIdentity(),
} = {}) {
  const config = destinationAdapterConfig(env);
  const adapters = {};
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const c = config[kind];
    const headers = (payload, transferId, idempotencyKey) => {
      const a = identity.signAssertion({ destinationKind: kind, transferId, idempotencyKey, payload });
      return {
        'Content-Type': 'application/json',
        'X-GMM-Assertion': a.assertion,
        'X-GMM-Workload-Public-Key': a.publicKey,
        'X-GMM-Workload-Fingerprint': a.fingerprint,
        'X-GMM-Destination-Kind': kind,
        'X-GMM-Adapter-Id': c.adapter_id,
      };
    };
    adapters[kind] = Object.freeze({
      adapterId: c.adapter_id,
      destinationKind: kind,
      configured: c.configured,
      missingEnv: c.missing_env,
      async submit({ transferId, idempotencyKey, amountMinor, currency = 'USD',
        destinationKind, recipientReference, destinationLast4 = null, sourceAccountId = null } = {}) {
        if (normalizeDestinationKind(destinationKind) !== kind || !transferId ||
          !idempotencyKey || !recipientReference ||
          !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_BINDING_INVALID`);
        }
        const payload = JSON.stringify({
          transfer_id: transferId,
          idempotency_key: idempotencyKey,
          amount_minor: amountMinor,
          currency,
          destination_kind: kind,
          recipient_reference: recipientReference,
          destination_last4: destinationLast4,
          source_account_id: sourceAccountId,
          source_institution: 'GMM', authorized: true,
          money_route: 'gmm_account_to_destination',
          welcome_in_path: false,
          adapter_id: c.adapter_id,
          endpoint_status: `direct_gmm_to_${kind}`,
        });
        const res = await fetchImpl(c.url, {
          method: 'POST',
          headers: { ...headers(payload, transferId, idempotencyKey), 'Idempotency-Key': idempotencyKey },
          body: payload,
        });
        const j = await res.json().catch(() => null);
        if (!res?.ok) throw new Error(`${kind.toUpperCase()}_ADAPTER_HTTP_${res?.status ?? 'UNKNOWN'}`);
        const evidence = bound(j, { transferId, amountMinor, recipientReference, kind });
        if (!evidence) throw new Error(`${kind.toUpperCase()}_ADAPTER_UNBOUND_CONFIRMATION`);
        return evidence;
      },
      async status(providerReference, expected = {}) {
        if (!providerReference || !expected.transferId ||
          !Number.isSafeInteger(expected.amountMinor) || !expected.recipientReference) {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_STATUS_BINDING_INVALID`);
        }
        const base = c.status_url ?? (c.url
          ? `${c.url.replace(/\/$/, '').replace(/\/deliver$/, '')}/status/${encodeURIComponent(providerReference)}`
          : null);
        const url = base.includes('{reference}')
          ? base.replace('{reference}', encodeURIComponent(providerReference)) : base;
        if (!httpsUrl(url)) throw new Error(`${kind.toUpperCase()}_ADAPTER_STATUS_URL_INVALID`);
        const payload = JSON.stringify({
          provider_reference: providerReference,
          transfer_id: expected.transferId,
          amount_minor: expected.amountMinor,
          currency: 'USD',
          destination_kind: kind,
          recipient_reference: expected.recipientReference,
          adapter_id: c.adapter_id,
        });
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: {
            ...headers(payload, expected.transferId, null),
            'X-GMM-Transfer-Id': expected.transferId,
          },
        });
        const j = await res.json().catch(() => null);
        if (!res?.ok) throw new Error(`${kind.toUpperCase()}_ADAPTER_STATUS_HTTP_${res?.status ?? 'UNKNOWN'}`);
        const evidence = bound(j, {
          transferId: expected.transferId,
          amountMinor: expected.amountMinor,
          recipientReference: expected.recipientReference,
          kind,
        });
        if (!evidence || evidence.providerReference !== providerReference) {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_UNBOUND_STATUS`);
        }
        return evidence;
      },
    });
  }
  return Object.freeze(adapters);
}
