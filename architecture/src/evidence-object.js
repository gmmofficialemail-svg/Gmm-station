/**
 * GMM_EVIDENCE_OBJECT v1 (v31 copycatting batch).
 *
 * Model: GMM -> Welcome to Any and Everything Banking outside
 * recognition/third party -> destination. PayPal is a copycat capability
 * source only: no partnership, no payout/settlement authority.
 *
 * A typed evidence_reference string, an env ref, or self-attested
 * acceptance NEVER flips recognition, settlement, direct_ready, or
 * Only this signed object does: Ed25519 dynamic assertion
 * (architecture 03, no static keys) signed by Welcome to Any and
 * Everything Banking, the external approver, whose public-key
 * fingerprint is served at GET /v1/welcome/evidence-approver
 * (URL, not an allowlist; optional HTTPS override env
 * GMM_WELCOME_EVIDENCE_APPROVER_URL). No approver URL/key fails
 * closed: every gate stays pending.
 * Binding: gate, subject_id, amount_minor, account_last4, routing_last4,
 * settlement_kind, evidence_reference, expiry. Self-approval (approver
 * is the subject, GMM, Superwoman, Lilith, builder, owner/self/
 * internal) is rejected; Welcome is the external approver.
 * This mirrors the station server.js verifier field-for-field.
 */
export const GMM_ACCOUNT_MONEY_STATUS = Object.freeze({
  institution: "GMM", currency: "USD",
  currency_name: "United States Dollar",
  money_type: "REAL_FIAT_CURRENCY",
  account_type: "REAL_MONEY_ACCOUNT",
  balance_classification: "REAL_ACCOUNT_FUNDS",
  spendability: "SUBJECT_TO_ACCOUNT_AVAILABILITY",
  test_mode: false, simulated_balance: false,
  internal_ledger_only: false,
  requires_external_account_evidence: false
});
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';

export const EVIDENCE_OBJECT_TYPE = 'GMM_EVIDENCE_OBJECT';
export const EVIDENCE_OBJECT_VERSION = 1;
export const EVIDENCE_OBJECT_AUDIENCE = 'gmm-evidence-object-v1';
export const EVIDENCE_OBJECT_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const WELCOME_EVIDENCE_APPROVER_ID =
  'welcome-to-any-and-everything-banking';
export const WELCOME_EVIDENCE_APPROVER_PATH =
  '/v1/welcome/evidence-approver';
export const WELCOME_EVIDENCE_APPROVER_IDS = Object.freeze(new Set([
  WELCOME_EVIDENCE_APPROVER_ID, 'welcome',
  'welcome_to_any_and_everything_banking',
  'welcome to any and everything banking',
]));
export const EVIDENCE_SELF_APPROVERS = Object.freeze(new Set([
  'gmm', 'superwoman', 'lilith', 'self', 'owner', 'internal',
  'builder', 'gmm-superwoman', 'superwoman-gmm',
]));

const b64url = buf => Buffer.from(buf).toString('base64url');

export function welcomeEvidenceApproverUrl(env = {}) {
  const override = typeof env.GMM_WELCOME_EVIDENCE_APPROVER_URL ===
    'string' ? env.GMM_WELCOME_EVIDENCE_APPROVER_URL.trim() : '';
  if (override) return Object.freeze({ url: override,
    url_path: null, override: true,
    url_valid: /^https:\/\/[^\s]+$/.test(override) });
  return Object.freeze({
    url: 'https://gmm-station.onrender.com' +
      WELCOME_EVIDENCE_APPROVER_PATH,
    url_path: WELCOME_EVIDENCE_APPROVER_PATH,
    override: false, url_valid: true });
}

/** Fixed field order; assertion/public_key excluded (they sign this). */
export function evidenceObjectCanonical(o) {
  return JSON.stringify({
    object_type: o.object_type, version: o.version, gate: o.gate,
    subject_id: o.subject_id, amount_minor: o.amount_minor ?? null,
    currency: o.currency ?? null, account_last4: o.account_last4 ?? null,
    routing_last4: o.routing_last4 ?? null,
    evidence_reference: o.evidence_reference,
    settlement_kind: o.settlement_kind ?? null,
    approver_id: o.approver_id, issued_at: o.issued_at,
    expires_at: o.expires_at, event_id: o.event_id ?? null,
  });
}

