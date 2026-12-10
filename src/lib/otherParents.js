// "Other parent's login" in Settings, worked out per PARENT rather than per
// child: one person, one invite, whichever of the children they share.

const key = (email) => String(email ?? '').trim().toLowerCase();

/** "Mia", "Mia and Leo", "Mia, Leo, and Sam" */
export const nameList = (names) =>
  new Intl.ListFormat('en', { type: 'conjunction' }).format([...new Set(names.filter(Boolean))]);

/** student_parents rows -> one entry per person, oldest first. */
export function groupLogins(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const k = key(r.invited_email);
    const g = by.get(k) ?? { email: r.invited_email, first: r.invited_first_name, last: r.invited_last_name, rows: [] };
    g.rows.push(r);
    by.set(k, g);
  }
  return [...by.values()];
}

/**
 * Second guardians already on file who could be offered a login, with the
 * children to tick for them. A child is left unticked when their own second
 * guardian is somebody else (siblings do not always share the same two parents)
 * or they have a do-not-release list: that is for the parent to tick, not us.
 * Somebody with a login already has their own card, so is not offered again.
 * kids: [{ id, guardian, restricted }], rows: student_parents.
 */
export function suggestParents(kids, rows, myEmail) {
  const out = new Map();
  for (const { guardian: g } of kids || []) {
    const email = key(g?.email);
    if (!g?.first_name || !email || email === key(myEmail) || out.has(email)) continue;
    if ((rows || []).some((r) => key(r.invited_email) === email)) continue;
    const theirs = (k) => {
      if (k.restricted) return false;
      if (key(k.guardian?.email)) return key(k.guardian.email) === email;
      return !k.guardian?.first_name
        || (key(k.guardian.first_name) === key(g.first_name) && key(k.guardian.last_name) === key(g.last_name));
    };
    out.set(email, {
      first: g.first_name.trim(), last: String(g.last_name ?? '').trim(), email: String(g.email).trim(),
      kidIds: kids.filter(theirs).map((k) => k.id),
    });
  }
  return [...out.values()];
}
