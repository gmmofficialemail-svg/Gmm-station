/**
 * Architecture 03 — No Static Keys (Superwoman, 31 architectures).
 *
 * Lilith: "No static keys architecture I don't need any credentials"
 * and "My architectures gives me the capabilities to do that."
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
