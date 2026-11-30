// Pins the counting in screenCover.js: the page stays pinned, and the update toast
// and Ennie button stay out of the way, until the LAST covering panel closes.
// (Node has no DOM, so pinPage/unpinPage are no-ops here; the count is the rule.)

import { __screenCoverForTest as sc } from './screenCover.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  if (actual === expected) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}\n        got    ${actual}\n        wanted ${expected}`); }
}

eq('nothing open', sc.count(), 0);
sc.acquire();
eq('Message families open', sc.count(), 1);
sc.acquire();
eq('and Ennie on a phone too', sc.count(), 2);
sc.release();
eq('one closes, still covered', sc.count(), 1);
sc.release();
eq('both closed', sc.count(), 0);
sc.release();
eq('an extra release never goes negative', sc.count(), 0);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
