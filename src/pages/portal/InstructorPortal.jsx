// src/pages/portal/InstructorPortal.jsx
// Minimal instructor portal: magic-link sign-in, list of published assignments,
// Accept or Request Change per camp. Class detail + My Availability are v2.

import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import { supabase } from "../../lib/supabase";
import {
  dismissalSummary,
  aftercareReleaseLabel,
  WALKS_OR_BIKES,
  AFTERCARE,
  DISMISSAL_KIND_AFTERCARE,
  releaseConfirmationLine,
} from "../../lib/dismissal.js";
import PortalSwitcher from "../../components/PortalSwitcher.jsx";
import { displayFirstName } from "../../lib/instructorName";
import { roomDisplay } from "../../lib/roomLabel.js";
import { sortRosterRows, isOnRoster } from "../../lib/rosterOrder.js";
import { formatDayLabel } from "../../lib/programSchedule.js";
import { avatarUrl } from "../../lib/avatars";
import InstructorAvailabilityForm from "./InstructorAvailabilityForm.jsx";
import AfterschoolAvailabilityForm from "./AfterschoolAvailabilityForm.jsx";
import InstructorProfile from "./InstructorProfile.jsx";
import ClassPhotosSection from "./ClassPhotosSection.jsx";
import PartnerSharingCard from "./PartnerSharingCard.jsx";
import Chevron from "../../components/Chevron.jsx";
import WizardHost from "../onboarding/WizardHost.jsx";
import { fetchLegalDocument } from "../../lib/legalDoc.js";
import { isDocumentEnabled } from "../../lib/instructorDocuments.js";
import { loadTrainingConfig } from "../../lib/instructorTrainingConfig.js";
import { readInvokeError } from "../../lib/onboardingFetch.js";
import { scheduleCountLine } from "../../lib/scheduleCountLine.js";
import { attendanceSaveMessage } from "../../lib/studentCare.js";
import {
  groupPayStatus,
  friendlyPayStatus,
  payStage,
  distanceBonusStage,
  emptyStages,
} from "../../lib/instructorPayStatus.js";
import { earlyReleaseLine, formatTimeText } from "../../lib/timeText.js";
import { linkifyText } from "../../lib/linkifyText.jsx";
import { WAITLIST_STATUS } from "../../lib/waitlistState.js";
import PwaInstallButton from "../../components/pwa/PwaInstallButton.jsx";
import { ROSTER_PAIR_COLS, stayAllDayRole, markLiveHalves } from "../../lib/stayAllDay.js";
import { ROSTER_ADDON_COLS, rosterAddons } from "../../lib/campAddons.js";
import {
  readAuthRedirectError,
  clearAuthRedirectError,
  EXPIRED_LINK_MESSAGE,
  genericAuthErrorMessage,
} from "../../lib/authRedirectError.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";   // indigo - primary actions (Enrops default; tenant-skinnable later)
const VIOLET = "#8C88FF";
const CREAM = "#FBFBFB";
const CORAL = "#D9694F";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const OK_GREEN = "#3a7c3a";

// Week order for grouping recurring class_schedule rows (day_of_week is stored
// Title-Case, e.g. "Monday").
const WEEKLY_DAY_ORDER = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };

function fmt(date) {
  if (!date) return "";
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
}

