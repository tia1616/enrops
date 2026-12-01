// /partner/safety - "Your providers' safety record" (spec v3 H1). Was the
// partner home until the menu (Jessica 2026-12-01); now one of five places.
// One row per provider sharing with this partner, worst first, the way
// vendor-compliance tools (TrustLayer, Covera, Aclaimant) show it: a table of
// status chips you scan, then open a provider for the detail.

import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { listPartnerInstructors, listPartnerRequirements } from "../../lib/partnerPortal.js";
import { listProviderDocuments } from "../../lib/providerDocuments.js";
import { providerSummary, requiredKeys } from "../../lib/partnerPortalLogic.js";
import { formatDate } from "../../lib/providerDocumentLogic.js";
import { PartnerPage, partnerNamesOf, todayIso } from "./partnerShared.jsx";
import { RequirementsCell, InstructorsCell } from "./ProviderRecord.jsx";
import InvitePanel from "./InvitePanel.jsx";

/**
 * One row per provider: { m, summary, listUnknown }. Shared with Home, which
 * lists what needs attention from the same summary. Resolves to
 * { rows, failed: [provider names] }.
 */
export async function loadSafetyRows(memberships) {
  const today = todayIso();
  // Documents are fetched once per provider; instructors once per partner row.
  const docsByOrg = new Map();
  for (const m of memberships) {
    if (!docsByOrg.has(m.organization_id)) docsByOrg.set(m.organization_id, listProviderDocuments(m.organization_id));
  }
  // allSettled, not all: one provider's failed read must not hide the others.
  const results = await Promise.allSettled(memberships.map(async (m) => {
    const [docs, instructors, requirements] = await Promise.all([
      docsByOrg.get(m.organization_id),
      listPartnerInstructors(m.partner_id),
      // A list that fails to load counts everything (requiredKeys(null)):
      // the row shows too much rather than hiding a gap.
      listPartnerRequirements(m.partner_id).catch(() => null),
    ]);
    return {
      m,
      listUnknown: !Array.isArray(requirements) || requirements.length === 0,
      summary: providerSummary({
        docs, instructors, partnerId: m.partner_id, orgName: m.organization_name, today, required: requiredKeys(requirements),
      }),
    };
  }));
  return {
    rows: results.filter((r) => r.status === "fulfilled").map((r) => r.value),
    failed: results.map((r, i) => (r.status === "rejected" ? memberships[i].organization_name : null)).filter(Boolean),
  };
}

export default function PartnerSafety() {
  return <PartnerPage loadingText="Loading your providers…">{(memberships, user) => <Safety memberships={memberships} user={user} />}</PartnerPage>;
}

function Safety({ memberships, user }) {
  const [rows, setRows] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [site, setSite] = useState("");

  useEffect(() => {
    setRows(null);
    setLoadError("");
    let cancelled = false;
    loadSafetyRows(memberships).then(({ rows: r, failed }) => {
      if (cancelled) return;
      setRows(r);
      if (failed.length) setLoadError(`Couldn't load ${failed.join(", ")} right now. Try refreshing.`);
    });
    return () => { cancelled = true; };
  }, [memberships]);

  const sites = useMemo(() => [...new Set((rows ?? []).flatMap((r) => r.summary.sites))].sort(), [rows]);
  const shown = useMemo(() => {
    const list = (rows ?? []).filter((r) => !site || r.summary.sites.includes(site));
    return list.sort((a, b) => a.summary.rank - b.summary.rank || a.m.organization_name.localeCompare(b.m.organization_name));
  }, [rows, site]);

  return (
    <>
      <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
      {/* Spec v3 header, word for word. Never "vendor compliance". */}
      <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Your providers' safety record</h1>
      {/* The site's language (Arielle 2026-10-29), word for word. */}
      <p className="mt-1 text-base font-semibold text-j2s-ink/80">Every adult in the room, accounted for.</p>
      <p className="mt-1 text-sm text-j2s-ink/60">
        One current safety record for every outside youth provider who works in a host's buildings, free for the parks,
        schools and programs that host them.
      </p>

      {/* Spec v3 H4. Renders nothing while invites are off. */}
      <InvitePanel userId={user.id} />

      {sites.length > 1 && (
        <label className="mt-6 flex items-center gap-2 text-sm text-j2s-ink/70">
          Site
          <select value={site} onChange={(e) => setSite(e.target.value)} className="input-field max-w-xs py-1.5">
            <option value="">All sites</option>
            {sites.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
      )}

      {loadError && <p className="error-text mt-4">{loadError}</p>}
      {(rows ?? []).some((r) => r.listUnknown) && (
        <p className="mt-3 text-xs text-j2s-ink/50">Showing every standard requirement: your list couldn't be loaded just now.</p>
      )}

      {rows === null ? (
        <p className="mt-8 text-j2s-ink/60">Loading your providers…</p>
      ) : (
        <>
          {/* Desktop: the table. */}
          <div className="mt-6 hidden overflow-x-auto rounded-2xl bg-white shadow-card md:block">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-j2s-ink/10 text-xs uppercase tracking-wide text-j2s-ink/50">
                <tr>
                  <th className="px-4 py-3 font-semibold">Provider</th>
                  <th className="px-4 py-3 font-semibold">Requirements</th>
                  <th className="px-4 py-3 font-semibold">Instructors</th>
                  <th className="px-4 py-3 font-semibold">Last change</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-j2s-ink/10">
                {shown.map(({ m, summary: s }) => (
                  <tr key={m.partner_id} className="hover:bg-j2s-purple-soft/40">
                    <td className="px-4 py-3">
                      <Link to={`/partner/${m.partner_id}#safety`} className="font-semibold text-j2s-purple hover:underline">{m.organization_name}</Link>
                      {s.sites.length > 0 && <div className="text-xs text-j2s-ink/50">{s.sites.join(", ")}</div>}
                    </td>
                    <td className="px-4 py-3"><RequirementsCell s={s} /></td>
                    <td className="px-4 py-3"><InstructorsCell s={s} /></td>
                    <td className="px-4 py-3 text-j2s-ink/60">{s.lastChange ? formatDate(s.lastChange) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Phone: the same rows as cards. */}
          <div className="mt-6 space-y-3 md:hidden">
            {shown.map(({ m, summary: s }) => (
              <Link key={m.partner_id} to={`/partner/${m.partner_id}#safety`} className="block rounded-2xl bg-white p-4 shadow-card">
                <div className="font-semibold text-j2s-purple">{m.organization_name}</div>
                {s.sites.length > 0 && <div className="text-xs text-j2s-ink/50">{s.sites.join(", ")}</div>}
                <dl className="mt-3 grid grid-cols-[auto,1fr] gap-x-4 gap-y-2 text-sm">
                  <dt className="text-j2s-ink/60">Requirements</dt><dd><RequirementsCell s={s} /></dd>
                  <dt className="text-j2s-ink/60">Instructors</dt><dd><InstructorsCell s={s} /></dd>
                  <dt className="text-j2s-ink/60">Last change</dt><dd className="text-j2s-ink/70">{s.lastChange ? formatDate(s.lastChange) : "—"}</dd>
                </dl>
              </Link>
            ))}
          </div>
        </>
      )}
    </>
  );
}
