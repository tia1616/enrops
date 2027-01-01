// PlanNotice - the line above every admin page when a business has a plan to pick,
// or a Pro payment that failed. Owners and admins only (AdminLayout decides).
// Renders nothing for everyone else, and nothing if the read fails: a missing
// notice is safe because the same message also goes out by email.

import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { planNotice } from "../lib/planCopy.js";

const TONES = {
  info: { bg: "#F2F0FF", border: "#cfc8f5" },
  warning: { bg: "#FFF7E0", border: "#f0e2a8" },
};

export default function PlanNotice({ org }) {
  const [summary, setSummary] = useState(null);
  const { pathname } = useLocation();
  const orgId = org?.id;
  const plan = org?.platform_plan;
  const mayHaveOne = org?.instructor_pay_model === "enrops_platform" && (plan === "trial" || plan === "pro");

  useEffect(() => {
    if (!orgId || !mayHaveOne) { setSummary(null); return undefined; }
    let live = true;
    supabase.rpc("plan_summary", { p_org: orgId }).then(({ data, error }) => {
      if (!live) return;
      if (error) console.warn("[PlanNotice]", error.message);
      setSummary(error ? null : data);
    });
    return () => { live = false; };
  }, [orgId, plan, mayHaveOne]);

  const n = planNotice(summary);
  // The Plan page says it all itself.
  if (!n || !mayHaveOne || pathname === "/admin/plan") return null;
  const t = TONES[n.tone];
  return (
    <div role="status" style={{
      display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12,
      background: t.bg, border: `1px solid ${t.border}`, borderRadius: 12, padding: "14px 16px", marginBottom: 22,
      fontFamily: "'Poppins', system-ui, sans-serif",
    }}>
      <div style={{ flex: "1 1 260px", minWidth: 0 }}>
        <div style={{ fontSize: 15, fontWeight: 700, color: "#1C004F" }}>{n.title}</div>
        <p style={{ fontSize: 13.5, color: "#3a3340", lineHeight: 1.5, margin: "4px 0 0" }}>{n.body}</p>
      </div>
      <Link to="/admin/plan" style={{
        display: "inline-flex", alignItems: "center", minHeight: 44, padding: "0 16px", borderRadius: 8,
        background: "#5847C9", color: "#fff", fontSize: 14, fontWeight: 600, textDecoration: "none",
      }}>{n.cta}</Link>
    </div>
  );
}
