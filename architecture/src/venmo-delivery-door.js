/**
 * Venmo door = the venmo entry of delivery-doors.js (all destination
 * doors from GMM balance). Preserved as its own module/name; the
 * generic door code lives in delivery-doors.js.
 */
import { buildDeliveryDoors, deliveryDoorConfig } from './delivery-doors.js';

export function venmoDoorConfig(env = {}, { adapterKinds = [] } = {}) {
  const c = deliveryDoorConfig(env);
  const configured = c.gatewayReady && c.supported.includes('venmo');
  const ready = configured && adapterKinds.includes('venmo');
  return Object.freeze({ ready, configured, missing: configured ? [] : c.missing,
    url: c.url, statusUrl: c.statusUrl, architecture: 3,
    authentication: c.authentication, staticCredentialsRequired: false });
}

export function buildVenmoDeliveryDoor(env = {}, opts = {}) {
  const doors = buildDeliveryDoors(env, opts);
  const config = venmoDoorConfig(env, opts);
  return Object.freeze({
    railType: 'institution',
    providerId: 'direct_gmm_straight_shot',
    ready: config.ready, architecture: 3,
    authentication: config.authentication, staticCredentialsRequired: false,
    missingEnv: config.missing,
    directDeliveryReady: kind => doors.directDeliveryReady(kind),
    submit: args => doors.submit(args),
    status: (ref, expected) => doors.status(ref,
      { ...expected, destinationKind: expected?.destinationKind ?? 'venmo' }),
    verifyStatusEvidence: (status, transfer) => doors.verifyStatusEvidence(
      status?.source === 'direct_gmm_venmo_door'
        ? { ...status, source: 'direct_gmm_delivery_door' } : status, transfer),
  });
}
