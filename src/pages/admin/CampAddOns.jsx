// Money > Camp pricing > "Early drop-off & late pickup" (migration 20261222a,
// spec docs/specs/camp-addons.md). The operator sets, per camp week: whether
// each is offered, the OUTER time (early drop-off always ends when camp starts,
// late pickup always starts when camp ends - the database pins the inner edge),
// and the price for the week. Families buy it at checkout (chunk 2).
//
// Writes are can_edit_org in RLS; this section is inside CampPricing, which is
// already owner/admin-only. An add-on a family bought is switched off, never
// deleted (registration_addons -> camp_addons is ON DELETE RESTRICT).

import { useEffect, useMemo, useState } from "react";
import { supabase } from "../../lib/supabase.js";
import { isCampProgram } from "../../lib/programSchedule.js";
import { to24h, to12hText } from "../../lib/timeText.js";
import { todayIso } from "../../lib/studentBirthdate.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const PANEL = "#fff";

const KINDS = [
  { kind: "early_dropoff", label: "Early drop-off", edge: "start_time", edgeLabel: "from" },
  { kind: "late_pickup", label: "Late pickup", edge: "end_time", edgeLabel: "until" },
];

const fmtDate = (d) =>
  new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const centsToDollars = (c) =>
  c == null ? "" : Number.isInteger(c / 100) ? String(c / 100) : (c / 100).toFixed(2);
