// Pins the registration page's class search. Fixtures are shaped like real prod
// rows from 2026-12-11. Run by scripts/run-src-tests.mjs.
import { searchPrograms, searchPlaceLabel, normalizeSearchText } from './programSearch.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}\n  expected: ${e}\n  actual:   ${a}`); }
}

const prog = (id, curriculum, name, area, extra = {}) => ({
  id, curriculum, class_days: null, program_location_id: `loc-${name}`,
  first_session_date: '2027-01-11',
  program_locations: { name, area, district_id: extra.district_id ?? null },
  ...extra,
});
const DISTRICTS = { pps: { name: 'Portland Public Schools' }, camas: { name: 'Camas School District' } };
const ALL = [
  prog('lodge', 'Tiny Coders, Big Robots', 'Camas P&R: Lacamas Lodge', 'Camas'),
  prog('tyson', 'Tiny Coders, Big Robots', 'Hillsboro Tyson Rec Center', 'Hillsboro'),
  prog('ccc', 'Intro to Robotics: Amazing Amusement Park Camp', 'Camas P&R: Camas Community Center', 'Camas',
    { class_days: ['monday', 'tuesday'], district_id: 'camas' }),
  prog('ains', 'LEGO Architects: Wonders of the World', 'Ainsworth', 'Portland', { district_id: 'pps' }),
  prog('astor', 'Pokémon Game Makers: LEGO Game Design', 'Astor School', 'Portland', { district_id: 'pps' }),
  prog('rose', "Kids' Robotics Lab", 'St. Rose School', 'Portland'),
];
const find = (q, list = ALL) => searchPrograms(list, q, DISTRICTS).map((p) => p.id);

// --- the complaint that started this ---
eq('Camas finds the Lodge class AND the camp', find('Camas'), ['ccc', 'lodge']);
eq('tiny coders finds both sites', find('tiny coders'), ['lodge', 'tyson']);
eq('class plus city narrows to one', find('tiny coders camas'), ['lodge']);
eq('lacamas', find('lacamas'), ['lodge']);
eq('parks and rec spells out P&R', find('camas parks and rec'), ['ccc', 'lodge']);

// --- how families type ---
eq('accent not needed', find('pokemon'), ['astor']);
eq('accent typed', find('Pokémon'), ['astor']);
eq('half a word', find('poke'), ['astor']);
eq('punctuation ignored', find('st rose'), ['rose']);
eq('apostrophe ignored', find('kids robotics'), ['rose']);
eq('extra spaces and case', find('  TINY   coders '), ['lodge', 'tyson']);
eq('a longer school name than ours', find('Ainsworth Elementary School'), ['ains']);
eq('a school name that contains School', find('astor school'), ['astor']);
eq('plural finds singular stem', find('legos'), ['ains', 'astor']);
eq('district name', find('portland public'), ['ains', 'astor']);
eq('camp', find('camp'), ['ccc']);
eq('starts-with, not contains', find('osmos'), []);

// --- nothing / too little ---
eq('empty', find(''), []);
eq('one letter', find('c'), []);
eq('only punctuation', find('!!'), []);
eq('no match', find('zebra'), []);
eq('null query', searchPrograms(ALL, null), []);
eq('null list', searchPrograms(null, 'camas'), []);
eq('no district map', searchPrograms(ALL, 'ainsworth').map((p) => p.id), ['ains']);

// --- a result must be openable ---
eq('a class with no location is not offered',
  find('ghost', [{ id: 'g', curriculum: 'Ghost', class_days: null, program_location_id: 'x', program_locations: null }]), []);
eq('a camp with no location still is, it needs no school',
  find('ghost', [{ id: 'g', curriculum: 'Ghost', class_days: ['monday'], program_locations: null }]), ['g']);
eq('the list passed in is not reordered', (() => { const c = [...ALL]; find('robotics', c); return c.map((p) => p.id); })(), ALL.map((p) => p.id));

// --- the place line ---
eq('place and city', searchPlaceLabel(ALL[0]), 'Camas P&R: Lacamas Lodge · Camas');
eq('no city', searchPlaceLabel(prog('a', 'x', 'Forest Hills', null)), 'Forest Hills');
eq('venue named after its city', searchPlaceLabel(prog('a', 'x', 'Camas', 'Camas')), 'Camas');
eq('no location', searchPlaceLabel({ id: 'z' }), '');
eq('normalize', normalizeSearchText("St. Rose's Pokémon"), 'st roses pokemon');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
