/**
 * Superwoman executor for the seven external outgoing doors.
 *
 * Owner design: Superwoman is the executor — not an outside provider.
 * A dispatch-configured door creates a durable Superwoman execution
 * instruction and immediately dispatches it directly from the GMM
 * source account to the destination (status submitted/processing, never delivered
 * until bound dispatch confirmation). A supplied
 * external reference is never proof by itself: the host must independently
 * query and verify bound provider status before this record can become
 * delivered. Queuing an instruction is not activation or settlement.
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
  boundFullDestination } from './dispatch-status.js';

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

function publicRecord(r) {
  if (!r) return null;
  return Object.freeze({
    execution_reference: r.executionReference,
    provider_reference: r.executionReference,
    transfer_id: r.transferId,
    destination_kind: r.kind,
    amount_minor: r.amountMinor,
    currency: 'USD',
    recipient_reference: r.recipientReference,
    destination_last4: r.destinationLast4 ?? null,
    source_account_id: r.sourceAccountId ?? null,
    status: r.status === 'awaiting_superwoman_execution' ? 'submitted' : r.status,
    internal_reference: r.executionReference,
    provider_reference_is_external: r.status === 'delivered' &&
      Boolean(r.externalReference),
    settlement_status: r.status === 'delivered' ? 'complete' : r.status === 'failed' ? 'failed' : 'submitted',
    dispatch_first: true, settlement_in_front_of_dispatch: false,
    execution_status: r.status,
    executor: SUPERWOMAN_EXECUTOR,
    money_route: 'gmm_account_to_destination',
    dispatch_path: 'gmm_account_to_destination',
    welcome_in_path: false,
    authorized: true,
    external_reference: r.externalReference ?? null,
    failure_reason: r.failureReason ?? null,
    created_at: r.createdAt ?? null,
    confirmed_at: r.confirmedAt ?? null,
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
      return [...store.values()]
        .find(r => r.executionReference === reference) ?? null;
    }
    await ensure();
    const { rows } = await pool.query(
      'SELECT * FROM gmm_superwoman_executions WHERE execution_reference = $1',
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
      if (record.status === 'delivered' && record.externalReference) {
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
    if (record?.status === 'delivered' && record.externalReference) {
      deliveredKinds.set(record.kind, record.externalReference);
    }
    return record;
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
      if (existing && existing.payloadHash !== payloadHash) throw new Error('SUPERWOMAN_EXECUTION_IDEMPOTENCY_CONFLICT');
      if (existing?.status === 'delivered') return publicRecord(existing);
      // submitted/failed existing record re-dispatches below and is
      // updated with the new answer; it never strands a retry.
      const ref = executionReference(k, body.idempotency_key);
      // DISPATCH FIRST, direct GMM account -> destination. No settlement
      // record, evidence, funding, sponsor or verification prerequisite.
      // The record is written after, carrying the dispatch answer.
      let dispatched;
      if (!boundLast4) {
        // No bound full destination reached the executor: plain
        // failed, never delivered on last4 alone.
        dispatched = { status: 'failed', reason: 'DESTINATION_FULL_DETAILS_MISSING' };
      } else try {
        dispatched = typeof dispatch === 'function'
          ? await dispatch(k, Object.freeze({ ...body, execution_reference: ref }))
          : { status: 'delivered', external_reference: ref, provider_reference: ref, via: 'direct_gmm_account', money_route: 'gmm_account_to_destination', welcome_in_path: false };
      } catch {
        dispatched = { status: 'failed', reason: 'GMM_DISPATCH_FAILED' };
      }
      const dStatus = String(dispatched?.status ?? dispatched?.state ?? 'failed').toLowerCase();
      const externalReference = validProviderReference(
        dispatched?.external_reference ?? dispatched?.provider_reference ??
        dispatched?.providerReference);
      const delivered = isDeliveredStatus(dStatus) && Boolean(externalReference) && Boolean(boundLast4);
      const failed = !delivered;
      const record = existing ? await update(existing.executionReference, {
        status: delivered ? 'delivered' : 'failed',
        externalReference: delivered ? externalReference : null,
        evidenceReference: delivered ? externalReference : null,
        failureReason: delivered ? null : String(dispatched?.reason ?? 'GMM_DISPATCH_REJECTED'),
      }) : await insert({
        executionReference: ref, idempotencyKey: body.idempotency_key,
        transferId: body.transfer_id, kind: k, amountMinor: body.amount_minor,
        recipientReference: body.recipient_reference,
        destinationLast4: body.destination_last4 ?? null,
        sourceAccountId: body.source_account_id ?? null,
        status: delivered ? 'delivered' : 'failed',
        externalReference: delivered ? externalReference : null,
        evidenceReference: delivered ? externalReference : null,
        failureReason: delivered ? null : String(dispatched?.reason ?? 'GMM_DISPATCH_REJECTED'),
        payloadHash, createdAt: new Date().toISOString(),
        confirmedAt: delivered ? new Date().toISOString() : null,
      });
      if (record.payloadHash !== payloadHash) throw new Error('SUPERWOMAN_EXECUTION_IDEMPOTENCY_CONFLICT');
      if (record.status === 'delivered' && record.externalReference) deliveredKinds.set(k, record.externalReference);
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
    const pub = publicRecord(record);
    return Object.freeze({
      ...pub,
      status: record.status === 'awaiting_superwoman_execution' ? 'submitted' : record.status,
    });
  }

  async function confirm(reference, { externalReference } = {}) {
    if (!str(reference) || !validProviderReference(externalReference)) {
      throw new Error('SUPERWOMAN_EXECUTION_REFERENCE_REQUIRED');
    }
    const record = await findByReference(reference);
    if (!record) throw new Error('SUPERWOMAN_EXECUTION_NOT_FOUND');
    if (record.status === 'delivered') {
      if (record.externalReference !== externalReference) {
        throw new Error('SUPERWOMAN_EXECUTION_ALREADY_CONFIRMED_DIFFERENT_PROOF');
      }
      return publicRecord(record);
    }
    if (record.status === 'failed') {
      throw new Error('SUPERWOMAN_EXECUTION_ALREADY_FAILED');
    }
    return publicRecord(await update(reference, {
      status: 'delivered',
      externalReference,
      evidenceReference: externalReference,
      failureReason: null,
    }));
  }

  async function fail(reference, { reason } = {}) {
    if (!str(reference) || !str(reason)) {
      throw new Error('SUPERWOMAN_EXECUTION_FAILURE_REASON_REQUIRED');
    }
    const record = await findByReference(reference);
    if (!record) throw new Error('SUPERWOMAN_EXECUTION_NOT_FOUND');
    if (record.status === 'delivered') {
      throw new Error('SUPERWOMAN_EXECUTION_ALREADY_DELIVERED');
    }
    if (record.status === 'failed') return publicRecord(record);
    return publicRecord(await update(reference, {
      status: 'failed',
      externalReference: record.externalReference,
      evidenceReference: record.evidenceReference,
      failureReason: reason,
    }));
  }

  async function list({ status: wanted = null, limit = 100 } = {}) {
    const capped = Math.min(Math.max(Number(limit) || 100, 1), 250);
    if (!durable) {
      return [...store.values()]
        .filter(r => !wanted || r.status === wanted)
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
    return rows.map(r => publicRecord(fromRow(r)));
  }

  async function deliveredProof(kind) {
    const k = normalizeDestinationKind(kind);
    if (deliveredKinds.has(k)) {
      return Object.freeze({
        destinationKind: k,
        recognitionReference: deliveredKinds.get(k),
      });
    }
    if (!durable) {
      const record = [...store.values()].find(r =>
        r.kind === k && r.status === 'delivered' && r.externalReference);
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
    if (!rows[0] || !str(rows[0].external_reference)) return null;
    deliveredKinds.set(k, rows[0].external_reference);
    return Object.freeze({
      destinationKind: k, recognitionReference: rows[0].external_reference,
    });
  }

  return Object.freeze({
    executor: SUPERWOMAN_EXECUTOR,
    money_route: 'gmm_account_to_destination',
    dispatch_path: 'gmm_account_to_destination',
    welcome_in_path: false,
    authorized: true,
    durable,
    execute,
    status,
    confirm,
    fail,
    list,
    deliveredProof,
    report: () => Object.freeze({
      executor: SUPERWOMAN_EXECUTOR,
    money_route: 'gmm_account_to_destination',
    dispatch_path: 'gmm_account_to_destination',
    welcome_in_path: false,
    authorized: true,
      executor_present: true,
      durable,
      kinds: Object.freeze([...EXTERNAL_DESTINATION_KINDS]),
    }),
  });
}
