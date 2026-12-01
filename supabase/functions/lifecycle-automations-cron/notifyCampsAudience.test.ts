// Pins which camp a "Get Notified" family hears about, and - the part that matters
// most - which they do NOT: a camp in a month no season names, a camp they were
// already told about or already booked, last year's summer, and a weekly class.

import { assert, assertEquals, assertNotEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  audienceLabelDeno, campKind, campKindsPhrase, DEFAULT_SEASON_MONTHS, familyDue, isNotifySignup,
  laterIso, minDaysBetweenFrom, notifyContextKey, pickCamps, seasonMonthsFrom, startsBeforeNextSlot,
  wantFromTag, wantsFromTags,
  type ClassifiedCamp,
} from "./notifyCampsAudience.ts";
// The browser original the Deno twin must agree with.
import { audienceLabel } from "../../../src/lib/grades.js";

Deno.test("weekly cap: never emailed = due; 6 days ago = not due; 7 days ago = due", () => {
  const now = new Date("2026-12-08T15:00:00Z");
  assertEquals(familyDue(null, now, 7), true);
  assertEquals(familyDue("2026-12-02T15:00:00Z", now, 7), false);
  assertEquals(familyDue("2026-12-01T15:00:30Z", now, 7), true); // last week's run ended a bit later
  assertEquals(familyDue("2026-12-07T15:00:00Z", now, 7), false);
  assertEquals(familyDue("garbage", now, 7), true);
});

Deno.test("weekly cap exception: a camp starting before the next weekly slot goes now", () => {
  const last = "2026-12-06T15:00:00Z"; // emailed Sunday; next slot Sunday Dec 13
  const fridayNoSchool: ClassifiedCamp = { id: "f", kind: "no-school-day", startsOn: "2026-12-11" };
  const spring: ClassifiedCamp = { id: "s", kind: "spring-break", startsOn: "2027-03-22" };
  assertEquals(startsBeforeNextSlot([fridayNoSchool], last, 7), true);
  assertEquals(startsBeforeNextSlot([spring], last, 7), false);
  assertEquals(startsBeforeNextSlot([spring, fridayNoSchool], last, 7), true);
  assertEquals(startsBeforeNextSlot([fridayNoSchool], null, 7), false); // never emailed: already due
});

Deno.test("weekly cap exception: the next slot is the provider's local day, not UTC", () => {
  // Sent 4pm Pacific Sun Dec 6 = 00:00 UTC Mon Dec 7. Next slot = Sun Dec 13 Pacific.
  const last = "2026-12-07T00:00:00Z";
  const mondayCamp: ClassifiedCamp = { id: "m", kind: "winter-break", startsOn: "2026-12-14" };
  assertEquals(startsBeforeNextSlot([mondayCamp], last, 7, "America/Los_Angeles"), false);
  assertEquals(startsBeforeNextSlot([mondayCamp], last, 7, "UTC"), true);
});

Deno.test("laterIso picks the newer timestamp, tolerating gaps and garbage", () => {
  assertEquals(laterIso(null, "2026-12-01T15:00:00+00:00"), "2026-12-01T15:00:00+00:00");
  assertEquals(laterIso("2026-12-02T15:00:00+00:00", "2026-12-01T15:00:00.123+00:00"), "2026-12-02T15:00:00+00:00");
  assertEquals(laterIso("2026-12-01T15:00:00+00:00", "2026-12-01T15:00:00.5+00:00"), "2026-12-01T15:00:00.5+00:00");
  assertEquals(laterIso("junk", "2026-12-01T15:00:00Z"), "2026-12-01T15:00:00Z");
  assertEquals(laterIso(null, null), null);
});

Deno.test("weekly cap: default 7, provider override honoured within 1-60", () => {
  assertEquals(minDaysBetweenFrom(null), 7);
  assertEquals(minDaysBetweenFrom({ min_days_between: 14 }), 14);
  assertEquals(minDaysBetweenFrom({ min_days_between: 0 }), 7);
  assertEquals(minDaysBetweenFrom({ min_days_between: "3" }), 7);
});

Deno.test("audienceLabelDeno agrees with src/lib/grades.js audienceLabel", () => {
  const rows = [
    { age_format: "age", age_min: 6, age_max: 10 },
    { age_format: "age", age_min: 7, age_max: 7 },
    { age_format: "age", age_min: 5, age_max: null },
    { age_format: "age", age_min: null, age_max: 12 },
    { age_format: "grade", grade_min: 0, grade_max: 5 },
    { age_format: "grade", grade_min: -1, grade_max: 2 },
    { age_format: "grade", grade_min: 3, grade_max: 3 },
    { age_format: "age", age_min: null, age_max: null, grade_min: 1, grade_max: 4 },
    { age_format: null, grade_min: 2, grade_max: null, age_min: 6, age_max: 9 },
    { age_format: null },
  ];
  for (const r of rows) assertEquals(audienceLabelDeno(r), audienceLabel(r) ?? "", JSON.stringify(r));
});

