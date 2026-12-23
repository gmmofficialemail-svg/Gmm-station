/**
 * Architecture 03 — No Static Keys (Superwoman, 31 architectures).
 *
 *
 * GMM-side door authentication therefore uses a dynamic workload
 * identity: an ephemeral Ed25519 keypair generated in memory for
 * this workload instance, never stored, never configured by Lilith,
 * rotated on restart/rotation. Each delivery-door call carries a
 * short-lived signed assertion binding audience, destination kind,
 * transfer/idempotency and a hash of the exact payload. The public
 * key + fingerprint travel with the assertion; the gateway trusts
 * only fingerprints registered through GMM's own control plane
 * (non-secret identity registration, not a credential Lilith sets).
 *
 * This removes static credential requirements from GMM's side of
 * every door. It does not fabricate outside recognition: a door is
 * activated only when the destination network/partner recognizes
 * GMM and returns bound delivery evidence.
 */
import {
  createHash, generateKeyPairSync, randomUUID, sign, verify,
} from 'node:crypto';

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => Buffer.from(String(s), 'base64url');
export const NO_STATIC_KEYS_ARCHITECTURE = 3;
export const ASSERTION_TTL_SECONDS = 60;

export function payloadHash(payload) {
  return createHash('sha256').update(String(payload)).digest('hex');
}
export function publicKeyFingerprint(publicKeySpkiBase64url) {
  return createHash('sha256')
    .update(fromB64url(publicKeySpkiBase64url)).digest('hex');
}

export function createDynamicWorkloadIdentity({
  issuer = 'gmm-superwoman-workload',
  clock = () => Date.now(),
  ttlSeconds = ASSERTION_TTL_SECONDS,
} = {}) {
  let pair = generateKeyPairSync('ed25519');
  const identity = {
    architecture: NO_STATIC_KEYS_ARCHITECTURE,
    mode: 'dynamic_workload_identity_no_static_keys',
    staticCredentialsRequired: false,
    get publicKey() {
      return b64url(pair.publicKey.export({ type: 'spki', format: 'der' }));
    },
    get fingerprint() { return publicKeyFingerprint(this.publicKey); },
    rotate() { pair = generateKeyPairSync('ed25519'); return this.fingerprint; },
    signAssertion({ audience, destinationKind, transferId,
      idempotencyKey, payload } = {}) {
      const now = Math.floor(clock() / 1000);
      const claims = {
        iss: issuer, aud: audience ?? 'gmm-delivery-gateway',
        sub: 'superwoman-workload', iat: now, exp: now + ttlSeconds,
        jti: randomUUID(), architecture: NO_STATIC_KEYS_ARCHITECTURE,
        destination_kind: destinationKind ?? null,
        transfer_id: transferId ?? null,
        idempotency_key: idempotencyKey ?? null,
        payload_sha256: payload == null ? null : payloadHash(payload),
      };
      const encoded = b64url(JSON.stringify(claims));
      const signature = b64url(sign(null, Buffer.from(encoded), pair.privateKey));
      return Object.freeze({
        assertion: `${encoded}.${signature}`,
        publicKey: this.publicKey, fingerprint: this.fingerprint, claims,
      });
    },
  };
  return Object.freeze(identity);
}

