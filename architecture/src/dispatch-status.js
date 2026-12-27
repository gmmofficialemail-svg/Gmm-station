/**
 * One dispatch vocabulary for every layer (station -> API -> door ->
 * gateway -> adapter -> destination endpoint -> executor).
 *
 * Delivered synonyms and failed synonyms are identical everywhere, so
 * no layer can read another layer's answer as a different outcome.
 * Anything else (submitted/processing/accepted/ambiguous/unknown) is
 * not delivered and not a loop: callers turn it into plain failed.
 * A provider reference is never an internal door/welcome stamp and
 * never a card/account number.
 */
export const DELIVERED_STATUSES = Object.freeze([
  'delivered', 'settled', 'paid', 'credited', 'completed', 'received',
  'success', 'succeeded', 'captured',
]);
export const FAILED_STATUSES = Object.freeze([
  'failed', 'rejected', 'declined', 'returned', 'reversed', 'cancelled',
  'canceled', 'blocked', 'refunded', 'not_sent', 'incomplete',
]);
export const DISPATCH_TIMEOUT_MS = 45000;

export const normalizeDispatchStatus = value =>
  String(value ?? 'failed').trim().toLowerCase();
export const isDeliveredStatus = value =>
  DELIVERED_STATUSES.includes(normalizeDispatchStatus(value));
export const isFailedStatus = value =>
  FAILED_STATUSES.includes(normalizeDispatchStatus(value));

export function validProviderReference(value) {
  const ref = typeof value === 'string' ? value.trim() : '';
  if (ref.length < 4 || ref.length > 200 || /\s/.test(ref)) return null;
  if (/^GMM-DOOR-/i.test(ref) || /^GMM-WELCOME-/i.test(ref)) return null;
  if (/^SW-/i.test(ref) || /^\d{13,19}$/.test(ref)) return null;
  return ref;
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
 * is present and bound to the kind, else null (plain failed).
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
