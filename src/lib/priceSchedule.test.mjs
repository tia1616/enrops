// Pins the form's copy of the price-schedule shape rule (the database's is
// price_schedule_steps_valid in migration 20261201a) and the step-on-a-date
// rule (SQL price_schedule_fields).
import {
  scheduleStepsProblem, describeScheduleSteps, describeStayAllDaySteps, scheduleStepOn,
  campLengthKind, autoRuleMatches, autoScheduleFor, scheduleStartsTooLateProblem,
} from './priceSchedule.js';

let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`}`);
}

const summer = [
  { price_cents: 25000, ends_on: '2027-02-21' },
  { price_cents: 26500, ends_on: '2027-04-15' },
  { price_cents: 27500, ends_on: null },
];

check('the doc schedule is valid', scheduleStepsProblem(summer), null);
check('one price is valid (a 4-day week)', scheduleStepsProblem([{ price_cents: 38000, ends_on: null }]), null);
check('no steps', scheduleStepsProblem([]), 'Add a full price.');
check('zero price', scheduleStepsProblem([{ price_cents: 0, ends_on: null }]), 'Enter the full price.');
check('fractional cents', scheduleStepsProblem([{ price_cents: 250.5, ends_on: '2027-02-21' }, { price_cents: 27500, ends_on: null }]), 'Enter a price for step 1.');
check('missing last day', scheduleStepsProblem([{ price_cents: 25000, ends_on: '' }, { price_cents: 27500, ends_on: null }]), 'Pick the last day of step 1.');
check('days go backwards', scheduleStepsProblem([
  { price_cents: 25000, ends_on: '2027-04-15' }, { price_cents: 26500, ends_on: '2027-02-21' }, { price_cents: 27500, ends_on: null },
]), 'Step 2 has to end after step 1.');
check('same day twice', scheduleStepsProblem([
  { price_cents: 25000, ends_on: '2027-02-21' }, { price_cents: 26500, ends_on: '2027-02-21' }, { price_cents: 27500, ends_on: null },
]), 'Step 2 has to end after step 1.');
check('a price that goes down', scheduleStepsProblem([
  { price_cents: 30000, ends_on: '2027-02-21' }, { price_cents: 27500, ends_on: null },
]), 'The full price has to be more than the earlier prices.');
check('a middle step that goes down', scheduleStepsProblem([
  { price_cents: 26500, ends_on: '2027-02-21' }, { price_cents: 25000, ends_on: '2027-04-15' }, { price_cents: 27500, ends_on: null },
]), 'Step 2 has to cost more than step 1.');
check('full price with an end date', scheduleStepsProblem([{ price_cents: 27500, ends_on: '2027-09-01' }]), 'The full price has no end date.');

const withSad = summer.map((s, i) => ({ ...s, stay_all_day_cents: [44900, 46000, 47500][i] }));
check('Stay All Day column: valid', scheduleStepsProblem(withSad), null);
check('Stay All Day column: missing on one step', scheduleStepsProblem(withSad.map((s, i) => (i === 1 ? { ...s, stay_all_day_cents: undefined } : s))), 'Enter a Stay All Day price for step 2.');
check('Stay All Day column: goes down', scheduleStepsProblem(withSad.map((s, i) => (i === 2 ? { ...s, stay_all_day_cents: 40000 } : s))), 'The full Stay All Day price has to be more than the earlier ones.');
check('describe Stay All Day', describeStayAllDaySteps(withSad), 'Stay All Day: $449 through Feb 21 · $460 through Apr 15 · then $475');
check('describe Stay All Day when none', describeStayAllDaySteps(summer), '');
check('describe', describeScheduleSteps(summer), '$250 through Feb 21 · $265 through Apr 15 · then $275');
check('describe one price', describeScheduleSteps([{ price_cents: 38000, ends_on: null }]), '$380');

check('Jan 10 pays the early bird', scheduleStepOn(summer, '2027-01-10').price_cents, 25000);
check('Feb 21 still early bird (last day included)', scheduleStepOn(summer, '2027-02-21').price_cents, 25000);
check('Feb 22 pays the spring price', scheduleStepOn(summer, '2027-02-22').price_cents, 26500);
check('Apr 15 still spring', scheduleStepOn(summer, '2027-04-15').price_cents, 26500);
check('Apr 16 pays full', scheduleStepOn(summer, '2027-04-16').price_cents, 27500);