export function verifyDynamicAssertion({
  assertion, publicKey, trustedFingerprints = [],
  audience = 'gmm-delivery-gateway', destinationKind,
  transferId, idempotencyKey, payload, clock = () => Date.now(),
} = {}) {
  try {
    if (typeof assertion !== 'string' || typeof publicKey !== 'string') return null;
    const fingerprint = publicKeyFingerprint(publicKey);
    const trusted = new Set(trustedFingerprints);
    if (trusted.size === 0 || !trusted.has(fingerprint)) return null;
    const [encoded, signature, extra] = assertion.split('.');
    if (!encoded || !signature || extra) return null;
    const key = { key: fromB64url(publicKey), format: 'der', type: 'spki' };
    if (!verify(null, Buffer.from(encoded), key, fromB64url(signature))) return null;
    const claims = JSON.parse(fromB64url(encoded).toString('utf8'));
    const now = Math.floor(clock() / 1000);
    if (claims.aud !== audience || claims.architecture !== NO_STATIC_KEYS_ARCHITECTURE) return null;
    if (!Number.isSafeInteger(claims.exp) || claims.exp < now) return null;
    if (!Number.isSafeInteger(claims.iat) || claims.iat > now + 30) return null;
    if (destinationKind && claims.destination_kind !== destinationKind) return null;
    if (transferId && claims.transfer_id !== transferId) return null;
    if (idempotencyKey && claims.idempotency_key !== idempotencyKey) return null;
    if (payload != null && claims.payload_sha256 !== payloadHash(payload)) return null;
    return Object.freeze({ ...claims, fingerprint });
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Architecture 03 as a capability performed inside GMM (2026-12-23 audit):
// where an owned capability source (PayPal business account, Increase)
// requires a client secret / API key at its own API boundary, GMM never
// holds that as a long-lived static env value. Instead the machine:
//   1. proves itself with its dynamic workload identity (above),
//   2. retrieves a SHORT-LIVED credential from a secret-retrieval endpoint
//      named only by env NAMES (endpoint + identity reference),
//   3. caches it in memory only until shortly before expiry, then rotates
//      (re-retrieves; workload keypair rotation clears every cache), and
//   4. REJECTS configuration that presents a static credential env value.
// Credential values are never returned in reports, never logged, and never
// exposed through inspect(). Only env NAMES and expiry metadata are shown.
// ---------------------------------------------------------------------------

export const STATIC_CREDENTIAL_ENV_NAMES = Object.freeze([
  'PAYPAL_CLIENT_SECRET', 'INCREASE_API_KEY', 'RAIL_API_KEY', 'GMM_API_KEY',
  'PAYMENT_PROCESSOR_API_KEY', 'CARD_API_KEY', 'ISSUER_API_KEY',
  'PROCESSOR_API_KEY', 'STRIPE_SECRET_KEY', 'GMM_STATIC_API_KEY',
]);

export const SECRET_RETRIEVAL_ENV_REQUIREMENTS = Object.freeze([
  { name: 'GMM_SECRET_RETRIEVAL_ENDPOINT', external: 'HTTPS endpoint of the secret-retrieval service that releases short-lived source credentials only to GMM\'s workload identity. Endpoint name only; no credential value.' },
  { name: 'GMM_SECRET_RETRIEVAL_IDENTITY', external: 'Workload-identity reference registered with the secret-retrieval service for this GMM station. Identity reference only; the private key is ephemeral in memory and never configured.' },
]);

const presentName = (env, name) => typeof env?.[name] === 'string' && env[name].trim().length > 0;

/** Names only — values are never read into any report. */
export function staticCredentialEnvNamesPresent(env = {}) {
  return Object.freeze(STATIC_CREDENTIAL_ENV_NAMES.filter(n => presentName(env, n)));
}

export function validateNoStaticKeysConfig(env = {}) {
  const forbidden = staticCredentialEnvNamesPresent(env);
  const missing = SECRET_RETRIEVAL_ENV_REQUIREMENTS.map(r => r.name)
    .filter(n => !presentName(env, n));
  const invalid = [];
  if (presentName(env, 'GMM_SECRET_RETRIEVAL_ENDPOINT')) {
    try {
      if (new URL(env.GMM_SECRET_RETRIEVAL_ENDPOINT).protocol !== 'https:') {
        invalid.push('GMM_SECRET_RETRIEVAL_ENDPOINT_MUST_USE_HTTPS');
      }
    } catch { invalid.push('GMM_SECRET_RETRIEVAL_ENDPOINT_INVALID_URL'); }
  }
  return Object.freeze({
    architecture: '03',
    capability: 'dynamic_workload_identity_short_lived_credential_sessions_no_static_keys',
    performed_inside_gmm: true,
    configured: missing.length === 0 && invalid.length === 0 && forbidden.length === 0,
    missing_env_names: Object.freeze(missing),
    invalid: Object.freeze(invalid),
    forbidden_static_credentials_present: forbidden,
    static_credentials_required: false,
    values_exposed: false,
  });
}

export const MAX_CREDENTIAL_TTL_SECONDS = 900; // 15 minutes, hard cap

/**
 * Short-lived credential session. The retrieval endpoint is called with a
 * dynamic workload assertion; it returns a credential payload plus expiry.
 * Payload shapes: PayPal { client_id, client_secret }, Increase { api_key },
 * or generic { value }. The payload lives only in this in-memory cache.
 */
export class WorkloadSecretSession {
  constructor({ env = {}, fetchImpl = globalThis.fetch, identity = null,
    clock = () => Date.now(), maxTtlSeconds = MAX_CREDENTIAL_TTL_SECONDS } = {}) {
    const config = validateNoStaticKeysConfig(env);
    if (config.forbidden_static_credentials_present.length) {
      const e = new Error('STATIC_CREDENTIAL_CONFIG_FORBIDDEN'); e.details = config; throw e;
    }
    if (!config.configured) {
      const e = new Error('SECRET_RETRIEVAL_NOT_CONFIGURED'); e.details = config; throw e;
    }
    if (typeof fetchImpl !== 'function') throw new Error('SECRET_RETRIEVAL_FETCH_REQUIRED');
    this.env = env; this.fetchImpl = fetchImpl; this.clock = clock;
    this.identity = identity ?? createDynamicWorkloadIdentity({ clock });
    this.maxTtlSeconds = Math.min(maxTtlSeconds, MAX_CREDENTIAL_TTL_SECONDS);
    this.cache = new Map(); // source|credentialRef|audience -> {payload, expiresAt, rotationId}
    this.retrievals = 0;
  }

  /** Rotate workload identity and drop every cached credential (03). */
  rotate() {
    this.cache.clear();
    return this.identity.rotate();
  }

  async getSourceCredential({ source, credentialRef, audience } = {}) {
    if (!source || !credentialRef) throw new Error('CREDENTIAL_SOURCE_AND_REF_REQUIRED');
    const aud = audience ?? `gmm-source:${source}`;
    const key = `${source}|${credentialRef}|${aud}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt - 30_000 > this.clock()) return cached.payload;
    const body = JSON.stringify({
      source, credential_ref: credentialRef, audience: aud,
      identity_ref: this.env.GMM_SECRET_RETRIEVAL_IDENTITY,
      requested_ttl_seconds: this.maxTtlSeconds,
    });
    const signed = this.identity.signAssertion({
      audience: 'gmm-secret-retrieval', destinationKind: source,
      transferId: credentialRef, idempotencyKey: null, payload: body,
    });
    const res = await this.fetchImpl(this.env.GMM_SECRET_RETRIEVAL_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gmm-workload-assertion': signed.assertion,
        'x-gmm-workload-public-key': signed.publicKey,
        'x-gmm-workload-fingerprint': signed.fingerprint,
      },
      body,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      throw new Error(`SECRET_RETRIEVAL_HTTP_${res.status}`);
    }
    const payload = data.credential ?? data.payload ?? data.value ?? null;
    if (!payload || (typeof payload !== 'string' && typeof payload !== 'object')) {
      throw new Error('SECRET_RETRIEVAL_CREDENTIAL_MISSING');
    }
    const ttlSeconds = Number.isFinite(data.expires_in) ? data.expires_in
      : (data.expires_at ? Math.floor((Date.parse(data.expires_at) - this.clock()) / 1000) : NaN);
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new Error('SECRET_RETRIEVAL_EXPIRY_REQUIRED');
    }
    if (ttlSeconds > this.maxTtlSeconds) {
      // A long-lived credential is a static key by another name: refuse it.
      throw new Error('SECRET_RETRIEVAL_CREDENTIAL_TOO_LONG_LIVED');
    }
    const entry = {
      payload, expiresAt: this.clock() + ttlSeconds * 1000,
      rotationId: data.rotation_id ?? null, ttlSeconds,
    };
    this.cache.set(key, entry);
    this.retrievals += 1;
    return payload;
  }

  /** Report: names/expiry metadata only. Values can never appear here. */
  inspect() {
    return Object.freeze({
      architecture: '03',
      capability: 'dynamic_workload_identity_short_lived_credential_sessions_no_static_keys',
      performed_inside_gmm: true,
      workload_fingerprint: this.identity.fingerprint,
      static_credentials_required: false,
      cached_credentials: this.cache.size,
      retrievals: this.retrievals,
      max_ttl_seconds: this.maxTtlSeconds,
      values_exposed: false,
    });
  }
}

export function noStaticKeysReport(env = {}) {
  return Object.freeze({
    ...validateNoStaticKeysConfig(env),
    session: 'WorkloadSecretSession: workload-assertion-authenticated retrieval, in-memory cache, expiry-capped, rotation clears cache',
    owner_authentication: 'superwoman-auth.js owner sessions inside GMM (preserved)',
    secure_sessions: 'short_lived_tokens_only',
  });
}
