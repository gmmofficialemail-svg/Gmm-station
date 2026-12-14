import { randomUUID } from 'node:crypto';
import { GmmEvidenceCreditEngine } from './evidence-credits.js';
import { idempotentCreate, getOwned, listRecords, requireIdempotencyKey } from './capability-records.js';

/**
 * Lockboxes inside GMM: a lockbox record per owner account, and inbound
 * mailed-payment intents that credit that account only on verified evidence.
 * The physical mailing address is supplied by the institution that operates
 * the lockbox; GMM stores only a reference to it and never invents one.
 */
const REF = /^[A-Za-z0-9_.:-]{8,256}$/;

export class GmmLockboxService {
  constructor({ records, accountStore, ledger, clearingAccountId = null, verifyMailedPaymentEvidence = null, clock = () => new Date() }) {
    if (!records?.lockboxes || typeof records.transact !== 'function') throw new Error('GMM_LOCKBOX_RECORD_STORE_REQUIRED');
    this.records = records; this.accountStore = accountStore; this.clock = clock;
    this.engine = new GmmEvidenceCreditEngine({ records, collection: 'lockboxPayments', scope: 'gmm-lockbox-payment', codePrefix: 'GMM_LOCKBOX_PAYMENT', accountStore, ledger, clearingAccountId, verifyEvidence: verifyMailedPaymentEvidence, clock });
  }

  async createLockbox({ ownerId, accountId, description = null, idempotencyKey }) {
    requireIdempotencyKey(idempotencyKey, 'GMM_LOCKBOX_IDEMPOTENCY_KEY_INVALID');
    if (description !== null && (typeof description !== 'string' || description.length > 140)) throw new Error('GMM_LOCKBOX_DESCRIPTION_INVALID');
    const account = await this.accountStore.getAccount(accountId);
    if (!ownerId || !account || account.ownerId !== ownerId || account.status !== 'active') throw new Error('GMM_LOCKBOX_ACCOUNT_INVALID');
    return idempotentCreate(this.records, {
      scope: 'gmm-lockbox', ownerId, idempotencyKey, collection: 'lockboxes', conflictCode: 'GMM_LOCKBOX_IDEMPOTENCY_CONFLICT',
      requestFingerprint: JSON.stringify({ ownerId, accountId, description }),
      build: () => { const now = this.clock().toISOString(); return { id: randomUUID(), ownerId, accountId, description, status: 'pending_institution_address', mailingAddressReference: null, createdAt: now, updatedAt: now }; }
    });
  }

  /** Activation uses the institution-issued address reference only. */
  async activateLockbox(lockboxId, { mailingAddressReference }) {
    if (typeof mailingAddressReference !== 'string' || !REF.test(mailingAddressReference)) throw new Error('GMM_LOCKBOX_ADDRESS_REFERENCE_REQUIRED');
    return this.records.transact(async tx => {
      const lockbox = tx.lockboxes.get(lockboxId); if (!lockbox) throw new Error('GMM_LOCKBOX_NOT_FOUND');
      if (lockbox.status === 'active') { if (lockbox.mailingAddressReference !== mailingAddressReference) throw new Error('GMM_LOCKBOX_ADDRESS_CONFLICT'); return structuredClone(lockbox); }
      if (lockbox.status !== 'pending_institution_address') throw new Error('GMM_LOCKBOX_STATE_INVALID');
      lockbox.status = 'active'; lockbox.mailingAddressReference = mailingAddressReference; lockbox.updatedAt = this.clock().toISOString();
      return structuredClone(lockbox);
    });
  }

  async setLockboxStatus(ownerId, lockboxId, status) {
    if (!['active','disabled'].includes(status)) throw new Error('GMM_LOCKBOX_STATUS_INVALID');
    return this.records.transact(async tx => {
      const lockbox = tx.lockboxes.get(lockboxId);
      if (!lockbox || lockbox.ownerId !== ownerId) throw new Error('GMM_LOCKBOX_NOT_FOUND');
      if (status === 'active' && !lockbox.mailingAddressReference) throw new Error('GMM_LOCKBOX_ADDRESS_REFERENCE_REQUIRED');
      lockbox.status = status; lockbox.updatedAt = this.clock().toISOString();
      return structuredClone(lockbox);
    });
  }

  async createMailedPayment({ ownerId, lockboxId, amountMinor, currency = 'USD', itemReference, idempotencyKey }) {
    const lockbox = await this.getLockbox(ownerId, lockboxId);
    if (lockbox.status !== 'active') throw new Error('GMM_LOCKBOX_NOT_ACTIVE');
    if (typeof itemReference !== 'string' || !REF.test(itemReference)) throw new Error('GMM_LOCKBOX_ITEM_REFERENCE_REQUIRED');
    return this.engine.createIntent({ ownerId, accountId: lockbox.accountId, amountMinor, currency, idempotencyKey, sourceReference: `lockbox:${lockboxId}:${itemReference}`, details: { lockboxId, itemReference } });
  }

  applyVerifiedEvidence(id, evidence) { return this.engine.applyVerifiedEvidence(id, evidence); }
  getMailedPayment(ownerId, id) { return this.engine.get(ownerId, id); }
  getLockbox(ownerId, id) { return getOwned(this.records, 'lockboxes', ownerId, id, 'GMM_LOCKBOX_NOT_FOUND'); }
  listLockboxes(ownerId) { return listRecords(this.records, 'lockboxes', item => item.ownerId === ownerId); }
  inspect() { return Object.freeze({ ...this.engine.activation }); }
}
