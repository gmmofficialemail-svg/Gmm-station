import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyUnitWebhook } from '../src/unit-external-bank.js';

test('Unit webhook verifies documented HMAC-SHA1 base64 signature over exact raw body', () => {
  const raw = Buffer.from(JSON.stringify({ data: [{ id: 'evt-1', type: 'depositAccount.created' }] }));
  const secret = 'unit-test-secret';
  const signature = createHmac('sha1', secret).update(raw).digest('base64');
  const events = verifyUnitWebhook({ rawBody: raw, signature, secret });
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 'evt-1');
});

test('Unit webhook rejects invalid signatures', () => {
  const raw = Buffer.from(JSON.stringify({ data: [{ id: 'evt-1', type: 'depositAccount.created' }] }));
  assert.throws(() => verifyUnitWebhook({ rawBody: raw, signature: 'invalid', secret: 'unit-test-secret' }), /UNIT_WEBHOOK_SIGNATURE_INVALID/);
});

test('Unit webhook accepts Unit JSON:API event batches and validates each event', () => {
  const raw = Buffer.from(JSON.stringify({ data: [
    { id: 'evt-1', type: 'customer.created' },
    { id: 'evt-2', type: 'depositAccount.updated' }
  ] }));
  const secret = 'unit-test-secret';
  const signature = createHmac('sha1', secret).update(raw).digest('base64');
  assert.deepEqual(verifyUnitWebhook({ rawBody: raw, signature, secret }).map(e => e.id), ['evt-1', 'evt-2']);
});
