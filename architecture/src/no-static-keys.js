/**
 * Architecture 03 — No Static Keys (Superwoman, 31 architectures).
 *
 * Lilith's rule: no third parties, no static keys, no payment processor.
 * Welcome is her external bank; recipient destinations are destinations
 * only. Nothing in this module retrieves, releases, caches, or accepts a
 * credential for an outside company, and there is no secret-retrieval
 * endpoint. The former retrieval service/session exports remain only as
 * fail-closed compatibility stubs so stale callers get a clear refusal
 * instead of a credential.
 *
 * GMM-side authentication uses a dynamic workload identity: an ephemeral
 * Ed25519 keypair generated in memory for this workload instance, never
 * stored and never configured by Lilith. Each call carries a short-lived
 * signed assertion binding issuer, subject, audience, destination kind,
 * transfer/idempotency and a hash of the exact payload. The public key +
 * fingerprint travel with the assertion; a verifier trusts only
 * fingerprints registered through GMM's own control plane (non-secret
 * public-key registration, not a credential). Rotation deregisters the
 * old fingerprint; deregistration is explicit and immediate.
 */
import {
  createHash, generateKeyPairSync, randomUUID, sign, verify,
} from 'node:crypto';

const b64url = buf => Buffer.from(buf).toString('base64url');
const fromB64url = s => Buffer.from(String(s), 'base64url');
export const NO_STATIC_KEYS_ARCHITECTURE = 3;
export const ASSERTION_TTL_SECONDS = 60;
/** Hard cap: an assertion living longer than this is refused, whoever signed it. */
export const ASSERTION_MAX_TTL_SECONDS = 120;
export const WORKLOAD_ISSUER = 'gmm-superwoman-workload';
export const WORKLOAD_SUBJECT = 'superwoman-workload';
const CLOCK_SKEW_SECONDS = 30;
const FINGERPRINT = /^[0-9a-f]{64}$/;

export function payloadHash(payload) {
  return createHash('sha256').update(String(payload)).digest('hex');
}
export function publicKeyFingerprint(publicKeySpkiBase64url) {
  return createHash('sha256')
    .update(fromB64url(publicKeySpkiBase64url)).digest('hex');
}

/** Fingerprints of GMM workload identities trusted in this process. */
const trustedWorkloadFingerprints = new Set();
export function registerGmmWorkloadFingerprint(fingerprint) {
  if (typeof fingerprint === 'string' && FINGERPRINT.test(fingerprint)) {
    trustedWorkloadFingerprints.add(fingerprint);
  }
  return fingerprint;
}
export function deregisterGmmWorkloadFingerprint(fingerprint) {
  return trustedWorkloadFingerprints.delete(fingerprint);
}
export function trustedGmmWorkloadFingerprints(env = {}) {
  // Public fingerprints only (non-secret). The old secret-retrieval name is
  // deliberately not read: retrieval no longer exists.
  const named = String(env.GMM_WORKLOAD_TRUSTED_FINGERPRINTS || '')
    .split(',').map(x => x.trim().toLowerCase()).filter(x => FINGERPRINT.test(x));
  return Object.freeze([...new Set([...trustedWorkloadFingerprints, ...named])]);
}

/**
 * Single-use jti replay cache. One cache per verifier surface (gateway,
 * destination endpoints, evidence verifier): pass it to
 * verifyDynamicAssertion and a jti is consumed only on a fully successful
 * verification, so a failed/binding-mismatched attempt cannot burn a
 * legitimate assertion, and a replayed assertion is refused. Entries are
 * pruned once the assertion they came from has expired.
 */
export function createAssertionReplayCache() {
  const seen = new Map(); // `${fingerprint}:${jti}` -> exp (seconds)
  return Object.freeze({
    consume({ fingerprint, jti, exp, now }) {
      for (const [key, expiry] of seen) if (expiry <= now) seen.delete(key);
      const key = `${fingerprint}:${jti}`;
      if (seen.has(key)) return false;
      seen.set(key, exp);
      return true;
    },
    get size() { return seen.size; },
  });
}

