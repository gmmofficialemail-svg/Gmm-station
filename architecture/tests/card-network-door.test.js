import test from 'node:test'; import assert from 'node:assert/strict';
import { createCardNetworkDoor, CARD_NETWORK_APPLICATION_CHECKLIST, parseCardNetworkConfig } from '../src/card-network-door.js';
test('card network door fail-closed; env sponsor/BIN JSON is not evidence', async () => {
  const env = { GMM_CARD_NETWORK_JSON: JSON.stringify({
    sponsor_bank: 'x', bin: '41234567',
    approval_reference: 'y', network: 'visa' }) };
  assert.equal(parseCardNetworkConfig(env), null);
  const door = createCardNetworkDoor(env);
  assert.equal(door.status().network_door, 'closed_pending_visa_decision');
  assert.equal(door.status().visa_application_status, 'waiting_decision');
  assert.equal(door.status().slot_count, 4);
  assert.equal(door.status().per_card_balance_minor, null);
  assert.equal(door.status().sponsor_credit_limit_status, 'NOT_ACTIVE');
  assert.equal(door.status().google_pay, 'not_available');
  await assert.rejects(() => door.authorize(), /GMM_CARD_NETWORK_DOOR_CLOSED/);
  await assert.rejects(() => door.clearing(), /GMM_CARD_NETWORK_DOOR_CLOSED/);
  await assert.rejects(() => door.tokenize(), /GMM_CARD_NETWORK_DOOR_CLOSED/);
  assert.equal((await door.settlementEvidence()).verified, false);
  assert.ok(CARD_NETWORK_APPLICATION_CHECKLIST.length >= 8);
});