const WEEK = ["monday", "tuesday", "wednesday", "thursday", "friday"];

Deno.test("campKind: the real J2S camps on 2026-11-30 classify as Jessica would", () => {
  // Happy Valley Annex spring break, Mar 22-26
  assertEquals(campKind({ id: "a", class_days: WEEK, first_session_date: "2027-03-22", end_date: "2027-03-26" }), "spring-break");
  // Dec 21-23 and Dec 28-31 winter break
  assertEquals(campKind({ id: "b", class_days: ["monday", "tuesday", "wednesday"], first_session_date: "2026-12-21", end_date: "2026-12-23" }), "winter-break");
  // Camas Feb 15-19 (WA mid-winter break) - counts as winter break by default
  assertEquals(campKind({ id: "c", class_days: WEEK, first_session_date: "2027-02-15", end_date: "2027-02-19" }), "winter-break");
  // One-day no-school camps, Feb 5 and Apr 19
  assertEquals(campKind({ id: "d", class_days: ["friday"], first_session_date: "2027-02-05", end_date: "2027-02-05" }), "no-school-day");
  assertEquals(campKind({ id: "e", class_days: ["monday"], first_session_date: "2027-04-19", end_date: "2027-04-19" }), "no-school-day");
});

Deno.test("campKind: a one-day camp with no end date is still one day", () => {
  assertEquals(campKind({ id: "x", class_days: ["friday"], first_session_date: "2027-01-29", end_date: null }), "no-school-day");
});

Deno.test("campKind: a one-day camp in summer is a summer camp, not a no-school day", () => {
  assertEquals(campKind({ id: "x", class_days: ["monday"], first_session_date: "2027-07-12", end_date: "2027-07-12" }), "summer");
});

Deno.test("campKind: a weekly class is never a camp, an empty class_days included", () => {
  assertEquals(campKind({ id: "x", class_days: null, first_session_date: "2027-03-22" }), null);
  assertEquals(campKind({ id: "x", class_days: [], first_session_date: "2027-03-22" }), null);
});

Deno.test("campKind: a multi-day camp in a month no season names is announced to nobody", () => {
  assertEquals(campKind({ id: "x", class_days: WEEK, first_session_date: "2026-10-12", end_date: "2026-10-16" }), null);
  assertEquals(campKind({ id: "x", class_days: WEEK, first_session_date: "2027-05-03", end_date: "2027-05-07" }), null);
});

Deno.test("campKind: unusable dates classify as nothing", () => {
  assertEquals(campKind({ id: "x", class_days: WEEK, first_session_date: null }), null);
  assertEquals(campKind({ id: "x", class_days: WEEK, first_session_date: "March 22" }), null);
});

Deno.test("seasonMonthsFrom: a provider's months override the default, season by season", () => {
  const m = seasonMonthsFrom({ season_months: { "spring-break": [3, 4, 5] } });
  assertEquals(m["spring-break"], [3, 4, 5]);
  assertEquals(m["winter-break"], DEFAULT_SEASON_MONTHS["winter-break"]);
  assertEquals(campKind({ id: "x", class_days: WEEK, first_session_date: "2027-05-03", end_date: "2027-05-07" }, m), "spring-break");
});

Deno.test("seasonMonthsFrom: a malformed list falls back for that season only", () => {
  const m = seasonMonthsFrom({ season_months: { "winter-break": [12, "jan"], summer: [7] } });
  assertEquals(m["winter-break"], DEFAULT_SEASON_MONTHS["winter-break"]);
  assertEquals(m.summer, [7]);
  assertEquals(seasonMonthsFrom(null), DEFAULT_SEASON_MONTHS);
  assertEquals(seasonMonthsFrom({}), DEFAULT_SEASON_MONTHS);
});

Deno.test("seasonMonthsFrom: the returned lists are copies, never the shared default", () => {
  const m = seasonMonthsFrom(null);
  m.summer.push(9);
  assertEquals(DEFAULT_SEASON_MONTHS.summer, [6, 7, 8]);
});

