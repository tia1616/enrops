// Pins cartPrograms.childNeedsGrade: an age-based camp asks the birth date, not
// a grade (Jessica 12/2); anything grade-based or unstated keeps asking.
import { childNeedsGrade } from './cartPrograms.js';

let failed = 0;
const check = (n, a, e) => { const ok = a === e; if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${ok ? '' : ` (got ${a})`}`); };
const ageCamp = { id: 'a', age_format: 'age', age_min: 7, age_max: 10, class_days: ['monday'] };
const gradeClass = { id: 'g', age_format: 'grade', grade_min: 2, grade_max: 5 };
const unstated = { id: 'u' };
const kid = (...progs) => ({ items: progs.map((p) => ({ program: p })) });

check('age-based camp only: no grade', childNeedsGrade(kid(ageCamp)), false);
check('Stay All Day of two age camps: no grade', childNeedsGrade({ items: [{ program: ageCamp, isStayAllDay: true, stayAllDay: { am: ageCamp, pm: { ...ageCamp, id: 'p' } } }] }), false);
check('grade-based class: grade', childNeedsGrade(kid(gradeClass)), true);
check('unstated audience: grade (as before)', childNeedsGrade(kid(unstated)), true);
check('age camp + grade class: grade', childNeedsGrade(kid(ageCamp, gradeClass)), true);
check('empty cart: grade (as before)', childNeedsGrade(kid()), true);

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
