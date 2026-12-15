import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ClosedLoopLedger, OMNIBUS_CASH_ACCOUNT_ID } from './closed-loop-ledger.js';

/**
 * Omnibus mapping / outside door / receiver receipts / merged accounts
 * (video pattern, tweaked for Superwoman GMM).
 * One pooled omnibus account -> many internal ledger accounts.
 * Outside door: single ingress, authenticates (HMAC signature or file
 * checksum), normalizes, dedupes on (omnibus_id, provider_event_id).
 * Receiver receipt: immutable raw proof locked in BEFORE any posting.
 * Merged layer: legacy accounts redirect recursively to one survivor
 * without erasing history. Unmatched -> suspense, cash still reconciles.
 */
export const SUSPENSE_ACCOUNT_ID = 'gmm-suspense';
const sha256 = v => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

export class OmnibusOutsideDoor {
  constructor(store, { suspenseAccountId = SUSPENSE_ACCOUNT_ID } = {}) {
    if (!store) throw new Error('A ledger store is required');
    this.store = store; this.ledger = new ClosedLoopLedger(store);
    this.suspenseAccountId = suspenseAccountId;
    this.omnibusAccounts = new Map();   // omnibusId -> {omnibusId,institutionCode,externalAcctRef,currency,status,controlAccountId,secret}
    this.mappings = [];                 // {mappingId,omnibusId,controlAccountId,virtualAcctRef,targetAccountId,effectiveFrom,effectiveTo}
    this.merges = new Map();            // sourceAccountId -> {mergeId,sourceAccountId,survivingAccountId,mergedAt}
    this.receipts = new Map();          // `${omnibusId}:${providerEventId}` -> receipt (immutable raw fields)
    this.journalEntries = [];           // {journalId,receiptId,mergeId,description,postedAt,lines[]}
    this.accountStatus = new Map();     // accountId -> 'active'|'merged'|'closed'
  }

  registerOmnibus({ omnibusId = randomUUID(), institutionCode, externalAcctRef, currency = 'USD', controlAccountId = OMNIBUS_CASH_ACCOUNT_ID, secret = null }) {
    if (!institutionCode || !externalAcctRef) throw new Error('INVALID_OMNIBUS_ACCOUNT');
    for (const o of this.omnibusAccounts.values())
      if (o.institutionCode === institutionCode && o.externalAcctRef === externalAcctRef) throw new Error('OMNIBUS_ACCOUNT_EXISTS');
    const row = Object.freeze({ omnibusId, institutionCode, externalAcctRef, currency, status: 'active', controlAccountId, secret });
    this.omnibusAccounts.set(omnibusId, row); return row;
  }

  addMapping({ omnibusId, virtualAcctRef = null, targetAccountId, effectiveFrom, effectiveTo = null }) {
    const o = this.omnibusAccounts.get(omnibusId); if (!o) throw new Error('OMNIBUS_NOT_FOUND');
    if (!targetAccountId || !effectiveFrom) throw new Error('INVALID_MAPPING');
    if (effectiveTo && new Date(effectiveTo) <= new Date(effectiveFrom)) throw new Error('INVALID_MAPPING_WINDOW');
    const row = Object.freeze({ mappingId: randomUUID(), omnibusId, controlAccountId: o.controlAccountId,
      virtualAcctRef, targetAccountId, effectiveFrom, effectiveTo });
    this.mappings.push(row); return row;
  }

  /** Resolve mapping where received_at in [effective_from, effective_to). */
  resolveMapping(omnibusId, externalTargetRef, receivedAt) {
    const t = new Date(receivedAt).getTime();
    return this.mappings.find(m => m.omnibusId === omnibusId &&
      (m.virtualAcctRef ?? null) === (externalTargetRef ?? null) &&
      new Date(m.effectiveFrom).getTime() <= t &&
      (m.effectiveTo === null || t < new Date(m.effectiveTo).getTime())) ?? null;
  }

  /** Follow merge redirects recursively to the active survivor. */
  resolveSurvivor(accountId) {
    const seen = new Set(); let cur = accountId;
    while (this.merges.has(cur)) {
      if (seen.has(cur)) throw new Error('ACCOUNT_MERGE_CYCLE');
      seen.add(cur); cur = this.merges.get(cur).survivingAccountId;
    }
    return cur;
  }

  authenticate(omnibus, { rawPayload, signature = null, checksum = null }) {
    const body = typeof rawPayload === 'string' ? rawPayload : JSON.stringify(rawPayload);
    if (omnibus.secret) {
      if (!signature) throw new Error('OUTSIDE_DOOR_UNAUTHENTICATED');
      const expected = createHmac('sha256', omnibus.secret).update(body).digest('hex');
      if (!eq(signature, expected)) throw new Error('OUTSIDE_DOOR_UNAUTHENTICATED');
    } else if (checksum !== null && !eq(checksum, sha256(body))) {
      throw new Error('OUTSIDE_DOOR_CHECKSUM_MISMATCH');
    }
    return sha256(body);
  }

