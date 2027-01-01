import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import {
  createGmmHostAdapters,
  buildFailClosedHostAdapters,
  parseDatabaseUrl,
  resolveDatabaseSsl
} from '../src/render-host-adapters.js';
import { createPostgresSuperwomanRuntime } from '../src/production-factory.js';
import { startGmmBackend } from '../src/server.js';

// Same scrypt hash shape the existing runtime tests use; not a real credential.
const OWNER_HASH = 'scrypt$16384$8$1$MDEyMzQ1Njc4OWFiY2RlZg$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const INTERNAL_URL = 'postgres://gmm_user:placeholder@dpg-example-a/gmm';
const EXTERNAL_URL = 'postgres://gmm_user:placeholder@dpg-example-a.oregon-postgres.render.com/gmm';

function fakePool() {
  return {
    connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    query: async () => ({ rows: [{ ok: 1 }] }),
    end: async () => {}
  };
}

test('host adapter factory fails closed with a clear error when DATABASE_URL is missing or invalid', async () => {
  await assert.rejects(() => createGmmHostAdapters({ env: {} }), /GMM_DATABASE_URL_REQUIRED/);
  await assert.rejects(() => createGmmHostAdapters({ env: { DATABASE_URL: '   ' } }), /GMM_DATABASE_URL_REQUIRED/);
  await assert.rejects(() => createGmmHostAdapters({ env: { DATABASE_URL: 'not a url' } }), /GMM_DATABASE_URL_INVALID/);
  await assert.rejects(() => createGmmHostAdapters({ env: { DATABASE_URL: 'https://example.com/db' } }), /GMM_DATABASE_URL_INVALID/);
  // The error must never echo the connection string back.
  await assert.rejects(
    () => createGmmHostAdapters({ env: { DATABASE_URL: 'mysql://user:do-not-echo@example.com/db' } }),
    error => /GMM_DATABASE_URL_INVALID/.test(error.message) && !error.message.includes('do-not-echo')
  );
  assert.equal(parseDatabaseUrl({ DATABASE_URL: INTERNAL_URL }).hostname, 'dpg-example-a');
});

