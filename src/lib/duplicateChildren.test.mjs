// Pins the merge screen's rules. Repo convention: plain node script with a
// pass/fail counter, run by scripts/run-src-tests.mjs.
//
// The point of the first two blocks: the screen's field list and the database
// function's allow-list are two spellings of one fact. If they drift, a field
// is either refused at merge time or silently never asked about. Read the
// migration and compare, so the drift fails here and not on a family's record.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  MERGE_FIELDS, MERGE_COLUMNS, differingFields, pickKeeper, optionsFor,
  defaultChoices, choicesPayload, mergeErrorMessage, displayValue, regStatusLabel,
  isMergeable, mergeableCount,
} from './duplicateChildren.js';

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; } else { fail++; console.error('FAIL:', msg); } }
function eq(a, b, msg) { ok(JSON.stringify(a) === JSON.stringify(b), `${msg}\n  got:  ${JSON.stringify(a)}\n  want: ${JSON.stringify(b)}`); }

// ---- parity with merge_students -------------------------------------------
const here = dirname(fileURLToPath(import.meta.url));
const migDir = join(here, '..', '..', 'supabase', 'migrations');
const mig = readdirSync(migDir).filter((f) => f.includes('merge_duplicate_children')).sort().pop();
const sql = readFileSync(join(migDir, mig), 'utf8');
function sqlArray(name) {
  const m = sql.match(new RegExp(`${name} constant text\\[\\] := array\\[([\\s\\S]*?)\\];`));
  return m ? [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]).sort() : null;
}
eq([...MERGE_COLUMNS].sort(), sqlArray('c_fields'), 'screen columns == merge_students c_fields');
eq(MERGE_FIELDS.filter((f) => f.both).map((f) => f.key).sort(), sqlArray('c_both_ok'),
  '"Keep all of these" fields == merge_students c_both_ok');
// 20261207a: a merge clears the kept record's "added by a guest" mark when any
// copy was not guest-added. Without it, a marked child is duplicated every term.
ok(/set added_by_guest_checkout = false[\s\S]*?not s\.added_by_guest_checkout/.test(sql),
  'latest merge_students clears the guest mark when a copy is not guest-added');
// 20261207b: a merge moves the automation send log's keys to the kept record,
// or the cron re-sends birthdays, welcomes and recaps to a merged child.
ok(/update automation_run_recipients r\s+set context_key = replace\(r\.context_key, v_merged_id::text, p_keep_id::text\)/.test(sql),
  'latest merge_students moves send-log keys to the kept record');

// ---- fixtures ---------------------------------------------------------------
const older = {
  id: 'a', created_at: '2026-07-12T10:00:00Z', first_name: 'JACK', last_name: 'Vorster',
  grade: 3, allergies: 'peanuts', dismissal_method: 'aftercare', aftercare_provider: 'Champions',
  registrations: [{ id: 'r1' }], attendance_count: 4, epipen_required: false,
};
const newer = {
  id: 'b', created_at: '2026-11-01T10:00:00Z', first_name: 'Jack', last_name: 'Vorster ',
  grade: 4, allergies: '', dismissal_method: 'walks_or_bikes_home', aftercare_provider: null,
  registrations: [{ id: 'r2' }], attendance_count: 0, epipen_required: false,
};

// ---- which rows are asked --------------------------------------------------
const diff = differingFields([older, newer]).map((f) => f.key);
ok(diff.includes('first_name'), 'case-only name difference is shown as a choice');
ok(!diff.includes('last_name'), 'trailing space alone is not a difference');
ok(diff.includes('grade'), 'grade difference asked');
ok(diff.includes('allergies'), 'one copy blank, other filled: still asked');
ok(diff.includes('dismissal_method'), 'going home asked');
ok(!diff.includes('epipen_required'), 'identical answers not asked');
eq(differingFields([older]), [], 'one copy = nothing to ask');

// ---- keeper -----------------------------------------------------------------
eq(pickKeeper([newer, older]).id, 'a', 'keeper = most history (classes + attendance)');
eq(pickKeeper([{ ...newer, attendance_count: 0 }, { ...older, attendance_count: 0, registrations: [{}] }]).id, 'a',
  'tie on history -> oldest');

