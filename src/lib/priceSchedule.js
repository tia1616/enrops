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

import { to24h } from './timeText.js';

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

// FULL PRICE BEFORE THE FIRST SESSION (20261207c). The form's copy of
// full_price_before_start_problem: a Draft or Open camp can't follow a schedule
// with a step that ends on or after its first session, or it never reaches full
// price. The database trigger is the enforcement; this lets the schedule editor
// say so BEFORE it writes anything, naming the camp and the step.
// camps: [{ curriculum, status, first_session_date, end_date, program_locations: { name } }]
// today: 'YYYY-MM-DD' in the org's timezone; a camp whose end_date is before it
// is over and skipped, as in the trigger.
// Returns null when every camp fits, else one sentence about the first that doesn't.
export function scheduleStartsTooLateProblem(steps, camps, scheduleName, today = null) {
  if (!Array.isArray(steps) || !Array.isArray(camps)) return null;
  for (const p of camps) {
    const status = p?.status ?? 'open';
    if ((status !== 'draft' && status !== 'open') || !p?.first_session_date) continue;
    if (today && p.end_date && String(p.end_date).slice(0, 10) < today) continue;
    const first = String(p.first_session_date).slice(0, 10);
    for (let i = 0; i < steps.length - 1; i++) {
      const end = steps[i]?.ends_on;
      if (end && end >= first) {
        const site = p.program_locations?.name ? ` at ${p.program_locations.name}` : '';
        const name = scheduleName ? `the "${scheduleName}" schedule` : 'this schedule';
        return `Full price has to start before the first session. "${p.curriculum || 'This camp'}"${site} starts ${fmtYear(first)}, `
          + `but price step ${i + 1} of ${name} (${dollars(steps[i].price_cents)} through ${fmtYear(end)}) runs to or past that day. `
          + `Move that step's end date before ${fmtYear(first)}, or untick that camp.`;
      }
    }
  }
  return null;
}
const fmtYear = (d) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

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

// ---------------------------------------------------------------------------
// Which NEW camps a schedule picks up by itself (migration 20261202t). The
// database does it on insert (tg_programs_auto_price_schedule); these are the
// screen's copies of the same rule, so the editor can tick the existing camps
// that match and the camp builder can say which schedule a new camp will get.
//
// Half-day = under 5 hours a day (prod 12/2: J2S half-days are 2-3 hours, full
// days 6). A one-day camp never matches: no-school days are one-day camps and
// a season's camp prices must not touch them (Jessica 12/1).
// ---------------------------------------------------------------------------
export const CAMP_LENGTH_LABELS = {
  half_day: 'half-day camps',
  full_day: 'full-day camps',
  any: 'camps of any length',
};

const minutesOf = (t) => {
  const hhmm = to24h(t);
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

// 'half_day' | 'full_day' | null (times unreadable). Twin of camp_length_kind.
export function campLengthKind(start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s == null || e == null || e <= s) return null;
  return e - s < 300 ? 'half_day' : 'full_day';
}

// Does this schedule's rule claim this camp? Same tests as the trigger, minus
// "has no schedule yet" (callers decide what to do with a camp already on one).
export function autoRuleMatches(schedule, program) {
  if (!schedule?.auto_term || !schedule?.auto_camp_length || !program) return false;
  if ((program.term || '') !== schedule.auto_term) return false;
  if (!Array.isArray(program.class_days) || program.class_days.length < 2) return false;
  if (schedule.auto_camp_length === 'any') return true;
  return campLengthKind(program.start_time, program.end_time) === schedule.auto_camp_length;
}

// The schedule a new camp will start on, or null. A specific length beats
// "any", like the trigger's ORDER BY; the unique index makes each pick single.
// 20261207c: like the trigger, never a schedule with a step that runs to or past
// the camp's first session (when the form knows that date yet).
export function autoScheduleFor(schedules, program) {
  const first = program?.first_session_date ? String(program.first_session_date).slice(0, 10) : null;
  const fits = (s) => !first || !(s.steps ?? []).some((st) => st?.ends_on && st.ends_on >= first);
  const hits = (schedules ?? []).filter((s) => autoRuleMatches(s, program) && fits(s));
  return hits.find((s) => s.auto_camp_length !== 'any') ?? hits[0] ?? null;
}