test('database SSL policy: internal Render host plain, external host verified TLS, never silently unverified', () => {
  assert.equal(resolveDatabaseSsl({ url: new URL(INTERNAL_URL), env: {} }), false);
  assert.deepEqual(
    resolveDatabaseSsl({ url: new URL(EXTERNAL_URL), env: {} }),
    { rejectUnauthorized: true }
  );
  assert.throws(
    () => resolveDatabaseSsl({ url: new URL(`${EXTERNAL_URL}?sslmode=disable`), env: {} }),
    /GMM_DATABASE_TLS_REQUIRED_FOR_PUBLIC_HOST/
  );
  assert.throws(
    () => resolveDatabaseSsl({ url: new URL(EXTERNAL_URL), env: { GMM_DATABASE_SSL: 'false' } }),
    /GMM_DATABASE_TLS_REQUIRED_FOR_PUBLIC_HOST/
  );
  assert.deepEqual(
    resolveDatabaseSsl({ url: new URL(`${INTERNAL_URL}?sslmode=require`), env: {} }),
    { rejectUnauthorized: true }
  );
  assert.deepEqual(
    resolveDatabaseSsl({ url: new URL(INTERNAL_URL), env: { GMM_DATABASE_SSL: 'true' } }),
    { rejectUnauthorized: true }
  );
  // Public Render Postgres always verifies its server certificate.
  assert.throws(
    () => resolveDatabaseSsl({ url: new URL(EXTERNAL_URL), env: { GMM_DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' } }),
    /GMM_DATABASE_CERTIFICATE_VERIFICATION_REQUIRED_FOR_PUBLIC_HOST/
  );
  assert.deepEqual(
    resolveDatabaseSsl({ url: new URL(EXTERNAL_URL), env: { GMM_DATABASE_CA_CERT: 'PEM-TEXT' } }),
    { rejectUnauthorized: true, ca: 'PEM-TEXT' }
  );
});

test('factory builds the pool from DATABASE_URL and returns every adapter server.js requires', async () => {
  let poolConfig;
  const adapters = await createGmmHostAdapters({
    env: { DATABASE_URL: `${EXTERNAL_URL}?sslmode=require` },
    poolFactory: async config => { poolConfig = config; return fakePool(); }
  });
  // sslmode is stripped so pg cannot reinterpret it as unverified TLS.
  assert.ok(!poolConfig.connectionString.includes('sslmode'));
  assert.deepEqual(poolConfig.ssl, { rejectUnauthorized: true });

  const required = [
    'pool', 'railAdapter', 'recipientVerifier',
    'verifyStatusEvidence', 'resolveSourceAccount',
    'getReadiness', 'verifyMandate', 'verifySponsorApproval',
    'verifyInstitutionLink', 'limits', 'consent', 'webhookSecretProvider',
    'providerStatement', 'verifyStatement'
  ];
  for (const key of required) assert.notEqual(adapters[key], undefined, `missing adapter: ${key}`);
  // No env account and no sponsorship: null, never an invented placeholder.
  assert.equal(adapters.settlementAccountId, null);
  // Inbound crediting stays off: both activation inputs absent.
  assert.equal(adapters.inboundClearingAccountId, undefined);
  assert.equal(adapters.verifyInboundEvidence, undefined);
});

test('settlement account id comes only from the environment when provisioned', () => {
  const adapters = buildFailClosedHostAdapters({ pool: fakePool(), env: { GMM_SETTLEMENT_ACCOUNT_ID: ' real-settlement-account ' } });
  assert.equal(adapters.settlementAccountId, 'real-settlement-account');
});

test('host adapters: every gate fails closed without a sponsorship record', async () => {
  const adapters = buildFailClosedHostAdapters({ pool: fakePool(), env: {} });

  assert.equal((await adapters.railAdapter.submit({})).accepted, false);
  await assert.rejects(() => adapters.railAdapter.status('ref', {}), /DELIVERY_DOOR_UNAVAILABLE/);
  await assert.rejects(() => adapters.providerStatement.fetch({}), /DELIVERY_DOOR_UNAVAILABLE/);

  assert.equal((await adapters.recipientVerifier({})).verified, false);
  assert.equal((await adapters.recipientVerifier(
    { ownerId: 'owner-1', destinationToken: 'any-token' })).verified, false);
  assert.equal(await adapters.verifyStatusEvidence({}, {}), false); // empty shape only
  assert.equal(await adapters.verifyMandate({}, {}), false);
  assert.equal(await adapters.verifySponsorApproval({}), false);
  assert.equal(await adapters.verifyInstitutionLink({}), false);
  // The live host now wires the executor through the Welcome delivery
  // door and an independent status lookup. No endpoint config still means
  // no external send can be made and no delivery can be claimed.
  assert.equal(adapters.superwomanExecutor.report().dispatch_configured, true);
  assert.equal(adapters.superwomanExecutor.report().external_verifier_configured, true);
  assert.equal(adapters.superwomanExecutor.report().authorized, false);
  assert.equal(await adapters.verifyStatement({}, {}), false);
  assert.equal((await adapters.resolveSourceAccount({})).verified, false);

  assert.equal((await adapters.limits.check({})).approved, false);
  assert.equal((await adapters.limits.check(
    { ownerId: 'o', sourceAccountId: 'a', amountMinor: 100 })).approved, false);
  const internalArgs = { ownerId: 'o', sourceAccountId: 'a',
    destinationAccountId: 'b', amountMinor: 100 };
  const internalLimit = await adapters.limits.check(internalArgs);
  assert.equal(internalLimit.approved, true);
  assert.match(internalLimit.reference, /^gmm-internal-limit:/);
  const consent = await adapters.consent.verify({});
  assert.equal(consent.approved, false);
  assert.equal(consent.reference, null);
  assert.equal((await adapters.consent.verify(
    { ownerId: 'o', sourceAccountId: 'a', amountMinor: 100,
      mandateReference: 'm' })).approved, false);
  const internalConsent = await adapters.consent.verify(internalArgs);
  assert.equal(internalConsent.approved, true);
  assert.match(internalConsent.reference, /^gmm-internal-consent:/);
  assert.equal((await adapters.resolveSourceAccount(
    { ownerId: 'o', sourceAccountId: 'a' })).verified, false);

  assert.equal(await adapters.webhookSecretProvider('institution'), null);

  const readiness = await adapters.getReadiness();
  assert.equal(readiness.bankingRailAuthorized, false);
  assert.equal(readiness.settlementFeedAvailable, false);
  assert.equal(readiness.sponsorApprovalActive, false);
  assert.doesNotMatch(readiness.detail, /backend config missing: GMM_SPONSORSHIP_JSON|GMM_SETTLEMENT_ACCOUNT_ID|GMM_WEBHOOK_SECRET/);
  assert.equal(readiness.ready, false); // no recognized external delivery door is registered
  assert.equal(readiness.outgoingMode, 'direct_gmm_straight_shot');
  assert.equal(readiness.directReady, false);
});

test('recipient verification fails closed without an independent institution verifier', async () => {
  const pool = {
    connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    query: async () => ({ rows: [{ external_account_id:'self-attested-row', status:'verified' }] })
  };
  const adapters = buildFailClosedHostAdapters({ pool, env:{} });
  const verdict = await adapters.recipientVerifier(
    { ownerId:'owner-1', destinationToken:'any-token' });
  assert.equal(verdict.verified, false);
  assert.equal(verdict.recipientReference, null);
});

test('GMM self-sponsorship cannot certify an external institution account link', async () => {
  const cfg = { owner_id:'owner', entity_id:'entity', sponsor_id:'gmm', program_id:'program',
    account_id:'account', account_number:'1234567890', internal_routing_code:'GMM00000001',
    mandate_reference:'mandate', approval_reference:'approval' };
  const adapters = buildFailClosedHostAdapters({ pool:fakePool(), env:{GMM_SPONSORSHIP_JSON:JSON.stringify(cfg)} });
  // Exact sponsor-bound Welcome/GMM link with approval evidence only.
  assert.equal(await adapters.verifyInstitutionLink({ ownerId:'owner', institutionId:'gmm', verificationEvidence:{id:'approval'} }), true);
  assert.equal(await adapters.verifyInstitutionLink({ ownerId:'owner', institutionId:'unit', verificationEvidence:{id:'approval'} }), false);
  assert.equal(await adapters.verifyInstitutionLink({ ownerId:'other', institutionId:'gmm', verificationEvidence:{id:'approval'} }), false);
  assert.equal(await adapters.verifyInstitutionLink({ ownerId:'owner', institutionId:'gmm', verificationEvidence:{id:'wrong'} }), false);
  // No recipients on record: arbitrary token never verifies.
  assert.equal((await adapters.recipientVerifier({ ownerId:'owner', destinationToken:'arbitrary-token' })).verified, false);
});

test('owner-attested inbound registry cannot activate external ledger crediting', () => {
  const adapters = buildFailClosedHostAdapters({ pool: fakePool(), env: {
    GMM_INBOUND_CLEARING_ACCOUNT_ID: 'clearing-account',
    GMM_EVIDENCE_REGISTRY_JSON: JSON.stringify({ source: { amount_minor: 100, currency: 'USD', evidence_reference: 'owner-note' } })
  } });
  assert.equal(adapters.inboundClearingAccountId, undefined);
  assert.equal(adapters.verifyInboundEvidence, undefined);
});

test('production factory accepts the fail-closed shapes and still reports not ready', async () => {
  const adapters = buildFailClosedHostAdapters({ pool: fakePool(), env: {} });
  const runtime = createPostgresSuperwomanRuntime({
    ...adapters,
    ownerId: 'owner',
    ownerPasswordHash: OWNER_HASH
  });
  const readiness = await runtime.readiness();
  assert.equal(readiness.ready, false);
  assert.equal(readiness.directReady, false);
  assert.equal(readiness.bankingRailAuthorized, false);
  assert.equal(readiness.settlementFeedAvailable, false);

  // Internal GMM account authorization is independent of external sponsorship.
  const internalAuthorization = await runtime.authorizationPolicy.authorizeInternalTransfer({
    ownerId: 'owner', sourceAccountId: 'a', destinationAccountId: 'b', amountMinor: 100
  });
  assert.equal(internalAuthorization.approved, true);
  assert.match(internalAuthorization.limitReference, /^gmm-internal-limit:/);
  assert.match(internalAuthorization.consentReference, /^gmm-internal-consent:/);
  await runtime.close();
});

test('server starts; readiness names seven doors, none activated without evidence', async () => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));

  const adapters = buildFailClosedHostAdapters({ pool: fakePool(), env: {} });
  const runtime = await startGmmBackend({
    adapters,
    env: { PORT: String(port), GMM_OWNER_ID: 'owner', GMM_OWNER_PASSWORD_HASH: OWNER_HASH }
  });
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/superwoman/readiness`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.api_reachable, true);
    assert.equal(body.banking_rail_authorized, false);
    assert.equal(body.settlement_feed_available, false);
    // Host door/capability reports must survive production-factory
    // readiness: all seven external doors named, 120 capabilities counted.
    for (const kind of ['bank','venmo','card','western_union','moneygram','cash_app','onepay']) {
      assert.equal(body.delivery_doors[kind].destination_kind, kind);
      // Nothing configured, no recognition evidence: never activated.
      assert.equal(body.delivery_doors[kind].activated, false, kind);
      assert.equal(body.delivery_doors[kind].configured, false, kind);
      assert.equal(body.delivery_doors[kind].direct_ready, false, kind);
    }
    assert.equal(body.bank_capabilities.capabilities_total, 120);
    assert.equal(body.bank_capabilities.coded, 120);
    assert.equal(body.bank_capabilities.activated, 0);
    assert.deepEqual(body.registered_adapter_kinds, []);
    for (const kind of ['bank','venmo','card','western_union','moneygram','cash_app','onepay']) {
      assert.equal(body.destination_endpoints[kind].deliver,
        `/v1/gmm/destinations/${kind}/deliver`);
      assert.equal(body.destination_endpoints[kind].endpoint_in_code, true);
      assert.equal(body.destination_endpoints[kind].activated, false, kind);
      assert.equal(body.destination_endpoints[kind].recognition_verified, false, kind);
    }
  } finally {
    await runtime.close();
  }
});

test('configured seven doors dispatch-configured, not activated without recognition', async () => {
  const kinds = ['bank','venmo','card','western_union','moneygram','cash_app','onepay'];
  const env = {
    GMM_RAIL_WEBHOOK_URL: 'https://superwoman-gmm-api.onrender.com/v1/gmm/gateway/deliver',
    GMM_RAIL_SUPPORTED_DESTINATIONS: kinds.join(','),
    ...Object.fromEntries(kinds.map(kind => [
      `GMM_DESTINATION_${kind.toUpperCase()}_URL`,
      `https://superwoman-gmm-api.onrender.com/v1/gmm/destinations/${kind}/deliver`])),
  };
  const adapters = buildFailClosedHostAdapters({ pool: fakePool(), env });
  const readiness = await adapters.getReadiness();
  assert.equal(readiness.venmoDirectReady, false);
  assert.equal(readiness.gatewayWired, true);
  assert.deepEqual([...readiness.registeredAdapterKinds].sort(), [...kinds].sort());
  for (const kind of kinds) {
    assert.equal(readiness.deliveryDoors[kind].configured, true, kind);
    // Configured/dispatchable is not recognized or activated.
    assert.equal(readiness.deliveryDoors[kind].activated, false, kind);
    assert.equal(readiness.deliveryDoors[kind].direct_ready, false, kind);
    assert.equal(readiness.deliveryDoors[kind].dispatch_configured, true, kind);
    assert.deepEqual(readiness.deliveryDoors[kind].missing,
      [`${kind}_outside_recognition_evidence_missing`], kind);
    assert.equal(readiness.outsideDoorRegistry[kind].dispatch_configured, true, kind);
    assert.equal(readiness.outsideDoorRegistry[kind].recognition_verified, false, kind);
    assert.notEqual(readiness.outsideDoorRegistry[kind].recognition_status,
      'verified', kind);
    assert.equal(readiness.destinationEndpoints[kind].activated, false, kind);
    assert.equal(readiness.destinationEndpoints[kind].recognition_verified, false, kind);
    assert.equal(readiness.destinationEndpoints[kind].executor_present, true, kind);
    assert.equal(readiness.destinationEndpoints[kind].executor, 'Superwoman', kind);
  }
  assert.equal(readiness.superwomanExecutor.executor, 'Superwoman');
  assert.equal(readiness.superwomanExecutor.executor_present, true);
  assert.equal(readiness.bankCapabilities.capabilities_total, 120);
  assert.equal(readiness.bankCapabilities.activated, 0);
});

