import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWelcomeExternalBankHandler, createUnitExternalBankHandler,
  verifyUnitWebhook, WELCOME_EXTERNAL_BANK,
} from '../src/unit-external-bank.js';

test('Welcome is the only external bank; no third party, no static credential', () => {
  assert.equal(WELCOME_EXTERNAL_BANK.external_bank, 'welcome');
  assert.deepEqual(WELCOME_EXTERNAL_BANK.third_parties, []);
  assert.equal(WELCOME_EXTERNAL_BANK.static_credentials_required, false);
});

test('legacy Unit/external-bank-provider routes fail closed with 410', async () => {
  const handle = createWelcomeExternalBankHandler({ pool: null, env: {
    UNIT_API_TOKEN: 'never-used', UNIT_WEBHOOK_SECRET: 'never-used' } });
  for (const path of ['/v1/unit/webhooks', '/v1/external-bank/accounts',
    '/v1/external-bank/accounts/link', '/v1/external-bank/accounts/abc/credentials']) {
    const r = await handle({ method: 'POST', path, headers: {}, rawBody: '{}', body: {} });
    assert.equal(r.status, 410, path);
    assert.equal(r.body.error, 'THIRD_PARTY_EXTERNAL_BANK_REMOVED_WELCOME_ONLY');
    assert.equal(JSON.stringify(r).includes('never-used'), false);
  }
});

test('non-legacy paths fall through to GMM/Welcome routing', async () => {
  const handle = createUnitExternalBankHandler({});
  assert.equal(await handle({ method: 'GET', path: '/healthz' }), null);
  assert.equal(await handle({ method: 'POST', path: '/v1/superwoman/transfers' }), null);
});

test('legacy Unit webhook verifier always refuses; no static secret accepted', () => {
  assert.throws(() => verifyUnitWebhook({ rawBody: '{}', signature: 'x', secret: 'y' }),
    /UNIT_REMOVED_NO_THIRD_PARTY_WELCOME_ONLY/);
});
