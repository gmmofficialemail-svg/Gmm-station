import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PayPalPayoutAdapter } from '../src/paypal-payouts.js';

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
  return { payout_item_id:'ITEM-1', sender_item_id:transferId, receiver:'recipient@example.com',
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
    destination:{recipientType:'EMAIL',receiver:'recipient@example.com'},idempotencyKey:'key-1'});
  assert.equal(result.accepted,true);
  assert.equal(result.providerReference,'BATCH-1');
  const payout= calls.find(x=>x.url.endsWith('/v1/payments/payouts'));
  const body=JSON.parse(payout.options.body);
  assert.equal(body.items[0].amount.value,'12.34');
  assert.equal(body.items[0].sender_item_id,'transfer-1');
  assert.equal(body.items[0].receiver,'recipient@example.com');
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
    amountMinor:1234,currency:'USD',destination:{recipientType:'EMAIL',receiver:'recipient@example.com'}});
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
    amountMinor:1234,currency:'USD',destination:{recipientType:'EMAIL',receiver:'recipient@example.com'}}),/PAYPAL_ITEM_BINDING_MISMATCH/);
});

test('PayPal held and unclaimed payouts remain processing, not settled or released', async () => {
  const adapter=new PayPalPayoutAdapter({clientId:'client',clientSecret:'secret',fetchImpl:async(url)=>{
    if(url.endsWith('/v1/oauth2/token')) return response({access_token:'access',expires_in:3600});
    if(url.includes('/v1/payments/payouts/BATCH-1')) return response({...batchHeader('transfer-1'),items:[{payout_item:item('transfer-1','UNCLAIMED')}]});
    if(url.includes('/v1/payments/payouts-item/ITEM-1')) return response({payout_item:item('transfer-1','UNCLAIMED')});
    throw new Error('UNEXPECTED_REQUEST');
  }});
  const evidence=await adapter.status('BATCH-1',{transferId:'transfer-1',sourceAccountId:'gmm-account',recipientReference:'recipient@example.com',
    amountMinor:1234,currency:'USD',destination:{recipientType:'EMAIL',receiver:'recipient@example.com'}});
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
    destination:{recipientType:'EMAIL',receiver:'recipient@example.com'},idempotencyKey:'key-1'}),/PAYPAL_PAYOUT_OUTCOME_AMBIGUOUS/);
  assert.equal(payoutCalls,2);
});

test('PayPal recipient validation checks identifier format but does not claim PayPal account verification', () => {
  assert.equal(PayPalPayoutAdapter.recipientVerifier({destinationToken:'recipient@example.com',destination:{recipientType:'EMAIL',receiver:'recipient@example.com'}}).verified,true);
  assert.equal(PayPalPayoutAdapter.recipientVerifier({destinationToken:'bad',destination:{recipientType:'EMAIL',receiver:'bad'}}).verified,false);
  assert.equal(PayPalPayoutAdapter.recipientVerifier({destinationToken:'+447700900123',destination:{recipientType:'PHONE',receiver:'+447700900123'}}).verified,true);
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
