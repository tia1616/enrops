// src/pages/admin/DuplicateChildren.jsx
// /admin/rosters/duplicate-children - "Children listed more than once".
//
// When a family registers again, checkout creates a new child record, so one
// child can end up with several. This screen is the norm every comparable
// platform uses (CampSite, Playground, Sandbox, Planning Center, ASQ): a list of
// likely duplicates, a side-by-side choice of which answers to keep, one merge,
// and "Not the same child" to stop suggesting a group (it comes back only if a
// new record for that child is added; merge_students then refuses the group).
//
// The database does all the moving (merge_students, migration 20261204a) in one
// transaction and reads every value itself; the screen only sends WHICH copy
// each answer comes from. The rules for what is asked and pre-selected live in
// src/lib/duplicateChildren.js and are unit-tested.
//
// Owner/admin only, matching Rosters' add/upload controls AND the database
// check (is_org_owner_or_admin) - one rule in both places.

import { useEffect, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { supabase } from "../../lib/supabase";
import {
  differingFields, pickKeeper, optionsFor, defaultChoices, choicesPayload,
  mergeErrorMessage, regStatusLabel, isMergeable, mergeableCount,
} from "../../lib/duplicateChildren.js";

const BRIGHT = "#5847C9";
const CREAM = "#FBFBFB";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const OK = "#3a7c3a";
const RED = "#b53737";
// Same amber pair as EarlyReleaseChoice / InstructorDocuments: "needs a person".
const AMBER_INK = "#a16207";
const AMBER_BG = "#fefce8";

function childName(c) {
  return [c?.first_name, c?.last_name].map((x) => (x ?? "").trim()).filter(Boolean).join(" ") || "Unnamed child";
}
function fmtDay(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  // With the time: copies made by a retried checkout are often minutes apart on
  // the same day, and the date alone reads as two identical records.
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}
function groupKey(g) {
  return (g.children ?? []).map((c) => c.id).sort().join(",");
}

export default function DuplicateChildren() {
  const { org, orgMember } = useOutletContext() ?? {};
  const canManage = orgMember?.role === "owner" || orgMember?.role === "admin";
  const [groups, setGroups] = useState(null); // null = loading
  const [error, setError] = useState("");
  const [openKey, setOpenKey] = useState(null);
  // { [groupKey]: text } - what just happened, shown WHERE the group was. The
  // operator clicks Merge at the bottom of an open group, so a message at the
  // top of the page would be off-screen on any list longer than a few rows.
  const [done, setDone] = useState({});

  useEffect(() => {
    if (!org?.id || !canManage) return;
    let cancelled = false;
    (async () => {
      setGroups(null);
      setError("");
      const { data, error: e } = await supabase.rpc("find_duplicate_students", { p_organization_id: org.id });
      if (cancelled) return;
      if (e) {
        console.error("[DuplicateChildren] load failed", e);
        setError("Couldn't load the list. Please refresh the page.");
        setGroups([]);
        return;
      }
      setGroups(Array.isArray(data) ? data : []);
    })();
    return () => { cancelled = true; };
  }, [org?.id, canManage]);

  function finish(key, text) {
    setDone((d) => ({ ...d, [key]: text }));
    setOpenKey(null);
    // The open group collapses to one line, so the page shrinks under the
    // pointer; bring the confirmation into view.
    requestAnimationFrame(() => {
      document.getElementById(`dup-${key}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }

  const remaining = (groups ?? []).filter((g) => !done[groupKey(g)]);
  // The same number the Rosters nudge shows: groups that can be merged here.
  const toReview = mergeableCount(remaining);

  return (
    <div style={{ maxWidth: 920 }}>
      <Link to="/admin/rosters" style={{ color: BRIGHT, fontSize: 14, textDecoration: "none" }}>
        &larr; Rosters
      </Link>
      <header style={{ margin: "10px 0 18px" }}>
        <h1 style={{ fontSize: 26, fontWeight: 700, color: INK, margin: 0, letterSpacing: -0.3 }}>
          Children listed more than once
        </h1>
        <p style={{ color: MUTED, marginTop: 6, fontSize: 14, lineHeight: 1.5 }}>
          When a family registers again, enrops can end up with a second record for the same child.
          Merging puts their classes, attendance, and pickup lists on one record.
        </p>
      </header>

      {!canManage && (
        <p style={{ color: MUTED, fontSize: 14 }}>Only owners and admins can merge children.</p>
      )}

      {error && (
        <div role="alert" style={{ background: `${RED}1A`, color: RED, padding: 12, borderRadius: 6, fontSize: 13, marginBottom: 14 }}>
          {error}
        </div>
      )}

      {canManage && groups === null && <p style={{ color: MUTED, fontSize: 14 }}>Loading&hellip;</p>}

      {canManage && groups && remaining.length === 0 && !error && (
        <p style={{ color: MUTED, fontSize: 14 }}>
          {groups.length ? "That's all of them. " : ""}Every child has one record.
        </p>
      )}

      {canManage && toReview > 0 && (
        <p style={{ color: MUTED, fontSize: 13, margin: "0 0 10px" }}>
          {toReview} {toReview === 1 ? "child has" : "children have"} more than one record.
        </p>
      )}

      {canManage && (groups ?? []).map((g) => {
        const key = groupKey(g);
        const open = openKey === key;
        const first = g.children?.[0];
        if (done[key]) {
          return (
            <div key={key} id={`dup-${key}`} role="status"
              style={{ background: `${OK}14`, color: OK, padding: "12px 14px", borderRadius: 8, fontSize: 14, marginBottom: 10 }}>
              {done[key]}
            </div>
          );
        }
        return (
          <section key={key} style={{ border: `1px solid ${RULE}`, borderRadius: 8, background: "#fff", marginBottom: 10 }}>
            <button
              type="button"
              onClick={() => setOpenKey(open ? null : key)}
              aria-expanded={open}
              style={{
                width: "100%", textAlign: "left", background: "none", border: "none", cursor: "pointer",
                padding: "12px 14px", display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap",
              }}
            >
              <span style={{ fontWeight: 600, color: INK, fontSize: 15 }}>{childName(first)}</span>
              <span style={{ color: MUTED, fontSize: 13 }}>
                {g.parent_name || g.parent_email || "Family"} &middot; {g.children.length} records
              </span>
              {isMergeable(g) || open ? (
                <span style={{ marginLeft: "auto", color: BRIGHT, fontSize: 13 }}>{open ? "Close" : "Review"}</span>
              ) : (
                <span style={{
                  marginLeft: "auto", color: AMBER_INK, background: AMBER_BG, border: `1px solid ${AMBER_INK}55`,
                  borderRadius: 999, padding: "2px 10px", fontSize: 12, fontWeight: 600,
                }}>
                  enrops support will merge
                </span>
              )}
            </button>
            {open && <GroupMerge group={g} onDone={(text) => finish(key, text)} />}
          </section>
        );
      })}
    </div>
  );
}

function GroupMerge({ group, onDone }) {
  const children = group.children ?? [];
  const keeper = pickKeeper(children);
  const fields = differingFields(children);
  const [choices, setChoices] = useState(() => defaultChoices(children));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = childName(keeper);
  const blocked = !isMergeable(group);

  async function merge() {
    setBusy(true);
    setError("");
    const mergeIds = children.filter((c) => c.id !== keeper.id).map((c) => c.id);
    const { error: e } = await supabase.rpc("merge_students", {
      p_keep_id: keeper.id,
      p_merge_ids: mergeIds,
      p_choices: choicesPayload(choices, keeper.id),
    });
    setBusy(false);
    if (e) {
      console.error("[DuplicateChildren] merge failed", e);
      setError(mergeErrorMessage(e));
      return;
    }
    // No class count: registrations are not classes (a retried checkout leaves
    // two registrations for ONE class), and "2 classes" would be false.
    onDone(`Merged. ${name} now has one record.`);
  }

  async function dismiss() {
    setBusy(true);
    setError("");
    const { error: e } = await supabase.rpc("dismiss_duplicate_students", { p_student_ids: children.map((c) => c.id) });
    setBusy(false);
    if (e) {
      console.error("[DuplicateChildren] dismiss failed", e);
      setError(mergeErrorMessage(e, "dismiss"));
      return;
    }
    onDone(`Kept separate. These records won't be suggested again unless a new record for ${name} is added.`);
  }

  return (
    <div style={{ borderTop: `1px solid ${RULE}`, padding: "12px 14px 16px", background: CREAM }}>
      <h3 style={{ fontSize: 14, margin: "0 0 8px", color: INK }}>What&rsquo;s on each record</h3>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10, marginBottom: 16 }}>
        {children.map((c) => (
          <div key={c.id} style={{ background: "#fff", border: `1px solid ${RULE}`, borderRadius: 6, padding: 10, fontSize: 13 }}>
            <div style={{ fontWeight: 600, color: INK }}>{childName(c)}</div>
            <div style={{ color: MUTED, marginBottom: 6 }}>Created {fmtDay(c.created_at)}</div>
            {(c.registrations ?? []).length === 0
              ? <div style={{ color: MUTED }}>No classes</div>
              : (
                <ul style={{ margin: 0, paddingLeft: 16 }}>
                  {c.registrations.map((r) => (
                    <li key={r.id} style={{ marginBottom: 2 }}>
                      {r.label} <span style={{ color: MUTED }}>&middot; {regStatusLabel(r)}</span>
                    </li>
                  ))}
                </ul>
              )}
            {c.attendance_count > 0 && (
              <div style={{ color: MUTED, marginTop: 4 }}>
                Attendance taken {c.attendance_count} {c.attendance_count === 1 ? "time" : "times"}
              </div>
            )}
            <ContactLine label="Can pick up" list={c.contacts} role="authorized_pickup" />
            <ContactLine label="Do not release to" list={c.contacts} role="do_not_release" />
            <ContactLine label="Guardians" list={c.contacts} role="guardian" />
          </div>
        ))}
      </div>

      {!blocked && <>
      <h3 style={{ fontSize: 14, margin: "0 0 4px", color: INK }}>
        {fields.length ? "Choose what to keep" : "These records match"}
      </h3>
      <p style={{ color: MUTED, fontSize: 13, margin: "0 0 10px", lineHeight: 1.5 }}>
        {fields.length
          ? "Only the answers that differ are shown. We pre-selected one for you, and kept every allergy and medical note, and any EpiPen “Yes”, when the records disagree. Change anything that looks wrong."
          : "Nothing to choose. Merging keeps everything."}
        {" "}Classes, attendance, and pickup and do-not-release lists from every record are combined.
      </p>

      {fields.map((f) => (
        <fieldset key={f.key} style={{ border: "none", padding: 0, margin: "0 0 12px" }}>
          <legend style={{ fontSize: 13, fontWeight: 600, color: INK, marginBottom: 4 }}>{f.label}</legend>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {optionsFor(f, children).map((o) => (
              <label key={o.value} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14, color: INK, cursor: "pointer" }}>
                <input
                  type="radio"
                  name={`${group.parent_id}-${f.key}`}
                  value={o.value}
                  checked={choices[f.key] === o.value}
                  onChange={() => setChoices((c) => ({ ...c, [f.key]: o.value }))}
                  style={{ marginTop: 3 }}
                />
                <span style={{ color: o.both ? BRIGHT : INK, overflowWrap: "anywhere" }}>{o.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      </>}

      {error && (
        <div role="alert" style={{ background: `${RED}1A`, color: RED, padding: 10, borderRadius: 6, fontSize: 13, margin: "8px 0" }}>
          {error}
        </div>
      )}

      {/* Blocked: no Merge (the database refuses it) and no "Not the same
          child" (it dismisses every pair, so it would hide the real duplicate). */}
      {blocked ? (
        <p style={{
          color: AMBER_INK, background: AMBER_BG, border: `1px solid ${AMBER_INK}55`, borderRadius: 6,
          fontSize: 13, margin: "8px 0", padding: "10px 12px", lineHeight: 1.5,
        }}>
          Two of these records were marked &ldquo;Not the same child&rdquo; earlier, so we can&rsquo;t tell
          which copy belongs to which child. Email{" "}
          <a href="mailto:hello@enrops.com" style={{ color: AMBER_INK, fontWeight: 600 }}>hello@enrops.com</a>
          {" "}with the child&rsquo;s name and we&rsquo;ll merge the right ones for you.
        </p>
      ) : (
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
        <button
          type="button"
          onClick={merge}
          disabled={busy}
          style={{
            background: BRIGHT, color: "#fff", border: "none", borderRadius: 6, padding: "9px 16px",
            fontSize: 14, fontWeight: 600, cursor: busy ? "default" : "pointer", opacity: busy ? 0.6 : 1,
          }}
        >
          {busy ? "Working…" : "Merge into one record"}
        </button>
        <button
          type="button"
          onClick={dismiss}
          disabled={busy}
          style={{
            background: "#fff", color: INK, border: `1px solid ${RULE}`, borderRadius: 6, padding: "9px 16px",
            fontSize: 14, cursor: busy ? "default" : "pointer",
          }}
        >
          Not the same child
        </button>
        <span style={{ color: MUTED, fontSize: 12 }}>Merging can&rsquo;t be undone.</span>
      </div>
      )}
    </div>
  );
}

function ContactLine({ label, list, role }) {
  const names = (list ?? []).filter((c) => c.role === role)
    .map((c) => [c.first_name, c.last_name].filter(Boolean).join(" ").trim()).filter(Boolean);
  if (!names.length) return null;
  return (
    <div style={{ marginTop: 4 }}>
      <span style={{ color: MUTED }}>{label}:</span> {names.join(", ")}
    </div>
  );
}
