// A SIGNED-IN FAMILY'S SAVED CHILDREN, shaped for the registration wizard.
//
// A family we recognize can confirm their email with a code (2026-12-04; a new
// family, or one who taps Skip, checks out as a guest and sees none of this). Once
// they have, we know who they are and can offer the children already on their
// account instead of making them type everything again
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
// GRADE STARTS EMPTY ON PURPOSE. It is this year's answer, and a record saved last
// spring says "2nd grade" for a child now in 3rd. A pre-filled stale grade would
// pass the grade gate on the wrong grade and print on every roster; an empty one
// is asked again (it is required), which takes two seconds.
//
// HOMEROOM IS SHOWN, NOT BLANKED. It is often optional, and checkout never erases
// a saved answer with a blank one, so a blanked field the family skipped would
// leave last year's teacher on the roster without them ever seeing it. Shown,
// they can see "Ms. Lee" and change it.
//
// Every other field is the saved value, shown so the family can confirm or change
// it. Nulls become '' because the form's inputs are controlled.
//
// `askDismissal`: whether this business's form shows the "how does your child
// leave" question. When it does not, the saved answer is NOT carried: the form has
// no field to show or correct it, and a saved "aftercare" with no program named
// would be refused at checkout with nothing on screen to fix.
export function studentPrefill(saved, { askDismissal = true } = {}) {
  const v = (x) => (x === null || x === undefined ? '' : String(x));
  const dismissal = askDismissal ? v(saved?.dismissal_method) : '';
  return {
    first_name: v(saved?.first_name).trim(),
    last_name: v(saved?.last_name).trim(),
    grade: '',
    homeroom_teacher: v(saved?.homeroom_teacher),
    birthdate: v(saved?.birthdate).slice(0, 10),
    allergies: v(saved?.allergies),
    medical_notes: v(saved?.medical_notes),
    emergency_contact_name: v(saved?.emergency_contact_name),
    emergency_contact_phone: v(saved?.emergency_contact_phone),
    dismissal_method: dismissal,
    aftercare_provider: dismissal ? v(saved?.aftercare_provider) : '',
  };
}

// The child's saved pickup and do-not-release people, in the cart's own shape.
//
// Decided PER LIST. A list with anyone on it is shown as it stands (it is edited
// on the family page, where the whole list is edited as one) and
// create-registration leaves that role untouched. A list with nobody on it is an
// ordinary input, and the server adds what the family types - so a business that
// requires a pickup person can still be answered for a saved child whose record
// only has, say, a guardian.
export function savedContactsForCart(contactRows) {
  const rows = contactRows || [];
  const pick = (role) => rows
    .filter((c) => c?.role === role)
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))
    .map((c) => ({ first_name: c.first_name || '', last_name: c.last_name || '', phone: c.phone || '' }));
  const authorized_pickup = pick('authorized_pickup');
  const do_not_release = pick('do_not_release').map(({ first_name, last_name }) => ({ first_name, last_name }));
  return {
    authorized_pickup,
    do_not_release,
    pickupOnFile: authorized_pickup.length > 0,
    dnrOnFile: do_not_release.length > 0,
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