const dollarsToCents = (s) => {
  const n = Number(String(s ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};
const daysIn = (p) => (Array.isArray(p.class_days) ? p.class_days.length : 0);

// The form state for one camp + kind, from its saved row (or blank).
function draftFrom(row, kind) {
  const k = KINDS.find((x) => x.kind === kind);
  return {
    on: !!row?.enabled,
    time: row ? to24h(row[k.edge]) : "",
    dollars: row ? centsToDollars(row.price_cents) : "",
  };
}

export default function CampAddOns({ org, programs, narrow }) {
  const [rows, setRows] = useState([]); // camp_addons for this business
  const [booked, setBooked] = useState({}); // camp_addon_id -> kids booked
  const [drafts, setDrafts] = useState({}); // `${programId}|${kind}` -> draft
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(null); // program id being saved
  const [msg, setMsg] = useState({}); // program id -> { ok|err text }

  async function load() {
    const { data, error } = await supabase.from("camp_addons")
      .select("id, program_id, kind, start_time, end_time, price_cents, capacity, min_to_run, enabled")
      .eq("organization_id", org.id);
    if (error) { setMsg({ _all: { err: "Couldn't load early drop-off and late pickup." } }); setLoaded(true); return; }
    setRows(data ?? []);
    const ids = (data ?? []).map((r) => r.id);
    if (ids.length) {
      const { data: bought, error: be } = await supabase.from("registration_addons")
        .select("camp_addon_id, status").in("camp_addon_id", ids);
      if (!be) {
        const n = {};
        for (const b of bought ?? []) if (b.status !== "cancelled") n[b.camp_addon_id] = (n[b.camp_addon_id] ?? 0) + 1;
        setBooked(n);
      } else setBooked(null);
    }
    setLoaded(true);
  }
  useEffect(() => { if (org?.id) load(); }, [org?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowFor = (programId, kind) => rows.find((r) => r.program_id === programId && r.kind === kind) ?? null;

  // Upcoming camps (not ended, not cancelled), grouped by site, by date.
  const sites = useMemo(() => {
    const today = todayIso();
    const camps = programs.filter((p) => isCampProgram(p) && p.status !== "cancelled"
      && (p.end_date ?? p.first_session_date ?? "") >= today);
    const bySite = new Map();
    for (const p of camps) {
      const key = p.program_location_id ?? "none";
      if (!bySite.has(key)) bySite.set(key, { id: key, name: p.program_locations?.name ?? "No site", camps: [] });
      bySite.get(key).camps.push(p);
    }
    const list = [...bySite.values()];
    for (const s of list) s.camps.sort((a, b) =>
      String(a.first_session_date ?? "").localeCompare(String(b.first_session_date ?? ""))
      || String(to24h(a.start_time)).localeCompare(String(to24h(b.start_time))));
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [programs]);

  const draft = (programId, kind) => drafts[`${programId}|${kind}`] ?? draftFrom(rowFor(programId, kind), kind);
  const setDraft = (programId, kind, patch) => {
    setDrafts((d) => ({ ...d, [`${programId}|${kind}`]: { ...draft(programId, kind), ...patch } }));
    // "Saved." stops being true the moment anything is edited again.
    setMsg((m) => { const { [programId]: _gone, ...rest } = m; return rest; });
  };
  const dirty = (programId) => KINDS.some(({ kind }) => drafts[`${programId}|${kind}`] !== undefined);

  // Writes one camp's two add-ons. Returns an error string or null.
  async function writeCamp(program, values) {
    for (const { kind } of KINDS) {
      const v = values[kind];
      const row = rowFor(program.id, kind);
      if (!v.on) {
        if (row?.enabled) {
          const { error } = await supabase.from("camp_addons").update({ enabled: false })
            .eq("id", row.id).eq("organization_id", org.id);
          if (error) return error.message;
        }
        continue;
      }
      const cents = dollarsToCents(v.dollars);
      const label = KINDS.find((k) => k.kind === kind).label;
      if (!v.time) return `${label}: choose a time.`;
      if (!cents) return `${label}: enter a price for the week.`;
      const time = to12hText(v.time);
      // The inner edge is pinned by the database to the camp's own time; send
      // the camp's time there so the row reads right even before the trigger.
      const fields = kind === "early_dropoff"
        ? { start_time: time, end_time: program.start_time }
        : { start_time: program.end_time, end_time: time };
      const payload = { ...fields, price_cents: cents, enabled: true };
      const { error } = row
        ? await supabase.from("camp_addons").update(payload).eq("id", row.id).eq("organization_id", org.id)
        : await supabase.from("camp_addons").insert({ organization_id: org.id, program_id: program.id, kind, ...payload });
      if (error) return error.message;
    }
    return null;
  }

  function clearDrafts(ids) {
    setDrafts((d) => {
      const next = { ...d };
      for (const id of ids) for (const { kind } of KINDS) delete next[`${id}|${kind}`];
      return next;
    });
  }

  async function save(program) {
    setBusy(program.id);
    const values = Object.fromEntries(KINDS.map(({ kind }) => [kind, draft(program.id, kind)]));
    const err = await writeCamp(program, values);
    setBusy(null);
    if (err) { setMsg((m) => ({ ...m, [program.id]: { err } })); return; }
    // Read back BEFORE dropping the edits: clearing first shows the old saved
    // state (often "off") until the read lands, which looks like a lost save.
    await load();
    clearDrafts([program.id]);
    setMsg((m) => ({ ...m, [program.id]: { ok: "Saved." } }));
  }

  // Copy this camp's setup to the site's other camps with the same hours
  // (so an 8 AM drop-off before a 9 AM camp never lands on an afternoon camp).
  // A shorter week pays less: the price is scaled by days (a $60 five-day week
  // is $48 for four days), rounded to the dollar.
  function copyTargets(site, program) {
    return site.camps.filter((c) => c.id !== program.id
      && to24h(c.start_time) === to24h(program.start_time) && to24h(c.end_time) === to24h(program.end_time));
  }
  async function copyToSite(site, program) {
    const targets = copyTargets(site, program);
    if (!targets.length) return;
    setBusy(program.id);
    const src = Object.fromEntries(KINDS.map(({ kind }) => [kind, draft(program.id, kind)]));
    let err = await writeCamp(program, src);
    const srcDays = daysIn(program) || 5;
    for (const t of targets) {
      if (err) break;
      const scaled = Object.fromEntries(KINDS.map(({ kind }) => {
        const v = src[kind];
        const cents = dollarsToCents(v.dollars);
        const tDays = daysIn(t) || srcDays;
        const dollars = cents ? String(Math.round((cents / 100) * tDays / srcDays)) : v.dollars;
        return [kind, { ...v, dollars }];
      }));
      const e = await writeCamp(t, scaled);
      if (e) err = `${fmtDate(t.first_session_date)}: ${e}`;
    }
    setBusy(null);
    if (err) { setMsg((m) => ({ ...m, [program.id]: { err } })); await load(); return; }
    await load();
    clearDrafts([program.id, ...targets.map((t) => t.id)]);
    setMsg((m) => ({ ...m, [program.id]: { ok: `Saved here and on ${targets.length} more ${targets.length === 1 ? "week" : "weeks"} at ${site.name}.` } }));
  }

  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ fontSize: 18, fontWeight: 700, color: PURPLE, marginBottom: 4 }}>Early drop-off &amp; late pickup</div>
      <p style={{ fontSize: 13, color: MUTED, margin: "0 0 12px" }}>
        Extra time before or after a camp, which families add for the week when they sign up. Early drop-off
        ends when camp starts and late pickup starts when camp ends, so you only choose the other time.
        Up to 12 children each week; it runs when 4 or more sign up. Early bird, sibling and code discounts
        don't apply to it.
      </p>
      {msg._all?.err && <div style={{ marginBottom: 12, color: "#991b1b", fontSize: 13 }}>{msg._all.err}</div>}

      {!loaded ? (
        <div style={{ fontSize: 13, color: MUTED }}>Loading…</div>
      ) : sites.length === 0 ? (
        <div style={{ padding: 20, background: PANEL, border: `1px dashed ${RULE}`, borderRadius: 12, color: MUTED, fontSize: 14 }}>
          No upcoming camps yet. Add a camp and it appears here.
        </div>
      ) : sites.map((site) => (
        <div key={site.id} style={{ marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: INK, margin: "0 0 6px" }}>{site.name}</div>
          <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12, overflow: "hidden" }}>
            {site.camps.map((p, i) => {
              const targets = copyTargets(site, p);
              const m = msg[p.id];
              return (
                <div key={p.id} style={{ padding: "12px 16px", borderTop: i ? `1px solid ${RULE}` : "none" }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: INK }}>
                    {p.first_session_date ? fmtDate(p.first_session_date) : ""} · {p.curriculum}
                  </div>
                  <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>
                    {p.start_time}-{p.end_time} · {daysIn(p)} {daysIn(p) === 1 ? "day" : "days"}
                    {p.status === "draft" ? " · not open yet" : ""}
                  </div>
                  {KINDS.map(({ kind, label, edgeLabel }) => {
                    const d = draft(p.id, kind);
                    const row = rowFor(p.id, kind);
                    const n = row && booked ? booked[row.id] ?? 0 : null;
                    return (
                      <div key={kind} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontSize: 13, color: INK, marginBottom: 6 }}>
                        <label style={{ display: "flex", gap: 6, alignItems: "center", minWidth: narrow ? "100%" : 140 }}>
                          <input type="checkbox" checked={d.on} disabled={busy === p.id}
                            onChange={(e) => setDraft(p.id, kind, { on: e.target.checked })} />
                          {label}
                        </label>
                        {d.on && (
                          <>
                            <span>{edgeLabel}</span>
                            <input type="time" value={d.time} disabled={busy === p.id} aria-label={`${label} ${edgeLabel}`}
                              onChange={(e) => setDraft(p.id, kind, { time: e.target.value })}
                              style={{ padding: "4px 6px", border: `1px solid ${RULE}`, borderRadius: 6 }} />
                            <span>$</span>
                            <input type="text" inputMode="decimal" value={d.dollars} disabled={busy === p.id} aria-label={`${label} price for the week`}
                              onChange={(e) => setDraft(p.id, kind, { dollars: e.target.value })}
                              style={{ width: 70, padding: "4px 6px", border: `1px solid ${RULE}`, borderRadius: 6 }} />
                            <span style={{ color: MUTED }}>for the week</span>
                          </>
                        )}
                        {n != null && n > 0 && (
                          <span style={{ fontSize: 12, fontWeight: 600 }}>{n === 1 ? "1 child booked" : `${n} children booked`}</span>
                        )}
                      </div>
                    );
                  })}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginTop: 4 }}>
                    <button type="button" disabled={busy === p.id || !dirty(p.id)} onClick={() => save(p)}
                      style={{ padding: "6px 14px", borderRadius: 8, border: "none", background: dirty(p.id) ? BRIGHT : "#c9c4ea", color: "#fff", fontWeight: 600, fontSize: 13, cursor: dirty(p.id) ? "pointer" : "default" }}>
                      {busy === p.id ? "Saving…" : "Save"}
                    </button>
                    {targets.length > 0 && (
                      <button type="button" disabled={busy === p.id} onClick={() => copyToSite(site, p)}
                        style={{ padding: "6px 12px", borderRadius: 8, border: `1px solid ${BRIGHT}`, background: "#fff", color: BRIGHT, fontWeight: 600, fontSize: 13, cursor: "pointer" }}>
                        Use for all {site.name} camps at {p.start_time}-{p.end_time} ({targets.length} more)
                      </button>
                    )}
                    {m?.ok && <span style={{ fontSize: 12, color: "#166534" }}>{m.ok}</span>}
                    {m?.err && <span style={{ fontSize: 12, color: "#991b1b" }}>{m.err}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}
