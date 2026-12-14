import { createHash } from 'node:crypto';

/**
 * Shared helpers for the GMM-internal Increase capability modules
 * (rail transfers, checks, cards, lockboxes, entity onboarding).
 *
 * MemoryCapabilityRecordStore is test-only, exactly like MemoryLedgerStore.
 * Production uses PostgresCapabilityRecordStore (src/postgres-capability-record-store.js),
 * wired by production-factory.js; schema in migrations/008_gmm_increase_capability_gaps.sql.
 */
export const digest = value => createHash('sha256').update(String(value), 'utf8').digest('hex');
export const fingerprintOf = value => digest(JSON.stringify(value));

export const COLLECTIONS = Object.freeze(['railTransfers','checkDeposits','checkMailings','cards','cardAuthorizations','lockboxes','lockboxPayments','entities','idempotency']);

export class MemoryCapabilityRecordStore {
  constructor() {
    for (const name of COLLECTIONS) this[name] = new Map();
    this._tail = Promise.resolve();
  }
  async transact(fn) {
    const run = this._tail.then(() => fn(this));
    this._tail = run.catch(() => {});
    return run;
  }
}

export function requireRecordStore(records, collections, code) {
  if (!records || typeof records.transact !== 'function') throw new Error(code);
  for (const name of collections) if (!(records[name] instanceof Map) && typeof records[name]?.get !== 'function') throw new Error(code);
}

export function requireIdempotencyKey(idempotencyKey, code) {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 16 || idempotencyKey.length > 256) throw new Error(code);
}

export function requireUsdAmount(amountMinor, currency, code) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0 || currency !== 'USD') throw new Error(code);
}

export function transition(record, transitions, next, code, clock = () => new Date()) {
  const allowed = transitions[record.state] ?? [];
  if (!allowed.includes(next)) throw new Error(`${code}:${record.state}->${next}`);
  const at = clock().toISOString();
  record.state = next; record.updatedAt = at;
  (record.history ??= []).push({ state: next, at });
}

/**
 * Idempotent create inside one record-store transaction.
 * The same owner+key with the same payload returns the original record;
 * the same key with a different payload is rejected.
 */
export async function idempotentCreate(records, { scope, ownerId, idempotencyKey, requestFingerprint, collection, build, conflictCode }) {
  const key = digest(`${ownerId}:${idempotencyKey}`);
  return records.transact(async tx => {
    const priorId = tx.idempotency.get(`${scope}:${key}`);
    if (priorId) {
      const prior = tx[collection].get(priorId);
      if (!prior || prior.requestFingerprint !== requestFingerprint) throw new Error(conflictCode);
      return structuredClone(prior);
    }
    const record = build({ idempotencyHash: key, requestFingerprint, tx });
    tx[collection].set(record.id, record);
    tx.idempotency.set(`${scope}:${key}`, record.id);
    return structuredClone(record);
  });
}

/**
 * Every read goes through records.transact so the same module code works on the
 * test-only memory store and on the durable PostgresCapabilityRecordStore
 * (whose collections are only materialized inside a transaction).
 * Never call these helpers from inside another records.transact callback.
 */
export async function getOwned(records, collection, ownerId, id, notFoundCode) {
  return records.transact(async tx => {
    const record = tx[collection].get(id);
    if (!record || (ownerId !== null && record.ownerId !== ownerId)) throw new Error(notFoundCode);
    return structuredClone(record);
  });
}

export async function findRecord(records, collection, predicate) {
  return records.transact(async tx => {
    const record = [...tx[collection].values()].find(predicate);
    return record ? structuredClone(record) : null;
  });
}

export async function listRecords(records, collection, predicate) {
  return records.transact(async tx => [...tx[collection].values()].filter(predicate).map(item => structuredClone(item)));
}

/** Validate a verifier result so callers can never self-assert evidence. */
export function requireVerifiedEvidence(result, expected, code) {
  if (!result?.verified || typeof result.evidenceReference !== 'string' || !result.evidenceReference || result.evidenceReference.length > 256) throw new Error(code);
  for (const [field, value] of Object.entries(expected)) if (result[field] !== value) throw new Error(code);
  return result;
}
