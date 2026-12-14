import test from 'node:test';
import assert from 'node:assert/strict';
import { startGmmBackend } from '../src/server.js';

test('production entrypoint refuses to start without deployment-owned host adapters', async () => {
  await assert.rejects(() => startGmmBackend({ adapters:{} }), /GMM_HOST_ADAPTERS_MISSING/);
  await assert.rejects(() => startGmmBackend({}), /GMM_HOST_ADAPTERS_REQUIRED/);
});