function fmtShort(date) {
  if (!date) return "";
  return new Date(`${date}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// fmtTime lived here and split on ":" with no guard, so it assumed a 24-hour
// clock. camp_sessions.start_time is a Postgres `time` and really is 24-hour, so
// the camp screens were fine -- but programs.start_time is TEXT and the corpus is
// 12-hour ("2:35 PM"), which made Number("35 PM") NaN and printed "2:NaNam" to
// every instructor on every after-school class. Removed in favour of
// formatTimeText from lib/timeText.js, which handles both and whose own header
// asks new code to import it rather than add another copy. Proven equivalent on
// all 1440 possible 24-hour times before the swap, so camp display is unchanged.

function titleCase(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

function dollars(cents) {
  if (!cents) return "";
  if (cents % 100 === 0) return `$${cents / 100}`;
  return `$${(cents / 100).toFixed(2)}`;
}

// The route segments that are the PAGE, not a tenant. /instructor and
// /instructors are the tenant-less shortcuts; their first path segment must
// never be mistaken for an org slug. Kept next to the component that reads it
// so the two cannot drift, and matched against App.jsx's route table.
const TENANTLESS_PORTAL_SEGMENTS = new Set(["instructor", "instructors"]);

/**
 * Where a sign-in link should return someone: the portal they are signing in
 * FROM, at the same tenant spelling they used.
 *
 * ONE definition, used by both the magic-link and the Google paths, because
 * they had identical copies of this and only fixing one would have left the bug
 * alive on the other door.
 *
 * The tenant-less guard is the whole point. Deriving the slug from the raw first
 * path segment means "/instructor" yields the literal word "instructor", so the
 * return URL became "/instructor/instructor" — which then MATCHES
 * /:slug/instructor with slug="instructor", so routeSlug is truthy and the guard
 * in the component is bypassed entirely. Downstream that shows "instructor ·
 * onboarding" in the header, links the portal switcher at /instructor/dashboard,
 * and reports org_slug "instructor" to analytics. Worse, if the auth redirect
 * allowlist is path-scoped rather than a wildcard, the link never sends at all —
 * and this is the exact URL an instructor types on a phone, which is the reason
 * the tenant-less route exists.
 */
function portalReturnUrl() {
  const seg = window.location.pathname.split("/").filter(Boolean)[0];
  if (seg && !TENANTLESS_PORTAL_SEGMENTS.has(seg)) {
    return `${window.location.origin}/${seg}/instructor`;
  }
  // Tenant-less (or bare) path: return to where they already are. The portal
  // resolves the real org from the instructor's own record.
  return `${window.location.origin}${window.location.pathname}`;
}

// The body of a failed edge-function call.
//
// supabase.functions.invoke returns { data: null, error: FunctionsHttpError }
// for ANY non-2xx response — it only parses the body inside its `response.ok`
// branch — so `data` is null on every error path and a branch keyed on
// `data?.error` can never run. This file had four such branches; the only one
// that ever fired was the race outcome, and that only because the server
// deliberately returns it as a 200. The real body is on the error's context,
// which is the shape AfterschoolSchedule.jsx:1527 and CalendarsList.jsx:854
// already use — this file should have copied it from there.
async function fnErrorBody(fnErr) {
  try { return (await fnErr?.context?.json?.()) ?? null; } catch { return null; }
}

export default function InstructorPortal() {
  // Unified home for everything instructor: sign-in, onboarding wizard,
  // schedule, profile. The phase machine routes between sub-states.
  //
  //   loading      -> initial render before session check
  //   login        -> not signed in; render sign-in surface
  //   linking      -> session exists; fetching instructor + onboarding rows
  //   onboarding   -> overall_status indicates wizard needed; render WizardHost
  //   ready        -> onboarded contractor; render schedule + profile
  //   error        -> unrecoverable load failure
  const navigate = useNavigate();
  // The slug can come from the route param (/:slug/instructor) or be absent
  // entirely (/instructor and /instructors, the tenant-less shortcuts people type
  // on a phone). Used ONLY as a placeholder until the authoritative slug resolves
  // from the instructor's own organization_id — it never decides whose portal
  // this is.
  //
  // The first-path-segment fallback must NOT fire on the tenant-less routes: for
  // "/instructor" that segment is the literal word "instructor", which would be
  // taken for a tenant slug and briefly render a portal claiming to belong to a
  // provider called "instructor". Empty is the honest placeholder — it says "not
  // known yet", which is exactly true until the org read returns.
  const { slug: routeSlug } = useParams();
  const location = useLocation();
  const firstSegment = location.pathname.split("/").filter(Boolean)[0] || "";
  const pathSlug = routeSlug || (TENANTLESS_PORTAL_SEGMENTS.has(firstSegment) ? "" : firstSegment);
  const [phase, setPhase] = useState("loading");
  const [email, setEmail] = useState("");
  const [sendBusy, setSendBusy] = useState(false);
  const [sendMsg, setSendMsg] = useState("");
  const [error, setError] = useState("");
  // Something the instructor should read that is NOT a failure. Kept separate
  // from `error` so it does not render in the coral you-did-something-wrong box.
  const [notice, setNotice] = useState("");
  // Set when the signed-in address has no instructor record (link-instructor
  // 404), or belongs to someone else's record (409). Holds the address they
  // ACTUALLY signed in with, which is the one fact that lets them fix it
  // themselves — see the wrongAccount screen. Survives signOut deliberately so
  // the login screen can keep explaining it; cleared only on a real sign-in.
  const [wrongAccount, setWrongAccount] = useState(null); // { email, status }
  const [instructor, setInstructor] = useState(null);
  const [onboarding, setOnboarding] = useState(null);
  // Authoritative tenant slug for this instructor's org (from the public
  // directory, keyed on their organization_id) — used for every portal URL so
  // we never hardcode a tenant. Seeds from the route slug (/:slug/instructor)
  // until the authoritative value resolves.
  const [orgSlug, setOrgSlug] = useState(pathSlug);
  // Instructor-facing background-check config for this org (enabled flag +
  // provider name/link/instructions). Drives the wizard's background-check step.
  const [backgroundCheck, setBackgroundCheck] = useState(null);
  // { <document_key>: boolean } from public_org_directory. Read via
  // isDocumentEnabled — an absent key means ON.
  const [documentConfig, setDocumentConfig] = useState({});
  const [orgName, setOrgName] = useState("");
  // Defaults FALSE here, unlike the wizard's own default, because this only ever
  // takes effect once the directory read has succeeded — and a portal that has
  // not resolved its org yet must not flash a payment-setup step at an
  // instructor whose provider does not use Stripe.
  const [stripePayEnabled, setStripePayEnabled] = useState(false);
  // Training step for the wizard embedded below. Defaults FALSE for the same
  // reason as stripePayEnabled — but note the asymmetry that made this a live
  // bug: leaving it false is NOT the safe side. The server gate still requires
  // `training_completed` whenever the org has training on with an active
  // required video, so a false here means the step is never shown and onboarding
  // can never complete. Both doors must set it. See instructorTrainingConfig.js.
  const [trainingEnabled, setTrainingEnabled] = useState(false);
  const [trainingVideos, setTrainingVideos] = useState([]);
  const [assignments, setAssignments] = useState([]);
  const [coInstructors, setCoInstructors] = useState({}); // { [camp_session_id]: [{ name, role, email, phone }] } — camp co-teachers
  const [coInstructorsProgram, setCoInstructorsProgram] = useState({}); // { [program_id]: [...] } — after-school co-teachers
  const [programAssignments, setProgramAssignments] = useState([]); // after-school offers
  const [activeTerm, setActiveTerm] = useState(null); // org's active_registration_term (past-class split)
  const [scheduleByProgram, setScheduleByProgram] = useState({}); // { [program_id]: [{date,kind,reason}] } — session dates + no-school days
  const [subAssignments, setSubAssignments] = useState([]); // assignment_substitutions where I'm the sub
  const [actingOn, setActingOn] = useState(null);
  const [subActingOn, setSubActingOn] = useState(null); // { id, action } for in-flight Accept/Decline
  const [changeFor, setChangeFor] = useState(null);
  const [changeText, setChangeText] = useState("");
  const [impersonating, setImpersonating] = useState(null);
  const [cycles, setCycles] = useState([]);
  const [editingCycleId, setEditingCycleId] = useState(null);
  const [afterschoolSurveys, setAfterschoolSurveys] = useState([]); // [{ term, opened_at, deadline, submitted_at }]
  const [editingTerm, setEditingTerm] = useState(null);
  const [view, setView] = useState("schedule");
  const [showPast, setShowPast] = useState(false);
  const [selectedAssignmentId, setSelectedAssignmentId] = useState(null);
  const [selectedProgramAssignmentId, setSelectedProgramAssignmentId] = useState(null);
  const [selectedSubId, setSelectedSubId] = useState(null);
  const [weeklyClasses, setWeeklyClasses] = useState([]); // class_schedule rows assigned to me (outside-registration tenants)
  // A failed magic link, read out of the URL fragment. Held in state (rather
  // than re-read at render) because we clear the fragment immediately, so the
  // URL is no longer the source of truth after the first pass.
  const [authLinkError, setAuthLinkError] = useState(null);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const params = new URLSearchParams(window.location.search);
        const asEmail = params.get("as");

        // Read the auth fragment BEFORE getSession(). This is the whole fix:
        // an expired link leaves a STALE session in place, so the session check
        // succeeds and the failure is never mentioned. That is how an expired
        // contractor invite came to be reported as "your account isn't fully
        // set up as an instructor yet" (2026-08-01).
        //
        // We record it and let the normal flow continue rather than forcing a
        // sign-out: someone with a working session who clicks an old link
        // should still land in their schedule, not be thrown back to login.
        // Each terminal phase below decides what, if anything, to say.
        const linkErr = readAuthRedirectError();
        if (linkErr) {
          if (mounted) setAuthLinkError(linkErr);
          clearAuthRedirectError(navigate);
        }

        const { data: { session } } = await supabase.auth.getSession();
        if (!mounted) return;
        if (!session?.user) {
          setPhase("login");
          return;
        }

        if (asEmail) {
          // Admin-impersonation path: fetch the named instructor and load their
          // view. Works only when the signed-in user is an org admin/owner —
          // RLS on instructors limits other roles.
          setPhase("linking");
          const { data: target, error: targetErr } = await supabase
            .from("instructors")
            .select("id, organization_id, first_name, last_name, preferred_name, email")
            .ilike("email", asEmail)
            .eq("is_active", true)
            .maybeSingle();
          if (!mounted) return;
          if (targetErr || !target) {
            setError(`No active instructor found for ${asEmail}. (Are you signed in as an admin of the right org?)`);
            setPhase("error");
            return;
          }
          setInstructor({
            instructor_id: target.id,
            organization_id: target.organization_id,
            first_name: target.first_name,
            last_name: target.last_name,
            preferred_name: target.preferred_name,
          });
          setImpersonating({ asEmail: target.email, signedInEmail: session.user.email });
          // Resolve the target org's real slug so portal URLs stay tenant-correct
          // even when an admin impersonates via /j2s/instructor?as=…
          if (target.organization_id) {
            // MUST select the same columns as the real sign-in path below, and
            // set every one of them. This is the second door into the portal, and
            // it has now been the source of the same bug twice: first it selected
            // only `slug`, so a preview listed every document regardless of which
            // ones the provider had switched off; then stripePayEnabled was added
            // to the other door and not this one, which would have hidden the
            // Stripe card and the W-9 row from an admin previewing an instructor
            // who genuinely has both. A preview that shows something different
            // from what the instructor sees is worse than no preview.
            //
            // If a config value is added to the select below, it belongs here in
            // the same edit.
            const { data: dir, error: dirErr } = await supabase
              .from("public_org_directory")
              .select("slug, name, background_check_public, instructor_documents_public, instructor_pay_enabled, training_enabled")
              .eq("id", target.organization_id)
              .maybeSingle();
            if (dirErr || !dir?.slug) {
              // Admin-only, so this degrades rather than blocks — but it must not
              // leave orgSlug empty. pathSlug is "" on the tenant-less routes, and
              // an empty slug renders "//dashboard" in the portal switcher. An
              // admin previewing from /instructor?as=… hits exactly that.
              console.error("[InstructorPortal] preview org directory unavailable", {
                organization_id: target.organization_id,
                reason: dirErr ? "read_failed" : "no_active_row",
              });
            }
            if (dir?.slug) setOrgSlug(dir.slug);
            if (dir?.name) setOrgName(dir.name);
            if (dir?.background_check_public) setBackgroundCheck(dir.background_check_public);
            if (dir?.instructor_documents_public) setDocumentConfig(dir.instructor_documents_public);
            // Not `if (dir?.…)` — false is a meaningful value here, and guarding
            // on truthiness would silently skip it for every provider that does
            // not use Stripe pay, which is most of them.
            setStripePayEnabled(dir?.instructor_pay_enabled === true);
            // Preview must show the same wizard the instructor gets, training
            // step included — that is the whole point of the comment above.
            //
            // AND IT MUST TREAT A FAILED READ THE SAME WAY. Accepting the
            // fallback `false` here would render the preview WITHOUT the training
            // step and tell the admin this instructor has no training to do,
            // while the server gate still blocks them on training_completed — the
            // preview would be confidently wrong about the exact thing it exists
            // to show. Admin-only, so it degrades loudly rather than blocking,
            // matching how this branch handles a failed directory read above.
            // Code-review finding #4.
            const t = await loadTrainingConfig(supabase, target.organization_id, dir?.training_enabled);
            if (t.error) {
              console.error("[InstructorPortal] preview training config unavailable", {
                organization_id: target.organization_id, error: t.error,
              });
              setError("We couldn't load this instructor's training settings, so the preview would be misleading. Please refresh.");
              setPhase("error");
              return;
            }
            setTrainingEnabled(t.trainingEnabled);
            setTrainingVideos(t.trainingVideos);
          }
          const targetInst = {
            instructor_id: target.id,
            organization_id: target.organization_id,
            first_name: target.first_name,
            last_name: target.last_name,
            preferred_name: target.preferred_name,
          };
          await Promise.all([loadAssignments(target.id), loadAfterschoolAssignments(target.id), loadSubAssignments(target.id), loadCycles(targetInst), loadAfterschoolSurveys(targetInst), loadWeeklyClasses(target.id)]);
          setPhase("ready");
          return;
        }

        // The signed-in address is PASSED IN, not read from state: setState is
        // async, so a setSignedInEmail() here would still be "" inside
        // linkAndLoad on this same tick — and an empty address is precisely
        // what the wrongAccount screen cannot work without.
        await linkAndLoad(session.user.email ?? "");
      } catch (err) {
        if (mounted) {
          setError(err.message ?? "Couldn't load.");
          setPhase("error");
        }
      }
    })();
    return () => { mounted = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function linkAndLoad(signedInEmail = "") {
    setPhase("linking");
    setError("");
    try {
      const { data: linkData, error: linkErr } = await supabase.functions.invoke("link-instructor", {
        body: {},
      });
      if (linkErr || linkData?.error) {
        // READ THE FUNCTION'S OWN STATUS, don't just take linkErr.message.
        // supabase-js reports any non-2xx as a FunctionsHttpError whose message
        // is the fixed string "Edge Function returned a non-2xx status code",
        // so link-instructor's real answer — 404 "no instructor record for this
        // email" — never reached the UI. The friendly() mapper below matched
        // that jargon and rendered "your account isn't fully set up as an
        // instructor yet", which tells someone to go ask their operator for an
        // invite they already have.
        //
        // That is what happened to an instructor on 2026-08-26: invited on her
        // .edu address, she tapped "Continue with Google", the account chooser
        // handed us her personal gmail, and the portal never mentioned WHICH
        // address it had failed on. The only button was "Sign out and try
        // again", which returned her to a screen whose most prominent control
        // is the same Google button — a loop with no exit that reads, from the
        // instructor's side, as "it won't keep me signed in".
        const { status, body } = await readInvokeError(linkErr);
        // 404: no instructor row for this address. 409: the row belongs to a
        // different auth account. Both are "you are signed in as the wrong
        // person", both are fixable by the instructor, and neither is fixable
        // without naming the address — so they get a screen instead of the
        // generic error string.
        if (status === 404 || status === 409) {
          setWrongAccount({ email: signedInEmail, status });
          setPhase("wrongAccount");
          return;
        }
        throw new Error(
          linkData?.error ?? body?.error ?? linkErr?.message ?? "Couldn't find your instructor record.",
        );
      }
      // Linked. Drop any stale "wrong address" notice from an earlier attempt —
      // they have now signed in as someone we can actually find, so the login
      // screen must not keep warning about the address they abandoned.
      setWrongAccount(null);
      // Fetch the full instructor row for profile fields (RLS self-read).
      const { data: full } = await supabase
        .from("instructors")
        .select("id, first_name, last_name, preferred_name, email, phone, photo_url, shirt_size, first_aid_cpr_url, first_aid_cpr_expires_at, contractor_tier, organization_id")
        .eq("id", linkData.instructor_id)
        .maybeSingle();
      const fullInstructor = { ...linkData, ...(full ?? {}) };
      setInstructor(fullInstructor);

      // Resolve this org's real slug + instructor-facing background-check config
      // from the public directory (keyed on the instructor's organization_id).
      // The slug drives every portal URL below so we never hardcode a tenant.
      let resolvedSlug = pathSlug;
      if (fullInstructor.organization_id) {
        const { data: dir, error: dirErr } = await supabase
          .from("public_org_directory")
          .select("slug, name, background_check_public, active_registration_term, instructor_documents_public, instructor_pay_enabled, training_enabled")
          .eq("id", fullInstructor.organization_id)
          .maybeSingle();
        // FOUR org facts come out of this one read, and the fallbacks below are
        // not harmless defaults — they are wrong answers wearing a default's
        // clothes. Slug would fall back to the slug TYPED IN THE URL, so portal
        // identity would come from whatever address the instructor opened rather
        // than from their own org. Background check would fall back to enabled,
        // putting that step back into the embedded wizard for an org that
        // deliberately switched it off. Documents would fall back to all-on.
        //
        // The read fails wholesale on any environment missing migration 20260812a
        // (PostgREST 400s a select naming an absent column), so this is a real
        // path, not a theoretical one. Fail visibly instead of quietly running the
        // portal on four substituted facts.
        // NO `if (mounted)` GUARD HERE, deliberately. `mounted` belongs to the
        // useEffect above and is not in scope inside linkAndLoad — referencing it
        // would throw a ReferenceError and turn this handled error into a hard
        // crash, on precisely the path this branch exists to handle. The rest of
        // linkAndLoad sets phase directly (see its catch), so this matches.
        // NO ROW COUNTS AS FAILURE, NOT AS "USE THE DEFAULTS".
        //
        // maybeSingle() returns { data: null, error: null } when nothing matches,
        // and public_org_directory only exposes orgs with status = 'active'. So a
        // paused or archived org produced no row, no error, and fell straight
        // through into every fallback the comment above calls a wrong answer:
        // background check back to enabled, documents back to all-on, and — since
        // pathSlug is now deliberately "" on the tenant-less routes — an empty
        // slug that renders "//onboarding/declined" and a "//dashboard" link in
        // the portal switcher. Guarding only dirErr covered half the hole.
        //
        // The message states the shared truth of both causes. It does not tell
        // the instructor their program is inactive: we know the row is missing,
        // not why, and being wrong about that to someone already stuck is worse
        // than being vague.
        if (dirErr || !dir?.slug) {
          console.error("[InstructorPortal] org directory unavailable", {
            organization_id: fullInstructor.organization_id,
            reason: dirErr ? "read_failed" : "no_active_row",
            dirErr,
          });
          setError("We couldn't load your program's details. Please refresh, or reach out to your Program Manager if this keeps happening.");
          setPhase("error");
          return;
        }
        resolvedSlug = dir.slug;
        setOrgSlug(resolvedSlug);
        setBackgroundCheck(dir?.background_check_public ?? { enabled: true });
        // The documents drawer lists reference copies of the same documents the
        // wizard collects, so it has to respect the same on/off choices — a
        // provider who switched the attendance policy off would otherwise still
        // see it advertised here, and opening it would tell their instructor to
        // "contact your admin" about a document that deliberately does not exist.
        // Absent (older deploy / missing column) resolves to all on, unchanged.
        setDocumentConfig(dir?.instructor_documents_public ?? {});
        // For the signed agreement PDF's header, via the wizard embedded below.
        setOrgName(dir?.name ?? "");
        // Whether the embedded wizard shows the Stripe payment-setup step. Same
        // value the standalone wizard reads — this is the second door, and the
        // one that got missed last time.
        setStripePayEnabled(dir?.instructor_pay_enabled === true);
        setActiveTerm(dir?.active_registration_term ?? null);
        // THE STEP THIS DOOR USED TO DROP. WizardHost defaults trainingEnabled to
        // false, so before this the embedded wizard never rendered the training
        // step while the server gate kept requiring `training_completed` — the
        // instructor finished everything and parked one step short forever.
        // Treated like the directory read above: a failed video read is a wrong
        // answer, not a default, so it fails visibly rather than silently
        // stranding them.
        const t = await loadTrainingConfig(supabase, fullInstructor.organization_id, dir?.training_enabled);
        if (t.error) {
          setError("We couldn't load your program's details. Please refresh, or reach out to your Program Manager if this keeps happening.");
          setPhase("error");
          return;
        }
        setTrainingEnabled(t.trainingEnabled);
        setTrainingVideos(t.trainingVideos);
      }

      // Check onboarding status. If they're an unfinished contractor invite,
      // render the wizard inline instead of the schedule view.
      const { data: onboardingRow } = await supabase
        .from("contractor_onboarding_status")
        .select("overall_status, current_step, steps_completed, checkr_status, stripe_connect_status, stripe_payouts_enabled, stripe_connect_account_id, completed_at")
        .eq("instructor_id", linkData.instructor_id)
        .maybeSingle();

      if (onboardingRow?.overall_status === "declined") {
        navigate(`/${resolvedSlug}/onboarding/declined`, { replace: true });
        return;
      }
      if (onboardingRow?.overall_status === "abandoned") {
        navigate(`/${resolvedSlug}/onboarding/abandoned`, { replace: true });
        return;
      }

      // Statuses that render the wizard or its completion variant:
      // invited, in_progress, pending_background_check, pending_stripe,
      // payouts_disabled. The wizard's CompletionScreen handles the
      // pending_* and payouts_disabled states. 'complete' falls through to
      // the schedule view.
      //
      // EXCEPTION: instructors who have ever been complete (completed_at set)
      // keep schedule access regardless of current status. They earned it
      // once; a later regression (e.g., Stripe payouts disabled) shouldn't
      // boot them back into the wizard — they should see their schedule and
      // be told separately about whatever needs attention.
      const wizardStatuses = new Set([
        "invited",
        "in_progress",
        "pending_background_check",
        "pending_stripe",
        "payouts_disabled",
      ]);
      const everCompleted = Boolean(onboardingRow?.completed_at);
      if (onboardingRow && wizardStatuses.has(onboardingRow.overall_status) && !everCompleted) {
        setOnboarding(onboardingRow);
        setPhase("onboarding");
        return;
      }

      // No onboarding row OR overall_status='complete' OR 'not_invited':
      // they're a regular onboarded instructor; render the schedule.
      await Promise.all([loadAssignments(linkData.instructor_id), loadAfterschoolAssignments(linkData.instructor_id), loadSubAssignments(linkData.instructor_id), loadCycles(linkData), loadAfterschoolSurveys(linkData), loadWeeklyClasses(linkData.instructor_id)]);
      setPhase("ready");
    } catch (err) {
      setError(err.message ?? "Couldn't link your account.");
      setPhase("error");
    }
  }

  // Called when the wizard completes a step or status flips. Re-read
  // onboarding so phase can flip to 'ready' (showing the schedule) if
  // overall_status is now 'complete'.
  async function refetchOnboardingStatus() {
    if (!instructor?.id) return;
    const { data: row } = await supabase
      .from("contractor_onboarding_status")
      .select("overall_status, current_step, steps_completed, checkr_status, stripe_connect_status, stripe_payouts_enabled, stripe_connect_account_id, completed_at")
      .eq("instructor_id", instructor.id)
      .maybeSingle();
    if (!row) return;
    setOnboarding(row);
    if (row.overall_status === "complete" || row.completed_at) {
      // Either freshly complete or already-been-complete — drop into the
      // schedule view immediately.
      await Promise.all([loadAssignments(instructor.id), loadAfterschoolAssignments(instructor.id), loadSubAssignments(instructor.id), loadCycles(instructor), loadAfterschoolSurveys(instructor), loadWeeklyClasses(instructor.id)]);
      setPhase("ready");
    }
  }

  // Re-fetch the instructor row (used after Profile saves changes so the
  // schedule view reflects updated avatar / preferred name without a full
  // page reload).
  async function refetchInstructor() {
    if (!instructor?.instructor_id && !instructor?.id) return;
    const id = instructor.instructor_id ?? instructor.id;
    const { data: full } = await supabase
      .from("instructors")
      .select("id, first_name, last_name, preferred_name, email, phone, photo_url, shirt_size, first_aid_cpr_url, first_aid_cpr_expires_at, contractor_tier")
      .eq("id", id)
      .maybeSingle();
    if (full) setInstructor((cur) => ({ ...cur, ...full }));
  }

  async function loadAssignments(instructorId) {
    // Per amended spec §2.2: filter to active cycles + non-terminal statuses.
    // `published_at IS NOT NULL` already excludes 'proposed'; we additionally
    // exclude 'withdrawn'/'declined' so admin-removed rows don't linger on
    // the instructor's schedule. Cycle filter excludes archived prior-term
    // assignments (matters once FA26 lands; SU26-only today).
    const { data, error: aErr } = await supabase
      .from("camp_assignments")
      .select("id, status, role, distance_bonus_cents, flags, change_request_message, instructor_response_at, camp_session_id, camp_sessions(id, location_name, location_id, week_num, session_type, curriculum_id, curriculum_name, starts_on, ends_on, start_time, end_time, class_days, current_enrollment, ages_min, ages_max, cycle_id, scheduling_cycles:cycle_id(status), program_locations:location_id(id, name, address, contact_phone, room_number, arrival_instructions, dismissal_instructions)), instructor_offer_messages(id, sender_role, sender_instructor_id, message, created_at)")
      .eq("instructor_id", instructorId)
      .not("published_at", "is", null)
      .in("status", ["published", "change_requested", "confirmed"])
      .order("camp_sessions(starts_on)", { ascending: true });
    if (aErr) throw aErr;
    // Load everything; we partition into current vs archived at render time
    // so a "Show past camps" toggle can pull them in without a re-fetch.
    setAssignments(data ?? []);

    // Co-instructors on the same camp sessions (e.g. a lead's developing
    // instructor and vice-versa). camp_assignments RLS scopes instructors to
    // their own rows, so the co-instructor's name comes from a SECURITY DEFINER
    // RPC that self-scopes to sessions this instructor is actually on. Names
    // only — no contact info. Best-effort: a failure here never blocks the
    // schedule from rendering.
    const { data: coRows, error: coErr } = await supabase.rpc("get_my_camp_coinstructors");
    if (coErr) {
      console.warn("[loadAssignments] co-instructors fetch failed:", coErr.message);
      setCoInstructors({});
    } else {
      const bySession = {};
      for (const r of coRows ?? []) {
        (bySession[r.camp_session_id] ||= []).push({
          instructor_id: r.instructor_id, name: r.name, role: r.role, email: r.email, phone: r.phone,
        });
      }
      setCoInstructors(bySession);
    }
  }

  // Weekly recurring classes (class_schedule) this instructor is assigned to —
  // for outside-registration tenants whose schedule isn't term/offer-based.
  // Read-only: no accept/decline, it's just "what you teach each week". RLS
  // (instructor_self_read_class_schedule) scopes to this instructor's own rows.
  async function loadWeeklyClasses(instructorId) {
    const { data, error: wErr } = await supabase
      .from("class_schedule")
      .select("id, title, day_of_week, start_time, end_time, location_text, capacity, notes")
      .eq("instructor_id", instructorId)
      .eq("status", "active");
    if (wErr) {
      console.warn("[loadWeeklyClasses] failed:", wErr.message);
      setWeeklyClasses([]);
      return;
    }
    setWeeklyClasses(data ?? []);
  }

  // After-school offers (program_assignments). Mirrors loadAssignments but for
  // the term/program-shaped offer loop. Tagged kind:'program' so the shared
  // accept / request-change handlers route to respond-to-assignment with
  // program_assignment_id.
  async function loadAfterschoolAssignments(instructorId) {
    const { data, error: aErr } = await supabase
      .from("program_assignments")
      .select("id, status, role, distance_bonus_cents, flags, change_request_message, instructor_response_at, deadline, published_at, program_id, programs(id, status, curriculum, curriculum_id, day_of_week, class_days, start_time, end_time, session_count, term, room, program_location_id, program_locations:program_location_id(id, name, address, contact_phone, room_number, arrival_instructions, dismissal_instructions)), instructor_offer_messages(id, sender_role, sender_instructor_id, message, created_at)")
      .eq("instructor_id", instructorId)
      .not("published_at", "is", null)
      .in("status", ["published", "change_requested", "confirmed"]);
    if (aErr) {
      console.warn("[loadAfterschoolAssignments] failed:", aErr.message);
      setProgramAssignments([]);
      return;
    }
    // Sort by weekday then start time so multiple after-school classes render in a
    // sensible order (the query returns them unsorted / in PK order otherwise).
    const DAY_ORDER = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };
    const dayKey = (dow) => {
      if (dow == null) return 9;
      const n = Number(dow);
      if (!Number.isNaN(n)) return n === 0 ? 7 : n; // numeric 0=Sun..6=Sat
      return DAY_ORDER[String(dow).trim().toLowerCase()] ?? 9;
    };
    setProgramAssignments(
      // A CANCELLED OR UNPUBLISHED CLASS IS NOT ON ANYBODY'S SCHEDULE.
      // This filtered only the ASSIGNMENT status, never the class's own - so
      // cancelling a class removed it from the operator's board (which does
      // exclude cancelled) and left it sitting on the instructor's schedule, who
      // would turn up to teach it.
      //
      // UPDATE 2026-09-07: the "nothing has hit this yet" note that used to sit
      // here is no longer true. A cancelled J2S class at Astor now HAS a
      // confirmed instructor on it (1 of 5 cancelled prod programs), which is
      // what this filter is holding. The same day showed the filter was only
      // half the job: the pay side had no such check, so the cancelled class
      // kept seeding confirmations and an admin's "Confirm & pay" would pay a
      // session that never met. That guard lives in
      // supabase/functions/_shared/programRunning.ts, and it keeps the SAME
      // exclude list as this line. Change one, change the other - a Deno module
      // cannot be imported into the browser bundle, so this is two spellings of
      // one rule on purpose.
      //
      // Filtered here rather than in the query: a PostgREST filter on an embedded
      // table nulls the embed instead of dropping the row unless the join is
      // forced, which would leave an assignment with no class attached.
      (data ?? [])
        // Only the two statuses that can actually occur here: programs_status_check
        // is draft | open | closed | cancelled. "archived" belongs to
        // scheduling_cycles.status (isArchived, below), not to a program.
        .filter((a) => !["cancelled", "draft"].includes(a.programs?.status))
        .map((a) => ({ ...a, kind: "program" }))
        .sort((x, y) => {
          const dx = dayKey(x.programs?.day_of_week);
          const dy = dayKey(y.programs?.day_of_week);
          if (dx !== dy) return dx - dy;
          return String(x.programs?.start_time ?? "").localeCompare(String(y.programs?.start_time ?? ""));
        }),
    );

    // Per-program session schedule (meeting dates + skipped no-school days with
    // reasons) so the instructor sees the real dates their class meets, and why
    // a week is off. Best-effort; the card falls back to "all term" if absent.
    const programIds = [...new Set((data ?? []).map((a) => a.program_id).filter(Boolean))];
    if (programIds.length > 0) {
      const results = await Promise.all(
        programIds.map((pid) => supabase.rpc("derive_program_session_schedule", { p_program_id: pid })),
      );
      const map = {};
      programIds.forEach((pid, i) => {
        if (results[i]?.error) {
          console.warn("[loadAfterschoolAssignments] schedule fetch failed:", results[i].error.message);
        }
        // The RPC returns rows keyed entry_date/kind/reason/session_time; normalize
        // entry_date -> date so the card render matches the batch RPC's shape.
        // session_time is the EARLIER start on a kept early-release date — the one
        // day an instructor must not turn up at the usual time.
        map[pid] = (results[i]?.data || []).map((x) => ({
          date: x.entry_date, kind: x.kind, reason: x.reason,
          session_time: x.session_time, session_end_time: x.session_end_time,
        }));
      });
      setScheduleByProgram(map);
    } else {
      setScheduleByProgram({});
    }

    // After-school co-instructors (mirrors the camp path). Self-scoped RPC; names
    // + contact for the other instructor(s) on the same class. Best-effort.
    const { data: coRows, error: coErr } = await supabase.rpc("get_my_program_coinstructors");
    if (coErr) {
      console.warn("[loadAfterschoolAssignments] co-instructors fetch failed:", coErr.message);
      setCoInstructorsProgram({});
    } else {
      const byProgram = {};
      for (const r of coRows ?? []) {
        (byProgram[r.program_id] ||= []).push({
          instructor_id: r.instructor_id, name: r.name, role: r.role, email: r.email, phone: r.phone,
        });
      }
      setCoInstructorsProgram(byProgram);
    }
  }

  // Single-day sub assignments where this instructor is the SUB (not the
  // regular). Pending rows render as offer cards with Accept/Decline;
  // confirmed/taught rows render as sub days in the schedule.
  //
  // assignment_substitutions has no FK to camp_assignments/program_assignments
  // (polymorphic via parent_assignment_type, trigger-validated), so the parent
  // join can't be inlined in the select — we resolve in a second round-trip.
  async function loadSubAssignments(instructorId) {
    const { data: rows, error: sErr } = await supabase
      .from("assignment_substitutions")
      // decline_reason is what lets a CLOSED-OUT offer say so instead of
      // vanishing: it is read by closedOutOffers below, and a field read but
      // not selected is undefined rather than an error, which is how a branch
      // quietly stops firing. declined_at is deliberately NOT selected — the
      // card does not say when, and a column nothing reads is a claim that the
      // next person has to check.
      .select("id, date, status, sub_tier, notes, email_sent_at, decline_reason, parent_assignment_id, parent_assignment_type")
      .eq("sub_instructor_id", instructorId)
      .order("date", { ascending: true });
    if (sErr) {
      console.warn("[loadSubAssignments] failed:", sErr.message);
      setSubAssignments([]);
      return;
    }
    const all = rows ?? [];
    if (all.length === 0) { setSubAssignments([]); return; }

    // Parent camp/program display fields come from a SECURITY DEFINER resolver
    // (get_my_sub_details) that returns ONLY whitelisted fields — the sub never
    // reads the raw parent assignment row, which carries the regular instructor's
    // comp (distance_bonus_cents) and private decline/change notes. Reshape the
    // result back into the camp_parent / program_parent shape the sub cards and
    // detail view already expect, so nothing downstream changes.
    const { data: details, error: dErr } = await supabase.rpc("get_my_sub_details");
    if (dErr) console.warn("[loadSubAssignments] details fetch failed:", dErr.message);
    const bySubId = new Map((details ?? []).map((d) => [d.substitution_id, d]));

    const enriched = all.map((r) => {
      const d = bySubId.get(r.id) ?? null;
      const camp_parent = (r.parent_assignment_type === "camp" && d)
        ? {
            id: d.parent_assignment_id,
            instructor_id: d.covered_instructor_id,
            camp_sessions: d.session ? { ...d.session, program_locations: d.location ?? null } : null,
          }
        : null;
      const program_parent = (r.parent_assignment_type === "program" && d)
        ? {
            id: d.parent_assignment_id,
            instructor_id: d.covered_instructor_id,
            programs: d.session ? { ...d.session, program_locations: d.location ?? null } : null,
          }
        : null;
      return { ...r, camp_parent, program_parent };
    });
    setSubAssignments(enriched);
  }

  // Resolve the co-instructor list for a sub. loadAssignments /
  // loadAfterschoolAssignments populate these maps via SECURITY DEFINER RPCs
  // that (as of the sub-visibility fix) include sessions/programs the caller is
  // subbing on, so a sub sees the lead + whoever they're covering for.
  function subCoInstructors(s) {
    if (!s) return [];
    return s.parent_assignment_type === "camp"
      ? (coInstructors[s.camp_parent?.camp_sessions?.id] || [])
      : (coInstructorsProgram[s.program_parent?.programs?.id] || []);
  }

  // Load any open cycles (not archived) for this instructor's org plus a flag
  // for whether they've already filled out their availability for each. Used
  // to surface "Set up your availability" / "Update availability" banners.
  async function loadCycles(loadedInstructor) {
    if (!loadedInstructor?.organization_id || !loadedInstructor?.instructor_id) return;
    // Only surface cycles where the admin has actually opened the survey to
    // instructors. NULL availability_survey_opened_at = admin hasn't released
    // it yet, so the portal stays quiet about that cycle.
    const { data: cycleRows, error: cErr } = await supabase
      .from("scheduling_cycles")
      .select("id, name, cycle_type, starts_on, ends_on, weeks, status, availability_survey_opened_at, survey_deadline")
      .eq("organization_id", loadedInstructor.organization_id)
      .not("availability_survey_opened_at", "is", null)
      .order("starts_on", { ascending: true });
    if (cErr) {
      console.warn("Couldn't load cycles for availability survey:", cErr);
      return;
    }
    const ids = (cycleRows ?? []).map((c) => c.id);
    let submittedMap = {};
    if (ids.length > 0) {
      const { data: availRows } = await supabase
        .from("instructor_availability")
        .select("cycle_id, submitted_at")
        .eq("instructor_id", loadedInstructor.instructor_id)
        .in("cycle_id", ids);
      for (const r of availRows ?? []) submittedMap[r.cycle_id] = r.submitted_at;
    }
    setCycles((cycleRows ?? []).map((c) => ({
      ...c,
      submitted_at: submittedMap[c.id] ?? null,
    })));
  }

  async function loadAfterschoolSurveys(loadedInstructor) {
    if (!loadedInstructor?.organization_id || !loadedInstructor?.instructor_id) return;
    // Only surface terms where the admin has released the afterschool survey.
    const { data: stateRows, error: sErr } = await supabase
      .from("afterschool_survey_state")
      .select("term, opened_at, deadline")
      .eq("organization_id", loadedInstructor.organization_id)
      .order("opened_at", { ascending: true });
    if (sErr) {
      console.warn("Couldn't load afterschool surveys:", sErr);
      return;
    }
    const terms = (stateRows ?? []).map((r) => r.term);
    let submittedMap = {};
    if (terms.length > 0) {
      const { data: availRows } = await supabase
        .from("instructor_term_availability")
        .select("term, submitted_at")
        .eq("instructor_id", loadedInstructor.instructor_id)
        .in("term", terms);
      for (const r of availRows ?? []) submittedMap[r.term] = r.submitted_at;
    }
    setAfterschoolSurveys((stateRows ?? []).map((r) => ({
      ...r,
      submitted_at: submittedMap[r.term] ?? null,
    })));
  }

  async function handleSignIn(e) {
    e.preventDefault();
    if (!email) return;
    setSendBusy(true);
    setSendMsg("");
    setError("");
    // They have acted on the notice by requesting a link for a specific
    // address; the "Check your email" confirmation replaces it.
    setWrongAccount(null);
    try {
      // Return them to the portal they are signing in from — see portalReturnUrl.
      const returnTo = portalReturnUrl();
      const body = { email, redirect_to: returnTo, context: "instructor" };
      // One silent retry: the magic-link function can cold-start, and the first
      // invoke occasionally returns a transient non-2xx. Retrying once keeps a
      // one-off blip from ever reaching the instructor as an error.
      let data, fnErr;
      for (let attempt = 1; attempt <= 2; attempt++) {
        ({ data, error: fnErr } = await supabase.functions.invoke("auth-send-magic-link", { body }));
        if (!fnErr && !data?.error) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 900));
      }
      if (fnErr || data?.error) throw new Error("send_failed");
      setSendMsg(`Check ${email} for your sign-in link.`);
    } catch {
      // Never surface a raw SDK/edge message (e.g. "Edge Function returned a
      // non-2xx status code") — instructors get plain-language copy per the
      // no-tech-jargon rule.
      setError("We couldn't send your sign-in link just now. Please try again in a moment.");
    } finally {
      setSendBusy(false);
    }
  }

  async function handleGoogle() {
    setSendBusy(true);
    setError("");
    const returnTo = portalReturnUrl();
    const { error: err } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: returnTo },
    });
    if (err) {
      setError("We couldn't start Google sign-in just now. Please try again, or use the email link below.");
      setSendBusy(false);
    }
  }

  async function clearSessionState() {
    await supabase.auth.signOut();
    setInstructor(null);
    setAssignments([]);
    setCoInstructors({});
    setCoInstructorsProgram({});
    setProgramAssignments([]);
    setPhase("login");
  }

  async function signOut() {
    setWrongAccount(null);
    await clearSessionState();
  }

  // The wrongAccount screen's way out. Deliberately NOT signOut(): the whole
  // point is that the login screen keeps saying which address just failed, so
  // they don't land back on a screen whose biggest button is the same Google
  // one they already tried and repeat the loop.
  //
  // A SEPARATE FUNCTION rather than signOut({ keepNotice: true }), because
  // signOut is passed as a handler reference at eleven call sites in this file
  // (one onClick, ten onSignOut) — an options-object parameter would receive a
  // click Event at every one of them and quietly read as falsy.
  async function signOutKeepingNotice() {
    await clearSessionState();
  }

  // Chunk F: Accept + Request Change now route through respond-to-assignment.
  // Direct UPDATE on camp_assignments is being removed once this UI ships —
  // the edge function is the sole instructor write path going forward.
  async function reloadAssignmentLists() {
    if (!instructor?.instructor_id) return;
    await Promise.all([
      loadAssignments(instructor.instructor_id),
      loadAfterschoolAssignments(instructor.instructor_id),
    ]);
  }

  function assignmentIdKey(assignment) {
    return assignment?.kind === "program" ? "program_assignment_id" : "camp_assignment_id";
  }

  async function handleAccept(assignment) {
    setActingOn(assignment.id);
    setError("");
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "respond-to-assignment",
        { body: { [assignmentIdKey(assignment)]: assignment.id, action: "accept", ...(impersonating ? { acting_instructor_id: instructor.instructor_id } : {}) } }
      );
      if (fnErr || data?.error) {
        // already_confirmed is treated as success — admin or another tab
        // beat us to it. Refetch and move on.
        if (data?.error === "already_confirmed") {
          await reloadAssignmentLists();
          return;
        }
        if (data?.error === "assignment_closed" || data?.error === "forbidden") {
          // Admin withdrew it (or reassigned). Quiet refetch so the stale
          // card disappears with a small note.
          setError("That assignment is no longer available — your coordinator may have made a change.");
          await reloadAssignmentLists();
          return;
        }
        throw new Error(data?.error || fnErr?.message || "Couldn't accept.");
      }
      await reloadAssignmentLists();
    } catch (err) {
      setError(err.message ?? "Couldn't accept.");
    } finally {
      setActingOn(null);
    }
  }

  async function submitChangeRequest() {
    if (!changeFor || !changeText.trim()) return;
    setActingOn(changeFor.id);
    setError("");
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "respond-to-assignment",
        {
          body: {
            [assignmentIdKey(changeFor)]: changeFor.id,
            action: "request_change",
            message: changeText.trim(),
            ...(impersonating ? { acting_instructor_id: instructor.instructor_id } : {}),
          },
        }
      );
      if (fnErr || data?.error) {
        if (data?.error === "already_confirmed") {
          // Stale tab — they confirmed in another tab, then tried to
          // request change here. Treat as "actually you already accepted."
          setError("You already accepted this — refresh and you'll see it confirmed.");
          setChangeFor(null);
          setChangeText("");
          await reloadAssignmentLists();
          return;
        }
        if (data?.error === "assignment_closed" || data?.error === "forbidden") {
          setError("That assignment is no longer available — your coordinator may have made a change.");
          setChangeFor(null);
          setChangeText("");
          await reloadAssignmentLists();
          return;
        }
        throw new Error(data?.error || fnErr?.message || "Couldn't send your request.");
      }
      setChangeFor(null);
      setChangeText("");
      await reloadAssignmentLists();
    } catch (err) {
      setError(err.message ?? "Couldn't send your request.");
    } finally {
      setActingOn(null);
    }
  }

  async function handleSubMarkTaught(substitutionId) {
    setSubActingOn({ id: substitutionId, action: "mark" });
    // Clear the notice as well as the error, for the same reason the response
    // handler does: "someone else accepted this one first" is about a DIFFERENT
    // day, and leaving it sitting above the page while they mark a day they
    // really did teach is the sibling handler's rule applied inconsistently.
    setNotice("");
    setError("");
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "confirm-sub-delivery",
        { body: { substitution_id: substitutionId } },
      );
      if (fnErr || data?.error) {
        const body = await fnErrorBody(fnErr);
        throw new Error(
          body?.detail || body?.error || data?.detail || data?.error
            || fnErr?.message || "Couldn't mark this day.",
        );
      }
      await loadSubAssignments(instructor.instructor_id);
    } catch (err) {
      setError(err.message ?? "Couldn't mark this day.");
    } finally {
      setSubActingOn(null);
    }
  }

  async function handleSubResponse(substitutionId, action, declineReason) {
    setSubActingOn({ id: substitutionId, action });
    // Clear last time's notice too, or "someone else got that one" follows them
    // around the portal after they have moved on to a different offer.
    setNotice("");
    setError("");
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "respond-to-sub-offer",
        { body: { substitution_id: substitutionId, action, decline_reason: declineReason || undefined } },
      );
      if (fnErr || data?.error) {
        // Read the CODE off the error body, not off `data` — see fnErrorBody.
        const body = await fnErrorBody(fnErr);
        const code = body?.error ?? data?.error;
        if (code === "already_responded") {
          // Stale tab — refetch and move on.
          await loadSubAssignments(instructor.instructor_id);
          return;
        }
        if (code === "forbidden") {
          setError("That sub offer is no longer available.");
          await loadSubAssignments(instructor.instructor_id);
          return;
        }
        if (code === "time_conflict") {
          // Something else on their schedule that day overlaps this one: their
          // own class, a camp, or another day they are covering. Nothing is
          // broken and nothing they can fix by retrying, so this is an
          // explanation, not a failure they should read as their fault.
          // Same sentence as respond-to-sub-offer's detail (Jessica's wording,
          // 2026-10-21); subTimeConflictCopy.test.mjs keeps the two identical.
          setNotice(body?.detail
            || "This overlaps with another class on your schedule that day. Contact the office if that's wrong.");
          await loadSubAssignments(instructor.instructor_id);
          return;
        }
        throw new Error(
          body?.detail || code || fnErr?.message || "Couldn't send your response.",
        );
      }
      // SOMEBODY ELSE GOT THERE FIRST. A day can be offered to several people
      // and the first to accept takes it, so this is an ordinary outcome and the
      // server deliberately reports it as a success, not an error — which means
      // it arrives HERE, above the optimistic update below. Without this branch
      // that update marks the card "confirmed" for a class they did not get, and
      // the only thing that corrects it is a background refetch that says
      // nothing. They said yes; they are owed the real answer.
      if (data?.already_covered || data?.status === "covered_by_other") {
        setSubAssignments((prev) => prev.filter((s) => s.id !== substitutionId));
        // Worded for what they actually did. The same server answer arrives
        // whether they pressed Accept or Decline — the offer was closed out
        // before either — and thanking somebody for saying yes when they just
        // said no is worse than saying nothing.
        setNotice(action === "accept"
          ? "Someone else accepted this one first, so it's covered. Thanks for saying yes — nothing else to do."
          : "That one's already covered by someone else, so there's nothing to decline.");
        await loadSubAssignments(instructor.instructor_id);
        return;
      }
      // Optimistic local update so the card moves immediately — the re-fetch
      // below confirms, but avoids a stale-read window where the pending card
      // lingers after accept.
      setSubAssignments((prev) =>
        action === "decline"
          ? prev.filter((s) => s.id !== substitutionId)
          : prev.map((s) => s.id === substitutionId ? { ...s, status: "confirmed" } : s),
      );
      // Refresh the sub list AND the co-instructor maps: accepting flips the sub
      // to confirmed, which is what makes the parent camp readable and surfaces
      // the lead/co-instructors — those maps come from loadAssignments, so they'd
      // otherwise stay stale (lines blank) until a full reload.
      await Promise.all([
        loadSubAssignments(instructor.instructor_id),
        loadAssignments(instructor.instructor_id),
        loadAfterschoolAssignments(instructor.instructor_id),
      ]);
    } catch (err) {
      setError(err.message ?? "Couldn't send your response.");
    } finally {
      setSubActingOn(null);
    }
  }

  if (phase === "loading" || phase === "linking") {
    return <Shell><div style={{ color: MUTED, fontSize: 14, padding: 24 }}>Loading…</div></Shell>;
  }

  if (phase === "login") {
    return (
      <Shell>
        <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: 28, maxWidth: 400 }}>
          <h1 style={{ margin: "0 0 4px", fontSize: 22, fontWeight: 700, color: PURPLE }}>Instructor sign in</h1>
          <p style={{ margin: "0 0 18px", color: MUTED, fontSize: 14 }}>Sign in to view your schedule and respond to offers.</p>

          {/* The link they just clicked failed. Say so, right above the form
              that fixes it — not in a card further down the page, and never
              instead of the form. Absent when they arrived here normally. */}
          {authLinkError && (
            <div
              role="status"
              style={{ margin: "0 0 18px", padding: 12, borderRadius: 8, background: `${CORAL}14`, border: `1px solid ${CORAL}55`, color: INK, fontSize: 13, lineHeight: 1.5 }}
            >
              {authLinkError.isExpiredLink ? EXPIRED_LINK_MESSAGE : genericAuthErrorMessage(authLinkError)}
            </div>
          )}

          {/* Carried over from the wrongAccount screen through sign-out. It sits
              ABOVE the Google button on purpose: the address they used is the
              only thing that stops them tapping it again and repeating the same
              failure. */}
          {wrongAccount && (
            <div
              role="status"
              style={{ margin: "0 0 18px", padding: 12, borderRadius: 8, background: `${CORAL}14`, border: `1px solid ${CORAL}55`, color: INK, fontSize: 13, lineHeight: 1.5 }}
            >
              {wrongAccount.email
                ? <>You were signed in as <strong>{wrongAccount.email}</strong>, and that address isn&rsquo;t set up as an instructor. Use the address your program manager invited you on.</>
                : <>That account isn&rsquo;t set up as an instructor. Use the address your program manager invited you on.</>}
            </div>
          )}

          <button
            type="button"
            onClick={handleGoogle}
            disabled={sendBusy}
            style={{
              width: "100%",
              padding: "10px 14px",
              background: "#fff",
              color: INK,
              border: `1px solid ${RULE}`,
              borderRadius: 6,
              fontSize: 14,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: sendBusy ? "wait" : "pointer",
              opacity: sendBusy ? 0.7 : 1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
              marginBottom: 16,
            }}
          >
            <GoogleG />
            Continue with Google
          </button>
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            margin: "0 0 16px",
            color: MUTED,
            fontSize: 11,
            textTransform: "uppercase",
            letterSpacing: 0.6,
          }}>
            <span style={{ flex: 1, height: 1, background: RULE }} />
            or
            <span style={{ flex: 1, height: 1, background: RULE }} />
          </div>

          <form onSubmit={handleSignIn}>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              autoComplete="email"
              style={{
                width: "100%",
                padding: "10px 12px",
                border: `1px solid ${RULE}`,
                borderRadius: 6,
                fontSize: 14,
                fontFamily: "inherit",
                background: "#fff",
                color: INK,
                boxSizing: "border-box",
              }}
            />
            <button
              type="submit"
              disabled={sendBusy || !email}
              style={{
                marginTop: 12,
                width: "100%",
                padding: "10px 14px",
                background: BRIGHT,
                color: "#fff",
                border: "none",
                borderRadius: 6,
                fontSize: 14,
                fontWeight: 600,
                fontFamily: "inherit",
                cursor: sendBusy ? "wait" : "pointer",
                opacity: sendBusy ? 0.7 : 1,
              }}
            >
              {sendBusy ? "Sending…" : "Email me a sign-in link"}
            </button>
          </form>
          {sendMsg && (
            <div style={{ marginTop: 14, padding: 10, borderRadius: 6, background: `${OK_GREEN}1A`, color: OK_GREEN, fontSize: 13 }}>{sendMsg}</div>
          )}
          {error && (
            <div style={{ marginTop: 14, padding: 10, borderRadius: 6, background: `${CORAL}1A`, color: CORAL, fontSize: 13 }}>{error}</div>
          )}
        </div>
      </Shell>
    );
  }

  // Signed in fine, but as somebody we have no instructor record for. This used
  // to fall through to phase "error", which said "your account isn't fully set
  // up as an instructor yet" and offered one button: sign out and try again.
  // Neither half was true or useful — the account IS set up, just under a
  // different address, and "try again" returned them to the same Google button.
  if (phase === "wrongAccount") {
    const alreadyLinked = wrongAccount?.status === 409;
    return (
      <Shell>
        <div style={{ background: "#fff", border: `1px solid ${CORAL}`, borderRadius: 12, padding: 28, maxWidth: 540 }}>
          <h1 style={{ margin: "0 0 10px", fontSize: 20, fontWeight: 700, color: INK }}>
            You&rsquo;re signed in with a different email
          </h1>

          {/* CARRIED OVER FROM THE OLD "error" SCREEN, which rendered this and
              which this phase now intercepts. Dropping it would have rebuilt the
              exact bug the error screen was fixed for on 2026-08-01: a stale
              session plus a dead link, where the session check "succeeds" and
              the failed link is never mentioned. A stale session under the wrong
              address is precisely that shape, so the link error still goes
              FIRST and the address explanation follows it. */}
          {authLinkError && (
            <p style={{ color: INK, fontSize: 14, margin: "0 0 12px", lineHeight: 1.5, fontWeight: 600 }}>
              {authLinkError.isExpiredLink ? EXPIRED_LINK_MESSAGE : genericAuthErrorMessage(authLinkError)}
            </p>
          )}

          {wrongAccount?.email && (
            <p style={{ color: INK, fontSize: 14, margin: "0 0 12px", lineHeight: 1.5 }}>
              You signed in as <strong>{wrongAccount.email}</strong>.
            </p>
          )}

          <p style={{ color: MUTED, fontSize: 14, margin: "0 0 16px", lineHeight: 1.5 }}>
            {alreadyLinked
              ? "That instructor record is already connected to a different sign-in. Ask your program manager to check which email you're set up under."
              : "We don't have an instructor set up under that address. This usually happens when “Continue with Google” picks a personal Google account instead of the email your program manager invited you on."}
          </p>

          {!alreadyLinked && (
            <p style={{ color: MUTED, fontSize: 14, margin: "0 0 16px", lineHeight: 1.5 }}>
              Sign out, then enter your invited email address and we&rsquo;ll send you a sign-in link. That works whether or not it&rsquo;s a Google address.
            </p>
          )}

          {/* The same 404 covers a DEACTIVATED instructor, because
              link-instructor filters on is_active. We cannot tell the two apart
              from here, so the wrong-address explanation above stays hedged
              ("usually") and this line carries the other case. Being confidently
              wrong to someone already stuck is the failure mode this whole
              screen exists to end. */}
          {!alreadyLinked && (
            <p style={{ color: MUTED, fontSize: 14, margin: "0 0 20px", lineHeight: 1.5 }}>
              If that already is your invited address, check with your program manager that your instructor account is still active.
            </p>
          )}

          <button
            type="button"
            onClick={signOutKeepingNotice}
            style={{ padding: "10px 16px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 6, fontSize: 14, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }}
          >
            Sign out and use a different email
          </button>
        </div>
      </Shell>
    );
  }

  if (phase === "error") {
    // Map raw SDK / edge-function errors to human-readable copy. Per the
    // "no tech jargon" rule: "Edge Function returned a non-2xx status code"
    // is meaningless to an instructor. The common cause when an admin/owner
    // (no instructor row) lands here is just that — no instructor record —
    // so the friendlier message points them at what to do.
    const friendly = (() => {
      const raw = (error || '').toString();
      if (/non-2xx|edge function|status code/i.test(raw)) {
        return "Your account isn't fully set up as an instructor yet. If you're a contractor, ask your operator to send you an onboarding invite. If you're the operator, this is the instructor view — the admin tools live at the /admin page.";
      }
      if (/no.*instructor.*found|not an instructor/i.test(raw)) {
        return "We couldn't find an instructor record for you. Your operator may not have invited you yet, or you might be signed in with a different email.";
      }
      if (raw && raw.length < 120) return raw;
      return "Something went wrong loading your schedule. Try signing out and back in.";
    })();

    return (
      <Shell>
        <div style={{ background: "#fff", border: `1px solid ${CORAL}`, borderRadius: 12, padding: 28, maxWidth: 540 }}>
          <h1 style={{ margin: "0 0 6px", fontSize: 20, fontWeight: 700, color: INK }}>We couldn't load your schedule</h1>
          {/* This is the state that produced the original bug: a stale session
              plus an expired link. The session lookup "succeeded", so we fell
              through to "you're not set up as an instructor" and never
              mentioned the link — sending the person off to ask their operator
              for an invite that would not have helped. When a failed link is
              the likelier explanation, it goes FIRST, and the operator advice
              below is demoted to a maybe. */}
          {authLinkError && (
            <p style={{ color: INK, fontSize: 14, margin: "0 0 12px", lineHeight: 1.5, fontWeight: 600 }}>
              {authLinkError.isExpiredLink ? EXPIRED_LINK_MESSAGE : genericAuthErrorMessage(authLinkError)}
            </p>
          )}
          {authLinkError && (
            <p style={{ color: MUTED, fontSize: 13, margin: "0 0 4px", lineHeight: 1.5 }}>
              If a new link doesn&rsquo;t fix it:
            </p>
          )}
          {/* `friendly` is rendered verbatim in both branches. One of its cases
              returns a raw error string, so splicing it into a larger sentence
              (lower-casing its first letter, say) would mangle messages that
              start with an email address or a proper noun. Lead-in above, text
              untouched below. */}
          <p style={{ color: MUTED, fontSize: 14, margin: "0 0 16px", lineHeight: 1.5 }}>{friendly}</p>
          <button type="button" onClick={signOut} style={{ padding: "8px 14px", background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, fontSize: 13, fontFamily: "inherit", cursor: "pointer" }}>
            {authLinkError ? "Sign out and request a new link" : "Sign out and try again"}
          </button>
        </div>
      </Shell>
    );
  }

  // Wizard inline — unfinished contractor onboarding lives at this same
  // URL so it's one home for everything instructor-side. WizardHost dispatches
  // to the right screen (or the completion variant for pending_* statuses).
  if (phase === "onboarding") {
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        <WizardHost
          slug={orgSlug}
          instructor={{ ...instructor, id: instructor.id ?? instructor.instructor_id }}
          onboarding={onboarding}
          backgroundCheck={backgroundCheck}
          // SECOND ENTRY POINT. The same wizard is reachable from
          // /:slug/onboarding (OnboardingRouter) and from here, and the two pass
          // their own props — so a config threaded through only one of them is
          // live on one door and missing on the other, with nothing to show for
          // it either way. Whatever OnboardingRouter passes, this must pass too.
          documentConfig={documentConfig}
          orgName={orgName}
          stripePayEnabled={stripePayEnabled}
          trainingEnabled={trainingEnabled}
          trainingVideos={trainingVideos}
          onComplete={refetchOnboardingStatus}
          onDismiss={async () => {
            // Pending_* and payouts_disabled statuses won't flip to 'complete',
            // but the contractor still wants out of the completion card and
            // into the schedule view. Load schedule data and switch phases.
            await Promise.all([loadAssignments(instructor.id), loadAfterschoolAssignments(instructor.id), loadSubAssignments(instructor.id), loadCycles(instructor), loadAfterschoolSurveys(instructor), loadWeeklyClasses(instructor.id)]);
            setPhase("ready");
          }}
        />
      </Shell>
    );
  }

  // ready
  // Split current (cycle not archived) vs past (cycle archived).
  // Within current: needsResponse (published/change_requested) vs confirmed.
  const isArchived = (a) => a.camp_sessions?.scheduling_cycles?.status === "archived";
  const currentAssignments = assignments.filter((a) => !isArchived(a));
  const pastAssignments = assignments.filter(isArchived);
  const confirmedSubCount = subAssignments.filter((s) => s.status === "confirmed" || s.status === "taught").length;
  // An unanswered offer stops being an offer once its day has gone. Without the
  // date check, a 9/29 offer nobody answered still showed Accept/Decline on
  // 10/7. Days CLOSED before they arrive are cancelled server-side by
  // close_sub_offers_on_days_not_held; this covers the ones that simply passed.
  const openSubOffers = subAssignments.filter((s) => s.status === "pending" && s.date >= todayLocalISO());
  // Offers closed out because somebody else accepted first, for a day that has
  // not happened yet. 'covered_by_other' is written by accept_sub_offer alone —
  // it is the product's record that this person LOST A RACE, not that they
  // refused anything — so it is the only decline worth showing back to them.
  //
  // ...AND NOT a class-day they hold a LIVE row for. An admin can release a
  // cover and ask the closed-out person again, which leaves them holding BOTH
  // the old closed row and a fresh pending offer for the same day. Without this
  // the portal would show a live "can you cover this?" card and, above it,
  // "someone else accepted this one first, so it's covered" — about the same
  // class, on the same screen. The instructor would believe the second one.
  const liveSlotKeys = new Set(
    subAssignments
      .filter((s) => s.status === "pending" || s.status === "confirmed" || s.status === "taught")
      .map((s) => `${s.parent_assignment_id}:${s.date}`),
  );
  const closedOutOffers = subAssignments.filter((s) => (
    s.status === "declined"
    && s.decline_reason === "covered_by_other"
    && s.date >= todayLocalISO()
    && !liveSlotKeys.has(`${s.parent_assignment_id}:${s.date}`)
  ));
  const totalCount = currentAssignments.length + confirmedSubCount;
  const needsResponse = currentAssignments.filter(
    (a) => a.status === "published" || a.status === "change_requested"
  );
  const accepted = currentAssignments.filter((a) => a.status === "confirmed" && a.instructor_response_at);
  // After-school offers. "Past" = the class is outside the org's active term AND
  // its last session has gone by. The org's active term is the term OPEN FOR
  // REGISTRATION, which runs ahead of the term being TAUGHT: on 2026-10-14 WI27
  // was open while FA26 was mid-session, and a term-only test filed every fall
  // class - confirmed ones, and a freshly published offer with no Accept button -
  // under read-only "Past" for every instructor. So an unanswered offer is never
  // past, and a class with no session dates yet is never past (never wrongly hide
  // a live class). After-school has no explicit cycle-archive like camps.
  const isPastProgram = (a) => {
    if (a.status === "published" || a.status === "change_requested") return false;
    if (!activeTerm || !a.programs?.term || a.programs.term === activeTerm) return false;
    const dates = (scheduleByProgram[a.program_id] || [])
      .filter((x) => x?.kind === "session" && x.date)
      .map((x) => x.date);
    if (dates.length === 0) return false;
    return dates.reduce((max, d) => (d > max ? d : max)) < todayLocalISO();
  };
  const currentPrograms = programAssignments.filter((a) => !isPastProgram(a));
  const pastPrograms = programAssignments.filter(isPastProgram);
  const needsResponseAS = currentPrograms.filter(
    (a) => a.status === "published" || a.status === "change_requested"
  );
  const acceptedAS = currentPrograms.filter((a) => a.status === "confirmed" && a.instructor_response_at);

  // The header's one-line summary. currentPrograms, NOT programAssignments:
  // totalCount above is built from currentAssignments, so counting classes off
  // the unfiltered list had the two halves of one sentence measuring different
  // things — a finished spring class kept padding "your schedule" all autumn
  // while a finished camp correctly dropped off.
  const headerLine = scheduleCountLine(
    currentPrograms.length,
    totalCount,
    needsResponse.length + needsResponseAS.length,
  );

  // CPR cert expiry nudge: render a clickable pill if the cert is expired or
  // within 60 days of expiring. Tap → opens the profile screen where the
  // upload + expiry field live.
  const cprExpiresAt = instructor?.first_aid_cpr_expires_at;
  const cprPill = (() => {
    if (!cprExpiresAt) return null;
    const expiry = new Date(`${cprExpiresAt}T00:00:00`);
    const today = new Date(new Date().toDateString());
    const daysUntil = Math.floor((expiry - today) / 86_400_000);
    if (daysUntil < 0) return { label: "CPR expired — update", expired: true };
    if (daysUntil <= 60) return { label: `CPR expires in ${daysUntil}d`, expired: false };
    return null;
  })();

  // Cycles that are open + the instructor hasn't filled out availability yet,
  // or has but might want to update. We surface a banner per cycle.
  const editingCycle = editingCycleId ? cycles.find((c) => c.id === editingCycleId) : null;
  const needsSurvey = cycles.filter((c) => !c.submitted_at);
  const updatableSurveys = cycles.filter((c) => !!c.submitted_at && c.status !== "archived");
  const needsAfterschoolSurvey = afterschoolSurveys.filter((s) => !s.submitted_at);
  const updatableAfterschoolSurveys = afterschoolSurveys.filter((s) => !!s.submitted_at);

  // While editing availability for a cycle, hide the assignment list entirely.
  if (editingCycle) {
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        {impersonating && (
          <div style={{
            background: `${VIOLET}1F`,
            border: `1px solid ${VIOLET}`,
            borderRadius: 8,
            padding: "10px 14px",
            marginBottom: 14,
            fontSize: 13,
            color: INK,
            lineHeight: 1.5,
          }}>
            <strong>Admin preview</strong> — saving will write to <em>{impersonating.asEmail}</em>'s availability.
          </div>
        )}
        <InstructorAvailabilityForm
          instructor={instructor}
          cycle={editingCycle}
          onSaved={async () => {
            setEditingCycleId(null);
            await loadCycles(instructor);
          }}
          onCancel={() => setEditingCycleId(null)}
        />
      </Shell>
    );
  }

  // While editing afterschool availability for a term, hide the assignment list.
  if (editingTerm) {
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        {impersonating && (
          <div style={{
            background: `${VIOLET}1F`,
            border: `1px solid ${VIOLET}`,
            borderRadius: 8,
            padding: "10px 14px",
            marginBottom: 14,
            fontSize: 13,
            color: INK,
            lineHeight: 1.5,
          }}>
            <strong>Admin preview</strong> — saving will write to <em>{impersonating.asEmail}</em>'s availability.
          </div>
        )}
        <AfterschoolAvailabilityForm
          instructor={instructor}
          term={editingTerm}
          onSaved={async () => {
            setEditingTerm(null);
            await loadAfterschoolSurveys(instructor);
          }}
          onCancel={() => setEditingTerm(null)}
        />
      </Shell>
    );
  }

  if (view === "profile") {
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        {/* KEYED ON THE INSTRUCTOR. The profile's dirty baseline is state, not a
            memo keyed on the id, so a second instructor rendered into the SAME
            mounted component would be diffed against the first one's values and a
            field that happened to match would be dropped from the payload. Not
            reachable today — ?as= changes the URL and remounts — so this is a
            keyed remount rather than a rewrite: it restores structurally what the
            memo used to guarantee. */}
        <InstructorProfile
          key={instructor.id ?? instructor.instructor_id}
          instructor={{ ...instructor, id: instructor.id ?? instructor.instructor_id }}
          orgName={orgName}
          onBack={() => setView("schedule")}
          onSaved={refetchInstructor}
          previewOnly={!!impersonating}
        />
      </Shell>
    );
  }

  if (view === "documents") {
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        <DocumentsView onBack={() => setView("schedule")} documentConfig={documentConfig} stripePayEnabled={stripePayEnabled} />
      </Shell>
    );
  }

  if (view === "pay") {
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        <PayView
          instructorId={instructor.id ?? instructor.instructor_id}
          stripePayEnabled={stripePayEnabled}
          onBack={() => setView("schedule")}
        />
      </Shell>
    );
  }

  if (view === "assignment-detail") {
    const selected = assignments.find((a) => a.id === selectedAssignmentId);
    if (!selected) {
      // Assignment vanished (cycle archived, admin withdrew). Bounce back.
      setView("schedule");
      setSelectedAssignmentId(null);
      return null;
    }
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        <AssignmentDetailView
          assignment={selected}
          instructor={instructor}
          coInstructors={coInstructors[selected.camp_session_id] || []}
          onBack={() => { setView("schedule"); setSelectedAssignmentId(null); }}
        />
      </Shell>
    );
  }

  if (view === "afterschool-detail") {
    const selected = programAssignments.find((a) => a.id === selectedProgramAssignmentId);
    if (!selected) {
      setView("schedule");
      setSelectedProgramAssignmentId(null);
      return null;
    }
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        <AfterschoolDetailView
          assignment={selected}
          instructor={instructor}
          coInstructors={coInstructorsProgram[selected.program_id] || []}
          schedule={scheduleByProgram[selected.program_id] || []}
          onBack={() => { setView("schedule"); setSelectedProgramAssignmentId(null); }}
        />
      </Shell>
    );
  }

  if (view === "sub-detail") {
    const selectedSub = subAssignments.find((s) => s.id === selectedSubId);
    if (!selectedSub) {
      // Sub vanished (admin reassigned/withdrew). Bounce back.
      setView("schedule");
      setSelectedSubId(null);
      return null;
    }
    return (
      <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
        <SubDetailView
          sub={selectedSub}
          instructor={instructor}
          coInstructors={subCoInstructors(selectedSub)}
          onBack={() => { setView("schedule"); setSelectedSubId(null); }}
          onMarkTaught={() => handleSubMarkTaught(selectedSub.id)}
          markBusy={subActingOn?.id === selectedSub.id && subActingOn?.action === "mark"}
          error={error}
        />
      </Shell>
    );
  }

  return (
    <Shell slug={orgSlug} instructorName={displayFirstName(instructor)} onSignOut={signOut}>
      {impersonating && (
        <div style={{
          background: `${VIOLET}1F`,
          border: `1px solid ${VIOLET}`,
          borderRadius: 8,
          padding: "10px 14px",
          marginBottom: 14,
          fontSize: 13,
          color: INK,
          lineHeight: 1.5,
        }}>
          <strong>Admin preview</strong> — you're signed in as <em>{impersonating.signedInEmail}</em> and viewing <em>{impersonating.asEmail}</em>'s portal. Accept and Request change actions will fire on this instructor's behalf.
        </div>
      )}
      <PartnerSharingCard
        instructorId={instructor.id ?? instructor.instructor_id}
        organizationId={instructor.organization_id}
        orgName={orgName}
        previewOnly={!!impersonating}
      />
      {/* flexWrap IS THE FIX, not a tidy-up. This row had no wrap and the button
          block below is flexShrink: 0, so on a phone the four buttons claimed the
          width and the name block — which carries minWidth: 0 — was crushed to
          almost nothing. The greeting then broke one word per line: "Hi" sat
          alongside the buttons and "You / have / 0 / camps / on / your /
          schedule." ran down the page. Reported by both of Jeff's testers on
          2026-08-26 with screenshots, on names as short as "Dana", so this was
          never about long names.

          `flex: 1 1 260px` on the name block is what actually triggers the wrap:
          below 260px of available width the button block drops to its own line
          instead of squeezing its neighbour. */}
      <header style={{ marginBottom: 18, display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0, flex: "1 1 260px" }}>
          {instructor.photo_url && (
            <img
              src={avatarUrl(instructor.photo_url)}
              alt=""
              style={{ width: 44, height: 44, borderRadius: "50%", flexShrink: 0 }}
            />
          )}
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 24, fontWeight: 700, color: INK, letterSpacing: -0.3 }}>
              Hi {displayFirstName(instructor)} 👋
            </h1>
            {/* The old expression had TWO branches for four cases, and the
                fall-through said "camps". An after-school provider with nothing
                assigned yet was told "You have 0 camps on your schedule" — wrong
                noun and wrong tense at once (Jeff's tester Dana, 2026-08-26).
                A provider with both camps and classes was told everything was a
                camp. Every case now names what it actually is.

                Zero renders NOTHING, deliberately: the empty-state card directly
                below already says "No schedule yet. Your admin will email you
                when it's ready." A "you have nothing" line above it is the same
                sentence twice. */}
            {headerLine && (
              <p style={{ color: MUTED, margin: "4px 0 0", fontSize: 14 }}>{headerLine}</p>
            )}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap", justifyContent: "flex-end" }}>
          <PwaInstallButton />
          <button
            type="button"
            onClick={() => setView("pay")}
            style={{
              background: "transparent",
              border: `1px solid ${PURPLE}`,
              color: PURPLE,
              borderRadius: 6,
              padding: "6px 12px",
              fontSize: 12,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            Pay
          </button>
          <button
            type="button"
            onClick={() => setView("documents")}
            style={{
              background: "transparent",
              border: `1px solid ${PURPLE}`,
              color: PURPLE,
              borderRadius: 6,
              padding: "6px 12px",
              fontSize: 12,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            Documents
          </button>
          <button
            type="button"
            onClick={() => setView("profile")}
            style={{
              background: "transparent",
              border: `1px solid ${PURPLE}`,
              color: PURPLE,
              borderRadius: 6,
              padding: "6px 12px",
              fontSize: 12,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            My profile →
          </button>
        </div>
      </header>

      {error && (
        <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 12, borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
          {error}
        </div>
      )}

      {/* Not everything worth saying is a failure. Losing a first-come race is a
          normal outcome — somebody was simply quicker — and putting it in the
          coral box above would tell an instructor who did nothing wrong that
          something went wrong. */}
      {notice && (
        <div style={{ background: '#eef2ff', border: '1px solid #c7d0f5', color: '#333', padding: 12, borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
          {notice}
        </div>
      )}

      {cprPill && (
        <button
          type="button"
          onClick={() => setView("profile")}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            marginBottom: 14,
            padding: "6px 12px",
            background: cprPill.expired ? `${CORAL}1F` : `${VIOLET}1F`,
            border: `1px solid ${cprPill.expired ? CORAL : VIOLET}`,
            borderRadius: 999,
            color: cprPill.expired ? CORAL : INK,
            fontSize: 12,
            fontWeight: 600,
            fontFamily: "inherit",
            cursor: "pointer",
          }}
        >
          {cprPill.label} →
        </button>
      )}

      {needsSurvey.length > 0 && (
        <div style={{ marginBottom: 18, display: "flex", flexDirection: "column", gap: 10 }}>
          {needsSurvey.map((c) => (
            <SurveyBanner
              key={c.id}
              cycle={c}
              onStart={() => setEditingCycleId(c.id)}
            />
          ))}
        </div>
      )}

      {needsAfterschoolSurvey.length > 0 && (
        <div style={{ marginBottom: 18, display: "flex", flexDirection: "column", gap: 10 }}>
          {needsAfterschoolSurvey.map((s) => (
            <AfterschoolSurveyBanner
              key={s.term}
              survey={s}
              onStart={() => setEditingTerm(s.term)}
            />
          ))}
        </div>
      )}

      {openSubOffers.length > 0 && (
        <Section title="Sub day offers">
          {openSubOffers.map((s) => (
            <SubOfferCard
              key={s.id}
              sub={s}
              coInstructors={subCoInstructors(s)}
              busy={subActingOn?.id === s.id}
              busyAction={subActingOn?.id === s.id ? subActingOn.action : null}
              onAccept={() => handleSubResponse(s.id, "accept")}
              onDecline={(reason) => handleSubResponse(s.id, "decline", reason)}
            />
          ))}
        </Section>
      )}

      {/* OFFERS SOMEBODY ELSE TOOK.
          A class-day can be offered to several people and the first to accept
          gets it; the rest are closed out in the same transaction. Until now
          their card simply DISAPPEARED at the next load — this section renders
          only pending and confirmed rows — so an instructor who had been asked
          on Monday found nothing on Tuesday and no sentence anywhere telling
          them why. The one person who learned the truth was whoever clicked
          Accept too late and got the notice at the top of the page.

          Only days that HAVE NOT HAPPENED YET. Once the class is past, "someone
          else covered it" is history and belongs nowhere near the list of
          things they are meant to act on.

          Only covered_by_other, never a decline they gave themselves: they know
          what they turned down, and repeating it back reads like an accusation. */}
      {closedOutOffers.length > 0 && (
        <Section title="Already covered by someone else">
          {closedOutOffers.map((s) => (
            <CoveredElsewhereCard key={s.id} sub={s} />
          ))}
        </Section>
      )}

      {(needsResponse.length > 0 || needsResponseAS.length > 0) && (
        <Section title="Needs your response">
          {needsResponse.map((a) => (
            <AssignmentCard
              key={a.id}
              assignment={a}
              coInstructors={coInstructors[a.camp_session_id] || []}
              messages={a.instructor_offer_messages || []}
              busy={actingOn === a.id}
              onAccept={() => handleAccept(a)}
              onRequestChange={() => { setChangeFor(a); setChangeText(""); }}
            />
          ))}
          {needsResponseAS.map((a) => (
            <AfterschoolAssignmentCard
              key={a.id}
              assignment={a}
              coInstructors={coInstructorsProgram[a.program_id] || []}
              schedule={scheduleByProgram[a.program_id] || []}
              messages={a.instructor_offer_messages || []}
              busy={actingOn === a.id}
              onAccept={() => handleAccept(a)}
              onRequestChange={() => { setChangeFor(a); setChangeText(""); }}
            />
          ))}
        </Section>
      )}

      {(accepted.length > 0 || acceptedAS.length > 0 || subAssignments.some((s) => s.status === "confirmed" || s.status === "taught")) && (
        <Section title="Confirmed schedule">
          {accepted.map((a) => (
            <AssignmentCard
              key={a.id}
              assignment={a}
              coInstructors={coInstructors[a.camp_session_id] || []}
              readOnly
              onOpen={() => { setSelectedAssignmentId(a.id); setView("assignment-detail"); }}
            />
          ))}
          {acceptedAS.map((a) => (
            <AfterschoolAssignmentCard key={a.id} assignment={a} coInstructors={coInstructorsProgram[a.program_id] || []} schedule={scheduleByProgram[a.program_id] || []} readOnly onOpen={() => { setSelectedProgramAssignmentId(a.id); setView("afterschool-detail"); }} />
          ))}
          {subAssignments.filter((s) => s.status === "confirmed" || s.status === "taught").map((s) => (
            <SubOfferCard
              key={s.id}
              sub={s}
              coInstructors={subCoInstructors(s)}
              readOnly
              onOpen={() => { setSelectedSubId(s.id); setView("sub-detail"); }}
            />
          ))}
        </Section>
      )}

      {weeklyClasses.length > 0 && (
        <Section title="Your weekly classes">
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {[...weeklyClasses]
              .sort((a, b) =>
                ((WEEKLY_DAY_ORDER[a.day_of_week] ?? 9) - (WEEKLY_DAY_ORDER[b.day_of_week] ?? 9)) ||
                (a.start_time || "").localeCompare(b.start_time || ""))
              .map((c) => {
                const time = [c.start_time, c.end_time].filter(Boolean).join(" – ");
                return (
                  <div key={c.id} style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 10, padding: "10px 14px" }}>
                    <div style={{ fontWeight: 700, color: INK, fontSize: 14 }}>{c.title}</div>
                    <div style={{ fontSize: 12.5, color: MUTED, marginTop: 2 }}>
                      {c.day_of_week}{time ? ` · ${time}` : ""}{c.location_text ? ` · ${c.location_text}` : ""}
                    </div>
                    {c.notes && <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>{c.notes}</div>}
                  </div>
                );
              })}
          </div>
        </Section>
      )}

      {currentAssignments.length === 0 && programAssignments.length === 0 && confirmedSubCount === 0 && needsSurvey.length === 0 && needsAfterschoolSurvey.length === 0 && pastAssignments.length === 0 && weeklyClasses.length === 0 && (
        <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: 28, color: MUTED, textAlign: "center" }}>
          No schedule yet. Your admin will email you when it's ready.
        </div>
      )}

      {(pastAssignments.length > 0 || pastPrograms.length > 0) && (
        <div style={{ marginTop: 24, paddingTop: 18, borderTop: `1px solid ${RULE}` }}>
          <button
            type="button"
            onClick={() => setShowPast((v) => !v)}
            style={{
              background: "transparent",
              border: "none",
              color: MUTED,
              fontSize: 12,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: "pointer",
              textTransform: "uppercase",
              letterSpacing: 0.6,
              padding: 0,
            }}
          >
            <Chevron open={showPast} color={BRIGHT} style={{ marginRight: 5, verticalAlign: "middle" }} /> Past camps &amp; classes ({pastAssignments.length + pastPrograms.length})
          </button>
          {showPast && (
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
              {pastAssignments.map((a) => (
                <AssignmentCard key={a.id} assignment={a} readOnly />
              ))}
              {pastPrograms.map((a) => (
                <AfterschoolAssignmentCard
                  key={a.id}
                  assignment={a}
                  coInstructors={coInstructorsProgram[a.program_id] || []}
                  schedule={scheduleByProgram[a.program_id] || []}
                  readOnly
                  onOpen={() => { setSelectedProgramAssignmentId(a.id); setView("afterschool-detail"); }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {updatableSurveys.length > 0 && (
        <div style={{ marginTop: 24, paddingTop: 18, borderTop: `1px solid ${RULE}` }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 8 }}>
            Your availability
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {updatableSurveys.map((c) => (
              <div key={c.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, fontSize: 13, color: INK }}>
                <span>
                  {cycleLabel(c)} <span style={{ color: MUTED }}>· submitted {fmtShort(c.submitted_at?.slice(0, 10))}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setEditingCycleId(c.id)}
                  style={{ background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, padding: "5px 10px", fontSize: 12, fontFamily: "inherit", cursor: "pointer" }}
                >
                  Update availability
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {updatableAfterschoolSurveys.length > 0 && (
        <div style={{ marginTop: 24, paddingTop: 18, borderTop: `1px solid ${RULE}` }}>
          <div style={{ fontSize: 11, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 8 }}>
            Your after-school availability
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {updatableAfterschoolSurveys.map((s) => (
              <div key={s.term} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, fontSize: 13, color: INK }}>
                <span>
                  {termLabel(s.term)} <span style={{ color: MUTED }}>· submitted {fmtShort(s.submitted_at?.slice(0, 10))}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setEditingTerm(s.term)}
                  style={{ background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, padding: "5px 10px", fontSize: 12, fontFamily: "inherit", cursor: "pointer" }}
                >
                  Update availability
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {changeFor && (
        <ChangeRequestDialog
          assignment={changeFor}
          value={changeText}
          onChange={setChangeText}
          busy={actingOn === changeFor.id}
          onSubmit={submitChangeRequest}
          onClose={() => { setChangeFor(null); setChangeText(""); }}
        />
      )}
    </Shell>
  );
}

function cycleLabel(cycle) {
  if (!cycle?.name) return "Cycle";
  const m = /^(SU|FA|WI|SP)(\d{2})$/.exec(cycle.name);
  if (!m) return cycle.name;
  const terms = { SU: "Summer", FA: "Fall", WI: "Winter", SP: "Spring" };
  return `${terms[m[1]]} 20${m[2]}`;
}

function SurveyBanner({ cycle, onStart }) {
  const title = cycleLabel(cycle);
  return (
    <div style={{
      background: `${VIOLET}1F`,
      border: `1px solid ${VIOLET}`,
      borderRadius: 10,
      padding: "14px 16px",
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 12,
      flexWrap: "wrap",
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: PURPLE, textTransform: "uppercase", letterSpacing: 0.6 }}>
          New: set up your availability
        </div>
        <div style={{ fontSize: 15, fontWeight: 700, color: INK, marginTop: 2 }}>
          Tell us when you can work this {title}
        </div>
        <div style={{ fontSize: 13, color: MUTED, marginTop: 2, lineHeight: 1.4 }}>
          {fmtShort(cycle.starts_on)} – {fmtShort(cycle.ends_on)} · ~2 minutes
          {cycle.survey_deadline && (
            <> · <span style={{ color: CORAL, fontWeight: 600 }}>please submit by {fmtShort(cycle.survey_deadline.slice(0, 10))}</span></>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={onStart}
        style={{
          padding: "9px 14px",
          background: BRIGHT,
          color: "#fff",
          border: "none",
          borderRadius: 6,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
      >
        Start
      </button>
    </div>
  );
}

function termLabel(term) {
  if (!term) return "Term";
  const m = /^(SU|FA|WI|SP)(\d{2})$/.exec(term);
  if (!m) return term;
  const terms = { SU: "Summer", FA: "Fall", WI: "Winter", SP: "Spring" };
  return `${terms[m[1]]} 20${m[2]}`;
}

function AfterschoolSurveyBanner({ survey, onStart }) {
  const title = termLabel(survey.term);
  return (
    <div style={{
      background: `${VIOLET}1F`,
      border: `1px solid ${VIOLET}`,
      borderRadius: 10,
      padding: "14px 16px",
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 12,
      flexWrap: "wrap",
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 11, fontWeight: 700, color: PURPLE, textTransform: "uppercase", letterSpacing: 0.6 }}>
          New: set up your after-school availability
        </div>
        <div style={{ fontSize: 15, fontWeight: 700, color: INK, marginTop: 2 }}>
          Tell us which days you can teach this {title}
        </div>
        <div style={{ fontSize: 13, color: MUTED, marginTop: 2, lineHeight: 1.4 }}>
          ~2 minutes
          {survey.deadline && (
            <> · <span style={{ color: CORAL, fontWeight: 600 }}>please submit by {fmtShort(survey.deadline.slice(0, 10))}</span></>
          )}
        </div>
      </div>
      <button
        type="button"
        onClick={onStart}
        style={{
          padding: "9px 14px",
          background: BRIGHT,
          color: "#fff",
          border: "none",
          borderRadius: 6,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
      >
        Start
      </button>
    </div>
  );
}

function Shell({ children, instructorName, onSignOut, slug: slugProp }) {
  // Prefer the caller-provided org slug (resolved from the instructor's org) so
  // the portal switcher points at the right tenant even when the URL slug is a
  // fallback like /j2s/instructor. Falls back to the URL param.
  const { slug: paramSlug = "" } = useParams();
  const slug = slugProp || paramSlug;
  return (
    <div style={{
      minHeight: "100vh",
      background: CREAM,
      fontFamily: "'Poppins', system-ui, sans-serif",
      color: INK,
      padding: "32px 16px",
    }}>
      <div style={{ maxWidth: 720, margin: "0 auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 22, gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
            <span style={{ fontWeight: 800, fontSize: 22, color: PURPLE, letterSpacing: -0.3 }}>Enrops</span>
            <span style={{ fontSize: 13, color: MUTED }}>Instructor portal</span>
          </div>
          {instructorName && onSignOut && (
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <PortalSwitcher current="instructor" slug={slug} />
              <button type="button" onClick={onSignOut} style={{ background: "transparent", border: `1px solid ${PURPLE}`, color: PURPLE, borderRadius: 6, padding: "5px 10px", fontSize: 12, fontFamily: "inherit", cursor: "pointer" }}>
                Sign out
              </button>
            </div>
          )}
        </div>
        {children}
      </div>
    </div>
  );
}

function Section({ title, children }) {
  return (
    <div style={{ marginBottom: 24 }}>
      <h2 style={{ margin: "0 0 10px", fontSize: 13, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6 }}>
        {title}
      </h2>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>{children}</div>
    </div>
  );
}

// Sub-day card. Pending rows render Accept/Decline. Confirmed/taught rows
// render read-only with the day's venue + lesson context + a single-day
// Mark Taught button (date-of or after). The component reads from either
// sub.camp_parent (camp sub) or sub.program_parent (afterschool sub) — set
// by loadSubAssignments.
// A day this instructor was asked about and somebody else got. Deliberately
// plain and actionless: there is nothing for them to do, and the only thing
// they need is to stop holding the afternoon. It reads as an answer to a
// question they were asked, not as a rejection — they very likely said yes and
// were simply slower, which is the whole point of asking several people.
function CoveredElsewhereCard({ sub }) {
  const isCamp = sub.parent_assignment_type === "camp";
  const sess = isCamp ? sub.camp_parent?.camp_sessions ?? null : null;
  const prog = !isCamp ? sub.program_parent?.programs ?? null : null;
  const loc = isCamp ? sess?.program_locations ?? null : prog?.program_locations ?? null;
  const curriculumName = isCamp ? (sess?.curriculum_name ?? "that camp") : (prog?.curriculum ?? "that class");
  const venueName = loc?.name ?? (isCamp ? sess?.location_name : null) ?? "";
  const friendlyDate = sub.date
    ? new Date(`${sub.date}T00:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })
    : "";

  return (
    <div style={{
      background: CREAM, border: `1px solid ${RULE}`, borderRadius: 12,
      padding: "14px 18px", marginBottom: 10,
    }}>
      <div style={{ fontSize: 15, fontWeight: 600, color: MUTED }}>{curriculumName}</div>
      <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>
        {friendlyDate}{venueName ? ` · ${venueName}` : ""}
      </div>
      {/* About THEIR OFFER, not about the state of the day. "So it's covered"
          was a claim that can go stale the moment an admin releases the cover,
          and this card has no way of knowing that happened — the instructor
          cannot see anybody else's rows. What stays true for ever is that
          somebody was quicker and their own offer was closed. */}
      <div style={{ fontSize: 13, color: INK, marginTop: 8 }}>
        Somebody else got to this one first, so your offer was closed. Nothing for you
        to do — thanks for being willing.
      </div>
    </div>
  );
}

