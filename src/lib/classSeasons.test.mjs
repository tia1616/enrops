// Pins the one "which seasons are on sale" rule (classSeasons.js), and that it
// orders seasons the same way as SQL term_for_date / term_ordinal (20261123d).
import { termOrdinal, nextTerm, sortTerms, termChoices, isTermOnSale, isClassOnSale, classTermFor, termAfterDateChange, isPastTerm, classSaleStatus } from "./classSeasons.js";

let pass = 0;
let fail = 0;
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.error(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`); }
};
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, `got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

// Same numbers the staging SQL returned for term_ordinal (FA26 107, WI27 108, SP27 109).
eq(termOrdinal("FA26"), 107, "ordinal matches SQL: FA26");
eq(termOrdinal("WI27"), 108, "ordinal matches SQL: WI27");
eq(termOrdinal("SP27"), 109, "ordinal matches SQL: SP27");
eq(termOrdinal("junk"), null, "non-season code has no ordinal");
eq(nextTerm("FA26"), "WI27", "Fall 2026 is followed by Winter 2027");
eq(nextTerm("SU27"), "FA27", "Summer is followed by Fall of the same year");

const dates = { classes_follow_dates: true, active_registration_term: "FA26" };
const manual = { classes_follow_dates: false, active_registration_term: "WI27" };

ok(isTermOnSale(dates, "WI27"), "a January class is on sale in November for a date-following org");
ok(isTermOnSale(dates, "SU27"), "three seasons ahead is on sale");
ok(!isTermOnSale(dates, "FA27"), "four seasons ahead is not on sale yet");
ok(!isTermOnSale(manual, "FA26"), "a season-switching org's old season stays off sale");
ok(isTermOnSale(manual, "WI27"), "a season-switching org's open season is on sale");
ok(!isTermOnSale(manual, "SP27"), "a season-switching org's next season waits for the switch");
ok(!isTermOnSale(dates, null), "a class with no season is not on sale");
ok(!isTermOnSale({ classes_follow_dates: true }, "WI27"), "no open season = nothing on sale");

// THE LAST-SESSION RULE (Jessica 2026-11-24): a running class stays on sale
// until its last session, even after its season has ended.
const winterOpen = { classes_follow_dates: true, active_registration_term: "WI27" };
const fallClass = { term: "FA26" };
ok(isTermOnSale(winterOpen, "FA26"), "an earlier season stays on sale for a date-following org");
// A class_last_sessions row: last session, 8 sessions, 3 left, late joining on.
const row = (last, extra = {}) => ({ last_session: last, sessions_total: 8, sessions_left: 3, late_join_allowed: true, ...extra });
ok(isClassOnSale(winterOpen, fallClass, row("2026-12-10"), "2026-12-03"), "a Fall class still running in December is on sale");
ok(isClassOnSale(winterOpen, fallClass, row("2026-12-10"), "2026-12-10"), "on sale ON its last session day");
ok(!isClassOnSale(winterOpen, fallClass, row("2026-12-10"), "2026-12-11"), "off sale the day after its last session");
ok(!isClassOnSale(winterOpen, fallClass, null, "2026-12-11"), "no known last session: an EARLIER season stays off sale (a failed read must not re-list finished classes)");
ok(isClassOnSale(winterOpen, { term: "WI27" }, null, "2026-12-11"), "no known last session: the open season is on sale (old behaviour)");
ok(isClassOnSale(winterOpen, { term: "SP27" }, null, "2026-12-11"), "no known last session: a later season is on sale (old behaviour)");
const j2s = { classes_follow_dates: false, active_registration_term: "WI27" };
ok(!isClassOnSale(j2s, fallClass, row("2026-12-10"), "2026-12-03"), "a season-switching org's running Fall class stays off sale (unchanged)");
ok(!isClassOnSale(j2s, { term: "WI27" }, row("2027-03-01"), "2027-03-02"), "a season-switching org's FINISHED open-season class drops off");
ok(isClassOnSale(j2s, { term: "WI27" }, row("2027-03-01"), "2027-01-20"), "a season-switching org's running open-season class is on sale");

// LATE JOINING OFF (Jessica 2026-11-24): a class stops selling at its first session.
ok(!isClassOnSale(winterOpen, fallClass, row("2026-12-10", { late_join_allowed: false }), "2026-12-03"),
  "late joining off: a class that has started is off sale");
ok(isClassOnSale(winterOpen, { term: "WI27" }, row("2027-03-01", { late_join_allowed: false, sessions_left: 8 }), "2026-12-03"),
  "late joining off: a class that has NOT started is still on sale");
ok(!isClassOnSale(j2s, { term: "WI27" }, row("2027-03-01", { late_join_allowed: false }), "2027-01-20"),
  "late joining off applies to a season-switching org too");

// The words Programs and Register show - same facts as isClassOnSale.
eq(classSaleStatus(row("2026-12-10"), "2026-12-03")?.label, "In progress · 3 of 8 sessions left", "status: running class");
eq(classSaleStatus(row("2026-12-10"), "2026-12-11")?.state, "finished", "status: finished class");
eq(classSaleStatus(row("2026-12-10", { late_join_allowed: false }), "2026-12-03")?.state, "closed_started", "status: started with late joins off");
eq(classSaleStatus(row("2027-03-01", { sessions_left: 8 }), "2026-12-03"), null, "status: not started = nothing to say");
eq(classSaleStatus(null, "2026-12-03"), null, "status: unknown dates = nothing to say");
// The status and the rule must never disagree.
for (const [r, t] of [[row("2026-12-10"), "2026-12-03"], [row("2026-12-10"), "2026-12-11"], [row("2026-12-10", { late_join_allowed: false }), "2026-12-03"]]) {
  const st = classSaleStatus(r, t);
  const sellable = isClassOnSale(winterOpen, fallClass, r, t);
  ok(sellable === (st?.state !== "finished" && st?.state !== "closed_started"), `status and rule agree (${st?.state})`);
}

// THE BUG: Branching Minds' January classes were filed under Fall.
eq(classTermFor(dates, "2027-01-05"), "WI27", "a class starting Jan 5 is filed under Winter 2027");
eq(classTermFor(dates, "2026-11-30"), "FA26", "a class starting Nov 30 is filed under Fall 2026");
eq(classTermFor(dates, "2026-12-01"), "WI27", "December belongs to the next Winter");
eq(classTermFor(dates, "2026-09-17"), "FA26", "a September class stays Fall when re-saved later (no clamp to the open season)");
eq(classTermFor({ classes_follow_dates: true, active_registration_term: "WI27" }, "2026-09-17"), "FA26",
  "editing a Fall class in Winter does NOT move it into Winter");
eq(classTermFor(dates, "2027-08-02"), "FA27", "a weekly class starting in August is Fall, so school holidays apply");
eq(classTermFor(dates, "2027-08-31"), "FA27", "...and so is one starting August 31");
eq(classTermFor(dates, "2027-07-31"), "SU27", "a weekly class starting in July is Summer");
eq(classTermFor(dates, "2027-08-05", { weekly: false }), "SU27", "a one-time August class stays Summer");
eq(classTermFor(manual, "2027-08-31"), "WI27", "August changes nothing for a season-switching org");

// The pickers never run out: every month for 30 years offers today's season and
// the next four, each a real code.
eq(termChoices("2026-12-10"), ["WI27", "SP27", "SU27", "FA27", "WI28"], "December 2026 offers Winter 2027 through Winter 2028");
eq(termChoices("2026-12-10", ["FA26", "SP27", null, "junk"])[0], "FA26", "a season already in use stays, blanks and junk do not");
eq(sortTerms(["SP27", "FA26", "SU26", "WI27", "FA26"]), ["SU26", "FA26", "WI27", "SP27"], "seasons sort by time, once each");
eq(termChoices(null, []), [], "no date and nothing in use offers nothing rather than crashing");
let ranOut = null;
for (let y = 2026; y < 2056; y++) {
  for (let m = 1; m <= 12; m++) {
    const c = termChoices(`${y}-${String(m).padStart(2, "0")}-15`);
    if (c.length !== 5 || c.some((t) => !/^(WI|SP|SU|FA)\d{2}$/.test(t))) ranOut = ranOut ?? `${y}-${m}: ${c}`;
  }
}
eq(ranOut, null, "every month through 2055 has five seasons to choose from");

eq(classTermFor(dates, null), "FA26", "no first day yet falls back to the open season");
eq(classTermFor(manual, "2027-04-01"), "WI27", "a season-switching org files under its open season (unchanged)");

eq(termAfterDateChange(dates, { current: "FA26", firstMeetingIso: "2027-09-07" }), "FA27", "a draft dated for next fall moves to next fall");
eq(termAfterDateChange(dates, { current: "SU27", firstMeetingIso: "2027-08-31" }), "FA27", "a class moved to late August is Fall");
eq(termAfterDateChange(dates, { current: "SU27", firstMeetingIso: "2027-08-05", oneTime: true }), "SU27", "a one-time August class stays Summer");
eq(termAfterDateChange(dates, { current: "FA26", firstMeetingIso: null }), "FA26", "clearing the date moves nothing");
eq(termAfterDateChange(manual, { current: "FA26", firstMeetingIso: "2027-09-07" }), "FA26", "a season-switching org's weekly class keeps the season they chose");
eq(termAfterDateChange(manual, { current: "SP27", firstMeetingIso: "2027-08-09", camp: true }), "SU27", "a camp follows its dates for everyone");

ok(isPastTerm(dates, "SU26"), "an earlier season is past");
ok(!isPastTerm(dates, "WI27"), "a LATER season is never past");
ok(!isPastTerm(dates, "FA26"), "the open season is not past");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
