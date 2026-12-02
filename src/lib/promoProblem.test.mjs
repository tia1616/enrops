// Pins promoProblemFor (src/lib/pricing.js): the review screen's copy of the
// checks create-registration makes before charging a code, so a code accepted
// on screen is not refused at Pay - and a cart with no scheduled camp behaves
// exactly as it did before camp price schedules (20261201a).
import { promoProblemFor } from './pricing.js';

let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`}`);
}

const EARLY_MSG = 'Codes start when early-bird pricing ends. Your early-bird price is already your discount.';
// Far-future wait date: discounts held back whatever day this test runs.
const camp = { id: 'camp', price_cents: 26500, early_bird_price_cents: 25000, early_bird_deadline: '2099-02-21', discounts_wait_through: '2099-04-15' };
const cls = { id: 'class', price_cents: 28500, early_bird_price_cents: null, early_bird_deadline: null };
const free = { id: 'free', price_cents: 0, early_bird_price_cents: null, early_bird_deadline: null };
const cart = (...progs) => ({ children: [{ child_index: 0, items: progs.map((p) => ({ program: p, isVip: false })) }], sibling_discount_pct: 10, timezone: 'America/Los_Angeles' });
const code = (extra = {}) => ({ code: 'X', discount_type: 'percent', discount_value: 10, ...extra });

check('no code: no problem', promoProblemFor(cart(camp), null), null);
check('early-step camp only: refused', promoProblemFor(cart(camp), code()), EARLY_MSG);
check('camp + class: fine (lands on the class)', promoProblemFor(cart(camp, cls), code()), null);
check('class only: fine, as before', promoProblemFor(cart(cls), code()), null);
check('free class only: fine, as before (no camp in the way)', promoProblemFor(cart(free), code()), null);
check('camp + free class: refused (nothing to take off)', promoProblemFor(cart(camp, free), code()), EARLY_MSG);
check('scoped to the camp only: refused with the early-bird reason', promoProblemFor(cart(camp, cls), code({ scope_program_ids: ['camp'] })), EARLY_MSG);
check('scoped to something not in the cart', promoProblemFor(cart(cls), code({ scope_program_ids: ['other'] })), "That code doesn't apply to anything in your cart.");
check('scoped to the class: fine', promoProblemFor(cart(camp, cls), code({ scope_program_ids: ['class'] })), null);
check('minimum met only with the camp counted: refused', promoProblemFor(cart(camp, cls), code({ min_subtotal_cents: 40000 })), 'Your cart is below the minimum for that code.');
check('minimum met by the class: fine', promoProblemFor(cart(camp, cls), code({ min_subtotal_cents: 28000 })), null);

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
