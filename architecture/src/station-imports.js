/**
 * Canonical directory restored from the owner's original GMM source.
 * These are catalogue definitions only: they do not assert a connector is
 * configured, a scan has run, or earnings have been generated or verified.
 */
export const GMM_STATION_CATALOG = Object.freeze([
  ['Free Money', 'Find legitimate, verified opportunities to receive money at no upfront cost.'],
  ['Unclaimed Property Station', 'Find public/state unclaimed money and property.'],
  ['Refund Recovery Station', 'Find refunds, reimbursements, and returned payments.'],
  ['Rebate Station', 'Find eligible rebates and verified rebate programs.'],
  ['Cashback Station', 'Find legitimate cashback opportunities.'],
  ['Rewards Station', 'Find verified rewards and incentive programs.'],
  ['Promotional Bonus Station', 'Find legitimate promotional bonus programs.'],
  ['Fee Recovery Station', 'Find recoverable fees and fee credits.'],
  ['Overpayment Recovery Station', 'Find verified overpayment recovery opportunities.'],
  ['Subscription Credit Station', 'Find legitimate subscription credits.'],
  ['Settlement & Claims Station', 'Find verified settlements and claims.'],
  ['Business Incentive Station', 'Find legitimate business incentives.'],
  ['Public Opportunity Station', 'Find public opportunities from legitimate sources.'],
  ['Revenue Opportunity Station', 'Find legitimate revenue opportunities.'],
  ['Reinvestment Station', 'Manage verified reinvestment activity.']
].map(([name, description], index) => Object.freeze({
  stationId: index + 1,
  name,
  description,
  configurationStatus: 'not_connected',
  earningsStatus: 'not_verified'
})));

export function listGmmStations() {
  return GMM_STATION_CATALOG.map(station => ({ ...station }));
}

/**
 * Restored station earnings are memorandum/accounting records until a connected
 * financial institution confirms the corresponding funding transaction.
 * This register deliberately does NOT credit the spendable ledger balance.
 */
export class StationImportRegister {
  constructor() { this.entries = new Map(); }

  record({ stationId, amountMinor, reference, recordedAt, description = 'Restored station funding record' }) {
    if (!stationId || !reference) throw new Error('STATION_IMPORT_FIELDS_REQUIRED');
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('INVALID_AMOUNT');
    const existing = this.entries.get(reference);
    if (existing) {
      if (existing.stationId !== stationId || existing.amountMinor !== amountMinor) {
        throw new Error('STATION_IMPORT_REFERENCE_CONFLICT');
      }
      return structuredClone(existing);
    }
    const entry = {
      stationId,
      amountMinor,
      currency: 'USD',
      reference,
      recordedAt: recordedAt ?? new Date().toISOString(),
      description,
      classification: 'owner_recorded',
      recordStatus: 'recorded_in_gmm_ledger',
      externalFundingStatus: 'not_independently_verified',
      externalTransferable: false
    };
    this.entries.set(reference, entry);
    return structuredClone(entry);
  }

  list() { return [...this.entries.values()].map(structuredClone); }

  summary() {
    const items = [...this.entries.values()];
    return {
      entryCount: items.length,
      ownerRecordedMinor: items.reduce((sum, x) => sum + x.amountMinor, 0),
      providerConfirmedMinor: 0,
      externallyTransferableMinor: 0
    };
  }
}
