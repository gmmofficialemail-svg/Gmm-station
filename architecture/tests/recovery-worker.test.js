import test from 'node:test';
import assert from 'node:assert/strict';
import { GmmRecoveryWorker } from '../src/recovery-worker.js';

test('recovery worker treats webhook as a wake-up and independently queries provider status', async () => {
  let reconciledId = null;
  let claimed = false;
  const worker = new GmmRecoveryWorker({
    webhookInbox: { processNext: async handler => { claimed = true; return handler({ provider:'institution', providerObjectId:'ach_transfer_123', rawPayload:{ data:{ id:'ach_transfer_123', status:'settled' } } }); } },
    gmm: {
      findTransferByProviderReference: async ref => ({ id:'transfer-1', state:'submitted', providerReference:ref }),
      reconcileTransfer: async id => { reconciledId=id; return { id, state:'processing' }; }
    }
  });
  const result = await worker.runOnce();
  assert.equal(claimed, true);
  assert.equal(reconciledId, 'transfer-1');
  assert.deepEqual(result, { transferId:'transfer-1', state:'processing', reconciled:true });
});

test('recovery worker refuses unmatched provider references and never submits transfers', async () => {
  let submitted = false;
  const worker = new GmmRecoveryWorker({
    webhookInbox: { processNext: async handler => handler({ provider:'institution', providerObjectId:'ach_transfer_unknown', rawPayload:{} }) },
    gmm: {
      findTransferByProviderReference: async () => null,
      reconcileTransfer: async () => { submitted=true; throw new Error('must not be called'); }
    }
  });
  await assert.rejects(() => worker.runOnce(), /RECOVERY_TRANSFER_NOT_FOUND/);
  assert.equal(submitted, false);
});

test('recovery worker interval is bounded and start is idempotent', () => {
  const worker = new GmmRecoveryWorker({ webhookInbox:{ processNext:async()=>null }, gmm:{ findTransferByProviderReference:async()=>null, reconcileTransfer:async()=>null } });
  assert.throws(() => worker.start({ intervalMs:100 }), /INTERVAL_INVALID/);
  assert.equal(worker.start({ intervalMs:1000 }), true);
  assert.equal(worker.start({ intervalMs:1000 }), false);
  worker.stop();
});
