// The rules behind the camp list on the public registration page
// (components/CampFinder.jsx), kept out of the component so they can be tested.
// Season names are left to the caller (terms.js formatTermLabel), because terms.js
// loads the database client and the plain-node test runner cannot.
//
// WHY A CARD PER WEEK. A provider's summer is a few weeks at a few sites, usually
// a morning camp and an afternoon camp each. One card per CAMP repeated the site,
// the address, the dates and the Stay All Day offer for each half: J2S's 38 camps
// came to about 44 phone screens (measured on prod 2026-12-29). One card per WEEK
// says those once and lists the camps as the choices inside it.

import { audienceMode, isUnset, rangeBackwards } from './grades.js';
import { campAreaOf } from './campAreas.js';
import { campTermForDate, formatCalendarDate } from './programSchedule.js';
import { durationMinutes, to24h } from './timeText.js';

export const NO_FILTERS = { place: '', when: '', age: '' };

// The same line the price schedules draw: a camp under 5 hours is a half day.
const FULL_DAY_MINUTES = 5 * 60;

const isoOf = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : '');

function addDays(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// "2027-07-06" (a Tuesday) -> "2027-07-05". A 4-day week that starts Tuesday
// after a holiday is the same week to a parent as one that starts Monday.
export function mondayOf(value) {
  const iso = isoOf(value);
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
  return addDays(iso, -((dow + 6) % 7));
}

// Every week a camp touches, as Mondays: a two-week camp is found under both.
export function campWeeks(camp) {
  const first = mondayOf(camp?.first_session_date);
  if (!first) return [];
  const last = mondayOf(camp?.end_date) || first;
  const weeks = [first];
  // 20 is far past any camp; it only stops a mistyped end date running away.
  while (weeks[weeks.length - 1] < last && weeks.length < 20) {
    weeks.push(addDays(weeks[weeks.length - 1], 7));
  }
  return weeks;
}

// The season a camp is in, from its own dates, never from the open term.
export function campSeasonTerm(camp) {
  return campTermForDate(isoOf(camp?.first_session_date));
}

// ?camps=summer on the page's address -> "Summer". '' for anything else, so a
// mistyped link shows the ordinary page.
const SEASON_CODES = new Map([['Winter', 'WI'], ['Spring', 'SP'], ['Summer', 'SU'], ['Fall', 'FA']]);
export function seasonFromParam(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return [...SEASON_CODES.keys()].find((name) => name.toLowerCase() === key) ?? '';
}

export function campsInSeason(camps, season) {
  if (!season) return camps ?? [];
  const code = SEASON_CODES.get(season);
  return (camps ?? []).filter((c) => campSeasonTerm(c)?.slice(0, 2) === code);
}

// The one term those camps are in, so a heading can say the year. null when
// nothing is open or they span two years: then there is no one year to say.
export function seasonTerm(camps, season) {
  const terms = new Set(campsInSeason(camps, season).map(campSeasonTerm));
  return terms.size === 1 ? [...terms][0] : null;
}

// Does a child this old fit? A camp that states no ages, or is set by grade, is
// NOT hidden: we can't know, and its own line still says who it is for.
export function campFitsAge(camp, age) {
  if (isUnset(age)) return true;
  if (audienceMode(camp, { defaultMode: null }) !== 'ages') return true;
  if (rangeBackwards(camp.age_min, camp.age_max)) return true;
  const n = Number(age);
  if (!isUnset(camp.age_min) && n < Number(camp.age_min)) return false;
  if (!isUnset(camp.age_max) && n > Number(camp.age_max)) return false;
  return true;
}

// filters: { place, when, age }. `place` is a city, or `site:<id>` for a venue
// with no city; `when` is a week's Monday, or a term code for a whole season.
export function filterCamps(camps, filters = NO_FILTERS) {
  const { place, when, age } = filters;
  return (camps ?? []).filter((c) => {
    if (place && placeKey(c) !== place) return false;
    if (when && campSeasonTerm(c) !== when && !campWeeks(c).includes(when)) return false;
    return campFitsAge(c, age);
  });
}

function placeKey(camp) {
  const area = campAreaOf(camp);
  if (area) return area;
  return camp?.program_location_id ? `site:${camp.program_location_id}` : '';
}

// What each filter offers, built from the camps themselves so no choice can
// lead to an empty list on its own. A filter with one answer is not a filter:
// that list comes back empty and the page leaves the control out.
export function campFilterOptions(camps) {
  const list = camps ?? [];

  const places = new Map();
  for (const c of list) {
    const key = placeKey(c);
    const label = campAreaOf(c) || (c?.program_locations?.name ?? '').trim();
    if (key && label && !places.has(key)) places.set(key, { value: key, label });
  }

  const seasons = new Map(); // term -> Set of Mondays
  for (const c of list) {
    const term = campSeasonTerm(c);
    if (!term) continue;
    if (!seasons.has(term)) seasons.set(term, { term, first: mondayOf(c.first_session_date), weeks: new Set() });
    const s = seasons.get(term);
    campWeeks(c).forEach((w) => s.weeks.add(w));
    if (mondayOf(c.first_session_date) < s.first) s.first = mondayOf(c.first_session_date);
  }
  const taken = new Set();
  const when = [...seasons.values()]
    .sort((a, b) => a.first.localeCompare(b.first))
    .map((s) => ({
      term: s.term,
      // A week that two seasons touch is listed once, under the earlier one.
      weeks: [...s.weeks].sort().filter((w) => !taken.has(w) && taken.add(w)).map((w) => ({
        value: w,
        label: `Week of ${formatCalendarDate(w, { month: 'long', day: 'numeric' })}`,
      })),
    }));
  const weekCount = when.reduce((n, s) => n + s.weeks.length, 0);

  const ages = new Set();
  for (const c of list) {
    if (audienceMode(c, { defaultMode: null }) !== 'ages') continue;
    if (isUnset(c.age_min) || isUnset(c.age_max) || rangeBackwards(c.age_min, c.age_max)) continue;
    for (let a = Number(c.age_min); a <= Number(c.age_max) && a <= 18; a += 1) ages.add(a);
  }

  const placeList = [...places.values()].sort((a, b) => a.label.localeCompare(b.label));
  return {
    places: placeList.length > 1 ? placeList : [],
    when: weekCount > 1 ? when : [],
    ages: ages.size > 1 ? [...ages].sort((a, b) => a - b) : [],
  };
}

// The answers that these options still offer; any other counts as not asked. The
// list can change under an answer (Back from the whole page to a season link),
// and a week that isn't in it would empty the page behind a blank dropdown.
export function usableFilters(filters, options) {
  const { place, when, age } = filters ?? NO_FILTERS;
  return {
    place: options.places.some((p) => p.value === place) ? place : '',
    when: options.when.some((s) => (options.when.length > 1 && s.term === when)
      || s.weeks.some((w) => w.value === when)) ? when : '',
    age: options.ages.some((a) => String(a) === String(age)) ? age : '',
  };
}

// "Morning" / "Afternoon" / "Full day", from the camp's own hours. '' when the
// hours are missing or fit none of them, and the row then shows only its times.
export function dayPart(camp) {
  const mins = durationMinutes(camp?.start_time, camp?.end_time);
  if (mins == null) return '';
  if (mins >= FULL_DAY_MINUTES) return 'Full day';
  if (to24h(camp.start_time) >= '12:00') return 'Afternoon';
  if (to24h(camp.end_time) <= '13:00') return 'Morning';
  return '';
}

// One entry per site per run of dates, earliest first, its camps in time order.
// Same site, same days: that is what makes them choices for ONE week.
export function groupCampWeeks(camps) {
  const byKey = new Map();
  for (const c of camps ?? []) {
    const key = [
      c.program_location_id,
      isoOf(c.first_session_date),
      isoOf(c.end_date),
      [...(c.class_days ?? [])].map((d) => String(d).toLowerCase()).sort().join(','),
    ].join('|');
    if (!byKey.has(key)) byKey.set(key, { key, camps: [] });
    byKey.get(key).camps.push(c);
  }
  const groups = [...byKey.values()];
  for (const g of groups) {
    g.camps.sort((a, b) =>
      to24h(a.start_time).localeCompare(to24h(b.start_time))
      || String(a.curriculum || '').localeCompare(String(b.curriculum || '')));
    // What groupCampsByArea and campWhereLabel read, so a week can be handed to
    // them exactly as a camp is.
    g.program_locations = g.camps[0].program_locations;
  }
  return groups.sort((a, b) =>
    isoOf(a.camps[0].first_session_date).localeCompare(isoOf(b.camps[0].first_session_date))
    || String(a.program_locations?.name || '').localeCompare(String(b.program_locations?.name || '')));
}
