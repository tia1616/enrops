// The operator's side of early drop-off / late pickup (migration 20261229a):
// the usual time and price once, then a tick per site. WHICH camps get it and
// what each week costs is decided in the database (sync_camp_addons); this only
// groups camps for the screen and checks what was typed.

import { isCampProgram } from './programSchedule.js';
import { to24h } from './timeText.js';

export const ADDON_KINDS = [
  { kind: 'early_dropoff', label: 'Early drop-off', edge: 'start_time', edgeLabel: 'from' },
  { kind: 'late_pickup', label: 'Late pickup', edge: 'end_time', edgeLabel: 'until' },
];

export const centsToDollars = (c) =>
  c == null ? '' : Number.isInteger(c / 100) ? String(c / 100) : (c / 100).toFixed(2);

export function dollarsToCents(s) {
  const n = Number(String(s ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

// What's wrong with a typed time and weekly price, or null. The limits are the
// table's own ($1 to $1,000).
export function setupProblem(label, { time, dollars }) {
  if (!time) return `${label}: choose a time.`;
  const cents = dollarsToCents(dollars);
  if (!cents) return `${label}: enter a price for the week.`;
  if (cents < 100 || cents > 100000) return `${label}: the price has to be between $1 and $1,000.`;
  return null;
}

// Sites with an upcoming camp that families book on enrops, by name, each
// site's camps by date then start time. A camp whose sign-ups happen somewhere
// else can't sell an add-on here, so it isn't listed.
export function addonSites(programs, today) {
  const bySite = new Map();
  for (const p of programs ?? []) {
    if (!isCampProgram(p) || p.status === 'cancelled' || p.runs_own_registration || !p.program_location_id) continue;
    if ((p.end_date ?? p.first_session_date ?? '') < today) continue;
    if (!bySite.has(p.program_location_id)) {
      bySite.set(p.program_location_id, { id: p.program_location_id, name: p.program_locations?.name ?? 'Unnamed site', camps: [] });
    }
    bySite.get(p.program_location_id).camps.push(p);
  }
  const list = [...bySite.values()];
  for (const s of list) {
    s.camps.sort((a, b) =>
      String(a.first_session_date ?? '').localeCompare(String(b.first_session_date ?? ''))
      || to24h(a.start_time).localeCompare(to24h(b.start_time)));
    s.weeks = new Set(s.camps.map((c) => c.first_session_date)).size;
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

// The site's camps that have this add-on (on, or skipped by hand), with its row.
export function siteAddonCamps(site, kind, rows) {
  return site.camps
    .map((camp) => ({ camp, row: rows.find((r) => r.program_id === camp.id && r.kind === kind) ?? null }))
    .filter(({ row }) => row && (row.enabled || row.week_off));
}
