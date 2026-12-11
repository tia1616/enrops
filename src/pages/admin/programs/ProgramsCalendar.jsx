// /admin/programs
// Calendar/list view of scheduled programs for a selected term.
// Row-level "Change class" affordance lets an admin swap a program's curriculum.
// Live enrollment count = registrations.payment_status='paid' (excluding cancelled).
// Multi-tenant: scoped by the caller's organization_id.
//
// Two view modes:
//   - calendar: programs grouped by day-of-week, sorted by start_time (default)
//   - by_school: programs grouped by program_location, sorted by day/time within school

// useRef is load-bearing, not decorative: the panel's row-resync effect compares
// against the row it was last seeded from. Adding the hook without adding the
// import white-screened /admin/programs while npm run build and 76 unit tests all
// passed - JSX is never type-checked, so a missing binding is a RUNTIME
// ReferenceError, invisible to every static gate.
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useOutletContext } from "react-router-dom";
import { supabase } from "../../../lib/supabase.js";
import { useAdminNarrow, tapTarget } from "../../../lib/adminViewport.js";
import EditProgramCurriculumModal from "./EditProgramCurriculumModal.jsx";
import CancelClassModal from "./CancelClassModal.jsx";
import MessageFamiliesModal from "./MessageFamiliesModal.jsx";
import RescheduleSessionModal from "./RescheduleSessionModal.jsx";
import ShareProgram from "../../../components/ShareProgram.jsx";
// The camp vocabulary, shared with the builder so the two forms cannot drift on
// which days a camp may run, how a day is toggled, or what a half day is called.
import { CAMP_WEEKDAYS, toggleCampDay, isCampDayLength, campDayLengthOptions } from "../../../lib/campCycle.js";
import { isCampProgram, firstMeetingDayOnOrAfter, campDayMismatchMessage } from "../../../lib/programSchedule.js";
import { describeScheduleSteps } from "../../../lib/priceSchedule.js";
import FamiliesPayNote, { useOrgFeeConfig } from "../../../components/FamiliesPayNote.jsx";
import ShareLink from "../../../components/ShareLink.jsx";
import EnnieTip from "../../../components/EnnieTip.jsx";
const GettingStartedCard = lazy(() => import("./GettingStartedCard.jsx"));
import EmbedSnippet from "../../../components/EmbedSnippet.jsx";
import { buildCatalogUrl } from "../../../lib/regLinks.js";
import { WAITLIST_STATUS } from "../../../lib/waitlistState.js";
import { enrolledSeats, enrollmentBreakdown } from "../../../lib/enrollmentSummary.js";
import { fetchOrgTerms, formatTermLabel } from "../../../lib/terms.js";
import { isTermOnSale, classSaleStatus, termAfterDateChange } from "../../../lib/classSeasons.js";
import { getPermissions } from "../../../lib/permissions.js";
import { pixelWorkflowCreated } from "../../../lib/metaPixel.js";
// Only the two helpers this file does not already have of its own. Its local
// to24h/to12hText/formatTime stay as they are — swapping them out is a separate
// change with its own blast radius across a 3,000-line file.
import { durationMinutes, addMinutes24h, earlyReleaseLine } from "../../../lib/timeText.js";
import { PROGRAM_DESCRIPTION_MAX, describeDescriptionLength } from "../../../lib/programText.js";
import { GRADE_OPTIONS, audienceMode, audiencePatch, rangeBackwards, rangeBackwardsMessage } from "../../../lib/grades.js";
import EarlyBirdRow, { useEarlyBirdPreview, earlyBirdPatch } from "../../../components/EarlyBirdRow.jsx";
import PriceTierField from "../../../components/PriceTierField.jsx";
import {
  publishBlockedByStripe,
  publishBlockedByMissingDate,
  PUBLISH_NEEDS_DATE,
  publishErrorMessage,
  PUBLISH_GATE_CTA,
  PUBLISH_GATE_CTA_SAVE,
  PUBLISH_GATE_WHY,
  PUBLISH_GATE_STAYS_DRAFT_HINT,
  STRIPE_CONNECT_ROUTE,
} from "../../../lib/publishGate.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";   // indigo - primary actions (Figma)

// Indexed by Date.getDay() (0 = Sunday) — used to warn when a program's first
// session date falls on a different weekday than its selected day-of-week.
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const VIOLET = "#8C88FF";
const CREAM = "#FBFBFB";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
// Matches the RED on Payments, so "you've hit the limit" is the same colour the
// admin already uses for that meaning.
const RED = "#b53737";
const PANEL = "#fff";

const AMBER = "#a16207";
const ENROPS_GOLD = "#F8A638";  // brand warm accent (matches the email/brand palette)
const OK_GREEN = "#3a7c3a";

const DAYS_OF_WEEK = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

// Mirror of the SQL function term_to_school_year() in
// supabase/migrations/20260601_district_calendars.sql. Update both together
// if the term naming convention ever changes.
function termToSchoolYearJs(term) {
  if (typeof term !== "string" || term.length < 4) return null;
  const prefix = term.slice(0, 2).toUpperCase();
  const yy = parseInt(term.slice(2), 10);
  if (!Number.isFinite(yy)) return null;
  if (prefix === "FA") return `20${String(yy).padStart(2, "0")}-20${String(yy + 1).padStart(2, "0")}`;
  if (prefix === "WI" || prefix === "SP") return `20${String(yy - 1).padStart(2, "0")}-20${String(yy).padStart(2, "0")}`;
  return null;
}
const DAY_LABELS = {
  monday: "Monday", tuesday: "Tuesday", wednesday: "Wednesday",
  thursday: "Thursday", friday: "Friday", saturday: "Saturday", sunday: "Sunday",
};

// programs.day_of_week is stored Title-Case ("Wednesday") — the public catalog
// echoes the column directly and the VIP bundle matches fall<->winter/spring on
// `=`, so case matters. Normalize on read (older rows and the pre-fix wizard
// wrote lowercase, which made the day picker below render blank because no
// option matched) and always write Title-Case back.
function titleDay(d) {
  if (typeof d !== "string" || !d) return "";
  return d.charAt(0).toUpperCase() + d.slice(1).toLowerCase();
}

