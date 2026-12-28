/**
 * One dispatch vocabulary for every layer (station -> API -> door ->
 * gateway -> adapter -> destination endpoint -> executor).
 *
 * Lilith's model: Superwoman executes out / in / around / cancel, and
 * GMM decides. A send is DELIVERED only on bound external proof: an
 * external (non-GMM) reference plus independently verified evidence
 * binding amount, currency, destination, recipient and settled state.
 * Everything GMM mints itself (GMM-EXEC, GMM-DOOR, GMM-WELCOME, SW-,
 * internal stamps) is an internal reference, never provider proof.
 *
 * Outcomes are three-way, never collapsed:
 *  - delivered: bound verified external proof (see above);
 *  - failed / not_sent: provably nothing left GMM (no dispatch
 *    configured, missing bound destination, explicit rejection);
 *    the reservation may be released and a retry may re-dispatch;
 *  - outcome_unknown: dispatch may have happened but proof is absent,
 *    ambiguous, unbound or unverified. Funds stay reserved, no blind
 *    retry, no release, until bound evidence resolves it.
 */
export const DELIVERED_STATUSES = Object.freeze([
  'delivered', 'settled', 'paid', 'credited', 'completed', 'received',
  'success', 'succeeded', 'captured',
]);
export const FAILED_STATUSES = Object.freeze([
  'failed', 'rejected', 'declined', 'returned', 'reversed', 'cancelled',
  'canceled', 'blocked', 'refunded', 'not_sent', 'incomplete',
]);
export const OUTCOME_UNKNOWN_STATUSES = Object.freeze([
  'outcome_unknown', 'ambiguous', 'unknown', 'submitted', 'processing',
  'accepted', 'pending', 'in_progress', 'awaiting_superwoman_execution',
  'awaiting_confirmation', 'unverified',
]);
export const DISPATCH_TIMEOUT_MS = 45000;

export const normalizeDispatchStatus = value =>
  String(value ?? 'failed').trim().toLowerCase();
export const isDeliveredStatus = value =>
  DELIVERED_STATUSES.includes(normalizeDispatchStatus(value));
export const isFailedStatus = value =>
  FAILED_STATUSES.includes(normalizeDispatchStatus(value));
export const isOutcomeUnknownStatus = value =>
  OUTCOME_UNKNOWN_STATUSES.includes(normalizeDispatchStatus(value));

/** Classify a raw dispatch answer: 'delivered' | 'failed' | 'outcome_unknown'. */
export function classifyDispatchStatus(value) {
  const s = normalizeDispatchStatus(value);
  if (DELIVERED_STATUSES.includes(s)) return 'delivered';
  if (FAILED_STATUSES.includes(s)) return 'failed';
  return 'outcome_unknown';
}

/**
 * Internal reference prefixes. Anything GMM/Superwoman/Welcome mints
 * for its own bookkeeping can never be external provider proof, no
 * matter which layer presents it or what status rides along.
 */
export const INTERNAL_REFERENCE_PREFIXES = Object.freeze([
  // Note: 'welcome-' alone is NOT internal — Welcome is Lilith's
  // external bank, so a Welcome-issued reference can be external
  // proof when bound and verified. GMM-WELCOME- stamps are caught
  // by the gmm- prefix.
  'gmm-', 'gmm_', 'gmm', 'sw-', 'sw_', 'superwoman-', 'superwoman_',
  'internal-', 'internal_', 'exec-', 'door-', 'station-',
]);

export function isInternalReference(value) {
  const ref = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!ref) return false;
  return INTERNAL_REFERENCE_PREFIXES.some(p =>
    p === 'gmm' ? /^gmm(?![a-z])/.test(ref) || /^gmm[-_]/.test(ref)
      : ref.startsWith(p));
}

/**
 * A provider reference is external evidence only: never an internal
 * GMM/Superwoman/Welcome stamp and never a card/account number.
 * Returns the reference, or null when it cannot be external proof.
 */
export function validProviderReference(value) {
  const ref = typeof value === 'string' ? value.trim() : '';
  if (ref.length < 4 || ref.length > 200 || /\s/.test(ref)) return null;
  if (isInternalReference(ref)) return null;
  if (/^\d{13,19}$/.test(ref)) return null;
  return ref;
}

/**
 * Bound-evidence check shared by executor confirm and transfer
 * settlement. `evidence` is what an independent verifier returned;
 * `expected` is the exact send it must bind. Verified means:
 *  - verifier explicitly says verified/settled (never inferred), and
 *  - every binding field the verifier reports matches exactly, and
 *  - amount, currency, recipient and destination kind are present in
 *    the evidence (absence is not a match), and
 *  - any external/evidence reference present is non-internal.
 * Returns { verified, reason } — callers must fail closed on !verified.
 */
