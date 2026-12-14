import test from 'node:test';
import assert from 'node:assert/strict';
import { EntityOwnershipRegistry, SponsorshipRegistry, AccountDirectory, TransferAuthorizationPolicy, ReconciliationService, GMM_ARCHITECTURES, assertArchitectureCoverage, VIDEO_ARCHITECTURES, assertVideoArchitectureCoverage } from '../src/index.js';

test('all thirteen owner architectures and four separate video slots have distinct source ownership',()=>{ assert.equal(assertArchitectureCoverage().length,13); assert.equal(new Set(GMM_ARCHITECTURES.map(x=>x.id)).size,13); assert.equal(assertVideoArchitectureCoverage().length,4); assert.equal(new Set(VIDEO_ARCHITECTURES.map(x=>x.id)).size,4); });
test('entity/account ownership requires matching owner, entity and verified mandate',async()=>{
 const registry=new EntityOwnershipRegistry({repository:{getEntity:async()=>({ownerId:'o'}),getAccount:async()=>({ownerId:'o',entityId:'e'}),getMandate:async()=>({reference:'m'})},verifyMandate:async()=>true});
 assert.equal((await registry.assertOwner({ownerId:'o',entityId:'e',accountId:'a'})).mandateReference,'m');
 const bad=new EntityOwnershipRegistry({repository:{getEntity:async()=>({ownerId:'x'}),getAccount:async()=>({ownerId:'o',entityId:'e'}),getMandate:async()=>({})},verifyMandate:async()=>true});
 await assert.rejects(()=>bad.assertOwner({ownerId:'o',entityId:'e',accountId:'a'}),/OWNERSHIP_MISMATCH/);
});
test('sponsorship approval must be active, unexpired and independently verified',async()=>{
 const registry=new SponsorshipRegistry({repository:{getApproval:async()=>({status:'active',expiresAt:'2999-01-01',reference:'approval-1'})},verifyApproval:async()=>true});
 assert.equal((await registry.requireActive({sponsorId:'s',programId:'p',capability:'ach_transfer'})).approvalReference,'approval-1');
});
test('external account directory stores token hash only after institution verification',async()=>{
 let saved; const directory=new AccountDirectory({repository:{insertExternalAccount:async x=>(saved=x),findExternalAccount:async()=>({status:'verified'})},verifyInstitutionLink:async()=>true});
 await directory.registerExternal({ownerId:'o',accountToken:'secret-token',institutionId:'bank',accountFingerprint:'a'.repeat(64),verificationEvidence:{id:'ev'}});
 assert.ok(saved.tokenHash); assert.equal(saved.accountToken,undefined); assert.equal(saved.status,'verified');
});
test('authorization requires owner mandate, sponsor, limits and consent',async()=>{
 const policy=new TransferAuthorizationPolicy({ownership:{assertOwner:async()=>({mandateReference:'m'})},sponsorship:{requireActive:async()=>({approvalReference:'s'})},limits:{check:async()=>({approved:true,reference:'l'})},consent:{verify:async()=>({approved:true,reference:'c'})}});
 assert.equal((await policy.authorize({ownerId:'o',entityId:'e',sourceAccountId:'a',amountMinor:100,destinationToken:'d',sponsorId:'s',programId:'p'})).approved,true);
});
test('reconciliation reports differences without mutating the ledger',async()=>{
 const recorded=[]; const service=new ReconciliationService({providerStatement:{fetch:async()=>({entries:[{reference:'r1',amountMinor:100,currency:'USD'},{reference:'r2',amountMinor:200,currency:'USD'}]})},ledgerJournal:{list:async()=>[{externalReference:'r1',amountMinor:100,currency:'USD'},{externalReference:'r3',amountMinor:300,currency:'USD'}]},exceptionStore:{recordBatch:async x=>recorded.push(...x)},verifyStatement:async()=>true});
 const result=await service.run({from:'2026-01-01',to:'2026-02-01',accountId:'a'}); assert.equal(result.matchedCount,1); assert.equal(result.exceptionCount,2); assert.equal(recorded.length,2);
});

test('webhook inbox verifies raw-body signature before durable idempotent insert',async()=>{
 const { createHmac }=await import('node:crypto'); const now=1760000000000; const id='evt-gmm-001'; const ts=String(Math.floor(now/1000)); const body=JSON.stringify({id,type:'event',data:{id:'ach_1'}}); const secret='test-webhook-secret'; const sig=`v1,${createHmac('sha256',secret).update(`${id}.${ts}.${body}`).digest('base64')}`; let inserted;
 const { VerifiedWebhookInbox }=await import('../src/webhooks.js'); const inbox=new VerifiedWebhookInbox({repository:{insertIfAbsent:async x=>(inserted=x,{inserted:true})},secretProvider:async()=>secret,clock:()=>now});
 const result=await inbox.acceptInstitution({headers:{'webhook-id':id,'webhook-timestamp':ts,'webhook-signature':sig},rawBody:body}); assert.equal(result.inserted,true); assert.equal(inserted.eventId,id);
});
