import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { PayPalPayoutAdapter } from '../src/paypal-payouts.js';
import { Ledger, MemoryLedgerStore } from '../src/ledger.js';
import { TransferService } from '../src/transfers.js';
import { createSuperwomanRouteHandler, SUPERWOMAN_ROUTE_PATHS } from '../src/superwoman-routes.js';
import { buildFailClosedHostAdapters } from '../src/render-host-adapters.js';

function response(payload, status = 200) {
  return { ok:status >= 200 && status < 300, status, json:async()=>payload, text:async()=>String(payload) };
}
function batchHeader(transferId, batchId = 'BATCH-1', status = 'PENDING') {
  const senderBatchId = `gmm${createHash('sha256').update(transferId).digest('hex').slice(0,24)}`;
  return { batch_header:{
    payout_batch_id:batchId, batch_status:status,
    sender_batch_header:{sender_batch_id:senderBatchId}
  }};
}
function item(transferId, status = 'SUCCESS') {
  return { payout_item_id:'ITEM-1', sender_item_id:transferId, recipient_type:'EMAIL', receiver:'recipient@example.com',
    amount:{value:'12.34',currency:'USD'}, transaction_status:status };
}

test('PayPal adapter caches OAuth credentials and submits a single idempotent payout item', async () => {
  const calls=[];
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',environment:'sandbox',fetchImpl:async(url,options={})=>{
    calls.push({url,options});
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.endsWith('/v1/payments/payouts')) return response({batch_header:{
      payout_batch_id:'BATCH-1',batch_status:'PENDING',
      sender_batch_header:{sender_batch_id:`gmm${createHash('sha256').update('transfer-1').digest('hex').slice(0,24)}`}
    }},201);
    throw new Error('UNEXPECTED_REQUEST');
  }});
  const result=await adapter.submit({transferId:'transfer-1',amountMinor:1234,currency:'USD',recipientReference:'recipient@example.com',
    destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'},idempotencyKey:'key-1'});
  assert.equal(result.accepted,true);
  assert.equal(result.providerReference,'BATCH-1');
  const payout= calls.find(x=>x.url.endsWith('/v1/payments/payouts'));
  const body=JSON.parse(payout.options.body);
  assert.equal(body.items[0].amount.value,'12.34');
  assert.equal(body.items[0].sender_item_id,'transfer-1');
  assert.equal(body.items[0].receiver,'recipient@example.com');
  assert.equal(body.items[0].purpose,'REBATES');
  assert.ok(payout.options.headers['PayPal-Request-Id'].startsWith('gmm-'));
  assert.equal(calls.filter(x=>x.url.endsWith('/v1/oauth2/token')).length,1);
});

test('PayPal status settles only an exact matching successful payout item', async () => {
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async(url)=>{
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.includes('/v1/payments/payouts/BATCH-1')) return response({...batchHeader('transfer-1'),items:[{payout_item:item('transfer-1')}]});
    if(url.includes('/v1/payments/payouts-item/ITEM-1')) return response({payout_item:item('transfer-1')});
    throw new Error('UNEXPECTED_REQUEST');
  }});
  const evidence=await adapter.status('BATCH-1',{transferId:'transfer-1',sourceAccountId:'gmm-account',recipientReference:'recipient@example.com',
    amountMinor:1234,currency:'USD',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'}});
  assert.equal(evidence.state,'settled');
  assert.equal(evidence.source,'paypal-payouts');
  assert.equal(evidence.providerVerified,true);
  assert.equal(evidence.amountMinor,1234);
});

