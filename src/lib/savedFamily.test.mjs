// Pins how a signed-in family's saved children are offered at checkout.
// Repo convention: plain node script with a pass/fail counter, run by
// scripts/run-src-tests.mjs.
import { normName, pickSavedChildren, studentPrefill, savedContactsForCart, matchingSavedChild } from './savedFamily.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}\n  expected ${e}\n  actual   ${a}`); }
}

eq('normName trims, collapses, lowercases', normName('  Molly   Ann '), 'molly ann');
eq('normName of null is empty', normName(null), '');

// Duplicates collapse to one child; the enrolled record wins over a newer abandoned one.
const rows = [
  { id: 'a', first_name: 'Molly ', last_name: 'Smith', created_at: '2026-09-01', registrations: [{ status: 'confirmed' }] },
  { id: 'b', first_name: 'molly', last_name: 'smith', created_at: '2026-11-20', registrations: [{ status: 'pending' }] },
  { id: 'c', first_name: 'Ben', last_name: 'Smith', created_at: '2026-08-01', registrations: [] },
  { id: 'd', first_name: 'Ben', last_name: 'Smith', created_at: '2026-10-01', registrations: [] },
  { id: 'e', first_name: '', last_name: 'Smith', created_at: '2026-10-01', registrations: [] },
];
eq('one entry per child, enrolled record preferred, newest otherwise, nameless dropped, sorted',
  pickSavedChildren(rows).map((r) => r.id), ['d', 'a']);
eq('empty input', pickSavedChildren(null), []);

// Grade is never pre-filled from last year; homeroom is shown so it can be changed.
const pre = studentPrefill({
  first_name: ' Molly ', last_name: 'Smith', grade: 2, homeroom_teacher: 'Ms. Lee',
  birthdate: '2018-04-02T00:00:00', allergies: null, medical_notes: 'asthma',
  emergency_contact_name: 'Gran', emergency_contact_phone: '555', dismissal_method: 'aftercare', aftercare_provider: 'Club K',
});
eq('grade starts empty', pre.grade, '');
eq('homeroom is shown so a stale one can be seen and changed', pre.homeroom_teacher, 'Ms. Lee');
eq('blank prefill (someone new) has an empty homeroom', studentPrefill({}).homeroom_teacher, '');
eq('names trimmed', [pre.first_name, pre.last_name], ['Molly', 'Smith']);
eq('birthdate date-only', pre.birthdate, '2018-04-02');
eq('null becomes empty string', pre.allergies, '');
eq('care fields carried', [pre.medical_notes, pre.dismissal_method, pre.aftercare_provider], ['asthma', 'aftercare', 'Club K']);

const contacts = savedContactsForCart([
  { role: 'authorized_pickup', first_name: 'Jo', last_name: 'Ray', phone: '1', sort_order: 1 },
  { role: 'authorized_pickup', first_name: 'Al', last_name: 'Ray', phone: '2', sort_order: 0 },
  { role: 'do_not_release', first_name: 'X', last_name: 'Y', phone: '9', sort_order: 0 },
  { role: 'guardian', first_name: 'G', last_name: 'H', sort_order: 0 },
]);
eq('pickup in saved order', contacts.authorized_pickup.map((c) => c.first_name), ['Al', 'Jo']);
eq('dnr carries no phone', contacts.do_not_release, [{ first_name: 'X', last_name: 'Y' }]);
eq('lists are on file per role', [contacts.pickupOnFile, contacts.dnrOnFile], [true, true]);
const guardianOnly = savedContactsForCart([{ role: 'guardian', first_name: 'G' }]);
eq('a guardian alone leaves both lists open to fill in', [guardianOnly.pickupOnFile, guardianOnly.dnrOnFile], [false, false]);
eq('nothing saved is not on file', savedContactsForCart([]).pickupOnFile, false);

// The dismissal answer is carried only when the form asks it.
const aft = { first_name: 'A', last_name: 'B', dismissal_method: 'aftercare', aftercare_provider: null };
eq('asked: carried as saved', studentPrefill(aft).dismissal_method, 'aftercare');
eq('not asked: not carried, so checkout cannot refuse an answer nobody can see',
  [studentPrefill(aft, { askDismissal: false }).dismissal_method, studentPrefill(aft, { askDismissal: false }).aftercare_provider], ['', '']);

const saved = pickSavedChildren(rows);
eq('typed name matches a saved child', matchingSavedChild({ first_name: 'MOLLY', last_name: ' smith' }, saved)?.id, 'a');
eq('no match', matchingSavedChild({ first_name: 'Molly', last_name: 'Jones' }, saved), null);
eq('blank name never matches', matchingSavedChild({ first_name: '', last_name: '' }, saved), null);

console.log(`\nsavedFamily: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
