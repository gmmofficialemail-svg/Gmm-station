'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');
process.env.GMM_WORKLOAD_IDENTITY='test-identity-value';
process.env.GMM_STATION_DATA_FILE=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'gmm-my-money-')),'data.json');
process.env.GMM_OWNER_PIN_HASH='scrypt$Z21tLXRlc3Qtc2FsdC0xNg==$3nfy53oZ0w5nAnyc4ON4ojU+YP5yPzqiA4R0iHSoJGM=';
const {server}=require('../server.js');let base,token;
test.before(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;
 const r=await fetch(base+'/v1/superwoman/pin-unlock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:'2468'})});
 token=(await r.json()).session_token;});
test.after(()=>server.close());
const auth=()=>({Authorization:'Bearer '+token,'Content-Type':'application/json'});
test('simple picture: correct recorded balances',async()=>{
 const j=await (await fetch(base+'/v1/superwoman/my-money',{headers:auth()})).json();
 assert.equal(j.recorded_total_minor,672534011);
 assert.equal(j.welcome.recorded_balance_minor,672484011);
 assert.equal(j.gmm_checking.recorded_balance_minor,50000);
 assert.equal(j.workers.count,14);assert.deepEqual(j.rails,['gmm','superwoman','welcome']);
});
test('confirm once, plain not-sent exact reason, nothing fake',async()=>{
 const r=await fetch(base+'/v1/superwoman/my-money/send',{method:'POST',headers:auth(),
  body:JSON.stringify({confirm:true,amount_minor:35000,destination:'Electric bill',destination_kind:'bank_account',purpose:'pay_bill'})});
 const j=await r.json();assert.equal(j.status,'not_sent');
 assert.equal(j.reason,'WELCOME_BOUND_DESTINATION_EVIDENCE_REQUIRED');
 assert.match(j.message,/Nothing moved/);
});
test('all three outgoing rails route to destinations, truthful not-sent',async()=>{
 const pic=await (await fetch(base+'/v1/superwoman/my-money',{headers:auth()})).json();
 assert.deepEqual(pic.rail_details.map(r=>r.rail),['gmm','superwoman','welcome']);
 assert.ok(pic.rail_details.every(r=>r.connected_to_destinations.includes('venmo')&&r.destination_only===true));
 for(const rail of ['gmm','superwoman','welcome']){
  const r=await fetch(base+'/v1/superwoman/my-money/send',{method:'POST',headers:auth(),
   body:JSON.stringify({confirm:true,amount_minor:35000,rail,destination:'venmo:••1234',destination_kind:'venmo',purpose:'send_money'})});
  const j=await r.json();assert.equal(j.status,'not_sent',rail);assert.equal(j.rail,rail);
  assert.deepEqual(j.route,['gmm','superwoman','welcome','venmo']);
  assert.equal(j.reason,'WELCOME_BOUND_DESTINATION_EVIDENCE_REQUIRED');
 }
 const bad=await (await fetch(base+'/v1/superwoman/my-money/send',{method:'POST',headers:auth(),
  body:JSON.stringify({confirm:true,amount_minor:100,rail:'paypal',destination:'x',destination_kind:'venmo'})})).json();
 assert.equal(bad.status,'not_sent');assert.equal(bad.reason,'RAIL_NOT_SUPPORTED');
});
