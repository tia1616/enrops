// Pins which typing hides the update toast on a page (src/lib/typedWork.js).
import { isWorkTypingTarget as w } from './typedWork.js';

let pass = 0, fail = 0;
function eq(name, actual, expected) {
  if (actual === expected) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}\n        got    ${actual}\n        wanted ${expected}`); }
}

eq('message subject (text input)', w({ tagName: 'INPUT', type: 'text' }), true);
eq('input with no type attribute is text', w({ tagName: 'INPUT' }), true);
eq('email field', w({ tagName: 'INPUT', type: 'email' }), true);
eq('price (number)', w({ tagName: 'INPUT', type: 'number' }), true);
eq('date field', w({ tagName: 'INPUT', type: 'date' }), true);
eq('textarea', w({ tagName: 'TEXTAREA' }), true);
eq('rich editor body', w({ tagName: 'DIV', isContentEditable: true }), true);
eq('dropdown (day / term / site) counts', w({ tagName: 'SELECT' }), true);
eq('roster search box does not count', w({ tagName: 'INPUT', type: 'search' }), false);
eq('tick box does not count', w({ tagName: 'INPUT', type: 'checkbox' }), false);
eq('radio does not count', w({ tagName: 'INPUT', type: 'radio' }), false);
eq('file picker does not count', w({ tagName: 'INPUT', type: 'file' }), false);
eq('plain div does not count', w({ tagName: 'DIV', isContentEditable: false }), false);
eq('nothing', w(null), false);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
