import { COLLECTIONS } from './capability-records.js';

/**
 * Durable PostgreSQL store for the GMM-internal Increase capability records
 * (rail transfers, mailed checks, check deposits, cards, card authorizations,
 * lockboxes, lockbox payments, onboarding entities and their idempotency keys).
 *
 * It implements the same transaction contract as MemoryCapabilityRecordStore,
 * following the PostgresLedgerStore pattern: one SERIALIZABLE transaction,
 * a transaction-scoped advisory lock, rows loaded FOR UPDATE into Maps, the
 * callback runs, then only new/changed rows are flushed before COMMIT.
 *
 *  - Records are never deleted (the store refuses and the migration's trigger
 *    rejects DELETE). Owner, amount and creation time can never be rewritten.
 *  - Idempotency keys are insert-only; re-pointing a key is refused.
 *  - Every created record and every state/status change is appended to
 *    gmm_capability_state_history, which is append-only.
 *  - Unique constraints (idempotency, provider reference, source reference,
 *    card token, network authorization reference) are the final guard; a
 *    violation rolls the whole transaction back.
 *  - Collections exist only inside transact(). Reading them outside a
 *    transaction throws, so nothing can silently read stale or memory data.
 *
 * Requires migration 008_gmm_increase_capability_gaps.sql (not applied by this
 * code). Supply a pg-compatible pool; no credentials are read here.
 */
const text = value => (typeof value === 'string' && value.length ? value : null);
const num = value => (Number.isSafeInteger(value) ? value : null);
const ts = value => text(value);

export const CAPABILITY_TABLES = Object.freeze({
  railTransfers: { table: 'gmm_rail_transfers', id: 'transfer_id', columns: r => ({
    owner_id: r.ownerId, source_account_id: r.sourceAccountId, rail: r.details?.rail, amount_minor: r.amountMinor, currency: r.currency,
    recipient_token: r.details?.recipientToken, state: r.state, idempotency_hash: r.idempotencyHash, provider_reference: text(r.providerReference) }) },
  checkMailings: { table: 'gmm_check_mailings', id: 'check_id', columns: r => ({
    owner_id: r.ownerId, source_account_id: r.sourceAccountId, amount_minor: r.amountMinor, currency: r.currency, state: r.state,
    idempotency_hash: r.idempotencyHash, provider_reference: text(r.providerReference) }) },
  checkDeposits: { table: 'gmm_check_deposits', id: 'deposit_id', columns: r => ({
    owner_id: r.ownerId, account_id: r.accountId, amount_minor: r.amountMinor, currency: r.currency, source_reference: r.sourceReference, state: r.state }) },
  cards: { table: 'gmm_cards', id: 'card_id', columns: r => ({
    owner_id: r.ownerId, account_id: r.accountId, status: r.status, card_token: text(r.cardToken), last4: text(r.last4) }) },
  cardAuthorizations: { table: 'gmm_card_authorizations', id: 'authorization_id', columns: r => ({
    card_id: text(r.cardId), owner_id: text(r.ownerId), account_id: text(r.accountId), card_token: r.cardToken, amount_minor: r.amountMinor, currency: r.currency,
    merchant_category_code: r.merchantCategoryCode, network_authorization_reference: r.networkAuthorizationReference, decision: r.decision, state: r.state }) },
  lockboxes: { table: 'gmm_lockboxes', id: 'lockbox_id', columns: r => ({
    owner_id: r.ownerId, account_id: r.accountId, status: r.status, mailing_address_reference: text(r.mailingAddressReference) }) },
  lockboxPayments: { table: 'gmm_lockbox_payments', id: 'payment_id', columns: r => ({
    owner_id: r.ownerId, lockbox_id: r.details?.lockboxId, account_id: r.accountId, amount_minor: r.amountMinor, currency: r.currency, source_reference: r.sourceReference, state: r.state }) },
  entities: { table: 'gmm_onboarding_entities', id: 'entity_id', columns: r => ({
    owner_id: r.ownerId, entity_type: r.entityType, state: r.state }) }
});
const RECORD_COLLECTIONS = Object.keys(CAPABILITY_TABLES);
const stateOf = record => record?.state ?? record?.status ?? null;

class OutsideTransactionCollection {
  constructor(name) { this.name = name; this.durable = true; }
  #fail() { throw new Error(`GMM_CAPABILITY_RECORD_READ_REQUIRES_TRANSACTION:${this.name}`); }
  get() { this.#fail(); } set() { this.#fail(); } has() { this.#fail(); } values() { this.#fail(); } entries() { this.#fail(); }
}

export class PostgresCapabilityRecordStore {
  constructor({ pool, clock = () => new Date() }) {
    if (!pool || typeof pool.connect !== 'function') throw new Error('POSTGRES_POOL_REQUIRED');
    this.pool = pool; this.clock = clock; this.durable = true;
    for (const name of COLLECTIONS) this[name] = new OutsideTransactionCollection(name);
  }

