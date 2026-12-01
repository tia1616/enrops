// notifyCampsAudience.ts - "Camps you asked about" (template interest_camps_open).
//
// WHAT IT DOES. A family who filled in a provider's website "Get Notified" form
// (website-lead-intake: tag 'website-notify' plus one tag per interest ticked)
// gets ONE email listing the open camps that match what they asked about, the
// first daily run after those camps are published. A camp is never announced to
// the same family twice; camps published later go out in a later email.
//
// WHY THIS IS A MODULE. index.ts calls serve() at import time and cannot be
// imported by a test. Everything that DECIDES who gets which camp lives here and
// is pinned by notifyCampsAudience.test.ts; index.ts only loads rows and sends.
//
// WHICH CAMP IS "SPRING BREAK". Nothing in enrops stores that. Jessica chose
// (2026-11-30) to derive it from the camp's own dates rather than ask the
// operator to tag every camp:
//   - a ONE-DAY camp outside the summer months  -> a no-school-day camp
//   - otherwise the month the camp STARTS in    -> winter break / spring break / summer
// The month lists are stored per provider (automations.timing_override
// .season_months), defaulting to a US school year. There is NO screen for them
// yet: a provider whose breaks fall elsewhere is changed in SQL until one is
// built (AutomationEditor's TIMING_CONTROLS does not list this template, so a
// Comms save never touches the key). A camp starting in a month
// no list names (May, September...) matches no interest and is never announced:
// silence is recoverable, telling a spring-break family about an October camp
// is not.
//
// TAG VOCABULARY. The interest slugs are website-lead-intake's (INTEREST_RULES
// in its lib.ts) - imported, not retyped, so the two cannot drift.

import { WEBSITE_NOTIFY_TAG } from "../website-lead-intake/lib.ts";
import { isCampProgram } from "../_shared/campProgram.ts";
import { orgToday } from "./welcomeWindow.ts";

export { WEBSITE_NOTIFY_TAG };

export type CampKind = "no-school-day" | "winter-break" | "spring-break" | "summer";

export type SeasonMonths = Record<"winter-break" | "spring-break" | "summer", number[]>;

export const DEFAULT_SEASON_MONTHS: SeasonMonths = {
  "winter-break": [12, 1, 2],
  "spring-break": [3, 4],
  summer: [6, 7, 8],
};

// Display order in the email and in {{camp_kinds}}: soonest-in-the-year last is
// not meaningful, so it follows the form's own order.
const KIND_ORDER: CampKind[] = ["no-school-day", "winter-break", "spring-break", "summer"];

const KIND_LABEL: Record<CampKind, string> = {
  "no-school-day": "no-school day camps",
  "winter-break": "winter break camps",
  "spring-break": "spring break camps",
  summer: "summer camps",
};

/**
 * The provider's month lists, read from automations.timing_override. Anything
 * malformed falls back to the default for THAT season only, so a typo in one
 * list cannot switch off the other two.
 */
