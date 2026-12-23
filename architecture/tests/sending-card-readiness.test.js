import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSendingConfig, HttpSendingProviderAdapter, SendingCapability,
  SENDING_ENV_REQUIREMENTS,
} from '../src/sending-readiness.js';
import {
  validateCardConfig, HttpCardIssuerAdapter, CardCapability,
  CARD_ENV_REQUIREMENTS,
} from '../src/card-readiness.js';

// TEST-ONLY doubles. Never production, never presented as a real integration.
const tokenProvider = async () => ({ value: 'test-only-token', expiresAt: new Date(Date.now() + 60000).toISOString() });
function jsonFetch(handler) {
  return async (url, opts) => {
    const data = handler(String(url), opts);
    return { ok: true, status: 200, json: async () => data };
  };
}
const sendingEnv = Object.fromEntries(SENDING_ENV_REQUIREMENTS.map(r => [r.name, 'x']));
Object.assign(sendingEnv, {
  GMM_STATION_API_BASE_URL: 'https://provider.example.test',
  GMM_STATION_VERIFY_PATH: '/verify', GMM_STATION_TRANSFER_PATH: '/transfers',
  GMM_STATION_STATUS_PATH: '/transfers/status', GMM_RECIPIENT_ENROLLMENT_PATH: '/recipients',
  SETTLEMENT_RAIL_BASE_URL: 'https://settlement.example.test',
  RAIL_GATEWAY_URL: 'https://gateway.example.test',
  GMM_FUNDING_SOURCE_ACCOUNT_REF: 'src-test-1', GMM_SPONSOR_AUTHORIZATION_REF: 'sponsor-test-1',
  RAIL_WORKLOAD_IDENTITY: 'gmm-station-test',
});
const cardEnv = Object.fromEntries(CARD_ENV_REQUIREMENTS.map(r => [r.name, 'x']));
Object.assign(cardEnv, {
  GMM_CARD_ISSUER_BASE_URL: 'https://issuer.example.test',
  GMM_CARD_ISSUER_CREATE_PATH: '/cards', GMM_CARD_ISSUER_ACTIVATE_PATH: '/cards/activate',
  GMM_CARD_ISSUER_FREEZE_PATH: '/cards/freeze', GMM_CARD_ISSUER_STATUS_PATH: '/cards/status',
  GMM_CARD_ISSUER_WORKLOAD_IDENTITY: 'gmm-card-test',
  GMM_CARD_PROGRAM_REF: 'program-test-1', GMM_CARD_BIN_SPONSOR_REF: 'bin-sponsor-test-1',
});
const evidence = extra => ({ verified: true, evidenceReference: 'ev-test-1', ...extra });

test('sending: implemented, not configured, not activated without env', async () => {
  const cap = new SendingCapability({ env: {} });
  const r = cap.readiness();
  assert.equal(r.implemented, true); assert.equal(r.configured, false); assert.equal(r.activated, false);
  assert.ok(r.missing.some(m => m.startsWith('env:GMM_STATION_API_BASE_URL')));
  const sent = await cap.send({ instruction: { transferId: 't1', amountMinor: 100, recipientId: 'r1' } });
  assert.equal(sent.dispatched, false); assert.equal(sent.provider_reference, null);
  assert.throws(() => new HttpSendingProviderAdapter({ env: {}, tokenProvider }), /SENDING_PROVIDER_NOT_CONFIGURED/);
  assert.equal(validateSendingConfig({ INCREASE_API_KEY: 'x' }).configured, false);
});

