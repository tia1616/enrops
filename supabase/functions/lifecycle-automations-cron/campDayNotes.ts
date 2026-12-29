// What a camp welcome says about THIS child's day beyond the camp's own hours:
// Stay All Day (20261202a) and early drop-off / late pickup (20261222a). Pure, so
// the wording a family relies on at pickup is tested.

export interface BookedAddon {
  registration_id: string;
  status: string;
  camp_addons: { kind: string; start_time: string; end_time: string } | null;
}

// An add-on that is still on. "pending" = nobody has confirmed it runs yet, so it
// is never stated as a time to turn up at.
function addonOf(addons: BookedAddon[], registrationId: string | undefined, kind: string) {
  if (!registrationId) return null;
  const a = addons.find((x) => x.registration_id === registrationId && x.camp_addons?.kind === kind
    && (x.status === "confirmed" || x.status === "pending"));
  return a?.camp_addons ? { confirmed: a.status === "confirmed", from: a.camp_addons.start_time, until: a.camp_addons.end_time } : null;
}

// deno-lint-ignore no-explicit-any
export function campDayNotes(r: any, addons: BookedAddon[] = []): { arrival: string; dismissal: string } {
  const child = r?.students?.first_name || "Your child";
  const early = addonOf(addons, r?.id, "early_dropoff");
  const ownLate = addonOf(addons, r?.id, "late_pickup");
  const earlyNote = !early ? ""
    : early.confirmed ? `Early drop-off: you can bring ${child} from ${early.from}.`
    : `Early drop-off from ${early.from} is booked but not confirmed yet.`;
  // deno-lint-ignore no-explicit-any
  const lateNote = (late: any) => !late ? ""
    : late.confirmed ? `Late pickup: pick up ${child} by ${late.until}.`
    : `Late pickup until ${late.until} is booked but not confirmed yet.`;
  const join = (...parts: string[]) => parts.filter(Boolean).join(" ");
  const plain = { arrival: earlyNote, dismissal: lateNote(ownLate) };

  const pp = r?.program_pair;
  const pid = r?.programs?.id;
  const sid = r?.students?.id;
  if (!r?.program_pair_id || !pp || !pid || !sid) return plain;
  const isAm = pid === pp.am_program_id;
  const isPm = pid === pp.pm_program_id;
  if (!isAm && !isPm) return plain;
  const other = isAm ? pp.pm_program_id : pp.am_program_id;
  // Only while THIS child's other half is still live and has a place (the roster
  // rule) - a cancelled half must not tell a family their child stays all day.
  // deno-lint-ignore no-explicit-any
  const half = (pp.registrations ?? []).find((o: any) => o.student_id === sid && o.program_id === other
    && !o.cancelled_at && o.status !== "cancelled" && o.status !== "waitlist"
    && (o.payment_status === "paid" || o.status === "confirmed" || o.ach_payment_state === "processing"));
  if (!half) return plain;
  if (isAm) {
    const pm = pp.pm?.curriculum || "the afternoon camp";
    const late = addonOf(addons, half.id, "late_pickup");
    // A confirmed late pickup IS the pickup time, on the morning email too.
    const when = late?.confirmed ? ` by ${late.until} (late pickup)` : pp.pm?.end_time ? ` at ${pp.pm.end_time}` : "";
    return {
      arrival: join(earlyNote, `Stay All Day: please pack a lunch for ${child}.`),
      dismissal: join(
        `Stay All Day: ${child} stays for a supervised lunch and the afternoon camp (${pm}). Pick up from the afternoon camp${when}, not at the end of this one.`,
        late?.confirmed ? "" : lateNote(late)),
    };
  }
  const am = pp.am?.curriculum || "the morning camp";
  return {
    arrival: `Stay All Day: ${child} comes straight from the morning camp (${am}) after lunch. No separate drop-off.`,
    dismissal: lateNote(ownLate),
  };
}

// Every registration whose add-ons campDayNotes may ask about: these rows, and
// the other halves of their Stay All Day bookings.
// deno-lint-ignore no-explicit-any
export function addonRegistrationIds(rows: any[]): string[] {
  const ids = new Set<string>();
  for (const r of rows) {
    if (r?.id) ids.add(r.id);
    // deno-lint-ignore no-explicit-any
    for (const o of (r?.program_pair?.registrations ?? []) as any[]) {
      if (o?.id && o.student_id === r?.students?.id) ids.add(o.id);
    }
  }
  return [...ids];
}
