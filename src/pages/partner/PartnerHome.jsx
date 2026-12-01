// /partner - the partner Home (the partner menu, Jessica 2026-12-01: "i can't
// glance at it and know where to find things"). What a park coordinator opens
// it for, in order: what's running at their sites, anything that needs them,
// and a way to reach each provider. Everything else is one tap away in the
// menu: Classes, Flyers, Safety (the record table that used to be this page),
// Settings.

import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { listPartnerClasses } from "../../lib/partnerPortal.js";
import { classesAtAGlance, glanceText } from "../../lib/partnerClasses.js";
import { totalGlance, attentionItems } from "../../lib/partnerHomeLogic.js";
import { PartnerPage, partnerNamesOf, todayIso } from "./partnerShared.jsx";
import { loadSafetyRows } from "./PartnerSafety.jsx";
import { loadProviderMarketing, gapText } from "./PartnerFlyers.jsx";
import { sortedByProvider } from "./PartnerClasses.jsx";
import PartnerMessageModal, { MessageButton } from "./PartnerMessageModal.jsx";

export default function PartnerHome() {
  return <PartnerPage loadingText="Loading your providers…">{(memberships) => <Home memberships={memberships} />}</PartnerPage>;
}

function Home({ memberships }) {
  // Each part loads on its own, so a slow safety read never holds up the classes.
  const [glances, setGlances] = useState(null);    // Map partner_id -> glance | null
  const [safety, setSafety] = useState(null);      // { rows, failed }
  const [marketing, setMarketing] = useState(null); // { rows: [{ m, gaps }], failed }
  const [messaging, setMessaging] = useState(null); // the membership being messaged

  useEffect(() => {
    setGlances(null); setSafety(null); setMarketing(null);
    let cancelled = false;
    const today = todayIso();
    const classReads = memberships.map((m) => listPartnerClasses(m.partner_id));
    Promise.allSettled(classReads).then((rs) => {
      if (cancelled) return;
      setGlances(new Map(memberships.map((m, i) => [m.partner_id, rs[i].status === "fulfilled" ? classesAtAGlance(rs[i].value, today) : null])));
    });
    loadSafetyRows(memberships).then((r) => { if (!cancelled) setSafety(r); });
    // A failed flyer read leaves that provider off the list; it never blocks the page.
    Promise.allSettled(memberships.map((m, i) => classReads[i].then((rows) => loadProviderMarketing(m, today, rows))))
      .then((rs) => {
        if (cancelled) return;
        setMarketing({
          rows: rs.map((r, i) => (r.status === "fulfilled" ? { m: memberships[i], gaps: r.value.gaps } : null)).filter(Boolean),
          failed: rs.map((r, i) => (r.status === "rejected" ? memberships[i].organization_name : null)).filter(Boolean),
        });
      });
    return () => { cancelled = true; };
  }, [memberships]);

  const total = glances ? totalGlance([...glances.values()]) : null;
  const attention = safety && marketing ? attentionItems(safety.rows, marketing.rows, gapText) : null;
  // Providers that couldn't be checked: never call the page "all clear" over them.
  const unchecked = safety && marketing ? [...new Set([...safety.failed, ...marketing.failed])] : [];
  const listUnknown = (safety?.rows ?? []).some((r) => r.listUnknown);
  const providers = sortedByProvider(memberships);
  const sameOrgTwice = (m) => memberships.filter((x) => x.organization_id === m.organization_id).length > 1;

  return (
    <>
      <h1 className="text-3xl font-bold text-j2s-ink">{partnerNamesOf(memberships)}</h1>
      <p className="mt-1 text-sm text-j2s-ink/60">Your classes, flyers and providers' safety record, in one place.</p>

      {/* What's running, first (portal rule 1: enrollment first). */}
      <div className="mt-6 grid grid-cols-3 gap-3 sm:max-w-2xl">
        <Tile label={total?.running === 1 ? "Class running" : "Classes running"} value={total?.running} />
        {/* Every open class not started yet, however far ahead: "upcoming", not "soon". */}
        <Tile label="Upcoming" value={total?.upcoming} />
        <Tile label={total?.children === 1 ? "Child enrolled" : "Children enrolled"} value={total?.children} />
      </div>
      {total?.partial && <p className="mt-2 text-xs text-j2s-ink/50">Some classes couldn't be loaded just now; these counts leave them out.</p>}

      <section className="mt-6 rounded-2xl bg-white p-4 shadow-card sm:max-w-3xl">
        <h2 className="text-base font-bold text-j2s-ink">Needs your attention</h2>
        {attention === null ? (
          <p className="mt-2 text-sm text-j2s-ink/60">Checking…</p>
        ) : attention.length === 0 ? (
          unchecked.length === 0
            ? <p className="mt-2 text-sm text-emerald-700">Nothing right now. Every provider's record is current and no flyers are late.</p>
            : <p className="mt-2 text-sm text-j2s-ink/70">Nothing found, but not every provider could be checked.</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {attention.map((a) => (
              <li key={a.key} className="flex items-start gap-2 text-sm">
                <span aria-hidden="true" className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${a.tone === "bad" ? "bg-red-500" : "bg-amber-400"}`} />
                <Link to={a.to} className="hover:underline">
                  <span className="font-semibold text-j2s-ink">{a.provider}:</span>{" "}
                  <span className="text-j2s-ink/80">{a.text}</span>
                  <span className="text-j2s-purple"> →</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {unchecked.length > 0 && (
          <p className="mt-2 text-xs text-red-700">Couldn't check {unchecked.join(", ")} right now. Try refreshing.</p>
        )}
        {listUnknown && (
          <p className="mt-2 text-xs text-j2s-ink/50">Checking every standard requirement: your list couldn't be loaded just now.</p>
        )}
      </section>

      <section className="mt-6 sm:max-w-3xl">
        <h2 className="text-base font-bold text-j2s-ink">Your providers</h2>
        <ul className="mt-2 space-y-3">
          {providers.map((m) => {
            const g = glances?.get(m.partner_id);
            return (
              <li key={m.partner_id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-white p-4 shadow-card">
                <div className="min-w-0">
                  <Link to={`/partner/${m.partner_id}`} className="font-semibold text-j2s-purple hover:underline">{m.organization_name}</Link>
                  {sameOrgTwice(m) ? <span className="text-j2s-ink/60"> ({m.partner_name})</span> : null}
                  {/* The classes line opens Classes at this provider; the name opens its record. */}
                  <Link to={`/partner/classes#classes-${m.partner_id}`} className="block text-sm text-j2s-ink/70 hover:underline">
                    {glances === null ? "Loading…" : g === null ? "Classes couldn't be loaded just now." : glanceText(g) || "No current or upcoming classes at your sites."}
                  </Link>
                </div>
                <MessageButton name={m.organization_name || "them"} onClick={() => setMessaging(m)} />
              </li>
            );
          })}
        </ul>
      </section>

      {messaging && (
        <PartnerMessageModal partnerId={messaging.partner_id} direction="to_provider" orgName={messaging.organization_name}
          partnerName={messaging.partner_name} onClose={() => setMessaging(null)} />
      )}
    </>
  );
}

function Tile({ label, value }) {
  return (
    <Link to="/partner/classes" className="rounded-xl bg-white px-3 py-3 text-center shadow-card hover:bg-j2s-purple-soft/40">
      <div className="text-2xl font-bold text-j2s-ink tabular-nums">{value ?? "…"}</div>
      <div className="text-xs text-j2s-ink/60">{label}</div>
    </Link>
  );
}
