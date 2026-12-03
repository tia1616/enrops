// TestimonialsTab: the Comms "Testimonials" surface.
//
// A provider keeps the short quotes families, schools and partners have given
// them, with WHERE each may be shown (allowed_on = the permission) and WHAT it is
// about (a site, a curriculum, a kind of program). Two places use them:
//   - the public class card, one matching quote per class, only while the
//     switch at the top of this page is on (organizations.testimonial_slot_enabled);
//   - the campaign merge field {{testimonial_for_location}}, from quotes allowed
//     in email.
// Which quote goes where is decided in the database (testimonial_for_program):
// same site first, then same curriculum, then same kind of program; A before B
// before C. This page only stores the facts that rule reads.
//
// Storage: public.testimonials (20261203c), RLS can_edit_org - the same
// owner/admin/staff roles that reach Comms. The switch writes organizations,
// which only an owner or admin may change; the read-back below says so.
//
// The quote is saved EXACTLY as typed: no trim, no smart-quote rewriting.
// Over 30 words gets a warning, never a block.

import { useCallback, useEffect, useMemo, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { useAdminNarrow, pagePad } from "../../../lib/adminViewport.js";
import { supabase } from "../../../lib/supabase.js";
import { BRIGHT, INK, MUTED, RULE } from "../marketing/tokens.jsx";
import FamilyCommsTabs from "./FamilyCommsTabs.jsx";
import SettingSwitch from "../../../components/SettingSwitch.jsx";
import EnnieTip from "../../../components/EnnieTip.jsx";

const RED = "#b53737";
const AMBER = "#8a5a00";
const WORD_WARN = 30;

const AUDIENCES = [
  ["parent", "Parent"], ["school_leader", "School leader"], ["pto", "PTO"], ["partner", "Partner"], ["kid", "Kid"],
];
const PROGRAM_TYPES = [
  ["after_school", "After-school class"], ["summer_camp", "Summer camp"], ["break_camp", "Break camp"],
  ["no_school_day", "No-school day"], ["birthday_party", "Birthday party"], ["preschool", "Preschool"],
];
const SOURCES = [
  ["google_review", "Google review"], ["check_in_reply", "Reply to a check-in email"],
  ["end_of_term_reply", "Reply to an end-of-term email"], ["survey", "Survey"],
  ["partner_email", "Email from a partner"], ["in_person", "Said in person"],
];
const PLACES = [
  ["registration_page", "Registration page"], ["email", "Email"], ["flyer", "Flyer"], ["social", "Social"],
];
const labelOf = (list, v) => (list.find(([k]) => k === v) || [null, v])[1];

// Words as a reader counts them: runs of non-space characters.
export function wordCount(s) {
  const m = (s || "").match(/\S+/g);
  return m ? m.length : 0;
}

const EMPTY = {
  quote_text: "", credit_line: "", audience: "parent", program_type: "after_school",
  theme: "", program_location_id: "", curriculum_id: "", term_label: "",
  source: "check_in_reply", allowed_on: ["registration_page"], permission_date: "", strength: "B", active: true,
};

const fmtDate = (d) => (d ? new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "");

export default function TestimonialsTab() {
  const { org } = useOutletContext();
  const orgId = org?.id;
  const narrow = useAdminNarrow();

  const [rows, setRows] = useState(null); // null = loading
  const [loadErr, setLoadErr] = useState("");
  const [sites, setSites] = useState([]);
  const [curricula, setCurricula] = useState([]);
  const [editing, setEditing] = useState(null); // null | "new" | row id
  const [rowErr, setRowErr] = useState({}); // id -> message, shown on that row
  const [busyId, setBusyId] = useState(null);

  const [slotOn, setSlotOn] = useState(null);
  const [slotSaving, setSlotSaving] = useState(false);
  const [slotErr, setSlotErr] = useState("");

  const load = useCallback(async () => {
    if (!orgId) return;
    setLoadErr("");
    const [t, s, c, o] = await Promise.all([
      supabase.from("testimonials").select("*").eq("organization_id", orgId).order("created_at", { ascending: false }),
      supabase.from("program_locations").select("id, name, archived").eq("organization_id", orgId).order("name"),
      supabase.from("curricula").select("id, name").eq("organization_id", orgId).order("name"),
      supabase.from("organizations").select("testimonial_slot_enabled").eq("id", orgId).maybeSingle(),
    ]);
    if (t.error) { console.error("[Testimonials] load failed", t.error); setLoadErr("Couldn't load your testimonials. Refresh to try again."); setRows([]); }
    else setRows(t.data || []);
    // The pickers degrade to "none" on failure; the list is what matters.
    setSites(s.error ? [] : (s.data || []));
    setCurricula(c.error ? [] : (c.data || []));
    if (o.error) setSlotErr("Couldn't load this setting.");
    else setSlotOn(o.data?.testimonial_slot_enabled === true);
  }, [orgId]);

  useEffect(() => { load(); }, [load]);

  async function toggleSlot() {
    setSlotSaving(true);
    setSlotErr("");
    // Read back: a refused write affects zero rows with no error (only an owner
    // or admin may change organizations), so "On" must come from the database.
    const { data, error } = await supabase
      .from("organizations").update({ testimonial_slot_enabled: !slotOn }).eq("id", orgId).select("testimonial_slot_enabled");
    setSlotSaving(false);
    if (error) { console.error("[Testimonials] switch save failed", error); setSlotErr("That didn't save. Try again."); return; }
    if (!data || data.length === 0) { setSlotErr("Only an owner or admin can change this setting."); return; }
    setSlotOn(data[0].testimonial_slot_enabled === true);
  }

  async function toggleActive(row) {
    setBusyId(row.id);
    setRowErr((e) => ({ ...e, [row.id]: "" }));
    const { data, error } = await supabase
      .from("testimonials").update({ active: !row.active }).eq("id", row.id).eq("organization_id", orgId).select("*");
    setBusyId(null);
    if (error || !data || data.length === 0) {
      console.error("[Testimonials] active toggle failed", error);
      setRowErr((e) => ({ ...e, [row.id]: "That didn't save. Try again." }));
      return;
    }
    setRows((rs) => rs.map((r) => (r.id === row.id ? data[0] : r)));
  }

  const siteName = useMemo(() => Object.fromEntries(sites.map((s) => [s.id, s.name])), [sites]);
  const curName = useMemo(() => Object.fromEntries(curricula.map((c) => [c.id, c.name])), [curricula]);

  return (
    <div style={{ maxWidth: 900, margin: "0 auto", padding: pagePad(narrow) }}>
      <FamilyCommsTabs active="testimonials" />

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: narrow ? "flex-start" : "center", gap: 12, flexWrap: "wrap", marginBottom: 8 }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: INK, margin: 0, display: "flex", alignItems: "center", gap: 7 }}>
          Testimonials
          <EnnieTip title="Why show what families say?" guide="testimonials">
            A parent choosing a class trusts another parent more than anything you
            write about yourself. One short quote from a family at the same school
            is often the nudge that gets them to register.
          </EnnieTip>
        </h1>
        {editing !== "new" && (
          <button type="button" onClick={() => setEditing("new")} style={primaryBtn}>Add a testimonial</button>
        )}
      </div>
      <p style={{ fontSize: 14, color: MUTED, margin: "0 0 18px", lineHeight: 1.5, maxWidth: 640 }}>
        Short quotes from families and partners. Each one says where you have permission to show it.
        Your class cards and emails pick the best match for each class: same site first, then the same program, then the same kind of program.
        A quote tied to a site only ever shows at that site.
      </p>

      {/* The class-card switch. */}
      <div style={{ ...panel, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 14, marginBottom: 18 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: INK }}>Show a testimonial on each class card</div>
          <div style={{ fontSize: 13, color: MUTED, marginTop: 2, lineHeight: 1.5 }}>
            Uses quotes allowed on the registration page. A class with no matching quote shows none.
          </div>
          {slotErr && <div style={{ color: RED, fontSize: 13, marginTop: 6 }}>{slotErr}</div>}
        </div>
        <SettingSwitch on={slotOn === true} loading={slotOn === null} busy={slotSaving} label="Testimonials on class cards" onChange={toggleSlot} />
      </div>

      {editing === "new" && (
        <TestimonialForm
          initial={EMPTY}
          orgId={orgId}
          sites={sites}
          curricula={curricula}
          onCancel={() => setEditing(null)}
          onSaved={(row) => { setRows((rs) => [row, ...(rs || [])]); setEditing(null); }}
        />
      )}

      {loadErr && <div style={{ color: RED, fontSize: 14, marginBottom: 12 }}>{loadErr}</div>}
      {rows === null && <div style={{ fontSize: 14, color: MUTED }}>Loading…</div>}
      {rows && rows.length === 0 && !loadErr && editing !== "new" && (
        <div style={{ ...panel, textAlign: "center", padding: "28px 18px" }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: INK }}>No testimonials yet</div>
          <div style={{ fontSize: 14, color: MUTED, marginTop: 4 }}>Add the kind words families send you, with the date they said you could share them.</div>
        </div>
      )}

      <div style={{ display: "grid", gap: 12 }}>
        {(rows || []).map((r) => (
          editing === r.id ? (
            <TestimonialForm
              key={r.id}
              initial={{
                ...EMPTY, ...r,
                theme: r.theme ?? "", term_label: r.term_label ?? "",
                program_location_id: r.program_location_id ?? "", curriculum_id: r.curriculum_id ?? "",
                permission_date: r.permission_date ?? "",
              }}
              rowId={r.id}
              orgId={orgId}
              sites={sites}
              curricula={curricula}
              onCancel={() => setEditing(null)}
              onSaved={(row) => { setRows((rs) => rs.map((x) => (x.id === row.id ? row : x))); setEditing(null); }}
            />
          ) : (
            <div key={r.id} style={{ ...panel, opacity: r.active ? 1 : 0.6 }}>
              <div style={{ fontStyle: "italic", fontSize: 15, color: INK, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{r.quote_text}</div>
              <div style={{ fontSize: 13, color: MUTED, marginTop: 4, overflowWrap: "anywhere" }}>{r.credit_line}</div>
              {wordCount(r.quote_text) > WORD_WARN && (
                <div style={{ fontSize: 12, color: AMBER, marginTop: 6 }}>{wordCount(r.quote_text)} words. Quotes over {WORD_WARN} words can crowd a class card.</div>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                {(r.allowed_on || []).length === 0
                  ? <Chip warn>Not allowed anywhere yet</Chip>
                  : r.allowed_on.map((p) => <Chip key={p}>{labelOf(PLACES, p)}</Chip>)}
                <Chip muted>{r.source === "google_review" ? "Google review (public)" : `Permission ${fmtDate(r.permission_date)}`}</Chip>
                <Chip muted>Strength {r.strength}</Chip>
                <Chip muted>{labelOf(PROGRAM_TYPES, r.program_type)}</Chip>
                {r.program_location_id && <Chip muted>{siteName[r.program_location_id] || "Site"}</Chip>}
                {r.curriculum_id && <Chip muted>{curName[r.curriculum_id] || "Program"}</Chip>}
                {!r.active && <Chip warn>Hidden</Chip>}
              </div>
              <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap", alignItems: "center" }}>
                <button type="button" onClick={() => setEditing(r.id)} style={secondaryBtn}>Edit</button>
                <button type="button" disabled={busyId === r.id} onClick={() => toggleActive(r)} style={secondaryBtn}>
                  {busyId === r.id ? "Saving…" : r.active ? "Hide" : "Show again"}
                </button>
                {rowErr[r.id] && <span style={{ color: RED, fontSize: 13 }}>{rowErr[r.id]}</span>}
              </div>
            </div>
          )
        ))}
      </div>
    </div>
  );
}

function TestimonialForm({ initial, rowId, orgId, sites, curricula, onCancel, onSaved }) {
  const [f, setF] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const words = wordCount(f.quote_text);
  const needsPermission = f.source !== "google_review";

  async function save() {
    setErr("");
    // Validation mirrors the table's CHECKs so the message is plain English, not a 23514.
    if (!f.quote_text.trim()) return setErr("Add the quote.");
    if (!f.credit_line.trim()) return setErr("Add who said it, for example \"Amy K., parent\".");
    if (needsPermission && !f.permission_date) return setErr("Add the date they said you could share it.");
    setSaving(true);
    const payload = {
      organization_id: orgId,
      quote_text: f.quote_text, // exactly as typed: never trimmed
      credit_line: f.credit_line,
      audience: f.audience,
      program_type: f.program_type,
      theme: f.theme.trim() ? f.theme : null,
      program_location_id: f.program_location_id || null,
      curriculum_id: f.curriculum_id || null,
      term_label: f.term_label.trim() ? f.term_label : null,
      source: f.source,
      allowed_on: f.allowed_on,
      permission_date: f.permission_date || null,
      strength: f.strength,
      active: f.active,
    };
    const q = rowId
      ? supabase.from("testimonials").update(payload).eq("id", rowId).eq("organization_id", orgId).select("*")
      : supabase.from("testimonials").insert(payload).select("*");
    const { data, error } = await q;
    setSaving(false);
    if (error || !data || data.length === 0) {
      console.error("[Testimonials] save failed", error);
      setErr("That didn't save. Try again.");
      return;
    }
    onSaved(data[0]);
  }

  const togglePlace = (p) =>
    setF((x) => ({ ...x, allowed_on: x.allowed_on.includes(p) ? x.allowed_on.filter((y) => y !== p) : [...x.allowed_on, p] }));

  return (
    <div style={{ ...panel, borderColor: BRIGHT, marginBottom: 12 }}>
      <Field label="Quote">
        <textarea value={f.quote_text} onChange={set("quote_text")} rows={3} style={{ ...input, resize: "vertical" }} />
        <div style={{ fontSize: 12, color: words > WORD_WARN ? AMBER : MUTED, marginTop: 4 }}>
          {words} {words === 1 ? "word" : "words"}{words > WORD_WARN ? `. Over ${WORD_WARN} words can crowd a class card; you can still save it.` : ""}
        </div>
      </Field>
      <Field label="Who said it" hint="Shown under the quote. Never a child's name.">
        <input value={f.credit_line} onChange={set("credit_line")} style={input} placeholder="Amy K., parent of a 2nd grader" />
      </Field>
      <Field label="Where you can show it">
        <div style={{ display: "flex", flexWrap: "wrap", gap: 14 }}>
          {PLACES.map(([k, l]) => (
            <label key={k} style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 14, color: INK, minHeight: 32 }}>
              <input type="checkbox" checked={f.allowed_on.includes(k)} onChange={() => togglePlace(k)} /> {l}
            </label>
          ))}
        </div>
      </Field>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "0 14px" }}>
        <Field label="Where it came from">
          <select value={f.source} onChange={set("source")} style={input}>{SOURCES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </Field>
        <Field label={needsPermission ? "Permission date" : "Permission date (not needed)"}>
          <input type="date" value={f.permission_date} onChange={set("permission_date")} style={input} disabled={!needsPermission && !f.permission_date} />
        </Field>
        <Field label="Strength" hint="A shows before B, B before C.">
          <select value={f.strength} onChange={set("strength")} style={input}>{["A", "B", "C"].map((s) => <option key={s} value={s}>{s}</option>)}</select>
        </Field>
        <Field label="Who it's from">
          <select value={f.audience} onChange={set("audience")} style={input}>{AUDIENCES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </Field>
        <Field label="Kind of program">
          <select value={f.program_type} onChange={set("program_type")} style={input}>{PROGRAM_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </Field>
        <Field label="Site (optional)" hint={f.program_location_id ? "Shows only on this site's classes." : "Can show at any site."}>
          <select value={f.program_location_id} onChange={set("program_location_id")} style={input}>
            <option value="">Any site</option>
            {sites.filter((s) => !s.archived || s.id === f.program_location_id).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="Program (optional)">
          <select value={f.curriculum_id} onChange={set("curriculum_id")} style={input}>
            <option value="">Any program</option>
            {curricula.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <Field label="Term (optional)">
          <input value={f.term_label} onChange={set("term_label")} style={input} placeholder="Fall 2026" />
        </Field>
        <Field label="Theme (optional)">
          <input value={f.theme} onChange={set("theme")} style={input} placeholder="pickup, value, confidence" />
        </Field>
      </div>
      {err && <div style={{ color: RED, fontSize: 13, marginBottom: 10 }}>{err}</div>}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <button type="button" onClick={save} disabled={saving} style={primaryBtn}>{saving ? "Saving…" : rowId ? "Save changes" : "Add testimonial"}</button>
        <button type="button" onClick={onCancel} disabled={saving} style={secondaryBtn}>Cancel</button>
      </div>
    </div>
  );
}

function Field({ label, hint, children }) {
  return (
    <label style={{ display: "block", marginBottom: 14, minWidth: 0 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: INK, marginBottom: 4 }}>{label}</div>
      {children}
      {hint && <div style={{ fontSize: 12, color: MUTED, marginTop: 4 }}>{hint}</div>}
    </label>
  );
}

function Chip({ children, muted, warn }) {
  return (
    <span style={{
      fontSize: 12, fontWeight: 600, padding: "3px 9px", borderRadius: 999,
      background: warn ? "#FBF1DC" : muted ? "#f3f1ea" : "#ece9fb",
      color: warn ? AMBER : muted ? MUTED : BRIGHT,
    }}>{children}</span>
  );
}

const panel = { border: `1px solid ${RULE}`, borderRadius: 12, padding: "14px 18px", background: "#fff" };
const input = { width: "100%", boxSizing: "border-box", padding: "9px 10px", border: `1px solid ${RULE}`, borderRadius: 8, fontSize: 14, fontFamily: "inherit", color: INK, minHeight: 40, background: "#fff" };
const primaryBtn = { background: BRIGHT, color: "#fff", border: "none", borderRadius: 8, padding: "10px 16px", fontSize: 14, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", minHeight: 40 };
const secondaryBtn = { background: "#fff", color: INK, border: `1px solid ${RULE}`, borderRadius: 8, padding: "8px 14px", fontSize: 14, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", minHeight: 40 };
