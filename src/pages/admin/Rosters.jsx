// src/pages/admin/Rosters.jsx
// /admin/rosters — list every camp in the active scheduling cycle with
// its current_enrollment (from camp_sessions) and the per-camper roster
// count in Enrops (from registrations linked via camp_session_id).
// Per-camp "Upload roster" opens a modal with two paths:
//   1. CSV upload with column mapping
//   2. Manual single-camper entry
//
// Multi-tenant: org from outlet context. RLS on registrations + students
// limits everything to the operator's org.

import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { supabase } from "../../lib/supabase";
import {
  dismissalSummary, offeredChoices, needsAftercareProvider, needsAuthorizedPickup,
} from "../../lib/dismissal.js";
// The ONE grade vocabulary. ProgramRoster and AfterschoolSchedule still carry
// their own copies of this function and are tracked for repointing in
// lib/grades.js; adding a fifth here is what that note exists to prevent.
//
// GRADE_OPTIONS is the admin spelling of the list - value "0" labelled "K", not
// the digit. Jessica, 2026-09-14: "kindergarten should be K not 0". The manual
// add-a-student panel further down this file still takes grade as free text
// ("K, 1, 2..."), which is the fourth spelling and is on the board; this editor
// deliberately does not copy it.
import { GRADE_OPTIONS, gradeLabel, isUnset } from "../../lib/grades.js";
// The care editor below saves through the same RPC, the same validation and the
// same payload builder as the two parent-facing screens. Only the dress differs.
import {
  CARE_CONTACT_COLUMNS, careProblem, careRpcArgs, careSaveMessage,
} from "../../lib/studentCare.js";
// From its own module, not through the portal wizard's .jsx: admin has no reason
// to pull the family-facing components into its bundle.
import { parseRegFields } from "../../lib/registrationFields.js";
import { sortRosterPrograms, filterRosterPrograms } from "./rosterSearch.js";
import { fetchOrgTerms, formatTermLabel } from "../../lib/terms.js";
import { sortTerms } from "../../lib/classSeasons.js";
// rosterSearch orders the LIST OF CLASSES; rosterOrder orders the CHILDREN
// inside one of them, and says which of them belong there at all. Two
// different questions, hence two modules.
import { sortRosterRows, isOnRoster } from "../../lib/rosterOrder.js";
import { usePermissions } from "../../lib/permissions.js";
import { requireWritten, isWriteRefused } from "../../lib/writeGuard.js";
import { PARENT_EMAIL_TAKEN_ON_ROSTER, isParentEmailTaken } from "../../lib/parentEmailTaken.js";
import { WAITLIST_STATUS } from "../../lib/waitlistState.js";
import { upcomingAbsences } from "../../lib/absences.js";
import { mergeableCount } from "../../lib/duplicateChildren.js";
import WaitingList from "../../components/WaitingList.jsx";
import EmailRosterModal from "./EmailRosterModal";
import InviteFamiliesModal from "./InviteFamiliesModal";
import MessageFamiliesModal from "./programs/MessageFamiliesModal.jsx";
import RefundDrawer from "../../components/RefundDrawer";
import MoveRegistrationDrawer from "../../components/MoveRegistrationDrawer";
import { rosterClassLabel } from "../../lib/rosterActions";
import Chevron from "../../components/Chevron.jsx";
import { formatDayLabel } from "../../lib/programSchedule.js";
import { ROSTER_PAIR_COLS, stayAllDayRole, markLiveHalves } from "../../lib/stayAllDay.js";
import { ROSTER_ADDON_COLS, rosterAddons } from "../../lib/campAddons.js";
import {
  FIELD_DEFS,
  autoMap,
  buildRegistrants,
  detectStructure,
  excelCellToString,
  filterDataRows,
  parseCsvRows,
} from "./rosterParse";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";   // indigo - primary actions (Figma)
const CREAM = "#FBFBFB";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const OK = "#3a7c3a";
const AMBER = "#b67e00";
const RED = "#b53737";

function fmtDate(d) {
  if (!d) return "";
  return new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// Column auto-mapping, header detection, name-splitting, and file parsing all
// live in ./rosterParse (pure + unit-tested against real vendor export files).
//
// Fields that get their own dedicated inputs at the top of each review card
// (plus the full-name helpers, which are split into first/last before import).
// Everything else in FIELD_DEFS is an "extra" — shown below whenever it has a
// value, so the card is a faithful preview of everything being imported.
const DEDICATED_REVIEW_KEYS = new Set([
  "student_first_name", "student_last_name", "student_full_name",
  "grade", "birthdate",
  "parent_first_name", "parent_last_name", "parent_full_name",
  "parent_email", "parent_phone",
]);
const EXTRA_FIELD_DEFS = FIELD_DEFS.filter((d) => !DEDICATED_REVIEW_KEYS.has(d.key));

// The one way in to "Children listed more than once" (/admin/rosters/duplicate-children).
// Shown only when there is something to review, so it empties itself as the
// operator works through the list. If the count can't be read it shows nothing:
// a missing nudge is safe, a wrong number is not.
function DuplicateChildrenNotice({ orgId }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!orgId) return;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase.rpc("find_duplicate_students", { p_organization_id: orgId });
      if (cancelled) return;
      if (error) { console.error("[Rosters] duplicate-children count failed", error); return; }
      // Groups the merge would refuse are left out: a nudge nobody can clear
      // is noise. Same rule as the page's own count (isMergeable).
      setCount(mergeableCount(data));
    })();
    return () => { cancelled = true; };
  }, [orgId]);
  if (!count) return null;
  return (
    <div style={{
      display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap",
      background: CREAM, border: `1px solid ${RULE}`, borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: 14,
    }}>
      <span style={{ color: INK }}>
        {count} {count === 1 ? "child has" : "children have"} more than one record.
      </span>
      <Link to="/admin/rosters/duplicate-children" style={{ color: BRIGHT, fontWeight: 600, textDecoration: "none" }}>
        Review and merge &rarr;
      </Link>
    </div>
  );
}

export default function Rosters() {
  const { org, orgMember } = useOutletContext() ?? {};
  const [camps, setCamps] = useState(null); // null = loading
  const [error, setError] = useState("");
  const [uploadingFor, setUploadingFor] = useState(null); // camp_session row
  const [emailingFor, setEmailingFor] = useState(null); // camp_session row
  const [view, setView] = useState("afterschool"); // 'afterschool' | 'camps'
  // Owner/admin gate for roster management (add/upload). Refunds live in the
  // money tab, not here.
  const canManage = orgMember?.role === "owner" || orgMember?.role === "admin";

  useEffect(() => {
    if (!org?.id) return;
    let cancelled = false;
    (async () => {
      setCamps(null);
      setError("");
      try {
        // 1. Fetch camps for the org. Could scope to active cycle but
        //    showing everything is simpler + lets operator backfill past
        //    camps if needed.
        const { data: campRows, error: cErr } = await supabase
          .from("camp_sessions")
          // `status` added 2026-09-08: this list deliberately shows every camp
          // including cancelled ones, and the row's outbound controls had no way
          // to know. There are 11 cancelled sessions on prod, 6 of them with
          // registrations, so "Email roster" would send a partner school the
          // roster of a camp that is not running. The after-school row was
          // guarded the same day; leaving its twin on the same screen unguarded
          // is the inconsistency, not a saving.
          .select("id, curriculum_name, status, starts_on, ends_on, location_id, location_name, week_num, session_type, current_enrollment, start_time, end_time")
          .eq("organization_id", org.id)
          .order("starts_on", { ascending: true });
        if (cErr) throw cErr;
        if (cancelled) return;

        // 2. Per-camp roster count.
        const ids = (campRows ?? []).map((c) => c.id);
        const rosterCounts = new Map();
        if (ids.length > 0) {
          const { data: rosterRows } = await supabase
            .from("registrations")
            .select("camp_session_id")
            .in("camp_session_id", ids);
          for (const r of rosterRows ?? []) {
            rosterCounts.set(r.camp_session_id, (rosterCounts.get(r.camp_session_id) ?? 0) + 1);
          }
        }

        // 3. Most recent successful roster email per camp.
        const lastEmailed = new Map();
        if (ids.length > 0) {
          const { data: emailRows } = await supabase
            .from("roster_email_sends")
            .select("camp_session_id, sent_at, status")
            .in("camp_session_id", ids)
            .eq("status", "sent")
            .order("sent_at", { ascending: false });
          for (const r of emailRows ?? []) {
            if (!lastEmailed.has(r.camp_session_id)) {
              lastEmailed.set(r.camp_session_id, r.sent_at);
            }
          }
        }

        if (!cancelled) {
          setCamps(
            (campRows ?? []).map((c) => ({
              ...c,
              roster_count: rosterCounts.get(c.id) ?? 0,
              last_emailed_at: lastEmailed.get(c.id) ?? null,
            }))
          );
        }
      } catch (e) {
        console.error("[Rosters] load failed", e);
        if (!cancelled) {
          setError(e.message ?? "Couldn't load camps.");
          setCamps([]);
        }
      }
    })();
    return () => { cancelled = true; };
  }, [org?.id]);

  return (
    <div>
      <header style={{ marginBottom: 18 }}>
        <h1 style={{ fontSize: 26, fontWeight: 700, color: INK, margin: 0, letterSpacing: -0.3 }}>
          Rosters
        </h1>
        <p style={{ color: MUTED, marginTop: 6, fontSize: 14 }}>
          Who&rsquo;s in each class. Anyone who registers through enrops shows up here automatically, and you can add or upload the rest.
        </p>
      </header>

      {canManage && <DuplicateChildrenNotice orgId={org?.id} />}

      {/* Tabs: each roster group is its own tab so neither buries the other. */}
      <div style={{ display: "flex", gap: 4, borderBottom: `1px solid ${RULE}`, marginBottom: 18 }}>
        <TabBtn active={view === "afterschool"} onClick={() => setView("afterschool")} label="After-school" />
        {/* Camps = J2S camp-cycle rosters; a lean registration op runs programs, not camps. */}
        {org?.instructor_pay_model !== "enrops_platform" && (
          <TabBtn active={view === "camps"} onClick={() => setView("camps")} label="Camps" />
        )}
      </div>

      {view === "afterschool" && <AfterschoolRostersSection org={org} canEdit={canManage} />}

      {view === "camps" && (
        <>
          {error && (
            <div style={{ background: `${RED}1A`, color: RED, padding: 12, borderRadius: 6, fontSize: 13, marginBottom: 14 }}>
              {error}
            </div>
          )}

          {camps === null && <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>}

          {camps !== null && camps.length === 0 && !error && (
            <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: 28, color: MUTED, textAlign: "center" }}>
              No camps in this org yet.
            </div>
          )}

          {camps !== null && camps.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {camps.map((c) => (
                <CampRow
                  key={c.id}
                  camp={c}
                  onUpload={() => setUploadingFor(c)}
                  onEmail={() => setEmailingFor(c)}
                  orgId={org?.id}
                  canManage={canManage}
                  onRosterChanged={() => {
                    // Re-fetch this camp's roster_count after an edit/delete
                    // by triggering a top-level reload. Cheap and simple.
                    if (!org?.id) return;
                    supabase
                      .from("registrations")
                      .select("camp_session_id", { count: "exact", head: true })
                      .eq("camp_session_id", c.id)
                      .then(({ count }) => {
                        setCamps((cs) => (cs ?? []).map((cc) => cc.id === c.id ? { ...cc, roster_count: count ?? 0 } : cc));
                      });
                  }}
                />
              ))}
            </div>
          )}
        </>
      )}


      {uploadingFor && (
        <RosterUploadModal
          target={{
            id: uploadingFor.id,
            functionName: "admin-import-camp-roster",
            bodyKey: "camp_session_id",
            noun: "camper",
            title: uploadingFor.curriculum_name,
            subtitle: `${fmtDate(uploadingFor.starts_on)}–${fmtDate(uploadingFor.ends_on)}${uploadingFor.location_name ? ` · ${uploadingFor.location_name}` : ""}`,
          }}
          onClose={() => setUploadingFor(null)}
          onImported={(summary) => {
            // Bump roster_count optimistically so the operator sees it
            // change before a reload.
            setCamps((cs) => (cs ?? []).map((c) =>
              c.id === uploadingFor.id
                ? { ...c, roster_count: c.roster_count + (summary.imported ?? 0) }
                : c
            ));
          }}
        />
      )}

      {emailingFor && (
        <EmailRosterModal
          camp={emailingFor}
          orgId={org?.id}
          onClose={() => setEmailingFor(null)}
          onSent={(result) => {
            // Only claim "emailed" if someone actually received it. onSent fires
            // on any 200, and the function returns 200 with sent: 0 when Resend
            // rejected every address - stamping there would put a delivery date
            // on the row for a send that reached nobody, and it would vanish on
            // the next load anyway because the loader counts status='sent' rows
            // only. sent > 0 is exactly the rule the function uses to write that
            // status, so the row and the table agree.
            if (!(result?.sent > 0)) return;
            const now = new Date().toISOString();
            setCamps((cs) => (cs ?? []).map((c) =>
              c.id === emailingFor.id ? { ...c, last_emailed_at: now } : c
            ));
          }}
        />
      )}
    </div>
  );
}

function CampRow({ camp, onUpload, onEmail, orgId, onRosterChanged, canManage }) {
  const [expanded, setExpanded] = useState(false);
  const gap = (camp.current_enrollment ?? 0) - (camp.roster_count ?? 0);
  // Same rule as the after-school row: this screen lists cancelled sessions so
  // their families stay reachable, which means the OUTBOUND controls have to ask
  // whether the camp still exists. Emailing a partner school the roster of a
  // cancelled camp, or uploading more children into it, are both wrong.
  // camp_sessions.status is NOT NULL (default 'active'), so no null guard is
  // needed here - unlike programs.status, which is nullable.
  const isCancelled = camp.status === "cancelled";
  const lastEmailedLabel = camp.last_emailed_at
    ? new Date(camp.last_emailed_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : null;
  return (
    <div
      style={{
        background: "#fff",
        border: `1px solid ${RULE}`,
        borderLeft: isCancelled ? `3px solid ${MUTED}` : camp.roster_count > 0 ? `3px solid ${OK}` : `3px solid ${RULE}`,
        borderRadius: 12,
        padding: "12px 16px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          style={{
            minWidth: 0,
            flex: "1 1 220px",
            background: "transparent",
            border: "none",
            padding: 0,
            cursor: camp.roster_count > 0 ? "pointer" : "default",
            textAlign: "left",
            fontFamily: "inherit",
          }}
        >
          <div style={{ fontSize: 14, fontWeight: 600, color: INK, lineHeight: 1.3, display: "flex", alignItems: "center", gap: 6 }}>
            {camp.roster_count > 0 && (
              <Chevron open={expanded} color={BRIGHT} />
            )}
            {isCancelled && (
              <span style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6, color: MUTED, background: "#f3f1ea", border: `1px solid ${RULE}`, borderRadius: 999, padding: "2px 8px" }}>
                Cancelled
              </span>
            )}
            <span style={isCancelled ? { color: MUTED } : undefined}>
              {camp.curriculum_name}
              {camp.week_num && (
                <span style={{ color: MUTED, marginLeft: 6, fontSize: 12, fontWeight: 400 }}>
                  · Week {camp.week_num}
                </span>
              )}
            </span>
          </div>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 2, paddingLeft: camp.roster_count > 0 ? 18 : 0 }}>
            {fmtDate(camp.starts_on)}–{fmtDate(camp.ends_on)}
            {camp.location_name && ` · ${camp.location_name}`}
            {camp.session_type && ` · ${camp.session_type.replace("_", " ")}`}
          </div>
        </button>

        <div style={{ textAlign: "right", minWidth: 180 }}>
          <div style={{ fontSize: 12, color: INK, lineHeight: 1.4 }}>
            <strong>{camp.roster_count}</strong> in roster
            {camp.current_enrollment != null && (
              <span style={{ color: gap > 0 ? AMBER : MUTED, marginLeft: 6 }}>
                · {camp.current_enrollment} enrolled
                {gap > 0 && ` (${gap} missing)`}
              </span>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 6, flexWrap: "wrap" }}>
            {/* Gated on there actually BEING families. Low enrolment is the usual
                reason to cancel, so a cancelled camp with nobody on it is the
                common case, and telling the operator to go and refund families
                who do not exist sends them to an empty roster. */}
            {isCancelled && camp.roster_count > 0 && (
              <span style={{ fontSize: 11, color: MUTED, alignSelf: "center" }}>
                Camp cancelled — open the roster to refund families.
              </span>
            )}
            {isCancelled && !(camp.roster_count > 0) && (
              <span style={{ fontSize: 11, color: MUTED, alignSelf: "center" }}>
                Camp cancelled — nobody was enrolled.
              </span>
            )}
            {!isCancelled && (
            <button
              type="button"
              onClick={onUpload}
              style={{
                padding: "6px 12px",
                background: BRIGHT,
                color: "#fff",
                border: "none",
                borderRadius: 6,
                fontSize: 12,
                fontWeight: 600,
                fontFamily: "inherit",
                cursor: "pointer",
              }}
            >
              Upload roster →
            </button>
            )}
            {camp.roster_count > 0 && !isCancelled && (
              <button
                type="button"
                onClick={onEmail}
                style={{
                  padding: "6px 12px",
                  background: "transparent",
                  color: PURPLE,
                  border: `1px solid ${PURPLE}`,
                  borderRadius: 6,
                  fontSize: 12,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: "pointer",
                }}
                title="Send a branded PDF roster to this partner's logistics contacts"
              >
                Email roster →
              </button>
            )}
          </div>
          {lastEmailedLabel && (
            <div style={{ fontSize: 11, color: MUTED, marginTop: 4, textAlign: "right" }}>
              Last emailed {lastEmailedLabel}
            </div>
          )}
        </div>
      </div>

      {expanded && camp.roster_count > 0 && (
        <RosterEditor
          target={{ column: "camp_session_id", id: camp.id }}
          orgId={orgId}
          onChanged={onRosterChanged}
          refreshToken={camp.refresh_token || 0}
          canManage={canManage}
          classLabel={rosterClassLabel({ curriculum: camp.curriculum_name, class_days: ["camp"], site: camp.location_name })}
        />
      )}
    </div>
  );
}

