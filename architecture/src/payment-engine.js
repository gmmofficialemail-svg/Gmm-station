/**
 * GMM-owned payment execution boundary. Only institution-owned bank/rail
 * adapters may be registered; third-party payment processors are rejected.
 * This is orchestration, not a bank charter or a substitute for sponsor approval.
 */
const FORBIDDEN_PROCESSOR_TYPES = new Set(['payment_processor', 'processor', 'wallet_processor', 'merchant_processor']);

export function validateInstitutionRailAdapter(adapter) {
  if (!adapter || typeof adapter.submit !== 'function') throw new Error('INSTITUTION_RAIL_ADAPTER_REQUIRED');
  if (FORBIDDEN_PROCESSOR_TYPES.has(String(adapter.railType ?? '').toLowerCase())) {
    throw new Error('PAYMENT_PROCESSOR_ADAPTER_FORBIDDEN');
  }
  if (adapter.railType !== 'institution') throw new Error('INSTITUTION_RAIL_CLASSIFICATION_REQUIRED');
  if (typeof adapter.providerId !== 'string' || !adapter.providerId.trim()) throw new Error('INSTITUTION_RAIL_PROVIDER_ID_REQUIRED');
  return Object.freeze({ railType: 'institution', providerId: adapter.providerId });
}

export class GmmPaymentEngine {
  constructor({ transferService, institutionRails = [] }) {
    if (!transferService || typeof transferService.create !== 'function' || typeof transferService.move !== 'function') {
      throw new Error('GMM_TRANSFER_SERVICE_REQUIRED');
    }
    const providers = new Map();
    for (const adapter of institutionRails) {
      const identity = validateInstitutionRailAdapter(adapter);
      if (providers.has(identity.providerId)) throw new Error('DUPLICATE_INSTITUTION_RAIL_PROVIDER');
      providers.set(identity.providerId, adapter);
    }
    this.transfers = transferService;
    this.institutionRails = providers;
  }
  createPaymentIntent(request) { return this.transfers.create(request); }
  executePaymentIntent(id) { return this.transfers.move(id); }
  availableInstitutionRails() { return [...this.institutionRails.keys()]; }
}
