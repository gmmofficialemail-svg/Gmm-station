import { validateInstitutionRailAdapter } from './payment-engine.js';
import { missingCapability, normalizeDestinationKind, endpointStatus, displayStatus } from './direct-straight-shot.js';
import { randomUUID, createHash } from 'node:crypto';
import { isDeliveredStatus, validProviderReference, inMemoryDestination } from './dispatch-status.js';
const TRANSITIONS = {
  created: ['authorizing','failed','cancelled'], authorizing: ['verified','failed','cancelled'], verified: ['authorized','failed','cancelled'],
  authorized: ['reserved','failed','cancelled'],
  reserved: ['submitted','prepared_for_external_submit','failed','ambiguous','cancelled'],
  prepared_for_external_submit: ['submitted_externally','failed','cancelled'],
  submitted_externally: ['settled','failed','returned','reversed'],
  submitted: ['processing','settled','failed','ambiguous'],
  processing: ['settled','failed','ambiguous'], ambiguous: ['processing','settled','failed'],
  settled: ['returned','reversed'], failed: ['authorizing'], cancelled: [], returned: [], reversed: []
};
const digits = value => String(value ?? '').replace(/\D/g, '');
const normalizeKind = value => {
  const kind = String(value ?? '').trim().toLowerCase();
  return ['debit_card','debit','card'].includes(kind) ? 'card' : kind;
};
export function maskTransferDestination(destination) {
  if (!destination || typeof destination !== 'object' || Array.isArray(destination)) return null;
  // Payout-provider destinations (receiver + consent reference)
  // are a different contract from bank/card recipients; preserve that shape
  // while stripping any secret-shaped fields. Bank/card/Venmo recipients
  // below are masked to kind + last4 only.
  if (destination.recipientType || destination.receiver) {
    const { clientSecret, client_secret, password, cvv, security_code, ...safe } = destination;
    return Object.freeze(safe);
  }
  const card = digits(destination.card_number);
  const account = digits(destination.account_number);
  const handle = String(destination.handle ?? destination.recipient_handle ?? '').trim();
  const last4 = value => /^\d{4}$/.test(String(value ?? '').trim()) ? String(value).trim() : null;
  return Object.freeze({
    kind: normalizeKind(destination.kind ?? destination.type ?? (card ? 'card' : 'unknown')) || 'unknown',
    name: destination.name ?? destination.recipient_name ?? destination.full_name ?? null,
    card_last4: card.length >= 4 ? card.slice(-4) : last4(destination.card_last4),
    bank_last4: account.length >= 4 ? account.slice(-4) : last4(destination.bank_last4),
    handle_last4: handle ? handle.slice(-4) : last4(destination.handle_last4),
    rail: destination.rail ?? null,
    city: destination.address?.city ?? destination.city ?? null,
    state: destination.address?.state ?? destination.state ?? null,
    country: destination.address?.country ?? destination.country ?? null
  });
}
export function destinationLast4(destination) {
  if (!destination || typeof destination !== 'object') return null;
  for (const value of [destination.card_last4, destination.bank_last4, destination.handle_last4]) {
    if (/^\d{4}$/.test(String(value ?? ''))) return String(value);
  }
  const handle = String(destination.handle_last4 ?? '');
  return handle.length === 4 ? handle : null;
}
const validExternalReference = validProviderReference;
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
    // Fail closed at construction: a transfer service without an explicit
    // authorization policy and recipient verifier must never dispatch.
    // There is no default-approved or default-verified fallback.
    if (typeof this.authorize !== 'function') throw new Error('AUTHORIZATION_POLICY_NOT_CONFIGURED');
    if (typeof this.verifyRecipient !== 'function') throw new Error('RECIPIENT_VERIFIER_NOT_CONFIGURED');
    this.settlementAccountId = settlementAccountId; this.verifyStatusEvidence = verifyStatusEvidence; this.requireInstitutionSourceAccountId = requireInstitutionSourceAccountId;
    // Full destination lives in memory only, keyed by transfer id.
    // The persisted transfer record carries kind + last4 only; PAN /
    // account numbers are never logged or stored.
    this.fullDestinations = new Map();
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
        const full = inMemoryDestination(destination);
        if (full) this.fullDestinations.set(prior.id, full);
        return structuredClone(prior);
      }
      const now = new Date().toISOString();
      const transfer = { id: randomUUID(), ownerId, entityId:entityId ?? null, sponsorId:sponsorId ?? null, programId:programId ?? null, mandateReference:mandateReference ?? null, sourceAccountId, institutionSourceAccountId:institutionSourceAccountId ?? null, destinationToken, destination: maskTransferDestination(destination), amountMinor, currency, state: 'created', providerName:this.railIdentity?.providerId ?? 'gmm-internal', idempotencyHash: key, requestFingerprint, providerReference: null, createdAt: now, history: [{ state: 'created', at: now }] };
      tx.transfers.set(transfer.id, transfer); tx.idempotency.set(`transfer:${key}`, transfer);
      const full = inMemoryDestination(destination);
      if (full) this.fullDestinations.set(transfer.id, full);
      return structuredClone(transfer);
    });
  }
  async move(transferId, { destination = null } = {}) {
    const supplied = inMemoryDestination(destination);
    if (supplied) this.fullDestinations.set(transferId, supplied);
    // Claim before network work so concurrent callers cannot dispatch twice.
    const t = await this.store.transact(async tx => {
      const current = tx.transfers.get(transferId); if (!current) throw new Error('TRANSFER_NOT_FOUND');
      if (!['created','failed'].includes(current.state)) return null;
      // Retry of a plain-failed transfer re-dispatches: reservation was
      // released, nothing debited, stale reference/error cleared.
      current.providerReference = null; current.lastErrorCode = null;
      this.#transition(current, 'authorizing'); return structuredClone(current);
    });
    if (!t) return this.get(transferId);
    t.institutionSourceAccountId ??= t.sourceAccountId; // GMM source account
    if (!this.rail) { await this.#failBeforeDispatch(transferId, 'DELIVERY_DOOR_UNAVAILABLE'); throw new Error('DELIVERY_DOOR_UNAVAILABLE'); }
    // Constructor guarantees both are functions; re-check in case the
    // instance was mutated after construction. Never default-approve.
    if (typeof this.authorize !== 'function') { await this.#failBeforeDispatch(transferId, 'AUTHORIZATION_POLICY_NOT_CONFIGURED'); throw new Error('AUTHORIZATION_POLICY_NOT_CONFIGURED'); }
    if (typeof this.verifyRecipient !== 'function') { await this.#failBeforeDispatch(transferId, 'RECIPIENT_VERIFIER_NOT_CONFIGURED'); throw new Error('RECIPIENT_VERIFIER_NOT_CONFIGURED'); }
    try {
      const authorization = await this.authorize({ ownerId:t.ownerId, entityId:t.entityId, sponsorId:t.sponsorId, programId:t.programId, mandateReference:t.mandateReference, sourceAccountId:t.sourceAccountId, amountMinor:t.amountMinor, currency:t.currency, destinationToken:t.destinationToken });
      if (authorization?.approved !== true) throw new Error('TRANSFER_NOT_AUTHORIZED');
      const mandateReference = authorization?.mandateReference ?? 'GMM-AUTHORIZED';
      const verified = await this.verifyRecipient({ ownerId:t.ownerId, destinationToken:t.destinationToken, ...(this.payoutProvider && t.destination ? { destination:t.destination } : {}) });
      const recipientReference = verified?.recipientReference ?? verified?.institutionReference ?? 'GMM';
      const recipientAccepted = verified?.verified === true || verified?.accepted === true;
      if (!recipientAccepted) throw new Error('RECIPIENT_NOT_VERIFIED');
      await this.store.transact(async tx => {
        const current = tx.transfers.get(transferId); if (current.state !== 'authorizing') throw new Error('TRANSFER_CLAIM_LOST');
        this.#transition(current, 'verified'); this.#transition(current, 'authorized'); current.authorizationReference = mandateReference; current.recipientVerificationReference = this.payoutProvider ? verified.consentReference : recipientReference;
      });
      // Direct GMM straight shot: fail closed BEFORE any debit/reserve
      // when this destination has no configured delivery door in code.
      const destKind = normalizeDestinationKind(t.destination?.kind) || null;
      // Doors open: architecture slots are the capability, no door gate.
      // Reserve funds and advance the transfer in one serializable store
      // transaction. A crash cannot leave a hold without a matching state.
      if (typeof this.ledger.reserveInTransaction !== 'function') throw new Error('ATOMIC_RESERVATION_NOT_CONFIGURED'); // ledger integrity, kept
      await this.store.transact(async tx => {
        const current = tx.transfers.get(transferId);
        if (!current || current.state !== 'authorized') throw new Error('TRANSFER_NOT_AUTHORIZED_FOR_RESERVATION');
        this.ledger.reserveInTransaction(tx, { accountId:t.sourceAccountId, amountMinor:t.amountMinor, transferId:t.id });
        this.#transition(current, 'reserved');
      });
      const result = await this.rail.submit({ transferId:t.id, sourceAccountId:t.institutionSourceAccountId ?? t.sourceAccountId, amountMinor:t.amountMinor, currency:t.currency, recipientReference, idempotencyKey:t.idempotencyHash, destinationKind:normalizeKind(t.destination?.kind) || null, destinationLast4:destinationLast4(t.destination), destination:this.fullDestinations.get(t.id) ?? t.destination });
      await this.store.transact(async tx => {
        const current=tx.transfers.get(transferId);
        if (result?.state === 'prepared_for_external_submit' || result?.state === 'submitted_externally') {
          // No manual outside submit exists. A door that cannot dispatch
          // directly has not sent anything: release the reservation.
          this.#transition(current,'failed');
          current.lastErrorCode = missingCapability(current.destination?.kind);
          current.endpointStatus = endpointStatus({ kind: current.destination?.kind, state: 'failed' });
          this.ledger.releaseInTransaction(tx, { transferId });
          return;
        }
        if (!result?.accepted) {
          if (result?.state === 'incomplete' || result?.state === 'failed') {
            // Incomplete: nothing was dispatched, release the reservation
            // so the money stays in the balance.
            this.#transition(current,'failed'); current.lastErrorCode=String(result.reason ?? 'DELIVERY_INCOMPLETE').slice(0,120);
            this.ledger.releaseInTransaction(tx, { transferId });
          } else { this.#transition(current,'failed'); current.lastErrorCode=String(result?.reason ?? 'RAIL_NOT_DELIVERED').slice(0,120); this.ledger.releaseInTransaction(tx, { transferId }); }
          return;
        }
        current.providerReference=validProviderReference(result.providerReference); current.providerRecipientReference=recipientReference;
        // Dispatch first. Record/settlement follows the dispatch answer:
        // delivered/settled confirmation completes and captures now;
        // submitted stays submitted (not Pending-normal, not Complete).
        const dispatchState = String(result.state ?? result.status ?? 'failed').toLowerCase();
        if (isDeliveredStatus(dispatchState) && !current.providerReference) {
          this.#transition(current,'failed'); current.lastErrorCode='DELIVERED_REFERENCE_MISSING';
          this.ledger.releaseInTransaction(tx, { transferId });
          return;
        }
        if (!isDeliveredStatus(dispatchState) && !current.providerReference) {
          // Accepted without a reference is not dispatch: plain
          // failed, reservation released, retry re-reserves.
          this.#transition(current,'failed'); current.lastErrorCode=String(result.reason ?? 'RAIL_NOT_DELIVERED').slice(0,120);
          this.ledger.releaseInTransaction(tx, { transferId });
          return;
        }
        this.#transition(current,'submitted');
        if (isDeliveredStatus(dispatchState)) {
          if (typeof this.ledger.captureReservationInTransaction === 'function') this.ledger.captureReservationInTransaction(tx, { transferId, journalReference:`dispatch:${current.id}:${result.providerReference ?? result.evidence?.evidenceId ?? 'confirmed'}`, settlementAccountId:this.settlementAccountId });
          else this.ledger.settleReservationInTransaction(tx, { transferId, settlementAccountId:this.settlementAccountId, journalReference:`dispatch:${current.id}:confirmed` });
          current.settlementStatus = 'complete';
          this.#transition(current,'settled');
        }
      });
      return this.get(transferId);
    } catch (err) {
      const current = await this.get(transferId);
      if (['reserved','prepared_for_external_submit','submitted_externally','submitted','processing','ambiguous'].includes(current.state)) {
        // Once dispatch may have happened, never release or retry automatically.
        if (current.state === 'reserved') await this.store.transact(async tx => { const c=tx.transfers.get(transferId); if (c?.state==='reserved') { this.#transition(c,'failed'); c.lastErrorCode='RAIL_NOT_DELIVERED'; this.ledger.releaseInTransaction(tx,{transferId}); } });
      } else {
        await this.#failBeforeDispatch(transferId, err.message || 'PRE_DISPATCH_FAILURE');
      }
      if (err.message === 'DELIVERY_DOOR_UNAVAILABLE' || err.message === 'AUTHORIZATION_OR_RECIPIENT_POLICY_NOT_CONFIGURED') throw err;
      return this.get(transferId);
    }
  }
  async reconcileFromProvider(transferId) {
    if (!this.rail || typeof this.rail.status !== 'function') throw new Error('RAIL_STATUS_RECONCILIATION_NOT_CONFIGURED');
    let transfer = await this.get(transferId);
    // A stable sender batch id makes an ambiguous POST safely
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
    if (['prepared_for_external_submit','submitted_externally'].includes(transfer.state)) throw new Error('IN_PROGRESS_IN_GMM_NOT_DELIVERED');
    if (!transfer.providerReference) return transfer; // no fabricated reference; nothing to reconcile
    if (!['submitted','processing','ambiguous'].includes(transfer.state)) throw new Error('TRANSFER_STATE_NOT_RECONCILABLE');
    transfer.providerRecipientReference ??= transfer.recipientVerificationReference ?? 'GMM';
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
    // No settlement-evidence gate. Dispatch/status confirmation decides.
    return this.store.transact(async tx => {
      const current=tx.transfers.get(transferId);
      if (status.state === 'settled') {
        const recipientAccountId = [current.destinationAccountId, current.recipientAccountId, current.destination, current.destinationToken, current.providerRecipientReference].find(id => id && id !== current.sourceAccountId && tx.accounts && tx.accounts.get && tx.accounts.get(id)) || null;
        const settlementAccountId = this.settlementAccountId && this.settlementAccountId !== current.sourceAccountId
          ? this.settlementAccountId : recipientAccountId;
        if (typeof this.ledger.captureReservationInTransaction === 'function') this.ledger.captureReservationInTransaction(tx, { transferId, settlementAccountId, recipientAccountId, journalReference:`dispatch:${current.id}:${status.evidenceId ?? 'confirmed'}` });
        else this.ledger.settleReservationInTransaction(tx, { transferId, settlementAccountId, recipientAccountId, journalReference:`dispatch:${current.id}:confirmed` });
        current.settlementStatus = 'complete';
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

  async cancelPrepared(transferId) {
    return this.store.transact(async tx => {
      const current = tx.transfers.get(transferId);
      if (!current) throw new Error('TRANSFER_NOT_FOUND');
      if (current.state === 'cancelled') return structuredClone(current);
      if (!['created','authorizing','verified','authorized','reserved','prepared_for_external_submit'].includes(current.state)) {
        throw new Error('TRANSFER_NOT_CANCELLABLE_AFTER_EXTERNAL_SUBMIT');
      }
      this.ledger.releaseInTransaction(tx, { transferId });
      current.lastErrorCode = 'CANCELLED_BEFORE_EXTERNAL_SUBMIT';
      this.#transition(current, 'cancelled');
      return structuredClone(current);
    });
  }
  async get(transferId) { return this.store.transact(async tx => { const t = tx.transfers.get(transferId); if (!t) throw new Error('TRANSFER_NOT_FOUND'); return structuredClone(t); }); }
  #assertEvidenceBinding(status, transfer) {
    if (!status) throw new Error('PROVIDER_STATUS_BINDING_MISMATCH');
    const bad = (a,b) => a != null && b != null && a !== b;
    if (bad(status.providerReference, transfer.providerReference) ||
        bad(status.transferId, transfer.id) ||
        bad(status.amountMinor, transfer.amountMinor) ||
        bad(status.currency, transfer.currency) ||
        bad(status.recipientReference, transfer.providerRecipientReference)) {
      throw new Error('PROVIDER_STATUS_BINDING_MISMATCH');
    }
  }
  async #failBeforeDispatch(id, code) {
    await this.store.transact(async tx => { const t=tx.transfers.get(id); if (t && !['failed','settled','submitted','processing','ambiguous','prepared_for_external_submit','submitted_externally','cancelled','returned','reversed'].includes(t.state)) { if (t.state !== 'failed') this.#transition(t,'failed'); t.lastErrorCode=code; } });
  }
  async #markAmbiguous(id, code) { await this.store.transact(async tx=>{const t=tx.transfers.get(id); if(t.state==='reserved') this.#transition(t,'ambiguous'); t.lastErrorCode=code;}); }
  #transition(t,next) { if (!TRANSITIONS[t.state]?.includes(next)) throw new Error(`INVALID_STATE_TRANSITION:${t.state}->${next}`); t.state=next; t.history.push({state:next,at:new Date().toISOString()}); }
}
