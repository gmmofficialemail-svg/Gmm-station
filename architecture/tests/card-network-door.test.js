import test from 'node:test'; import assert from 'node:assert/strict';
import { createCardNetworkDoor, CARD_NETWORK_APPLICATION_CHECKLIST } from '../src/card-network-door.js';
test('card network door fail-closed without sponsor bank/BIN approval', async () => {
  const door=createCardNetworkDoor({});
  assert.equal(door.status().network_door,'closed_pending_sponsor_bank_bin_approval');
  assert.equal(door.status().google_pay,'not_available');
  await assert.rejects(()=>door.authorize(),/GMM_CARD_NETWORK_DOOR_CLOSED/);
  await assert.rejects(()=>door.tokenize(),/GMM_CARD_NETWORK_DOOR_CLOSED/);
  assert.ok(CARD_NETWORK_APPLICATION_CHECKLIST.length>=8);
});