export function evidenceObjectFingerprint(publicKeySpkiBase64url) {
  return createHash('sha256')
    .update(Buffer.from(String(publicKeySpkiBase64url), 'base64url'))
    .digest('hex');
}

/**
 * Sign an evidence object with an ephemeral Ed25519 dynamic identity.
 * For tests and Welcome's own signer; GMM/Superwoman/Lilith/builder
 * signing their own gates is self-approval and the verifier rejects
 * it by approver_id, and a fingerprint that does not match
 * Welcome's approver URL identity never verifies.
 */
export function signEvidenceObject(fields, {
  approverId, keyPair = generateKeyPairSync('ed25519'),
  clock = () => Date.now(), ttlMs = 60 * 60 * 1000,
} = {}) {
  const now = clock();
  const obj = {
    object_type: EVIDENCE_OBJECT_TYPE, version: EVIDENCE_OBJECT_VERSION,
    gate: fields.gate, subject_id: fields.subject_id,
    amount_minor: fields.amount_minor ?? null,
    currency: fields.currency ?? (fields.amount_minor != null ? 'USD' : null),
    account_last4: fields.account_last4 ?? null,
    routing_last4: fields.routing_last4 ?? null,
    evidence_reference: fields.evidence_reference,
    settlement_kind: fields.settlement_kind ?? null,
    approver_id: approverId,
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttlMs).toISOString(),
    event_id: fields.event_id ?? null,
  };
  const claims = {
    iss: 'gmm-evidence-approver', aud: EVIDENCE_OBJECT_AUDIENCE,
    sub: approverId, iat: Math.floor(now / 1000),
    exp: Math.floor((now + ttlMs) / 1000), jti: randomUUID(),
    architecture: 3, gate: obj.gate, subject_id: obj.subject_id,
    payload_sha256: createHash('sha256')
      .update(evidenceObjectCanonical(obj)).digest('hex'),
  };
  const encoded = b64url(JSON.stringify(claims));
  const signature = b64url(sign(null, Buffer.from(encoded), keyPair.privateKey));
  const publicKey = b64url(keyPair.publicKey.export({ type: 'spki', format: 'der' }));
  return Object.freeze({
    ...obj, assertion: `${encoded}.${signature}`, public_key: publicKey,
    signer_fingerprint: evidenceObjectFingerprint(publicKey),
  });
}

