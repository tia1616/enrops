// Class days a family has told us a child will miss (absence_reports), today on.
import { formatCalendarDate } from './programSchedule.js';
import { localTodayIso } from './parentHome.js';

// { [registration_id]: "Mon, Dec 21 (dentist); Tue, Dec 22" }. `column` is the
// registrations column the roster is filtered on. A failed read is an empty map:
// this is a line on an admin row, and the caller's roster must still show.
export async function upcomingAbsences(supabase, column, id) {
  const { data, error } = await supabase
    .from('absence_reports')
    .select(`registration_id, session_date, note, registrations!inner(${column})`)
    .eq(`registrations.${column}`, id)
    .gte('session_date', localTodayIso())
    .is('withdrawn_at', null)
    .order('session_date');
  if (error) console.warn('[absences] unavailable:', error.message);
  if (!data?.length) return {};
  // A child moved to another class, or a cancelled day, leaves a date this class
  // does not meet. Not worth showing; unknown dates are shown.
  const { data: days } = column === 'program_id'
    ? await supabase.rpc('derive_program_session_dates', { p_program_id: id })
    : { data: null };
  const out = {};
  for (const r of data) {
    if (days?.length && !days.includes(r.session_date)) continue;
    const day = formatCalendarDate(r.session_date, { weekday: 'short', month: 'short', day: 'numeric' }) + (r.note ? ` (${r.note})` : '');
    out[r.registration_id] = out[r.registration_id] ? `${out[r.registration_id]}; ${day}` : day;
  }
  return out;
}
