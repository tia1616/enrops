// What a family's Home tab shows: a pickup button per child, and the next class.

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// The family's own calendar day. Never toISOString(): that is UTC, so from late
// afternoon in the US it names tomorrow.
export function localTodayIso(now = new Date()) {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

const nameOf = (e) => `${e.student?.first_name ?? ''} ${e.student?.last_name ?? ''}`.trim().toLowerCase();
const isLive = (e) => e.sessionInfo?.state !== 'complete';

// One entry per child RECORD, not per name. Some families have two records for
// one child, each with its own pickup answer, and the roster reads the record
// the class is on: one button per name would quietly edit the wrong one. When a
// name repeats, `className` says which class each button is for. Records whose
// classes are all over are left out unless that child has nothing else.
// Camp enrolments carry no student id, so there is nothing to link to.
export function pickupChildren(enrollments) {
  const byId = new Map();
  for (const e of enrollments || []) {
    const id = e.type !== 'camp' ? e.student?.id : null;
    if (!id) continue;
    const row = byId.get(id) ?? { id, student: e.student, name: nameOf(e), live: false, classes: [] };
    const live = isLive(e);
    if (live && !row.live) row.classes = [];
    if (live || !row.live) row.classes.push(e.name);
    row.live = row.live || live;
    byId.set(id, row);
  }
  const rows = [...byId.values()];
  const shown = rows.filter((r) => r.live || !rows.some((o) => o.live && o.name === r.name));
  return shown.map((r) => ({
    id: r.id,
    student: r.student,
    className: shown.some((o) => o !== r && o.name === r.name) ? [...new Set(r.classes)].join(', ') : null,
  }));
}

// The time of one meeting: an early-release day carries its own.
export function meetingTimes(e, date) {
  const row = (e.sessionSchedule || []).find((r) => r.kind === 'session' && r.date === date);
  if (row?.reason === 'Early release' && row.session_time) {
    return { start: row.session_time, end: row.session_end_time || null };
  }
  return { start: e.startTime || null, end: e.endTime || null };
}

function nextMeetingDate(e, todayIso) {
  if (e.type === 'camp') {
    if (e.firstDate > todayIso) return e.firstDate;
    // Mid-week of a weekday camp: the next weekday, while the camp still runs.
    const d = new Date(`${todayIso}T12:00:00`);
    do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6);
    const next = localTodayIso(d);
    return e.lastDate && next <= e.lastDate ? next : null;
  }
  const dates = [...(e.sessionDates || [])].sort();
  if (dates.length) return dates.find((d) => d > todayIso) ?? null;
  // No real dates: only a start still to come is certain.
  return e.firstDate && e.firstDate > todayIso ? e.firstDate : null;
}

// Siblings in the same class share one card: [{ enrollment, names }], keeping the
// order given. The class is the program; a camp session has no program id here,
// so its name, place and times stand in.
export function groupSiblings(enrollments) {
  const byClass = new Map();
  for (const e of enrollments || []) {
    const key = e.programId || [e.name, e.venue, e.firstDate, e.startTime, e.endTime].join('|');
    const first = (e.student?.first_name || '').trim();
    const cur = byClass.get(key) ?? { enrollment: e, names: [] };
    if (first && !cur.names.some((n) => n.toLowerCase() === first.toLowerCase())) cur.names.push(first);
    byClass.set(key, cur);
  }
  return [...byClass.values()].map(({ enrollment, names }) => ({
    enrollment,
    names: names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] || '',
  }));
}

// Each child's next class AFTER today (today's has its own card), soonest first.
// Two classes on the same day both show.
export function nextClasses(enrollments, todayIso) {
  const byChild = new Map();
  for (const e of enrollments || []) {
    const date = nextMeetingDate(e, todayIso);
    if (!date) continue;
    const key = nameOf(e);
    const cur = byChild.get(key);
    if (!cur || date < cur.date) byChild.set(key, { date, items: [e] });
    else if (date === cur.date) cur.items.push(e);
  }
  const byDate = new Map();
  for (const { date, items } of byChild.values()) byDate.set(date, [...(byDate.get(date) ?? []), ...items]);
  return [...byDate]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([date, items]) => groupSiblings(items).map(({ enrollment, names }) => ({
      enrollment, names, date, weekday: DAY_NAMES[new Date(`${date}T12:00:00`).getDay()], ...meetingTimes(enrollment, date),
    })));
}
