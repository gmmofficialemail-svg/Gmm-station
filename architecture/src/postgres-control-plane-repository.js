import { randomUUID } from 'node:crypto';

/**
 * PostgreSQL repository for the ownership/sponsorship/account/webhook-control
 * modules. Supply a pg-compatible pool configured with TLS/Render private URL.
 * This is not the transaction-engine store; see docs for that remaining gate.
 */
export class PostgresControlPlaneRepository {
  constructor({ pool, clock = () => new Date() }) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') throw new Error('POSTGRES_POOL_REQUIRED');
    this.pool = pool;
    this.clock = clock;
  }

  async recordOwnerLoginAttempt(keyHash, now, windowMs) {
    const { rows } = await this.pool.query(`WITH cleanup AS (DELETE FROM gmm_owner_login_attempts WHERE window_started_at < $2::timestamptz - interval '1 day') INSERT INTO gmm_owner_login_attempts (source_hash,attempt_count,window_started_at) VALUES ($1,1,$2) ON CONFLICT (source_hash) DO UPDATE SET attempt_count=CASE WHEN gmm_owner_login_attempts.window_started_at <= $2::timestamptz - ($3 * interval '1 millisecond') THEN 1 ELSE gmm_owner_login_attempts.attempt_count+1 END, window_started_at=CASE WHEN gmm_owner_login_attempts.window_started_at <= $2::timestamptz - ($3 * interval '1 millisecond') THEN $2 ELSE gmm_owner_login_attempts.window_started_at END RETURNING attempt_count`, [keyHash,now,windowMs]);
    return Number(rows[0]?.attempt_count ?? 0);
  }

  async resetOwnerLoginAttempts(keyHash) {
    await this.pool.query(`DELETE FROM gmm_owner_login_attempts WHERE source_hash=$1`, [keyHash]);
  }

  async createOwnerSession({ ownerId, tokenHash, expiresAt }) {
    const { rows } = await this.pool.query(`WITH cleanup AS (DELETE FROM gmm_owner_sessions WHERE expires_at < $4::timestamptz OR revoked_at < $4::timestamptz - interval '30 days') INSERT INTO gmm_owner_sessions (session_id,owner_id,token_hash,expires_at) VALUES ($1,$2,$3,$4) RETURNING session_id,owner_id,expires_at,revoked_at`, [randomUUID(),ownerId,tokenHash,expiresAt]);
    return mapOwnerSession(rows[0]);
  }

  async findOwnerSession(tokenHash) {
    const { rows } = await this.pool.query(`SELECT session_id,owner_id,expires_at,revoked_at FROM gmm_owner_sessions WHERE token_hash=$1`, [tokenHash]);
    return rows[0] ? mapOwnerSession(rows[0]) : null;
  }

  async revokeOwnerSession(tokenHash, revokedAt) {
    const { rowCount } = await this.pool.query(`UPDATE gmm_owner_sessions SET revoked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL`, [tokenHash,revokedAt]);
    return rowCount === 1;
  }

  async getEntity(entityId) {
    const { rows } = await this.pool.query(`SELECT entity_id, owner_id, legal_name, status, verification_reference FROM gmm_entities WHERE entity_id=$1`, [entityId]);
    const r = rows[0];
    return r ? { entityId:r.entity_id, ownerId:r.owner_id, legalName:r.legal_name, status:r.status, verificationReference:r.verification_reference } : null;
  }

  async getAccount(accountId) {
    const { rows } = await this.pool.query(`SELECT account_id, owner_id, entity_id, status, currency FROM gmm_accounts WHERE account_id=$1`, [accountId]);
    const r = rows[0];
    return r ? { accountId:r.account_id, ownerId:r.owner_id, entityId:r.entity_id, status:r.status, currency:r.currency } : null;
  }

  async getMandate(ownerId, entityId, capability) {
    const { rows } = await this.pool.query(`SELECT mandate_id, owner_id, entity_id, capability, reference, status, expires_at, evidence_reference FROM gmm_owner_mandates WHERE owner_id=$1 AND entity_id=$2 AND capability=$3 AND status='active' AND expires_at>$4 ORDER BY created_at DESC LIMIT 1`, [ownerId, entityId, capability, this.clock()]);
    const r=rows[0];
    return r ? { mandateId:r.mandate_id, ownerId:r.owner_id, entityId:r.entity_id, capability:r.capability, reference:r.reference, status:r.status, expiresAt:r.expires_at, evidenceReference:r.evidence_reference } : null;
  }

  async getApproval({ sponsorId, programId, capability }) {
    const { rows } = await this.pool.query(`SELECT approval_id, sponsor_id, program_id, capability, reference, status, expires_at, approval_evidence_reference FROM gmm_sponsor_approvals WHERE sponsor_id=$1 AND program_id=$2 AND capability=$3 LIMIT 1`, [sponsorId, programId, capability]);
    const r=rows[0];
    return r ? { approvalId:r.approval_id, sponsorId:r.sponsor_id, programId:r.program_id, capability:r.capability, reference:r.reference, status:r.status, expiresAt:r.expires_at, approvalEvidenceReference:r.approval_evidence_reference } : null;
  }

  async insertExternalAccount({ ownerId, tokenHash, institutionId, accountFingerprint, verificationEvidenceId, status }) {
    const { rows } = await this.pool.query(`INSERT INTO gmm_external_accounts (external_account_id, owner_id, token_hash, institution_id, account_fingerprint, verification_evidence_id, status) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (owner_id, token_hash) DO UPDATE SET institution_id=EXCLUDED.institution_id, account_fingerprint=EXCLUDED.account_fingerprint, verification_evidence_id=EXCLUDED.verification_evidence_id, status=EXCLUDED.status RETURNING external_account_id, owner_id, token_hash, institution_id, account_fingerprint, verification_evidence_id, status`, [randomUUID(),ownerId,tokenHash,institutionId,accountFingerprint,verificationEvidenceId,status]);
    return mapExternal(rows[0]);
  }

  async findExternalAccount(ownerId, tokenHash) {
    const { rows } = await this.pool.query(`SELECT external_account_id, owner_id, token_hash, institution_id, account_fingerprint, verification_evidence_id, status FROM gmm_external_accounts WHERE owner_id=$1 AND token_hash=$2`, [ownerId,tokenHash]);
    return rows[0] ? mapExternal(rows[0]) : null;
  }

  async insertUnitCustomer({ ownerId, unitCustomerId, customerType = 'customer', status = 'active' }) {
    const inserted = await this.pool.query(`INSERT INTO gmm_unit_customers
      (owner_id,unit_customer_id,customer_type,status) VALUES ($1,$2,$3,$4)
      ON CONFLICT (unit_customer_id) DO NOTHING
      RETURNING owner_id,unit_customer_id,customer_type,status`, [ownerId,unitCustomerId,customerType,status]);
    if (inserted.rows[0]) return mapUnitCustomer(inserted.rows[0]);
    const existing = await this.pool.query(`SELECT owner_id,unit_customer_id,customer_type,status
      FROM gmm_unit_customers WHERE unit_customer_id=$1`, [unitCustomerId]);
    const row = existing.rows[0];
    if (!row || row.owner_id !== ownerId) throw new Error('UNIT_CUSTOMER_ALREADY_MAPPED');
    return mapUnitCustomer(row);
  }

  async findUnitCustomer(ownerId, unitCustomerId) {
    const { rows } = await this.pool.query(`SELECT owner_id,unit_customer_id,customer_type,status
      FROM gmm_unit_customers WHERE owner_id=$1 AND unit_customer_id=$2`, [ownerId,unitCustomerId]);
    return rows[0] ? mapUnitCustomer(rows[0]) : null;
  }

  async insertUnitAccountLink({ ownerId, customerId, unitAccountId, routingNumber, accountLast4, status }) {
    const inserted = await this.pool.query(`INSERT INTO gmm_unit_accounts
      (unit_account_id,owner_id,unit_customer_id,routing_number,account_last4,status)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (unit_account_id) DO NOTHING
      RETURNING unit_account_id,owner_id,unit_customer_id,routing_number,account_last4,status`,
      [unitAccountId,ownerId,customerId,routingNumber,accountLast4,status]);
    if (inserted.rows[0]) return mapUnitAccount(inserted.rows[0]);
    const existing = await this.pool.query(`SELECT unit_account_id,owner_id,unit_customer_id,routing_number,account_last4,status
      FROM gmm_unit_accounts WHERE unit_account_id=$1`, [unitAccountId]);
    const row = existing.rows[0];
    if (!row || row.owner_id !== ownerId || row.unit_customer_id !== customerId) {
      throw new Error('UNIT_ACCOUNT_ALREADY_MAPPED');
    }
    const updated = await this.pool.query(`UPDATE gmm_unit_accounts SET routing_number=$3,
      account_last4=$4,status=$5,updated_at=now()
      WHERE unit_account_id=$1 AND owner_id=$2
      RETURNING unit_account_id,owner_id,unit_customer_id,routing_number,account_last4,status`,
      [unitAccountId,ownerId,routingNumber,accountLast4,status]);
    return mapUnitAccount(updated.rows[0]);
  }

  async findUnitAccountLink(ownerId, unitAccountId) {
    const { rows } = await this.pool.query(`SELECT unit_account_id,owner_id,unit_customer_id,routing_number,account_last4,status
      FROM gmm_unit_accounts WHERE owner_id=$1 AND unit_account_id=$2`, [ownerId,unitAccountId]);
    return rows[0] ? mapUnitAccount(rows[0]) : null;
  }

  async updateUnitAccountStatus(unitAccountId, status) {
    const { rowCount } = await this.pool.query(`UPDATE gmm_unit_accounts
      SET status=$2,updated_at=now() WHERE unit_account_id=$1`, [unitAccountId,status]);
    if (rowCount !== 1) throw new Error('UNIT_ACCOUNT_MAPPING_NOT_FOUND');
  }

  async insertIfAbsent({ provider, eventId, eventType, providerObjectId, rawPayload, signatureVerifiedAt }) {
    const { rows } = await this.pool.query(`INSERT INTO gmm_webhook_inbox (provider,event_id,event_type,provider_object_id,raw_payload,signature_verified_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (provider,event_id) DO NOTHING RETURNING provider,event_id,event_type,provider_object_id,received_at`, [provider,eventId,eventType,providerObjectId,JSON.stringify(rawPayload),signatureVerifiedAt]);
    if (rows[0]) return { inserted:true, ...mapWebhook(rows[0]) };
    const prior=await this.pool.query(`SELECT provider,event_id,event_type,provider_object_id,received_at FROM gmm_webhook_inbox WHERE provider=$1 AND event_id=$2`, [provider,eventId]);
    return { inserted:false, ...mapWebhook(prior.rows[0]) };
  }

  async claimNext() {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selected=await client.query(`SELECT provider,event_id,event_type,provider_object_id,raw_payload,attempt_count FROM gmm_webhook_inbox WHERE processed_at IS NULL AND (claimed_at IS NULL OR claimed_at < $1) ORDER BY received_at FOR UPDATE SKIP LOCKED LIMIT 1`, [new Date(this.clock().getTime()-5*60*1000)]);
      const r=selected.rows[0];
      if (!r) { await client.query('COMMIT'); return null; }
      const claimToken=randomUUID();
      await client.query(`UPDATE gmm_webhook_inbox SET claimed_at=$3, claim_token=$4, attempt_count=attempt_count+1 WHERE provider=$1 AND event_id=$2`, [r.provider,r.event_id,this.clock(),claimToken]);
      await client.query('COMMIT');
      return { provider:r.provider, eventId:r.event_id, eventType:r.event_type, providerObjectId:r.provider_object_id, rawPayload:r.raw_payload, attemptCount:Number(r.attempt_count)+1, claimToken };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }

  async markProcessed(provider,eventId,claimToken) {
    if (!claimToken) throw new Error('WEBHOOK_CLAIM_TOKEN_REQUIRED');
    const { rowCount }=await this.pool.query(`UPDATE gmm_webhook_inbox SET processed_at=$4, claimed_at=NULL, claim_token=NULL, processing_error=NULL WHERE provider=$1 AND event_id=$2 AND claim_token=$3 AND processed_at IS NULL`, [provider,eventId,claimToken,this.clock()]);
    if (rowCount !== 1) throw new Error('WEBHOOK_CLAIM_OR_STATE_CONFLICT');
  }

  async markFailed(provider,eventId,error,claimToken) {
    if (!claimToken) throw new Error('WEBHOOK_CLAIM_TOKEN_REQUIRED');
    await this.pool.query(`UPDATE gmm_webhook_inbox SET claimed_at=NULL, claim_token=NULL, processing_error=$4 WHERE provider=$1 AND event_id=$2 AND claim_token=$3 AND processed_at IS NULL`, [provider,eventId,claimToken,String(error).slice(0,1000)]);
  }

  async recordBatch(exceptions) {
    if (!Array.isArray(exceptions) || exceptions.length===0) return 0;
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const item of exceptions) await client.query(`INSERT INTO gmm_reconciliation_exceptions (exception_id,account_id,reference,reason,detected_at) VALUES ($1,$2,$3,$4,$5)`, [randomUUID(),item.accountId,item.reference,item.reason,item.detectedAt]);
      await client.query('COMMIT');
      return exceptions.length;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
}

function mapUnitCustomer(r) {
  return { ownerId:r.owner_id, unitCustomerId:r.unit_customer_id, customerType:r.customer_type, status:r.status };
}
function mapUnitAccount(r) {
  return { ownerId:r.owner_id, customerId:r.unit_customer_id, unitAccountId:r.unit_account_id,
    routingNumber:r.routing_number, accountLast4:r.account_last4, status:r.status };
}
function mapExternal(r) { return { externalAccountId:r.external_account_id, ownerId:r.owner_id, tokenHash:r.token_hash, institutionId:r.institution_id, accountFingerprint:r.account_fingerprint, verificationEvidenceId:r.verification_evidence_id, status:r.status }; }
function mapWebhook(r) { return { provider:r.provider, eventId:r.event_id, eventType:r.event_type, providerObjectId:r.provider_object_id, receivedAt:r.received_at }; }

function mapOwnerSession(r) { return { sessionId:r.session_id, ownerId:r.owner_id, expiresAt:r.expires_at, revokedAt:r.revoked_at }; }