export default function ProgramsCalendar() {
  const { user, org, orgMember } = useOutletContext();
  // A registration operator whose Stripe isn't connected can't be paid, so the
  // share and embed controls are withheld until it is. Deliberately `=== false`
  // rather than `!`: while the org is still loading, stripe_charges_enabled is
  // undefined, and the safe direction is to leave the buttons alone rather than
  // yank them from someone who IS connected.
  //
  // `uses_enrops_registration !== false` matches the class-schedule gate below:
  // an org that takes registration OUTSIDE enrops will never connect Stripe
  // here, so without this it gets a "Connect Stripe" prompt it can never clear.
  const cannotBePaidYet =
    org?.instructor_pay_model === "enrops_platform" &&
    org?.uses_enrops_registration !== false &&
    org?.stripe_charges_enabled === false;
  const perm = getPermissions(orgMember?.role);
  // Term starts empty — we don't guess a hardcoded term. fetchOrgTerms picks
  // the org's default (in-progress today, else next starting, else most recent
  // past) once orgId is known.
  const [term, setTerm] = useState(null);
  const [termOptions, setTermOptions] = useState([]); // [{ value, label }]
  const [termsLoaded, setTermsLoaded] = useState(false); // org_terms fetch resolved
  const [viewMode, setViewMode] = useState("calendar");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [programs, setPrograms] = useState([]);
  const [enrollmentByProgram, setEnrollmentByProgram] = useState({});
  const [curricula, setCurricula] = useState([]);
  const [editingProgram, setEditingProgram] = useState(null);
  const [editingFacility, setEditingFacility] = useState(null); // program object or null
  const [bulkCopyOpen, setBulkCopyOpen] = useState(false);

  async function saveFacility({ programId, requested_at, approved_at, notes }) {
    const payload = {
      facility_requested_at: requested_at || null,
      facility_approved_at: approved_at || null,
      facility_notes: (notes ?? "").trim() || null,
    };
    const { error: updErr } = await supabase
      .from("programs")
      .update(payload)
      .eq("id", programId);
    if (updErr) throw updErr;
    setPrograms((prev) => prev.map((p) => (p.id === programId ? { ...p, ...payload } : p)));
  }

  // Flip a program from draft → open. The only place this was possible until
  // now was a direct SQL update — operators had to ask for help. Self-serve.
  async function publishProgram(programId) {
    // Stripe gate, second line of defence. The buttons that call this are
    // already replaced by a Connect link when the org can't be paid (see
    // ProgramRow and ExpandedProgramPanel), so reaching this branch means the
    // click came from somewhere those checks don't cover — a stale render, or
    // devtools. The database trigger is the third and last line; this one exists
    // so the operator gets a sentence instead of a Postgres error.
    const target = programs.find((p) => p.id === programId);
    if (publishBlockedByMissingDate(target)) {
      alert(`${PUBLISH_NEEDS_DATE} Set the first class date under Expand and save it, then publish. It stays a draft until then.`);
      return;
    }
    if (publishBlockedByStripe(org, target)) {
      alert(`${PUBLISH_GATE_WHY} Connect Stripe on the Payments screen, then publish. ${PUBLISH_GATE_STAYS_DRAFT_HINT}`);
      return;
    }
    if (!confirm("Publish this program? It'll show in marketing campaigns and the public catalog.")) return;
    const { error: pubErr } = await supabase
      .from("programs")
      .update({ status: "open" })
      .eq("id", programId);
    if (pubErr) {
      alert(`Couldn't publish: ${publishErrorMessage(pubErr)}`);
      return;
    }
    // Advertising conversion. This is the path a wizard DRAFT takes to become
    // customer-facing, and it is the one a browser hook is most likely to miss:
    // the program was created in one session and published in another. Path 3
    // of 3 - see pixelWorkflowCreated.
    //
    // Unpublishing and republishing fires again. That is correct under "every
    // save", which is the agreed definition, not first-only.
    pixelWorkflowCreated();
    setPrograms((prev) => prev.map((p) => (p.id === programId ? { ...p, status: "open" } : p)));
  }

  // Flip open → draft so the operator can pause a program without deleting it
  // (a typo, a rethink, a cancellation in negotiation). Hides it from the
  // public catalog and marketing audience filters again.
  async function unpublishProgram(programId) {
    // The gate grandfathers a class that was ALREADY live when Stripe went away
    // — it stays live and stays editable. Unpublishing surrenders that: the row
    // stops being grandfathered the moment it leaves 'open', and publishing it
    // again is a new transition the trigger will refuse. So for these programs
    // this button is a one-way door, and it has to say so BEFORE the click, not
    // afterwards when the Publish control has turned into "Connect Stripe".
    const target = programs.find((p) => p.id === programId);
    const oneWay = publishBlockedByStripe(org, target);
    // TWO WAYS IN, TWO SETS OF WORDS. This writes status='draft', which is both
    // "unpublish a live class" and "reopen a cancelled one" — so the Reopen
    // control on a cancelled class reuses it rather than threading a second
    // action through six components. Reusing the FUNCTION is right; inheriting
    // its COPY was not. Caught by clicking Reopen on staging and reading the
    // dialog: a cancelled class was asked "Unpublish this program? It'll be
    // hidden from the public catalog" — it is not published, it is already
    // hidden, and the sentence describes the opposite of what the button does.
    const fromCancelled = target?.status === "cancelled";
    const stripeNote = oneWay
      ? "\n\nHeads up: because Stripe isn't connected, you won't be able to publish it until it is."
      : "";
    const question = fromCancelled
      // Draft IS excluded from the instructor schedule board as of 2026-08-31,
      // so this sentence had to change with it: it used to promise the class
      // "will come back on your instructor schedule", which is now the opposite
      // of what reopening does. Publishing is what puts it back.
      ? `Reopen this class as a draft? It won't be offered to families until you publish it, and it won't appear on your instructor schedule until it is.${stripeNote}`
      // BOTH BRANCHES WRITE status:"draft", so both inherit the new rule - and
      // this is the branch where it BITES. Reopening a cancelled class touches
      // one nobody is teaching; unpublishing is used on a LIVE class that may
      // have a confirmed instructor, who now loses it from their portal without
      // being told. Saying only "hidden from the public catalog" while a staffed
      // class silently leaves two schedules is the same defect the branch above
      // was just fixed for.
      : `Unpublish this program? It'll be hidden from the public catalog, stop appearing in marketing campaigns, and come off your schedule board and any assigned instructor's portal until you publish it again. Existing registrations are unaffected.${stripeNote}`;
    if (!confirm(question)) return;
    const { error: unpubErr } = await supabase
      .from("programs")
      .update({ status: "draft" })
      .eq("id", programId);
    if (unpubErr) {
      alert(`Couldn't ${fromCancelled ? "reopen" : "unpublish"}: ${unpubErr.message}`);
      return;
    }
    setPrograms((prev) => prev.map((p) => (p.id === programId ? { ...p, status: "draft" } : p)));
  }

  // Cancel a class: it stops being offered, drops off the instructor schedule
  // board (which already excludes 'cancelled'), and every registration, refund
  // and payment record stays attached to it.
  //
  // NEW ACTION. Nothing in the product could cancel a class before this — the two
  // cancelled classes on production were set by hand in SQL. 'cancelled' is an
  // existing allowed value of programs_status_check, so this needs no migration
  // and no new status for the rest of the system to learn.
  // Returns {ok} so a caller can react, instead of only alerting. CancelClassModal
  // needs to know whether it worked before it offers to tell the families.
  //
  // .select("id") AND A ZERO-ROW CHECK, not just `if (error)`. RLS refusing an
  // UPDATE is not an error: the row falls outside the policy, Postgres updates
  // ZERO rows and PostgREST returns success. So the old version would have shown
  // no alert, flipped the row to "cancelled" on screen, and left the class open
  // in the database - the same silent-save defect fixed in Rosters.jsx, sitting
  // in the one function whose whole job is taking a class off the schedule.
  async function cancelProgram(programId) {
    const { data, error: cancelErr } = await supabase
      .from("programs")
      .update({ status: "cancelled" })
      .eq("id", programId)
      .select("id");
    if (cancelErr) {
      alert(`Couldn't cancel: ${cancelErr.message}`);
      return { ok: false, message: cancelErr.message };
    }
    if (!Array.isArray(data) || data.length === 0) {
      const message = "Nothing was cancelled. You may not have permission to change this class.";
      alert(message);
      return { ok: false, message };
    }
    // CANCELLING UNASSIGNS. Jessica, 2026-09-08: "cancel a class, withdraw the
    // instructor... then they are open to be reassigned."
    //
    // Until today cancelling only set programs.status and left every assignment
    // row 'confirmed', so the platform still believed those instructors were
    // teaching classes that do not exist. That single omission produced four
    // separate bugs in one day - a blocked reassignment, a reminder email chasing
    // an instructor about a dead class, and two screens that had to be taught to
    // ask "is this class still real?". Withdrawing here removes the cause instead
    // of teaching each reader about it: 'withdrawn' is a status the conflict
    // trigger, the offer paths and the portal already understand.
    //
    // Pay already earned is NOT affected: v_effective_pay_lines is built from
    // session_delivery_confirmations and LEFT JOINs the assignment without
    // filtering its status, so a day already confirmed as taught keeps its line.
    //
    // 'withdrawn'/'declined' are skipped so an instructor who had already turned
    // this class down is not silently rewritten into a withdrawal by us.
    const { error: unassignErr } = await supabase
      .from("program_assignments")
      .update({ status: "withdrawn" })
      .eq("program_id", programId)
      .not("status", "in", '("withdrawn","declined")');
    if (unassignErr) {
      // The class IS cancelled - that write succeeded. Say what did not happen
      // rather than swallowing it, because the leftover is exactly the bug this
      // removes: the instructor stays booked and cannot be reassigned elsewhere.
      console.error("[cancelProgram] unassign failed:", unassignErr.message);
      alert(`Class cancelled, but its instructor could not be released: ${unassignErr.message}\n\nThey may still show as booked for it. Try cancelling again, or tell us.`);
    }
    setPrograms((prev) => prev.map((p) => (p.id === programId ? { ...p, status: "cancelled" } : p)));
    return { ok: true };
  }

  // Remove a class from the schedule — by deleting it when the database will
  // genuinely allow that, and by cancelling it when it will not.
  //
  // THE GATE AND THE DATABASE USED TO DISAGREE, and Jessica hit it on Forest Park
  // Monday. This check excluded cancelled registrations; the FOREIGN KEY on
  // registrations.program_id does not. Her one blocker was a registration she had
  // already cancelled and refunded herself — so the check passed, the DELETE was
  // attempted, Postgres refused it, and she was shown the raw constraint text.
  // She did everything right and the screen told her about a table.
  //
  // Deleting is not the answer even where it looks possible: that row holds a
  // $240 refund. Erasing it to tidy a board is the wrong trade, and it is why the
  // "only history left" case CANCELS rather than force-deletes.
  //
  // Three states, three sentences, none claiming another's:
  //   families still hold a place -> refuse; refund or cancel them first
  //   families still waiting     -> refuse; take them off the list first
  //   only history attached      -> delete is impossible; offer to cancel
  //   nothing attached at all    -> delete, as before
  async function deleteProgram(programId) {
    // Real-time registration check, not a stale enrollment count from page load.
    // THREE counts, because there are three different reasons a class cannot just
    // be deleted, and each needs its own sentence. A single "total" was a proxy
    // broader than the claim built on it: it counted WAITLIST rows too, so a class
    // with three families queued and nobody enrolled would have been described as
    // having "3 past registrations on file — cancellations and refunds", and the
    // offered Cancel would have left those three still holding queue positions and
    // live invite links on a class no longer being offered, with nothing telling
    // them. Reachable the moment the waitlist ships.
    const [activeRes, waitingRes, historyRes] = await Promise.all([
      supabase
        .from("registrations")
        .select("id", { count: "exact", head: true })
        .eq("program_id", programId)
        // Waiting children are not enrolled, so they must not inflate this count.
        .neq("status", WAITLIST_STATUS)
        .is("cancelled_at", null),
      supabase
        .from("registrations")
        .select("id", { count: "exact", head: true })
        .eq("program_id", programId)
        .eq("status", WAITLIST_STATUS),
      supabase
        .from("registrations")
        .select("id", { count: "exact", head: true })
        .eq("program_id", programId)
        .neq("status", WAITLIST_STATUS)
        .not("cancelled_at", "is", null),
    ]);
    if (activeRes.error || waitingRes.error || historyRes.error) {
      // FAIL CLOSED. Not being able to count is not the same as counting zero,
      // and the destructive branch is the one that runs on a wrong zero.
      const firstErr = activeRes.error ?? waitingRes.error ?? historyRes.error;
      alert(`Couldn't check registrations: ${firstErr.message}`);
      return;
    }
    const active = activeRes.count ?? 0;
    const waiting = waitingRes.count ?? 0;
    const history = historyRes.count ?? 0;

    if (active > 0) {
      // CHILDREN, NOT FAMILIES. `active` counts REGISTRATIONS, and a registration
      // is one child's place — one family can hold several. Saying "families"
      // would have reported Happy Valley Saturday, which has 6 active
      // registrations across 3 families, as "6 families still have a place".
      // Caught by running the count against real per-tenant data rather than by
      // reading the sentence: the branch I first tested happened to land on a
      // one-child class, where the wrong word is accidentally true.
      alert(
        `${active} ${active === 1 ? "child still has" : "children still have"} a place in this class. `
        + "Refund or cancel those places first, or unpublish the class instead of removing it.",
      );
      return;
    }

    // WAITING FAMILIES ARE NOT HISTORY. They are live people expecting a place,
    // and nothing on this screen can tell them the class has gone — so this
    // refuses rather than offering a Cancel that would strand them silently,
    // still holding a queue position and possibly a live invite link.
    if (waiting > 0) {
      alert(
        `${waiting} ${waiting === 1 ? "family is" : "families are"} on the waiting list for this class. `
        + "Take them off the waiting list first — they're expecting a place, and removing "
        + "the class won't tell them.",
      );
      return;
    }

    if (history > 0) {
      const ok = confirm(
        `Nobody holds a place in this class, but it still has ${history} past `
        + `registration${history === 1 ? "" : "s"} on file — cancellations and refunds. `
        + "Deleting the class would erase that record, so it can't be deleted.\n\n"
        + "Cancel it instead? It stops being offered to families and drops off your "
        + "instructor schedule, and the records stay.",
      );
      if (!ok) return;
      await cancelProgram(programId);
      return;
    }

    if (!confirm("Delete this class permanently? This can't be undone.")) return;
    const { error: delErr } = await supabase
      .from("programs")
      .delete()
      .eq("id", programId);
    if (delErr) {
      // Should now be unreachable for the registrations FK, but nine other tables
      // reference programs (attendance, payouts, assignments, roster sends...).
      // If one of them refuses, say so in words rather than handing over
      // Postgres's sentence about a constraint.
      // ONLY 23503 PROVES A DEPENDENCY. Asserting "something else refers to it"
      // for every error sends an operator whose session simply lapsed hunting for
      // a dependency that does not exist — the same untrue-sentence class this
      // whole function was rewritten to remove. Nine tables reference programs
      // (attendance, payouts, assignments, roster sends...), so the FK case is
      // real and worth naming; every other case gets an honest "couldn't".
      const isDependency = delErr.code === "23503";
      alert(
        isDependency
          ? "Couldn't delete this class — something else in the system still refers to it. "
            + "You can cancel it instead, which hides it and keeps the records.\n\n"
            + `Details: ${delErr.message}`
          : "Couldn't delete this class. Nothing has been changed — reload and try again.\n\n"
            + `Details: ${delErr.message}`,
      );
      return;
    }
    setPrograms((prev) => prev.filter((p) => p.id !== programId));
  }

  // Generic field update used by the inline expand-edit form. Mirrors the
  // facility-save pattern. Updates local state on success so the row reflects
  // the change without a full reload.
  async function updateProgramFields(programId, patch) {
    const { error: updErr } = await supabase
      .from("programs")
      .update(patch)
      .eq("id", programId);
    if (updErr) throw updErr;
    // Putting a camp on (or off) a price schedule makes the DATABASE rewrite its
    // price and early bird (programs_follow_price_schedule), so the patch alone
    // would leave the old price on screen under a "Saved". Read back what was stored.
    let stored = {};
    if ("price_schedule_id" in patch) {
      const { data: row } = await supabase.from("programs")
        .select("price_cents, early_bird_price_cents, early_bird_deadline, early_bird_opt_out, price_schedule_step, price_schedule_full_cents, discounts_wait_through")
        .eq("id", programId).maybeSingle();
      if (row) stored = row;
    }
    // NEW DATES PUT IT IN ANOTHER SEASON. This page shows one season at a time, so
    // open the one it moved to: left here the row would vanish on the next load
    // and look deleted. The reload reads its new dates fresh.
    if (patch.term && patch.term !== term) {
      const moved = programs.find((p) => p.id === programId);
      await addTermToPicker(patch.term);
      setMovedNotice({ term: patch.term, name: moved?.curriculum || "This class" });
      setTerm(patch.term);
      return { datesStale: false };
    }
    setPrograms((prev) => prev.map((p) => (p.id === programId ? { ...p, ...patch, ...stored } : p)));
    // The derived session dates + "N sessions" count shown on the row (the pill, the
    // expanded dates list, Copy list) come from a bulk per-term RPC loaded once, so any
    // save that changes the schedule leaves them stale until a reload -- a "✓ Saved"
    // over a stale number. Refetch THIS one program's schedule and merge it so the row
    // reflects the save immediately (honest state). Only when a schedule-affecting field
    // actually changed, to avoid a needless round-trip on price/room/capacity edits.
    // early_release_start_time belongs here: setting it ADDS the occasional
    // early-release dates back as real sessions and clearing it removes them
    // again, so it changes the derived list exactly as much as day_of_week does.
    // Found by clicking it on staging -- the save succeeded, the row said
    // "Saved", and the dates underneath still showed 16 Sep struck through until
    // a full page reload. That is the stale-number-under-a-tick this list exists
    // to prevent. The end time rides along so a pair set together is one refetch.
    const SCHEDULE_KEYS = ["first_session_date", "session_count", "end_date", "schedule_mode", "program_location_id", "day_of_week", "early_release_start_time", "early_release_end_time"];
    if (SCHEDULE_KEYS.some((k) => k in patch)) {
      // Same re-derive + merge the in-context skip uses — one helper, so a
      // future change to how dates refresh can't drift between the two paths.
      const fresh = await refreshProgramSchedule(programId);
      // ORDER MATTERS, AND IT USED TO BE WRONG. The drift flag was cleared BEFORE
      // this refetch, on the reasoning that a schedule save re-materializes
      // session_count and is therefore drift-free by construction. True of the
      // DATABASE — but the badge describes the SCREEN, and if the refetch then
      // failed, the badge was gone and the dates under it were stale. The failure
      // removed the one warning that would have said so. Clear it only once the
      // dates on screen are actually current.
      if (fresh) {
        setDriftByProgram((prev) => {
          if (!(programId in prev)) return prev;
          const next = { ...prev };
          delete next[programId];
          return next;
        });
      }
      return { datesStale: !fresh };
    }
    return { datesStale: false };
  }

  // Re-derive ONE program's schedule and merge it into state, so a change made
  // outside the field-save path (an in-context "mark no-school day") updates the
  // dates the row + expanded panel show, without a full reload. Same read the
  // field-save refetch uses; single source of truth is the SQL derivation.
  // Returns TRUE if the dates on screen are now current, FALSE if the re-read
  // failed and they are stale.
  //
  // THIS USED TO SWALLOW. Every failure went to console.warn and the caller
  // carried on, so a save that could not refresh looked identical to one that
  // did: the row said "✓ Saved" over dates that had not moved, with the only
  // evidence in a console nobody has open. That is the exact symptom Jessica
  // reported on 2026-08-20 and could not reproduce afterwards — which is the
  // signature of an intermittent failure with its error thrown away. The dates
  // themselves were never wrong; every derived list on prod matches its stored
  // session_count. What was wrong was the screen, silently.
  async function refreshProgramSchedule(programId) {
    try {
      const { data: sched, error: schErr } = await supabase.rpc(
        "derive_program_session_schedule",
        { p_program_id: programId },
      );
      if (schErr) throw schErr;
      // session_time must be carried here too. The batch loader
      // (programs_with_session_schedule) supplies it on page load, so dropping
      // it here would make an early-release time disappear the moment the
      // schedule was re-read after an edit.
      const arr = (sched ?? []).map((r) => ({
        date: r.entry_date, kind: r.kind, reason: r.reason,
        session_time: r.session_time, session_end_time: r.session_end_time,
      }));
      setSessionDatesByProgram((prev) => ({ ...prev, [programId]: arr }));
      return true;
    } catch (e) {
      // Still logged, because a trace is useful when someone does go looking —
      // but console is no longer the ONLY place this lands. The boolean is what
      // the caller acts on.
      console.error("[ProgramsCalendar] couldn't refresh derived dates:", e?.message ?? e);
      return false;
    }
  }

  // Copy a program into another term — same location/day/time/curriculum/price,
  // just a different term/class. Server-side RPC so it copies every column on
  // the row, not just the subset this view happens to select. New row always
  // lands as status='draft' with no first-session-date, so it never appears
  // live before the operator reviews it and picks real dates.
  async function duplicateProgram(programId, targetTerm) {
    const newId = await copyOneProgram(programId, targetTerm);
    await addTermToPicker(targetTerm);
    return newId;
  }

  // The one call that copies a row. Both the per-class Copy and the bulk Copy go
  // through it, so a class copied either way is the same draft.
  async function copyOneProgram(programId, targetTerm) {
    const { data: newId, error: dupErr } = await supabase.rpc("duplicate_program", {
      p_program_id: programId,
      p_target_term: targetTerm,
    });
    if (dupErr) throw dupErr;
    return newId;
  }

  // Bulk copy: the SAME duplicate_program, once per class, one at a time so a
  // failure names the class it happened on and the rest still copy. The term
  // picker is refreshed once at the end, not once per class.
  async function duplicatePrograms(programList, targetTerm) {
    const copied = [];
    const failed = [];
    for (const p of programList) {
      try {
        await copyOneProgram(p.id, targetTerm);
        copied.push(p);
      } catch (err) {
        failed.push({ program: p, message: err?.message ?? String(err) });
      }
    }
    if (copied.length > 0) await addTermToPicker(targetTerm);
    return { copied, failed };
  }

  async function addTermToPicker(targetTerm) {
    // The copy can land in a term the picker has never listed (Jeff copied to
    // Winter but the term picker still showed only Fall, so the draft was
    // unreachable). Refresh the term list so the new term is selectable. The
    // duplicate_program RPC has already committed the row, so org_terms sees it;
    // still, guarantee the target is present in case the read is momentarily
    // behind, so the picker can never omit a term we just wrote into.
    // Add the target to the picker. Prefer a full refresh from org_terms, but
    // NEVER clobber the existing list when the refetch comes back empty:
    // fetchOrgTerms resolves to { terms: [] } on an RLS/transient error (it
    // does not throw), and rebuilding from [] would wipe FA26/etc. and leave
    // only the new term. So replace only when the refetch actually returned
    // terms; otherwise just merge the target into whatever we already have.
    const mergeTarget = (list) =>
      (list ?? []).some((o) => o.value === targetTerm)
        ? (list ?? [])
        : [...(list ?? []), { value: targetTerm, label: formatTermLabel(targetTerm) }];
    let refreshed = [];
    try {
      const { terms } = await fetchOrgTerms(org.id);
      refreshed = Array.isArray(terms) ? terms : [];
    } catch {
      refreshed = [];
    }
    if (refreshed.length > 0) {
      const opts = refreshed.map((t) => ({ value: t.term, label: formatTermLabel(t.term) }));
      setTermOptions(mergeTarget(opts));
    } else {
      setTermOptions((prev) => mergeTarget(prev));
    }
  }

  // Which term parents can currently see/register for (org-wide, not per-view).
  // Kept separate from `term` (the term this page is currently browsing) —
  // an operator can browse Winter's programs while Fall is still the open one.
  const [activeTerm, setActiveTerm] = useState(org?.active_registration_term ?? null);
  const [activeTermOpenCount, setActiveTermOpenCount] = useState(null); // null = not loaded yet
  const [switchingTerm, setSwitchingTerm] = useState(false);
  const [switchResult, setSwitchResult] = useState(null); // { ok: bool, message }
  // A class whose new dates just moved it to another season: { term, name }.
  const [movedNotice, setMovedNotice] = useState(null);
  const movedNoticeRef = useRef(null);
  // She saved halfway down a long list and the list just changed under her.
  useEffect(() => {
    if (movedNotice) movedNoticeRef.current?.scrollIntoView({ block: "center" });
  }, [movedNotice]);

  useEffect(() => {
    setActiveTerm(org?.active_registration_term ?? null);
  }, [org?.active_registration_term]);

  useEffect(() => {
    if (!org?.id || !activeTerm) { setActiveTermOpenCount(null); return; }
    let alive = true;
    (async () => {
      const { count } = await supabase
        .from("programs")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", org.id)
        .eq("term", activeTerm)
        .eq("status", "open");
      if (alive) setActiveTermOpenCount(count ?? 0);
    })();
    return () => { alive = false; };
  }, [org?.id, activeTerm]);

  // Open the currently-browsed term for registration — flips the org-wide
  // active_registration_term. This is the one switch that actually controls
  // what parents can see (Publish only controls a single program's status;
  // it doesn't put it in front of anyone until its term is the active one).
  // Blocked when this term has no published programs yet — switching to an
  // empty term would show parents a blank catalog.
  async function openTermForRegistration() {
    if (!term || !org?.id || switchingTerm) return;
    const targetTerm = term; // snapshot — the dropdown could change under us during the awaits below
    setSwitchingTerm(true);
    setSwitchResult(null);
    try {
      // Count fresh from the DB rather than trusting local `programs` state:
      // that state can still hold the PREVIOUS term's rows while a term
      // switch's own fetch is still in flight, which would let a fast
      // double-click bypass the zero-count guard below. Also re-read the
      // org's current active term fresh (not the possibly-stale `activeTerm`
      // state) so the confirm text reflects reality if another admin session
      // just changed it.
      const [{ count: targetOpenCount }, { data: freshOrg }] = await Promise.all([
        supabase.from("programs").select("id", { count: "exact", head: true })
          .eq("organization_id", org.id).eq("term", targetTerm).eq("status", "open"),
        supabase.from("organizations").select("active_registration_term").eq("id", org.id).single(),
      ]);
      const currentActiveTerm = freshOrg?.active_registration_term ?? null;
      if (!targetOpenCount) {
        setSwitchResult({ ok: false, message: `Publish at least one ${formatTermLabel(targetTerm)} program first — there's nothing open here yet.` });
        return;
      }
      let fromOpenCount = 0;
      if (currentActiveTerm && currentActiveTerm !== targetTerm) {
        const { count } = await supabase.from("programs").select("id", { count: "exact", head: true })
          .eq("organization_id", org.id).eq("term", currentActiveTerm).eq("status", "open");
        fromOpenCount = count ?? 0;
      }
      const fromLabel = currentActiveTerm ? formatTermLabel(currentActiveTerm) : "no term";
      const confirmMsg = currentActiveTerm && currentActiveTerm !== targetTerm
        ? `Open ${formatTermLabel(targetTerm)} for registration?\n\nParents will stop seeing ${fromLabel}'s ${fromOpenCount} open program(s) and start seeing ${formatTermLabel(targetTerm)}'s ${targetOpenCount} open program(s) instead. Families already enrolled in ${fromLabel} are not affected.`
        : `Open ${formatTermLabel(targetTerm)} for registration? Parents will see its ${targetOpenCount} open program(s).`;
      if (!window.confirm(confirmMsg)) return;
      const { error: switchErr } = await supabase
        .from("organizations")
        .update({ active_registration_term: targetTerm })
        .eq("id", org.id);
      if (switchErr) throw switchErr;
      setSwitchResult({ ok: true, message: `${formatTermLabel(targetTerm)} is now open for registration. Refreshing…` });
      // Full reload, not just local state: `org` (and everything reading
      // org.active_registration_term from it — the per-program Share-link
      // gate, the catalog Share button) comes from AdminLayout's outlet
      // context, not this component. Setting local state alone would make
      // this banner say "open" while those still gate on the stale term.
      setTimeout(() => window.location.reload(), 900);
    } catch (err) {
      setSwitchResult({ ok: false, message: err.message ?? String(err) });
    } finally {
      setSwitchingTerm(false);
    }
  }

  // Load this org's terms once orgId is known: populate the dropdown and pick
  // the default (current/next) term. Re-resolves if the org ever changes.
  useEffect(() => {
    if (!org?.id) return;
    let alive = true;
    setTermsLoaded(false); // re-gate the programs load while the org's terms resolve
    (async () => {
      const { terms, defaultTerm } = await fetchOrgTerms(org.id);
      if (!alive) return;
      setTermOptions(
        (terms ?? []).map((t) => ({ value: t.term, label: formatTermLabel(t.term) })),
      );
      setTerm(defaultTerm); // null when the org has no terms yet → empty state
      setTermsLoaded(true);
    })();
    return () => { alive = false; };
  }, [org?.id]);

  // Locations + curricula for the inline edit form's dropdowns. Loaded once
  // per org so every expand-row has the picker ready.
  const [locationsForPicker, setLocationsForPicker] = useState([]);
  useEffect(() => {
    if (!org?.id) return;
    let alive = true;
    (async () => {
      const { data, error } = await supabase
        .from("program_locations")
        // address comes back so the edit panel can SHOW where the class runs.
        // Without it the picker displayed a bare name, so an operator could not
        // confirm which venue a program was actually attached to.
        .select("id, name, district, address")
        .eq("organization_id", org.id)
        .order("name");
      // null means "could not read", [] means "genuinely none". The picker puts
      // that distinction in front of the operator ("No locations yet"), so a
      // dropped error must not masquerade as an empty org -- this previously
      // destructured only `data`, and supabase-js RESOLVES query errors, so an
      // RLS denial read as "this org has no venues". Every consumer of this
      // prop already guards with `?? []`, so null is safe to pass down.
      if (alive) setLocationsForPicker(error ? null : (data ?? []));
    })();
    return () => { alive = false; };
  }, [org?.id]);
  const [sessionDatesByProgram, setSessionDatesByProgram] = useState({});
  // Range programs whose materialized session_count went STALE after a school
  // calendar changed (chunk 4). Keyed by program_id -> { stored, derived }; only
  // drifted programs are present. Re-derived from the CURRENT calendars server-side,
  // so a new/removed no-school day in the window surfaces as a flag on the row.
  const [driftByProgram, setDriftByProgram] = useState({});
  const [expandedDates, setExpandedDates] = useState(() => new Set());
  // Per-location calendar coverage for this term, keyed by program_location_id:
  //   Map<location_id, { hasDistrict, hasCalendar }> while a school year applies,
  //   or null when the term doesn't use district calendars / hasn't loaded.
  // Used to flag schools whose derived dates won't skip holidays yet.
  const [calendarCoverage, setCalendarCoverage] = useState(null);

  function toggleDatesExpanded(programId) {
    setExpandedDates((prev) => {
      const next = new Set(prev);
      if (next.has(programId)) next.delete(programId);
      else next.add(programId);
      return next;
    });
  }

  // Expand-all / collapse-all for every program at a single school. Used by
  // the By-school view header so the operator can pop open every Facilitron
  // booking at one site without clicking each row.
  function toggleSchoolExpanded(programIds) {
    setExpandedDates((prev) => {
      const next = new Set(prev);
      const allExpanded = programIds.every((id) => next.has(id));
      if (allExpanded) {
        for (const id of programIds) next.delete(id);
      } else {
        for (const id of programIds) next.add(id);
      }
      return next;
    });
  }

  useEffect(() => {
    if (!org?.id) return;
    let mounted = true;
    (async () => {
      const { data: cRows } = await supabase
        .from("curricula")
        .select("id, name")
        .eq("organization_id", org.id)
        .eq("status", "published")
        .order("name");
      if (mounted) setCurricula(cRows ?? []);
    })();
    return () => { mounted = false; };
  }, [org?.id]);

  useEffect(() => {
    // Wait for org_terms to resolve before deciding. Once loaded: if no term is
    // selectable (org has no programs yet), show the empty state instead of
    // querying with a null term or hanging on "Loading…".
    if (!org?.id || !termsLoaded) return;
    if (!term) { setPrograms([]); setLoading(false); return; }
    let mounted = true;
    (async () => {
      setLoading(true);
      setError("");
      try {
        // Programs for this term, joined to location for school name.
        //
        // class_days makes a row a camp; session_type is what its days PAY.
        // session_type was missing from this list while the editor read it, so a
        // camp with a saved "Full day" rendered the blank "Choose one..." - and
        // the guard that refuses to save a camp without one could never be
        // satisfied, which would have made every camp uneditable. A field the
        // form reads has to be a field the query fetches.
        //
        // NOTE: the list below is a PostgREST column string, not code. A `//`
        // line inside it is sent to the server as a column name and 400s the
        // whole query - keep commentary out here, where it is really a comment.
        const { data: progRows, error: progErr } = await supabase
          .from("programs")
          .select(`
            id, curriculum, curriculum_id, day_of_week, start_time, end_time, room,
            early_release_start_time, early_release_end_time,
            max_capacity, status, term, instructor_name, price_cents,
            price_tier, early_bird_price_cents, early_bird_deadline, early_bird_opt_out,
            price_schedule_id,
            short_description,
            grade_min, grade_max, age_min, age_max, age_format,
            runs_own_registration, external_registration_url, list_in_public_catalog,
            first_session_date, session_count, schedule_mode, end_date, organization_id,
            class_days, session_type,
            facility_requested_at, facility_approved_at, facility_notes,
            program_location_id,
            instructors_needed, second_instructor_after_registrations,
            program_locations (id, name, district)
          `)
          .eq("organization_id", org.id)
          .eq("term", term);
        if (progErr) throw progErr;

        const progIds = (progRows ?? []).map((p) => p.id);

        // Enrollment counts segmented by payment_status (paid headline, others smaller)
        // Only un-cancelled rows count.
        let enrollment = {};
        if (progIds.length > 0) {
          const { data: regRows, error: regErr } = await supabase
            .from("registrations")
            .select("program_id, status, payment_status")
            .in("program_id", progIds)
            .neq("status", WAITLIST_STATUS)
            .is("cancelled_at", null);
          if (regErr) throw regErr;
          for (const r of regRows ?? []) {
            const e = enrollment[r.program_id] ??= { paid: 0, unpaid: 0, pending: 0, waiting: 0 };
            if (r.payment_status === "paid") e.paid++;
            else if (r.status === "confirmed") e.unpaid++;
            // THE LABEL NOW NAMES SOMETHING, SO THE BRANCH HAS TO MEAN IT.
            // This was a bare `else`: anything not paid and not confirmed. The
            // query filters `cancelled_at IS NULL` but not `status='cancelled'`,
            // and the two have come apart in prod data before - which is why the
            // class roster added exactly this guard when it put a noun on its own
            // copy of this number. A cancelled registration is not an unfinished
            // one; an operator clicking into a class to chase them must find the
            // number they were shown. Zero such rows exist on prod today; the
            // guard is what keeps the sentence true tomorrow, not a fix for a
            // live miscount.
            else if (r.status !== "cancelled") e.pending++;
          }

          // WAITING FAMILIES, COUNTED SEPARATELY AND ON PURPOSE.
          //
          // This is the page an operator sits on when deciding whether to add a seat,
          // and until now it was the one screen that could not tell them anyone was
          // waiting: a full class with six families queued read exactly like a full
          // class with nobody queued. Jessica, 2026-08-27, looking at Woodstock.
          //
          // A SECOND QUERY rather than dropping the `.neq` above and bucketing inline.
          // That `.neq` is the guard that makes the query above mean ENROLLED - it was
          // added deliberately, across seven admin readers, because waiting children
          // were inflating counts that drive real decisions. Loosening it here and
          // sorting the rows out by hand would put the whole thing one careless
          // `else` away from counting a waiting child as pending again, which is the
          // exact bug being fixed on the roster pages in the same breath.
          //
          // Both roster surfaces already fetch their waiting families in their own
          // query for the same reason; this is the third instance of one shape, not a
          // new one.
          //
          // FAILS SOFT. A waiting count that cannot be read must not take the
          // programs page down with it - the enrolled numbers are what this screen is
          // for. On error every class simply shows no waiting line, which is what the
          // page did yesterday.
          const { data: wlRows, error: wlErr } = await supabase
            .from("registrations")
            .select("program_id")
            .in("program_id", progIds)
            .eq("status", WAITLIST_STATUS)
            .is("cancelled_at", null);
          if (wlErr) {
            console.warn("[ProgramsCalendar] waiting counts unavailable:", wlErr.message);
          } else {
            for (const r of wlRows ?? []) {
              const e = enrollment[r.program_id] ??= { paid: 0, unpaid: 0, pending: 0, waiting: 0 };
              e.waiting++;
            }
          }
        }

        // Batch-fetch the full derived schedule for every program in this term.
        // Wraps derive_program_session_schedule() — the same weekly walk as
        // derive_program_session_dates(), but it also emits the SKIPPED
        // no-school days (with the district's reason) so we can show them
        // inline. Each value is an ordered array of
        // { date, kind: 'session' | 'no_school', reason }. RLS-gated via
        // SECURITY INVOKER. Session-only counts filter kind === 'session'.
        let datesByProgram = {};
        try {
          const { data: datesRows, error: datesErr } = await supabase.rpc(
            "programs_with_session_schedule",
            { p_organization_id: org.id, p_term: term },
          );
          if (datesErr) throw datesErr;
          for (const r of datesRows ?? []) {
            datesByProgram[r.program_id] = Array.isArray(r.schedule) ? r.schedule : [];
          }
        } catch (e) {
          // Don't break the page if dates can't load — the rest of the program
          // info is still useful. Just log so we notice.
          console.warn("Couldn't load derived session dates:", e?.message ?? e);
        }

        // Range-schedule drift (chunk 4): for every RANGE program in this term,
        // compare the materialized session_count to the count re-derived from the
        // CURRENT calendars. A difference means a school added/removed a no-school
        // day inside the window after the program was saved, so its stored dates
        // are stale. Flag it on the row; never silently shift the saved schedule.
        // Keep only the drifted rows so the map is empty in the common (no-drift) case.
        let driftMap = {};
        try {
          const { data: driftRows, error: driftErr } = await supabase.rpc(
            "range_programs_schedule_drift",
            { p_organization_id: org.id, p_term: term },
          );
          if (driftErr) throw driftErr;
          for (const r of driftRows ?? []) {
            if (
              r.stored_count != null &&
              r.derived_count != null &&
              r.derived_count !== r.stored_count
            ) {
              driftMap[r.program_id] = { stored: r.stored_count, derived: r.derived_count };
            }
          }
        } catch (e) {
          console.warn("Couldn't check range schedule drift:", e?.message ?? e);
        }

        // Per-location calendar coverage for this term. Structure-aware via
        // program_locations_calendar_coverage(), which matches a school's
        // calendar by the structured district_id link OR the legacy free-text
        // district — so a formalized school isn't falsely flagged as missing.
        // null = term doesn't use district calendars at all (e.g. summer camps),
        //        so never show the missing-calendar warning.
        const schoolYearForTerm = termToSchoolYearJs(term);
        let coverageByLocation = null;
        if (schoolYearForTerm) {
          coverageByLocation = new Map();
          try {
            const { data: covRows } = await supabase.rpc(
              "program_locations_calendar_coverage",
              { p_org_id: org.id, p_term: term },
            );
            for (const r of covRows ?? []) {
              coverageByLocation.set(r.location_id, {
                hasDistrict: r.has_district,
                hasCalendar: r.has_calendar,
              });
            }
          } catch (e) {
            console.warn("Couldn't load calendar coverage:", e?.message ?? e);
          }
        }

        if (mounted) {
          setPrograms(progRows ?? []);
          setEnrollmentByProgram(enrollment);
          setSessionDatesByProgram(datesByProgram);
          setDriftByProgram(driftMap);
          setCalendarCoverage(coverageByLocation);
          setExpandedDates(new Set()); // collapse all when term changes
        }
      } catch (e) {
        if (mounted) setError(e.message ?? String(e));
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => { mounted = false; };
  }, [org?.id, term, termsLoaded]);

  const totals = useMemo(() => {
    let paid = 0, unpaid = 0, pending = 0, waiting = 0, capacity = 0;
    for (const p of programs) {
      const e = enrollmentByProgram[p.id] ?? { paid: 0, unpaid: 0, pending: 0, waiting: 0 };
      paid += e.paid;
      unpaid += e.unpaid;
      pending += e.pending;
      // `?? 0` because a waiting count that failed to load leaves the key absent,
      // and `undefined` would turn this whole total into NaN — which renders as
      // "NaN waiting" rather than as nothing. The read fails soft; so must the sum.
      waiting += (e.waiting ?? 0);
      capacity += (p.max_capacity ?? 0);
    }
    // "Enrolled" = seats committed (paid OR confirmed-unpaid, e.g. VIP on installments).
    // Pending = incomplete checkouts; not counted as seats held.
    // Waiting = families in the queue. Not a seat either, and deliberately kept
    // out of `enrolled` so the headline number still means "people who have a place".
    return { paid, unpaid, pending, waiting, capacity, programCount: programs.length, enrolled: paid + unpaid };
  }, [programs, enrollmentByProgram]);

  return (
    <div>
      {/* MOBILE PROGRAM ROWS. Each row is a 6-column grid with 450px of FIXED
          columns, so on a phone it overflowed horizontally and the cells at the
          end — enrollment and the roster chevron — were pushed off-screen. This
          page is now the lean operator's HOME, and enrollment is the number they
          come here for, so it can't be the thing that gets clipped.
          Under 900px the row reflows to "details | number" and wraps, keeping
          every cell on screen. !important because the row styles are inline. */}
      <style>{`
        @media (max-width: 900px) {
          /* ONE COLUMN, not two. This rule used to say "1fr auto", and the row
             has SIX children - so the long class title landed in the "auto"
             track, took its own max-content width, and starved the "1fr" to
             ZERO. Measured on Jeff's phone and reproduced at 375px: the track
             computed to 0px, so the date rendered in a zero-width column and
             spilled on top of the title, and "2:35pm" drew over the Expand
             button. The row was unreadable while the page reported no overflow
             at all, which is why an audit that only checked for sideways scroll
             passed it.

             A phone gets one field per line. "auto" cannot starve a sibling
             that is not there.

             NOTE: this whole block is a JS template literal, so a backtick in a
             comment ends the string. Quote CSS keywords, never backtick them -
             the freeIdentifiers test caught exactly that here. */
          [data-program-row] {
            grid-template-columns: 1fr !important;
            gap: 6px 0 !important;
            padding: 12px 14px !important;
            align-items: start !important;
          }
          /* The class name is what an operator scans for, and stacked there is
             no left column to run an eye down - so it leads, ahead of the date
             that leads on desktop. Second child = curriculum + school + teacher. */
          [data-program-row] > *:nth-child(2) { order: -1; }
          /* Right-alignment is a COLUMN behaviour: it lines the enrolment count
             up against the edge of a table. Stacked full-width it just strands
             each value on the far side of the screen from its label. */
          [data-program-row] > * { text-align: left !important; }
        }
      `}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18, flexWrap: "wrap", gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, color: PURPLE, fontSize: 26, fontWeight: 700 }}>Scheduled programs</h1>
          <div style={{ color: MUTED, fontSize: 13, marginTop: 4 }}>
            What's running this term, by day or by school. Live enrollment numbers.
          </div>
        </div>
        {/* flexWrap is load-bearing on a phone: Share + Add-to-website + New
            program + the term picker is ~600px of non-shrinking controls, and
            without wrapping this row sets the page's minimum width, pushing
            EVERYTHING (including the enrollment numbers) off the right edge.
            The outer container already wraps; this inner group has to as well
            or the outer wrap can never take effect. */}
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {/* Sharing is withheld until the operator can actually be paid.
              Checkout is already blocked server-side when Stripe isn't
              connected, so nothing breaks if a link does get out — but handing
              someone a link that cannot take money, and letting them put it in
              a flyer, wastes the one thing they can't get back: the first
              families who click it. Only for registration operators; J2S and
              anyone already connected are untouched. */}
          {org?.slug && !cannotBePaidYet && (
            <ShareLink
              url={buildCatalogUrl(org.slug)}
              align="right"
              buttonLabel="Share registration page"
              panelTitle="Your registration page"
              description="One link to all your open programs — families pick a class and sign up. Put it in your bio, an email, or a flyer."
              qrFileBase="registration-page"
            />
          )}
          {cannotBePaidYet && (
            <Link
              to="/admin/finances"
              style={{
                display: "inline-flex", alignItems: "center", gap: 8,
                padding: "8px 14px", borderRadius: 8, fontSize: 13.5, fontWeight: 600,
                textDecoration: "none", background: "#FDF6E3",
                border: "1px solid #F0D48A", color: "#8a5a00",
              }}
            >
              Connect Stripe to share your link →
            </Link>
          )}
          {/* On-domain embed — the biggest differentiator vs Jumbula/Sawyer/
              CourseStorm, whose widgets redirect off-site or slow the page.
              Registration ops only; J2S runs its own site and doesn't need it.
              Held back for the same reason as the share link. */}
          {org?.slug && org?.instructor_pay_model === "enrops_platform" && !cannotBePaidYet && (
            <EmbedSnippet slug={org.slug} orgName={org.name} />
          )}
          <Link
            // Lean registration operators (enrops_platform) get the curriculum-free
            // QuickProgramBuilder; J2S / legacy tenants keep the full wizard.
            to={org?.instructor_pay_model === "enrops_platform" ? "/admin/programs/quick-new" : "/admin/programs/new"}
            style={{
              padding: "8px 14px",
              background: BRIGHT,
              color: "#fff",
              border: "none",
              borderRadius: 8,
              fontSize: 14,
              fontWeight: 600,
              textDecoration: "none",
              display: "inline-block",
            }}
          >
            + New program
          </Link>
          {/* CAMPS HAVE ONE FORM AND TWO DOORS. A lean tenant reaches camp mode
              by the toggle inside the builder their "+ New program" already
              opens. A legacy tenant's "+ New program" goes to the classic wizard,
              which has no camp mode - so without this button J2S cannot create a
              camp at all, which is exactly what Jessica hit. Linking to the one
              camp implementation rather than building a second one inside the
              wizard, which would drift from it the first time either is fixed. */}
          {org?.instructor_pay_model !== "enrops_platform" && (
            <Link
              to="/admin/programs/quick-new?mode=camp"
              style={{
                padding: "8px 14px",
                background: "#fff",
                color: BRIGHT,
                border: `1px solid ${BRIGHT}`,
                borderRadius: 8,
                fontSize: 14,
                fontWeight: 600,
                textDecoration: "none",
                display: "inline-block",
                marginLeft: 8,
              }}
            >
              + Add camp
            </Link>
          )}
          <select value={term ?? ""} onChange={(e) => { setTerm(e.target.value); setMovedNotice(null); }} style={selectStyle}>
            {!term && <option value="">{termsLoaded ? "No terms yet" : "Loading terms…"}</option>}
            {termOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
          {term && !loading && programs.some((p) => !isCampProgram(p)) && (
            <button
              type="button"
              onClick={() => setBulkCopyOpen(true)}
              style={{
                padding: "8px 14px", background: "#fff", color: BRIGHT, border: `1px solid ${BRIGHT}`,
                borderRadius: 8, fontSize: 14, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
              }}
              title="Copy this term's classes into another term as drafts"
            >
              Copy classes to another term
            </button>
          )}
          {/* "By school" groups by partner school — meaningless for a lean
              single-venue op, so show only Calendar for them. J2S keeps both. */}
          {org?.instructor_pay_model !== "enrops_platform" && (
            <div style={toggleGroup}>
              <button onClick={() => setViewMode("calendar")} style={viewMode === "calendar" ? toggleBtnActive : toggleBtn}>Calendar</button>
              <button onClick={() => setViewMode("by_school")} style={viewMode === "by_school" ? toggleBtnActive : toggleBtn}>By school</button>
            </div>
          )}
        </div>
      </div>

      {/* Getting started (onboarding chunk 2): providers who run registration
          on enrops only, and only owners/admins, who can do every step on it.
          Lazy, so the guide text it reads is only downloaded by the providers
          who see it. `loading` lets it ignore the term while a new one loads. */}
      {org?.instructor_pay_model === "enrops_platform" && org?.uses_enrops_registration !== false && perm.canManageSettings && (
        <Suspense fallback={null}>
          <GettingStartedCard
            org={org}
            term={term}
            termPrograms={programs}
            datesByProgram={sessionDatesByProgram}
            loading={loading}
          />
        </Suspense>
      )}
      {term && termsLoaded && (
        // On sale = the one open season for a provider who switches seasons by
        // hand (the old activeTerm === term), or, for one whose classes follow
        // their dates, earlier seasons and up to three ahead (classSeasons.js).
        isTermOnSale({ active_registration_term: activeTerm, classes_follow_dates: org?.classes_follow_dates }, term) ? (
          // Honest state: a term can be "open for registration" while the org has
          // no Stripe account connected — the page takes sign-ups but the money
          // has nowhere of theirs to land. Saying a plain green "open" there tells
          // an operator they're done when they aren't. Lean ops only; J2S is
          // connected and keeps the original banner exactly.
          org?.instructor_pay_model === "enrops_platform" && org?.stripe_charges_enabled === false ? (
            /* Enrops palette, not the generic amber used elsewhere on this page:
               ENROPS_GOLD (#F8A638) is the brand's warm accent, on a soft tint of
               itself, with brand purple text and the standard indigo primary
               action. The old #a16207 read as rust and belongs to no palette. */
            <div style={{ ...registrationBanner, background: "#FFF6E9", borderColor: ENROPS_GOLD, color: PURPLE }}>
              <span>
                {org?.classes_follow_dates === true
                  ? "Families can sign up, but you can't get paid yet — connect Stripe to start receiving payments."
                  : `${formatTermLabel(term)} is open for registration, but you can't get paid yet — connect Stripe to start receiving payments.`}
              </span>
              <Link
                to="/admin/finances"
                style={{ background: BRIGHT, color: "#fff", borderRadius: 6, padding: "6px 12px", fontSize: 13, fontWeight: 600, textDecoration: "none", flexShrink: 0, whiteSpace: "nowrap" }}
              >
                Connect Stripe →
              </Link>
            </div>
          ) : (
            org?.classes_follow_dates === true ? (
              // Date-following: an earlier season can be "on sale" while some of
              // its classes have finished, so name the real rule (isClassOnSale).
              <div style={{ ...registrationBanner, background: "#f0f8f0", borderColor: "#bfd9bf", color: OK_GREEN }}>
                {/* Follows Settings > Late sign-ups (org.late_join_allowed). */}
                {org?.late_join_allowed === false
                  ? "✓ Families can sign up for these classes until each one starts. Late sign-ups are off in Settings."
                  : "✓ Families can sign up for these classes until each one's last session."}
              </div>
            ) : (
              <div style={{ ...registrationBanner, background: "#f0f8f0", borderColor: "#bfd9bf", color: OK_GREEN }}>
                ✓ {formatTermLabel(term)} is open for registration — this is what parents see.
              </div>
            )
          )
        ) : org?.classes_follow_dates === true ? (
          // No switch to offer: this provider's open season moves on its own.
          // Off sale here can only mean more than a year out (earlier seasons
          // stay on sale until each class's last session).
          <div style={{ ...registrationBanner, background: "#fff8ec", borderColor: "#f0dfb8", color: AMBER }}>
            <span>
              Families don&apos;t see {formatTermLabel(term)} classes yet. They see classes up to a year ahead.
            </span>
          </div>
        ) : (
          <div style={{ ...registrationBanner, background: "#fff8ec", borderColor: "#f0dfb8", color: AMBER }}>
            <span>
              {formatTermLabel(term)} is not open for registration.
              {activeTerm && ` Parents currently see ${formatTermLabel(activeTerm)}.`}
            </span>
            {perm.canManageSettings ? (
              <button
                type="button"
                onClick={openTermForRegistration}
                disabled={switchingTerm}
                style={{
                  background: "transparent", color: AMBER, border: `1px solid ${AMBER}`, padding: "5px 12px",
                  borderRadius: 6, fontSize: 12.5, fontWeight: 700, fontFamily: "inherit",
                  cursor: switchingTerm ? "wait" : "pointer", whiteSpace: "nowrap",
                }}
              >{switchingTerm ? "Opening…" : `Open ${formatTermLabel(term)} for registration →`}</button>
            ) : (
              <span style={{ fontSize: 12.5, fontStyle: "italic" }}>Ask an owner or admin to open it.</span>
            )}
          </div>
        )
      )}
      {switchResult && (
        <div style={{
          ...registrationBanner,
          background: switchResult.ok ? "#f0f8f0" : "#fde7e7",
          borderColor: switchResult.ok ? "#bfd9bf" : "#f0c4c4",
          color: switchResult.ok ? OK_GREEN : "#b53737",
        }}>
          {switchResult.ok ? "✓ " : ""}{switchResult.message}
        </div>
      )}

      {movedNotice && movedNotice.term === term && (
        <div ref={movedNoticeRef} role="status" style={{ ...registrationBanner, background: "#f0f8f0", borderColor: "#bfd9bf", color: OK_GREEN }}>
          ✓ Saved. {movedNotice.name} now starts in {formatTermLabel(movedNotice.term)}, so it moved here.
        </div>
      )}

      {!loading && !error && programs.length > 0 && (
        <div style={summaryBar}>
          <div><strong>{totals.programCount}</strong> programs</div>
          <div>
            <strong>{totals.enrolled}</strong> enrolled <span style={{ color: MUTED }}>/ {totals.capacity} seats</span>
            {totals.enrolled > 0 && (
              <span style={{ color: MUTED, fontSize: 12, marginLeft: 8 }}>
                ({totals.paid} paid{totals.unpaid > 0 ? ` · ${totals.unpaid} on installments` : ""})
              </span>
            )}
          </div>
          {/* "+9 pending" told Jeff nothing - he asked what it meant, and the
              answer (nine families started registering and never came back) was in
              none of those words. The count itself was never wrong: it has never
              been in `enrolled`, in the fill bar, or in a seat. What was wrong was
              a label that reads like a seat awaiting approval, sitting one gap
              away from the enrolled number. Now it names the thing and says which
              side of the line it is on, in one pass. The noun is defended in
              enrollmentSummary.js - "checkout" is truer today and false the first
              time a roster import lands one of these without a Stripe session. */}
          {totals.pending > 0 && (
            <div style={{ color: MUTED }}>
              +{totals.pending} unfinished registration{totals.pending === 1 ? "" : "s"}
              <span style={{ fontSize: 12, marginLeft: 6 }}>· not enrolled</span>
            </div>
          )}
          {/* Shown on the same terms as pending: only when there is one, same quiet
              colour, because neither is a seat. Its own <div> rather than appended to
              the pending one, so a term with families waiting and no pending checkouts
              still says so - which is exactly the case on both providers today. */}
          {totals.waiting > 0 && <div style={{ color: MUTED }}>{totals.waiting} waiting</div>}
        </div>
      )}

      {loading && <div style={{ color: MUTED, padding: 12 }}>Loading {term ? `${formatTermLabel(term)} ` : ""}programs…</div>}
      {error && <div style={errorBox}>Could not load programs: {error}</div>}
      {!loading && !error && programs.length === 0 && (
        <div style={emptyState}>
          No programs scheduled{term ? ` for ${formatTermLabel(term)}` : ""} yet.
          {/* Uploading a weekly class schedule is a later tier, and the empty
              state is the worst place to offer it: a brand-new operator with
              zero programs sees it before anything else and follows it into a
              surface they can't use.
              NOT gated on lean alone — some enrops_platform orgs (Shoreview
              Chess, Mrs. Richelle) run registration outside enrops, and the
              class schedule is their actual home. Hide it only for operators
              who take registrations HERE. */}
          {!(org?.instructor_pay_model === "enrops_platform" && org?.uses_enrops_registration !== false) && (
            <div style={{ marginTop: 8, fontSize: 13 }}>
              Running ongoing classes instead of term registration?{" "}
              <Link to="/admin/class-schedule" style={{ color: BRIGHT, fontWeight: 600 }}>Upload your class schedule →</Link>
            </div>
          )}
        </div>
      )}

      {!loading && !error && programs.length > 0 && (
        viewMode === "calendar"
          ? <CalendarView
              programs={programs}
              enrollment={enrollmentByProgram}
              sessionDatesByProgram={sessionDatesByProgram}
              driftByProgram={driftByProgram}
              calendarCoverage={calendarCoverage}
              expandedDates={expandedDates}
              onToggleDates={toggleDatesExpanded}
              onEdit={setEditingProgram}
              onEditFacility={setEditingFacility}
              onPublish={publishProgram}
              onUnpublish={unpublishProgram}
              onDelete={deleteProgram}
              onCancel={cancelProgram}
              onUpdate={updateProgramFields}
              onScheduleChanged={refreshProgramSchedule}
              onDuplicate={duplicateProgram}
              termOptions={termOptions}
              locations={locationsForPicker}
              orgSlug={org?.slug}
              orgActiveTerm={org?.active_registration_term}
            />
          : <BySchoolView
              programs={programs}
              enrollment={enrollmentByProgram}
              sessionDatesByProgram={sessionDatesByProgram}
              driftByProgram={driftByProgram}
              calendarCoverage={calendarCoverage}
              expandedDates={expandedDates}
              onToggleDates={toggleDatesExpanded}
              onToggleSchool={toggleSchoolExpanded}
              onEdit={setEditingProgram}
              onEditFacility={setEditingFacility}
              onPublish={publishProgram}
              onUnpublish={unpublishProgram}
              onDelete={deleteProgram}
              onCancel={cancelProgram}
              onUpdate={updateProgramFields}
              onScheduleChanged={refreshProgramSchedule}
              onDuplicate={duplicateProgram}
              termOptions={termOptions}
              locations={locationsForPicker}
              orgSlug={org?.slug}
              orgActiveTerm={org?.active_registration_term}
            />
      )}

      {bulkCopyOpen && (
        <BulkCopyModal
          programs={programs}
          sourceTerm={term}
          orgId={org?.id}
          onCopy={duplicatePrograms}
          onClose={() => setBulkCopyOpen(false)}
          onGoToTerm={(t) => { setBulkCopyOpen(false); setTerm(t); }}
        />
      )}

      {editingFacility && (
        <FacilityRequestModal
          program={editingFacility}
          onCancel={() => setEditingFacility(null)}
          onSave={async (vals) => {
            await saveFacility({ programId: editingFacility.id, ...vals });
            setEditingFacility(null);
          }}
        />
      )}

      {editingProgram && (
        <EditProgramCurriculumModal
          // Remount per program: the modal seeds match-mode defaults and the
          // picked curriculum from props in useState initializers, which don't
          // re-run on a prop change. Without this, reusing the instance for a
          // different program would silently carry the previous one's state.
          key={editingProgram.id}
          program={editingProgram}
          org={org}
          user={user}
          curricula={curricula}
          enrollment={enrollmentByProgram[editingProgram.id]}
          onCancel={() => setEditingProgram(null)}
          onSaved={({ programId, curriculum_id, curriculum, ...rest }) => {
            // short_description rides along when the server returned it: the
            // swap now replaces the description with the new class's, and the
            // open panel's resync adopts it from this row - otherwise its next
            // save would write the OLD class's description back.
            const desc = "short_description" in rest ? { short_description: rest.short_description } : {};
            setPrograms((prev) =>
              prev.map((p) =>
                p.id === programId ? { ...p, curriculum_id, curriculum, ...desc } : p
              )
            );
            setEditingProgram(null);
          }}
        />
      )}
    </div>
  );
}

// ---- Views ----

function CalendarView({ programs, enrollment, sessionDatesByProgram, driftByProgram, calendarCoverage, expandedDates, onToggleDates, onEdit, onEditFacility, onPublish, onUnpublish, onDelete, onCancel, onUpdate, onScheduleChanged, onDuplicate, termOptions, locations, orgSlug, orgActiveTerm }) {
  const byDay = useMemo(() => {
    const map = Object.fromEntries(DAYS_OF_WEEK.map((d) => [d, []]));
    for (const p of programs) {
      const day = (p.day_of_week ?? "").toLowerCase();
      if (map[day]) map[day].push(p);
    }
    for (const day of Object.keys(map)) {
      map[day].sort((a, b) => (a.start_time ?? "").localeCompare(b.start_time ?? ""));
    }
    return map;
  }, [programs]);

  return (
    <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12 }}>
      {DAYS_OF_WEEK.filter((d) => byDay[d].length > 0).map((day, dayIdx, visibleDays) => (
        <div key={day}>
          <div style={{
            padding: "10px 16px 8px",
            background: "#fafaf5",
            borderTop: dayIdx === 0 ? "none" : `1px solid ${RULE}`,
            borderBottom: `1px solid ${RULE}`,
            fontSize: 13, fontWeight: 700, color: PURPLE,
            textTransform: "uppercase", letterSpacing: 0.5,
            display: "flex", alignItems: "center", gap: 8,
            position: "sticky", top: 0, zIndex: 1,
          }}>
            {DAY_LABELS[day]}
            <span style={{ color: MUTED, fontWeight: 400, fontSize: 12, textTransform: "none", letterSpacing: 0 }}>
              · {byDay[day].length} program{byDay[day].length === 1 ? "" : "s"}
            </span>
          </div>
          {byDay[day].map((p) => (
            <ProgramRow
              key={p.id}
              program={p}
              e={enrollment[p.id]}
              sessionDates={sessionDatesByProgram?.[p.id]}
              drift={driftByProgram?.[p.id]}
              districtHasCalendar={districtHasCal(p, calendarCoverage)}
              isDatesExpanded={expandedDates?.has(p.id)}
              onToggleDates={onToggleDates}
              onEdit={onEdit}
              onEditFacility={onEditFacility}
              onPublish={onPublish}
              onUnpublish={onUnpublish}
              onDelete={onDelete}
                onCancel={onCancel}
              onUpdate={onUpdate}
              onScheduleChanged={onScheduleChanged}
              onDuplicate={onDuplicate}
              termOptions={termOptions}
              locations={locations}
              orgSlug={orgSlug}
              orgActiveTerm={orgActiveTerm}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function BySchoolView({ programs, enrollment, sessionDatesByProgram, driftByProgram, calendarCoverage, expandedDates, onToggleDates, onToggleSchool, onEdit, onEditFacility, onPublish, onUnpublish, onDelete, onCancel, onUpdate, onScheduleChanged, onDuplicate, termOptions, locations, orgSlug, orgActiveTerm }) {
  const bySchool = useMemo(() => {
    const map = {};
    for (const p of programs) {
      const key = p.program_locations?.name ?? "(no location)";
      (map[key] ??= []).push(p);
    }
    for (const key of Object.keys(map)) {
      map[key].sort((a, b) => {
        const dayCmp = DAYS_OF_WEEK.indexOf((a.day_of_week ?? "").toLowerCase()) - DAYS_OF_WEEK.indexOf((b.day_of_week ?? "").toLowerCase());
        if (dayCmp !== 0) return dayCmp;
        return (a.start_time ?? "").localeCompare(b.start_time ?? "");
      });
    }
    return Object.entries(map).sort(([a], [b]) => a.localeCompare(b));
  }, [programs]);

  return (
    <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12 }}>
      {bySchool.map(([school, list], idx) => {
        const summary = summarizeSchool(list, sessionDatesByProgram);
        const programIds = list.map((p) => p.id);
        const allExpanded = programIds.length > 0 && programIds.every((id) => expandedDates?.has(id));
        const hasAnyDates = summary.totalSessions > 0;
        return (
          <div key={school}>
            <div style={{
              padding: "10px 16px 10px",
              background: "#fafaf5",
              borderTop: idx === 0 ? "none" : `1px solid ${RULE}`,
              borderBottom: `1px solid ${RULE}`,
              fontSize: 13, fontWeight: 700, color: PURPLE,
              display: "flex", alignItems: "baseline", gap: 16, flexWrap: "wrap",
              justifyContent: "space-between",
            }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 16, flexWrap: "wrap" }}>
                <div>
                  {school}
                  {list[0]?.program_locations?.district && (
                    <span style={{ color: MUTED, fontWeight: 400, fontSize: 11, marginLeft: 8, textTransform: "uppercase", letterSpacing: 0.5 }}>
                      {list[0].program_locations.district}
                    </span>
                  )}
                </div>
                <div style={{ color: MUTED, fontWeight: 400, fontSize: 12 }}>
                  <strong style={{ color: INK }}>{list.length}</strong> program{list.length === 1 ? "" : "s"}
                  {summary.totalSessions > 0 && (
                    <>
                      {" · "}
                      <strong style={{ color: INK }}>{summary.totalSessions}</strong> session{summary.totalSessions === 1 ? "" : "s"} total
                    </>
                  )}
                  {summary.firstDate && summary.lastDate && (
                    <>
                      {" · "}
                      <strong style={{ color: INK }}>{formatFirstSessionDate(summary.firstDate)}</strong>
                      {" – "}
                      <strong style={{ color: INK }}>{formatFirstSessionDate(summary.lastDate)}</strong>
                    </>
                  )}
                  {list.length > 0 && (
                    <>
                      {" · "}
                      <strong style={{ color: summary.approvedCount === list.length ? OK_GREEN : (summary.approvedCount > 0 ? AMBER : MUTED) }}>
                        {summary.approvedCount}/{list.length}
                      </strong>
                      {" facilities approved"}
                    </>
                  )}
                </div>
              </div>
              {hasAnyDates && (
                <button
                  type="button"
                  onClick={() => onToggleSchool?.(programIds)}
                  style={{
                    background: "transparent",
                    border: `1px solid ${BRIGHT}`,
                    color: BRIGHT,
                    padding: "4px 12px",
                    borderRadius: 6,
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                  title={allExpanded ? "Collapse every program at this site" : "Open every program's session dates at this site"}
                >
                  {allExpanded ? "Hide all dates" : "Show all dates"}
                </button>
              )}
            </div>
            {list.map((p) => (
              <ProgramRow
                key={p.id}
                program={p}
                e={enrollment[p.id]}
                sessionDates={sessionDatesByProgram?.[p.id]}
                drift={driftByProgram?.[p.id]}
                districtHasCalendar={districtHasCal(p, calendarCoverage)}
                isDatesExpanded={expandedDates?.has(p.id)}
                onToggleDates={onToggleDates}
                onEdit={onEdit}
                onEditFacility={onEditFacility}
                onPublish={onPublish}
                onUnpublish={onUnpublish}
                onDelete={onDelete}
                onCancel={onCancel}
                onUpdate={onUpdate}
                onScheduleChanged={onScheduleChanged}
                onDuplicate={onDuplicate}
                termOptions={termOptions}
                locations={locations}
                orgSlug={orgSlug}
                orgActiveTerm={orgActiveTerm}
                showDay
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}

// summarizeSchool — for the By-school view header. Counts total session
// instances across every program at this site, finds the overall date
// range, and tallies facility-booking progress so the admin can see
// "3 of 4 approved at Bonny Slope" at a glance.
function summarizeSchool(programs, sessionDatesByProgram) {
  let totalSessions = 0;
  let firstDate = null;
  let lastDate = null;
  let requestedCount = 0;
  let approvedCount = 0;
  for (const p of programs) {
    // Values are full schedules ({date,kind,reason}); count real sessions only.
    const sched = sessionDatesByProgram?.[p.id] ?? [];
    const sessionDates = sched.filter((x) => x?.kind === "session");
    totalSessions += sessionDates.length;
    for (const x of sessionDates) {
      const d = x.date;
      if (!firstDate || d < firstDate) firstDate = d;
      if (!lastDate || d > lastDate) lastDate = d;
    }
    if (p.facility_requested_at) requestedCount++;
    if (p.facility_approved_at) approvedCount++;
  }
  return { totalSessions, firstDate, lastDate, requestedCount, approvedCount };
}

// ---- Card ----

// districtHasCal returns:
//   true  → the program's school has a calendar resolved for this term
//   false → the school has a district (structured link or free-text) but no
//            calendar saved yet (warn the admin — holidays won't be subtracted)
//   null  → no warning to show. Either the term doesn't use district calendars
//          (e.g. SU camps) / coverage hasn't loaded, or the school has no
//          district at all.
function districtHasCal(program, calendarCoverage) {
  if (calendarCoverage == null) return null; // term doesn't use district calendars / not loaded
  const entry = calendarCoverage.get(program?.program_location_id);
  if (!entry || !entry.hasDistrict) return null;
  return entry.hasCalendar;
}

function ProgramRow({ program: p, e, sessionDates, drift, districtHasCalendar, isDatesExpanded, onToggleDates, onEdit, onEditFacility, onPublish, onUnpublish, onDelete, onCancel, onUpdate, onScheduleChanged, onDuplicate, termOptions, locations, orgSlug, orgActiveTerm, showDay = false }) {
  // PHONE: every control on this row was under the 44px touch minimum - the
  // roster link 18px, Expand 20px, Change class 26px. The status pills are
  // deliberately left alone: they read as information that happens to be a
  // button, and sizing all of them would add ~90px to every stacked row.
  const narrow = useAdminNarrow();
  // Lean registration ops have no curriculum library, no partner-school
  // facilities, and no instructors — hide those J2S-shaped affordances. J2S
  // (legacy_own_platform) keeps them all.
  const { org: rowOrg } = useOutletContext() ?? {};
  const isLean = rowOrg?.instructor_pay_model === "enrops_platform";
  const enr = e;
  // Through the shared rule, so the headline number and the line beneath it
  // cannot drift apart, and so "waiting is not a seat" is pinned by a test
  // instead of living as four ifs inside a component. Both tolerate a missing
  // entry — a class nobody has registered for has no key in the map at all.
  const enrolled = enrolledSeats(enr);
  const capacity = p.max_capacity ?? 0;
  const pct = capacity > 0 ? Math.min(1, enrolled / capacity) : 0;
  const isFull = capacity > 0 && enrolled >= capacity;
  const fillColor = isFull ? BRIGHT : pct >= 0.7 ? VIOLET : "#a8c47f";
  const isDraft = p.status === "draft";
  // A cancelled class matched NEITHER isDraft nor isOpen, so it rendered with no
  // badge and full-strength styling — indistinguishable from a live class on the
  // one screen an operator uses to see what they are running. Nothing in the
  // product could reach that state until cancelling a class became possible,
  // which is exactly why it has to be legible now rather than later.
  const isCancelled = p.status === "cancelled";
  // A paid class can't go live before the money has somewhere to land. The
  // control is REPLACED rather than disabled: a greyed-out button still reads as
  // a feature you have, and this one has a next step worth offering.
  const publishBlocked = publishBlockedByStripe(rowOrg, p);

  // "waiting", never "waitlist": it describes the families, not the feature, and
  // it matches the word the roster's own section already uses.
  const breakdown = enrollmentBreakdown(enr);

  // sessionDates is the full schedule ({date,kind,reason}); the row count and
  // "No dates" flag reflect real sessions only (no-school rows don't count).
  const scheduleArr = Array.isArray(sessionDates) ? sessionDates : [];
  const sessionRowCount = scheduleArr.filter((x) => x?.kind === "session").length;
  const hasDates = sessionRowCount > 0;
  const dateCountLabel = hasDates
    ? `${sessionRowCount} session${sessionRowCount === 1 ? "" : "s"}`
    : "No dates";

  // WHERE THIS CLASS STANDS FOR SIGN-UPS (Jessica 2026-11-24): "In progress · 4
  // of 8 sessions left", "Sign-ups closed · class finished", or (Late sign-ups
  // off) "Sign-ups closed · class started". Same rule the family page and
  // checkout apply (classSeasons.classSaleStatus / isClassOnSale), worked out
  // from this row's own session dates, so a provider can see which published
  // classes families can still buy. Weekly classes that are published only.
  const saleStatus = (() => {
    if (p.status !== "open" || isCampProgram(p) || !hasDates) return null;
    const dates = scheduleArr.filter((x) => x?.kind === "session" && x?.date).map((x) => String(x.date).slice(0, 10)).sort();
    // The business's own day, the same one checkout and the family page count by.
    let todayIso;
    try {
      todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: rowOrg?.timezone || "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    } catch {
      todayIso = new Date().toISOString().slice(0, 10);
    }
    const status = classSaleStatus({
      last_session: dates[dates.length - 1],
      sessions_total: dates.length,
      sessions_left: dates.filter((d) => d >= todayIso).length,
      late_join_allowed: rowOrg?.late_join_allowed,
    }, todayIso);
    // "In progress" (green) only where families can actually buy it: a
    // season-switching business's off-season class is running but NOT on sale.
    if (status?.state === "in_progress"
      && !isTermOnSale({ active_registration_term: orgActiveTerm, classes_follow_dates: rowOrg?.classes_follow_dates }, p.term)) {
      return null;
    }
    return status;
  })();

  return (
    <>
    <div data-program-row style={{
      // 450px of FIXED columns before the flexible one, so on a phone the row
      // overflowed and the enrollment + action cells were pushed off-screen.
      // The mobile rule (in ProgramsCalendar's <style>) reflows this to two
      // columns so enrollment stays visible — it's the number an operator opens
      // this page for.
      display: "grid",
      gridTemplateColumns: "100px 1fr 110px 90px 80px 70px",
      gap: 14,
      alignItems: "center",
      padding: "10px 16px",
      borderBottom: isDatesExpanded ? "none" : `1px solid ${RULE}`,
      fontSize: 13,
      opacity: isDraft || isCancelled ? 0.55 : 1,
      background: isDraft ? "#fafaf5" : "transparent",
    }}>
      {/* Start date + time. By-school view also shows day-of-week. */}
      <div style={{ color: INK, fontWeight: 600, fontSize: 13, lineHeight: 1.3 }}>
        {showDay && p.day_of_week && (
          <div style={{ fontSize: 11, color: MUTED, fontWeight: 500 }}>
            {DAY_LABELS[p.day_of_week.toLowerCase()]?.slice(0, 3) ?? p.day_of_week}
          </div>
        )}
        <div style={{ fontSize: 11, color: MUTED, fontWeight: 500 }}>
          {p.first_session_date ? formatFirstSessionDate(p.first_session_date) : <span style={{ color: AMBER, fontWeight: 600 }}>No start</span>}
        </div>
        {formatTime(p.start_time) || <span style={{ color: MUTED, fontWeight: 400 }}>—</span>}
      </div>

      {/* Curriculum + school + instructor */}
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600, color: INK, lineHeight: 1.3, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "100%" }}>{p.curriculum ?? "Untitled"}</span>
          {/* A program can carry a typed-in class NAME with no link to the
              Offerings library — that's the common case, not "Untitled".
              The name looks fine on the page while parent emails silently
              lose the skills/projects blocks, so the row has to say it. */}
          {!isLean && !p.curriculum_id && (
            <span
              title="This program names a class but isn't linked to your Offerings library, so parent emails can't include its skills or projects"
              style={{
                fontSize: 10,
                color: MUTED,
                background: "#f0eee5",
                border: `1px solid ${RULE}`,
                padding: "2px 8px",
                borderRadius: 999,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                flexShrink: 0,
              }}
            >
              Not linked
            </span>
          )}
          {saleStatus && (
            <span style={{
              fontSize: 10,
              color: saleStatus.state === "in_progress" ? OK_GREEN : MUTED,
              background: saleStatus.state === "in_progress" ? "#f0f8f0" : "#f0eee5",
              padding: "2px 8px",
              borderRadius: 999,
              fontWeight: 700,
              letterSpacing: 0.3,
              flexShrink: 0,
            }}>
              {saleStatus.label}
            </span>
          )}
          {isCancelled && (
            <span style={{
              fontSize: 10,
              color: "#b0413e",
              background: "#b0413e1F",
              padding: "2px 8px",
              borderRadius: 999,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: 0.5,
              flexShrink: 0,
            }}>
              Cancelled
            </span>
          )}
          {isDraft && (
            <>
              <span style={{
                fontSize: 10,
                color: AMBER,
                background: `${AMBER}1F`,
                padding: "2px 8px",
                borderRadius: 999,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                flexShrink: 0,
              }}>
                Draft
              </span>
              {onPublish && (
                publishBlocked ? (
                  // While this row's edit panel is OPEN, the panel's own
                  // "Save draft & connect Stripe" button is the way to Stripe.
                  // This plain link would leave without saving what is typed
                  // below it, so it steps aside rather than offering a second
                  // route that throws the edits away.
                  isDatesExpanded ? null : (
                  <Link
                    to={STRIPE_CONNECT_ROUTE}
                    title={`${PUBLISH_GATE_WHY} ${PUBLISH_GATE_STAYS_DRAFT_HINT}`}
                    style={{
                      fontSize: 10,
                      color: "#8a5a00",
                      background: "#FDF6E3",
                      border: "1px solid #F0D48A",
                      padding: "2px 10px",
                      borderRadius: 999,
                      fontWeight: 700,
                      textTransform: "uppercase",
                      letterSpacing: 0.5,
                      textDecoration: "none",
                      fontFamily: "inherit",
                      flexShrink: 0,
                    }}
                  >
                    {PUBLISH_GATE_CTA} →
                  </Link>
                  )
                ) : (
                  <button
                    type="button"
                    onClick={() => onPublish(p.id)}
                    title="Publish this program — shows in campaigns + public catalog"
                    style={{
                      fontSize: 10,
                      color: "#fff",
                      background: OK_GREEN,
                      border: "none",
                      padding: "2px 10px",
                      borderRadius: 999,
                      fontWeight: 700,
                      textTransform: "uppercase",
                      letterSpacing: 0.5,
                      cursor: "pointer",
                      fontFamily: "inherit",
                      flexShrink: 0,
                    }}
                  >
                    Publish →
                  </button>
                )
              )}
            </>
          )}
          {/* Chunk 4: this range program's saved session count no longer matches
              what its date window yields under the CURRENT school calendar (a
              no-school day was added or removed after it was saved). Flag it here
              so the operator sees it without expanding; the fix lives in the panel. */}
          {drift && (
            <span
              title={`A school-calendar change moved this program's class days. Its saved schedule has ${drift.stored} session${drift.stored === 1 ? "" : "s"}, but the dates now yield ${drift.derived}. Expand to review and update.`}
              style={{
                fontSize: 10,
                color: AMBER,
                background: `${AMBER}1F`,
                border: `1px solid ${AMBER}66`,
                padding: "2px 8px",
                borderRadius: 999,
                fontWeight: 700,
                textTransform: "uppercase",
                letterSpacing: 0.5,
                flexShrink: 0,
              }}
            >
              Schedule out of date
            </span>
          )}
          <button
            type="button"
            onClick={() => onToggleDates?.(p.id)}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              padding: "2px 10px",
              background: isDatesExpanded ? BRIGHT : `${BRIGHT}14`,
              color: isDatesExpanded ? "#fff" : BRIGHT,
              border: `1px solid ${BRIGHT}`,
              borderRadius: 999,
              fontSize: 11,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: "pointer",
              flexShrink: 0,
              // 20px before this. The primary action on the row.
              ...tapTarget(narrow),
            }}
            title="Expand to edit dates, time, capacity, status, and more"
          >
            <svg width="9" height="9" viewBox="0 0 12 12" fill="none" style={{ flexShrink: 0, transform: isDatesExpanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
              <path d="M3 4.5 L6 7.5 L9 4.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {isDatesExpanded ? "Hide" : "Expand"}
          </button>
          {!isLean && <FacilityPill program={p} onClick={() => onEditFacility?.(p)} />}
        </div>
        <div style={{ color: MUTED, fontSize: 12, marginTop: 2 }}>
          {!showDay && p.program_locations?.name ? p.program_locations.name : ""}
          {!showDay && p.program_locations?.name && p.instructor_name ? " · " : ""}
          {p.instructor_name ? p.instructor_name : ""}
          {showDay && p.instructor_name ? p.instructor_name : ""}
        </div>
      </div>

      {/* Progress bar */}
      <div style={{ height: 8, background: "#f0eee5", borderRadius: 4, overflow: "hidden", position: "relative" }}>
        <div style={{
          width: `${pct * 100}%`,
          height: "100%",
          background: fillColor,
          transition: "width 0.3s",
        }} />
      </div>

      {/* Count + breakdown — click to open this program's roster */}
      <div style={{ textAlign: "right" }}>
        {/* 18px tall before this - the smallest control on the page an
            operator opens most, and the way into a roster. Found by the control
            audit, which the first pass on this page skipped because the page
            reported no overflow. */}
        <Link
          to={`/admin/programs/${p.id}/roster`}
          title="View the enrolled students (roster, allergies, contacts)"
          style={{ fontSize: 13, fontWeight: 600, color: PURPLE, textDecoration: "none", ...tapTarget(narrow) }}
        >
          {enrolled}<span style={{ color: MUTED, fontWeight: 400 }}>{capacity > 0 ? ` / ${capacity}` : ""}</span>
          <span style={{ fontSize: 10, marginLeft: 3 }}>›</span>
        </Link>
        {breakdown && (
          <div style={{ fontSize: 11, color: MUTED, marginTop: 2 }}>{breakdown}</div>
        )}
      </div>

      {/* Sessions count (plain text) */}
      <div style={{ textAlign: "right", fontSize: 12, color: hasDates ? INK : MUTED }}>
        {dateCountLabel}
      </div>

      {/* Edit affordance */}
      <div style={{ textAlign: "right" }}>
        {onEdit && !isLean && (
          <button
            type="button"
            onClick={() => onEdit(p)}
            // 26px before this.
            style={{ ...editLinkStyle, ...tapTarget(narrow) }}
            title={p.curriculum_id
              ? "Change the class for this program"
              : "Match this program to a class from your Offerings library"}
          >
            {p.curriculum_id ? "Change class" : "Match class"}
          </button>
        )}
      </div>
    </div>
    {isDatesExpanded && (
      <ExpandedProgramPanel
        program={p}
        dates={scheduleArr}
        drift={drift}
        districtHasCalendar={districtHasCalendar}
        onUpdate={onUpdate}
        onScheduleChanged={onScheduleChanged}
        onPublish={onPublish}
        onUnpublish={onUnpublish}
        onDelete={onDelete}
                onCancel={onCancel}
        onDuplicate={onDuplicate}
        termOptions={termOptions}
        locations={locations}
        orgSlug={orgSlug}
        orgActiveTerm={orgActiveTerm}
      />
    )}
    </>
  );
}

// Inline expand-edit panel. Shows the existing session-dates view at the
// bottom, an editable form for day/time/dates/capacity/price/location at
// the top, and the unpublish + delete actions on a footer row. The panel
// only renders when the operator clicks "Expand" on a program row.
function ExpandedProgramPanel({ program, dates, drift, districtHasCalendar, onUpdate, onScheduleChanged, onPublish, onUnpublish, onDelete, onCancel, onDuplicate, termOptions, locations, orgSlug, orgActiveTerm }) {
  // Lean ops don't have partner-run registration or instructors — hide those.
  const { org: panelOrg } = useOutletContext() ?? {};
  const isLean = panelOrg?.instructor_pay_model === "enrops_platform";
  const navigate = useNavigate();
  // What a family is charged for the price in this panel. Same endpoint the
  // registration flow asks. See src/components/FamiliesPayNote.jsx.
  const panelFeeConfig = useOrgFeeConfig(orgSlug || panelOrg?.slug);
  // Reads the SAVED row, not the local draft below: Publish writes status and
  // nothing else, so an unsaved price change must not talk the gate out of the
  // way. Saving first is what moves it.
  const publishBlocked = publishBlockedByStripe(panelOrg, program);
  // Local draft so the operator can edit several fields and save in one go
  // (avoid round-tripping the DB on every keystroke).
  const [draft, setDraft] = useState({
    // Normalized so a legacy lowercase row still selects its real day instead
    // of showing an empty picker (which looked like "no day set").
    day_of_week: titleDay(program.day_of_week),
    // Stored as 12-hour text ("2:45 PM"); <input type="time"> needs 24-hour.
    start_time: to24h(program.start_time),
    end_time: to24h(program.end_time),
    // On an OCCASIONAL early-release day the class still meets, earlier. Blank
    // means it is skipped that day, which is what every program did before
    // 20260814a. Set here as well as in the post-calendar-upload question,
    // because that question only fires when a calendar is saved and an operator
    // changes their mind (or adds a class) long after that.
    early_release_start_time: to24h(program.early_release_start_time),
    early_release_end_time: to24h(program.early_release_end_time),
    first_session_date: program.first_session_date ?? "",
    session_count: program.session_count ?? "",
    // Range mode: 'count' (default, the J2S way) vs 'range' (Jeff's way -- count
    // derives from start+end). end_date is only used in range mode.
    schedule_mode: program.schedule_mode === "range" ? "range" : "count",
    end_date: program.end_date ?? "",
    // A CAMP'S DAYS AND ITS HALF/FULL DAY, editable from here since 2026-10-01.
    // Until then a camp was fixed the moment it was created: the only way to
    // change which days it ran, or that it was a half day rather than a full
    // one, was to cancel it and build it again - taking its registrations with
    // it. Both are plain columns the builder already writes; nothing here is a
    // second way to decide them, only a way to change them.
    class_days: Array.isArray(program.class_days) ? [...program.class_days] : null,
    session_type: program.session_type ?? "",
    max_capacity: program.max_capacity ?? "",
    // Staffing (20261014b). Both are SELECTED above - without that the draft
    // seeds blank, the delta below reads every save as a change, and
    // instructors_needed (NOT NULL) would be written empty.
    instructors_needed: program.instructors_needed ?? 1,
    second_instructor_after_registrations: program.second_instructor_after_registrations ?? "",
    // Families-facing blurb on the registration page. Editable here so a program
    // that already exists can get one - the lean builder only just started
    // collecting it, so every program created before now has none.
    short_description: program.short_description ?? "",
    // The class NAME. For a lean provider this is free text typed once in the
    // builder and, until now, unchangeable afterwards - full-nav orgs got "Change
    // class", which swaps the curriculum behind it, not the name. `curriculum` is
    // NOT NULL, so the save below refuses to blank it.
    curriculum: program.curriculum ?? "",
    // Who the class is for. Neither pair was editable here at all, so a range set
    // at creation was permanent and one left blank could never be filled in.
    // Every one of these must be SELECTED above before it is written, or a save
    // would read undefined and null out J2S's 90 grade ranges.
    grade_min: program.grade_min ?? "",
    grade_max: program.grade_max ?? "",
    age_min: program.age_min ?? "",
    age_max: program.age_max ?? "",
    price_cents: program.price_cents ?? "",
    // A camp's price schedule (20261201a), chosen here as well as on Money >
    // Camp pricing (Jessica 12/2). "" = no schedule, the price is typed.
    price_schedule_id: program.price_schedule_id ?? "",
    // Which pricing-sheet tier this class sits in. Read by the early-bird rule:
    // preschool classes are left out of term-wide early-bird pricing.
    price_tier: program.price_tier ?? "standard",
    program_location_id: program.program_location_id ?? "",
    room: program.room ?? "",
    runs_own_registration: program.runs_own_registration ?? false,
    external_registration_url: program.external_registration_url ?? "",
    list_in_public_catalog: program.list_in_public_catalog ?? false,
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [savedFlash, setSavedFlash] = useState(false);

  // Whether this class takes its term's early bird. Held OUTSIDE `draft` for the
  // same reason panelMode is: every key in draft is a real `programs` column, and
  // this is a switch position, not a column. What it writes (two prices and the
  // opt-out flag) is worked out by earlyBirdPatch at save time.
  const [earlyBirdOn, setEarlyBirdOn] = useState(!program.early_bird_opt_out);
  // A SAVE THE OPERATOR DID NOT AIM AT THE EARLY BIRD MUST NOT WRITE IT -- the
  // same rule, for the same reason, as audienceTouched below.
  //
  // The preview is a snapshot of the TERM's offer taken when the panel opened,
  // and nothing in this panel makes it refresh when that offer changes. So an
  // operator who opens this panel, leaves it, and comes back after a colleague
  // has run Apply with a new deal would, on saving an unrelated room edit, write
  // the OLD deal back over the new one. The changed-fields filter below does not
  // catch it: once the panel re-reads the row, the stale patch and the fresh row
  // genuinely differ, which is exactly when the filter lets a write through.
  // Ref alongside the state for the same reason audienceTouchedRef exists: the
  // resync effect below must read it without listing it as a dependency.
  const [earlyBirdTouched, setEarlyBirdTouched] = useState(false);
  const earlyBirdTouchedRef = useRef(false);
  function touchEarlyBird(v) {
    setEarlyBirdOn(v);
    setEarlyBirdTouched(true);
    earlyBirdTouchedRef.current = true;
  }
  const earlyBirdPreview = useEarlyBirdPreview({
    orgId: isLean ? null : panelOrg?.id,   // lean orgs have no term-wide early bird
    term: program.term,
    // The DRAFT values, not the stored row: an operator who has just typed a new
    // price, or just ticked "the partner runs registration", must be told what
    // THAT means before they save it.
    priceCents: draft.price_cents,
    status: program.status,
    runsOwnRegistration: draft.runs_own_registration,
    priceTier: draft.price_tier,
    // In range mode the stored first session is the first meeting day on or
    // after the typed start, the same derivation the save uses for a camp.
    firstSessionDate: (draft.schedule_mode === "range" && Array.isArray(draft.class_days) && draft.class_days.length > 0
      ? firstMeetingDayOnOrAfter(draft.first_session_date, draft.class_days)
      : null) || draft.first_session_date || null,
  });

  // How many OCCASIONAL early-release days land on this class's weekday.
  //
  // Fetched rather than assumed, and fetched from the same SQL the date
  // derivation uses, because "occasional" is not a property of the calendar --
  // it is a property of this class's weekday AT this location. A weekday that
  // is early-release every week all year is that location's normal schedule and
  // returns nothing here, which is correct: it was never skipped and there is
  // nothing to decide.
  //
  // 0 -> the two fields below are not rendered at all. Showing "what time on
  // early-release days?" to a class that has none is a question with no
  // consequence, and the operator cannot tell that from a question that matters.
  const [erDayCount, setErDayCount] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const weekday = program.first_session_date
      ? new Date(`${program.first_session_date}T00:00:00Z`).getUTCDay()
      : null;
    if (!panelOrg?.id || !program.program_location_id || weekday === null) {
      setErDayCount(0);
      return;
    }
    (async () => {
      const { data, error } = await supabase.rpc("resolve_district_early_release_exceptions", {
        p_org_id: panelOrg.id,
        p_location_id: program.program_location_id,
        p_term: program.term,
        p_weekday: weekday,
      });
      if (cancelled) return;
      if (error) {
        // Leave the fields hidden rather than showing a control whose effect we
        // could not verify. A value already set still saves and still works --
        // this only governs whether the inputs are offered.
        console.error("[ProgramsCalendar] early-release lookup failed", error);
        setErDayCount(0);
        return;
      }
      setErDayCount(Array.isArray(data) ? data.length : 0);
    })();
    return () => { cancelled = true; };
  }, [panelOrg?.id, program.program_location_id, program.term, program.first_session_date]);

  // Which pair the panel is currently editing, and the one coercion that has to be
  // right: "" means NOT STATED, but grade K is 0, which is falsy. `Number("") || null`
  // gives null for both, so K and blank become the same thing.
  // Which pair is on screen. Held OUTSIDE `draft` on purpose: every other key in
  // draft is a real `programs` column, and a UI-only key sitting among them is how
  // a future `.update(draft)` or key-diff ends up trying to write a column that
  // does not exist. Seeded from the row through the shared rule.
  const [panelMode, setPanelMode] = useState(() => audienceMode(program));

  // RE-READ THE ROW WHEN IT CHANGES UNDERNEATH US.
  //
  // `draft` is seeded once at mount, and this panel has no key, so anything that
  // edits the same row while the panel is open is invisible to it - and handleSave
  // writes every field from the draft. The live case: expand a class, then use
  // "Change class" in the same row header to swap the curriculum. The modal saves
  // and the row header updates, but the panel still holds the OLD name, so its next
  // save (even one aimed only at the room) writes that name back while curriculum_id
  // points at the new class. Publish/unpublish and the post-save merge take the same
  // path. Fields the operator has already edited are left alone - only the ones they
  // have not touched follow the row.
  // Nothing is written to the four audience columns until the operator actually
  // aims at them - see the save. Set by the pills AND by the range fields, because
  // "they picked grades" and "they typed a grade" are both intent. A ref rides
  // alongside the state so the resync effect below can read it without listing it as
  // a dependency and re-running every time it flips.
  const [audienceTouched, setAudienceTouched] = useState(false);
  const audienceTouchedRef = useRef(false);
  const seededFromRef = useRef(program);
  useEffect(() => {
    const prev = seededFromRef.current;
    if (prev === program) return;
    seededFromRef.current = program;
    setDraft((d) => {
      const next = { ...d };
      // Only adopt a field when it actually changed on the row AND the operator's
      // draft still matches what the row used to say (i.e. they have not edited it).
      //
      // COMPARED AS STRINGS, deliberately. The row supplies numbers (grade_min 3,
      // max_capacity 20, price_cents 1500) while every input in this panel writes
      // strings, so a raw === made "the operator has not edited this" permanently
      // false for any numeric field they had ever touched. The panel then refused to
      // adopt an outside change AND wrote its stale value back on the next save -
      // exactly the clobber this effect exists to prevent.
      const same = (a, b) => String(a ?? "") === String(b ?? "");
      for (const k of ["curriculum", "room", "short_description", "price_cents", "price_tier", "max_capacity", "program_location_id", "grade_min", "grade_max", "age_min", "age_max", "instructors_needed", "second_instructor_after_registrations"]) {
        const was = prev?.[k] ?? "";
        const now = program?.[k] ?? "";
        if (!same(was, now) && same(d[k], was)) next[k] = now;
      }
      return next;
    });
    if (!audienceTouchedRef.current) setPanelMode(audienceMode(program));
    // The early-bird switch follows the row too -- unless the operator has moved
    // it, in which case adopting the row would throw away the edit they are in the
    // middle of making. Same shape, and same reason, as audienceTouchedRef above.
    if (!earlyBirdTouchedRef.current) setEarlyBirdOn(!program.early_bird_opt_out);
  }, [program]);
  // SWITCHING THE TAB IS NOT AN EDIT. Only entering a VALUE is.
  //
  // The first attempt at this counted the pills as intent, which failed the exact
  // case it was written for: the operator clicks "Ages" purely to see what is
  // there, the (empty) age boxes appear, they save the room edit they came for -
  // and because "they touched it" was true, the empty pair was written and the
  // grade range was destroyed. Verified against the live row: it really did null
  // grades 0-5 on a J2S class.
  //
  // A save must write what the operator ENTERED, not which tab they were looking
  // at. Clearing a range on purpose is still possible and still explicit: set the
  // dropdowns back to the blank option, which IS a value edit.
  // ONE RULE: what is on screen is what gets written.
  //
  // This started as two variables - the tab being viewed and the pair last typed
  // into - so that switching tabs could not destroy an edit. Every fix to that
  // split produced a new defect: a save wrote a pair the operator could not see; the
  // backwards-range guard checked one pair while the save wrote the other, so
  // "Grades 5 to 2" could be waved through; and the panel and the builder ended up
  // disagreeing about which pair a submit writes. Three attempts, three new bugs.
  //
  // So the model is now the simple one. `panelMode` decides BOTH what is displayed
  // and what is saved, and `audienceTouched` is a plain "did they type a value".
  // Switching to an empty Ages tab and saving does clear the grades - but the empty
  // boxes are right there on screen, so it is visible rather than silent, which is
  // the property the two-variable version kept failing to deliver.
  function setAudience(key, value) {
    if (key === "mode") { setPanelMode(value); return; }
    setAudienceTouched(true);
    audienceTouchedRef.current = true;
    set(key, value);
  }
  const usingGradesInPanel = panelMode === "grades";
  // THE GUARD MUST CHECK THE PAIR THAT WILL BE WRITTEN, not the tab on screen.
  //
  // Splitting "which tab am I looking at" (panelMode) from "which pair did I type
  // in" (audienceTouched) opened an escape hatch: enter Grades 5 to 2, Save greys
  // out correctly, click the Ages pill - the guard re-evaluated against the empty
  // age pair, found nothing wrong, and re-enabled Save while the patch still wrote
  // the backwards grades, and "Grades 5-2" reached the family card.
  //
  // WHAT CHANGED SINCE: `programs_grade_range_valid` / `programs_age_range_valid`
  // (migration 20260807a, already applied to staging AND prod) now reject a
  // backwards range at the database. This guard is therefore no longer the only
  // thing standing between the operator and a bad row - but it is the only thing
  // standing between them and a raw Postgres constraint string, so it matters more
  // than before, not less. Every control that reaches handleSave needs it: the Save
  // button and the drift notice's "Update to N sessions", which is the same handler.
  //
  // audienceTouched is null until the operator types, and nothing is written then,
  // so there is nothing to guard.
  const audienceBackwardsInPanel = usingGradesInPanel
    ? rangeBackwards(draft.grade_min, draft.grade_max)
    : rangeBackwards(draft.age_min, draft.age_max);

  // Copy-to-term: pick a season + year to copy this program into as a draft.
  // Operators think "Winter 2027", not "WI27" - so we present a Season and a
  // Year dropdown and compose the term code ourselves. copyResult holds the
  // outcome message shown inline.
  const [copySeason, setCopySeason] = useState(""); // "FA" | "WI" | "SP" | "SU"
  const [copyYear, setCopyYear] = useState("");     // 4-digit year string, e.g. "2027"
  const [copying, setCopying] = useState(false);
  const [copyResult, setCopyResult] = useState(null); // { ok: bool, message }
  const copyTargetTerm = composeCopyTerm(copySeason, copyYear);

  // The season this class will be in once saved. Only an edit to WHEN it runs can
  // move it; a price or room edit never does. Read by the preview below as well
  // as the save, so the days it counts use the school year it is moving into.
  const draftIsCamp = isCampProgram(program);
  const draftFirstMeeting = firstMeetingDayOnOrAfter(
    draft.first_session_date,
    draftIsCamp ? (draft.class_days ?? []) : [draft.day_of_week].filter(Boolean),
  ) || draft.first_session_date || null;
  const draftDaysMoved =
    (draft.first_session_date || "") !== (program.first_session_date || "")
    || draft.day_of_week !== titleDay(program.day_of_week)
    || (draft.class_days ?? []).join(",") !== (program.class_days ?? []).join(",");
  const draftTerm = draftDaysMoved
    ? termAfterDateChange(panelOrg, {
      current: program.term,
      firstMeetingIso: draftFirstMeeting,
      camp: draftIsCamp,
      oneTime: Number(draft.session_count) === 1,
    })
    : program.term;

  // Range mode live preview: as the operator types start/end, ask the DB to derive
  // the count + skipped no-school days for THIS location's calendar. Params-based
  // (preview_program_range_schedule) so it reflects the typed-but-unsaved dates,
  // not the stored row.
  // { count, skipped, first_session, last_session, dates } | { error }.
  // `dates` is the real session list, and the camp day/date check at save time
  // reads it - so it is part of this shape's contract, not an extra.
  const [rangePreview, setRangePreview] = useState(null);
  const [rangeLoading, setRangeLoading] = useState(false);
  useEffect(() => {
    if (draft.schedule_mode !== "range") { setRangePreview(null); setRangeLoading(false); return; }
    if (!draft.day_of_week || !draft.first_session_date || !draft.end_date || !draft.program_location_id || !program.organization_id) {
      setRangePreview(null); setRangeLoading(false); return;
    }
    let alive = true;
    setRangeLoading(true);
    supabase.rpc("preview_program_range_schedule", {
      p_organization_id: program.organization_id,
      p_location_id: draft.program_location_id,
      p_term: draftTerm,
      p_day_of_week: titleDay(draft.day_of_week),
      p_start_date: draft.first_session_date,
      p_end_date: draft.end_date,
      // THE PENDING VALUE, not the saved row. In range mode this preview's count
      // is materialized straight into session_count by the same save, so if the
      // preview still subtracts the early-release dates while the patch also
      // turns them back ON, the two halves of one write contradict each other and
      // the schedule silently ends weeks early. Code-review finding #2.
      p_early_release_start_time: draft.early_release_start_time
        ? to12hText(draft.early_release_start_time)
        : null,
      // A CAMP is a range program that meets on several weekdays. Without this
      // the preview takes the weekly arm, counts only day_of_week (a camp's
      // FIRST day), and this count is materialized straight into session_count
      // by the save below -- so editing a ten-day Mon-Fri camp's price would
      // silently store "2 sessions".
      //
      // READ FROM THE DRAFT, not the saved row, now that the days ARE editable:
      // turning Friday off has to change the count the operator sees BEFORE
      // they save, and it is this same preview the save materializes.
      p_class_days: draft.class_days?.length ? draft.class_days : null,
    }).then(({ data, error }) => {
      if (!alive) return;
      setRangeLoading(false);
      setRangePreview(error ? { error: error.message } : data);
    });
    return () => { alive = false; };
    // early_release_start_time is a dependency for the same reason: typing it
    // changes the count this preview is about to hand to the save.
    // class_days joins the deps as a STRING: it is an array, and a fresh array
    // with the same days would otherwise re-run this on every render.
  }, [draft.schedule_mode, draft.day_of_week, draft.first_session_date, draft.end_date, draft.program_location_id, draft.early_release_start_time, program.organization_id, draftTerm, (draft.class_days ?? []).join(",")]);

  function set(field, value) {
    setDraft((d) => ({ ...d, [field]: value }));
    setSaveError(null);
  }

  async function handleDuplicate() {
    const target = copyTargetTerm; // composed from the Season + Year dropdowns
    if (!target) return;
    // Composition can't produce a bad code, but the DB CHECK is the real gate;
    // keep a defensive guard so any future caller gets plain English, not a raw
    // Postgres constraint-violation string.
    if (!/^(FA|WI|SP|SU)\d{2}$/.test(target)) {
      setCopyResult({ ok: false, message: "Pick a season and a year to copy into." });
      return;
    }
    if (target === program.term) {
      setCopyResult({ ok: false, message: `This program is already in ${formatTermLabel(target)}. Pick a different term to copy into.` });
      return;
    }
    setCopying(true);
    setCopyResult(null);
    try {
      await onDuplicate(program.id, target);
      setCopyResult({ ok: true, message: `Copied as a draft in ${formatTermLabel(target)}. Switch the term picker above to find and edit it.` });
    } catch (err) {
      setCopyResult({ ok: false, message: err.message ?? String(err) });
    } finally {
      setCopying(false);
    }
  }

  // Is the row being edited a CAMP? Asked of the SAVED program, not the draft:
  // it decides which controls to show, and a camp whose days were all toggled
  // off mid-edit must not turn into a weekly class under the operator's hands.
  // isCampProgram, never `class_days != null` - an empty array is a class.
  //
  // Declared ABOVE handleSave, which reads it. A const read before its
  // declaration is safe inside a callback that runs after render, but that is a
  // distinction worth not relying on in a file this size.
  const isCampDraft = isCampProgram(program);

  // The business's camp price schedules, for the camp's "Price" choice. Read
  // only for a camp at a full-tier business (registration-only operators have
  // no schedules). A failed read leaves the list empty and the price typed.
  const [priceSchedules, setPriceSchedules] = useState([]);
  useEffect(() => {
    if (!isCampDraft || isLean || !program.organization_id) return;
    let off = false;
    supabase.from("price_schedules").select("id, name, steps")
      .eq("organization_id", program.organization_id).order("name")
      .then(({ data }) => { if (!off) setPriceSchedules(data ?? []); });
    return () => { off = true; };
  }, [isCampDraft, isLean, program.organization_id]);

  async function handleSave() {
    setSaving(true);
    setSaveError(null);
    try {
      // THE TWO CHECKS THAT USED TO LIVE ONLY ON THE SAVE BUTTON. "Save changes"
      // is disabled when the class has no location or its grade range reads
      // backwards, but a disabled button is not a guard: saveThenConnectStripe
      // also calls this function, and without these it would write a class with
      // no location (program_location_id NULL in count mode) or a backwards
      // range. Same wording as the button's tooltip, so the operator reads one
      // reason whichever button they pressed.
      if (!draft.program_location_id) {
        throw new Error("Pick a location first — every class needs one.");
      }
      if (audienceBackwardsInPanel) {
        throw new Error(rangeBackwardsMessage(panelMode));
      }
      // Staffing. The database CHECKs refuse these too (1-4, and a trigger of 1
      // or more); saying it here gives the operator a sentence, not a raw error.
      const neededNum = Number(draft.instructors_needed);
      if (!Number.isInteger(neededNum) || neededNum < 1 || neededNum > 4) {
        throw new Error("Instructors needed must be a whole number from 1 to 4.");
      }
      const triggerRaw = draft.second_instructor_after_registrations;
      const triggerNum = triggerRaw === "" || triggerRaw === null || triggerRaw === undefined ? null : Number(triggerRaw);
      if (triggerNum !== null && (!Number.isInteger(triggerNum) || triggerNum < 1)) {
        throw new Error("“Add a second instructor after” must be a whole number of registrations, 1 or more — or left blank for never.");
      }
      const isRange = draft.schedule_mode === "range";
      // Range mode: the count is DERIVED, not typed. Require a real window that
      // actually contains class days -- refuse to save a range program that would
      // resolve to 0 sessions (session_count is NOT NULL, and 0 is meaningless).
      let derivedCount = null;
      let rangeFirstSession = null;
      if (isRange) {
        if (!draft.day_of_week) {
          throw new Error("Range mode needs a day of the week for the class.");
        }
        if (!draft.first_session_date || !draft.end_date) {
          throw new Error("Range mode needs both a start date and an end date.");
        }
        if (draft.end_date < draft.first_session_date) {
          throw new Error("The end date is before the start date.");
        }
        // A CAMP WITH NO DAYS IS NOT A CLASS, it is an unfinished edit. Without
        // this the save writes neither class_days nor session_type (the patch
        // only writes them for a camp with days), so turning every day off and
        // pressing Save looked like it worked and changed nothing. Refusing
        // says which knob is wrong; silently converting a camp into a weekly
        // class would be far worse, and is what writing `[]` here would do.
        if (isCampDraft && !(draft.class_days ?? []).length) {
          throw new Error("Pick at least one day the camp runs.");
        }
        // AND IT STILL HAS TO SAY WHAT ITS DAYS PAY. The builder refuses to
        // CREATE a camp without this; refusing to SAVE one without it is the
        // other half of the same rule, and the half that was missing. The blank
        // option in the select is reachable, and choosing it would write NULL -
        // after which no instructor can mark a day of that camp taught and the
        // nightly seeder skips its pay rows, with nothing on screen to say why.
        // Validated against what a camp may be STORED with, not against the two
        // the builder offers: 'afternoon' is a real stored value that pays the
        // same as a morning, and an open camp on prod uses it. Checking the
        // offer list made that camp uneditable.
        if (isCampDraft && !isCampDayLength(draft.session_type)) {
          throw new Error("Say whether this camp is a half day or a full day.");
        }
        if (rangeLoading) {
          throw new Error("Still calculating the sessions — give it a second, then save.");
        }
        if (rangePreview?.error) {
          throw new Error("Couldn't calculate the sessions for that window — check the dates.");
        }
        // The preview only runs once a location is set (it needs the school calendar).
        // If it never ran, say THAT rather than misreporting an empty window.
        if (!rangePreview) {
          throw new Error("Pick a location first — the schedule uses its school calendar.");
        }
        derivedCount = Number(rangePreview.count);
        if (!derivedCount || derivedCount < 1) {
          throw new Error("No class days fall between that start and end date — adjust the dates.");
        }
        // Store the DERIVED first actual session (a real chosen-weekday date), so
        // first_session_date is always a true class day and derive_program_session_dates
        // keys off the right weekday. NO fallback to the raw typed start -- that could be
        // a non-chosen-weekday date, which would silently re-derive on the wrong day (the
        // seam-bug class). first_session is guaranteed non-null here (count>=1 above).
        rangeFirstSession = rangePreview.first_session;
        if (!rangeFirstSession) {
          throw new Error("Couldn't determine the first class date — check the day and dates.");
        }
        // A CAMP MUST NOT NAME A DAY IT NEVER MEETS. class_days is what the
        // catalog, the roster email and every family-facing label read to say
        // "Mon-Thu" - but the sessions actually delivered come from the DATE
        // WINDOW. Turning Thursday on without moving the end date left a camp
        // advertising four days and running three, which is the exact bug class
        // this whole build exists to fix, and it saved silently.
        //
        // Checked against the preview's own dates rather than the weekday span,
        // so a day lost to one of the site's closure_dates is caught too: either
        // way the camp does not meet that day, and saying it does is the lie.
        // Skipped if the preview has no dates array, because refusing to save on
        // a shape we cannot read would brick editing rather than protect it.
        if (isCampDraft) {
          const mismatch = campDayMismatchMessage(draft.class_days, rangePreview.dates);
          if (mismatch) throw new Error(mismatch);
        }
      } else {
        // Count mode: session_count is NOT NULL and 0 is meaningless. Guard here so a
        // blanked/zero field gives a plain message instead of a raw Postgres NOT NULL
        // error -- which would otherwise block saving EVERY other edit on the program.
        const n = draft.session_count === "" || draft.session_count === null ? NaN : Number(draft.session_count);
        if (!Number.isFinite(n) || n < 1) {
          throw new Error("Number of sessions must be at least 1.");
        }
      }
      // Listing on the public reg page needs somewhere to send families.
      if (draft.runs_own_registration && draft.list_in_public_catalog && !draft.external_registration_url?.trim()) {
        throw new Error("Add the partner's registration link before listing it on your public page.");
      }
      // An early-release class that ends before it starts reaches a parent as
      // "Class is 2:00–12:00 PM" and reaches their calendar as a VEVENT with the
      // end before the start, which RFC 5545 forbids. Same check the calendar
      // screen makes, so the two editors cannot disagree. Code-review finding #3.
      if (draft.early_release_start_time && draft.early_release_end_time
          && durationMinutes(draft.early_release_start_time, draft.early_release_end_time) === null) {
        throw new Error("The early-release end time must be after the start time.");
      }
      // A CAMP KEEPS ITS OWN SHAPE. class_days is what makes it a camp, and
      // day_of_week is DERIVED from it rather than chosen: the column is NOT
      // NULL and the public catalog matches it with `=`, so it has to be the
      // camp's first ACTUAL meeting day. An operator who moves a Mon-Thu camp's
      // start to a Sunday, or turns Monday off, would otherwise leave
      // day_of_week naming a day the camp no longer meets - which is the exact
      // column every "Mondays" bug in this build came from. Same derivation the
      // builder uses on create.
      const editingCamp = isRange && Array.isArray(draft.class_days) && draft.class_days.length > 0;
      const campFirstDay = editingCamp
        ? (rangeFirstSession || firstMeetingDayOnOrAfter(draft.first_session_date, draft.class_days))
        : null;
      const patch = {
        // The class weekday is the operator's choice in BOTH modes - except on a
        // camp, where it is derived from the days it runs (above).
        day_of_week: editingCamp
          ? (campFirstDay ? WEEKDAY_NAMES[new Date(`${campFirstDay}T00:00:00`).getDay()] : (program.day_of_week ?? null))
          : (draft.day_of_week ? titleDay(draft.day_of_week) : null),
        // Only ever written for a camp. A weekly class keeps class_days NULL and
        // session_type NULL - writing '' or [] here would make isCampProgram and
        // the pay rules disagree about what this row is.
        ...(editingCamp
          ? { class_days: draft.class_days, session_type: draft.session_type || null }
          : {}),
        // Convert the 24-hour input values back to the stored 12-hour text format.
        start_time: draft.start_time ? to12hText(draft.start_time) : null,
        end_time: draft.end_time ? to12hText(draft.end_time) : null,
        // Clearing this is a real answer ("skip that day again"), not a missing
        // value, so a blank writes NULL rather than being left alone.
        early_release_start_time: draft.early_release_start_time ? to12hText(draft.early_release_start_time) : null,
        early_release_end_time: draft.early_release_end_time ? to12hText(draft.early_release_end_time) : null,
        first_session_date: isRange ? rangeFirstSession : (draft.first_session_date || null),
        schedule_mode: isRange ? "range" : "count",
        // end_date only means anything in range mode; null it in count mode so a
        // program switched back to count never carries a stale window.
        end_date: isRange ? (draft.end_date || null) : null,
        // Range mode materializes the DERIVED count into session_count -- the same
        // field count mode uses -- so pricing/payroll/emails/date-fns all keep
        // working unchanged. Computed from the typed dates (rangePreview), not from
        // the stored row.
        session_count: isRange
          ? derivedCount
          : (draft.session_count === "" || draft.session_count === null ? null : Number(draft.session_count)),
        max_capacity: draft.max_capacity === "" || draft.max_capacity === null ? null : Number(draft.max_capacity),
        // Validated above; blank trigger = NULL = never.
        instructors_needed: neededNum,
        second_instructor_after_registrations: triggerNum,
        // NULL rather than "" when cleared, so the catalog's `short_description &&`
        // guard reads it as absent instead of rendering an empty paragraph. Safe to
        // write because short_description is now SELECTED above -- without that the
        // draft would start undefined and every save here would blank a description
        // the operator never touched (91 of 95 prod programs have one).
        short_description: draft.short_description?.trim() ? draft.short_description.trim() : null,
        // NOT NULL in the database and the name families read on the card, so a
        // blank box keeps the existing name rather than failing the save or
        // publishing an untitled class. Guarded again below with a visible message.
        curriculum: draft.curriculum?.trim() ? draft.curriculum.trim() : program.curriculum,
        // AUDIENCE IS OMITTED UNLESS THE OPERATOR TOUCHED IT.
        //
        // The first version wrote all five columns on EVERY save, from whichever pill
        // happened to be selected. That made a routine edit destructive: open a class
        // showing "Grades K-5" to fix the room, click "Ages" once to see what is
        // there, save - and the grade range is gone, with no confirm and nothing left
        // on screen to restore it from. It also silently nulled the age range of any
        // row carrying both pairs, because the panel opens on grades.
        //
        // A save that the operator did not aim at this field must not write it. The
        // patch comes from ONE helper so the "never both" rule and the age_format
        // rule cannot drift from the builder's copy - they used to be four hand-copied
        // ternaries in two files.
        //
        // The `audienceTouched` gate is now belt AND braces: the changed-fields filter
        // below would drop these anyway when they match the row. It stays because it
        // is the one case where "unchanged" is not the whole story - switching to an
        // empty tab produces all-nulls, which genuinely DIFFER from the row and would
        // otherwise be sent as a deliberate clear.
        ...(audienceTouched
          ? audiencePatch(panelMode, {
            gradeMin: draft.grade_min, gradeMax: draft.grade_max,
            ageMin: draft.age_min, ageMax: draft.age_max,
          })
          : {}),
        // A camp on a price schedule (20261201a): the schedule owns its price and
        // early bird, so this panel writes neither. The database would replace
        // them anyway (programs_follow_price_schedule); not sending them keeps
        // the save honest about what it changed.
        // Choosing a schedule here (or "None") writes only the choice: the
        // database sets the price from it, or, coming OFF a schedule, puts the
        // schedule's full price back. A price typed in the same save would be
        // overwritten, so it isn't sent until the camp is off a schedule.
        ...(isCampDraft && !isLean && (draft.price_schedule_id || "") !== (program.price_schedule_id || "")
          ? { price_schedule_id: draft.price_schedule_id || null }
          : {}),
        ...(program.price_schedule_id || draft.price_schedule_id ? {} : {
          price_cents: draft.price_cents === "" || draft.price_cents === null ? null : Number(draft.price_cents),
        }),
        ...(isLean ? {} : { price_tier: draft.price_tier || "standard" }),
        // Spread, not assigned, and only when the operator moved the switch.
        // earlyBirdPatch ALSO returns null for "leave the stored early bird
        // alone" -- the lookup failed, no price is typed, or this term's programs
        // carry different discounts so there is no single price to write. Writing
        // nulls in any of those would strip a discount families may already be
        // registering under.
        ...(isLean || !earlyBirdTouched || program.price_schedule_id || draft.price_schedule_id
          ? {}
          : earlyBirdPatch(earlyBirdPreview, earlyBirdOn, new Date(), panelOrg?.timezone || "UTC") ?? {}),
        program_location_id: draft.program_location_id || null,
        room: draft.room || null,
        runs_own_registration: !!draft.runs_own_registration,
        external_registration_url: draft.runs_own_registration
          ? (draft.external_registration_url?.trim() || null)
          : null,
        list_in_public_catalog: draft.runs_own_registration
          ? !!draft.list_in_public_catalog
          : false,
      };
      // FULL PRICE BEFORE THE FIRST SESSION (20261207c). Moving the first class
      // to on or before the STORED early-bird end would be refused by the
      // database, and the early-bird switch is greyed out in that state
      // (starts_before_deadline), so she could never get past it. Clear the
      // stored early bird with the move instead, the way a skipped class is
      // cleared everywhere else. A schedule's camp is priced by its schedule.
      if (!isLean && !program.price_schedule_id && !draft.price_schedule_id
          && !("early_bird_deadline" in patch) && program.early_bird_deadline
          && patch.first_session_date
          && String(patch.first_session_date).slice(0, 10) <= String(program.early_bird_deadline).slice(0, 10)) {
        patch.early_bird_price_cents = null;
        patch.early_bird_deadline = null;
      }
      // Live-program guard: if this save actually CHANGES the schedule and the
      // program already has enrolled families, confirm first -- a schedule change
      // moves their real class dates. Checked at save time against live registrations
      // (like Delete), so the count is authoritative, not a stale prop. Only when a
      // schedule field truly changed, so price/room/capacity edits never prompt.
      const norm = (v) => (v === "" || v === undefined ? null : v);
      const scheduleChanged =
        norm(patch.schedule_mode) !== norm(program.schedule_mode ?? "count") ||
        norm(patch.first_session_date) !== norm(program.first_session_date) ||
        norm(patch.end_date) !== norm(program.end_date) ||
        Number(patch.session_count) !== Number(program.session_count) ||
        norm(patch.day_of_week) !== norm(program.day_of_week ? titleDay(program.day_of_week) : null) ||
        norm(patch.program_location_id) !== norm(program.program_location_id);
      if (scheduleChanged) {
        const { count: enrolledCount, error: regErr } = await supabase
          .from("registrations")
          .select("id", { count: "exact", head: true })
          .eq("program_id", program.id)
          // This count drives the enrolled-families confirm before a schedule change.
          // A waiting child has no class dates to move, so counting them would prompt
          // about families who are not affected.
          .neq("status", WAITLIST_STATUS)
          .is("cancelled_at", null);
        // FAIL CLOSED: if the enrollment check errors we can't prove the program is
        // empty, so warn anyway rather than silently move possibly-enrolled families'
        // dates (Delete aborts on this error; here a soft confirm is enough).
        const mightBeEnrolled = regErr ? true : (enrolledCount ?? 0) > 0;
        if (mightBeEnrolled) {
          const lead = regErr
            ? "Couldn't confirm whether families are enrolled, so to be safe:"
            : `${enrolledCount} ${enrolledCount === 1 ? "family is" : "families are"} enrolled in this program.`;
          // Says outright that saving sends nothing: operators asked before saving
          // because the old wording left it open. True as of this writing - nothing
          // on the save path (this handler, onUpdate, the programs triggers) emails
          // families. If a save ever starts notifying, change this line with it.
          const ok = window.confirm(
            `${lead} Changing the schedule will move their class dates. `
            + "Families are not notified automatically. Save anyway?",
          );
          if (!ok) return false; // NOT saved; finally{} resets saving
        }
      }
      // SEND ONLY WHAT CHANGED.
      //
      // This panel used to write all twenty fields on every save, so each save
      // asserted a value for everything the operator never touched - and any field
      // whose draft had gone stale became a silent overwrite. Nearly every
      // destructive bug found in this panel traces back to that one choice: an edit
      // aimed at the room nulled a grade range; a second tab's change was reverted;
      // a "Change class" swap was undone by a later price edit. Those are not
      // separate bugs, they are one bug wearing different hats.
      //
      // A save now carries the fields the operator actually changed and nothing
      // else, so a field nobody edited cannot be clobbered no matter how stale the
      // draft is. Compared as strings because inputs produce "20" where the row
      // holds 20, and null/undefined/"" all mean "not set" on one side or the other.
      //
      // `patch` (the full object) is still what scheduleChanged above and the draft
      // sync below read - they need the INTENDED value, not the delta.
      // Bookkeeping every save owes, whether or not it wrote anything.
      //
      //  - first_session_date: in range mode the stored value is the DERIVED first
      //    session (a real chosen-weekday date), not the typed window start.
      //  - end_date: count mode stores NULL (count programs have no window), but the
      //    draft still holds the old date, so a range->count save left the banner
      //    comparing a stale draft end date against the nulled stored value.
      //  - curriculum: a blank box falls back to the stored name, so without this
      //    the field stayed empty under a red warning after a successful save.
      //  - the audience edit is SPENT once stored. Without resetting it the panel
      //    stayed permanently "touched", resending all five audience columns from a
      //    stale draft on every later save.
      //
      // Hoisted into one function because the no-op path needs it too: it is the
      // banner's only way to learn the draft already matches the row.
      function reconcileDraftToStored() {
        setAudienceTouched(false);
        audienceTouchedRef.current = false;
        // The early-bird edit is SPENT once stored, for the same reason: leaving
        // it "touched" would resend a snapshot of the term's offer on every later
        // save, which is the stale write this flag exists to prevent.
        setEarlyBirdTouched(false);
        earlyBirdTouchedRef.current = false;
        setDraft((d) => ({
          ...d,
          curriculum: patch.curriculum ?? d.curriculum,
          first_session_date: patch.first_session_date ?? "",
          end_date: patch.end_date ?? "",
        }));
      }
      // day_of_week is compared THROUGH titleDay, exactly as scheduleChanged above
      // does. Older rows store it lowercase, so a raw string compare made
      // "monday" !== "Monday" on every single save: the field was always in the
      // delta, the "nothing changed" branch could never fire, and a schedule column
      // was written while scheduleChanged had said false - slipping past the
      // enrolled-families confirm. Two definitions of "changed" forty lines apart
      // is the same split this component just finished removing elsewhere.
      const sameStored = (k, stored, next) => {
        if (k === "day_of_week") return norm(stored ? titleDay(stored) : null) === norm(next);
        return String(stored ?? "") === String(next ?? "");
      };
      const changed = {};
      for (const [k, v] of Object.entries(patch)) {
        if (!sameStored(k, program[k], v)) changed[k] = v;
      }
      if (Object.keys(changed).length === 0) {
        // Nothing to write. Say so rather than round-tripping an empty update and
        // reporting success for work that never happened - but still reconcile the
        // draft below, because the banner it drives compares against the STORED
        // values and would otherwise stay stuck claiming unsaved changes forever,
        // which also hides the drift notice (it renders only when nothing is
        // pending). Skipping the write is not the same as skipping the bookkeeping.
        reconcileDraftToStored();
        setSavedFlash(true);
        setTimeout(() => setSavedFlash(false), 1500);
        return true; // nothing was unsaved; finally{} resets saving
      }
      if (draftTerm && draftTerm !== program.term) changed.term = draftTerm;
      const saveResult = await onUpdate(program.id, changed);
      // Sync the draft to what was actually STORED for every field the
      // "unsaved schedule changes" banner compares, so a good save always clears
      // it. Two fields the save rewrites out from under the draft:
      //  - first_session_date: in range mode the stored value is the DERIVED first
      //    session (a real chosen-weekday date), not the typed window start.
      //  - end_date: count mode stores NULL (count programs have no window), but the
      //    draft still holds the old date -- so a range->count save left the banner
      //    stuck comparing a stale draft end date against the nulled stored value.
      // The audience edit is SPENT once it is stored. Without this the panel stayed
      // permanently "touched": every later save - a room fix, a price change - kept
      // resending all five audience columns from a stale draft, so anything that
      // changed them in between (a second tab, a SQL correction, an import) was
      // silently reverted by an edit aimed at something else entirely. It also left
      // the row-resync deaf for the rest of the session.
      reconcileDraftToStored();
      // THE SAVE SUCCEEDED EITHER WAY — the row was written before the dates were
      // re-read, so the bookkeeping above runs regardless and the "unsaved
      // changes" banner clears. What differs is whether the dates BELOW this
      // panel are the new ones. Saying nothing here is what produced a "✓ Saved"
      // sitting over a stale list, so the two outcomes get two different messages
      // and neither claims the other's state.
      if (saveResult?.datesStale) {
        setSaveError(
          "Saved — but the class dates below couldn't be refreshed just now, "
          + "so they may still show the old schedule. Reload the page to see them.",
        );
      } else {
        setSavedFlash(true);
        setTimeout(() => setSavedFlash(false), 1500);
      }
      // The row IS written in both branches above (datesStale only means the
      // dates below could not be re-read), so this save succeeded.
      return true;
    } catch (err) {
      setSaveError(err.message ?? String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }

  // THE PANEL'S CONNECT-STRIPE CONTROLS SAVE FIRST. They used to be plain links
  // to the Payments screen, so anything typed in this panel and not yet saved
  // was thrown away on the way to Stripe - the same bug B1 the create forms had
  // and fixed on 2026-08-10 (publishGate.js PUBLISH_GATE_CTA_SAVE). Same answer
  // here: save, and leave only if the save succeeded. A refused or failed save
  // keeps the operator on the panel with the reason showing, edits intact. With
  // nothing unsaved, handleSave returns true at once and this just navigates.
  async function saveThenConnectStripe() {
    const saved = await handleSave();
    if (saved) navigate(STRIPE_CONNECT_ROUTE);
  }

  const isDraft = program.status === "draft";
  const isCancelled = program.status === "cancelled";
  const isOpen = program.status === "open";

  // Cancelling, and telling the families afterwards. Two panels rather than one
  // because they are two decisions: a class can be cancelled without a message
  // (Sawyer's behaviour, and the operator may want to phone instead), and a
  // message can be sent without cancelling anything.
  const [cancelling, setCancelling] = useState(false);
  const [tellingFamilies, setTellingFamilies] = useState(false);

  // Unsaved SCHEDULE edits? The SESSION DATES list at the bottom shows the SAVED
  // schedule (from the derive fn), so it won't match the form's live preview until
  // Save. Flag that so an in-progress edit doesn't look like the feature is "missing
  // dates". Range mode: session_count is derived, so compare the inputs, not the count.
  const schedNorm = (v) => (v === "" || v === undefined ? null : v);
  const schedulePendingSave =
    schedNorm(draft.schedule_mode) !== schedNorm(program.schedule_mode ?? "count") ||
    schedNorm(draft.first_session_date) !== schedNorm(program.first_session_date) ||
    schedNorm(draft.end_date) !== schedNorm(program.end_date) ||
    schedNorm(draft.day_of_week ? titleDay(draft.day_of_week) : null) !== schedNorm(program.day_of_week ? titleDay(program.day_of_week) : null) ||
    schedNorm(draft.program_location_id) !== schedNorm(program.program_location_id) ||
    // The days a camp runs are a schedule input like its dates are. Without
    // this, turning Friday off looked like no change at all: the unsaved-changes
    // banner stayed quiet and the drift notice kept comparing against a count
    // the operator had already edited away from.
    (draft.class_days ?? []).join(",") !== (program.class_days ?? []).join(",") ||
    (draft.schedule_mode !== "range" && Number(draft.session_count) !== Number(program.session_count));

  // Chunk 4 drift notice: this range program's materialized session_count went
  // stale because a school calendar changed after it was saved. Show the count the
  // window yields NOW (live from the preview once it loads; the drift snapshot until
  // then) and offer a one-click fix that just re-runs the normal Save -- which
  // re-materializes session_count against the current calendars and fires the same
  // live-program confirm if families are enrolled. No second write path. Hidden once
  // the operator starts editing (the unsaved-changes banner + live count cover that),
  // and hidden the moment the numbers agree again (honest state).
  const driftDerived = drift && draft.schedule_mode === "range"
    ? (rangePreview && !rangePreview.error && !rangeLoading
        ? Number(rangePreview.count)
        : (drift.derived ?? null))
    : null;
  const showDriftNotice = !!drift
    && draft.schedule_mode === "range"
    && !schedulePendingSave
    && driftDerived != null
    && driftDerived !== Number(program.session_count);

  return (
    <div style={{
      padding: "14px 16px 16px 16px",
      background: "#fafaf5",
      borderBottom: `1px solid ${RULE}`,
      fontSize: 13,
    }}>
      {showDriftNotice && (
        <div style={{
          display: "flex",
          gap: 12,
          alignItems: "center",
          flexWrap: "wrap",
          justifyContent: "space-between",
          padding: "10px 12px",
          marginBottom: 12,
          background: `${AMBER}14`,
          border: `1px solid ${AMBER}66`,
          borderRadius: 8,
          color: INK,
          fontSize: 12.5,
          lineHeight: 1.4,
        }}>
          <div style={{ flex: 1, minWidth: 220 }}>
            <strong style={{ color: "#8a5a00" }}>Schedule out of date.</strong>{" "}
            {driftDerived === 0
              ? `A calendar change means no class days fall in this window anymore. Its saved schedule still has ${program.session_count} session${Number(program.session_count) === 1 ? "" : "s"} — extend the end date below, then Save.`
              : `A school-calendar change means this program's dates now yield ${driftDerived} session${driftDerived === 1 ? "" : "s"}, but its saved schedule still has ${program.session_count}. Update to move families onto the corrected dates.`}
          </div>
          {driftDerived > 0 && (() => {
            // THIS BUTTON IS `handleSave` UNDER ANOTHER NAME, so it needs every guard
            // Save has. It was missing the backwards-range one, which made it the
            // escape hatch around it: type "Grades 8 to 2", watch Save grey out, then
            // click Update to N sessions instead and the same patch goes to a database
            // that now REFUSES the range (programs_grade_range_valid, 20260807a) - so
            // the operator gets a raw Postgres constraint string in the notice. Not
            // reachable on prod today only because the audience fields ship with this
            // branch; it would arrive reachable.
            const driftDisabled = saving || rangeLoading || !rangePreview || audienceBackwardsInPanel;
            return (
            <button
              type="button"
              onClick={handleSave}
              disabled={driftDisabled}
              style={{
                flexShrink: 0,
                padding: "7px 14px",
                background: BRIGHT,
                color: "#fff",
                border: "none",
                borderRadius: 6,
                fontSize: 12.5,
                fontWeight: 700,
                fontFamily: "inherit",
                cursor: driftDisabled ? "default" : "pointer",
                opacity: driftDisabled ? 0.6 : 1,
              }}
              title={audienceBackwardsInPanel
                ? rangeBackwardsMessage(panelMode)
                : "Re-derive the sessions from the current calendars and save. If families are enrolled, you'll be asked to confirm first."}
            >
              {saving ? "Updating…" : `Update to ${driftDerived} session${driftDerived === 1 ? "" : "s"}`}
            </button>
            );
          })()}
          {/* Surface a failed Update right here at the notice -- otherwise the only
              error message renders down by the form's Save button, off-screen from
              the button the operator just clicked, and the notice looks inert. */}
          {saveError && (
            <div style={{ flexBasis: "100%", color: "#b53737", fontSize: 12, fontWeight: 600 }}>
              {saveError}
            </div>
          )}
        </div>
      )}
      {/* Edit form — sectioned grid */}
      <div style={{ fontSize: 12, fontWeight: 700, color: PURPLE, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 }}>
        Edit program
      </div>
      <div style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
        gap: 12,
        marginBottom: 12,
      }}>
        {/* A CAMP PICKS DAYS, NOT A DAY. Showing the single weekday select for
            a camp would be offering to edit day_of_week, which on a camp is a
            DERIVED value holding its first meeting day - changing it by hand
            would make the column disagree with the days it actually runs. The
            toggles write class_days and the save re-derives day_of_week from
            them, exactly as the builder does on create. Same list and same
            toggle as the builder, so the two cannot drift. */}
        {isCampDraft ? (
          <ExpandField label="Days it runs">
            <div style={{ display: "flex", gap: 4 }}>
              {CAMP_WEEKDAYS.map((d) => {
                const on = (draft.class_days ?? []).includes(d.value);
                return (
                  <button
                    key={d.value}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set("class_days", toggleCampDay(draft.class_days ?? [], d.value))}
                    style={{
                      flex: 1, padding: "7px 0", borderRadius: 6, cursor: "pointer", fontFamily: "inherit",
                      fontSize: 12, fontWeight: on ? 700 : 500,
                      background: on ? "#EEEDFE" : "#fff",
                      color: on ? "#26215C" : MUTED,
                      border: `1px solid ${on ? BRIGHT : RULE}`,
                    }}
                  >{d.label}</button>
                );
              })}
            </div>
          </ExpandField>
        ) : (
        <ExpandField label="Day of week">
          {/* Editable in BOTH modes. In range mode this IS the class weekday the
              derivation follows -- the start date is only the window's earliest edge,
              and the schedule snaps to the first of THIS weekday on/after it.
              Option values are Title-Case to match how the column is stored -- a
              lowercase value breaks the VIP bundle match and renders lowercase on
              the public catalog. */}
          <select value={titleDay(draft.day_of_week)} onChange={(e) => set("day_of_week", e.target.value)} style={expandInputStyle}>
            <option value="">—</option>
            {DAYS_OF_WEEK.map((d) => (
              <option key={d} value={DAY_LABELS[d]}>{DAY_LABELS[d]}</option>
            ))}
          </select>
        </ExpandField>
        )}
        {/* WHAT EACH DAY PAYS. Camp only - a weekly class always pays the
            after-school rate and keeps session_type NULL. */}
        {isCampDraft && (
          <ExpandField label="Half day or full day">
            <select value={draft.session_type ?? ""} onChange={(e) => set("session_type", e.target.value)} style={expandInputStyle}>
              <option value="">Choose one…</option>
              {campDayLengthOptions(program.session_type).map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </ExpandField>
        )}
        <ExpandField label="Start time">
          <input type="time" value={draft.start_time ?? ""} onChange={(e) => set("start_time", e.target.value)} style={expandInputStyle} />
        </ExpandField>
        <ExpandField label="End time">
          <input type="time" value={draft.end_time ?? ""} onChange={(e) => set("end_time", e.target.value)} style={expandInputStyle} />
        </ExpandField>
        {/* Only for a class that actually HAS occasional early-release days.
            Blank = skipped that day, which is what this class did before the
            option existed, so an untouched class is unchanged. */}
        {erDayCount > 0 && (
          <>
            <ExpandField label={`Early release start (${erDayCount} ${erDayCount === 1 ? "day" : "days"})`}>
              <input
                type="time"
                value={draft.early_release_start_time ?? ""}
                onChange={(e) => {
                  const v = e.target.value;
                  set("early_release_start_time", v);
                  // Fill the end from the class's usual length, but only when it
                  // is blank — a parent needs the whole window, and nobody should
                  // have to work out 12:45 + 60 minutes themselves. Never
                  // overwrites an end that was typed.
                  if (v && !draft.early_release_end_time) {
                    const mins = durationMinutes(program.start_time, program.end_time);
                    if (mins) set("early_release_end_time", addMinutes24h(v, mins));
                  }
                }}
                style={expandInputStyle}
              />
            </ExpandField>
            <ExpandField label="Early release end">
              <input
                type="time"
                value={draft.early_release_end_time ?? ""}
                onChange={(e) => set("early_release_end_time", e.target.value)}
                style={expandInputStyle}
              />
            </ExpandField>
          </>
        )}
        {/* NOT OFFERED FOR A CAMP. A camp IS a by-dates program - the CHECK
            constraint programs_class_days_need_range_mode says so - and the
            toggle was rendered for one anyway. Clicking "By count" wrote
            schedule_mode 'count' and end_date null while the row kept its
            class_days, so the save came back as a raw Postgres constraint
            message on a button the screen had just offered. Removing the choice
            is better than explaining the error: there is no such thing as a
            camp counted by sessions. */}
        {!isCampDraft && (
        <ExpandField label="Scheduling">
          {/* Count = the usual way (set a number of sessions). Range = set a start
              and end date; the count derives. Default count; range is opt-in per program. */}
          <div style={{ display: "flex", gap: 0, border: `1.5px solid ${RULE}`, borderRadius: 6, overflow: "hidden" }}>
            {[["count", "By count"], ["range", "By dates"]].map(([mode, label]) => {
              const active = (draft.schedule_mode === "range") === (mode === "range");
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => set("schedule_mode", mode)}
                  style={{
                    flex: 1, padding: "7px 6px", fontSize: 12, fontWeight: 600, fontFamily: "inherit",
                    cursor: "pointer", border: "none",
                    background: active ? BRIGHT : "#fff",
                    color: active ? "#fff" : MUTED,
                  }}
                >{label}</button>
              );
            })}
          </div>
        </ExpandField>
        )}

        {draft.schedule_mode === "range" ? (
          <>
            <ExpandField label="Start date">
              <input type="date" value={draft.first_session_date ?? ""} onChange={(e) => set("first_session_date", e.target.value)} style={expandInputStyle} />
            </ExpandField>
            <ExpandField label="End date">
              <input type="date" value={draft.end_date ?? ""} onChange={(e) => set("end_date", e.target.value)} style={expandInputStyle} />
            </ExpandField>
            <ExpandField label="Sessions (from dates)">
              {/* Read-only: the count is never typed in range mode -- it derives. */}
              <div style={{
                ...expandInputStyle,
                background: "#f4f3ee", color: INK, display: "flex", alignItems: "center",
                minHeight: 36, fontSize: 12.5, lineHeight: 1.3,
              }}>
                {rangeLoading
                  ? "Calculating…"
                  : rangePreview?.error
                    ? <span style={{ color: "#b53737" }}>Couldn't calculate</span>
                    : (!draft.first_session_date || !draft.end_date)
                      ? <span style={{ color: MUTED }}>Set start & end</span>
                      : (draft.end_date < draft.first_session_date)
                        ? <span style={{ color: AMBER }}>End date is before the start date</span>
                        : rangePreview
                          ? (Number(rangePreview.count) > 0
                              ? <span><strong>{rangePreview.count}</strong> session{Number(rangePreview.count) === 1 ? "" : "s"}{Number(rangePreview.skipped) > 0 ? ` · ${rangePreview.skipped} no-school day${Number(rangePreview.skipped) === 1 ? "" : "s"} skipped` : ""}</span>
                              : <span style={{ color: AMBER }}>No class days in this window</span>)
                          : <span style={{ color: MUTED }}>—</span>}
              </div>
            </ExpandField>
          </>
        ) : (
          <>
            <ExpandField label="First session">
              <input type="date" value={draft.first_session_date ?? ""} onChange={(e) => set("first_session_date", e.target.value)} style={expandInputStyle} />
            </ExpandField>
            <ExpandField label="Sessions">
              <input type="number" min="1" max="40" value={draft.session_count ?? ""} onChange={(e) => set("session_count", e.target.value)} style={expandInputStyle} />
            </ExpandField>
          </>
        )}
        <ExpandField label="Capacity">
          <input type="number" min="0" max="999" value={draft.max_capacity ?? ""} onChange={(e) => set("max_capacity", e.target.value)} style={expandInputStyle} />
        </ExpandField>
        {/* Staffing: how many instructors the schedule board asks for. Hidden
            for lean providers, who do not schedule instructors here; their
            stored values ride through the save unchanged. */}
        {!isLean && (
          <ExpandField label="Instructors needed">
            <select value={String(draft.instructors_needed ?? 1)} onChange={(e) => set("instructors_needed", e.target.value)} style={expandInputStyle}>
              {[1, 2, 3, 4].map((n) => <option key={n} value={String(n)}>{n}</option>)}
            </select>
          </ExpandField>
        )}
        {!isLean && (
          <ExpandField label="Add a 2nd instructor after">
            <input
              type="number" min="1" max="999" placeholder="Never"
              value={draft.second_instructor_after_registrations ?? ""}
              onChange={(e) => set("second_instructor_after_registrations", e.target.value)}
              title="Once paid registrations go past this number, the schedule board asks for a second instructor. Blank = never."
              style={expandInputStyle}
            />
          </ExpandField>
        )}
        {isCampDraft && !isLean && (priceSchedules.length > 0 || program.price_schedule_id) && (
          <ExpandField label="Price schedule">
            <select
              value={draft.price_schedule_id || ""}
              onChange={(e) => set("price_schedule_id", e.target.value)}
              style={expandInputStyle}
            >
              <option value="">None, I'll type a price</option>
              {/* The list failed to load: keep the camp's real schedule as the
                  selected option rather than showing "None" for a scheduled camp. */}
              {program.price_schedule_id && !priceSchedules.some((s) => s.id === program.price_schedule_id) && (
                <option value={program.price_schedule_id}>Its current schedule</option>
              )}
              {priceSchedules.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </ExpandField>
        )}
        {program.price_schedule_id || draft.price_schedule_id ? (
          <ExpandField label="Price">
            <div style={{ fontSize: 13, color: "#1a1a1a", lineHeight: 1.45, textTransform: "none", letterSpacing: "normal", fontWeight: 500 }}>
              {(() => {
                // Unsaved choice: say what it WILL do. Saved: what families pay now.
                const chosen = draft.price_schedule_id || "";
                if (chosen !== (program.price_schedule_id || "")) {
                  if (!chosen) {
                    const was = priceSchedules.find((s) => s.id === program.price_schedule_id);
                    const full = was?.steps?.[was.steps.length - 1]?.price_cents;
                    return `After you save: ${full != null ? `$${scheduleDollars(full)}, ` : ""}the schedule's full price. You can change it then.`;
                  }
                  const s = priceSchedules.find((x) => x.id === chosen);
                  return s ? `After you save: ${describeScheduleSteps(s.steps)}` : "After you save, the schedule sets the price.";
                }
                return program.early_bird_price_cents != null && program.early_bird_deadline
                  ? `Now $${scheduleDollars(program.early_bird_price_cents)} through ${formatFirstSessionDate(program.early_bird_deadline)}, then $${scheduleDollars(program.price_cents)}`
                  : `$${scheduleDollars(program.price_cents ?? 0)}`;
              })()}
              {draft.price_schedule_id && (
                <div style={{ fontSize: 12, color: "#6b6b6b" }}>
                  Set by the camp price schedule. Change the prices in Money, Camp pricing.
                </div>
              )}
            </div>
          </ExpandField>
        ) : (
        <ExpandField label="Price ($)">
          <input
            type="number" min="0" step="1"
            value={draft.price_cents == null || draft.price_cents === "" ? "" : Math.round(Number(draft.price_cents) / 100)}
            onChange={(e) => set("price_cents", e.target.value === "" ? "" : Math.round(Number(e.target.value) * 100))}
            style={expandInputStyle}
          />
          {/* The number to advertise, next to the number being typed. Same
              component and same source as the two program builders, so an
              operator editing a price here is told exactly what they would be
              told creating it. */}
          <FamiliesPayNote
            priceCents={draft.price_cents === "" || draft.price_cents == null ? null : Number(draft.price_cents)}
            feeConfig={panelFeeConfig}
            style={{ fontSize: 12.5 }}
          />
        </ExpandField>
        )}
        {/* Which pricing-sheet row this class sits on. Next to the price because
            that is what it decides, and asked only of organisations that run
            term-wide early-bird pricing -- the tier names are after-school
            pricing-sheet terms and mean nothing to an organisation without them. */}
        {!isLean && (
          <ExpandField label="Price tier">
            <PriceTierField
              id={`price-tier-${program.id}`}
              value={draft.price_tier}
              onChange={(v) => set("price_tier", v)}
              disabled={saving}
            />
          </ExpandField>
        )}
        <ExpandField label="Location *">
          <select value={draft.program_location_id ?? ""} onChange={(e) => set("program_location_id", e.target.value)} style={expandInputStyle}>
            {/* A prompt, not a choice. Location is required, so this option
                exists only to represent "not chosen yet" -- Save is blocked
                while it is selected. `locations === null` means the list could
                not be READ, which is not the same as the org having none: on a
                failed read the program's own location is still set, so the
                picker would otherwise render blank and silently look like the
                location had been lost. */}
            <option value="">
              {locations === null
                ? "Couldn't load locations"
                : locations.length === 0
                  ? "No locations yet"
                  : "— pick a location —"}
            </option>
            {(locations ?? []).map((l) => (
              <option key={l.id} value={l.id}>{l.name}{l.district ? ` (${l.district})` : ""}</option>
            ))}
          </select>
          {/* Warn on a failed read even when a location IS set, because that is
              exactly when the control misrepresents itself: the saved value has
              no matching <option>, so the field renders empty and an operator
              could "correct" it into something else. */}
          {locations === null ? (
            <div style={{ fontSize: 12, color: "#8a6d1f", marginTop: 4 }}>
              Couldn't load this org's locations — refresh before changing this field.
            </div>
          ) : !draft.program_location_id ? (
            <div style={{ fontSize: 12, color: "#8a6d1f", marginTop: 4 }}>
              {locations.length === 0
                ? "Add one under Programs → Locations, then pick it here."
                : "Every class needs a location — pick one to save."}
            </div>
          ) : (() => {
            // A location IS picked: show its address so the operator can confirm
            // the right venue is attached. The <option> only carries a name, and
            // two venues can share one. Blank would read as "we lost it", so the
            // address-less case says so instead.
            const picked = locations.find((l) => l.id === draft.program_location_id);
            if (!picked) return null;
            return picked.address?.trim() ? (
              <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>📍 {picked.address}</div>
            ) : (
              <div style={{ fontSize: 12, color: "#8a6d1f", marginTop: 4 }}>
                No address saved for this location yet — families won't see one.
              </div>
            );
          })()}
        </ExpandField>
        <ExpandField label="Room">
          <input type="text" value={draft.room ?? ""} onChange={(e) => set("room", e.target.value)} placeholder="e.g. Room 12" style={expandInputStyle} />
        </ExpandField>
        {/* WHO IT'S FOR. Grades or ages, the same one question the builder asks,
            switched by the same rule. Neither pair was editable here before, so a
            provider who left it blank at creation - all 13 of Jeff's classes - had
            no way to add it, and one set wrongly could never be corrected. */}
        {/* NOT inside ExpandField. ExpandField renders a bare <label> (no htmlFor),
            and a label forwards clicks to its first labelable descendant - which here
            would be the "Grades" pill. Clicking the caption, the "to" separator, or
            the empty space beside the fields would silently flip the mode. Every
            other ExpandField wraps a single input, so this was the first one where
            that forwarding could destroy data. */}
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }} role="group" aria-label="Who this class is for">
          <span style={{ fontSize: 11, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.3 }}>
            Who it&rsquo;s for
          </span>
          <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
            {[["grades", "Grades"], ["ages", "Ages"]].map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => setAudience("mode", val)}
                aria-pressed={panelMode === val}
                style={{
                  padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 600,
                  fontFamily: "inherit", cursor: "pointer",
                  border: `1px solid ${panelMode === val ? BRIGHT : RULE}`,
                  background: panelMode === val ? BRIGHT : "#fff",
                  color: panelMode === val ? "#fff" : INK,
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {usingGradesInPanel ? (
              <>
                <select value={draft.grade_min ?? ""} onChange={(e) => setAudience("grade_min", e.target.value)} style={{ ...expandInputStyle, width: 74 }} aria-label="Lowest grade">
                  <option value="">—</option>
                  {GRADE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <span style={{ fontSize: 12, color: MUTED }}>to</span>
                <select value={draft.grade_max ?? ""} onChange={(e) => setAudience("grade_max", e.target.value)} style={{ ...expandInputStyle, width: 74 }} aria-label="Highest grade">
                  <option value="">—</option>
                  {GRADE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </>
            ) : (
              <>
                <input type="text" inputMode="numeric" value={draft.age_min ?? ""} onChange={(e) => setAudience("age_min", e.target.value.replace(/[^0-9]/g, "").slice(0, 2))} placeholder="5" style={{ ...expandInputStyle, width: 74 }} aria-label="Youngest age" />
                <span style={{ fontSize: 12, color: MUTED }}>to</span>
                <input type="text" inputMode="numeric" value={draft.age_max ?? ""} onChange={(e) => setAudience("age_max", e.target.value.replace(/[^0-9]/g, "").slice(0, 2))} placeholder="12" style={{ ...expandInputStyle, width: 74 }} aria-label="Oldest age" />
              </>
            )}
          </div>
          {audienceBackwardsInPanel && (
            <div style={{ color: RED, fontSize: 11.5, marginTop: 4 }}>
              {rangeBackwardsMessage(panelMode)}
            </div>
          )}
        </div>
      </div>

      {/* The class NAME. Free text at creation for a lean provider and, until now,
          not editable anywhere afterwards. Full width because a class name is a
          sentence ("Beginner Ukulele, Tuesdays"), not a field-grid value.

          ONLY WHEN NOTHING ELSE OWNS THE NAME. A program linked to an Offerings
          record gets its name from that record, and the row header's "Change class"
          rewrites it on every re-match - so a free-text rename there produces two
          controls editing one field, silently diverging programs.curriculum from
          curricula.name with nothing on screen saying which won. Gated on the link
          rather than on the tenant, because that is the actual hazard: every lean
          program is unlinked, and an unlinked full-nav program is equally safe. */}
      {!program.curriculum_id && (
      <div style={{ marginTop: 12 }}>
        <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.3 }}>
          Class name
          <input
            type="text"
            value={draft.curriculum ?? ""}
            onChange={(e) => set("curriculum", e.target.value)}
            maxLength={120}
            style={{ ...expandInputStyle, marginTop: 4, textTransform: "none", letterSpacing: 0, fontWeight: 400 }}
          />
        </label>
        {!draft.curriculum?.trim() && (
          <div style={{ fontSize: 12, color: RED, marginTop: 4 }}>
            A class needs a name — saving now keeps the current one, &ldquo;{program.curriculum}&rdquo;.
          </div>
        )}
      </div>
      )}

      {/* Early bird sits OUTSIDE the field grid for the same reason Description
          does: it is a sentence, and a 160px grid cell would wrap it to five
          lines. Also deliberately NOT inside an ExpandField -- its switch is a
          real checkbox, and a bare <label> wrapper would forward every click on
          the caption to it, flipping a price the operator was only reading. */}
      {!isLean && !program.price_schedule_id && !draft.price_schedule_id && (
        <div style={{ marginTop: 12 }}>
          <EarlyBirdRow
            preview={earlyBirdPreview}
            enabled={earlyBirdOn}
            onChange={touchEarlyBird}
            disabled={saving}
            termLabel={formatTermLabel(program.term)}
            timeZone={panelOrg?.timezone || "UTC"}
            feeConfig={panelFeeConfig}
          />
        </div>
      )}

      {/* Description sits OUTSIDE the field grid because it needs the full width
          to be writable. Editable here (not only in the builder) so the programs
          that already exist can get one -- until now only the full-nav builder
          collected it, so a lean operator's whole catalog had none. */}
      <div style={{ marginTop: 12 }}>
        <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.3 }}>
          Description
          <textarea
            value={draft.short_description ?? ""}
            onChange={(e) => set("short_description", e.target.value)}
            placeholder="What families should know - what they'll learn, what to bring, who it's for."
            maxLength={PROGRAM_DESCRIPTION_MAX}
            style={{ ...expandInputStyle, marginTop: 4, minHeight: 120, resize: "vertical", fontFamily: "inherit", textTransform: "none", letterSpacing: 0, fontWeight: 400, lineHeight: 1.5 }}
          />
        </label>
        {/* Same cap and same counter as the builder, from one constant. The number
            was hardcoded 600 in both files, so raising it meant finding both. */}
        <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>
          Shown to families on the registration page, under the class name.
          Line breaks are kept, so you can write more than one paragraph.
        </div>
        {/* Own line, same as the builder: inline it read as the end of the
            sentence above rather than as a count. */}
        {(() => {
          const c = describeDescriptionLength(draft.short_description);
          return c ? (
            <div style={{ fontSize: 12, marginTop: 2, color: c.atLimit ? RED : MUTED, fontWeight: c.atLimit ? 600 : 400 }}>
              {c.text}
            </div>
          ) : null;
        })()}
      </div>

      {(() => {
        const fdw = draft.first_session_date ? WEEKDAY_NAMES[new Date(`${draft.first_session_date}T00:00:00`).getDay()] : null;
        return draft.day_of_week && fdw && fdw !== draft.day_of_week ? (
          <div style={{ background: "#FDF6E3", border: "1px solid #F0D48A", color: "#8a5a00", borderRadius: 6, padding: "8px 12px", fontSize: 12.5, lineHeight: 1.5, marginBottom: 12 }}>
            Heads up: this date is a <strong>{fdw}</strong>, but the day is set to <strong>{draft.day_of_week}</strong>. Sessions will fall on {fdw}s — change the date or the day to match.
          </div>
        ) : null;
      })()}

      {/* Registration ownership — who collects sign-ups. Partner-run registration
          is a J2S/partner concept; a lean self-serve op always uses our checkout. */}
      {!isLean && (
      <div style={{ marginBottom: 12 }}>
        <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: INK, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={!!draft.runs_own_registration}
            onChange={(e) => set("runs_own_registration", e.target.checked)}
          />
          Partner runs their own registration — families register with the partner, not our checkout
        </label>
        {draft.runs_own_registration && (
          <div style={{ marginTop: 8, maxWidth: 440 }}>
            <ExpandField label="Partner's registration link">
              <input
                type="url"
                inputMode="url"
                value={draft.external_registration_url ?? ""}
                onChange={(e) => set("external_registration_url", e.target.value)}
                placeholder="https://…  where families sign up"
                style={expandInputStyle}
              />
            </ExpandField>
            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 10, fontSize: 13, color: INK, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={!!draft.list_in_public_catalog}
                onChange={(e) => set("list_in_public_catalog", e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                Also list it on our public reg page
                <span style={{ display: "block", fontSize: 12, color: MUTED, marginTop: 2 }}>
                  Off by default — the program stays off your catalog. Check this to show it with a "Register at the partner" link (needs a link above).
                </span>
              </span>
            </label>
          </div>
        )}
      </div>
      )}

      {saveError && (
        <div style={{ background: "#fde7e7", color: "#b53737", padding: "8px 12px", borderRadius: 6, fontSize: 12.5, marginBottom: 10 }}>
          Couldn't save: {saveError}
        </div>
      )}

      {/* Action row: Save · Publish/Unpublish · Delete */}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14, paddingBottom: 14, borderBottom: `1px solid ${RULE}` }}>
        {(() => {
          const rangeBusy = draft.schedule_mode === "range" && rangeLoading;
          // Location is required. Blocking Save is what makes the rule real --
          // the message under the picker would otherwise be advice the form does
          // not enforce, and the DB (program_location_id NOT NULL) would reject
          // the write with a constraint error nobody can read.
          const noLocation = !draft.program_location_id;
          // Same reasoning for a backwards range: the message beside the fields is
          // advice until the button enforces it, and "Grades 5 to 2" reaches the
          // catalog card as nonsense a parent has to decode.
          const disabled = saving || rangeBusy || noLocation || audienceBackwardsInPanel;
          return (
            <button
              type="button"
              onClick={handleSave}
              disabled={disabled}
              title={
                noLocation ? "Pick a location first — every class needs one."
                  : audienceBackwardsInPanel ? rangeBackwardsMessage(panelMode)
                    : undefined
              }
              style={{
                background: BRIGHT, color: "#fff", border: "none", padding: "8px 16px",
                borderRadius: 6, fontSize: 13, fontWeight: 700, fontFamily: "inherit",
                cursor: disabled ? (noLocation ? "not-allowed" : "wait") : "pointer",
                opacity: disabled ? 0.6 : 1,
              }}
            >{saving ? "Saving…" : rangeBusy ? "Calculating…" : "Save changes"}</button>
          );
        })()}
        {savedFlash && <span style={{ color: OK_GREEN, fontWeight: 600, fontSize: 12 }}>✓ Saved</span>}

        {/* Same rule as the page-level share: no link handed out until the
            operator can be paid for it.
            ONE STRIPE BUTTON PER PANEL. On a draft whose publish is blocked by
            Stripe, "Save draft & connect Stripe" below already does exactly
            this (save, then Payments), and a draft has no public link to share
            yet - so this one steps aside instead of being a second button for
            the same action (Jessica, 2026-10-12: "those two buttons
            redundant?"). It still shows on a published class, where it is the
            only route to Stripe. */}
        {isLean && panelOrg?.stripe_charges_enabled === false ? (isDraft && publishBlocked ? null : (
          // A BUTTON that saves first, not a link - see saveThenConnectStripe.
          // The label says "Save" because it saves.
          <button
            type="button"
            onClick={saveThenConnectStripe}
            disabled={saving}
            style={{
              display: "inline-flex", alignItems: "center", gap: 6,
              padding: "7px 12px", borderRadius: 8, fontSize: 13, fontWeight: 600,
              fontFamily: "inherit", background: "#FDF6E3",
              border: "1px solid #F0D48A", color: "#8a5a00",
              cursor: saving ? "wait" : "pointer", opacity: saving ? 0.6 : 1,
            }}
          >
            {saving ? "Saving…" : "Save & connect Stripe to share this →"}
          </button>
        )) : (
        <ShareProgram
          slug={orgSlug}
          activeTerm={orgActiveTerm}
          align="left"
          program={{
            id: program.id,
            curriculum: program.curriculum,
            status: program.status,
            term: program.term,
            // ShareProgram exempts camps from the term gate, because the catalog
            // shows an open camp until its last day whatever term is on sale.
            // Without this field it cannot tell, so a camp filed to WI27 was
            // told "there's no public link to share yet ... it turns on when
            // that term's registration opens" while families could already
            // register for it.
            class_days: program.class_days,
            runs_own_registration: program.runs_own_registration,
            external_registration_url: program.external_registration_url,
          }}
        />
        )}

        <div style={{ flex: 1 }} />

        {isDraft && (
          publishBlocked ? (
            // The reason goes ON the control, where the operator is looking —
            // not in a banner at the top of a panel they have scrolled past.
            // Saves the panel first, then goes to Stripe - see
            // saveThenConnectStripe. Same label as the create forms' button.
            <button
              type="button"
              onClick={saveThenConnectStripe}
              disabled={saving}
              title={`${PUBLISH_GATE_WHY} ${PUBLISH_GATE_STAYS_DRAFT_HINT}`}
              style={{
                display: "inline-flex", alignItems: "center", gap: 6,
                background: "#FDF6E3", color: "#8a5a00", border: "1px solid #F0D48A",
                padding: "7px 14px", borderRadius: 6, fontSize: 12.5, fontWeight: 700,
                fontFamily: "inherit",
                cursor: saving ? "wait" : "pointer", opacity: saving ? 0.6 : 1,
              }}
            >{saving ? "Saving…" : `${PUBLISH_GATE_CTA_SAVE} →`}</button>
          ) : (
            <button
              type="button"
              onClick={() => onPublish?.(program.id)}
              style={{
                background: OK_GREEN, color: "#fff", border: "none", padding: "8px 14px",
                borderRadius: 6, fontSize: 12.5, fontWeight: 700, fontFamily: "inherit", cursor: "pointer",
              }}
              title="Publish — show in catalog + marketing"
            >Publish →</button>
          )
        )}
        {/* A cancelled class matches neither Publish (draft-only) nor Unpublish
            (open-only), so it correctly offers neither — but without this it
            offered no way BACK either, and a state you can enter and not leave is
            the trap this codebase keeps re-learning.
            REUSES onUnpublish rather than threading a new prop through six
            components: unpublishProgram's whole job is "set this class back to
            draft", which is exactly what reopening is. One action, one place, and
            it lands in draft rather than open on purpose — bringing a class back
            should not put it in front of families before it has been looked at. */}
        {isCancelled && onUnpublish && (
          <button
            type="button"
            onClick={() => onUnpublish(program.id)}
            style={{
              background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, padding: "7px 14px",
              borderRadius: 6, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
            }}
            title="Reopen — bring this class back as a draft"
          >Reopen as draft</button>
        )}
        {isOpen && (
          <button
            type="button"
            onClick={() => onUnpublish?.(program.id)}
            style={{
              background: "transparent", color: AMBER, border: `1px solid ${AMBER}`, padding: "7px 14px",
              borderRadius: 6, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
            }}
            title="Unpublish — hide from catalog and stop appearing in marketing"
          >Unpublish</button>
        )}
        {/* CANCEL, which until now you could not do to a class with families in
            it. `deleteProgram` refused with "refund or cancel those places
            first", and cancelProgram was reachable only for a class with nobody
            enrolled, nobody waiting, and some cancelled history - so the normal
            reason to cancel (low enrolment, not enough kit) had no route.
            Hidden once already cancelled: Reopen is the action then, and a
            Cancel button on a cancelled class is a control that does nothing. */}
        {!isCancelled && (
          <button
            type="button"
            onClick={() => setCancelling(true)}
            style={{
              background: "transparent", color: AMBER, border: `1px solid ${AMBER}`, padding: "7px 14px",
              borderRadius: 6, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
            }}
            title="Cancel this class. Nothing is refunded and nobody is emailed until you choose to."
          >Cancel class</button>
        )}
        <button
          type="button"
          onClick={() => onDelete?.(program.id)}
          style={{
            background: "transparent", color: "#b53737", border: `1px solid #b53737`, padding: "7px 14px",
            borderRadius: 6, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
          }}
          title="Delete this program permanently (blocked if registrations exist)"
        >Delete</button>
      </div>

      {/* Copy to term — same location/day/time/curriculum/price, into another
          term, as a draft. Season + Year dropdowns compose the term code so the
          operator never sees or types a raw code like "WI27". */}
      <div style={{ marginBottom: 14, paddingBottom: 14, borderBottom: `1px solid ${RULE}` }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: PURPLE, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 8 }}>
          Copy to another term
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <CopyTermPicker
            season={copySeason}
            year={copyYear}
            onSeason={(v) => { setCopySeason(v); setCopyResult(null); }}
            onYear={(v) => { setCopyYear(v); setCopyResult(null); }}
          />
          <button
            type="button"
            onClick={handleDuplicate}
            disabled={copying || !copyTargetTerm}
            style={{
              background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, padding: "7px 14px",
              borderRadius: 6, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit",
              cursor: copying || !copyTargetTerm ? "default" : "pointer",
              opacity: copying || !copyTargetTerm ? 0.6 : 1,
            }}
            title="Create a draft copy of this program in the chosen term"
          >{copying ? "Copying…" : (copyTargetTerm ? `Copy to ${formatTermLabel(copyTargetTerm)} →` : "Copy →")}</button>
        </div>
        {copyResult && (
          <div style={{
            marginTop: 8, fontSize: 12.5,
            color: copyResult.ok ? OK_GREEN : "#b53737",
          }}>
            {copyResult.ok ? "✓ " : ""}{copyResult.message}
          </div>
        )}
      </div>

      {/* Session dates view (existing) */}
      {schedulePendingSave && (
        <div style={{ fontSize: 12, color: AMBER, fontWeight: 600, marginBottom: 6 }}>
          Unsaved schedule changes — the dates below update when you Save.
        </div>
      )}
      <SessionDatesPanel program={program} dates={dates} districtHasCalendar={districtHasCalendar} onScheduleChanged={onScheduleChanged} inline />

      {cancelling && (
        <CancelClassModal
          program={program}
          orgId={panelOrg?.id}
          // cancelProgram, threaded down - ONE writer. The modal does not write
          // the status itself: that function already owns the write, the
          // zero-rows-means-refused check, and the local row refresh, and a
          // second copy in the modal would be a second thing to keep correct.
          onConfirm={onCancel}
          // Hands straight over to the message panel, which is the whole point:
          // cancelling without telling anyone is the failure mode, so the next
          // step is offered where the decision was made.
          onTellFamilies={() => { setCancelling(false); setTellingFamilies(true); }}
          onClose={() => setCancelling(false)}
        />
      )}

      {/* A list of one: the composer takes the classes to write to, and from
          here there is exactly one. Choosing several is a roster-list job,
          which is where the tick boxes are.

          PLURAL IS THE CONTRACT. The modal destructures `programs` and reads
          `programs?.[0]`; passing `program` left that undefined, so this panel
          titled the message "This class" and posted program_id undefined to
          notify-program-families. Rosters.jsx already passed `programs`; this
          was the only caller that did not. The inline array is safe: the modal
          keys its selection on the ids STRING, not this array's identity,
          precisely so a re-render here cannot reset the recipient count. */}
      {tellingFamilies && (
        <MessageFamiliesModal
          programs={[program]}
          orgId={panelOrg?.id}
          onClose={() => setTellingFamilies(false)}
        />
      )}
    </div>
  );
}

function ExpandField({ label, children }) {
  return (
    <label style={{ display: "block", fontSize: 11, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.3 }}>
      {label}
      <div style={{ marginTop: 4 }}>{children}</div>
    </label>
  );
}

const expandInputStyle = {
  width: "100%",
  padding: "6px 8px",
  fontSize: 13,
  color: INK,
  border: `1px solid ${RULE}`,
  borderRadius: 5,
  fontFamily: "inherit",
  background: "#fff",
  boxSizing: "border-box",
};

function SessionDatesPanel({ program, dates, districtHasCalendar, onScheduleChanged, inline = false }) {
  // Lean ops have no instructors and no partner-school calendars.
  const { org: sdpOrg } = useOutletContext() ?? {};
  const isLean = sdpOrg?.instructor_pay_model === "enrops_platform";
  const [copied, setCopied] = useState(false);
  // In-context "mark a no-school day": lets the operator drop a class date right
  // here without hunting for the School calendar page. Writes via the
  // add_program_no_school_date RPC (district calendar, or the location's own
  // closures when there's no district), then re-derives so the list below shows
  // the real shifted schedule.
  const [skipOpen, setSkipOpen] = useState(false);
  const [skipDate, setSkipDate] = useState("");
  const [skipReason, setSkipReason] = useState("");
  const [skipBusy, setSkipBusy] = useState(false);
  const [skipErr, setSkipErr] = useState(null);
  const [skipDone, setSkipDone] = useState(null);
  // 'district' = whole district's calendar; 'location' = just this school's own
  // closures. Defaulted on open (district when the location has one, else forced
  // to location). Drives the write target, the reason field, and the copy.
  const [skipScope, setSkipScope] = useState("district");

  // "Reschedule a session" (one date off THIS class, with or without a
  // make-up) and its undo. Days the operator took off live in
  // program_session_skips; the schedule shows them as no-class rows, and this
  // map is how a row knows it can be put back (a school closure cannot, here).
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [restoreSkip, setRestoreSkip] = useState(null);
  const [liveSkips, setLiveSkips] = useState(new Map());
  const [skipsErr, setSkipsErr] = useState("");
  const isCamp = isCampProgram(program);
  useEffect(() => {
    if (!program?.id || isCamp) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from("program_session_skips")
        .select("id, session_date, makeup")
        .eq("program_id", program.id)
        .is("restored_at", null);
      if (cancelled) return;
      // Shown, not swallowed: without it a rescheduled day silently loses its
      // "Put back" link and looks like an ordinary closure.
      if (error) { setSkipsErr(error.message); return; }
      setSkipsErr("");
      setLiveSkips(new Map((data ?? []).map((s) => [s.session_date, s])));
    })();
    return () => { cancelled = true; };
  }, [program?.id, isCamp, dates]);

  // `dates` is the full schedule: [{ date, kind: 'session'|'no_school', reason }].
  const schedule = Array.isArray(dates) ? dates : [];
  const sessions = schedule.filter((x) => x?.kind === "session");
  const closureCount = schedule.length - sessions.length;

  function copyList() {
    // Copy real meeting dates only — the no-school rows are context, not sessions.
    const text = sessions.map((x) => formatSessionDate(x.date)).join("\n");
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => { /* clipboard blocked — ignore */ },
    );
  }

  async function confirmSkip() {
    if (!skipDate) return;
    setSkipBusy(true);
    setSkipErr(null);
    try {
      const { error } = await supabase.rpc("add_program_no_school_date", {
        p_program_id: program.id,
        p_date: skipDate,
        p_reason: skipReason.trim() || null,
        p_scope: skipScope,
      });
      if (error) throw error;
      // Re-derive so the list below reflects the real, shifted schedule rather
      // than a guess computed here (single source of truth is the SQL derivation).
      // The SECOND caller of that refresh, and it had the same silence as the
      // first: the no-school date was genuinely written, then this declared
      // "Marked" over a list that had not moved. The write and the redraw are
      // separate outcomes and each gets its own sentence.
      const fresh = onScheduleChanged ? await onScheduleChanged(program.id) : true;
      setSkipOpen(false);
      setSkipDate("");
      setSkipReason("");
      if (fresh === false) {
        setSkipErr(
          "That date was marked, but the list below couldn't be refreshed just now. "
          + "Reload the page to see the new dates.",
        );
      } else {
        setSkipDone(skipDate);
        setTimeout(() => setSkipDone(null), 5000);
      }
    } catch (e) {
      setSkipErr(e?.message || "Couldn't mark that date. Please try again.");
    } finally {
      setSkipBusy(false);
    }
  }

  const district = program.program_locations?.district ?? null;
  // Free-text district may be absent once a school is linked structurally;
  // fall back to a generic label so the warning never reads "... for  —".
  const districtLabel = district || "this school's district";
  const showMissingCalendarWarning = districtHasCalendar === false;

  // No dates yet? Say so honestly (mode-aware) instead of vanishing -- otherwise a
  // program with an incomplete schedule looks like a rendering gap.
  if (sessions.length === 0) {
    const hint = program.schedule_mode === "range"
      ? "set a start and end date to generate the schedule"
      : "set a first session date to generate the schedule";
    return (
      <div style={{ fontSize: 12.5, color: MUTED, padding: inline ? "8px 0 0" : "8px 12px" }}>
        No session dates yet — {hint}.
      </div>
    );
  }

  // When nested inside ExpandedProgramPanel ("inline"), drop our outer box
  // (the parent already provides padding + background + border) so the
  // section reads as a continuation of the edit form, not a fresh card.
  const Wrapper = inline ? "div" : "div";
  const wrapperStyle = inline ? { fontSize: 13 } : {
    padding: "12px 16px 14px 90px",
    background: "#fafaf5",
    borderBottom: `1px solid ${RULE}`,
    fontSize: 13,
  };

  return (
    <Wrapper style={wrapperStyle}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: PURPLE, textTransform: "uppercase", letterSpacing: 0.5 }}>
          Session dates · {sessions.length}
        </div>
        {/* Light-touch coaching (EnnieTip = the "?" bubble). Kept OUTSIDE the
            uppercase heading above so the bubble text doesn't inherit
            text-transform. Adds what the subtitle doesn't say: it's district-wide
            and flows to families + instructors on its own. */}
        <EnnieTip title="What's a no-school day?" guide="school-calendar">
          A day school is closed, so class doesn't meet. Your schedule skips it and
          runs a week or more longer, and that updates for families and instructors
          automatically. Missing one? Use "Mark a no-school day" — choose all of
          your district for a district holiday, or just this school if the day is
          specific to your school and not district-wide.
        </EnnieTip>
        <div style={{ fontSize: 12, color: MUTED }}>
          Derived from this program's first session and day of week{!isLean ? `, and the ${district || "location"} school calendar` : ""}.
          {closureCount > 0 && " No-school days are shown struck through and don't count as sessions."}
        </div>
        <button
          type="button"
          onClick={copyList}
          style={{
            ...editLinkStyle,
            background: copied ? `${VIOLET}33` : "transparent",
            color: copied ? PURPLE : PURPLE,
          }}
          title="Copy the date list to clipboard (one per line)"
        >
          {copied ? "✓ Copied" : "Copy list"}
        </button>
        {/* Needs a location to record against (district calendar is resolved via
            the location; the school-only fallback writes the location's own
            closures). No location -> nowhere to write, so don't offer it. */}
        {program.program_location_id && (
          <button
            type="button"
            onClick={() => { setSkipErr(null); setSkipReason(""); setSkipDate(sessions[0]?.date ?? ""); setSkipScope(district ? "district" : "location"); setSkipOpen(true); }}
            style={{ ...editLinkStyle }}
            title="Remove a class date from this program (e.g. a no-school day your calendar doesn't cover yet)"
          >
            Mark a no-school day
          </button>
        )}
        {!isCamp && (
          <button
            type="button"
            onClick={() => setRescheduleOpen(true)}
            style={{ ...editLinkStyle }}
            title="Take one date off just this class, with or without a make-up week, then let the instructor and families know"
          >
            Reschedule a session
          </button>
        )}
      </div>
      {skipsErr && (
        <div style={{ fontSize: 12, color: "#b3261e", marginBottom: 6 }}>
          Couldn't load this class's rescheduled days ({skipsErr}), so "Put back" isn't shown. Reload to try again.
        </div>
      )}
      <div style={{ fontSize: 13, color: INK, marginBottom: 10, display: "flex", gap: 16, flexWrap: "wrap" }}>
        {!isLean && (
          <div>
            <span style={{ color: MUTED, fontWeight: 600 }}>Instructor: </span>
            {program.instructor_name
              ? <span>{program.instructor_name}</span>
              : <span style={{ color: MUTED, fontStyle: "italic" }}>Not assigned yet</span>}
          </div>
        )}
        {program.room && (
          <div>
            <span style={{ color: MUTED, fontWeight: 600 }}>Room: </span>
            <span>{program.room}</span>
          </div>
        )}
      </div>
      {showMissingCalendarWarning && (
        <div style={{
          background: `${AMBER}1F`,
          border: `1px solid ${AMBER}66`,
          borderRadius: 6,
          padding: "8px 12px",
          color: AMBER,
          fontSize: 12,
          marginBottom: 10,
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}>
          <strong>Heads up:</strong>
          <span>No calendar saved for {districtLabel} — these dates are weekly only, holidays not subtracted.</span>
          <a
            href="/admin/calendars"
            style={{ color: AMBER, fontWeight: 600, textDecoration: "underline" }}
          >
            Set up {districtLabel} calendar →
          </a>
        </div>
      )}
      <div style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
        gap: "4px 12px",
      }}>
        {schedule.map((x, idx) => (
          x.kind === "no_school" ? (
            <div key={`${x.date}-ns-${idx}`} style={{ fontSize: 13, fontVariantNumeric: "tabular-nums", color: MUTED }}>
              <span style={{ textDecoration: "line-through" }}>{formatSessionDate(x.date)}</span>
              <span style={{ fontStyle: "italic" }}> · {x.reason || "No school"}</span>
              {/* Only for a day still ahead: restore_program_session refuses a
                  day that has passed, so offering it would be a dead button. */}
              {liveSkips.has(x.date) && x.date >= new Date().toLocaleDateString("en-CA") && (
                <button
                  type="button"
                  onClick={() => setRestoreSkip(liveSkips.get(x.date))}
                  style={{ ...editLinkStyle, marginLeft: 6, fontSize: 11.5 }}
                  title="Put this day back on the schedule"
                >
                  Put back
                </button>
              )}
            </div>
          ) : x.reason === "Early release" ? (
            // A KEPT early-release date. It is a real session, so it is not
            // struck through -- but it does not meet at the class's usual time,
            // and a date that looks identical to every other one is how an
            // instructor turns up an hour late.
            <div key={`${x.date}-s-${idx}`} style={{ color: INK, fontSize: 13, fontVariantNumeric: "tabular-nums" }}>
              {formatSessionDate(x.date)}
              <span style={{ color: AMBER, fontWeight: 600 }}>
                {" · "}{earlyReleaseLine(x.session_time, x.session_end_time)}
              </span>
            </div>
          ) : (
            <div key={`${x.date}-s-${idx}`} style={{ color: INK, fontSize: 13, fontVariantNumeric: "tabular-nums" }}>
              {formatSessionDate(x.date)}
            </div>
          )
        ))}
      </div>

      {(rescheduleOpen || restoreSkip) && (
        <RescheduleSessionModal
          mode={restoreSkip ? "restore" : "skip"}
          program={program}
          schedule={schedule}
          skip={restoreSkip}
          orgId={sdpOrg?.id}
          senderName={sdpOrg?.name}
          onChanged={onScheduleChanged}
          onClose={() => { setRescheduleOpen(false); setRestoreSkip(null); }}
        />
      )}

      {skipDone && (
        <div style={{ marginTop: 8, fontSize: 12.5, color: OK_GREEN, fontWeight: 600 }}>
          ✓ {formatSessionDate(skipDone)} marked a no-school day — the dates above updated.
        </div>
      )}

      {skipOpen && (
        <div
          onClick={() => !skipBusy && setSkipOpen(false)}
          style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "8vh 16px", zIndex: 300 }}
        >
          <div onClick={(e) => e.stopPropagation()} style={{ background: "#fff", borderRadius: 12, maxWidth: 460, width: "100%", padding: 20, boxShadow: "0 10px 40px rgba(0,0,0,0.25)", fontFamily: "inherit" }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: PURPLE, marginBottom: 12 }}>Mark a no-school day</div>
            <label style={{ display: "block", fontSize: 12, color: MUTED, marginBottom: 4 }}>Which class date is off?</label>
            <select
              value={skipDate}
              onChange={(e) => setSkipDate(e.target.value)}
              disabled={skipBusy}
              style={{ width: "100%", padding: "8px 10px", border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 13, fontFamily: "inherit", marginBottom: 12, background: "#fff", color: INK }}
            >
              {sessions.map((s) => <option key={s.date} value={s.date}>{formatSessionDate(s.date)}</option>)}
            </select>
            {/* Scope: a district holiday -> the whole district's calendar (every
                program there skips it); a day only THIS school is closed -> just
                this location. Only offer the district option when the location
                actually has a district to write to. */}
            {district ? (
              <>
                <label style={{ display: "block", fontSize: 12, color: MUTED, marginBottom: 4 }}>Who's off that day?</label>
                <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={skipBusy}
                    onClick={() => setSkipScope("district")}
                    style={{ padding: "7px 12px", borderRadius: 8, border: `1px solid ${skipScope === "district" ? BRIGHT : RULE}`, background: skipScope === "district" ? BRIGHT : "#fff", color: skipScope === "district" ? "#fff" : INK, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: skipBusy ? "not-allowed" : "pointer" }}
                  >
                    All of {district}
                  </button>
                  <button
                    type="button"
                    disabled={skipBusy}
                    onClick={() => { setSkipScope("location"); setSkipReason(""); }}
                    style={{ padding: "7px 12px", borderRadius: 8, border: `1px solid ${skipScope === "location" ? BRIGHT : RULE}`, background: skipScope === "location" ? BRIGHT : "#fff", color: skipScope === "location" ? "#fff" : INK, fontSize: 12.5, fontWeight: 600, fontFamily: "inherit", cursor: skipBusy ? "not-allowed" : "pointer" }}
                  >
                    Just this school
                  </button>
                </div>
              </>
            ) : (
              <div style={{ fontSize: 12, color: MUTED, marginBottom: 12 }}>
                Applies to <strong>this school only</strong> — its location has no district set.
              </div>
            )}
            {/* Reason is stored only on the district calendar ({date, reason}); the
                location closure list is a plain date[] with nowhere to keep one, so
                hide it when the scope is this-school-only. */}
            {skipScope === "district" && (
              <>
                <label style={{ display: "block", fontSize: 12, color: MUTED, marginBottom: 4 }}>Reason (optional)</label>
                <input
                  type="text"
                  value={skipReason}
                  onChange={(e) => setSkipReason(e.target.value)}
                  disabled={skipBusy}
                  placeholder="e.g. Teacher workday"
                  style={{ width: "100%", padding: "8px 10px", border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 13, fontFamily: "inherit", marginBottom: 12, color: INK }}
                />
              </>
            )}
            <div style={{ background: "#faf7ed", border: "1px solid #ece1bf", borderRadius: 8, padding: "10px 12px", fontSize: 12.5, color: INK, marginBottom: 14, lineHeight: 1.5 }}>
              {skipScope === "district"
                ? <>This adds <strong>{skipDate ? formatSessionDate(skipDate) : "this date"}</strong> to <strong>{districtLabel}</strong>'s school calendar, so <strong>every program in {districtLabel}</strong> skips it too. Your class keeps all <strong>{sessions.length}</strong> session{sessions.length === 1 ? "" : "s"}, so the last class moves about a week or more later.</>
                : <>This adds <strong>{skipDate ? formatSessionDate(skipDate) : "this date"}</strong> to <strong>this school's</strong> own no-school days, so only <strong>this school's</strong> classes skip it. Your class keeps all <strong>{sessions.length}</strong> session{sessions.length === 1 ? "" : "s"}, so the last class moves about a week or more later.</>}
            </div>
            {skipErr && <div style={{ fontSize: 12.5, color: "#b3261e", marginBottom: 10 }}>{skipErr}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setSkipOpen(false)} disabled={skipBusy} style={{ padding: "8px 14px", background: "transparent", color: MUTED, border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 13, fontFamily: "inherit", cursor: skipBusy ? "not-allowed" : "pointer" }}>Cancel</button>
              <button type="button" onClick={confirmSkip} disabled={skipBusy || !skipDate} style={{ padding: "8px 16px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 6, fontSize: 13, fontWeight: 700, fontFamily: "inherit", cursor: (skipBusy || !skipDate) ? "not-allowed" : "pointer", opacity: (skipBusy || !skipDate) ? 0.6 : 1 }}>{skipBusy ? "Marking…" : "Mark no-school day"}</button>
            </div>
          </div>
        </div>
      )}
    </Wrapper>
  );
}

function formatSessionDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso ?? "";
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString(undefined, {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

const editLinkStyle = {
  background: "transparent",
  border: "none",
  color: PURPLE,
  fontSize: 12,
  fontWeight: 600,
  cursor: "pointer",
  padding: "4px 6px",
  fontFamily: "inherit",
  textDecoration: "underline",
  textUnderlineOffset: 2,
};

function FacilityPill({ program, onClick }) {
  const requested = program?.facility_requested_at;
  const approved = program?.facility_approved_at;
  let label, fg, bg;
  if (approved) {
    label = `Approved ${formatFirstSessionDate(approved)}`;
    fg = OK_GREEN;
    bg = `${OK_GREEN}1F`;
  } else if (requested) {
    label = `Requested ${formatFirstSessionDate(requested)}`;
    fg = AMBER;
    bg = `${AMBER}1F`;
  } else {
    label = "Facility not requested";
    fg = MUTED;
    bg = `${MUTED}14`;
  }
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 10px",
        background: bg,
        color: fg,
        border: `1px solid ${fg}66`,
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        fontFamily: "inherit",
        cursor: "pointer",
        flexShrink: 0,
      }}
      title="Click to log facility request and approval dates"
    >
      {label}
    </button>
  );
}

// ---- Copy to another term (shared by the per-class Copy and the bulk Copy) ----

// FA{yy}/WI{yy}/... code the DB expects, composed from the two dropdowns, so the
// operator never sees or types a raw code like "WI27".
function composeCopyTerm(season, year) {
  return season && year ? `${season}${String(Number(year)).slice(-2)}` : "";
}

// Year choices: this year through +3, enough to copy forward a season or two
// without offering a scroll of irrelevant years.
function copyYearChoices() {
  const y = new Date().getFullYear();
  return [y, y + 1, y + 2, y + 3];
}

function CopyTermPicker({ season, year, onSeason, onYear, disabled = false }) {
  return (
    <>
      <select
        value={season}
        onChange={(e) => onSeason(e.target.value)}
        disabled={disabled}
        style={{ ...expandInputStyle, width: 130 }}
        aria-label="Season to copy into"
      >
        <option value="">Season…</option>
        <option value="FA">Fall</option>
        <option value="WI">Winter</option>
        <option value="SP">Spring</option>
        <option value="SU">Summer</option>
      </select>
      <select
        value={year}
        onChange={(e) => onYear(e.target.value)}
        disabled={disabled}
        style={{ ...expandInputStyle, width: 110 }}
        aria-label="Year to copy into"
      >
        <option value="">Year…</option>
        {copyYearChoices().map((y) => <option key={y} value={String(y)}>{y}</option>)}
      </select>
    </>
  );
}

const WEEKDAY_ORDER = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

// Copy many of this term's classes into another term in one go. Each copy is
// made by the same duplicate_program the per-class Copy uses, so it lands as a
// draft with no first class date: the operator sets each start date before
// publishing, because a new term's start dates can't be known in bulk. Camps are
// left out - this is for weekly classes.
function BulkCopyModal({ programs, sourceTerm, orgId, onCopy, onClose, onGoToTerm }) {
  const classes = useMemo(() => {
    const list = (programs ?? []).filter((p) => !isCampProgram(p));
    return [...list].sort((a, b) => {
      const sa = a.program_locations?.name ?? "";
      const sb = b.program_locations?.name ?? "";
      if (sa !== sb) return sa.localeCompare(sb);
      const da = WEEKDAY_ORDER.indexOf(String(a.day_of_week ?? "").toLowerCase());
      const db = WEEKDAY_ORDER.indexOf(String(b.day_of_week ?? "").toLowerCase());
      if (da !== db) return da - db;
      return String(a.start_time ?? "").localeCompare(String(b.start_time ?? ""));
    });
  }, [programs]);
  const campCount = (programs ?? []).length - classes.length;

  // Everything ticked except cancelled classes, which are rarely what anyone
  // wants to run again.
  const [selected, setSelected] = useState(
    () => new Set(classes.filter((p) => p.status !== "cancelled").map((p) => p.id)),
  );
  const [season, setSeason] = useState("");
  const [year, setYear] = useState("");
  const target = composeCopyTerm(season, year);
  const [existingCount, setExistingCount] = useState(null);
  const [countFailed, setCountFailed] = useState(false);
  const [copying, setCopying] = useState(false);
  const [result, setResult] = useState(null); // { copied, failed } | null
  const [error, setError] = useState("");

  // How many classes the target term already has, so a second click of Copy
  // doesn't quietly make a second set of every class.
  useEffect(() => {
    setExistingCount(null);
    setCountFailed(false);
    if (!target || !orgId) return;
    let cancelled = false;
    (async () => {
      const { count, error: cErr } = await supabase
        .from("programs")
        .select("id", { count: "exact", head: true })
        .eq("organization_id", orgId)
        .eq("term", target);
      if (cancelled) return;
      // A failed read must not look like an empty term - that is the one case
      // the warning exists for.
      if (cErr) setCountFailed(true);
      else setExistingCount(count ?? 0);
    })();
    return () => { cancelled = true; };
  }, [target, orgId]);

  function toggle(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  const allChecked = classes.length > 0 && classes.every((p) => selected.has(p.id));
  const picked = classes.filter((p) => selected.has(p.id));
  const sameTerm = target && target === sourceTerm;
  const canCopy = !copying && !result && target && !sameTerm && picked.length > 0;

  async function handleCopy() {
    if (!canCopy) return;
    setError("");
    setCopying(true);
    try {
      setResult(await onCopy(picked, target));
    } catch (e) {
      setError(e?.message ?? String(e));
    } finally {
      setCopying(false);
    }
  }

  // Retry ONLY the classes that failed. Reopening the dialog would tick every
  // class again, and copying those makes a second draft of each one that
  // already went through.
  async function handleRetryFailed() {
    if (copying || !result?.failed?.length) return;
    setCopying(true);
    try {
      const retry = await onCopy(result.failed.map((f) => f.program), target);
      setResult((prev) => ({
        copied: [...(prev?.copied ?? []), ...retry.copied],
        failed: retry.failed,
      }));
    } catch (e) {
      setError(e?.message ?? String(e));
    } finally {
      setCopying(false);
    }
  }

  const targetLabel = target ? formatTermLabel(target) : "";

  return (
    <div
      onClick={(e) => { if (e.target === e.currentTarget && !copying) onClose?.(); }}
      style={{
        position: "fixed", inset: 0, background: "rgba(28, 0, 79, 0.35)", zIndex: 1000,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
      }}
    >
      <div style={{
        background: PANEL, border: `1px solid ${RULE}`, borderRadius: 10, maxWidth: 620, width: "100%",
        maxHeight: "90vh", padding: "20px 24px", boxShadow: "0 12px 32px rgba(0,0,0,0.15)",
        display: "flex", flexDirection: "column", gap: 14, boxSizing: "border-box",
      }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, color: INK }}>Copy classes to another term</div>
          <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>
            Each class is copied as a draft with the same site, day, time, grades and price. Set each start date before you publish.
          </div>
        </div>

        {result ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {result.copied.length > 0 && (
              <div style={{ fontSize: 14, color: OK_GREEN, fontWeight: 600 }}>
                ✓ Copied {result.copied.length} {result.copied.length === 1 ? "class" : "classes"} into {targetLabel} as drafts.
              </div>
            )}
            {result.failed.length > 0 && (
              <div style={{ fontSize: 13, color: "#b53737" }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  {result.failed.length} didn't copy:
                </div>
                {result.failed.map((f) => (
                  <div key={f.program.id}>
                    {f.program.curriculum} · {f.program.program_locations?.name ?? "(no site)"}: {f.message}
                  </div>
                ))}
              </div>
            )}
            {error && <div style={{ fontSize: 13, color: "#b53737" }}>{error}</div>}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button type="button" onClick={onClose} disabled={copying} style={bulkSecondaryBtn}>Close</button>
              {result.failed.length > 0 && (
                <button type="button" onClick={handleRetryFailed} disabled={copying} style={bulkSecondaryBtn}>
                  {copying ? "Trying again…" : `Try the ${result.failed.length} again`}
                </button>
              )}
              {result.copied.length > 0 && (
                <button type="button" onClick={() => onGoToTerm(target)} disabled={copying} style={bulkPrimaryBtn}>
                  Go to {targetLabel} →
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: INK }}>Copy into</span>
              <CopyTermPicker
                season={season}
                year={year}
                onSeason={setSeason}
                onYear={setYear}
                disabled={copying}
              />
            </div>
            {sameTerm && (
              <div style={{ fontSize: 13, color: "#b53737" }}>
                These classes are already in {targetLabel}. Pick a different term.
              </div>
            )}
            {!sameTerm && existingCount > 0 && (
              <div style={{ fontSize: 13, color: "#8a5a00" }}>
                {targetLabel} already has {existingCount} {existingCount === 1 ? "class" : "classes"}. If you've copied these before, copying again makes a second set.
              </div>
            )}
            {!sameTerm && countFailed && (
              <div style={{ fontSize: 13, color: "#8a5a00" }}>
                Couldn't check whether {targetLabel} already has classes. Switch the term picker to {targetLabel} first if you might have copied these before.
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13 }}>
              <span style={{ color: MUTED }}>
                {picked.length} of {classes.length} selected
                {campCount > 0 ? ` · camps aren't copied here` : ""}
              </span>
              <button
                type="button"
                onClick={() => setSelected(allChecked ? new Set() : new Set(classes.map((p) => p.id)))}
                disabled={copying}
                style={{ background: "none", border: "none", color: BRIGHT, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", fontSize: 13, padding: 0 }}
              >
                {allChecked ? "Select none" : "Select all"}
              </button>
            </div>

            <div style={{ overflowY: "auto", border: `1px solid ${RULE}`, borderRadius: 8, minHeight: 0, flex: "1 1 auto" }}>
              {classes.map((p) => (
                <label
                  key={p.id}
                  style={{
                    display: "flex", gap: 10, alignItems: "flex-start", padding: "9px 12px",
                    borderBottom: `1px solid ${RULE}`, cursor: copying ? "default" : "pointer", fontSize: 13.5,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selected.has(p.id)}
                    onChange={() => toggle(p.id)}
                    disabled={copying}
                    style={{ marginTop: 2 }}
                  />
                  <span style={{ minWidth: 0 }}>
                    <span style={{ fontWeight: 600, color: INK }}>{p.curriculum}</span>
                    {p.status === "cancelled" && <span style={{ color: "#b53737" }}> (cancelled)</span>}
                    {p.status === "draft" && <span style={{ color: MUTED }}> (draft)</span>}
                    <br />
                    <span style={{ color: MUTED }}>
                      {p.program_locations?.name ?? "(no site)"}
                      {p.day_of_week ? ` · ${p.day_of_week}` : ""}
                      {p.start_time ? ` · ${p.start_time}` : ""}
                    </span>
                  </span>
                </label>
              ))}
            </div>

            {error && <div style={{ fontSize: 13, color: "#b53737" }}>{error}</div>}

            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
              <button type="button" onClick={onClose} disabled={copying} style={bulkSecondaryBtn}>Cancel</button>
              <button
                type="button"
                onClick={handleCopy}
                disabled={!canCopy}
                style={{ ...bulkPrimaryBtn, opacity: canCopy ? 1 : 0.6, cursor: canCopy ? "pointer" : "default" }}
              >
                {copying
                  ? "Copying…"
                  : target && !sameTerm
                    ? `Copy ${picked.length} ${picked.length === 1 ? "class" : "classes"} to ${targetLabel}`
                    : "Copy"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

const bulkPrimaryBtn = {
  background: BRIGHT, color: "#fff", border: `1px solid ${BRIGHT}`, padding: "8px 16px",
  borderRadius: 6, fontSize: 13.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
};
const bulkSecondaryBtn = {
  background: "transparent", color: INK, border: `1px solid ${RULE}`, padding: "8px 16px",
  borderRadius: 6, fontSize: 13.5, fontWeight: 600, fontFamily: "inherit", cursor: "pointer",
};

function FacilityRequestModal({ program, onCancel, onSave }) {
  const [requested, setRequested] = useState(program.facility_requested_at ?? "");
  const [approved, setApproved] = useState(program.facility_approved_at ?? "");
  const [notes, setNotes] = useState(program.facility_notes ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  async function handleSave() {
    setError(null);
    if (approved && requested && approved < requested) {
      setError("Approval date can't be before the request date.");
      return;
    }
    setSaving(true);
    try {
      await onSave({ requested_at: requested, approved_at: approved, notes });
    } catch (e) {
      setError(`Couldn't save: ${e.message ?? "unknown error"}`);
      setSaving(false);
    }
  }

  async function clearAll() {
    setError(null);
    setSaving(true);
    try {
      await onSave({ requested_at: "", approved_at: "", notes: "" });
    } catch (e) {
      setError(`Couldn't clear: ${e.message ?? "unknown error"}`);
      setSaving(false);
    }
  }

  return (
    <div
      onClick={(e) => { if (e.target === e.currentTarget && !saving) onCancel?.(); }}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(28, 0, 79, 0.35)",
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
      }}
    >
      <div style={{
        background: PANEL,
        border: `1px solid ${RULE}`,
        borderRadius: 10,
        maxWidth: 540,
        width: "100%",
        padding: "20px 24px",
        boxShadow: "0 12px 32px rgba(0,0,0,0.15)",
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}>
        <div>
          <div style={{ fontSize: 18, fontWeight: 700, color: INK }}>Facility request</div>
          <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>
            {program.curriculum} · {program.program_locations?.name ?? "(no location)"}
            {program.day_of_week ? ` · ${program.day_of_week}` : ""}
          </div>
        </div>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={facLabel}>Request submitted</span>
          <input
            type="date"
            value={requested ?? ""}
            onChange={(e) => setRequested(e.target.value)}
            style={facInput}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={facLabel}>Approved</span>
          <input
            type="date"
            value={approved ?? ""}
            onChange={(e) => setApproved(e.target.value)}
            style={facInput}
          />
          {/* 20261211t: this date is what takes "Tentative" off the partner's page. */}
          <span style={{ fontSize: 12, color: MUTED }}>
            Set this once the room is booked and any agreement with the partner is in place. Until then, the partner sees this class as Tentative before it starts.
          </span>
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={facLabel}>Notes (optional)</span>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder='e.g. "Waiting on PTA approval", "Facilitron request ID 12345"'
            rows={2}
            style={{ ...facInput, resize: "vertical", minHeight: 60 }}
          />
        </label>

        {error && (
          <div style={{
            background: "#fdecea",
            border: "1px solid #d9694f",
            color: "#d9694f",
            borderRadius: 6,
            padding: "8px 12px",
            fontSize: 13,
            fontWeight: 500,
          }}>{error}</div>
        )}

        <div style={{ display: "flex", gap: 8, justifyContent: "space-between", marginTop: 4 }}>
          <button
            type="button"
            onClick={clearAll}
            disabled={saving || (!program.facility_requested_at && !program.facility_approved_at && !program.facility_notes)}
            style={{
              ...facBtn(MUTED, "transparent", true),
              opacity: (saving || (!program.facility_requested_at && !program.facility_approved_at && !program.facility_notes)) ? 0.4 : 1,
            }}
            title="Reset all three fields to empty"
          >
            Clear
          </button>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" onClick={onCancel} disabled={saving} style={facBtn(MUTED, "transparent", true)}>
              Cancel
            </button>
            <button type="button" onClick={handleSave} disabled={saving} style={facBtn("#fff", BRIGHT, false)}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

const facLabel = {
  fontSize: 12,
  fontWeight: 600,
  color: INK,
  textTransform: "uppercase",
  letterSpacing: 0.5,
};

const facInput = {
  padding: "8px 10px",
  border: `1px solid ${RULE}`,
  borderRadius: 6,
  fontSize: 14,
  fontFamily: "inherit",
  color: INK,
  background: "#fff",
  outline: "none",
  boxSizing: "border-box",
  width: "100%",
};

function facBtn(fg, bg, outlined) {
  return {
    padding: "8px 16px",
    background: bg,
    color: fg,
    border: outlined ? `1px solid ${fg}` : "none",
    borderRadius: 6,
    fontSize: 14,
    fontWeight: 500,
    cursor: "pointer",
    fontFamily: "inherit",
  };
}

// A schedule price in dollars: "250", or "249.50" when it has cents.
function scheduleDollars(cents) {
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

function formatFirstSessionDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "—";
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.toLocaleDateString(undefined, { timeZone: "UTC", month: "short", day: "numeric" });
}

function formatTime(t) {
  if (!t) return "";
  // start_time is stored as text — may already be display-formatted ("2:35 PM"
  // / "3:00 PM") or raw 24-hour ("14:35" / "15:00"). Handle both.
  if (/[ap]\s?m/i.test(t)) {
    return t.toLowerCase().replace(/\s+/g, "");
  }
  const [h, m] = t.split(":").map(Number);
  if (Number.isNaN(h)) return t;
  const hr12 = ((h + 11) % 12) + 1;
  const ampm = h >= 12 ? "pm" : "am";
  return m === 0 ? `${hr12}${ampm}` : `${hr12}:${String(m).padStart(2, "0")}${ampm}`;
}

// programs.start_time/end_time are stored as 12-hour text ("2:45 PM"), but
// <input type="time"> only accepts 24-hour "HH:MM". to24h seeds the input;
// to12hText converts the input's value back to the stored format on save.
function to24h(t) {
  if (!t || typeof t !== "string") return "";
  const ampm = /^\s*(\d{1,2}):(\d{2})\s*([AaPp])[Mm]\s*$/.exec(t);
  if (ampm) {
    let h = parseInt(ampm[1], 10) % 12;
    if (ampm[3].toLowerCase() === "p") h += 12;
    return `${String(h).padStart(2, "0")}:${ampm[2]}`;
  }
  const hhmm = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(t);
  if (hhmm) return `${String(parseInt(hhmm[1], 10)).padStart(2, "0")}:${hhmm[2]}`;
  return "";
}
function to12hText(t) {
  if (!t || typeof t !== "string") return t;
  if (/[ap]m/i.test(t)) return t; // already 12-hour
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(t);
  if (!m) return t;
  const h = parseInt(m[1], 10);
  const ampm = h >= 12 ? "PM" : "AM";
  let h12 = h % 12;
  if (h12 === 0) h12 = 12;
  return `${h12}:${m[2]} ${ampm}`;
}

// ---- Styles ----

const selectStyle = {
  padding: "7px 10px",
  border: `1px solid ${RULE}`,
  borderRadius: 6,
  fontFamily: "inherit",
  fontSize: 13,
  background: "#fff",
  color: INK,
  cursor: "pointer",
};

const toggleGroup = {
  display: "inline-flex",
  border: `1px solid ${RULE}`,
  borderRadius: 6,
  overflow: "hidden",
};

const toggleBtn = {
  padding: "7px 12px",
  background: "#fff",
  color: INK,
  border: "none",
  fontSize: 13,
  fontFamily: "inherit",
  cursor: "pointer",
  fontWeight: 500,
};

const toggleBtnActive = {
  ...toggleBtn,
  background: BRIGHT,
  color: "#fff",
};

const summaryBar = {
  display: "flex",
  // Without this the four counts are one un-wrapping row: on a 430px phone each
  // item shrank past its own text and the overflow printed on top of its
  // neighbour - "2 programs" and "(0 paid . 4 on installments)" were rendered
  // over each other in Jessica's screenshot. Flex items only shrink to
  // min-content and then wrap, so this costs desktop nothing (there is room for
  // one row) and gives the phone as many rows as it needs.
  flexWrap: "wrap",
  gap: 18,
  alignItems: "center",
  padding: "10px 14px",
  background: PANEL,
  border: `1px solid ${RULE}`,
  borderRadius: 12,
  marginBottom: 14,
  fontSize: 13,
  color: INK,
};

const dayColumn = {
  background: PANEL,
  border: `1px solid ${RULE}`,
  borderRadius: 12,
  padding: 12,
};

const dayHeader = {
  fontSize: 13,
  fontWeight: 600,
  color: PURPLE,
  textTransform: "uppercase",
  letterSpacing: 0.5,
  marginBottom: 10,
  paddingBottom: 8,
  borderBottom: `1px solid ${RULE}`,
};

const schoolHeader = {
  fontSize: 14,
  fontWeight: 700,
  color: PURPLE,
  marginBottom: 8,
};

const cardStyle = {
  background: "#fafaf5",
  border: `1px solid ${RULE}`,
  borderRadius: 10,
  padding: 10,
};

const registrationBanner = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 12,
  flexWrap: "wrap",
  padding: "10px 14px",
  border: "1px solid",
  borderRadius: 10,
  marginBottom: 14,
  fontSize: 13,
  fontWeight: 600,
};

const errorBox = {
  background: "#fff5f5",
  border: "1px solid #f0c4c4",
  color: "#7a1a1a",
  borderRadius: 4,
  padding: 12,
  fontSize: 13,
};

const emptyState = {
  background: PANEL,
  border: `1px dashed ${RULE}`,
  borderRadius: 12,
  padding: 28,
  textAlign: "center",
  color: MUTED,
  fontSize: 14,
};
