// Stay All Day (migration 20261202a): an AM camp + a PM camp at one site, the
// same week, booked together with a supervised lunch at the pair's own price.
// ONE place for "is this camp half of a pair, and what does the pair cost",
// shared by the catalog card and the register page so the two can never offer
// different things. The price itself comes from pricing.js stayAllDayPriceNow,
// the twin of what create-registration charges.

import { stayAllDayPriceNow, stayAllDayStepsFrom } from './pricing.js';
import { audienceLabel } from './grades.js';
import { totalWithFee } from './platformFee.js';
import { fullFlagMap } from './waitlistState.js';

// Every pair of this business, with its price steps. Readable signed-out
// (program_pairs + the schedules pairs use are public, 20261202a).
export async function loadStayAllDayPairs(supabase, orgId) {
  if (!orgId) return [];
  // Pairs are found automatically (sync_program_pairs); a week is offered when
  // it is switched on AND its morning camp's price schedule has a Stay All Day
  // price - the same two tests create-registration makes.
  const { data, error } = await supabase
    .from('program_pairs')
    .select('id, enabled, problem, am_program_id, pm_program_id, am:programs!program_pairs_am_program_id_fkey ( price_schedules ( steps ) )')
    .eq('organization_id', orgId);
  if (error) return [];
  return (data || [])
    // Off, or no longer a valid pair (a camp's times or days changed, or it was
    // cancelled - `problem` is kept by sync_program_pairs): never advertised.
    .filter((p) => p.enabled !== false && !p.problem)
    .map((p) => ({
      id: p.id,
      am_program_id: p.am_program_id,
      pm_program_id: p.pm_program_id,
      steps: stayAllDayStepsFrom(p.am?.price_schedules?.steps) ?? [],
    }))
    .filter((p) => p.steps.length > 0);
}

// Which paired camps are full, the same lookup the catalog uses
// (program_full_flags). { programId: true } for full ones; {} on any failure,
// which reads as "not full" - the server's capacity check is the gate.
export async function loadPairFullFlags(supabase, orgId, pairs) {
  const ids = [...new Set((pairs || []).flatMap((p) => [p.am_program_id, p.pm_program_id]))];
  if (!orgId || ids.length === 0) return {};
  const { data, error } = await supabase.rpc('program_full_flags', { p_org_id: orgId, p_program_ids: ids });
  return error ? {} : fullFlagMap(data);
}

// The pair a camp belongs to, or null.
export function pairForProgram(pairs, programId) {
  if (!programId || !Array.isArray(pairs)) return null;
  return pairs.find((p) => p.am_program_id === programId || p.pm_program_id === programId) || null;
}

// The cart item that books the pair, or null when it can't be offered: both
// camps must be in `programs` (the open, sellable list the page loaded) and
// neither full. `isFull(program)` is the page's own full test.
export function stayAllDayItem(pair, programs, { isFull = () => false } = {}) {
  if (!pair) return null;
  const am = (programs || []).find((p) => p.id === pair.am_program_id);
  const pm = (programs || []).find((p) => p.id === pair.pm_program_id);
  if (!am || !pm || isFull(am) || isFull(pm)) return null;
  return {
    program: am,
    isVip: false,
    isStayAllDay: true,
    stayAllDay: { pair_id: pair.id, am, pm, steps: pair.steps },
  };
}

// The offer in a family's words: price now, what the two camps cost apart,
// the saving, who can book it (a child must fit BOTH camps), the hours.
export function stayAllDayOffer(item, timeZone = 'UTC') {
  if (!item?.stayAllDay) return null;
  const { am, pm } = item.stayAllDay;
  const price = stayAllDayPriceNow(item.stayAllDay, timeZone);
  return {
    ...price,
    who: bothFitLabel(am, pm),
    hours: am.start_time && pm.end_time ? `${am.start_time} to ${pm.end_time}` : '',
  };
}

// That offer with the enrops service fee in, the way every catalog price is
// quoted. The fee is per registration and Stay All Day is two of them, so each
// half's share, and each camp alone, is fee'd separately and added. ONE place, so
// the camp list and the registration step can't show two totals for one week.
export function stayAllDayAllIn(offer, feeConfig) {
  const fee = (c) => totalWithFee(c, feeConfig || {});
  const allIn = fee(offer.leg_cents[0]) + fee(offer.leg_cents[1]);
  const separate = fee(offer.am_alone_cents) + fee(offer.pm_alone_cents);
  return { all_in_cents: allIn, separate_cents: separate, saving_cents: Math.max(0, separate - allIn) };
}

