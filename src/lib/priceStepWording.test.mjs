// Pins how a camp on a price schedule (migration 20261201a) is worded to a
// family. Step 1 is the early bird; a later step ($265 Feb 22 - Apr 15) is the
// price until "Prices go up April 16" (Summer 2027 Camp Model wording). An
// ordinary early bird, with no schedule, keeps exactly its old wording.
import { basePriceForItem, calculateCart, dayAfter } from './pricing.js';

let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`}`);
}

const TZ = 'America/Los_Angeles';
const jan10 = new Date('2027-01-10T20:00:00Z');
const mar1 = new Date('2027-03-01T20:00:00Z');

// How the schedule leaves a summer half-day camp on each date.
const step1 = { id: 'c', price_cents: 26500, early_bird_price_cents: 25000, early_bird_deadline: '2027-02-21', price_schedule_step: 1, price_schedule_full_cents: 27500 };
const step2 = { id: 'c', price_cents: 27500, early_bird_price_cents: 26500, early_bird_deadline: '2027-04-15', price_schedule_step: 2, price_schedule_full_cents: 27500 };
const plain = { id: 'k', price_cents: 28500, early_bird_price_cents: 26000, early_bird_deadline: '2027-02-21' };

const r1 = basePriceForItem({ program: step1, isVip: false, today: jan10, timeZone: TZ });
check('step 1 label', r1.label, 'Early bird (through February 21)');
check('step 1 card note', r1.price_note, 'Early-bird pricing ends February 21');
check('step 1 price', r1.base_cents, 25000);
check('step 1 crossed-out price is the full price, as emails quote', r1.standard_cents, 27500);

const r2 = basePriceForItem({ program: step2, isVip: false, today: mar1, timeZone: TZ });
check('step 2 label', r2.label, 'Price through April 15');
check('step 2 card note', r2.price_note, 'Prices go up April 16');
check('step 2 price', r2.base_cents, 26500);
check('step 2 is a later step', r2.is_later_step, true);

const rp = basePriceForItem({ program: plain, isVip: false, today: jan10, timeZone: TZ });
check('ordinary early bird label unchanged', rp.label, 'Early bird (through February 21)');
check('ordinary early bird note', rp.price_note, 'Early-bird pricing ends February 21');
check('ordinary early bird crossed-out price unchanged', rp.standard_cents, 28500);

const RealDate = Date;
globalThis.Date = class extends RealDate { constructor(...a) { if (a.length) super(...a); else super(mar1.getTime()); } static now() { return mar1.getTime(); } };
try {
  const cart = calculateCart({ children: [{ child_index: 0, items: [{ program: step2, isVip: false }] }], sibling_discount_pct: 10, timezone: TZ });
  check('review line: not badged Early-bird on step 2', cart.lines[0].is_later_step, true);
} finally {
  globalThis.Date = RealDate;
}

check('dayAfter across a month', dayAfter('2027-04-30'), '2027-05-01');
check('dayAfter across a year', dayAfter('2026-12-31'), '2027-01-01');

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
