// Stay All Day (migration 20261202a). Pins:
//   - the pair price on each date of its schedule, and the split across its two
//     registrations (always sums to the pair price, proportional to each camp
//     alone, odd cent on the morning);
//   - never a code; the sibling discount only at the schedule's full price;
//   - the CHARGE (promoPricing.ts priceCart, as create-registration feeds it)
//     and the SCREEN (src/lib/pricing.js calculateCart) agree line for line;
//   - the age gate twins (_shared/ageFit.ts vs src/lib/grades.js) agree.
import { assertEquals } from 'https://deno.land/std@0.208.0/assert/mod.ts';
import {
  priceCart, scheduleStepNow, stayAllDayLegPrices, basePriceForProgram, stayAllDayStepsFrom, type PriceStep, type CartLineInput,
} from '../promoPricing.ts';
import { ageOnDate as serverAge, ageOutOfRange } from '../ageFit.ts';
// deno-lint-ignore no-explicit-any
const client: any = await import('../../../../src/lib/pricing.js');
// deno-lint-ignore no-explicit-any
const grades: any = await import('../../../../src/lib/grades.js');

const TZ = 'America/Los_Angeles';
const SUMMER: PriceStep[] = [
  { price_cents: 44900, ends_on: '2027-02-21' },
  { price_cents: 46000, ends_on: '2027-04-15' },
  { price_cents: 47500, ends_on: null },
];
const JAN10 = new Date('2027-01-10T20:00:00Z');
const MAR1 = new Date('2027-03-01T20:00:00Z');
const MAY1 = new Date('2027-05-01T19:00:00Z');

// Two half-day camps on the half-day schedule as it stands on each date.
const am = (on: 'jan' | 'mar' | 'may') => ({
  id: 'am', price_cents: on === 'jan' ? 26500 : 27500,
  early_bird_price_cents: on === 'jan' ? 25000 : on === 'mar' ? 26500 : null,
  early_bird_deadline: on === 'jan' ? '2027-02-21' : on === 'mar' ? '2027-04-15' : null,
  discounts_wait_through: '2027-04-15',
});
const pm = (on: 'jan' | 'mar' | 'may') => ({ ...am(on), id: 'pm' });
const cls = { id: 'class', price_cents: 28500, early_bird_price_cents: null, early_bird_deadline: null };
const BUILD10 = { id: 'p', organization_id: 'o', code: 'BUILD10', discount_type: 'percent' as const, discount_value: 10, active: true, starts_at: null, expires_at: null, max_uses: null, used_count: null, per_family_limit: null, min_subtotal_cents: null, scope_program_ids: null };

Deno.test('the Stay All Day column of a camp schedule, read the same on both sides', () => {
  const camp = [
    { price_cents: 25000, stay_all_day_cents: 44900, ends_on: '2027-02-21' },
    { price_cents: 26500, stay_all_day_cents: 46000, ends_on: '2027-04-15' },
    { price_cents: 27500, stay_all_day_cents: 47500, ends_on: null },
  ];
  const want = [
    { price_cents: 44900, ends_on: '2027-02-21' },
    { price_cents: 46000, ends_on: '2027-04-15' },
    { price_cents: 47500, ends_on: null },
  ];
  assertEquals(stayAllDayStepsFrom(camp), want);
  assertEquals(client.stayAllDayStepsFrom(camp), want);
  // No column, a partial column, or nothing: no Stay All Day price - not offered.
  const none = camp.map(({ stay_all_day_cents: _x, ...s }) => s);
  assertEquals(stayAllDayStepsFrom(none), null);
  assertEquals(client.stayAllDayStepsFrom(none), null);
  const partial = camp.map((s, i) => (i === 1 ? { ...s, stay_all_day_cents: undefined } : s));
  assertEquals(stayAllDayStepsFrom(partial), null);
  assertEquals(client.stayAllDayStepsFrom(partial), null);
  assertEquals(stayAllDayStepsFrom(null), null);
});

Deno.test('pair price on each step', () => {
  assertEquals(scheduleStepNow(SUMMER, JAN10, TZ).price_cents, 44900);
  assertEquals(scheduleStepNow(SUMMER, MAR1, TZ).price_cents, 46000);
  const may = scheduleStepNow(SUMMER, MAY1, TZ);
  assertEquals([may.price_cents, may.at_full_price], [47500, true]);
  // Last day of a step still sells it; the next morning does not.
  assertEquals(scheduleStepNow(SUMMER, new Date('2027-02-22T07:30:00Z'), TZ).price_cents, 44900); // Feb 21 11:30pm
  assertEquals(scheduleStepNow(SUMMER, new Date('2027-02-22T08:30:00Z'), TZ).price_cents, 46000); // Feb 22 12:30am
});

Deno.test('the split always sums to the pair price', () => {
  assertEquals(stayAllDayLegPrices(44900, 25000, 25000), [22450, 22450]);
  assertEquals(stayAllDayLegPrices(44901, 25000, 25000), [22451, 22450]);
  // 47500 x 34900 / 62400 = 26566.5 -> 26566 to the afternoon, 20934 to the morning.
  assertEquals(stayAllDayLegPrices(47500, 27500, 34900), [20934, 26566]);
  assertEquals(stayAllDayLegPrices(38000, 0, 0), [19000, 19000]);
  for (const [t, a, b] of [[44900, 26500, 26500], [46000, 1, 99999], [12345, 777, 333]]) {
    const [x, y] = stayAllDayLegPrices(t, a, b);
    assertEquals(x + y, t);
  }
});