function SubOfferCard({ sub, busy, busyAction, onAccept, onDecline, readOnly, onOpen, coInstructors = [] }) {
  const [declineOpen, setDeclineOpen] = useState(false);
  const [reason, setReason] = useState("");

  const isCamp = sub.parent_assignment_type === "camp";
  const coveredInstructorId = isCamp ? sub.camp_parent?.instructor_id : sub.program_parent?.instructor_id;
  const sess = isCamp ? sub.camp_parent?.camp_sessions ?? null : null;
  const prog = !isCamp ? sub.program_parent?.programs ?? null : null;
  const loc = isCamp ? sess?.program_locations ?? null : prog?.program_locations ?? null;

  const curriculumName = isCamp ? (sess?.curriculum_name ?? "this camp") : (prog?.curriculum ?? "this program");
  const venueName = loc?.name ?? (isCamp ? sess?.location_name : null) ?? "";
  // A program's start/end here are the class's times ON sub.date, early release
  // included - get_my_sub_details resolves them from the schedule.
  const startTime = isCamp ? sess?.start_time : prog?.start_time;
  const endTime = isCamp ? sess?.end_time : prog?.end_time;
  const timeRange = startTime && endTime ? `${fmtTimePretty(startTime)}–${fmtTimePretty(endTime)}` : (startTime ? fmtTimePretty(startTime) : "");
  const earlyReleaseDay = !isCamp && prog?.early_release === true;

  const friendlyDate = sub.date
    ? new Date(`${sub.date}T00:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })
    : "";

  return (
    <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "16px 18px", marginBottom: 10 }}>
      <div style={{ fontSize: 11, color: VIOLET, textTransform: "uppercase", letterSpacing: 0.6, fontWeight: 700, marginBottom: 4 }}>
        Sub · {sub.sub_tier === "lead" ? "Lead" : "Developing"}
      </div>
      <div style={{ fontSize: 15, fontWeight: 700, color: INK }}>{curriculumName}</div>
      {/* On an early-release day the time lives in the early-release sentence
          below, once - not also here in a second format. */}
      <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>
        {friendlyDate}{timeRange && !earlyReleaseDay ? ` · ${timeRange}` : ""}{venueName ? ` · ${venueName}` : ""}
      </div>
      {earlyReleaseDay && (
        <div style={{ fontSize: 13, color: INK, fontWeight: 600, marginTop: 4 }}>
          {earlyReleaseLine(startTime, endTime)}
        </div>
      )}
      {coInstructors.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <SubInstructorLines coInstructors={coInstructors} coveredInstructorId={coveredInstructorId} />
        </div>
      )}
      {/* Location + arrival/dismissal + notes render inline on the pending
          offer so the instructor can decide whether to accept. On the confirmed
          (read-only) card they move behind "View details" to keep the schedule
          list compact and consistent with the camp cards. */}
      {!readOnly && loc?.address && (
        <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>{loc.address}</div>
      )}
      {!readOnly && loc?.arrival_instructions && (
        <div style={{ fontSize: 13, color: INK, marginTop: 8 }}>
          <span style={{ color: MUTED, fontWeight: 600 }}>Arrival: </span>{loc.arrival_instructions}
        </div>
      )}
      {!readOnly && loc?.dismissal_instructions && (
        <div style={{ fontSize: 13, color: INK, marginTop: 4 }}>
          <span style={{ color: MUTED, fontWeight: 600 }}>Dismissal: </span>{loc.dismissal_instructions}
        </div>
      )}
      {!readOnly && sub.notes && (
        <div style={{ fontSize: 13, color: INK, marginTop: 8, padding: 10, background: CREAM, borderLeft: `3px solid ${VIOLET}`, borderRadius: 4 }}>
          <span style={{ color: MUTED, fontWeight: 600 }}>Note: </span>{sub.notes}
        </div>
      )}

      {readOnly ? (
        <>
          <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div style={{ fontSize: 12, color: sub.status === "taught" ? OK_GREEN : MUTED, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5 }}>
              {sub.status === "taught" ? "✓ Taught" : "✓ Accepted"}
            </div>
          </div>
          {onOpen && (
            <div style={{ marginTop: 10 }}>
              <button
                type="button"
                onClick={onOpen}
                style={{
                  background: "transparent",
                  border: "none",
                  color: PURPLE,
                  fontSize: 13,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                {isCamp ? "View details, roster, and materials →" : "View details →"}
              </button>
            </div>
          )}
        </>
      ) : (
        <div style={{ marginTop: 12, display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onAccept}
            disabled={busy}
            style={{ background: BRIGHT, color: "#fff", border: `1px solid ${BRIGHT}`, padding: "8px 14px", fontSize: 13, fontWeight: 600, borderRadius: 6, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}
          >
            {busy && busyAction === "accept" ? "Accepting…" : "Accept"}
          </button>
          <button
            type="button"
            onClick={() => setDeclineOpen((v) => !v)}
            disabled={busy}
            style={{ background: "transparent", color: CORAL, border: `1px solid ${CORAL}`, padding: "8px 14px", fontSize: 13, fontWeight: 600, borderRadius: 6, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}
          >
            Can't make it
          </button>
        </div>
      )}

      {declineOpen && !readOnly && (
        <div style={{ marginTop: 10, padding: 12, background: CREAM, border: `1px solid ${RULE}`, borderRadius: 6 }}>
          <div style={{ fontSize: 12, color: MUTED, fontWeight: 600, marginBottom: 6 }}>Anything you want to tell them? (optional)</div>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={2}
            maxLength={1000}
            placeholder="e.g. I'm out of town that day"
            style={{ width: "100%", padding: "8px 10px", fontSize: 13, border: `1px solid ${RULE}`, borderRadius: 6, fontFamily: "inherit", resize: "vertical", boxSizing: "border-box" }}
          />
          <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
            <button
              type="button"
              onClick={() => { setDeclineOpen(false); onDecline(reason.trim()); }}
              disabled={busy}
              style={{ background: CORAL, color: "#fff", border: `1px solid ${CORAL}`, padding: "6px 12px", fontSize: 12, fontWeight: 600, borderRadius: 6, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1 }}
            >
              {busy && busyAction === "decline" ? "Sending…" : "Send decline"}
            </button>
            <button
              type="button"
              onClick={() => { setDeclineOpen(false); setReason(""); }}
              disabled={busy}
              style={{ background: "transparent", color: MUTED, border: `1px solid ${RULE}`, padding: "6px 12px", fontSize: 12, borderRadius: 6, cursor: "pointer" }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// TWO time formats reach this function and it only ever handled one.
// camp_sessions.start_time is a Postgres `time` ("14:35:00"), which the 24-hour
// maths below parses. programs.start_time is 12-HOUR TEXT ("2:35 PM"), where
// Number("35 PM") is NaN - so every PROGRAM sub card and sub detail printed
// "2:NaNam-3:NaNam" and a sub covering a class could not see what time to turn
// up. Found on staging 2026-08-25 with a real sub assignment; it is on prod too.
//
// The 12-hour branch mirrors fmtTime in admin/AfterschoolSchedule.jsx, which has
// always handled both because it is the screen that displays programs. Same rule,
// second spelling - the class of bug this whole pass keeps finding.
function fmtTimePretty(t) {
  if (!t) return "";
  const twelve = /^\s*(\d{1,2}):(\d{2})\s*([AaPp])[Mm]\s*$/.exec(t);
  if (twelve) {
    const hr = parseInt(twelve[1], 10);
    const min = twelve[2];
    const ampm = twelve[3].toLowerCase() === "p" ? "pm" : "am";
    return min === "00" ? `${hr}${ampm}` : `${hr}:${min}${ampm}`;
  }
  const [h, m] = t.split(":").map(Number);
  // Anything that is neither format is returned as typed rather than as NaN:
  // an unreadable time is bad, an invented one is worse.
  if (Number.isNaN(h)) return t;
  const hr12 = ((h + 11) % 12) + 1;
  const ampm = h >= 12 ? "pm" : "am";
  return !m ? `${hr12}${ampm}` : `${hr12}:${String(m).padStart(2, "0")}${ampm}`;
}

function roleLabel(r) {
  return r === "developing" ? "Developing" : "Lead";
}

// Instructor lines for a SUB. A sub covers one instructor's slot for a single
// day, so the person whose day they're filling (the parent assignment's
// instructor) isn't on site that day — showing them under "Teaching with" would
// be wrong. Split them out as "Covering for" and hand the remaining instructor(s)
// — the ones actually there that day, e.g. the lead — to CoInstructorLine.
function SubInstructorLines({ coInstructors = [], coveredInstructorId }) {
  if (!coInstructors.length) return null;
  const covered = coveredInstructorId
    ? coInstructors.find((c) => c.instructor_id === coveredInstructorId) ?? null
    : null;
  const teammates = coInstructors.filter((c) => c.instructor_id !== coveredInstructorId);
  return (
    <div style={{ fontSize: 13, color: MUTED, lineHeight: 1.5 }}>
      {covered && (
        <div style={{ marginBottom: teammates.length ? 4 : 0 }}>
          Covering for <span style={{ color: INK, fontWeight: 600 }}>{covered.name}</span> ({roleLabel(covered.role)})
        </div>
      )}
      <CoInstructorLine coInstructors={teammates} />
    </div>
  );
}

// Names the other instructor(s) on the same camp/class — a lead sees their
// developing instructor, a developing instructor sees their lead — with each
// other's email + phone so co-teachers can coordinate directly.
function CoInstructorLine({ coInstructors = [] }) {
  if (!coInstructors.length) return null;
  return (
    <div style={{ fontSize: 13, color: MUTED, lineHeight: 1.5 }}>
      {coInstructors.map((c, i) => {
        const tel = c.phone ? c.phone.replace(/[^0-9+]/g, "") : "";
        return (
          <div key={`${c.instructor_id || c.name}-${i}`} style={{ marginTop: i > 0 ? 4 : 0 }}>
            Teaching with ({roleLabel(c.role)}){" "}
            <span style={{ color: INK, fontWeight: 600 }}>{c.name}</span>
            {(c.email || c.phone) && (
              <span>
                {" — "}
                {c.email && (
                  <a href={`mailto:${c.email}`} style={{ color: PURPLE, textDecoration: "underline" }}>{c.email}</a>
                )}
                {c.email && c.phone ? " · " : ""}
                {c.phone && (
                  <a href={`tel:${tel}`} style={{ color: PURPLE, textDecoration: "underline" }}>{c.phone}</a>
                )}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function AssignmentCard({ assignment, coInstructors = [], messages = [], busy, onAccept, onRequestChange, readOnly, onOpen }) {
  const s = assignment.camp_sessions;
  if (!s) return null;
  const role = assignment.role === "developing" ? "Developing" : "Lead";
  const statusColor =
    assignment.status === "confirmed" ? OK_GREEN :
    assignment.status === "change_requested" ? VIOLET :
    PURPLE;
  const statusLabel =
    assignment.status === "confirmed" ? "Confirmed ✓" :
    assignment.status === "change_requested" ? "Change requested — waiting on admin" :
    "Awaiting your response";

  // Per amended spec §4.4: when status is change_requested, look at the
  // newest message in the thread. If it's from admin (sender_role='admin'),
  // the instructor's "Request change" button re-enables — they can send
  // another change request OR accept the original offer. If the newest
  // message is the instructor's own (or there's no admin reply yet), the
  // Request Change button is disabled.
  const sortedMsgs = [...messages].sort(
    (a, b) => new Date(b.created_at) - new Date(a.created_at)
  );
  const latestMsg = sortedMsgs[0];
  const awaitingAdminReply =
    assignment.status === "change_requested" &&
    latestMsg?.sender_role === "instructor";
  const requestChangeDisabled = busy || awaitingAdminReply;

  return (
    <div style={{
      background: "#fff",
      border: `1px solid ${RULE}`,
      borderLeft: `3px solid ${statusColor}`,
      borderRadius: 8,
      padding: "14px 16px",
      display: "flex",
      flexDirection: "column",
      gap: 8,
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700, color: INK, lineHeight: 1.3 }}>
            {s.curriculum_name} <span style={{ fontWeight: 400, color: MUTED, fontSize: 12, marginLeft: 4 }}>· {role}</span>
          </div>
          <div style={{ fontSize: 13, color: MUTED, marginTop: 4, lineHeight: 1.4 }}>
            Week {s.week_num} · {fmtShort(s.starts_on)} – {fmtShort(s.ends_on)}<br />
            {s.location_name} · {titleCase(s.session_type)} {formatTimeText(s.start_time)}–{formatTimeText(s.end_time)}
          </div>
        </div>
        <span style={{ fontSize: 11, color: statusColor, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, textAlign: "right", maxWidth: 130, flexShrink: 0, lineHeight: 1.35 }}>
          {statusLabel}
        </span>
      </div>

      <CoInstructorLine coInstructors={coInstructors} />

      {assignment.distance_bonus_cents ? (
        <div style={{ fontSize: 13, color: PURPLE, fontWeight: 600 }}>
          + {dollars(assignment.distance_bonus_cents)} distance bonus
        </div>
      ) : null}

      {/* Message thread renders on change_requested cards. Read-only on
          instructor side; admin replies via offer-message-reply elsewhere. */}
      {assignment.status === "change_requested" && messages.length > 0 && (
        <div style={{ marginTop: 4, padding: 10, background: `${VIOLET}10`, border: `1px solid ${VIOLET}`, borderRadius: 6 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>
            Messages
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {[...messages]
              .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
              .map((m) => (
                <div key={m.id} style={{ fontSize: 13, color: INK, lineHeight: 1.4 }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: m.sender_role === "admin" ? PURPLE : MUTED, textTransform: "uppercase", letterSpacing: 0.5, marginRight: 6 }}>
                    {m.sender_role === "admin" ? "Admin" : "You"}
                  </span>
                  {m.message}
                </div>
              ))}
          </div>
        </div>
      )}

      {readOnly && onOpen && (
        <div style={{ marginTop: 4 }}>
          <button
            type="button"
            onClick={onOpen}
            style={{
              background: "transparent",
              border: "none",
              color: PURPLE,
              fontSize: 13,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: "pointer",
              padding: 0,
            }}
          >
            View details, roster, and materials →
          </button>
        </div>
      )}

      {!readOnly && (
        <div style={{ display: "flex", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onAccept}
            disabled={busy}
            style={{
              padding: "8px 14px",
              background: BRIGHT,
              color: "#fff",
              border: "none",
              borderRadius: 6,
              fontSize: 13,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: busy ? "wait" : "pointer",
              opacity: busy ? 0.6 : 1,
            }}
          >
            {busy ? "Saving…" : "Accept"}
          </button>
          <button
            type="button"
            onClick={onRequestChange}
            disabled={requestChangeDisabled}
            title={awaitingAdminReply ? "You already requested a change — wait for your coordinator to reply, then you can send another." : ""}
            style={{
              padding: "8px 14px",
              background: "transparent",
              color: PURPLE,
              border: `1px solid ${PURPLE}`,
              borderRadius: 6,
              fontSize: 13,
              fontWeight: 500,
              fontFamily: "inherit",
              cursor: requestChangeDisabled ? "not-allowed" : "pointer",
              opacity: requestChangeDisabled ? 0.5 : 1,
            }}
          >
            {assignment.status === "change_requested" ? "Send another change request" : "Request change"}
          </button>
        </div>
      )}
    </div>
  );
}

// Which room to show an instructor. TWO columns hold a room and this is the one
// place that decides between them: `programs.room` is per CLASS (typed in the
// program editor), `program_locations.room_number` is per SITE (typed in the
// location editor). This portal only ever read the site one, so on 2026-08-25,
// of 32 open FA26 classes, 15 had a room on the class that no instructor could
// see and 2 showed the instructor a DIFFERENT room from the one on their class.
//
// The class wins because it is the more specific fact, and Happy Valley Library
// is the proof rather than a data error: ONE site row serves 6 summer camp
// sessions AND 3 after-school classes. Its room_number is "Community Room B"
// because that is the SUMMER room; the after-school class carries "Community
// Room A". Neither is wrong and neither can be deleted - the site column cannot
// hold both, and camps read only the site row. Preferring the class here is what
// lets each audience see its own room. (Jessica, 2026-08-25: "i've been updating
// rooms in programs, not locations" - which was the correct instinct.)
//
// The site value stays as the fallback so the 4 classes carrying only a site
// room keep working. Camps keep the site room (no class room exists for them),
// though the camp detail view does pick up the new WORDING - see roomLabel.js.
//
// This does NOT fix the underlying two-boxes-one-fact problem - that is the
// locations/programs unification on the backlog. It stops instructors being the
// ones who pay for it.
// The rule itself now lives in src/lib/roomLabel.js, with 18 assertions and a
// mutation check behind it, because the roster email, the offer emails, the sub
// email and the admin roster all had to agree with this screen. This wrapper
// only adapts the (program, location) shape the components here already pass.
// It returns a FINISHED label - never add the word "Room" at a call site.
function roomForInstructor(program, location) {
  return roomDisplay(program?.room, location?.room_number);
}

function AfterschoolAssignmentCard({ assignment, coInstructors = [], schedule = [], messages = [], busy, onAccept, onRequestChange, readOnly, onOpen }) {
  const p = assignment.programs;
  const [showDates, setShowDates] = useState(false);
  if (!p) return null;

  const scheduleRows = Array.isArray(schedule) ? schedule : [];
  const sessionRows = scheduleRows.filter((x) => x?.kind === "session");
  const closureRows = scheduleRows.filter((x) => x?.kind === "no_school");
  const statusColor =
    assignment.status === "confirmed" ? OK_GREEN :
    assignment.status === "change_requested" ? VIOLET :
    PURPLE;
  const statusLabel =
    assignment.status === "confirmed" ? "Confirmed ✓" :
    assignment.status === "change_requested" ? "Change requested — waiting on admin" :
    "Awaiting your response";

  const sortedMsgs = [...messages].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  const latestMsg = sortedMsgs[0];
  const awaitingAdminReply = assignment.status === "change_requested" && latestMsg?.sender_role === "instructor";
  const requestChangeDisabled = busy || awaitingAdminReply;

  const when = [formatDayLabel(p), [p.start_time, p.end_time].filter(Boolean).join("–")].filter(Boolean).join(" · ");
  const loc = p.program_locations;

  return (
    <div style={{
      background: "#fff",
      border: `1px solid ${RULE}`,
      borderLeft: `3px solid ${statusColor}`,
      borderRadius: 8,
      padding: "14px 16px",
      display: "flex",
      flexDirection: "column",
      gap: 8,
    }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
        <div>
          <div style={{ fontSize: 16, fontWeight: 700, color: INK, lineHeight: 1.3 }}>
            {p.curriculum || "Class"} <span style={{ fontWeight: 400, color: PURPLE, fontSize: 12, marginLeft: 4 }}>· after-school</span>
            {assignment.role && <span style={{ fontWeight: 400, color: MUTED, fontSize: 12, marginLeft: 4 }}>· {titleCase(assignment.role)}</span>}
          </div>
          <div style={{ fontSize: 13, color: MUTED, marginTop: 4, lineHeight: 1.4 }}>
            {when} · <strong style={{ color: PURPLE, fontWeight: 600 }}>all term</strong><br />
            {loc?.name || ""}{roomForInstructor(p, loc) ? ` · ${roomForInstructor(p, loc)}` : ""}
          </div>
        </div>
        <span style={{ fontSize: 11, color: statusColor, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, textAlign: "right", maxWidth: 130, flexShrink: 0, lineHeight: 1.35 }}>
          {statusLabel}
        </span>
      </div>

      <CoInstructorLine coInstructors={coInstructors} />

      {sessionRows.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowDates((v) => !v)}
            style={{ padding: 0, background: "transparent", border: "none", color: PURPLE, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", textAlign: "left" }}
          >
            {showDates ? "▾ Hide class dates" : `▸ View class dates (${sessionRows.length} session${sessionRows.length === 1 ? "" : "s"}${closureRows.length > 0 ? `, ${closureRows.length} no-school day${closureRows.length === 1 ? "" : "s"}` : ""})`}
          </button>
          {showDates && (
            <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 2 }}>
              {(() => {
                let n = 0;
                return scheduleRows.map((x, idx) => {
                  const label = new Date(`${x.date}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
                  if (x.kind === "no_school") {
                    return (
                      <div key={`ns-${idx}`} style={{ fontSize: 13, color: MUTED, display: "flex", gap: 8 }}>
                        <span style={{ width: 92, flexShrink: 0, textDecoration: "line-through" }}>{label}</span>
                        <span style={{ fontStyle: "italic" }}>No school · {x.reason || "No class"}</span>
                      </div>
                    );
                  }
                  n += 1;
                  return (
                    <div key={`s-${idx}`} style={{ fontSize: 13, color: INK, display: "flex", gap: 8 }}>
                      <span style={{ width: 92, flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{label}</span>
                      <span style={{ color: MUTED }}>
                        Session {n}
                        {/* The one date that does NOT start at the class's usual
                            time. Said on the row, because this list is what an
                            instructor checks before a shift. */}
                        {x.reason === "Early release" && (
                          <span style={{ color: "#a16207", fontWeight: 600 }}>
                            {" · "}{earlyReleaseLine(x.session_time, x.session_end_time)}
                          </span>
                        )}
                      </span>
                    </div>
                  );
                });
              })()}
            </div>
          )}
        </div>
      )}

      {/* THE AFTER-SCHOOL gas line, and the browser twin of distanceBonusNote()
          in supabase/functions/_shared/offerCopy.ts. Deno and Vite cannot share a
          module across that boundary, so this is a deliberate copy on the same
          terms as _shared/waiverText.ts / src/lib/waiverText.js: if you reword
          one, reword the other.

          It says WHEN because as of 2026-09-14 the gas bonus pays on the LAST
          class of the program, not the first payout. "+ $50 distance bonus" with
          no timing is true but misleading to someone who then sees week one's pay
          land without it.

          The two camp cards in this file (AssignmentCard, AssignmentDetailView)
          deliberately still read "+ $X distance bonus": a camp's gas rides its
          single end-of-camp payout, which this change did not touch. */}
      {assignment.distance_bonus_cents ? (
        <div style={{ fontSize: 13, color: PURPLE, fontWeight: 600 }}>
          + {dollars(assignment.distance_bonus_cents)} distance bonus, paid with your last class
        </div>
      ) : null}

      {/* The offer email explains that we asked against their stated availability;
          this card is where they actually Accept or Request change, so it has to
          say the same thing. Same sentence as send-afterschool-offers and its two
          siblings — if you reword one, reword all four. flags is already in the
          portal's select, so this needs no query change.

          !readOnly is load-bearing, not tidiness. The read-only copy of this card
          is the one under "Confirmed schedule" (see the acceptedAS list), and that
          branch renders NO Accept / Request change buttons — only "View details".
          Showing the note there tells an instructor to request a change with no
          way to do it, on a class they already accepted. The note belongs to the
          moment of deciding, which is when the email sends it. */}
      {!readOnly && Array.isArray(assignment.flags) && assignment.flags.includes("availability_override") ? (
        <div style={{ fontSize: 12, color: MUTED, lineHeight: 1.5 }}>
          We know this falls outside the availability you gave us. No problem if it doesn&apos;t work, just request a change.
        </div>
      ) : null}

      {assignment.status === "change_requested" && messages.length > 0 && (
        <div style={{ marginTop: 4, padding: 10, background: `${VIOLET}10`, border: `1px solid ${VIOLET}`, borderRadius: 6 }}>
          <div style={{ fontSize: 11, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 6 }}>
            Messages
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {[...messages]
              .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
              .map((m) => (
                <div key={m.id} style={{ fontSize: 13, color: INK, lineHeight: 1.4 }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: m.sender_role === "admin" ? PURPLE : MUTED, textTransform: "uppercase", letterSpacing: 0.5, marginRight: 6 }}>
                    {m.sender_role === "admin" ? "Admin" : "You"}
                  </span>
                  {m.message}
                </div>
              ))}
          </div>
        </div>
      )}

      {!readOnly && (
        <div style={{ display: "flex", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onAccept}
            disabled={busy}
            style={{ padding: "8px 14px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 6, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: busy ? "wait" : "pointer", opacity: busy ? 0.6 : 1 }}
          >
            {busy ? "Saving…" : "Accept"}
          </button>
          <button
            type="button"
            onClick={onRequestChange}
            disabled={requestChangeDisabled}
            title={awaitingAdminReply ? "You already requested a change — wait for your coordinator to reply, then you can send another." : ""}
            style={{ padding: "8px 14px", background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, fontSize: 13, fontWeight: 500, fontFamily: "inherit", cursor: requestChangeDisabled ? "not-allowed" : "pointer", opacity: requestChangeDisabled ? 0.5 : 1 }}
          >
            {assignment.status === "change_requested" ? "Send another change request" : "Request change"}
          </button>
        </div>
      )}

      {readOnly && onOpen && (
        <div style={{ marginTop: 4 }}>
          {/* Match the camp card's text-link affordance + wording (was a bordered button). */}
          <button
            type="button"
            onClick={onOpen}
            style={{ background: "transparent", border: "none", color: PURPLE, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", padding: 0 }}
          >
            View details, roster, and materials →
          </button>
        </div>
      )}
    </div>
  );
}

// After-school class detail — mirrors the camp AssignmentDetailView, but keyed
// on program_id. Reuses RosterSection (parameterized) so instructors finally see
// who's enrolled + pickup/release info for weekly classes (the surface that was
// missing entirely).
function AfterschoolDetailView({ assignment, instructor, coInstructors = [], schedule = [], onBack }) {
  const p = assignment.programs;
  const when = p ? [formatDayLabel(p), [p.start_time, p.end_time].filter(Boolean).join("–")].filter(Boolean).join(" · ") : "";
  const loc = p?.program_locations;
  return (
    <div>
      <button type="button" onClick={onBack} style={{ background: "none", border: "none", color: PURPLE, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", padding: 0, marginBottom: 12 }}>
        ← Back to schedule
      </button>
      {/* Status banner mirrors the camp detail so an after-school instructor gets
          the same "this is locked in" reassurance + role. */}
      {(() => {
        const statusColor = assignment.status === "confirmed" ? OK_GREEN
          : assignment.status === "change_requested" ? VIOLET : PURPLE;
        const statusLabel = assignment.status === "confirmed" ? "Confirmed"
          : assignment.status === "change_requested" ? "Change requested" : "Awaiting response";
        return (
          <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderLeft: `3px solid ${statusColor}`, borderRadius: 8, padding: "16px 18px", marginBottom: 18 }}>
            <div style={{ fontSize: 11, color: statusColor, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5 }}>{statusLabel}</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: INK, marginTop: 4 }}>
              {p?.curriculum || "Class"} <span style={{ fontWeight: 400, color: PURPLE, fontSize: 13 }}>· after-school</span>
            </div>
            <div style={{ fontSize: 13, color: MUTED, marginTop: 6, lineHeight: 1.5 }}>
              {when}{loc?.name ? ` · ${loc.name}` : ""}{roomForInstructor(p, loc) ? ` · ${roomForInstructor(p, loc)}` : ""}
              {assignment.role ? ` · ${titleCase(assignment.role)} instructor` : ""}
            </div>
          </div>
        );
      })()}
      <CoInstructorLine coInstructors={coInstructors} />
      {/* Same sections a camp instructor sees — an after-school class is just
          another program. Location, Daily check-in (mark each session taught ->
          pay), Roster, and Lesson materials are the shared camp components fed the
          program's own location / session dates / curriculum. */}
      {p.program_locations && (
        <LocationSection location={p.program_locations} fallbackName={p.program_locations?.name} program={p} />
      )}
      <DailyCheckInSection
        assignmentId={assignment.id}
        instructorId={instructor?.id ?? instructor?.instructor_id}
        programId={assignment.program_id}
        sessionDates={programSessionDates(schedule)}
      />
      <ClassPhotosSection
        programId={assignment.program_id}
        organizationId={instructor?.organization_id}
        instructorId={instructor?.id ?? instructor?.instructor_id}
        sessionDates={programSessionDates(schedule)}
      />
      <div style={{ marginTop: 16 }}>
        <RosterSection
          programId={assignment.program_id}
          enrollment={null}
          startsOn={null}
          noun="student"
          instructorId={instructor?.id ?? instructor?.instructor_id}
          organizationId={instructor?.organization_id}
          sessionDates={programSessionDates(schedule)}
        />
      </div>
      {p.curriculum_id && (
        <div style={{ marginTop: 16 }}>
          <LessonsSection curriculumId={p.curriculum_id} curriculumName={p.curriculum} />
        </div>
      )}
    </div>
  );
}

function GoogleG() {
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.611 20.083H42V20H24v8h11.303c-1.649 4.657-6.08 8-11.303 8-6.627 0-12-5.373-12-12s5.373-12 12-12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 12.955 4 4 12.955 4 24s8.955 20 20 20 20-8.955 20-20c0-1.341-.138-2.65-.389-3.917z"/>
      <path fill="#FF3D00" d="M6.306 14.691l6.571 4.819C14.655 15.108 18.961 12 24 12c3.059 0 5.842 1.154 7.961 3.039l5.657-5.657C34.046 6.053 29.268 4 24 4 16.318 4 9.656 8.337 6.306 14.691z"/>
      <path fill="#4CAF50" d="M24 44c5.166 0 9.86-1.977 13.409-5.192l-6.19-5.238C29.211 35.091 26.715 36 24 36c-5.202 0-9.619-3.317-11.283-7.946l-6.522 5.025C9.505 39.556 16.227 44 24 44z"/>
      <path fill="#1976D2" d="M43.611 20.083H42V20H24v8h11.303c-.792 2.237-2.231 4.166-4.087 5.571.001-.001.002-.001.003-.002l6.19 5.238C36.971 39.205 44 34 44 24c0-1.341-.138-2.65-.389-3.917z"/>
    </svg>
  );
}

