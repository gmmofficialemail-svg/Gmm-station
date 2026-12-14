import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresLedgerStore } from '../src/postgres-ledger-store.js';
import { createPostgresSuperwomanRuntime } from '../src/production-factory.js';

test('Postgres ledger store requires a real pool and never silently falls back to memory', () => {
  assert.throws(() => new PostgresLedgerStore({}), /POSTGRES_POOL_REQUIRED/);
  const store = new PostgresLedgerStore({ pool: { connect() {} } });
  assert.equal(typeof store.transact, 'function');
  assert.equal(typeof store.seedAccount, 'function');
});

test('production runtime fails closed unless all trust and settlement adapters are supplied', () => {
  assert.throws(() => createPostgresSuperwomanRuntime({}), /POSTGRES_POOL_REQUIRED/);
  const pool = { connect() {}, query() {} };
  assert.throws(() => createPostgresSuperwomanRuntime({ pool }), /GMM_OWNER_CREDENTIALS_REQUIRED/);
  assert.throws(() => createPostgresSuperwomanRuntime({ pool, ownerId:'owner', ownerPasswordHash:'bad' }), /RECIPIENT_VERIFIER_REQUIRED/);
});

test('production factory composes all architecture dependencies and mounts the webhook-aware API', async () => {
  const pool = { connect(){ return { query:async()=>({rows:[]}), release(){} }; }, query:async()=>({rows:[{ok:1}]}) };
  const runtime = createPostgresSuperwomanRuntime({
    pool,
    railAdapter:{ railType:'institution', providerId:'gmm-institution-rail', submit:async()=>({accepted:true}), status:async()=>({state:'processing'}) },
    recipientVerifier:async()=>({verified:true,institutionReference:'external_account_test'}),
    settlementAccountId:'settlement-account', verifyStatusEvidence:async()=>false,
    ownerId:'owner', ownerPasswordHash:'scrypt$16384$8$1$MDEyMzQ1Njc4OWFiY2RlZg$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    resolveSourceAccount:async()=>({verified:true,ownerId:'owner',gmmAccountId:'source',institutionAccountId:'bank-account'}),
    getReadiness:async()=>({bankingRailAuthorized:false,settlementFeedAvailable:false,sponsorApprovalActive:false,ownerAuthenticationReady:false}),
    verifyMandate:async()=>true, verifySponsorApproval:async()=>true, verifyInstitutionLink:async()=>true,
    limits:{check:async()=>({approved:true})}, consent:{verify:async()=>({approved:true,reference:'consent'})},
    webhookSecretProvider:async()=>'test-secret',
    providerStatement:{fetch:async()=>({entries:[]})}, verifyStatement:async()=>true,
    inboundClearingAccountId:'gmm-inbound-clearing', verifyInboundEvidence:async()=>({verified:true})
  });
  assert.ok(runtime.ownership);
  assert.ok(runtime.sponsorship);
  assert.ok(runtime.accountDirectory);
  assert.ok(runtime.accountInfrastructure);
  assert.ok(runtime.increaseCapabilities);
  assert.ok(runtime.inboundPayments);
  assert.ok(runtime.internalTransfers);
  assert.equal(runtime.increaseCapabilities.inspect().capabilities.inbound_payment_evidence,'implemented_source_requires_verified_evidence');
  assert.equal(runtime.increaseCapabilities.inspect().external_increase_dependency,false);
  assert.ok(runtime.authorizationPolicy);
  assert.ok(runtime.webhookInbox);
  assert.ok(runtime.reconciliation);
  assert.ok(runtime.recoveryWorker);
  assert.ok(runtime.masterControl);
  assert.equal(runtime.unifiedArchitecture,runtime.masterControl);
  const unifiedStatus=await runtime.unifiedArchitecture.inspect();
  assert.equal(unifiedStatus.architecture,'GMM_UNIFIED_SUPERWOMAN');
  assert.equal(unifiedStatus.paymentProcessor,'none_gmm_owned');
  assert.equal(unifiedStatus.staticKeyPolicy,'forbidden_workload_identity_required');
  assert.equal(unifiedStatus.capabilityArchitecture.external_increase_dependency,false);
  assert.equal(typeof runtime.masterControl.processRecoveryEvent, 'function');
  assert.equal(typeof runtime.masterControl.reconcileAccount, 'function');
  assert.equal(typeof runtime.server.listen, 'function');
  await runtime.close();
});

test('Postgres transfer lookup restores provider recipient binding needed for safe recovery', async () => {
  let sql; let values;
  const pool = {
    connect: async () => ({ query: async () => ({ rows:[] }), release(){} }),
    query: async (statement, params) => {
      sql = statement; values = params;
      return { rows: [{
        transfer_id:'transfer-1', owner_id:'owner-1', entity_id:'entity-1', sponsor_id:'sponsor-1', program_id:'program-1',
        mandate_reference:'mandate-1', source_account_id:'gmm-source', institution_source_account_id:'bank-source',
        destination_token:'token-hash', amount_minor:'1250', currency:'USD', state:'submitted',
        idempotency_hash:'hash', request_fingerprint:'fingerprint', provider_name:'gmm-institution-rail',
        provider_reference:'ach_transfer_123', authorization_reference:'mandate-1',
        recipient_verification_reference:'recipient-verification-1', provider_recipient_reference:'external_account_123',
        last_error_code:null, status_evidence:null, history:[], created_at:'2026-12-12T00:00:00.000Z'
      }] };
    }
  };
  const store = new PostgresLedgerStore({ pool });
  const transfer = await store.findTransferByProviderReference('ach_transfer_123');
  assert.match(sql, /WHERE provider_reference=\$1/);
  assert.deepEqual(values, ['ach_transfer_123']);
  assert.equal(transfer.amountMinor, 1250);
  assert.equal(transfer.providerRecipientReference, 'external_account_123');
});


test('Postgres ledger store creates GMM internal accounts with account and routing numbers', async () => {
  let sql,values;
  const pool={connect(){return {query:async()=>({rows:[]}),release(){}};},query:async(statement,params)=>{sql=statement;values=params;return {rows:[{account_id:'a-1',owner_id:'owner-1',posted_minor:'0',reserved_minor:'0',account_kind:'checking',status:'active',currency:'USD',account_number:'1234567890',internal_routing_code:'GMM12345678'}]};}};
  const store=new PostgresLedgerStore({pool});
  const account=await store.createAccount({accountId:'a-1',ownerId:'owner-1',accountKind:'checking',currency:'USD',accountNumber:'1234567890',internalRoutingCode:'GMM12345678',accountCreationIdempotencyHash:'a'.repeat(64),accountCreationFingerprint:'b'.repeat(64)});
  assert.match(sql,/INSERT INTO gmm_accounts/);
  assert.deepEqual(values,['a-1','owner-1','checking','USD','1234567890','GMM12345678','a'.repeat(64),'b'.repeat(64)]);
  assert.equal(account.accountNumber,'1234567890');
  assert.equal(account.internalRoutingCode,'GMM12345678');
});
