// A SIGNED-IN FAMILY'S SAVED CHILDREN, shaped for the registration wizard.
//
// Every checkout confirms its email with a code (2026-12-01), so by the time a
// family reaches "About your student" we know who they are and can offer the
// children already on their account instead of making them type everything again
// - and instead of creating a second record for the same child, which is how prod
// reached 96 duplicate child records.
//
// Pure functions only: Register.jsx loads the rows (RLS limits them to this
// family's own children) and these decide what to show and what to pre-fill.
// Imported by a node test, so nothing here may reach a .jsx module.

// "Molly ", "molly" and "Molly  Ann" are one name. Matches private.norm_person_name
// in the database (lower, trim, collapse inner whitespace).
export function normName(s) {
  return String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function childKey(row) {
  return `${normName(row?.first_name)}|${normName(row?.last_name)}`;
}

function hasConfirmedRegistration(row) {
  return (row?.registrations || []).some((r) => r?.status === 'confirmed');
}

// One entry per real child. Prod already holds duplicates (one child, up to nine
// records), and listing "Molly" three times would make the family guess. When a
// child has several records we offer the one they have actually been enrolled
// on (a confirmed registration), then the newest - so the record the roster and
// the instructors already know is the one that keeps growing. The others stay
// untouched for an operator to merge.
export function pickSavedChildren(rows) {
  const best = new Map();
  for (const row of rows || []) {
    if (!row?.id || !normName(row.first_name)) continue;
    const key = childKey(row);
    const cur = best.get(key);
    if (!cur) { best.set(key, row); continue; }
    const rowConfirmed = hasConfirmedRegistration(row);
    const curConfirmed = hasConfirmedRegistration(cur);
    if (rowConfirmed !== curConfirmed) {
      if (rowConfirmed) best.set(key, row);
      continue;
    }
    if (String(row.created_at ?? '') > String(cur.created_at ?? '')) best.set(key, row);
  }
  return [...best.values()].sort((a, b) =>
    normName(a.first_name).localeCompare(normName(b.first_name)));
}

// What the child form is filled with when the family picks a saved child.
//
// GRADE AND HOMEROOM START EMPTY ON PURPOSE. They are this year's answers, and a
// record saved last spring says "2nd grade, Ms. Lee" for a child now in 3rd. A
// pre-filled stale grade would pass the grade gate on the wrong grade and print on
// every roster; an empty one is asked again, which takes two seconds.
//
// Every other field is the saved value, shown so the family can confirm or change
// it. Nulls become '' because the form's inputs are controlled.
export function studentPrefill(saved) {
  const v = (x) => (x === null || x === undefined ? '' : String(x));
  return {
    first_name: v(saved?.first_name).trim(),
    last_name: v(saved?.last_name).trim(),
    grade: '',
    homeroom_teacher: '',
    birthdate: v(saved?.birthdate).slice(0, 10),
    allergies: v(saved?.allergies),
    medical_notes: v(saved?.medical_notes),
    emergency_contact_name: v(saved?.emergency_contact_name),
    emergency_contact_phone: v(saved?.emergency_contact_phone),
    dismissal_method: v(saved?.dismissal_method),
    aftercare_provider: v(saved?.aftercare_provider),
  };
}

// The child's saved pickup and do-not-release people, in the cart's own shape.
// `onFile` is true when ANY person is saved: the wizard then shows the lists as
// they stand (they are edited on the family page, where the whole list is edited
// as one), and create-registration leaves a child with a saved list untouched.
export function savedContactsForCart(contactRows) {
  const rows = contactRows || [];
  const pick = (role) => rows
    .filter((c) => c?.role === role)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .map((c) => ({ first_name: c.first_name || '', last_name: c.last_name || '', phone: c.phone || '' }));
  return {
    authorized_pickup: pick('authorized_pickup'),
    do_not_release: pick('do_not_release').map(({ first_name, last_name }) => ({ first_name, last_name })),
    onFile: rows.length > 0,
  };
}

// A child the family TYPED whose name matches one already on their account. Used
// only to offer "use her saved details?" - never to link silently, because two
// children can share a name with a cousin on the same account more often than
// one would think, and the family is right there to answer.
export function matchingSavedChild(student, savedChildren) {
  const key = `${normName(student?.first_name)}|${normName(student?.last_name)}`;
  if (key === '|') return null;
  return (savedChildren || []).find((c) => childKey(c) === key) || null;
}