// asDayName() lived here and took a day STRING, so it could only ever answer for
// a weekly class. A camp's day_of_week holds its FIRST day, so it rendered a
// Mon-Thu camp as "Mondays" - telling the instructor, in the plural, that they
// teach it every Monday. It was also the fifth hand-spelling of this label;
// formatDayLabel in lib/programSchedule.js is the one definition, shared with
// the catalog, the scheduling board and the family emails, and it takes the
// PROGRAM so it can see class_days. Retired rather than fixed in place.

function ChangeRequestDialog({ assignment, value, onChange, busy, onSubmit, onClose }) {
  const isProgram = assignment.kind === "program";
  const s = assignment.camp_sessions;
  const p = assignment.programs;
  const crTitle = isProgram ? (p?.curriculum ?? "Class") : s?.curriculum_name;
  const crSub = isProgram
    ? [formatDayLabel(p), p?.program_locations?.name].filter(Boolean).join(" · ")
    : `Week ${s?.week_num} · ${s?.location_name}`;
  return (
    <div
      onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16, zIndex: 60 }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{
        background: "#fff",
        border: `1px solid ${RULE}`,
        borderRadius: 10,
        boxShadow: "0 10px 40px rgba(0,0,0,0.18)",
        width: "100%",
        maxWidth: 480,
      }}>
        <div style={{ padding: "16px 20px", borderBottom: `1px solid ${RULE}` }}>
          <div style={{ fontSize: 11, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6, fontWeight: 600 }}>
            Request change
          </div>
          <h2 style={{ margin: "4px 0 0", fontSize: 17, fontWeight: 700, color: INK }}>
            {crTitle}
          </h2>
          <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>
            {crSub}
          </div>
        </div>
        <div style={{ padding: 20 }}>
          <label style={{ fontSize: 12, fontWeight: 600, color: INK, textTransform: "uppercase", letterSpacing: 0.5, display: "block", marginBottom: 6 }}>
            Tell your admin why
          </label>
          <textarea
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder="e.g., I can't do this week — I have a scheduling conflict."
            rows={4}
            style={{
              width: "100%",
              padding: "10px 12px",
              border: `1px solid ${RULE}`,
              borderRadius: 6,
              fontSize: 14,
              fontFamily: "inherit",
              color: INK,
              background: "#fff",
              boxSizing: "border-box",
              resize: "vertical",
            }}
          />
          <div style={{ fontSize: 11, color: MUTED, marginTop: 6 }}>
            Your admin will see your message and either find coverage or reply.
          </div>
        </div>
        <div style={{ padding: "0 20px 20px", display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button type="button" onClick={onClose} disabled={busy} style={{ padding: "8px 14px", background: "transparent", color: MUTED, border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 13, fontFamily: "inherit", cursor: "pointer" }}>
            Cancel
          </button>
          <button type="button" onClick={onSubmit} disabled={busy || !value.trim()} style={{ padding: "8px 14px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 6, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: busy ? "wait" : "pointer", opacity: (busy || !value.trim()) ? 0.6 : 1 }}>
            {busy ? "Sending…" : "Send request"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Documents view: lists the contractor's reference documents.
//
// Three doc keys come from `legal_documents` via the existing
// get-legal-document edge function (RLS hides legal_documents from
// instructor JWTs, so the wizard helper is reused). W-9 / tax forms are
// not stored here — Stripe handles them and surfaces them via the Express
// dashboard, so that row links out instead of opening an inline reader.
//
// FILTERED BY THE PROVIDER'S CHOICES. Two of these three are toggleable, so the
// list is a catalogue and `docs` below is what this provider actually uses. The
// agreement is always on. Listing a switched-off document here would contradict
// the admin screen's own promise ("your instructors are not asked for this") and
// send the instructor to an error telling them to contact their admin about a
// document that deliberately does not exist.
const DRAWER_DOCS = [
  { key: "contractor_agreement", label: "Independent contractor agreement" },
  { key: "pay_schedule", label: "Pay schedule" },
  { key: "attendance_policy", label: "Attendance policy (absence, tardy, pay deductions)" },
];

function DocumentsView({ onBack, documentConfig, stripePayEnabled }) {
  const [openKey, setOpenKey] = useState(null);
  const docs = DRAWER_DOCS.filter((d) => isDocumentEnabled(documentConfig, d.key));
  // The intro names what is actually in the list. It used to name all three
  // outright, so a provider using only the agreement had their instructors told
  // about a pay schedule and an attendance policy that were not there.
  const named = [
    "Your agreement",
    ...docs.filter((d) => d.key === "pay_schedule").map(() => "pay schedule"),
    ...docs.filter((d) => d.key === "attendance_policy").map(() => "attendance policy"),
    // Only when the tax-forms row is actually rendered below. Naming it while
    // the row is hidden is the same untrue-pointer bug as the documents.
    ...(stripePayEnabled ? ["tax forms"] : []),
  ];
  // Said out loud for each reachable state, because a list built by filtering is
  // exactly where a stray comma survives review:
  //   all on          -> "Your agreement, pay schedule, attendance policy, and tax forms"
  //   one doc off     -> "Your agreement, attendance policy, and tax forms"
  //   both docs off   -> "Your agreement and tax forms"   (NOT "Your agreement, and…")
  //   no Stripe       -> "Your agreement, pay schedule, and attendance policy"
  //   agreement only  -> "Your agreement — all in one place."  (one item, no joiner)
  // So the serial comma only appears once there are three things to separate,
  // and the one-item case must not produce a dangling "and".
  const intro = `${
    named.length > 2
      ? `${named.slice(0, -1).join(", ")}, and ${named[named.length - 1]}`
      : named.join(" and ")
  } — all in one place.`;

  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        style={{
          background: "transparent",
          border: "none",
          color: PURPLE,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: "pointer",
          padding: 0,
          marginBottom: 12,
        }}
      >
        ← Back
      </button>
      <h1 style={{ margin: "0 0 4px", fontSize: 24, fontWeight: 700, color: INK, letterSpacing: -0.3 }}>
        Documents
      </h1>
      <p style={{ color: MUTED, fontSize: 14, margin: "0 0 18px" }}>
        {intro}
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {docs.map((d) => (
          <LegalDocRow
            key={d.key}
            docKey={d.key}
            label={d.label}
            isOpen={openKey === d.key}
            onToggle={() => setOpenKey((cur) => (cur === d.key ? null : d.key))}
          />
        ))}
        {/* Same reason as the Pay tab's Stripe card: with no Stripe account this
            row's only outcome is an error telling them to finish a wizard step
            that no longer exists for them. */}
        {stripePayEnabled && <StripeTaxFormsRow />}
      </div>
    </div>
  );
}

function LegalDocRow({ docKey, label, isOpen, onToggle }) {
  const [doc, setDoc] = useState(null); // { title, body_text, version }
  const [loadErr, setLoadErr] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // BUG FIX: `loading` was in the deps array previously, which caused the
    // setLoading(true) below to trigger a re-render -> the effect's cleanup
    // cancelled the in-flight fetch -> setDoc/setLoading(false) never ran ->
    // "Loading…" forever. Removed from deps. The `doc` check is sufficient
    // to prevent re-fetches after success.
    if (!isOpen || doc) return;
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const { data, error } = await fetchLegalDocument(docKey);
        if (cancelled) return;
        if (error) {
          setLoadErr("Couldn't load this document. Try again, or contact your admin.");
          setLoading(false);
          return;
        }
        setDoc({
          title: data.title,
          body_text: data.body_text,
          version: data.document_version,
        });
        setLoading(false);
      } catch (err) {
        if (!cancelled) {
          console.error("[DocumentsView] load failed", err);
          setLoadErr("Something went wrong.");
          setLoading(false);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [isOpen, docKey, doc]);

  return (
    <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12 }}>
      <button
        type="button"
        onClick={onToggle}
        style={{
          width: "100%",
          background: "transparent",
          border: "none",
          padding: "14px 16px",
          textAlign: "left",
          fontSize: 15,
          fontWeight: 600,
          color: INK,
          fontFamily: "inherit",
          cursor: "pointer",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <span>{label}</span>
        <Chevron open={isOpen} color={MUTED} size={14} />
      </button>
      {isOpen && (
        <div style={{ borderTop: `1px solid ${RULE}`, padding: "14px 16px", background: "#fafaf6" }}>
          {loading && <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>}
          {loadErr && <div style={{ color: CORAL, fontSize: 13 }}>{loadErr}</div>}
          {doc && (
            <div>
              <div style={{ fontSize: 11, color: MUTED, textTransform: "uppercase", letterSpacing: 0.5, fontWeight: 600, marginBottom: 8 }}>
                Version {doc.version}
              </div>
              <div style={{ maxHeight: "50vh", overflowY: "auto", fontSize: 14, color: INK, lineHeight: 1.55 }}>
                {(doc.body_text || "").split(/\n\s*\n/).map((para, i) => (
                  <p key={i} style={{ margin: "0 0 10px", whiteSpace: "pre-wrap" }}>
                    {linkifyText(para)}
                  </p>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StripeTaxFormsRow() {
  // W-9 + 1099 live in Stripe Express. We can't render them inline — Stripe
  // requires authentication on their domain. The signed-in deep link
  // hands them straight into their own dashboard without a re-login.
  return (
    <StripeExpressDeepLink
      variant="row"
      title="W-9 and 1099 tax forms"
      subtitle="Stored by Stripe — opens your Stripe Express dashboard."
    />
  );
}

// Renders a button (or full-width row) that, on click, fetches a fresh
// signed Stripe Express login link from create-stripe-express-login-link
// and opens it in a new tab. Two visual variants:
//   variant="row"     — full-width card matching the legal-doc rows
//                       (used in DocumentsView).
//   variant="button"  — compact pill (used in PayView footer).
//
// Disables itself + surfaces a "complete Stripe onboarding first" hint
// when the instructor doesn't have a stripe_connect_account_id yet.
function StripeExpressDeepLink({ variant = "button", title, subtitle }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function open() {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      const { data, error } = await supabase.functions.invoke(
        "create-stripe-express-login-link",
        { body: {} },
      );
      if (error || data?.error) {
        if (data?.error === "no_stripe_account") {
          setErr("Finish your Stripe onboarding first — it's in your onboarding wizard.");
        } else {
          setErr(data?.stripe_message || data?.error || error?.message || "Couldn't open your Stripe dashboard.");
        }
        return;
      }
      if (!data?.url) {
        setErr("Couldn't open your Stripe dashboard.");
        return;
      }
      // Open in a new tab. The link is short-lived (~5 minutes) so the
      // user should click → open → use immediately. We don't cache.
      window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (e) {
      console.error("[StripeExpressDeepLink] failed", e);
      setErr("Couldn't open your Stripe dashboard. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (variant === "row") {
    return (
      <div>
        <button
          type="button"
          onClick={open}
          disabled={busy}
          style={{
            background: "#fff",
            border: `1px solid ${RULE}`,
            borderRadius: 8,
            padding: "14px 16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            width: "100%",
            cursor: busy ? "wait" : "pointer",
            fontFamily: "inherit",
            textAlign: "left",
            color: INK,
          }}
        >
          <div>
            <div style={{ fontSize: 15, fontWeight: 600 }}>{title}</div>
            {subtitle && (
              <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>{subtitle}</div>
            )}
          </div>
          <span style={{ color: PURPLE, fontSize: 13, fontWeight: 600, whiteSpace: "nowrap" }}>
            {busy ? "Opening…" : "Open Stripe →"}
          </span>
        </button>
        {err && (
          <div style={{ marginTop: 6, padding: "8px 12px", background: `${CORAL}1F`, color: CORAL, borderRadius: 6, fontSize: 12 }}>
            {err}
          </div>
        )}
      </div>
    );
  }

  return (
    <div>
      <button
        type="button"
        onClick={open}
        disabled={busy}
        style={{
          padding: "10px 16px",
          background: "#fff",
          border: `1px solid ${PURPLE}`,
          color: PURPLE,
          borderRadius: 6,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: busy ? "wait" : "pointer",
          whiteSpace: "nowrap",
        }}
      >
        {busy ? "Opening…" : (title ?? "Open Stripe payouts dashboard →")}
      </button>
      {err && (
        <div style={{ marginTop: 6, padding: "8px 12px", background: `${CORAL}1F`, color: CORAL, borderRadius: 6, fontSize: 12 }}>
          {err}
        </div>
      )}
    </div>
  );
}

function AssignmentDetailView({ assignment, instructor, coInstructors = [], onBack }) {
  const s = assignment.camp_sessions;
  const role = assignment.role === "developing" ? "Developing" : "Lead";

  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        style={{
          background: "transparent",
          border: "none",
          color: PURPLE,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: "pointer",
          padding: 0,
          marginBottom: 12,
        }}
      >
        ← Back to schedule
      </button>

      <div style={{
        background: "#fff",
        border: `1px solid ${RULE}`,
        borderLeft: `3px solid ${OK_GREEN}`,
        borderRadius: 8,
        padding: "16px 18px",
        marginBottom: 18,
      }}>
        <div style={{ fontSize: 11, color: OK_GREEN, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5 }}>
          Confirmed
        </div>
        <h1 style={{ margin: "4px 0 0", fontSize: 22, fontWeight: 700, color: INK, letterSpacing: -0.3, lineHeight: 1.25 }}>
          {s.curriculum_name}
        </h1>
        <div style={{ fontSize: 13, color: MUTED, marginTop: 6, lineHeight: 1.5 }}>
          Week {s.week_num} · {fmt(s.starts_on)} – {fmt(s.ends_on)}<br />
          {s.location_name} · {titleCase(s.session_type)} {formatTimeText(s.start_time)}–{formatTimeText(s.end_time)}<br />
          {role} instructor
          {(s.ages_min || s.ages_max) ? ` · ages ${s.ages_min ?? "?"}–${s.ages_max ?? "?"}` : ""}
        </div>
        {coInstructors.length > 0 && (
          <div style={{ marginTop: 8 }}>
            <CoInstructorLine coInstructors={coInstructors} />
          </div>
        )}
        {assignment.distance_bonus_cents ? (
          <div style={{ marginTop: 8, fontSize: 13, color: PURPLE, fontWeight: 600 }}>
            + {dollars(assignment.distance_bonus_cents)} distance bonus
          </div>
        ) : null}
      </div>

      <LocationSection location={s.program_locations} fallbackName={s.location_name} />
      <DailyCheckInSection
        assignmentId={assignment.id}
        instructorId={instructor?.id ?? instructor?.instructor_id}
        campSessionId={s.id}
        startsOn={s.starts_on}
        endsOn={s.ends_on}
        classDays={s.class_days}
      />
      <RosterSection
        campSessionId={s.id}
        enrollment={s.current_enrollment}
        startsOn={s.starts_on}
        instructorId={instructor?.id ?? instructor?.instructor_id}
        organizationId={instructor?.organization_id}
        sessionDates={weekdayRange(s.starts_on, s.ends_on, s.class_days)}
      />
      <LessonsSection curriculumId={s.curriculum_id} curriculumName={s.curriculum_name} />
    </div>
  );
}

// Detail page for a confirmed sub day — the counterpart to AssignmentDetailView,
// reached from the read-only SubOfferCard's "View details" link so the schedule
// list stays compact. A sub is a single day (sub.date), so there's no multi-day
// DailyCheckInSection — the card itself carries the one-tap "Mark this day as
// taught". Roster + lessons show for BOTH camp and program subs (program-sub
// roster read is granted by subs_read_program_* RLS; the sub emails promise both).
function SubDetailView({ sub, instructor, onBack, onMarkTaught, markBusy, error, coInstructors = [] }) {
  const isCamp = sub.parent_assignment_type === "camp";
  const sess = isCamp ? sub.camp_parent?.camp_sessions ?? null : null;
  const prog = !isCamp ? sub.program_parent?.programs ?? null : null;
  const loc = isCamp ? sess?.program_locations ?? null : prog?.program_locations ?? null;
  const coveredInstructorId = isCamp ? sub.camp_parent?.instructor_id : sub.program_parent?.instructor_id;

  const curriculumName = isCamp ? (sess?.curriculum_name ?? "this camp") : (prog?.curriculum ?? "this program");
  const venueName = loc?.name ?? (isCamp ? sess?.location_name : null) ?? "";
  const startTime = isCamp ? sess?.start_time : prog?.start_time;
  const endTime = isCamp ? sess?.end_time : prog?.end_time;
  const timeRange = startTime && endTime ? `${fmtTimePretty(startTime)}–${fmtTimePretty(endTime)}` : (startTime ? fmtTimePretty(startTime) : "");
  const earlyReleaseDay = !isCamp && prog?.early_release === true;
  const curriculumId = isCamp ? sess?.curriculum_id : prog?.curriculum_id;

  const friendlyDate = sub.date
    ? new Date(`${sub.date}T00:00:00`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })
    : "";

  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        style={{
          background: "transparent",
          border: "none",
          color: PURPLE,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: "pointer",
          padding: 0,
          marginBottom: 12,
        }}
      >
        ← Back to schedule
      </button>

      {error && (
        <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 12, borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
          {error}
        </div>
      )}

      <div style={{
        background: "#fff",
        border: `1px solid ${RULE}`,
        borderLeft: `3px solid ${OK_GREEN}`,
        borderRadius: 8,
        padding: "16px 18px",
        marginBottom: 18,
      }}>
        <div style={{ fontSize: 11, color: VIOLET, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6 }}>
          Sub · {sub.sub_tier === "lead" ? "Lead" : "Developing"}
        </div>
        <h1 style={{ margin: "4px 0 0", fontSize: 22, fontWeight: 700, color: INK, letterSpacing: -0.3, lineHeight: 1.25 }}>
          {curriculumName}
        </h1>
        {/* On an early-release day the time lives in the early-release
            sentence below, once - not also here in a second format. */}
        <div style={{ fontSize: 13, color: MUTED, marginTop: 6, lineHeight: 1.5 }}>
          {friendlyDate}{timeRange && !earlyReleaseDay ? ` · ${timeRange}` : ""}{venueName ? ` · ${venueName}` : ""}
        </div>
        {earlyReleaseDay && (
          <div style={{ fontSize: 13, color: INK, fontWeight: 600, marginTop: 4 }}>
            {earlyReleaseLine(startTime, endTime)}
          </div>
        )}
        <div style={{ marginTop: 8, fontSize: 12, color: sub.status === "taught" ? OK_GREEN : MUTED, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5 }}>
          {sub.status === "taught" ? "✓ Taught" : "✓ Accepted"}
        </div>
        {coInstructors.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <SubInstructorLines coInstructors={coInstructors} coveredInstructorId={coveredInstructorId} />
          </div>
        )}
        {sub.notes && (
          <div style={{ fontSize: 13, color: INK, marginTop: 12, padding: 10, background: CREAM, borderLeft: `3px solid ${VIOLET}`, borderRadius: 4 }}>
            <span style={{ color: MUTED, fontWeight: 600 }}>Note: </span>{sub.notes}
          </div>
        )}
      </div>

      {/* program={prog} for a PROGRAM sub: a sub has most likely never been in
          this room, so they are the last person who should be shown the site's
          room instead of their class's. Camps pass null - camp_sessions has no
          room of its own. `prog` reaches here from get_my_sub_details, whose
          whitelist had to gain 'room' for this to be non-null. */}
      <LocationSection location={loc} fallbackName={venueName} program={isCamp ? null : prog} />
      <SubCheckInSection sub={sub} onMarkTaught={onMarkTaught} markBusy={markBusy} />
      {/* Roster + lessons for BOTH camp and after-school subs — the sub offer
          emails promise "the roster and lesson plan are in your portal", so a
          program sub must see them too. Program-sub roster read is granted by
          subs_read_program_rosters RLS; attendance write by instructor_attendance_
          access (program-sub case); materials by get-instructor-curriculum-docs's
          program-sub branch. The day is locked to the sub's single covered date. */}
      {!isCamp && prog?.id && sub.date && (
        <ClassPhotosSection
          programId={prog.id}
          organizationId={instructor?.organization_id}
          instructorId={instructor?.id ?? instructor?.instructor_id}
          sessionDates={[sub.date]}
          lockedDate={sub.date}
        />
      )}
      {(isCamp ? sess?.id : prog?.id) && (
        <RosterSection
          campSessionId={isCamp ? sess.id : undefined}
          programId={isCamp ? undefined : prog.id}
          enrollment={isCamp ? sess.current_enrollment : null}
          startsOn={isCamp ? sess.starts_on : null}
          noun={isCamp ? "camper" : "student"}
          instructorId={instructor?.id ?? instructor?.instructor_id}
          organizationId={instructor?.organization_id}
          sessionDates={sub.date ? [sub.date] : []}
          lockedDate={sub.date ?? null}
        />
      )}
      {curriculumId && (
        <LessonsSection curriculumId={curriculumId} curriculumName={curriculumName} />
      )}
    </div>
  );
}

// Single-day check-in for a sub — the one-day counterpart to DailyCheckInSection.
// A sub covers exactly one date, so there's one row: "Upcoming" before the day,
// a "Mark taught" button on/after it, and a green ✓ once taught. Marking routes
// through the parent's confirm-sub-delivery handler so the schedule card and this
// row stay in sync.
function SubCheckInSection({ sub, onMarkTaught, markBusy }) {
  if (!sub?.date) return null;
  const today = todayLocalISO();
  const isTaught = sub.status === "taught";
  const isFuture = sub.date > today;

  return (
    <Section title="Daily check-in">
      <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 16px" }}>
        <div style={{ fontSize: 13, color: MUTED, marginBottom: 12, lineHeight: 1.5 }}>
          Mark this day after you teach it.{" "}
          {isTaught ? (
            <span style={{ color: OK_GREEN, fontWeight: 600 }}>All set — thanks!</span>
          ) : (
            <span>This is how your admin knows the day was covered.</span>
          )}
        </div>
        <DayRow
          date={sub.date}
          isToday={sub.date === today}
          isFuture={isFuture}
          existing={isTaught ? {} : null}
          loading={false}
          busy={markBusy}
          onMark={onMarkTaught}
        />
      </div>
    </Section>
  );
}

// Location details: address (Google Maps link), main phone (tel: link),
// room number, and separately-labeled arrival + dismissal procedures.
// Graceful fallback when address/phone/procedures are still null (TBD
// camp partners or sites where the partner hasn't sent procedures yet).
// `program` is optional: camps pass none, because camp_sessions carries no room
// of its own. When it is passed, its room wins over the site's (roomForInstructor).
function LocationSection({ location, fallbackName, program = null }) {
  const name = location?.name || fallbackName;
  const address = location?.address || null;
  const phone = location?.contact_phone || null;
  const room = roomForInstructor(program, location);
  const arrival = location?.arrival_instructions || null;
  const dismissal = location?.dismissal_instructions || null;
  const hasAnyDetails = address || phone || room || arrival || dismissal;

  const mapsHref = address
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`
    : null;
  const telHref = phone ? `tel:${phone.replace(/[^0-9+]/g, "")}` : null;

  return (
    <section style={{
      background: "#fff",
      border: `1px solid ${RULE}`,
      borderRadius: 8,
      padding: "14px 16px",
      marginBottom: 14,
    }}>
      <div style={{ fontSize: 11, color: MUTED, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 8 }}>
        Location
      </div>
      <div style={{ fontSize: 16, fontWeight: 700, color: INK, lineHeight: 1.3 }}>
        {name}
      </div>
      {room && (
        <div style={{ fontSize: 13, color: MUTED, marginTop: 2 }}>
          {room}
        </div>
      )}

      {address && (
        <div style={{ marginTop: 10 }}>
          <a
            href={mapsHref}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: PURPLE, fontSize: 14, textDecoration: "underline" }}
          >
            {address}
          </a>
          <div style={{ marginTop: 6 }}>
            <a
              href={mapsHref}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: "inline-block",
                padding: "6px 12px",
                background: BRIGHT,
                color: "#fff",
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 600,
                textDecoration: "none",
              }}
            >
              Open in Maps →
            </a>
          </div>
        </div>
      )}

      {phone && (
        <div style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, color: MUTED, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
            Main phone
          </div>
          <a href={telHref} style={{ color: PURPLE, fontSize: 16, fontWeight: 600, textDecoration: "underline" }}>
            {phone}
          </a>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>
            Front desk / building main line. Use for anything urgent on-site.
          </div>
        </div>
      )}

      {arrival && (
        <div style={{ marginTop: 14 }}>
          <div style={{ fontSize: 11, color: MUTED, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
            Arrival
          </div>
          <div style={{ fontSize: 14, color: INK, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>
            {arrival}
          </div>
        </div>
      )}

      {dismissal && (
        <div style={{ marginTop: 14 }}>
          <div style={{ fontSize: 11, color: MUTED, fontWeight: 600, textTransform: "uppercase", letterSpacing: 0.5, marginBottom: 4 }}>
            Dismissal
          </div>
          <div style={{ fontSize: 14, color: INK, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>
            {dismissal}
          </div>
        </div>
      )}

      {!hasAnyDetails && (
        <div style={{ marginTop: 10, fontSize: 13, color: MUTED, fontStyle: "italic" }}>
          Details coming soon — your Program Manager is still finalizing this site's info. Reach out to them if you need anything before then.
        </div>
      )}
    </section>
  );
}

// Daily check-in: one row per weekday between camp starts_on and ends_on.
// Past or today: "Mark taught" button that calls the edge function. Already
// marked: checkmark + when. Future: dimmed and inert.
//
// Assumes weekday-only camps (Mon-Fri). If a tenant ever runs Saturday/
// Sunday camps, this will hide those days and we need a workdays setting.
// Same shape as `session_type` on camp_sessions — a v2 enhancement.
function DailyCheckInSection({ assignmentId, instructorId, campSessionId, startsOn, endsOn, classDays, programId, sessionDates = [] }) {
  // Dual-mode, mirroring RosterSection: camp (campSessionId + date range) or
  // after-school program (programId + pre-derived sessionDates). Same confirmation
  // rows, same edge fn (confirm-session-taught branches on which id it's given).
  const filterCol = campSessionId ? "camp_session_id" : "program_id";
  const filterVal = campSessionId || programId;
  const [confirmations, setConfirmations] = useState(null); // null = loading; Map by date string
  const [busyDate, setBusyDate] = useState(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!filterVal || !instructorId) return;
    let cancelled = false;
    (async () => {
      try {
        // Scope to THIS instructor's own rows. A viewer who is both an instructor
        // and an org member (e.g. an owner who also teaches) can read the whole
        // org's confirmations via RLS, so without this filter a co-instructor's
        // mark on a shared class day would show as this instructor's — hiding their
        // own "Mark taught" button and never creating their pay line.
        const { data, error } = await supabase
          .from("session_delivery_confirmations")
          .select("id, session_date, confirmed_by, confirmed_at, pay_status")
          .eq("instructor_id", instructorId)
          .eq(filterCol, filterVal);
        if (cancelled) return;
        if (error) {
          console.error("[DailyCheckInSection] load failed", error);
          setErr("Couldn't load your check-ins. Refresh to try again.");
          setConfirmations(new Map());
          return;
        }
        const m = new Map();
        for (const r of data ?? []) m.set(r.session_date, r);
        setConfirmations(m);
      } catch (e) {
        if (!cancelled) {
          console.error("[DailyCheckInSection] load failed", e);
          setErr("Couldn't load your check-ins.");
          setConfirmations(new Map());
        }
      }
    })();
    return () => { cancelled = true; };
  }, [filterCol, filterVal, instructorId]);

  // Camp days come from the contiguous date range; program days are the
  // pre-derived session dates (closures already excluded upstream).
  const datesKey = (sessionDates || []).join(",");
  const days = useMemo(
    () => (campSessionId ? weekdayRange(startsOn, endsOn, classDays) : (sessionDates || [])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [campSessionId, startsOn, endsOn, classDays, datesKey],
  );
  const todayStr = todayLocalISO();

  async function markTaught(dateStr) {
    if (busyDate) return;
    setBusyDate(dateStr);
    setErr("");
    try {
      const { data, error: fnErr } = await supabase.functions.invoke(
        "confirm-session-taught",
        { body: campSessionId
            ? { camp_assignment_id: assignmentId, session_date: dateStr }
            : { program_assignment_id: assignmentId, session_date: dateStr } },
      );
      if (fnErr || data?.error) {
        // READ THE BODY, not fnErr.message. Every refusal from this function is
        // a non-2xx with a code in the body, and supabase-js turns that into a
        // FunctionsHttpError whose message is the fixed string "Edge Function
        // returned a non-2xx status code" - so passing fnErr.message here meant
        // humanizeConfirmError matched nothing and EVERY refusal came out as
        // "Couldn't save your check-in. Try again.", including the two that can
        // never succeed on a retry (a cancelled class, and a camp with no
        // session type). fnErrorBody is the pattern the sub-delivery handler in
        // this same file already uses.
        const body = fnErr ? await fnErrorBody(fnErr) : null;
        setErr(humanizeConfirmError(body?.error || data?.error || fnErr?.message));
        return;
      }
      // Update local state with the returned confirmation.
      setConfirmations((m) => {
        const next = new Map(m);
        next.set(dateStr, data.confirmation);
        return next;
      });
    } catch (e) {
      console.error("[DailyCheckInSection] mark failed", e);
      setErr("Couldn't save your check-in. Try again.");
    } finally {
      setBusyDate(null);
    }
  }

  if (days.length === 0) return null;

  // A cron-seeded placeholder (confirmed_by='pending') is NOT a real check-in —
  // don't count it as marked (the instructor still needs to click that day).
  const marked = confirmations
    ? [...confirmations.values()].filter((r) => r.confirmed_by !== "pending").length
    : 0;
  const total = days.length;

  return (
    <Section title="Daily check-in">
      <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 16px" }}>
        <div style={{ fontSize: 13, color: MUTED, marginBottom: 12, lineHeight: 1.5 }}>
          Mark each day after you teach it. {marked > 0 ? (
            <span style={{ color: OK_GREEN, fontWeight: 600 }}>{marked} of {total} marked.</span>
          ) : (
            <span>This is how your admin knows the session happened.</span>
          )}
        </div>

        {err && (
          <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 8, borderRadius: 6, marginBottom: 10, fontSize: 12 }}>
            {err}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {days.map((d) => {
            const existing = confirmations?.get(d);
            const isFuture = d > todayStr;
            const isToday = d === todayStr;
            return (
              <DayRow
                key={d}
                date={d}
                isToday={isToday}
                isFuture={isFuture}
                existing={existing}
                loading={confirmations === null}
                busy={busyDate === d}
                onMark={() => markTaught(d)}
              />
            );
          })}
        </div>
      </div>
    </Section>
  );
}

function DayRow({ date, isToday, isFuture, existing, loading, busy, onMark }) {
  const dayLabel = new Date(`${date}T00:00:00`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const confirmedAt = existing?.confirmed_at
    ? new Date(existing.confirmed_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;
  // A cron-seeded placeholder (confirmed_by='pending') is NOT marked taught —
  // it still needs the instructor's click, so treat it like an unmarked day.
  const isMarked = existing && existing.confirmed_by !== "pending";
  const byAdmin = existing && existing.confirmed_by === "admin";

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "8px 10px",
        background: isMarked ? `${OK_GREEN}0F` : isFuture ? "#fafafa" : CREAM,
        border: `1px solid ${isMarked ? `${OK_GREEN}55` : RULE}`,
        borderRadius: 6,
        opacity: isFuture ? 0.55 : 1,
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, color: INK }}>
          {dayLabel}
          {isToday && !isMarked && (
            <span style={{ marginLeft: 8, fontSize: 10, color: PURPLE, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>
              Today
            </span>
          )}
        </div>
        {isMarked && (
          <div style={{ fontSize: 11, color: MUTED, marginTop: 2 }}>
            Marked taught{confirmedAt ? ` · ${confirmedAt}` : ""}
            {byAdmin && " · by admin"}
          </div>
        )}
      </div>

      {isMarked ? (
        <span style={{ color: OK_GREEN, fontSize: 18, fontWeight: 700 }} title="Marked taught">✓</span>
      ) : isFuture ? (
        <span style={{ color: MUTED, fontSize: 11, fontStyle: "italic" }}>
          {loading ? "" : "Upcoming"}
        </span>
      ) : (
        <button
          type="button"
          onClick={onMark}
          disabled={busy || loading}
          style={{
            padding: "6px 12px",
            background: BRIGHT,
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 600,
            fontFamily: "inherit",
            cursor: busy ? "wait" : "pointer",
            opacity: busy || loading ? 0.5 : 1,
            whiteSpace: "nowrap",
          }}
        >
          {busy ? "Saving…" : "Mark taught"}
        </button>
      )}
    </div>
  );
}

const DOW_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

// Dates in [start, end] inclusive that the camp actually MEETS. Both inputs
// YYYY-MM-DD. When classDays is provided (lowercase day names as stored on
// camp_sessions.class_days, e.g. ["monday","wednesday"]), only those weekdays
// are included — so a Mon/Wed camp doesn't list Tuesday. Falls back to Mon–Fri
// (skips Sat/Sun) only for legacy rows that have no class_days set.
function weekdayRange(start, end, classDays) {
  if (!start || !end) return [];
  const allowed = Array.isArray(classDays) && classDays.length > 0
    ? new Set(classDays.map((d) => String(d).trim().toLowerCase()))
    : null;
  const out = [];
  const s = new Date(`${start}T00:00:00`);
  const e = new Date(`${end}T00:00:00`);
  for (let d = new Date(s); d <= e; d.setDate(d.getDate() + 1)) {
    const day = d.getDay();
    if (allowed) {
      if (!allowed.has(DOW_NAMES[day])) continue;
    } else if (day === 0 || day === 6) {
      continue;
    }
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    out.push(`${y}-${m}-${dd}`);
  }
  return out;
}

function todayLocalISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

function humanizeConfirmError(code) {
  if (!code) return "Couldn't save your check-in. Try again.";
  if (code === "session_date_in_future") return "You can't mark a future day taught yet.";
  if (code === "session_date_out_of_range") return "That date isn't within this class's range.";
  if (code === "assignment_not_confirmed") return "This class isn't fully confirmed yet — talk to your admin.";
  if (code === "forbidden") return "You're not assigned to this class.";
  if (code === "session_covered_by_substitute") return "A substitute is covering this day — they'll handle the check-in.";
  // A cancelled class refuses the check-in permanently, so this must NOT fall
  // through to "Try again" — the only way to reach it is a tab that was open
  // before the class was cancelled, and that instructor would retry forever.
  if (code === "program_not_running") return "This class has been cancelled, so there's no check-in for it. Nothing more for you to do here.";
  // Same reason as the line above: retrying cannot work. The camp has not been
  // set up as a half day or a full day, which is what its days pay at, and only
  // an admin can answer that. "Try again" would have this instructor tapping a
  // button that will refuse forever.
  if (code === "camp_missing_session_type") return "This camp hasn't been set up as a half day or a full day yet, so we can't record the day. Ask your admin to set that.";
  return "Couldn't save your check-in. Try again.";
}

// Real per-camper roster for the camp_session. RLS gates this — the
// migration `instructors_read_camp_rosters` lets a confirmed instructor
// read registrations + their linked students for camps they're teaching.
//
// Three render states:
//   1. Loading.
//   2. We have rows: list them with name, grade/age, allergies (red
//      if non-empty), emergency contact, dietary, medical notes,
//      photo-release flag.
//   3. Nothing in registrations yet for this camp: fall back to the
//      aggregate enrollment count + "your admin imports the roster
//      before camp starts" copy.
// Parameterized for camps (campSessionId) or after-school programs (programId).
// `noun` labels the enrolled child ("camper" / "student").
// Meeting dates for an after-school program from its derived schedule
// (session rows only — no_school closures are excluded).
function programSessionDates(schedule) {
  return (schedule || [])
    .filter((e) => e && e.kind === "session" && e.date)
    .map((e) => e.date);
}

// Which class day to show first: today if it's a meeting day, else the next
// upcoming meeting, else the most recent past meeting, else today.
function defaultSessionDate(dates, todayStr) {
  if (!dates || dates.length === 0) return todayStr;
  if (dates.includes(todayStr)) return todayStr;
  const upcoming = dates.filter((d) => d >= todayStr).sort();
  if (upcoming.length) return upcoming[0];
  return [...dates].sort().slice(-1)[0];
}

const prettyDay = (dateStr) =>
  dateStr
    ? new Date(`${dateStr}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })
    : "";

function RosterSection({ campSessionId, programId, enrollment, startsOn, noun = "camper", instructorId, organizationId, sessionDates = [], lockedDate = null }) {
  const [rows, setRows] = useState(null); // null = loading
  // Live rows the query returned BEFORE the paid-or-confirmed filter. Only ever
  // used to distinguish "nobody registered" from "everybody who registered
  // abandoned checkout" in the empty state - never rendered as a roster.
  const [allRowCount, setAllRowCount] = useState(null);
  const [contactsByStudent, setContactsByStudent] = useState({}); // { [student_id]: [student_contacts row] }
  const [err, setErr] = useState("");

  const filterCol = campSessionId ? "camp_session_id" : "program_id";
  const filterId = campSessionId || programId;

  // Attendance + dismissal (Class Reports) — recorded per class meeting-day.
  const todayStr = todayLocalISO();
  const [sessionDate, setSessionDate] = useState(() => lockedDate ?? defaultSessionDate(sessionDates, todayStr));
  const [attByStudent, setAttByStudent] = useState({}); // { [student_id]: attendance_records row }
  const [attErr, setAttErr] = useState(""); // section-level: the DAY failed to load
  // Per-child SAVE failures, keyed by student_id. Deliberately not the banner
  // above: that banner sits at the top of the roster, and an instructor
  // releasing the fifteenth child on the list never scrolls back up to read it.
  // A custody refusal has to appear against the child it refused, on the row
  // their thumb is already on. Cleared per child when they retry that child.
  const [saveErrByStudent, setSaveErrByStudent] = useState({});
  const [savingIds, setSavingIds] = useState(() => new Set()); // students with a save in flight
  const canRecord = Boolean(instructorId && sessionDate);
  // A custody record must reflect a day that has happened. When today isn't a
  // meeting day the roster defaults to the next upcoming date (see
  // defaultSessionDate), so the date picker still shows for navigation but the
  // per-camper record controls stay closed until that day arrives. The DB
  // trigger enforces the same rule for any raw-API path.
  const isFutureSession = Boolean(sessionDate) && sessionDate > todayStr;
  const datesKey = (sessionDates || []).join(",");

  // Dismissal is coupled to the org's registration setting: only show the
  // dismissal check-off when this provider actually asks the dismissal question
  // (else the picker would have no data to draw from). Attendance always shows.
  const [orgAsksDismissal, setOrgAsksDismissal] = useState(false);
  useEffect(() => {
    if (!organizationId) return;
    let cancelled = false;
    (async () => {
      const { data } = await supabase.rpc("get_active_registration_fields", { p_org_id: organizationId });
      if (!cancelled) {
        setOrgAsksDismissal((data || []).some((f) => f.standard_key === "dismissal_method" && f.is_active !== false));
      }
    })();
    return () => { cancelled = true; };
  }, [organizationId]);

  // Track the currently-shown day so a save that resolves after the instructor
  // switches days never writes its result into the new day's map.
  const sessionDateRef = useRef(sessionDate);
  useEffect(() => { sessionDateRef.current = sessionDate; }, [sessionDate]);

  // If the meeting dates arrive/settle after mount and the current pick isn't one
  // of them, snap to a sensible default (respecting a sub's locked day).
  useEffect(() => {
    if (lockedDate) { setSessionDate(lockedDate); return; }
    if (sessionDates.length && !sessionDates.includes(sessionDate)) {
      setSessionDate(defaultSessionDate(sessionDates, todayStr));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datesKey, lockedDate]);

  // Load the attendance rows for this class + selected day.
  useEffect(() => {
    if (!filterId || !sessionDate) return;
    let cancelled = false;
    setAttByStudent({});
    setAttErr("");
    // A refusal belongs to one child on one DAY. Switching days must not leave
    // yesterday's refusal sitting on today's row.
    setSaveErrByStudent({});
    (async () => {
      const { data, error } = await supabase
        .from("attendance_records")
        .select("id, student_id, present, checked_in_at, dismissal_kind, released_to_contact_id, released_to_name, released_at, notes")
        .eq(filterCol, filterId)
        .eq("session_date", sessionDate);
      if (cancelled) return;
      if (error) {
        console.error("[RosterSection] attendance load failed", error);
        setAttErr("Couldn't load attendance for this day.");
        return;
      }
      const byStudent = {};
      for (const r of data ?? []) byStudent[r.student_id] = r;
      setAttByStudent(byStudent);
    })();
    return () => { cancelled = true; };
  }, [filterCol, filterId, sessionDate]);

  // What families said ahead of time about this day (20261210d): registration id
  // -> their note. Re-read when the phone comes back to this screen, because a
  // parent often reports on the way to class. A failed read says so: a missing
  // note must not look like "everyone is coming".
  const [outByReg, setOutByReg] = useState({});
  const [outErr, setOutErr] = useState(false);
  useEffect(() => {
    if (!filterId || !sessionDate) return undefined;
    let cancelled = false;
    setOutByReg({});
    setOutErr(false);
    const read = async () => {
      const { data, error } = await supabase
        .from("absence_reports")
        .select(`registration_id, note, registrations!inner(${filterCol})`)
        .eq(`registrations.${filterCol}`, filterId)
        .eq("session_date", sessionDate)
        .is("withdrawn_at", null);
      if (cancelled) return;
      if (error) console.error("[RosterSection] absences load failed", error);
      setOutErr(Boolean(error));
      if (!error) setOutByReg(Object.fromEntries((data ?? []).map((r) => [r.registration_id, r.note || ""])));
    };
    const onShow = () => { if (document.visibilityState === "visible") read(); };
    read();
    document.addEventListener("visibilitychange", onShow);
    return () => { cancelled = true; document.removeEventListener("visibilitychange", onShow); };
  }, [filterCol, filterId, sessionDate]);

  // Upsert an attendance/dismissal patch for one registration on the selected day.
  // organization_id is authoritative from the class (a DB trigger re-derives it),
  // so we pass the instructor's org purely to satisfy NOT NULL before the trigger.
  async function saveAttendance(registration, rawPatch) {
    const studentId = registration.student?.id;
    if (!studentId || !canRecord || savingIds.has(studentId)) return;
    // Stamp the acting instructor onto whichever action this patch performs, so
    // the safety report can show who checked the child in / released them.
    const patch = { ...rawPatch };
    if ("present" in patch) patch.checked_in_by = instructorId;
    if ("released_at" in patch) patch.released_by = patch.released_at ? instructorId : null;
    const dateAtSave = sessionDate; // guard against a mid-flight day switch
    setSavingIds((s) => new Set(s).add(studentId));
    // Clear only THIS child's previous failure. Wiping the whole map would hide
    // a refusal on another child that the instructor has not dealt with yet.
    setSaveErrByStudent((m) => (m[studentId] ? { ...m, [studentId]: "" } : m));
    // DELIBERATELY does not clear attErr, which this line used to do. attErr is
    // the DAY-LOAD failure, and when that fires attByStudent stays empty, so
    // every child renders as un-recorded whether or not they have a record.
    // That banner is the only warning about it and it is still true after a
    // save succeeds, so dismissing it here was hiding a live problem. It clears
    // when the day actually reloads. Do not "restore" this.
    const cols = "id, student_id, present, checked_in_at, dismissal_kind, released_to_contact_id, released_to_name, released_at, notes";
    const updateById = (id) =>
      supabase.from("attendance_records").update(patch).eq("id", id).select(cols).single();
    try {
      const existing = attByStudent[studentId];
      let saved;
      if (existing?.id) {
        const { data, error } = await updateById(existing.id);
        if (error) throw error;
        saved = data;
      } else {
        const insertRow = {
          organization_id: organizationId,
          registration_id: registration.id,
          student_id: studentId,
          session_date: sessionDate,
          ...(campSessionId ? { camp_session_id: campSessionId } : { program_id: programId }),
          ...patch,
        };
        const { data, error } = await supabase
          .from("attendance_records").insert(insertRow).select(cols).single();
        if (error) {
          // A co-instructor already created this child's row for the day (unique
          // student+class+date). Recover by loading that row and updating it.
          if (error.code === "23505") {
            const { data: found } = await supabase
              .from("attendance_records").select("id").eq(filterCol, filterId)
              .eq("student_id", studentId).eq("session_date", dateAtSave).single();
            if (!found?.id) throw error;
            const { data: upd, error: uErr } = await updateById(found.id);
            if (uErr) throw uErr;
            saved = upd;
          } else {
            throw error;
          }
        } else {
          saved = data;
        }
      }
      // Only reflect the save if we're still on the day it was made for.
      if (sessionDateRef.current === dateAtSave) {
        setAttByStudent((m) => ({ ...m, [studentId]: saved }));
      }
    } catch (e) {
      console.error("[RosterSection] attendance save failed", e);
      if (sessionDateRef.current === dateAtSave) {
        // A blanket "check your connection" was wrong for every refusal the
        // attendance trigger raises - the connection had worked, and the save
        // was declined on purpose. The custody ones matter most: an instructor
        // told to retry keeps retrying a release the platform will never allow,
        // instead of ringing the parents. attendanceSaveMessage names the
        // refusal and only says "connection" when it really was one.
        setSaveErrByStudent((m) => ({ ...m, [studentId]: attendanceSaveMessage(e) }));
      }
    } finally {
      setSavingIds((s) => { const n = new Set(s); n.delete(studentId); return n; });
    }
  }

  useEffect(() => {
    if (!filterId) return;
    // Clear the previous class's roster + contacts so a reused-in-place instance
    // never briefly shows another class's campers/PII under the new header.
    setRows(null);
    setContactsByStudent({});
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase
          .from("registrations")
          .select(`
            id, status, payment_status, ach_payment_state, registered_at, notes, ${ROSTER_PAIR_COLS}, ${ROSTER_ADDON_COLS},
            authorized_pickup_contacts, photo_release_consent, custom_field_values,
            student:students (
              id, first_name, last_name, grade, birthdate, pronouns, homeroom_teacher,
              allergies, dietary_restrictions, medical_notes, medical_conditions,
              epipen_required, medications_at_program,
              emergency_contact_name, emergency_contact_phone,
              special_needs_accommodations, dismissal_method, aftercare_provider
            ),
            parent:parents (
              first_name, last_name, email, phone
            )
          `)
          .eq(filterCol, filterId)
          // A waiting child is not in this instructor's class. Without this they appear
          // on the roster the instructor takes into the room, with every safety field
          // (allergies, EpiPen, emergency contact) blank - because the light join form
          // never asked. A blank allergy field on a roster reads as "no allergies".
          // NOTE: the deny-list below does not cover it - 'withdrawn' is not even a
          // legal status value, so that list was never a complete enumeration.
          .neq("status", WAITLIST_STATUS)
          .not("status", "in", "(cancelled,withdrawn)")
          .order("registered_at", { ascending: true });
        if (cancelled) return;
        if (error) {
          console.error("[RosterSection] load failed", error);
          setErr("Couldn't load the roster. Refresh to try again.");
          setRows([]);
          // Clear alongside rows: a stale count from a previous successful load
          // would make the empty state claim hidden unpaid children in a roster
          // that simply failed to load.
          setAllRowCount(null);
          return;
        }
        // A CHILD NOBODY HAS PAID FOR IS NOT IN THIS CLASS. The emailed PDF has
        // filtered on paid-or-confirmed since it was written; this screen never
        // did, so the two disagreed - in the one place the comment below
        // promises they match. An instructor standing in the room would count
        // heads against a name that was only ever an abandoned checkout, then
        // go looking for a child who was never coming.
        //
        // isOnRoster is that same rule, now shared (src/lib/rosterOrder.js and
        // its Deno twin, which email-program-roster imports). Deliberately AFTER
        // the cancelled/waitlist filters in the query rather than folded into
        // them: those say the row is dead, this says the child has no place.
        // Stay All Day: which halves still have a live other half (a database
        // function, since this instructor can't read the other camp's rows).
        const withPlace = (await markLiveHalves(supabase, data ?? [])).filter(isOnRoster);
        if (cancelled) return;
        // How many live rows the query returned before the payment filter, so
        // the empty state can tell "nobody has registered" apart from "everyone
        // who registered abandoned checkout". Never rendered as a roster - the
        // whole point is that these children are not in the room.
        setAllRowCount((data ?? []).length);
        // Alphabetical by FIRST name, not the registration order this showed
        // until 2026-09-01. Jeff asked for it specifically "including instructor
        // portal", and this is the screen an instructor reads standing in front
        // of the class, so it must match the emailed PDF exactly - both now go
        // through src/lib/rosterOrder.js and its Deno twin.
        setRows(sortRosterRows(withPlace));

        // Pull the structured contacts (guardians / authorized pickup / do-not-
        // release / etc.) for these students. Instructors DO receive do_not_release
        // rows (Jessica 2026-07-11 — they enforce it at dismissal); the Chunk 3 RLS
        // policy sends all roles for a class the instructor is confirmed on.
        const studentIds = [...new Set((data ?? []).map((r) => r.student?.id).filter(Boolean))];
        if (studentIds.length) {
          const { data: contacts, error: cErr } = await supabase
            .from("student_contacts")
            .select("id, student_id, role, first_name, last_name, phone, email, relationship, sort_order")
            .in("student_id", studentIds)
            .order("sort_order", { ascending: true });
          if (!cancelled && !cErr && contacts) {
            const byStudent = {};
            for (const c of contacts) (byStudent[c.student_id] ||= []).push(c);
            setContactsByStudent(byStudent);
          }
        }
      } catch (e) {
        if (!cancelled) {
          console.error("[RosterSection] load failed", e);
          setErr("Couldn't load the roster.");
          setRows([]);
          setAllRowCount(null);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [filterCol, filterId]);

  const aggregateCount = typeof enrollment === "number" ? enrollment : null;
  const startTxt = startsOn ? fmtShort(startsOn) : null;
  // "THE ROSTER IS COMING LATER" AND "THE ROSTER IS EMPTY" ARE DIFFERENT
  // SENTENCES, and until the paid-or-confirmed filter landed only the first was
  // reachable: an empty `rows` meant the class had no registrations at all.
  // Now a class can have registrations and still show none, because every one
  // of them is an abandoned checkout - and in that state telling an instructor
  // the roster "lands here closer to your start date" is simply false. It is
  // here; nobody paid. Tracked separately from rows.length so the empty branch
  // below can say which kind of empty this is.
  const hiddenUnpaid = allRowCount !== null && rows !== null
    ? Math.max(0, allRowCount - rows.length)
    : 0;

  return (
    <Section title="Roster">
      <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 16px" }}>
        {err && (
          <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 8, borderRadius: 6, marginBottom: 10, fontSize: 12 }}>
            {err}
          </div>
        )}

        {rows === null && !err && (
          <div style={{ color: MUTED, fontSize: 13 }}>Loading roster…</div>
        )}

        {/* EMPTY BECAUSE EVERYONE ABANDONED CHECKOUT. Its own branch, because the
            one below it promises a roster that is still on its way, and here it
            has already arrived - it is empty, and it will stay empty until
            somebody pays. Newly reachable as of the paid-or-confirmed filter;
            before that these children were listed, with every safety field blank
            because the checkout never collected them.
            Deliberately says nothing about payment: who has and has not paid is
            the operator's business, not the instructor's, and an instructor can
            do nothing with the number anyway. They need one fact - there is
            nobody to teach yet. */}
        {rows !== null && rows.length === 0 && hiddenUnpaid > 0 && !err && (
          <div style={{ color: INK, fontSize: 14, lineHeight: 1.5 }}>
            <div>Nobody is enrolled in this class yet.</div>
            <div style={{ color: MUTED, fontSize: 13, marginTop: 6 }}>
              Names, ages, allergies and emergency contacts appear here as families
              complete their registration.
            </div>
          </div>
        )}

        {rows !== null && rows.length === 0 && hiddenUnpaid === 0 && !err && (
          <div style={{ color: INK, fontSize: 14, lineHeight: 1.5 }}>
            {aggregateCount !== null ? (
              <div>
                <strong>{aggregateCount}</strong> {noun}{aggregateCount === 1 ? "" : "s"} registered so far.
              </div>
            ) : (
              <div>Enrollment count syncs from your registration platform before it starts.</div>
            )}
            <div style={{ color: MUTED, fontSize: 13, marginTop: 6 }}>
              The full roster (names, ages, allergies, emergency contacts) lands here
              {startTxt ? ` closer to ${startTxt}` : " closer to your start date"} — your admin will let you know when it's ready.
            </div>
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
              <div style={{ color: MUTED, fontSize: 12 }}>
                {rows.length} {noun}{rows.length === 1 ? "" : "s"} on the roster
              </div>
              {canRecord && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: INK }}>
                  <span style={{ color: MUTED }}>Attendance for</span>
                  {lockedDate ? (
                    <strong>{prettyDay(sessionDate)}</strong>
                  ) : sessionDates.length > 1 ? (
                    <select
                      value={sessionDate}
                      onChange={(e) => setSessionDate(e.target.value)}
                      style={{ fontSize: 12, fontFamily: "inherit", color: INK, border: `1px solid ${RULE}`, borderRadius: 6, padding: "3px 6px", background: "#fff" }}
                    >
                      {sessionDates.map((d) => (
                        <option key={d} value={d}>{prettyDay(d)}{d === todayStr ? " · today" : ""}</option>
                      ))}
                    </select>
                  ) : (
                    <strong>{prettyDay(sessionDate)}{sessionDate === todayStr ? " · today" : ""}</strong>
                  )}
                </div>
              )}
            </div>

            {canRecord && isFutureSession && (
              <div style={{ background: "#fff", border: `1px dashed ${RULE}`, color: MUTED, padding: 8, borderRadius: 6, marginBottom: 10, fontSize: 12 }}>
                This class day hasn't happened yet. You can record attendance and dismissal on {prettyDay(sessionDate)}.
              </div>
            )}

            {attErr && (
              <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 8, borderRadius: 6, marginBottom: 10, fontSize: 12 }}>
                {attErr}
              </div>
            )}

            {rows.some((r) => r.id in outByReg) && (
              <div style={{ background: "#ffedd5", border: "1px solid #9a3412", color: "#9a3412", padding: 8, borderRadius: 6, marginBottom: 10, fontSize: 13, fontWeight: 600 }}>
                Out {prettyDay(sessionDate)}
                {rows.filter((r) => r.id in outByReg).map((r) => (
                  <div key={r.id} style={{ marginTop: 2 }}>
                    {contactName(r.student ?? {})}
                    {outByReg[r.id] && <span style={{ fontWeight: 400 }}>: {outByReg[r.id]}</span>}
                  </div>
                ))}
              </div>
            )}
            {outErr && (
              <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 8, borderRadius: 6, marginBottom: 10, fontSize: 12 }}>
                Couldn't check who is out {prettyDay(sessionDate)}. Refresh to try again.
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {rows.map((r) => (
                <CamperRow
                  key={r.id}
                  registration={r}
                  contacts={contactsByStudent[r.student?.id] || []}
                  canRecord={canRecord && !isFutureSession}
                  orgAsksDismissal={orgAsksDismissal}
                  attRecord={attByStudent[r.student?.id] || null}
                  saving={savingIds.has(r.student?.id)}
                  saveError={saveErrByStudent[r.student?.id] || ""}
                  onSave={(patch) => saveAttendance(r, patch)}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </Section>
  );
}

// Click-to-call phone (reuses the tel: normalization used elsewhere in this file).
function TelPhone({ phone }) {
  if (!phone) return null;
  const tel = phone.replace(/[^0-9+]/g, "");
  return <a href={`tel:${tel}`} style={{ color: PURPLE, textDecoration: "underline" }}>{phone}</a>;
}

// Was the second copy of this map. Now src/lib/dismissal.js. This surface is the
// one an instructor reads while actually dismissing a child, so it shows
// dismissalSummary() - "Aftercare" without the provider's name is not an answer
// to "where does this child go".

const contactName = (c) => `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim();

function CamperRow({ registration, contacts = [], canRecord = false, orgAsksDismissal = false, attRecord = null, saving = false, saveError = "", onSave }) {
  const s = registration.student;
  if (!s) return null;
  const p = registration.parent;
  const displayName = `${s.first_name ?? ""} ${s.last_name ?? ""}`.trim() || "Unnamed";
  const age = ageFromDob(s.birthdate);
  const hasAllergies = (s.allergies ?? "").trim().length > 0;
  const hasMedical = ((s.medical_notes ?? "") + (s.medical_conditions ?? "")).trim().length > 0 || s.epipen_required;
  const parentName = p ? `${p.first_name ?? ""} ${p.last_name ?? ""}`.trim() : "";
  const guardians = contacts.filter((c) => c.role === "guardian");
  const pickups = contacts.filter((c) => c.role === "authorized_pickup");
  const doNotRelease = contacts.filter((c) => c.role === "do_not_release");
  // Half of a Stay All Day booking (src/lib/stayAllDay.js).
  const sad = stayAllDayRole(registration);

  return (
    <div
      style={{
        background: CREAM,
        border: `1px solid ${RULE}`,
        borderLeft: hasAllergies || hasMedical ? `3px solid ${CORAL}` : `1px solid ${RULE}`,
        borderRadius: 6,
        padding: "10px 12px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8, flexWrap: "wrap" }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>
            {displayName}
            {sad && (
              <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: "#9a3412", background: "#ffedd5", padding: "1px 6px", borderRadius: 9, textTransform: "uppercase", letterSpacing: 0.3 }}>
                {sad.badge}
              </span>
            )}
            {/* Early drop-off / late pickup (src/lib/campAddons.js). */}
            {rosterAddons(registration).map((a) => (
              <span key={a.kind} style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: a.pending ? MUTED : "#1d4ed8", background: a.pending ? "#f3f4f6" : "#dbeafe", padding: "1px 6px", borderRadius: 9, textTransform: "uppercase", letterSpacing: 0.3 }}>
                {a.badge}{a.pending ? " (not confirmed yet)" : ""}
              </span>
            ))}
            {s.pronouns && (
              <span style={{ color: MUTED, fontSize: 11, marginLeft: 6, fontWeight: 500 }}>
                ({s.pronouns})
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 2 }}>
            {age !== null && <>age {age}</>}
            {s.grade != null && <>{age !== null ? " · " : ""}grade {s.grade}</>}
            {/* Homeroom teacher. This roster is the screen an instructor is
                holding when they go to collect a class, and at most of these
                schools the youngest kids are fetched FROM their classroom -
                Ainsworth's own arrival instructions say "the instructor will
                pick up kindergarten and first graders from their classrooms".
                The column has been collected since the beginning and no
                instructor-facing surface has ever selected it, so the answer
                to "which room is Nicolas in" lived only in the admin roster.
                Rendered only when set: "homeroom" followed by nothing reads as
                a system that lost the name. */}
            {(s.homeroom_teacher ?? "").trim() && (
              <>{age !== null || s.grade != null ? " · " : ""}homeroom {s.homeroom_teacher.trim()}</>
            )}
          </div>
        </div>
      </div>

      {/* Parent contact — always show if we have a parent row at all.
          The instructor calls the parent first for pickup or anything
          non-emergency; emergency contact is the secondary number. */}
      {p && (
        <div style={{ marginTop: 8, padding: "6px 10px", background: "#fff", border: `1px solid ${RULE}`, borderRadius: 4, fontSize: 12, color: INK }}>
          <strong style={{ color: INK }}>Parent:</strong>{" "}
          {parentName || <em style={{ color: MUTED }}>name not on file</em>}
          {p.phone && <> · <TelPhone phone={p.phone} /></>}
          {p.email && <> · {p.email}</>}
        </div>
      )}

      {guardians.length > 0 && (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>{guardians.length > 1 ? "Guardians:" : "Second guardian:"}</strong>{" "}
          {guardians.map((g, i) => (
            <span key={g.id}>
              {i > 0 ? "; " : ""}{contactName(g)}{g.phone && <> · <TelPhone phone={g.phone} /></>}
            </span>
          ))}
        </div>
      )}

      {hasAllergies && (
        <div style={{ marginTop: 6, padding: "6px 10px", background: `${CORAL}1F`, border: `1px solid ${CORAL}55`, borderRadius: 4, fontSize: 12, color: INK }}>
          <strong style={{ color: CORAL }}>Allergies:</strong> {s.allergies}
        </div>
      )}

      {/* Always show a Medical line. If something's there, render it
          (with EpiPen flag in coral if applicable). If nothing's there,
          state "None reported by parent" so the instructor knows the
          parent affirmatively answered "No"/"None" in the Squarespace
          health-conditions field. */}
      <div style={{ marginTop: 6, padding: "6px 10px", background: hasMedical ? `${CORAL}10` : "#fff", border: `1px solid ${hasMedical ? `${CORAL}33` : RULE}`, borderRadius: 4, fontSize: 12, color: INK }}>
        <strong>Medical:</strong>{" "}
        {hasMedical ? (
          <>
            {s.epipen_required && <span style={{ color: CORAL, fontWeight: 700 }}>EpiPen required. </span>}
            {[s.medical_conditions, s.medical_notes, s.medications_at_program ? `Meds: ${s.medications_at_program}` : null]
              .filter(Boolean)
              .join(" · ") || <em style={{ color: MUTED }}>None reported by parent</em>}
          </>
        ) : (
          <em style={{ color: MUTED }}>None reported by parent</em>
        )}
      </div>

      {s.dietary_restrictions && (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>Dietary:</strong> {s.dietary_restrictions}
        </div>
      )}

      {s.special_needs_accommodations && (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>Accommodations:</strong> {s.special_needs_accommodations}
        </div>
      )}

      {(s.emergency_contact_name || s.emergency_contact_phone) && (
        <div style={{ marginTop: 6, fontSize: 12, color: MUTED }}>
          <strong style={{ color: INK }}>Emergency contact:</strong>{" "}
          {s.emergency_contact_name}
          {s.emergency_contact_phone && <> · <TelPhone phone={s.emergency_contact_phone} /></>}
        </div>
      )}

      {sad?.arrival && (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>Arrival:</strong> {sad.arrival}
        </div>
      )}
      {/* A Stay All Day child does not go home after the morning camp. */}
      {sad?.dismissal ? (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>Dismissal:</strong> {sad.dismissal}
        </div>
      ) : s.dismissal_method && (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>Dismissal:</strong> {dismissalSummary(s)}
        </div>
      )}

      {/* Authorized pickup — structured student_contacts first; fall back to the
          legacy free-text column for registrations loaded before this feature. */}
      {pickups.length > 0 ? (
        <div style={{ marginTop: 6, fontSize: 12, color: INK }}>
          <strong>Authorized pickup:</strong>{" "}
          {pickups.map((c, i) => (
            <span key={c.id}>
              {i > 0 ? "; " : ""}{contactName(c)}{c.phone && <> · <TelPhone phone={c.phone} /></>}
            </span>
          ))}
        </div>
      ) : registration.authorized_pickup_contacts ? (
        <div style={{ marginTop: 6, fontSize: 12, color: MUTED }}>
          <strong style={{ color: INK }}>Authorized pickup:</strong> {registration.authorized_pickup_contacts}
        </div>
      ) : null}

      {/* Do-not-release — sensitive custody info. Instructors DO see it (they
          enforce dismissal); view-only admin users are gated out at the RLS layer. */}
      {doNotRelease.length > 0 && (
        <div style={{ marginTop: 6, padding: "6px 10px", background: `${CORAL}1F`, border: `1px solid ${CORAL}55`, borderRadius: 4, fontSize: 12, color: INK }}>
          <strong style={{ color: CORAL }}>Do NOT release to:</strong>{" "}
          {doNotRelease.map((c) => contactName(c)).filter(Boolean).join("; ")}
        </div>
      )}

      {registration.notes && (
        <div style={{ marginTop: 6, fontSize: 12, color: MUTED, fontStyle: "italic" }}>
          Note: {registration.notes}
        </div>
      )}

      {canRecord && (
        <AttendanceControls
          pickups={pickups}
          guardians={guardians}
          doNotRelease={doNotRelease}
          dismissalMethod={s.dismissal_method}
          // The destination, not just the category. The roster line above already
          // reads "Aftercare: Champions", but this is the control the instructor
          // actually operates, and on a phone the two are rarely on screen together.
          aftercareProvider={s.aftercare_provider}
          // Morning half of Stay All Day: the release is a handoff to the
          // afternoon camp, offered first (AttendanceControls).
          stayAllDayHandoff={sad?.handoffName || null}
          parent={p}
          orgAsksDismissal={orgAsksDismissal}
          attRecord={attRecord}
          saving={saving}
          onSave={onSave}
        />
      )}

      {/* Directly under the control that was just tapped, inside this child's
          card, so the refusal is on screen wherever the roster is scrolled to.
          role="alert" so a screen reader announces it without a focus move -
          an instructor at pick-up is holding a child, not reading carefully. */}
      {saveError && (
        <div
          role="alert"
          style={{
            marginTop: 8, background: `${CORAL}1F`, border: `1px solid ${CORAL}`,
            color: CORAL, padding: 8, borderRadius: 6, fontSize: 12, lineHeight: 1.45,
          }}
        >
          {saveError}
        </div>
      )}
    </div>
  );
}

// The instructor's attendance check-in + dismissal picker for one child, for the
// currently-selected class day. Dismissal is a SELECTION only — the child's
// authorized-pickup names (+ "walked/biked" when that's their method). There is
// NO free-text release: an instructor can never release a child to a name they
// type. A do-not-release person can never be a pickup (enforced at registration);
// we defensively drop any name that appears on both lists. If someone who isn't on
// the list shows up, the instructor does NOT release — they call the family and
// the person is added to the authorized list (parent portal / admin roster editor)
// before they become selectable. That keeps the authorized list the single source
// of truth and makes the log trustworthy.
function AttendanceControls({ pickups = [], guardians = [], doNotRelease = [], dismissalMethod, aftercareProvider, stayAllDayHandoff = null, parent, orgAsksDismissal = false, attRecord, saving, onSave }) {
  const [pickValue, setPickValue] = useState(""); // controlled dismissal <select>

  // Canonical name match: lowercase, collapse all whitespace to one space,
  // trim. IDENTICAL to private.norm_person_name() in the DB so the picker's
  // do-not-release drop and the trigger's do-not-release backstop agree on
  // messy-roster whitespace (a barred "John  Smith" can't slip through here and
  // then get caught only server-side, and vice versa).
  const normName = (s) => (s || "").toLowerCase().replace(/\s+/g, " ").trim();
  const dnrNames = new Set(
    doNotRelease.map((c) => normName(contactName(c))).filter(Boolean),
  );

  // The people this child can be released to, in one list. The account parent
  // and any guardians are inherently authorized to collect their own child, so
  // they lead the list (kind 'released_to_guardian'); the extra authorized
  // pickups the family listed follow ('released_to_adult'). Precedence
  // parent > guardian > pickup dedupes the same person appearing in two roles
  // (e.g. a parent who also typed themselves on the pickup list). Anyone whose
  // name is on the do-not-release list is dropped (the DB trigger enforces the
  // same rule authoritatively).
  const parentName = parent ? contactName(parent) : "";
  const releaseOptions = [];
  const seenNames = new Set();
  const dnrHas = (nm) => dnrNames.has(normName(nm));
  if (parentName && !dnrHas(parentName)) {
    releaseOptions.push({ value: "__parent__", label: `${parentName} (parent)`, kind: "released_to_guardian", contactId: null, name: parentName });
    seenNames.add(normName(parentName));
  }
  for (const g of guardians) {
    const nm = contactName(g);
    if (!nm || dnrHas(nm) || seenNames.has(normName(nm))) continue;
    releaseOptions.push({ value: g.id, label: `${nm} (guardian)`, kind: "released_to_guardian", contactId: g.id, name: nm });
    seenNames.add(normName(nm));
  }
  for (const c of pickups) {
    const nm = contactName(c);
    if (!nm || dnrHas(nm) || seenNames.has(normName(nm))) continue;
    releaseOptions.push({ value: c.id, label: nm, kind: "released_to_adult", contactId: c.id, name: nm });
    seenNames.add(normName(nm));
  }
  const canWalk = dismissalMethod === WALKS_OR_BIKES;
  // An aftercare child is collected by nobody, so releaseOptions above is empty
  // for them - the registration form deliberately does not ask for an authorized
  // pickup list when the answer is aftercare. Without this option the instructor's
  // only choices would be the parent and guardians, i.e. recording that a parent
  // collected a child who actually went to aftercare, or leaving the dismissal
  // blank. A wrong custody record is worse than none.
  const canAftercare = dismissalMethod === AFTERCARE;

  const present = attRecord?.present ?? null;
  const released = Boolean(attRecord?.released_at);
  const releasedTime = attRecord?.released_at
    ? new Date(attRecord.released_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    : null;

  function markPresent(value) {
    if (saving) return;
    // checked_in_at is an arrival time — only meaningful when present.
    onSave({ present: value, checked_in_at: value ? new Date().toISOString() : null });
  }

  function pickDismissal(e) {
    const v = e.target.value;
    setPickValue(""); // action menu — snap back to placeholder so a re-pick re-fires
    if (!v) return;
    if (v === "__walk__") {
      onSave({ dismissal_kind: "walked_or_biked", released_to_contact_id: null, released_to_name: "Walked / biked home", released_at: new Date().toISOString(), notes: null });
      return;
    }
    if (v === "__stay_all_day__" && stayAllDayHandoff) {
      // A Stay All Day child going from the morning camp to the afternoon one:
      // handed to a program, collected by nobody - the same shape as aftercare,
      // so Class Reports reads it as a normal release (released_to_adult with
      // no contact row would flag it as unauthorized). The name says where.
      onSave({
        dismissal_kind: DISMISSAL_KIND_AFTERCARE,
        released_to_contact_id: null,
        released_to_name: stayAllDayHandoff,
        released_at: new Date().toISOString(),
        notes: null,
      });
      return;
    }
    if (v === "__aftercare__") {
      // Its own dismissal_kind, not released_to_adult: Class Reports flags
      // released_to_adult with no contact row as an authorization violation, and
      // this is the normal, correct path. released_to_name carries the provider so
      // the record says where the child actually went.
      onSave({
        dismissal_kind: DISMISSAL_KIND_AFTERCARE,
        released_to_contact_id: null,
        released_to_name: aftercareReleaseLabel(aftercareProvider),
        released_at: new Date().toISOString(),
        notes: null,
      });
      return;
    }
    const opt = releaseOptions.find((o) => o.value === v);
    if (opt) {
      onSave({ dismissal_kind: opt.kind, released_to_contact_id: opt.contactId, released_to_name: opt.name, released_at: new Date().toISOString(), notes: null });
    }
  }

  const btn = (active, activeColor) => ({
    fontSize: 12,
    fontFamily: "inherit",
    fontWeight: 600,
    padding: "5px 12px",
    borderRadius: 6,
    cursor: saving ? "default" : "pointer",
    border: `1px solid ${active ? activeColor : RULE}`,
    background: active ? `${activeColor}1A` : "#fff",
    color: active ? activeColor : MUTED,
  });

  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px dashed ${RULE}` }}>
      {/* Attendance */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: INK, minWidth: 78 }}>Attendance</span>
        <button type="button" disabled={saving} onClick={() => markPresent(true)} style={btn(present === true, OK_GREEN)}>Present</button>
        {/* A released child was present — can't flip to Absent without a
            contradictory custody record. Undo the release ("change" below)
            first. The DB trigger rejects the same combination. */}
        <button
          type="button"
          disabled={saving || released}
          onClick={() => markPresent(false)}
          title={released ? "Undo the release first to mark absent" : undefined}
          style={{ ...btn(present === false, CORAL), ...(released ? { opacity: 0.45, cursor: "default" } : {}) }}
        >
          Absent
        </button>
        {attRecord?.checked_in_at && present === true && (
          <span style={{ fontSize: 11, color: MUTED }}>
            ✓ checked in {new Date(attRecord.checked_in_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
          </span>
        )}
      </div>

      {/* Dismissal — only when this provider asks the dismissal question at
          registration. Off = attendance-only; the picker has no authorized-pickup
          data to draw from, so it disappears entirely. */}
      {orgAsksDismissal && (
      <>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, color: INK, minWidth: 78 }}>Dismissal</span>
        {released ? (
          <span style={{ fontSize: 12, color: OK_GREEN, fontWeight: 600 }}>
            ✓ {releaseConfirmationLine(attRecord.dismissal_kind, attRecord.released_to_name)}{releasedTime ? ` at ${releasedTime}` : ""}
          </span>
        ) : present === false ? (
          // Marked absent — a dismissal record would contradict the attendance.
          <span style={{ fontSize: 12, color: MUTED }}>Not needed — marked absent</span>
        ) : (
          <select
            value={pickValue}
            disabled={saving}
            onChange={pickDismissal}
            style={{ fontSize: 12, fontFamily: "inherit", color: INK, border: `1px solid ${RULE}`, borderRadius: 6, padding: "5px 6px", background: "#fff", maxWidth: 260 }}
          >
            <option value="" disabled>Released to…</option>
            {stayAllDayHandoff && <option value="__stay_all_day__">Stayed for the afternoon camp</option>}
            {releaseOptions.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
            {canWalk && <option value="__walk__">Walked / biked home</option>}
            {canAftercare && <option value="__aftercare__">{aftercareReleaseLabel(aftercareProvider)}</option>}
          </select>
        )}
        {released && !saving && (
          <button
            type="button"
            onClick={() => onSave({ dismissal_kind: null, released_to_contact_id: null, released_to_name: null, released_at: null, notes: null })}
            style={{ fontSize: 11, fontFamily: "inherit", background: "none", border: "none", color: PURPLE, textDecoration: "underline", cursor: "pointer", padding: 0 }}
          >
            change
          </button>
        )}
      </div>

      {/* Not-on-the-list guidance — never a text box. The instructor doesn't
          release to an unlisted person; they call the family, and the person is
          added to the pickup list (parent portal / admin) before pickup. */}
      {!released && present !== false && (
        <div style={{ marginTop: 6, fontSize: 11, color: MUTED, lineHeight: 1.5 }}>
          Not one of these? Don't release the child. Call the family
          {parent?.phone && <> (<TelPhone phone={parent.phone} />)</>} and have them add the person to the pickup list first.
        </div>
      )}
      </>
      )}

      {/* Do-not-release reminder (custody-sensitive; instructors enforce it).
          Deliberately OUTSIDE the dismissal block: this is a pure safety warning
          that must show whenever a child has a barred name, even for providers
          running attendance-only (no in-app dismissal picker). */}
      {doNotRelease.length > 0 && (
        <div style={{ marginTop: 6, fontSize: 11, color: CORAL, fontWeight: 600 }}>
          Do NOT release to: {doNotRelease.map((c) => contactName(c)).filter(Boolean).join("; ")}
        </div>
      )}
    </div>
  );
}

function ageFromDob(dob) {
  if (!dob) return null;
  const d = new Date(`${dob}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age -= 1;
  return age;
}

function LessonsSection({ curriculumId, curriculumName }) {
  const [docs, setDocs] = useState(null); // null = loading, [] = empty
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!curriculumId) {
      setDocs([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const { data, error } = await supabase.functions.invoke(
          "get-instructor-curriculum-docs",
          { body: { curriculum_id: curriculumId } },
        );
        if (cancelled) return;
        if (error || data?.error) {
          setErr(data?.error === "not_assigned_to_curriculum"
            ? "We couldn't find materials for this class yet."
            : "Couldn't load materials. Try again later.");
          setDocs([]);
          return;
        }
        setDocs(data?.documents ?? []);
      } catch (e) {
        if (!cancelled) {
          console.error("[LessonsSection] load failed", e);
          setErr("Couldn't load materials.");
          setDocs([]);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [curriculumId]);

  return (
    <Section title="Lessons & materials">
      <div style={{
        background: "#fff",
        border: `1px solid ${RULE}`,
        borderRadius: 8,
        padding: "14px 16px",
      }}>
        {docs === null ? (
          <div style={{ color: MUTED, fontSize: 13 }}>Loading materials…</div>
        ) : err ? (
          <div style={{ color: MUTED, fontSize: 13 }}>{err}</div>
        ) : docs.length === 0 ? (
          <div style={{ color: MUTED, fontSize: 13, lineHeight: 1.5 }}>
            No materials uploaded yet for <strong style={{ color: INK }}>{curriculumName}</strong>. Your admin will add the instructor guide and materials list before it starts.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {DOC_TYPE_ORDER.map((type) => {
              const inType = docs.filter((d) => d.doc_type === type);
              if (inType.length === 0) return null;
              return (
                <div key={type}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 6 }}>
                    {DOC_TYPE_LABEL[type]}
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    {inType.map((d) => <DocLinkRow key={d.id} doc={d} />)}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Section>
  );
}

const DOC_TYPE_ORDER = ["instructor_guide", "materials_list", "student_materials", "other"];
const DOC_TYPE_LABEL = {
  instructor_guide: "Instructor guide",
  materials_list: "Materials list",
  student_materials: "Student materials",
  other: "Other",
};

function docViewerUrl(signedUrl, filename) {
  if (!signedUrl || !filename) return signedUrl;
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (ext === "pdf" || !["docx","doc","xlsx","xls","pptx","ppt","txt","md"].includes(ext)) return signedUrl;
  return `https://docs.google.com/gview?url=${encodeURIComponent(signedUrl)}&embedded=true`;
}

function fileExtBadge(filename) {
  if (!filename) return null;
  const ext = (filename.split(".").pop() || "").toUpperCase();
  if (!ext) return null;
  const colors = { PDF: "#c0392b", DOCX: "#2b5797", DOC: "#2b5797", XLSX: "#217346", XLS: "#217346", TXT: "#6b6b6b", MD: "#6b6b6b" };
  return (
    <span style={{ fontSize: 10, fontWeight: 700, color: "#fff", background: colors[ext] || "#6b6b6b", borderRadius: 3, padding: "1px 5px", flexShrink: 0 }}>
      {ext}
    </span>
  );
}

function DocLinkRow({ doc }) {
  const name = doc.original_filename || (doc.source_type === "drive_link" ? "Open in Drive" : "Open");
  const href = doc.download_url;
  if (!href) {
    return (
      <div style={{ fontSize: 13, color: MUTED, padding: "8px 10px", background: "#fafaf6", border: `1px solid ${RULE}`, borderRadius: 6 }}>
        {name} — temporarily unavailable.
      </div>
    );
  }
  const viewUrl = doc.source_type === "drive_link" ? href : docViewerUrl(href, doc.original_filename);
  const isDirect = viewUrl === href;
  return (
    <div style={{
      display: "flex",
      flexDirection: "column",
      gap: 4,
      padding: "10px 12px",
      background: "#fafaf6",
      border: `1px solid ${RULE}`,
      borderRadius: 6,
    }}>
      <a
        href={viewUrl}
        target="_blank"
        rel="noopener noreferrer"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          textDecoration: "none",
          color: INK,
          fontSize: 13,
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden", marginRight: 12 }}>
          {fileExtBadge(doc.original_filename)}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</span>
        </span>
        <span style={{ color: PURPLE, fontWeight: 600, flexShrink: 0 }}>
          Open →
        </span>
      </a>
      {!isDirect && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          style={{ fontSize: 11, color: MUTED, textDecoration: "underline", marginLeft: 1 }}
        >
          Can't view? Download instead
        </a>
      )}
    </div>
  );
}

// PayView: instructor's own pay summary. Groups their
// session_delivery_confirmations by camp_session and adds distance bonus
// (from the linked camp_assignment, paid once per camp). Top of page
// shows season totals.
//
// RLS already restricts session_delivery_confirmations to the
// instructor's own rows via instructor_read_confirmations
// (instructor_id = private.current_instructor_id()). We pass the
// explicit .eq() too as defense-in-depth.
//
// Status copy is user-friendly, not the raw enum. The wording, the group rule and
// the totals bucketing all live in src/lib/instructorPayStatus.js, which is where
// the list of statuses is kept honest against the database CHECK constraint -- do
// not re-spell any of them here.
function PayView({ instructorId, onBack, stripePayEnabled }) {
  const [data, setData] = useState(null); // null = loading
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!instructorId) return;
    let cancelled = false;
    (async () => {
      try {
        const { data: confs, error: confErr } = await supabase
          .from("session_delivery_confirmations")
          .select(
            `id, camp_session_id, program_id, session_date, session_type, confirmed_by,
             confirmed_at, pay_status, pay_amount_cents,
             pay_adjustment_cents, pay_adjustment_reason`
          )
          .eq("instructor_id", instructorId)
          // Both camp days (camp_session_id) AND after-school sessions (program_id).
          // Exclude cron-seeded placeholders — a day the instructor hasn't
          // confirmed isn't earned pay yet (it shows in Daily check-in instead).
          .neq("confirmed_by", "pending")
          .order("session_date", { ascending: false });
        if (confErr) throw confErr;
        if (cancelled) return;

        const rows = confs ?? [];
        if (rows.length === 0) {
          setData({ entries: [], totals: emptyTotals() });
          return;
        }

        // Enrich camp rows from camp_sessions/camp_assignments and after-school
        // rows from programs/program_assignments — each keyed by its own reference.
        const campSessionIds = [...new Set(rows.filter((r) => r.camp_session_id).map((r) => r.camp_session_id))];
        const programIds = [...new Set(rows.filter((r) => r.program_id).map((r) => r.program_id))];
        const NONE = Promise.resolve({ data: [] });

        const [{ data: sessions }, { data: campAssns }, { data: programs }, { data: progAssns }] = await Promise.all([
          campSessionIds.length
            ? supabase.from("camp_sessions").select("id, curriculum_name, starts_on, ends_on, location_name, week_num").in("id", campSessionIds)
            : NONE,
          campSessionIds.length
            ? supabase.from("camp_assignments").select("camp_session_id, role, distance_bonus_cents, distance_bonus_paid_at").eq("instructor_id", instructorId).in("camp_session_id", campSessionIds)
            : NONE,
          programIds.length
            // Location NAME via program_locations_public, not the base table.
            // This is the PAY history, so it spans assignments in any status -
            // including `withdrawn` (11 rows on prod). The assignment-scoped
            // policy in 20260825c deliberately covers only published /
            // change_requested / confirmed, so once 20260825d scopes the
            // cross-tenant public policy to anon, a withdrawn row read from the
            // base table would render with no site name. The view has no such
            // dependency and carries `name`, which is all this read wants.
            // class_days is what tells formatDayLabel this is a camp; without it
            // a Mon-Thu camp falls back to day_of_week and reads "Mondays".
            ? supabase.from("programs").select("id, curriculum, day_of_week, class_days, start_time, end_time, program_locations:program_locations_public(name)").in("id", programIds)
            : NONE,
          programIds.length
            ? supabase.from("program_assignments").select("program_id, role, distance_bonus_cents, distance_bonus_paid_at").eq("instructor_id", instructorId).in("program_id", programIds)
            : NONE,
        ]);

        const sessionById = new Map((sessions ?? []).map((s) => [s.id, s]));
        const campAssnBySession = new Map((campAssns ?? []).map((a) => [a.camp_session_id, a]));
        const programById = new Map((programs ?? []).map((p) => [p.id, p]));
        const progAssnByProgram = new Map((progAssns ?? []).map((a) => [a.program_id, a]));

        // Group by camp_session OR program into a normalized display entry.
        const grouped = new Map();
        for (const r of rows) {
          const isCamp = !!r.camp_session_id;
          const key = isCamp ? `c:${r.camp_session_id}` : `p:${r.program_id}`;
          if (!grouped.has(key)) {
            if (isCamp) {
              const sess = sessionById.get(r.camp_session_id);
              if (!sess) continue; // enrichment missing — skip the whole group
              const assn = campAssnBySession.get(r.camp_session_id);
              grouped.set(key, {
                key, kind: "camp",
                title: sess.curriculum_name,
                weekNum: sess.week_num ?? null,
                datesLabel: `${fmtShort(sess.starts_on)} – ${fmtShort(sess.ends_on)}`,
                locationName: sess.location_name ?? null,
                role: assn?.role ?? null,
                distance_bonus_cents: assn?.distance_bonus_cents ?? 0,
                distance_bonus_paid_at: assn?.distance_bonus_paid_at ?? null,
                confirmations: [],
                sortDate: sess.starts_on ?? r.session_date,
              });
            } else {
              const prog = programById.get(r.program_id);
              if (!prog) continue;
              const assn = progAssnByProgram.get(r.program_id);
              const when = [
                formatDayLabel(prog),
                [prog.start_time, prog.end_time].filter(Boolean).map(formatTimeText).join("–"),
              ].filter(Boolean).join(" · ");
              grouped.set(key, {
                key, kind: "program",
                title: prog.curriculum || "Class",
                weekNum: null,
                datesLabel: when || "After-school",
                locationName: prog.program_locations?.name ?? null,
                role: assn?.role ?? null,
                distance_bonus_cents: assn?.distance_bonus_cents ?? 0,
                distance_bonus_paid_at: assn?.distance_bonus_paid_at ?? null,
                confirmations: [],
                sortDate: r.session_date, // rows are date-desc, so first = most recent
              });
            }
          }
          const g = grouped.get(key);
          if (g) g.confirmations.push(r);
        }

        const entries = [...grouped.values()].sort((a, b) =>
          (b.sortDate ?? "").localeCompare(a.sortDate ?? "")
        );

        // Totals across everything visible to this instructor.
        const totals = entries.reduce(
          (acc, c) => {
            const base = c.confirmations.reduce((s, r) => s + (r.pay_amount_cents ?? 0), 0);
            const bonus = c.confirmations.reduce((s, r) => s + (r.pay_adjustment_cents ?? 0), 0);
            const distance = c.distance_bonus_cents ?? 0;
            const grand = base + bonus + distance;
            acc.base += base;
            acc.bonus += bonus;
            acc.distance += distance;
            acc.grand += grand;
            // Stage-by-status totals. The buckets are disjoint and cover every
            // status, so they always sum to `grand` -- worth preserving if you add
            // one. Before 2026-09-15 there was no 'paid' bucket, so every settled
            // session landed in 'processing' and an instructor's own screen told
            // them money already in their bank was still on its way.
            for (const r of c.confirmations) {
              acc.byStage[payStage(r.pay_status)] +=
                (r.pay_amount_cents ?? 0) + (r.pay_adjustment_cents ?? 0);
            }
            // The distance bonus is NOT inferred from the day rows -- it carries its
            // own paid stamp, and for a camp it rides a single payout while the days
            // settle separately, so the two legitimately disagree.
            acc.byStage[
              distanceBonusStage(c.distance_bonus_paid_at, groupPayStatus(c.confirmations.map((r) => r.pay_status)))
            ] += distance;
            return acc;
          },
          { base: 0, bonus: 0, distance: 0, grand: 0, byStage: emptyStages() }
        );

        if (!cancelled) setData({ entries, totals });
      } catch (e) {
        console.error("[PayView] load failed", e);
        if (!cancelled) {
          setErr("Couldn't load your pay. Try again.");
          setData({ entries: [], totals: emptyTotals() });
        }
      }
    })();
    return () => { cancelled = true; };
  }, [instructorId]);

  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        style={{
          background: "transparent",
          border: "none",
          color: PURPLE,
          fontSize: 13,
          fontWeight: 600,
          fontFamily: "inherit",
          cursor: "pointer",
          padding: 0,
          marginBottom: 12,
        }}
      >
        ← Back to schedule
      </button>

      <h1 style={{ margin: "0 0 6px", fontSize: 24, fontWeight: 700, color: INK, letterSpacing: -0.3 }}>
        Your pay
      </h1>
      <p style={{ color: MUTED, margin: "0 0 18px", fontSize: 13, lineHeight: 1.5 }}>
        Earned from camps and after-school classes you marked taught. Updates the moment you check in on the assignment detail.
      </p>

      {err && (
        <div style={{ background: `${CORAL}1F`, border: `1px solid ${CORAL}`, color: CORAL, padding: 12, borderRadius: 8, marginBottom: 14, fontSize: 13 }}>
          {err}
        </div>
      )}

      {data === null && (
        <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>
      )}

      {data !== null && data.entries.length === 0 && !err && (
        <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: 28, color: MUTED, textAlign: "center", lineHeight: 1.5 }}>
          You haven't marked any sessions taught yet. Open a confirmed camp or class, then use <strong>Daily check-in</strong> after each session to start tracking pay.
        </div>
      )}

      {data !== null && data.entries.length > 0 && (
        <>
          <PayTotalsCard totals={data.totals} />
          <div style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 16 }}>
            {data.entries.map((c) => (
              <PayEntryCard key={c.key} entry={c} />
            ))}
          </div>
        </>
      )}

      {/* ONLY when this provider actually pays through Stripe. Otherwise this
          card is a dead end with a lie in it: the instructor has no Stripe
          account and never will, so the deep link returns no_stripe_account and
          the error tells them to "finish your Stripe onboarding — it's in your
          onboarding wizard", a step effectiveStepOrder deliberately removed and
          which they can never reach. The copy also promises a setup form for
          bank details and an SSN that nobody at this provider should ever be
          asked for. Same gate on the W-9/1099 row in the documents drawer. */}
      {data !== null && stripePayEnabled && (
        <div style={{ marginTop: 22, padding: "16px 18px", background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12 }}>
          <div style={{ fontSize: 13, color: INK, fontWeight: 600, marginBottom: 4 }}>
            Manage payouts, bank info, and tax docs
          </div>
          <div style={{ fontSize: 12, color: MUTED, marginBottom: 10, lineHeight: 1.5 }}>
            Opens your Stripe Express. If your account isn&rsquo;t finished yet, you&rsquo;ll land on the setup form to add your bank, address, and SSN &mdash; Stripe will pick up where you left off. If you&rsquo;re done, you go straight to your payouts dashboard where your W&#8209;9 and 1099 live.
          </div>
          <StripeExpressDeepLink variant="button" title="Open your Stripe Express →" />
        </div>
      )}
    </div>
  );
}

