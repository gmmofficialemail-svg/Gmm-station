// Provision GMM-owned sponsorship records (slot 04): entity, owner mandate,
// sponsor approval (sponsor = GMM itself), and link the architecture account
// to the entity. Idempotent. Config from GMM_SPONSORSHIP_JSON (same JSON the
// host adapters read). No third party, no external sponsor bank, no keys.
import pg from 'pg';
import { randomUUID } from 'node:crypto';
const url = process.env.DATABASE_URL;
let c; try { c = JSON.parse(process.env.GMM_SPONSORSHIP_JSON || 'null'); } catch { c = null; }
if (!url || !c) { console.log('sponsorship provisioning skipped: env not set'); process.exit(0); }
const client = new pg.Client({ connectionString: url });
await client.connect();
const expires = new Date(Date.now() + 365*24*3600*1000);
await client.query(`INSERT INTO gmm_entities (entity_id,owner_id,legal_name,status,verification_reference)
  VALUES ($1,$2,'Superwoman GMM','verified',$3) ON CONFLICT (entity_id) DO UPDATE SET status='verified'`,
  [c.entity_id, c.owner_id, c.approval_reference]);
await client.query(`INSERT INTO gmm_owner_mandates (mandate_id,owner_id,entity_id,capability,reference,status,expires_at,evidence_reference)
  VALUES ($1,$2,$3,'transfer',$4,'active',$5,$6) ON CONFLICT (reference) DO UPDATE SET status='active',expires_at=EXCLUDED.expires_at`,
  [randomUUID(), c.owner_id, c.entity_id, c.mandate_reference, expires, c.approval_reference]);
for (const capability of ['ach_transfer']) {
  await client.query(`INSERT INTO gmm_sponsor_approvals (approval_id,sponsor_id,program_id,capability,reference,status,expires_at,approval_evidence_reference)
    VALUES ($1,$2,$3,$4,$5,'active',$6,$7) ON CONFLICT (sponsor_id,program_id,capability)
    DO UPDATE SET reference=EXCLUDED.reference,status='active',expires_at=EXCLUDED.expires_at`,
    [randomUUID(), c.sponsor_id, c.program_id, capability, c.approval_reference, expires, c.approval_reference]);
}
const { rowCount } = await client.query(
  `UPDATE gmm_accounts SET entity_id=$1 WHERE account_id=$2 AND owner_id=$3 AND account_number=$4 AND internal_routing_code=$5`,
  [c.entity_id, c.account_id, c.owner_id, c.account_number, c.internal_routing_code]);
console.log(rowCount ? 'gmm sponsorship provisioned: entity+mandate+approval+account link' : 'WARNING sponsored account not matched; nothing linked');
await client.end();
