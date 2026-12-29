// Pins the camp list's filters and its one-card-per-week grouping.
// Repo convention: plain node script with a pass/fail counter, run by
// scripts/run-src-tests.mjs.
import {
  mondayOf, campWeeks, seasonFromParam, campsInSeason, seasonTerm, campFitsAge,
  filterCamps, campFilterOptions, dayPart, groupCampWeeks, NO_FILTERS, usableFilters,
} from './campFinder.js';
import { groupCampsByArea } from './campAreas.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}\n  expected: ${e}\n  actual:   ${a}`); }
}

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
const camp = (id, site, area, first, end, start, stop, lo, hi, more = {}) => ({
  id, program_location_id: site, program_locations: { name: `Site ${site}`, area },
  first_session_date: first, end_date: end, start_time: start, end_time: stop,
  age_format: 'age', age_min: lo, age_max: hi, class_days: WEEKDAYS, curriculum: id, ...more,
});
const ids = (list) => list.map((c) => c.id);

// Shaped like J2S's summer 2027 on prod.
const overlookPm = camp('overlook-pm', 'O', 'Portland', '2027-06-14', '2027-06-18', '12:30 PM', '3:30 PM', 7, 12);
const overlookAm = camp('overlook-am', 'O', 'Portland', '2027-06-14', '2027-06-18', '9:00 AM', '12:00 PM', 6, 10);
const tysonAm = camp('tyson-am', 'T', 'Hillsboro', '2027-06-14', '2027-06-17', '9:00 AM', '12:00 PM', 6, 10);
const catlin = camp('catlin', 'C', 'Portland', '2027-07-06', '2027-07-09', '9:00 AM', '3:00 PM', 10, 12);
const winter = camp('winter', 'V', 'Vancouver', '2027-02-15', '2027-02-19', '9:00 AM', '12:00 PM', 6, 10);
const all = [overlookPm, overlookAm, tysonAm, catlin, winter];

// --- weeks ------------------------------------------------------------------
eq('a Monday is its own week', mondayOf('2027-06-14'), '2027-06-14');
eq('a Tuesday start belongs to that Monday', mondayOf('2027-07-06'), '2027-07-05');
eq('a Sunday belongs to the week before it', mondayOf('2027-06-20'), '2027-06-14');
eq('across a year end', mondayOf('2027-01-01'), '2026-12-28');
eq('no date, no week', [mondayOf(null), mondayOf('soon')], ['', '']);
eq('a two-week camp is in both weeks',
  campWeeks({ first_session_date: '2027-06-14', end_date: '2027-06-25' }), ['2027-06-14', '2027-06-21']);
eq('no end date is one week', campWeeks({ first_session_date: '2027-06-14' }), ['2027-06-14']);
eq('a wild end date stops', campWeeks({ first_session_date: '2027-06-14', end_date: '2099-01-01' }).length, 20);

// --- the summer link --------------------------------------------------------
eq('season from the link', ['summer', ' Summer ', 'SU27', '', null, 'constructor'].map(seasonFromParam),
  ['Summer', 'Summer', '', '', '', '']);
eq('summer camps only', ids(campsInSeason(all, 'Summer')), ['overlook-pm', 'overlook-am', 'tyson-am', 'catlin']);
eq('no season is every camp', ids(campsInSeason(all, '')), ids(all));
eq('the heading names the year', seasonTerm(all, 'Summer'), 'SU27');
eq('no fall camps: no year to claim', seasonTerm(all, 'Fall'), null);

// --- age --------------------------------------------------------------------
eq('ages are inclusive at both ends', [5, 6, 10, 11].map((a) => campFitsAge(overlookAm, a)), [false, true, true, false]);
eq('a filter value arrives as text', campFitsAge(overlookAm, '11'), false);
eq('no age chosen fits all', campFitsAge(overlookAm, ''), true);
eq('no ages stated is not hidden', campFitsAge({ age_min: null, age_max: null }, 9), true);
eq('a camp set by grade is not hidden', campFitsAge({ age_format: 'grade', grade_min: 1, grade_max: 5, age_min: 6, age_max: 7 }, 12), true);
eq('open-ended range checks one side', [5, 15].map((a) => campFitsAge({ age_format: 'age', age_min: 6, age_max: null }, a)), [false, true]);

