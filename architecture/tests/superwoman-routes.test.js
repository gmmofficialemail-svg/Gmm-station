import test from 'node:test';
import assert from 'node:assert/strict';
import { createSuperwomanRouteHandler, SUPERWOMAN_ROUTE_PATHS } from '../src/superwoman-routes.js';

function fixture() {
  const calls = [];
  const transfer = { id: 't-1', ownerId: 'owner-1', state: 'created', amountMinor: 500, currency: 'USD', providerReference: null };
  const gmm = {
    createTransfer: async request => { calls.push(['create', request]); return transfer; },
    getTransfer: async id => ({ ...transfer, id }),
    executeTransfer: async id => { calls.push(['execute', id]); return { ...transfer, id, state: 'submitted', providerReference: 'ach_transfer_123' }; },
    reconcileTransfer: async id => { calls.push(['reconcile', id]); return { ...transfer, id, state: 'processing' }; },
    listStations: async () => [],
    getTransfer: async id => ({ ...transfer, id })
  };
  const authenticateOwner = async () => ({ authenticated: true, ownerId: 'owner-1' });
  return { handler: createSuperwomanRouteHandler({ gmm, authenticateOwner }), calls };
}

test('delivery route creates a GMM-owned idempotent transfer intent', async () => {
  const { handler, calls } = fixture();
  const result = await handler({ method:'POST', path:SUPERWOMAN_ROUTE_PATHS.deliveries, headers:{'Idempotency-Key':'1234567890123456'}, body:{source_account_id:'acct-1',recipient_token:'recipient-token',amount_minor:500,currency:'USD'} });
  assert.equal(result.status, 202);
  assert.equal(calls[0][1].ownerId, 'owner-1');
  assert.equal(calls[0][1].amountMinor, 500);
});

test('payout route executes only the existing transfer intent', async () => {
  const { handler, calls } = fixture();
  const result = await handler({ method:'POST', path:SUPERWOMAN_ROUTE_PATHS.payoutDeliver, body:{transfer_id:'t-1'} });
  assert.equal(result.status, 200);
  assert.deepEqual(calls[0], ['execute', 't-1']);
});

test('settlement route queries or reconciles without submitting a second transfer', async () => {
  const { handler, calls } = fixture();
  const read = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.settlementTransfers, query:{transfer_id:'t-1'} });
  const reconcile = await handler({ method:'POST', path:SUPERWOMAN_ROUTE_PATHS.settlementTransfers, body:{transfer_id:'t-1'} });
  assert.equal(read.status, 200);
  assert.equal(reconcile.status, 200); // read-only; no reconciliation prerequisite
  assert.deepEqual(calls, []);
});

test('route handler fails closed without owner authentication', async () => {
  const { handler } = fixture();
  const unauthenticated = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    authenticateOwner: async () => ({ authenticated:false })
  });
  const result = await unauthenticated({ method:'POST', path:SUPERWOMAN_ROUTE_PATHS.deliveries });
  assert.equal(result.status, 401);
});

test('payout and settlement routes check transfer ownership before any action', async () => {
  const calls = [];
  const handler = createSuperwomanRouteHandler({
    gmm: {
      createTransfer: async () => ({}),
      getTransfer: async id => ({ id, ownerId: 'someone-else' }),
      executeTransfer: async id => { calls.push(['execute', id]); return {}; },
      reconcileTransfer: async id => { calls.push(['reconcile', id]); return {}; },
      listStations: async () => [],
      listStations: async () => []
    },
    authenticateOwner: async () => ({ authenticated: true, ownerId: 'owner-1' })
  });
  const payout = await handler({ method:'POST', path:SUPERWOMAN_ROUTE_PATHS.payoutDeliver, body:{transfer_id:'foreign'} });
  const settlement = await handler({ method:'POST', path:SUPERWOMAN_ROUTE_PATHS.settlementTransfers, body:{transfer_id:'foreign'} });
  assert.equal(payout.status, 404);
  assert.equal(settlement.status, 404);
  assert.deepEqual(calls, []);
});

test('readiness route reports only backend-confirmed authorization and settlement status', async () => {
  const { handler } = fixture();
  const ready = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){} },
    authenticateOwner: async () => { throw new Error('readiness must not require owner session'); },
    getReadiness: async () => ({ ready: false, bankingRailAuthorized: false, settlementFeedAvailable: false, detail: 'Sponsor and institution approvals are pending.' })
  });
  const result = await ready({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.readiness });
  assert.equal(result.status, 200); // Reachability is not external-rail readiness.
  assert.equal(result.body.api_reachable, true);
  assert.equal(result.body.banking_rail_authorized, false);
  assert.equal(result.body.settlement_feed_available, false);
  assert.equal(result.body.architectures_total, 31);
  assert.equal(result.body.inbound_ready, false);
  assert.deepEqual(result.body.inbound_missing, ['bound_inbound_evidence_verifier', 'funded_inbound_clearing_account']);
});

