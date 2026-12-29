import test from 'node:test';
import assert from 'node:assert/strict';
import { addonSites, siteAddonCamps, setupProblem, dollarsToCents, centsToDollars } from './campAddonSetup.js';

const camp = (id, over = {}) => ({
  id, class_days: ['monday'], status: 'draft', first_session_date: '2027-06-21', end_date: '2027-06-25',
  start_time: '9:00 AM', end_time: '12:00 PM', program_location_id: 's1', program_locations: { name: 'Overlook' }, ...over,
});

test('lists only sites with an upcoming camp booked on enrops', () => {
  const sites = addonSites([
    camp('pm', { start_time: '12:30 PM' }), camp('am'),
    camp('class', { class_days: null, program_location_id: 's2' }),
    camp('emptyDays', { class_days: [], program_location_id: 's2' }),
    camp('closed', { status: 'cancelled', program_location_id: 's3' }),
    camp('past', { end_date: '2026-06-25', first_session_date: '2026-06-21', program_location_id: 's4' }),
    camp('city', { runs_own_registration: true, program_location_id: 's5' }),
    camp('nosite', { program_location_id: null }),
    camp('later', { first_session_date: '2027-07-12', end_date: '2027-07-15' }),
  ], '2026-12-29');
  assert.deepEqual(sites.map((s) => s.id), ['s1']);
  assert.deepEqual(sites[0].camps.map((c) => c.id), ['am', 'pm', 'later']);
  assert.equal(sites[0].weeks, 2, 'a morning and afternoon camp is one week');
});

test('a skipped week stays listed so it can be put back; a camp that never fit does not', () => {
  const site = { camps: [camp('a'), camp('b'), camp('c')] };
  const got = siteAddonCamps(site, 'early_dropoff', [
    { program_id: 'a', kind: 'early_dropoff', enabled: true, week_off: false },
    { program_id: 'b', kind: 'early_dropoff', enabled: false, week_off: true },
    { program_id: 'c', kind: 'early_dropoff', enabled: false, week_off: false },
    { program_id: 'a', kind: 'late_pickup', enabled: true, week_off: false },
  ]);
  assert.deepEqual(got.map((x) => x.camp.id), ['a', 'b']);
});

test('typed time and price', () => {
  assert.match(setupProblem('Late pickup', { time: '', dollars: '5' }), /choose a time/);
  assert.match(setupProblem('Late pickup', { time: '17:30', dollars: 'abc' }), /enter a price/);
  assert.match(setupProblem('Late pickup', { time: '17:30', dollars: '0.50' }), /between \$1/);
  assert.match(setupProblem('Late pickup', { time: '17:30', dollars: '1000.01' }), /between \$1/);
  assert.equal(setupProblem('Late pickup', { time: '17:30', dollars: '$1,000' }), null);
  assert.equal(dollarsToCents('$125'), 12500);
  assert.equal(centsToDollars(3150), '31.50');
});
