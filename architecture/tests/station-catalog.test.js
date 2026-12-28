import test from 'node:test';
import assert from 'node:assert/strict';
import { GMM_STATION_CATALOG, listGmmStations, GMM_WORKER_ARMS,
  listGmmWorkerArms, workerArmCycleState, workerArmsReport,
  decideGmmRevenueRoute, WorkerMoneyInWire, StationImportRegister }
  from '../src/station-imports.js';
import { SuperwomanMasterControl } from '../src/superwoman-master-control.js';
import { createSuperwomanRouteHandler, SUPERWOMAN_ROUTE_PATHS } from '../src/superwoman-routes.js';

const expected = [
  'Free Money', 'Unclaimed Property Station', 'Refund Recovery Station',
  'Rebate Station', 'Cashback Station', 'Rewards Station',
  'Promotional Bonus Station', 'Fee Recovery Station', 'Overpayment Recovery Station',
  'Subscription Credit Station', 'Settlement & Claims Station',
  'Business Incentive Station', 'Public Opportunity Station',
  'Revenue Opportunity Station', 'Reinvestment Station'
];

test('canonical station catalogue preserves all fifteen original names and order', () => {
  assert.deepEqual(GMM_STATION_CATALOG.map(x => x.name), expected);
  assert.deepEqual(GMM_STATION_CATALOG.map(x => x.stationId), Array.from({length:15}, (_,i) => i+1));
  assert.ok(GMM_STATION_CATALOG.every(x => x.configurationStatus === 'not_connected' && x.earningsStatus === 'not_verified'));
});

test('station listing returns detached records and does not expose earnings as cash', () => {
  const rows = listGmmStations();
  rows[0].name = 'tampered';
  assert.equal(listGmmStations()[0].name, 'Free Money');
  assert.equal(GMM_STATION_CATALOG.length, 15);
});

test('authenticated station route returns the canonical directory', async () => {
  const gmm = { createTransfer(){}, executeTransfer(){}, reconcileTransfer(){}, getTransfer(){}, listStations:listGmmStations };
  const handler = createSuperwomanRouteHandler({ gmm, authenticateOwner:async()=>({authenticated:true,ownerId:'owner-1'}) });
  const result = await handler({method:'GET',path:SUPERWOMAN_ROUTE_PATHS.stations});
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.stations.map(x=>x.name), expected);
});

test('station route rejects unauthenticated access', async () => {
  const gmm = { createTransfer(){}, executeTransfer(){}, reconcileTransfer(){}, getTransfer(){}, listStations:listGmmStations };
  const handler = createSuperwomanRouteHandler({ gmm, authenticateOwner:async()=>({authenticated:false}) });
  const result = await handler({method:'GET',path:SUPERWOMAN_ROUTE_PATHS.stations});
  assert.equal(result.status, 401);
});

test('14 worker arms worldwide 90/90, 15 mappings preserved, 1 converted to Welcome', () => {
  assert.equal(GMM_WORKER_ARMS.length, 14);
  assert.equal(listGmmWorkerArms().length, 14);
  assert.ok(GMM_WORKER_ARMS.every(a => a.configurationStatus === 'not_connected'
    && a.earningsStatus === 'not_verified' && a.collectMinutes === 90 && a.restMinutes === 90));
  for (const hour of [0, 3, 7, 12, 18, 23]) {
    const report = workerArmsReport(new Date(Date.UTC(2026, 11, 26, hour, 15)));
    assert.equal(report.workersRemaining, 14);
    assert.equal(report.stationMappingsPreserved, 15);
    assert.equal(report.convertedToWelcome, 1);
    assert.equal(report.convertedStationNameRecorded, false);
    assert.ok(report.collectingNow >= 5 && report.restingNow >= 5);
    assert.equal(report.collectingNow + report.restingNow, 14);
  }
  const cycle = workerArmCycleState('gmm-worker-01', new Date(Date.UTC(2026, 11, 26, 0, 0)));
  assert.equal(cycle.collectsTo, 'gmm');
  assert.equal(cycle.scheduleIsEarningsProof, false);
  assert.throws(() => workerArmCycleState('gmm-worker-15'), /GMM_WORKER_NOT_FOUND/);
});

test('GMM decides river vs Superwoman; no decision invents no route', () => {
  assert.equal(decideGmmRevenueRoute({}).route, null);
  assert.equal(decideGmmRevenueRoute({}).state, 'awaiting_gmm_decision');
  assert.equal(decideGmmRevenueRoute({ decision: 'river' }).destination, 'gmm_river');
  assert.equal(decideGmmRevenueRoute({ decision: 'superwoman' }).destination, 'superwoman');
  assert.throws(() => decideGmmRevenueRoute({ decision: 'venmo' }), /ROUTE_INVALID/);
  assert.throws(() => decideGmmRevenueRoute({ decision: 'river', decidedBy: 'builder' }),
    /MUST_BE_GMM/);
});

