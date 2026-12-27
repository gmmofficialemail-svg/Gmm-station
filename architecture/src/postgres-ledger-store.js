import { randomUUID } from 'node:crypto';

/**
 * Durable PostgreSQL store implementing the synchronous Map transaction contract
 * used by Ledger and TransferService. A transaction-scoped advisory lock keeps
 * the initial implementation serializable across app instances; row-level locks
 * and constraints remain the final guard. Never use MemoryLedgerStore in prod.
 */
export class PostgresLedgerStore {
  constructor({ pool, clock = () => new Date() }) {
    if (!pool || typeof pool.connect !== 'function') throw new Error('POSTGRES_POOL_REQUIRED');
    this.pool = pool; this.clock = clock;
  }

  async transact(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('superwoman_gmm_ledger_v1'))");
      const tx = await this.#load(client);
      const result = await fn(tx);
      await this.#flush(client, tx);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      if (error?.code === '40001' || error?.code === '40P01') error.message = 'DATABASE_TRANSACTION_RETRY_REQUIRED';
      throw error;
    } finally { client.release(); }
  }

  async #load(client) {
    const [a,j,r,t,i,p] = await Promise.all([
      client.query('SELECT account_id, owner_id, posted_minor, reserved_minor, account_kind, status, currency, account_number, internal_routing_code FROM gmm_accounts ORDER BY account_id FOR UPDATE'),
      client.query('SELECT journal_id, journal_reference, journal_kind, debit_account_id, credit_account_id, amount_minor, currency, transfer_id, evidence_reference, created_at FROM gmm_ledger_journals'),
      client.query('SELECT transfer_id, account_id, amount_minor, status, settlement_journal_reference, created_at FROM gmm_transfer_reservations ORDER BY transfer_id FOR UPDATE'),
      client.query('SELECT * FROM gmm_transfers ORDER BY transfer_id FOR UPDATE'),
      client.query('SELECT idempotency_key, request_fingerprint, transfer_id, account_id, amount_minor, status, created_at FROM gmm_idempotency_records ORDER BY idempotency_key FOR UPDATE'),
      client.query('SELECT * FROM gmm_inbound_payments ORDER BY payment_id FOR UPDATE')
    ]);
    const accounts = new Map(a.rows.map(x => [x.account_id, { id:x.account_id, ownerId:x.owner_id, balanceMinor:Number(x.posted_minor), reservedMinor:Number(x.reserved_minor), accountKind:x.account_kind, status:x.status, currency:x.currency, accountNumber:x.account_number ?? null, internalRoutingCode:x.internal_routing_code ?? null }]));
    const journals = new Map(j.rows.map(x => [x.journal_reference, { id:x.journal_id, reference:x.journal_reference, kind:x.journal_kind, debitAccountId:x.debit_account_id, creditAccountId:x.credit_account_id, amountMinor:Number(x.amount_minor), currency:x.currency, transferId:x.transfer_id, evidenceReference:x.evidence_reference, createdAt:new Date(x.created_at).toISOString(), immutable:true }]));
    const reservations = new Map(r.rows.map(x => [x.transfer_id, { transferId:x.transfer_id, accountId:x.account_id, amountMinor:Number(x.amount_minor), status:x.status, settlementJournalReference:x.settlement_journal_reference, createdAt:new Date(x.created_at).toISOString() }]));
    const transfers = new Map(t.rows.map(x => [x.transfer_id, mapTransfer(x)]));
    const idempotency = new Map();
    const inboundPayments=new Map(p.rows.map(x=>[x.payment_id,mapInboundPayment(x)]));
    for (const x of i.rows) {
      const item = { requestFingerprint:x.request_fingerprint, transferId:x.transfer_id, accountId:x.account_id, amountMinor:x.amount_minor == null ? undefined : Number(x.amount_minor), status:x.status, createdAt:x.created_at };
      idempotency.set(x.idempotency_key, item);
      if (x.transfer_id && x.idempotency_key.startsWith('transfer:')) idempotency.set(x.idempotency_key, transfers.get(x.transfer_id));
      if (x.transfer_id && x.idempotency_key.startsWith('reserve:')) idempotency.set(x.idempotency_key, reservations.get(x.transfer_id));
      if (x.idempotency_key.startsWith('inbound:')) { const inbound=[...inboundPayments.values()].find(y=>y.idempotencyHash===x.idempotency_key.slice(8)); if (inbound) idempotency.set(x.idempotency_key,inbound); }
    }
    return { accounts, journals, idempotency, transfers, reservations, inboundPayments };
  }

  async #flush(client, tx) {
    for (const a of tx.accounts.values()) {
      await client.query(`INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency) VALUES ($1,$5,$2,$3,$6,'active','USD') ON CONFLICT (account_id) DO UPDATE SET posted_minor=EXCLUDED.posted_minor,reserved_minor=EXCLUDED.reserved_minor,updated_at=$4`, [a.id,a.balanceMinor,a.reservedMinor,this.clock(),a.ownerId ?? 'system',a.accountKind ?? 'customer']);
    }
    for (const j of tx.journals.values()) { if (!j || !j.debitAccountId || !j.creditAccountId || j.debitAccountId === j.creditAccountId) continue;
      await client.query(`INSERT INTO gmm_ledger_journals (journal_id,journal_reference,journal_kind,debit_account_id,credit_account_id,amount_minor,currency,transfer_id,evidence_reference,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (journal_reference) DO NOTHING`, [j.id ?? randomUUID(),j.reference,j.kind,j.debitAccountId,j.creditAccountId,j.amountMinor,j.currency ?? 'USD',j.transferId ?? null,j.evidenceReference ?? null,j.createdAt]);
    }
    for (const r of tx.idempotency.values()) {
      if (!r || !r.transferId) continue;
      if (r.status === 'reserved' || r.status === 'released' || r.status === 'settled') {
        await client.query(`INSERT INTO gmm_transfer_reservations (transfer_id,account_id,amount_minor,status,settlement_journal_reference,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (transfer_id) DO UPDATE SET status=EXCLUDED.status,settlement_journal_reference=EXCLUDED.settlement_journal_reference,updated_at=EXCLUDED.updated_at`, [r.transferId,r.accountId,r.amountMinor,r.status,([...tx.journals.values()].some(j => j && j.reference === r.settlementJournalReference && j.debitAccountId && j.creditAccountId && j.debitAccountId !== j.creditAccountId) ? r.settlementJournalReference : null) ?? null,r.createdAt ?? this.clock(),this.clock()]);
        await client.query(`INSERT INTO gmm_idempotency_records (idempotency_key,request_fingerprint,transfer_id,account_id,amount_minor,status) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (idempotency_key) DO UPDATE SET status=EXCLUDED.status`, [`reserve:${r.transferId}`,null,r.transferId,r.accountId,r.amountMinor,r.status]);
      }
    }
    for (const payment of tx.inboundPayments.values()) {
      await client.query(`INSERT INTO gmm_inbound_payments (payment_id,owner_id,account_id,amount_minor,currency,source_reference,idempotency_hash,request_fingerprint,status,evidence_reference,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (payment_id) DO UPDATE SET status=EXCLUDED.status,evidence_reference=EXCLUDED.evidence_reference,updated_at=EXCLUDED.updated_at`, [payment.id,payment.ownerId,payment.accountId,payment.amountMinor,payment.currency,payment.sourceReference,payment.idempotencyHash,payment.requestFingerprint,payment.status,payment.evidenceReference,payment.createdAt,payment.updatedAt]);
      await client.query(`INSERT INTO gmm_idempotency_records (idempotency_key,request_fingerprint,status) VALUES ($1,$2,$3) ON CONFLICT (idempotency_key) DO NOTHING`, [`inbound:${payment.idempotencyHash}`,payment.requestFingerprint,payment.status]);
    }
    for (const t of tx.transfers.values()) {
      await client.query(`INSERT INTO gmm_transfers (transfer_id,owner_id,entity_id,sponsor_id,program_id,mandate_reference,source_account_id,institution_source_account_id,destination_token,destination,amount_minor,currency,state,provider_name,provider_reference,authorization_reference,recipient_verification_reference,provider_recipient_reference,request_fingerprint,idempotency_hash,last_error_code,status_evidence,history,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23::jsonb,$24,$25) ON CONFLICT (transfer_id) DO UPDATE SET state=EXCLUDED.state,destination=EXCLUDED.destination,provider_name=EXCLUDED.provider_name,provider_reference=EXCLUDED.provider_reference,authorization_reference=EXCLUDED.authorization_reference,recipient_verification_reference=EXCLUDED.recipient_verification_reference,provider_recipient_reference=EXCLUDED.provider_recipient_reference,last_error_code=EXCLUDED.last_error_code,status_evidence=EXCLUDED.status_evidence,history=EXCLUDED.history,updated_at=EXCLUDED.updated_at`, [t.id,t.ownerId,t.entityId,t.sponsorId,t.programId,t.mandateReference,t.sourceAccountId,t.institutionSourceAccountId,t.destinationToken,JSON.stringify(t.destination ?? null),t.amountMinor,t.currency,t.state,t.providerName ?? 'gmm-internal',t.providerReference,t.authorizationReference,t.recipientVerificationReference,t.providerRecipientReference ?? null,t.requestFingerprint,t.idempotencyHash,t.lastErrorCode ?? null,JSON.stringify(t.statusEvidence ?? null),JSON.stringify(t.history ?? []),t.createdAt,this.clock()]);
      await client.query(`INSERT INTO gmm_idempotency_records (idempotency_key,request_fingerprint,transfer_id,status) VALUES ($1,$2,$3,'created') ON CONFLICT (idempotency_key) DO NOTHING`, [`transfer:${t.idempotencyHash}`,t.requestFingerprint,t.id]);
    }
  }

  async findTransferByProviderReference(providerReference) {
    if (typeof providerReference !== 'string' || !providerReference.trim()) throw new Error('PROVIDER_REFERENCE_REQUIRED');
    const { rows } = await this.pool.query('SELECT * FROM gmm_transfers WHERE provider_reference=$1 LIMIT 1', [providerReference]);
    return rows[0] ? mapTransfer(rows[0]) : null;
  }

  async listAccountsForOwner(ownerId) {
    if (!ownerId) throw new Error('OWNER_ID_REQUIRED');
    const { rows } = await this.pool.query('SELECT account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency,account_number,internal_routing_code FROM gmm_accounts WHERE owner_id=$1 ORDER BY created_at,account_id', [ownerId]);
    return rows.map(x => ({ id:x.account_id, ownerId:x.owner_id, balanceMinor:Number(x.posted_minor), reservedMinor:Number(x.reserved_minor), accountKind:x.account_kind, status:x.status, currency:x.currency, accountNumber:x.account_number ?? null, internalRoutingCode:x.internal_routing_code ?? null }));
  }

  async findAccountByInternalRoutingCode(code) {
    const { rows }=await this.pool.query('SELECT account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency,account_number,internal_routing_code FROM gmm_accounts WHERE internal_routing_code=$1',[code]);
    const x=rows[0]; return x?{id:x.account_id,ownerId:x.owner_id,balanceMinor:Number(x.posted_minor),reservedMinor:Number(x.reserved_minor),accountKind:x.account_kind,status:x.status,currency:x.currency,accountNumber:x.account_number??null,internalRoutingCode:x.internal_routing_code??null}:null;
  }

  async getAccount(id) {
    const { rows } = await this.pool.query('SELECT account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency,account_number,internal_routing_code FROM gmm_accounts WHERE account_id=$1',[id]);
    const x=rows[0]; return x ? { id:x.account_id, ownerId:x.owner_id, balanceMinor:Number(x.posted_minor), reservedMinor:Number(x.reserved_minor), accountKind:x.account_kind, status:x.status, currency:x.currency, accountNumber:x.account_number ?? null, internalRoutingCode:x.internal_routing_code ?? null } : null;
  }

  async getInboundPayment(paymentId) {
    const { rows }=await this.pool.query('SELECT * FROM gmm_inbound_payments WHERE payment_id=$1',[paymentId]);
    return rows[0]?mapInboundPayment(rows[0]):null;
  }

  async findAccountByCreationIdempotency(ownerId,idempotencyHash) {
    const {rows}=await this.pool.query('SELECT account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency,account_number,internal_routing_code,account_creation_fingerprint FROM gmm_accounts WHERE owner_id=$1 AND account_creation_idempotency_hash=$2',[ownerId,idempotencyHash]);
    const x=rows[0]; return x?{id:x.account_id,ownerId:x.owner_id,balanceMinor:Number(x.posted_minor),reservedMinor:Number(x.reserved_minor),accountKind:x.account_kind,status:x.status,currency:x.currency,accountNumber:x.account_number??null,internalRoutingCode:x.internal_routing_code??null,accountCreationFingerprint:x.account_creation_fingerprint??null}:null;
  }

  async createAccount({ accountId, ownerId, accountKind, currency, accountNumber, internalRoutingCode, accountCreationIdempotencyHash, accountCreationFingerprint }) {
    if (!accountId || !ownerId || !accountNumber || !internalRoutingCode || !accountCreationIdempotencyHash || !accountCreationFingerprint || currency !== 'USD') throw new Error('GMM_ACCOUNT_FIELDS_REQUIRED');
    try {
      const { rows } = await this.pool.query(`INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency,account_number,internal_routing_code,account_creation_idempotency_hash,account_creation_fingerprint) VALUES ($1,$2,0,0,$3,'active',$4,$5,$6,$7,$8) RETURNING account_id,owner_id,posted_minor,reserved_minor,account_kind,status,currency,account_number,internal_routing_code,account_creation_fingerprint`, [accountId,ownerId,accountKind,currency,accountNumber,internalRoutingCode,accountCreationIdempotencyHash,accountCreationFingerprint]);
      const x=rows[0];
      return { id:x.account_id, ownerId:x.owner_id, balanceMinor:Number(x.posted_minor), reservedMinor:Number(x.reserved_minor), accountKind:x.account_kind, status:x.status, currency:x.currency, accountNumber:x.account_number, internalRoutingCode:x.internal_routing_code, accountCreationFingerprint:x.account_creation_fingerprint };
    } catch (error) { if (error?.code === '23505') error.message='GMM_ACCOUNT_NUMBER_CONFLICT'; throw error; }
  }

  async seedAccount(id, balanceMinor=0, { ownerId='system', accountKind='customer', currency='USD' }={}) {
    if (!Number.isSafeInteger(balanceMinor) || balanceMinor<0) throw new Error('INVALID_OPENING_BALANCE');
    await this.pool.query(`INSERT INTO gmm_accounts (account_id,owner_id,posted_minor,reserved_minor,account_kind,currency) VALUES ($1,$2,$3,0,$4,$5) ON CONFLICT (account_id) DO NOTHING`,[id,ownerId,balanceMinor,accountKind,currency]);
  }

  async listJournalEntries({ from, to, accountId, limit = 100 }) {
    if (!from || !to || !accountId || new Date(from) >= new Date(to)) throw new Error('JOURNAL_QUERY_RANGE_INVALID');
    const { rows } = await this.pool.query(`SELECT journal_reference, journal_kind, debit_account_id, credit_account_id, amount_minor, currency, created_at FROM gmm_ledger_journals WHERE (debit_account_id=$1 OR credit_account_id=$1) AND created_at >= $2 AND created_at < $3 ORDER BY created_at DESC LIMIT $4`, [accountId, from, to, Math.min(Math.max(Number(limit) || 100,1),250)]);
    return rows.map(row => ({ externalReference:row.journal_reference, kind:row.journal_kind, debitAccountId:row.debit_account_id, creditAccountId:row.credit_account_id, amountMinor:Number(row.amount_minor), currency:row.currency, createdAt:new Date(row.created_at).toISOString() }));
  }
}