  async transact(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('superwoman_gmm_capabilities_v1'))");
      const { tx, snapshot } = await this.#load(client);
      const result = await fn(tx);
      await this.#flush(client, tx, snapshot);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      if (error?.code === '40001' || error?.code === '40P01') error.message = 'DATABASE_TRANSACTION_RETRY_REQUIRED';
      else if (error?.code === '23505') error.message = `GMM_CAPABILITY_UNIQUE_CONFLICT:${error.constraint ?? 'unique'}`;
      throw error;
    } finally { client.release(); }
  }

  async #load(client) {
    const tx = {}; const snapshot = {};
    const results = await Promise.all([
      ...RECORD_COLLECTIONS.map(name => client.query(`SELECT ${CAPABILITY_TABLES[name].id} AS id, record FROM ${CAPABILITY_TABLES[name].table} FOR UPDATE`)),
      client.query('SELECT idempotency_key, record_id FROM gmm_capability_idempotency FOR UPDATE')
    ]);
    RECORD_COLLECTIONS.forEach((name, index) => {
      tx[name] = new Map(); snapshot[name] = new Map();
      for (const row of results[index].rows ?? []) {
        const record = typeof row.record === 'string' ? JSON.parse(row.record) : row.record;
        tx[name].set(String(row.id), record);
        snapshot[name].set(String(row.id), { json: JSON.stringify(record), state: stateOf(record) });
      }
    });
    tx.idempotency = new Map(); snapshot.idempotency = new Map();
    for (const row of results.at(-1).rows ?? []) { tx.idempotency.set(row.idempotency_key, String(row.record_id)); snapshot.idempotency.set(row.idempotency_key, String(row.record_id)); }
    return { tx, snapshot };
  }

  async #flush(client, tx, snapshot) {
    for (const name of RECORD_COLLECTIONS) {
      const spec = CAPABILITY_TABLES[name];
      for (const id of snapshot[name].keys()) if (!tx[name].has(id)) throw new Error(`GMM_CAPABILITY_RECORD_DELETE_FORBIDDEN:${name}`);
      for (const [id, record] of tx[name]) {
        if (!record || record.id !== id) throw new Error(`GMM_CAPABILITY_RECORD_ID_MISMATCH:${name}`);
        const json = JSON.stringify(record);
        const prior = snapshot[name].get(id);
        if (prior && prior.json === json) continue;
        const columns = { [spec.id]: id, ...spec.columns(record), record: json, created_at: ts(record.createdAt) ?? this.clock().toISOString(), updated_at: ts(record.updatedAt) ?? this.clock().toISOString() };
        const names = Object.keys(columns); const values = Object.values(columns).map(value => value === undefined ? null : value);
        if (!prior) {
          await client.query(`INSERT INTO ${spec.table} (${names.join(',')}) VALUES (${names.map((n, i) => n === 'record' ? `$${i + 1}::jsonb` : `$${i + 1}`).join(',')})`, values);
        } else {
          const sets = names.slice(1).map((n, i) => `${n}=$${i + 2}${n === 'record' ? '::jsonb' : ''}`);
          const { rowCount } = await client.query(`UPDATE ${spec.table} SET ${sets.join(',')} WHERE ${spec.id}=$1`, values);
          if (rowCount !== 1) throw new Error(`GMM_CAPABILITY_RECORD_UPDATE_CONFLICT:${name}`);
        }
        const state = stateOf(record);
        if (!prior || prior.state !== state) {
          await client.query('INSERT INTO gmm_capability_state_history (collection,record_id,state,recorded_at) VALUES ($1,$2,$3,$4)', [name, id, state, columns.updated_at]);
        }
      }
    }
    for (const key of snapshot.idempotency.keys()) if (!tx.idempotency.has(key)) throw new Error('GMM_CAPABILITY_IDEMPOTENCY_DELETE_FORBIDDEN');
    for (const [key, recordId] of tx.idempotency) {
      const prior = snapshot.idempotency.get(key);
      if (prior === undefined) await client.query('INSERT INTO gmm_capability_idempotency (idempotency_key,record_id) VALUES ($1,$2)', [key, recordId]);
      else if (prior !== recordId) throw new Error('GMM_CAPABILITY_IDEMPOTENCY_REPOINT_FORBIDDEN');
    }
  }
}

/** Test/inspection helper: true only for the durable store. */
export const isDurableCapabilityStore = records => records instanceof PostgresCapabilityRecordStore;
