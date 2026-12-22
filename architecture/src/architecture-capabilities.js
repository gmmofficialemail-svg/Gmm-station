/**
 * All 31 architectures configured as capabilities into needed
 * door/transaction places under Superwoman. Preserve everything;
 * this map adds placement, removes nothing, counts 31, and never
 * claims outside activation/delivery without bound evidence.
 */
import { ALL_GMM_ARCHITECTURES, assertAllArchitectureCoverage }
  from './architecture-manifest.js';

/**
 * Lilith's two-level model, configured in code:
 * GMM and Superwoman are two different levels. GMM is the bank and
 * holds the balance. Superwoman works inside the bank, sending the
 * bank's money out and getting money to store in the bank.
 */
export const GMM_SUPERWOMAN_MODEL = Object.freeze({
  bank_level: Object.freeze({
    name: 'GMM', role: 'bank', holds_balance: true,
    balance_holder: 'GMM',
  }),
  inside_bank_level: Object.freeze({
    name: 'Superwoman', works_inside_bank: true,
    sends_bank_money: true, gets_money_to_store_in_bank: true,
    outgoing: 'Superwoman sends GMM bank money straight shot to the chosen destination',
    incoming: 'Superwoman gets money to store in GMM bank',
  }),
  architectures_total: 31,
  all_architectures_are_capabilities: true,
  authentication: 'dynamic_workload_identity_no_static_keys',
  static_credentials_required: false,
});

const PLACES = {
  '01': ['door selection', 'increase-capabilities.js + delivery-doors.js'],
  '02': ['no third-party processor in door path', 'payment-engine.js + delivery-doors.js'],
  '03': ['dynamic workload identity, no static credentials', 'no-static-keys.js + delivery-doors.js + gmm-gateway.js'],
  '04': ['sponsorship decision before dispatch', 'sponsorship.js + authorization.js'],
  '05': ['owner/entity/account ownership check', 'ownership.js + accounts.js'],
  '06': ['GMM account numbering/source account', 'gmm-account-infrastructure.js + accounts.js'],
  '07': ['immutable double-entry debit/reserve/settle', 'ledger.js + closed-loop-ledger.js'],
  '08': ['payment intent + idempotency, no duplicates', 'transfers.js + capability-records.js'],
  '09': ['authorization, reservations and holds', 'authorization.js'],
  '10': ['outbound execution/gateway dispatch', 'delivery-doors.js + gmm-gateway.js'],
  '11': ['delivery lifecycle/status/callbacks', 'webhooks.js + transfers.js'],
  '12': ['reconciliation and balance verification', 'reconciliation.js'],
  '13': ['delivery endpoint + API security', 'superwoman-routes.js + superwoman-auth.js'],
  '14': ['ledger/callback pipeline', 'ledger.js + webhooks.js'],
  '15': ['station-to-ledger mapping preservation', 'station-imports.js'],
  '16': ['API integration, owner auth/session', 'superwoman-routes.js + superwoman-auth.js'],
  '17': ['phone dashboard/UI transaction surface', 'phone app Direct Send/Payouts'],
  '18': ['self-healing/recovery of stalled sends', 'recovery-worker.js'],
  '19': ['dependency intelligence across 31', 'architecture-manifest.js'],
  '20': ['security/threat defense, validation, redaction', 'superwoman-auth.js + no-static-keys.js'],
  '21': ['data synchronization/conflict quarantine', 'reconciliation.js'],
  '22': ['testing/verification gates', 'architecture/tests + test/'],
  '23': ['transaction continuity lifecycle', 'transfers.js'],
  '24': ['version/rollback/migration safety', 'migrations/ + versioned deploys'],
  '25': ['integrity guard/preservation', 'station-imports.js'],
  '26': ['immunity/integrity enforcement, owner approval', 'owner approval gates'],
  '27': ['completion/fit, missing/misplaced detection', 'architecture-manifest.js'],
  '28': ['performance measurement/optimization', 'station/API/DB measurement'],
  '29': ['delivery assurance, bound evidence, receipt last', 'delivery-doors.js + transfers.js'],
  '30': ['integrate/connect/wire/activate after verification', 'production-factory.js + render-host-adapters.js'],
  '31': ['GMM governance, evidence-based activation', 'superwoman-master-control.js'],
};

export function architectureCapabilities() {
  assertAllArchitectureCoverage();
  return Object.freeze(ALL_GMM_ARCHITECTURES.map(a => {
    const [place, code] = PLACES[a.id];
    return Object.freeze({
      id: a.id, name: a.name, capability: a.capability ?? a.name,
      under: 'Superwoman', counted_as_architecture: true,
      door_transaction_place: place, code_place: code,
      module: a.module, spaces: a.spaces,
    });
  }));
}
export function architectureCapabilityReport() {
  const caps = architectureCapabilities();
  return Object.freeze({
    architectures_total: caps.length, controller: 'Superwoman',
    model: GMM_SUPERWOMAN_MODEL,
    bank_level: GMM_SUPERWOMAN_MODEL.bank_level,
    inside_bank_level: GMM_SUPERWOMAN_MODEL.inside_bank_level,
    all_architectures_are_capabilities: true,
    static_credentials_required: false,
    capabilities: caps,
  });
}
