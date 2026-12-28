/**
 * GMM internal capability architecture (architecture 01).
 * This is a GMM-owned composition layer only: no external company, API
 * client, payment processor, credential or authentication target sits
 * behind it. Welcome is the external bank; destinations are destinations
 * only. The legacy class name is kept as an alias for existing imports.
 */
export class GmmInternalCapabilityArchitecture {
  constructor({ accounts, ledger, transfers, authorization, webhooks, reconciliation, recovery, inboundPayments = null, internalTransfers = null, railTransfers = null, checkDeposits = null, checkMailing = null, cards = null, lockboxes = null, entities = null }) {
    const required={accounts,ledger,transfers,authorization,webhooks,reconciliation,recovery};
    for (const [name,value] of Object.entries(required)) if (!value) throw new Error(`GMM_INTERNAL_CAPABILITY_${name.toUpperCase()}_REQUIRED`);
    Object.assign(this,required);
    this.inboundPayments=inboundPayments;
    this.internalTransfers=internalTransfers;
    Object.assign(this,{railTransfers,checkDeposits,checkMailing,cards,lockboxes,entities});
    Object.freeze(this);
  }

  openAccount(request) { return this.accounts.openOwnerAccount(request); }
  listAccounts(ownerId) { return this.accounts.listOwnerAccounts(ownerId); }
  getAccount(ownerId,accountId) { return this.accounts.getOwnerAccount(ownerId,accountId); }
  getBalance(accountId) { return this.ledger.balance(accountId); }
  resolveInternalRoutingCode(ownerId,code) { return this.accounts.resolveOwnerRoutingCode(ownerId,code); }
  createInternalTransfer(request) { if (!this.internalTransfers) throw new Error('GMM_INTERNAL_TRANSFER_NOT_CONFIGURED'); return this.internalTransfers.transfer(request); }
  createInboundPayment(request) { if (!this.inboundPayments) throw new Error('GMM_INBOUND_PAYMENT_CAPABILITY_NOT_CONFIGURED'); return this.inboundPayments.createIntent(request); }
  getInboundPayment(ownerId,paymentId) { if (!this.inboundPayments) throw new Error('GMM_INBOUND_PAYMENT_CAPABILITY_NOT_CONFIGURED'); return this.inboundPayments.getForOwner(ownerId,paymentId); }
  applyVerifiedInboundEvidence(paymentId,evidence) { if (!this.inboundPayments) throw new Error('GMM_INBOUND_PAYMENT_CAPABILITY_NOT_CONFIGURED'); return this.inboundPayments.applyVerifiedEvidence(paymentId,evidence); }
  createOutboundPayment(request) { return this.transfers.create(request); }
  executeOutboundPayment(transferId) { return this.transfers.move(transferId); }
  getOutboundPayment(transferId) { return this.transfers.get(transferId); }
  reconcileOutboundPayment(transferId) { return this.transfers.reconcileFromProvider(transferId); }
  reconcileAccount(range) { return this.reconciliation.run(range); }
  recoverNextEvent() { return this.recovery.runOnce(); }

  #need(name) { if (!this[name]) throw new Error(`GMM_${name.replace(/[A-Z]/g,c=>'_'+c).toUpperCase()}_CAPABILITY_NOT_CONFIGURED`); return this[name]; }

