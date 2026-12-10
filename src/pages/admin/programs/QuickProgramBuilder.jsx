// QuickProgramBuilder — the lean, curriculum-free program builder for self-serve
// registration operators (dance, martial arts, music, chess, etc.). Registration
// MVP, Chunk 3 slice 1.
//
// Unlike ProgramWizardNew (J2S's curriculum-based wizard), this asks for nothing
// but the essentials — name, price, spots, a simple repeating schedule — and gets
// the operator a LIVE, shareable registration link in one screen. No curriculum,
// no location prerequisite, no term picker.
//
// A few fields are set silently so the generated link actually works downstream
// (verified against the public catalog query in Home.jsx):
//   - term   = org.active_registration_term  (catalog + share link gate on this)
//   - status = 'open'                         (live immediately)
//   - runs_own_registration = false           (native enrops checkout)
//   - curriculum_id = null (no curriculum); program_location_id is REQUIRED
// The operator never sees "term" — it's enrichment-provider vocabulary, not theirs.

import { useEffect, useRef, useState } from "react";
import { useNavigate, useOutletContext, useSearchParams } from "react-router-dom";
import { supabase } from "../../../lib/supabase.js";
import { formatTermLabel } from "../../../lib/terms.js";
import EarlyBirdRow, { useEarlyBirdPreview, earlyBirdPatch } from "../../../components/EarlyBirdRow.jsx";
import PriceTierField from "../../../components/PriceTierField.jsx";
// campTermForDate lives beside the other camp helpers in programSchedule.js,
// which imports nothing - terms.js pulls in the supabase client, so anything
// defined there cannot be unit-tested by the repo's plain-node runner.
import { campTermForDate, firstMeetingDayOnOrAfter, campDayMismatchMessage } from "../../../lib/programSchedule.js";
import { autoScheduleFor, describeScheduleSteps } from "../../../lib/priceSchedule.js";
import { classTermFor, isTermOnSale } from "../../../lib/classSeasons.js";
import ShareProgram from "../../../components/ShareProgram.jsx";
import FamiliesPayNote, { useOrgFeeConfig } from "../../../components/FamiliesPayNote.jsx";
import ProgramSteps from "../../../components/ProgramSteps.jsx";
import { STRIPE_CONNECT_ESTIMATE_SENTENCE } from "../../../lib/stripeConnectEstimate.js";
import EnnieTip from "../../../components/EnnieTip.jsx";
import PlacesAutocomplete, { PlacesLookupHint } from "../../../components/PlacesAutocomplete.jsx";
import { saveSite, NEW_DISTRICT, NO_DISTRICT } from "../../../lib/saveSite.js";
import { groupingDistricts } from "../../../lib/districts.js";
import { ensureBrowserSafeImage, downscaleImage, extensionFor } from "../../../lib/heicConvert.js";
import { WaiverOrgName } from "../../../components/OrgNameInText.jsx";
import {
  useCancellationPolicy,
  cancellationCopy,
  cancellationAuthorship,
  CancellationPolicyBody,
  CancellationPolicyLoadError,
  CANCELLATION_POLICY_LABEL,
} from "../../../components/CancellationPolicyInline.jsx";
import { pixelWorkflowCreated } from "../../../lib/metaPixel.js";
import { PROGRAM_DESCRIPTION_MAX, describeDescriptionLength } from "../../../lib/programText.js";
import { GRADE_OPTIONS, audiencePatch, rangeBackwards, rangeBackwardsMessage } from "../../../lib/grades.js";
// Only the weekday list and its toggle are still shared. ensureCampCycle and
// deriveSessionType went with the camp_sessions write: a camp is a program now,
// so it has a term instead of a cycle and needs no week number or session type.
import { CAMP_DAY_LENGTHS, CAMP_WEEKDAYS, toggleCampDay } from "../../../lib/campCycle.js";
import {
  publishBlockedByStripe,
  PUBLISH_GATE_CTA_SAVE,
  PUBLISH_GATE_WHY,
  PUBLISH_NEEDS_DATE,
  STRIPE_CONNECT_ROUTE,
} from "../../../lib/publishGate.js";

// Match ProgramWizardNew's palette so the two builders read as one system.
// Monotonic where available. performance.now() is immune to the system clock
// being changed underneath us mid-build; Date.now() is the fallback for anything
// that lacks it.
function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
// Matches the RED used on the Payments screen, so "you've hit the limit" reads the
// same everywhere in the admin rather than being a new colour nobody has learned.
const RED = "#b53737";

// Title-Case — written straight to programs.day_of_week and compared with `=`
// on the public catalog. Lowercase silently breaks the match (see the note in
// ProgramWizardNew). Keep these Title-Case.
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

// The camp weekday list lives in lib/campCycle.js as CAMP_WEEKDAYS - lowercase,
// unlike DAYS above, because camp_sessions.class_days and programs.day_of_week
// genuinely disagree about case. Imported rather than re-spelled: this was a
// third copy.

// Indexed by Date.getDay() (0 = Sunday). Used to warn when the chosen first
// class date's weekday doesn't match the selected day-of-week — the session
// dates derive from the DATE's weekday, so a mismatch silently meets on the
// wrong day.
const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Convert a native <input type="time"> value ("15:30", 24h) to the "3:30 PM" text
// the rest of the app stores + reads (catalog, checkout, matcher). Mirrors the
// same helper in ProgramWizardNew so both builders write start_time identically.
function toDbTime12h(hhmm) {
  if (!hhmm || typeof hhmm !== "string") return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const min = m[2];
  const ampm = h >= 12 ? "PM" : "AM";
  let h12 = h % 12;
  if (h12 === 0) h12 = 12;
  return `${h12}:${min} ${ampm}`;
}

const labelStyle = { display: "block", fontSize: 13, fontWeight: 600, color: INK, marginBottom: 6 };
const inputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "10px 12px",
  // 16px MINIMUM: iOS Safari auto-zooms the page when a focused input is under
  // 16px. Operators build programs on their phones, so anything smaller makes
  // the builder lurch on every field tap.
  fontSize: 16,
  border: `1px solid ${RULE}`,
  borderRadius: 8,
  fontFamily: "inherit",
  background: "#fff",
};
const helpStyle = { fontSize: 12, color: MUTED, marginTop: 4 };

