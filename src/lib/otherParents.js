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
 * Second guardians already on file who could be offered a login. `kidIds` is who
 * they would see: every child, except one whose own second guardian is somebody
 * else (siblings do not always share the same two parents) or whom they already
 * have. kids: [{ id, guardian }], rows: student_parents.
 */
export function suggestParents(kids, rows) {
  const out = new Map();
  for (const { id, guardian: g } of kids || []) {
    const email = key(g?.email);
    if (!g?.first_name || !email || out.has(email)) continue;
    const has = (kid) => (rows || []).some((r) => r.student_id === kid && key(r.invited_email) === email);
    if (has(id)) continue;
    out.set(email, {
      first: g.first_name.trim(), last: String(g.last_name ?? '').trim(), email: String(g.email).trim(),
      kidIds: kids.filter((k) => !has(k.id) && (!key(k.guardian?.email) || key(k.guardian.email) === email)).map((k) => k.id),
    });
  }
  return [...out.values()];
}
