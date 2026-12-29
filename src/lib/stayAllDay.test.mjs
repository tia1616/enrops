// Pins src/lib/stayAllDay.js: which pair a camp is in, when the offer is
// withheld (a camp full or not on sale), the "both camps" age label, and what
// rosters say for each half of a Stay All Day booking.
import { pairForProgram, stayAllDayItem, bothFitLabel, stayAllDayRole, markLiveHalves, stayAllDayAllIn } from './stayAllDay.js';

let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`}`);
}

const am = { id: 'am', curriculum: 'Robotics', age_format: 'age', age_min: 6, age_max: 10, start_time: '9:00 AM', end_time: '12:00 PM' };
const pm = { id: 'pm', curriculum: 'Game Makers', age_format: 'age', age_min: 7, age_max: 12, start_time: '12:30 PM', end_time: '3:30 PM' };
const steps = [{ price_cents: 44900, ends_on: '2027-01-22' }, { price_cents: 47500, ends_on: null }];
const pairs = [{ id: 'pair', am_program_id: 'am', pm_program_id: 'pm', steps }];

check('pair found from the morning camp', pairForProgram(pairs, 'am')?.id, 'pair');
check('pair found from the afternoon camp', pairForProgram(pairs, 'pm')?.id, 'pair');
check('no pair for another camp', pairForProgram(pairs, 'x'), null);

const item = stayAllDayItem(pairs[0], [am, pm]);
check('item books both, morning first', [item.isStayAllDay, item.stayAllDay.am.id, item.stayAllDay.pm.id, item.program.id], [true, 'am', 'pm', 'am']);
check('no offer when a camp is not on sale', stayAllDayItem(pairs[0], [am]), null);
check('no offer when a camp is full', stayAllDayItem(pairs[0], [am, pm], { isFull: (p) => p.id === 'pm' }), null);

check('ages: the overlap of both camps', bothFitLabel(am, pm), 'Ages 7–10');

// A roster row as markLiveHalves leaves it: stay_all_day_live says whether the
// OTHER half is live (the database function decides; covered in SQL).
const reg = (programId, { live = true } = {}) => ({
  id: `reg-${programId}`,
  program_id: programId,
  program_pair_id: 'pair',
  stay_all_day_live: live,
  program_pair: { am_program_id: 'am', pm_program_id: 'pm', am: { curriculum: 'Robotics' }, pm: { curriculum: 'Game Makers' } },
});
check('morning roster: stays for the afternoon', stayAllDayRole(reg('am'))?.dismissal, 'Stays for the afternoon camp (Game Makers)');
check('morning roster: handoff name', stayAllDayRole(reg('am'))?.handoffName, 'Stay All Day: Game Makers');
check('afternoon roster: arrives from the morning', stayAllDayRole(reg('pm'))?.arrival, 'Comes from the morning camp (Robotics)');
check('afternoon roster: goes home as usual', stayAllDayRole(reg('pm'))?.dismissal, null);
check('ordinary registration: nothing', stayAllDayRole({ program_id: 'am', program_pair_id: null }), null);
// THE OTHER HALF MUST STILL BE THERE (safety: never hold a child at noon for a
// camp they're no longer in).
check('other half not live: morning shows normal dismissal', stayAllDayRole(reg('am', { live: false })), null);
check('other half not live: afternoon shows nothing', stayAllDayRole(reg('pm', { live: false })), null);
check('never asked (no stay_all_day_live): falls back safely', stayAllDayRole({ ...reg('am'), stay_all_day_live: undefined }), null);
check('half moved to a camp outside the pair: nothing', stayAllDayRole({ ...reg('am'), program_id: 'elsewhere' }), null);

// markLiveHalves: asks once, marks only paired rows, and an error marks nothing.
const fake = (resp) => ({ rpc: async (name, args) => { fake.calls.push([name, args]); return resp; } });
fake.calls = [];
const rows = [{ id: 'a', program_pair_id: 'pair' }, { id: 'b', program_pair_id: 'pair' }, { id: 'c', program_pair_id: null }];
const marked = await markLiveHalves(fake({ data: ['a'], error: null }), rows);
check('marks the live half', marked.map((r) => r.stay_all_day_live), [true, false, undefined]);
check('asks only about paired rows', fake.calls[0][1].p_registration_ids, ['a', 'b']);
const failed2 = await markLiveHalves(fake({ data: null, error: { message: 'x' } }), rows);
check('an error marks nothing (safe side)', failed2.map((r) => r.stay_all_day_live), [undefined, undefined, undefined]);

// The total both screens quote. Two registrations, so two fees: one fee on the
// combined price would hit the cap once and quote less than checkout charges.
const offer = { leg_cents: [22450, 22450], am_alone_cents: 25000, pm_alone_cents: 25000 };
const feeCfg = { fee_pass_through: true, platform_fee_card_pct: 0.03, platform_fee_floor_cents: 199, platform_fee_cap_cents: 799 };
check('a fee on each half, and on each camp alone', stayAllDayAllIn(offer, feeCfg),
  { all_in_cents: 44900 + 2 * 674, separate_cents: 50000 + 2 * 750, saving_cents: 51500 - 46248 });
check('no fee settings yet: the plain prices', stayAllDayAllIn(offer, null), { all_in_cents: 44900, separate_cents: 50000, saving_cents: 5100 });
check('a pair that saves nothing never shows a negative saving',
  stayAllDayAllIn({ ...offer, am_alone_cents: 20000, pm_alone_cents: 20000 }, null).saving_cents, 0);

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