function mapTransfer(x) {
  const ev = x.status_evidence ?? {};
  return { externalReference:x.provider_reference ?? null, externalChannel:ev.channel ?? null,
    externalSubmittedAt:ev.submittedAt ?? null,
    externalConfirmedAt:x.state === 'settled' ? ev.observedAt ?? null : null,
    destinationKind:x.destination?.kind ?? ev.destinationKind ?? null,
    destinationLast4:x.destination?.card_last4 ?? x.destination?.bank_last4 ?? x.destination?.handle_last4 ?? ev.destinationLast4 ?? null,
    legacyInProgressInGmm:['prepared_for_external_submit','submitted_externally'].includes(x.state),
    id:x.transfer_id, ownerId:x.owner_id, entityId:x.entity_id, sponsorId:x.sponsor_id, programId:x.program_id, mandateReference:x.mandate_reference, sourceAccountId:x.source_account_id, institutionSourceAccountId:x.institution_source_account_id, destinationToken:x.destination_token, destination:x.destination ?? null, amountMinor:Number(x.amount_minor), currency:x.currency, state:x.state, idempotencyHash:x.idempotency_hash, requestFingerprint:x.request_fingerprint, providerName:x.provider_name, providerReference:x.provider_reference, authorizationReference:x.authorization_reference, recipientVerificationReference:x.recipient_verification_reference, providerRecipientReference:x.provider_recipient_reference, lastErrorCode:x.last_error_code, statusEvidence:x.status_evidence, history:x.history ?? [], createdAt:new Date(x.created_at).toISOString() };
}

function mapInboundPayment(x) { return { id:x.payment_id, ownerId:x.owner_id, accountId:x.account_id, amountMinor:Number(x.amount_minor), currency:x.currency, sourceReference:x.source_reference, idempotencyHash:x.idempotency_hash, requestFingerprint:x.request_fingerprint, status:x.status, evidenceReference:x.evidence_reference, createdAt:new Date(x.created_at).toISOString(), updatedAt:new Date(x.updated_at).toISOString() }; }
