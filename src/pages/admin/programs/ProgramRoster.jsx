// /admin/programs/:programId/roster
// Operator-facing roster for ONE afterschool program. Reads enrolled students
// from native registrations (no CSV import — that data already exists).
//
// Enrollment definition MATCHES ProgramsCalendar exactly so this list and the
// "X enrolled" count on /admin/programs agree: un-cancelled registrations where
// payment_status='paid' OR status='confirmed'. Pending/incomplete checkouts are
// NOT seats and are surfaced separately, not in the roster.
//
// Safety/PII: scoped to one program at a time (per-program route). RLS on
// registrations + students keeps everything org-scoped. No unbounded "all
// students" endpoint. Read-only view — no edits here.

import { useEffect, useMemo, useState } from "react";
import { Link, useParams, useOutletContext, useSearchParams } from "react-router-dom";
import { safeReturnPath } from "../../../lib/returnPath.js";
import { supabase } from "../../../lib/supabase.js";
import { dismissalSummary } from "../../../lib/dismissal.js";
import { ROSTER_PAIR_COLS, stayAllDayRole, markLiveHalves } from "../../../lib/stayAllDay.js";
import { ROSTER_ADDON_COLS, rosterAddons, rosterAddonText } from "../../../lib/campAddons.js";
import { roomDisplay } from "../../../lib/roomLabel.js";
import { sortRosterRows, isOnRoster } from "../../../lib/rosterOrder.js";
import { upcomingAbsences } from "../../../lib/absences.js";
import { formatDayLabel } from "../../../lib/programSchedule.js";
import { WAITLIST_STATUS } from "../../../lib/waitlistState.js";
import { usePermissions } from "../../../lib/permissions.js";
import WaitingList from "../../../components/WaitingList.jsx";
import EmailRosterModal from "../EmailRosterModal.jsx";
import InviteFamiliesModal from "../InviteFamiliesModal.jsx";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";   // indigo - primary actions (Figma)
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const CREAM = "#FBFBFB";
const PANEL = "#fff";
const RED = "#b53737";
const AMBER = "#a16207";
const OK_GREEN = "#3a7c3a";

function fmtDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso ?? "";
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    timeZone: "UTC", month: "short", day: "numeric", year: "numeric",
  });
}

function fmtTime(t) {
  if (!t) return "";
  if (/[ap]\s?m/i.test(t)) return t.toLowerCase().replace(/\s+/g, "");
  const [h, m] = t.split(":").map(Number);
  if (Number.isNaN(h)) return t;
  const hr12 = ((h + 11) % 12) + 1;
  const ampm = h >= 12 ? "pm" : "am";
  return m === 0 ? `${hr12}${ampm}` : `${hr12}:${String(m).padStart(2, "0")}${ampm}`;
}

// THE ONLY TWO DOORS into this page, each with the words its own link must say.
// One map, so a destination can never be rendered under another one's label.
// Anything not listed -- a hand-crafted ?from, or a link added later that forgets
// to register here -- falls back to Programs and is labelled Programs.
const BACK_DOORS = {
  "/admin/rosters": "← Back to rosters",
  "/admin/programs": "← Back to programs",
};
const DEFAULT_DOOR = "/admin/programs";

function gradeLabel(g) {
  if (g == null) return "";
  return g === 0 ? "K" : String(g);
}

// Translate the raw payment/status enums into plain English (no codes on screen).
function paymentPhrase(reg) {
  if (reg.payment_status === "paid") return "Paid";
  if (reg.status === "confirmed") return "On installments";
  return "Pending";
}

function studentName(s) {
  return `${s?.first_name ?? ""} ${s?.last_name ?? ""}`.trim() || "Unnamed";
}

function parentName(p) {
  const n = `${p?.first_name ?? ""} ${p?.last_name ?? ""}`.trim();
  return n || "";
}

// DISMISSAL_LABELS was the fourth copy of this map. It now comes from
// src/lib/dismissal.js, and the roster shows dismissalSummary() rather than the
// bare label so an aftercare answer carries the provider's name - "Aftercare"
// on its own does not tell whoever is dismissing the child where they go.
const contactFullName = (c) => `${c.first_name ?? ""} ${c.last_name ?? ""}`.trim();

