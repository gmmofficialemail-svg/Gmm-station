/**
 * GMM transfer authorization — fail closed, every gate, no defaults.
 *
 * Lilith's model: no third parties, no static keys, no payment
 * processor. Welcome is her external bank; Superwoman executes;
 * GMM decides. An external send is authorized only when ALL of these
 * pass against real records, never a body flag or an auto-true slot:
 *  - ownership: source account belongs to the owner/entity and a
 *    valid mandate binds owner + entity + account + action;
 *  - mandate: a caller-supplied mandate reference, when present, must
 *    equal the mandate on record (it can never create one);
 *  - sponsor: GMM/Superwoman sponsorship approval is active for the
 *    sponsor + program + capability and independently verified;
 *  - limit: amount within the limits provider's decision AND within
 *    the $150,000 per-send ceiling (MAX_EXTERNAL_SEND_MINOR);
 *  - consent: consent provider approves this exact owner/source/
 *    amount/recipient under the mandate, with a reference;
 *  - recipient + funding/outbound: destination token present here;
 *    recipient verification and available-funds reservation are
 *    enforced by TransferService/ledger before dispatch, and a send
 *    that fails any of them never dispatches.
 * Missing dependency, missing field, or any gate answering anything
 * other than an explicit approval throws. There is no GMM-AUTHORIZED
 * stamp: references returned are the references on record.
 */

/** $150,000.00 per external send, in minor units. */
export const MAX_EXTERNAL_SEND_MINOR = 15_000_000;

const present = v => typeof v === 'string' ? v.trim().length > 0 : v != null;

export class TransferAuthorizationPolicy {
  constructor({ ownership, sponsorship, limits, consent } = {}) {
    for (const [k, v] of Object.entries({ ownership, sponsorship, limits, consent })) {
      if (!v) throw new TypeError(`${k} required`);
      this[k] = v;
    }
    if (typeof ownership.assertOwner !== 'function') {
      throw new TypeError('ownership.assertOwner required');
    }
    if (typeof sponsorship.requireActive !== 'function') {
      throw new TypeError('sponsorship.requireActive required');
    }
    if (typeof limits.check !== 'function') throw new TypeError('limits.check required');
    if (typeof consent.verify !== 'function') throw new TypeError('consent.verify required');
  }

  #amount(amountMinor, currency) {
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
      throw new Error('INVALID_AMOUNT');
    }
    if (amountMinor > MAX_EXTERNAL_SEND_MINOR) {
      throw new Error('TRANSFER_LIMIT_EXCEEDED');
    }
  }

  async #limitAndConsent(args) {
    const [limit, consent] = await Promise.all([
      this.limits.check(args),
      this.consent.verify(args),
    ]);
    if (limit?.approved !== true || !present(limit.reference)) {
      throw new Error('TRANSFER_LIMIT_EXCEEDED');
    }
    if (consent?.approved !== true || !present(consent.reference)) {
      throw new Error('TRANSFER_CONSENT_REQUIRED');
    }
    return { limit, consent };
  }

  async authorizeInternalTransfer({ ownerId, sourceAccountId, destinationAccountId, amountMinor, currency = 'USD', mandateReference } = {}) {
    // Internal GMM account-to-account movement is not an external send.
    // Validate the amount/currency here, then let GMM's own limits and
    // consent policy decide the permitted internal amount. The
    // MAX_EXTERNAL_SEND_MINOR ceiling applies only to outbound rails.
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') {
      throw new Error('INVALID_AMOUNT');
    }
    if (!present(ownerId) || !present(sourceAccountId) || !present(destinationAccountId)) {
      throw new TypeError('OWNER_SOURCE_DESTINATION_REQUIRED');
    }
    if (sourceAccountId === destinationAccountId) {
      throw new Error('INTERNAL_TRANSFER_SAME_ACCOUNT');
    }
    const { limit, consent } = await this.#limitAndConsent({
      ownerId, sourceAccountId, destinationAccountId, amountMinor, currency,
      mandateReference: mandateReference ?? null,
    });
    return Object.freeze({
      approved: true,
      limitReference: limit.reference,
      consentReference: consent.reference,
    });
  }

  async authorize({ ownerId, entityId, sourceAccountId, amountMinor, destinationToken, sponsorId, programId, mandateReference, currency = 'USD' } = {}) {
    this.#amount(amountMinor, currency);
    if (!present(ownerId) || !present(entityId) || !present(sourceAccountId) ||
        !present(destinationToken) || !present(sponsorId) || !present(programId)) {
      throw new TypeError('OWNER_ENTITY_SOURCE_RECIPIENT_AND_SPONSOR_REQUIRED');
    }

    const owned = await this.ownership.assertOwner({
      ownerId, entityId, accountId: sourceAccountId, action: 'transfer',
    });
    if (!present(owned?.mandateReference) ||
        (mandateReference != null && mandateReference !== owned.mandateReference)) {
      throw new Error('MANDATE_REFERENCE_MISMATCH');
    }

    const approval = await this.sponsorship.requireActive({
      sponsorId, programId, capability: 'ach_transfer',
    });
    if (!present(approval?.approvalReference)) {
      throw new Error('SPONSORSHIP_NOT_AUTHORIZED');
    }

    const { limit, consent } = await this.#limitAndConsent({
      ownerId, sourceAccountId, amountMinor, currency, destinationToken,
      mandateReference: owned.mandateReference,
    });

    return Object.freeze({
      approved: true,
      mandateReference: owned.mandateReference,
      sponsorshipReference: approval.approvalReference,
      consentReference: consent.reference,
      limitReference: limit.reference,
    });
  }
}
