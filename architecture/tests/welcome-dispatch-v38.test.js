import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Role-separation regression tests. Welcome is an interface, not GMM's
// provider, source-of-funds account, or dispatch authority.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

test('GMM is the originating provider; Superwoman authorizes and executes', () => {
  assert.ok(server.includes("name: 'GMM', role: 'originating_provider'"));
  assert.ok(server.includes("provider: 'GMM'"));
  assert.ok(server.includes("authorization_and_execution: 'Superwoman'"));
  assert.ok(server.includes('provider_account_is_source_of_funds: true'));
  assert.ok(server.includes('internal_ledger_is_not_provider_confirmation: true'));
});

test('Welcome is only the external banking and delivery interface', () => {
  assert.ok(server.includes("role: 'external_banking_delivery_interface'"));
  assert.ok(server.includes('holds_gmm_money: false'));
  assert.ok(server.includes('dispatch_authority: false'));
  assert.ok(server.includes('provider_connection_verified: false'));
  assert.ok(server.includes("role: 'external_banking_delivery_interface'"));
  assert.ok(server.includes('gmm_provider_to_superwoman_authorization_to_welcome_interface_to_destination'));
});

test('legacy Welcome-balance dispatch fails closed before mutation', () => {
  const start = server.indexOf('async function handleWelcomeDispatch(req, res)');
  const end = server.indexOf('function ', start + 40);
  assert.ok(start >= 0);
  const handler = server.slice(start, end > start ? end : start + 2500);
  assert.ok(handler.includes("error: 'GMM_PROVIDER_INTERFACE_NOT_CONNECTED'"));
  assert.ok(handler.includes('Nothing reserved, debited, submitted, or moved.'));
  assert.ok(handler.indexOf('return sendJson') < handler.indexOf('const config = v34DispatchConfig()'));
});

test('external capability catalog does not claim provider connection readiness', () => {
  assert.ok(server.includes("direct_missing: ['gmm_provider_adapter_not_connected']"));
  assert.ok(server.includes('provider_connection_verified: false'));
});
