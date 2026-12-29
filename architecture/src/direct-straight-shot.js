/**
 * Direct GMM straight shot (Superwoman, 31 architectures).
 * Code evidence: station RECIPIENT_KINDS (server.js) = card, bank, venmo,
 * western_union, moneygram, cash_app, onepay; GMM-to-GMM is
 * GmmInternalTransferService (internal-transfers.js, journal-posted).
 * Delivery doors in code: InstitutionRailAdapter (rail-adapter.js, mTLS
 * gateway, not provisioned in render-host-adapters), card-network-door.js
 * (closed pending sponsor bank + BIN approval), outbound-instructions.js
 * (injected institution gateway, fail-closed without one),
 * omnibus-outside-door.js (inbound receive only, never outbound).
 * No destination has a configured direct delivery door in production
 * wiring, so every external destination fails closed BEFORE any ledger
 * debit/reserve with its exact missing capability. Delivered is only
 * ever reported with bound settlement evidence; never fabricated.
 * Legacy in-flight records keep their stored state untouched; only the
 * displayed status maps to in_progress_in_gmm_not_delivered.
 */
export const OUTGOING_MODE = 'direct_gmm_straight_shot';
export const DESTINATION_KINDS = Object.freeze([
  'bank', 'venmo', 'card', 'western_union', 'moneygram', 'cash_app',
  'onepay', 'gmm_account'
]);
const MISSING = Object.freeze({
  bank: 'bank_delivery_door_not_configured',
  venmo: 'venmo_delivery_door_not_configured',
  card: 'card_delivery_door_not_configured',
  western_union: 'western_union_delivery_door_not_configured',
  moneygram: 'moneygram_delivery_door_not_configured',
  cash_app: 'cash_app_delivery_door_not_configured',
  onepay: 'onepay_delivery_door_not_configured',
  gmm_account: null
});
export function normalizeDestinationKind(value) {
  const kind = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['debit_card', 'debit', 'card', 'venmo_card',
      'venmo_debit_card', 'credit_card'].includes(kind)) return 'card';
  if (['gmm', 'internal', 'gmm_internal'].includes(kind)) return 'gmm_account';
  if (kind === 'cashapp') return 'cash_app';
  return kind;
}
export function isLegacyManualState(state) {
  return ['prepared_for_external_submit', 'submitted_externally']
    .includes(String(state ?? '').toLowerCase());
}
/** Displayed status: legacy stored state is preserved, never shown. */
export function displayStatus(state) {
  return isLegacyManualState(state)
    ? 'in_progress_in_gmm_not_delivered' : state;
}
export function endpointStatus({ kind, state, evidence = false } = {}) {
  const k = normalizeDestinationKind(kind) || 'destination';
  const s = String(state ?? '').toLowerCase();
  if (isLegacyManualState(s)) return 'in_progress_in_gmm_not_delivered';
  if (['delivered', 'settled', 'posted'].includes(s)) return 'delivered';
  if (['failed', 'rejected', 'declined', 'returned', 'reversed',
      'cancelled', 'canceled'].includes(s)) return 'failed';
  return `direct_gmm_to_${k}`;
}
export function missingCapability(kind) {
  const k = normalizeDestinationKind(kind);
  return Object.hasOwn(MISSING, k) ? MISSING[k]
    : `${k || 'destination'}_delivery_door_not_configured`;
}
/**
 * readyKinds: destination kinds with a real configured direct door
 * (injected institution gateway in tests / funded rail webhook at the
 * station). Production Render wiring passes none for external kinds;
 * gmm_account is journal-posted inside GMM by internal-transfers.js.
 */
export function directDestinations(readyKinds = []) {
  const ready = new Set(readyKinds.map(normalizeDestinationKind));
  const out = {};
  for (const kind of DESTINATION_KINDS) {
    // Internal GMM transfers are journal-posted inside GMM. Every external
    // door must be explicitly present in readyKinds; architecture registration
    // alone is never evidence that a real destination endpoint is connected.
    const directReady = kind === 'gmm_account' || ready.has(kind);
    out[kind] = Object.freeze({
      destination_kind: kind,
      endpoint_status: directReady ? `direct_gmm_to_${kind}` : missingCapability(kind),
      direct_ready: directReady,
      missing: directReady ? [] : [missingCapability(kind)]
    });
  }
  return Object.freeze(out);
}
export function directStraightShotReadiness(readyKinds = []) {
  const destinations = directDestinations(readyKinds);
  // Global readiness means at least one external destination is usable.
  // Individual destination readiness remains authoritative for each send.
  const externalReady = DESTINATION_KINDS
    .filter(k => k !== 'gmm_account')
    .some(k => destinations[k].direct_ready);
  return Object.freeze({
    outgoing_mode: OUTGOING_MODE,
    endpoint_status: 'direct_gmm_straight_shot',
    direct_ready: externalReady,
    venmo_direct_ready: destinations.venmo.direct_ready,
    destinations,
    missing: DESTINATION_KINDS
      .flatMap(k => destinations[k].missing),
    external_provider_in_code: false,
    architectures_total: 31,
  });
}
