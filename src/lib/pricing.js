// Pricing engine.
//
// Source of truth for per-program price:
//   programs.price_cents              — standard price (always set)
//   programs.early_bird_price_cents   — optional, per-row early-bird price
//   programs.early_bird_deadline      — optional, per-row deadline (date)
//
// `basePriceForItem` reads from those columns. The per-session-rate formula
// below is kept ONLY as a fallback for programs that somehow lack price_cents.
// In practice every program row has price_cents (NOT NULL in schema).
//
// J2S-specific business rules still hardcoded here (revisit for multi-tenant):
//   - VIP: $240/term × 3 terms = $720 (locked per-term anchor)
//   - Sibling discount: 10% off for child 2+
//   - Coding-robotics keyword list used by the formula fallback
//   - LEGACY_PRICE_CENTS / LEGACY_DEADLINE: fallback-only safety net,
//     used if a row is missing both early_bird_* columns
//
// Stacking order (unchanged):
//   1. Base from DB (early-bird if active, else standard)
//   2. Sibling discount for children 2+
//   3. Promo code on remaining subtotal
//
// All money math in cents. Never floats for currency.

// Fallback-only per-session rates. Live data should use programs.price_cents.
export const STANDARD_RATE_CENTS = 3562.5;  // $35.625/session ($285/8)
export const CODING_RATE_CENTS = 3737.5;    // $37.375/session ($299/8)

// Used only by the formula fallback for detecting coding-vs-standard tier
// when program_type isn't set. Multi-tenant: deprecate once all rows have
// program_type populated.
const CODING_ROBOTICS_KEYWORDS = [
  'minecraft',
  'coder',
  'coding',
  'robotics',
  'robot',
  'python',
  'mbot',
  'bricks & bots',
  'bricks and bots',
  'scratch',
  'computer',
  'AI',
];

// Fallback-only. Live rows carry their own early_bird_price_cents /
// early_bird_deadline. These constants kick in only if a row is missing both.
export const LEGACY_PRICE_CENTS = 27500;
export const LEGACY_DEADLINE = '2026-06-05';
export const VIP_PRICE_PER_TERM_CENTS = 24000;
export const VIP_TERMS_COUNT = 3;
export const VIP_TOTAL_CENTS = VIP_PRICE_PER_TERM_CENTS * VIP_TERMS_COUNT;
export const SIBLING_DISCOUNT_PCT = 10;
export const INSTALLMENT_MIN_CENTS = 20000;

export function isLegacyActive(today = new Date()) {
  const deadline = new Date(LEGACY_DEADLINE + 'T23:59:59');
  return today < deadline;
}

// How far a wall-clock reading in `timeZone` sits from UTC at a given instant.
// Positive west of Greenwich. Derived from Intl rather than a table so it is
// right across daylight saving without a dependency.
function zoneOffsetMs(utcMs, timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = {};
  for (const { type, value } of dtf.formatToParts(new Date(utcMs))) p[type] = value;
  // Some engines render midnight as hour 24; % 24 normalises it.
  const asUTC = Date.UTC(
    Number(p.year), Number(p.month) - 1, Number(p.day),
    Number(p.hour) % 24, Number(p.minute), Number(p.second),
  );
  return utcMs - asUTC;
}