test('sending: configured by env names, activated only on bound evidence; full test-double path', async () => {
  const fetchImpl = jsonFetch(url => {
    if (url.endsWith('/verify')) return { verified: true, source_account_ref: 'src-test-1', evidence_reference: 'ev-fund', externally_verified_minor: 5000 };
    if (url.endsWith('/recipients')) return { verified: true, recipient_id: 'r1', evidence_reference: 'ev-recip' };
    if (url.endsWith('/transfers')) return { provider_reference: 'prov-test-1', status: 'submitted' };
    if (url.includes('/transfers/status/')) return { provider_reference: 'prov-test-1', evidence_reference: 'ev-settle', amount_minor: 100, currency: 'USD', status: 'settled' };
    throw new Error(`unexpected ${url}`);
  });
  const adapter = new HttpSendingProviderAdapter({ env: sendingEnv, fetchImpl, tokenProvider });
  const funding = await adapter.verifyFundingSource();
  assert.equal(funding.verified, true); assert.equal(funding.externallyVerifiedMinor, 5000);
  const recipient = await adapter.enrollRecipient({ recipientId: 'r1', destinationKind: 'external_bank', externalAccountRef: 'ext-test-1' });
  assert.equal(recipient.verified, true);
  const cap = new SendingCapability({ env: sendingEnv, adapter });
  const input = {
    fundingEvidence: evidence({ accountId: 'src-test-1' }),
    sponsorEvidence: evidence({}),
    recipient: { verified: true },
    recognitionEvidence: evidence({ destinationKind: 'external_bank' }),
    destinationKind: 'external_bank',
  };
  assert.equal(cap.readiness({}).configured, true);
  assert.equal(cap.readiness({}).activated, false);
  assert.equal(cap.readiness(input).activated, true);
  // Internal journal money does not cover payout.
  const blocked = await cap.send({ instruction: { transferId: 't1', amountMinor: 100, recipientId: 'r1' }, readinessInput: input, internalMinor: 999999, externallyVerifiedMinor: 50 });
  assert.equal(blocked.dispatched, false);
  const sent = await cap.send({ instruction: { transferId: 't1', amountMinor: 100, recipientId: 'r1' }, readinessInput: input, internalMinor: 0, externallyVerifiedMinor: 5000 });
  assert.equal(sent.dispatched, true); assert.equal(sent.status, 'submitted');
  assert.equal(sent.settlement_confirmed, false); assert.equal(sent.receipt_stamped, null);
  const status = await adapter.pollStatus({ transferId: 't1', providerReference: 'prov-test-1', amountMinor: 100 });
  const settled = await cap.ingestSettlement({
    dispatch: sent, evidence: { ...status, transferId: 't1' },
    reconcile: async () => {},
  });
  assert.equal(settled.accepted, true); assert.equal(settled.settlement_confirmed, true);
  assert.equal(settled.receipt_stamped, 'last_after_reconciliation');
});

test('card: implemented, not configured/activated without issuer env; no card created', async () => {
  const cap = new CardCapability({ env: {} });
  const r = cap.readiness();
  assert.equal(r.implemented, true); assert.equal(r.configured, false);
  assert.equal(r.activated, false); assert.equal(r.card_usable, false);
  assert.equal(r.issuer_program_required, true);
  const created = await cap.requestCard({ cardRef: 'c1', ownerId: 'o1', accountId: 'a1', nameOnCard: 'LILITH' });
  assert.equal(created.created, false);
  assert.throws(() => new HttpCardIssuerAdapter({ env: {}, tokenProvider }), /CARD_ISSUER_NOT_CONFIGURED/);
});

test('card: configured by env, usable only on network confirmation; auth checks external funds', async () => {
  const fetchImpl = jsonFetch(url => {
    if (url.endsWith('/cards')) return { card_token: 'tok_test_1', last4: '4242', status: 'pending_network_confirmation', network_confirmation: null };
    if (url.endsWith('/cards/activate')) return { status: 'active', network_confirmation: evidence({ cardRef: 'c1' }) };
    if (url.endsWith('/cards/freeze')) return { frozen: true, status: 'active' };
    throw new Error(`unexpected ${url}`);
  });
  const adapter = new HttpCardIssuerAdapter({ env: cardEnv, fetchImpl, tokenProvider });
  const cap = new CardCapability({ env: cardEnv, adapter });
  assert.equal(cap.readiness().configured, true);
  assert.equal(cap.readiness().activated, false);
  const created = await cap.requestCard({ cardRef: 'c1', ownerId: 'o1', accountId: 'a1', nameOnCard: 'LILITH' });
  assert.equal(created.created, true); assert.equal(created.card_usable, false);
  const activated = await cap.activateCard({ cardRef: 'c1', cardToken: 'tok_test_1' });
  assert.equal(activated.activated, true); assert.equal(activated.card_usable, true);
  assert.equal((await cap.freezeCard({ cardRef: 'c1', cardToken: 'tok_test_1' })).frozen, true);

  const card = { cardRef: 'c1', status: 'active', frozen: false, networkConfirmation: evidence({ cardRef: 'c1' }), perAuthorizationLimitMinor: 1000, dailyLimitMinor: 2000 };
  const request = { cardToken: 'tok_test_1', amountMinor: 500, networkAuthorizationReference: 'net-1' };
  const verify = req => ({ verified: true, networkAuthorizationReference: req.networkAuthorizationReference, amountMinor: req.amountMinor, cardToken: req.cardToken });
  assert.equal(cap.authorize({ request, verifyNetworkRequest: verify, card, internalMinor: 999999, externallyVerifiedMinor: 100 }).decision, 'declined');
  const ok = cap.authorize({ request, verifyNetworkRequest: verify, card, externallyVerifiedMinor: 5000 });
  assert.equal(ok.decision, 'approved'); assert.equal(ok.hold_placed, true);
  assert.equal(cap.authorize({ request, verifyNetworkRequest: verify, card: { ...card, frozen: true }, externallyVerifiedMinor: 5000 }).reason, 'CARD_FROZEN');
  assert.throws(() => cap.authorize({ request: { ...request, card_number: 'x' }, verifyNetworkRequest: verify, card }), /FULL_CARD_NUMBER_FORBIDDEN/);
});
