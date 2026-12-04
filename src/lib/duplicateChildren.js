// The rules behind Rosters > "Children listed more than once".
//
// A merge folds every copy of one child into ONE record. The database
// (merge_students, migration 20261204a) does the moving and reads every value
// itself; this module only decides what the operator is ASKED and what is
// pre-selected. Pure, so it is tested without a browser.
//
// THE FIELD LIST MUST MATCH c_fields IN merge_students. A field shown here that
// the function does not know is refused ("Unknown field"); a field the function
// knows that is missing here is silently left at the kept record's value. Both
// lists are pinned by duplicateChildren.test.mjs.

import { gradeLabel } from './grades.js';
import { dismissalSummary } from './dismissal.js';

// One row per question. `key` is the students column the choice is sent under.
// "Going home" is ONE question covering dismissal_method AND aftercare_provider:
// the database keeps them from the same copy, so the screen asks once.
export const MERGE_FIELDS = [
  { key: 'first_name', label: 'First name' },
  { key: 'last_name', label: 'Last name' },
  { key: 'birthdate', label: 'Birth date', kind: 'date' },
  { key: 'grade', label: 'Grade', kind: 'grade' },
  { key: 'pronouns', label: 'Pronouns' },
  { key: 'program_location_id', label: 'School', kind: 'site' },
  { key: 'homeroom_teacher', label: 'Homeroom teacher' },
  { key: 'school_records_name', label: 'Name on school records' },
  { key: 'dismissal_method', label: 'Going home', kind: 'dismissal', also: ['aftercare_provider'] },
  { key: 'allergies', label: 'Allergies', both: true },
  { key: 'medical_conditions', label: 'Medical conditions', both: true },
  { key: 'medications_at_program', label: 'Medications at the program', both: true },
  { key: 'epipen_required', label: 'Needs an EpiPen', kind: 'bool' },
  { key: 'dietary_restrictions', label: 'Dietary needs', both: true },
  { key: 'medical_notes', label: 'Medical notes', both: true },
  { key: 'special_needs_accommodations', label: 'Accommodations', both: true },
  { key: 'emergency_contact_name', label: 'Emergency contact', also: ['emergency_contact_phone'] },
  { key: 'notes', label: 'Notes', both: true },
  { key: 'photo_url', label: 'Photo', kind: 'photo' },
];

// Every students column the merge can set, in one flat list (for the parity test).
export const MERGE_COLUMNS = MERGE_FIELDS.flatMap((f) => [f.key, ...(f.also ?? [])]);

