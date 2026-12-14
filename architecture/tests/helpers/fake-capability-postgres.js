import { readFileSync } from 'node:fs';

/**
 * Test-only in-process PostgreSQL stand-in for the capability record tables.
 * Its schema is parsed from migrations/008_gmm_increase_capability_gaps.sql so
 * the tests prove the store and the migration agree (column names, NOT NULL,
 * IN-list CHECKs, primary keys, single and composite UNIQUE constraints).
 * It models: per-transaction working copies (COMMIT/ROLLBACK), the advisory
 * lock, jsonb key re-ordering, the guard trigger (no DELETE, immutable owner,
 * amount and created_at) and append-only tables. Never used outside tests.
 */
const MIGRATION = new URL('../../migrations/008_gmm_increase_capability_gaps.sql', import.meta.url);

export function parseCapabilityMigration(sql = readFileSync(MIGRATION, 'utf8')) {
  const tables = new Map();
  for (const match of sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\);/g)) {
    const [, name, body] = match;
    const columns = new Map(); const uniques = []; let pk = null;
    for (const raw of body.split('\n')) {
      const line = raw.trim().replace(/,$/, '');
      if (!line) continue;
      const composite = line.match(/^UNIQUE \(([^)]+)\)$/);
      if (composite) { uniques.push(composite[1].split(',').map(s => s.trim())); continue; }
      if (/^CHECK /.test(line)) continue;
      const col = line.match(/^(\w+) (\w+)/);
      if (!col) continue;
      const def = { name: col[1], notNull: /NOT NULL/.test(line) || /PRIMARY KEY/.test(line), hasDefault: /DEFAULT|BIGSERIAL/.test(line), allowed: null };
      const inList = line.match(/CHECK \((\w+) IN \(([^)]*)\)\)/);
      if (inList && inList[1] === def.name) def.allowed = inList[2].split(',').map(s => s.trim().replace(/^'|'$/g, ''));
      if (/PRIMARY KEY/.test(line)) pk = def.name;
      if (/\bUNIQUE\b/.test(line)) uniques.push([def.name]);
      columns.set(def.name, def);
    }
    tables.set(name, { name, columns, uniques, pk });
  }
  const guarded = new Set((sql.match(/FOREACH t IN ARRAY ARRAY\[([^\]]+)\] LOOP\s+EXECUTE format\('DROP TRIGGER IF EXISTS %I ON %I', t \|\| '_guard'/) ?? [,''])[1].match(/'(\w+)'/g)?.map(s => s.slice(1, -1)) ?? []);
  const appendOnly = new Set((sql.match(/FOREACH t IN ARRAY ARRAY\[([^\]]+)\] LOOP\s+EXECUTE format\('DROP TRIGGER IF EXISTS %I ON %I', t \|\| '_append_only'/) ?? [,''])[1].match(/'(\w+)'/g)?.map(s => s.slice(1, -1)) ?? []);
  return { tables, guarded, appendOnly };
}

const sortKeys = value => Array.isArray(value) ? value.map(sortKeys) : (value && typeof value === 'object')
  ? Object.fromEntries(Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)).map(k => [k, sortKeys(value[k])])) : value;
const pgError = (code, message, constraint) => Object.assign(new Error(message), { code, constraint });

export class FakeCapabilityPostgres {
  constructor(schema = parseCapabilityMigration()) {
    this.schema = schema;
    this.data = new Map([...schema.tables.keys()].map(name => [name, new Map()]));
    this.lockTail = Promise.resolve();
    this.statements = [];
    this.serial = 0;
  }
  async query(sql) { if (/^SELECT 1/.test(sql)) return { rows: [{ ok: 1 }] }; throw new Error(`FAKE_POOL_QUERY_UNSUPPORTED:${sql}`); }
  async end() {}
  async connect() {
    const db = this; let work = null; let release = null;
    const finish = () => { work = null; if (release) { release(); release = null; } };
    return {
      release() { finish(); },
      async query(sql, params = []) {
        db.statements.push(sql);
        if (/^BEGIN/.test(sql)) { work = 'pending_lock'; return { rows: [] }; }
        if (/pg_advisory_xact_lock/.test(sql)) {
          const prev = db.lockTail; let r; db.lockTail = new Promise(res => { r = res; }); await prev; release = r;
          // Snapshot taken under the lock, as SERIALIZABLE + advisory lock guarantees.
          work = new Map([...db.data].map(([t, rows]) => [t, new Map([...rows].map(([k, v]) => [k, structuredClone(v)]))]));
          return { rows: [] };
        }
        if (sql === 'COMMIT') { db.data = work; finish(); return { rows: [] }; }
        if (sql === 'ROLLBACK') { finish(); return { rows: [] }; }
        if (!work || work === 'pending_lock') throw new Error('FAKE_PG_NO_TRANSACTION_OR_LOCK');
        return db.#run(work, sql, params);
      }
    };
  }