// A REGISTRATION ROW THAT IS NO LONGER LIVE. Was written out inline inside
// CamperEditableRow and needed a second time by the awaiting-payment split, so
// it is one function rather than two spellings (gate H).
//
// BOTH halves matter. `status='cancelled'` and a non-null `cancelled_at` do not
// always travel together: prod carries 5 rows with the status and no timestamp,
// which is exactly why the query's `.is("cancelled_at", null)` filter alone does
// not catch them.
//
// IT IS ALSO THE CLIENT-SIDE SPELLING OF A SERVER RULE, since the class counts
// below use it to decide whether to OFFER "Message families":
// `program_message_recipients` selects its cancelled audience with exactly
// `r.cancelled_at is not null or r.status = 'cancelled'`. This decides whether
// the button appears; that function decides who actually receives the message.
// Two spellings of one audience is how the button comes back while the composer
// still reports nobody to send to.
//
// AND IT IS NOT THE NEGATION OF isOnRoster(), which asks only "paid, or
// confirmed, or ACH processing" and knows nothing about cancellation - so a
// cancelled registration that was paid answers TRUE to both. Wherever the two
// are used together, test this one FIRST.
const isCancelledReg = (r) => !!r?.cancelled_at || r?.status === "cancelled";

// IS THERE ANYBODY TO MESSAGE - which is NOT the same question as "is anybody
// enrolled", and used to be answered as though it were.
//
// Every gate below asked `enrolled > 0`, so the last family to leave a class
// took the "Message families" button and its tick box away with them. The
// families were still reachable the whole time - the composer offers them
// behind "Also include families who have left or been refunded" - but the only
// door to that composer had just closed. Jessica hit it on 2026-09-23 by
// crediting the only child in a class, and it was never specific to credits: a
// refund or a plain withdrawal of the last family did the same thing, and had
// been doing it on prod.
//
// One definition because five places ask it, and five spellings is how the row
// renders a tick box the send then silently drops.
const canMessageProgram = (p) => (p?.enrolled ?? 0) > 0 || (p?.departed ?? 0) > 0;