export function boundExternalEvidence(evidence, expected = {}) {
  const deny = reason => Object.freeze({ verified: false, reason });
  if (!evidence || typeof evidence !== 'object') {
    return deny('EXTERNAL_EVIDENCE_MISSING');
  }
  const settled = evidence.verified === true &&
    (evidence.settled === true || evidence.settled == null);
  const settledStatus = isDeliveredStatus(
    evidence.status ?? evidence.state ?? (evidence.settled === true ? 'settled' : ''));
  if (!settled || (evidence.status != null || evidence.state != null) && !settledStatus) {
    return deny('EXTERNAL_EVIDENCE_NOT_SETTLED');
  }
  const pick = (...keys) => {
    for (const k of keys) if (evidence[k] != null) return evidence[k];
    return null;
  };
  const amount = pick('amountMinor', 'amount_minor');
  const currency = pick('currency');
  const recipient = pick('recipientReference', 'recipient_reference');
  const kind = pick('destinationKind', 'destination_kind');
  const transferId = pick('transferId', 'transfer_id');
  const last4 = pick('destinationLast4', 'destination_last4');
  const externalRef = pick('externalReference', 'external_reference',
    'providerReference', 'provider_reference');
  if (externalRef != null && !validProviderReference(externalRef)) {
    return deny('EXTERNAL_EVIDENCE_INTERNAL_REFERENCE');
  }
  if (expected.externalReference != null &&
      externalRef != null && externalRef !== expected.externalReference) {
    return deny('EXTERNAL_EVIDENCE_REFERENCE_MISMATCH');
  }
  if (amount == null || currency == null || recipient == null || kind == null) {
    return deny('EXTERNAL_EVIDENCE_BINDING_INCOMPLETE');
  }
  if (expected.amountMinor != null && amount !== expected.amountMinor) {
    return deny('EXTERNAL_EVIDENCE_AMOUNT_MISMATCH');
  }
  if (expected.currency != null && currency !== expected.currency) {
    return deny('EXTERNAL_EVIDENCE_CURRENCY_MISMATCH');
  }
  if (expected.recipientReference != null &&
      recipient !== expected.recipientReference) {
    return deny('EXTERNAL_EVIDENCE_RECIPIENT_MISMATCH');
  }
  if (expected.destinationKind != null &&
      String(kind).toLowerCase() !== String(expected.destinationKind).toLowerCase()) {
    return deny('EXTERNAL_EVIDENCE_DESTINATION_MISMATCH');
  }
  if (expected.transferId != null && transferId != null &&
      transferId !== expected.transferId) {
    return deny('EXTERNAL_EVIDENCE_TRANSFER_MISMATCH');
  }
  if (expected.destinationLast4 != null && last4 != null &&
      String(last4) !== String(expected.destinationLast4)) {
    return deny('EXTERNAL_EVIDENCE_DESTINATION_MISMATCH');
  }
  const evidenceReference = pick('evidenceReference', 'evidence_reference',
    'evidenceId', 'evidence_id');
  if (evidenceReference != null && !validProviderReference(evidenceReference)) {
    return deny('EXTERNAL_EVIDENCE_INTERNAL_REFERENCE');
  }
  return Object.freeze({
    verified: true,
    reason: null,
    evidenceReference: evidenceReference ?? externalRef ?? null,
  });
}

const digits = value => String(value ?? '').replace(/\D/g, '');
function luhnValid(value) {
  const d = digits(value);
  if (d.length < 13 || d.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
function abaValid(value) {
  const d = digits(value);
  if (!/^\d{9}$/.test(d)) return false;
  const n = [...d].map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) +
    (n[2] + n[5] + n[8])) % 10 === 0;
}

/**
 * Bound full destination check. The full destination travels in
 * memory only (never logged, never persisted); only kind + last4 are
 * recorded. Returns the destination last4 when the full destination
 * is present and bound to the kind, else null (not_sent).
 */
export function boundFullDestination(kind, destination) {
  if (!destination || typeof destination !== 'object' ||
      Array.isArray(destination)) return null;
  const k = String(kind ?? '').trim().toLowerCase();
  const card = digits(destination.card_number);
  const routing = digits(destination.routing_number);
  const account = digits(destination.account_number);
  const handle = String(destination.handle ??
    destination.recipient_handle ?? '').trim();
  const name = String(destination.cardholder_name ?? destination.name ??
    destination.recipient_name ?? destination.full_name ?? '').trim();
  if (k === 'card') {
    const expiry = String(destination.card_expiry ?? destination.expiry ??
      '').trim();
    const month = Number(destination.expiration_month ??
      expiry.split(/[/-]/)[0]);
    const yearRaw = Number(destination.expiration_year ??
      expiry.split(/[/-]/)[1]);
    const year = yearRaw > 0 && yearRaw < 100 ? 2000 + yearRaw : yearRaw;
    const zip = String(destination.billing_postal_code ??
      destination.billing_zip ?? destination.address?.postal_code ??
      destination.address?.zip ?? destination.postal_code ??
      destination.zip ?? '').trim();
    if (!luhnValid(card) || !name || !zip ||
        !(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) {
      return null;
    }
    return card.slice(-4);
  }
  if (k === 'bank' || k === 'venmo') {
    if (routing || account) {
      if (!abaValid(routing) || account.length < 4 || account.length > 17) {
        return null;
      }
      return account.slice(-4);
    }
    if (k === 'venmo' && handle.length >= 2 && handle.length <= 64) {
      return handle.slice(-4);
    }
    return null;
  }
  const ref = handle || String(destination.account_number ?? '').trim();
  if (ref.length >= 2 && ref.length <= 64) return ref.slice(-4);
  return null;
}

/** Strip secret-shaped fields before a destination travels in memory. */
export function inMemoryDestination(destination) {
  if (!destination || typeof destination !== 'object' ||
      Array.isArray(destination)) return null;
  const { cvv, security_code, clientSecret, client_secret, password,
    ...safe } = destination;
  return Object.freeze(structuredClone(safe));
}
