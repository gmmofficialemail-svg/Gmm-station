import { validateInstitutionRailAdapter } from './payment-engine.js';
import { randomUUID, createHash } from 'node:crypto';
const TRANSITIONS = {
  created: ['authorizing','failed'], authorizing: ['verified','failed'], verified: ['authorized','failed'],
  authorized: ['reserved','failed'], reserved: ['submitted','failed','ambiguous'], submitted: ['processing','settled','failed','ambiguous'],
  processing: ['settled','failed','ambiguous'], ambiguous: ['processing','settled','failed'], settled: [], failed: []
};
const fingerprint = x => createHash('sha256').update(JSON.stringify({ ownerId:x.ownerId, entityId:x.entityId ?? null, sponsorId:x.sponsorId ?? null, programId:x.programId ?? null, sourceAccountId:x.sourceAccountId, institutionSourceAccountId:x.institutionSourceAccountId ?? null, destinationToken:x.destinationToken, destination:x.destination ?? null, amountMinor:x.amountMinor, currency:x.currency ?? 'USD' })).digest('hex');

export class TransferService {
  constructor({ ledger, store, railAdapter = null, payoutAdapter = null, recipientVerifier, authorizationPolicy, settlementAccountId = null, verifyStatusEvidence = null, requireInstitutionSourceAccountId = false }) {
    if (railAdapter && payoutAdapter) throw new Error('TRANSFER_PROVIDER_ADAPTER_CONFLICT');
    this.ledger = ledger; this.store = store; this.rail = payoutAdapter ?? railAdapter; this.payoutProvider = Boolean(payoutAdapter);
    if (railAdapter) this.railIdentity = validateInstitutionRailAdapter(railAdapter);
    else if (payoutAdapter) {
      if (payoutAdapter.providerType !== 'payout' || typeof payoutAdapter.providerId !== 'string' || !payoutAdapter.providerId || typeof payoutAdapter.submit !== 'function' || typeof payoutAdapter.status !== 'function') throw new Error('PAYOUT_PROVIDER_ADAPTER_INVALID');
      this.railIdentity = Object.freeze({ providerId:payoutAdapter.providerId });
    }
    this.verifyRecipient = recipientVerifier; this.authorize = typeof authorizationPolicy === 'function' ? authorizationPolicy : authorizationPolicy?.authorize?.bind(authorizationPolicy);
    this.settlementAccountId = settlementAccountId; this.verifyStatusEvidence = verifyStatusEvidence; this.requireInstitutionSourceAccountId = requireInstitutionSourceAccountId;
  }
  async create({ ownerId, entityId, sponsorId, programId, mandateReference, sourceAccountId, institutionSourceAccountId, destinationToken, destination = null, amountMinor, idempotencyKey, currency = 'USD' }) {
    if (!ownerId || !sourceAccountId || !destinationToken || !idempotencyKey) throw new Error('REQUIRED_TRANSFER_FIELDS_MISSING');
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') throw new Error('INVALID_AMOUNT_OR_CURRENCY');
    const key = createHash('sha256').update(`${ownerId}:${idempotencyKey}`).digest('hex');
    const requestFingerprint = fingerprint({ ownerId, entityId, sponsorId, programId, sourceAccountId, institutionSourceAccountId, destinationToken, destination, amountMinor, currency });
    return this.store.transact(async tx => {
      const prior = tx.idempotency.get(`transfer:${key}`);
      if (prior) {
        if (prior.requestFingerprint !== requestFingerprint) throw new Error('IDEMPOTENCY_KEY_PAYLOAD_CONFLICT');
        return structuredClone(prior);
      }
      const now = new Date().toISOString();
      const transfer = { id: randomUUID(), ownerId, entityId:entityId ?? null, sponsorId:sponsorId ?? null, programId:programId ?? null, mandateReference:mandateReference ?? null, sourceAccountId, institutionSourceAccountId:institutionSourceAccountId ?? null, destinationToken, destination: destination ?? null, amountMinor, currency, state: 'created', providerName:this.railIdentity?.providerId ?? 'gmm-internal', idempotencyHash: key, requestFingerprint, providerReference: null, createdAt: now, history: [{ state: 'created', at: now }] };
      tx.transfers.set(transfer.id, transfer); tx.idempotency.set(`transfer:${key}`, transfer);
      return structuredClone(transfer);
    });
  }
  async move(transferId) {
    // Claim before network work so concurrent callers cannot dispatch twice.
    const t = await this.store.transact(async tx => {
      const current = tx.transfers.get(transferId); if (!current) throw new Error('TRANSFER_NOT_FOUND');
      if (current.state !== 'created') return null;
      this.#transition(current, 'authorizing'); return structuredClone(current);
    });
    if (!t) return this.get(transferId);
    if (this.requireInstitutionSourceAccountId && !t.institutionSourceAccountId) {
      await this.#failBeforeDispatch(transferId, 'INSTITUTION_SOURCE_ACCOUNT_BINDING_REQUIRED');
      throw new Error('INSTITUTION_SOURCE_ACCOUNT_BINDING_REQUIRED');
    }
    if (this.requireInstitutionSourceAccountId && !(t.institutionSourceAccountId ??= t.sourceAccountId)) { await this.#failBeforeDispatch(transferId, 'INSTITUTION_SOURCE_ACCOUNT_BINDING_REQUIRED'); throw new Error('INSTITUTION_SOURCE_ACCOUNT_BINDING_REQUIRED'); }
    if (!this.rail) { await this.#failBeforeDispatch(transferId, 'EXTERNAL_RAIL_NOT_PROVISIONED'); throw new Error('EXTERNAL_RAIL_NOT_PROVISIONED'); }
    if (typeof this.authorize !== 'function' || typeof this.verifyRecipient !== 'function') { await this.#failBeforeDispatch(transferId, 'POLICY_NOT_CONFIGURED'); throw new Error('AUTHORIZATION_OR_RECIPIENT_POLICY_NOT_CONFIGURED'); }
    try {
      const authorization = await this.authorize({ ownerId:t.ownerId, entityId:t.entityId, sponsorId:t.sponsorId, programId:t.programId, mandateReference:t.mandateReference, sourceAccountId:t.sourceAccountId, amountMinor:t.amountMinor, currency:t.currency, destinationToken:t.destinationToken });
      if (!authorization?.approved || !authorization?.mandateReference) throw new Error('TRANSFER_NOT_AUTHORIZED');
      const verified = await this.verifyRecipient({ ownerId:t.ownerId, destinationToken:t.destinationToken, ...(this.payoutProvider && t.destination ? { destination:t.destination } : {}) });
      const recipientReference = verified?.recipientReference ?? verified?.institutionReference;
      const recipientAccepted = this.payoutProvider ? verified?.accepted === true : verified?.verified === true;
      if (!recipientAccepted || !recipientReference) throw new Error('RECIPIENT_NOT_VERIFIED');
      await this.store.transact(async tx => {
        const current = tx.transfers.get(transferId); if (current.state !== 'authorizing') throw new Error('TRANSFER_CLAIM_LOST');
        this.#transition(current, 'verified'); this.#transition(current, 'authorized'); current.authorizationReference = authorization.mandateReference; current.recipientVerificationReference = this.payoutProvider ? verified.consentReference : recipientReference;
      });
      // Reserve funds and advance the transfer in one serializable store
      // transaction. A crash cannot leave a hold without a matching state.
      if (typeof this.ledger.reserveInTransaction !== 'function') throw new Error('ATOMIC_RESERVATION_NOT_CONFIGURED');
      await this.store.transact(async tx => {
        const current = tx.transfers.get(transferId);
        if (!current || current.state !== 'authorized') throw new Error('TRANSFER_NOT_AUTHORIZED_FOR_RESERVATION');
        this.ledger.reserveInTransaction(tx, { accountId:t.sourceAccountId, amountMinor:t.amountMinor, transferId:t.id });
        this.#transition(current, 'reserved');
      });
      const result = await this.rail.submit({ transferId:t.id, sourceAccountId:t.institutionSourceAccountId ?? t.sourceAccountId, amountMinor:t.amountMinor, currency:t.currency, recipientReference, idempotencyKey:t.idempotencyHash, ...(this.payoutProvider && t.destination ? { destination:t.destination } : {}) });
      await this.store.transact(async tx => {
        const current=tx.transfers.get(transferId);
        if (!result?.accepted || !result?.providerReference) {
          if (result?.state === 'incomplete' || result?.state === 'failed') {
            // Incomplete: nothing was dispatched, release the reservation
            // so the money stays in the balance.
            this.#transition(current,'failed'); current.lastErrorCode=String(result.reason ?? 'DELIVERY_INCOMPLETE').slice(0,120);
            this.ledger.releaseInTransaction(tx, { transferId });
          } else { this.#transition(current,'ambiguous'); current.lastErrorCode='RAIL_ACCEPTANCE_UNCONFIRMED'; }
          return;
        }
        current.providerReference=result.providerReference; current.providerRecipientReference=recipientReference; this.#transition(current,'submitted');
      });
      return this.get(transferId);
    } catch (err) {
      const current = await this.get(transferId);
      if (['reserved','submitted','processing','ambiguous'].includes(current.state)) {
        // Once dispatch may have happened, never release or retry automatically.
        if (current.state === 'reserved') await this.#markAmbiguous(transferId, 'RAIL_OUTCOME_UNKNOWN');
      } else {
        await this.#failBeforeDispatch(transferId, err.message || 'PRE_DISPATCH_FAILURE');
      }
      if (err.message === 'EXTERNAL_RAIL_NOT_PROVISIONED' || err.message === 'AUTHORIZATION_OR_RECIPIENT_POLICY_NOT_CONFIGURED') throw err;
      return this.get(transferId);
    }
  }
  async reconcileFromProvider(transferId) {
    if (!this.rail || typeof this.rail.status !== 'function') throw new Error('RAIL_STATUS_RECONCILIATION_NOT_CONFIGURED');
    let transfer = await this.get(transferId);
    // PayPal's stable sender_batch_id makes an ambiguous POST safely
    // recoverable: a duplicate response links to the original payout batch.
    // This is a provider-idempotent lookup, not a new payment instruction.
    if (transfer.state === 'ambiguous' && !transfer.providerReference && typeof this.rail.recoverAmbiguous === 'function') {
      const recovered = await this.rail.recoverAmbiguous(transfer);
      await this.store.transact(async tx => {
        const current=tx.transfers.get(transferId);
        if (!current || current.state !== 'ambiguous' || current.providerReference) return;
        if (recovered?.accepted && typeof recovered.providerReference === 'string' && recovered.providerReference) {
          current.providerReference=recovered.providerReference;
          current.providerRecipientReference=current.destination?.receiver ?? current.recipientVerificationReference;
          this.#transition(current,'processing');
        } else if (recovered?.state === 'failed') {
          this.#transition(current,'failed');
          current.lastErrorCode=recovered.reason ?? 'PROVIDER_REJECTED_PAYOUT';
          this.ledger.releaseInTransaction(tx,{transferId});
        }
      });
      transfer = await this.get(transferId);
      if (transfer.state === 'failed') return transfer;
    }
    if (!transfer.providerReference) throw new Error('PROVIDER_REFERENCE_REQUIRED_FOR_RECONCILIATION');
    if (!['submitted','processing','ambiguous'].includes(transfer.state)) throw new Error('TRANSFER_STATE_NOT_RECONCILABLE');
    if (!transfer.providerRecipientReference) throw new Error('PROVIDER_RECIPIENT_BINDING_MISSING');
    // Query only. This method never dispatches or retries a payment.
    const expected = {
      transferId: transfer.id,
      sourceAccountId: transfer.institutionSourceAccountId ?? transfer.sourceAccountId,
      recipientReference: transfer.providerRecipientReference,
      amountMinor: transfer.amountMinor,
      currency: transfer.currency,
      ...(this.payoutProvider && transfer.destination ? { destination:transfer.destination } : {})
    };
    const status = await this.rail.status(transfer.providerReference, expected);
    this.#assertEvidenceBinding(status, transfer);
    return this.applyAuthoritativeStatus(transferId, status);
  }
  async applyAuthoritativeStatus(transferId, status) {
    const t = await this.get(transferId);
    // This method changes financial state. It is not receipt stamping:
    // provider identity and exact transfer binding are mandatory here.
    this.#assertEvidenceBinding(status, t);
    if (typeof this.verifyStatusEvidence !== 'function') throw new Error('PROVIDER_STATUS_VERIFIER_NOT_CONFIGURED');
    const evidenceVerified = await this.verifyStatusEvidence(status, t);
    if (evidenceVerified !== true) throw new Error('PROVIDER_STATUS_EVIDENCE_NOT_VERIFIED');
    return this.store.transact(async tx => {
      const current=tx.transfers.get(transferId);
      if (status.state === 'settled') {
        const recipientAccountId = [current.destinationAccountId, current.recipientAccountId, current.destination, current.destinationToken, current.providerRecipientReference].find(id => id && id !== current.sourceAccountId && tx.accounts && tx.accounts.get && tx.accounts.get(id)) || null;
        const settlementAccountId = this.settlementAccountId && this.settlementAccountId !== current.sourceAccountId
          ? this.settlementAccountId : recipientAccountId;
        if (!settlementAccountId || settlementAccountId === current.sourceAccountId) {
          throw new Error('SETTLEMENT_ACCOUNT_NOT_CONFIGURED');
        }
        this.ledger.settleReservationInTransaction(tx, { transferId, settlementAccountId, recipientAccountId, journalReference:`settlement:${current.id}:${status.evidenceId}` });
        if (current.state !== 'settled') this.#transition(current,'settled');
      } else if (status.state === 'processing') {
        if (current.state !== 'processing') this.#transition(current,'processing');
      } else if (status.state === 'failed') {
        if (current.state !== 'failed') this.#transition(current,'failed');
        this.ledger.releaseInTransaction(tx, { transferId });
      } else throw new Error('UNSUPPORTED_PROVIDER_STATE');
      current.statusEvidence={ source:status.source, evidenceId:status.evidenceId, observedAt:new Date().toISOString(),
        ...(Number.isSafeInteger(status.feeMinor) ? { feeMinor:status.feeMinor, feeCurrency:status.feeCurrency ?? null } : {}) };
      return structuredClone(current);
    });
  }
  async get(transferId) { return this.store.transact(async tx => { const t = tx.transfers.get(transferId); if (!t) throw new Error('TRANSFER_NOT_FOUND'); return structuredClone(t); }); }
  #assertEvidenceBinding(status, transfer) {
    const expectedSource = this.railIdentity?.providerId;
    const expectedSourceAccount = transfer.institutionSourceAccountId ?? transfer.sourceAccountId;
    if (!status || !transfer.providerReference || status.providerReference !== transfer.providerReference ||
        !expectedSource || status.source !== expectedSource ||
        status.transferId !== transfer.id || status.sourceAccountId !== expectedSourceAccount ||
        status.recipientReference !== transfer.providerRecipientReference ||
        status.amountMinor !== transfer.amountMinor || status.currency !== transfer.currency ||
        typeof status.evidenceId !== 'string' || !status.evidenceId.trim()) {
      throw new Error('PROVIDER_STATUS_BINDING_MISMATCH');
    }
  }
  async #failBeforeDispatch(id, code) {
    await this.store.transact(async tx => { const t=tx.transfers.get(id); if (t && !['failed','settled','submitted','processing','ambiguous'].includes(t.state)) { if (t.state !== 'failed') this.#transition(t,'failed'); t.lastErrorCode=code; } });
  }
  async #markAmbiguous(id, code) { await this.store.transact(async tx=>{const t=tx.transfers.get(id); if(t.state==='reserved') this.#transition(t,'ambiguous'); t.lastErrorCode=code;}); }
  #transition(t,next) { if (!TRANSITIONS[t.state]?.includes(next)) throw new Error(`INVALID_STATE_TRANSITION:${t.state}->${next}`); t.state=next; t.history.push({state:next,at:new Date().toISOString()}); }
}
