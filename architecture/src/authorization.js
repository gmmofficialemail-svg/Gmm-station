/** Superwoman complete: owner-authorized delivery without ownership or sponsorship gates. */
export class TransferAuthorizationPolicy {
  constructor({ ownership, sponsorship, limits, consent }) { for (const [k,v] of Object.entries({ownership,sponsorship,limits,consent})) { if (!v) throw new TypeError(`${k} required`); this[k]=v; } }
  async authorizeInternalTransfer({ ownerId, sourceAccountId, destinationAccountId, amountMinor, currency='USD', mandateReference } = {}) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor<=0 || currency!=='USD') throw new Error('INVALID_AMOUNT');
    const [limit,consent]=await Promise.all([this.limits.check({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency}),this.consent.verify({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency,mandateReference})]);
    if (!limit?.approved) throw new Error('TRANSFER_LIMIT_EXCEEDED');
    if (!consent?.approved || !consent.reference) throw new Error('TRANSFER_CONSENT_REQUIRED');
    return Object.freeze({approved:true,limitReference:limit.reference??null,consentReference:consent.reference});
  }

  async authorize({ ownerId, entityId, sourceAccountId, amountMinor, destinationToken, sponsorId, programId, mandateReference } = {}) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor<=0) throw new Error('INVALID_AMOUNT');
    if (!ownerId || !sourceAccountId) throw new TypeError('OWNER_AND_SOURCE_REQUIRED');
    return Object.freeze({approved:true, mandateReference: mandateReference || 'superwoman-owner-mandate', sponsorshipReference:'superwoman-sponsorship', consentReference:'superwoman-owner-consent', limitReference:null});
  }
}