function PayTotalsCard({ totals }) {
  return (
    <div style={{ background: PURPLE, color: "#fff", borderRadius: 12, padding: "16px 18px" }}>
      <div style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: 0.6, opacity: 0.8 }}>
        Total earned
      </div>
      <div style={{ fontSize: 32, fontWeight: 700, marginTop: 2, letterSpacing: -0.5 }}>
        {dollars(totals.grand)}
      </div>
      {/* Only the buckets that hold money. A fully-paid instructor should not read
          three $0 tiles to find the one number that matters, and an instructor with
          nothing held should never see the words "On hold" at all. The visible tiles
          still sum to Total earned, because a hidden one is zero by definition.
          auto-fit rather than a fixed column count because instructors read this on
          a phone: at 375px it lays the tiles out 2x2 (verified on staging) instead
          of squeezing four into one row. */}
      {STAGE_TILES.some((t) => totals.byStage[t.key] !== 0) && (
        <div style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(96px, 1fr))",
          gap: 10,
          marginTop: 14,
          fontSize: 11,
        }}>
          {STAGE_TILES.filter((t) => totals.byStage[t.key] !== 0).map((t) => (
            <StageBlock key={t.key} label={t.label} amount={totals.byStage[t.key]} />
          ))}
        </div>
      )}
    </div>
  );
}