const sadLines = (on: 'jan' | 'mar' | 'may', now: Date, childIndex: number) => {
  const alone = [basePriceForProgram(am(on), now, TZ), basePriceForProgram(pm(on), now, TZ)];
  const step = scheduleStepNow(SUMMER, now, TZ);
  const [a, b] = stayAllDayLegPrices(step.price_cents, alone[0], alone[1]);
  return [
    { program: am(on), child_index: childIndex, stay_all_day: { price_cents: a, sibling_allowed: step.at_full_price } },
    { program: pm(on), child_index: childIndex, stay_all_day: { price_cents: b, sibling_allowed: step.at_full_price } },
  ];
};

Deno.test('never a code; sibling only at full price', () => {
  // Two children both Stay All Day in January: no sibling discount.
  const jan = priceCart([...sadLines('jan', JAN10, 0), ...sadLines('jan', JAN10, 1)], { siblingPct: 10, validatedPromo: null, now: JAN10, timeZone: TZ });
  assertEquals(jan.total_cents, 89800);
  // In May (full price): second child 10% off.
  const may = priceCart([...sadLines('may', MAY1, 0), ...sadLines('may', MAY1, 1)], { siblingPct: 10, validatedPromo: null, now: MAY1, timeZone: TZ });
  assertEquals(may.total_cents, 47500 + 42750);
  // A code with Stay All Day and a class: lands on the class only.
  const mixed = priceCart([...sadLines('may', MAY1, 0), { program: cls, child_index: 0 }], { siblingPct: 10, validatedPromo: BUILD10, now: MAY1, timeZone: TZ });
  assertEquals(mixed.lines.map((l) => l.promo_discount_cents), [0, 0, 2850]);
});

Deno.test('the screen and the charge agree, line for line', () => {
  const RealDate = Date;
  const cases: Array<{ on: 'jan' | 'mar' | 'may'; now: Date; kids: number; withClass: boolean; promo: typeof BUILD10 | null }> = [
    { on: 'jan', now: JAN10, kids: 1, withClass: false, promo: null },
    { on: 'jan', now: JAN10, kids: 2, withClass: false, promo: null },
    { on: 'mar', now: MAR1, kids: 2, withClass: true, promo: BUILD10 },
    { on: 'may', now: MAY1, kids: 2, withClass: true, promo: BUILD10 },
  ];
  for (const c of cases) {
    // deno-lint-ignore no-explicit-any
    (globalThis as any).Date = class extends RealDate {
      // deno-lint-ignore no-explicit-any
      constructor(...a: any[]) { if (a.length) { super(...(a as [])); } else { super(c.now.getTime()); } }
      static override now() { return c.now.getTime(); }
    };
    try {
      const children = Array.from({ length: c.kids }, (_, i) => ({
        child_index: i,
        items: [
          { program: am(c.on), isVip: false, isStayAllDay: true, stayAllDay: { pair_id: 'pair', am: am(c.on), pm: pm(c.on), steps: SUMMER } },
          ...(c.withClass && i === 0 ? [{ program: cls, isVip: false }] : []),
        ],
      }));
      const screen = client.calculateCart({
        children, sibling_discount_pct: 10, timezone: TZ,
        promo: c.promo ? { code: c.promo.code, discount_type: c.promo.discount_type, discount_value: c.promo.discount_value } : null,
      });
      const chargeLines: CartLineInput[] = children.flatMap((ch) => ch.items.flatMap((it): CartLineInput[] =>
        'isStayAllDay' in it ? sadLines(c.on, c.now, ch.child_index) : [{ program: cls, child_index: ch.child_index }]));
      const charge = priceCart(chargeLines, { siblingPct: 10, validatedPromo: c.promo, now: c.now, timeZone: TZ });
      assertEquals(screen.lines.map((l: { amount_cents: number }) => l.amount_cents), charge.lines.map((l) => l.amount_cents));
      assertEquals(screen.total_cents, charge.total_cents);
    } finally {
      (globalThis as unknown as { Date: DateConstructor }).Date = RealDate;
    }
  }
});

Deno.test('age gate twins agree', () => {
  const camp = { age_format: 'age', age_min: 7, age_max: 10, grade_min: null, grade_max: null, first_session_date: '2027-03-22' };
  const births = ['2020-03-22', '2020-03-23', '2016-03-22', '2016-03-21', '2019-01-01', '', 'garbage'];
  for (const b of births) {
    const server = ageOutOfRange(camp, b, '2026-12-02');
    const browser = grades.ageFitProblem(camp, b, 'J2S') !== null;
    assertEquals(server, browser, `birthdate ${b}`);
  }
  assertEquals(serverAge('2020-03-22', '2027-03-22'), 7);   // birthday on day 1: 7
  assertEquals(serverAge('2020-03-23', '2027-03-22'), 6);   // day after: still 6
  assertEquals(grades.ageOnDate('2016-03-21', '2027-03-22'), 11);
  // A grade-based class is never age-gated.
  assertEquals(ageOutOfRange({ age_format: 'grade', grade_min: 2, grade_max: 5, age_min: 7, age_max: 10 }, '2024-01-01', '2026-12-02'), false);
});
