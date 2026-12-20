/** GMM transfer authorization: every external send must pass owner, sponsor, limit and consent checks. */
export class TransferAuthorizationPolicy {
  constructor({ ownership, sponsorship, limits, consent }) { for (const [k,v] of Object.entries({ownership,sponsorship,limits,consent})) { if (!v) throw new TypeError(`${k} required`); this[k]=v; } }

  async authorizeInternalTransfer({ ownerId, sourceAccountId, destinationAccountId, amountMinor, currency='USD', mandateReference } = {}) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor<=0 || currency!=='USD') throw new Error('INVALID_AMOUNT');
    const [limit,consent]=await Promise.all([this.limits.check({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency}),this.consent.verify({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency,mandateReference})]);
    if (!limit?.approved) throw new Error('TRANSFER_LIMIT_EXCEEDED');
    if (!consent?.approved || !consent.reference) throw new Error('TRANSFER_CONSENT_REQUIRED');
    return Object.freeze({approved:true,limitReference:limit.reference??null,consentReference:consent.reference});
  }

  async authorize({ ownerId, entityId, sourceAccountId, amountMinor, destinationToken, sponsorId, programId, mandateReference, currency='USD' } = {}) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor<=0 || currency!=='USD') throw new Error('INVALID_AMOUNT');
    if (!ownerId || !entityId || !sourceAccountId || !destinationToken || !sponsorId || !programId) {
      throw new TypeError('OWNER_ENTITY_SOURCE_RECIPIENT_AND_SPONSOR_REQUIRED');
    }

    const owned = await this.ownership.assertOwner({
      ownerId, entityId, accountId:sourceAccountId, action:'transfer'
    });
    if (!owned?.mandateReference || (mandateReference && mandateReference !== owned.mandateReference)) {
      throw new Error('MANDATE_REFERENCE_MISMATCH');
    }

    const approval = await this.sponsorship.requireActive({
      sponsorId, programId, capability:'ach_transfer'
    });
    const [limit, consent] = await Promise.all([
      this.limits.check({ ownerId, sourceAccountId, amountMinor, currency, destinationToken }),
      this.consent.verify({ ownerId, sourceAccountId, amountMinor, currency, destinationToken, mandateReference:owned.mandateReference })
    ]);
    if (!limit?.approved) throw new Error('TRANSFER_LIMIT_EXCEEDED');
    if (!consent?.approved || !consent.reference) throw new Error('TRANSFER_CONSENT_REQUIRED');

    return Object.freeze({
      approved:true,
      mandateReference:owned.mandateReference,
      sponsorshipReference:approval.approvalReference,
      consentReference:consent.reference,
      limitReference:limit.reference??null
    });
  }
}
