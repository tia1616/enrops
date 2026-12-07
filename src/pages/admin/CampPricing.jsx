// /admin/camp-pricing — Money > Camp pricing tab.
//
// Camp prices that go up by date (price schedules, 20261201a), the rule that
// puts new camps on a schedule automatically (20261202t), and the Stay All Day
// weeks the database finds (20261202a). Split out of Discounts (Jessica 12/2):
// these are a camp's PRICE, not a discount, and Discounts was getting long.
//
// Money surface: owner/admin only (AdminLayout's viewMoney gate; price_schedules
// and program_pairs writes are can_edit_org in RLS). Hidden for registration-only
// operators, the same tier gate Discounts used for these sections. Multi-tenant:
// everything scoped by org from useOutletContext; no hardcoded tenant.

import { useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { supabase } from "../../lib/supabase.js";
import { usePermissions } from "../../lib/permissions.js";
import { useAdminNarrow } from "../../lib/adminViewport.js";
import { isCampProgram } from "../../lib/programSchedule.js";
import { isOnRoster } from "../../lib/rosterOrder.js";
import { formatTermLabel } from "../../lib/terms.js";
import {
  scheduleStepsProblem, describeScheduleSteps, describeStayAllDaySteps,
  autoRuleMatches, CAMP_LENGTH_LABELS, scheduleStartsTooLateProblem,
} from "../../lib/priceSchedule.js";
import { PUBLISH_GATE_SQLSTATE } from "../../lib/publishGate.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const PANEL = "#fff";
const GREEN_BG = "#f0fdf4";
const GREEN_INK = "#166534";

const centsToDollars = (c) =>
  c == null ? "" : Number.isInteger(c / 100) ? String(c / 100) : (c / 100).toFixed(2);
const fmtDate = (d) =>
  new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

const prettyTerm = (t) => (t ? formatTermLabel(t) : "Other");
// Calendar order: Winter(Jan) < Spring(Mar) < Summer(Jun) < Fall(Sep); unknown last.
const SEASON_MONTH = { WI: 0, SP: 1, SU: 2, FA: 3 };
function termSortKey(t) {
  const m = /^([A-Za-z]{2})(\d{2})$/.exec((t || "").trim());
  if (!m || SEASON_MONTH[m[1].toUpperCase()] == null) return Number.MAX_SAFE_INTEGER;
  return Number(m[2]) * 100 + SEASON_MONTH[m[1].toUpperCase()];
}

// The program columns this page reads, in ONE place: class_days/status/dates/
// times/site and price_schedule_id for the schedules and the Stay All Day weeks.
const CAMP_PRICING_PROGRAM_COLS =
  "id, curriculum, term, price_cents, early_bird_price_cents, early_bird_deadline, class_days, status, first_session_date, end_date, start_time, end_time, program_location_id, price_schedule_id, program_locations(name)";

export default function CampPricing() {
  const { org } = useOutletContext();
  const narrow = useAdminNarrow();
  const isLean = org?.instructor_pay_model === "enrops_platform";
  const perm = usePermissions();
  const [programs, setPrograms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");

  const flash = (m) => { setToast(m); setTimeout(() => setToast(""), 3000); };

  async function reloadPrograms(message) {
    const { data, error: e } = await supabase.from("programs").select(CAMP_PRICING_PROGRAM_COLS)
      .eq("organization_id", org.id).order("term");
    if (e) setError("Couldn't load your camps.");
    else { setError(""); setPrograms(data ?? []); }
    if (message) flash(message);
  }

  useEffect(() => {
    if (!org?.id) return;
    (async () => { setLoading(true); await reloadPrograms(); setLoading(false); })();
  }, [org?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!perm.canViewMoney || isLean) {
    return (
      <div style={{ maxWidth: 760 }}>
        <div style={{ padding: 20, background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12, color: MUTED, fontSize: 14 }}>
          Camp pricing isn't available for your account.
        </div>
      </div>
    );
  }
  if (loading) return <div style={{ padding: 40, color: MUTED, textAlign: "center" }}>Loading…</div>;

  return (
    <div style={{ maxWidth: 900 }}>
      <h1 style={{ margin: "0 0 4px", color: PURPLE, fontSize: 28, fontWeight: 700 }}>Camp pricing</h1>
      <p style={{ margin: "0 0 20px", color: MUTED, fontSize: 14 }}>
        Camp prices that go up on dates you choose, and Stay All Day for families who book a morning and an afternoon camp.
      </p>
      {error && <div style={{ marginBottom: 16, padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, color: "#991b1b", fontSize: 13 }}>{error}</div>}
      {toast && <div style={{ marginBottom: 16, padding: "10px 12px", background: GREEN_BG, border: "1px solid #bbf7d0", borderRadius: 8, color: GREEN_INK, fontSize: 13 }}>{toast}</div>}

      <CampPriceSchedules org={org} programs={programs} narrow={narrow} onSaved={reloadPrograms} />
      <StayAllDayPairs org={org} programs={programs} narrow={narrow} onSaved={reloadPrograms} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stay All Day weeks (migration 20261202a; camp model "Stay All Day at AM + PM
// sites"). Nothing to match or price here (Jessica 12/2): the database FINDS
// every morning + afternoon camp at one site on the same days with a lunch gap
// (sync_program_pairs), and the price is the Stay All Day column of the morning
// camp's price schedule above. This lists what was found, says plainly why a
// week isn't offered, and has one switch per week.
// ---------------------------------------------------------------------------
function StayAllDayPairs({ org, programs, narrow, onSaved }) {
  const [pairs, setPairs] = useState([]);
  const [schedules, setSchedules] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(null); // pair id being switched
  // { pairId: kids booked }, or null when the count couldn't be read (shown as
  // nothing rather than a confident 0).
  const [booked, setBooked] = useState({});
  const [err, setErr] = useState("");

  async function load() {
    const [{ data: p, error: pe }, { data: s }] = await Promise.all([
      supabase.from("program_pairs").select("id, am_program_id, pm_program_id, enabled, problem").eq("organization_id", org.id),
      supabase.from("price_schedules").select("id, name, steps").eq("organization_id", org.id).order("name"),
    ]);
    if (pe) setErr("Couldn't load your Stay All Day weeks.");
    setPairs(p ?? []);
    setSchedules(s ?? []);
    // KIDS BOOKED per week (the camp model's check-ins ask for "the Stay All
    // Day count"): distinct children with a live place (the roster rule,
    // isOnRoster; cancelled and waitlist out) in BOTH halves. A child whose
    // other half was cancelled is no longer staying all day.
    const ids = (p ?? []).map((x) => x.id);
    if (ids.length) {
      const { data: regs, error: re } = await supabase.from("registrations")
        .select("program_pair_id, program_id, student_id, status, payment_status, ach_payment_state, cancelled_at")
        .in("program_pair_id", ids);
      if (!re) {
        const halves = {}; // "pair|student" -> Set of program ids live
        for (const r of regs ?? []) {
          if (r.cancelled_at || r.status === "cancelled" || r.status === "waitlist" || !isOnRoster(r)) continue;
          (halves[`${r.program_pair_id}|${r.student_id}`] ||= new Set()).add(r.program_id);
        }
        const kids = {};
        for (const pair of p ?? []) {
          kids[pair.id] = 0;
          for (const [key, progs] of Object.entries(halves)) {
            if (key.startsWith(`${pair.id}|`) && progs.has(pair.am_program_id) && progs.has(pair.pm_program_id)) kids[pair.id] += 1;
          }
        }
        setBooked(kids);
      } else {
        setBooked(null);
      }
    }
    setLoaded(true);
  }
  // Re-read when the programs change too: a camp edit can find or drop a pair.
  useEffect(() => { if (org?.id) load(); }, [org?.id, programs]); // eslint-disable-line react-hooks/exhaustive-deps

  const byId = useMemo(() => new Map(programs.map((p) => [p.id, p])), [programs]);
  const campLabel = (p) => p
    ? `${p.program_locations?.name ? `${p.program_locations.name} · ` : ""}${p.first_session_date ? fmtDate(p.first_session_date) : ""}`
    : "(a camp that no longer exists)";

  // Where the week's price comes from, or why it isn't offered.
  function priceFor(pair) {
    // Kept only because families booked it (or you switched it off); the
    // database says why it no longer qualifies.
    if (pair.problem) return { offered: false, text: `Not offered: ${pair.problem}` };
    const am = byId.get(pair.am_program_id);
    const sched = am?.price_schedule_id ? schedules.find((s) => s.id === am.price_schedule_id) : null;
    if (!sched) return { offered: false, text: "Not offered: the morning camp isn't on a price schedule." };
    const sad = describeStayAllDaySteps(sched.steps);
    if (!sad) return { offered: false, text: `Not offered: add a Stay All Day price to "${sched.name}" above.` };
    return { offered: true, text: `${sad} (from "${sched.name}")` };
  }

  async function setEnabled(pair, enabled) {
    setBusy(pair.id);
    const { error } = await supabase.from("program_pairs").update({ enabled })
      .eq("id", pair.id).eq("organization_id", org.id);
    setBusy(null);
    if (error) { setErr("Couldn't change that week."); return; }
    await load();
    await onSaved(enabled ? "Stay All Day is on for that week." : "Stay All Day is off for that week. Families who booked it keep their booking.");
  }

  const sorted = [...pairs].sort((a, b) =>
    String(byId.get(a.am_program_id)?.first_session_date ?? "").localeCompare(String(byId.get(b.am_program_id)?.first_session_date ?? "")));

  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ fontSize: 18, fontWeight: 700, color: PURPLE, marginBottom: 4 }}>Stay All Day</div>
      <p style={{ fontSize: 13, color: MUTED, margin: "0 0 12px" }}>
        Where a site runs a morning and an afternoon camp the same week, families can book both plus a
        supervised lunch at one price. We find these weeks for you. The price is the Stay All Day price on
        the morning camp's price schedule. Each child takes a seat in both camps.
      </p>
      {err && <div style={{ marginBottom: 12, color: "#991b1b", fontSize: 13 }}>{err}</div>}

      {!loaded ? (
        <div style={{ fontSize: 13, color: MUTED }}>Loading…</div>
      ) : sorted.length === 0 ? (
        <div style={{ padding: 20, background: PANEL, border: `1px dashed ${RULE}`, borderRadius: 12, color: MUTED, fontSize: 14 }}>
          No Stay All Day weeks yet. They appear here when a site has a morning camp and an afternoon camp
          on the same days, at least 30 minutes apart for lunch.
        </div>
      ) : (
        <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12, overflow: "hidden" }}>
          {sorted.map((pair, i) => {
            const am = byId.get(pair.am_program_id);
            const pm = byId.get(pair.pm_program_id);
            const price = priceFor(pair);
            return (
              <div key={pair.id} style={{ display: "grid", gridTemplateColumns: narrow ? "1fr" : "1fr auto", gap: 8, alignItems: "center", padding: "12px 16px", borderTop: i ? `1px solid ${RULE}` : "none", opacity: pair.enabled ? 1 : 0.6 }}>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: INK }}>{campLabel(am)}</div>
                  <div style={{ fontSize: 13, color: INK }}>
                    {am?.curriculum ?? "(a camp that no longer exists)"}{am?.start_time ? ` (${am.start_time}-${am.end_time ?? ""})` : ""}
                    {" + lunch + "}
                    {pm?.curriculum ?? "(a camp that no longer exists)"}{pm?.start_time ? ` (${pm.start_time}-${pm.end_time ?? ""})` : ""}
                  </div>
                  <div style={{ fontSize: 12, color: price.offered ? MUTED : "#92400e" }}>{price.text}</div>
                  {booked && (
                    <div style={{ fontSize: 12, fontWeight: 600, color: INK }}>
                      {(booked[pair.id] ?? 0) === 1 ? "1 child booked" : `${booked[pair.id] ?? 0} children booked`}
                    </div>
                  )}
                </div>
                <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, color: INK, whiteSpace: "nowrap" }}>
                  <input type="checkbox" checked={pair.enabled} disabled={busy === pair.id}
                    onChange={(e) => setEnabled(pair, e.target.checked)} />
                  Offer Stay All Day
                </label>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Camp price schedules (migration 20261201a; Summer 2027 Camp Model "Prices").
// A named list of dated price steps - $250 through Feb 21, $265 through Apr 15,
// then $275 - assigned to the camps it prices. The database moves each camp onto
// the right step (programs_follow_price_schedule + the nightly roll), so checkout,
// the catalog and emails read the price exactly as they always have. This screen
// only writes the schedule and which camps follow it.
// ---------------------------------------------------------------------------
// sadDollars: the step's Stay All Day price (20261202a), used only when the
// schedule's "Stay All Day price" box is ticked.
const blankStep = () => ({ dollars: "", ends_on: "", sadDollars: "" });
const toCents = (d) => {
  const n = Number(String(d).trim());
  return String(d).trim() === "" || !Number.isFinite(n) ? NaN : Math.round(n * 100);
};

function CampPriceSchedules({ org, programs, narrow, onSaved }) {
  const [schedules, setSchedules] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [editing, setEditing] = useState(null); // null = closed; { id?, name, steps, full, wait, campIds:Set }
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");

  async function load() {
    const { data, error } = await supabase.from("price_schedules")
      .select("id, name, steps, discounts_wait_for_full_price, auto_term, auto_camp_length")
      .eq("organization_id", org.id).order("name");
    if (error) { setLoadError("Couldn't load your camp price schedules."); setLoaded(true); return; }
    setSchedules(data ?? []);
    setLoadError("");
    setLoaded(true);
  }
  useEffect(() => { if (org?.id) load(); }, [org?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Camps a schedule can be given: not cancelled, plus any already on one (so a
  // cancelled camp still on a schedule can be taken off it).
  const camps = useMemo(
    () => programs
      .filter((p) => isCampProgram(p) && (p.status !== "cancelled" || p.price_schedule_id))
      .sort((a, b) => String(a.first_session_date ?? "").localeCompare(String(b.first_session_date ?? ""))),
    [programs],
  );
  const campsOn = (id) => programs.filter((p) => p.price_schedule_id === id);

  function openNew() {
    setFormError("");
    setEditing({ id: null, name: "", steps: [blankStep(), blankStep()], full: "", sad: false, fullSad: "", wait: true, campIds: new Set(), auto: false, autoTerm: "", autoLength: "half_day" });
  }
  function openEdit(s) {
    setFormError("");
    const early = s.steps.slice(0, -1).map((st) => ({
      dollars: centsToDollars(st.price_cents), ends_on: st.ends_on,
      sadDollars: st.stay_all_day_cents != null ? centsToDollars(st.stay_all_day_cents) : "",
    }));
    const last = s.steps[s.steps.length - 1];
    setEditing({
      id: s.id, name: s.name, steps: early,
      full: centsToDollars(last.price_cents),
      sad: last.stay_all_day_cents != null,
      fullSad: last.stay_all_day_cents != null ? centsToDollars(last.stay_all_day_cents) : "",
      wait: s.discounts_wait_for_full_price,
      campIds: new Set(campsOn(s.id).map((p) => p.id)),
      auto: !!s.auto_term,
      autoTerm: s.auto_term ?? "",
      autoLength: s.auto_camp_length ?? "half_day",
    });
  }

  // AUTO-JOIN (20261202t). Turning the rule on, or changing its season or
  // length, ticks the EXISTING camps it matches that have no schedule yet, on
  // screen, so she sees them and can untick before saving. The database rule
  // itself only ever touches camps created later.
  // The ticks the RULE added are remembered (ruleAdded) and taken back when the
  // rule changes or is turned off, so switching half-day -> full-day, or one
  // season to another, never leaves the first choice's camps ticked and saved.
  // A camp she ticked herself is never in ruleAdded, so it is never untouched.
  function withAutoRule(next) {
    const campIds = new Set(next.campIds);
    for (const id of next.ruleAdded ?? []) campIds.delete(id);
    const ruleAdded = new Set();
    if (next.auto && next.autoTerm) {
      const rule = { auto_term: next.autoTerm, auto_camp_length: next.autoLength };
      for (const p of camps) {
        if (!p.price_schedule_id && p.status !== "cancelled" && !campIds.has(p.id) && autoRuleMatches(rule, p)) {
          campIds.add(p.id);
          ruleAdded.add(p.id);
        }
      }
      return { ...next, campIds, ruleAdded, term: next.autoTerm };
    }
    return { ...next, campIds, ruleAdded };
  }
  // Seasons the rule can name: every season the business has programs in, plus
  // the next four, so a schedule can be set up BEFORE its camps exist.
  const ruleTerms = useMemo(() => {
    const now = new Date();
    const order = ["WI", "SP", "SU", "FA"];
    const startMonth = { WI: 0, SP: 2, SU: 5, FA: 8 };
    let y = now.getFullYear();
    let i = order.findLastIndex((s) => startMonth[s] <= now.getMonth());
    // The season we're in, then the next four.
    const upcoming = [`${order[i]}${String(y % 100).padStart(2, "0")}`];
    for (let k = 0; k < 4; k++) {
      i += 1;
      if (i === order.length) { i = 0; y += 1; }
      upcoming.push(`${order[i]}${String(y % 100).padStart(2, "0")}`);
    }
    const known = programs.map((p) => p.term).filter((t) => t && termSortKey(t) !== Number.MAX_SAFE_INTEGER);
    return Array.from(new Set([...known, ...upcoming])).sort((a, b) => termSortKey(a) - termSortKey(b));
  }, [programs]);

  const draftSteps = editing
    ? [
        ...editing.steps.map((st) => ({
          price_cents: toCents(st.dollars), ends_on: st.ends_on,
          ...(editing.sad ? { stay_all_day_cents: toCents(st.sadDollars) } : {}),
        })),
        {
          price_cents: toCents(editing.full), ends_on: null,
          ...(editing.sad ? { stay_all_day_cents: toCents(editing.fullSad) } : {}),
        },
      ]
    : [];
  const draftProblem = !editing ? null
    : !editing.name.trim() ? "Give the schedule a name."
    : (scheduleStepsProblem(draftSteps)
      ?? (editing.auto && !editing.autoTerm ? "Pick the season new camps join this schedule in." : null)
      ?? scheduleStartsTooLateProblem(draftSteps, programs.filter((p) => editing.campIds.has(p.id)), editing.name.trim(),
        // Org's today, 'YYYY-MM-DD' (en-CA), so camps already over are skipped as the trigger does.
        new Intl.DateTimeFormat("en-CA", { timeZone: org?.timezone || "UTC" }).format(new Date())));

  async function save() {
    if (draftProblem) { setFormError(draftProblem); return; }
    setSaving(true);
    setFormError("");
    const row = {
      name: editing.name.trim(), steps: draftSteps, discounts_wait_for_full_price: editing.wait,
      auto_term: editing.auto ? editing.autoTerm : null,
      auto_camp_length: editing.auto ? editing.autoLength : null,
    };
    // Two unique rules can refuse a save: the name, and one auto-join rule per
    // season and length (price_schedules_auto_rule_uniq).
    const saveError = (error) => error.code === "23505"
      ? (String(error.message).includes("auto_rule")
        ? `Another schedule already takes new ${CAMP_LENGTH_LABELS[editing.autoLength]} in ${prettyTerm(editing.autoTerm)}.`
        : "You already have a schedule with that name.")
      // 20261207c: editing a schedule's steps re-saves its camps, and the
      // database refuses one that would never reach full price. Its sentence
      // names the camp and the step, so pass it through.
      : error.code === PUBLISH_GATE_SQLSTATE ? error.message
      : "Couldn't save the schedule.";
    let id = editing.id;
    if (id) {
      const { error } = await supabase.from("price_schedules")
        .update({ ...row, updated_at: new Date().toISOString() }).eq("id", id).eq("organization_id", org.id);
      if (error) { setSaving(false); setFormError(saveError(error)); return; }
    } else {
      const { data, error } = await supabase.from("price_schedules")
        .insert({ ...row, organization_id: org.id }).select("id").single();
      if (error) { setSaving(false); setFormError(saveError(error)); return; }
      id = data.id;
      // From here the schedule exists: a retry after a camp write fails must
      // UPDATE it, not insert it again (which would hit "already have a
      // schedule with that name").
      setEditing((e) => (e ? { ...e, id } : e));
    }
    // Which camps follow it. Only rows whose answer changes are written; the
    // database sets each one's price from the schedule as it is written.
    const before = new Set(campsOn(id).map((p) => p.id));
    const add = [...editing.campIds].filter((pid) => !before.has(pid));
    const remove = [...before].filter((pid) => !editing.campIds.has(pid));
    const results = await Promise.all([
      add.length ? supabase.from("programs").update({ price_schedule_id: id }).in("id", add).eq("organization_id", org.id) : { error: null },
      remove.length ? supabase.from("programs").update({ price_schedule_id: null }).in("id", remove).eq("organization_id", org.id).eq("price_schedule_id", id) : { error: null },
    ]);
    setSaving(false);
    await load();
    if (results.some((r) => r.error)) {
      const gate = results.find((r) => r.error?.code === PUBLISH_GATE_SQLSTATE)?.error?.message;
      setFormError(gate
        ? `The schedule saved, but its camps didn't change. ${gate}`
        : "The schedule saved, but some camps couldn't be changed. Check the list and save again.");
      await onSaved("Schedule saved. Some camps didn't change.");
      return;
    }
    setEditing(null);
    await onSaved(editing.campIds.size === 1
      ? "Schedule saved. 1 camp follows it."
      : `Schedule saved. ${editing.campIds.size} camps follow it.`);
  }

  async function remove(s) {
    if (campsOn(s.id).length) return;
    if (!window.confirm(`Delete "${s.name}"? No camps use it.`)) return;
    const { error } = await supabase.from("price_schedules").delete().eq("id", s.id).eq("organization_id", org.id);
    if (error) { setLoadError("Couldn't delete that schedule. Take its camps off it first."); return; }
    await load();
    await onSaved("Schedule deleted.");
  }

  const lastEarlyDay = draftSteps.length > 1 ? draftSteps[draftSteps.length - 2].ends_on : null;

  // ONE SEASON AT A TIME. A summer schedule must not be one stray tick away
  // from pricing a spring break week or a no-school day, so the list shows a
  // single term: the one the schedule already prices, else the latest term.
  const campTerms = Array.from(new Set(camps.map((p) => p.term || "")))
    .sort((a, b) => termSortKey(a) - termSortKey(b));
  const tickedTerm = editing
    ? camps.find((p) => editing.campIds.has(p.id))?.term
    : null;
  // "Latest" means the latest NAMED season: a camp with no term (or an odd
  // one) sorts last and must not become the default view.
  const latestNamed = [...campTerms].reverse().find((t) => termSortKey(t) !== Number.MAX_SAFE_INTEGER);
  const shownTerm = editing
    ? (editing.term ?? tickedTerm ?? latestNamed ?? campTerms[campTerms.length - 1] ?? "")
    : "";
  const ticksElsewhere = editing
    ? camps.filter((p) => editing.campIds.has(p.id) && (p.term || "") !== shownTerm).length
    : 0;

  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4, gap: 12 }}>
        <div style={{ fontSize: 18, fontWeight: 700, color: PURPLE }}>Camp price schedules</div>
        {!editing && <button type="button" onClick={openNew} style={primaryBtn(false)}>+ New schedule</button>}
      </div>
      <p style={{ fontSize: 13, color: MUTED, margin: "0 0 12px" }}>
        Prices that go up on dates you choose, for the camps you pick. Families pay
        the price of the day they check out, and see when it goes up next.
      </p>
      {loadError && <div style={{ marginBottom: 12, color: "#991b1b", fontSize: 13 }}>{loadError}</div>}

      {editing ? (
        <div style={{ ...card, display: "grid", gap: 14 }}>
          <div>
            <label style={{ fontSize: 13, fontWeight: 600, color: INK }} htmlFor="ps-name">Name</label>
            <input id="ps-name" style={input} value={editing.name} placeholder="Half-day summer 2027"
              onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          </div>

          <div style={{ display: "grid", gap: 8 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: INK }}>Prices</div>
            {/* STAY ALL DAY, on the same schedule (Jessica 12/2: "why is stay all
                day a separate setting?"): the price of a morning + afternoon camp
                at the same site that week, step by step beside the camp price.
                Pairs are found automatically; this is the only place it's priced. */}
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, color: INK }}>
              <input type="checkbox" checked={editing.sad} style={{ marginTop: 2 }}
                onChange={(e) => setEditing({ ...editing, sad: e.target.checked })} />
              <span>Also set a Stay All Day price (a morning and an afternoon camp at the same site that week, plus lunch)</span>
            </label>
            {(() => {
              const cols = narrow
                ? (editing.sad ? "1fr 1fr 1fr auto" : "1fr 1fr auto")
                : (editing.sad ? "120px 120px 180px auto" : "140px 200px auto");
              return (
                <>
                  {editing.steps.map((st, i) => (
                    <div key={i} style={{ display: "grid", gridTemplateColumns: cols, gap: 8, alignItems: "center" }}>
                      <input style={input} inputMode="decimal" aria-label={`Step ${i + 1} camp price in dollars`} placeholder="$ camp"
                        value={st.dollars}
                        onChange={(e) => { const steps = editing.steps.slice(); steps[i] = { ...st, dollars: e.target.value.replace(/[^0-9.]/g, "") }; setEditing({ ...editing, steps }); }} />
                      {editing.sad && (
                        <input style={input} inputMode="decimal" aria-label={`Step ${i + 1} Stay All Day price in dollars`} placeholder="$ Stay All Day"
                          value={st.sadDollars}
                          onChange={(e) => { const steps = editing.steps.slice(); steps[i] = { ...st, sadDollars: e.target.value.replace(/[^0-9.]/g, "") }; setEditing({ ...editing, steps }); }} />
                      )}
                      <input style={input} type="date" aria-label={`Step ${i + 1} last day`} value={st.ends_on}
                        onChange={(e) => { const steps = editing.steps.slice(); steps[i] = { ...st, ends_on: e.target.value }; setEditing({ ...editing, steps }); }} />
                      <button type="button" style={{ ...ghostBtn, padding: "8px 12px" }} aria-label={`Remove step ${i + 1}`}
                        onClick={() => setEditing({ ...editing, steps: editing.steps.filter((_, j) => j !== i) })}>Remove</button>
                    </div>
                  ))}
                  <div style={{ display: "grid", gridTemplateColumns: cols, gap: 8, alignItems: "center" }}>
                    <input style={input} inputMode="decimal" aria-label="Full camp price in dollars" placeholder="$ full price"
                      value={editing.full} onChange={(e) => setEditing({ ...editing, full: e.target.value.replace(/[^0-9.]/g, "") })} />
                    {editing.sad && (
                      <input style={input} inputMode="decimal" aria-label="Full Stay All Day price in dollars" placeholder="$ full Stay All Day"
                        value={editing.fullSad} onChange={(e) => setEditing({ ...editing, fullSad: e.target.value.replace(/[^0-9.]/g, "") })} />
                    )}
                    <span style={{ fontSize: 13, color: MUTED }}>{editing.steps.length ? "Full price, after that" : "One price, all season"}</span>
                  </div>
                </>
              );
            })()}
            {editing.steps.length < 5 && (
              <button type="button" style={{ ...ghostBtn, justifySelf: "start" }}
                onClick={() => setEditing({ ...editing, steps: [...editing.steps, blankStep()] })}>+ Add an earlier price</button>
            )}
            {!draftProblem && <div style={{ fontSize: 13, color: INK }}>{describeScheduleSteps(draftSteps)}</div>}
            {!draftProblem && editing.sad && <div style={{ fontSize: 13, color: INK }}>{describeStayAllDaySteps(draftSteps)}</div>}
          </div>

          {editing.steps.length > 0 && (
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, color: INK }}>
              <input type="checkbox" checked={editing.wait} onChange={(e) => setEditing({ ...editing, wait: e.target.checked })} style={{ marginTop: 2 }} />
              <span>
                One discount per camp week: the sibling discount and promo codes start at full price
                {lastEarlyDay && /^\d{4}-\d{2}-\d{2}$/.test(lastEarlyDay) ? ` (after ${fmtDate(lastEarlyDay)})` : ""}.
              </span>
            </label>
          )}

          {/* The standard price for a whole kind of camp (Jessica 12/2: "set
              the pricing as standard for all camps like this so I don't have to
              go one by one"). */}
          <div style={{ display: "grid", gap: 8 }}>
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13, color: INK }}>
              <input type="checkbox" checked={editing.auto} style={{ marginTop: 2 }}
                onChange={(e) => setEditing(withAutoRule({
                  ...editing, auto: e.target.checked,
                  autoTerm: editing.autoTerm || (shownTerm && termSortKey(shownTerm) !== Number.MAX_SAFE_INTEGER ? shownTerm : ""),
                }))} />
              <span>Use this schedule for new camps automatically</span>
            </label>
            {editing.auto && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13, color: INK, paddingLeft: 24 }}>
                <span>Every new</span>
                <select aria-label="Camp length" value={editing.autoLength} style={{ ...input, width: "auto", padding: "6px 10px" }}
                  onChange={(e) => setEditing(withAutoRule({ ...editing, autoLength: e.target.value }))}>
                  <option value="half_day">half-day camp</option>
                  <option value="full_day">full-day camp</option>
                  <option value="any">camp of any length</option>
                </select>
                <span>in</span>
                <select aria-label="Season for new camps" value={editing.autoTerm} style={{ ...input, width: "auto", padding: "6px 10px" }}
                  onChange={(e) => setEditing(withAutoRule({ ...editing, autoTerm: e.target.value }))}>
                  <option value="">Pick a season</option>
                  {ruleTerms.map((t) => <option key={t} value={t}>{prettyTerm(t)}</option>)}
                </select>
                <span>starts on this schedule.</span>
                <div style={{ flexBasis: "100%", fontSize: 12, color: MUTED }}>
                  One-day camps (like no-school days) are never included. Half-day means under 5 hours.
                  Camps that already match are ticked below; untick any you want priced another way.
                </div>
              </div>
            )}
          </div>

          <div style={{ display: "grid", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: INK }}>Camps on this schedule ({editing.campIds.size})</div>
              {campTerms.length > 1 && (
                <select aria-label="Season" value={shownTerm} style={{ ...input, width: "auto", padding: "6px 10px" }}
                  onChange={(e) => setEditing({ ...editing, term: e.target.value })}>
                  {campTerms.map((t) => <option key={t} value={t}>{prettyTerm(t)}</option>)}
                </select>
              )}
            </div>
            {ticksElsewhere > 0 && (
              <div style={{ fontSize: 12, color: MUTED }}>
                {ticksElsewhere} more ticked in {ticksElsewhere === 1 ? "another season" : "other seasons"}.
              </div>
            )}
            {camps.length === 0 ? (
              <div style={{ fontSize: 13, color: MUTED }}>No camps yet. Add camps under Programs, then come back.</div>
            ) : (
              <div style={{ maxHeight: 280, overflowY: "auto", border: `1px solid ${RULE}`, borderRadius: 8, padding: "6px 10px" }}>
                {camps.filter((p) => (p.term || "") === shownTerm).map((p) => {
                  const onOther = p.price_schedule_id && p.price_schedule_id !== editing.id;
                  const otherName = onOther ? schedules.find((s) => s.id === p.price_schedule_id)?.name : null;
                  return (
                    <label key={p.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "5px 0", fontSize: 13, color: INK }}>
                      <input type="checkbox" checked={editing.campIds.has(p.id)} style={{ marginTop: 2 }}
                        onChange={(e) => {
                          const next = new Set(editing.campIds);
                          if (e.target.checked) next.add(p.id); else next.delete(p.id);
                          // Her own tick or untick: the rule no longer owns it.
                          const ruleAdded = new Set(editing.ruleAdded ?? []);
                          ruleAdded.delete(p.id);
                          // Pin the season on screen, so unticking its last
                          // camp doesn't re-derive the view to another season.
                          setEditing({ ...editing, campIds: next, ruleAdded, term: shownTerm });
                        }} />
                      <span>
                        {p.program_locations?.name ? `${p.program_locations.name} · ` : ""}{p.curriculum}
                        <span style={{ color: MUTED }}>
                          {p.first_session_date ? ` · starts ${fmtDate(p.first_session_date)}` : ""}
                          {p.status === "cancelled" ? " · cancelled" : ""}
                          {onOther ? ` · now on ${otherName ?? "another schedule"} (checking it moves it here)` : ""}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {formError && <div style={{ color: "#991b1b", fontSize: 13 }}>{formError}</div>}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" onClick={save} disabled={saving} style={primaryBtn(saving)}>{saving ? "Saving…" : "Save schedule"}</button>
            <button type="button" onClick={() => setEditing(null)} disabled={saving} style={ghostBtn}>Cancel</button>
          </div>
        </div>
      ) : !loaded ? (
        <div style={{ fontSize: 13, color: MUTED }}>Loading…</div>
      ) : schedules.length === 0 ? (
        <div style={{ padding: 20, background: PANEL, border: `1px dashed ${RULE}`, borderRadius: 12, color: MUTED, fontSize: 14 }}>
          No camp price schedules yet. Make one, like $250 through Feb 21, $265 through Apr 15, then $275, and pick the camps it prices.
        </div>
      ) : (
        <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12, overflow: "hidden" }}>
          {schedules.map((s, i) => {
            const n = campsOn(s.id).length;
            return (
              <div key={s.id} style={{ display: "grid", gridTemplateColumns: narrow ? "1fr" : "1fr auto", gap: 8, alignItems: "center", padding: "12px 16px", borderTop: i ? `1px solid ${RULE}` : "none" }}>
                <div>
                  <div style={{ fontSize: 15, fontWeight: 700, color: INK }}>{s.name}</div>
                  <div style={{ fontSize: 13, color: INK }}>{describeScheduleSteps(s.steps)}</div>
                  {describeStayAllDaySteps(s.steps) && (
                    <div style={{ fontSize: 13, color: INK }}>{describeStayAllDaySteps(s.steps)}</div>
                  )}
                  <div style={{ fontSize: 12, color: MUTED }}>
                    {n === 0 ? "No camps yet" : `${n} camp${n === 1 ? "" : "s"}`}
                    {s.steps.length > 1 && s.discounts_wait_for_full_price ? " · sibling discount and codes at full price only" : ""}
                  </div>
                  {s.auto_term && (
                    <div style={{ fontSize: 12, color: MUTED }}>
                      New {CAMP_LENGTH_LABELS[s.auto_camp_length] ?? "camps"} in {prettyTerm(s.auto_term)} join automatically
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="button" style={ghostBtn} onClick={() => openEdit(s)}>Edit</button>
                  {n === 0 && <button type="button" style={ghostBtn} onClick={() => remove(s)}>Delete</button>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const card = { background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12, padding: 18 };
const input = { width: "100%", padding: "10px 12px", border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 14, color: INK, background: "#fff", fontFamily: "inherit", boxSizing: "border-box" };
function primaryBtn(disabled) { return { padding: "9px 18px", background: BRIGHT, color: "#fff", border: "none", borderRadius: 8, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.5 : 1 }; }
const ghostBtn = { padding: "9px 18px", background: "#fff", color: MUTED, border: `1.5px solid ${RULE}`, borderRadius: 8, fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: "pointer" };