Deno.test("wantFromTag: the form's camp tags, and nothing else", () => {
  assertEquals(wantFromTag("spring-break-camps"), { kind: "spring-break", year: null });
  assertEquals(wantFromTag("summer-camps-2027"), { kind: "summer", year: 2027 });
  assertEquals(wantFromTag("summer-camps"), { kind: "summer", year: null });
  for (const t of ["website-notify", "after-school", "birthday-parties", "preschool-steam", "lego", "grade-K", "su26-camp-family"]) {
    assertEquals(wantFromTag(t), null, t);
  }
  assertEquals(wantsFromTags(null), []);
  assertEquals(wantsFromTags(["website-notify", "spring-break-camps", 7]).length, 1);
});

Deno.test("isNotifySignup: only the website-notify tag counts", () => {
  assert(isNotifySignup(["website-notify", "lego"]));
  assert(!isNotifySignup(["spring-break-camps"])); // interest without the form tag: not a /notify signup
  assert(!isNotifySignup(null));
});

const spring1: ClassifiedCamp = { id: "p-robot", kind: "spring-break", startsOn: "2027-03-22" };
const spring2: ClassifiedCamp = { id: "p-mario", kind: "spring-break", startsOn: "2027-03-22" };
const winter: ClassifiedCamp = { id: "w-1", kind: "winter-break", startsOn: "2026-12-21" };
const summer26: ClassifiedCamp = { id: "s-26", kind: "summer", startsOn: "2026-07-06" };
const summer27: ClassifiedCamp = { id: "s-27", kind: "summer", startsOn: "2027-07-05" };

Deno.test("pickCamps: a spring-break family gets both spring camps and nothing else", () => {
  const got = pickCamps({
    wants: wantsFromTags(["website-notify", "spring-break-camps", "lego"]),
    camps: [winter, spring2, spring1, summer27],
    alreadyTold: new Set(), alreadyBooked: new Set(),
  });
  assertEquals(got.map((c) => c.id), ["p-mario", "p-robot"]);
});

Deno.test("pickCamps: never a camp they were told about, never one they booked", () => {
  const got = pickCamps({
    wants: wantsFromTags(["spring-break-camps", "winter-break-camps"]),
    camps: [winter, spring1, spring2],
    alreadyTold: new Set(["p-robot"]), alreadyBooked: new Set(["w-1"]),
  });
  assertEquals(got.map((c) => c.id), ["p-mario"]);
});

Deno.test("pickCamps: 'summer-camps-2027' does not hear about summer 2026", () => {
  const got = pickCamps({
    wants: wantsFromTags(["summer-camps-2027"]),
    camps: [summer26, summer27],
    alreadyTold: new Set(), alreadyBooked: new Set(),
  });
  assertEquals(got.map((c) => c.id), ["s-27"]);
});

Deno.test("pickCamps: no camp interest, no camps", () => {
  assertEquals(pickCamps({
    wants: wantsFromTags(["website-notify", "after-school", "robotics"]),
    camps: [winter, spring1, summer27], alreadyTold: new Set(), alreadyBooked: new Set(),
  }), []);
});

Deno.test("pickCamps: order is kind, then date - the same set always comes out the same way", () => {
  const wants = wantsFromTags(["summer-camps-2027", "spring-break-camps", "winter-break-camps"]);
  const a = pickCamps({ wants, camps: [summer27, spring1, winter], alreadyTold: new Set(), alreadyBooked: new Set() });
  const b = pickCamps({ wants, camps: [winter, summer27, spring1], alreadyTold: new Set(), alreadyBooked: new Set() });
  assertEquals(a.map((c) => c.id), ["w-1", "p-robot", "s-27"]);
  assertEquals(b.map((c) => c.id), a.map((c) => c.id));
});

Deno.test("campKindsPhrase reads as a sentence", () => {
  assertEquals(campKindsPhrase(["spring-break", "spring-break"]), "spring break camps");
  assertEquals(campKindsPhrase(["summer", "winter-break"]), "winter break and summer camps");
  assertEquals(campKindsPhrase(["summer", "no-school-day", "spring-break"]), "no-school day, spring break and summer camps");
});

Deno.test("notifyContextKey: same family + same set = same key, whatever the order", async () => {
  const a = await notifyContextKey("Pat@Example.com ", ["p-robot", "p-mario"]);
  const b = await notifyContextKey("pat@example.com", ["p-mario", "p-robot"]);
  assertEquals(a, b);
  assert(a.startsWith("notify-camps:pat@example.com:"));
  assertNotEquals(a, await notifyContextKey("pat@example.com", ["p-robot", "p-mario", "s-27"]));
  assertNotEquals(a, await notifyContextKey("sam@example.com", ["p-robot", "p-mario"]));
  // Short enough to batch 50 to a pre-check request (sendLedger PRECHECK_CHUNK_SIZE).
  assert(a.length < 120);
});