// Click-to-call phone number.
function Tel({ phone }) {
  if (!phone) return null;
  return <a href={`tel:${phone.replace(/[^0-9+]/g, "")}`} style={{ color: BRIGHT, textDecoration: "underline" }}>{phone}</a>;
}

export default function ProgramRoster() {
  const { org } = useOutletContext();
  const perm = usePermissions();
  const { programId } = useParams();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [program, setProgram] = useState(null);
  const [rows, setRows] = useState([]); // all un-cancelled regs (enrolled + pending)
  // Waiting families, in line order. Loaded SEPARATELY from `rows` on purpose: rows is
  // the roster, and the roster query now excludes waitlist rows precisely so a waiting
  // child cannot be mistaken for an enrolled one. Keeping them in a different piece of
  // state means no downstream consumer (the CSV, the roster email, the counts) can pick
  // them up by accident.
  const [waitlist, setWaitlist] = useState([]);
  const [contactsByStudent, setContactsByStudent] = useState({}); // { [student_id]: [student_contacts] }
  const [absencesByReg, setAbsencesByReg] = useState({}); // { [registration_id]: "Mon, Dec 21; ..." }

  useEffect(() => {
    if (!org?.id || !programId) return;
    let mounted = true;
    (async () => {
      setLoading(true);
      setError("");
      try {
        // Load the program, scoped to the caller's org. A :programId from
        // another org returns nothing here (and RLS would block the roster
        // rows anyway) → "not found".
        const { data: prog, error: pErr } = await supabase
          .from("programs")
          .select(`
            id, curriculum, term, day_of_week, class_days, start_time, end_time, room,
            instructor_name, max_capacity, status, program_location_id,
            first_session_date, session_count,
            program_locations ( name, district, room_number )
          `)
          .eq("id", programId)
          .eq("organization_id", org.id)
          .maybeSingle();
        if (pErr) throw pErr;
        if (!prog) {
          if (mounted) { setError("notfound"); setLoading(false); }
          return;
        }

        // Roster rows: un-cancelled registrations for this program, joined to
        // the student (safety fields) and the parent (contact). Mirror of the
        // camp RosterEditor join + the Dashboard parent join (with email/phone).
        const { data: regRows, error: rErr } = await supabase
          .from("registrations")
          .select(`
            id, status, payment_status, ach_payment_state, authorized_pickup_contacts, custom_field_values,
            photo_release_consent, photo_release_consent_at, registered_at, ${ROSTER_PAIR_COLS}, ${ROSTER_ADDON_COLS},
            student:students (
              id, first_name, last_name, grade, pronouns, birthdate,
              allergies, dietary_restrictions, medical_notes, medical_conditions,
              epipen_required, medications_at_program,
              emergency_contact_name, emergency_contact_phone,
              special_needs_accommodations, homeroom_teacher, dismissal_method,
              aftercare_provider
            ),
            parent:parents ( first_name, last_name, email, phone )
          `)
          .eq("program_id", programId)
          .is("cancelled_at", null)
          // A waiting child is not on the roster. Without this they appear as an
          // enrolled student, complete with allergy and pickup fields nobody collected.
          .neq("status", WAITLIST_STATUS)
          .order("registered_at", { ascending: true });
        if (rErr) throw rErr;

        // Structured contacts (guardians / authorized pickup / do-not-release).
        // do_not_release rows are RLS-gated to org editors, so view-only users
        // simply don't receive them — no client-side gate needed.
        const contactMap = {};
        const sids = [...new Set((regRows ?? []).map((r) => r.student?.id).filter(Boolean))];
        if (sids.length) {
          const { data: contacts } = await supabase
            .from("student_contacts")
            .select("id, student_id, role, first_name, last_name, phone, email, sort_order")
            .in("student_id", sids)
            .order("sort_order", { ascending: true });
          for (const c of contacts ?? []) (contactMap[c.student_id] ||= []).push(c);
        }

        // Stay All Day: which halves still have a live other half.
        const markedRows = await markLiveHalves(supabase, regRows ?? []);
        const absences = await upcomingAbsences(supabase, "program_id", programId);

        if (mounted) {
          setProgram(prog);
          setRows(markedRows);
          setAbsencesByReg(absences);

          // Waiting families, in line order. Only the light fields exist for these:
          // a waitlist join collects child name + grade and parent contact, and NOT
          // allergies, pickup or dismissal answers. So this select deliberately asks
          // for nothing more - requesting the safety columns would render a row of
          // reassuring blanks for data nobody has ever been asked for.
          const { data: wlRows, error: wlErr } = await supabase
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
          // A failed waitlist read must not blank the roster: the enrolled list is the
          // load-bearing half of this page. Log it and show no waitlist section.
          if (wlErr) console.warn("[ProgramRoster] waitlist unavailable:", wlErr.message);
          if (mounted) setWaitlist(wlErr ? [] : (wlRows ?? []));
          setContactsByStudent(contactMap);
        }
      } catch (e) {
        if (mounted) setError(e.message ?? String(e));
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => { mounted = false; };
  }, [org?.id, programId]);

  // Partition into enrolled (seats) vs pending — exactly like ProgramsCalendar.
  const { enrolled, pendingCount } = useMemo(() => {
    const enr = [];
    let pend = 0;
    for (const r of rows) {
      // This screen already had the rule right; it just had its own copy of it.
      // Now the one definition, so it cannot drift from the list and the portal.
      if (isOnRoster(r)) enr.push(r);
      // PENDING MEANS A CHECKOUT IN FLIGHT, NOT "ANYTHING ELSE". The else-branch
      // used to sweep up cancelled rows too and label them "pending checkouts":
      // the query filters cancelled_at IS NULL but not status='cancelled', and
      // prod carries 5 rows with the status and no timestamp. An operator
      // chasing "+3 pending checkouts" would find fewer than three, or none.
      // Same proxy-predicate mistake as the one caught in Rosters.jsx - the
      // condition has to mean what the label claims, not merely correlate.
      //
      // Only the STATUS is tested, deliberately: the query above already filters
      // cancelled_at IS NULL, and cancelled_at is not in its .select(), so
      // reading it here would test undefined and pass for every row - a check
      // that looks like a guard and is not one.
      else if (r.status !== "cancelled") pend += 1;
    }
    // Alphabetical by FIRST name. This was "by last, then first — print/sign-in
    // friendly" until 2026-09-01; Jeff asked for first name across every roster
    // and Jessica agreed, because an instructor reading this in a hallway knows
    // the children by first name. The comparator is shared with the four other
    // roster surfaces now (src/lib/rosterOrder.js) — it used to be written out
    // here and again, verbatim, in the roster email.
    return { enrolled: sortRosterRows(enr), pendingCount: pend };
  }, [rows]);

  function downloadCsv() {
    // Format a student's structured contacts of a role as "Name (phone); Name…"
    const contactsFor = (sid, role) =>
      (contactsByStudent[sid] || [])
        .filter((c) => c.role === role)
        .map((c) => contactFullName(c) + (c.phone ? ` (${c.phone})` : ""))
        .join("; ");
    const headers = [
      "Student", "Grade", "Allergies", "EpiPen", "Medical conditions",
      "Medical notes", "Dietary", "Medications", "Accommodations",
      "Parent", "Parent email", "Parent phone", "Second guardian",
      "Emergency contact", "Emergency phone", "Dismissal", "Authorized pickup",
      "Do not release", "Photo release", "Homeroom", "Payment", "Early drop-off / late pickup",
    ];
    const lines = enrolled.map((r) => {
      const s = r.student ?? {};
      const sid = s.id;
      return [
        studentName(s),
        gradeLabel(s.grade),
        s.allergies ?? "",
        s.epipen_required ? "YES" : "",
        s.medical_conditions ?? "",
        s.medical_notes ?? "",
        s.dietary_restrictions ?? "",
        s.medications_at_program ?? "",
        s.special_needs_accommodations ?? "",
        parentName(r.parent),
        r.parent?.email ?? "",
        r.parent?.phone ?? "",
        contactsFor(sid, "guardian"),
        s.emergency_contact_name ?? "",
        s.emergency_contact_phone ?? "",
        // Same rule as the card: a Stay All Day child stays for the afternoon.
        stayAllDayRole(r)?.dismissal || dismissalSummary(s) || "",
        contactsFor(sid, "authorized_pickup") || (r.authorized_pickup_contacts ?? ""),
        contactsFor(sid, "do_not_release"),
        r.photo_release_consent ? "OK" : "No",
        s.homeroom_teacher ?? "",
        paymentPhrase(r),
        rosterAddonText(r),
      ].map(csvCell).join(",");
    });
    const csv = [headers.map(csvCell).join(","), ...lines].join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safe = (program?.curriculum ?? "program").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    a.href = url;
    a.download = `roster-${safe}-${program?.term ?? ""}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // Rosters go to the PARTNER (school/venue logistics) — never to families.
  const [emailing, setEmailing] = useState(false);

  // Invite this program's families into the parent portal (preview-then-send modal).
  const [showInvite, setShowInvite] = useState(false);

  // WHERE "BACK" GOES. This page has two front doors -- Rosters (/admin/rosters)
  // and the Programs calendar -- and the link used to be hardcoded to Programs for
  // both. Jeff, 2026-09-15: "the only option to go back takes you back to programs
  // then I have to click rosters again... I've never needed to go from a class
  // roster back to all programs." Working a site roster meant paying that detour
  // on every class.
  //
  // The door is carried in the URL rather than in router state on purpose: this is
  // the PRINTABLE roster, so it gets refreshed, printed and bookmarked, and router
  // state does not survive any of those -- the back link would silently revert to
  // Programs exactly for the person who stayed on the page longest.
  //
  // WHAT ACTUALLY CLOSES THE REDIRECT is the BACK_DOORS allowlist below: ?from is
  // compared for exact membership, so "https://evil.example" is not a door and
  // never becomes one. safeReturnPath is kept in front of it as belt and braces --
  // it costs one line, and if anyone later loosens the exact match to a prefix or
  // a startsWith, the guard is already in the path rather than needing to be
  // remembered. Do not read it as the thing doing the work.
  const [searchParams] = useSearchParams();
  // Destination and label come from ONE map, so they cannot disagree. The first
  // version of this computed them as two separate expressions -- an allow-anything
  // path plus a startsWith on "rosters" -- and /code-review caught that
  // ?from=/admin/finances rendered "Back to programs" pointing at Finances: a link
  // that says one destination and delivers another, which is the defect this whole
  // change exists to remove, reintroduced by the fix for it.
  const requested = safeReturnPath(searchParams.get("from"), DEFAULT_DOOR);
  const backTo = Object.prototype.hasOwnProperty.call(BACK_DOORS, requested) ? requested : DEFAULT_DOOR;
  const backLabel = BACK_DOORS[backTo];

  // ---- Render ----

  if (loading) {
    return <div style={{ padding: 40, color: MUTED, textAlign: "center" }}>Loading roster…</div>;
  }
  if (error === "notfound") {
    return (
      <div style={{ padding: 40 }}>
        <Link to={backTo} style={backLink}>{backLabel}</Link>
        <div style={{ marginTop: 16, color: MUTED }}>That program isn't in your account.</div>
      </div>
    );
  }
  if (error) {
    return (
      <div style={{ padding: 40 }}>
        <Link to={backTo} style={backLink}>{backLabel}</Link>
        <div style={{ marginTop: 16, color: RED }}>Couldn't load the roster: {error}</div>
      </div>
    );
  }

  const loc = program?.program_locations;
  const meta = [
    loc?.name,
    // THROUGH THE SHARED RULE, because a camp's day_of_week holds only its FIRST
    // day: pluralising it here called a Monday-to-Wednesday camp "Mondays" at the
    // top of its own roster. formatDayLabel reads class_days when they are set
    // ("Mon-Wed") and falls back to this pluralised weekday for a class. This was
    // the fourth place the rule was spelled out by hand.
    formatDayLabel(program),
    (program?.start_time || program?.end_time)
      ? `${fmtTime(program.start_time)}${program.end_time ? `–${fmtTime(program.end_time)}` : ""}`
      : null,
    // Through the shared rule, so this header, the instructor portal, the roster
    // email and the sub email cannot disagree. It also gains the SITE fallback it
    // never had: a class carrying only program_locations.room_number showed no
    // room here at all, which is 4 of the 32 open FA26 classes.
    roomDisplay(program?.room, loc?.room_number),
  ].filter(Boolean).join(" · ");

  return (
    <div style={{ maxWidth: 880, margin: "0 auto" }}>
      <div className="roster-noprint">
        <Link to={backTo} style={backLink}>{backLabel}</Link>
      </div>

      {/* Header */}
      <div style={{ marginTop: 12, display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 16, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, color: PURPLE, fontSize: 24, fontWeight: 700 }}>
            {program?.curriculum ?? "Program"} <span style={{ color: MUTED, fontWeight: 500, fontSize: 16 }}>roster</span>
          </h1>
          <div style={{ color: MUTED, fontSize: 13, marginTop: 4 }}>{meta || "—"}</div>
          <div style={{ color: INK, fontSize: 14, marginTop: 8 }}>
            <strong>{enrolled.length}</strong> enrolled
            {program?.max_capacity ? <span style={{ color: MUTED }}> / {program.max_capacity} seats</span> : null}
            {program?.instructor_name ? <span style={{ color: MUTED }}> · Instructor: {program.instructor_name}</span> : null}
            {/* "unfinished registration", not "pending checkout": the programs
                page this screen is reached from now uses that phrase for the same
                number, and one number read on two screens should not carry two
                nouns. "Checkout" was the wrong half to keep - this bucket also
                holds an imported child blocked on photo release, who has no Stripe
                session to go looking for. */}
            {pendingCount > 0 && (
              <span style={{ color: MUTED, marginLeft: 8 }}>(+{pendingCount} unfinished registration{pendingCount === 1 ? "" : "s"}, not counted)</span>
            )}
          </div>
        </div>
        <div className="roster-noprint" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" onClick={downloadCsv} disabled={enrolled.length === 0} style={primaryBtn(enrolled.length === 0)}>
            Download CSV
          </button>
          <button type="button" onClick={() => window.print()} disabled={enrolled.length === 0} style={ghostBtn(enrolled.length === 0)}>
            Print
          </button>
          <button type="button" onClick={() => setEmailing(true)} disabled={enrolled.length === 0} style={ghostBtn(enrolled.length === 0)} title="Email a branded PDF roster to this location's partner / logistics contacts">
            Email roster to partner
          </button>
          <button type="button" onClick={() => setShowInvite(true)} disabled={enrolled.length === 0} style={ghostBtn(enrolled.length === 0)} title="Preview and send a portal sign-in invite to this program's families.">
            Invite families to portal
          </button>
        </div>
      </div>

      {/* Roster */}
      <div style={{ marginTop: 18 }}>
        {enrolled.length === 0 ? (
          <div style={emptyState}>No one's enrolled yet. As families register, they'll show up here.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {enrolled.map((r) => <StudentCard key={r.id} reg={r} absences={absencesByReg[r.id]} contacts={contactsByStudent[r.student?.id] || []} />)}
          </div>
        )}
      </div>

      {emailing && program && (
        <EmailRosterModal
          orgId={org?.id}
          target={{
            kind: "program",
            id: program.id,
            locationId: program.program_location_id,
            title: program.curriculum,
            subtitle: meta,
            functionName: "email-program-roster",
            bodyKey: "program_id",
          }}
          onClose={() => setEmailing(false)}
        />
      )}

      {/* WAITING FAMILIES.
          Deliberately BELOW the roster and visually quieter than it. These children do
          not have a place, and the roster is what an operator prints, hands to an
          instructor and counts heads against. A waiting child appearing with equal
          weight is how one ends up on a sign-in sheet.

          The markup and the Remove action live in components/WaitingList.jsx, because
          the expanded row on Class rosters shows the same list and the two navs render
          different components. One copy, two mounts. */}
      <WaitingList
        programId={programId}
        orgId={org?.id}
        rows={waitlist}
        canEdit={perm.canEdit}
        onChanged={setWaitlist}
      />

      {showInvite && program && (
        <InviteFamiliesModal
          orgId={org.id}
          orgSlug={org.slug}
          programId={programId}
          onClose={() => setShowInvite(false)}
        />
      )}

    </div>
  );
}

function StudentCard({ reg, absences, contacts = [] }) {
  const s = reg.student ?? {};
  const guardians = contacts.filter((c) => c.role === "guardian");
  const pickups = contacts.filter((c) => c.role === "authorized_pickup");
  const doNotRelease = contacts.filter((c) => c.role === "do_not_release");
  const hasAllergy = (s.allergies ?? "").trim().length > 0;
  // READS medical_notes, not medical_conditions. The two were redundant and the
  // conditions column was retired on 2026-08-31 (Jessica: "we don't need medical
  // conditions and medical notes. they're redundant") - its 6 rows, real ones
  // like "Autism" and "Fractured wrist - limit sports ~6 weeks", were folded into
  // medical_notes, which is the field REGISTRATION actually asks.
  //
  // Repointing this is not cosmetic: medical_notes used to be a SECONDARY fact
  // here, shown but never red-flagged. Folding without this line would have
  // stripped the red panel off exactly those 6 children. It now also promotes
  // the notes that were already there, which is the same information an
  // instructor should have been seeing prominently all along.
  const hasMedCond = (s.medical_notes ?? "").trim().length > 0;
  const flagged = hasAllergy || s.epipen_required || hasMedCond;
  // Half of a Stay All Day booking (src/lib/stayAllDay.js).
  const sad = stayAllDayRole(reg);

  // Secondary safety facts (shown but not red-flagged).
  const secondary = [
    s.dietary_restrictions && { label: "Dietary", value: s.dietary_restrictions },
    s.medications_at_program && { label: "Medications", value: s.medications_at_program },
    // medical_notes moved UP into the red panel above - listing it here too
    // would print the same sentence twice on one card.
    s.special_needs_accommodations && { label: "Accommodations", value: s.special_needs_accommodations },
  ].filter(Boolean);

  return (
    <div style={{
      background: PANEL,
      border: `1px solid ${RULE}`,
      borderLeft: flagged ? `4px solid ${RED}` : `4px solid ${RULE}`,
      borderRadius: 8,
      padding: "12px 16px",
    }}>
      {/* Name row */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: INK }}>
          {studentName(s)}
          {s.grade != null && <span style={{ color: MUTED, fontWeight: 500, fontSize: 13, marginLeft: 8 }}>Grade {gradeLabel(s.grade)}</span>}
          {s.pronouns && <span style={{ color: MUTED, fontWeight: 400, fontSize: 12, marginLeft: 8 }}>({s.pronouns})</span>}
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          {sad && <Badge color="#9a3412">{sad.badge}</Badge>}
          {rosterAddons(reg).map((a) => (
            <Badge key={a.kind} color={a.pending ? MUTED : "#1d4ed8"}>{a.badge}{a.pending ? " (not confirmed yet)" : ""}</Badge>
          ))}
          {s.epipen_required && <Badge color={RED}>EpiPen</Badge>}
          <Badge color={reg.photo_release_consent ? OK_GREEN : MUTED}>
            {reg.photo_release_consent ? "Photo OK" : "No photo"}
          </Badge>
          <span style={{ fontSize: 12, color: MUTED }}>{paymentPhrase(reg)}</span>
        </div>
      </div>

      {/* Safety flags — prominent */}
      {flagged && (
        <div style={{
          marginTop: 8, padding: "8px 12px",
          background: `${RED}10`, border: `1px solid ${RED}40`, borderRadius: 6,
          fontSize: 13, color: INK, lineHeight: 1.5,
        }}>
          {hasAllergy && <div><strong style={{ color: RED }}>Allergies:</strong> {s.allergies}</div>}
          {s.epipen_required && <div><strong style={{ color: RED }}>EpiPen required.</strong></div>}
          {hasMedCond && <div><strong style={{ color: RED }}>Medical:</strong> {s.medical_notes}</div>}
        </div>
      )}

      {/* Secondary safety facts */}
      {secondary.length > 0 && (
        <div style={{ marginTop: 6, fontSize: 12.5, color: INK, lineHeight: 1.5 }}>
          {secondary.map((f, i) => (
            <span key={f.label}>
              {i > 0 ? " · " : ""}
              <span style={{ color: MUTED, fontWeight: 600 }}>{f.label}:</span> {f.value}
            </span>
          ))}
        </div>
      )}

      {absences && (
        <div style={{ marginTop: 6, fontSize: 12.5, color: "#9a3412" }}><strong>Parent says out:</strong> {absences}</div>
      )}

      {/* Contact + safety logistics */}
      <div style={{ marginTop: 8, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "4px 18px", fontSize: 12.5, color: INK }}>
        <Field label="Parent">
          {parentName(reg.parent) || <Muted>—</Muted>}
          {reg.parent?.email && <div style={{ color: MUTED }}>{reg.parent.email}</div>}
          {reg.parent?.phone && <div><Tel phone={reg.parent.phone} /></div>}
        </Field>
        {guardians.length > 0 && (
          <Field label={guardians.length > 1 ? "Guardians" : "Second guardian"}>
            {guardians.map((g) => (
              <div key={g.id}>{contactFullName(g)}{g.phone && <> · <Tel phone={g.phone} /></>}</div>
            ))}
          </Field>
        )}
        <Field label="Emergency contact">
          {s.emergency_contact_name
            ? <>{s.emergency_contact_name}{s.emergency_contact_phone ? <div><Tel phone={s.emergency_contact_phone} /></div> : null}</>
            : <Muted>none on file</Muted>}
        </Field>
        {sad?.arrival && <Field label="Arrival">{sad.arrival}</Field>}
        {/* A Stay All Day child does not go home after the morning camp. */}
        {sad?.dismissal ? (
          <Field label="Dismissal">{sad.dismissal}</Field>
        ) : s.dismissal_method && (
          <Field label="Dismissal">{dismissalSummary(s)}</Field>
        )}
        <Field label="Authorized pickup">
          {pickups.length > 0
            ? pickups.map((c) => (
                <div key={c.id}>{contactFullName(c)}{c.phone && <> · <Tel phone={c.phone} /></>}</div>
              ))
            : reg.authorized_pickup_contacts || <Muted>parent only</Muted>}
        </Field>
        {s.homeroom_teacher && (
          <Field label="Homeroom">{s.homeroom_teacher}</Field>
        )}
      </div>

      {doNotRelease.length > 0 && (
        <div style={{ marginTop: 8, padding: "8px 12px", background: `${RED}10`, border: `1px solid ${RED}40`, borderRadius: 6, fontSize: 13, color: INK }}>
          <strong style={{ color: RED }}>Do NOT release to:</strong>{" "}
          {doNotRelease.map((c) => contactFullName(c)).filter(Boolean).join("; ")}
        </div>
      )}
    </div>
  );
}

function Field({ label, children }) {
  return (
    <div>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: MUTED, textTransform: "uppercase", letterSpacing: 0.5 }}>{label}</div>
      <div style={{ marginTop: 1 }}>{children}</div>
    </div>
  );
}

function Muted({ children }) {
  return <span style={{ color: MUTED, fontStyle: "italic" }}>{children}</span>;
}

function Badge({ color, children }) {
  return (
    <span style={{
      fontSize: 10, fontWeight: 700, color,
      background: `${color}1A`, border: `1px solid ${color}55`,
      padding: "2px 8px", borderRadius: 999,
      textTransform: "uppercase", letterSpacing: 0.5,
    }}>
      {children}
    </span>
  );
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const backLink = {
  background: "none", border: "none", color: MUTED,
  fontSize: 14, cursor: "pointer", padding: 0, textDecoration: "none",
};

function primaryBtn(disabled) {
  return {
    padding: "8px 14px", background: BRIGHT, color: "#fff", border: "none",
    borderRadius: 8, fontSize: 13, fontWeight: 600, fontFamily: "inherit",
    cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
  };
}
function ghostBtn(disabled) {
  return {
    padding: "8px 14px", background: "#fff", color: BRIGHT,
    border: `1.5px solid ${BRIGHT}`, borderRadius: 8, fontSize: 13, fontWeight: 600,
    fontFamily: "inherit", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1,
  };
}

const emptyState = {
  background: PANEL, border: `1px dashed ${RULE}`, borderRadius: 8,
  padding: 28, textAlign: "center", color: MUTED, fontSize: 14,
};