test('workers money-in: intake -> Superwoman check -> GMM decision -> ledger sweep, bound evidence only', async () => {
  const sweeps = [];
  const wire = new WorkerMoneyInWire({
    ledgerSweep: async (x) => { sweeps.push(x); return { journalReference: 'journal-test-1' }; },
  });
  const intake = wire.recordIntake({
    workerId: 'gmm-worker-03', amountMinor: 12345, reference: 'rev-1',
    sourceDescription: 'test-only revenue record',
  });
  assert.equal(intake.credited, false);
  assert.equal(wire.recordIntake({
    workerId: 3, amountMinor: 12345, reference: 'rev-1',
  }).intakeId, intake.intakeId);
  assert.throws(() => wire.recordIntake({
    workerId: 3, amountMinor: 1, reference: 'rev-1',
  }), /REFERENCE_CONFLICT/);
  // No bound evidence: check records, credits nothing, sweep does nothing.
  const unchecked = await wire.superwomanBringBackCheck({ intakeId: intake.intakeId });
  assert.equal(unchecked.state, 'checked_awaiting_bound_evidence');
  assert.equal((await wire.sweepToLedger({ intakeId: intake.intakeId })).credited, false);
  assert.equal(sweeps.length, 0);
  // Unbound evidence (wrong amount) also fails.
  const unbound = await wire.superwomanBringBackCheck({
    intakeId: intake.intakeId,
    evidence: { verified: true, evidenceReference: 'ev-x', workerId: 'gmm-worker-03',
      amountMinor: 999, reference: 'rev-1' },
  });
  assert.equal(unbound.credited, false);
  // Bound evidence + GMM river decision + sweep journal = credited.
  const checked = await wire.superwomanBringBackCheck({
    intakeId: intake.intakeId,
    evidence: { verified: true, evidenceReference: 'ev-test-1', workerId: 'gmm-worker-03',
      amountMinor: 12345, reference: 'rev-1' },
  });
  assert.equal(checked.state, 'checked_bound_evidence_awaiting_gmm_decision');
  assert.equal((await wire.sweepToLedger({ intakeId: intake.intakeId })).credited, false);
  wire.gmmDecideRoute({ intakeId: intake.intakeId, decision: 'river' });
  const credited = await wire.sweepToLedger({ intakeId: intake.intakeId });
  assert.equal(credited.credited, true);
  assert.equal(credited.route, 'river');
  assert.equal(credited.journalReference, 'journal-test-1');
  assert.equal(sweeps[0].destination, 'gmm_river');
  const report = wire.report();
  assert.equal(report.creditedInsideGmmMinor, 12345);
  assert.equal(report.riverMinor, 12345);
  assert.equal(report.inventedIncome, false);
});

test('workers money-in: no sweep wired or no journal reference never credits', async () => {
  const wire = new WorkerMoneyInWire();
  const intake = wire.recordIntake({ workerId: 1, amountMinor: 500, reference: 'rev-2' });
  await wire.superwomanBringBackCheck({
    intakeId: intake.intakeId,
    evidence: { verified: true, evidenceReference: 'ev-2', workerId: 'gmm-worker-01',
      amountMinor: 500, reference: 'rev-2' },
  });
  wire.gmmDecideRoute({ intakeId: intake.intakeId, decision: 'superwoman' });
  const held = await wire.sweepToLedger({ intakeId: intake.intakeId });
  assert.equal(held.credited, false);
  assert.deepEqual(held.missing, ['ledger_sweep_interface_not_wired']);
  const noJournal = new WorkerMoneyInWire({ ledgerSweep: async () => ({}) });
  const i2 = noJournal.recordIntake({ workerId: 2, amountMinor: 700, reference: 'rev-3' });
  await noJournal.superwomanBringBackCheck({
    intakeId: i2.intakeId,
    evidence: { verified: true, evidenceReference: 'ev-3', workerId: 'gmm-worker-02',
      amountMinor: 700, reference: 'rev-3' },
  });
  noJournal.gmmDecideRoute({ intakeId: i2.intakeId, decision: 'superwoman' });
  assert.equal((await noJournal.sweepToLedger({ intakeId: i2.intakeId })).state,
    'ledger_sweep_outcome_unknown');
});

test('station import register rejects non-catalogue stations, memorandum only', () => {
  const imports = new StationImportRegister();
  assert.throws(() => imports.record({
    stationId: 'Invented Station', amountMinor: 100, reference: 'x-1',
  }), /STATION_NOT_IN_CATALOG/);
  const entry = imports.record({
    stationId: 15, amountMinor: 100, reference: 'x-2',
  });
  assert.equal(entry.credited, false);
  assert.equal(entry.spendable, false);
  assert.equal(imports.summary().externallyTransferableMinor, 0);
});