export default function QuickProgramBuilder() {
  // setOrg matters here: saving the onboarding answers writes to the DB and to
  // local state, but AdminLayout fetches `org` once per mount. Without telling
  // the shell, org.onboarding_completed_at stays null for the rest of the
  // session, so navigating away and clicking "New class" re-mounts this
  // component, re-seeds from the stale org, and asks the three questions all
  // over again - with the answers blank and the guardian/pickup checkboxes back
  // at their defaults, quietly switching on a question the operator had turned
  // off.
  const { org, setOrg } = useOutletContext();
  // What a family is charged for the price typed below. Same endpoint the
  // registration flow asks, so the operator and the family cannot be shown
  // different numbers. See src/components/FamiliesPayNote.jsx.
  const feeConfig = useOrgFeeConfig(org?.slug);
  const navigate = useNavigate();

  const [name, setName] = useState("");
  const [description, setDescription] = useState(""); // -> programs.short_description
  // null until there is something to say, so an empty field is not nagged at.
  const descCount = describeDescriptionLength(description);
  const [room, setRoom] = useState(""); // -> programs.room; optional, often unknown yet
  const [price, setPrice] = useState("");
  const [spots, setSpots] = useState("18");
  const [day, setDay] = useState("");
  const [startDate, setStartDate] = useState("");
  const [sessions, setSessions] = useState("8");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");

  // The three onboarding answers. Held locally as well as on the org row because
  // the org comes from the outlet and won't re-fetch after we save — without this
  // the operator would answer the questions and watch the form not change.
  const [profile, setProfile] = useState({
    venue_answer: org?.venue_answer ?? null,
    program_cadence: org?.program_cadence ?? null,
    default_age_min: org?.default_age_min ?? null,
    default_age_max: org?.default_age_max ?? null,
    onboarding_completed_at: org?.onboarding_completed_at ?? null,
  });
  useEffect(() => {
    if (!org) return;
    setProfile((p) => (p.onboarding_completed_at ? p : {
      venue_answer: org.venue_answer ?? null,
      program_cadence: org.program_cadence ?? null,
      default_age_min: org.default_age_min ?? null,
      default_age_max: org.default_age_max ?? null,
      onboarding_completed_at: org.onboarding_completed_at ?? null,
    }));
  }, [org]);

  // Who the class is for: GRADES or AGES, never both.
  //
  // Jessica: "afterschool is always done by grades. only camps are done by ages.
  // provider won't show both." This builder makes afterschool-shaped programs, so
  // grades lead - but ages stay one click away, because a dance or music studio
  // genuinely thinks in ages and one-off workshops often do too.
  //
  // The default is not blindly 'grades'. An org that answered the setup question
  // with an age range has told us how it thinks, and switching it to grades would
  // quietly drop a range it had been getting for free on every class. So: ages if
  // they gave us ages, grades otherwise. On prod today that means grades for
  // everyone - not one lean org has a default age range set, and Jeff completed
  // setup while leaving that question blank.
  const [audienceMode, setAudienceMode] = useState(
    () => (org?.default_age_min != null || org?.default_age_max != null ? "ages" : "grades"),
  );
  // Once the operator has expressed an intent, nothing may pick for them again. The
  // seeding effect below runs when the org row lands, which is AFTER mount, so
  // without this it reaches back over a deliberate choice.
  //
  // "Intent" is not just the two pills. The first version only flagged the pills, so
  // an operator who left the default on Grades and picked K-5 from the dropdowns was
  // still unguarded: the org's default ages arriving a moment later flipped the mode
  // to Ages, the grade selects vanished, and Create wrote grade_min/grade_max null,
  // discarding the selection with no error. Picking a grade IS picking grades.
  const audienceTouchedRef = useRef(false);
  function chooseAudienceMode(next) {
    audienceTouchedRef.current = true;
    setAudienceMode(next);
  }
  const [gradeMin, setGradeMin] = useState("");
  const [gradeMax, setGradeMax] = useState("");
  const setGrade = (which, v) => {
    audienceTouchedRef.current = true;
    (which === "min" ? setGradeMin : setGradeMax)(v);
  };
  const setAge = (which, v) => {
    audienceTouchedRef.current = true;
    (which === "min" ? setAgeMin : setAgeMax)(v);
  };
  // What the audience fields were LAST SEEDED WITH. Ages seed from the org default;
  // grades have no org default and instead carry over from the previous class, so
  // "unchanged" is only meaningful against this, not against "". Updated wherever the
  // form is (re)seeded - mount and resetForAnother.
  const seededRef = useRef({ gradeMin: "", gradeMax: "" });

  // Age range for THIS program, pre-filled from the answer above. Kept editable
  // per program: "we teach 5-12" is the usual case, "this one is teens only" is
  // the exception worth allowing without a trip to settings.
  const [ageMin, setAgeMin] = useState("");
  const [ageMax, setAgeMax] = useState("");
  useEffect(() => {
    setAgeMin((v) => (v === "" && profile.default_age_min != null ? String(profile.default_age_min) : v));
    setAgeMax((v) => (v === "" && profile.default_age_max != null ? String(profile.default_age_max) : v));
    // The org row arrives after mount, so the mode has to follow it - otherwise an
    // org WITH default ages still opens on grades and the prefill lands on a hidden
    // pair of fields. Only while the operator has not typed anything of their own.
    if (!audienceTouchedRef.current
      && (profile.default_age_min != null || profile.default_age_max != null)) {
      setAudienceMode("ages");
    }
  }, [profile.default_age_min, profile.default_age_max]);

  // Weekly series vs one-off workshop. An operator who told us they only run one
  // shape never sees the choice; one who runs both picks per program.
  const cadence = profile.program_cadence;
  // ?mode=camp is how a LEGACY tenant reaches this form at all. J2S's "+ New
  // program" goes to the classic wizard, which has no camp mode - so camps have
  // ONE implementation (this one) and two doors into it, rather than a second
  // camp form built inside the wizard that would drift from this one.
  const [searchParams] = useSearchParams();
  const modeParam = searchParams.get("mode");
  const [mode, setMode] = useState(
    modeParam === "camp" ? "camp" : cadence === "one_off" ? "one_off" : "weekly",
  );
  // Camp-only fields. Days default to Mon-Fri, the shape of almost every camp;
  // a holiday week is the operator turning one off.
  const [campDays, setCampDays] = useState(() => CAMP_WEEKDAYS.map((d) => d.value));
  const [campEndDate, setCampEndDate] = useState("");
  // How long the camp day is, and therefore which tenant_pay_rates cell each of
  // its days pays at. NO DEFAULT on purpose: pre-selecting "Full day" would let
  // an operator save a half-day camp at the full-day rate without ever seeing
  // the question. Half day stores 'morning' - see CAMP_DAY_LENGTHS for why that
  // is the cell and not a claim about the time of day.
  const [campDayLength, setCampDayLength] = useState("");
  // Camp price schedules (with their auto-join rules) and the one she picked:
  // "" = whatever her rule says, "none" = type a price, else a schedule id.
  const [priceSchedules, setPriceSchedules] = useState([]);
  const [pickedScheduleId, setPickedScheduleId] = useState("");
  // The read failed: the form can't say whether a schedule rule will set this
  // camp's price, and the database rule still runs, so it says so.
  const [schedulesFailed, setSchedulesFailed] = useState(false);
  useEffect(() => {
    if (!org?.id || org?.instructor_pay_model === "enrops_platform") return;
    let off = false;
    supabase.from("price_schedules").select("id, name, steps, auto_term, auto_camp_length")
      .eq("organization_id", org.id).order("name")
      .then(({ data, error }) => {
        if (off) return;
        setPriceSchedules(data ?? []);
        setSchedulesFailed(!!error);
      });
    return () => { off = true; };
  }, [org?.id, org?.instructor_pay_model]);
  // A CAMP'S SEASON COMES FROM ITS DATES. Nothing to ask.
  //
  // This was a dropdown for about an hour. Jessica: "why does it still ask which
  // term? aren't dates enough? and summer won't have a term." Right on both
  // counts - a camp on 21 December is a winter camp because of when it is, and
  // she runs no summer after-school term, so a picker built from her terms had
  // nothing correct to offer a July camp. campTermForDate answers it from the
  // first day, and org_terms() grows the list from the programs themselves, so a
  // season she has never run appears the moment a camp lands in it.
  // Seeds the default ONCE, when the org's cadence first arrives. It used to run
  // on every change of `cadence`, and `cadence` changes when the profile finishes
  // loading - so an operator who picked Camp in that first moment watched the
  // weekly fields come back with no error and no explanation.
  const seededModeRef = useRef(false);
  useEffect(() => {
    if (seededModeRef.current || !cadence) return;
    seededModeRef.current = true;
    // An explicit ?mode=camp is the operator's choice and outranks the org's
    // cadence default - otherwise arriving from "+ Add camp" would snap back to
    // Weekly the moment the profile finished loading, which is the exact bug
    // this ref was added to stop.
    if (modeParam === "camp") return;
    if (cadence === "one_off") setMode("one_off");
    else if (cadence === "weekly_term") setMode("weekly");
  }, [cadence, modeParam]);
  const isOneOff = mode === "one_off";
  // The term this program will be filed under. ONE definition, read by the save,
  // the date preview and the share panel, so none of them can disagree.
  // FROM THE DAY THE CAMP ACTUALLY MEETS, not the day that was typed.
  //
  // An operator can type a start that is not a meeting day - "the week of the
  // 30th", Tuesday to Friday - and the saved first_session_date is then the
  // Tuesday. Deriving the season from the typed Monday filed a camp that runs
  // entirely in December under FALL, silently, with no dropdown left to correct
  // it. That only affects HER schedule (families are never filtered by a camp's
  // term), but it is exactly the mis-filing this derivation exists to prevent:
  // she would open the winter board to staff it and not find it there.
  //
  // The readback below reads this same value, so the screen and the saved row
  // cannot disagree.
  const campFirstMeetingDay = firstMeetingDayOnOrAfter(startDate, campDays);
  // Falls back to the active term only when there is no first day yet - the form
  // cannot be submitted in that state, so it never reaches a saved row.
  // A weekly or one-off class: for a provider whose classes follow their dates
  // (every self-serve signup, classes_follow_dates), the season of the class's
  // first day, so a class starting in January is filed under Winter and not the
  // open Fall (Jessica 2026-11-20). For a provider who switches seasons by hand,
  // the open season, as before. One rule: classSeasons.classTermFor.
  // The class's real first meeting: a weekly class meets on its weekday on or
  // after the typed start (a Saturday start for a Tuesday class first meets the
  // Tuesday after, which can be in the next season). `day`, not effectiveDay:
  // effectiveDay is declared further down and reading it here would crash every
  // render (component TDZ).
  const classFirstMeetingDay = isOneOff
    ? (startDate || null)
    : (firstMeetingDayOnOrAfter(startDate, day ? [day] : []) || startDate || null);
  const effectiveTerm = mode === "camp"
    ? (campTermForDate(campFirstMeetingDay) || org.active_registration_term)
    : classTermFor(org, classFirstMeetingDay, { weekly: !isOneOff });
  // Whether families can buy this class the moment it is published.
  const classOnSale = isTermOnSale(org, effectiveTerm);
  // A camp is the same thing to an operator - something families register for -
  // that happens on several days of ONE week instead of one day a week. It writes
  // a PROGRAM, like every other mode here: the date functions learned to walk
  // consecutive days (20260925d), so class_days is the whole difference.
  const isCamp = mode === "camp";
  // Shown by default. It used to appear only for cadence 'both', so an org that
  // said "weekly series" at signup could never reach the other options - a hidden
  // gate that made camps unreachable for most tenants. Cadence still picks the
  // DEFAULT below; it no longer decides what exists.
  //
  // THE ONE EXCEPTION is a legacy tenant who arrived through "+ Add camp". That
  // button exists only because the classic wizard has no camp mode; this form is
  // the camp door, not a second builder for their weekly classes. Leaving the
  // toggle on would let them switch to "Weekly series" here and create a class
  // through a form that never asks for a curriculum - exactly the gate
  // ProgramWizardNew exists to enforce for these orgs. They still reach the full
  // builder from "+ New program"; this door is camps only.
  const campOnlyDoor = modeParam === "camp" && org?.instructor_pay_model !== "enrops_platform";
  const showModeToggle = !campOnlyDoor;

  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState("");
  const [createdId, setCreatedId] = useState(null);
  // 'open' | 'draft' — which button was pressed. The success screen cannot read
  // it off the row (we only select the id back), and it decides whether we claim
  // the class is live and whether a share link is offered at all.
  const [createdStatus, setCreatedStatus] = useState("open");
  // 'open' | 'draft' | null — which button is mid-save. Separate from
  // `createdStatus`, which is only known once the insert has resolved.
  const [submittingAs, setSubmittingAs] = useState(null);
  // NOTE, so nobody re-adds it: this screen deliberately does NOT list the
  // draft's session dates. Scheduled Programs (ProgramsCalendar) already shows
  // every date per class, expandable, including the no-school days it SKIPPED and
  // why — strictly more than this screen could, and it is where an operator
  // already goes. Duplicating it here was unrequested scope (Jessica, 2026-08-08).

  // How long this build actually took. We refused to print a made-up "your first
  // program takes N minutes" in the step strip, so this is what earns the right
  // to print a real one later.
  //
  // The clock starts when the builder mounts and RESTARTS in resetForAnother:
  // building a second class in the same session would otherwise be recorded as
  // having taken since the page first opened, which would inflate the "every
  // program after the first" figure - the one the strip most wants to be small
  // and true.
  const startedAtRef = useRef(new Date().toISOString());
  // The DURATION is measured on a monotonic clock and sent as elapsed_ms.
  // started_at above is kept for context only and is no longer load-bearing:
  // comparing a browser timestamp against the server's now() meant an operator
  // whose laptop ran a couple of minutes fast had EVERY row rejected by a CHECK,
  // silently, from the one table that exists to collect them. performance.now()
  // also survives the user changing their system clock mid-build.
  const startedMsRef = useRef(nowMs());
  const createdThisSessionRef = useRef(0);
  // Photo (optional). Uploaded to the existing public org-assets bucket the
  // moment it's picked, so the operator sees the real image before saving.
  const [photoUrl, setPhotoUrl] = useState("");
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [photoErr, setPhotoErr] = useState("");

  // Phone-width layout. This file styles inline, so there is no stylesheet to put
  // a media query in - and the one place it matters is the Cancel/Create row: side
  // by side at 375px, "Create program & get link" wraps to two lines and both
  // buttons grow to 69px tall to match. Measured on staging at 375x812. Operators
  // build classes on their phones, so that is the case to get right, not the
  // exception. 480 rather than 375 so a wrapped label never happens at all.
  //
  // TWO thresholds, because the footer now holds THREE buttons. 480 was measured
  // for Cancel + Create; adding "Save as draft" brought the defect straight back
  // in the band just above it - measured on staging at 500px, all three buttons
  // 69px tall with the label wrapped, which is exactly what this breakpoint
  // exists to prevent. Cancel(96) + Save as draft(142) + Create(235) + 2 gaps
  // needs ~493px of content box.
  //
  // `narrowFooter` (560) governs the THREE-BUTTON FOOTER - its container and all
  // three of its buttons. `narrow` (480) governs the two-button onboarding pair
  // (Next / Not now) and nothing else.
  //
  // THE ARITHMETIC, done properly - an earlier version of this comment got it
  // wrong by forgetting the layout's own padding. AdminLayout adds
  // `padding: 16px 14px` to <main> below 900px (AdminLayout.jsx:564), and this
  // page adds `padding: 24px 16px`, so the row's content box is
  // min(528, viewport - 28 - 32). At a 560px viewport that is 500px, giving the
  // ~493px requirement about SEVEN pixels - which is why the threshold is 620,
  // not 560: the full 528px box only exists from ~588px up.
  //
  // Even at 528 the slack is ~35px, which a longer button label, an 18px base
  // font, or 110% zoom would eat - and that wrap would happen at 1280px, where
  // no viewport threshold reaches. If a label grows, let the row wrap to two
  // lines (`flexWrap`, as both success-screen rows in this file already do)
  // rather than moving this number a third time.
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && window.innerWidth < 480);
  const [narrowFooter, setNarrowFooter] = useState(() =>
    typeof window !== "undefined" && window.innerWidth < 620);
  useEffect(() => {
    const onResize = () => {
      setNarrow(window.innerWidth < 480);
      setNarrowFooter(window.innerWidth < 620);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Is the org able to actually take money yet? The share link goes live the
  // moment a program is created, but Arielle's rule is "never a payment-less
  // live page" — so on success we nudge the operator to connect Stripe FIRST
  // (the WOW), before they share. null = still loading, don't nudge yet.
  const [chargesEnabled, setChargesEnabled] = useState(null);
  useEffect(() => {
    if (!org?.id) return;
    let cancelled = false;
    (async () => {
      const { data, error: chargesErr } = await supabase
        .from("organizations")
        .select("stripe_charges_enabled")
        .eq("id", org.id)
        .maybeSingle();
      if (cancelled) return;
      // A FAILED read is not "no Stripe". This used to coerce both to false with
      // `!!data?.…`, which was survivable while the value only chose between two
      // nudges — it is not now that it can withhold Create. A network blip must
      // not tell a connected operator to go connect Stripe. null = unknown, and
      // every consumer below treats unknown as "don't act".
      setChargesEnabled(chargesErr || !data ? null : !!data.stripe_charges_enabled);
    })();
    return () => { cancelled = true; };
  }, [org?.id]);

  // ONE answer to "can this org be paid", used by every consumer on this screen.
  // The fetch above is the fresher value (it re-reads after a Connect
  // round-trip); until it lands, or if it failed, the org row AdminLayout
  // already loaded still knows. Deriving it once matters: making the fetch
  // return null on failure fixed the publish gate but would have inverted the
  // SUCCESS screen, which reads `=== false` — an unknown would have flipped it
  // from "almost live, connect Stripe" to "your program is live" with the share
  // panel open. Different answers to the same question on one screen, and the
  // fail-open one sitting on the money surface.
  const chargesResolved = chargesEnabled ?? org?.stripe_charges_enabled ?? null;

  // Locations the operator has set up (Programs -> Locations). One location
  // auto-selects (no need to pick when there's only one); 2+ shows a picker;
  // none means they must add one before this class can be created -- location
  // is REQUIRED, so an empty list is a blocker to clear, not a valid answer.
  const [locations, setLocations] = useState([]);
  // Whether that list could be READ at all. Kept apart from `locations.length`
  // because "you have none" and "we could not find out" are different facts,
  // and we say the first one out loud to the operator.
  const [locationsFailed, setLocationsFailed] = useState(false);
  const [locationId, setLocationId] = useState("");
  // A room number belongs to ONE building, so switching venue must not keep it.
  // Without this: pick Ainsworth, type "Room 12", realise it is the wrong school,
  // switch to Downtown Studio — the field stays filled and the class saves with a
  // room number from a different site, which then prints on the instructor's roster
  // email and sends them to the wrong door. An effect rather than a handler on the
  // select, because locationId is written in THREE places (the select, the inline
  // add-a-site, and the reset after a create) and a guard covering one of them is
  // the bug this codebase keeps re-learning.
  //
  // MUST live below the useState for locationId. It was first written up beside the
  // `room` state ~100 lines earlier, where `locationId` is still in the temporal
  // dead zone: the dependency array is evaluated during render, so the component
  // threw "Cannot access 'P' before initialization" and the whole builder rendered
  // as a BLANK PAGE. npm run build and the unit tests both passed - it is a runtime
  // error only, caught by loading the real page.
  useEffect(() => { setRoom(""); }, [locationId]);
  // Does this org already have programs? Decides whether the first-class
  // questions are appropriate. null = not counted yet (never assume either way).
  const [programCount, setProgramCount] = useState(null);
  // The count could not be established at all (network rejection). Kept separate
  // from the count itself so the failure does not have to masquerade as a value.
  const [countFailed, setCountFailed] = useState(false);
  // Whether the Google address lookup could actually start. Drives honest copy
  // under the field instead of a box that silently does nothing.
  const [lookupDown, setLookupDown] = useState(false);
  useEffect(() => {
    if (!org?.id) return;
    let cancelled = false;
    (async () => {
      // Re-arm for this org: a failure recorded for a previous org.id must not
      // decide what this one sees.
      setCountFailed(false);
      setLocationsFailed(false);

      // The two reads get their own try blocks on purpose. Sharing one meant a
      // failure of EITHER was recorded as the same state, so a dead count made
      // the locations list look empty and vice versa -- and "empty" is a claim
      // we put in front of the operator ("No locations yet"), not just an
      // internal flag. Note both previously destructured only `data`/`count`
      // and dropped `error` on the floor: supabase-js RESOLVES query errors, so
      // an RLS denial or a bad column never reached the catch at all and simply
      // read as "this org has nothing".
      try {
        const { data, error: locErr } = await supabase
          .from("program_locations")
          // address comes back so the picker can SHOW where the class actually
          // is. Selecting only id+name is why an operator who had just looked
          // an address up could not see it again anywhere on this screen.
          // district_id comes back so we can warn when the chosen location has
          // no district — its class dates then never skip no-school days, and
          // locations made before save_site (20261119b), or by the import, can
          // have none. The
          // legacy free-text `district` comes back too: it still resolves
          // closures through the legacy calendar match, so a location carrying
          // one is NOT broken and must not be warned about.
          .select("id, name, address, district_id, district")
          .eq("organization_id", org.id)
          .order("name");
        if (cancelled) return;
        if (locErr) {
          setLocationsFailed(true);
        } else {
          const locs = data ?? [];
          setLocations(locs);
          if (locs.length === 1) setLocationId(locs[0].id);
        }
      } catch {
        if (!cancelled) setLocationsFailed(true);
      }

      try {
        const { count, error: cntErr } = await supabase
          .from("programs")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", org.id);
        if (cancelled) return;
        if (cntErr) setCountFailed(true);
        else setProgramCount(count ?? 0);
      } catch {
        // Query errors arrive as cntErr above; reaching here means a genuine
        // network rejection (offline, DNS, CORS). Either way the count is
        // unknown, and both must land on the same state.
        // Left alone this leaves programCount null forever, and countPending
        // renders a bare "Loading..." off null -- a spinner that never resolves
        // and never says why, the same dead-feature class as the address lookup.
        //
        // Fall FORWARD to the builder, not back to the questions. Falling back
        // to 0 would mean a transient blip re-asks an established org to "set up
        // your first class" -- precisely the complaint this count exists to fix,
        // and Riverbend has 3 live programs. Skipping the questions for a
        // genuinely new org is the cheaper mistake: onboarding_completed_at is
        // still unset, so they get asked on the next load.
        if (!cancelled) setCountFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [org?.id]);

  // Inline "add a location" so a new op can set their venue right here instead
  // of detouring to the Locations tab. Writes to program_locations, then selects
  // it. Load-bearing now that location is required: this is what makes the
  // requirement always satisfiable without leaving the form.
  const [addingLocation, setAddingLocation] = useState(false);
  const [newLocName, setNewLocName] = useState("");
  const [newLocAddress, setNewLocAddress] = useState("");
  const [savingLoc, setSavingLoc] = useState(false);
  const [locErr, setLocErr] = useState("");
  // "Is this at a school or another organization's site?" (Jessica 2026-11-19:
  // yes creates the school partner, name only). Asked here because every
  // self-serve provider's sites were being created with no partner and no
  // district: on prod, 10 of 10 since September. Starts ticked only for a
  // provider who told us they go out to sites.
  const [newLocAtPartner, setNewLocAtPartner] = useState(false);
  // District choice for the new site: "" untouched (refused), NO_DISTRICT,
  // NEW_DISTRICT, or a districts.id. Same picker values as every add form.
  const [newLocDistrict, setNewLocDistrict] = useState("");
  const [newLocDistrictName, setNewLocDistrictName] = useState("");
  // This screen never loaded districts; load them only when the add form opens.
  const [districts, setDistricts] = useState([]);
  const [districtsFailed, setDistrictsFailed] = useState(false);
  useEffect(() => {
    if (!addingLocation || !org?.id) return;
    let cancelled = false;
    setNewLocAtPartner(profile.venue_answer === "goes_to_sites");
    (async () => {
      const { data, error } = await supabase
        .from("districts")
        .select("id, name, district_type")
        .eq("organization_id", org.id)
        .order("name");
      if (cancelled) return;
      if (error) { setDistrictsFailed(true); setDistricts([]); }
      else { setDistrictsFailed(false); setDistricts(data ?? []); }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addingLocation, org?.id]);

  // Same gate the other location surfaces use: without a Maps key the widget
  // degrades to a plain input, so don't offer to fill in an address we can't find.
  const placesEnabled = !!import.meta.env.VITE_GOOGLE_MAPS_API_KEY;

  // Called when the operator picks a place from the dropdown. Fills the canonical
  // name and the address — but never clobbers an address they already typed
  // themselves (they may have pasted it before clicking the suggestion). Mirrors
  // applyPlace in LocationsList so the two screens behave identically.
  function applyPlace({ name, address }) {
    if (name) setNewLocName(name);
    setNewLocAddress((prev) => (prev && prev.trim() ? prev : (address || prev)));
  }

  async function saveNewLocation() {
    const nm = newLocName.trim();
    if (!nm || savingLoc) return;
    setSavingLoc(true);
    setLocErr("");
    try {
      // save_site (lib/saveSite.js): district, school partner and site in one
      // transaction - the same path as the Locations page and AddSchoolModal.
      // It returns the full row, so address and district_id are right for the
      // no-district warning straight away.
      const data = await saveSite(supabase, {
        organizationId: org.id,
        name: nm,
        address: newLocAddress,
        atPartner: newLocAtPartner,
        districtChoice: newLocDistrict,
        newDistrictName: newLocDistrictName,
      });
      setLocations((ls) => [...ls, { id: data.id, name: data.name, address: data.address, district_id: data.district_id ?? null, district: data.district ?? null }].sort((a, b) => a.name.localeCompare(b.name)));
      setLocationId(data.id);
      setAddingLocation(false);
      setNewLocName("");
      setNewLocAddress("");
      setNewLocDistrict("");
      setNewLocDistrictName("");
    } catch (e) {
      setLocErr(e?.message ?? "Couldn't save that location.");
    } finally {
      setSavingLoc(false);
    }
  }

  const typedCents = Math.round(parseFloat(price || "0") * 100);
  const spotsNum = parseInt(spots || "0", 10);
  const sessionsNum = parseInt(sessions || "0", 10);
  const typedValid = price !== "" && Number.isFinite(typedCents) && typedCents >= 0;

  // A CAMP ON A PRICE SCHEDULE (20261201a/20261202t). The schedule her rule
  // names for this kind of camp is applied by the database on insert anyway;
  // showing it here means the form says what will happen instead of asking
  // for a price that gets replaced. She can pick another schedule; "none" is
  // only offered when no rule claims the camp (the rule would re-apply it -
  // take it off on the camp afterwards). Full-tier businesses only, the same
  // gate as the schedules themselves. `org?.instructor_pay_model` directly:
  // isLean is declared further down (component TDZ).
  const scheduleTier = isCamp && org?.instructor_pay_model !== "enrops_platform";
  const autoSchedule = scheduleTier
    ? autoScheduleFor(priceSchedules, { term: effectiveTerm, class_days: campDays, start_time: startTime, end_time: endTime, first_session_date: startDate || null })
    : null;
  const appliedSchedule = !scheduleTier ? null
    : pickedScheduleId === "none" && !autoSchedule ? null
    : (priceSchedules.find((s) => s.id === pickedScheduleId) ?? autoSchedule);
  const scheduleFullCents = appliedSchedule?.steps?.[appliedSchedule.steps.length - 1]?.price_cents ?? null;
  // What the rest of the form reads: the schedule's full price when one
  // applies (the database sets the real step on insert), else the typed one.
  const priceCents = appliedSchedule ? scheduleFullCents : typedCents;
  const priceValid = appliedSchedule ? Number.isFinite(scheduleFullCents) : typedValid;

  // Warn (don't block) when the first class date falls on a different weekday
  // than the selected day — the derived sessions follow the date, not the day.
  const firstDateWeekday = startDate ? WEEKDAY_NAMES[new Date(`${startDate}T00:00:00`).getDay()] : null;
  const dayMismatch = !isOneOff && !!(day && firstDateWeekday && firstDateWeekday !== day);

  // A one-off workshop has no day-of-the-week to choose — it happens on a date,
  // and the day follows from it. programs.day_of_week is NOT NULL and the public
  // catalog matches on it, so it is derived rather than left empty.
  const effectiveDay = isOneOff ? firstDateWeekday : day;
  const usingGrades = audienceMode === "grades";
  // rangeBackwards, NOT a fourth hand-rolled copy. This file imported the shared
  // helper and then re-implemented it inline three times anyway - which is the exact
  // duplication grades.js exists to remove, reintroduced inside the change that
  // removed it. The four parsed *Num consts that fed these comparisons existed for
  // no other reason and are gone with them; the helper takes the raw form strings
  // and does the "" and K-is-zero handling itself.
  //
  // Only the pair that is actually on screen can be wrong. An age range left
  // backwards in a hidden field must not block a save that never writes it.
  //
  // One value, not a pair OR'd together: the two halves were mutually exclusive by
  // construction (each gated on the other's negation), so they could never both be
  // true and only existed to feed two message blocks that are now one. Same shape
  // and same name-in-spirit as audienceBackwardsInPanel in ProgramsCalendar, so the
  // two builders read alike.
  const audienceBackwards = usingGrades
    ? rangeBackwards(gradeMin, gradeMax)
    : rangeBackwards(ageMin, ageMax);

  // The row behind the current pick, so the field can show its address rather
  // than just the name the <option> already carries.
  const selectedLocation = locations.find((l) => l.id === locationId) ?? null;

  // Location is REQUIRED, not optional. Every program families can register for
  // happens somewhere, and "somewhere" is on the receipt, the reminder and the
  // parent's calendar. Optional meant the picker could sit empty with nothing to
  // pick and no explanation -- a dead end we would otherwise have to paper over
  // with a coaching tooltip. Requiring it deletes that state instead of
  // explaining it. Always satisfiable: "+ Add a location" is right here, so an
  // operator with none can create one without leaving this form.
  const valid =
    name.trim() !== "" && priceValid && spotsNum >= 1 && !audienceBackwards &&
    // A camp is placed by its dates and the days it runs, not by a weekday - and
    // its TIMES are required, unlike a class's. programs.start_time is nullable,
    // so this is a product rule rather than a column one, and it is deliberately
    // kept now that a camp writes to programs: a weekly class at a school has an
    // implied window (right after the bell), while a camp is a whole day a family
    // arranges childcare around. "9-3 or 9-12?" is the first thing they ask.
    // campDayLength is required for the same reason the times are, and it is
    // the one field here that is MONEY: it is the tenant_pay_rates cell every
    // day of this camp pays at. Deriving it from start/end times was considered
    // and rejected - a guess that is wrong is worse than a question, because it
    // is wrong silently and on a payroll line that looks plausible.
    (isCamp ? (!!startDate && campDays.length > 0 && !!startTime && !!endTime && !!campDayLength)
      : isOneOff ? !!startDate : !!day) && !!locationId;

  // Create PUBLISHES, so it carries the Stripe gate; Save as draft does not and
  // must stay fully available — "you can't publish yet" has to never mean "you
  // can't work". Every class this builder makes is runs_own_registration:false,
  // so the price and the org's two flags are the whole question. Reads the LIVE
  // price field, so typing a price into a free class arms the gate as you type,
  // rather than after a rejected save.
  const publishBlocked = publishBlockedByStripe(
    { ...org, stripe_charges_enabled: chargesResolved },
    { price_cents: priceValid ? priceCents : 0, runs_own_registration: false },
  );
  // A weekly class's start date is optional for a DRAFT, but Create publishes,
  // and a live class with no first date shows families no dates at all (the
  // database refuses it too - tg_programs_require_date_to_publish). Camps and
  // one-offs already require the date in `valid`, so this only bites a weekly
  // class.
  const needsDateToPublish = !startDate;
  const canPublish = valid && !needsDateToPublish;

  // ---- First-program onboarding ----------------------------------------
  //
  // Creating the first program IS the onboarding. Rather than a settings tour
  // nobody finishes, we ask three questions once, and each one changes the form
  // directly underneath it. Only ever shown to registration operators, and only
  // until they answer.
  const isLean = org?.instructor_pay_model === "enrops_platform";

  // Term-wide early bird and price tiers belong to organisations that run them
  // -- the same gate the Discounts card uses to decide whether to show its
  // early-bird section at all. A lean operator sent to a tier they have never
  // heard of, or told to "set one in Money > Discounts" where that section does
  // not exist, is being given a dead end.
  const [priceTier, setPriceTier] = useState("standard");
  const [earlyBirdOn, setEarlyBirdOn] = useState(true);
  const earlyBirdPreview = useEarlyBirdPreview({
    orgId: isLean ? null : org?.id,
    term: effectiveTerm,
    // null, not 0, while the box is empty or half-typed: 0 IS a price (a free
    // class) and the rule would answer 'free' about a class still being priced.
    priceCents: priceValid ? priceCents : null,
    // Saving as a draft is not a reason to withhold the early bird, so the rule
    // is asked about the publishable state.
    status: "open",
    // Every class this builder makes takes enrops checkout; the payload below
    // hardcodes the same false.
    runsOwnRegistration: false,
    priceTier,
    firstSessionDate: startDate || null,
  });

  // An org that already has programs is demonstrably not setting up its FIRST
  // class, whatever onboarding_completed_at says. That column only landed in
  // 20260725d, so every org created before it is NULL forever and was being
  // asked the first-class questions on every single visit to the builder --
  // Riverbend has 3 live programs and still got "Let's set up your first class".
  // programCount is null until counted, so we show neither screen prematurely.
  const needsOnboarding =
    isLean && !profile.onboarding_completed_at && programCount === 0;
  // Still counting. If the count FAILED we stop waiting and fall through to the
  // builder (programCount stays null, so needsOnboarding is false) rather than
  // holding the operator on a spinner we know will never resolve.
  const countPending =
    isLean && !profile.onboarding_completed_at && programCount === null && !countFailed;

  const [ansVenue, setAnsVenue] = useState(profile.venue_answer ?? "");
  const [ansCadence, setAnsCadence] = useState(profile.program_cadence ?? "");
  const [ansAgeMin, setAnsAgeMin] = useState(profile.default_age_min != null ? String(profile.default_age_min) : "");
  const [ansAgeMax, setAnsAgeMax] = useState(profile.default_age_max != null ? String(profile.default_age_max) : "");
  const [askSecondGuardian, setAskSecondGuardian] = useState(true);
  const [askPickup, setAskPickup] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileErr, setProfileErr] = useState("");
  // The operator hasn't touched the pickup toggle yet, so answering "we go to
  // schools" is still allowed to set it for them.
  const [pickupTouched, setPickupTouched] = useState(false);

  // Going out to other people's sites is what makes dismissal and pickup
  // questions matter: the child leaves from somewhere the operator doesn't
  // control. A studio where parents walk in the door doesn't need them, and
  // asking anyway is the kind of clutter that makes a form feel like paperwork.
  useEffect(() => {
    if (pickupTouched) return;
    setAskPickup(ansVenue === "goes_to_sites" || ansVenue === "both");
  }, [ansVenue, pickupTouched]);

  // Waivers already exist — provisioning seeds them. The operator has just never
  // been shown them, which is why "do we even have a waiver?" is a question we
  // get. Naming them here is the whole fix.
  const [waivers, setWaivers] = useState([]);
  const [openWaiverId, setOpenWaiverId] = useState(null);
  // The cancellation policy is shown in the SAME box as the waivers, so it is
  // loaded alongside them rather than by a card of its own.
  const { policy, failed: policyFailed, retry: retryPolicy } = useCancellationPolicy(org?.id);
  // Every program this builder creates is runs_own_registration: false, so the
  // org flag alone decides whether families meet the policy at checkout.
  const policyCopy = cancellationCopy({
    usesEnropsRegistration: org?.uses_enrops_registration,
  });
  const [extraQuestions, setExtraQuestions] = useState([]);
  const [showInherited, setShowInherited] = useState(false);
  // Loaded for every lean operator, not just first-run: the returning-operator
  // line below summarises these in place rather than sending anyone to Settings
  // mid-build.
  useEffect(() => {
    if (!org?.id || !isLean) return;
    let cancelled = false;
    (async () => {
      const [{ data: wv }, { data: qs }] = await Promise.all([
        supabase
          .from("waivers")
          .select("id, name, required, content")
          .eq("organization_id", org.id)
          .eq("active", true)
          // Required first, so the one families can DECLINE doesn't lead a list
          // headed "They sign". Same order the waiver manager uses.
          .order("required", { ascending: false })
          .order("created_at"),
        supabase
          .from("custom_reg_fields")
          .select("label")
          .eq("organization_id", org.id)
          .eq("is_active", true)
          .order("sort_order"),
      ]);
      if (cancelled) return;
      setWaivers(wv ?? []);
      setExtraQuestions((qs ?? []).map((q) => q.label).filter(Boolean));
    })();
    return () => { cancelled = true; };
  }, [org?.id, isLean]);

  // The setup question's own age range, same rule as the per-class one above, so it
  // gets the same helper. These two *Num consts stay - unlike the per-class pair they
  // are also what saveProfile WRITES to organizations.default_age_min/max.
  const ansAgeMinNum = ansAgeMin === "" ? null : parseInt(ansAgeMin, 10);
  const ansAgeMaxNum = ansAgeMax === "" ? null : parseInt(ansAgeMax, 10);
  const ansAgeBackwards = rangeBackwards(ansAgeMin, ansAgeMax);
  const profileValid = !!ansVenue && !!ansCadence && !ansAgeBackwards;

  async function saveProfile() {
    if (!profileValid || savingProfile) return;
    setSavingProfile(true);
    setProfileErr("");
    try {
      const patch = {
        venue_answer: ansVenue,
        program_cadence: ansCadence,
        default_age_min: ansAgeMinNum,
        default_age_max: ansAgeMaxNum,
        onboarding_completed_at: new Date().toISOString(),
      };
      const { error } = await supabase.from("organizations").update(patch).eq("id", org.id);
      if (error) throw error;

      // The standard questions they just confirmed. Same upsert shape the
      // registration-questions page uses (conflict on organization_id,field_key),
      // so the two surfaces can't fight over the same row.
      const standard = [
        { key: "guardian_secondary", label: "Second parent or guardian", on: askSecondGuardian, required: false, sort: 0 },
        { key: "dismissal_method", label: "How does your child leave?", on: askPickup, required: true, sort: 1 },
        { key: "authorized_pickup", label: "Besides the parent(s) listed in registration, who else is allowed to pick up your child?", on: askPickup, required: true, sort: 2 },
      ];
      for (const f of standard) {
        if (f.on) {
          const { error: e } = await supabase.from("custom_reg_fields").upsert({
            organization_id: org.id,
            standard_key: f.key,
            field_key: `std_${f.key}`,
            label: f.label,
            field_type: "standard",
            is_required: f.required,
            is_active: true,
            applies_to: "all",
            sort_order: f.sort,
          }, { onConflict: "organization_id,field_key" });
          if (e) throw e;
        } else {
          // Off means off, including for the row provisioning seeded. Update by
          // the same key we would have inserted, so this works whether or not a
          // row exists.
          const { error: e } = await supabase
            .from("custom_reg_fields")
            .update({ is_active: false })
            .eq("organization_id", org.id)
            .eq("field_key", `std_${f.key}`);
          if (e) throw e;
        }
      }

      setProfile((p) => ({ ...p, ...patch }));
      // Correct the shell's copy too, so the card doesn't come back.
      setOrg?.((o) => (o ? { ...o, ...patch } : o));
      // Answering swaps the questions for the (longer) builder form in place, so
      // the browser keeps whatever scroll offset the questions left behind and
      // drops the operator into the MIDDLE of a form they have not seen the top
      // of. Put them at the start of it.
      if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "auto" });
    } catch (e) {
      setProfileErr(e?.message ?? "Couldn't save that. Please try again.");
    } finally {
      setSavingProfile(false);
    }
  }

  // Upload the photo to org-assets. Mirrors BrandLogoSettings' logo/banner
  // upload exactly: the <org id>/ path prefix is what satisfies the bucket's
  // org_assets_org_admin_insert RLS policy. iPhone HEIC is converted first
  // (heic2any lazy-loads, so it costs nothing unless a HEIC is actually picked)
  // — operators building on a phone is the common case for this field.
  async function handlePhotoPick(file) {
    if (!file) return;
    setPhotoErr("");
    // Friendly pre-checks so the operator never sees a raw storage error.
    // 2 MB is the bucket's own limit; check BEFORE the round trip.
    setUploadingPhoto(true); // resizing happens before the network call, but it
                             // is the same wait from the operator's side
    const safe = await (async () => {
      try {
        // HEIC first (iPhone default), then shrink. Phone photos are routinely
        // 3-5 MB and far larger than anything we render, so without this the
        // 2 MB bucket cap rejects most of a camera roll and asks the operator
        // to go and resize a photo by hand.
        const browserSafe = await ensureBrowserSafeImage(file);
        return await downscaleImage(browserSafe);
      } catch {
        return file; // conversion failed — fall through to the checks below
      }
    })();
    if (!["image/jpeg", "image/png", "image/webp"].includes(safe.type)) {
      setUploadingPhoto(false);
      setPhotoErr("That file type isn't supported. Try a JPG, PNG, or WEBP.");
      return;
    }
    // Should now be unreachable for ordinary photos — kept as a real backstop
    // for the cases downscaling bails on (canvas blocked, decode failure).
    if (safe.size > 2 * 1024 * 1024) {
      setUploadingPhoto(false);
      setPhotoErr("We couldn't shrink that one enough. Try a different photo.");
      return;
    }
    // already true from the resize step above
    try {
      const path = `${org.id}/program-photos/${Date.now()}.${extensionFor(safe)}`;
      const { error: upErr } = await supabase.storage
        .from("org-assets")
        .upload(path, safe, { contentType: safe.type, upsert: false });
      if (upErr) throw upErr;
      const { data: pub } = supabase.storage.from("org-assets").getPublicUrl(path);
      if (!pub?.publicUrl) throw new Error("Couldn't get the image URL.");
      setPhotoUrl(pub.publicUrl);
    } catch (e) {
      setPhotoErr(e?.message ?? "Couldn't upload that photo.");
    } finally {
      setUploadingPhoto(false);
    }
  }

  // asDraft: save it privately instead of publishing. Jeff runs two districts
  // through Facilitron and needs enrops to work out the session dates so he can
  // copy them across BEFORE the class goes live — ~25 times a term. Everything
  // downstream already supports it (the registration page filters status='open',
  // and derive_program_session_dates does NOT care about status: verified on a
  // real draft, which returned all 8 dates), so the only gap was this builder
  // publishing the instant you hit Create.
  async function handleCreate(asDraft = false) {
    if (!valid || submitting) return;
    // Backstop for the publishing path only. The Create button is replaced by a
    // Connect link when this is true, so getting here means a stale render — and
    // the DB trigger would reject it anyway. Drafts are never gated.
    if (!asDraft && publishBlocked) {
      setErr(`${PUBLISH_GATE_WHY} Save this as a draft instead, then connect Stripe.`);
      return null;
    }
    if (!asDraft && needsDateToPublish) {
      setErr(`${PUBLISH_NEEDS_DATE} Save as draft works without one.`);
      return null;
    }
    setSubmitting(true);
    // Which button is in flight, so only that one changes its label. Both share
    // `submitting` for the disabled state, which is correct — neither should be
    // pressable while the other is saving.
    setSubmittingAs(asDraft ? "draft" : "open");
    setErr("");
    try {
      const payload = {
        organization_id: org.id,
        // A weekly class or one-off is built for the term you are selling, so it
        // takes the org's active term and the operator never picks it. A CAMP is
        // built during the PREVIOUS term and belongs to the one its dates fall
        // in, so it carries the term chosen on the form. ONE expression, so the
        // saved row and the preview below cannot disagree about which term this
        // is - see effectiveTerm.
        term: effectiveTerm,
        curriculum: name.trim(), // NOT NULL display name; no curriculum record
        curriculum_id: null,
        // Optional; NULL (not "") so the catalog card's `short_description &&`
        // guard treats "not written" as absent rather than rendering an empty line.
        short_description: description.trim() || null,
        program_location_id: locationId || null,
        // Optional on purpose, and NULL when blank. Jessica's constraint: "we set up
        // programs and open for registration before actually knowing the classroom #
        // often" - she is still waiting on several schools and Facilitron - so this
        // must never gate creating a class. It is here for the operator who DOES
        // already know, so they are not made to come back for one field.
        // Per-program, distinct from the venue-level default on the location; the
        // roster email prefers this and falls back to that.
        room: room.trim() || null,
        day_of_week: effectiveDay,
        start_time: startTime ? toDbTime12h(startTime) : null,
        end_time: endTime ? toDbTime12h(endTime) : null,
        first_session_date: startDate || null,
        session_count: isOneOff ? 1 : (sessionsNum >= 1 ? sessionsNum : 1),
        max_capacity: spotsNum,
        // Grades OR ages, never both, and all five columns written EXPLICITLY from
        // ONE helper.
        //
        // CORRECTED 2026-08-20: this used to say "programs.grade_min/grade_max
        // default to 0 and 5 in the database, so an insert that merely omits them
        // stamps the row Grades K-5". That was the original reason and it is no
        // longer true — verified on BOTH environments, grade_min, grade_max and
        // age_format all default to NULL now. Left as prose it would have argued
        // the next person into re-adding a K-5 default "to match the database",
        // which is the exact stamp the classic wizard was just relieved of.
        //
        // Writing all five explicitly is STILL right, for a different and better
        // reason: age_format decides which pair is read, so a row that sets one
        // pair without clearing the other reads back as whichever the reader
        // happens to prefer. Omitting the unused pair is not the same as nulling it.
        //
        // The rule used to be written out here AND again in the Scheduled Programs
        // panel, in prose-matched but separately-maintained ternaries. Two copies of
        // "which pair do we write, and what goes in age_format" is how a row created
        // in one surface starts reading back differently in the other.
        ...audiencePatch(audienceMode, { gradeMin, gradeMax, ageMin, ageMax }),
        price_cents: priceCents,
        // Explicit, so a schedule she picked wins over her rule's; the
        // database follows it and sets the real price step on insert.
        ...(appliedSchedule ? { price_schedule_id: appliedSchedule.id } : {}),
        program_type: "standard",
        ...(isLean ? {} : {
          price_tier: priceTier || "standard",
          // Null when the term has no early bird, when its programs are on
          // different ones, or when the lookup failed -- in all three the insert
          // leaves the columns out and the class is created without one, which
          // is what a class created here already gets today.
          ...(appliedSchedule ? {} : earlyBirdPatch(earlyBirdPreview, earlyBirdOn, new Date(), org?.timezone || "UTC") ?? {}),
        }),
        photo_url: photoUrl || null, // optional; NULL renders the no-image card
        runs_own_registration: false, // native enrops checkout
        // Live the moment it's created, unless the operator chose Save as draft.
        // Same two values the classic wizard writes, so a class made in either
        // builder is the same kind of row.
        status: asDraft ? "draft" : "open",
      };
      // A CAMP IS A PROGRAM that runs on consecutive days. It used to be a row in
      // camp_sessions - the Squarespace-era shape, which never had to sell
      // anything - and the whole difference now is four fields on the SAME
      // payload, so a camp inherits the catalog, native checkout and the fee
      // engine, rosters, payroll, refund proration, the family emails and
      // instructor scheduling without any of it being written twice.
      //
      //   class_days     the days it meets; NULL on a weekly class
      //   schedule_mode  'range' - the count is DERIVED from the dates, not typed
      //   end_date       a camp stops at its last day; a closed day is not made up
      //   session_count  how many days it actually meets, from the date walk
      //
      // Those are enforced together by programs_class_days_need_range_mode and
      // programs_class_days_need_end_date, so a camp cannot be half-written.
      if (isCamp) {
        if (!startDate) throw new Error("A camp needs a first day.");
        if (!campDays.length) throw new Error("Pick at least one day the camp runs.");
        // Checked HERE as well as in `valid` above because this is the only
        // money field on the form. Without it every day of the camp would be
        // priced as after-school - a J2S lead paid $60 for a $160 full day,
        // with nothing to see on the Payroll screen.
        if (!CAMP_DAY_LENGTHS.some((t) => t.value === campDayLength)) {
          throw new Error("Say whether this camp is a half day or a full day.");
        }
        const campEnd = campEndDate || startDate;
        if (campEnd < startDate) throw new Error("The last day has to be on or after the first day.");

        // Ask the database the same question the saved camp will answer. This is
        // the RPC the Scheduled Programs editor already uses for range programs,
        // and it shares the camp branch with derive_program_session_dates, so the
        // count stored here cannot disagree with the dates families are shown.
        // Deriving it in JS would be a second spelling of the rule.
        const { data: campPreview, error: campPreviewErr } = await supabase.rpc(
          "preview_program_range_schedule",
          {
            p_organization_id: org.id,
            p_location_id: locationId,
            // The term the camp is being FILED under, not the one currently on
            // sale - the same value the insert below stamps, so the count the
            // preview returns is the count the saved camp derives.
            p_term: effectiveTerm,
            // A camp has no single weekday; its days are class_days. The function
            // only requires day_of_week on the weekly arm.
            p_day_of_week: null,
            p_start_date: startDate,
            p_end_date: campEnd,
            p_early_release_start_time: null,
            p_class_days: campDays,
          },
        );
        if (campPreviewErr) throw campPreviewErr;
        const campCount = Number(campPreview?.count ?? 0);
        const campFirst = campPreview?.first_session ?? null;
        // Reachable without a typo: pick Sat/Sun for a Mon-Fri week, or a window
        // the site is closed through. Say which knob is wrong rather than saving
        // a camp with no days, which session_count > 0 would reject as a raw
        // constraint error anyway.
        if (!campCount || !campFirst) {
          throw new Error("None of the days you picked fall between the first and last day. Check the dates and the days.");
        }
        // AND NOT *SOME* OF THEM EITHER. The guard above only fires when NO
        // chosen day lands in the window; a camp whose Thursday falls outside it
        // sailed through with count 3, then advertised "Mon-Thu" everywhere
        // class_days is read. Same check the editor makes, from the same
        // function, so create and edit cannot disagree about what a camp is
        // allowed to claim.
        const campMismatch = campDayMismatchMessage(campDays, campPreview?.dates);
        if (campMismatch) throw new Error(campMismatch);

        payload.class_days = campDays;
        payload.schedule_mode = "range";
        payload.end_date = campEnd;
        payload.session_count = campCount;
        // The camp's first ACTUAL meeting day, not the typed start: an operator
        // who types a Sunday for a Mon-Fri camp would otherwise store a
        // first_session_date that is not a day of the camp. Same rule the range
        // editor follows.
        payload.first_session_date = campFirst;
        // NOT NULL, and Title-Case like every other writer (the public catalog
        // matches it with `=`). A camp's is its FIRST day, the way a one-off
        // workshop derives its day from its date.
        payload.day_of_week = WEEKDAY_NAMES[new Date(`${campFirst}T00:00:00`).getDay()];
        // WHAT EACH DAY OF THIS CAMP PAYS. Written only on the camp arm, so a
        // weekly class keeps session_type NULL and keeps paying after_school
        // exactly as it did - the confirmation writers answer 'after_school'
        // for a non-camp without reading this column at all.
        payload.session_type = campDayLength;
      }

      const { data, error } = await supabase
        .from("programs")
        .insert(payload)
        .select("id")
        .single();
      if (error) throw error;
      // Advertising conversion — only for a class that actually went live. A
      // draft is private and takes no registrations, so counting it as a
      // customer-facing registration workflow would inflate the conversion the
      // pixel exists to measure. The classic wizard already skips it for the
      // same reason.
      if (!asDraft) pixelWorkflowCreated();
      setCreatedStatus(asDraft ? "draft" : "open");
      setCreatedId(data.id);
      recordBuildTiming(data.id);
      // This org now has one more program than it did at mount. Without this,
      // "Create another" brings the form back with programCount still 0 and the
      // strip greets a second program with "Your first program" - the exact
      // first-vs-repeat contrast the component exists to draw.
      //
      // AFTER recordBuildTiming on purpose. That call reads programCount from
      // this render's closure, so the order does not actually change was_first,
      // but keeping the read before the write means nobody has to prove that
      // again later.
      setProgramCount((c) => (typeof c === "number" ? c + 1 : c));
      // Returns the id so a caller can tell success from failure. The
      // save-then-connect button needs this: `createdId` is state, so reading it
      // straight after an await gives the STALE value from this render, and the
      // button would navigate to Stripe on a failed save — losing the form and
      // the error message with it.
      return data.id;
    } catch (e) {
      setErr(e?.message ?? String(e));
      return null;
    } finally {
      setSubmitting(false);
      setSubmittingAs(null);
    }
  }

  // Fire-and-forget. Deliberately NOT awaited and NOT inside the save's try
  // block: this is telemetry, and a failed metric write must never surface as an
  // error on a screen that is telling the operator their program is live. The
  // operator's next decision does not depend on it, which is the only reason a
  // quiet console warning is the right level here.
  function recordBuildTiming(programId) {
    // programCount is null when the count failed. was_first is NOT NULL, and a
    // guessed value would quietly corrupt the very split this table exists to
    // measure, so record nothing rather than something made up.
    // Belt AND braces. This is CALLED from inside the save's try block (the
    // program id it needs is scoped there), so anything that threw synchronously
    // out of here would be caught by that catch and shown to the operator as a
    // failed save - on a screen where the program was in fact created and is
    // live. They would retry and end up with a duplicate. A metric must never be
    // able to do that, so it swallows its own failures, including a rejected
    // promise as well as a returned error.
    try {
      if (programCount === null || programCount === undefined) return;
      const wasFirst = programCount === 0 && createdThisSessionRef.current === 0;
      createdThisSessionRef.current += 1;
      supabase
        .from("program_build_timings")
        .insert({
          organization_id: org.id,
          program_id: programId,
          was_first: wasFirst,
          started_at: startedAtRef.current,
          // The authoritative figure: start and finish read from the SAME
          // monotonic clock, so no amount of skew between this machine and the
          // server can make it nonsense or get the row rejected.
          elapsed_ms: Math.max(0, Math.round(nowMs() - startedMsRef.current)),
        })
        .then(({ error }) => {
          if (error) console.warn("[QuickProgramBuilder] build timing not recorded", error.message);
        })
        .catch((e) => console.warn("[QuickProgramBuilder] build timing not recorded", e?.message ?? e));
    } catch (e) {
      console.warn("[QuickProgramBuilder] build timing not recorded", e?.message ?? e);
    }
  }

  function resetForAnother() {
    // Restart the clock: the next class is a NEW build, and timing it from the
    // original page load is how the "every program after the first" number would
    // end up several minutes too big.
    startedAtRef.current = new Date().toISOString();
    startedMsRef.current = nowMs();
    setName("");
    // Must clear with the name: "add another class" that kept the previous
    // description would silently publish the wrong copy on the next class.
    setDescription("");
    setPrice("");
    setSpots("18");
    setDay("");
    setStartDate("");
    setSessions("8");
    setStartTime("");
    setEndTime("");
    setLocationId(locations.length === 1 ? locations[0].id : "");
    setPhotoUrl("");
    setPhotoErr("");
    setErr("");
    setCreatedId(null);
    // Reset with createdId so the next save starts from "publishing", not from
    // whatever the last one did.
    setCreatedStatus("open");
    // Back to the operator's usual ages rather than blank — the next class is
    // almost always for the same children.
    setAgeMin(profile.default_age_min != null ? String(profile.default_age_min) : "");
    setAgeMax(profile.default_age_max != null ? String(profile.default_age_max) : "");
    // Grades carry over for the same reason, and so does the grades-or-ages choice:
    // a provider who thinks in grades thinks in grades for the next class too, and
    // being asked to re-pick it 25 times is the kind of friction Jeff hit with the
    // term picker. There is no org-level default grade range to fall back to, so
    // the values themselves are simply kept as typed - and THAT is what the next
    // form's "did you change anything" question has to measure against.
    seededRef.current = { gradeMin, gradeMax };

    // Room is per-CLASS, so it must clear. Ages carry over because the next class is
    // usually for the same children; a room number never is, and a stale one would
    // send an instructor to the wrong door.
    //
    // NOT redundant with the `useEffect(..., [locationId])` that also clears it. For a
    // single-location org this reset sets locationId to the value it ALREADY holds, so
    // React bails out, the effect never fires, and "add another class" would carry the
    // previous class's room number. The effect covers switching venue; this covers
    // building the next class at the same venue. Deleting either one reopens a case.
    setRoom("");
    if (cadence !== "both") setMode(cadence === "one_off" ? "one_off" : "weekly");
  }

  // Leaving the form without creating anything.
  //
  // "Dirty" is measured against what the form SEEDS ITSELF WITH, not against
  // blank. Ages pre-fill from the org's usual range, spots and sessions have
  // defaults, and a single-location org gets its one location auto-selected - so
  // comparing to "" would make an untouched form report itself dirty and confirm
  // on every cancel, which trains the operator to click through the one prompt
  // that is supposed to protect them.
  const seededAgeMin = profile.default_age_min != null ? String(profile.default_age_min) : "";
  const seededAgeMax = profile.default_age_max != null ? String(profile.default_age_max) : "";
  const seededLocationId = locations.length === 1 ? locations[0].id : "";
  const seededMode = cadence === "one_off" ? "one_off" : "weekly";
  const formIsDirty =
    name.trim() !== "" ||
    description.trim() !== "" ||
    room.trim() !== "" ||
    price.trim() !== "" ||
    day !== "" ||
    startDate !== "" ||
    startTime !== "" ||
    endTime !== "" ||
    photoUrl !== "" ||
    locationId !== seededLocationId ||
    ageMin !== seededAgeMin ||
    ageMax !== seededAgeMax ||
    // Compared against what the form was LAST SEEDED WITH, not against "".
    // resetForAnother deliberately carries grades over to the next class, so a bare
    // `gradeMin !== ""` counted a carried value as fresh input: build one class with
    // Grades K-5, hit "create another", touch nothing, hit Cancel, and the form
    // claimed unsaved work. That is exactly the false prompt this seeded comparison
    // exists to prevent - the one that teaches an operator to click through the
    // dialog that is supposed to protect them.
    gradeMin !== seededRef.current.gradeMin ||
    gradeMax !== seededRef.current.gradeMax ||
    spots !== "18" ||
    sessions !== "8" ||
    mode !== seededMode ||
    // The inline "+ Add a site" sub-form. Its two inputs are the ONLY typed text on
    // this screen that lives outside the program fields, and an operator with no
    // locations yet types a venue name and a full street address into them before
    // anything else exists. Leaving them out meant Cancel threw that away in
    // silence, because every program field was still untouched.
    newLocName.trim() !== "" ||
    newLocAddress.trim() !== "" ||
    newLocDistrictName.trim() !== "";

  function handleCancel() {
    if (formIsDirty) {
      // Claims only the CLASS. The first draft said "nothing has been created yet",
      // which is false the moment an operator uses "+ Add a site" inline: that
      // inserts a real program_locations row before this form is ever submitted, and
      // it correctly survives the cancel. A message must not assert more than it
      // knows.
      const ok = window.confirm(
        "Leave without creating this class? The details you've typed will be lost.",
      );
      if (!ok) return;
    }
    navigate("/admin/programs");
  }

  // Guard: outlet not ready yet.
  if (!org) {
    return <div style={{ padding: 40, color: MUTED, textAlign: "center" }}>Loading…</div>;
  }

  // Still counting this org's programs. Showing either screen now risks flashing
  // the wrong one and yanking the page out from under whoever is reading it.
  if (countPending && !createdId) {
    return <div style={{ padding: 40, color: MUTED, textAlign: "center" }}>Loading…</div>;
  }

  // ---- First-program onboarding: three questions, asked once ----
  if (needsOnboarding && !createdId) {
    return (
      <div style={{ maxWidth: 560, margin: "0 auto", padding: "24px 16px" }}>
        <div style={{ fontSize: 22, fontWeight: 700, color: INK, marginBottom: 6 }}>
          Let&rsquo;s set up your first class
        </div>
        <p style={{ color: MUTED, fontSize: 14, lineHeight: 1.6, margin: "0 0 24px" }}>
          Three quick questions, so we can set things up the way you actually run
          them. You can change any of this later.
        </p>

        <div style={{ display: "grid", gap: 22 }}>
          <ChoiceQuestion
            label="Where do your classes happen?"
            value={ansVenue}
            onChange={setAnsVenue}
            options={[
              { value: "own_space", label: "At our own space", help: "A studio, gym, or center you run" },
              { value: "goes_to_sites", label: "We go out to schools or other sites", help: "You teach at someone else's place" },
              { value: "both", label: "A bit of both" },
            ]}
          />

          <ChoiceQuestion
            label="How do your classes usually run?"
            value={ansCadence}
            onChange={setAnsCadence}
            options={[
              { value: "weekly_term", label: "A weekly series", help: "Same day each week, over several weeks" },
              { value: "one_off", label: "One-off workshops", help: "A single day or session" },
              { value: "both", label: "A bit of both" },
            ]}
          />

          <div>
            <div style={{ ...labelStyle, fontSize: 14, marginBottom: 8 }}>What ages do you teach?</div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, color: MUTED }}>Ages</span>
              <input
                style={{ ...inputStyle, width: 84 }}
                value={ansAgeMin}
                onChange={(e) => setAnsAgeMin(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
                inputMode="numeric"
                placeholder="5"
                aria-label="Youngest age"
              />
              <span style={{ fontSize: 14, color: MUTED }}>to</span>
              <input
                style={{ ...inputStyle, width: 84 }}
                value={ansAgeMax}
                onChange={(e) => setAnsAgeMax(e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
                inputMode="numeric"
                placeholder="12"
                aria-label="Oldest age"
              />
            </div>
            <div style={helpStyle}>
              Families see this on your class page. Leave blank if it varies.
            </div>
            {/* Same sentence this rule uses everywhere else. This setup question is
                always about ages, so the mode is fixed. */}
            {ansAgeBackwards && (
              <div style={{ color: "#b53737", fontSize: 12, marginTop: 6 }}>
                {rangeBackwardsMessage("ages")}
              </div>
            )}
          </div>

          {/* Already done for them. Shown, not asked — an operator who has never
              seen their own waiver assumes they don't have one. */}
          <div style={{ border: `1px solid ${RULE}`, borderRadius: 10, padding: "14px 16px", background: "#FBFBFB" }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: INK, marginBottom: 8 }}>
              Already set up for you
            </div>
            <p style={{ fontSize: 13, color: MUTED, lineHeight: 1.55, margin: "0 0 10px" }}>
              Your registration form asks each family for the child&rsquo;s name and
              birth date, allergies and medical notes, an emergency contact, and
              the parent&rsquo;s contact details.
            </p>

            <CheckRow
              checked={askSecondGuardian}
              onChange={setAskSecondGuardian}
              label="Also ask for a second parent or guardian"
            />
            <CheckRow
              checked={askPickup}
              onChange={(v) => { setPickupTouched(true); setAskPickup(v); }}
              label="Ask how each child leaves, and who else can pick them up"
            />
            {askPickup && (ansVenue === "goes_to_sites" || ansVenue === "both") && !pickupTouched && (
              <div style={{ fontSize: 12, color: MUTED, margin: "2px 0 8px 26px", lineHeight: 1.5 }}>
                Turned on because you teach at other people&rsquo;s sites, where
                knowing who collects a child matters. Untick it if you don&rsquo;t need it.
              </div>
            )}

            {/* ONE box for everything families see. The cancellation policy used
                to sit in its own bordered block underneath, which still read as
                a separate announcement bolted beneath the waivers - from the
                operator's side it is one question, so it is one box, and the
                policy is named and bolded exactly like the waivers because it
                is the same kind of thing (Jessica, 2026-07-30).

                Every program this builder creates sets
                runs_own_registration: false, so the org flag alone decides the
                wording. Nothing here navigates: sending someone to the editor
                mid-build drops them out of a half-filled class with no way
                back. */}
            {(waivers.length > 0 || policy || policyFailed) && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px solid ${RULE}` }}>
                {/* Guarded, not just handed the arrays: with no waivers AND a
                    policy that failed to load there is nothing to name, and an
                    unguarded sentence renders the orphan word "Families." */}
                {(waivers.length > 0 || policy) && (
                  <div style={{ fontSize: 13, color: INK, lineHeight: 1.6 }}>
                    <FamiliesSeeSentence
                      waivers={waivers}
                      policy={policy}
                      policyCopy={policyCopy}
                    />
                  </div>
                )}
                {policy && (
                  <div style={{ fontSize: 12.5, color: MUTED, marginTop: 4, lineHeight: 1.5 }}>
                    {cancellationAuthorship(policy)}
                  </div>
                )}
                {policyFailed && (
                  <div style={{ marginTop: 4 }}>
                    <CancellationPolicyLoadError onRetry={retryPolicy} />
                  </div>
                )}
                {(waivers.length > 0 || policy) && (
                  <button
                    type="button"
                    onClick={() => setOpenWaiverId((id) => (id === "all" ? null : "all"))}
                    aria-expanded={openWaiverId === "all"}
                    style={{ marginTop: 6, background: "none", border: "none", color: BRIGHT, fontSize: 13, fontWeight: 600, cursor: "pointer", padding: 0, textDecoration: "underline" }}
                  >
                    {openWaiverId === "all" ? "Hide the wording" : "Read the wording"}
                  </button>
                )}
                {openWaiverId === "all" && (
                  <div style={{ marginTop: 10, display: "grid", gap: 10 }}>
                    {waivers.map((w) => (
                      <div key={w.id}>
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: INK, marginBottom: 4 }}>
                          {w.name}{w.required === false ? " (families can decline this one)" : ""}
                        </div>
                        {/* Business name drawn bold inside the wording, so a
                            page of boilerplate reads at a glance as already
                            personalised rather than a generic template. */}
                        <div style={{ maxHeight: 160, overflowY: "auto", border: `1px solid ${RULE}`, borderRadius: 8, background: "#fff", padding: 10, fontSize: 12, color: MUTED, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>
                          <WaiverOrgName content={w.content} orgName={org?.name} />
                        </div>
                      </div>
                    ))}
                    {policy && (
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: INK, marginBottom: 4 }}>
                          {CANCELLATION_POLICY_LABEL}
                        </div>
                        <CancellationPolicyBody policy={policy} orgName={org?.name} />
                      </div>
                    )}
                  </div>
                )}
                {/* Prominent, not muted grey: "can I change this?" is the
                    question this whole box provokes, and it was previously
                    answered twice in 12px grey - once here and once more inside
                    the expander. Said ONCE, in the operator's own colour. */}
                <div style={{ marginTop: 10, fontSize: 12.5, color: INK, fontWeight: 600, lineHeight: 1.5 }}>
                  You can change any of this any time in Settings, under Waivers &amp; policies.
                </div>
              </div>
            )}

            {org.email && (
              <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px solid ${RULE}`, fontSize: 13, color: INK, lineHeight: 1.6 }}>
                When a family replies to one of your emails, it goes to{" "}
                <strong style={{ wordBreak: "break-all" }}>{org.email}</strong>.
                {/* Deliberately not a link. Everything on this screen has to
                    keep them on this screen; changing the address is a Settings
                    job they can do any time, and saying where it lives is
                    enough. */}
                <span style={{ color: MUTED }}> You can change that later in Settings.</span>
              </div>
            )}
          </div>

          {profileErr && (
            <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#b53737", borderRadius: 8, padding: "10px 12px", fontSize: 13 }}>
              {profileErr}
            </div>
          )}

          {/* Same trap as the form below it: one button, and it was the only way
              off the screen. Nothing here is saved until "Next", so leaving costs
              nothing and the questions come back next time.

              Ordered in the DOM for the same reason as the footer below: CSS
              `order` repaints without moving keyboard focus, so the tab order
              would disagree with what is on screen. */}
          {(() => {
            const nextButton = (
              <button
                onClick={saveProfile}
                disabled={!profileValid || savingProfile}
                style={{ ...primaryBtn, flex: 1, opacity: !profileValid || savingProfile ? 0.55 : 1, cursor: !profileValid || savingProfile ? "not-allowed" : "pointer" }}
              >
                {savingProfile ? "Saving…" : "Next: build my first class →"}
              </button>
            );
            const notNowButton = (
              <button
                type="button"
                onClick={() => navigate("/admin/programs")}
                disabled={savingProfile}
                style={{ ...secondaryBtn, flex: narrow ? 1 : "0 0 auto", opacity: savingProfile ? 0.55 : 1, cursor: savingProfile ? "not-allowed" : "pointer" }}
              >
                Not now
              </button>
            );
            return (
              <div style={{ display: "flex", flexDirection: narrow ? "column" : "row", gap: 10, alignItems: "stretch" }}>
                {narrow ? <>{nextButton}{notNowButton}</> : <>{notNowButton}{nextButton}</>}
              </div>
            );
          })()}
        </div>
      </div>
    );
  }

  // ---- Success: program is live, hand over the shareable link ----
  if (createdId && createdStatus === "draft") {
    // A draft is private: no "live", no Stripe step, no share link (the public
    // catalog filters status='open', so there is nothing to share and offering
    // it would be a link that goes nowhere). Wording mirrors the classic
    // wizard's draft screen so the two builders say the same thing.
    return (
      <div style={{ maxWidth: 560, margin: "0 auto", padding: "24px 16px" }}>
        <div style={{ fontSize: 22, fontWeight: 700, color: INK, marginBottom: 8 }}>
          Saved as a draft.
        </div>
        {/* VERBATIM from the classic wizard's draft screen (ProgramWizardNew.jsx
            :1409), which makes the "mirrors the classic wizard" claim above
            actually true rather than aspirational.
            Two things it deliberately does NOT say, both of which an earlier
            version of this sentence got wrong:
            - It does not promise the class dates are worked out. A weekly draft
              only requires a day of the week (see `valid`), so a draft can exist
              with no first session date and therefore no dates at all.
            - It does not mention a public registration page. Two prod orgs
              (Mrs. Richelle, Shoreview Chess) run uses_enrops_registration=false
              and have none, which is why the intro and footer on this screen are
              branched. This wording needs no branch because it is true for
              everyone. */}
        <p style={{ color: MUTED, fontSize: 14, lineHeight: 1.6, margin: "0 0 20px" }}>
          Only you can see it for now. When you&rsquo;re ready, publish it from your
          program list.
        </p>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
          {/* Same two labels and the same styling as the live success screen
              below — one builder should not name its own exits two ways. */}
          <button onClick={resetForAnother} style={primaryBtn}>Create another</button>
          <button
            onClick={() => navigate("/admin/programs")}
            style={{ ...primaryBtn, background: "#fff", color: BRIGHT, border: `1px solid ${RULE}` }}
          >
            Back to programs
          </button>
        </div>
      </div>
    );
  }

  if (createdId) {
    // Arielle's rule: never a payment-less live page. If Stripe isn't connected
    // yet, lead with that step (the WOW) and dim the share link until it is.
    const notConnected = chargesResolved === false;
    return (
      <div style={{ maxWidth: 560, margin: "0 auto", padding: "24px 16px" }}>
        {/* Honest state: with Stripe not connected the page exists but can't take
            money, so "live" overstates it — and it directly contradicted the
            "One step left: connect Stripe" panel right below. Say "almost live"
            until charges are enabled. `notConnected` is only true when we KNOW
            charges are off (=== false), so an unresolved check never downgrades
            the wording for an operator who is actually connected. */}
        <div style={{ fontSize: 22, fontWeight: 700, color: INK, marginBottom: 8 }}>
          {notConnected
            ? `Your ${isCamp ? "camp" : "program"} is almost live.`
            // A CAMP IS LIVE IMMEDIATELY whatever term it carries, so the
            // out-of-term heading is for classes only. "Live" would otherwise
            // contradict the line underneath, which tells a class's operator
            // families cannot see it until that term opens.
            : !isCamp && effectiveTerm && !classOnSale
              ? `Saved to ${formatTermLabel(effectiveTerm)}.`
              : `Your ${isCamp ? "camp" : "program"} is live.`}
        </div>

        {/* WHICH STEP IS CURRENT DEPENDS ON STRIPE, since the publish gate
            reordered the strip to Enter -> Connect Stripe -> Publish.
            A flat 3 was right under the old order, where Stripe was last. Under
            the new one it marks step 2 — Connect Stripe — as DONE with a tick,
            which is a green light on the single thing the operator has not done.
            Reachable: a FREE class is exempt from the gate, so it can go live
            while charges are off, and this is the screen it lands on.
            So when Stripe is still missing, Connect Stripe IS the current step.
            Publish then renders as upcoming even though this class published —
            imperfect, because one cursor cannot say "3 done, 2 not" — but it
            points at the real next action instead of falsely clearing it.
            The old version threaded notConnected through the first-program branch
            only and hardcoded 3 for everyone else, which ticked BOTH pips and
            said "it's live" directly above "One step left: connect Stripe". */}
        {isLean && (
          <ProgramSteps
            count={programCount}
            chargesEnabled={chargesResolved}
            current={notConnected ? 2 : 3}
          />
        )}

        {notConnected ? (
          <>
            <div style={{ background: "#EEEDFE", border: "1px solid #CECBF6", borderRadius: 12, padding: "16px 18px", marginBottom: 20 }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: "#26215C", marginBottom: 4 }}>
                One step left: connect Stripe to get paid
              </div>
              <p style={{ fontSize: 13.5, color: "#3C3489", lineHeight: 1.55, margin: "0 0 12px" }}>
                {/* Was "land straight in your bank account… takes about 5 minutes".
                    Two problems, both fixed 2026-07-31: money settles in the
                    operator's own Stripe account and Stripe pays out to the bank
                    on its own schedule, so "straight in your bank" promised a
                    timeline we don't control; and the duration disagreed with the
                    MEASURED figure on the Payments screen (48s for an operator
                    who already has Stripe). One task quoted two different times
                    on two screens. */}
                Connect Stripe so families&rsquo; payments go straight into your own account. {STRIPE_CONNECT_ESTIMATE_SENTENCE} &mdash; then share your link.
              </p>
              <button onClick={() => navigate("/admin/finances")} style={primaryBtn}>
                Connect Stripe →
              </button>
            </div>
          </>
        ) : (
          <p style={{ color: MUTED, fontSize: 14, lineHeight: 1.6, margin: "0 0 20px" }}>
            {/* A CAMP IS NEVER WAITING FOR A TERM. It shows on the Camps tab the
                moment it is published and drops off after its last day, so the
                out-of-term wording below is for CLASSES only - saying it about a
                camp would tell the operator to sit on a link that already
                works. */}
            {!isCamp && effectiveTerm && !classOnSale && org.classes_follow_dates === true ? (
              <>
                Saved to {formatTermLabel(effectiveTerm)}. Families see classes up
                to a year ahead, so they&apos;ll see this one once it&apos;s within
                a year of starting.
              </>
            ) : !isCamp && effectiveTerm && !classOnSale ? (
              <>
                Saved to {formatTermLabel(effectiveTerm)}. Your registration page is
                showing {formatTermLabel(org.active_registration_term)} right now, so
                families will see this when you open{" "}
                {formatTermLabel(effectiveTerm)} for registration.
              </>
            ) : isCamp ? (
              <>
                Families can register now — camps show on your registration page as
                soon as they're published, whatever term is open, and come off it
                after the camp's last day.
              </>
            ) : (
              <>
                Families can register now. Share the link below — you'll see sign-ups
                show up as they come in.
              </>
            )}
          </p>
        )}

        {/* No share panel until Stripe is connected.
            It used to render dimmed to 60% with "share it once you're set up",
            which is a control that looks disabled but isn't - the panel still
            opened, and its dropdown landed on top of the buttons below it,
            which is the mess Jessica photographed. A greyed-out control also
            still reads as a feature you have.
            Consistent with the Programs page, which withholds the same three
            controls for the same reason: a link that can't take money is worth
            nothing until it can. */}
        {/* THE PRICE TO ADVERTISE, said at the moment they are handed a link
            to share. Money layer section 4's onboarding row: "Advertise the
            price families pay, shown under your price."
            It belongs HERE rather than in a checklist somewhere: this is the
            one screen where an operator is about to copy something into a
            flyer, a newsletter or a text, and those are precisely the surfaces
            enrops cannot correct afterwards. Repeats the figure from under the
            price field on purpose - the two moments are minutes and several
            screens apart. */}
        {!notConnected && (
          <FamiliesPayNote
            priceCents={priceValid ? priceCents : null}
            feeConfig={feeConfig}
            style={{ marginBottom: 16, color: INK }}
          />
        )}
        {!notConnected && (
          <div style={{ marginBottom: 24 }}>
            <ShareProgram
              slug={org.slug}
              activeTerm={org.active_registration_term}
              align="left"
              program={{
                id: createdId,
                curriculum: name.trim(),
                status: "open",
                // The term it was actually filed under. ShareProgram compares
                // this against activeTerm to decide whether the link is live, so
                // handing it the active term would claim a WI27 class is on sale
                // during FA26.
                term: effectiveTerm,
                // A camp is not served by term, so ShareProgram must be able to
                // TELL it is one - this object is synthetic, and without
                // class_days every camp link would be withheld as "not open to
                // families yet" when in fact the catalog shows it immediately.
                class_days: isCamp ? campDays : null,
                runs_own_registration: false,
              }}
            />
          </div>
        )}

        {/* Where an operator learns their logo exists. Deliberately in BOTH
            states, not just the connected one: the not-connected branch has no
            share panel, so hanging this off the panel would mean the operator
            who most needs setup help never sees it. Kept to one quiet line so it
            never competes with "One step left: connect Stripe" above. */}
        <p style={{ fontSize: 13, color: MUTED, lineHeight: 1.55, margin: "0 0 20px" }}>
          Want your own logo on the page families see?{" "}
          <button
            type="button"
            onClick={() => navigate("/admin/branding")}
            style={{
              background: "none", border: "none", padding: 0, font: "inherit",
              color: BRIGHT, fontWeight: 600, cursor: "pointer", textDecoration: "underline",
            }}
          >
            Add it in Settings
          </button>{" "}
          any time.
        </p>

        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <button onClick={resetForAnother} style={primaryBtn}>
            Create another
          </button>
          <button
            onClick={() => navigate("/admin/programs")}
            style={{ ...primaryBtn, background: "#fff", color: BRIGHT, border: `1px solid ${RULE}` }}
          >
            Back to programs
          </button>
        </div>
      </div>
    );
  }

  // ---- The lean form ----

  // Held as elements so the two footer orders (Cancel|Create on a wide screen,
  // Create above Cancel on a phone) can be emitted in real DOM order without
  // writing the markup twice. See the note at the footer for why CSS `order`
  // was the wrong tool.
  // Stripe not connected and this class would take money: Create becomes the
  // step that unblocks it. Replaced, not disabled — a dimmed button is a dead
  // end, and this one has somewhere to send them. Save as draft sits right
  // beside it, untouched, which is the whole reason the gate is humane.
  //
  // SAVES BEFORE IT NAVIGATES. This is bug B1: Jeff filled in a program, was
  // handed off to Stripe, came back and the form was empty. That was fixed by
  // the builder never redirecting anywhere — and this gate reintroduced a
  // redirect, so it reintroduced the data loss until this. Persist the draft
  // first, then leave; the operator returns from Stripe to a saved class.
  //
  // Disabled on `!valid` for the same reason Create and Save as draft are: with
  // a required field missing there is no row to write, and navigating anyway
  // would throw away what they HAD typed. Better to keep them here with the
  // field flagged than to lose it politely.
  const createButton = publishBlocked ? (
    <button
      type="button"
      onClick={async () => {
        // Only leave if the draft actually landed. On failure handleCreate has
        // already surfaced the error above the buttons, and staying put is what
        // keeps the operator's typing.
        const savedId = await handleCreate(true);
        if (savedId) navigate(STRIPE_CONNECT_ROUTE);
      }}
      disabled={!valid || submitting}
      style={{
        ...primaryBtn, flex: 1, background: "#FDF6E3", color: "#8a5a00",
        border: "1px solid #F0D48A",
        opacity: !valid || submitting ? 0.55 : 1,
        cursor: !valid || submitting ? "not-allowed" : "pointer",
      }}
      title={`${PUBLISH_GATE_WHY} We'll save this class as a draft first, so nothing you've typed is lost.`}
    >
      {submittingAs === "draft" ? "Saving…" : `${PUBLISH_GATE_CTA_SAVE} →`}
    </button>
  ) : (
    <button
      // MUST be wrapped: passing handleCreate directly hands React's click event
      // in as `asDraft`, and a SyntheticEvent is truthy — every Create would
      // have silently saved a draft.
      onClick={() => handleCreate(false)}
      disabled={!canPublish || submitting}
      title={valid && needsDateToPublish ? `${PUBLISH_NEEDS_DATE} Save as draft works without one.` : undefined}
      style={{ ...primaryBtn, flex: 1, opacity: !canPublish || submitting ? 0.55 : 1, cursor: !canPublish || submitting ? "not-allowed" : "pointer" }}
    >
      {/* `submitting` is shared with the draft button, so this said "Creating…"
          while the operator was saving a draft — the publish control announcing
          it was publishing, on the one action here that cannot be undone. Keyed
          on which button is IN FLIGHT (createdStatus is only set after the insert
          resolves, so it is still "open" while a draft is saving). */}
      {submittingAs === "open" ? "Creating…" : "Create program & get link"}
    </button>
  );
  const cancelButton = (
    <button
      type="button"
      onClick={handleCancel}
      disabled={submitting}
      style={{ ...secondaryBtn, flex: narrowFooter ? 1 : "0 0 auto", opacity: submitting ? 0.55 : 1, cursor: submitting ? "not-allowed" : "pointer" }}
    >
      Cancel
    </button>
  );
  // Save without publishing. Same validation as Create — a draft still has to be
  // a real class, and it is the same row either way. Wording matches the classic
  // wizard's "Save as draft" so the two builders name one action one way.
  const draftButton = (
    <button
      type="button"
      onClick={() => handleCreate(true)}
      disabled={!valid || submitting}
      style={{ ...secondaryBtn, flex: narrowFooter ? 1 : "0 0 auto", opacity: !valid || submitting ? 0.55 : 1, cursor: !valid || submitting ? "not-allowed" : "pointer" }}
    >
      {submittingAs === "draft" ? "Saving…" : "Save as draft"}
    </button>
  );

  return (
    <div style={{ maxWidth: 560, margin: "0 auto", padding: "24px 16px" }}>
      {/* The ONE tip on this screen, at the title - same placement rule as every
          other page. Deliberately not a fee explainer (that lives on Payments,
          where the fee does) and not a sprinkle through the form: during a first
          run, anything important enough to explain should be said in the copy,
          not hidden behind a click a first-timer will not go looking for. What a
          "?" is genuinely good for here is the question the copy cannot answer
          without bloating every field - whether any of this is permanent. */}
      <div style={{ fontSize: 22, fontWeight: 700, color: INK, marginBottom: 4, display: "flex", alignItems: "center", gap: 2 }}>
        {/* Names what is being made. With the mode toggle hidden on the
            camps-only door there is otherwise nothing on screen saying this is a
            camp, and the fields alone (days it runs, first/last day) are a weak
            signal next to a heading that says "program". */}
        {campOnlyDoor ? "Create a camp" : "Create a program"}
        <EnnieTip title="Can I change this later?" guide="faq-edit-live">
          Yes &mdash; the name, price, times and dates can all be edited after you
          publish. Families who already registered keep the price they paid.
        </EnnieTip>
      </div>
      <p style={{ color: MUTED, fontSize: 14, lineHeight: 1.55, margin: "0 0 20px" }}>
        {/* Two things wrong with the old sentence, both fixed here.
            (1) "You'll get a shareable registration link the moment you save"
            stopped being true for BOTH buttons once Save as draft existed — a
            draft is private and has no link.
            (2) It promised a registration link to every tenant. Two prod orgs
            (Mrs. Richelle, Shoreview Chess) run uses_enrops_registration = false
            and have no enrops registration page at all, so that was the first
            sentence on their screen and it was false. The footer helper below
            already branches on exactly this flag; this sentence has to as well,
            or half the copy on one screen is tenant-aware and half is not.
            Names the BUTTON ("Create"), not "publish" — no control here is
            called Publish, and "publish" already means something else on the
            draft screen ("Publish it from your program list"). */}
        The essentials only.{" "}
        {org?.uses_enrops_registration === true
          ? "Create it and you'll get a shareable registration link, or save it as a draft to keep it private."
          : "Create it to add it to your schedule straight away, or save it as a draft to keep it private."}
      </p>

      {/* Lean only. A legacy operator has had Stripe connected for years, so a
          strip whose third step is "Connect Stripe" would be describing a road
          they finished long ago. */}
      {isLean && <ProgramSteps count={programCount} chargesEnabled={chargesResolved} current={1} />}

      <div style={{ display: "grid", gap: 18 }}>
        {/* Every class after the first inherits the questions and waivers set
            during onboarding. Saying so once, quietly, is the difference between
            "it just works" and "did it ask them anything?" */}
        {/* Shows what will be asked, IN PLACE. This used to be a "Change" link
            straight to Settings, which threw an operator out of a half-filled
            class with no route back - the same trap as the onboarding card's
            waiver link. Nothing here navigates: the answer to "what do these
            say?" is shown, and the answer to "how do I change them?" is a
            sentence, because Settings is thirty seconds away once the class is
            saved. */}
        {/* `|| programCount > 0` closes a hole between this panel and the
            first-run card above. The card needs programCount === 0 and this
            panel needed the onboarding flag, so a lean org with programs but a
            NULL flag matched NEITHER and saw no waiver summary and no
            cancellation policy at all. That state is reachable: the column only
            landed in 20260725d, so every org created before it is NULL forever,
            and any program created outside this builder leaves it NULL with a
            non-zero count. The two conditions stay mutually exclusive (the card
            requires a zero count), so nothing renders twice, and programCount is
            null until counted, so a failed count falls back to the old
            behaviour rather than flashing the panel on. */}
        {isLean && (profile.onboarding_completed_at || programCount > 0) && (
          <div style={{ fontSize: 13, color: MUTED, background: "#FBFBFB", border: `1px solid ${RULE}`, borderRadius: 8, padding: "10px 12px" }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
              <span>Using your usual questions and waivers.</span>
              <button
                type="button"
                onClick={() => setShowInherited((v) => !v)}
                aria-expanded={showInherited}
                style={{ background: "none", border: "none", color: BRIGHT, fontSize: 13, fontWeight: 600, cursor: "pointer", padding: 0, textDecoration: "underline" }}
              >
                {showInherited ? "Hide" : "See what that means"}
              </button>
            </div>
            {showInherited && (
              <div style={{ marginTop: 8, lineHeight: 1.6 }}>
                <div>
                  <strong style={{ color: INK }}>Families are asked for</strong> their child&rsquo;s name and
                  birth date, allergies and medical notes, an emergency contact, and the parent&rsquo;s
                  contact details
                  {extraQuestions.length > 0 && <>, plus: {extraQuestions.join(", ")}</>}.
                </div>
                {(waivers.length > 0 || policy) && (
                  <div style={{ marginTop: 4 }}>
                    {/* Same one-box treatment as the first-run card: the policy
                        is named and bolded alongside the waivers rather than
                        arriving in a block of its own underneath.

                        Split the same way, for the same reason - a family only
                        signs these if they register through enrops, while the
                        policy is published publicly either way. Rolling both
                        into one "They see ..." list quietly applied the wrong
                        qualifier to each half. */}
                    {waivers.length > 0 && (
                      <>
                        <strong style={{ color: INK }}>They sign</strong>{" "}
                        {waivers.map((w, i) => (
                          <span key={w.id}>
                            {i > 0 && (i === waivers.length - 1 ? " and " : ", ")}
                            <strong style={{ color: INK }}>{w.name}</strong>
                          </span>
                        ))}
                        , if you run registration through enrops.{" "}
                      </>
                    )}
                    {policy && (
                      <>
                        {/* "also" only when something preceded it. */}
                        <strong style={{ color: INK }}>
                          {waivers.length > 0 ? "They also read" : "They read"}
                        </strong>{" "}
                        your{" "}
                        <strong style={{ color: INK }}>{CANCELLATION_POLICY_LABEL}</strong>.{" "}
                      </>
                    )}
                    {/* Naming the documents without letting anyone read them is
                        half an answer - same expander as the first-run card,
                        and it opens in place for the same reason. */}
                    <button
                      type="button"
                      onClick={() => setOpenWaiverId((id) => (id === "inherited" ? null : "inherited"))}
                      aria-expanded={openWaiverId === "inherited"}
                      style={{ background: "none", border: "none", color: BRIGHT, fontSize: 13, fontWeight: 600, cursor: "pointer", padding: 0, textDecoration: "underline" }}
                    >
                      {openWaiverId === "inherited" ? "Hide the wording" : "Read the wording"}
                    </button>
                  </div>
                )}
                {openWaiverId === "inherited" && (
                  <div style={{ marginTop: 8, display: "grid", gap: 10 }}>
                    {waivers.map((w) => (
                      <div key={w.id}>
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: INK, marginBottom: 4 }}>
                          {w.name}{w.required === false ? " (families can decline this one)" : ""}
                        </div>
                        <div style={{ maxHeight: 160, overflowY: "auto", border: `1px solid ${RULE}`, borderRadius: 8, background: "#fff", padding: 10, fontSize: 12, color: MUTED, lineHeight: 1.55, whiteSpace: "pre-wrap" }}>
                          <WaiverOrgName content={w.content} orgName={org?.name} />
                        </div>
                      </div>
                    ))}
                    {policy && (
                      <div>
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: INK, marginBottom: 4 }}>
                          {CANCELLATION_POLICY_LABEL}
                        </div>
                        <CancellationPolicyBody policy={policy} orgName={org?.name} />
                      </div>
                    )}
                  </div>
                )}
                {/* A returning operator who never opened this still hasn't read
                    the promise made in their name, so the authorship line
                    stays outside the expander. */}
                {policy && (
                  <div style={{ marginTop: 4, fontSize: 12.5, color: MUTED, lineHeight: 1.5 }}>
                    {cancellationAuthorship(policy)}
                  </div>
                )}
                {policyFailed && (
                  <div style={{ marginTop: 4 }}>
                    <CancellationPolicyLoadError onRetry={retryPolicy} />
                  </div>
                )}
                {/* Bolded: this is the instruction, not commentary. It's the
                    answer to the question the whole panel provokes. */}
                <div style={{ marginTop: 6, color: INK, fontWeight: 600 }}>
                  To change any of it, finish this class first — it&rsquo;s all in Settings, under
                  Registration questions and Waivers &amp; policies.
                </div>
              </div>
            )}
          </div>
        )}

        <div>
          <label style={labelStyle} htmlFor="qpb-name">Program name</label>
          <input
            id="qpb-name"
            style={inputStyle}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Beginner Ballet, Tuesdays"
            maxLength={120}
          />
        </div>

        {/* Description. programs.short_description already existed and already
            renders on the registration page, but only the FULL-NAV builder
            (ProgramWizardNew) ever collected it - so a lean operator had no way
            to describe a class at all, and their catalog cards showed a bare
            name. 91 of 95 prod programs have one; the lean org that asked for
            this had 0 of 4. Optional on purpose: it must never block creating a
            class. */}
        <div>
          <label style={labelStyle} htmlFor="qpb-description">Description (optional)</label>
          <textarea
            id="qpb-description"
            style={{ ...inputStyle, minHeight: 120, resize: "vertical", fontFamily: "inherit", lineHeight: 1.5 }}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What families should know - what they'll learn, what to bring, who it's for."
            maxLength={PROGRAM_DESCRIPTION_MAX}
          />
          {/* The cap USED to be a bare maxLength={600} with nothing on screen about
              it, so an operator typed past the end and the browser silently dropped
              the rest - Jeff wrote five descriptions and every one stopped dead at
              599 characters. A limit the writer cannot see is the actual defect, so
              the counter is not decoration. */}
          <div style={helpStyle}>
            Shown to families on your registration page, under the class name.
            Line breaks are kept, so you can write more than one paragraph.
          </div>
          {/* Its OWN line, not the tail of the help sentence. Inline, it read as
              "...more than one paragraph. 4 characters." - an unfinished sentence
              rather than a count. Jessica found that on prod. */}
          {descCount && (
            <div style={{ ...helpStyle, marginTop: 2, color: descCount.atLimit ? RED : MUTED, fontWeight: descCount.atLimit ? 600 : 400 }}>
              {descCount.text}
            </div>
          )}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label style={labelStyle} htmlFor={scheduleTier && priceSchedules.length ? "qpb-price-schedule" : "qpb-price"}>Price</label>
            {scheduleTier && priceSchedules.length > 0 && (
              <select
                id="qpb-price-schedule"
                style={{ ...inputStyle, marginBottom: 6 }}
                value={appliedSchedule ? appliedSchedule.id : "none"}
                onChange={(e) => setPickedScheduleId(e.target.value)}
              >
                {!autoSchedule && <option value="none">Type a price</option>}
                {priceSchedules.map((s) => <option key={s.id} value={s.id}>Schedule: {s.name}</option>)}
              </select>
            )}
            {appliedSchedule ? (
              <div style={{ ...helpStyle, color: INK }}>
                {describeScheduleSteps(appliedSchedule.steps)}
                {appliedSchedule.id === autoSchedule?.id && (
                  <div style={{ color: MUTED }}>
                    New camps like this start on "{appliedSchedule.name}" automatically.
                  </div>
                )}
              </div>
            ) : (
              <>
                <div style={{ position: "relative" }}>
                  <span style={{ position: "absolute", left: 12, top: 10, color: MUTED, fontSize: 15 }}>$</span>
                  <input
                    id="qpb-price"
                    style={{ ...inputStyle, paddingLeft: 24 }}
                    value={price}
                    onChange={(e) => setPrice(e.target.value.replace(/[^0-9.]/g, ""))}
                    inputMode="decimal"
                    placeholder="0.00"
                  />
                </div>
                {/* priceValid, not priceCents alone: an in-progress "12." parses to
                    1200 and would flash a confident "families pay $12.36" at a
                    half-typed number. */}
                <FamiliesPayNote
                  priceCents={priceValid ? priceCents : null}
                  feeConfig={feeConfig}
                  style={{ color: INK }}
                />
                {scheduleTier && schedulesFailed && (
                  <div style={helpStyle}>
                    Couldn't check your camp price schedules. If one is set to take camps like this, it will set the price.
                  </div>
                )}
              </>
            )}
            {!isLean && (
              <div style={{ marginTop: 10 }}>
                <label style={labelStyle} htmlFor="qpb-price-tier">Price tier</label>
                <PriceTierField
                  id="qpb-price-tier"
                  value={priceTier}
                  onChange={setPriceTier}
                  disabled={submitting}
                />
              </div>
            )}
          </div>
          <div>
            <label style={labelStyle} htmlFor="qpb-spots">Spots</label>
            <input
              id="qpb-spots"
              style={inputStyle}
              value={spots}
              onChange={(e) => setSpots(e.target.value.replace(/[^0-9]/g, ""))}
              inputMode="numeric"
              placeholder="18"
            />
          </div>
        </div>

        {/* Full width, below the price pair: it is a sentence, not a field.
            Not for a scheduled camp: its schedule IS its early bird. */}
        {!isLean && !appliedSchedule && (
          <EarlyBirdRow
            preview={earlyBirdPreview}
            enabled={earlyBirdOn}
            onChange={setEarlyBirdOn}
            disabled={submitting}
            termLabel={formatTermLabel(effectiveTerm)}
            timeZone={org?.timezone || "UTC"}
            feeConfig={feeConfig}
          />
        )}

        <div>
          <label style={labelStyle} htmlFor="qpb-photo">Photo <span style={{ fontWeight: 400, color: "#6b6b6b" }}>(optional)</span></label>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {photoUrl && (
              <img
                src={photoUrl}
                alt="Program photo preview"
                style={{ width: 84, height: 84, objectFit: "cover", borderRadius: 8, border: `1px solid ${RULE}` }}
              />
            )}
            <div>
              <input
                id="qpb-photo"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; handlePhotoPick(f); }}
                disabled={uploadingPhoto}
                style={{ fontSize: 14 }}
              />
              <div style={{ fontSize: 12, color: "#6b6b6b", marginTop: 4 }}>
                {uploadingPhoto
                  ? "Adding your photo…"
                  : photoUrl
                  ? "Looks good. Pick another to replace it."
                  : "A photo makes your class stand out to families. Straight from your camera roll is fine — we'll resize it."}
              </div>
              {photoUrl && !uploadingPhoto && (
                <button
                  type="button"
                  onClick={() => { setPhotoUrl(""); setPhotoErr(""); }}
                  style={{ marginTop: 6, background: "none", border: "none", color: BRIGHT, fontSize: 12, cursor: "pointer", padding: 0, textDecoration: "underline" }}
                >
                  Remove photo
                </button>
              )}
            </div>
          </div>
          {photoErr && <div style={{ color: "#b53737", fontSize: 12, marginTop: 6 }}>{photoErr}</div>}
        </div>

        <div>
          {/* The word changes with the answer: an operator with their own studio
              thinks "where we teach", one who drives to schools thinks "which
              site". Same field, their vocabulary. */}
          <label style={labelStyle} htmlFor="qpb-location">
            {profile.venue_answer === "goes_to_sites" ? "Which site? *" : "Location *"}
          </label>
          {addingLocation ? (
            <div style={{ border: `1px solid ${RULE}`, borderRadius: 8, padding: 12, background: "#FBFBFB" }}>
              {/* The lookup belongs on the NAME field, not the address field —
                  an operator types where they teach, not its street address, and
                  expects the address to appear. This mirrors LocationsList and
                  AddSchoolModal, which both put PlacesAutocomplete on the name;
                  this screen had it on the address alone, so typing a venue name
                  produced no suggestions and nothing ever autofilled. */}
              {placesEnabled ? (
                <PlacesAutocomplete
                  value={newLocName}
                  onChange={setNewLocName}
                  onSelect={applyPlace}
                  onLookupUnavailable={setLookupDown}
                  placeholder="Location name (e.g. Downtown Studio)"
                  style={{ ...inputStyle, marginBottom: 4 }}
                  // Both of these existed on the plain <input> this replaced and
                  // were lost in the swap: without maxLength the name is
                  // unbounded into a `text` column, and without autoFocus the
                  // operator has to click again into the very field the form was
                  // opened for.
                  maxLength={80}
                  autoFocus
                />
              ) : (
                <input
                  style={{ ...inputStyle, marginBottom: 4 }}
                  value={newLocName}
                  onChange={(e) => setNewLocName(e.target.value)}
                  placeholder="Location name (e.g. Downtown Studio)"
                  maxLength={80}
                  autoFocus
                />
              )}
              {/* Never a box that silently does nothing: say whether the lookup
                  is working. Copy lives in PlacesAutocomplete so all four
                  surfaces say the same thing. */}
              <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>
                <PlacesLookupHint enabled={placesEnabled} down={lookupDown} />
              </div>
              <input
                style={inputStyle}
                value={newLocAddress}
                onChange={(e) => setNewLocAddress(e.target.value)}
                placeholder="Address (optional)"
              />
              {/* Two questions, both needed for the site to work later: is there a
                  school partner behind it (rosters, Partner portal), and which
                  district's calendar do its class dates follow. */}
              <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 14, color: INK, cursor: "pointer", lineHeight: 1.4, marginTop: 10 }}>
                <input
                  type="checkbox"
                  checked={newLocAtPartner}
                  onChange={(e) => setNewLocAtPartner(e.target.checked)}
                  style={{ marginTop: 3 }}
                />
                <span>
                  This is at a school or another organization&apos;s site
                  <span style={{ display: "block", fontSize: 12, color: MUTED, marginTop: 2 }}>
                    We&apos;ll add it as a school partner too, so you can send them rosters.
                  </span>
                </span>
              </label>
              <label style={{ ...labelStyle, marginTop: 10 }} htmlFor="qpb-new-district">District *</label>
              <select
                id="qpb-new-district"
                style={inputStyle}
                value={newLocDistrict}
                onChange={(e) => setNewLocDistrict(e.target.value)}
              >
                <option value="">Choose a district…</option>
                {groupingDistricts(districts).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                <option value={NEW_DISTRICT}>+ Create a new district…</option>
                <option value={NO_DISTRICT}>No district (studio, library, private site)</option>
              </select>
              {newLocDistrict === NEW_DISTRICT && (
                <input
                  style={{ ...inputStyle, marginTop: 8 }}
                  value={newLocDistrictName}
                  onChange={(e) => setNewLocDistrictName(e.target.value)}
                  placeholder="New district name, e.g. Portland Public Schools"
                  maxLength={120}
                />
              )}
              <div style={{ fontSize: 12, color: newLocDistrict === NO_DISTRICT ? "#8a6d1f" : MUTED, marginTop: 6, lineHeight: 1.5 }}>
                {districtsFailed
                  ? "Couldn't load your districts just now. Refresh before creating one, so you don't end up with a duplicate."
                  : newLocDistrict === NO_DISTRICT
                    ? "No district means no school calendar here, so this location's class dates won't skip no-school days."
                    : "The district's calendar is what makes class dates skip no-school days. Pick the one this location follows."}
              </div>
              {locErr && <div style={{ color: "#b53737", fontSize: 12, marginTop: 6 }}>{locErr}</div>}
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button type="button" onClick={saveNewLocation} disabled={savingLoc || !newLocName.trim()} style={{ ...primaryBtn, opacity: savingLoc || !newLocName.trim() ? 0.55 : 1 }}>
                  {savingLoc ? "Saving…" : "Save location"}
                </button>
                <button type="button" onClick={() => { setAddingLocation(false); setNewLocName(""); setNewLocAddress(""); setNewLocDistrict(""); setNewLocDistrictName(""); setLocErr(""); }} style={{ ...primaryBtn, background: "#fff", color: BRIGHT, border: `1px solid ${RULE}` }}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* "No specific location" is gone: it was the opt-out that let a
                  program go live with nowhere to be. The remaining empty option
                  is a prompt, not a choice -- it cannot be submitted. */}
              {/* "No specific location" is gone: it was the opt-out that let a
                  program go live with nowhere to be. The remaining empty option
                  is a prompt, not a choice -- it cannot be submitted. Never
                  claim "none" when the read failed: the operator would believe
                  it and add a venue they already have. */}
              <select id="qpb-location" style={inputStyle} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                <option value="">
                  {locationsFailed
                    ? "Couldn't load your locations"
                    : locations.length === 0
                      ? "No locations yet — add one below"
                      : "Choose where this class runs"}
                </option>
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
              {/* Was a 13px <span onClick> — no button semantics, no tap target,
                  invisible as an action on a phone. A real button at 44px, the
                  minimum touch size the mobile audit holds every control to. */}
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  onClick={() => setAddingLocation(true)}
                  style={{
                    display: "inline-flex", alignItems: "center", gap: 6,
                    minHeight: 44, padding: "10px 16px",
                    background: "#fff", color: BRIGHT,
                    border: `1px solid ${BRIGHT}`, borderRadius: 8,
                    fontSize: 14, fontWeight: 600, cursor: "pointer",
                  }}
                >
                  + {profile.venue_answer === "goes_to_sites" || profile.venue_answer === "both" ? "Add a site" : "Add a location"}
                </button>
              </div>
              {/* Four states, four sentences, and the load-failure one comes
                  first because it is the only one where we do NOT know what the
                  operator has. Telling them to "add one" here would have them
                  create a duplicate of a venue that already exists. */}
              {locationsFailed && (
                <div style={{ ...helpStyle, color: "#8a6d1f" }}>
                  Couldn't load your locations just now. Refresh the page before adding one, so you don't end up with a duplicate.
                </div>
              )}
              {!locationsFailed && locations.length === 0 && profile.venue_answer === "own_space" && (
                <div style={helpStyle}>
                  Add your space once and every class you build will use it.
                </div>
              )}
              {!locationsFailed && locations.length === 0 && (profile.venue_answer === "goes_to_sites" || profile.venue_answer === "both") && (
                <div style={helpStyle}>
                  Add each school or site you teach at — families pick from these when they register.
                </div>
              )}
              {!locationsFailed && locations.length > 0 && !locationId && (
                <div style={helpStyle}>
                  Pick where this class runs — families see it when they register.
                </div>
              )}
              {/* Once something IS picked, show its address. The picker only
                  ever showed a name, so an operator who had just looked an
                  address up had no way to confirm it was attached to the venue
                  they chose. Two states, because 2 of 66 prod locations have no
                  address and a blank line would read as "we lost it". */}
              {!locationsFailed && selectedLocation && (
                selectedLocation.address?.trim() ? (
                  <div style={helpStyle}>📍 {selectedLocation.address}</div>
                ) : (
                  <div style={{ ...helpStyle, color: "#8a6d1f" }}>
                    No address saved for this location yet — families won't see one. Add it under Programs → Locations.
                  </div>
                )
              )}
              {/* Classroom, optional, and only once a location is chosen — "Room 12"
                  means nothing without knowing which building. Sits AFTER the venue's
                  own address/add-a-site controls rather than between them, so the
                  location block stays one thing and this reads as the next question.
                  Deliberately NOT required. Jessica: "we set up programs and open for
                  registration before actually knowing the classroom # often" — she is
                  still waiting on several schools and Facilitron. So this is for the
                  operator who already knows, and it stays editable afterwards on the
                  Scheduled Programs panel for everyone else. */}
              {locationId && (
                <div style={{ marginTop: 12 }}>
                  <label style={labelStyle} htmlFor="qpb-room">Classroom or room number (optional)</label>
                  <input
                    id="qpb-room"
                    type="text"
                    style={inputStyle}
                    value={room}
                    onChange={(e) => setRoom(e.target.value)}
                    placeholder="e.g. Room 12, Gym B, Music Room"
                    maxLength={60}
                  />
                  <div style={helpStyle}>
                    Appears on instructor rosters. Leave it blank if you don&rsquo;t know yet
                    &mdash; you can add it later from Scheduled programs.
                  </div>
                </div>
              )}
              {/* A location with no district has no school calendar, so this
                  class's dates will NOT skip no-school days. Three of the four
                  ways to create a location (this inline add, bulk import, the
                  program builder) leave the district unset, so say it here —
                  where the class is being built — not only on the Locations
                  page. Silent is the failure mode we're removing. */}
              {!locationsFailed && selectedLocation && !selectedLocation.district_id
                && !(selectedLocation.district && String(selectedLocation.district).trim()) && (
                <div style={{ ...helpStyle, color: "#8a6d1f" }}>
                  This location has no district yet, so these class dates won&rsquo;t skip no-school days.
                  Set its district on the Locations page.
                </div>
              )}
            </>
          )}
        </div>

        {/* Operators who told us they run both shapes choose per class. Everyone
            else just gets the fields that match how they work. */}
        {showModeToggle && (
          <div>
            <div style={labelStyle}>What kind of thing is this?</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {[{ v: "weekly", l: "Weekly series" }, { v: "one_off", l: "One-off workshop" }, { v: "camp", l: "Camp" }].map((o) => {
                const on = mode === o.v;
                return (
                  <button
                    key={o.v}
                    type="button"
                    onClick={() => setMode(o.v)}
                    style={{
                      padding: "9px 16px", borderRadius: 8, cursor: "pointer", fontFamily: "inherit",
                      fontSize: 14, fontWeight: 600,
                      background: on ? "#EEEDFE" : "#fff",
                      color: on ? "#26215C" : INK,
                      border: `1px solid ${on ? BRIGHT : RULE}`,
                    }}
                  >
                    {o.l}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {isCamp && (
          <div>
            <label style={labelStyle}>Days it runs</label>
            <div style={{ display: "flex", gap: 6 }}>
              {CAMP_WEEKDAYS.map((d) => {
                const on = campDays.includes(d.value);
                return (
                  <button
                    key={d.value}
                    type="button"
                    onClick={() => setCampDays((prev) => toggleCampDay(prev, d.value))}
                    aria-pressed={on}
                    style={{
                      flex: 1, padding: "9px 0", borderRadius: 8, cursor: "pointer", fontFamily: "inherit",
                      fontSize: 13, fontWeight: on ? 700 : 500,
                      background: on ? "#EEEDFE" : "#fff",
                      color: on ? "#26215C" : MUTED,
                      border: `1px solid ${on ? BRIGHT : RULE}`,
                    }}
                  >{d.label}</button>
                );
              })}
            </div>
            <div style={helpStyle}>Turn off any day it does not run, like a holiday in the middle of the week.</div>
          </div>
        )}

        {/* NOT ASKED FOR A WEEKLY CLASS, which always pays the after-school rate.
            A camp does not, and until this question existed every camp day was
            recorded as after-school: a four-day full-day camp paid a lead $240
            where the rate card says $640. Deliberately a question and not a
            guess from the start and end times - a wrong guess is silent, and it
            is silent in money.

            HALF DAY OR FULL DAY, not morning/afternoon/full day: Pay rates has
            one "Half day" box per role and writes it to both the morning and
            afternoon cells, so which half of the day it is changes nothing and
            asking would be a question with no consequence. */}
        {isCamp && (
          <div>
            <label style={labelStyle} htmlFor="qpb-camp-day-length">Half day or full day?</label>
            <select
              id="qpb-camp-day-length"
              style={inputStyle}
              value={campDayLength}
              onChange={(e) => setCampDayLength(e.target.value)}
            >
              <option value="">Choose one…</option>
              {CAMP_DAY_LENGTHS.map((t) => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
            <div style={helpStyle}>
              This is what each day of the camp pays your instructors, from your
              pay rates. A half day and a full day are different rates.
            </div>
          </div>
        )}

        {!isOneOff && !isCamp && (
          <div>
            <label style={labelStyle} htmlFor="qpb-day">Day of the week</label>
            <select
              id="qpb-day"
              style={inputStyle}
              value={day}
              onChange={(e) => setDay(e.target.value)}
            >
              <option value="">Choose a day…</option>
              {DAYS.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
            <div style={helpStyle}>Which day the class meets each week.</div>
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div>
            <label style={labelStyle} htmlFor="qpb-start-time">Start time</label>
            <input
              id="qpb-start-time"
              type="time"
              style={inputStyle}
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </div>
          <div>
            <label style={labelStyle} htmlFor="qpb-end-time">End time</label>
            <input
              id="qpb-end-time"
              type="time"
              style={inputStyle}
              value={endTime}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </div>
        </div>

        {isOneOff ? (
          <div>
            <label style={labelStyle} htmlFor="qpb-start-date">Date</label>
            <input
              id="qpb-start-date"
              type="date"
              style={inputStyle}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
            <div style={helpStyle}>
              {firstDateWeekday
                ? `A single session on this ${firstDateWeekday}.`
                : "The day this workshop runs."}
            </div>
          </div>
        ) : isCamp ? (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div>
              <label style={labelStyle} htmlFor="qpb-start-date">First day</label>
              <input
                id="qpb-start-date"
                type="date"
                style={inputStyle}
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
              />
            </div>
            <div>
              <label style={labelStyle} htmlFor="qpb-camp-end">Last day</label>
              <input
                id="qpb-camp-end"
                type="date"
                style={inputStyle}
                value={campEndDate}
                onChange={(e) => setCampEndDate(e.target.value)}
              />
              <div style={helpStyle}>Usually the same week.</div>
            </div>
            {/* NOT A QUESTION - a readback. The season is decided by the first day
                the camp MEETS, and saying so beats asking: it shows the operator
                where the camp will sit on their own schedule without making them
                work it out. Reads the same value the save stamps, so the two
                cannot disagree. Silent when there is no date yet, because there
                is nothing true to say.

                A camp's term does NOT gate what families see - camps are sold by
                their dates - so the second sentence says so plainly rather than
                leaving an operator to assume a season she has not opened yet is
                holding her camp back. */}
            {effectiveTerm && mode === "camp" && campFirstMeetingDay && (
              <div style={{ gridColumn: "1 / -1" }}>
                <div style={helpStyle}>
                  Sits with your <strong>{formatTermLabel(effectiveTerm)}</strong> schedule,
                  from the first day it meets. Families can register as soon as you
                  publish it, whatever term is open.
                </div>
              </div>
            )}
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <div>
              <label style={labelStyle} htmlFor="qpb-start-date">First class date</label>
              <input
                id="qpb-start-date"
                type="date"
                style={inputStyle}
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
              />
              <div style={helpStyle}>Optional.</div>
            </div>
            <div>
              <label style={labelStyle} htmlFor="qpb-sessions"># of classes</label>
              <input
                id="qpb-sessions"
                style={inputStyle}
                value={sessions}
                onChange={(e) => setSessions(e.target.value.replace(/[^0-9]/g, ""))}
                inputMode="numeric"
                placeholder="8"
              />
              <div style={helpStyle}>How many weekly sessions.</div>
            </div>
          </div>
        )}

        {/* Who it's for. ONE question with two vocabularies, not two questions -
            a class is described by grades or by ages, never both, so the toggle
            swaps the fields rather than adding a second row an operator could
            fill in twice. Optional either way: it must never block creating a
            class, and Jeff built 13 without stating one. */}
        <div>
          <label style={labelStyle}>
            Who it&rsquo;s for <span style={{ fontWeight: 400, color: MUTED }}>(optional)</span>
          </label>
          {/* Two small buttons rather than a select: it is a choice between two
              things, and a dropdown to pick between two is a click too many. */}
          <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
            {[["grades", "Grades"], ["ages", "Ages"]].map(([val, lbl]) => (
              <button
                key={val}
                type="button"
                onClick={() => chooseAudienceMode(val)}
                aria-pressed={audienceMode === val}
                style={{
                  padding: "6px 14px", borderRadius: 999, fontSize: 13, fontWeight: 600,
                  fontFamily: "inherit", cursor: "pointer",
                  border: `1px solid ${audienceMode === val ? BRIGHT : RULE}`,
                  background: audienceMode === val ? BRIGHT : "#fff",
                  color: audienceMode === val ? "#fff" : INK,
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
          {usingGrades ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, color: MUTED }}>Grades</span>
              {/* A select, not a text box: K is not a number, and typing "K" into
                  a numeric field is the sort of thing that silently becomes 0 or
                  nothing. The option list is the shared one - it used to be
                  written four different ways, one of which stopped at 6th. */}
              <select
                style={{ ...inputStyle, width: 96 }}
                value={gradeMin}
                onChange={(e) => setGrade("min", e.target.value)}
                aria-label="Lowest grade for this class"
              >
                <option value="">—</option>
                {GRADE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
              <span style={{ fontSize: 14, color: MUTED }}>to</span>
              <select
                style={{ ...inputStyle, width: 96 }}
                value={gradeMax}
                onChange={(e) => setGrade("max", e.target.value)}
                aria-label="Highest grade for this class"
              >
                <option value="">—</option>
                {GRADE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
          ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 14, color: MUTED }}>Ages</span>
            <input
              style={{ ...inputStyle, width: 84 }}
              value={ageMin}
              onChange={(e) => setAge("min", e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
              inputMode="numeric"
              placeholder="5"
              aria-label="Youngest age for this class"
            />
            <span style={{ fontSize: 14, color: MUTED }}>to</span>
            <input
              style={{ ...inputStyle, width: 84 }}
              value={ageMax}
              onChange={(e) => setAge("max", e.target.value.replace(/[^0-9]/g, "").slice(0, 2))}
              inputMode="numeric"
              placeholder="12"
              aria-label="Oldest age for this class"
            />
          </div>
          )}
          <div style={helpStyle}>Shown to families on your class page.</div>
          {/* ONE sentence, from the shared helper, matching the Scheduled Programs
              panel and the classic wizard. Jessica, 2026-08-07, picking between the
              two wordings that existed: "A" - "Put the lower grade first."

              This was TWO blocks with two hand-typed strings, and it mattered more
              than it looks: a lean provider meets this rule twice in one sitting -
              once creating a class here, once editing that same class in the panel -
              and the two screens phrased it differently. The pair was also mutually
              exclusive by construction (one gated on usingGrades, the other on
              !usingGrades), so two blocks could only ever render one message. */}
          {audienceBackwards && (
            <div style={{ color: "#b53737", fontSize: 12, marginTop: 6 }}>
              {rangeBackwardsMessage(audienceMode)}
            </div>
          )}
        </div>

        {dayMismatch && (
          <div style={{ background: "#FDF6E3", border: "1px solid #F0D48A", color: "#8a5a00", borderRadius: 8, padding: "10px 12px", fontSize: 13, lineHeight: 1.5 }}>
            Heads up: your first class date is a <strong>{firstDateWeekday}</strong>, but you chose <strong>{day}</strong>.
            Classes will meet on {firstDateWeekday}s. Pick a {day} date, or change the day to match.
          </div>
        )}

        {err && (
          <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#b53737", borderRadius: 8, padding: "10px 12px", fontSize: 13 }}>
            {err}
          </div>
        )}

        {/* Cancel BESIDE Create, not instead of it. Until now the only button on
            this form was the irreversible one: there was no cancel, no back, no
            discard, and the only navigate("/admin/programs") was on the SUCCESS
            screen - i.e. reachable only after the class was already live. The
            escape was the sidebar, which on a phone is behind a menu. Jessica hit
            this trying the builder on prod, where publishing is not a rehearsal. */}
        {/* On a phone they STACK, primary on top, each full width - the label does
            not fit beside a Cancel at 375px and wrapping it made both buttons 69px
            tall. On a wider screen they share one row, Cancel first so the
            irreversible button keeps the position it has always had.

            ORDERED IN THE DOM, not with CSS `order`. The first version used
            order:0/1 to flip them, which moves only the PAINT: keyboard focus and
            screen readers still follow source order, so tabbing out of the last
            field landed on the publish button while the eye was on a Cancel to its
            left. On the one control here that cannot be undone, "what you tab to"
            and "what you see" have to be the same button. */}
        <div style={{ display: "flex", flexDirection: narrowFooter ? "column" : "row", gap: 10, alignItems: "stretch" }}>
          {narrowFooter ? (
            <>
              {createButton}
              {draftButton}
              {cancelButton}
            </>
          ) : (
            <>
              {cancelButton}
              {draftButton}
              {createButton}
            </>
          )}
        </div>
        {/* Says what each button does. Create still publishes immediately — Jeff
            wants that immediacy and it is unchanged; the problem was only that
            nothing on screen said so. What HAS changed is that "there is no draft"
            is no longer true, so this copy had to move with the feature rather
            than keep telling operators a draft does not exist.

            TWO SENTENCES, because "your registration page" is not a place every
            tenant has. Two prod orgs (Mrs. Richelle, Shoreview Chess) run
            uses_enrops_registration = false - their families register elsewhere and
            never see an enrops page - which is the same trap `cancellationCopy` was
            written to escape. `=== true` and not `!== false`, matching that helper:
            the fallback has to be the sentence that is true in BOTH states. */}
        <div style={{ ...helpStyle, marginTop: -4, textAlign: "center" }}>
          {/* When the gate is up, Create is no longer the button this sentence
              describes — it says "Connect Stripe to publish". Explaining the
              publish action beneath a control that does not perform it is the
              same class of lie the sentence was rewritten to remove. */}
          {publishBlocked
            ? `${PUBLISH_GATE_WHY} We'll save this class as a draft before sending you to Stripe, so nothing you've typed is lost.`
            : valid && needsDateToPublish
              ? `${PUBLISH_NEEDS_DATE} Save as draft works without one.`
              : org?.uses_enrops_registration === true
              ? "Create puts the class on your registration page straight away. Save as draft keeps it private, with its dates worked out, until you publish it."
              : "Create makes the class straight away. Save as draft keeps it private, with its dates worked out, until you're ready."}
        </div>
      </div>
    </div>
  );
}

// A question answered by tapping one of three cards. Big targets rather than a
// dropdown: this is the first thing a new operator touches, often on a phone,
// and a <select> hides the choices behind an extra tap.
// Everything a family is shown, with each document drawn bold - waivers and the
// cancellation policy alike, because to the operator they are the same kind of
// thing.
//
// TWO SENTENCES, NOT ONE, because the two halves are true under DIFFERENT
// conditions and a single sentence cannot carry two different qualifiers.
// Waivers are only ever seen by a family registering through enrops, so that
// clause says so out loud (Jessica, 2026-07-30) - a provider who takes
// registrations elsewhere was previously told families sign documents those
// families never see. The policy clause does NOT take that qualifier: the
// policy is published publicly under their business name either way, and
// `cancellationCopy` already branches it on uses_enrops_registration.
//
// Each state is written out rather than assembled from a shared trunk with
// optional bits, so every one can be read aloud against the state that selects
// it. The no-waivers case is reachable the moment an operator deactivates their
// last waiver, and it takes `leadPrefixAlone` because "Families ALSO read" is a
// lie when the policy is the only thing named.
function FamiliesSeeSentence({ waivers, policy, policyCopy }) {
  const waiverSentence =
    waivers.length === 0 ? null : waivers.length === 1 ? (
      <>
        Families sign your <strong>{waivers[0].name}</strong> before they finish
        registering, if you run registration through enrops.
      </>
    ) : (
      <>
        Families sign{" "}
        {waivers.map((w, i) => (
          <span key={w.id}>
            {i > 0 && (i === waivers.length - 1 ? " and " : ", ")}
            <strong>{w.name}</strong>
          </span>
        ))}{" "}
        before they finish registering, if you run registration through enrops.
      </>
    );

  const policySentence = policy ? (
    <>
      {waiverSentence ? policyCopy.leadPrefix : policyCopy.leadPrefixAlone}
      <strong>{CANCELLATION_POLICY_LABEL}</strong>
      {policyCopy.leadSuffix}
    </>
  ) : null;

  return (
    <>
      {waiverSentence}
      {waiverSentence && policySentence ? " " : null}
      {policySentence}
    </>
  );
}

function ChoiceQuestion({ label, value, onChange, options }) {
  return (
    <div>
      <div style={{ ...labelStyle, fontSize: 14, marginBottom: 8 }}>{label}</div>
      <div style={{ display: "grid", gap: 8 }} role="radiogroup" aria-label={label}>
        {options.map((o) => {
          const selected = value === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(o.value)}
              style={{
                textAlign: "left",
                padding: "12px 14px",
                borderRadius: 10,
                cursor: "pointer",
                fontFamily: "inherit",
                background: selected ? "#EEEDFE" : "#fff",
                border: `1px solid ${selected ? BRIGHT : RULE}`,
                boxShadow: selected ? `inset 0 0 0 1px ${BRIGHT}` : "none",
              }}
            >
              <div style={{ fontSize: 14.5, fontWeight: 600, color: selected ? "#26215C" : INK }}>{o.label}</div>
              {o.help && <div style={{ fontSize: 12.5, color: MUTED, marginTop: 2 }}>{o.help}</div>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function CheckRow({ checked, onChange, label }) {
  return (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "5px 0", cursor: "pointer" }}>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ width: 18, height: 18, marginTop: 1, flex: "0 0 auto", accentColor: BRIGHT }}
      />
      <span style={{ fontSize: 13.5, color: INK, lineHeight: 1.5 }}>{label}</span>
    </label>
  );
}

const primaryBtn = {
  padding: "12px 20px",
  background: BRIGHT,
  color: "#fff",
  border: "none",
  borderRadius: 8,
  fontSize: 15,
  fontWeight: 600,
  fontFamily: "inherit",
  cursor: "pointer",
};

// The way OUT. Quiet on purpose - it sits next to the irreversible button and
// must not compete with it - but a real button, not a text link, because it is
// the only exit from this form that is not the sidebar.
const secondaryBtn = {
  padding: "12px 20px",
  background: "#fff",
  color: INK,
  border: `1px solid ${RULE}`,
  borderRadius: 8,
  fontSize: 15,
  fontWeight: 600,
  fontFamily: "inherit",
  cursor: "pointer",
};
