import { listGmmStations } from './station-imports.js';
import { ALL_GMM_ARCHITECTURES, architecturePlacement } from './architecture-manifest.js';
import { gmmAccountCapabilities } from './gmm-account-capabilities.js';
import { architectureSlotReport } from './architecture-slots.js';
import { SendingCapability } from './sending-readiness.js';
import { CardCapability } from './card-readiness.js';
import { capabilityMapReport } from './capability-engine.js';
import { capabilitySourcesReport } from './capability-sources.js';
import { capability120Report } from './capability-map-120.js';
/**
 * Superwoman master-control boundary. It is the single application-facing
 * orchestrator for the five GMM systems: control, authorization, ledger,
 * external movement, and settlement/recovery. Security decisions remain in
 * their owning modules; this layer coordinates them without bypasses.
 */
export class SuperwomanMasterControl {
  constructor({ gmm, ledger, authorizationPolicy, ownership, sponsorship, accountDirectory, accountInfrastructure, capabilityArchitecture, reconciliation, recoveryWorker, readiness, sendingCapability = null, cardCapability = null, env = process.env }) {
    if (!gmm || typeof gmm.createTransfer !== 'function' || typeof gmm.executeTransfer !== 'function' || typeof gmm.reconcileTransfer !== 'function') {
      throw new Error('MASTER_CONTROL_GMM_FACADE_REQUIRED');
    }
    if (!ledger || typeof ledger.balance !== 'function') throw new Error('MASTER_CONTROL_LEDGER_REQUIRED');
    if (!authorizationPolicy || typeof authorizationPolicy.authorize !== 'function') throw new Error('MASTER_CONTROL_AUTHORIZATION_REQUIRED');
    if (!ownership || !sponsorship || !accountDirectory || !accountInfrastructure || !capabilityArchitecture) throw new Error('MASTER_CONTROL_IDENTITY_SYSTEMS_REQUIRED');
    if (!reconciliation || typeof reconciliation.run !== 'function') throw new Error('MASTER_CONTROL_RECONCILIATION_REQUIRED');
    if (!recoveryWorker || typeof recoveryWorker.runOnce !== 'function') throw new Error('MASTER_CONTROL_RECOVERY_REQUIRED');
    if (typeof readiness !== 'function') throw new Error('MASTER_CONTROL_READINESS_REQUIRED');
    Object.assign(this, { gmm, ledger, authorizationPolicy, ownership, sponsorship, accountDirectory, accountInfrastructure, capabilityArchitecture, reconciliation, recoveryWorker, readiness,
      sendingCapability: sendingCapability ?? new SendingCapability({ env }),
      cardCapability: cardCapability ?? new CardCapability({ env }), env });
    Object.freeze(this);
  }

  // All delivery intents pass through TransferService, which invokes the
  // authorization policy before reserving ledger funds.
  createTransfer(request) { return this.gmm.createTransfer(request); }
  executeTransfer(transferId) { return this.gmm.executeTransfer(transferId); }
  reconcileTransfer(transferId) { return this.gmm.reconcileTransfer(transferId); }
  getTransfer(transferId) { return this.gmm.getTransfer(transferId); }
  cancelPreparedTransfer(transferId) { return this.gmm.cancelPreparedTransfer(transferId); }
  getBalance(accountId) { return this.ledger.balance(accountId); }
  listOwnerAccounts(ownerId) { return this.accountInfrastructure.listOwnerAccounts(ownerId); }
  openOwnerAccount(request) { return this.accountInfrastructure.openOwnerAccount(request); }
  inspectCapabilities() { return this.capabilityArchitecture.inspect(); }
  // GMM account capabilities: architecture of a GMM-owned business account
  // configured into the funded GMM account, under Superwoman. No outside
  // account or money is used; no third party in code; count stays 31.
  inspectAccountCapabilities() { return gmmAccountCapabilities(); }
  resolveInternalRoutingCode(ownerId,code) { return this.capabilityArchitecture.resolveInternalRoutingCode(ownerId,code); }
  createInternalTransfer(request) { return this.capabilityArchitecture.createInternalTransfer(request); }
  createInboundPayment(request) { return this.capabilityArchitecture.createInboundPayment(request); }
  getInboundPayment(ownerId,paymentId) { return this.capabilityArchitecture.getInboundPayment(ownerId,paymentId); }
  applyVerifiedInboundEvidence(paymentId,evidence) { return this.capabilityArchitecture.applyVerifiedInboundEvidence(paymentId,evidence); }
  requestCard(r){return this.capabilityArchitecture.requestCard(r);}
  applyCardIssuanceEvidence(id,e){return this.capabilityArchitecture.applyCardIssuanceEvidence(id,e);}
  listCards(ownerId){return this.capabilityArchitecture.listCards(ownerId);}
  freezeCard(o,id){return this.capabilityArchitecture.freezeCard(o,id);}
  unfreezeCard(o,id){return this.capabilityArchitecture.unfreezeCard(o,id);}
  listLedgerEntries(query) { return this.ledger.journalEntries(query); }
  listStations() { return listGmmStations(); }
  applyVerifiedTransferEvidence(transferId, evidence) { return this.gmm.applyVerifiedTransferEvidence(transferId, evidence); }

  // Statement reconciliation and webhook recovery are explicit control-plane
  // operations, separate from payment submission and never dispatch a payment.
  reconcileAccount(statementRange) { return this.reconciliation.run(statementRange); }
  processRecoveryEvent() { return this.recoveryWorker.runOnce(); }
  getReadiness() { return this.readiness(); }

  async inspect() {
    const readiness = await this.readiness();
    return Object.freeze({
      architecture: 'GMM_UNIFIED_SUPERWOMAN',
      controller: 'available',
      authorization: 'composed',
      ledger: 'composed',
      capabilityArchitecture: this.capabilityArchitecture.inspect(),
      paymentProcessor: 'none_gmm_owned',
      staticKeyPolicy: 'forbidden_workload_identity_required',
      externalMoneyMovement: readiness.directReady ? 'direct_gmm_straight_shot' : 'blocked_direct_delivery_door_not_configured',
      outgoingMode: 'direct_gmm_straight_shot', endpointStatus: readiness.endpointStatus ?? 'direct_gmm_straight_shot', directReady: readiness.directReady === true, destinations: readiness.destinations ?? null, directMissing: readiness.directMissing ?? [], externalProviderInCode: false, architecturesTotal: ALL_GMM_ARCHITECTURES.length,
      architecturePlacement: architecturePlacement(),
      architectureSlots: architectureSlotReport(),
      sendingReadiness: this.sendingCapability.readiness(),
      cardReadiness: this.cardCapability.readiness(),
      capabilityEngine: capabilityMapReport(),
      capabilitySources: capabilitySourcesReport({ env: this.env ?? process.env }),
      capabilities120: (() => { const r = capability120Report({ env: this.env ?? process.env }); const { capabilities, ...summary } = r; return summary; })(),
      accountCapabilities: gmmAccountCapabilities(),
      settlementAndRecovery: 'direct_delivery_bound_evidence_then_reconcile_receipt_last',
      ready: readiness.ready === true,
      detail: readiness.detail
    });
  }
}