  /**
   * Event flow: authenticate+dedupe -> immutable receipt -> resolve mapping
   * (effective dates) -> follow merges recursively -> suspense if unmatched
   * or currency mismatch -> balanced journal -> receipt posted/suspense.
   */
  async receiveOutsideEvent({ omnibusId, providerEventId, rawPayload, amountMinor, currency = 'USD',
    externalTargetRef = null, receivedAt = new Date().toISOString(), signature = null, checksum = null }) {
    const omnibus = this.omnibusAccounts.get(omnibusId);
    if (!omnibus || omnibus.status !== 'active') throw new Error('OMNIBUS_NOT_FOUND');
    if (!providerEventId || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('INVALID_RECEIPT');
    const payloadSha256 = this.authenticate(omnibus, { rawPayload, signature, checksum });

    const key = `${omnibusId}:${providerEventId}`;
    const prior = this.receipts.get(key);
    if (prior) { // dedupe: retries never credit twice
      if (prior.payloadSha256 !== payloadSha256 || prior.amountMinor !== amountMinor) throw new Error('RECEIPT_CONFLICT');
      return Object.freeze({ ...prior, duplicate: true });
    }
    // Immutable receipt locked in before any merge/split/balance update.
    const receipt = { receiptId: randomUUID(), omnibusId, providerEventId, payloadSha256,
      rawPayload: structuredClone(rawPayload), amountMinor, currency, externalTargetRef,
      status: 'received', receivedAt, resolvedAccountId: null, journalId: null };
    this.receipts.set(key, receipt);

    const mapping = currency === omnibus.currency
      ? this.resolveMapping(omnibusId, externalTargetRef, receivedAt) : null;
    const target = mapping ? this.resolveSurvivor(mapping.targetAccountId) : this.suspenseAccountId;
    receipt.resolvedAccountId = target;
    receipt.status = mapping ? 'posted' : 'suspense';

    // Balanced: DEBIT omnibus_control (ASSET), CREDIT survivor/suspense (LIABILITY).
    const journal = await this.ledger.postDeposit({ accountId: target, amountMinor,
      reference: `receipt:${receipt.receiptId}`, omnibusAccountId: omnibus.controlAccountId });
    receipt.journalId = journal.id;
    this.journalEntries.push(Object.freeze({ journalId: journal.id, receiptId: receipt.receiptId, mergeId: null,
      description: mapping ? 'outside_door_credit' : 'outside_door_suspense', postedAt: journal.createdAt,
      lines: Object.freeze(journal.legs.map(l => Object.freeze({ accountId: l.accountId, direction: l.direction, amountMinor: l.amountMinor }))) }));
    return Object.freeze({ ...receipt, duplicate: false });
  }

  /** Merge safely: freeze source, redirect row, transfer exact balance by journal. History kept. */
  async mergeAccounts({ sourceAccountId, survivingAccountId }) {
    if (sourceAccountId === survivingAccountId) throw new Error('INVALID_MERGE');
    if (this.merges.has(sourceAccountId)) throw new Error('ACCOUNT_ALREADY_MERGED');
    const survivor = this.resolveSurvivor(survivingAccountId);
    if (survivor === sourceAccountId) throw new Error('ACCOUNT_MERGE_CYCLE');
    const source = await this.store.getAccount(sourceAccountId);
    if (!source) throw new Error('ACCOUNT_NOT_FOUND');
    if (source.reservedMinor > 0) throw new Error('MERGE_HAS_HOLDS');
    const merge = Object.freeze({ mergeId: randomUUID(), sourceAccountId, survivingAccountId: survivor,
      mergedAt: new Date().toISOString() });
    this.merges.set(sourceAccountId, merge);
    this.accountStatus.set(sourceAccountId, 'merged');
    let journal = null;
    if (source.balanceMinor > 0) {
      journal = await this.ledger.postBookTransfer({ fromAccountId: sourceAccountId, toAccountId: survivor,
        amountMinor: source.balanceMinor, reference: `merge:${merge.mergeId}` });
      this.journalEntries.push(Object.freeze({ journalId: journal.id, receiptId: null, mergeId: merge.mergeId,
        description: 'account_merge_balance_transfer', postedAt: journal.createdAt,
        lines: Object.freeze(journal.legs.map(l => Object.freeze({ accountId: l.accountId, direction: l.direction, amountMinor: l.amountMinor }))) }));
    }
    return Object.freeze({ ...merge, transferredMinor: source.balanceMinor, journalId: journal?.id ?? null });
  }

  /** Daily reconcile: omnibus cash vs liabilities, receipts, suspense, balanced lines. */
  async dailyReconcile({ omnibusAccountId = OMNIBUS_CASH_ACCOUNT_ID } = {}) {
    const inv = await this.ledger.dailyInvariantCheck({ omnibusAccountId });
    let postedMinor = 0, suspenseMinor = 0, postedCount = 0, suspenseCount = 0;
    for (const r of this.receipts.values()) {
      if (r.status === 'posted') { postedMinor += r.amountMinor; postedCount++; }
      if (r.status === 'suspense') { suspenseMinor += r.amountMinor; suspenseCount++; }
    }
    const linesBalanced = this.journalEntries.every(e =>
      e.lines.filter(l => l.direction === 'DEBIT').reduce((s, l) => s + l.amountMinor, 0) ===
      e.lines.filter(l => l.direction === 'CREDIT').reduce((s, l) => s + l.amountMinor, 0));
    return Object.freeze({ ok: inv.ok && linesBalanced, ...inv, postedMinor, suspenseMinor,
      postedCount, suspenseCount, journalCount: this.journalEntries.length, linesBalanced,
      checkedAt: new Date().toISOString() });
  }
}