  // Rail-specific outbound transfers: ACH, wire, RTP, FedNow.
  createRailTransfer(request) { return this.#need('railTransfers').create(request); }
  submitRailTransfer(ownerId,id) { return this.#need('railTransfers').submit(ownerId,id); }
  getRailTransfer(ownerId,id) { return this.#need('railTransfers').get(ownerId,id); }
  cancelRailTransfer(ownerId,id) { return this.#need('railTransfers').cancel(ownerId,id); }
  applyRailTransferEvidence(id,evidence) { return this.#need('railTransfers').applySettlementEvidence(id,evidence); }

  // Checks: deposits (inbound) and mailed checks (outbound).
  createCheckDeposit(request) { return this.#need('checkDeposits').create(request); }
  getCheckDeposit(ownerId,id) { return this.#need('checkDeposits').get(ownerId,id); }
  applyCheckDepositEvidence(id,evidence) { return this.#need('checkDeposits').applyVerifiedEvidence(id,evidence); }
  createCheckMailing(request) { return this.#need('checkMailing').create(request); }
  submitCheckMailing(ownerId,id) { return this.#need('checkMailing').submit(ownerId,id); }
  getCheckMailing(ownerId,id) { return this.#need('checkMailing').get(ownerId,id); }
  cancelCheckMailing(ownerId,id) { return this.#need('checkMailing').cancel(ownerId,id); }
  applyCheckMailingEvidence(id,evidence) { return this.#need('checkMailing').applySettlementEvidence(id,evidence); }

  // Debit cards and card controls.
  requestCard(request) { return this.#need('cards').requestCard(request); }
  applyCardIssuanceEvidence(cardId,evidence) { return this.#need('cards').applyIssuanceEvidence(cardId,evidence); }
  listCards(ownerId) { return this.#need('cards').listCards(ownerId); }
  getCard(ownerId,cardId) { return this.#need('cards').getCard(ownerId,cardId); }
  updateCardControls(ownerId,cardId,controls) { return this.#need('cards').updateControls(ownerId,cardId,controls); }
  freezeCard(ownerId,cardId) { return this.#need('cards').freeze(ownerId,cardId); }
  unfreezeCard(ownerId,cardId) { return this.#need('cards').unfreeze(ownerId,cardId); }
  closeCard(ownerId,cardId) { return this.#need('cards').close(ownerId,cardId); }
  decideCardAuthorization(request) { return this.#need('cards').authorize(request); }
  applyCardAuthorizationEvidence(authorizationId,evidence) { return this.#need('cards').applyAuthorizationEvidence(authorizationId,evidence); }

  // Lockboxes and mailed payments.
  createLockbox(request) { return this.#need('lockboxes').createLockbox(request); }
  activateLockbox(lockboxId,activation) { return this.#need('lockboxes').activateLockbox(lockboxId,activation); }
  listLockboxes(ownerId) { return this.#need('lockboxes').listLockboxes(ownerId); }
  createLockboxPayment(request) { return this.#need('lockboxes').createMailedPayment(request); }
  getLockboxPayment(ownerId,id) { return this.#need('lockboxes').getMailedPayment(ownerId,id); }
  applyLockboxPaymentEvidence(id,evidence) { return this.#need('lockboxes').applyVerifiedEvidence(id,evidence); }

  // Entity onboarding (person/business, KYC/KYB).
  createEntity(request) { return this.#need('entities').createEntity(request); }
  getEntity(ownerId,entityId) { return this.#need('entities').get(ownerId,entityId); }
  listEntities(ownerId) { return this.#need('entities').list(ownerId); }
  applyEntityVerificationEvidence(entityId,evidence) { return this.#need('entities').applyVerificationEvidence(entityId,evidence); }
  resubmitEntity(ownerId,entityId,request) { return this.#need('entities').resubmit(ownerId,entityId,request); }

  inspect() {
    return Object.freeze({
      architecture:'GMM_INTERNAL_CAPABILITIES',
      external_bank:'welcome',
      destinations_only:true,
      third_party_dependency:false,
      third_party_authentication:false,
      external_increase_dependency:false,
      external_increase_authentication:false,
      capabilities:Object.freeze({
        internal_accounts_and_numbering:'implemented_in_gmm',
        internal_account_routing:'implemented_in_gmm',
        internal_account_transfers:this.internalTransfers ? 'implemented_in_gmm' : 'activation_inputs_missing',
        ledger_and_balances:'gmm_ledger',
        inbound_payment_evidence:this.inboundPayments ? 'implemented_source_requires_verified_evidence' : 'activation_inputs_missing',
        outbound_payment_lifecycle:'gmm_transfer_engine',
        authorization_and_controls:'gmm_authorization',
        webhook_event_intake:'gmm_webhook_inbox',
        reconciliation:'gmm_reconciliation',
        recovery:'gmm_recovery_worker',
        rail_specific_transfers:this.railTransfers ? 'implemented_source_fail_closed_until_welcome_evidence' : 'activation_inputs_missing',
        check_deposits:this.checkDeposits ? 'implemented_source_requires_verified_evidence' : 'activation_inputs_missing',
        check_mailing:this.checkMailing ? 'implemented_source_fail_closed_until_welcome_evidence' : 'activation_inputs_missing',
        debit_cards_and_controls:this.cards ? 'implemented_source_requires_welcome_card_evidence' : 'activation_inputs_missing',
        lockboxes:this.lockboxes ? 'implemented_source_requires_verified_evidence' : 'activation_inputs_missing',
        entity_onboarding:this.entities ? 'implemented_source_requires_welcome_identity_evidence' : 'activation_inputs_missing'
      }),
      capability_activation:Object.freeze({
        rail_transfers:this.railTransfers?.inspect() ?? null,
        check_deposits:this.checkDeposits?.inspect() ?? null,
        check_mailing:this.checkMailing?.inspect() ?? null,
        cards:this.cards?.inspect() ?? null,
        lockboxes:this.lockboxes?.inspect() ?? null,
        entities:this.entities?.inspect() ?? null
      })
    });
  }
}

/** Legacy import name; internal GMM capabilities only, no external company. */
export const IncreaseCapabilityArchitecture = GmmInternalCapabilityArchitecture;