test('GMM-owned sponsorship resolves against own architecture account, fail-closed', async () => {
  const cfg = { owner_id:'superwoman-owner', entity_id:'gmm-entity', sponsor_id:'gmm', program_id:'superwoman-gmm',
    account_id:'f2d78d62-02cc-422b-96e2-579cf55c8275', account_number:'0547019698', internal_routing_code:'GMM55091342',
    mandate_reference:'GMM-MANDATE-OWNER-2026', approval_reference:'GMM-SPONSORSHIP-2026', max_amount_minor:1000000, recipients:[{token:'venmo-known',reference:'venmo-recipient-ref'}] };
  const pool = { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    query: async () => ({ rows: [{ account_id:cfg.account_id, owner_id:cfg.owner_id, entity_id:cfg.entity_id, status:'active',
      currency:'USD', account_number:cfg.account_number, internal_routing_code:cfg.internal_routing_code,
      posted_minor:666666666, reserved_minor:0 }] }), end: async () => {} };
  const a = buildFailClosedHostAdapters({ pool, env: { GMM_SPONSORSHIP_JSON: JSON.stringify(cfg), GMM_SETTLEMENT_ACCOUNT_ID:'gmm-superwoman-settlement', GMM_WEBHOOK_SECRET:'test-webhook-secret' } });
  const binding = await a.resolveSourceAccount({ ownerId:cfg.owner_id, sourceAccountId:cfg.account_id });
  assert.equal(binding.verified, true); assert.equal(binding.internalMappingVerified, true); assert.equal(binding.institutionAccountId, binding.gmmAccountId); assert.equal(binding.authorized, true); assert.equal(binding.sponsorId, 'gmm');
  assert.equal((await a.resolveSourceAccount({ ownerId:'other', sourceAccountId:cfg.account_id })).verified, false);
  assert.equal((await a.resolveSourceAccount({ ownerId:cfg.owner_id, sourceAccountId:'other-account' })).verified, false);
  assert.equal(await a.verifySponsorApproval({ reference:cfg.approval_reference, sponsorId:'gmm', programId:cfg.program_id, status:'active' }), true);
  assert.equal(await a.verifySponsorApproval({ reference:'x', sponsorId:'gmm', programId:cfg.program_id, status:'active' }), false);
  assert.equal(await a.verifyMandate(
    { reference:cfg.mandate_reference, ownerId:cfg.owner_id, entityId:cfg.entity_id, status:'active' },
    { ownerId:cfg.owner_id, entityId:cfg.entity_id, accountId:cfg.account_id }), true);
  assert.equal(await a.verifyMandate(
    { reference:'wrong', ownerId:cfg.owner_id, entityId:cfg.entity_id, status:'active' },
    { ownerId:cfg.owner_id, entityId:cfg.entity_id, accountId:cfg.account_id }), false);
  // Sponsor cap $10,000 (max_amount_minor) and $150,000 ceiling both bind.
  assert.equal((await a.limits.check({ ownerId:cfg.owner_id, sourceAccountId:cfg.account_id, amountMinor:520000 })).approved, true);
  assert.equal((await a.limits.check({ ownerId:cfg.owner_id, sourceAccountId:cfg.account_id, amountMinor:2000000 })).approved, false);
  assert.equal((await a.limits.check({ ownerId:cfg.owner_id, sourceAccountId:cfg.account_id, amountMinor:15000001 })).approved, false);
  assert.equal((await a.limits.check({ ownerId:'other', sourceAccountId:cfg.account_id, amountMinor:100 })).approved, false);
  assert.equal((await a.consent.verify({ ownerId:cfg.owner_id, sourceAccountId:cfg.account_id, amountMinor:100, mandateReference:cfg.mandate_reference })).approved, true);
  assert.equal((await a.consent.verify({ ownerId:cfg.owner_id, sourceAccountId:cfg.account_id, amountMinor:100, mandateReference:'wrong' })).approved, false);
  assert.equal((await a.recipientVerifier({ ownerId:cfg.owner_id, destinationToken:'venmo-unknown' })).verified, false);
  const known = await a.recipientVerifier({ ownerId:cfg.owner_id, destinationToken:'venmo-known' });
  assert.equal(known.verified, true);
  assert.equal(known.recipientReference, 'venmo-recipient-ref');
  const railResult = await a.railAdapter.submit({ transferId:'t1', destinationKind:'venmo', destinationLast4:'nknown'.slice(-4) });
  // Direct straight shot, no door configured: nothing dispatched,
  // no internal SW- reference, never self-settled.
  assert.equal(railResult.state, 'incomplete'); // not sent: door not configured
  assert.equal(railResult.reason, 'venmo_delivery_door_not_configured');
  assert.equal(railResult.accepted, false); assert.equal(railResult.providerReference, null);
  assert.equal(railResult.outgoingMode, 'direct_gmm_straight_shot');
  assert.equal(railResult.externalProviderInCode, false);
  await assert.rejects(() => a.railAdapter.status('SW-t1', { transferId: 't1' }), /DELIVERY_DOOR_UNAVAILABLE/);
  assert.equal(await a.verifyInstitutionLink({ ownerId:cfg.owner_id, institutionId:'gmm', verificationEvidence:{ id:cfg.approval_reference } }), true);
  assert.equal(await a.verifyStatement({ source:'gmm-ledger', accountId:cfg.account_id, entries:[] }, { accountId:cfg.account_id }), false); // internal ledger is not a settlement feed
  assert.equal(await a.verifyStatusEvidence({ source:'direct_gmm_straight_shot', evidenceId:'BANK-REF-1' }), false);
  assert.equal(await a.verifyStatusEvidence({ source:'direct_gmm_straight_shot', evidenceId:'SW-t1' }), false);
  const r = await a.getReadiness();
  assert.equal(r.sponsorApprovalActive, true); assert.equal(r.sponsorRecordConfigured, true); assert.equal(r.bankingRailAuthorized, false); assert.equal(r.settlementFeedAvailable, false); assert.equal(r.venmoDirectReady, false); assert.equal(r.deliveryDoors.venmo.activated, false); assert.ok(r.deliveryDoors.venmo.missing.includes('venmo_delivery_door_not_configured')); assert.equal(r.destinations.gmm_account.direct_ready, true); assert.equal(r.outgoingMode, 'direct_gmm_straight_shot'); assert.equal(r.endpointStatus, 'direct_gmm_straight_shot'); assert.equal(r.architecturesTotal, 31); assert.equal(r.settlementAccountConfigured, true); assert.equal(r.webhookSecretConfigured, true);
});