test('PayPal status refuses a payout item whose receiver or amount differs from the GMM transfer', async () => {
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async(url)=>{
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.includes('/v1/payments/payouts/BATCH-1')) return response({...batchHeader('transfer-1'),items:[{payout_item:item('transfer-1')}]});
    if(url.includes('/v1/payments/payouts-item/ITEM-1')) return response({payout_item:{...item('transfer-1'),amount:{value:'99.00',currency:'USD'}}});
    throw new Error('UNEXPECTED_REQUEST');
  }});
  await assert.rejects(()=>adapter.status('BATCH-1',{transferId:'transfer-1',sourceAccountId:'gmm-account',recipientReference:'recipient@example.com',
    amountMinor:1234,currency:'USD',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'}}),/PAYPAL_ITEM_BINDING_MISMATCH/);
});

test('PayPal held and unclaimed payouts remain processing, not settled or released', async () => {
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async(url)=>{
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.includes('/v1/payments/payouts/BATCH-1')) return response({...batchHeader('transfer-1'),items:[{payout_item:item('transfer-1','UNCLAIMED')}]});
    if(url.includes('/v1/payments/payouts-item/ITEM-1')) return response({payout_item:item('transfer-1','UNCLAIMED')});
    throw new Error('UNEXPECTED_REQUEST');
  }});
  const evidence=await adapter.status('BATCH-1',{transferId:'transfer-1',sourceAccountId:'gmm-account',recipientReference:'recipient@example.com',
    amountMinor:1234,currency:'USD',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'}});
  assert.equal(evidence.state,'processing');
});

