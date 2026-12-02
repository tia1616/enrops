// /admin/platform/ennie-questions
//
// Every question a provider asked Ennie, newest first, so Jessica and Arielle
// can see what providers ask and where the guides fall short (Arielle
// 2026-11-30: "For you to access questions, I could add a page to the admin
// view"; Jessica: "yes that works!"). Filters: everything, the ones Ennie
// couldn't answer (answered = false: the guides had nothing, a candidate for a
// new guide), and the thumbs down.
//
// PLATFORM ADMINS ONLY, same shape as RevenueByState.jsx: this component
// checks platform_admins before rendering, and the boundary is the table's own
// RLS (ennie_questions_own_read: your own rows, or every row for
// is_platform_admin()). The UI check is convenience, not the boundary.
// Business names come from organizations, whose read policy also lets a
// platform admin see every org. Who asked is not shown: org_members has no
// platform-admin read, and the business plus the page is enough to follow up.
// Read only.

import { useEffect, useMemo, useState } from "react";
import { supabase } from "../../../lib/supabase.js";

const PURPLE = "#1C004F";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";
const PANEL = "#fff";
const FLAG = "#B3261E";
const AMBER = "#8a5a00";

const LIMIT = 500;

const FILTERS = [
  { key: "all", label: "All questions" },
  { key: "unanswered", label: "Couldn't answer" },
  { key: "down", label: "Thumbs down" },
];