// ---- defaults ---------------------------------------------------------------
const d = defaultChoices([older, newer]);
eq(d.grade, 'b', 'grade defaults to the newest copy');
eq(d.allergies, 'a', 'newest is blank -> the copy that has an answer');
eq(d.dismissal_method, 'b', 'going home defaults to the newest');
eq(d.first_name, 'b', '"Jack" (newer) beats "JACK"');
eq(defaultChoices([{ ...older, first_name: 'Riley' }, { ...newer, first_name: 'riley' }]).first_name, 'a',
  'properly capitalised older name beats a lowercase newer one');
eq(defaultChoices([{ ...older, first_name: 'RILEY' }, { ...newer, first_name: 'riley' }]).first_name, 'b',
  'no properly capitalised spelling -> newest');
const d2 = defaultChoices([older, { ...newer, allergies: 'bees' }]);
eq(d2.allergies, 'both', 'two DIFFERENT allergy answers default to keep all');
eq(defaultChoices([{ ...older, epipen_required: true }, { ...newer, epipen_required: false }]).epipen_required, 'a',
  'an older EpiPen Yes beats a newer unticked No');
eq(defaultChoices([{ ...older, epipen_required: false }, { ...newer, epipen_required: true }]).epipen_required, 'b',
  'a newer EpiPen Yes is kept');
const opts = optionsFor(MERGE_FIELDS.find((f) => f.key === 'grade'), [older, newer, { ...newer, id: 'c', created_at: '2026-10-01' }]);
eq(opts.length, 2, 'two copies with the same answer show as one option');
ok(!optionsFor(MERGE_FIELDS.find((f) => f.key === 'grade'), [older, newer]).some((o) => o.both),
  'no "keep all" on a non-text field');

// ---- payload ----------------------------------------------------------------
eq(choicesPayload({ grade: 'b', allergies: 'a', first_name: 'a' }, 'a'), { grade: 'b' },
  'choices equal to the kept record are not sent');
eq(choicesPayload({ emergency_contact_name: 'b' }, 'a'), { emergency_contact_name: 'b', emergency_contact_phone: 'b' },
  'emergency name and phone travel together');
ok(!('aftercare_provider' in choicesPayload({ dismissal_method: 'b' }, 'a')),
  'aftercare is not sent separately (the database pairs it with going home)');

// ---- display ----------------------------------------------------------------
const goingHome = MERGE_FIELDS.find((f) => f.key === 'dismissal_method');
ok(/Champions/.test(displayValue(goingHome, older)), 'going home shows the aftercare program');
eq(displayValue(MERGE_FIELDS.find((f) => f.key === 'allergies'), newer), 'Not given', 'blank reads "Not given"');
eq(displayValue(MERGE_FIELDS.find((f) => f.key === 'grade'), { grade: 0 }), 'K', 'grade 0 reads K');

// ---- registration state -----------------------------------------------------
eq(regStatusLabel({ status: 'pending' }), 'Unfinished registration', 'pending reads as unfinished registration');
ok(!/pending|checkout/i.test(regStatusLabel({ status: 'pending' })), 'never says pending or checkout');
eq(regStatusLabel({ status: 'confirmed', cancelled: true }), 'Cancelled', 'cancelled_at wins over status');
eq(regStatusLabel({ status: 'confirmed', payment_status: 'refunded' }), 'Refunded', 'refunded shown');
eq(regStatusLabel({ status: 'confirmed', payment_status: 'paid' }), 'Enrolled', 'confirmed = enrolled');

// ---- errors -----------------------------------------------------------------
eq(mergeErrorMessage({ code: 'MG003', message: 'One copy lists a person...' }), 'One copy lists a person...',
  'database refusals pass through as written');
ok(!/syntax|relation|column/i.test(mergeErrorMessage({ code: '42703', message: 'column x does not exist' })),
  'unknown errors never show raw SQL');
ok(!/merge/i.test(mergeErrorMessage({ code: 'XX000' }, 'dismiss')), 'a failed "Not the same child" does not talk about merging');
ok(!/nothing was changed/i.test(mergeErrorMessage({ code: 'XX000' })), 'generic error never promises nothing changed');

// ---- groups the merge refuses ---------------------------------------------
ok(isMergeable({ has_dismissed_pair: false }) && isMergeable({}), 'ordinary group is mergeable');
ok(!isMergeable({ has_dismissed_pair: true }), 'a reopened "Not the same child" group is not');
eq(mergeableCount([{}, { has_dismissed_pair: true }, { has_dismissed_pair: false }]), 2,
  'counts leave out groups the merge would refuse');
eq(mergeableCount(null), 0, 'no list = 0');

console.log(`duplicateChildren: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