export function createDynamicWorkloadIdentity({
  issuer = WORKLOAD_ISSUER,
  subject = WORKLOAD_SUBJECT,
  clock = () => Date.now(),
  ttlSeconds = ASSERTION_TTL_SECONDS,
} = {}) {
  if (issuer !== WORKLOAD_ISSUER || subject !== WORKLOAD_SUBJECT) {
    throw new Error('GMM_WORKLOAD_ISSUER_SUBJECT_FIXED');
  }
  const ttl = Math.min(
    Math.max(1, Math.floor(ttlSeconds) || ASSERTION_TTL_SECONDS),
    ASSERTION_MAX_TTL_SECONDS);
  let pair = generateKeyPairSync('ed25519');
  const identity = {
    architecture: NO_STATIC_KEYS_ARCHITECTURE,
    mode: 'dynamic_workload_identity_no_static_keys',
    staticCredentialsRequired: false,
    issuer, subject, ttlSeconds: ttl,
    get publicKey() {
      return b64url(pair.publicKey.export({ type: 'spki', format: 'der' }));
    },
    get fingerprint() { return publicKeyFingerprint(this.publicKey); },
    register() { return registerGmmWorkloadFingerprint(this.fingerprint); },
    deregister() { return deregisterGmmWorkloadFingerprint(this.fingerprint); },
    rotate() {
      // Rotation deregisters the old fingerprint immediately; the new one
      // is registered only if the old one was trusted, so rotating an
      // untrusted/stranger identity never grants it trust.
      const wasTrusted = deregisterGmmWorkloadFingerprint(this.fingerprint);
      pair = generateKeyPairSync('ed25519');
      if (wasTrusted) registerGmmWorkloadFingerprint(this.fingerprint);
      return this.fingerprint;
    },
    signAssertion({ audience, destinationKind, transferId,
      idempotencyKey, payload } = {}) {
      const now = Math.floor(clock() / 1000);
      const claims = {
        iss: issuer, aud: audience ?? 'gmm-delivery-gateway',
        sub: subject, iat: now, exp: now + ttl,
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
  issuer = WORKLOAD_ISSUER, subject = WORKLOAD_SUBJECT,
  replayCache = null,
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
    if (claims.iss !== issuer || claims.sub !== subject) return null;
    if (claims.aud !== audience || claims.architecture !== NO_STATIC_KEYS_ARCHITECTURE) return null;
    if (typeof claims.jti !== 'string' || claims.jti.length < 8 || claims.jti.length > 128) return null;
    if (!Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)) return null;
    if (claims.exp <= now || claims.iat > now + CLOCK_SKEW_SECONDS) return null;
    if (claims.exp - claims.iat <= 0
        || claims.exp - claims.iat > ASSERTION_MAX_TTL_SECONDS) return null;
    if (destinationKind && claims.destination_kind !== destinationKind) return null;
    if (transferId && claims.transfer_id !== transferId) return null;
    if (idempotencyKey && claims.idempotency_key !== idempotencyKey) return null;
    if (payload != null && claims.payload_sha256 !== payloadHash(payload)) return null;
    // Replay check last: only a fully valid assertion consumes its jti.
    if (replayCache && !replayCache.consume({
      fingerprint, jti: claims.jti, exp: claims.exp, now })) return null;
    return Object.freeze({ ...claims, fingerprint });
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// Forbidden configuration: third-party names and static credentials.
// Presence of any of these fails closed. Names only are ever reported;
// values are never read into a report. Internal GMM infrastructure names
// that are not third-party credentials (DATABASE_URL, owner PIN hash,
// state encryption) are not this module's business and are not listed.
// ---------------------------------------------------------------------------
export const STATIC_CREDENTIAL_ENV_NAMES = Object.freeze([
  'GMM_WORKLOAD_IDENTITY', 'RAIL_WORKLOAD_IDENTITY',
  'GMM_SECRET_RETRIEVAL_ENDPOINT', 'GMM_SECRET_RETRIEVAL_IDENTITY',
  'GMM_SECRET_RETRIEVAL_TRUSTED_FINGERPRINTS',
  'GMM_STATIC_API_KEY', 'GMM_API_KEY', 'RAIL_API_KEY',
  'PAYMENT_PROCESSOR_API_KEY', 'PROCESSOR_API_KEY', 'CARD_API_KEY',
  'ISSUER_API_KEY', 'STRIPE_SECRET_KEY',
  'GMM_GOOGLE_PAY_ISSUER_ID', 'GMM_ISSUER_AUTHORIZATION_REF',
]);

const FORBIDDEN_ENV_PATTERNS = Object.freeze([
  /^PAYPAL(_|$)/, /^INCREASE(_|$)/, /^UNIT(_|$)/, /^STRIPE(_|$)/,
  /^GMM_PAYPAL(_|$)/, /^GMM_INCREASE(_|$)/, /^GMM_UNIT(_|$)/,
  /^GMM_CARD_ISSUER(_|$)/, /^GMM_ISSUER(_|$)/,
  /^GMM_PROCESSOR(_|$)/, /^GMM_SPONSOR(_|$)/, /^GMM_CUSTODIAL_BANK(_|$)/,
  /_API_KEY$/, /_CLIENT_SECRET$/, /_BEARER_TOKEN$/, /_SIGNING_KEY$/,
  /_PRIVATE_KEY(_PEM|_PATH)?$/, /SECRET_RETRIEVAL/,
  /^GMM_.*_WEBHOOK_SECRET(_\d+)?$/,
]);

const presentName = (env, name) => typeof env?.[name] === 'string' && env[name].trim().length > 0;

/** Names only — values are never read into any report. */
export function staticCredentialEnvNamesPresent(env = {}) {
  const names = Object.keys(env ?? {}).filter(n => presentName(env, n)
    && (STATIC_CREDENTIAL_ENV_NAMES.includes(n)
      || FORBIDDEN_ENV_PATTERNS.some(p => p.test(n))));
  return Object.freeze([...new Set(names)].sort());
}

export function validateNoStaticKeysConfig(env = {}) {
  const forbidden = staticCredentialEnvNamesPresent(env);
  return Object.freeze({
    architecture: '03',
    capability: 'dynamic_workload_identity_no_static_keys_no_third_parties',
    performed_inside_gmm: true,
    external_bank: 'welcome',
    destinations_only: true,
    third_parties: Object.freeze([]),
    payment_processor: false,
    secret_retrieval: false,
    // No env name configures architecture 03. It is configured exactly when
    // no forbidden third-party/static-credential name is present.
    configured: forbidden.length === 0,
    missing_env_names: Object.freeze([]),
    invalid: Object.freeze(forbidden.map(n => `STATIC_CREDENTIAL_FORBIDDEN:${n}`)),
    forbidden_static_credentials_present: forbidden,
    static_credentials_required: false,
    assertion_max_ttl_seconds: ASSERTION_MAX_TTL_SECONDS,
    values_exposed: false,
  });
}

export function noStaticKeysReport(env = {}) {
  return Object.freeze({
    ...validateNoStaticKeysConfig(env),
    identity: 'ephemeral_ed25519_workload_identity_registered_fingerprint_only',
    replay_protection: 'single_use_jti_via_createAssertionReplayCache_per_verifier',
    rotation: 'rotate_deregisters_old_fingerprint_immediately',
    owner_authentication: 'superwoman-auth.js owner sessions inside GMM (preserved)',
    secure_sessions: 'short_lived_tokens_only',
  });
}

// ---------------------------------------------------------------------------
// Removed secret retrieval: fail-closed compatibility stubs. These exist so
// stale imports (index.js, server.js route) refuse clearly instead of
// crashing or, worse, releasing a credential. They hold no credential,
// read no vault name, and make no network call.
// ---------------------------------------------------------------------------
export const SECRET_RETRIEVAL_ENV_REQUIREMENTS = Object.freeze([]);
export const CREDENTIAL_REFERENCE_MAP = Object.freeze({});
export const PAYPAL_CREDENTIAL_VAULT_ENV_NAMES = Object.freeze([]);
export const INTERNAL_SECRET_RETRIEVAL_PATH = '/internal/secret-retrieval';
export const INTERNAL_CREDENTIAL_TTL_SECONDS = 0;
export const MAX_CREDENTIAL_TTL_SECONDS = 0;
export const ARCHITECTURE_03_DEFAULTS = Object.freeze({});

export function resolveArchitecture03Env(env = {}) {
  return Object.freeze({ ...env });
}
export function isInternalSecretRetrievalEndpoint() { return false; }

export class InternalSecretRetrievalService {
  constructor() { this.removed = true; }
  rotate() { return 0; }
  inspect() {
    return Object.freeze({
      architecture: '03', removed: true,
      capability: 'secret_retrieval_removed_no_third_parties_no_static_keys',
      performed_inside_gmm: true, releases: 0, values_exposed: false,
    });
  }
  handle() {
    return Object.freeze({
      status: 410,
      body: Object.freeze({
        error: 'SECRET_RETRIEVAL_REMOVED_NO_THIRD_PARTIES_NO_STATIC_KEYS',
        values_exposed: false,
      }),
    });
  }
}
export function createInternalSecretRetrievalService(options = {}) {
  return new InternalSecretRetrievalService(options);
}

export class WorkloadSecretSession {
  constructor() {
    throw new Error('SECRET_RETRIEVAL_REMOVED_NO_THIRD_PARTIES_NO_STATIC_KEYS');
  }
}