// Auto-join rule (20261202t): twin of camp_length_kind + the insert trigger.
// Same four cases proven against the trigger on staging 12/2.
check('9-12 is half-day', campLengthKind('9:00 AM', '12:00 PM'), 'half_day');
check('9-3 is full-day', campLengthKind('9:00 AM', '3:00 PM'), 'full_day');
check('4h59 is half-day', campLengthKind('9:00 AM', '1:59 PM'), 'half_day');
check('5h is full-day', campLengthKind('9:00 AM', '2:00 PM'), 'full_day');
check('time input form reads too', campLengthKind('09:00', '12:00'), 'half_day');
check('no times = unknown', campLengthKind('', '12:00 PM'), null);
check('end before start = unknown', campLengthKind('3:00 PM', '9:00 AM'), null);
const halfRule = { id: 'h', auto_term: 'SU27', auto_camp_length: 'half_day' };
const anyRule = { id: 'a', auto_term: 'SU27', auto_camp_length: 'any' };
const week = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
const halfCamp = { term: 'SU27', class_days: week, start_time: '9:00 AM', end_time: '12:00 PM' };
check('half-day week joins', autoRuleMatches(halfRule, halfCamp), true);
check('one-day camp never joins', autoRuleMatches(anyRule, { ...halfCamp, class_days: ['monday'] }), false);
check('full-day skips half rule', autoRuleMatches(halfRule, { ...halfCamp, end_time: '3:00 PM' }), false);
check('other season skips', autoRuleMatches(halfRule, { ...halfCamp, term: 'SP27' }), false);
check('class (no days) skips', autoRuleMatches(anyRule, { ...halfCamp, class_days: null }), false);
check('no rule never matches', autoRuleMatches({ id: 'x' }, halfCamp), false);
check('specific beats any', autoScheduleFor([anyRule, halfRule], halfCamp)?.id, 'h');
check('any catches full-day', autoScheduleFor([anyRule, halfRule], { ...halfCamp, end_time: '3:00 PM' })?.id, 'a');
check('nothing matches = null', autoScheduleFor([halfRule], { ...halfCamp, term: 'FA27' }), null);

// Full price before the first session (20261207c), the form's copy of
// full_price_before_start_problem. The camp that started all this: the summer
// schedule on a Feb 15 camp.
const feb15 = { curriculum: 'Intro to Robotics', status: 'open', first_session_date: '2027-02-15', program_locations: { name: 'Camas Community Center' } };
check('summer steps on a Feb 15 camp name step 1',
  scheduleStartsTooLateProblem(summer, [feb15], 'Half-day 2027 (same as summer)'),
  'Full price has to start before the first session. "Intro to Robotics" at Camas Community Center starts Feb 15, 2027, '
  + 'but price step 1 of the "Half-day 2027 (same as summer)" schedule ($250 through Feb 21, 2027) runs to or past that day. '
  + "Move that step's end date before Feb 15, 2027, or untick that camp.");
const mar22 = { ...feb15, first_session_date: '2027-03-22' };
check('Mar 22 camp: step 2 is the one that runs past',
  /price step 2 .*\$265 through Apr 15, 2027/.test(scheduleStartsTooLateProblem(summer, [mar22], 'S') ?? ''), true);
const camas = [
  { price_cents: 25000, ends_on: '2027-01-17' },
  { price_cents: 26500, ends_on: '2027-01-31' },
  { price_cents: 27500, ends_on: null },
];
check('a fitting schedule is fine', scheduleStartsTooLateProblem(camas, [feb15], 'C'), null);
check('a step ending the day BEFORE is fine',
  scheduleStartsTooLateProblem([{ price_cents: 1, ends_on: '2027-02-14' }, { price_cents: 2, ends_on: null }], [feb15], 'C'), null);
check('a step ending ON the first day is not',
  scheduleStartsTooLateProblem([{ price_cents: 1, ends_on: '2027-02-15' }, { price_cents: 2, ends_on: null }], [feb15], 'C') !== null, true);
check('draft is checked', scheduleStartsTooLateProblem(summer, [{ ...feb15, status: 'draft' }], 'S') !== null, true);
check('cancelled is not', scheduleStartsTooLateProblem(summer, [{ ...feb15, status: 'cancelled' }], 'S'), null);
check('no first date yet is not', scheduleStartsTooLateProblem(summer, [{ ...feb15, first_session_date: null }], 'S'), null);
check('no camps ticked is fine', scheduleStartsTooLateProblem(summer, [], 'S'), null);
// The builder's auto pick skips a schedule the camp would never reach full price on.
const autoSummer = { id: 'sum', auto_term: 'WI27', auto_camp_length: 'any', steps: summer };
const autoCamp = { term: 'WI27', class_days: ['monday', 'tuesday'], start_time: '9:00 AM', end_time: '12:00 PM' };
check('auto pick: no date yet still picks', autoScheduleFor([autoSummer], autoCamp)?.id, 'sum');
check('auto pick: Feb 15 camp skips summer steps', autoScheduleFor([autoSummer], { ...autoCamp, first_session_date: '2027-02-15' }), null);
check('auto pick: July camp keeps it', autoScheduleFor([autoSummer], { ...autoCamp, first_session_date: '2027-07-12' })?.id, 'sum');
check('a camp already over is skipped (reused schedule stays editable)',
  scheduleStartsTooLateProblem(summer, [{ ...feb15, first_session_date: '2026-07-06', end_date: '2026-07-10' }], 'S', '2026-12-07'), null);
check('a camp still running is checked',
  scheduleStartsTooLateProblem(summer, [{ ...feb15, end_date: '2027-02-19' }], 'S', '2026-12-07') !== null, true);
check('summer camp in July is fine', scheduleStartsTooLateProblem(summer, [{ ...feb15, first_session_date: '2027-07-12' }], 'S'), null);

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