function fmtWhen(ts) {
  return new Date(ts).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function Chip({ color, children }) {
  return (
    <span style={{ display: "inline-block", border: `1px solid ${color}`, color, borderRadius: 999, padding: "1px 8px", fontSize: 12, fontWeight: 600, marginRight: 6 }}>
      {children}
    </span>
  );
}

export default function EnnieQuestions() {
  const [adminCheck, setAdminCheck] = useState("loading"); // loading | denied | ok
  const [rows, setRows] = useState(null);
  const [orgNames, setOrgNames] = useState({});
  const [loadErr, setLoadErr] = useState("");
  const [filter, setFilter] = useState("all");
  const [open, setOpen] = useState(() => new Set());

  useEffect(() => {
    (async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) { setAdminCheck("denied"); return; }
      const { data: adminRow } = await supabase
        .from("platform_admins")
        .select("auth_user_id")
        .eq("auth_user_id", session.user.id)
        .maybeSingle();
      setAdminCheck(adminRow ? "ok" : "denied");
    })();
  }, []);

  useEffect(() => {
    if (adminCheck !== "ok") return;
    (async () => {
      const { data, error } = await supabase
        .from("ennie_questions")
        .select("id, organization_id, audience, question, answer, answered, sources, rating, page_path, created_at")
        .order("created_at", { ascending: false })
        .limit(LIMIT);
      if (error) {
        console.error("[EnnieQuestions] load failed", error);
        setLoadErr("Couldn't load the questions. Refresh to try again.");
        setRows([]);
        return;
      }
      setRows(data ?? []);
      const ids = [...new Set((data ?? []).map((r) => r.organization_id))];
      if (ids.length) {
        const { data: orgs, error: orgErr } = await supabase.from("organizations").select("id, name").in("id", ids);
        if (orgErr) console.error("[EnnieQuestions] org names failed", orgErr);
        setOrgNames(Object.fromEntries((orgs ?? []).map((o) => [o.id, o.name])));
      }
    })();
  }, [adminCheck]);

  const counts = useMemo(() => ({
    all: rows?.length ?? 0,
    unanswered: rows?.filter((r) => !r.answered).length ?? 0,
    down: rows?.filter((r) => r.rating === -1).length ?? 0,
  }), [rows]);

  const shown = useMemo(() => (rows ?? []).filter((r) =>
    filter === "unanswered" ? !r.answered : filter === "down" ? r.rating === -1 : true), [rows, filter]);

  if (adminCheck === "loading") {
    return <div style={{ color: MUTED, padding: 24 }}>Checking platform-admin access…</div>;
  }
  if (adminCheck === "denied") {
    return (
      <div style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 8, padding: 24, maxWidth: 520 }}>
        <h2 style={{ marginTop: 0, color: PURPLE }}>Platform admin only</h2>
        <p style={{ color: INK, fontSize: 14 }}>
          This screen shows questions from every business on enrops, so it's restricted to
          platform admins.
        </p>
      </div>
    );
  }

  const toggle = (id) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return (
    <div style={{ maxWidth: 900 }}>
      <h1 style={{ color: PURPLE, margin: "0 0 4px", fontSize: 24 }}>Questions asked to Ennie</h1>
      <p style={{ color: MUTED, fontSize: 14, margin: "0 0 16px", maxWidth: 700 }}>
        Every question a provider or a partner asked Ennie, newest first. "Couldn't answer" means
        the Help guides had nothing on it, so it's a good candidate for a new guide.
      </p>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 16 }}>
        {FILTERS.map((f) => {
          const on = filter === f.key;
          return (
            <button key={f.key} type="button" onClick={() => setFilter(f.key)} aria-pressed={on}
              style={{ border: `1px solid ${PURPLE}`, background: on ? PURPLE : PANEL, color: on ? "#fff" : PURPLE, borderRadius: 999, padding: "6px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
              {f.label} ({counts[f.key]})
            </button>
          );
        })}
      </div>

      {loadErr && (
        <div style={{ background: "#fdecea", border: `1px solid ${FLAG}`, color: FLAG, borderRadius: 8, padding: 12, marginBottom: 16, fontSize: 14 }}>
          {loadErr}
        </div>
      )}

      {rows === null ? (
        <div style={{ color: MUTED }}>Loading…</div>
      ) : loadErr ? null : shown.length === 0 ? (
        <div style={{ color: MUTED }}>
          {filter === "all" ? "No one has asked Ennie anything yet." : "None of these yet."}
        </div>
      ) : (
        <div style={{ display: "grid", gap: 10 }}>
          {shown.map((r) => {
            const isOpen = open.has(r.id);
            return (
              <div key={r.id} style={{ background: PANEL, border: `1px solid ${RULE}`, borderRadius: 8, padding: 14 }}>
                <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8, fontSize: 12, color: MUTED, marginBottom: 6 }}>
                  {/* A partner (a park, a school) asks about the partner portal and is
                      answered from the partner guides; organization_id is the provider
                      whose partner they are (20261202p). */}
                  <span>
                    {r.audience === "partner"
                      ? `A partner of ${orgNames[r.organization_id] || "a business"}`
                      : (orgNames[r.organization_id] || "A business")}
                    {r.page_path ? ` · asked on ${r.page_path}` : ""}
                  </span>
                  <span>{fmtWhen(r.created_at)}</span>
                </div>
                <div style={{ color: INK, fontSize: 15, fontWeight: 600, marginBottom: 6, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{r.question}</div>
                <div style={{ marginBottom: 6 }}>
                  {!r.answered && <Chip color={AMBER}>Couldn't answer</Chip>}
                  {r.rating === -1 && <Chip color={FLAG}>Thumbs down</Chip>}
                  {r.rating === 1 && <Chip color="#1e7a3c">Thumbs up</Chip>}
                </div>
                {r.answer && (
                  <>
                    <button type="button" onClick={() => toggle(r.id)} aria-expanded={isOpen}
                      style={{ background: "none", border: "none", padding: 0, color: PURPLE, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                      {isOpen ? "Hide Ennie's answer" : "Show Ennie's answer"}
                    </button>
                    {isOpen && (
                      <div style={{ marginTop: 8, color: INK, fontSize: 14, whiteSpace: "pre-wrap", overflowWrap: "anywhere", borderLeft: `3px solid ${RULE}`, paddingLeft: 10 }}>
                        {r.answer}
                        {r.sources?.length > 0 && (
                          <div style={{ marginTop: 8, color: MUTED, fontSize: 12 }}>From the guides: {r.sources.join(", ")}</div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {rows.length === LIMIT && (
            <div style={{ color: MUTED, fontSize: 12 }}>Showing the newest {LIMIT}.</div>
          )}
        </div>
      )}
    </div>
  );
}