test('PayPal transport uncertainty remains ambiguous and does not become a release signal', async () => {
  let payoutCalls=0;
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async(url)=>{
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.endsWith('/v1/payments/payouts')) { payoutCalls++; throw new Error('network timeout'); }
    throw new Error('UNEXPECTED_REQUEST');
  }});
  await assert.rejects(()=>adapter.submit({transferId:'transfer-1',amountMinor:1234,currency:'USD',recipientReference:'recipient@example.com',
    destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'},idempotencyKey:'key-1'}),/PAYPAL_PAYOUT_OUTCOME_AMBIGUOUS/);
  assert.equal(payoutCalls,2);
});

test('PayPal recipient validation checks identifier format but does not claim PayPal account verification', () => {
  assert.equal(PayPalPayoutAdapter.recipientVerifier({destinationToken:'recipient@example.com',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'}}).accepted,true);
  assert.equal(PayPalPayoutAdapter.recipientVerifier({destinationToken:'bad',destination:{recipientType:'EMAIL',receiver:'bad',purpose:'REBATES',recipientConsentReference:'consent-1'}}).accepted,false);
  assert.equal(PayPalPayoutAdapter.recipientVerifier({destinationToken:'+447700900123',destination:{recipientType:'PHONE',receiver:'+447700900123',purpose:'REBATES',recipientConsentReference:'consent-1'}}).accepted,true);
});

test('PayPal webhook signature verification rejects untrusted certificate hosts before fetching', async () => {
  let fetched=false;
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',webhookId:'WEBHOOK-1',fetchImpl:async()=>{fetched=true;return response({});}});
  await assert.rejects(()=>adapter.verifyWebhook({headers:{
    'paypal-transmission-id':'tx','paypal-transmission-time':'2026-12-20T12:00:00Z',
    'paypal-cert-url':'https://evil.example/cert','paypal-auth-algo':'SHA256withRSA','paypal-transmission-sig':'AA=='
  },event:{id:'event-1',event_type:'PAYMENT.PAYOUTSBATCH.SUCCESS'},rawBody:'{}'}),/PAYPAL_WEBHOOK_CERT_URL_INVALID/);
  assert.equal(fetched,false);
});


test('PayPal payout uses the existing GMM authorization, reservation and verified settlement lifecycle', async () => {
  const store=new MemoryLedgerStore();
  await store.seedAccount('source-account',5000,{ownerId:'owner-1',accountKind:'customer',currency:'USD'});
  await store.seedAccount('paypal-clearing',0,{ownerId:'system',accountKind:'payout_clearing',currency:'USD'});
  const ledger=new Ledger(store);
  const calls=[];
  const adapter={
    providerType:'payout',providerId:'paypal-payouts',
    submit:async args=>{calls.push(args);return {accepted:true,providerReference:'BATCH-1',state:'PENDING'};},
    status:async(reference,expected)=>({source:'paypal-payouts',providerVerified:true,evidenceId:'ITEM-1',
      providerReference:reference,transferId:expected.transferId,sourceAccountId:expected.sourceAccountId,
      recipientReference:expected.recipientReference,amountMinor:expected.amountMinor,currency:expected.currency,state:'settled'})
  };
  const service=new TransferService({ledger,store,payoutAdapter:adapter,
    recipientVerifier:PayPalPayoutAdapter.recipientVerifier,
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate-1'}),
    settlementAccountId:'paypal-clearing',verifyStatusEvidence:async evidence=>evidence.providerVerified===true,
    requireInstitutionSourceAccountId:false
  });
  const transfer=await service.create({ownerId:'owner-1',sourceAccountId:'source-account',
    destinationToken:'recipient@example.com',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'},
    amountMinor:1234,currency:'USD',idempotencyKey:'paypal-lifecycle-key'});
  const submitted=await service.move(transfer.id);
  assert.equal(submitted.state,'submitted');
  assert.equal(calls.length,1);
  assert.equal(calls[0].sourceAccountId,'source-account');
  const settled=await service.reconcileFromProvider(transfer.id);
  assert.equal(settled.state,'settled');
  assert.equal((await ledger.balance('source-account')).availableMinor,3766);
  assert.equal((await ledger.balance('paypal-clearing')).postedMinor,1234);
});

test('ambiguous PayPal submission retains the reservation and cannot be dispatched twice', async () => {
  const store=new MemoryLedgerStore();
  await store.seedAccount('source-account',5000,{ownerId:'owner-1',accountKind:'customer',currency:'USD'});
  const ledger=new Ledger(store);
  let submissions=0;
  const service=new TransferService({ledger,store,payoutAdapter:{
    providerType:'payout',providerId:'paypal-payouts',
    submit:async()=>{submissions++;throw new Error('PAYPAL_PAYOUT_OUTCOME_AMBIGUOUS');},
    status:async()=>{throw new Error('NO_PROVIDER_REFERENCE');}
  },recipientVerifier:PayPalPayoutAdapter.recipientVerifier,
    authorizationPolicy:async()=>({approved:true,mandateReference:'mandate-1'}),
    settlementAccountId:'paypal-clearing',verifyStatusEvidence:async()=>true,requireInstitutionSourceAccountId:false});
  const transfer=await service.create({ownerId:'owner-1',sourceAccountId:'source-account',
    destinationToken:'recipient@example.com',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'},
    amountMinor:1234,currency:'USD',idempotencyKey:'paypal-ambiguous-key'});
  const first=await service.move(transfer.id);
  const second=await service.move(transfer.id);
  assert.equal(first.state,'ambiguous');
  assert.equal(second.state,'ambiguous');
  assert.equal(submissions,1);
  assert.equal((await ledger.balance('source-account')).reservedMinor,1234);
});


test('PayPal ambiguous retry resolves the original batch by duplicate sender batch ID', async () => {
  let payoutPosts=0;
  const transfer={id:'transfer-ambiguous',createdAt:new Date().toISOString(),amountMinor:1234,currency:'USD',recipientVerificationReference:'recipient@example.com',
    idempotencyHash:'same-idempotency-hash',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'}};
  const senderBatchId=`gmm${createHash('sha256').update(transfer.id).digest('hex').slice(0,24)}`;
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async(url,options={})=>{
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.endsWith('/v1/payments/payouts') && options.method==='POST') {
      payoutPosts++;
      if(payoutPosts<=2) throw new Error('socket timeout');
      return response({name:'DUPLICATE_BATCH_ID',links:[{method:'GET',href:'https://api-m.sandbox.paypal.com/v1/payments/payouts/BATCH-RECOVERED'}]},400);
    }
    if(url.includes('/v1/payments/payouts/BATCH-RECOVERED')) return response({batch_header:{
      payout_batch_id:'BATCH-RECOVERED',batch_status:'PENDING',sender_batch_header:{sender_batch_id:senderBatchId}
    }});
    throw new Error('UNEXPECTED_REQUEST');
  }});
  await assert.rejects(()=>adapter.submit({transferId:transfer.id,amountMinor:transfer.amountMinor,currency:transfer.currency,
    recipientReference:'recipient@example.com',idempotencyKey:transfer.idempotencyHash,destination:transfer.destination}),/PAYPAL_PAYOUT_OUTCOME_AMBIGUOUS/);
  const recovered=await adapter.recoverAmbiguous(transfer);
  assert.equal(recovered.accepted,true);
  assert.equal(recovered.providerReference,'BATCH-RECOVERED');
  assert.equal(payoutPosts,3);
});

test('authenticated PayPal payout route binds the owner source account and delegates to GMM lifecycle', async () => {
  const calls=[];
  const transfer={id:'payout-1',ownerId:'owner-1',state:'created',amountMinor:1234,currency:'USD',providerReference:null};
  const gmm={
    createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){},
    createPayPalPayout:async request=>{calls.push(['create',request]);return transfer;},
    getPayPalPayout:async id=>({...transfer,id}),
    executePayPalPayout:async id=>{calls.push(['execute',id]);return {...transfer,id,state:'submitted',providerReference:'BATCH-1'};},
    reconcilePayPalPayout:async id=>{calls.push(['reconcile',id]);return {...transfer,id,state:'settled',providerReference:'BATCH-1'};}
  };
  const handler=createSuperwomanRouteHandler({gmm,authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'}),
    resolveSourceAccount:async({ownerId,sourceAccountId})=>({verified:true,ownerId,gmmAccountId:sourceAccountId,entityId:'entity-1',sponsorId:'sponsor-1',programId:'program-1',mandateReference:'mandate-1'})});
  const invalid=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.paypalPayouts,headers:{'Idempotency-Key':'paypal-route-invalid-1'},
    body:{source_account_id:'account-1',recipient_type:'EMAIL',receiver:'recipient@example.com',amount_minor:1234,currency:'USD'}});
  assert.equal(invalid.status,400);
  assert.equal(calls.length,0);
  const created=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.paypalPayouts,headers:{'Idempotency-Key':'paypal-route-idempotency-1'},
    body:{source_account_id:'account-1',recipient_type:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipient_consent_reference:'consent-1',amount_minor:1234,currency:'USD'}});
  assert.equal(created.status,202);
  assert.equal(calls[0][1].ownerId,'owner-1');
  assert.equal(calls[0][1].sourceAccountId,'account-1');
  assert.equal(calls[0][1].destination.receiver,'recipient@example.com');
  const delivered=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.paypalPayoutDeliver,body:{transfer_id:'payout-1'}});
  assert.equal(delivered.status,200);
  assert.equal(delivered.body.status,'settled');
  assert.deepEqual(calls.slice(1),[['execute','payout-1'],['reconcile','payout-1']]);
});

