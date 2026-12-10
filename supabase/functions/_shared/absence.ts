// absence — telling whoever is teaching that a child will be out (20261210d).
//
// WHO IS TOLD: the confirmed instructors on that class, except that one with a
// confirmed sub that day is replaced by the sub. These are the same people whose
// roster shows the note (private.instructor_attendance_access). A class with no
// instructor on it goes to the business instead, so a report never goes nowhere.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { loadOrgBrand } from './orgBrand.ts';
import { absenceCopy, byInstructor, type Absence, type Assignment, type Sub } from './absenceCopy.ts';
import { sendFamilyPortalEmail, siteUrl } from './otherParent.ts';

/** Email everyone who needs to know. `missed` counts absences somebody who needed the email did not get. */
export async function sendAbsences(admin: SupabaseClient, args: { ids: string[]; absent: boolean; byParentId: string }):
  Promise<{ told: number; missed: number }> {
  const read = async <T>(q: PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> => {
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return (data ?? []) as T[];
  };
  const rows = await read<{
    id: string; organization_id: string; session_date: string; note: string | null;
    registrations: { program_id: string | null; students: { first_name: string; last_name: string } | null;
      programs: { curriculum: string; program_locations: { name: string } | null } | null } | null;
  }>(admin.from('absence_reports').select(
    'id, organization_id, session_date, note, registrations!inner(program_id, students(first_name, last_name), programs(curriculum, program_locations(name)))',
  ).in('id', args.ids));
  const all: Absence[] = rows.filter((r) => r.registrations?.program_id).map((r) => ({
    id: r.id, organizationId: r.organization_id, programId: r.registrations!.program_id!, date: r.session_date,
    child: `${r.registrations!.students?.first_name ?? ''} ${r.registrations!.students?.last_name ?? ''}`.trim() || 'A child',
    className: r.registrations!.programs?.curriculum ?? 'Class',
    site: r.registrations!.programs?.program_locations?.name ?? null, note: r.note,
  }));
  // Unpublished means the offer was never sent (locking in matches sets 'confirmed'
  // before that) and nobody can see the roster, so it goes to the business. A sub
  // teaches their day whatever the regular's own answer is.
  const assignments = await read<Omit<Assignment, 'teaching'> & { status: string }>(
    admin.from('program_assignments').select('id, program_id, instructor_id, status')
      .in('program_id', [...new Set(all.map((a) => a.programId))]).not('status', 'in', '(withdrawn,declined)')
      .not('published_at', 'is', null));
  const subs = assignments.length
    ? await read<Sub>(admin.from('assignment_substitutions').select('parent_assignment_id, sub_instructor_id, date')
      .eq('parent_assignment_type', 'program').in('status', ['confirmed', 'taught'])
      .in('parent_assignment_id', assignments.map((a) => a.id)).in('date', [...new Set(all.map((a) => a.date))]))
    : [];
  const ids = [...new Set([...assignments.map((a) => a.instructor_id), ...subs.map((s) => s.sub_instructor_id)])];
  const people = ids.length
    ? await read<{ id: string; first_name: string; preferred_name: string | null; email: string }>(
      admin.from('instructors').select('id, first_name, preferred_name, email').in('id', ids).eq('is_active', true))
    : [];
  const byId = new Map(people.filter((p) => p.email).map((p) => [p.id, p]));
  // Somebody we cannot email does not count as teaching it.
  const usable = assignments.map((a) => ({ ...a, teaching: a.status === 'confirmed' && byId.has(a.instructor_id) }));
  const parent = await read<{ first_name: string | null; last_name: string | null }>(
    admin.from('parents').select('first_name, last_name').eq('id', args.byParentId));
  const by = `${parent[0]?.first_name ?? ''} ${parent[0]?.last_name ?? ''}`.trim();

  const told = new Set<string>();
  const unsent = new Set<string>(); // anyone left out means the parent should tell them too
  for (const orgId of new Set(all.map((a) => a.organizationId))) {
    const brand = await loadOrgBrand(admin, orgId);
    const slug = (await read<{ slug: string | null }>(admin.from('organizations').select('slug').eq('id', orgId)))[0]?.slug;
    const groups = byInstructor(all.filter((a) => a.organizationId === orgId), usable, subs);
    for (const [who, items] of groups) {
      const p = who ? byId.get(who) : null; // a sub we cannot email falls to the business
      const to = p?.email ?? brand.tenant_alert_email;
      if (!to) { items.forEach((i) => unsent.add(i.id)); continue; }
      const r = await sendFamilyPortalEmail(admin, brand, {
        to, firstName: p ? p.preferred_name || p.first_name : '',
        copy: absenceCopy({ absent: args.absent, by, items, forOffice: !p }),
        url: p ? `${siteUrl()}/${slug}/instructor` : `${siteUrl()}/admin/rosters`,
        source: args.absent ? 'absence_reported' : 'absence_withdrawn',
        contextKey: `absence:${items[0].id}:${who ?? 'office'}:${Date.now()}`, footer: false,
      });
      items.forEach((i) => (r.ok ? told : unsent).add(i.id));
    }
  }
  return { told: told.size, missed: args.ids.filter((id) => unsent.has(id) || !told.has(id)).length };
}
