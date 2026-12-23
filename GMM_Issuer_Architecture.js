'use strict';

/**
 * GMM ISSUER ARCHITECTURE
 * Unified debit and credit card activation.
 *
 * Mount inside the existing GMM card/issuer service.
 * No simulated activation or fabricated issuer status.
 */

const CARD_TYPES = Object.freeze({
  DEBIT: 'DEBIT',
  CREDIT: 'CREDIT'
});

const CARD_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE',
  BLOCKED: 'BLOCKED',
  PENDING: 'PENDING'
});

class GMMIssuerArchitecture {

  constructor({ database, ledger, cardNetwork }) {
    if (!database || !ledger || !cardNetwork) {
      throw new Error('GMM_ISSUER_DEPENDENCY_NOT_CONFIGURED');
    }

    this.database = database;
    this.ledger = ledger;
    this.cardNetwork = cardNetwork;
  }

  async activate(cardId, accountId) {
    if (!cardId || !accountId) {
      throw new Error('CARD_AND_ACCOUNT_REQUIRED');
    }

    return this.database.transaction(async tx => {

      const card = await tx.cards.findForUpdate({
        cardId,
        accountId
      });

      if (!card) {
        throw new Error('CARD_NOT_FOUND');
      }

      if (!Object.values(CARD_TYPES).includes(card.type)) {
        throw new Error('INVALID_CARD_TYPE');
      }

      if (card.status === CARD_STATUS.BLOCKED) {
        throw new Error('CARD_BLOCKED');
      }

      if (card.status === CARD_STATUS.ACTIVE) {
        // A stored ACTIVE flag is not issuer proof: confirm with the
        // card network before reporting verified.
        const confirmation = await this.cardNetwork.getStatus(
          card.processorToken
        );
        if (!confirmation ||
            confirmation.status !== CARD_STATUS.ACTIVE) {
          throw new Error('ISSUER_STATUS_VERIFICATION_FAILED');
        }
        return {
          cardId,
          type: card.type,
          status: CARD_STATUS.ACTIVE,
          verified: true
        };
      }

      // Confirm the underlying account is eligible.
      const account = await tx.accounts.findById(accountId);

      if (!account || account.status !== 'ACTIVE') {
        throw new Error('ACCOUNT_NOT_ACTIVE');
      }

      // Credit cards require an approved credit facility.
      if (card.type === CARD_TYPES.CREDIT) {
        const facility = await tx.creditFacilities.findApproved(
          accountId
        );

        if (!facility || facility.availableCredit <= 0) {
          throw new Error('APPROVED_AVAILABLE_CREDIT_REQUIRED');
        }
      }

      // Debit cards must be linked to an eligible deposit account.
      if (card.type === CARD_TYPES.DEBIT) {
        if (!account.depositAccountEnabled) {
          throw new Error('DEBIT_ACCOUNT_NOT_ELIGIBLE');
        }
      }

      // Activate through the existing GMM card-network connection.
      const result = await this.cardNetwork.activate({
        cardReference: card.processorToken,
        programId: card.programId,
        accountReference: account.issuerAccountReference,
        idempotencyKey: `GMM-CARD-ACTIVATE-${card.id}`
      });

      if (!result || result.status !== CARD_STATUS.ACTIVE) {
        throw new Error('ACTIVATION_NOT_CONFIRMED');
      }

      // Independently confirm actual active status.
      const confirmation = await this.cardNetwork.getStatus(
        card.processorToken
      );

      if (!confirmation ||
          confirmation.status !== CARD_STATUS.ACTIVE) {
        throw new Error('ISSUER_STATUS_VERIFICATION_FAILED');
      }

      // Save only issuer-confirmed activation.
      await tx.cards.update(card.id, {
        status: CARD_STATUS.ACTIVE,
        activatedAt: new Date().toISOString()
      });

      await this.ledger.recordCardActivation({
        cardId: card.id,
        accountId,
        cardType: card.type,
        status: CARD_STATUS.ACTIVE,
        issuerReference: result.reference
      });

      return {
        cardId,
        type: card.type,
        status: CARD_STATUS.ACTIVE,
        verified: true
      };
    });
  }

  async activateBoth({ debitCardId, creditCardId, accountId }) {
    const debit = await this.activate(debitCardId, accountId);
    const credit = await this.activate(creditCardId, accountId);

    return {
      debit,
      credit,
      bothActive: debit.verified && credit.verified
    };
  }
}

module.exports = GMMIssuerArchitecture;
