// Camp price schedules (migration 20261201a), "one discount per camp week":
// while a scheduled camp is on an earlier step (early bird / spring price), that
// step IS the discount - no sibling discount and no code on that camp. At full
// price, discounts work as they always have. Pins:
//   - the charge (promoPricing.ts priceCart) and the screen (src/lib/pricing.js
//     calculateCart) give the SAME lines for the same cart - the twin that
//     charges and the one a family reads;
//   - a cart with no scheduled camp prices exactly as before;
//   - a code is spread only over lines allowed one, and still sums exactly.
import { assertEquals } from 'https://deno.land/std@0.208.0/assert/mod.ts';
import { priceCart, discountsAllowedFor } from '../promoPricing.ts';
// deno-lint-ignore no-explicit-any
const client: any = await import('../../../../src/lib/pricing.js');

const TZ = 'America/Los_Angeles';
// Jan 10 2027, noon Pacific: the $250 step is running.
const EARLY = new Date('2027-01-10T20:00:00Z');
// Apr 20 2027, noon Pacific: full price.
const FULL = new Date('2027-04-20T19:00:00Z');

// How the schedule leaves a camp on Jan 10: $250 through Feb 21, then $265.
// Discounts wait through Apr 15, the last day of the last earlier step.
const campEarly = { id: 'camp', price_cents: 26500, early_bird_price_cents: 25000, early_bird_deadline: '2027-02-21', discounts_wait_through: '2027-04-15' };
// ...and from Apr 16: $275, no step left.
const campFull = { id: 'camp', price_cents: 27500, early_bird_price_cents: null, early_bird_deadline: null, discounts_wait_through: '2027-04-15' };
const cls = { id: 'class', price_cents: 28500, early_bird_price_cents: null, early_bird_deadline: null };
const promo10 = { id: 'p', organization_id: 'o', code: 'BUILD10', discount_type: 'percent' as const, discount_value: 10, active: true, starts_at: null, expires_at: null, max_uses: null, used_count: null, per_family_limit: null, min_subtotal_cents: null, scope_program_ids: null };

Deno.test('a camp on an early step takes no sibling discount; at full price it does', () => {
  assertEquals(discountsAllowedFor(campEarly, EARLY, TZ), false);
  assertEquals(discountsAllowedFor(campFull, FULL, TZ), true);
  assertEquals(discountsAllowedFor(cls, EARLY, TZ), true);
  const two = (p: typeof campEarly | typeof campFull, now: Date) => priceCart(
    [{ program: p, child_index: 0 }, { program: p, child_index: 1 }],
    { siblingPct: 10, validatedPromo: null, now, timeZone: TZ });
  assertEquals(two(campEarly, EARLY).total_cents, 50000);          // 2 x $250, no sibling
  assertEquals(two(campFull, FULL).total_cents, 27500 + 24750);    // second child 10% off
});

Deno.test('discounts stay off between steps, even before the nightly roll runs', () => {
  // Feb 22, 12:30am Pacific. The roll has NOT yet moved the camp onto the $265
  // step: it still says "$250 through Feb 21". Checkout charges price_cents,
  // $265, the right price - and must still give no sibling discount.
  const betweenSteps = new Date('2027-02-22T08:30:00Z');
  assertEquals(discountsAllowedFor(campEarly, betweenSteps, TZ), false);
  const r = priceCart([{ program: campEarly, child_index: 0 }, { program: campEarly, child_index: 1 }],
    { siblingPct: 10, validatedPromo: null, now: betweenSteps, timeZone: TZ });
  assertEquals(r.total_cents, 53000);
});

Deno.test('discounts start at midnight Pacific on Apr 16, not before', () => {
  const lastEvening = new Date('2027-04-16T06:30:00Z'); // Apr 15, 11:30pm Pacific (PDT)
  const nextMorning = new Date('2027-04-16T07:30:00Z'); // Apr 16, 12:30am Pacific
  assertEquals(discountsAllowedFor(campFull, lastEvening, TZ), false);
  assertEquals(discountsAllowedFor(campFull, nextMorning, TZ), true);
});

Deno.test('a code skips early-step camps and lands on the other lines, summing exactly', () => {
  const lines = [{ program: campEarly, child_index: 0 }, { program: cls, child_index: 0 }];
  const r = priceCart(lines, { siblingPct: 10, validatedPromo: promo10, now: EARLY, timeZone: TZ });
  assertEquals(r.lines[0].promo_discount_cents, 0);
  assertEquals(r.lines[1].promo_discount_cents, 2850);
  assertEquals(r.total_cents, 25000 + 28500 - 2850);
  assertEquals(r.lines.reduce((s, l) => s + l.amount_cents, 0), r.total_cents);
});

Deno.test('no scheduled camp in the cart: priced exactly as before', () => {
  const lines = [{ program: cls, child_index: 0 }, { program: { ...cls, id: 'c2' }, child_index: 1 }];
  const r = priceCart(lines, { siblingPct: 10, validatedPromo: promo10, now: EARLY, timeZone: TZ });
  // $285 + ($285 - 10%) = $541.50, then 10% off = $487.35
  assertEquals(r.total_cents, 48735);
});

Deno.test('the screen and the charge agree, line for line', () => {
  const carts = [
    { now: EARLY, kids: [[campEarly], [campEarly]], promo: null },
    { now: EARLY, kids: [[campEarly], [cls]], promo: promo10 },
    { now: FULL, kids: [[campFull], [campFull]], promo: promo10 },
    { now: EARLY, kids: [[cls, campEarly], [campEarly, cls]], promo: promo10 },
  ];
  for (const c of carts) {
    // The browser reads "today" itself, so pin it the same way the server is.
    const realNow = Date.now;
    const RealDate = Date;
    // deno-lint-ignore no-explicit-any
    (globalThis as any).Date = class extends RealDate {
      // deno-lint-ignore no-explicit-any
      constructor(...a: any[]) { if (a.length) { super(...(a as [])); } else { super(c.now.getTime()); } }
      static override now() { return c.now.getTime(); }
    };
    try {
      const screen = client.calculateCart({
        children: c.kids.map((items, i) => ({ child_index: i, items: items.map((p) => ({ program: p, isVip: false })) })),
        sibling_discount_pct: 10,
        timezone: TZ,
        promo: c.promo ? { code: c.promo.code, discount_type: c.promo.discount_type, discount_value: c.promo.discount_value } : null,
      });
      const charge = priceCart(
        c.kids.flatMap((items, i) => items.map((p) => ({ program: p, child_index: i }))),
        { siblingPct: 10, validatedPromo: c.promo, now: c.now, timeZone: TZ });
      assertEquals(screen.total_cents, charge.total_cents);
      assertEquals(screen.lines.map((l: { amount_cents: number }) => l.amount_cents), charge.lines.map((l) => l.amount_cents));
    } finally {
      (globalThis as unknown as { Date: DateConstructor }).Date = RealDate;
      Date.now = realNow;
    }
  }
});
