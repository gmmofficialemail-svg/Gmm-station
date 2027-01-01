/**
 * Superwoman executor for the seven external outgoing doors.
 *
 * Owner design: Superwoman is the executor — not an outside provider,
 * no third parties, no static keys, no payment processor. Welcome is
 * Lilith's external bank. GMM decides; Superwoman executes out (and
 * confirms / fails / cancels) only on bound proof.
 *
 * Truth rules, no exceptions:
 *  - No dispatch configured, or no bound full destination: NOT_SENT.
 *    Nothing left GMM; never delivered, no external reference minted.
 *  - Dispatch explicitly rejected: FAILED.
 *  - Dispatch threw, answered ambiguously, claimed delivered with an
 *    internal/missing reference, or claimed delivered without bound
 *    verified evidence: OUTCOME_UNKNOWN. It may have sent; it is not
 *    delivered, not failed, and the same idempotency key never
 *    re-dispatches blind. Only confirm() with bound verified
 *    evidence (amount/currency/destination/recipient/settled, via
 *    verifyExternalDelivery) can move it to DELIVERED.
 *  - DELIVERED requires all of: dispatch delivered status, a valid
 *    external (non-GMM) reference, and verifyExternalDelivery
 *    independently returning bound settled evidence for this exact
 *    transfer. A supplied reference is never proof by itself.
 *  - GMM-EXEC and every internal prefix are bookkeeping references,
 *    rejected as provider proof everywhere, including legacy rows
 *    already stored as delivered: they read back outcome_unknown.
 *
 * Durable in Postgres (migration 014) when a pool is supplied; an
 * in-memory store is the test/no-pool fallback and is never claimed
 * durable. Idempotency keys are insert-only: the same key with a
 * different payload is a conflict, never a second execution.
 */
import { createHash } from 'node:crypto';
import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { isDeliveredStatus, isFailedStatus, validProviderReference,
  boundFullDestination, boundExternalEvidence } from './dispatch-status.js';

export const SUPERWOMAN_EXECUTOR = 'Superwoman';

const DDL = `CREATE TABLE IF NOT EXISTS gmm_superwoman_executions (
  execution_reference TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  transfer_id TEXT NOT NULL,
  destination_kind TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  recipient_reference TEXT NOT NULL,
  destination_last4 TEXT,
  source_account_id TEXT,
  status TEXT NOT NULL DEFAULT 'submitted',
  external_reference TEXT,
  evidence_reference TEXT,
  failure_reason TEXT,
  payload_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ
)`;

const str = (v, max = 256) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function executionReference(kind, idempotencyKey) {
  return `GMM-EXEC-${kind.toUpperCase()}-` +
    createHash('sha256').update(idempotencyKey).digest('hex')
      .slice(0, 16).toUpperCase();
}

/**
 * Effective status: a stored 'delivered' without a valid external
 * reference is not delivered — it is outcome_unknown until bound
 * verified evidence confirms it. Legacy internal-reference rows can
 * never read back as delivered or as recognition proof.
 */
function effectiveStatus(r) {
  if (!r) return null;
  if (r.status === 'delivered') {
    return validProviderReference(r.externalReference)
      ? 'delivered' : 'outcome_unknown';
  }
  if (r.status === 'awaiting_superwoman_execution' ||
      r.status === 'submitted' || r.status === 'processing') {
    return 'outcome_unknown';
  }
  return r.status;
}

function publicRecord(r) {
  if (!r) return null;
  const status = effectiveStatus(r);
  const delivered = status === 'delivered';
  const external = delivered ? validProviderReference(r.externalReference) : null;
  return Object.freeze({
    execution_reference: r.executionReference,
    // Provider reference is external proof or null — never the
    // internal GMM-EXEC bookkeeping reference.
    provider_reference: external,
    transfer_id: r.transferId,
    destination_kind: r.kind,
    amount_minor: r.amountMinor,
    currency: 'USD',
    recipient_reference: r.recipientReference,
    destination_last4: r.destinationLast4 ?? null,
    source_account_id: r.sourceAccountId ?? null,
    status,
    internal_reference: r.executionReference,
    provider_reference_is_external: delivered,
    settlement_status: delivered ? 'complete'
      : (status === 'failed' || status === 'not_sent') ? 'failed'
      : 'outcome_unknown',
    dispatch_first: true, settlement_in_front_of_dispatch: false,
    execution_status: status,
    executor: SUPERWOMAN_EXECUTOR,
    money_route: 'gmm_superwoman_welcome_to_destination',
    dispatch_path: 'gmm_superwoman_welcome_to_destination',
    welcome_in_path: true,
    // Authorization is decided by TransferAuthorizationPolicy before
    // execution; the executor never self-authorizes.
    authorized: false,
    external_reference: external,
    evidence_reference: delivered
      ? (validProviderReference(r.evidenceReference) ?? external) : null,
    failure_reason: delivered ? null : (r.failureReason ?? null),
    created_at: r.createdAt ?? null,
    confirmed_at: delivered ? (r.confirmedAt ?? null) : null,
  });
}