test('PayPal webhook route bypasses owner login only through the injected signature verifier', async () => {
  let invoked=false;
  const handler=createSuperwomanRouteHandler({gmm:{createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){}},
    authenticateOwner:async()=>{throw new Error('owner auth should not run for provider webhook');},
    paypalWebhookHandler:async({headers,event,rawBody})=>{invoked=headers['paypal-transmission-id']==='tx'&&event.id==='event-1'&&rawBody==='{"id":"event-1","event_type":"PAYMENT.PAYOUTSBATCH.SUCCESS"}';return {accepted:true,duplicate:false};}});
  const rawBody='{"id":"event-1","event_type":"PAYMENT.PAYOUTSBATCH.SUCCESS"}';
  const result=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.paypalWebhook,
    headers:{'paypal-transmission-id':'tx'},body:JSON.parse(rawBody),rawBody});
  assert.equal(result.status,202);
  assert.equal(invoked,true);
});


test('Render host keeps PayPal disabled until all server-side credentials and a settlement account are present', () => {
  const pool={connect(){},query:async()=>({rows:[]})};
  const disabled=buildFailClosedHostAdapters({pool,env:{}});
  assert.equal(disabled.paypalPayoutAdapter,null);
  const enabled=buildFailClosedHostAdapters({pool,env:{
    PAYPAL_CLIENT_ID:'client-id',PAYPAL_CLIENT_SECRET:'secret',
    PAYPAL_WEBHOOK_ID:'webhook-id',PAYPAL_SETTLEMENT_ACCOUNT_ID:'paypal-clearing'
  }});
  assert.equal(enabled.paypalPayoutAdapter.environment,'sandbox');
  assert.equal(enabled.paypalSettlementAccountId,'paypal-clearing');
  assert.equal(typeof enabled.paypalRecipientVerifier,'function');
  assert.equal(typeof enabled.verifyPayPalStatusEvidence,'function');
});


