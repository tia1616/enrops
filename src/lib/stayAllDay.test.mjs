// Pins src/lib/stayAllDay.js: which pair a camp is in, when the offer is
// withheld (a camp full or not on sale), the "both camps" age label, and what
// rosters say for each half of a Stay All Day booking.
import { pairForProgram, stayAllDayItem, bothFitLabel, stayAllDayRole } from './stayAllDay.js';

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

const reg = (programId) => ({
  program_id: programId,
  program_pair_id: 'pair',
  program_pair: { am_program_id: 'am', pm_program_id: 'pm', am: { curriculum: 'Robotics' }, pm: { curriculum: 'Game Makers' } },
});
check('morning roster: stays for the afternoon', stayAllDayRole(reg('am'))?.dismissal, 'Stays for the afternoon camp (Game Makers)');
check('morning roster: handoff name', stayAllDayRole(reg('am'))?.handoffName, 'Stay All Day: Game Makers');
check('afternoon roster: arrives from the morning', stayAllDayRole(reg('pm'))?.arrival, 'Comes from the morning camp (Robotics)');
check('afternoon roster: goes home as usual', stayAllDayRole(reg('pm'))?.dismissal, null);
check('ordinary registration: nothing', stayAllDayRole({ program_id: 'am', program_pair_id: null }), null);

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