// Is the early bird still running? dateStr is 'YYYY-MM-DD' from a Postgres date
// column, and the deadline day COUNTS, to its last moment, in the BUSINESS's own
// timezone (organizations.timezone).
//
// IT USED TO END AT THE UTC END OF DAY, which is not the end of anybody's day.
// A Nov 2 deadline expired at 3:59:59pm Pacific — the clocks go back on Nov 1, so
// Portland is UTC-8 — and a parent buying at 11pm on the last evening paid full
// price. The last evening of an early bird is the one that matters. Worse, the
// live class list on the business's own website compares against local midnight,
// so for those eight hours the website advertised the early-bird price while
// checkout charged the standard one.
//
// The zone is a parameter, never a constant: businesses on this platform run in
// Eastern, Mountain and Phoenix as well as Pacific, and a hardcoded Pacific
// cutoff would quietly end an Eastern business's early bird at 9pm. Defaults to
// UTC so a caller that has not been given an organisation keeps exactly the
// behaviour it had rather than silently moving a price.
export function isEarlyBirdActive(dateStr, today = new Date(), timeZone = 'UTC') {
  if (!dateStr) return false;
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return false;
  // Midnight at the START of the day after the deadline, in that zone. Expressed
  // as an exclusive upper bound so the deadline day is whole, to the millisecond.
  const wall = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
  // Twice: the first offset is read at the wrong instant when the correction
  // crosses a daylight-saving change, and the second lands on the right side.
  let end = wall + zoneOffsetMs(wall, timeZone);
  end = wall + zoneOffsetMs(end, timeZone);
  return today.getTime() < end;
}

// 'YYYY-MM-DD' -> the next calendar day, same format. A deadline is the LAST
// day of a price, so the price changes the day after.
export function dayAfter(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

// 'YYYY-MM-DD' -> 'June 5'. Fixed to UTC to avoid TZ wobble shifting the day.
export function formatEarlyBirdDate(dateStr) {
  if (!dateStr) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, 12));
  return date.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

// DB-first standard price. Falls back to the formula only when price_cents
// isn't set (shouldn't happen for live data — column is NOT NULL).
export function standardPriceFor(program) {
  if (!program) return 0;
  if (program.price_cents != null) return program.price_cents;
  return calculateProgramPrice(program);
}