// --- filters together -------------------------------------------------------
eq('no filters', ids(filterCamps(all, NO_FILTERS)), ids(all));
eq('place', ids(filterCamps(all, { ...NO_FILTERS, place: 'Portland' })), ['overlook-pm', 'overlook-am', 'catlin']);
eq('week, by its Monday', ids(filterCamps(all, { ...NO_FILTERS, when: '2027-07-05' })), ['catlin']);
eq('a 4-day and a 5-day week are one week', ids(filterCamps(all, { ...NO_FILTERS, when: '2027-06-14' })), ['overlook-pm', 'overlook-am', 'tyson-am']);
eq('a whole season', ids(filterCamps(all, { ...NO_FILTERS, when: 'WI27' })), ['winter']);
eq('all three', ids(filterCamps(all, { place: 'Portland', when: '2027-06-14', age: '11' })), ['overlook-pm']);

// --- what the filters offer -------------------------------------------------
const opts = campFilterOptions(all);
eq('places, alphabetical', opts.places.map((p) => p.label), ['Hillsboro', 'Portland', 'Vancouver']);
eq('weeks under their season, in date order',
  opts.when.map((s) => [s.term, s.weeks.map((w) => w.label)]),
  [['WI27', ['Week of February 15']], ['SU27', ['Week of June 14', 'Week of July 5']]]);
eq('ages', opts.ages, [6, 7, 8, 9, 10, 11, 12]);
eq('one camp: nothing to filter', campFilterOptions([{ ...winter, age_max: 6 }]), { places: [], when: [], ages: [] });
eq('no camps', campFilterOptions([]), { places: [], when: [], ages: [] });
const noCity = camp('nc', 'N', null, '2027-06-14', '2027-06-18', '9:00 AM', '12:00 PM', 6, 10);
eq('a venue with no city is offered by name', campFilterOptions([noCity, winter]).places.map((p) => p.label), ['Site N', 'Vancouver']);
eq('and that choice finds it', ids(filterCamps([noCity, winter], { ...NO_FILTERS, place: 'site:N' })), ['nc']);
// Every choice offered must find something.
const everyChoice = [
  ...opts.places.map((p) => ({ place: p.value })),
  ...opts.when.flatMap((s) => [{ when: s.term }, ...s.weeks.map((w) => ({ when: w.value }))]),
  ...opts.ages.map((a) => ({ age: String(a) })),
];
eq('no single choice leads to an empty list',
  everyChoice.filter((f) => filterCamps(all, { ...NO_FILTERS, ...f }).length === 0), []);

// An answer the list no longer offers counts as not asked.
const summerOpts = campFilterOptions(campsInSeason(all, 'Summer'));
eq('a winter answer is dropped on the summer list',
  usableFilters({ place: 'Vancouver', when: '2027-02-15', age: '6' }, summerOpts), { place: '', when: '', age: '6' });
eq('answers still on offer are kept',
  usableFilters({ place: 'Portland', when: '2027-06-14', age: '10' }, summerOpts), { place: 'Portland', when: '2027-06-14', age: '10' });
eq('a whole season is an answer only where the list offers it',
  [usableFilters({ ...NO_FILTERS, when: 'SU27' }, opts).when, usableFilters({ ...NO_FILTERS, when: 'SU27' }, summerOpts).when], ['SU27', '']);

// --- the week cards ---------------------------------------------------------
const weeks = groupCampWeeks(all);
eq('one card per site per week, by date, morning first',
  weeks.map((w) => ids(w.camps)), [['winter'], ['overlook-am', 'overlook-pm'], ['tyson-am'], ['catlin']]);
eq('no camp is lost or repeated', weeks.flatMap((w) => ids(w.camps)).sort(), ids(all).sort());
eq('same week, different days: two cards',
  groupCampWeeks([overlookAm, { ...overlookPm, class_days: ['monday', 'wednesday'] }]).length, 2);
eq('weeks sit under their city headings',
  groupCampsByArea(weeks).map((g) => [g.heading, g.items.length]), [['Hillsboro', 1], ['Portland', 2], ['Vancouver', 1]]);
eq('nothing in, nothing out', [groupCampWeeks([]), groupCampWeeks(null)], [[], []]);

// --- morning / afternoon / full day ----------------------------------------
const part = (s, e) => dayPart({ start_time: s, end_time: e });
eq('day parts', [part('9:00 AM', '12:00 PM'), part('12:30 PM', '3:30 PM'), part('12:00 PM', '3:00 PM'), part('9:00 AM', '3:00 PM')],
  ['Morning', 'Afternoon', 'Afternoon', 'Full day']);
eq('24-hour times read the same', part('09:00', '12:00'), 'Morning');
eq('hours that straddle midday claim nothing', part('10:30 AM', '2:00 PM'), '');
eq('missing hours claim nothing', [part(null, null), part('9:00 AM', null)], ['', '']);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