export function seasonMonthsFrom(timingOverride: unknown): SeasonMonths {
  const out: SeasonMonths = {
    "winter-break": [...DEFAULT_SEASON_MONTHS["winter-break"]],
    "spring-break": [...DEFAULT_SEASON_MONTHS["spring-break"]],
    summer: [...DEFAULT_SEASON_MONTHS.summer],
  };
  const raw = (timingOverride && typeof timingOverride === "object")
    ? (timingOverride as Record<string, unknown>).season_months
    : null;
  if (!raw || typeof raw !== "object") return out;
  for (const key of Object.keys(out) as Array<keyof SeasonMonths>) {
    const v = (raw as Record<string, unknown>)[key];
    if (!Array.isArray(v)) continue;
    const months = v.filter((m): m is number => Number.isInteger(m) && m >= 1 && m <= 12);
    if (months.length === v.length) out[key] = months; // all-or-nothing per season
  }
  return out;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export interface CampRow {
  id: string;
  class_days?: unknown;
  first_session_date?: string | null;
  end_date?: string | null;
}

/**
 * Which break a camp is for, or null when it is not a camp or its dates name no
 * season. See the header for the rule.
 */
export function campKind(p: CampRow, months: SeasonMonths = DEFAULT_SEASON_MONTHS): CampKind | null {
  if (!isCampProgram(p)) return null;
  const start = p.first_session_date ?? "";
  if (!ISO.test(start)) return null;
  const end = p.end_date && ISO.test(p.end_date) ? p.end_date : start;
  const month = Number(start.slice(5, 7));
  const inSummer = months.summer.includes(month);
  // A one-day camp is a no-school-day camp, EXCEPT in summer: a single July day
  // is not a day off school, it is a short summer camp.
  if (start === end && !inSummer) return "no-school-day";
  if (inSummer) return "summer";
  if (months["winter-break"].includes(month)) return "winter-break";
  if (months["spring-break"].includes(month)) return "spring-break";
  return null;
}

/**
 * One interest tag -> what it asks for. 'summer-camps-2027' asks for summer camps
 * STARTING IN 2027 only: last year's summer signups must not hear about this
 * year's camps under a promise they made about a different summer. A bare
 * 'summer-camps' (no year) means any summer.
 */
export interface InterestWant {
  kind: CampKind;
  year: number | null;
}

export function wantFromTag(tag: string): InterestWant | null {
  switch (tag) {
    case "no-school-day-camps": return { kind: "no-school-day", year: null };
    case "winter-break-camps": return { kind: "winter-break", year: null };
    case "spring-break-camps": return { kind: "spring-break", year: null };
  }
  const m = /^summer-camps(?:-(\d{4}))?$/.exec(tag);
  if (m) return { kind: "summer", year: m[1] ? Number(m[1]) : null };
  return null;
}

export function wantsFromTags(tags: unknown): InterestWant[] {
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((t): t is string => typeof t === "string")
    .map(wantFromTag)
    .filter((w): w is InterestWant => w !== null);
}

export function isNotifySignup(tags: unknown): boolean {
  return Array.isArray(tags) && tags.includes(WEBSITE_NOTIFY_TAG);
}

export interface ClassifiedCamp {
  id: string;
  kind: CampKind;
  startsOn: string; // YYYY-MM-DD
}

export function matches(camp: ClassifiedCamp, wants: InterestWant[]): boolean {
  return wants.some((w) =>
    w.kind === camp.kind && (w.year === null || Number(camp.startsOn.slice(0, 4)) === w.year)
  );
}

export interface PickInput {
  wants: InterestWant[];
  camps: ClassifiedCamp[];        // already filtered to open, upcoming, not partner-run
  alreadyTold: Set<string>;       // program ids this family has been told about
  alreadyBooked: Set<string>;     // program ids this family is registered for
}

/**
 * The camps to put in THIS family's email: matching, not told before, not
 * already booked. Sorted by kind (form order), then start date, then id so the
 * order - and therefore the idempotency key - is stable run to run.
 */
export function pickCamps(input: PickInput): ClassifiedCamp[] {
  return input.camps
    .filter((c) => matches(c, input.wants))
    .filter((c) => !input.alreadyTold.has(c.id) && !input.alreadyBooked.has(c.id))
    .sort((a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
      || a.startsOn.localeCompare(b.startsOn)
      || a.id.localeCompare(b.id)
    );
}

/** "spring break camps", "winter break and spring break camps", "no-school day, winter break and summer camps". */
export function campKindsPhrase(kinds: CampKind[]): string {
  const uniq = KIND_ORDER.filter((k) => kinds.includes(k));
  if (uniq.length === 0) return "camps";
  if (uniq.length === 1) return KIND_LABEL[uniq[0]];
  const stems = uniq.map((k) => KIND_LABEL[k].replace(/ camps$/, ""));
  const last = stems.pop()!;
  return `${stems.join(", ")} and ${last} camps`;
}

/**
 * AT MOST ONE EMAIL A WEEK PER FAMILY (Jessica, 2026-12-01: "we don't want to
 * spam the families"). The cron LOOKS once every morning (the daily run only;
 * the 15-minute sweep skips this template), so the first email goes out the
 * morning after camps are published; after that a family is not emailed again until
 * `minDays` have passed since their last one, and camps published in between
 * wait and go out together in that next email. Stored per provider as
 * automations.timing_override.min_days_between; default 7.
 */
export const DEFAULT_MIN_DAYS_BETWEEN = 7;

export function minDaysBetweenFrom(timingOverride: unknown): number {
  const v = (timingOverride && typeof timingOverride === "object")
    ? (timingOverride as Record<string, unknown>).min_days_between
    : null;
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 60 ? (v as number) : DEFAULT_MIN_DAYS_BETWEEN;
}

/**
 * Is this family due an email? `lastSentIso` is the newest announced_at for their
 * address, or null when they have never had one (then: due now). A value that
 * does not parse counts as never sent, which is the direction that tells a family
 * about camps rather than silently never doing so; the per-camp ledger still
 * stops any camp from being repeated.
 */
export function familyDue(lastSentIso: string | null | undefined, now: Date, minDays: number): boolean {
  if (!lastSentIso) return true;
  const last = Date.parse(lastSentIso);
  if (Number.isNaN(last)) return true;
  // A few hours of slack so a weekly family is not pushed to day 8 because last
  // week's run happened to finish a minute later than this week's started.
  return now.getTime() - last >= minDays * 86400000 - 6 * 3600000;
}

/**
 * THE ONE EXCEPTION TO THE WEEKLY CAP: a camp that STARTS before the family's
 * next weekly slot. Waiting would mean it is never announced at all (the
 * audience only takes camps that have not started), which is how a Friday
 * no-school-day camp published on a Monday would vanish for a family emailed the
 * day before. Such a camp goes out now, with anything else that is waiting.
 */
export function startsBeforeNextSlot(
  camps: ClassifiedCamp[],
  lastSentIso: string | null | undefined,
  minDays: number,
  timeZone: string | null = null,
): boolean {
  if (!lastSentIso) return false; // never emailed = already due; nothing to except
  const last = Date.parse(lastSentIso);
  if (Number.isNaN(last)) return false;
  // The slot's calendar day in the PROVIDER's timezone, because camp dates are
  // local dates: in UTC a 4pm-Pacific send already reads as the next day.
  const nextSlotDay = orgToday(timeZone, new Date(last + minDays * 86400000));
  return camps.some((c) => c.startsOn <= nextSlotDay);
}

/** The newer of two ISO timestamps (either may be missing). */
export function laterIso(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  const ta = Date.parse(a), tb = Date.parse(b);
  if (Number.isNaN(ta)) return b;
  if (Number.isNaN(tb)) return a;
  return ta >= tb ? a : b;
}

/**
 * "Ages 6–10" / "Grades K–5" for a camp card.
 *
 * DENO TWIN of audienceLabel() in src/lib/grades.js (src/ is not part of the
 * deployed function bundle, so the cron cannot import it at runtime; the test
 * can, and does, to pin the two together - same arrangement as
 * _shared/campProgram.ts). Same precedence:
 * age_format wins when the pair it names holds data, otherwise grades, then ages.
 * notifyCampsAudience.test.ts pins the cases. Change one, change the other.
 */
export interface AudienceRow {
  age_format?: string | null;
  age_min?: number | null;
  age_max?: number | null;
  grade_min?: number | null;
  grade_max?: number | null;
}

const unset = (v: unknown) => v === null || v === undefined || v === "" || Number.isNaN(Number(v));
const gradeName = (n: unknown): string | null => {
  if (unset(n)) return null;
  const g = Number(n);
  if (g === 0) return "K";
  if (g < 0) return "Pre-K";
  return String(g);
};

export function audienceLabelDeno(row: AudienceRow | null | undefined): string {
  if (!row) return "";
  const hasGrade = !unset(row.grade_min) || !unset(row.grade_max);
  const hasAge = !unset(row.age_min) || !unset(row.age_max);
  const mode = row.age_format === "grade" && hasGrade ? "grades"
    : row.age_format === "age" && hasAge ? "ages"
    : hasGrade ? "grades" : hasAge ? "ages" : null;
  if (mode === "grades") {
    const lo = gradeName(row.grade_min);
    const hi = gradeName(row.grade_max);
    if (lo != null && hi != null) return lo === hi ? `Grade ${lo}` : `Grades ${lo}–${hi}`;
    if (lo != null) return `Grades ${lo}+`;
    if (hi != null) return `Up to grade ${hi}`;
    return "";
  }
  if (mode === "ages") {
    const lo = unset(row.age_min) ? null : Number(row.age_min);
    const hi = unset(row.age_max) ? null : Number(row.age_max);
    if (lo != null && hi != null) return lo === hi ? `Age ${lo}` : `Ages ${lo}–${hi}`;
    if (lo != null) return `Ages ${lo}+`;
    if (hi != null) return `Up to age ${hi}`;
  }
  return "";
}

/**
 * The send-ledger key. ONE email per family per distinct SET of camps: the same
 * set on a later run is the same key, so a failed announcement stamp (see
 * index.ts sendOne) can never turn into a second email about the same camps.
 * Hashed because a summer list can hold dozens of ids and the key travels in a
 * PostgREST URL (sendLedger.ts PRECHECK_CHUNK_SIZE).
 */
export async function notifyContextKey(email: string, programIds: string[]): Promise<string> {
  const sorted = [...programIds].sort().join(",");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sorted));
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `notify-camps:${email.trim().toLowerCase()}:${hex.slice(0, 24)}`;
}
