import test from 'node:test';
import assert from 'node:assert/strict';
import { EntityOwnershipRegistry, SponsorshipRegistry, AccountDirectory, TransferAuthorizationPolicy, ReconciliationService, GMM_ARCHITECTURES, assertArchitectureCoverage, VIDEO_ARCHITECTURES, assertVideoArchitectureCoverage, STEEL_ARCHITECTURES, assertSteelArchitectureCoverage, GMM_IMPLEMENTATION_ARCHITECTURE, ALL_GMM_ARCHITECTURES, assertAllArchitectureCoverage, architecturePlacement } from '../src/index.js';

test('all thirteen owner architectures and four separate video slots have distinct source ownership',()=>{ assert.equal(assertArchitectureCoverage().length,13); assert.equal(new Set(GMM_ARCHITECTURES.map(x=>x.id)).size,13); assert.equal(assertVideoArchitectureCoverage().length,4); assert.equal(new Set(VIDEO_ARCHITECTURES.map(x=>x.id)).size,4); });
test('all 31 counted architectures sit under Superwoman with placement spaces',()=>{
 assert.equal(assertSteelArchitectureCoverage().length,13);
 assert.equal(GMM_IMPLEMENTATION_ARCHITECTURE.id,'31');
 assert.equal(assertAllArchitectureCoverage().length,31);
 assert.equal(new Set(ALL_GMM_ARCHITECTURES.map(x=>x.id)).size,31);
 const placement=architecturePlacement();
 assert.equal(placement.length,31);
 assert.ok(placement.every(x=>x.under==='Superwoman' && x.counted_as_architecture && x.spaces.length>=2));
 assert.ok(STEEL_ARCHITECTURES.every(x=>x.capability && x.wired));
});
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
test('authorization: every real gate passes on record, no GMM-AUTHORIZED stamp',async()=>{
 // Missing gate dependencies fail closed at construction.
 assert.throws(()=>new TransferAuthorizationPolicy({ownership:{},sponsorship:{},limits:{},consent:{}}),/ownership\.assertOwner required/);
 const gates={
  ownership:{assertOwner:async()=>({mandateReference:'mandate-on-record'})},
  sponsorship:{requireActive:async()=>({approvalReference:'approval-on-record'})},
  limits:{check:async()=>({approved:true,reference:'limit-on-record'})},
  consent:{verify:async()=>({approved:true,reference:'consent-on-record'})}};
 const policy=new TransferAuthorizationPolicy(gates);
 const args={ownerId:'o',entityId:'e',sourceAccountId:'a',amountMinor:100,currency:'USD',destinationToken:'d',sponsorId:'gmm',programId:'p'};
 const result=await policy.authorize(args);
 assert.deepEqual(result,{approved:true,mandateReference:'mandate-on-record',sponsorshipReference:'approval-on-record',consentReference:'consent-on-record',limitReference:'limit-on-record'});
 await assert.rejects(()=>policy.authorize({...args,amountMinor:0}),/INVALID_AMOUNT/);
 await assert.rejects(()=>policy.authorize({...args,mandateReference:'invented'}),/MANDATE_REFERENCE_MISMATCH/);
 // Any single gate answering no blocks the send.
 const noConsent=new TransferAuthorizationPolicy({...gates,consent:{verify:async()=>({approved:false,reference:null})}});
 await assert.rejects(()=>noConsent.authorize(args),/TRANSFER_CONSENT_REQUIRED/);
 const noLimit=new TransferAuthorizationPolicy({...gates,limits:{check:async()=>({approved:false,reference:null})}});
 await assert.rejects(()=>noLimit.authorize(args),/TRANSFER_LIMIT_EXCEEDED/);
 // The external $150,000 ceiling must not be applied to GMM-internal transfers.
 const internal=await policy.authorizeInternalTransfer({
  ownerId:'o',sourceAccountId:'a',destinationAccountId:'b',
  amountMinor:15_000_001,currency:'USD'
 });
 assert.equal(internal.approved,true);
 assert.equal(internal.limitReference,'limit-on-record');
 assert.equal(internal.consentReference,'consent-on-record');
 await assert.rejects(()=>policy.authorize({...args,amountMinor:15_000_001}),/TRANSFER_LIMIT_EXCEEDED/);
 await assert.rejects(()=>policy.authorizeInternalTransfer({
  ownerId:'o',sourceAccountId:'a',destinationAccountId:'b',
  amountMinor:0,currency:'USD'
 }),/INVALID_AMOUNT/);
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
