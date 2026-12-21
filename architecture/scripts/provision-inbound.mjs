// Provision the GMM internal clearing account for evidence-gated inbound
// crediting and the separate PayPal payout settlement counter-account.
// Idempotent: creates accounts with zero funds and never tops up balances.
import pg from 'pg';

const url = process.env.DATABASE_URL;
const inboundId = process.env.GMM_INBOUND_CLEARING_ACCOUNT_ID;
const paypalId = process.env.PAYPAL_SETTLEMENT_ACCOUNT_ID;
const settlementId = process.env.GMM_SETTLEMENT_ACCOUNT_ID?.trim() || null;
const ownerRecordedSeed = Number(process.env.GMM_CLEARING_SEED_MINOR || 0);

if (!url || (!inboundId && !paypalId && !settlementId)) {
  console.log('clearing provisioning skipped: no clearing account IDs configured');
  process.exit(0);
}
if (inboundId && paypalId && inboundId === paypalId) {
  throw new Error('GMM_INBOUND_AND_PAYPAL_CLEARING_ACCOUNTS_MUST_BE_DISTINCT');
}

const client = new pg.Client({ connectionString:url });
await client.connect();
try {
  if (inboundId) {
    const { rowCount } = await client.query(
      `INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency)
       VALUES ($1,'system',0,0,'internal_clearing','active','USD')
       ON CONFLICT (account_id) DO NOTHING`, [inboundId]);
    console.log(rowCount ? 'inbound clearing account provisioned with zero funds' : 'inbound clearing account already exists; existing balance was not changed');
    if (Number.isFinite(ownerRecordedSeed) && ownerRecordedSeed > 0) {
      console.log('owner-recorded seed ignored: it is not independent evidence of externally received funds');
    }
  }

  if (settlementId) {
    const { rowCount } = await client.query(
      `INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency)
       VALUES ($1,'system',0,0,'internal_clearing','active','USD')
       ON CONFLICT (account_id) DO NOTHING`, [settlementId]);
    const { rows } = await client.query(
      'SELECT owner_id,account_kind,status,currency FROM gmm_accounts WHERE account_id=$1', [settlementId]);
    const account = rows[0];
    if (!account || account.owner_id !== 'system' || account.account_kind !== 'internal_clearing' ||
        account.status !== 'active' || account.currency !== 'USD') {
      throw new Error('GMM_SETTLEMENT_ACCOUNT_ID_MUST_BE_A_DEDICATED_SYSTEM_USD_ACCOUNT');
    }
    console.log(rowCount ? 'Superwoman settlement account provisioned with zero funds' : 'Superwoman settlement account already exists; existing balance was not changed');
  }

  if (paypalId) {
    await client.query(
      `INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency)
       VALUES ($1,'system',0,0,'paypal_payout_clearing','active','USD')
       ON CONFLICT (account_id) DO NOTHING`, [paypalId]);
    const { rows } = await client.query(
      'SELECT owner_id,account_kind,status,currency FROM gmm_accounts WHERE account_id=$1', [paypalId]);
    const account = rows[0];
    if (!account || account.owner_id !== 'system' || account.account_kind !== 'paypal_payout_clearing' ||
        account.status !== 'active' || account.currency !== 'USD') {
      throw new Error('PAYPAL_SETTLEMENT_ACCOUNT_ID_MUST_BE_A_DEDICATED_SYSTEM_USD_ACCOUNT');
    }
    console.log('PayPal payout clearing account verified; no funds were created or added');
  }
} finally {
  await client.end();
}
