// Money > Camp pricing > "Early drop-off & late pickup" (migrations 20261222a +
// 20261229a, spec docs/specs/camp-addons.md).
//
// SET ONCE, THEN TICK THE SITES. The operator types the usual time and weekly
// price once and ticks which sites offer each. The database puts it on the
// right camp of every upcoming week there (and on camps added later), works out
// short weeks, and is the only writer of camp_addons. "Change" on a site is for
// the exceptions: that site's own time or price, or skipping one week.
//
// Writes are can_edit_org (RLS, and inside set_camp_addon_week_off); this section is inside CampPricing, which is
// already owner/admin-only. Families who booked keep what they paid for.

import { useEffect, useMemo, useState } from "react";
import { supabase } from "../../lib/supabase.js";
import { to24h, to12hText } from "../../lib/timeText.js";
import { todayIso } from "../../lib/studentBirthdate.js";
import { ADDON_KINDS, addonSites, siteAddonCamps, setupProblem, centsToDollars, dollarsToCents } from "../../lib/campAddonSetup.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const PANEL = "#fff";
const GREEN = "#166534";
const RED = "#991b1b";

const fmtDate = (d) =>
  new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const weeksText = (n) => `${n} ${n === 1 ? "week" : "weeks"}`;
const draftOf = (time, cents) => ({ time: time ? to24h(time) : "", dollars: centsToDollars(cents) });
const btn = (primary) => ({
  padding: "6px 14px", borderRadius: 8, fontWeight: 600, fontSize: 13, cursor: "pointer",
  border: primary ? "none" : `1px solid ${RULE}`, background: primary ? BRIGHT : "#fff", color: primary ? "#fff" : INK,
});
const BOOKED_NOTE = "Children already booked keep the price they paid. If you change a time, let their families know.";
const linkBtn = { border: "none", background: "none", padding: 0, color: BRIGHT, fontSize: 13, fontWeight: 600, cursor: "pointer" };

// A time and a weekly price on one line: the same fields for the usual and for
// one site's own.
function TimePrice({ label, edgeLabel, value, onChange, disabled }) {
  const box = { padding: "5px 6px", border: `1px solid ${RULE}`, borderRadius: 6, fontSize: 14 };
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", fontSize: 14, color: INK, marginBottom: 8 }}>
      <span style={{ width: 110, fontWeight: 600 }}>{label}</span>
      <span style={{ width: 32, color: MUTED }}>{edgeLabel}</span>
      <input type="time" value={value.time} disabled={disabled} aria-label={`${label} ${edgeLabel}`}
        onChange={(e) => onChange({ ...value, time: e.target.value })} style={box} />
      <span style={{ display: "inline-flex", gap: 8, alignItems: "center", whiteSpace: "nowrap" }}>
        $
        <input type="text" inputMode="decimal" value={value.dollars} disabled={disabled} aria-label={`${label} price for a week`}
          onChange={(e) => onChange({ ...value, dollars: e.target.value })} style={{ ...box, width: 64 }} />
        <span style={{ color: MUTED, fontSize: 13 }}>a week</span>
      </span>
    </div>
  );
}