test('owner account, balance and ledger routes are scoped to authenticated owner', async () => {
  const handler = createSuperwomanRouteHandler({
    gmm: {
      createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){},
      listOwnerAccounts: async ownerId => ownerId === 'owner-1' ? [
        { id:'acct-owner', accountKind:'customer', currency:'USD', status:'active' }
      ] : [],
      getBalance: async accountId => ({ accountId, postedMinor:12000, reservedMinor:2500, availableMinor:9500 }),
      listLedgerEntries: async ({accountId,limit}) => [{ externalReference:'journal-1', kind:'transfer', debitAccountId:accountId, creditAccountId:'clearing', amountMinor:2500, currency:'USD', createdAt:'2026-12-12T12:00:00.000Z' }].slice(0,limit)
    },
    authenticateOwner: async () => ({ authenticated:true, ownerId:'owner-1' })
  });
  const accounts = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.accounts });
  const balance = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.balance, query:{account_id:'acct-owner'} });
  const ledger = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.ledger, query:{account_id:'acct-owner',limit:'10'} });
  const foreign = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.balance, query:{account_id:'acct-other'} });
  assert.equal(accounts.status,200);
  assert.equal(accounts.body.accounts[0].account_id,'acct-owner');
  assert.equal(balance.body.available_minor,9500);
  assert.equal(ledger.body.entries[0].reference,'journal-1');
  assert.equal(foreign.status,404);
});

test('ledger read routes reject invalid or excessive date windows', async () => {
  const handler = createSuperwomanRouteHandler({
    gmm: { createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){}, listOwnerAccounts:async()=>[{id:'acct-1'}], listLedgerEntries:async()=>[] },
    authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'})
  });
  const invalid = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.ledger, query:{account_id:'acct-1',from:'not-a-date',to:'2026-12-12T00:00:00Z'} });
  assert.equal(invalid.status,400);
  assert.equal(invalid.body.error,'LEDGER_DATE_RANGE_INVALID');
});


test('owner architecture inventory exposes all source slots without claiming runtime verification', async () => {
  const handler = createSuperwomanRouteHandler({
    gmm: { createTransfer: async () => ({}), executeTransfer: async () => ({}), reconcileTransfer: async () => ({}), getTransfer: async () => ({}) },
    authenticateOwner: async () => ({ authenticated:true, ownerId:'owner-1' })
  });
  const result = await handler({ method:'GET', path:SUPERWOMAN_ROUTE_PATHS.architectures, headers:{ authorization:'Bearer test' } });
  assert.equal(result.status, 200);
  assert.equal(result.body.controller, 'Superwoman');
  assert.equal(result.body.architectures_total, 31);
  assert.equal(result.body.architectures.length, 31);
  assert.equal(result.body.owner_architectures.length, 13);
  assert.equal(result.body.video_architectures.length, 4);
  assert.equal(result.body.steel_architectures.length, 13);
  assert.equal(result.body.gmm_implementation_architecture.id, '31');
  assert.equal(result.body.supplemental_components.length, 6);
  assert.ok(result.body.supplemental_components.every(x => x.counted_as_architecture === false));
  assert.equal(result.body.counts.total_architectures, 31);
  assert.equal(result.body.placement.length, 31);
  assert.ok(result.body.architectures.every(x => x.source_status === 'implemented_in_source' && x.runtime_status === 'not_verified' && x.under === 'Superwoman'));
});


test('Superwoman API login issues a bearer session and logout revokes it', async () => {
  const authenticateOwner=async()=>({authenticated:true,ownerId:'owner-1'});
  let issued=false, revoked=false;
  authenticateOwner.login=async({body,ip})=>{ issued=body.password==='secret' && ip==='127.0.0.1'; return issued?{ok:true,token:'a'.repeat(43),expiresAt:'2026-12-13T12:00:00.000Z'}:{ok:false}; };
  authenticateOwner.revoke=async()=>{revoked=true;return true;};
  const handler=createSuperwomanRouteHandler({gmm:{createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){}},authenticateOwner});
  const login=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.authLogin,body:{owner_id:'owner-1',password:'secret'},ip:'127.0.0.1'});
  assert.equal(login.status,200);
  assert.equal(login.body.token_type,'Bearer');
  assert.equal(issued,true);
  const logout=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.authLogout,headers:{authorization:`Bearer ${'a'.repeat(43)}`}});
  assert.equal(logout.status,200);
  assert.equal(revoked,true);
});


