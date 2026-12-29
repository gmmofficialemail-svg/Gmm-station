import { createHash } from 'node:crypto';

/** Immediate owner-scoped transfer between GMM internal accounts only. */
export class GmmInternalTransferService {
  constructor({ store, ledger, authorizationPolicy }) {
    if (!store || typeof store.getAccount!=='function' || !ledger || typeof ledger.postOwnerTransfer!=='function' || typeof authorizationPolicy?.authorizeInternalTransfer!=='function') throw new Error('GMM_INTERNAL_TRANSFER_DEPENDENCIES_REQUIRED');
    this.store=store; this.ledger=ledger; this.authorizationPolicy=authorizationPolicy;
  }

  async transfer({ ownerId, sourceAccountId, destinationAccountId, amountMinor, currency='USD', idempotencyKey }) {
    if (typeof ownerId!=='string' || !ownerId.trim() || !sourceAccountId || !destinationAccountId || typeof idempotencyKey!=='string' || idempotencyKey.length<16 || idempotencyKey.length>256) throw new Error('GMM_INTERNAL_TRANSFER_FIELDS_REQUIRED');
    if (sourceAccountId===destinationAccountId || !Number.isSafeInteger(amountMinor) || amountMinor<=0 || currency!=='USD') throw new Error('GMM_INTERNAL_TRANSFER_AMOUNT_OR_ACCOUNT_INVALID');
    const [source,destination]=await Promise.all([this.store.getAccount(sourceAccountId),this.store.getAccount(destinationAccountId)]);
    if (!source || !destination || source.ownerId!==ownerId || destination.ownerId!==ownerId || source.status!=='active' || destination.status!=='active') throw new Error('GMM_INTERNAL_TRANSFER_ACCOUNT_NOT_FOUND');
    if (source.currency!==currency || destination.currency!==currency) throw new Error('GMM_INTERNAL_TRANSFER_CURRENCY_MISMATCH');
    const authorization=await this.authorizationPolicy.authorizeInternalTransfer({ownerId,sourceAccountId,destinationAccountId,amountMinor,currency});
    if (!authorization?.approved) throw new Error('GMM_INTERNAL_TRANSFER_NOT_AUTHORIZED');
    const key=createHash('sha256').update(`${ownerId}:${idempotencyKey}`).digest('hex');
    const reference=`gmm-internal-transfer:${key}`;
    const journal=await this.ledger.postOwnerTransfer({ownerId,debitAccountId:sourceAccountId,creditAccountId:destinationAccountId,amountMinor,currency,reference,kind:'internal_account_transfer'});
    return Object.freeze({transferId:reference,status:'posted',ownerId,sourceAccountId,destinationAccountId,amountMinor,currency,journalReference:journal.reference,createdAt:journal.createdAt,authorizationReference:authorization.authorizationReference ?? authorization.consentReference ?? authorization.reference ?? null});
  }
}