export default function CampAddOns({ org, programs, narrow }) {
  const [data, setData] = useState(null); // { usual, ticks, rows, booked }
  const [loadErr, setLoadErr] = useState("");
  const [draft, setDraft] = useState({}); // kind -> typed usual, while edited
  const [busy, setBusy] = useState(null); // what is being saved
  const [msg, setMsg] = useState(null); // { at: 'usual' | site id, ok | err }
  const [open, setOpen] = useState(null); // site id whose exceptions are open
  const [own, setOwn] = useState({}); // kind -> only the fields typed for the open site

  async function load() {
    const [d, s, r] = await Promise.all([
      supabase.from("camp_addon_defaults").select("kind, outer_time, week_price_cents").eq("organization_id", org.id),
      supabase.from("camp_addon_sites").select("program_location_id, kind, offered, outer_time, week_price_cents").eq("organization_id", org.id),
      supabase.from("camp_addons").select("id, program_id, kind, start_time, end_time, price_cents, enabled, week_off").eq("organization_id", org.id),
    ]);
    if (d.error || s.error || r.error) {
      setLoadErr("Couldn't load early drop-off and late pickup. Please refresh the page.");
      return false;
    }
    // Children booked, by add-on. Only a hint beside a week, so a failed read
    // shows no number rather than "0".
    const b = await supabase.from("registration_addons").select("camp_addon_id, status, registrations!inner ( status )")
      .eq("organization_id", org.id).in("status", ["pending", "confirmed"]).eq("registrations.status", "confirmed");
    const booked = {};
    for (const x of b.data ?? []) booked[x.camp_addon_id] = (booked[x.camp_addon_id] ?? 0) + 1;
    setData({ usual: d.data ?? [], ticks: s.data ?? [], rows: r.data ?? [], booked });
    setLoadErr("");
    return true;
  }
  // programs: a camp saved elsewhere on this page can change which weeks have it.
  useEffect(() => { if (org?.id) load(); }, [org?.id, programs]); // eslint-disable-line react-hooks/exhaustive-deps

  const sites = useMemo(() => addonSites(programs, todayIso()), [programs]);

  const usualRow = (kind) => data?.usual.find((u) => u.kind === kind) ?? null;
  const tickRow = (siteId, kind) => data?.ticks.find((t) => t.program_location_id === siteId && t.kind === kind) ?? null;
  const usualValue = (kind) => draft[kind] ?? draftOf(usualRow(kind)?.outer_time, usualRow(kind)?.week_price_cents);
  const label = (kind) => ADDON_KINDS.find((k) => k.kind === kind).label;

  // Runs one save: write, read back, then say what happened. `write` returns an
  // error string or null. The database decides which camps change, so nothing
  // on screen is assumed - it is always read back.
  async function run(at, write, okText) {
    setBusy(at);
    setMsg(null);
    let err = null;
    try {
      err = await write();
      const fresh = await load();
      if (!err && !fresh) err = "Saved, but the page couldn't refresh. Please reload it.";
    } catch {
      err = "That didn't save. Please try again.";
    }
    setBusy(null);
    setMsg(err ? { at, err } : { at, ok: okText });
    return !err;
  }
  // Said only when it is true of someone.
  const keepIt = (rows) => (rows.some((r) => data.booked[r.id]) ? " Families who already booked it keep it." : "");
  const failed = (error) => (error ? "That didn't save. Please try again." : null);

  async function writeUsual(kinds) {
    for (const kind of kinds) {
      const problem = setupProblem(label(kind), usualValue(kind));
      if (problem) return problem;
    }
    const { error } = await supabase.from("camp_addon_defaults").upsert(kinds.map((kind) => ({
      organization_id: org.id, kind, outer_time: to12hText(usualValue(kind).time), week_price_cents: dollarsToCents(usualValue(kind).dollars),
    })), { onConflict: "organization_id,kind" });
    if (error) return failed(error);
    setDraft((d) => { const next = { ...d }; for (const k of kinds) delete next[k]; return next; });
    return null;
  }

  async function saveUsual() {
    await run("usual", () => writeUsual(ADDON_KINDS.map((k) => k.kind).filter((k) => draft[k])), "Saved.");
  }

  // Ticking a site uses the times and prices typed above, saving them first if
  // they haven't been: type, tick, done.
  async function tick(site, kind, on) {
    await run(site.id, async () => {
      const row = tickRow(site.id, kind);
      let savedUsual = false;
      if (on && (draft[kind] || (!usualRow(kind) && !(row?.outer_time && row?.week_price_cents)))) {
        const err = await writeUsual([kind]);
        if (err) return err;
        savedUsual = true;
      }
      const { error } = await supabase.from("camp_addon_sites").upsert(
        { organization_id: org.id, program_location_id: site.id, kind, offered: on },
        { onConflict: "program_location_id,kind" });
      if (error && savedUsual) return "Your time and price saved, but the tick didn't. Please try again.";
      // Its fields leave the screen, so nothing typed there may linger unsaved.
      if (!error && !on && open === site.id) setOwn((o) => { const { [kind]: _gone, ...rest } = o; return rest; });
      return failed(error);
    }, on ? "Saved." : `Saved. ${label(kind)} is off at ${site.name}.${keepIt(siteAddonCamps(site, kind, data.rows).map(({ row }) => row))}`);
  }

  function openSite(site) {
    // Typed but not saved: don't lose it by closing.
    // (Only fields still on screen count, so nothing can lock the page.)
    if (ADDON_KINDS.some(({ kind }) => own[kind] && tickRow(open, kind)?.offered)) { setMsg({ at: open, err: "Save your change here first, or choose Undo." }); return; }
    setMsg(null);
    setOwn({});
    setOpen(open === site.id ? null : site.id);
  }
  const ownValue = (site, kind) => {
    const t = tickRow(site.id, kind); const u = usualRow(kind);
    return { ...draftOf(t?.outer_time ?? u?.outer_time, t?.week_price_cents ?? u?.week_price_cents), ...own[kind] };
  };
  // Keep only what was changed, so saving a site's time never pins its price.
  function typeOwn(site, kind, value) {
    const now = ownValue(site, kind);
    const patch = {};
    for (const f of ["time", "dollars"]) if (value[f] !== now[f]) patch[f] = value[f];
    setMsg(null);
    setOwn((o) => ({ ...o, [kind]: { ...o[kind], ...patch } }));
  }
  async function saveOwn(site) {
    const kinds = ADDON_KINDS.map((k) => k.kind).filter((k) => own[k] && tickRow(site.id, k)?.offered);
    const ok = await run(site.id, async () => {
      for (const kind of kinds) {
        const problem = setupProblem(label(kind), ownValue(site, kind));
        if (problem) return problem;
      }
      // One write for both, so it saves entirely or not at all.
      const { error } = await supabase.from("camp_addon_sites").upsert(kinds.map((kind) => {
        const u = usualRow(kind); const t = tickRow(site.id, kind);
        const { time, dollars } = own[kind];
        const cents = dollars === undefined ? null : dollarsToCents(dollars);
        // Same as the usual = follow the usual, so a later change reaches it.
        // `offered` is left out: saving a price must never tick a site back on.
        return {
          organization_id: org.id, program_location_id: site.id, kind,
          outer_time: time === undefined ? t.outer_time : u && to24h(u.outer_time) === time ? null : to12hText(time),
          week_price_cents: dollars === undefined ? t.week_price_cents : u && u.week_price_cents === cents ? null : cents,
        };
      }), { onConflict: "program_location_id,kind" });
      return failed(error);
    }, `Saved for ${site.name}.`);
    if (ok) setOwn({});
  }
  async function skipWeek(site, row, camp, skip) {
    await run(site.id, async () => {
      const { data: on, error } = await supabase.rpc("set_camp_addon_week_off", { p_addon: row.id, p_off: skip });
      if (error) return failed(error);
      return !skip && !on ? `The week of ${fmtDate(camp.first_session_date)} stays off: that camp's hours don't fit any more, or another camp now runs right before or after it.` : null;
    }, skip ? `Saved. Off for the week of ${fmtDate(camp.first_session_date)}.${keepIt([row])}`
      : `Saved. On for the week of ${fmtDate(camp.first_session_date)}.`);
  }

  const note = (at) => (
    <div aria-live="polite" style={{ fontSize: 13, color: msg?.at === at && msg.err ? RED : GREEN }}>
      {busy === at ? <span style={{ color: MUTED }}>Saving…</span> : msg?.at === at ? msg.err || msg.ok : null}
    </div>
  );

  // One site + kind: the tick, and under it what families there see.
  function cell(site, { kind, label: name, edgeLabel }) {
    const t = tickRow(site.id, kind); const u = usualRow(kind);
    const on = !!t?.offered;
    const covered = siteAddonCamps(site, kind, data.rows);
    const live = covered.filter(({ row }) => row.enabled);
    const weeks = new Set(live.map(({ camp }) => camp.first_session_date)).size;
    const different = t?.outer_time || t?.week_price_cents;
    return (
      <div key={kind} style={{ flex: 1, minWidth: 0 }}>
        <label style={{ display: "flex", gap: narrow ? 6 : 8, alignItems: "center", fontSize: narrow ? 13 : 14, whiteSpace: "nowrap", color: INK, cursor: "pointer" }}>
          <input type="checkbox" checked={on} disabled={!!busy} onChange={(e) => tick(site, kind, e.target.checked)}
            aria-label={`${name} at ${site.name}`} style={{ width: 18, height: 18, margin: 0, flexShrink: 0 }} />
          {narrow ? name : on ? "On" : ""}
        </label>
        {on && (
          <div style={{ fontSize: 12, color: weeks ? MUTED : RED, marginTop: 2 }}>
            {weeks === 0 && covered.length ? "Every week is skipped."
              : weeks === 0 ? (kind === "early_dropoff"
                ? "No camp here fits yet. It has to start before camp does, by 3 hours at most."
                : "No camp here fits yet. It has to end after camp does, by 3 hours at most.")
              : <>
                  {weeks === site.weeks ? "" : `${weeks} of ${weeksText(site.weeks)}`}
                  {different ? `${weeks === site.weeks ? "" : " · "}${edgeLabel} ${t.outer_time ?? u?.outer_time}, $${centsToDollars(t.week_price_cents ?? u?.week_price_cents)}` : ""}
                </>}
          </div>
        )}
      </div>
    );
  }

  function exceptions(site) {
    const on = ADDON_KINDS.filter(({ kind }) => tickRow(site.id, kind)?.offered);
    if (!on.length) return null;
    return (
      <div style={{ marginTop: 12, padding: 12, background: "#faf9f6", borderRadius: 8 }}>
        <div style={{ fontSize: 13, color: MUTED, marginBottom: 8 }}>Time and price at {site.name} only</div>
        {on.map(({ kind, label: name, edgeLabel }) => (
          <TimePrice key={kind} label={name} edgeLabel={edgeLabel} value={ownValue(site, kind)} disabled={!!busy}
            onChange={(v) => typeOwn(site, kind, v)} />
        ))}
        {on.some(({ kind }) => own[kind] && siteAddonCamps(site, kind, data.rows).some(({ row }) => data.booked[row.id])) && (
          <div style={{ fontSize: 12, color: MUTED, marginBottom: 8 }}>{BOOKED_NOTE}</div>
        )}
        {Object.keys(own).length > 0 && (
          <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
            <button type="button" style={btn(true)} disabled={!!busy} onClick={() => saveOwn(site)}>Save for {site.name}</button>
            <button type="button" style={btn(false)} disabled={!!busy} onClick={() => { setOwn({}); setMsg(null); }}>Undo</button>
          </div>
        )}
        <div style={{ fontSize: 13, color: MUTED, margin: "12px 0 6px" }}>Untick a week to skip it</div>
        {on.map(({ kind, label: name }) => siteAddonCamps(site, kind, data.rows).map(({ camp, row }) => {
          const n = data.booked[row.id] ?? 0;
          return (
            <label key={row.id} style={{ display: "flex", gap: 8, fontSize: 13, color: INK, padding: "4px 0", cursor: "pointer" }}>
              <input type="checkbox" checked={!row.week_off} disabled={!!busy} onChange={(e) => skipWeek(site, row, camp, !e.target.checked)}
                style={{ width: 16, height: 16, margin: 0, flexShrink: 0, alignSelf: "flex-start" }} />
              <span>
                {fmtDate(camp.first_session_date)} · {name} {row.start_time} to {row.end_time} · ${centsToDollars(row.price_cents)}
                <span style={{ color: MUTED }}> · {camp.curriculum}</span>
                {n > 0 && <strong> · {n === 1 ? "1 child booked" : `${n} children booked`}</strong>}
              </span>
            </label>
          );
        }))}
      </div>
    );
  }

  // Only when a price or time families already bought at is being changed.
  const changesBooked = data && Object.keys(data.booked).length > 0 && ADDON_KINDS.some(({ kind }) => draft[kind] && usualRow(kind));
  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ fontSize: 18, fontWeight: 700, color: PURPLE, marginBottom: 4 }}>Early drop-off &amp; late pickup</div>
      <p style={{ fontSize: 13, color: MUTED, margin: "0 0 12px" }}>
        Type your usual times and prices, then tick the sites that offer it. Every camp week at that site is
        covered, including camps you add later. Prices are for 5 days, and shorter weeks cost less.
      </p>
      {loadErr && <div style={{ marginBottom: 12, color: RED, fontSize: 13 }}>{loadErr}</div>}
      {!data ? (loadErr ? null : <div style={{ fontSize: 13, color: MUTED }}>Loading…</div>)
        : sites.length === 0 ? (
          <div style={{ padding: 20, background: PANEL, border: `1px dashed ${RULE}`, borderRadius: 12, color: MUTED, fontSize: 14 }}>
            No upcoming camps yet. Add a camp and its site appears here.
          </div>
        ) : (
          <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 12, overflow: "hidden" }}>
            <div style={{ padding: 16 }}>
              {ADDON_KINDS.map(({ kind, label: name, edgeLabel }) => (
                <TimePrice key={kind} label={name} edgeLabel={edgeLabel} value={usualValue(kind)} disabled={!!busy}
                  onChange={(v) => { setMsg(null); setDraft((d) => ({ ...d, [kind]: v })); }} />
              ))}
              {Object.keys(draft).length > 0 && (
                <>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" style={btn(true)} disabled={!!busy} onClick={saveUsual}>Save times and prices</button>
                    <button type="button" style={btn(false)} disabled={!!busy} onClick={() => { setDraft({}); setMsg(null); }}>Undo</button>
                  </div>
                  {changesBooked && (
                    <div style={{ fontSize: 12, color: MUTED, marginTop: 6 }}>
                      {BOOKED_NOTE}
                    </div>
                  )}
                </>
              )}
              {note("usual")}
            </div>
            {!narrow && (
              <div style={{ display: "flex", gap: 12, padding: "0 16px 8px", fontSize: 12, color: MUTED }}>
                <span style={{ flex: 1.4 }}>Which sites offer it?</span>
                {ADDON_KINDS.map((k) => <span key={k.kind} style={{ flex: 1 }}>{k.label}</span>)}
                <span style={{ width: 56 }} />
              </div>
            )}
            {sites.map((site) => (
              <div key={site.id} style={{ padding: "12px 16px", borderTop: `1px solid ${RULE}` }}>
                <div style={{ display: "flex", flexWrap: narrow ? "wrap" : "nowrap", gap: 12, alignItems: "flex-start" }}>
                  <div style={{ flex: narrow ? "1 1 100%" : 1.4, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>{site.name}</div>
                    <div style={{ fontSize: 12, color: MUTED }}>{weeksText(site.weeks)}</div>
                  </div>
                  {ADDON_KINDS.map((k) => cell(site, k))}
                  <div style={{ width: 56, textAlign: "right" }}>
                    {ADDON_KINDS.some(({ kind }) => tickRow(site.id, kind)?.offered) && (
                      <button type="button" style={linkBtn} aria-expanded={open === site.id} aria-label={`${open === site.id ? "Close" : "Change"} ${site.name}`}
                        onClick={() => openSite(site)}>{open === site.id ? "Close" : "Change"}</button>
                    )}
                  </div>
                </div>
                {note(site.id)}
                {open === site.id && exceptions(site)}
              </div>
            ))}
          </div>
        )}
    </div>
  );
}
