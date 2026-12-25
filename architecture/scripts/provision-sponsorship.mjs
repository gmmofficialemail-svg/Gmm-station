// Provision the existing GMM sponsorship architecture without self-approving an
// external sponsor bank. GMM's internal entity and owner mandate are distinct
// from a third-party sponsor's contract/program approval. No provider access,
// account issuance, or money movement is activated by this script.
import pg from 'pg';
import { randomUUID } from 'node:crypto';

const url = process.env.DATABASE_URL;
let config;
try { config = JSON.parse(process.env.GMM_SPONSORSHIP_JSON || 'null'); }
catch { config = null; }

const required = [
  'owner_id', 'entity_id', 'sponsor_id', 'program_id', 'account_id',
  'account_number', 'internal_routing_code', 'mandate_reference',
  'approval_reference'
];
if (!url || !config || required.some(key =>
  typeof config[key] !== 'string' || !config[key].trim())) {
  console.log('sponsorship provisioning skipped: valid database/config required');
  process.exit(0);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('BEGIN');
  const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const internalEntityReference = `internal-config:${config.entity_id}`;
  const pendingSponsorEvidence = 'pending-external-sponsor-evidence';

  // An internal GMM entity is not an externally verified legal/sponsored entity.
  // Downgrade only the exact self-asserted record this old script created.
  await client.query(
    `INSERT INTO gmm_entities
       (entity_id, owner_id, legal_name, status, verification_reference)
     VALUES ($1, $2, 'Superwoman GMM', 'pending', $3)
     ON CONFLICT (entity_id) DO UPDATE
       SET status = 'pending', verification_reference = EXCLUDED.verification_reference
       WHERE gmm_entities.verification_reference IN ($4, EXCLUDED.verification_reference)`,
    [config.entity_id, config.owner_id, internalEntityReference, config.approval_reference]
  );

  // The owner's mandate is an internal authorization record, not a sponsor-bank approval.
  await client.query(
    `INSERT INTO gmm_owner_mandates
       (mandate_id, owner_id, entity_id, capability, reference, status, expires_at, evidence_reference)
     VALUES ($1, $2, $3, 'transfer', $4, 'active', $5, $6)
     ON CONFLICT (reference) DO UPDATE
       SET status = 'active', expires_at = EXCLUDED.expires_at`,
    [randomUUID(), config.owner_id, config.entity_id, config.mandate_reference,
      expiresAt, `owner-config:${config.mandate_reference}`]
  );

  // Preserve the sponsorship architecture, but never turn GMM's own config
  // into an active ACH/sponsor approval. Real approval must be independently
  // verified and activated through a separate evidence-backed process.
  for (const capability of ['ach_transfer']) {
    await client.query(
      `INSERT INTO gmm_sponsor_approvals
         (approval_id, sponsor_id, program_id, capability, reference, status,
          expires_at, approval_evidence_reference)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)
       ON CONFLICT (sponsor_id, program_id, capability) DO UPDATE
         SET reference = EXCLUDED.reference, status = 'pending',
             expires_at = EXCLUDED.expires_at,
             approval_evidence_reference = EXCLUDED.approval_evidence_reference
         WHERE gmm_sponsor_approvals.approval_evidence_reference
           IN ($8, $7)`,
      [randomUUID(), config.sponsor_id, config.program_id, capability,
        config.approval_reference, expiresAt, pendingSponsorEvidence,
        config.approval_reference]
    );
  }

  const { rowCount } = await client.query(
    `UPDATE gmm_accounts
        SET entity_id = $1
      WHERE account_id = $2 AND owner_id = $3
        AND account_number = $4 AND internal_routing_code = $5`,
    [config.entity_id, config.account_id, config.owner_id,
      config.account_number, config.internal_routing_code]
  );
  await client.query('COMMIT');
  console.log(rowCount
    ? 'GMM internal entity/mandate linked; external sponsor approval remains pending'
    : 'GMM sponsorship records provisioned; account mapping did not match');
} catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('GMM_SPONSORSHIP_PROVISIONING_FAILED');
  throw error;
} finally {
  await client.end();
}