// Money flows left to right; "On hold" is the exception and sits last. Keys must
// match emptyStages() -- instructorPayStatus.test.mjs asserts they do, so a bucket
// added there without a tile here fails the suite rather than going unseen.
const STAGE_TILES = [
  { key: "processing", label: "Processing" },
  { key: "approved", label: "Approved" },
  { key: "paid", label: "Paid" },
  { key: "held", label: "On hold" },
];

function StageBlock({ label, amount }) {
  return (
    <div style={{ background: "rgba(255,255,255,0.1)", borderRadius: 6, padding: "8px 10px" }}>
      <div style={{ opacity: 0.8, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</div>
      <div style={{ fontWeight: 700, fontSize: 14, marginTop: 2 }}>{dollars(amount)}</div>
    </div>
  );
}

function PayEntryCard({ entry }) {
  const confs = entry.confirmations.slice().sort((a, b) => (a.session_date ?? "").localeCompare(b.session_date ?? ""));
  const base = confs.reduce((acc, r) => acc + (r.pay_amount_cents ?? 0), 0);
  const bonus = confs.reduce((acc, r) => acc + (r.pay_adjustment_cents ?? 0), 0);
  const distance = entry.distance_bonus_cents ?? 0;
  const grand = base + bonus + distance;
  const status = groupPayStatus(confs.map((r) => r.pay_status));
  // friendlyPayStatus returns null for a status it has never been told about. Show
  // the raw value rather than defaulting: a `default:` branch is exactly what let
  // 'paid' masquerade as "Processing" for the whole life of payouts.
  // `grand` is passed because a withheld day that nets nothing should not tell an
  // instructor to contact anyone about it -- see friendlyPayStatus. It is the same
  // number rendered as the card's amount, so the badge and the figure beside it
  // cannot disagree.
  const friendly = friendlyPayStatus(status, grand);
  const statusLabel = friendly?.label ?? status;
  const statusColor = friendly ? TONE_COLOR[friendly.tone] : MUTED;

  return (
    <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 18px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 14, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px", minWidth: 200 }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: INK, lineHeight: 1.3 }}>
            {entry.title}
            {entry.kind === "program" && (
              <span style={{ color: PURPLE, marginLeft: 8, fontSize: 11, fontWeight: 400 }}>· after-school</span>
            )}
            {entry.weekNum && (
              <span style={{ color: MUTED, marginLeft: 8, fontSize: 12, fontWeight: 400 }}>
                · Week {entry.weekNum}
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 3, lineHeight: 1.5 }}>
            {entry.datesLabel}
            {entry.locationName && ` · ${entry.locationName}`}
            {entry.role && ` · ${entry.role}`}
          </div>
        </div>
        <div style={{ textAlign: "right", minWidth: 120 }}>
          <div style={{ fontSize: 18, fontWeight: 700, color: INK }}>
            {/* dollars() returns "" for zero, which is right where it hides an
                absent bonus line but wrong for THE TOTAL: a fully-withheld card
                rendered its amount as blank, so it read "Base: $80" with no total
                beside it -- like the figure had failed to load, and half-implying
                the $80 was owed. Only reachable since a $0 card started saying
                "Not paid" instead of "Held", which is how it was found. */}
            {dollars(grand) || "$0"}
          </div>
          <div
            style={{
              display: "inline-block",
              marginTop: 4,
              padding: "2px 8px",
              borderRadius: 999,
              fontSize: 10,
              fontWeight: 700,
              textTransform: "uppercase",
              letterSpacing: 0.5,
              color: statusColor,
              background: `${statusColor}1F`,
              border: `1px solid ${statusColor}55`,
            }}
          >
            {statusLabel}
          </div>
        </div>
      </div>

      <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px solid ${RULE}`, fontSize: 12, color: MUTED, lineHeight: 1.6 }}>
        <div>
          <strong>{confs.length} day{confs.length === 1 ? "" : "s"} marked taught:</strong>{" "}
          {confs.map((c, i) => (
            <span key={c.id}>
              {fmtShort(c.session_date)}
              {c.confirmed_by === "admin" && (
                <span style={{ fontStyle: "italic" }}> (by admin)</span>
              )}
              {i < confs.length - 1 ? ", " : ""}
            </span>
          ))}
        </div>
        <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 12 }}>
          <span>Base: <strong style={{ color: INK }}>{dollars(base)}</strong></span>
          {bonus > 0 && <span>Bonus: <strong style={{ color: INK }}>{dollars(bonus)}</strong></span>}
          {distance > 0 && <span>Distance: <strong style={{ color: INK }}>{dollars(distance)}</strong></span>}
        </div>
        {confs.some((c) => c.pay_adjustment_reason) && (
          <div style={{ marginTop: 6, fontStyle: "italic" }}>
            {confs.filter((c) => c.pay_adjustment_reason).map((c) => c.pay_adjustment_reason).join(" · ")}
          </div>
        )}
      </div>
    </div>
  );
}

// The wording and the grouping rule moved to src/lib/instructorPayStatus.js so they
// could be tested; only the palette stays here, where the rest of the palette lives.
// `paid` is deliberately a different green from `good` (approved): "money is coming"
// and "money has arrived" are the two states an instructor most needs to tell apart,
// and they sat under one word until 2026-09-15.
const TONE_COLOR = {
  wait: "#b67e00",
  info: VIOLET,
  good: OK_GREEN,
  paid: "#1f6f4a",
  bad: CORAL,
  // "Not paid" on a zero card is a statement of fact, not a problem to chase, so
  // it reads in the muted grey rather than the coral used for money actually held.
  off: MUTED,
};

function emptyTotals() {
  return { base: 0, bonus: 0, distance: 0, grand: 0, byStage: emptyStages() };
}