export function formatMoney(cents) {
  if (cents == null) return '—';
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}$${(abs / 100).toFixed(2)}`;
}

// Detect program type from curriculum name via keyword matching.
// Returns 'coding_robotics' if any keyword matches, 'standard' otherwise.
// Used as fallback when program.program_type is not set in DB.
export function detectProgramType(curriculum) {
  if (!curriculum) return 'standard';
  const lower = curriculum.toLowerCase();
  for (const kw of CODING_ROBOTICS_KEYWORDS) {
    if (lower.includes(kw.toLowerCase())) return 'coding_robotics';
  }
  return 'standard';
}

// Formula-fallback price: session_count × per-session rate. Used only when
// program.price_cents is missing; live data should hit standardPriceFor instead.
export function calculateProgramPrice(program) {
  if (!program) return 0;
  // Fallbacks for pre-migration data
  const sessionCount = program.session_count || 8;
  const programType =
    program.program_type || detectProgramType(program.curriculum);
  const rate =
    programType === 'coding_robotics' ? CODING_RATE_CENTS : STANDARD_RATE_CENTS;
  return Math.round(sessionCount * rate);
}

// A FAMILY JOINING A CLASS THAT HAS STARTED PAYS FOR THE SESSIONS LEFT
// (Jessica 2026-11-24): price x sessions left / total sessions, rounded to the
// cent. Prorated only when 0 < left < total; a class not started or with
// unknown counts keeps its full price. The counts come from class_last_sessions
// (20261124c), attached to the program row as sessions_left / sessions_total.
//
// LINE FOR LINE THE SAME as supabase/functions/_shared/promoPricing.ts
// proratedBaseCents: this one sets the price on screen, that one the charge.
export function proratedBaseCents(baseCents, sessionsLeft, sessionsTotal) {
  const left = Number(sessionsLeft);
  const total = Number(sessionsTotal);
  if (!Number.isInteger(left) || !Number.isInteger(total)) return baseCents;
  if (total <= 0 || left <= 0 || left >= total) return baseCents;
  return Math.round((baseCents * left) / total);
}

// Is this program priced for its sessions left? (Same test as above.)
export function isProrated(program) {
  const left = Number(program?.sessions_left);
  const total = Number(program?.sessions_total);
  return Number.isInteger(left) && Number.isInteger(total) && total > 0 && left > 0 && left < total;
}

// timeZone is the ORGANISATION's (organizations.timezone), and decides only one
// thing: whether the early-bird deadline has passed. Omitted, it falls back to
// UTC — the behaviour this had before — so a caller that has not been wired up
// keeps its prices rather than having them move by a few hours unannounced.
export function basePriceForItem({ program, isVip, today = new Date(), timeZone = 'UTC' }) {
  if (isVip) {
    // VIP is per-term anchor. Cart expands a VIP item into 3 lines (Fall +
    // Winter + Spring), each at $240 FOR DISPLAY. What is charged is decided by
    // create-registration from the business's own organizations.vip_offering
    // price_cents (split three ways), not from this constant. They agree today
    // only because J2S, the one business with bundles on, is set to $720.
    // Wiring this display to vip_offering is the open "VIP unwired" backlog.
    return {
      base_cents: VIP_PRICE_PER_TERM_CENTS,
      label: 'All 3 Terms',
      is_legacy: false,
      is_vip: true,
      standard_cents: VIP_PRICE_PER_TERM_CENTS,
      early_bird_deadline: null,
    };
  }

  const result = unproratedBaseForItem(program, today, timeZone);
  if (!isProrated(program)) return result;
  return {
    ...result,
    base_cents: proratedBaseCents(result.base_cents, program.sessions_left, program.sessions_total),
    label: `${program.sessions_left} of ${program.sessions_total} sessions left`,
    is_prorated: true,
  };
}

function unproratedBaseForItem(program, today, timeZone) {
  const standardPrice = standardPriceFor(program);

  // Per-row early bird from DB.
  const ebPrice = program?.early_bird_price_cents;
  const ebDeadline = program?.early_bird_deadline;
  if (
    ebPrice != null &&
    ebPrice < standardPrice &&
    isEarlyBirdActive(ebDeadline, today, timeZone)
  ) {
    // A camp on a price schedule past its FIRST step (programs.price_schedule_step,
    // migration 20261201a) is not on an early bird: $265 Feb 22 - Apr 15 is the
    // price until it goes up. Worded the camp model doc's way ("Prices go up
    // April 16"). Step 1, and every ordinary early bird, keep their wording.
    const laterStep = Number(program?.price_schedule_step) >= 2;
    return {
      base_cents: ebPrice,
      label: laterStep
        ? `Price through ${formatEarlyBirdDate(ebDeadline)}`
        : `Early bird (through ${formatEarlyBirdDate(ebDeadline)})`,
      // The one sentence a catalog card shows about the deadline.
      price_note: laterStep
        ? `Prices go up ${formatEarlyBirdDate(dayAfter(ebDeadline))}`
        : `Early-bird pricing ends ${formatEarlyBirdDate(ebDeadline)}`,
      is_later_step: laterStep,
      is_legacy: true,
      is_vip: false,
      // The price shown crossed out next to this one. On a scheduled camp that
      // is the schedule's FULL price ($275), the same "regular price" its
      // emails quote - not price_cents, which holds the next step ($265).
      standard_cents: program?.price_schedule_full_cents ?? standardPrice,
      early_bird_deadline: ebDeadline,
    };
  }

  // Fallback safety net: if a row has neither early_bird_price_cents nor
  // early_bird_deadline, honor the global LEGACY discount (J2S launch behavior).
  // No live FA26 row hits this branch — kept for defensive parity until tenant 2.
  if (
    ebPrice == null &&
    ebDeadline == null &&
    isLegacyActive(today) &&
    LEGACY_PRICE_CENTS < standardPrice
  ) {
    return {
      base_cents: LEGACY_PRICE_CENTS,
      label: `Early bird (through ${formatEarlyBirdDate(LEGACY_DEADLINE)})`,
      price_note: `Early-bird pricing ends ${formatEarlyBirdDate(LEGACY_DEADLINE)}`,
      is_legacy: true,
      is_vip: false,
      standard_cents: standardPrice,
      early_bird_deadline: LEGACY_DEADLINE,
    };
  }

  return {
    base_cents: standardPrice,
    label: 'Standard price',
    is_legacy: false,
    is_vip: false,
    standard_cents: standardPrice,
    early_bird_deadline: null,
  };
}

// May this line take a sibling discount or a code? Only a camp on a price
// schedule that says "discounts wait for full price" (migration 20261201a) ever
// says no: through programs.discounts_wait_through, the last day of its earlier
// steps, its step price IS the discount ("one discount per camp week"). TWIN of
// discountsAllowedFor in supabase/functions/_shared/promoPricing.ts (the charge).
export function discountsAllowedFor(program, today = new Date(), timeZone = 'UTC') {
  return !isEarlyBirdActive(program?.discounts_wait_through ?? null, today, timeZone);
}

// The step of a price schedule being sold now: the first whose last day has not
// passed in the business's timezone, else the last (full) price. TWIN of
// promoPricing.ts scheduleStepNow and the SQL price_schedule_fields.
export function scheduleStepNow(steps, today = new Date(), timeZone = 'UTC') {
  for (let i = 0; i < steps.length - 1; i++) {
    if (isEarlyBirdActive(steps[i].ends_on, today, timeZone)) {
      return { price_cents: steps[i].price_cents, at_full_price: false, ends_on: steps[i].ends_on, step_number: i + 1 };
    }
  }
  const last = steps[steps.length - 1];
  return { price_cents: last.price_cents, at_full_price: true, ends_on: null, step_number: steps.length };
}

// The Stay All Day steps of a camp price schedule (each step may carry
// stay_all_day_cents beside its camp price, 20261202a), or null when the
// schedule prices no Stay All Day. TWIN of promoPricing.ts stayAllDayStepsFrom.
export function stayAllDayStepsFrom(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  if (!steps.every((s) => Number.isInteger(s?.stay_all_day_cents) && s.stay_all_day_cents > 0)) return null;
  return steps.map((s) => ({ price_cents: s.stay_all_day_cents, ends_on: s.ends_on ?? null }));
}

// Split a Stay All Day price across its two registrations in proportion to what
// each camp costs alone today, the odd cent on the morning. TWIN of
// promoPricing.ts stayAllDayLegPrices (which sets the charge).
export function stayAllDayLegPrices(totalCents, amAloneCents, pmAloneCents) {
  const a = Math.max(0, Number(amAloneCents) || 0);
  const b = Math.max(0, Number(pmAloneCents) || 0);
  const pm = a + b > 0 ? Math.floor((totalCents * b) / (a + b)) : Math.floor(totalCents / 2);
  return [totalCents - pm, pm];
}

// A Stay All Day offer priced now. `sad` = { pair_id, am, pm, steps }.
// Returns the pair price, what the two camps cost bought separately (the
// saving a family is shown), each leg's share, the sibling rule, and the label.
export function stayAllDayPriceNow(sad, timeZone = 'UTC', today = new Date()) {
  const step = scheduleStepNow(sad.steps, today, timeZone);
  const amAlone = basePriceForItem({ program: sad.am, isVip: false, today, timeZone }).base_cents;
  const pmAlone = basePriceForItem({ program: sad.pm, isVip: false, today, timeZone }).base_cents;
  const separate = amAlone + pmAlone;
  return {
    price_cents: step.price_cents,
    separate_cents: separate,
    // Each camp alone today, so a screen can show the all-in (fee-included)
    // comparison line by line: the fee is per registration.
    am_alone_cents: amAlone,
    pm_alone_cents: pmAlone,
    savings_cents: Math.max(0, separate - step.price_cents),
    leg_cents: stayAllDayLegPrices(step.price_cents, amAlone, pmAlone),
    sibling_allowed: step.at_full_price,
    ends_on: step.ends_on,
    label: step.ends_on
      ? `Stay All Day (this price through ${formatEarlyBirdDate(step.ends_on)})`
      : 'Stay All Day',
  };
}

// Can this code take anything off THIS cart? null = yes; otherwise the
// sentence to show. The browser's copy of the checks create-registration makes
// before it charges (validatePromo in promoPricing.ts, run over the lines
// allowed a discount), so a code the review screen accepts is not then refused
// at Pay. `promo` carries scope_program_ids and min_subtotal_cents as loaded.
export function promoProblemFor(cart, promo) {
  if (!promo) return null;
  const { lines } = calculateCart({ ...cart, promo: null });
  const allowed = lines.filter((l) => l.discounts_allowed);
  const allowedCents = allowed.reduce((s, l) => s + l.subtotal_cents, 0);
  // Which sentence: all the lines refusing it are Stay All Day, or an early-
  // step camp is in the way. Same choice as create-registration.
  const blocked = lines.filter((l) => !l.discounts_allowed);
  const blockedMsg = blocked.length > 0 && blocked.every((l) => l.is_stay_all_day)
    ? "Codes don't apply to Stay All Day. It's already a discount."
    : 'Codes start when early-bird pricing ends. Your early-bird price is already your discount.';
  // Only when a line that refuses codes is what is in the way (same test as the
  // server): a cart of a free class alone behaves exactly as before.
  if (allowed.length < lines.length && allowedCents <= 0) {
    return blockedMsg;
  }
  const scope = Array.isArray(promo.scope_program_ids) ? promo.scope_program_ids : [];
  if (scope.length && !allowed.some((l) => scope.includes(l.program_id))) {
    return lines.some((l) => scope.includes(l.program_id))
      ? blockedMsg
      : "That code doesn't apply to anything in your cart.";
  }
  if (promo.min_subtotal_cents != null && allowedCents < promo.min_subtotal_cents) {
    return 'Your cart is below the minimum for that code.';
  }
  return null;
}

export function calculateCart(cart) {
  const lines = [];
  let subtotal_cents = 0;
  let sibling_total_cents = 0;

  // Sibling % from org config (threaded onto the cart once org-fee-config loads).
  // undefined = not loaded yet -> fall back to the legacy 10% so the display is
  // right for J2S from the first paint; null = org has it turned off (0%).
  const sibPct =
    cart.sibling_discount_pct === undefined
      ? SIBLING_DISCOUNT_PCT
      : cart.sibling_discount_pct == null
      ? 0
      : Number(cart.sibling_discount_pct);

  // The sibling discount is for each ADDITIONAL child actually registering:
  // the first child with at least one class pays full price, whatever slot
  // they sit in. Keying it on child_index > 0 gave a one-child order the
  // discount once the first slot's classes were removed. TWIN of the same
  // rule in supabase/functions/create-registration (siblingRank), which is
  // what actually charges - keep the two identical.
  const firstRegisteringIndex = cart.children.findIndex((c) => c.items.length > 0);

  cart.children.forEach((child, childPos) => {
    const isSibling = firstRegisteringIndex !== -1 && childPos > firstRegisteringIndex;
    child.items.forEach((item) => {
      const { base_cents, label, is_legacy, is_vip, is_later_step = false } = basePriceForItem({
        program: item.program,
        isVip: item.isVip,
        // Threaded onto the cart by Register once org-fee-config loads, exactly
        // as sibling_discount_pct is. Undefined until then, which falls back to
        // UTC — the behaviour this had before — rather than guessing a zone.
        timeZone: cart.timezone || 'UTC',
      });
      const discounts_allowed = item.isVip
        ? true
        : discountsAllowedFor(item.program, new Date(), cart.timezone || 'UTC');
      // STAY ALL DAY (20261202a): one item, two lines (morning, afternoon),
      // priced from the pair's schedule and split by stayAllDayLegPrices - the
      // same numbers create-registration charges. Never a code; the sibling
      // discount only at the schedule's full price.
      const sad = item.isStayAllDay && item.stayAllDay
        ? stayAllDayPriceNow(item.stayAllDay, cart.timezone || 'UTC')
        : null;

      // VIP: expand into 3 cart lines (one per term). Each at $240 per-term price.
      // Each line shows the term-specific program info (curriculum, first_session_date).
      // Standard: just one line as before.
      const programsForLines = sad
        ? [
            { prog: item.stayAllDay.am, termLabel: null, sadLeg: 0 },
            { prog: item.stayAllDay.pm, termLabel: null, sadLeg: 1 },
          ]
        : item.isVip && item.vipBundle
        ? [
            { prog: item.vipBundle.fall, termLabel: 'Fall' },
            { prog: item.vipBundle.winter, termLabel: 'Winter' },
            { prog: item.vipBundle.spring, termLabel: 'Spring' },
          ]
        : [{ prog: item.program, termLabel: null }];

      programsForLines.forEach(({ prog, termLabel, sadLeg }) => {
        if (!prog) return; // safety: skip if winter/spring missing
        const lineBase = sad ? sad.leg_cents[sadLeg] : base_cents;
        const siblingOk = sad ? sad.sibling_allowed : discounts_allowed;
        const sibling_cents = isSibling && siblingOk ? Math.round(lineBase * (sibPct / 100)) : 0;
        const subtotal = lineBase - sibling_cents;
        lines.push({
          child_index: child.child_index,
          label,
          program_id: prog.id,
          program_name: prog.curriculum,
          // So the review screen can look up this leg's prerequisite from the
          // map loaded THIS visit (curriculumPrereqs.js), never text frozen into
          // a sessionStorage cart. Display only - not read by pricing or server.
          curriculum_id: prog.curriculum_id || null,
          school_name: prog.school_name || prog.program_locations?.name || item.program.school_name || '',
          day_of_week: prog.day_of_week,
          // A CAMP'S DAYS, so the review line can say "Mon-Fri" instead of
          // "Mondays". formatDayLabel takes a program row OR one of these lines
          // and prefers class_days; without it here the line fell back to
          // day_of_week, which on a camp holds only its FIRST day. The last
          // screen before payment was describing a Monday-to-Friday camp as a
          // weekly Monday class.
          class_days: prog.class_days ?? null,
          start_time: prog.start_time,
          end_time: prog.end_time,
          term: prog.term,
          term_label: termLabel, // 'Fall' / 'Winter' / 'Spring' for VIP lines, null otherwise
          first_session_date: prog.first_session_date,
          sessions: prog.session_count || 8,
          // The raw value, WITHOUT the 8 fallback above. `sessions` feeds the
          // installment-window math, where defaulting to 8 is a reasonable guess;
          // the review line SHOWS this number to a family, where guessing "8
          // sessions" at a program that never said so is a claim we can't back.
          session_count: prog.session_count ?? null,
          // A class that has already started: what the review line says ("4 of
          // 8 sessions left") and what the price was prorated by. Null otherwise.
          // A year bundle is never prorated (fixed bundle price), so its legs
          // never say so either.
          sessions_left: !item.isVip && isProrated(prog) ? prog.sessions_left : null,
          sessions_total: !item.isVip && isProrated(prog) ? prog.sessions_total : null,
          // VIP-only: surface Winter and Spring start dates for installment scheduling
          vip_winter_first_session_date:
            item.isVip && item.vipBundle?.winter?.first_session_date
              ? item.vipBundle.winter.first_session_date
              : null,
          vip_spring_first_session_date:
            item.isVip && item.vipBundle?.spring?.first_session_date
              ? item.vipBundle.spring.first_session_date
              : null,
          base_cents: lineBase,
          sibling_discount_cents: sibling_cents,
          subtotal_cents: subtotal,
          is_legacy: sad ? false : is_legacy,
          is_vip,
          // A scheduled camp's later price step: the review screen must not
          // badge it "Early-bird" (see unproratedBaseForItem).
          is_later_step: sad ? false : is_later_step,
          // `discounts_allowed` = may take a CODE (promo base below).
          discounts_allowed: sad ? false : discounts_allowed,
          ...(sad ? {
            is_stay_all_day: true,
            program_pair_id: item.stayAllDay.pair_id,
            label: sad.label,
          } : {}),
        });

        subtotal_cents += lineBase;
        sibling_total_cents += sibling_cents;
      });
    });
  });

  const after_sibling = subtotal_cents - sibling_total_cents;
  // A code is worked out on, and spread across, only the lines allowed one
  // (discountsAllowedFor). With no scheduled camp in the cart this is
  // after_sibling, exactly as before. Same as priceCart's promoBase.
  const promo_base = lines.reduce((s, l) => s + (l.discounts_allowed ? l.subtotal_cents : 0), 0);
  let promo_discount_cents = 0;
  if (cart.promo) {
    if (cart.promo.discount_type === 'percent') {
      promo_discount_cents = Math.round(
        promo_base * (Number(cart.promo.discount_value) / 100),
      );
    } else if (cart.promo.discount_type === 'fixed') {
      promo_discount_cents = Math.round(Number(cart.promo.discount_value) * 100);
    }
    promo_discount_cents = Math.min(promo_discount_cents, promo_base);
  }

  const total_cents = Math.max(0, after_sibling - promo_discount_cents);

  // Allocate the promo across lines (proportional to each line's after-sibling
  // amount, remainder on the largest) so per-line NET amounts sum EXACTLY to
  // total_cents. Mirrors the server engine (promoPricing.ts) so the installment
  // breakdown on the review screen matches the discounted total and the charge.
  if (promo_discount_cents > 0 && promo_base > 0) {
    let allocated = 0;
    let largestIdx = lines.findIndex((l) => l.discounts_allowed);
    lines.forEach((l, i) => {
      if (!l.discounts_allowed) return;
      const share = Math.round(promo_discount_cents * (l.subtotal_cents / promo_base));
      l.promo_discount_cents = share;
      allocated += share;
      if (l.subtotal_cents > lines[largestIdx].subtotal_cents) largestIdx = i;
    });
    const remainder = promo_discount_cents - allocated;
    if (remainder !== 0 && lines[largestIdx]) lines[largestIdx].promo_discount_cents += remainder;
    lines.forEach((l) => { if (l.promo_discount_cents > l.subtotal_cents) l.promo_discount_cents = l.subtotal_cents; });
  }
  lines.forEach((l) => {
    l.promo_discount_cents = l.promo_discount_cents || 0;
    l.amount_cents = l.subtotal_cents - l.promo_discount_cents; // NET after promo
  });

  // CAMP ADD-ONS (early drop-off / late pickup, 20261222a) go on AFTER every
  // discount - no early bird, sibling or code touches them - on the line of
  // their own camp (with Stay All Day: early on the morning line, late on the
  // afternoon one). TWIN of create-registration, which charges exactly this.
  let addons_total_cents = 0;
  cart.children.forEach((child) => {
    child.items.forEach((item) => {
      for (const a of Array.isArray(item.addons) ? item.addons : []) {
        const line = lines.find((l) => l.child_index === child.child_index && l.program_id === a.program_id && !l.is_vip);
        if (!line) continue;
        line.addons = [...(line.addons || []), a];
        line.addon_cents = (line.addon_cents || 0) + a.price_cents;
        line.amount_cents += a.price_cents;
        addons_total_cents += a.price_cents;
      }
    });
  });

  return {
    lines,
    subtotal_cents,
    sibling_total_cents,
    promo_discount_cents,
    addons_total_cents,
    total_cents: total_cents + addons_total_cents,
  };
}
