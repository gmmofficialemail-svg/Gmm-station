import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL required'); process.exit(1); }
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query('CREATE TABLE IF NOT EXISTS gmm_schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
const files = (await readdir(new URL('../migrations/', import.meta.url))).filter(f => f.endsWith('.sql')).sort();
for (const file of files) {
  const { rows } = await client.query('SELECT 1 FROM gmm_schema_migrations WHERE name=$1', [file]);
  if (rows.length) { console.log('skip', file); continue; }
  const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
  await client.query(sql);
  await client.query('INSERT INTO gmm_schema_migrations(name) VALUES($1)', [file]);
  console.log('applied', file);
}
await client.end();
console.log('migrations complete');
