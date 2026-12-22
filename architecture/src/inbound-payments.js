import { createHash, randomUUID } from 'node:crypto';

const digest=value=>createHash('sha256').update(value,'utf8').digest('hex');
const fingerprint=value=>digest(JSON.stringify({ownerId:value.ownerId,accountId:value.accountId,amountMinor:value.amountMinor,currency:value.currency,sourceReference:value.sourceReference}));

/** Evidence-gated inbound crediting into a GMM owner account. */
export class GmmInboundPaymentService {
  constructor({ store, clearingAccountId, verifyInboundEvidence, clock=()=>new Date() }) {
    if (!store || typeof store.transact!=='function' || typeof store.getAccount!=='function') throw new Error('GMM_INBOUND_STORE_REQUIRED');
    if (!clearingAccountId) throw new Error('GMM_INBOUND_CLEARING_ACCOUNT_REQUIRED');
    if (typeof verifyInboundEvidence!=='function') throw new Error('GMM_INBOUND_EVIDENCE_VERIFIER_REQUIRED');
    Object.assign(this,{store,clearingAccountId,verifyInboundEvidence,clock});
  }

  async createIntent({ ownerId, accountId, amountMinor, currency='USD', sourceReference, idempotencyKey }) {
    if (!ownerId || !accountId || typeof sourceReference!=='string' || sourceReference.length<1 || sourceReference.length>256 || typeof idempotencyKey!=='string' || idempotencyKey.length<16 || idempotencyKey.length>256) throw new Error('GMM_INBOUND_FIELDS_REQUIRED');
    if (!Number.isSafeInteger(amountMinor) || amountMinor<=0 || currency!=='USD') throw new Error('GMM_INBOUND_AMOUNT_INVALID');
    const account=await this.store.getAccount(accountId);
    if (!account || account.ownerId!==ownerId || account.status!=='active') throw new Error('GMM_INBOUND_DESTINATION_ACCOUNT_INVALID');
    const key=digest(`${ownerId}:${idempotencyKey}`);
    const requestFingerprint=fingerprint({ownerId,accountId,amountMinor,currency,sourceReference});
    return this.store.transact(async tx=>{
      const prior=tx.idempotency.get(`inbound:${key}`);
      if (prior) {
        if (prior.requestFingerprint!==requestFingerprint) throw new Error('GMM_INBOUND_IDEMPOTENCY_CONFLICT');
        return structuredClone(prior);
      }
      const priorSource=[...tx.inboundPayments.values()].find(item=>item.sourceReference===sourceReference);
      if (priorSource) {
        if (priorSource.requestFingerprint!==requestFingerprint) throw new Error('GMM_INBOUND_SOURCE_REFERENCE_CONFLICT');
        return structuredClone(priorSource);
      }
      const now=this.clock().toISOString();
      const payment={id:randomUUID(),ownerId,accountId,amountMinor,currency,sourceReference,idempotencyHash:key,requestFingerprint,status:'pending_evidence',evidenceReference:null,createdAt:now,updatedAt:now};
      tx.inboundPayments.set(payment.id,payment);
      tx.idempotency.set(`inbound:${key}`,payment);
      return structuredClone(payment);
    });
  }

  async applyVerifiedEvidence(paymentId,evidence) {
    const payment=await this.get(paymentId);
    const verified=await this.verifyInboundEvidence(evidence,payment);
    if (!verified?.verified || typeof verified.evidenceReference!=='string' || !verified.evidenceReference || verified.evidenceReference.length>256 || verified.sourceReference!==payment.sourceReference || verified.amountMinor!==payment.amountMinor || verified.currency!==payment.currency) throw new Error('GMM_INBOUND_EVIDENCE_INVALID');
    // Bound-evidence fields, when the verifier supplies them (the
    // production evidence-gates verifier always does), must match the
    // payment and this clearing account, with funded clearing proven.
    if ((verified.accountId!==undefined && verified.accountId!==payment.accountId) ||
        (verified.ownerId!==undefined && verified.ownerId!==payment.ownerId) ||
        (verified.clearingAccountId!==undefined && verified.clearingAccountId!==this.clearingAccountId) ||
        (verified.fundedClearing!==undefined && (verified.fundedClearing!==true ||
          !Number.isSafeInteger(verified.fundedAmountMinor) || verified.fundedAmountMinor<payment.amountMinor))) throw new Error('GMM_INBOUND_EVIDENCE_INVALID');
    return this.store.transact(async tx=>{
      const current=tx.inboundPayments.get(paymentId);
      if (!current) throw new Error('GMM_INBOUND_PAYMENT_NOT_FOUND');
      if (current.status==='posted') {
        if (current.evidenceReference!==verified.evidenceReference) throw new Error('GMM_INBOUND_EVIDENCE_CONFLICT');
        return structuredClone(current);
      }
      if (current.status!=='pending_evidence') throw new Error('GMM_INBOUND_STATE_NOT_POSTABLE');
      const clearing=tx.accounts.get(this.clearingAccountId);
      const destination=tx.accounts.get(current.accountId);
      if (!clearing || clearing.accountKind!=='internal_clearing' || clearing.status!=='active' || !destination || destination.ownerId!==current.ownerId || destination.status!=='active') throw new Error('GMM_INBOUND_LEDGER_ACCOUNT_INVALID');
      if (clearing.balanceMinor-clearing.reservedMinor<current.amountMinor) throw new Error('GMM_INBOUND_CLEARING_FUNDS_NOT_AVAILABLE');
      const reference=`inbound:${current.id}`;
      const prior=tx.journals.get(reference);
      if (prior) throw new Error('GMM_INBOUND_JOURNAL_ALREADY_EXISTS');
      clearing.balanceMinor-=current.amountMinor;
      destination.balanceMinor+=current.amountMinor;
      const now=this.clock().toISOString();
      tx.journals.set(reference,{id:randomUUID(),reference,kind:'verified_inbound_payment',amountMinor:current.amountMinor,currency:current.currency,debitAccountId:clearing.id,creditAccountId:destination.id,createdAt:now,immutable:true,evidenceReference:verified.evidenceReference});
      current.status='posted'; current.evidenceReference=verified.evidenceReference; current.updatedAt=now;
      return structuredClone(current);
    });
  }

  async get(paymentId) {
    if (typeof this.store.getInboundPayment==='function') {
      const payment=await this.store.getInboundPayment(paymentId);
      if (payment) return payment;
    }
    const payment=this.store.inboundPayments?.get(paymentId);
    if (!payment) throw new Error('GMM_INBOUND_PAYMENT_NOT_FOUND');
    return structuredClone(payment);
  }

  async getForOwner(ownerId,paymentId) {
    const payment=await this.get(paymentId);
    if (payment.ownerId!==ownerId) throw new Error('GMM_INBOUND_PAYMENT_NOT_FOUND');
    return payment;
  }
}