function blank(v) {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

// The value a row compares on. Text is compared trimmed but CASE-SENSITIVE, so
// "JACK" and "Jack" ARE shown as a choice (the operator sees two spellings) -
// see sameValue - but "Jack " and "Jack" are not.
function raw(field, child) {
  const vals = [field.key, ...(field.also ?? [])].map((k) => child?.[k]);
  return vals.map((v) => (typeof v === 'string' ? v.trim() : v));
}

function sameValue(field, a, b) {
  const x = raw(field, a);
  const y = raw(field, b);
  return x.every((v, i) => {
    const w = y[i];
    if (blank(v) && blank(w)) return true;
    return v === w;
  });
}

function isEmpty(field, child) {
  return raw(field, child).every(blank);
}

// What the operator reads for one copy's answer.
export function displayValue(field, child) {
  if (isEmpty(field, child)) return 'Not given';
  const v = child[field.key];
  switch (field.kind) {
    case 'grade': return gradeLabel(v) ?? 'Not given';
    case 'bool': return v ? 'Yes' : 'No';
    case 'site': return child.school_name || 'A school no longer listed';
    case 'photo': return 'Photo on file';
    case 'dismissal':
      return dismissalSummary({ dismissal_method: v, aftercare_provider: child.aftercare_provider }) ?? 'Not given';
    case 'date': {
      const d = new Date(`${v}T00:00:00`);
      return Number.isNaN(d.getTime()) ? String(v)
        : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    }
    default:
      if (field.key === 'emergency_contact_name') {
        return [child.emergency_contact_name, child.emergency_contact_phone].filter((x) => !blank(x)).join(', ');
      }
      return String(v).trim();
  }
}

// The rows worth asking about: ones where at least two copies disagree.
// A row where one copy is blank and another has a value IS asked - the default
// fills it - because the operator should see that the newer form left it empty.
export function differingFields(children) {
  if (!Array.isArray(children) || children.length < 2) return [];
  return MERGE_FIELDS.filter((f) => children.some((c) => !sameValue(f, c, children[0])));
}

// The record that survives. Its id is the one every class, attendance mark and
// roster ends on, so pick the copy with the most history (fewest things to
// repoint, and the record instructors have been marking), oldest on a tie.
export function pickKeeper(children) {
  const weight = (c) => (c.registrations?.length ?? 0) + (c.attendance_count ?? 0);
  return [...children].sort((a, b) =>
    weight(b) - weight(a)
    || String(a.created_at).localeCompare(String(b.created_at))
    || String(a.id).localeCompare(String(b.id)))[0];
}

// Copies whose answer to this row is different from each other - one option
// each, newest first, so two copies giving the same answer show once.
export function optionsFor(field, children) {
  const newestFirst = [...children].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const out = [];
  for (const c of newestFirst) {
    if (out.some((o) => sameValue(field, o.child, c))) continue;
    out.push({ value: c.id, child: c, label: displayValue(field, c) });
  }
  const filled = out.filter((o) => !isEmpty(field, o.child));
  if (field.both && filled.length > 1) {
    out.push({ value: 'both', label: 'Keep all of these', both: true });
  }
  return out;
}

// Pre-selected answers. Newest non-blank wins: the newest checkout is the
// family's most recent word (grade moves up, homeroom changes). The one
// exception is care text where copies DISAGREE: an allergy written on an old
// form and missing from the new one is still an allergy, so those default to
// "Keep all of these" and the operator has to choose to drop one.
//
// Names are the other exception. Copies of one child differ in a name only by
// how it was typed ("riley", "JACK"), and newest-wins would pick a parent's
// lazy lowercase over the spelling on the first form. Prefer a properly
// capitalised spelling; fall back to newest when none is.
const NAME_KEYS = new Set(['first_name', 'last_name']);
function properlyCased(s) {
  const t = (s ?? '').trim();
  return t !== '' && t !== t.toLowerCase() && t !== t.toUpperCase();
}

export function defaultChoices(children) {
  const choices = {};
  for (const f of differingFields(children)) {
    const opts = optionsFor(f, children);
    const bothOpt = opts.find((o) => o.both);
    if (bothOpt) { choices[f.key] = 'both'; continue; }
    // A yes/no safety flag (Needs an EpiPen): any copy saying Yes wins. An
    // unticked box on a later form is not the family saying "no longer".
    if (f.kind === 'bool') {
      const yes = opts.find((o) => o.child?.[f.key] === true);
      if (yes) { choices[f.key] = yes.value; continue; }
    }
    if (NAME_KEYS.has(f.key)) {
      const cased = opts.find((o) => properlyCased(o.child?.[f.key]));
      if (cased) { choices[f.key] = cased.value; continue; }
    }
    const firstFilled = opts.find((o) => !o.both && !isEmpty(f, o.child));
    choices[f.key] = (firstFilled ?? opts[0]).value;
  }
  return choices;
}

// What is sent to merge_students. A choice of the kept record is the default
// there, so it is dropped; "also" columns are filled in by the database from
// the same copy (dismissal) or sent alongside (emergency phone).
export function choicesPayload(choices, keeperId) {
  const out = {};
  for (const f of MERGE_FIELDS) {
    const v = choices?.[f.key];
    if (v === undefined || v === keeperId) continue;
    out[f.key] = v;
    if (f.key === 'emergency_contact_name') out.emergency_contact_phone = v;
  }
  return out;
}

// A group the merge will refuse: it holds a pair an operator marked "Not the
// same child" and a new copy reopened it, so nobody can tell which copy is
// which child (merge_students raises MG003). Such a group is shown with a
// support note, no Merge and no "Not the same child" (which would also dismiss
// the real duplicate), and is left out of every "N children" count.
export function isMergeable(group) {
  return !group?.has_dismissed_pair;
}
export function mergeableCount(groups) {
  return Array.isArray(groups) ? groups.filter(isMergeable).length : 0;
}

// One registration's state, in the words used everywhere else. 'pending' is an
// UNFINISHED REGISTRATION (see enrollmentSummary.js), never "pending" or
// "checkout": a roster-imported child blocked on photo consent has no checkout.
export function regStatusLabel(r) {
  if (!r) return '';
  if (r.cancelled || r.status === 'cancelled') return 'Cancelled';
  if (r.status === 'waitlist') return 'Waiting list';
  if (r.status === 'pending') return 'Unfinished registration';
  if (r.payment_status === 'refunded') return 'Refunded';
  if (r.status === 'confirmed') return 'Enrolled';
  return r.status ?? '';
}

// The database's refusals carry their own plain sentence (errcode MG001-3).
// Anything else is shown as a generic failure, never as raw SQL. The generic
// line does not promise "nothing changed": a request that timed out may have
// committed, so it sends the operator to the current state instead.
export function mergeErrorMessage(err, action = 'merge') {
  const code = err?.code ?? '';
  if (/^MG00[1-3]$/.test(code) && err?.message) return err.message;
  if (code === '42501') return "You don't have permission to change children's records for this organization.";
  return action === 'dismiss'
    ? "That didn't go through. Refresh the page to see where things stand, then try again."
    : "That didn't go through. Refresh the page to see whether the merge happened before trying again.";
}
