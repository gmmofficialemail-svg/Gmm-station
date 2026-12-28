import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { createDynamicWorkloadIdentity } from './no-static-keys.js';
import { validProviderReference, DISPATCH_TIMEOUT_MS } from './dispatch-status.js';
import { withAbortTimeout } from './abort-timeout.js';

const envName = kind => `GMM_DESTINATION_${kind.toUpperCase()}_URL`;
const statusEnvName = kind => `GMM_DESTINATION_${kind.toUpperCase()}_STATUS_URL`;
/**
 * Destination adapters (destinations only). Naming a destination
 * wires no third party, no payment processor, and no static keys.
 * Rails: GMM -> Superwoman -> Welcome (external bank in pathway
 * out) -> destination.
 *
 * Honest states: an adapter is `configured` only when its public
 * HTTPS endpoint is explicitly configured
 * (GMM_DESTINATION_<KIND>_URL). There is no hardcoded default
 * endpoint and no self-loop to GMM's own API presented as an
 * outside destination. `recognized`/`activated` are always false
 * here — recognition exists only on bound evidence verified by
 * the recognition registry, never from adapter code or env.
 * An adapter never authorizes; Superwoman authorizes.
 */
export const defaultDestinationUrl = () => null;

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
    const url = httpsUrl(env[envName(kind)]);
    const statusUrl = httpsUrl(env[statusEnvName(kind)]);
    out[kind] = Object.freeze({
      destination_kind: kind,
      adapter_id: `gmm-${kind}-adapter`,
      configured: Boolean(url),
      recognized: false,
      activated: false,
      recognition_status: 'not_recognized',
      evidence_state: 'represented_not_externally_verified',
      url,
      status_url: statusUrl,
      missing_env: Object.freeze(url ? [] : [envName(kind)]),
      missing: Object.freeze([
        ...(url ? [] : [`${kind}_destination_endpoint_not_configured`]),
        `${kind}_outside_recognition_evidence_missing`,
      ]),
      authentication: 'dynamic_workload_identity_no_static_keys',
      static_credentials_required: false,
      rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
      money_route: 'gmm_superwoman_welcome_to_destination',
      welcome_in_path: true,
      destination_only: true,
      third_party_wired: false,
      authorized: false,
    });
  }
  return Object.freeze(out);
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
      recognized: false,
      activated: false,
      missingEnv: c.missing_env,
      async submit({ transferId, idempotencyKey, amountMinor, currency = 'USD',
        destinationKind, recipientReference, destinationLast4 = null, destination = null, sourceAccountId = null } = {}) {
        if (normalizeDestinationKind(destinationKind) !== kind || !transferId ||
          !idempotencyKey || !recipientReference ||
          !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_BINDING_INVALID`);
        }
        if (!c.configured || !c.url) {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_NOT_CONFIGURED`);
        }
        const payload = JSON.stringify({
          transfer_id: transferId,
          idempotency_key: idempotencyKey,
          amount_minor: amountMinor,
          currency,
          destination_kind: kind,
          recipient_reference: recipientReference,
          destination_last4: destinationLast4,
          destination,
          source_account_id: sourceAccountId,
          source_institution: 'GMM', authorized: false,
          authorization: 'superwoman_authorizes_adapter_never_authorizes',
          rails: ['gmm', 'superwoman', 'welcome'],
          money_route: 'gmm_superwoman_welcome_to_destination',
          welcome_in_path: true,
          destination_only: true,
          adapter_id: c.adapter_id,
          endpoint_status: `gmm_superwoman_welcome_to_${kind}`,
        });
        const res = await withAbortTimeout(DISPATCH_TIMEOUT_MS, signal => fetchImpl(c.url, {
          method: 'POST', signal,
          headers: { ...headers(payload, transferId, idempotencyKey), 'Idempotency-Key': idempotencyKey },
          body: payload,
        }));
        const j = await res.json().catch(() => null);
        if (!res?.ok) throw new Error(`${kind.toUpperCase()}_ADAPTER_HTTP_${res?.status ?? 'UNKNOWN'}`);
        const providerReference = validProviderReference(j?.provider_reference ?? j?.providerReference ?? j?.reference ?? j?.external_reference);
        const bad=(a,b)=>a!=null&&a!==b;
        if (bad(j?.transfer_id ?? j?.transferId, transferId) || bad(j?.amount_minor ?? j?.amountMinor, amountMinor) || bad(j?.recipient_reference ?? j?.recipientReference, recipientReference)) throw new Error(`${kind.toUpperCase()}_ADAPTER_UNBOUND_CONFIRMATION`);
        return Object.freeze({ providerReference, transferId, amountMinor, currency: 'USD', destinationKind: kind, recipientReference, evidenceId: String(j?.evidence_id ?? j?.evidenceId ?? providerReference ?? transferId), status: String(j?.status ?? j?.state ?? 'failed').toLowerCase() });
      },
      async status(providerReference, expected = {}) {
        if (!providerReference || !expected.transferId ||
          !Number.isSafeInteger(expected.amountMinor) || !expected.recipientReference) {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_STATUS_BINDING_INVALID`);
        }
        if (!c.configured || !c.url) {
          throw new Error(`${kind.toUpperCase()}_ADAPTER_NOT_CONFIGURED`);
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
        const res = await withAbortTimeout(DISPATCH_TIMEOUT_MS, signal => fetchImpl(url, {
          method: 'GET', signal,
          headers: {
            ...headers(payload, expected.transferId, null),
            'X-GMM-Transfer-Id': expected.transferId,
          },
        }));
        const j = await res.json().catch(() => null);
        if (!res?.ok) throw new Error(`${kind.toUpperCase()}_ADAPTER_STATUS_HTTP_${res?.status ?? 'UNKNOWN'}`);
        return Object.freeze({ providerReference, transferId: expected.transferId, amountMinor: expected.amountMinor, currency: 'USD', destinationKind: kind, recipientReference: expected.recipientReference, evidenceId: String(j?.evidence_id ?? j?.evidenceId ?? providerReference), status: String(j?.status ?? j?.state ?? 'failed').toLowerCase() });
      },
    });
  }
  return Object.freeze(adapters);
}
