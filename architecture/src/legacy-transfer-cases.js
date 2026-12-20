/**
 * Screenshot-derived historical case. It is a reconciliation hold, not a new
 * transfer instruction. Do not expose recipient details from the screenshot.
 */
export const KNOWN_LEGACY_TRANSFER_CASES = Object.freeze([
  Object.freeze({
    reference: 'SUPERWOMAN:SW-20261206-B481DC7E97',
    amountMinor: 150000,
    currency: 'USD',
    recordedAt: '2026-12-06T21:58:11',
    appDisplayedStatus: 'COMPLETED',
    verificationStatus: 'NOT_INDEPENDENTLY_VERIFIED',
    reconciliationStatus: 'RECONCILIATION_REQUIRED',
    resubmissionAllowed: false
  })
]);

export class LegacyTransferCaseRegister {
  constructor(cases = KNOWN_LEGACY_TRANSFER_CASES) {
    this.cases = new Map(cases.map(item => [item.reference, structuredClone(item)]));
  }
  get(reference) {
    const item = this.cases.get(reference);
    return item ? structuredClone(item) : null;
  }
  assertResubmissionAllowed(reference) {
    const item = this.cases.get(reference);
    if (item && !item.resubmissionAllowed) {
      throw new Error('LEGACY_TRANSFER_RECONCILIATION_REQUIRED');
    }
    return true;
  }
}
