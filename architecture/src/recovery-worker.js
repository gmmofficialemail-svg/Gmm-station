/**
 * Durable recovery worker. Verified webhooks are wake-up signals only: the
 * worker re-queries the institution and never treats webhook payload fields
 * as settlement evidence or resubmits a payment.
 */
export class GmmRecoveryWorker {
  constructor({ webhookInbox, gmm, unitBanking = null, logger = () => {}, clock = () => Date.now() }) {
    if (!webhookInbox || typeof webhookInbox.processNext !== 'function') throw new Error('RECOVERY_WEBHOOK_INBOX_REQUIRED');
    if (!gmm || typeof gmm.findTransferByProviderReference !== 'function' || typeof gmm.reconcileTransfer !== 'function') throw new Error('RECOVERY_GMM_FACADE_REQUIRED');
    this.inbox = webhookInbox;
    this.gmm = gmm;
    this.unitBanking = unitBanking;
    this.logger = logger;
    this.clock = clock;
    this.running = false;
    this.timer = null;
    this.inFlight = false;
  }

  async runOnce() {
    return this.inbox.processNext(async item => {
      if (item.provider === 'unit') {
        if (!this.unitBanking || typeof this.unitBanking.processWebhookEvent !== 'function') {
          throw new Error('UNIT_BANKING_NOT_CONFIGURED');
        }
        return this.unitBanking.processWebhookEvent(item);
      }
      if (item.provider !== 'institution') throw new Error('RECOVERY_PROVIDER_UNSUPPORTED');
      const providerReference = item.providerObjectId ?? item.rawPayload?.data?.id;
      if (typeof providerReference !== 'string' || !providerReference.trim()) throw new Error('RECOVERY_PROVIDER_REFERENCE_MISSING');
      const transfer = await this.gmm.findTransferByProviderReference(providerReference);
      if (!transfer) throw new Error('RECOVERY_TRANSFER_NOT_FOUND_FOR_PROVIDER_REFERENCE');
      if (!['submitted', 'processing', 'ambiguous'].includes(transfer.state)) {
        return { transferId: transfer.id, state: transfer.state, reconciled: false, reason: 'TRANSFER_NOT_RECONCILABLE' };
      }
      // Provider status is fetched independently; webhook content never settles funds.
      const reconciled = await this.gmm.reconcileTransfer(transfer.id);
      return { transferId: reconciled.id, state: reconciled.state, reconciled: true };
    });
  }

  start({ intervalMs = 5000 } = {}) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 300000) throw new Error('RECOVERY_WORKER_INTERVAL_INVALID');
    if (this.running) return false;
    this.running = true;
    const tick = async () => {
      if (!this.running) return;
      if (!this.inFlight) {
        this.inFlight = true;
        try {
          const result = await this.runOnce();
          if (result) this.logger({ event: 'gmm_recovery_processed', result });
        } catch (error) {
          this.logger({ event: 'gmm_recovery_failed', code: error?.message ?? 'UNKNOWN', at: new Date(this.clock()).toISOString() });
        } finally { this.inFlight = false; }
      }
      if (this.running) this.timer = setTimeout(tick, intervalMs);
    };
    this.timer = setTimeout(tick, 0);
    return true;
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
