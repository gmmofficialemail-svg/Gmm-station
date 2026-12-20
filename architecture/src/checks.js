import { GmmEvidenceCreditEngine } from './evidence-credits.js';
import { GmmOutboundInstructionEngine } from './outbound-instructions.js';

/**
 * Checks inside GMM.
 *  - Check deposits: an inbound intent with image *references* (tokens to
 *    stored images, never raw MICR account data). Credited only after the
 *    injected verifier confirms the real check cleared; returned/rejected
 *    checks never credit.
 *  - Check mailing: an outbound check instruction held against the GMM ledger
 *    and dispatched only through the institution gateway; settled only when
 *    verified evidence shows the check was paid, failed/voided releases the hold.
 */
const REF = /^[A-Za-z0-9_.:-]{8,256}$/;
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

export class GmmCheckDepositService {
  constructor({ records, accountStore, ledger, clearingAccountId = null, verifyCheckEvidence = null, clock }) {
    this.engine = new GmmEvidenceCreditEngine({ records, collection: 'checkDeposits', scope: 'gmm-check-deposit', codePrefix: 'GMM_CHECK_DEPOSIT', accountStore, ledger, clearingAccountId, verifyEvidence: verifyCheckEvidence, clock });
  }
  async create({ ownerId, accountId, amountMinor, currency = 'USD', frontImageReference, backImageReference, idempotencyKey }) {
    if (typeof frontImageReference !== 'string' || !REF.test(frontImageReference) || typeof backImageReference !== 'string' || !REF.test(backImageReference) || frontImageReference === backImageReference) throw new Error('GMM_CHECK_DEPOSIT_IMAGES_REQUIRED');
    return this.engine.createIntent({ ownerId, accountId, amountMinor, currency, idempotencyKey, sourceReference: `check-deposit:${frontImageReference}`, details: { frontImageReference, backImageReference } });
  }
  applyVerifiedEvidence(id, evidence) { return this.engine.applyVerifiedEvidence(id, evidence); }
  get(ownerId, id) { return this.engine.get(ownerId, id); }
  inspect() { return Object.freeze({ ...this.engine.activation }); }
}

export class GmmCheckMailingService {
  constructor({ records, accountStore, ledger, gateway = null, authorizeInstruction = null, verifySettlementEvidence = null, settlementAccountId = null, clock }) {
    this.engine = new GmmOutboundInstructionEngine({ records, collection: 'checkMailings', scope: 'gmm-check-mailing', codePrefix: 'GMM_CHECK_MAILING', accountStore, ledger, gateway, authorizeInstruction, verifySettlementEvidence, settlementAccountId, clock });
  }
  async create({ ownerId, sourceAccountId, amountMinor, currency = 'USD', payeeName, mailingAddressReference, memo = null, idempotencyKey }) {
    if (!text(payeeName, 140)) throw new Error('GMM_CHECK_PAYEE_REQUIRED');
    if (typeof mailingAddressReference !== 'string' || !REF.test(mailingAddressReference)) throw new Error('GMM_CHECK_MAILING_ADDRESS_REFERENCE_REQUIRED');
    if (memo !== null && (typeof memo !== 'string' || memo.length > 80)) throw new Error('GMM_CHECK_MEMO_INVALID');
    return this.engine.create({ ownerId, sourceAccountId, amountMinor, currency, idempotencyKey, kind: 'check_mailing', details: { payeeName, mailingAddressReference, memo } });
  }
  submit(ownerId, id) { return this.engine.submit(ownerId, id); }
  applySettlementEvidence(id, evidence) { return this.engine.applyEvidence(id, evidence); }
  cancel(ownerId, id) { return this.engine.cancel(ownerId, id); }
  get(ownerId, id) { return this.engine.get(ownerId, id); }
  inspect() { return Object.freeze({ ...this.engine.activation }); }
}
