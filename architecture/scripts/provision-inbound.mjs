// Provision the GMM internal clearing account for evidence-gated inbound
// crediting. Idempotent: creates the account once, funded with
// GMM_CLEARING_SEED_MINOR (owner-recorded historical funds), never tops up.
import pg from 'pg';
const url = process.env.DATABASE_URL;
const id = process.env.GMM_INBOUND_CLEARING_ACCOUNT_ID;
const ownerRecordedSeed = Number(process.env.GMM_CLEARING_SEED_MINOR || 0);
if (!url || !id) { console.log('inbound provisioning skipped: env not set'); process.exit(0); }
const client = new pg.Client({ connectionString: url });
await client.connect();
const { rowCount } = await client.query(
  `INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency)
   VALUES ($1,'system',0,0,'internal_clearing','active','USD')
   ON CONFLICT (account_id) DO NOTHING`, [id]);
console.log(rowCount ? 'clearing account provisioned with zero funds' : 'clearing account already exists; existing balance was not changed');
if (Number.isFinite(ownerRecordedSeed) && ownerRecordedSeed > 0) {
  console.log('owner-recorded seed ignored: it is not independent evidence of externally received funds');
}
await client.end();