const fromRow = row => row && ({
  executionReference: row.execution_reference,
  idempotencyKey: row.idempotency_key,
  transferId: row.transfer_id,
  kind: row.destination_kind,
  amountMinor: Number(row.amount_minor),
  recipientReference: row.recipient_reference,
  destinationLast4: row.destination_last4,
  sourceAccountId: row.source_account_id,
  status: row.status,
  externalReference: row.external_reference,
  evidenceReference: row.evidence_reference,
  failureReason: row.failure_reason,
  payloadHash: row.payload_hash,
  createdAt: row.created_at?.toISOString?.() ?? row.created_at ?? null,
  confirmedAt: row.confirmed_at?.toISOString?.() ?? row.confirmed_at ?? null,
});

export function createSuperwomanExecutor({ pool = null, store = new Map(),
  verifyExternalDelivery = null, dispatch = null } = {}) {
  const durable = Boolean(pool && typeof pool.query === 'function');
  const deliveredKinds = new Map();
  const inFlight = new Map(); // idempotency claim, no record before dispatch
  let ensured = null;
  const ensure = () => {
    if (!durable) return Promise.resolve();
    ensured ??= pool.query(DDL).then(() => true)
      .catch(error => { ensured = null; throw error; });
    return ensured;
  };

  async function findByIdempotency(key) {
    if (!durable) return store.get(key) ?? null;
    await ensure();
    const { rows } = await pool.query(
      'SELECT * FROM gmm_superwoman_executions WHERE idempotency_key = $1', [key]);
    return fromRow(rows[0]);
  }
  async function findByReference(reference) {
    if (!durable) {
      return [...store.values()].find(r =>
        r.executionReference === reference ||
        (validProviderReference(r.externalReference) &&
          r.externalReference === reference)) ?? null;
    }
    await ensure();
    const { rows } = await pool.query(
      `SELECT * FROM gmm_superwoman_executions
        WHERE execution_reference = $1 OR external_reference = $1`,
      [reference]);
    return fromRow(rows[0]);
  }
  async function insert(record) {
    if (!durable) { store.set(record.idempotencyKey, record); return record; }
    await ensure();
    const { rows } = await pool.query(
      `INSERT INTO gmm_superwoman_executions
         (execution_reference, idempotency_key, transfer_id, destination_kind,
          amount_minor, currency, recipient_reference, destination_last4,
          source_account_id, status, payload_hash, external_reference,
          evidence_reference, failure_reason, confirmed_at)
       VALUES ($1,$2,$3,$4,$5,'USD',$6,$7,$8,$9,$10,$11,$12,$13,
               CASE WHEN $9='delivered' THEN now() ELSE NULL END)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [record.executionReference, record.idempotencyKey, record.transferId,
       record.kind, record.amountMinor, record.recipientReference,
       record.destinationLast4, record.sourceAccountId, record.status,
       record.payloadHash, record.externalReference ?? null,
       record.evidenceReference ?? null, record.failureReason ?? null]);
    return rows[0] ? fromRow(rows[0])
      : findByIdempotency(record.idempotencyKey);
  }
  async function update(reference, fields) {
    if (!durable) {
      const record = await findByReference(reference);
      if (!record) return null;
      Object.assign(record, fields);
      if (effectiveStatus(record) === 'delivered') {
        deliveredKinds.set(record.kind, record.externalReference);
      }
      return record;
    }
    await ensure();
    const { rows } = await pool.query(
      `UPDATE gmm_superwoman_executions
          SET status = $2, external_reference = $3, evidence_reference = $4,
              failure_reason = $5,
              confirmed_at = CASE WHEN $2 = 'delivered' THEN now()
                                  ELSE confirmed_at END,
              updated_at = now()
        WHERE execution_reference = $1
        RETURNING *`,
      [reference, fields.status, fields.externalReference ?? null,
       fields.evidenceReference ?? null, fields.failureReason ?? null]);
    const record = fromRow(rows[0]);
    if (record && effectiveStatus(record) === 'delivered') {
      deliveredKinds.set(record.kind, record.externalReference);
    }
    return record;
  }

  /**
   * Independently verify bound external proof for one exact send.
   * No verifier configured => nothing can be confirmed delivered.
   */
  async function verifyBound({ externalReference, transferId, kind,
    amountMinor, recipientReference, destinationLast4 }) {
    if (typeof verifyExternalDelivery !== 'function') {
      return Object.freeze({ verified: false, reason: 'EXTERNAL_VERIFIER_NOT_CONFIGURED' });
    }
    let evidence;
    try {
      evidence = await verifyExternalDelivery(Object.freeze({
        externalReference,
        transferId,
        destinationKind: kind,
        amountMinor,
        currency: 'USD',
        recipientReference,
        destinationLast4: destinationLast4 ?? null,
      }));
    } catch {
      return Object.freeze({ verified: false, reason: 'EXTERNAL_VERIFICATION_FAILED' });
    }
    return boundExternalEvidence(evidence, {
      externalReference, transferId, destinationKind: kind,
      amountMinor, currency: 'USD', recipientReference,
      destinationLast4: destinationLast4 ?? null,
    });
  }

  async function execute(kind, body = {}) {
    const k = normalizeDestinationKind(kind ?? body.destination_kind);
    if (!EXTERNAL_DESTINATION_KINDS.includes(k) ||
        !str(body.transfer_id) || !str(body.idempotency_key) ||
        !str(body.recipient_reference) ||
        !Number.isSafeInteger(body.amount_minor) || body.amount_minor <= 0 ||
        body.currency !== 'USD') {
      throw new Error('SUPERWOMAN_EXECUTION_BINDING_INVALID');
    }
    const destination = body.destination ?? null;
    const boundLast4 = boundFullDestination(k, destination);
    const payloadHash = createHash('sha256').update(JSON.stringify({
      transfer_id: body.transfer_id, amount_minor: body.amount_minor,
      destination_kind: k, recipient_reference: body.recipient_reference,
      destination_last4: body.destination_last4 ?? boundLast4,
      destination_hash: destination
        ? createHash('sha256').update(JSON.stringify(destination)).digest('hex')
        : null,
    })).digest('hex');
    if (inFlight.has(body.idempotency_key)) {
      const pending = inFlight.get(body.idempotency_key);
      if (pending.payloadHash !== payloadHash) {
        throw new Error('SUPERWOMAN_EXECUTION_IDEMPOTENCY_CONFLICT');
      }
      return pending.run;
    }
    const run = (async () => {
      const existing = await findByIdempotency(body.idempotency_key);
      if (existing && existing.payloadHash !== payloadHash) {
        throw new Error('SUPERWOMAN_EXECUTION_IDEMPOTENCY_CONFLICT');
      }
      if (existing) {
        const prior = effectiveStatus(existing);
        // Delivered is final. Outcome-unknown may already have sent:
        // return it as-is, never blind re-dispatch. Only provably
        // not-sent/failed executions may re-dispatch on retry.
        if (prior === 'delivered' || prior === 'outcome_unknown') {
          return publicRecord(existing);
        }
      }
      const ref = executionReference(k, body.idempotency_key);
      let status; let externalReference = null;
      let evidenceReference = null; let failureReason = null;
      if (!boundLast4) {
        // No bound full destination reached the executor: provably
        // not sent, never delivered on last4 alone.
        status = 'not_sent';
        failureReason = 'DESTINATION_FULL_DETAILS_MISSING';
      } else if (typeof dispatch !== 'function') {
        // No dispatch wired: Superwoman has no external rail to send
        // on. Honest not_sent — no internal reference dressed up as
        // delivery, no money claimed moved.
        status = 'not_sent';
        failureReason = 'DISPATCH_NOT_CONFIGURED';
      } else {
        let dispatched = null; let dispatchThrew = false;
        try {
          dispatched = await dispatch(k, Object.freeze({
            ...body, execution_reference: ref,
          }));
        } catch {
          dispatchThrew = true;
        }
        if (dispatchThrew) {
          // Dispatch may or may not have happened. Outcome unknown:
          // hold, do not release, do not retry blind.
          status = 'outcome_unknown';
          failureReason = 'GMM_DISPATCH_OUTCOME_UNKNOWN';
        } else {
          const dStatus = String(
            dispatched?.status ?? dispatched?.state ?? 'failed').toLowerCase();
          const claimedRef = validProviderReference(
            dispatched?.external_reference ?? dispatched?.provider_reference ??
            dispatched?.providerReference);
          if (isDeliveredStatus(dStatus)) {
            if (!claimedRef) {
              status = 'outcome_unknown';
              failureReason = 'DELIVERED_REFERENCE_MISSING_OR_INTERNAL';
            } else {
              const proof = await verifyBound({
                externalReference: claimedRef,
                transferId: body.transfer_id, kind: k,
                amountMinor: body.amount_minor,
                recipientReference: body.recipient_reference,
                destinationLast4: boundLast4,
              });
              if (proof.verified) {
                status = 'delivered';
                externalReference = claimedRef;
                evidenceReference = proof.evidenceReference ?? claimedRef;
              } else {
                status = 'outcome_unknown';
                externalReference = claimedRef;
                failureReason = proof.reason;
              }
            }
          } else if (isFailedStatus(dStatus)) {
            status = dStatus === 'not_sent' ? 'not_sent' : 'failed';
            failureReason = String(dispatched?.reason ??
              dispatched?.failure_reason ?? 'GMM_DISPATCH_REJECTED');
          } else {
            // submitted/processing/accepted/anything ambiguous.
            status = 'outcome_unknown';
            externalReference = claimedRef;
            failureReason = String(dispatched?.reason ??
              'GMM_DISPATCH_OUTCOME_UNKNOWN');
          }
        }
      }
      const fields = {
        status,
        externalReference: status === 'delivered' || status === 'outcome_unknown'
          ? externalReference : null,
        evidenceReference: status === 'delivered' ? evidenceReference : null,
        failureReason,
      };
      const record = existing
        ? await update(existing.executionReference, fields)
        : await insert({
            executionReference: ref, idempotencyKey: body.idempotency_key,
            transferId: body.transfer_id, kind: k,
            amountMinor: body.amount_minor,
            recipientReference: body.recipient_reference,
            destinationLast4: body.destination_last4 ?? boundLast4,
            sourceAccountId: body.source_account_id ?? null,
            ...fields,
            payloadHash, createdAt: new Date().toISOString(),
            confirmedAt: status === 'delivered' ? new Date().toISOString() : null,
          });
      if (record.payloadHash !== payloadHash) {
        throw new Error('SUPERWOMAN_EXECUTION_IDEMPOTENCY_CONFLICT');
      }
      if (effectiveStatus(record) === 'delivered') {
        deliveredKinds.set(k, record.externalReference);
      }
      return publicRecord(record);
    })();
    inFlight.set(body.idempotency_key, { run, payloadHash });
    try { return await run; } finally { inFlight.delete(body.idempotency_key); }
  }

  async function status(reference, expected = {}) {
    const record = await findByReference(reference);
    if (!record) return null;
    if (expected.transferId && record.transferId !== expected.transferId) return null;
    if (expected.amountMinor != null && record.amountMinor !== expected.amountMinor) return null;
    if (expected.recipientReference &&
        record.recipientReference !== expected.recipientReference) return null;
    if (expected.destinationKind &&
        record.kind !== normalizeDestinationKind(expected.destinationKind)) return null;
    return publicRecord(record);
  }

  /**
   * Confirm delivery with bound external proof. The caller supplies
   * only a candidate external reference; verifyExternalDelivery must
   * independently return settled evidence binding this exact
   * transfer/amount/currency/destination/recipient. Internal
   * references, missing verifier, unbound or unsettled evidence all
   * fail closed and leave the record outcome_unknown.
   */
  async function confirm(reference, { externalReference } = {}) {
    if (!str(reference) || !validProviderReference(externalReference)) {
      throw new Error('SUPERWOMAN_EXECUTION_REFERENCE_REQUIRED');
    }
    const record = await findByReference(reference);
    if (!record) throw new Error('SUPERWOMAN_EXECUTION_NOT_FOUND');
    const current = effectiveStatus(record);
    if (current === 'delivered') {
      if (record.externalReference !== externalReference) {
        throw new Error('SUPERWOMAN_EXECUTION_ALREADY_CONFIRMED_DIFFERENT_PROOF');
      }
      return publicRecord(record);
    }
    if (current === 'failed' || current === 'not_sent') {
      throw new Error('SUPERWOMAN_EXECUTION_ALREADY_FAILED');
    }
    const proof = await verifyBound({
      externalReference,
      transferId: record.transferId, kind: record.kind,
      amountMinor: record.amountMinor,
      recipientReference: record.recipientReference,
      destinationLast4: record.destinationLast4,
    });
    if (!proof.verified) {
      throw new Error(`SUPERWOMAN_EXECUTION_PROOF_NOT_VERIFIED:${proof.reason}`);
    }
    return publicRecord(await update(record.executionReference, {
      status: 'delivered',
      externalReference,
      evidenceReference: proof.evidenceReference ?? externalReference,
      failureReason: null,
    }));
  }

  async function fail(reference, { reason } = {}) {
    if (!str(reference) || !str(reason)) {
      throw new Error('SUPERWOMAN_EXECUTION_FAILURE_REASON_REQUIRED');
    }
    const record = await findByReference(reference);
    if (!record) throw new Error('SUPERWOMAN_EXECUTION_NOT_FOUND');
    const current = effectiveStatus(record);
    if (current === 'delivered') {
      throw new Error('SUPERWOMAN_EXECUTION_ALREADY_DELIVERED');
    }
    if (current === 'failed' || current === 'not_sent') {
      return publicRecord(record);
    }
    // Outcome-unknown can be failed only by explicit owner decision
    // recorded here; it never auto-fails and never releases silently
    // in the executor — TransferService owns the reservation.
    return publicRecord(await update(record.executionReference, {
      status: 'failed',
      externalReference: null,
      evidenceReference: null,
      failureReason: reason,
    }));
  }

  async function list({ status: wanted = null, limit = 100 } = {}) {
    const capped = Math.min(Math.max(Number(limit) || 100, 1), 250);
    if (!durable) {
      return [...store.values()]
        .filter(r => !wanted || effectiveStatus(r) === wanted)
        .slice(0, capped).map(publicRecord);
    }
    await ensure();
    const { rows } = wanted
      ? await pool.query(
          `SELECT * FROM gmm_superwoman_executions WHERE status = $1
            ORDER BY created_at ASC LIMIT $2`, [wanted, capped])
      : await pool.query(
          `SELECT * FROM gmm_superwoman_executions
            ORDER BY created_at ASC LIMIT $1`, [capped]);
    return rows.map(r => publicRecord(fromRow(r)))
      .filter(r => !wanted || r.status === wanted);
  }

  async function deliveredProof(kind) {
    const k = normalizeDestinationKind(kind);
    if (deliveredKinds.has(k) &&
        validProviderReference(deliveredKinds.get(k))) {
      return Object.freeze({
        destinationKind: k,
        recognitionReference: deliveredKinds.get(k),
      });
    }
    deliveredKinds.delete(k);
    if (!durable) {
      const record = [...store.values()].find(r =>
        r.kind === k && effectiveStatus(r) === 'delivered');
      if (record) deliveredKinds.set(k, record.externalReference);
      return record ? Object.freeze({
        destinationKind: k, recognitionReference: record.externalReference,
      }) : null;
    }
    await ensure();
    const { rows } = await pool.query(
      `SELECT external_reference FROM gmm_superwoman_executions
        WHERE destination_kind = $1 AND status = 'delivered'
          AND external_reference IS NOT NULL
        ORDER BY confirmed_at ASC NULLS LAST LIMIT 1`, [k]);
    if (!rows[0] || !validProviderReference(rows[0].external_reference)) {
      return null;
    }
    deliveredKinds.set(k, rows[0].external_reference);
    return Object.freeze({
      destinationKind: k, recognitionReference: rows[0].external_reference,
    });
  }

  const report = () => Object.freeze({
    executor: SUPERWOMAN_EXECUTOR,
    money_route: 'gmm_superwoman_welcome_to_destination',
    dispatch_path: 'gmm_superwoman_welcome_to_destination',
    welcome_in_path: true,
    // The executor is present; it does not self-authorize and does
    // not claim a dispatch rail or verifier it was not given.
    authorized: false,
    dispatch_configured: typeof dispatch === 'function',
    external_verifier_configured: typeof verifyExternalDelivery === 'function',
    executor_present: true,
    durable,
    kinds: Object.freeze([...EXTERNAL_DESTINATION_KINDS]),
  });

  return Object.freeze({
    executor: SUPERWOMAN_EXECUTOR,
    money_route: 'gmm_superwoman_welcome_to_destination',
    dispatch_path: 'gmm_superwoman_welcome_to_destination',
    welcome_in_path: true,
    authorized: false,
    durable,
    execute,
    status,
    confirm,
    fail,
    list,
    deliveredProof,
    report,
  });
}