// ---------------------------------------------------------------------------
// ROSTERS. A Stay All Day child is an ordinary registration in each camp,
// carrying program_pair_id. Every roster adds these columns to its registration
// read (one string, so the four screens can't drift) and asks stayAllDayRole
// what to show: a badge on both halves; on the MORNING camp the child does not
// go home at noon, they stay for the afternoon camp; on the AFTERNOON camp they
// arrive from the morning camp. TWIN: supabase/functions/email-program-roster
// (the PDF).
// ---------------------------------------------------------------------------
//
// THE OTHER HALF MUST STILL BE THERE. A family can cancel or be refunded for one
// half, or an operator can move it. Saying "stays for the afternoon camp" about
// a child no longer in it would hold a child who should go home at noon, or
// log a handoff to a camp they aren't in. So after loading, each roster asks
// markLiveHalves, which sets `stay_all_day_live` on rows whose OTHER half is
// live and on its roster (stay_all_day_live_halves, 20261202a - a database
// function, because an instructor can't read the other camp's registrations).
// No answer (an error, an older database) = not shown, and the roster falls
// back to the child's own dismissal answer: the safe side.
export const ROSTER_PAIR_COLS =
  'program_id, program_pair_id, program_pair:program_pairs ( am_program_id, pm_program_id, am:programs!program_pairs_am_program_id_fkey ( curriculum ), pm:programs!program_pairs_pm_program_id_fkey ( curriculum ) )';

export async function markLiveHalves(supabase, rows) {
  const list = Array.isArray(rows) ? rows : [];
  const ids = list.filter((r) => r?.program_pair_id && r?.id).map((r) => r.id);
  if (ids.length === 0) return list;
  const { data, error } = await supabase.rpc('stay_all_day_live_halves', { p_registration_ids: ids });
  if (error) return list;
  const live = new Set((data || []).map((d) => (typeof d === 'string' ? d : d?.stay_all_day_live_halves)));
  return list.map((r) => (r?.program_pair_id ? { ...r, stay_all_day_live: live.has(r.id) } : r));
}

export function stayAllDayRole(registration) {
  const pair = registration?.program_pair;
  if (!registration?.program_pair_id || !pair) return null;
  if (registration.stay_all_day_live !== true) return null;
  const pid = registration.program_id;
  // Moved to a camp outside the pair: it is no longer half of anything.
  if (pid !== pair.am_program_id && pid !== pair.pm_program_id) return null;
  if (pid && pid === pair.am_program_id) {
    const pm = pair.pm?.curriculum || 'the afternoon camp';
    return {
      half: 'am',
      badge: 'Stay All Day',
      dismissal: `Stays for the afternoon camp (${pm})`,
      handoffName: `Stay All Day: ${pm}`,
      arrival: null,
    };
  }
  if (pid && pid === pair.pm_program_id) {
    const am = pair.am?.curriculum || 'the morning camp';
    return { half: 'pm', badge: 'Stay All Day', dismissal: null, handoffName: null, arrival: `Comes from the morning camp (${am})` };
  }
  return null;
}

// "Ages 7 to 10": the overlap of the two camps' ranges, in the catalog's own
// wording (audienceLabel). Falls back to the morning camp's label when the two
// aren't stated the same way.
export function bothFitLabel(am, pm) {
  const ages = (p) => p?.age_format === 'age' || (p?.age_min != null || p?.age_max != null);
  if (ages(am) && ages(pm)) {
    const lo = Math.max(...[am.age_min, pm.age_min].filter((v) => v != null).map(Number), -Infinity);
    const hi = Math.min(...[am.age_max, pm.age_max].filter((v) => v != null).map(Number), Infinity);
    return audienceLabel({
      age_format: 'age',
      age_min: Number.isFinite(lo) ? lo : null,
      age_max: Number.isFinite(hi) ? hi : null,
    });
  }
  return audienceLabel(am);
}
