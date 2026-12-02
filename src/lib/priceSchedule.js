// Camp price schedules (migration 20261201a): an ordered list of dated price
// steps, e.g. $250 through Feb 21, $265 through Apr 15, then $275.
//
// steps: [{ price_cents, ends_on: 'YYYY-MM-DD' }, ..., { price_cents, ends_on: null }]
//
// The database enforces the same shape (price_schedule_steps_valid). This is
// the form's copy of that rule, so an operator reads a sentence instead of a
// constraint error. Keep the two in step: 1-6 steps, whole-cent prices above
// zero (at most 9 digits), each dearer than the one before, every step but the
// last has a last day, the days go forward, the last step (the full price) has none.

const fmt = (d) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dollars = (c) => (c % 100 === 0 ? `$${c / 100}` : `$${(c / 100).toFixed(2)}`);

// null when the steps are fine; otherwise one plain sentence.
export function scheduleStepsProblem(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return 'Add a full price.';
  if (steps.length > 6) return 'A schedule can have at most 6 prices.';
  // The optional Stay All Day column (20261202a): all steps or none, whole
  // cents above zero, rising - the same rule the database applies.
  const hasSad = steps.some((s) => s?.stay_all_day_cents != null);
  if (hasSad) {
    let prevSad = null;
    for (let i = 0; i < steps.length; i++) {
      const v = steps[i]?.stay_all_day_cents;
      const last = i === steps.length - 1;
      if (!Number.isInteger(v) || v <= 0 || v > 999999999) {
        return last ? 'Enter the full Stay All Day price.' : `Enter a Stay All Day price for step ${i + 1}.`;
      }
      if (prevSad != null && v <= prevSad) {
        return last
          ? 'The full Stay All Day price has to be more than the earlier ones.'
          : `Step ${i + 1}'s Stay All Day price has to be more than step ${i}'s.`;
      }
      prevSad = v;
    }
  }
  let prev = null;
  let prevPrice = null;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const last = i === steps.length - 1;
    if (!Number.isInteger(s?.price_cents) || s.price_cents <= 0 || s.price_cents > 999999999) {
      return last ? 'Enter the full price.' : `Enter a price for step ${i + 1}.`;
    }
    if (prevPrice != null && s.price_cents <= prevPrice) {
      return last
        ? 'The full price has to be more than the earlier prices.'
        : `Step ${i + 1} has to cost more than step ${i}.`;
    }
    prevPrice = s.price_cents;
    if (!last) {
      if (!s.ends_on || !/^\d{4}-\d{2}-\d{2}$/.test(s.ends_on)) return `Pick the last day of step ${i + 1}.`;
      if (prev && s.ends_on <= prev) return `Step ${i + 1} has to end after step ${i}.`;
      prev = s.ends_on;
    } else if (s.ends_on) {
      return 'The full price has no end date.';
    }
  }
  return null;
}

// "$250 through Feb 21 · $265 through Apr 15 · then $275"
export function describeScheduleSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  if (steps.length === 1) return `${dollars(steps[0].price_cents)}`;
  return steps
    .map((s, i) => (i < steps.length - 1 ? `${dollars(s.price_cents)} through ${fmt(s.ends_on)}` : `then ${dollars(s.price_cents)}`))
    .join(' · ');
}

// "Stay All Day: $449 through Feb 21 · $460 through Apr 15 · then $475", or ''
// when the schedule prices no Stay All Day.
export function describeStayAllDaySteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0 || steps.some((s) => s?.stay_all_day_cents == null)) return '';
  return `Stay All Day: ${describeScheduleSteps(steps.map((s) => ({ price_cents: s.stay_all_day_cents, ends_on: s.ends_on })))}`;
}

// The step a family pays on a given day (YYYY-MM-DD, the business's date).
// Same rule as the SQL price_schedule_fields: the first step whose last day is
// on or after today, else the full price.
export function scheduleStepOn(steps, todayIso) {
  for (let i = 0; i < steps.length - 1; i++) {
    if (steps[i].ends_on >= todayIso) return steps[i];
  }
  return steps[steps.length - 1];
}
