// THE AGE GATE, server side (Jessica 11/27: "age check for all age-based camps").
// TWIN of src/lib/grades.js ageFitProblem + ageOnDate - the browser half is the
// courtesy, this is the gate. Silent in exactly the same cases, because a server
// that refuses more than the form warned about stops a family with no
// explanation on screen:
//   - no birthdate, or one that can't be read
//   - the class is not stated in ages (audienceMode: age_format 'age' with ages
//     set, or ages set and no grades)
//   - no age range, or a backwards one (the operator's typo)
// Age is whole years on the class's FIRST DAY, or today when it has none.

export interface AgeFitProgram {
  age_format?: string | null;
  age_min?: number | string | null;
  age_max?: number | string | null;
  grade_min?: number | string | null;
  grade_max?: number | string | null;
  first_session_date?: string | null;
}

const unset = (v: unknown) => v === null || v === undefined || v === '';

export function ageOnDate(birthdate: string | null | undefined, onDate: string): number | null {
  const b = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(birthdate ?? ''));
  const d = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(onDate ?? ''));
  if (!b || !d) return null;
  const [by, bm, bd] = b.slice(1).map(Number);
  const [dy, dm, dd] = d.slice(1).map(Number);
  let age = dy - by;
  if (dm < bm || (dm === bm && dd < bd)) age -= 1;
  return age;
}

function statesAges(p: AgeFitProgram): boolean {
  const hasGrade = !unset(p.grade_min) || !unset(p.grade_max);
  const hasAge = !unset(p.age_min) || !unset(p.age_max);
  if (p.age_format === 'grade' && hasGrade) return false;
  if (p.age_format === 'age' && hasAge) return true;
  if (hasGrade) return false;
  return hasAge;
}

export function ageOutOfRange(p: AgeFitProgram | undefined, birthdate: unknown, todayIso: string): boolean {
  if (!p || unset(birthdate)) return false;
  if (!statesAges(p)) return false;
  const lo = unset(p.age_min) ? null : Number(p.age_min);
  const hi = unset(p.age_max) ? null : Number(p.age_max);
  if (lo !== null && hi !== null && lo > hi) return false;
  const age = ageOnDate(String(birthdate), p.first_session_date || todayIso);
  if (age === null) return false;
  return (lo !== null && age < lo) || (hi !== null && age > hi);
}