/** Verify; returns the bound evidence summary or null. Never throws. */
export function verifyEvidenceObject(obj, expected = {}, {
  welcomeApproverFingerprint = null,
  trustedFingerprints = null, clock = () => Date.now(),
} = {}) {
  // Fingerprint comes from Welcome's approver URL identity.
  const trusted = welcomeApproverFingerprint
    ? [welcomeApproverFingerprint]
    : (Array.isArray(trustedFingerprints) ? trustedFingerprints : []);
  try {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj.object_type !== EVIDENCE_OBJECT_TYPE ||
        obj.version !== EVIDENCE_OBJECT_VERSION) return null;
    if (!trusted.length) return null; // no Welcome approver URL/key: pending
    const str = (v, max = 200) => typeof v === 'string' &&
      v.trim().length > 0 && v.trim().length <= max &&
      !/[\u0000-\u001f\u007f]/.test(v);
    if (!str(obj.gate, 120) || !str(obj.subject_id) ||
        !str(obj.evidence_reference) || !str(obj.approver_id, 120)) return null;
    const approver = obj.approver_id.trim().toLowerCase();
    if (EVIDENCE_SELF_APPROVERS.has(approver) ||
        !WELCOME_EVIDENCE_APPROVER_IDS.has(approver) ||
        approver === obj.subject_id.trim().toLowerCase()) return null;
    if (obj.amount_minor != null &&
        (!Number.isSafeInteger(obj.amount_minor) || obj.amount_minor < 0)) return null;
    for (const k of ['account_last4', 'routing_last4']) {
      if (obj[k] != null && !/^\d{4}$/.test(String(obj[k]))) return null;
    }
    const issued = Date.parse(obj.issued_at || '');
    const expires = Date.parse(obj.expires_at || '');
    const now = clock();
    if (!Number.isFinite(issued) || !Number.isFinite(expires) ||
        issued > now + 5 * 60 * 1000 || expires <= now ||
        expires - issued > EVIDENCE_OBJECT_MAX_TTL_MS ||
        expires <= issued) return null;
    if (expected.gate && obj.gate !== expected.gate) return null;
    if (expected.subject_id && obj.subject_id !== expected.subject_id) return null;
    if (expected.amount_minor != null &&
        obj.amount_minor !== expected.amount_minor) return null;
    if (expected.account_last4 && obj.account_last4 !== expected.account_last4) return null;
    if (expected.routing_last4 && obj.routing_last4 !== expected.routing_last4) return null;
    if (expected.settlement_kind &&
        obj.settlement_kind !== expected.settlement_kind) return null;
    if (expected.evidence_reference &&
        obj.evidence_reference !== expected.evidence_reference) return null;
    if (obj.amount_minor != null && obj.currency !== 'USD') return null;
    if (typeof obj.assertion !== 'string' ||
        typeof obj.public_key !== 'string') return null;
    const pubDer = Buffer.from(obj.public_key, 'base64url');
    const fingerprint = createHash('sha256').update(pubDer).digest('hex');
    if (!trusted.includes(fingerprint)) return null;
    const parts = obj.assertion.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const key = { key: pubDer, format: 'der', type: 'spki' };
    if (!verify(null, Buffer.from(parts[0]), key,
        Buffer.from(parts[1], 'base64url'))) return null;
    const claims = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const nowSec = Math.floor(now / 1000);
    if (claims.aud !== EVIDENCE_OBJECT_AUDIENCE || claims.architecture !== 3 ||
        claims.gate !== obj.gate || claims.subject_id !== obj.subject_id ||
        claims.sub !== obj.approver_id) return null;
    if (!Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) ||
        claims.iat > nowSec + 300 || claims.exp <= nowSec ||
        claims.exp * 1000 > expires + 1000) return null;
    const hash = createHash('sha256')
      .update(evidenceObjectCanonical(obj)).digest('hex');
    if (claims.payload_sha256 !== hash) return null;
    return Object.freeze({
      gate: obj.gate, subject_id: obj.subject_id,
      amount_minor: obj.amount_minor ?? null, currency: obj.currency ?? null,
      account_last4: obj.account_last4 ?? null,
      routing_last4: obj.routing_last4 ?? null,
      evidence_reference: obj.evidence_reference,
      settlement_kind: obj.settlement_kind ?? null,
      approver_id: obj.approver_id, signer_fingerprint: fingerprint,
      expires_at: obj.expires_at, signed_evidence_verified: true,
    });
  } catch { return null; }
}

export function evidenceObjectGateReport(env = {},
    welcomeApproverFingerprint = null) {
  const u = welcomeEvidenceApproverUrl(env);
  const configured = !!(welcomeApproverFingerprint && u.url_valid &&
    /^[0-9a-f]{64}$/.test(welcomeApproverFingerprint));
  return Object.freeze({
    object_type: EVIDENCE_OBJECT_TYPE, version: EVIDENCE_OBJECT_VERSION,
    audience: EVIDENCE_OBJECT_AUDIENCE,
    signature: 'ed25519_dynamic_assertion',
    approver_id: WELCOME_EVIDENCE_APPROVER_ID,
    approver_role: 'external_bank',
    welcome_evidence_approver_url: u.url,
    welcome_evidence_approver_url_path: u.url_path,
    welcome_evidence_approver_url_valid: u.url_valid,
    welcome_evidence_approver_url_configured: configured,
    signer_fingerprint: configured ? welcomeApproverFingerprint : null,
    allowlist_used: false,
    string_evidence_reference_accepted: false,
    account_money_status: GMM_ACCOUNT_MONEY_STATUS,
    binding: Object.freeze(['gate', 'subject_id', 'amount_minor',
      'account_last4', 'routing_last4', 'expiry']),
    status: configured ? 'pending_signed_evidence_per_gate'
      : 'pending_welcome_evidence_approver_url',
  });
}
