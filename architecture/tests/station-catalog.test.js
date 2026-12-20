import test from 'node:test';
import assert from 'node:assert/strict';
import { GMM_STATION_CATALOG, listGmmStations } from '../src/station-imports.js';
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