// target = { column: 'camp_session_id' | 'program_id', id }. Shared by the
// camp roster and the afterschool program roster so both edit through one
// implementation. excludeCancelled hides cancelled registrations (programs do;
// camps show everything).
// classLabel: "Tuesday Robotics at Hallinan" - named in the confirm sentence on the
// refund and move panels, so the last thing read before pressing says which class.
function RosterEditor({ target, orgId, onChanged, refreshToken, excludeCancelled, canManage, classLabel = "" }) {
  const [campers, setCampers] = useState(null); // null = loading
  const [contactsByStudent, setContactsByStudent] = useState({}); // { [student_id]: [student_contacts] }
  // Did the contacts read SUCCEED? Distinct from "is it empty" - see the load.
  const [contactsLoaded, setContactsLoaded] = useState(false);
  const [loginsByStudent, setLoginsByStudent] = useState({}); // { [student_id]: [student_parents] }
  const [absencesByReg, setAbsencesByReg] = useState({}); // { [registration_id]: "Mon, Dec 21; ..." }
  // The org's registration-question config, so the editor offers exactly the
  // ways of leaving this provider offers families and never a sixth one the
  // CHECK constraint would reject.
  const [regStd, setRegStd] = useState(null);
  const [customLabels, setCustomLabels] = useState({}); // { field_key: label } for the org's own questions
  const [editingId, setEditingId] = useState(null);
  const [justSavedId, setJustSavedId] = useState(null); // reg id to flash "Saved" + scroll into view
  const [err, setErr] = useState("");
  // Afterschool programs have "students"; camps have "campers".
  const noun = target.column === "program_id" ? "student" : "camper";

  // silent=true refreshes data in place (after a save/remove) without blanking
  // the list to "Loading…", which would unmount every row and yank the scroll
  // position. Only the initial load shows the loading state.
  async function load(silent = false) {
    setErr("");
    if (!silent) {
      setCampers(null);
      setContactsByStudent({});
    }
    let q = supabase
      .from("registrations")
      .select(`
        id, status, notes, authorized_pickup_contacts, photo_release_consent, custom_field_values,
        payment_status, amount_cents, stripe_payment_intent_id, organization_id, cancelled_at,
        ach_payment_state, ${ROSTER_PAIR_COLS}, ${ROSTER_ADDON_COLS},
        student:students (
          id, first_name, last_name, grade, birthdate, pronouns,
          allergies, dietary_restrictions, medical_notes, medical_conditions,
          epipen_required, medications_at_program,
          emergency_contact_name, emergency_contact_phone,
          special_needs_accommodations, homeroom_teacher, dismissal_method,
          aftercare_provider
        ),
        parent:parents (
          id, first_name, last_name, email, phone
        )
      `)
      .eq(target.column, target.id);
    if (excludeCancelled) q = q.is("cancelled_at", null);
    // A waiting child is never a roster row, whatever excludeCancelled is set to. This
    // loader feeds the roster list and the roster email, and neither should reach a
    // family who does not have a place yet.
    q = q.neq("status", WAITLIST_STATUS);
    const { data: rawData, error } = await q.order("registered_at", { ascending: true });
    if (error) {
      console.error("[RosterEditor] load failed", error);
      setErr("Couldn't load the roster. Refresh.");
      setCampers([]);
      return;
    }
    // Stay All Day: mark which halves still have a live other half, so the
    // row says "stays for the afternoon camp" only when that is true.
    const data = await markLiveHalves(supabase, rawData);
    // A CHILD WHOSE CHECKOUT NEVER COMPLETED IS NOT ON THE ROSTER. Until
    // 2026-09-09 this list applied no payment test at all, so an abandoned
    // Stripe session rendered as an ordinary roster row - same weight, same
    // controls, indistinguishable from a paid child except that its button read
    // "Remove" instead of "Refund". That is how an Irvington class showed 14
    // children against a seat count of 12, and how a school went hunting for a
    // fee to pay on a registration that had never been paid for.
    //
    // isOnRoster is the same rule the seat count below, the per-program roster,
    // the instructor portal and the emailed PDF all use - it was written out by
    // hand in four places and missing from two. Kept separate from the
    // cancelled/waitlist filters on the query above: those decide whether the
    // ROW is live, this decides whether the CHILD has a place.
    // A CHILD NOBODY HAS PAID FOR IS SIMPLY NOT HERE. No section, no count, no
    // names. Jessica, 2026-09-09, on an earlier version of this that listed them
    // below the roster: "why display pending at all, with names and all... I
    // don't see why it's useful." She is right, and it is not what other
    // enrichment platforms do - an incomplete checkout belongs in an
    // abandoned-cart report, not on the roster beside real children and their
    // allergy notes. The abandoned-registration automation is what chases these
    // families, and the seat releases itself; neither job needs a roster row.
    //
    // CANCELLED IS A DIFFERENT ANSWER FROM UNPAID and keeps its place. Camps
    // pass no excludeCancelled ("camps show everything") and CamperEditableRow
    // has badge copy written for exactly these rows ("Cancelled - Refunded",
    // "Cancelled - Partial refund"); 39 of them are on prod. An earlier version
    // of this filter dropped them and did it arbitrarily, since a cancelled row
    // that happened to be PAID still passed isOnRoster - so some cancelled
    // campers stayed and others vanished on a payment status nobody was looking
    // at. They render exactly as they always have.
    const withPlace = (data ?? []).filter((r) => isOnRoster(r) || isCancelledReg(r));
    // Alphabetical by FIRST name, not the registration order this list showed
    // until 2026-09-01 (Jeff's ask, Jessica's call - see src/lib/rosterOrder.js).
    // The .order() above stays as the query's own deterministic base order; this
    // row shape does NOT select registered_at, so the shared comparator's last
    // tiebreak is the registration id.
    setCampers(sortRosterRows(withPlace));

    // Structured contacts (guardians / pickup / do-not-release). do_not_release is
    // RLS-gated to org editors, so view-only users just don't receive those rows.
    // They also cannot open the editor below (canManage is owner/admin, stricter
    // than the can_edit_org the policy and the RPC use), so nobody can save on
    // top of rows they were not allowed to read.
    //
    // CARE_CONTACT_COLUMNS, not a hand-written list: this feeds an editor that
    // saves through replace_student_pickup_dnr_guardian, which replaces every
    // contact row from its payload. A column missing here is a column the next
    // save writes NULL over.
    const sids = [...new Set((data ?? []).map((r) => r.student?.id).filter(Boolean))];
    if (sids.length) {
      const { data: contacts, error: cErr } = await supabase
        .from("student_contacts")
        .select(CARE_CONTACT_COLUMNS)
        .in("student_id", sids)
        .order("sort_order", { ascending: true });
      // A FAILED READ IS NOT "THIS CHILD HAS NOBODY". The error used to be
      // discarded, which is harmless while the rows are only displayed and
      // dangerous the moment they are saved back: an empty do-not-release list
      // sent to the RPC DELETES the custody rows we merely failed to fetch. So
      // the failure is recorded and the editor stays shut.
      if (cErr) {
        console.error("[RosterEditor] contacts load failed", cErr);
        setContactsByStudent({});
        setContactsLoaded(false);
      } else {
        const byStudent = {};
        for (const c of contacts ?? []) (byStudent[c.student_id] ||= []).push(c);
        setContactsByStudent(byStudent);
        setContactsLoaded(true);
      }
      // Other parents a family gave their own login. Display only, so a failed
      // read just leaves the line off.
      const { data: logins, error: lErr } = await supabase
        .from("student_parents")
        .select("id, student_id, invited_first_name, invited_last_name, invited_email, accepted_at")
        .in("student_id", sids)
        .is("removed_at", null)
        .not("sent_at", "is", null);
      if (lErr) console.warn("[RosterEditor] other parent logins unavailable", lErr.message);
      const loginMap = {};
      for (const l of logins ?? []) (loginMap[l.student_id] ||= []).push(l);
      setLoginsByStudent(loginMap);
      setAbsencesByReg(await upcomingAbsences(supabase, target.column, target.id));
    } else {
      // No students, so nothing to load and nothing to lose.
      setContactsLoaded(true);
    }

    // Labels for the operator's own questions. custom_field_values stores
    // answers keyed by field_key, so without this map the roster can only show
    // "guitar_own_instrument: yes" — or, as it did until now, nothing at all.
    const orgId = (data ?? [])[0]?.organization_id;
    if (orgId) {
      const { data: fields } = await supabase
        .from("custom_reg_fields")
        .select("field_key, label")
        .eq("organization_id", orgId)
        .is("standard_key", null);
      const map = {};
      for (const f of fields ?? []) map[f.field_key] = f.label;
      setCustomLabels(map);

      // The provider's OWN question config, through the same RPC and the same
      // parser the registration form uses. The dismissal editor below must offer
      // exactly the answers this provider offers families: reading the choices
      // from anywhere else would let an operator set a value the form never
      // shows, or one students_dismissal_method_check would reject.
      const { data: regFields } = await supabase.rpc("get_active_registration_fields", {
        p_org_id: orgId,
        p_program_id: null,
      });
      setRegStd(parseRegFields(regFields || []).std);
    }
  }

  useEffect(() => {
    load();
    // refreshToken bumps after an add/import to force a re-fetch. target too.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.column, target.id, refreshToken]);

  return (
    <div style={{ marginTop: 12, borderTop: `1px solid ${RULE}`, paddingTop: 10 }}>
      {err && (
        <div style={{ background: `${RED}1A`, color: RED, padding: 8, borderRadius: 6, marginBottom: 8, fontSize: 12 }}>
          {err}
        </div>
      )}

      {campers === null && (
        <div style={{ color: MUTED, fontSize: 12 }}>Loading roster…</div>
      )}

      {campers !== null && campers.length === 0 && (
        <div style={{ color: MUTED, fontSize: 12 }}>No {noun}s yet.</div>
      )}

      {campers !== null && campers.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {campers.map((reg) => (
            <CamperEditableRow
              key={reg.id}
              registration={reg}
              contacts={contactsByStudent[reg.student?.id] || []}
              logins={loginsByStudent[reg.student?.id] || []}
              absences={absencesByReg[reg.id] || ""}
              contactsLoaded={contactsLoaded}
              regStd={regStd}
              customLabels={customLabels}
              isEditing={editingId === reg.id}
              onToggleEdit={() => setEditingId((cur) => (cur === reg.id ? null : reg.id))}
              orgId={orgId}
              canManage={canManage}
              classLabel={classLabel}
              canMove={target.column === "program_id"}
              justSaved={justSavedId === reg.id}
              onSaved={(opts) => {
                // keepOpen: a PARTIAL save (CamperEditForm kept its form open to
                // show what did not land). Refresh the list, but neither close the
                // form nor flash "Saved".
                if (opts?.keepOpen) {
                  load(true);
                  if (onChanged) onChanged();
                  return;
                }
                setEditingId(null);
                setJustSavedId(reg.id);       // row scrolls itself into view + flashes "Saved"
                load(true);                    // in-place refresh, no unmount/scroll-yank
                if (onChanged) onChanged();
                setTimeout(() => setJustSavedId((cur) => (cur === reg.id ? null : cur)), 2600);
              }}
              onRemoved={() => {
                setEditingId(null);
                load();
                if (onChanged) onChanged();
              }}
            />
          ))}
        </div>
      )}

    </div>
  );
}

// Was the third copy of this map. Now src/lib/dismissal.js, via dismissalSummary
// so an aftercare answer carries the provider's name.
const cFullName = (c) => `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim();
function TelLink({ phone }) {
  if (!phone) return null;
  return <a href={`tel:${phone.replace(/[^0-9+]/g, "")}`} style={{ color: PURPLE, textDecoration: "underline" }}>{phone}</a>;
}

function CamperEditableRow({ registration, contacts = [], logins = [], absences = "",contactsLoaded = false, regStd = null, customLabels = {}, isEditing, onToggleEdit, orgId, onSaved, canManage, onRemoved, justSaved, classLabel = "", canMove = false }) {
  const s = registration.student;
  // WHICH ROLE MAY EDIT A CHILD'S DETAILS - and it is NOT canManage. canManage is
  // owner/admin, deliberately stricter than the DB, and it correctly gates Refund
  // (money) and Remove beside this button. The student and registration rows are
  // gated in RLS on can_edit_org = owner/admin/STAFF, so gating this form on
  // canManage would take a capability staff genuinely has. perm.canEdit is the UI
  // mirror of can_edit_org, which is the only gate that agrees with the database.
  // A viewer keeps the button - reading a child's details is their job - but gets
  // a read-only form, because until 2026-09-01 they got an armed Save that lied.
  const perm = usePermissions();
  const canEditStudent = perm.canEdit;
  const [confirming, setConfirming] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const [moving, setMoving] = useState(false);
  const [editingCare, setEditingCare] = useState(false);
  const rowRef = useRef(null);
  // After a save, bring the just-saved row back into view — a collapsing edit
  // form otherwise leaves the result below the fold and the operator has to
  // hunt for it. See memory feedback_feedback_in_viewport.
  useEffect(() => {
    if (justSaved && rowRef.current) {
      rowRef.current.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [justSaved]);
  if (!s) return null;
  const guardians = contacts.filter((c) => c.role === "guardian");
  const pickups = contacts.filter((c) => c.role === "authorized_pickup");
  const doNotRelease = contacts.filter((c) => c.role === "do_not_release");
  // Answers to the operator's own questions, skipping anything blank so an
  // unanswered optional question doesn't add an empty line to every row.
  const customAnswers = Object.entries(registration.custom_field_values ?? {})
    .map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v === true ? "Yes" : v === false ? "No" : v])
    .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "");
  const displayName = `${s.first_name ?? ""} ${s.last_name ?? ""}`.trim() || "Unnamed";
  // Half of a Stay All Day booking (src/lib/stayAllDay.js): badge, and on the
  // morning camp the child stays for the afternoon instead of going home.
  const sad = stayAllDayRole(registration);
  const hasAllergies = (s.allergies ?? "").trim().length > 0;
  const flagged = hasAllergies || s.epipen_required;
  // A registration has money on it once it's paid or carries a Stripe charge.
  // Those can't be hard-deleted (Remove refuses them) — they're refunded instead.
  const hasPayment = registration.payment_status === "paid" || !!registration.stripe_payment_intent_id;
  const isCancelled = isCancelledReg(registration);
  const payStatus = registration.payment_status;
  // Small status pill: cancelled regs still show on camp rosters, so label them.
  const badge = isCancelled
    ? { text: payStatus === "refunded" ? "Cancelled · Refunded" : payStatus === "partial" ? "Cancelled · Partial refund" : "Cancelled", color: MUTED }
    : payStatus === "refunded"
      ? { text: "Refunded", color: MUTED }
      : payStatus === "partial"
        ? { text: "Partially refunded", color: AMBER }
        : null;

  return (
    <div
      ref={rowRef}
      style={{
        background: CREAM,
        border: `1px solid ${justSaved ? OK : RULE}`,
        borderLeft: flagged ? `3px solid ${RED}` : `1px solid ${justSaved ? OK : RULE}`,
        borderRadius: 6,
        padding: isEditing ? "12px 14px" : "8px 12px",
        transition: "border-color 0.4s ease",
      }}
    >
      {!isEditing && (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: INK }}>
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
              {/* GRADE, which this row has been fetching and throwing away.
                  Jeff, 2026-09-14: "Would it be possible to have a grade show
                  up in the class rosters when we do a drop down with student
                  info." It was already in the RosterEditor select and already
                  rendered by the OTHER roster surface
                  (programs/ProgramRoster.jsx, beside the name in the same way),
                  so an operator saw a child's grade on one screen and not on
                  the one they open from Rosters. Same fact, same place on the
                  row, so the two surfaces read alike.

                  BEFORE the date, not after: an instructor scanning a roster is
                  grouping by grade, and the birth date is the rarely-read one.

                  `!= null` rather than truthiness, because Kindergarten is 0 -
                  the same trap the registration guard documents. gradeLabel
                  renders it "K" and comes from lib/grades.js rather than a
                  local copy; that module exists because this vocabulary had
                  been written four times and the copies disagreed. */}
              {s.grade != null && (
                <span style={{ color: MUTED, fontSize: 11, marginLeft: 6, fontWeight: 500 }}>
                  · Grade {gradeLabel(s.grade)}
                </span>
              )}
              {s.birthdate && (
                <span style={{ color: MUTED, fontSize: 11, marginLeft: 6, fontWeight: 500 }}>
                  · DOB {s.birthdate}
                </span>
              )}
              {s.epipen_required && (
                <span style={{ marginLeft: 8, fontSize: 10, color: RED, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5 }}>
                  EpiPen
                </span>
              )}
              {badge && (
                <span style={{ marginLeft: 8, fontSize: 10, color: badge.color, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5, border: `1px solid ${badge.color}`, borderRadius: 4, padding: "1px 5px" }}>
                  {badge.text}
                </span>
              )}
              {justSaved && (
                <span style={{ marginLeft: 8, fontSize: 10, color: OK, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5, border: `1px solid ${OK}`, borderRadius: 4, padding: "1px 5px" }}>
                  ✓ Saved
                </span>
              )}
            </div>
            <div style={{ fontSize: 11, color: MUTED, marginTop: 2 }}>
              {hasAllergies && <span style={{ color: RED, fontWeight: 600 }}>Allergies: {s.allergies}</span>}
              {!hasAllergies && (s.emergency_contact_name
                ? <>EC: {s.emergency_contact_name}{s.emergency_contact_phone && <> · <TelLink phone={s.emergency_contact_phone} /></>}</>
                : <em>no emergency contact</em>
              )}
            </div>
            {absences && !isCancelled && (
              <div style={{ fontSize: 11, color: "#9a3412", marginTop: 3 }}><strong>Parent says out:</strong> {absences}</div>
            )}
            {(s.dismissal_method || sad?.dismissal || sad?.arrival || guardians.length > 0 || logins.length > 0 || pickups.length > 0 || doNotRelease.length > 0) && (
              <div style={{ fontSize: 11, color: MUTED, marginTop: 3, lineHeight: 1.55 }}>
                {sad?.arrival && (
                  <div><strong style={{ color: INK }}>Arrival:</strong> {sad.arrival}</div>
                )}
                {/* A Stay All Day child does not go home after the morning camp. */}
                {sad?.dismissal ? (
                  <div><strong style={{ color: INK }}>Dismissal:</strong> {sad.dismissal}</div>
                ) : s.dismissal_method && (
                  <div><strong style={{ color: INK }}>Dismissal:</strong> {dismissalSummary(s)}</div>
                )}
                {guardians.length > 0 && (
                  <div><strong style={{ color: INK }}>{guardians.length > 1 ? "Guardians" : "2nd guardian"}:</strong>{" "}
                    {guardians.map((g, i) => <span key={g.id}>{i ? "; " : ""}{cFullName(g)}{g.phone && <> · <TelLink phone={g.phone} /></>}</span>)}
                  </div>
                )}
                {logins.map((l) => (
                  <OtherParentLoginLine key={l.id} login={l} canEdit={canEditStudent} onRemoved={onSaved} />
                ))}
                {pickups.length > 0 && (
                  <div><strong style={{ color: INK }}>Pickup:</strong>{" "}
                    {pickups.map((c, i) => <span key={c.id}>{i ? "; " : ""}{cFullName(c)}{c.phone && <> · <TelLink phone={c.phone} /></>}</span>)}
                  </div>
                )}
                {doNotRelease.length > 0 && (
                  <div><strong style={{ color: RED }}>Do NOT release:</strong> {doNotRelease.map(cFullName).filter(Boolean).join("; ")}</div>
                )}
              </div>
            )}
            {/* The operator's OWN questions. These were being collected at
                registration and stored, but never shown anywhere in admin —
                so an operator could add "does your child bring their own
                guitar?", have every family answer it, and never see a single
                reply. Labels come from custom_reg_fields; an answer whose
                question was since deleted falls back to its key rather than
                disappearing. */}
            {customAnswers.length > 0 && (
              <div style={{ fontSize: 11, color: MUTED, marginTop: 3, lineHeight: 1.55 }}>
                {customAnswers.map(([k, v]) => (
                  <div key={k}>
                    <strong style={{ color: INK }}>{customLabels[k] || k}:</strong> {v}
                  </div>
                ))}
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={onToggleEdit}
              style={{
                padding: "5px 10px",
                background: "transparent",
                color: PURPLE,
                border: `1px solid ${PURPLE}`,
                borderRadius: 5,
                fontSize: 11,
                fontWeight: 600,
                fontFamily: "inherit",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {canEditStudent ? "View / Edit →" : "View →"}
            </button>
            {/* THE BOX THAT DID NOT EXIST. This row has always DISPLAYED the
                dismissal answer and the pickup / do-not-release people; nothing
                in the product could change them. So when a parent rang to say
                "actually she goes to aftercare", the only fix was editing the
                database by hand. Jessica, 2026-08-28: operators can edit a
                parent's dismissal answer.

                Only when the provider ASKS the question - an org that has
                dismissal switched off has no answer to edit, and offering the
                control would invent one. `regStd` is null until the config
                loads, so the button appears with the data rather than before it.

                DISABLED, NOT HIDDEN, when the contacts read failed: saving then
                would send an empty do-not-release list and the RPC would delete
                the custody rows we merely failed to fetch. The title says why,
                because a control that is simply absent teaches nothing. */}
            {canManage && regStd?.dismissal_method && (
              <button
                type="button"
                onClick={() => setEditingCare((v) => !v)}
                disabled={!contactsLoaded}
                style={{
                  padding: "5px 10px",
                  background: editingCare ? PURPLE : "transparent",
                  color: editingCare ? "#fff" : INK,
                  border: `1px solid ${editingCare ? PURPLE : RULE}`,
                  borderRadius: 5,
                  fontSize: 11,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: contactsLoaded ? "pointer" : "not-allowed",
                  opacity: contactsLoaded ? 1 : 0.5,
                  whiteSpace: "nowrap",
                }}
                title={contactsLoaded
                  ? "Change how this child leaves, and who may collect them"
                  : "We couldn't load this child's contacts, so editing is off until you refresh - saving now could remove names."}
              >
                Pickup &amp; dismissal
              </button>
            )}
            {/* RENAMED 2026-09-22 (Jessica). For a family who has PAID, this is
                the ONLY control that takes a child off a roster - the sibling
                "Remove" button below only renders when they have NOT paid. So
                the same job had two different names depending on whether money
                had changed hands, and for paying families it was hidden behind a
                word that means something else entirely. "remove" is the
                sibling's verb, so one word now covers the job in both states.
                Deliberately NOT "cancel": the drawer this opens already has a
                Cancel button meaning "close without doing anything". */}
            {/* MOVE, before the money buttons because it is the gentler answer to
                "this family wants a different day". Class rosters only (a camp
                sign-up is a different row shape), and only for a child who has a
                place - the same test the server applies. Owner/admin, matching
                the two buttons beside it. Added 2026-11-25; until then every move
                was a hand-written database edit. */}
            {canManage && canMove && !isCancelled && registration.status === "confirmed" && (
              <button
                type="button"
                onClick={() => setMoving(true)}
                style={{
                  padding: "5px 10px",
                  background: "transparent",
                  color: INK,
                  border: `1px solid ${RULE}`,
                  borderRadius: 5,
                  fontSize: 11,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
                title="Move this child to a different class. No money moves."
              >
                Move
              </button>
            )}
            {canManage && hasPayment && payStatus !== "refunded" && (
              <button
                type="button"
                onClick={() => setRefunding(true)}
                style={{
                  padding: "5px 10px",
                  background: "transparent",
                  color: INK,
                  border: `1px solid ${RULE}`,
                  borderRadius: 5,
                  fontSize: 11,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
                title="Refund this family's payment, or take the child off the roster (or both)"
              >
                Refund / remove
              </button>
            )}
            {canManage && !hasPayment && (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                style={{
                  padding: "5px 10px",
                  background: "transparent",
                  color: MUTED,
                  border: `1px solid ${RULE}`,
                  borderRadius: 5,
                  fontSize: 11,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
                title="Remove this student from the roster"
              >
                Remove
              </button>
            )}
          </div>
        </div>
      )}

      {confirming && (
        <RemoveConfirm
          registration={registration}
          name={displayName}
          onClose={() => setConfirming(false)}
          onRemoved={() => { setConfirming(false); if (onRemoved) onRemoved(); }}
        />
      )}

      {refunding && (
        <RefundDrawer
          registration={{
            id: registration.id,
            organization_id: registration.organization_id,
            amount_cents: registration.amount_cents,
            payment_status: registration.payment_status,
            stripe_payment_intent_id: registration.stripe_payment_intent_id,
            studentName: displayName,
            classLabel,
          }}
          onClose={() => setRefunding(false)}
          onDone={() => { setRefunding(false); if (onRemoved) onRemoved(); }}
        />
      )}

      {moving && (
        <MoveRegistrationDrawer
          registration={{ id: registration.id, studentName: displayName }}
          onClose={() => setMoving(false)}
          // The child has left THIS class, so the list reloads exactly as after a
          // removal; the class they joined refreshes when it is next opened.
          onDone={() => { setMoving(false); if (onRemoved) onRemoved(); }}
        />
      )}

      {isEditing && (
        <CamperEditForm
          registration={registration}
          orgId={orgId}
          canEdit={canEditStudent}
          onCancel={onToggleEdit}
          onSaved={onSaved}
        />
      )}

      {editingCare && s?.id && (
        <CareEditForm
          studentId={s.id}
          studentName={displayName}
          orgId={orgId}
          std={regStd}
          student={s}
          contacts={contacts}
          onCancel={() => setEditingCare(false)}
          onSaved={() => { setEditingCare(false); onSaved(); }}
        />
      )}
    </div>
  );
}

// Another parent the family gave their own login (20261210a), and the one thing a
// provider does about it: take it away, e.g. when a custody order says so.
function OtherParentLoginLine({ login, canEdit, onRemoved }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const name = `${login.invited_first_name ?? ""} ${login.invited_last_name ?? ""}`.trim();
  const link = {
    background: "none", border: "none", padding: "2px 4px", fontSize: 11, fontWeight: 600,
    fontFamily: "inherit", cursor: "pointer", textDecoration: "underline",
  };

  async function remove() {
    setBusy(true);
    setErr("");
    const { error } = await supabase.rpc("remove_student_parent", { p_id: login.id });
    if (error) {
      console.error("[OtherParentLoginLine] remove failed", error);
      setErr("That didn't work. Please try again.");
      setBusy(false);
      return;
    }
    onRemoved();
  }

  return (
    <div>
      <strong style={{ color: INK }}>Other parent's login:</strong> {name}, {login.invited_email}
      {" "}({login.accepted_at ? "has access" : "invited"})
      {canEdit && !asking && (
        <button type="button" style={{ ...link, color: PURPLE }} onClick={() => setAsking(true)}>Remove</button>
      )}
      {asking && (
        <span>
          {" "}Remove access for {name || "this parent"}?
          <button type="button" style={{ ...link, color: RED }} disabled={busy} onClick={remove}>
            {busy ? "Removing…" : "Remove access"}
          </button>
          <button type="button" style={{ ...link, color: MUTED }} disabled={busy} onClick={() => setAsking(false)}>Not now</button>
        </span>
      )}
      {err && <span role="alert" style={{ color: RED }}> {err}</span>}
    </div>
  );
}

// The operator's half of post-checkout care editing. Saves through the SAME
// replace_student_pickup_dnr_guardian the parent screens use, with the SAME
// validation (careProblem) and the SAME payload builder (careRpcArgs) - so
// "complete" cannot mean one thing to a family and another to the operator
// looking at the same child.
//
// TWO DELIBERATE DIFFERENCES FROM THE PARENT EDITOR:
//   - no lock on the do-not-release list. A parent may add but not remove;
//     the operator is precisely who is meant to be able to remove, and is the
//     only party who can find out who put a name there.
//   - no homeroom field. It is already editable in "View / Edit" on this same
//     row, and a second box for one fact is how two screens start disagreeing.
//
// Its own panel rather than more fields inside CamperEditForm, because that form
// writes the whole `students` row on save; folding a custody write into it would
// put two write paths behind one button and make a stale draft able to revert a
// dismissal answer.
function CareEditForm({ studentId, studentName, orgId, std, student, contacts, onCancel, onSaved }) {
  const [data, setData] = useState(() => ({
    dismissal_method: student?.dismissal_method || "",
    aftercare_provider: student?.aftercare_provider || "",
    pickup: (contacts || []).filter((c) => c.role === "authorized_pickup"),
    // NOT lockedDoNotRelease: an operator may remove one. The rows go in as
    // plain contacts, so doNotReleaseToSave treats them as ordinary entries and
    // honours a deletion instead of carrying it through.
    doNotRelease: (contacts || []).filter((c) => c.role === "do_not_release"),
    guardian2: (contacts || []).find((c) => c.role === "guardian") || {},
  }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  function update(patch) { setData((d) => ({ ...d, ...patch })); }

  // Every rule from careProblem, the pickup/do-not-release clash included, so the
  // operator and the family are told the same thing about the same child.
  const problem = careProblem(std, data);

  async function save() {
    if (problem || busy) return;
    setBusy(true);
    setErr("");
    try {
      const { error } = await supabase.rpc(
        "replace_student_pickup_dnr_guardian",
        careRpcArgs({ studentId, organizationId: orgId, data }),
      );
      if (error) throw error;
      onSaved();
    } catch (e) {
      console.error("[CareEditForm] save failed", e);
      setErr(careSaveMessage(e));
      setBusy(false);
    }
  }

  return (
    <div style={{ marginTop: 8, padding: 12, background: "#FBFBFB", border: `1px solid ${RULE}`, borderRadius: 8 }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: PURPLE, marginBottom: 2 }}>
        Pickup &amp; dismissal &mdash; {studentName}
      </div>
      <div style={{ fontSize: 11, color: MUTED, marginBottom: 10 }}>
        The family sees and can change these too, in their parent portal.
      </div>

      <CareFields std={std} data={data} update={update} instanceKey={studentId} />

      {problem && (
        <div role="alert" style={{ marginTop: 10, background: `${RED}0F`, border: `1px solid ${RED}55`, color: RED, padding: "7px 9px", borderRadius: 6, fontSize: 12 }}>
          {problem}
        </div>
      )}
      {err && (
        <div role="alert" style={{ marginTop: 10, background: `${RED}1A`, color: RED, padding: 8, borderRadius: 6, fontSize: 12 }}>
          {err}
        </div>
      )}

      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
        <button
          type="button"
          onClick={save}
          disabled={!!problem || busy}
          style={{
            padding: "7px 14px", background: problem || busy ? MUTED : BRIGHT, color: "#fff",
            border: "none", borderRadius: 6, fontSize: 12, fontWeight: 700, fontFamily: "inherit",
            cursor: problem || busy ? "not-allowed" : "pointer",
          }}
        >
          {busy ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          style={{
            padding: "7px 14px", background: "transparent", color: INK,
            border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 12, fontWeight: 600,
            fontFamily: "inherit", cursor: "pointer",
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

// Styled "are you sure" popup for removing a kid from a roster. Calls
// admin-remove-registration (money-safe hard delete). A registration with a
// real payment is refused server-side → we explain to use the Money tab.
function RemoveConfirm({ registration, name, onClose, onRemoved }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function remove() {
    if (busy) return;
    setBusy(true);
    setErr("");
    try {
      const { data, error } = await supabase.functions.invoke("admin-remove-registration", {
        body: { registration_id: registration.id },
      });
      if (error || data?.error) {
        const code = data?.error || error?.message;
        if (code === "has_payment") {
          setErr("This family has a payment on file, so they can't be deleted here. Cancel or refund them from the Money tab instead.");
        } else {
          setErr(typeof code === "string" ? code : "Couldn't remove. Try again.");
        }
        setBusy(false);
        return;
      }
      if (onRemoved) onRemoved();
    } catch (e) {
      console.error("[RemoveConfirm] failed", e);
      setErr(e.message ?? "Couldn't remove. Try again.");
      setBusy(false);
    }
  }

  return (
    <div
      onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: "40px 16px", zIndex: 200 }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{ background: "#fff", width: "100%", maxWidth: 420, border: `1px solid ${RULE}`, borderRadius: 12, padding: 22, boxShadow: "0 10px 40px rgba(0,0,0,0.2)" }}
      >
        <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: INK }}>Remove {name}?</h3>
        <p style={{ color: MUTED, fontSize: 13, marginTop: 8, lineHeight: 1.5 }}>
          This permanently deletes their spot on this roster. You can&rsquo;t undo it.
        </p>

        {err && (
          <div style={{ background: `${RED}1A`, color: RED, padding: 10, borderRadius: 6, fontSize: 12.5, marginTop: 10, lineHeight: 1.5 }}>
            {err}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 }}>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            style={{ padding: "8px 14px", background: "transparent", color: MUTED, border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 13, fontFamily: "inherit", cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={remove}
            disabled={busy}
            style={{ padding: "8px 16px", background: RED, color: "#fff", border: "none", borderRadius: 6, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: busy ? "wait" : "pointer", opacity: busy ? 0.6 : 1 }}
          >
            {busy ? "Removing…" : "Remove"}
          </button>
        </div>
      </div>
    </div>
  );
}

// canEdit defaults to FALSE, not true. A caller that forgets to pass it gets a
// read-only form, which is the harmless failure; defaulting to true would hand
// the next caller the same silent-save bug this was written to end.
function CamperEditForm({ registration, orgId, canEdit = false, onCancel, onSaved }) {
  const s = registration.student;
  const existingParent = registration.parent;
  const [form, setForm] = useState({
    first_name: s.first_name ?? "",
    last_name: s.last_name ?? "",
    // SEEDED FROM THE ROW, and that is the whole safety of adding a written
    // field to this form: an uninitialised `grade` would read as "" on a save
    // nobody meant as a grade edit and null the column for every child whose
    // details were touched for any other reason. That is the whole-row-write
    // defect this form's own comment warns about two screens down.
    //
    // String(), because a <select> compares its value as a string and the
    // column is an integer - and Kindergarten is 0, so `s.grade || ""` would
    // turn the youngest cohort into a blank. `== null` catches null and
    // undefined and nothing else.
    grade: s.grade == null ? "" : String(s.grade),
    birthdate: s.birthdate ?? "",
    allergies: s.allergies ?? "",
    medical_notes: s.medical_notes ?? "",
    emergency_contact_name: s.emergency_contact_name ?? "",
    emergency_contact_phone: s.emergency_contact_phone ?? "",
    special_needs_accommodations: s.special_needs_accommodations ?? "",
    homeroom_teacher: s.homeroom_teacher ?? "",
    authorized_pickup_contacts: registration.authorized_pickup_contacts ?? "",
    notes: registration.notes ?? "",
    parent_first: existingParent?.first_name ?? "",
    parent_last: existingParent?.last_name ?? "",
    parent_email: existingParent?.email ?? "",
    parent_phone: existingParent?.phone ?? "",
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  function update(k, v) { setForm((f) => ({ ...f, [k]: v })); }

  async function save() {
    if (busy) return;
    // Guard against blanking a name that was set (a blank student name is never
    // intended). Only blocks when the operator clears a previously-filled name —
    // a row that was already blank can still save its other fields.
    const firstName = (form.first_name ?? "").trim();
    const lastName = (form.last_name ?? "").trim();
    if ((!firstName && (s.first_name ?? "").trim()) || (!lastName && (s.last_name ?? "").trim())) {
      setErr("Student first and last name can't be left blank.");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const studentFields = {
        first_name: firstName,
        last_name: lastName,
        birthdate: emptyOrNull(form.birthdate),
        allergies: emptyOrNull(form.allergies),
        medical_notes: emptyOrNull(form.medical_notes),
        // dietary_restrictions, epipen_required, medications_at_program and
        // medical_conditions are deliberately NOT written any more, not merely
        // absent from the form. Writing back a value the form no longer collects is
        // how a save that never touched a field nulls it - and the CSV importer can
        // still set all four, so leaving them out is what keeps an imported value
        // safe from an unrelated save.
        emergency_contact_name: emptyOrNull(form.emergency_contact_name),
        emergency_contact_phone: emptyOrNull(form.emergency_contact_phone),
        special_needs_accommodations: emptyOrNull(form.special_needs_accommodations),
        homeroom_teacher: emptyOrNull(form.homeroom_teacher),
        // NOT emptyOrNull, which returns the STRING it was given. students.grade
        // is an integer column, so this converts or nulls: isUnset is the same
        // "not stated" rule the registration guard and the range check use, so
        // all three agree about what a blank grade is. Number() after it, never
        // instead of it - `Number("")` is 0, which would silently enrol every
        // cleared grade into Kindergarten.
        //
        // Clearing IS allowed. A grade set by mistake has to be removable, and
        // the registration form requires one only at signup, not forever.
        grade: isUnset(form.grade) ? null : Number(form.grade),
      };
      const regFields = {
        authorized_pickup_contacts: emptyOrNull(form.authorized_pickup_contacts),
        notes: emptyOrNull(form.notes),
      };
      // .select("id") + requireWritten, NOT `if (error)`. RLS refusing an UPDATE
      // is not an error: the row falls outside the policy, Postgres updates zero
      // rows, and PostgREST returns success. This write is FIRST on purpose - it
      // is the one gated on can_edit_org, so a caller who may not edit is stopped
      // here, before the parent write below (whose policy is looser) can land a
      // half-applied change. See src/lib/writeGuard.js.
      requireWritten(
        await supabase
          .from("students")
          .update(studentFields)
          .eq("id", s.id)
          .select("id"),
        "this student's details",
      );

      // Parent: update existing or create new.
      //
      // An email already on ANOTHER family's record is not a crash: the student
      // fields above are written, the registration notes below still should be,
      // and the operator needs to know exactly which part did not land. So that
      // one refusal is caught here and reported after the rest is saved; every
      // other error still aborts as before.
      let emailTaken = false;
      if (emptyOrNull(form.parent_email)) try {
        const parentFields = {
          first_name: emptyOrNull(form.parent_first) ?? "",
          last_name: emptyOrNull(form.parent_last) ?? "",
          email: form.parent_email.trim(),
          phone: emptyOrNull(form.parent_phone),
        };
        if (existingParent) {
          // Guarded like the others, but note this one can barely fire: the read
          // and write policies on `parents` share a predicate (a
          // parent_org_relationships row joining that parent to an org you belong
          // to), so a parent you can SEE is a parent you can UPDATE. If
          // existingParent is set at all, the row was visible. Kept for the case
          // nobody predicted - a policy edit that separates the two - which is the
          // whole point of the guard.
          requireWritten(
            await supabase
              .from("parents")
              .update(parentFields)
              .eq("id", existingParent.id)
              .select("id"),
            "the parent's contact details",
          );
        } else {
          const { data: newParent, error: pErr } = await supabase
            .from("parents")
            .insert(parentFields)
            .select("id")
            .single();
          if (pErr) throw pErr;
          regFields.parent_id = newParent.id;
          const { error: relErr } = await supabase
            .from("parent_org_relationships")
            .insert({ parent_id: newParent.id, organization_id: orgId });
          if (relErr) console.error("[CamperEditForm] parent_org_rel failed", relErr);
        }
      } catch (pe) {
        if (!isParentEmailTaken(pe)) throw pe;
        emailTaken = true;
      }

      requireWritten(
        await supabase
          .from("registrations")
          .update(regFields)
          .eq("id", registration.id)
          .select("id"),
        "the registration notes",
      );
      if (emailTaken) {
        // The form stays open on purpose: the operator's typed parent details are
        // still in it, and closing would read as "all saved". But the student and
        // registration changes DID save, so the roster behind it refreshes
        // (keepOpen) - otherwise it shows the old grade and reads as nothing saved.
        setErr(PARENT_EMAIL_TAKEN_ON_ROSTER);
        setBusy(false);
        if (onSaved) onSaved({ keepOpen: true });
        return;
      }
      if (onSaved) onSaved();
    } catch (e) {
      console.error("[CamperEditForm] save failed", e);
      // A REFUSAL IS NOT A CRASH, and it is not a "permission denied" string
      // either - that branch below was written expecting RLS to raise, which it
      // does not do for an UPDATE. isWriteRefused is the only reliable signal
      // that nothing was written, and its message already says so plainly.
      if (isWriteRefused(e)) {
        setErr(e.message);
      } else if (/permission denied|policy/i.test(e.message ?? "")) {
        setErr("You don't have permission to edit this camper.");
      } else {
        setErr(e.message ?? "Couldn't save.");
      }
      setBusy(false);
    }
  }

  const name = `${s.first_name ?? ""} ${s.last_name ?? ""}`.trim() || "Unnamed";

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
        <div style={{ fontSize: 13, fontWeight: 700, color: INK }}>
          {canEdit ? `Editing: ${name}` : `${name} — view only`}
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          style={{ background: "transparent", border: "none", color: MUTED, fontSize: 14, cursor: "pointer" }}
          aria-label="Cancel"
        >
          ✕
        </button>
      </div>

      {err && (
        <div style={{ background: `${RED}1A`, color: RED, padding: 8, borderRadius: 6, marginBottom: 8, fontSize: 12 }}>
          {err}
        </div>
      )}

      {/* READ-ONLY FOR A VIEWER, via one disabled <fieldset> rather than a
          `disabled` prop threaded onto every input. A viewer SHOULD be able to
          read a child's allergy note and emergency contact - that is the job -
          so the fields stay visible and legible; they just cannot be typed into,
          and the Save button below is not rendered at all. The fieldset is the
          load-bearing choice: it disables every descendant control natively,
          including the next field somebody adds, so this cannot rot the way a
          per-input list would. `minInlineSize: auto` because a fieldset defaults
          to min-content and would otherwise collapse the two-column grid. */}
      <fieldset
        disabled={!canEdit}
        style={{ border: "none", margin: 0, padding: 0, minInlineSize: "auto" }}
      >
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        {/* Student name — parents sometimes enter their own name here at
            registration; correcting it also syncs the family's Contacts entry
            (marketing_recipients child name) via a DB trigger. */}
        <Lbl label="Student first name">
          <Inp value={form.first_name} onChange={(v) => update("first_name", v)} placeholder="Required" />
        </Lbl>
        <Lbl label="Student last name">
          <Inp value={form.last_name} onChange={(v) => update("last_name", v)} placeholder="Required" />
        </Lbl>
        {/* BEFORE the birth date, mirroring the row this form opens from, so the
            two read in the same order. A select rather than the free-text box
            the add-a-student panel uses: grade is a closed list, and typing it
            is how "K" and "0" and "Kinder" all end up in one column.

            "Not recorded" rather than an empty first option: a blank row in a
            dropdown reads as a rendering fault, and this one is a real, common
            and legitimate state - it is what every child registered before the
            field existed still holds. */}
        <Lbl label="Grade">
          <select
            value={form.grade}
            onChange={(e) => update("grade", e.target.value)}
            style={{
              width: "100%", padding: "5px 8px", border: `1px solid ${RULE}`, borderRadius: 5,
              fontSize: 13, fontFamily: "inherit", color: INK, background: "#fff",
            }}
          >
            <option value="">Not recorded</option>
            {GRADE_OPTIONS.map((g) => (
              <option key={g.value} value={g.value}>{g.label}</option>
            ))}
          </select>
        </Lbl>
        <Lbl label="Date of birth">
          <input
            type="date"
            value={form.birthdate}
            onChange={(e) => update("birthdate", e.target.value)}
            style={{
              width: "100%", padding: "5px 8px", border: `1px solid ${RULE}`, borderRadius: 5,
              fontSize: 13, fontFamily: "inherit", color: INK, background: "#fff",
            }}
          />
        </Lbl>

        {/* Parent / guardian */}
        <Lbl label="Parent first name">
          <Inp value={form.parent_first} onChange={(v) => update("parent_first", v)} />
        </Lbl>
        <Lbl label="Parent last name">
          <Inp value={form.parent_last} onChange={(v) => update("parent_last", v)} />
        </Lbl>
        <Lbl label="Parent email">
          <Inp value={form.parent_email} onChange={(v) => update("parent_email", v)} type="email" placeholder="Required to receive emails" />
        </Lbl>
        <Lbl label="Parent phone">
          <Inp value={form.parent_phone} onChange={(v) => update("parent_phone", v)} />
        </Lbl>

        {/* DIETARY RESTRICTIONS and EPIPEN REQUIRED were here and are gone.
            Jessica, 2026-08-31: "dietary restrictions and the others are covered
            by 'medical conditions'." They were boxes registration never asks, so
            the only way to fill them was for an operator to type them per child -
            and measured on BOTH environments the day they were removed, every
            student had them empty: 0 dietary and 0 EpiPen out of 636 on prod and
            141 on staging. Nothing was lost because nothing was there.

            MEDICATIONS AT PROGRAM went too, once the 6 rows that had it were
            actually READ. Every one said literally "No". There was nothing to
            fold into Medical conditions, and writing "No" under that heading
            would have turned six empty records into six that look like a medical
            answer. They were cleared instead - on both environments, and only
            where the value was a plain no AND Medical conditions was empty, so a
            real medication note could not be caught by it - which left the column
            at 0 on prod. Then the box followed the other two.

            MEDICAL CONDITIONS went too, an hour later, and this comment said the
            opposite until the review caught it. Jessica: "we don't need medical
            conditions and medical notes. they're redundant. go with whatever is
            already built." MEDICAL NOTES is the one already built into
            REGISTRATION, so it is the survivor and conditions was retired into it -
            6 real rows ("Autism", "ADHD", "Fractured wrist - limit sports ~6
            weeks"), every one with notes empty, so nothing collided. She wants
            medical notes asked at registration too; that part is not built yet.

            All four columns still EXIST and are still read - the CSV importer
            accepts them and the instructor roster shows them - so an imported
            value would still warn somebody. This removes the asking, not the
            telling. */}
        <FullField label="Allergies (flag for instructor)">
          <Inp value={form.allergies} onChange={(v) => update("allergies", v)} />
        </FullField>
        <Lbl label="Medical notes">
          <Inp value={form.medical_notes} onChange={(v) => update("medical_notes", v)} />
        </Lbl>
        <Lbl label="Emergency contact name">
          <Inp value={form.emergency_contact_name} onChange={(v) => update("emergency_contact_name", v)} />
        </Lbl>
        <Lbl label="Emergency contact phone">
          <Inp value={form.emergency_contact_phone} onChange={(v) => update("emergency_contact_phone", v)} />
        </Lbl>
        <Lbl label="Homeroom teacher">
          <Inp value={form.homeroom_teacher} onChange={(v) => update("homeroom_teacher", v)} placeholder="e.g. Ms. Jones, Room 12" />
        </Lbl>
        <FullField label="Authorized pickup (other than parent)">
          <Inp value={form.authorized_pickup_contacts} onChange={(v) => update("authorized_pickup_contacts", v)} placeholder="Names + relationships, e.g. 'Aunt Sara, grandparent John'" />
        </FullField>
        <FullField label="Accommodations / special needs">
          <Inp value={form.special_needs_accommodations} onChange={(v) => update("special_needs_accommodations", v)} />
        </FullField>
        <FullField label="Notes (admin-only)">
          <Inp value={form.notes} onChange={(v) => update("notes", v)} />
        </FullField>
      </div>
      </fieldset>

      {/* Error repeated right next to the Save button — the form scrolls, and
          the top copy is off-screen when the operator clicks Save down here.
          See memory feedback_feedback_in_viewport. */}
      {err && (
        <div style={{ background: `${RED}1A`, color: RED, padding: 8, borderRadius: 6, marginTop: 12, fontSize: 12 }}>
          {err}
        </div>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 12 }}>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          style={{
            padding: "6px 12px",
            background: "transparent",
            color: MUTED,
            border: `1px solid ${RULE}`,
            borderRadius: 5,
            fontSize: 12,
            fontFamily: "inherit",
            cursor: "pointer",
          }}
        >
          {canEdit ? "Cancel" : "Close"}
        </button>
        {/* NO SAVE BUTTON FOR A VIEWER, rather than a disabled one. A viewer used
            to get this button fully armed: it called save(), RLS matched zero
            rows, PostgREST returned no error, and the row flashed "✓ SAVED"
            having written nothing (a real J2S viewer could do this on prod until
            2026-09-01). Not rendering it is the honest version - the panel is
            plainly a read-only view of the child, not an edit that failed. */}
        {canEdit && (
          <button
            type="button"
            onClick={save}
            disabled={busy}
            style={{
              padding: "6px 14px",
              background: BRIGHT,
              color: "#fff",
              border: "none",
              borderRadius: 5,
              fontSize: 12,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: busy ? "wait" : "pointer",
              opacity: busy ? 0.5 : 1,
            }}
          >
            {busy ? "Saving…" : "Save changes"}
          </button>
        )}
      </div>
    </div>
  );
}

function emptyOrNull(s) {
  const t = (s ?? "").trim();
  return t === "" ? null : t;
}

function FullField({ label, children }) {
  return (
    <label style={{ display: "block", gridColumn: "1 / -1" }}>
      <span style={{ fontSize: 11, fontWeight: 600, color: MUTED, display: "block", marginBottom: 3 }}>
        {label}
      </span>
      {children}
    </label>
  );
}

// target = { id, functionName, bodyKey, title, subtitle, noun }.
// Shared by camps (admin-import-camp-roster / camp_session_id) and afterschool
// programs (admin-import-program-roster / program_id).
function RosterUploadModal({ target, onClose, onImported }) {
  const [mode, setMode] = useState("csv"); // 'csv' or 'manual'
  const [csvHeaders, setCsvHeaders] = useState(null);
  const [csvRows, setCsvRows] = useState(null);     // RAW post-header rows; re-filtered on every (re)map
  const [detectMulti, setDetectMulti] = useState(false);
  const [mapping, setMapping] = useState({});
  const [reviewRows, setReviewRows] = useState(null); // editable registrant list
  const [showMapping, setShowMapping] = useState(false); // detection escape hatch
  const [parseError, setParseError] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  // Shared landing point once a file (CSV or Excel) is parsed into a raw
  // array-of-arrays (every row, header included). detectStructure finds the
  // real header row(s) — which may be row 2+ under a report title, or several
  // stacked/merged rows — collapses them into one header, and returns the rows
  // below. filterDataRows then strips spacer/title/echoed-header/junk rows
  // (grouped attendance reports repeat the header band per camp). What's left
  // is auto-mapped and turned into the editable review list.
  function ingest(aoa) {
    const { headers, dataRows, multi } = detectStructure(aoa);
    if (!headers || headers.length === 0 || headers.every((h) => !String(h ?? "").trim())) {
      setParseError("That file doesn't have a header row we can read. Make sure a row has column titles like Name, Email, Phone.");
      return;
    }
    const autoMapped = autoMap(headers);
    const cleaned = filterDataRows(dataRows, headers, autoMapped, multi);
    if (cleaned.length === 0) {
      setParseError("We read the columns but found no camper rows. Use “adjust columns” below to point us at the name column.");
    }
    setCsvHeaders(headers);
    setCsvRows(dataRows);       // keep raw so a re-map can re-run filterDataRows
    setDetectMulti(multi);
    setMapping(autoMapped);
    setReviewRows(buildRegistrants(cleaned, headers, autoMapped));
  }

  function handleFile(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    setParseError("");
    setResult(null);
    setShowMapping(false);
    const name = (f.name || "").toLowerCase();
    const isExcel = name.endsWith(".xlsx") || name.endsWith(".xls")
      || /spreadsheetml|ms-excel/.test(f.type || "");

    if (isExcel) {
      // Excel / Google-Sheets export. Parse the first sheet into an
      // array-of-arrays; SheetJS is dynamically imported so it only loads when
      // someone actually uploads a spreadsheet (keeps it out of the main bundle).
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const XLSX = await import("xlsx");
          // cellDates: true decodes date-formatted cells into JS Date objects
          // instead of leaving them as raw serial numbers (which were being
          // misread as far-future years downstream).
          const wb = XLSX.read(new Uint8Array(reader.result), { type: "array", cellDates: true });
          const sheet = wb.Sheets[wb.SheetNames[0]];
          if (!sheet) {
            setParseError("That spreadsheet has no sheets we could read.");
            return;
          }
          const aoa = XLSX.utils
            .sheet_to_json(sheet, { header: 1, blankrows: false, defval: "" })
            .map((row) => row.map(excelCellToString));
          ingest(aoa);
        } catch (err) {
          console.error("[RosterUploadModal] excel parse failed", err);
          setParseError("Couldn't read that Excel file. Try saving it as a CSV and uploading that.");
        }
      };
      reader.readAsArrayBuffer(f);
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      try {
        ingest(parseCsvRows(String(reader.result)));
      } catch (err) {
        console.error("[RosterUploadModal] csv parse failed", err);
        setParseError("Couldn't read that file. Try saving it as a CSV.");
      }
    };
    reader.readAsText(f);
  }

  // Re-detect from a (possibly hand-corrected) column mapping. Discards inline
  // edits made in the review list, so only used from the "adjust columns" panel.
  function reDetect(nextMapping) {
    setMapping(nextMapping);
    if (csvRows && csvHeaders) {
      // Re-filter from the raw rows with the corrected mapping so pointing us at
      // the name column also strips title/junk rows (and mapping a real column
      // can bring rows back that a wrong auto-map had excluded).
      const cleaned = filterDataRows(csvRows, csvHeaders, nextMapping, detectMulti);
      setReviewRows(buildRegistrants(cleaned, csvHeaders, nextMapping));
    }
  }

  function editReviewRow(index, key, value) {
    setReviewRows((rows) => rows.map((r, i) => (i === index ? { ...r, [key]: value } : r)));
  }

  function removeReviewRow(index) {
    setReviewRows((rows) => rows.filter((_, i) => i !== index));
  }

  async function submitCsv() {
    if (busy) return;
    const registrants = (reviewRows || []).filter(
      (r) => (r.student_first_name || "").trim(),
    );
    if (registrants.length === 0) {
      setParseError("No campers to import — every row is missing a first name. Check the 'adjust columns' panel.");
      return;
    }
    setBusy(true);
    setParseError("");
    setResult(null);
    try {
      const { data, error } = await supabase.functions.invoke(target.functionName, {
        body: { [target.bodyKey]: target.id, registrants },
      });
      if (error || data?.error) {
        setParseError(data?.error || error?.message || "Import failed.");
        setBusy(false);
        return;
      }
      setResult(data);
      if (onImported) onImported(data);
    } catch (err) {
      console.error("[RosterUploadModal] submit failed", err);
      setParseError(err.message ?? "Import failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        padding: "40px 16px",
        zIndex: 100,
        overflowY: "auto",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#fff",
          width: "100%",
          maxWidth: 760,
          border: `1px solid ${RULE}`,
          borderRadius: 12,
          padding: 22,
          boxShadow: "0 10px 40px rgba(0,0,0,0.2)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14 }}>
          <div>
            <h2 style={{ fontSize: 18, fontWeight: 700, color: INK, margin: 0 }}>
              Roster: {target.title}
            </h2>
            {target.subtitle && (
              <p style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>
                {target.subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{ background: "transparent", border: "none", color: MUTED, fontSize: 18, cursor: "pointer", padding: 0, lineHeight: 1 }}
            aria-label="Close"
          >
            ✕
          </button>
        </div>

        {/* Tabs */}
        <div style={{ display: "flex", gap: 4, borderBottom: `1px solid ${RULE}`, marginBottom: 16 }}>
          <TabBtn active={mode === "csv"} onClick={() => setMode("csv")} label="Upload a file" />
          <TabBtn active={mode === "manual"} onClick={() => setMode("manual")} label="Add one by hand" />
        </div>

        {mode === "csv" && (
          <CsvPanel
            target={target}
            csvHeaders={csvHeaders}
            csvRows={csvRows}
            mapping={mapping}
            reDetect={reDetect}
            reviewRows={reviewRows}
            onEditRow={editReviewRow}
            onRemoveRow={removeReviewRow}
            showMapping={showMapping}
            setShowMapping={setShowMapping}
            parseError={parseError}
            result={result}
            busy={busy}
            onFile={handleFile}
            onSubmit={submitCsv}
            onClose={onClose}
          />
        )}

        {mode === "manual" && (
          <ManualPanel
            target={target}
            busy={busy}
            setBusy={setBusy}
            onSaved={(summary) => {
              setResult(summary);
              if (onImported) onImported(summary);
            }}
            onClose={onClose}
          />
        )}
      </div>
    </div>
  );
}

function TabBtn({ active, onClick, label }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        padding: "8px 14px",
        background: "transparent",
        border: "none",
        borderBottom: active ? `2px solid ${BRIGHT}` : "2px solid transparent",
        color: active ? BRIGHT : MUTED,
        fontSize: 13,
        fontWeight: 600,
        fontFamily: "inherit",
        cursor: "pointer",
        marginBottom: -1,
      }}
    >
      {label}
    </button>
  );
}

// Small labeled input used in the review list.
function ReviewInput({ label, value, onChange, width, placeholder }) {
  return (
    <label style={{ display: "block", flex: width ? `0 0 ${width}` : 1, minWidth: 0 }}>
      <span style={{ fontSize: 9.5, fontWeight: 600, color: MUTED, textTransform: "uppercase", letterSpacing: 0.4, display: "block", marginBottom: 1 }}>
        {label}
      </span>
      <input
        value={value ?? ""}
        placeholder={placeholder || ""}
        onChange={(e) => onChange(e.target.value)}
        style={{
          width: "100%", padding: "5px 7px", border: `1px solid ${RULE}`, borderRadius: 4,
          fontSize: 12.5, fontFamily: "inherit", background: "#fff", color: INK, boxSizing: "border-box",
        }}
      />
    </label>
  );
}

function CsvPanel({ target, csvHeaders, csvRows, mapping, reDetect, reviewRows, onEditRow, onRemoveRow, showMapping, setShowMapping, parseError, result, busy, onFile, onSubmit, onClose }) {
  const noun = target?.noun === "student" ? "student" : "camper";
  const nounCap = noun.charAt(0).toUpperCase() + noun.slice(1);
  const validCount = (reviewRows || []).filter((r) => (r.student_first_name || "").trim()).length;
  // Rows that will import with no grade. Counted only among rows that will
  // actually import, so a blank trailing line in the sheet is not reported as a
  // missing grade. Told here rather than refused at the server: this importer is
  // the operator's way around the registration form's grade requirement, and the
  // Grade box for each row is right there to fill in.
  const missingGradeCount = (reviewRows || [])
    .filter((r) => (r.student_first_name || "").trim())
    .filter((r) => !String(r.grade ?? "").trim()).length;

  return (
    <div>
      <input
        type="file"
        accept=".csv,text/csv,.xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
        onChange={onFile}
        style={{ fontSize: 13, marginBottom: 10 }}
      />
      <div style={{ fontSize: 12, color: MUTED, marginBottom: 10, lineHeight: 1.5 }}>
        Upload a CSV or Excel file (.csv, .xlsx) — exported from Squarespace, Google Sheets, or your registration platform. We&rsquo;ll detect the names and details automatically, then you check the list below and fix anything before saving.
      </div>

      {parseError && (
        <div style={{ background: `${RED}1A`, color: RED, padding: 10, borderRadius: 6, fontSize: 13, marginBottom: 12 }}>
          {parseError}
        </div>
      )}

      {result && (
        <div style={{ background: `${OK}1A`, border: `1px solid ${OK}55`, color: INK, padding: 12, borderRadius: 6, fontSize: 13, marginBottom: 12, lineHeight: 1.5 }}>
          <strong>{result.imported} added</strong>
          {result.updated > 0 && <>, <strong>{result.updated} updated</strong></>}
          {result.skipped > 0 && <>, <strong style={{ color: AMBER }}>{result.skipped} skipped</strong></>}.
          {/* Reported after the fact as well as before it: the review screen
              catches this for a CSV, but the one-at-a-time Add panel posts to
              the same function and never shows that screen. */}
          {result.no_grade > 0 && (
            <div style={{ marginTop: 6, color: AMBER, fontWeight: 600 }}>
              {result.no_grade} {result.no_grade === 1 ? "child has" : "children have"} no grade recorded.
              You can set {result.no_grade === 1 ? "it" : "them"} on the roster below.
            </div>
          )}
          {result.errors && result.errors.length > 0 && (
            <details style={{ marginTop: 6 }}>
              <summary style={{ cursor: "pointer", color: MUTED }}>Why {result.errors.length} skipped</summary>
              <ul style={{ margin: "6px 0 0 18px", padding: 0, fontSize: 12, color: MUTED }}>
                {result.errors.slice(0, 10).map((e, i) => (
                  <li key={i}>Row {e.row_index + 1}: {e.error}</li>
                ))}
                {result.errors.length > 10 && <li>…and {result.errors.length - 10} more</li>}
              </ul>
            </details>
          )}
        </div>
      )}

      {!result && reviewRows && (
        <>
          <div style={{ fontSize: 11, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 0.6, marginBottom: 6 }}>
            Review {validCount} {validCount === 1 ? noun : `${noun}s`} — edit anything that looks off, then import
          </div>

          {/* SAYS SO BEFORE THE IMPORT, not after, because this is the last
              screen where the Grade box is still editable. Grade is required of
              families at registration as of 2026-09-04, and this importer is
              deliberately exempt - so a sheet with no grade column quietly
              produced the roster gap that requirement exists to close.

              Amber and a sentence, not a red block and a disabled button: an
              operator importing a school's own list may genuinely not have
              grades, and walling them out of their own roster is worse than a
              missing column. "K" is spelled out because the importer reads it
              now and the operator has no way to know that. */}
          {missingGradeCount > 0 && (
            <div style={{ background: `${AMBER}14`, border: `1px solid ${AMBER}55`, color: INK, padding: "8px 10px", borderRadius: 6, fontSize: 12.5, marginBottom: 8, lineHeight: 1.5 }}>
              <strong>{missingGradeCount} of {validCount} {validCount === 1 ? "row has" : "rows have"} no grade.</strong>{" "}
              You can still import — grade is optional here — but the roster and
              the partner-school list will show a gap for {missingGradeCount === 1 ? "that child" : "those children"}.
              Fill the Grade boxes below to fix it now. <strong>K</strong> and{" "}
              <strong>Pre-K</strong> are understood, as well as numbers.
            </div>
          )}

          <div style={{ maxHeight: 360, overflowY: "auto", border: `1px solid ${RULE}`, borderRadius: 8, padding: 8, marginBottom: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            {reviewRows.map((r, i) => {
              const missingName = !(r.student_first_name || "").trim();
              return (
                <div key={i} style={{ border: `1px solid ${missingName ? RED + "66" : RULE}`, borderRadius: 6, padding: 8, background: missingName ? `${RED}0A` : "#fff" }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "flex-end" }}>
                    <ReviewInput label={`${nounCap} first`} value={r.student_first_name} onChange={(v) => onEditRow(i, "student_first_name", v)} placeholder="required" />
                    <ReviewInput label="Last" value={r.student_last_name} onChange={(v) => onEditRow(i, "student_last_name", v)} />
                    <ReviewInput label="Grade" value={r.grade} onChange={(v) => onEditRow(i, "grade", v)} width="58px" />
                    <ReviewInput label="Birthdate" value={r.birthdate} onChange={(v) => onEditRow(i, "birthdate", v)} width="120px" placeholder="YYYY-MM-DD" />
                    <button
                      type="button"
                      onClick={() => onRemoveRow(i)}
                      title="Remove this row"
                      style={{ flex: "0 0 auto", background: "transparent", border: `1px solid ${RULE}`, color: MUTED, borderRadius: 4, width: 28, height: 30, cursor: "pointer", fontSize: 14, lineHeight: 1 }}
                    >
                      ✕
                    </button>
                  </div>
                  <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                    <ReviewInput label="Parent first" value={r.parent_first_name} onChange={(v) => onEditRow(i, "parent_first_name", v)} />
                    <ReviewInput label="Parent last" value={r.parent_last_name} onChange={(v) => onEditRow(i, "parent_last_name", v)} />
                    <ReviewInput label="Email" value={r.parent_email} onChange={(v) => onEditRow(i, "parent_email", v)} />
                    <ReviewInput label="Phone" value={r.parent_phone} onChange={(v) => onEditRow(i, "parent_phone", v)} width="120px" />
                  </div>
                  {(() => {
                    // Show every other field that has a value — a faithful
                    // preview of everything being imported for this camper.
                    const extras = EXTRA_FIELD_DEFS.filter(
                      (d) => (r[d.key] ?? "").toString().trim() !== "",
                    );
                    if (extras.length === 0) return null;
                    return (
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 6, marginTop: 6 }}>
                        {extras.map((d) => (
                          <ReviewInput key={d.key} label={d.label} value={r[d.key]} onChange={(v) => onEditRow(i, d.key, v)} />
                        ))}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            {reviewRows.length === 0 && (
              <div style={{ fontSize: 12.5, color: MUTED, padding: 8 }}>No rows found in that file.</div>
            )}
          </div>

          {/* Escape hatch: only needed when auto-detection got a column wrong. */}
          {csvHeaders && (
            <div style={{ marginBottom: 14 }}>
              <button
                type="button"
                onClick={() => setShowMapping(!showMapping)}
                style={{ background: "transparent", border: "none", color: PURPLE, fontSize: 12, fontFamily: "inherit", cursor: "pointer", padding: 0, textDecoration: "underline" }}
              >
                {showMapping ? "Hide column detection" : "Something look wrong? Adjust which column is which"}
              </button>
              {showMapping && (
                <>
                  <div style={{ fontSize: 11, color: MUTED, margin: "8px 0 6px", lineHeight: 1.5 }}>
                    Changing a column re-reads the whole file, so it&rsquo;ll discard edits you made above.
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, maxHeight: 240, overflowY: "auto", padding: 4, border: `1px solid ${RULE}`, borderRadius: 6 }}>
                    {FIELD_DEFS.map((def) => (
                      <div key={def.key} style={{ padding: "6px 8px" }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: INK, marginBottom: 2 }}>{def.label}</div>
                        <select
                          value={mapping[def.key] || ""}
                          onChange={(e) => reDetect({ ...mapping, [def.key]: e.target.value || undefined })}
                          style={{ width: "100%", padding: "5px 8px", border: `1px solid ${RULE}`, borderRadius: 4, fontSize: 12, fontFamily: "inherit", background: "#fff", color: INK }}
                        >
                          <option value="">— not in this file —</option>
                          {csvHeaders.map((h, idx) => (
                            <option key={idx} value={h}>{h || `(column ${idx + 1})`}</option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          style={{
            padding: "8px 14px",
            background: "transparent",
            color: MUTED,
            border: `1px solid ${RULE}`,
            borderRadius: 6,
            fontSize: 13,
            fontFamily: "inherit",
            cursor: "pointer",
          }}
        >
          {result ? "Done" : "Cancel"}
        </button>
        {!result && reviewRows && (
          <button
            type="button"
            onClick={onSubmit}
            disabled={busy || validCount === 0}
            style={{
              padding: "8px 16px",
              background: BRIGHT,
              color: "#fff",
              border: "none",
              borderRadius: 6,
              fontSize: 13,
              fontWeight: 600,
              fontFamily: "inherit",
              cursor: busy || validCount === 0 ? "not-allowed" : "pointer",
              opacity: busy || validCount === 0 ? 0.5 : 1,
            }}
          >
            {busy ? "Importing…" : `Import ${validCount} ${validCount === 1 ? noun : `${noun}s`}`}
          </button>
        )}
      </div>
    </div>
  );
}

function ManualPanel({ target, busy, setBusy, onSaved, onClose }) {
  const noun = target?.noun === "student" ? "student" : "camper";
  const nounCap = noun.charAt(0).toUpperCase() + noun.slice(1);
  const isProgram = target?.bodyKey === "program_id";
  const EMPTY = {
    student_first_name: "",
    student_last_name: "",
    grade: "",
    birthdate: "",
    allergies: "",
    medical_notes: "",
    emergency_contact_name: "",
    emergency_contact_phone: "",
    homeroom_teacher: "",
    parent_first_name: "",
    parent_last_name: "",
    parent_email: "",
    parent_phone: "",
    // Photo release is required to ENROLL (DB rule). Default true — every native
    // registration agreed to it; an offline add is the operator attesting the
    // same. Unchecking adds them as pending (not enrolled).
    photo_release_consent: true,
  };
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState("");
  const [savedFlash, setSavedFlash] = useState("");

  function update(k, v) {
    setForm((f) => ({ ...f, [k]: v }));
  }

  async function save() {
    if (busy) return;
    if (!form.student_first_name.trim()) {
      setError(`${nounCap} first name is required.`);
      return;
    }
    setBusy(true);
    setError("");
    setSavedFlash("");
    try {
      const payload = { ...form, photo_release_consent: form.photo_release_consent ? "yes" : "no" };
      const { data, error } = await supabase.functions.invoke(target.functionName, {
        body: { [target.bodyKey]: target.id, registrants: [payload] },
      });
      if (error || data?.error) {
        setError(data?.error || error?.message || "Couldn't save.");
        setBusy(false);
        return;
      }
      const name = `${form.student_first_name} ${form.student_last_name}`.trim();
      const asPending = isProgram && !form.photo_release_consent;
      setSavedFlash(asPending
        ? `Added ${name} as pending — they need photo release on file to count as enrolled.`
        : `Added ${name} to the roster.`);
      if (onSaved) onSaved(data);
      setForm(EMPTY); // clear for next entry
    } catch (err) {
      console.error("[ManualPanel] save failed", err);
      setError(err.message ?? "Couldn't save.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div style={{ fontSize: 12, color: MUTED, marginBottom: 12, lineHeight: 1.5 }}>
        {isProgram
          ? "Add one student at a time — for kids who registered offline or were added by a partner, not through Enrops."
          : "Add one camper at a time — useful for partner-venue camps that don’t come through Squarespace, or last-minute adds."}
      </div>

      {savedFlash && (
        <div style={{ background: `${OK}1A`, border: `1px solid ${OK}55`, color: OK, padding: 10, borderRadius: 6, fontSize: 13, marginBottom: 12 }}>
          ✓ {savedFlash} Add another below, or close.
        </div>
      )}

      {error && (
        <div style={{ background: `${RED}1A`, color: RED, padding: 10, borderRadius: 6, fontSize: 13, marginBottom: 12 }}>
          {error}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 10 }}>
        <Lbl label={`${nounCap} first name *`}>
          <Inp value={form.student_first_name} onChange={(v) => update("student_first_name", v)} />
        </Lbl>
        <Lbl label={`${nounCap} last name`}>
          <Inp value={form.student_last_name} onChange={(v) => update("student_last_name", v)} />
        </Lbl>
        <Lbl label="Grade">
          <Inp value={form.grade} onChange={(v) => update("grade", v)} placeholder="K, 1, 2…" />
        </Lbl>
        <Lbl label="Birthdate">
          <Inp value={form.birthdate} onChange={(v) => update("birthdate", v)} placeholder="YYYY-MM-DD or MM/DD/YYYY" />
        </Lbl>
        <Lbl label="Allergies" full>
          <Inp value={form.allergies} onChange={(v) => update("allergies", v)} />
        </Lbl>
        <Lbl label="Medical notes" full>
          <Inp value={form.medical_notes} onChange={(v) => update("medical_notes", v)} />
        </Lbl>
        <Lbl label="Emergency contact name">
          <Inp value={form.emergency_contact_name} onChange={(v) => update("emergency_contact_name", v)} />
        </Lbl>
        <Lbl label="Emergency contact phone">
          <Inp value={form.emergency_contact_phone} onChange={(v) => update("emergency_contact_phone", v)} />
        </Lbl>
        <Lbl label="Homeroom teacher" full>
          <Inp value={form.homeroom_teacher} onChange={(v) => update("homeroom_teacher", v)} placeholder="e.g. Ms. Jones, Room 12" />
        </Lbl>
        <Lbl label="Parent first name">
          <Inp value={form.parent_first_name} onChange={(v) => update("parent_first_name", v)} />
        </Lbl>
        <Lbl label="Parent last name">
          <Inp value={form.parent_last_name} onChange={(v) => update("parent_last_name", v)} />
        </Lbl>
        <Lbl label="Parent email">
          <Inp value={form.parent_email} onChange={(v) => update("parent_email", v)} type="email" />
        </Lbl>
        <Lbl label="Parent phone">
          <Inp value={form.parent_phone} onChange={(v) => update("parent_phone", v)} />
        </Lbl>
        <div style={{ gridColumn: "1 / -1", marginTop: 2 }}>
          <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 12.5, color: INK, lineHeight: 1.4 }}>
            <input
              type="checkbox"
              checked={form.photo_release_consent}
              onChange={(e) => update("photo_release_consent", e.target.checked)}
              style={{ marginTop: 2 }}
            />
            <span>
              Family has agreed to the photo release.
              {isProgram && (
                <span style={{ color: MUTED }}> Required to count as enrolled — uncheck only if this family declined (they'll be added as pending).</span>
              )}
            </span>
          </label>
        </div>
      </div>

      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          style={{
            padding: "8px 14px",
            background: "transparent",
            color: MUTED,
            border: `1px solid ${RULE}`,
            borderRadius: 6,
            fontSize: 13,
            fontFamily: "inherit",
            cursor: "pointer",
          }}
        >
          Done
        </button>
        <button
          type="button"
          onClick={save}
          disabled={busy}
          style={{
            padding: "8px 16px",
            background: BRIGHT,
            color: "#fff",
            border: "none",
            borderRadius: 6,
            fontSize: 13,
            fontWeight: 600,
            fontFamily: "inherit",
            cursor: busy ? "wait" : "pointer",
            opacity: busy ? 0.5 : 1,
          }}
        >
          {busy ? "Saving…" : "Add to roster"}
        </button>
      </div>
    </div>
  );
}

// The care fields in ADMIN dress. A second presentation, NOT a second set of
// rules: the answers come from offeredChoices() so this offers exactly what the
// provider offers families and never a sixth value the CHECK would reject, and
// what counts as complete is careProblem()'s job, not this component's. The
// parent portal renders the same facts in its own (tenant-branded, tailwind)
// components - mixing those into the admin shell would look like a bug.
function CareFields({ std, data, update, instanceKey }) {
  const choices = offeredChoices(std?.dismissal_method?.options);
  const showProvider = needsAftercareProvider(data.dismissal_method);
  const showPickup = needsAuthorizedPickup(data.dismissal_method);
  const pickup = Array.isArray(data.pickup) ? data.pickup : [];
  const dnr = Array.isArray(data.doNotRelease) ? data.doNotRelease : [];

  const setRow = (key, list, i, patch) =>
    update({ [key]: list.map((r, idx) => (idx === i ? { ...r, ...patch } : r)) });
  const addRow = (key, list, blank) => update({ [key]: [...list, blank] });
  const dropRow = (key, list, i) => update({ [key]: list.filter((_, idx) => idx !== i) });

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div>
        <span style={{ fontSize: 11, fontWeight: 600, color: MUTED, display: "block", marginBottom: 4 }}>
          How does this child leave?
        </span>
        <div style={{ display: "grid", gap: 4 }}>
          {choices.map((c) => (
            <label key={c.value} style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12, color: INK }}>
              <input
                type="radio"
                name={`care-dismissal-${instanceKey}`}
                checked={data.dismissal_method === c.value}
                // Clearing the provider when the answer moves away from aftercare
                // is the same rule the registration form and both parent screens
                // apply: a provider name must never outlive the answer it
                // describes, or a roster shows a destination for a child who now
                // walks home.
                onChange={() => update(needsAftercareProvider(c.value)
                  ? { dismissal_method: c.value }
                  : { dismissal_method: c.value, aftercare_provider: "" })}
              />
              {c.short}
            </label>
          ))}
        </div>
      </div>

      {showProvider && (
        <Lbl label="Which aftercare program?">
          <Inp
            value={data.aftercare_provider || ""}
            onChange={(v) => update({ aftercare_provider: v })}
            placeholder="e.g. Right At School"
          />
        </Lbl>
      )}

      {/* Same visibility rule as the family's form: who ELSE may collect the
          child only matters when the child is released to an adult. Rows already
          on file are still SAVED while hidden (careRpcArgs sends data.pickup
          whatever is on screen), so switching the answer never silently drops
          them. */}
      {showPickup && (
        <div>
          <span style={{ fontSize: 11, fontWeight: 600, color: MUTED, display: "block", marginBottom: 4 }}>
            Who else may collect this child?
          </span>
          <div style={{ display: "grid", gap: 6 }}>
            {pickup.map((r, i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr auto", gap: 6 }}>
                <Inp value={r.first_name || ""} onChange={(v) => setRow("pickup", pickup, i, { first_name: v })} placeholder="First name" />
                <Inp value={r.last_name || ""} onChange={(v) => setRow("pickup", pickup, i, { last_name: v })} placeholder="Last name" />
                <Inp value={r.phone || ""} onChange={(v) => setRow("pickup", pickup, i, { phone: v })} placeholder="Phone" />
                <button type="button" onClick={() => dropRow("pickup", pickup, i)}
                  style={{ background: "none", border: "none", color: MUTED, fontSize: 11, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                  Remove
                </button>
              </div>
            ))}
          </div>
          <button type="button" onClick={() => addRow("pickup", pickup, { first_name: "", last_name: "", phone: "" })}
            style={{ marginTop: 6, background: "none", border: "none", color: BRIGHT, fontSize: 11, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>
            + Add a person
          </button>
        </div>
      )}

      {std?.do_not_release && (
        <div>
          <span style={{ fontSize: 11, fontWeight: 600, color: RED, display: "block", marginBottom: 4 }}>
            Do NOT release to
          </span>
          <div style={{ display: "grid", gap: 6 }}>
            {dnr.map((r, i) => (
              <div key={i} style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 6 }}>
                <Inp value={r.first_name || ""} onChange={(v) => setRow("doNotRelease", dnr, i, { first_name: v })} placeholder="First name" />
                <Inp value={r.last_name || ""} onChange={(v) => setRow("doNotRelease", dnr, i, { last_name: v })} placeholder="Last name" />
                <button type="button" onClick={() => dropRow("doNotRelease", dnr, i)}
                  style={{ background: "none", border: "none", color: MUTED, fontSize: 11, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                  Remove
                </button>
              </div>
            ))}
          </div>
          <button type="button" onClick={() => addRow("doNotRelease", dnr, { first_name: "", last_name: "" })}
            style={{ marginTop: 6, background: "none", border: "none", color: BRIGHT, fontSize: 11, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", padding: 0 }}>
            + Add a name
          </button>
          <div style={{ fontSize: 10, color: MUTED, marginTop: 4 }}>
            Families can add a name here themselves but cannot take one off &mdash; only you can.
          </div>
        </div>
      )}
    </div>
  );
}

function Lbl({ label, full, children }) {
  return (
    <label style={{ display: "block", gridColumn: full ? "1 / -1" : "auto" }}>
      <span style={{ fontSize: 11, fontWeight: 600, color: MUTED, display: "block", marginBottom: 3 }}>
        {label}
      </span>
      {children}
    </label>
  );
}

function Inp({ value, onChange, placeholder, type = "text" }) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      style={{
        width: "100%",
        padding: "7px 10px",
        border: `1px solid ${RULE}`,
        borderRadius: 5,
        fontSize: 13,
        fontFamily: "inherit",
        background: "#fff",
        color: INK,
        boxSizing: "border-box",
      }}
    />
  );
}

// ─── Afterschool program rosters ───────────────────────────────────────────
// Fall/afterschool registration is native, so these rosters already exist —
// this lists programs for a term with their enrolled count (matching
// ProgramsCalendar: un-cancelled, paid OR confirmed), each linking to the
// per-program roster view + a partner-email action.

// DAY_SHORT / dayShort moved to rosterSearch.js, which also needs the weekday
// ORDER to sort a timetable. Keeping the map here and the order there would be
// two spellings of one week.

// Which programs have a roster at all: everything but drafts (the reasoning is at
// the query below). One string, so the term this opens on and the list it shows
// cannot disagree about what counts.
const ROSTER_PROGRAM_FILTER = 'status.is.null,status.not.in.("draft","archived")';

function AfterschoolRostersSection({ org, canEdit }) {
  // The terms this provider has classes or camps in, read from the classes
  // themselves (the same list as Programs), so a new season shows up the moment
  // something is in it. This was three typed-in terms ending at Spring 2027, and
  // this screen is the only way to a class's families.
  const [termOptions, setTermOptions] = useState([]);
  const [term, setTerm] = useState(null); // null until the list is read
  const [programs, setPrograms] = useState(null);
  const [error, setError] = useState("");
  const [emailingProgram, setEmailingProgram] = useState(null);
  const [uploadingProgram, setUploadingProgram] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  // Classes ticked for a single message. Lives on the LIST, not in the modal,
  // because choosing who to write to is a list job.
  const [picked, setPicked] = useState(() => new Set());
  // The classes the open composer is writing to - null when it is closed. One
  // modal for the page, fed either by the ticked rows or by a single row's own
  // button.
  const [messagingPrograms, setMessagingPrograms] = useState(null);
  // WHICH DOOR the composer was opened through: "selection" (the ticked classes)
  // or "row" (one class's own button). Only a selection-launched send spends the
  // ticks.
  const [messagingSource, setMessagingSource] = useState(null);
  // One line of explanation for the times the selection changes under the
  // operator rather than because of them.
  const [pickNote, setPickNote] = useState("");
  // WHICH classes `pickNote` is about, so the sentence can be retired by the
  // event that falsifies it rather than by any roster edit anywhere.
  const pickNoteIds = useRef(new Set());
  // ONE CLEARER for both halves. Six call sites cleared the sentence and left
  // the id set behind, which is how a note and the thing it is about drift
  // apart.
  const clearPickNote = () => { pickNoteIds.current = new Set(); setPickNote(""); };
  const [query, setQuery] = useState("");

  // Which terms there are, and which to open on: the one running today, else the
  // next to start, else the last one that ran.
  useEffect(() => {
    if (!org?.id) return;
    let cancelled = false;
    (async () => {
      setTerm(null);
      setTermOptions([]);
      setPrograms(null);
      setError("");
      const { terms, defaultTerm, error: termErr } = await fetchOrgTerms(org.id);
      if (cancelled) return;
      // A list we couldn't read is not a provider with no classes.
      if (termErr) {
        console.error("[Rosters] term list failed", termErr);
        setError("Couldn't load your classes. Refresh the page to try again.");
        setPrograms([]);
        return;
      }
      const options = sortTerms(terms.map((t) => t.term));
      setTermOptions(options);
      if (options.length === 0) { setPrograms([]); return; }
      // Drafts count as a term but are left off this list, so a provider who has
      // only drafted next season would open on an empty screen. Step back to the
      // last season with a class in it, then forward. Almost always one check.
      const start = options.includes(defaultTerm) ? defaultTerm : options[options.length - 1];
      const at = options.indexOf(start);
      const order = [start, ...options.slice(0, at).reverse(), ...options.slice(at + 1)];
      let opensOn = start;
      for (const t of order) {
        const { count, error: cErr } = await supabase
          .from("programs")
          .select("id", { count: "exact", head: true })
          .eq("organization_id", org.id)
          .or(ROSTER_PROGRAM_FILTER)
          .eq("term", t);
        if (cancelled) return;
        if (cErr) break; // can't check: open on the usual one, whose own load reports it
        if (count > 0) { opensOn = t; break; }
      }
      setTerm(opensOn);
    })();
    return () => { cancelled = true; };
  }, [org?.id]);

  useEffect(() => {
    if (!org?.id || !term) return;
    let cancelled = false;
    (async () => {
      setPrograms(null);
      setError("");
      try {
        const { data: progRows, error: pErr } = await supabase
          .from("programs")
          // class_days is what makes a camp a camp. Without it the label below
          // falls back to day_of_week - a camp's FIRST day - and a Mon-Thu camp
          // reads "Mondays" on the roster list.
          .select("id, curriculum, status, day_of_week, class_days, start_time, end_time, max_capacity, program_location_id, first_session_date, session_count, program_locations ( name, district )")
          .eq("organization_id", org.id)
          // A DRAFT cannot have registrations, so it would list at "0 enrolled"
          // next to a roster-email control that would send a school an empty
          // roster for a class that is not live. Reachable since 2026-08-08,
          // when the lean quick builder gained Save as draft. Archived is gone
          // by definition. Both stay hidden.
          //
          // CANCELLED IS NOT HIDDEN, and that is the fix. This filtered on
          // status='open', so cancelling a class removed it from this screen -
          // taking its families with it. The per-family "Refund…" button on the
          // expanded roster is the ONLY refund entry point in the product, so
          // cancelling a class locked the operator out of refunding exactly the
          // families the cancellation had just stranded. Jessica hit this on
          // 2026-09-08 with two paid families and $539 owed and no way to reach
          // them. A cancelled class is precisely when you most need its roster.
          //
          // 'closed' comes back too, and that was the same latent gap: a closed
          // class is real and full of families, it has merely stopped taking
          // registrations. One rule now - show the classes that exist for
          // families, hide the ones that do not.
          // 'archived' IS UNREACHABLE and kept only defensively. programs_status_check
          // allows exactly draft / open / closed / cancelled - there is no archived
          // state for a program, though several existing filters in this codebase
          // list one, which is where I copied it from without checking. So in
          // practice this hides drafts, full stop. Left in the list because a
          // future status is likelier to be added than removed, but the comment
          // must not pretend it does something today. camp_sessions is a separate
          // CHECK: active / cancelled only.
          //
          // NULL counts as visible. programs.status is NULLABLE (default 'open'),
          // and a bare .not(...in...) evaluates to NULL for a null status, which
          // PostgREST drops - so the class would vanish from this screen exactly
          // the way a cancelled one used to. That is the bug this whole change
          // exists to remove, so it must not be reintroduced one status over. No
          // null-status rows exist today and both creators set it explicitly, so
          // this is a guard rather than a repair.
          .or(ROSTER_PROGRAM_FILTER)
          .eq("term", term);
        if (pErr) throw pErr;
        const ids = (progRows ?? []).map((p) => p.id);
        const counts = new Map();
        const departed = new Map();
        const lastEmailed = new Map();
        if (ids.length > 0) {
          // THE CANCELLED ROWS ARE NOW FETCHED, not filtered out in the query,
          // because the screen has to count them: a class whose last family has
          // left still has somebody to message. Waitlist is no longer filtered
          // here either - a waitlisted family who cancelled belongs to the
          // departed audience, and the server's rule does not exempt them.
          const { data: regs } = await supabase
            .from("registrations")
            .select("program_id, status, payment_status, ach_payment_state, cancelled_at")
            .in("program_id", ids);
          for (const r of regs ?? []) {
            // DEPARTED IS TESTED FIRST, AND THAT ORDER IS LOAD-BEARING.
            // isOnRoster() knows nothing about cancellation, so a cancelled
            // registration that was paid answers true to it. The query used to
            // remove those rows before they got here; now that they arrive,
            // asking isOnRoster first would count every refunded and credited
            // family as still enrolled - on prod, silently inflating the
            // enrolled number on every class anyone has ever left.
            if (isCancelledReg(r)) {
              departed.set(r.program_id, (departed.get(r.program_id) ?? 0) + 1);
            } else if (r.status !== WAITLIST_STATUS && isOnRoster(r)) {
              // Was a fourth hand-written copy of "paid or confirmed". This count
              // and the roster list it labels must move together or the screen
              // contradicts itself again, so both now call the one function.
              counts.set(r.program_id, (counts.get(r.program_id) ?? 0) + 1);
            }
          }
          const { data: emails } = await supabase
            .from("roster_email_sends")
            .select("program_id, sent_at, status")
            .in("program_id", ids)
            .eq("status", "sent")
            .order("sent_at", { ascending: false });
          for (const e of emails ?? []) {
            if (e.program_id && !lastEmailed.has(e.program_id)) lastEmailed.set(e.program_id, e.sent_at);
          }
        }
        if (!cancelled) {
          // BY SCHOOL, not by enrolled count. The old order was
          // `b.enrolled - a.enrolled`, which answers "which of my classes are
          // fullest" - a question nobody asks on this screen, and one that
          // scattered a school's classes through the list. Jessica, 2026-08-31:
          // "it's hard to find the school i'm looking for."
          setPrograms(sortRosterPrograms((progRows ?? [])
            .map((p) => ({ ...p, enrolled: counts.get(p.id) ?? 0, departed: departed.get(p.id) ?? 0, last_emailed_at: lastEmailed.get(p.id) ?? null }))));
        }
      } catch (e) {
        if (!cancelled) { setError(e.message ?? "Couldn't load after-school programs."); setPrograms([]); }
      }
    })();
    return () => { cancelled = true; };
  }, [org?.id, term]);

  // Re-count one program's enrolled after an edit/import. Same isOnRoster rule
  // as the initial count above and the roster list itself - three readers, one
  // definition, so a re-count after an edit cannot disagree with the first load.
  //
  // IT RECOUNTS THE DEPARTED TOO, and that is the whole point of the change.
  // This runs immediately after a refund, credit or withdrawal. Updating only
  // `enrolled` would drop the last family to 0 and leave `departed` at whatever
  // the page loaded with - so the one moment the operator needs the button to
  // appear is the one moment it would not, and a reload would then "fix" it.
  // Both numbers move together or the screen lies in exactly the live moment
  // this feature exists for.
  function refreshProgramCount(programId, bump = 0) {
    supabase
      .from("registrations")
      .select("status, payment_status, ach_payment_state, cancelled_at")
      .eq("program_id", programId)
      .then(({ data, error }) => {
        // A FAILED READ IS NOT AN EMPTY CLASS. This destructured only `data`, so
        // any error - an RLS hiccup, a dropped connection - produced `n = 0` and
        // wrote "0 enrolled" onto a class with 14 families. That was merely
        // cosmetic until ticks existed; now a 0 unticks the class and tells the
        // operator it was deliberate. Leave the count alone when we did not get
        // one, and still bump the token so the roster editor refreshes.
        if (error) {
          console.error("[Rosters] enrolled re-count failed, keeping previous count:", error);
          if (bump) {
            setPrograms((ps) => (ps ?? []).map((p) => p.id === programId
              ? { ...p, refresh_token: (p.refresh_token || 0) + bump } : p));
          }
          return;
        }
        // Departed first, for the same reason as the initial count: a cancelled
        // row that was paid satisfies isOnRoster().
        const gone = (data ?? []).filter(isCancelledReg).length;
        const n = (data ?? []).filter(
          (r) => !isCancelledReg(r) && r.status !== WAITLIST_STATUS && isOnRoster(r),
        ).length;
        // THE NOTE DIES WITH THE FACT IT REPORTS. It says a ticked class no
        // longer has anyone on its roster; a re-upload that puts families back
        // makes that false while leaving the sentence on screen, next to a row
        // that once again has a tick box and is NOT ticked - so the operator
        // cannot tell whether they have to re-tick it or not.
        //
        // ONLY FOR THE CLASSES THE NOTE IS ABOUT. This handler runs after any
        // roster edit anywhere, and a bare clear here would have wiped a note
        // about class A because the operator uploaded into class B - a shared
        // handler reaching outside its own path.
        if (n > 0 && pickNoteIds.current.has(programId)) {
          pickNoteIds.current.delete(programId);
          if (pickNoteIds.current.size === 0) clearPickNote();
        }
        setPrograms((ps) => (ps ?? []).map((p) => p.id === programId ? { ...p, enrolled: n, departed: gone, refresh_token: (p.refresh_token || 0) + bump } : p));
      });
  }

  function subtitleFor(p) {
    return [
      p.program_locations?.name,
      // THE FULL DAY, not the abbreviation. This was `${dayShort(d)}s`, which
      // pluralises three-letter stubs into things that are not words: "Thus" for
      // Thursday (which reads as the adverb), plus "Mons" and "Fris". Jessica,
      // 2026-08-31, reading her own roster list: "fix both thus and afterschool."
      //
      // "Fridays" is what the parent dashboard and RegistrationQuestions'
      // programLabel already render. That agreement now lives in ONE place:
      // formatDayLabel, shared with the catalog, the scheduling board, the
      // instructor portal and the class roster. It returns the same "Fridays"
      // for a weekly class and "Mon-Thu" for a camp, whose day_of_week holds
      // only its first day. Search still matches "fri" - the haystack carries
      // both forms deliberately.
      formatDayLabel(p),
      p.start_time || null,
    ].filter(Boolean).join(" · ");
  }

  // Filtered at RENDER, not by re-fetching: 34 rows on the biggest tenant, so
  // typing should not hit the network, and clearing the box must restore the
  // list instantly rather than re-run three queries.
  const visible = useMemo(() => filterRosterPrograms(programs ?? [], query), [programs, query]);
  const searching = query.trim() !== "";

  // THE SELECTION, DERIVED RATHER THAN REPAIRED.
  //
  // `picked` is raw storage: whatever the operator has clicked. What the screen
  // and the send are allowed to use is this - the ticks that still point at a
  // class with families to message.
  //
  // It was a useEffect that pruned `picked` after the fact, which is derived
  // state synchronised a render too late: emptying a ticked class's roster
  // painted one frame counting a class that no longer qualified, then corrected
  // itself. A brief wrong count on the control whose trustworthiness is the
  // whole point. Deriving during render makes the desync window not exist
  // rather than closing it quickly.
  const messageableIds = useMemo(
    () => new Set((programs ?? []).filter(canMessageProgram).map((p) => p.id)),
    [programs],
  );
  const pickedLive = useMemo(
    () => new Set([...picked].filter((id) => messageableIds.has(id))),
    [picked, messageableIds],
  );
  // Ticked, but the current search is hiding them. Computed once: the badge and
  // the condition that shows it have to agree, and two copies of one expression
  // is how they stop agreeing.
  const pickedHiddenCount = pickedLive.size - visible.filter((p) => pickedLive.has(p.id)).length;

  // AND THE TICK IS DESTROYED, not merely ignored.
  //
  // `pickedLive` above keeps the SCREEN honest with no stale frame. It does not
  // do the other thing the old pruning effect did: remove the id. Deriving
  // alone, a tick on a class whose roster empties is hidden rather than gone -
  // and a row with no families renders no checkbox, so there is no way to untick
  // it. Re-upload that roster and the checkbox returns ALREADY TICKED, counting
  // toward a send the operator never asked for.
  //
  // Both, because they guard different failures: derive for the frame, drop for
  // the lifetime. This also gives `pickNote` a writer that can actually fire -
  // it previously sat behind a branch the button's own disabled state made
  // unreachable, so the case it existed to explain happened in silence.
  useEffect(() => {
    if (!programs || picked.size === 0) return;
    const messageable = new Set(programs.filter(canMessageProgram).map((p) => p.id));
    const dropped = [...picked].filter((id) => !messageable.has(id));
    if (dropped.length === 0) return;
    // Functional, like every other writer of this Set, so a checkbox click in
    // the same frame cannot be clobbered.
    setPicked((prev) => new Set([...prev].filter((id) => messageable.has(id))));
    // SAYS WHAT IS TRUE, which is narrower than it first read. This said "no
    // longer has families to message" - false: `enrolled` counts the ROSTER, and
    // the composer can deliberately reach waitlisted and refunded families, so a
    // class whose last family was refunded still has people who need telling.
    // That those classes cannot be ticked at all is a real gap, pre-existing and
    // on the board; this note must not restate it as a fact about them.
    pickNoteIds.current = new Set(dropped);
    setPickNote(dropped.length === 1
      ? "A class you had ticked no longer has anyone on its roster, so it was unticked."
      : `${dropped.length} classes you had ticked no longer have anyone on their rosters, so they were unticked.`);
  }, [programs, picked]);

  return (
    <div style={{ marginBottom: 28 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 12, flexWrap: "wrap" }}>
        <div style={{ fontSize: 13, color: MUTED }}>
          Rosters fill in as families register. Add offline / partner kids by hand or upload a file.
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {/* Copied from the sibling search on AfterschoolSchedule.jsx (~L2560)
              - the other screen that lists these same classes - down to the
              attributes: type="search" for the right phone keyboard and the
              browser's own clear affordance, autoComplete/autoCorrect/spellCheck
              off so a browser does not offer to autofill or "correct" a school
              name.

              A DRAFT OF THIS ADDED A TEXT "Clear" BUTTON INSIDE THE BOX. Chrome
              already draws its own x for type="search" at that exact spot, so it
              was two clear controls on top of each other - and no other search on
              this platform has one. The recovery action lives in the empty state
              below instead, which is where somebody who found nothing is looking.

              No debounce: filtering is over an array already in memory (34 rows
              on the largest tenant), so a delay would only make typing feel
              broken. */}
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search school or class"
            aria-label="Search rosters by school, class, day or district"
            name="roster-search-filter"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            style={{
              padding: "7px 10px", minWidth: 210,
              border: `1px solid ${RULE}`, borderRadius: 6, fontFamily: "inherit",
              fontSize: 13, background: "#fff", color: INK,
            }}
          />
          {/* Ticks are cleared with the term, not carried into it: a class id
              picked in FA26 is not in WI27's list at all, so it would be
              silently dropped from a send whose button had counted it. */}
          {/* The note describes THIS term's list. Changing term discards the
              selection, so a sentence explaining why one of its classes was
              unticked would sit over a completely different set of classes. */}
          {termOptions.length > 0 && (
            <select aria-label="Term" value={term ?? ""} onChange={(e) => { setTerm(e.target.value); setExpandedId(null); setPicked(new Set()); clearPickNote(); }} style={{ padding: "7px 10px", border: `1px solid ${RULE}`, borderRadius: 6, fontFamily: "inherit", fontSize: 13, background: "#fff", color: INK }}>
              {termOptions.map((t) => <option key={t} value={t}>{formatTermLabel(t)}</option>)}
            </select>
          )}
        </div>
      </div>

      {/* HOW MANY OF HOW MANY. Counting beats asserting: "Showing 3 of 34" tells
          an operator both that the filter worked and that there is more behind
          it, which a filtered list alone cannot. Only while searching - a
          standing "34 classes" line on an unfiltered list is noise.

          "Showing N of M" rather than "N of M classes match", which needs
          subject-verb agreement the count decides ("1 of 34 classes match") and
          gets wrong on exactly the result an operator hunting one school sees
          most.

          AND NOT WHEN THE LOAD FAILED. The catch sets programs to [], so without
          the !error guard a failed fetch rendered "Showing 0 of 0" directly above
          its own error box - blaming the search for a list that never arrived. */}
      {searching && programs !== null && !error && (
        <div role="status" aria-live="polite" style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>
          Showing {visible.length} of {programs.length} {programs.length === 1 ? "class" : "classes"}
        </div>
      )}

      {error && <div style={{ background: `${RED}1A`, color: RED, padding: 10, borderRadius: 6, fontSize: 13, marginBottom: 10 }}>{error}</div>}
      {programs === null && <div style={{ color: MUTED, fontSize: 13 }}>Loading…</div>}
      {programs !== null && programs.length === 0 && !error && (
        <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: 20, color: MUTED, textAlign: "center", fontSize: 13 }}>
          {/* "Published": drafts count as a term but are left off this list. */}
          {term
            ? `No published classes or camps in ${formatTermLabel(term)} yet.`
            : "No classes or camps yet."}
        </div>
      )}
      {/* TWO DIFFERENT EMPTIES, and telling them apart is the whole point. "No
          programs for FA26 yet" is true of the term; this one is true of the
          search, and showing the term's sentence to someone who has just
          mistyped a school would send them to create a class they already have.
          The way out is in the message, not only in the box above. */}
      {programs !== null && programs.length > 0 && visible.length === 0 && !error && (
        <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: 20, color: MUTED, textAlign: "center", fontSize: 13 }}>
          No classes match &ldquo;{query.trim()}&rdquo; in {formatTermLabel(term)}.{" "}
          <button
            type="button"
            onClick={() => setQuery("")}
            style={{ background: "none", border: "none", color: BRIGHT, fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", padding: 0, textDecoration: "underline" }}
          >
            Show all {programs.length}
          </button>
        </div>
      )}
      {/* PICK CLASSES, THEN WRITE ONCE.
          Jessica, 2026-09-21: "wouldn't it be cleaner to have one 'message
          families' button at the top of rosters, and then the provider just
          clicks one or multiple? seems like that would be standard crm
          behavior?" It is - Jackrabbit ticks classes on the class list and then
          presses one Send a Message. The first attempt hid a class picker
          inside the composer, which is a shape nobody else uses.
          The per-class button on each row stays: messaging one class is the
          common case and that is where the hand already is. Both open the SAME
          composer, so this is one place to write a message reached from the two
          natural places, not two tools. */}
      {/* A LIVE SELECTION ALWAYS KEEPS ITS CONTROLS. This was gated on the
          VISIBLE list having somebody to message, so searching for a school
          whose only class is empty took the button, the Clear link and the
          "ticked but hidden" note away while the ticks were still held - which
          reads as "my selection was lost", and the next thing an operator does
          is change term, which really does discard it. */}
      {/* ...AND A NOTE ABOUT A SELECTION KEEPS THE BAR ALIVE TOO. The note
          explaining that a tick was removed lives inside this bar, and the
          bar's condition is "there is a selection or something to select" -
          both of which the untick can falsify in the same commit that writes
          the note. Search for a school whose one class empties, and the tick
          vanished with no button, no Clear and no sentence: precisely the
          silence the note was added to break. */}
      {canEdit && programs !== null && (pickedLive.size > 0 || pickNote || visible.some(canMessageProgram)) && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
          <button
            type="button"
            disabled={pickedLive.size === 0}
            onClick={() => {
              // Built from the WHOLE term's list, not the filtered view. Ticks
              // deliberately survive the search box - searching "Mario", ticking
              // three, then searching "Pokemon" and ticking two more is a real
              // way to assemble a selection - so building from `visible` would
              // silently drop everything the current search happens to hide
              // while the button still counted it.
              // In list order, because that order decides which class a family
              // in several of them hears about.
              const chosen = (programs ?? [])
                .filter((p) => pickedLive.has(p.id))
                // `status` travels with the class so the composer can mark a
                // cancelled one in its list. A mixed selection is legitimate -
                // "this class is off, the other two are on" is one message -
                // but it must be visible in the composer, not only on the row
                // the operator ticked two searches ago.
                //
                // THE COUNTS TRAVEL TOO. This list is narrowed to the fields
                // the composer needs, and `defaultIncludeCancelled` below reads
                // `enrolled`/`departed` off it - so leaving them out did not
                // make the pre-tick wrong, it made it permanently FALSE, a
                // guard that could never fire. Anything added to that condition
                // has to be added here and in the per-row handler.
                .map((p) => ({
                  id: p.id, curriculum: p.curriculum, status: p.status,
                  enrolled: p.enrolled, departed: p.departed,
                }));
              // Belt and braces: unreachable while the button is disabled on an
              // empty selection AND the effect above drops ids the moment they
              // stop qualifying. Kept because what it prevents - a composer
              // titled "This class" saying 0 families with a dead Send - is a
              // dead end, and cheap to refuse. It no longer owns the note; the
              // effect above does, because that is where the real transition is.
              if (chosen.length === 0) { setPicked(new Set()); return; }
              clearPickNote();
              setMessagingSource("selection");
              setMessagingPrograms(chosen);
            }}
            style={{
              padding: "7px 14px", background: pickedLive.size ? BRIGHT : "transparent",
              color: pickedLive.size ? "#fff" : MUTED,
              border: `1px solid ${pickedLive.size ? BRIGHT : RULE}`, borderRadius: 6,
              fontSize: 12.5, fontWeight: 600, fontFamily: "inherit",
              cursor: pickedLive.size ? "pointer" : "not-allowed",
            }}
            title="Write one message and send it to every class you have ticked."
          >
            {pickedLive.size === 0
              ? "Message families - tick classes below"
              : `Message families (${pickedLive.size} ${pickedLive.size === 1 ? "class" : "classes"})`}
          </button>
          {/* Select all / Clear, the same pair SurveyDialog on the scheduling
              screen already offers over its own Set of selected ids - the house
              idiom for this, rather than a second spelling of it. Ticking twelve
              classes one row at a time is the thing this whole control exists to
              spare Jeff. Selects everything the SEARCH currently shows, because
              that is what "all" means with a filter on screen. */}
          {/* CANCELLED CLASSES ARE NEVER SWEPT IN. Their rows keep their tick
              box on purpose - telling a cancelled class's families that it is
              not running is the most likely thing an operator wants from that
              row - but that is a deliberate, one-row choice next to a
              CANCELLED badge. "Select all" makes it neither: one click on an
              unfiltered term list would put a cancelled class into a batch
              saying "your class starts at 3pm next week", and its paid families
              would be told about a class that is not happening. Pick it
              knowingly or not at all. */}
          {/* A CLASS EVERYBODY HAS LEFT IS NOT SWEPT IN, for the same reason a
              cancelled one is not: not because it cannot be messaged, but
              because "all" must not quietly include a class whose audience this
              batch will not carry.

              I moved this to canMessageProgram and a review caught it. The tick
              box is global to the SEND: `include_cancelled` is one flag for the
              whole batch, so a departed-only class swept in beside eleven live
              ones sits in a send where that flag is off - it resolves to zero
              recipients, returns no_recipients, and the operator reads
              "partial" across twelve classes while the withdrawn family THIS
              WHOLE CHANGE EXISTS TO REACH is the one nobody told. Ticking it
              made the omission silent; before, the absent box made it visible.

              So Select all means "my live classes", and a departed-only class
              is reached the two deliberate ways: its own row button, which
              pre-ticks the audience correctly because the selection is then
              all-empty, or by ticking it by hand. Its row already says "Nobody
              is enrolled now. You can still message everyone who registered",
              which is the reason it was skipped, sitting next to the box. */}
          {visible.some((p) => p.enrolled > 0 && p.status !== "cancelled" && !pickedLive.has(p.id)) && (
            <button type="button"
              onClick={() => {
                setPicked((prev) => new Set([
                  ...prev,
                  ...visible.filter((p) => p.enrolled > 0 && p.status !== "cancelled").map((p) => p.id),
                ]));
                clearPickNote();
              }}
              style={{ background: "none", border: "none", color: BRIGHT, fontSize: 12, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", padding: 0, textDecoration: "underline" }}>
              {searching ? "Select all shown" : "Select all"}
            </button>
          )}
          {pickedLive.size > 0 && (
            <button type="button" onClick={() => { setPicked(new Set()); clearPickNote(); }}
              style={{ background: "none", border: "none", color: BRIGHT, fontSize: 12, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", padding: 0, textDecoration: "underline" }}>
              Clear
            </button>
          )}
          {/* Ticks survive the search box, so some of them can be off screen.
              Saying so is the difference between a count an operator trusts and
              one they have to reconcile. */}
          {pickedHiddenCount > 0 && (
            <span style={{ fontSize: 11.5, color: MUTED }}>
              {pickedHiddenCount} ticked but hidden by the search
            </span>
          )}
          {/* Says what happened rather than only undoing it. */}
          {pickNote && <span style={{ fontSize: 11.5, color: MUTED }}>{pickNote}</span>}
        </div>
      )}
      {programs !== null && visible.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {visible.map((p) => (
            <ProgramRosterRow
              key={p.id}
              program={p}
              orgId={org?.id}
              orgSlug={org?.slug}
              canEdit={canEdit}
              expanded={expandedId === p.id}
              onToggle={() => setExpandedId((cur) => (cur === p.id ? null : p.id))}
              onUpload={() => setUploadingProgram(p)}
              onEmail={() => setEmailingProgram(p)}
              subtitle={subtitleFor(p)}
              onChanged={() => refreshProgramCount(p.id)}
              // pickedLive, not picked: one source of truth for what counts as
              // ticked. They agree for any row that renders a checkbox - it only
              // renders when the class has families - so this is about there
              // being no second answer to the question, not about behaviour.
              picked={pickedLive.has(p.id)}
              onPick={() => {
                // Any deliberate tick supersedes the note: it is about a
                // selection the operator has now moved on from.
                clearPickNote();
                setPicked((prev) => {
                  const next = new Set(prev);
                  if (next.has(p.id)) next.delete(p.id); else next.add(p.id);
                  return next;
                });
              }}
              onMessage={() => {
                setMessagingSource("row");
                // enrolled/departed travel with it - see the selection path
                // above. This is the handler Jessica opened the composer from,
                // and dropping them here is what made the pre-tick dead.
                setMessagingPrograms([{
                  id: p.id, curriculum: p.curriculum, status: p.status,
                  enrolled: p.enrolled, departed: p.departed,
                }]);
              }}
            />
          ))}
        </div>
      )}

      {/* ONE composer for the whole page, mounted here rather than per row, so
          a selection spanning several classes has somewhere to live. */}
      {messagingPrograms && (
        <MessageFamiliesModal
          programs={messagingPrograms}
          orgId={org?.id}
          // EVERY class in the selection, not some. On a class everybody has
          // left this is the difference between a working composer and a dead
          // one - the audience is empty until this is ticked. But the tick is
          // GLOBAL to the batch, so defaulting it on for a mixed selection
          // would quietly widen the audience of the live classes too and mail
          // their refunded families a message meant for the ones still in the
          // room. All-empty is the only case where it cannot do that.
          defaultIncludeCancelled={
            (messagingPrograms ?? []).length > 0 &&
            (messagingPrograms ?? []).every((p) => (p?.enrolled ?? 0) === 0) &&
            (messagingPrograms ?? []).some((p) => (p?.departed ?? 0) > 0)
          }
          // A SELECTION THAT HAS BEEN USED IS SPENT. Closing used to clear only
          // the open message, so classes that had already been messaged stayed
          // ticked: tick three, send, then later tick two more meaning to reach
          // only those two, and all five go out - three of them for the second
          // time, with no duplicate warning because the subject differs. The
          // composer reports the send so the ticks can go with it; cancelling
          // without sending leaves them, because then nothing was spent.
          // CLEAR ONLY THE CLASSES THAT WERE ACTUALLY REACHED.
          //
          // This cleared the WHOLE selection on any completed send, which was
          // wrong twice over. A send from one class's own row - which never
          // consumes the ticks - wiped a multi-class selection assembled across
          // two searches, with nothing saying why. And a batch where every class
          // reached nobody destroyed the selection in exactly the case a retry
          // is wanted. The composer now reports which classes reached somebody,
          // and only those are spent. Same `sent > 0` test the roster-email
          // modal a few lines up already uses: a 200 is not a delivery.
          onSent={({ reachedProgramIds }) => {
            // ONLY A SEND THAT USED THE SELECTION SPENDS IT. A send launched
            // from one class's own row never consumed the ticks, so clearing
            // that class's tick would silently drop it from a batch the
            // operator is still assembling - they tick A, B, C, fire a one-off
            // note at A from its row, and the batch then reaches B and C only.
            if (messagingSource !== "selection") return;
            if (!reachedProgramIds?.length) return;
            const spent = new Set(reachedProgramIds);
            setPicked((prev) => new Set([...prev].filter((id) => !spent.has(id))));
            clearPickNote();
          }}
          onClose={() => setMessagingPrograms(null)}
        />
      )}

      {emailingProgram && (
        <EmailRosterModal
          orgId={org?.id}
          target={{
            kind: "program",
            id: emailingProgram.id,
            locationId: emailingProgram.program_location_id,
            title: emailingProgram.curriculum,
            subtitle: subtitleFor(emailingProgram),
            functionName: "email-program-roster",
            bodyKey: "program_id",
          }}
          onClose={() => setEmailingProgram(null)}
          onSent={(result) => {
            // Mirror the camps path above: stamp the row so its "emailed <date>"
            // label is true immediately, and DON'T close here — onSent fires on
            // success, and closing would unmount the modal's own DoneStep before
            // the operator ever sees who it went to. Closing is onClose's job.
            // Same sent > 0 gate as camps: a 200 is not a delivery.
            if (!(result?.sent > 0)) return;
            const now = new Date().toISOString();
            setPrograms((ps) => (ps ?? []).map((p) =>
              p.id === emailingProgram.id ? { ...p, last_emailed_at: now } : p
            ));
          }}
        />
      )}

      {uploadingProgram && (
        <RosterUploadModal
          target={{
            id: uploadingProgram.id,
            functionName: "admin-import-program-roster",
            bodyKey: "program_id",
            noun: "student",
            title: uploadingProgram.curriculum,
            subtitle: subtitleFor(uploadingProgram),
          }}
          onClose={() => setUploadingProgram(null)}
          onImported={() => {
            // New rows just landed — refresh count + force the editor to re-fetch.
            refreshProgramCount(uploadingProgram.id, 1);
            setExpandedId(uploadingProgram.id);
          }}
        />
      )}
    </div>
  );
}

// One afterschool program in the roster list. Mirrors CampRow: expand to edit
// enrolled kids inline, plus add/upload + email + view/print actions.
function ProgramRosterRow({ program: p, orgId, orgSlug, canEdit, expanded, onToggle, onUpload, onEmail, subtitle, onChanged, picked, onPick, onMessage }) {
  // "Email roster" sends a branded PDF to a partner school's logistics contacts.
  // A lean own-venue op has no partner, so hide it. J2S keeps it.
  const { org: rowOrg } = useOutletContext() ?? {};
  const isLean = rowOrg?.instructor_pay_model === "enrops_platform";
  const lastEmailedLabel = p.last_emailed_at
    ? new Date(p.last_emailed_at).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    : null;
  const [showInvite, setShowInvite] = useState(false);
  // Cancelled classes are listed so their families stay reachable for refunds,
  // which means every OUTBOUND action on this row now has to ask whether the
  // class still exists. Emailing a school the roster of a cancelled class, or
  // inviting its families to sign in for it, would be worse than the problem
  // that put the row here. Add/upload goes too: nobody joins a cancelled class.
  //
  // "Message families" is DELIBERATELY KEPT. Telling this class's families that
  // it is not running is the single most likely thing an operator wants to do
  // from a cancelled row - it is what Jessica did by hand before asking for the
  // roster back. Hiding it would remove the one send that belongs here.
  // "View / print" stays too; it is read-only.
  const isCancelled = p.status === "cancelled";
  return (
    <div style={{ background: "#fff", border: `1px solid ${RULE}`, borderLeft: isCancelled ? `3px solid ${MUTED}` : p.enrolled > 0 ? `3px solid ${OK}` : `3px solid ${RULE}`, borderRadius: 12, padding: "12px 16px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        {/* Only where there is somebody to message. A tick box on a class with
            no families would put it in a selection the composer then silently
            drops, which is the kind of quiet nothing this screen avoids
            elsewhere. Sits OUTSIDE the expand button, or clicking it would
            expand the row instead of ticking. */}
        {canEdit && canMessageProgram(p) && (
          <input
            type="checkbox"
            checked={!!picked}
            onChange={onPick}
            aria-label={`Include ${p.curriculum ?? "this class"} in a message to families`}
            style={{ flexShrink: 0, cursor: "pointer", width: 16, height: 16 }}
          />
        )}
        <button
          type="button"
          onClick={onToggle}
          style={{ minWidth: 0, flex: "1 1 220px", background: "transparent", border: "none", padding: 0, cursor: "pointer", textAlign: "left", fontFamily: "inherit" }}
        >
          <div style={{ fontSize: 14, fontWeight: 600, color: INK, lineHeight: 1.3, display: "flex", alignItems: "center", gap: 6 }}>
            <Chevron open={expanded} color={BRIGHT} />
            <span style={isCancelled ? { color: MUTED } : undefined}>{p.curriculum ?? "Untitled"}</span>
            {isCancelled && (
              <span style={{ fontSize: 10, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.6, color: MUTED, background: "#f3f1ea", border: `1px solid ${RULE}`, borderRadius: 999, padding: "2px 8px" }}>
                Cancelled
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, color: MUTED, marginTop: 2, paddingLeft: 18 }}>{subtitle || "—"}</div>
        </button>

        <div style={{ textAlign: "right", minWidth: 180 }}>
          <div style={{ fontSize: 12, color: INK, lineHeight: 1.4 }}>
            <strong>{p.enrolled}</strong> enrolled
            {p.max_capacity ? <span style={{ color: MUTED }}> / {p.max_capacity} seats</span> : null}
          </div>
          <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 6, flexWrap: "wrap" }}>
            {/* See the camp row: only promise families when there are families. */}
            {isCancelled && p.enrolled > 0 && (
              <span style={{ fontSize: 11, color: MUTED, alignSelf: "center" }}>
                Class cancelled — open the roster to refund families.
              </span>
            )}
            {/* "Nobody was enrolled" is a claim about the PAST read off a count
                of the PRESENT, so a class everybody had been refunded out of
                said nobody had ever been in it - next to a button offering to
                write to those very people.

                AND THE REPLACEMENT DOES NOT SAY "EVERYBODY HAS LEFT" EITHER.
                `departed` is the server's cancelled audience, which on prod is
                74/108 unfinished checkouts that were cancelled without ever
                being paid or confirmed - people who submitted the form and
                walked away, not families who attended and left. Nothing stored
                separates the two: `cancelled_at` is set on both, there is no
                cancellation-reason column, and 65 of them have no payment trail
                at all. Rather than invent a classifier that would disagree with
                the server's audience, the sentence says only what is true of
                everyone in it - they registered, and nobody is in the class
                now. The composer then lists them individually before anything
                sends. */}
            {isCancelled && !(p.enrolled > 0) && p.departed > 0 && (
              <span style={{ fontSize: 11, color: MUTED, alignSelf: "center" }}>
                Class cancelled — nobody is enrolled now. You can still message everyone who registered.
              </span>
            )}
            {isCancelled && !(p.enrolled > 0) && !(p.departed > 0) && (
              <span style={{ fontSize: 11, color: MUTED, alignSelf: "center" }}>
                Class cancelled — nobody was enrolled.
              </span>
            )}
            {/* THE SAME ROW STATE ON A CLASS THAT IS STILL RUNNING. Every
                sentence above is gated on isCancelled, but canMessageProgram is
                not - so a running class whose families have all withdrawn
                rendered "0 enrolled" beside a Message families button with
                nothing saying who it would reach. That is the state Jessica hit
                on 2026-09-23 by crediting the only child in an open class, so it
                is the likeliest one, not an edge case. */}
            {!isCancelled && !(p.enrolled > 0) && p.departed > 0 && (
              <span style={{ fontSize: 11, color: MUTED, alignSelf: "center" }}>
                Nobody is enrolled now. You can still message everyone who registered.
              </span>
            )}
            {canEdit && !isCancelled && (
              <button type="button" onClick={onUpload} style={{ padding: "6px 12px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 6, fontSize: 12, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }}>
                Add / upload →
              </button>
            )}
            {p.enrolled > 0 && !isLean && !isCancelled && (
              <button type="button" onClick={onEmail} style={{ padding: "6px 12px", background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, fontSize: 12, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }} title="Send a branded PDF roster to this location's partner contacts">
                Email roster →
              </button>
            )}
            {canEdit && p.enrolled > 0 && !isCancelled && (
              <button type="button" onClick={() => setShowInvite(true)} style={{ padding: "6px 12px", background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, fontSize: 12, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }} title="Preview and send a portal sign-in invite to this program's families.">
                Invite families →
              </button>
            )}
            {/* THE ONE ENTRY POINT, and it is HERE because this is where Jessica
                went looking for it. It was first put on the per-class roster page
                behind "View / print", on the reasoning that you would realise you
                needed it while reading the roster - and she opened Class rosters,
                did not find it, and said so. The list is also where the sibling
                send already lives ("Email roster →", to the partner), so the two
                read as a pair. Removed from the class page rather than added
                here, so there is still one place to do this. */}
            {/* canMessageProgram, NOT enrolled > 0: a class everybody has left
                still has families to reach, and this is the only door to the
                composer that can reach them. */}
            {canEdit && canMessageProgram(p) && (
              <button type="button" onClick={onMessage} style={{ padding: "6px 12px", background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 6, fontSize: 12, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" }} title={p.enrolled > 0 ? "Write one message to this class's families. You see exactly who would get it before anything sends." : "Nobody is enrolled now. You can still message everyone who registered - you see exactly who would get it before anything sends."}>
                Message families →
              </button>
            )}
            {/* ?from tells the roster which door it was opened through, so its back
                link returns HERE instead of to Programs. The roster page validates
                it and falls back to Programs, which is where the Programs calendar's
                own link still lands. Jeff, 2026-09-15: going roster to roster meant
                Programs then Rosters again, every time. */}
            <Link to={`/admin/programs/${p.id}/roster?from=%2Fadmin%2Frosters`} style={{ padding: "6px 12px", background: "transparent", color: MUTED, border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 12, fontWeight: 600, textDecoration: "none" }} title="Open the printable roster">
              View / print →
            </Link>
          </div>
          {lastEmailedLabel && <div style={{ fontSize: 11, color: MUTED, marginTop: 4, textAlign: "right" }}>Last emailed {lastEmailedLabel}</div>}
          {showInvite && (
            <InviteFamiliesModal
              orgId={orgId}
              orgSlug={orgSlug}
              programId={p.id}
              onClose={() => setShowInvite(false)}
            />
          )}
        </div>
      </div>

      {expanded && (
        <>
          <RosterEditor
            target={{ column: "program_id", id: p.id }}
            orgId={orgId}
            onChanged={onChanged}
            refreshToken={p.refresh_token || 0}
            excludeCancelled
            canManage={canEdit}
            classLabel={rosterClassLabel({
              curriculum: p.curriculum,
              day_of_week: p.day_of_week,
              class_days: p.class_days,
              site: p.program_locations?.name,
            })}
          />
          {/* The waiting list belongs HERE, under the class an operator just expanded.
              It also renders on the per-class roster page, but that page is behind a
              "View / print" button and a list nobody opens is a list nobody acts on. */}
          <WaitlistForProgram programId={p.id} orgId={orgId} canEdit={canEdit} />
        </>
      )}
    </div>
  );
}

// Loads this program's waiting families and hands them to the shared list.
//
// Its own fetch rather than a prop from the section above: the section's query is a
// COUNT query (program_id/status/payment_status only) and widening it would pull parent
// contact details for every class in the term to render a section most rows never open.
// This runs only when a row is expanded.
function WaitlistForProgram({ programId, orgId, canEdit }) {
  const [rows, setRows] = useState([]);

  useEffect(() => {
    if (!programId) return;
    let alive = true;
    (async () => {
      const { data, error } = await supabase
        .from("registrations")
        .select(`
          id, waitlist_position, registered_at,
          student:students ( id, first_name, last_name, grade ),
          parent:parents ( first_name, last_name, email, phone )
        `)
        .eq("program_id", programId)
        .eq("status", WAITLIST_STATUS)
        .is("cancelled_at", null)
        .order("waitlist_position", { ascending: true });
      if (!alive) return;
      // A failed waitlist read must not break the roster above it. Log and show nothing.
      if (error) { console.warn("[Rosters] waitlist unavailable:", error.message); setRows([]); return; }
      setRows(data ?? []);
    })();
    return () => { alive = false; };
  }, [programId]);

  return (
    <WaitingList
      programId={programId}
      orgId={orgId}
      rows={rows}
      canEdit={canEdit}
      onChanged={setRows}
      compact
    />
  );
}
