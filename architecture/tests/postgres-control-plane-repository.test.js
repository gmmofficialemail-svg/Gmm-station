import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresControlPlaneRepository } from '../src/postgres-control-plane-repository.js';

function fakePool() {
  const calls=[];
  const pool={
    calls,
    async query(sql,values=[]) {
      calls.push({sql,values});
      if (sql.includes('FROM gmm_entities')) return { rows:[{entity_id:'e1',owner_id:'o1',legal_name:'Entity',status:'verified',verification_reference:'v1'}] };
      if (sql.includes('FROM gmm_accounts')) return { rows:[{account_id:'a1',owner_id:'o1',entity_id:'e1',status:'active',currency:'USD'}] };
      if (sql.includes('INSERT INTO gmm_webhook_inbox')) return { rows:[{provider:'institution',event_id:'evt1',event_type:'ach_transfer.updated',provider_object_id:'tr1',received_at:'now'}] };
      if (sql.includes('UPDATE gmm_webhook_inbox SET processed_at')) return { rowCount:1, rows:[] };
      return { rows:[], rowCount:1 };
    },
    async connect() {
      return { query:async (sql,values=[])=>{ calls.push({sql,values}); if(sql.includes('SELECT provider,event_id,event_type')) return {rows:[{provider:'institution',event_id:'evt2',event_type:'ach.updated',provider_object_id:'tr2',raw_payload:{id:'evt2'},attempt_count:0}]}; return {rows:[],rowCount:1}; }, release(){} };
    }
  };
  return pool;
}

test('Postgres control-plane repository maps ownership and account linkage', async () => {
  const pool=fakePool(); const repo=new PostgresControlPlaneRepository({pool});
  assert.deepEqual(await repo.getEntity('e1'), {entityId:'e1',ownerId:'o1',legalName:'Entity',status:'verified',verificationReference:'v1'});
  assert.deepEqual(await repo.getAccount('a1'), {accountId:'a1',ownerId:'o1',entityId:'e1',status:'active',currency:'USD'});
  assert.equal(pool.calls[0].values[0], 'e1');
});

test('Postgres webhook inbox inserts idempotently and claims with a durable lease token', async () => {
  const pool=fakePool(); const repo=new PostgresControlPlaneRepository({pool});
  const inserted=await repo.insertIfAbsent({provider:'institution',eventId:'evt1',eventType:'ach_transfer.updated',providerObjectId:'tr1',rawPayload:{id:'evt1'},signatureVerifiedAt:new Date().toISOString()});
  assert.equal(inserted.inserted,true);
  const claimed=await repo.claimNext();
  assert.equal(claimed.eventId,'evt2');
  assert.ok(claimed.claimToken);
  await repo.markProcessed('institution','evt2',claimed.claimToken);
  await assert.rejects(()=>repo.markProcessed('institution','evt2'), /WEBHOOK_CLAIM_TOKEN_REQUIRED/);
});


test('Postgres control plane persists owner session digests, looks them up, and revokes them', async () => {
  const statements=[];
  const pool={connect(){return {query:async()=>({rows:[]}),release(){}};},query:async(sql,values)=>{ statements.push({sql,values}); if(sql.includes('INSERT INTO gmm_owner_sessions')) return {rows:[{session_id:'session-1',owner_id:'owner-1',expires_at:'2026-12-14T00:00:00Z',revoked_at:null}]}; if(sql.includes('SELECT session_id,owner_id,expires_at,revoked_at')) return {rows:[{session_id:'session-1',owner_id:'owner-1',expires_at:'2026-12-14T00:00:00Z',revoked_at:null}]}; if(sql.includes('UPDATE gmm_owner_sessions')) return {rowCount:1}; return {rows:[]}; }};
  const repository=new PostgresControlPlaneRepository({pool});
  const created=await repository.createOwnerSession({ownerId:'owner-1',tokenHash:'a'.repeat(64),expiresAt:new Date('2026-12-14T00:00:00Z')});
  const found=await repository.findOwnerSession('a'.repeat(64));
  const revoked=await repository.revokeOwnerSession('a'.repeat(64),new Date('2026-12-13T00:00:00Z'));
  assert.equal(created.sessionId,'session-1');
  assert.equal(found.ownerId,'owner-1');
  assert.equal(revoked,true);
  assert.match(statements[0].sql,/INSERT INTO gmm_owner_sessions/);
  assert.equal(statements[0].values[2],'a'.repeat(64));
});


test('Postgres control plane atomically counts and clears owner login attempts', async () => {
  const calls=[];
  const pool={connect(){return {query:async()=>({rows:[]}),release(){}};},query:async(sql,values)=>{calls.push({sql,values}); if(sql.includes('INSERT INTO gmm_owner_login_attempts')) return {rows:[{attempt_count:'3'}]}; return {rows:[],rowCount:1};}};
  const repository=new PostgresControlPlaneRepository({pool});
  const count=await repository.recordOwnerLoginAttempt('b'.repeat(64),new Date('2026-12-13T00:00:00Z'),900000);
  await repository.resetOwnerLoginAttempts('b'.repeat(64));
  assert.equal(count,3);
  assert.match(calls[0].sql,/ON CONFLICT \(source_hash\) DO UPDATE/);
  assert.match(calls[1].sql,/DELETE FROM gmm_owner_login_attempts/);
});