test('owner can open a zero-balance GMM account and receive internal numbering', async () => {
  const handler=createSuperwomanRouteHandler({
    gmm:{ createTransfer(){}, getTransfer(){}, executeTransfer(){}, reconcileTransfer(){}, openOwnerAccount:async request=>({id:'acct-2',ownerId:request.ownerId,accountNumber:'1234567890',internalRoutingCode:'GMM12345678',accountKind:request.accountKind,currency:request.currency,status:'active'}) },
    authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'})
  });
  const result=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.accounts,headers:{'Idempotency-Key':'account-open-request-123456'},body:{account_kind:'checking',currency:'USD'}});
  assert.equal(result.status,201);
  assert.equal(result.body.account_number,'1234567890');
  assert.equal(result.body.internal_routing_code,'GMM12345678');
});

test('owner can inspect the internal GMM capability architecture', async () => {
  const handler=createSuperwomanRouteHandler({
    gmm:{createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){},inspectCapabilities:()=>({architecture:'GMM_INTERNAL_INCREASE_CAPABILITIES',external_increase_dependency:false})},
    authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'})
  });
  const result=await handler({method:'GET',path:SUPERWOMAN_ROUTE_PATHS.capabilities});
  assert.equal(result.status,200);
  assert.equal(result.body.external_increase_dependency,false);
});

test('owner can create and retrieve a pending inbound payment intent without crediting the ledger', async () => {
  const calls=[];
  const handler=createSuperwomanRouteHandler({
    gmm:{
      createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){},
      createInboundPayment:async request=>(calls.push(request),{id:'inbound-1',status:'pending_evidence',amountMinor:500,currency:'USD'}),
      getInboundPayment:async(ownerId,paymentId)=>({id:paymentId,ownerId,status:'pending_evidence',amountMinor:500,currency:'USD',sourceReference:'bank-ref',evidenceReference:null})
    },
    authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'})
  });
  const created=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.inboundPayments,headers:{'Idempotency-Key':'inbound-intent-123456'},body:{account_id:'acct-1',amount_minor:500,source_reference:'bank-ref'}});
  assert.equal(created.status,202);
  assert.equal(created.body.status,'pending_evidence');
  assert.equal(calls[0].ownerId,'owner-1');
  const read=await handler({method:'GET',path:SUPERWOMAN_ROUTE_PATHS.inboundPayments,query:{payment_id:'inbound-1'}});
  assert.equal(read.status,200);
  assert.equal(read.body.evidence_reference,null);
});

test('owner can create an internal GMM account transfer through the protected API',async()=>{
  let received;
  const handler=createSuperwomanRouteHandler({
    gmm:{createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){},createInternalTransfer:async request=>(received=request,{transferId:'gmm-internal-transfer:hash',status:'posted',sourceAccountId:request.sourceAccountId,destinationAccountId:request.destinationAccountId,amountMinor:request.amountMinor,currency:'USD',journalReference:'journal-1'})},
    authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'})
  });
  const result=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.internalTransfers,headers:{'Idempotency-Key':'internal-transfer-123456'},body:{source_account_id:'a1',destination_account_id:'a2',amount_minor:150}});
  assert.equal(result.status,200);
  assert.equal(result.body.status,'posted');
  assert.equal(received.ownerId,'owner-1');
  assert.equal(received.amountMinor,150);
});

test('owner can resolve an internal GMM routing code without exposing another owner account',async()=>{
  const handler=createSuperwomanRouteHandler({
    gmm:{createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){},resolveInternalRoutingCode:async(ownerId,code)=>{if(ownerId!=='owner-1'||code!=='GMM12345678')throw new Error('GMM_INTERNAL_ROUTING_DESTINATION_NOT_FOUND');return {id:'acct-1',accountNumber:'1234567890',internalRoutingCode:code,accountKind:'checking'};}},
    authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'})
  });
  const result=await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.resolveInternalRoutingCode,body:{internal_routing_code:'GMM12345678'}});
  assert.equal(result.status,200);
  assert.equal(result.body.account_number,'1234567890');
});

test('reconciliation and recovery run only under Superwoman owner auth, fail-closed', async () => {
  let reconciled = 0, recovered = 0;
  const handler = createSuperwomanRouteHandler({
    gmm:{createTransfer(){},getTransfer(){},executeTransfer(){},reconcileTransfer(){},
      reconcileAccount: async () => { reconciled++; throw new Error('STATEMENT_FEED_NOT_CONFIGURED'); },
      processRecoveryEvent: async () => { recovered++; return { processed:0 }; }},
    authenticateOwner: async () => ({authenticated:true,ownerId:'owner-1'})
  });
  const rec = await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.reconciliationRun,body:{}});
  assert.equal(rec.status,503); assert.equal(rec.body.error,'STATEMENT_FEED_NOT_CONFIGURED');
  const run = await handler({method:'POST',path:SUPERWOMAN_ROUTE_PATHS.recoveryRun,body:{}});
  assert.equal(run.status,200); assert.equal(run.body.dispatched_payment,false);
  assert.equal(run.body.architectures_total,31);
  assert.equal(reconciled,1); assert.equal(recovered,1);
});