  #table(name) { const t = this.schema.tables.get(name); if (!t) throw pgError('42P01', `relation "${name}" does not exist`); return t; }

  #validate(table, row, rows, selfKey) {
    for (const [name, col] of table.columns) {
      const value = row[name];
      if (col.notNull && !col.hasDefault && (value === null || value === undefined)) throw pgError('23502', `null value in column "${name}" of "${table.name}"`);
      if (col.allowed && value !== null && value !== undefined && !col.allowed.includes(value)) throw pgError('23514', `check violation on ${table.name}.${name}=${value}`);
    }
    for (const cols of [[table.pk], ...table.uniques]) {
      if (cols.some(c => row[c] === null || row[c] === undefined)) continue;
      for (const [key, other] of rows) if (key !== selfKey && cols.every(c => other[c] === row[c])) throw pgError('23505', `duplicate key on ${table.name}(${cols.join(',')})`, `${table.name}_${cols.join('_')}_key`);
    }
  }

  #run(work, sql, params) {
    let m;
    if ((m = sql.match(/^SELECT (\w+) AS id, record FROM (\w+) FOR UPDATE$/))) {
      this.#table(m[2]);
      return { rows: [...work.get(m[2]).values()].map(row => ({ id: row[m[1]], record: sortKeys(JSON.parse(row.record)) })) };
    }
    if ((m = sql.match(/^SELECT idempotency_key, record_id FROM gmm_capability_idempotency FOR UPDATE$/))) {
      return { rows: [...work.get('gmm_capability_idempotency').values()].map(r => ({ idempotency_key: r.idempotency_key, record_id: r.record_id })) };
    }
    if ((m = sql.match(/^INSERT INTO (\w+) \(([^)]+)\) VALUES \(([^)]+)\)$/))) {
      const table = this.#table(m[1]); const names = m[2].split(',');
      for (const n of names) if (!table.columns.has(n)) throw pgError('42703', `column "${n}" of "${table.name}" does not exist`);
      const row = Object.fromEntries([...table.columns.keys()].map(n => [n, null]));
      names.forEach((n, i) => { row[n] = params[i]; });
      if (table.columns.has('history_id')) row.history_id = ++this.serial;
      if (row.record !== null && typeof row.record === 'string') JSON.parse(row.record);
      const rows = work.get(table.name); const key = String(row[table.pk]);
      this.#validate(table, row, rows, null);
      rows.set(key, row);
      return { rows: [], rowCount: 1 };
    }
    if ((m = sql.match(/^UPDATE (\w+) SET (.+) WHERE (\w+)=\$1$/))) {
      const table = this.#table(m[1]);
      if (this.schema.appendOnly.has(table.name)) throw pgError('P0001', 'GMM_CAPABILITY_TABLE_IS_APPEND_ONLY');
      const rows = work.get(table.name); const key = String(params[0]); const old = rows.get(key);
      if (!old) return { rows: [], rowCount: 0 };
      const next = { ...old };
      for (const part of m[2].split(',')) { const [, n, idx] = part.match(/^(\w+)=\$(\d+)/); if (!table.columns.has(n)) throw pgError('42703', `column "${n}" does not exist`); next[n] = params[Number(idx) - 1]; }
      if (this.schema.guarded.has(table.name) && (next.owner_id !== old.owner_id || next.amount_minor !== old.amount_minor || next.created_at !== old.created_at)) throw pgError('P0001', 'GMM_CAPABILITY_RECORD_IDENTITY_IS_IMMUTABLE');
      this.#validate(table, next, rows, key);
      rows.set(key, next);
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`FAKE_PG_UNSUPPORTED:${sql}`);
  }

  rows(table) { return [...this.data.get(table).values()]; }
}
