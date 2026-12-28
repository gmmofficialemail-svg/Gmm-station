'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
const {cleanProfile,cardDetailsView,revealCardDetails}=require('../card-details.js');
test('fields present, masked, limits not balances',()=>{
 const v=cardDetailsView({slot:1,card:{card_last4:'1234'},profile:{billing_zip:'60601',billing_address:'1 Main St',phone_number:'312-555-0100'}});
 assert.equal(v.card_number.masked,'•••• •••• •••• 1234');
 assert.equal(v.cvv.masked,'•••');assert.equal(v.cvv.stored,false);
 assert.equal(v.billing_zip,'60601');assert.equal(v.billing_address,'1 Main St');
 assert.equal(v.phone_number_masked,'•••-•••-0100');
 assert.equal(v.limits.limits_are_balances,false);assert.equal(v.expiry.masked,'••/••');assert.equal(v.activation.activated,false);assert.match(v.activation.exact_gate,/issuer authorization/);
});
test('PAN/CVV never stored in profile',()=>{
 assert.equal(cleanProfile({zip:'60601',address:'1 Main',phone:'3125550100',cvv:'123'}).ok,false);
 assert.equal(cleanProfile({zip:'60601',address:'1 Main',phone:'3125550100'}).ok,true);
});
test('reveal fail-closed until issuer evidence, then transient only',()=>{
 assert.equal(revealCardDetails({ownerAuthenticated:true,issuerEvidenceBound:false}).reason,'ISSUER_BIN_TOKENIZATION_EVIDENCE_REQUIRED');
 const r=revealCardDetails({ownerAuthenticated:true,issuerEvidenceBound:true,transientPan:'4242424242424242',transientCvv:'123'});
 assert.equal(r.ok,true);assert.equal(r.stored,false);assert.equal(r.logged,false);
});
process.env.GMM_WORKLOAD_IDENTITY='test-identity-value';
process.env.GMM_STATION_DATA_FILE=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'gmm-card-details-')),'data.json');
process.env.GMM_OWNER_PIN_HASH='scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
const {server}=require('../server.js');let base,token;
test.before(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;
 const r=await fetch(base+'/v1/superwoman/pin-unlock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:'2468'})});
 token=(await r.json()).session_token;});
test.after(()=>server.close());
test('simple owner card details endpoint: save profile, masked cards, reveal gated',async()=>{
 const h={Authorization:'Bearer '+token,'Content-Type':'application/json'};
 let r=await fetch(base+'/v1/superwoman/my-money/card-profile',{method:'POST',headers:h,
  body:JSON.stringify({zip:'60601',address:'1 Main St',phone_number:'312-555-0100'})});
 let j=await r.json();assert.equal(r.status,200);assert.equal(j.cards.length,4);
 assert.equal(j.cards[0].billing_zip,'60601');assert.equal(j.cards[0].cvv.masked,'•••');
 r=await fetch(base+'/v1/superwoman/my-money/card-reveal',{method:'POST',headers:h,body:'{}'});
 j=await r.json();assert.equal(j.status,'not_revealed');
 assert.equal(j.reason,'ISSUER_BIN_TOKENIZATION_EVIDENCE_REQUIRED');
});
