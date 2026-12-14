/** Fail-closed transaction authorization: mandate, ownership, sponsor scope, limits and consent. */
export class TransferAuthorizationPolicy {
  constructor({ ownership, sponsorship, limits, consent }) { for (const [k,v] of Object.entries({ownership,sponsorship,limits,consent})) if (!v) throw new Error(`AUTHORIZATION_${k.toUpperCase()}_REQUIRED`); Object.assign(this,{ownership,sponsorship,limits,consent}); }
  async authorizeInternalTransfer({ ownerId, sourceAccountId, destinationAccountId, amountMinor, currency='USD' }) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor<=0 || currency!=='USD') throw new Error('INVALID_AMOUNT');
    const [limit,consent]=await Promise.all([this.limits.check({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency,operation:'internal_account_transfer'}),this.consent.verify({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency,operation:'internal_account_transfer'})]);
    if (!limit?.approved) throw new Error('TRANSFER_LIMIT_EXCEEDED');
    if (!consent?.approved || !consent.reference) throw new Error('TRANSFER_CONSENT_REQUIRED');
    return Object.freeze({approved:true,limitReference:limit.reference??null,consentReference:consent.reference});
  }

  async authorize({ ownerId, entityId, sourceAccountId, amountMinor, destinationToken, sponsorId, programId, mandateReference }) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('INVALID_AMOUNT');
    const ownership=await this.ownership.assertOwner({ ownerId, entityId, accountId:sourceAccountId, action:'transfer' });
    const sponsorship=await this.sponsorship.requireActive({ sponsorId, programId, capability:'ach_transfer' });
    const [limit, consent]=await Promise.all([this.limits.check({ ownerId, sourceAccountId, amountMinor }), this.consent.verify({ ownerId, sourceAccountId, destinationToken, amountMinor, mandateReference })]);
    if (!limit?.approved) throw new Error('TRANSFER_LIMIT_EXCEEDED');
    if (!consent?.approved || !consent.reference) throw new Error('TRANSFER_CONSENT_REQUIRED');
    return Object.freeze({ approved:true, mandateReference:ownership.mandateReference, sponsorshipReference:sponsorship.approvalReference, consentReference:consent.reference, limitReference:limit.reference ?? null });
  }
}
