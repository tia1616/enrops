// Camp add-ons (early drop-off / late pickup, 20261222a). The rules that decide
// whether a family may buy one, in ONE place for the server. TWIN:
// src/lib/campAddons.js (the register page), which must say the same thing
// before a family gets to checkout. Keep the two identical.

// Sign-ups close this many days before camp starts (Summer 2027 Camp Model:
// the adult who covers it has to be lined up, and the 14-day "it runs" email
// has already gone).
export const ADDON_SIGNUP_CLOSE_DAYS = 3;

type IsoDate = string; // YYYY-MM-DD

function addDays(iso: IsoDate, days: number): IsoDate {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The last day a family can add it: three days before the first day of camp.
// Null when the camp has no start date (then it can't be sold at all).
export function addonLastSignupDay(firstSessionDate: IsoDate | null | undefined): IsoDate | null {
  if (!firstSessionDate || !/^\d{4}-\d{2}-\d{2}$/.test(firstSessionDate)) return null;
  return addDays(firstSessionDate, -ADDON_SIGNUP_CLOSE_DAYS);
}

export function addonSignupOpen(firstSessionDate: IsoDate | null | undefined, today: IsoDate): boolean {
  const last = addonLastSignupDay(firstSessionDate);
  return last !== null && today <= last;
}