test('PayPal webhook verifies the signature over the exact raw request body', async () => {
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const publicPem=publicKey.export({type:'spki',format:'pem'});
  const webhookId='WEBHOOK-SIGNATURE-TEST';
  const transmissionId='TRANSMISSION-1';
  const transmissionTime='2026-12-20T12:00:00Z';
  const event={id:'EVENT-SIGNATURE-1',event_type:'PAYMENT.PAYOUTSBATCH.SUCCESS',resource:{payout_batch_id:'BATCH-1'}};
  const rawBody=JSON.stringify(event);
  let crc=0xffffffff;
  for(const byte of Buffer.from(rawBody,'utf8')) {
    crc^=byte;
    for(let bit=0;bit<8;bit++) crc=(crc>>>1)^(0xedb88320&-(crc&1));
  }
  crc=(crc^0xffffffff)>>>0;
  const signedMessage=`${transmissionId}|${transmissionTime}|${webhookId}|${crc}`;
  const signature=sign('RSA-SHA256',Buffer.from(signedMessage),privateKey).toString('base64');
  const certUrl='https://api-m.sandbox.paypal.com/test-cert-paypal-webhook.pem';
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',webhookId,fetchImpl:async url=>{
    assert.equal(url,certUrl);
    return response(publicPem);
  }});
  assert.equal(await adapter.verifyWebhook({headers:{
    'paypal-transmission-id':transmissionId,'paypal-transmission-time':transmissionTime,
    'paypal-cert-url':certUrl,'paypal-auth-algo':'SHA256withRSA','paypal-transmission-sig':signature
  },event,rawBody}),true);
  await assert.rejects(()=>adapter.verifyWebhook({headers:{
    'paypal-transmission-id':transmissionId,'paypal-transmission-time':transmissionTime,
    'paypal-cert-url':certUrl,'paypal-auth-algo':'SHA256withRSA','paypal-transmission-sig':signature
  },event,rawBody:rawBody+' '}),/PAYPAL_WEBHOOK_SIGNATURE_INVALID/);
});


test('PayPal ambiguous recovery stops before PayPal duplicate protection expires', async () => {
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async()=>{throw new Error('should not make a network request');}});
  assert.throws(()=>adapter.recoverAmbiguous({id:'old-transfer',createdAt:'2026-01-01T00:00:00.000Z',
    amountMinor:100,currency:'USD',recipientVerificationReference:'recipient@example.com',
    idempotencyHash:'old-key',destination:{recipientType:'EMAIL',receiver:'recipient@example.com',purpose:'REBATES',recipientConsentReference:'consent-1'}}),
    /PAYPAL_AMBIGUOUS_RECOVERY_WINDOW_EXPIRED/);
});
