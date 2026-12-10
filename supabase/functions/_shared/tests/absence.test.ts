// Who is told that a child will be out, and what they are told.
import { assert, assertEquals } from 'https://deno.land/std@0.208.0/assert/mod.ts';
import { absenceCopy, byInstructor, type Absence } from '../absenceCopy.ts';

const ab = (o: Partial<Absence> = {}): Absence => ({
  id: 'a1', organizationId: 'o', programId: 'p', date: '2026-12-21', child: 'Otto Ames',
  className: 'Robotics', site: 'Oak', note: null, ...o,
});
const lead = { id: 'x1', program_id: 'p', instructor_id: 'lead', teaching: true };
const second = { id: 'x2', program_id: 'p', instructor_id: 'second', teaching: true };

Deno.test('every instructor on the class is told', () => {
  assertEquals([...byInstructor([ab()], [lead, second], []).keys()], ['lead', 'second']);
});
Deno.test('a sub that day replaces only the person they cover', () => {
  const subs = [{ parent_assignment_id: 'x1', sub_instructor_id: 'sub', date: '2026-12-21' }];
  assertEquals([...byInstructor([ab()], [lead, second], subs).keys()], ['sub', 'second']);
});
Deno.test('a sub on another day changes nothing', () => {
  const subs = [{ parent_assignment_id: 'x1', sub_instructor_id: 'sub', date: '2026-12-22' }];
  assertEquals([...byInstructor([ab()], [lead], subs).keys()], ['lead']);
});
Deno.test('an instructor on another class is not told; nobody teaching goes to the business', () => {
  assertEquals([...byInstructor([ab()], [{ ...lead, program_id: 'other' }], []).keys()], [null]);
});
Deno.test('an instructor who has not accepted is not told, but a sub for them is', () => {
  const asked = { ...lead, teaching: false };
  const subs = [{ parent_assignment_id: 'x1', sub_instructor_id: 'sub', date: '2026-12-21' }];
  assertEquals([...byInstructor([ab()], [asked], []).keys()], [null]);
  assertEquals([...byInstructor([ab()], [asked], subs).keys()], ['sub']);
});
Deno.test('siblings and days share one email per instructor', () => {
  const g = byInstructor([ab(), ab({ id: 'a2', child: 'Skip Ames' })], [lead], []);
  assertEquals(g.get('lead')!.length, 2);
});
Deno.test('copy: one child, one day', () => {
  const c = absenceCopy({ absent: true, by: 'Nora Ames', items: [ab({ note: 'Dentist' })] });
  assertEquals(c.subject, 'Otto Ames is out Monday, December 21');
  assert(c.paragraphs.includes('Otto Ames: Robotics at Oak, Monday, December 21'));
  assert(c.paragraphs.includes('Note from Nora Ames: Dentist'));
});
Deno.test('copy: two children, taken back, never repeats the old note', () => {
  const c = absenceCopy({ absent: false, by: 'Nora', items: [ab({ note: 'Sick' }), ab({ child: 'Skip Ames', date: '2026-12-22' })] });
  assertEquals(c.subject, 'Otto Ames and Skip Ames are coming after all');
  assert(!c.paragraphs.some((p) => p.includes('Sick')));
});
