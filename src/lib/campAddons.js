// Camp add-ons (early drop-off / late pickup, 20261222a), family side.
// TWIN of supabase/functions/_shared/campAddons.ts (what checkout enforces):
// the sign-up close rule must read the same in both. The register page offers
// an add-on only when this says it is open and the week isn't full; the
// server re-checks both.

export const ADDON_SIGNUP_CLOSE_DAYS = 3;

function addDays(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function addonLastSignupDay(firstSessionDate) {
  if (!firstSessionDate || !/^\d{4}-\d{2}-\d{2}$/.test(firstSessionDate)) return null;
  return addDays(firstSessionDate, -ADDON_SIGNUP_CLOSE_DAYS);
}

export function addonSignupOpen(firstSessionDate, today) {
  const last = addonLastSignupDay(firstSessionDate);
  return last !== null && today <= last;
}

// Today's date where the business is, as YYYY-MM-DD - the same calendar the
// server's todayInTimezone uses for the close rule.
export function todayInZone(timeZone, now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

// Which add-ons this cart item can offer, from the loaded list: switched on,
// not full, sign-ups still open, and - for Stay All Day - early drop-off only
// before the MORNING camp and late pickup only after the AFTERNOON one (the
// child isn't collected at noon). Each comes back with its camp.
export function offerableAddons(item, loaded, today) {
  if (!item || item.isVip) return [];
  const sad = item.isStayAllDay ? item.stayAllDay : null;
  const camps = sad ? [sad.am, sad.pm] : [item.program];
  return (loaded || [])
    .map((a) => ({ addon: a, program: camps.find((p) => p?.id === a.program_id) }))
    .filter(({ addon, program }) => program
      && !addon.full
      && addonSignupOpen(program.first_session_date, today)
      && (!sad || (addon.kind === 'early_dropoff' ? program.id === sad.am.id : program.id === sad.pm.id)))
    .sort((x, y) => (x.addon.kind === 'early_dropoff' ? 0 : 1) - (y.addon.kind === 'early_dropoff' ? 0 : 1));
}

// The add-on as the cart stores it: only what pricing and the display need.
// The server reads the id alone and re-prices from the database.
export function cartAddon(addon) {
  return {
    id: addon.id, program_id: addon.program_id, kind: addon.kind,
    start_time: addon.start_time, end_time: addon.end_time, price_cents: addon.price_cents,
  };
}

// Every child's saved add-ons re-read against what is on offer now: one switched
// off, full, closed for sign-ups or no longer on that child's camp drops out, and
// a changed price is refreshed, so the review shows what will be charged.
// Returns [{ index, items }] for the children that changed (index = position in
// cart.children). `loaded` must be a real read, never a failed one.
export function refreshedAddonItems(children, loaded, today) {
  const out = [];
  (children || []).forEach((child, index) => {
    let changed = false;
    const items = (child.items || []).map((item) => {
      const saved = Array.isArray(item.addons) ? item.addons : [];
      if (!saved.length) return item;
      const offers = offerableAddons(item, loaded, today);
      const fresh = saved
        .map((s) => offers.find((o) => o.addon.id === s.id))
        .filter(Boolean)
        .map((o) => cartAddon(o.addon));
      if (JSON.stringify(fresh) === JSON.stringify(saved)) return item;
      changed = true;
      return { ...item, addons: fresh };
    });
    if (changed) out.push({ index, items });
  });
  return out;
}

// The add-ons the server just refused, taken off every child. Same return shape
// as refreshedAddonItems.
export function withoutAddons(children, ids) {
  const out = [];
  (children || []).forEach((child, index) => {
    const has = (it) => (it.addons || []).some((a) => ids.includes(a.id));
    if (!(child.items || []).some(has)) return;
    out.push({ index, items: child.items.map((it) => (has(it) ? { ...it, addons: it.addons.filter((a) => !ids.includes(a.id)) } : it)) });
  });
  return out;
}

// ROSTERS. Every roster adds this to its registration read (one string, so
// the screens can't drift) and asks rosterAddons what to show: one entry per
// early drop-off / late pickup the child has that is still on (pending or
// confirmed), early first. `pending` = the 14-day check hasn't confirmed it
// runs yet, so the instructor sees it isn't certain. TWIN:
// supabase/functions/email-program-roster (the PDF).
export const ROSTER_ADDON_COLS = 'registration_addons ( status, camp_addons ( kind, start_time, end_time ) )';

export function rosterAddons(registration) {
  const list = Array.isArray(registration?.registration_addons) ? registration.registration_addons : [];
  return list
    .filter((a) => a?.camp_addons && (a.status === 'pending' || a.status === 'confirmed'))
    .sort((a, b) => (a.camp_addons.kind === 'early_dropoff' ? 0 : 1) - (b.camp_addons.kind === 'early_dropoff' ? 0 : 1))
    .map((a) => {
      const early = a.camp_addons.kind === 'early_dropoff';
      return {
        kind: a.camp_addons.kind,
        pending: a.status === 'pending',
        badge: early ? `Early drop-off ${a.camp_addons.start_time}` : `Late pickup ${a.camp_addons.end_time}`,
      };
    });
}

// One line for a CSV cell: "Early drop-off 8:00 AM; Late pickup 5:30 PM (not
// confirmed yet)".
export function rosterAddonText(registration) {
  return rosterAddons(registration)
    .map((a) => `${a.badge}${a.pending ? ' (not confirmed yet)' : ''}`)
    .join('; ');
}

export const ADDON_LABELS = { early_dropoff: 'Early drop-off', late_pickup: 'Late pickup' };

// "Early drop-off, 8:00 AM to 9:00 AM". The inner edge is the camp's own time
// (the database pins it there when the add-on is saved, but a later change to
// the camp's hours moves it), so read it from the camp.
export function addonHours(addon, program) {
  if (!addon) return '';
  const start = addon.kind === 'early_dropoff' ? addon.start_time : program?.end_time ?? addon.start_time;
  const end = addon.kind === 'early_dropoff' ? program?.start_time ?? addon.end_time : addon.end_time;
  return start && end ? `${start} to ${end}` : '';
}

// The family-facing promise, shown wherever they choose it (Summer 2027 Camp
// Model). Chunk 3 keeps it: the 14-day email and the refund if it doesn't run.
export const ADDON_PENDING_NOTE =
  "Pending availability. We confirm by email 14 days before your camp week. If it doesn't run, you get a full refund.";

// The enabled add-ons of these camps that a family can still choose, with
// whether each week is full. Readable signed-out (camp_addons select policy;
// camp_addon_full_flags). NULL when it couldn't be read: nothing is offered, but
// a choice already in the cart must not be dropped over a failed read.
export async function loadCampAddons(supabase, programIds) {
  const ids = [...new Set((programIds || []).filter(Boolean))];
  if (!ids.length) return [];
  const { data, error } = await supabase
    .from('camp_addons')
    .select('id, program_id, kind, start_time, end_time, price_cents, capacity, enabled')
    .in('program_id', ids)
    .eq('enabled', true);
  if (error) return null;
  if (!data?.length) return [];
  // Yes/no only (20261222c): exact counts are the server's, never a visitor's.
  const { data: flags, error: cErr } = await supabase.rpc('camp_addon_full_flags', { p_addon_ids: data.map((a) => a.id) });
  if (cErr) return null;
  const fullById = new Map((flags || []).map((f) => [f.camp_addon_id, !!f.is_full]));
  // No flag back = can't tell = treat as full (the safe side).
  return data.map((a) => ({ ...a, full: fullById.get(a.id) ?? true }));
}
