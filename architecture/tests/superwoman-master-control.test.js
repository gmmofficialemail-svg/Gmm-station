import test from 'node:test';
import assert from 'node:assert/strict';
import { SuperwomanMasterControl } from '../src/superwoman-master-control.js';

test('master control coordinates authorization, ledger, external movement, settlement and recovery dependencies', async () => {
  const calls=[];
  const gmm={
    createTransfer:async x=>(calls.push(['authorize-and-create',x]),{id:'t1',state:'created'}),
    executeTransfer:async id=>(calls.push(['external-dispatch',id]),{id,state:'submitted'}),
    reconcileTransfer:async id=>(calls.push(['provider-reconcile',id]),{id,state:'processing'}),
    getTransfer:async id=>({id,ownerId:'owner'}),
    applyVerifiedTransferEvidence:async(id,e)=>({id,e}),
  };
  const ledger={balance:async id=>({accountId:id,availableMinor:900})};
  const authorizationPolicy={authorize:async()=>({approved:true})};
  const ownership={}; const sponsorship={}; const accountDirectory={};
  const accountInfrastructure={ listOwnerAccounts:async()=>[], openOwnerAccount:async()=>({id:'a1'}), getOwnerAccount:async()=>({id:'a1'}) };
  const capabilityArchitecture={inspect:()=>({architecture:'GMM_INTERNAL_INCREASE_CAPABILITIES'})};
  const reconciliation={run:async range=>(calls.push(['statement-reconciliation',range]),{matchedCount:1,exceptionCount:0})};
  const recoveryWorker={runOnce:async()=>(calls.push(['webhook-recovery']),{eventId:'evt1'})};
  const readiness=async()=>({ready:false,bankingRailAuthorized:false,settlementFeedAvailable:false,detail:'Institution gates are not active.'});
  const control=new SuperwomanMasterControl({gmm,ledger,authorizationPolicy,ownership,sponsorship,accountDirectory,accountInfrastructure,capabilityArchitecture,reconciliation,recoveryWorker,readiness});
  assert.deepEqual(await control.createTransfer({amountMinor:100}),{id:'t1',state:'created'});
  assert.equal((await control.executeTransfer('t1')).state,'submitted');
  assert.equal((await control.reconcileTransfer('t1')).state,'processing');
  assert.equal((await control.getBalance('acct')).availableMinor,900);
  assert.equal((await control.listStations()).length,15);
  assert.equal((await control.inspectCapabilities()).architecture,'GMM_INTERNAL_INCREASE_CAPABILITIES');
  assert.equal((await control.reconcileAccount({from:'2026-12-01',to:'2026-12-02',accountId:'acct'})).matchedCount,1);
  assert.equal((await control.processRecoveryEvent()).eventId,'evt1');
  const unifiedStatus=await control.inspect();
  assert.equal(unifiedStatus.architecture,'GMM_UNIFIED_SUPERWOMAN');
  assert.equal(unifiedStatus.paymentProcessor,'none_gmm_owned');
  assert.equal(unifiedStatus.staticKeyPolicy,'forbidden_workload_identity_required');
  assert.equal(unifiedStatus.externalProviderInCode,false);
  assert.equal(unifiedStatus.capabilityArchitecture.architecture,'GMM_INTERNAL_INCREASE_CAPABILITIES');
  assert.equal(unifiedStatus.externalMoneyMovement,'blocked_direct_delivery_door_not_configured');
  assert.deepEqual(calls.map(x=>x[0]),['authorize-and-create','external-dispatch','provider-reconcile','statement-reconciliation','webhook-recovery']);
});

test('master control rejects incomplete architecture wiring', () => {
  assert.throws(()=>new SuperwomanMasterControl({}),/MASTER_CONTROL_GMM_FACADE_REQUIRED/);
});
