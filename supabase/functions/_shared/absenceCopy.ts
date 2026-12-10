// absenceCopy — who is told a child will be out, and what they read. Pure, so
// tests load it without the environment; absence.ts does the reading and sending.

import { formatChildNameList } from './childNameList.ts';

export interface Absence {
  id: string; organizationId: string; programId: string; date: string;
  child: string; className: string; site: string | null; note: string | null;
}
/** `teaching`: accepted the class, so it is theirs unless a sub has the day. */
export interface Assignment { id: string; program_id: string; instructor_id: string; teaching: boolean }
export interface Sub { parent_assignment_id: string; sub_instructor_id: string; date: string }

/** instructor id -> what they need to know. `null` holds the ones nobody teaches. */
export function byInstructor(absences: Absence[], assignments: Assignment[], subs: Sub[]): Map<string | null, Absence[]> {
  const out = new Map<string | null, Absence[]>();
  for (const a of absences) {
    const who = new Set<string>();
    for (const x of assignments.filter((y) => y.program_id === a.programId)) {
      const cover = subs.filter((s) => s.parent_assignment_id === x.id && s.date === a.date);
      if (cover.length) cover.forEach((s) => who.add(s.sub_instructor_id));
      else if (x.teaching) who.add(x.instructor_id);
    }
    for (const k of who.size ? who : [null]) out.set(k, [...(out.get(k) ?? []), a]);
  }
  return out;
}

export function prettyDate(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
}

export function absenceCopy(args: { absent: boolean; by: string; items: Absence[]; forOffice?: boolean }) {
  const { absent, items } = args;
  const kids = formatChildNameList(items.map((i) => i.child));
  const many = new Set(items.map((i) => i.child)).size > 1;
  const dates = [...new Set(items.map((i) => i.date))];
  const when = dates.length === 1 ? ` ${prettyDate(dates[0])}` : '';
  const by = args.by.trim() || 'Their parent';
  const line = (i: Absence) => `${i.child}: ${i.className}${i.site ? ` at ${i.site}` : ''}, ${prettyDate(i.date)}`;
  const notes = absent ? [...new Set(items.map((i) => i.note?.trim()).filter(Boolean))] : [];
  const verb = `${many ? 'are' : 'is'} ${absent ? 'out' : 'coming after all'}`;
  return {
    subject: `${kids} ${verb}${when}`,
    heading: absent ? 'Absence reported' : 'Coming after all',
    paragraphs: [
      absent
        ? `${by} let us know ${kids} won't be in class.`
        : `${by} took back an absence. Please expect ${kids} in class.`,
      ...[...items].sort((a, b) => a.date.localeCompare(b.date)).map(line),
      ...notes.map((n) => `Note from ${by}: ${n}`),
      ...(args.forOffice ? ['We could not email an instructor for this class, so please pass this on.'] : []),
    ],
    button: 'See the roster',
    note: '',
    after: '',
  };
}

