// Shared pieces of the neutral partner pages (/partner and /partner/:partnerId).
//
// NEUTRAL, NOT PROVIDER-BRANDED. A partner (a parks department, a school) works
// with many providers, so its home cannot wear one provider's colours. The
// pages sit in the enrops public palette (.brand-enrops-public) and each
// provider is named inside them. Spec v3, H1/H2.
//
// Authorization is the database: partner_portal_memberships() returns only this
// person's grants, provider_documents RLS only the documents shown to their
// partner, and partner_portal_instructors() only that partner's instructors.

import { useCallback, useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { useEnnieLift } from "../../lib/ennieLift.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { myPartnerMemberships, sendPartnerSignInLink, getRequirementsControl, logPartnerPortalEvent } from "../../lib/partnerPortal.js";
import { localDateOf } from "../../lib/partnerPortalLogic.js";
import FeedbackWidget from "../../components/feedback/FeedbackWidget.jsx";

/** Today as YYYY-MM-DD in the viewer's time zone (dates a chip with nothing behind it). */
export function todayIso() {
  return localDateOf(new Date());
}

// The partner menu (Jessica 2026-12-01: "i can't glance at it and know where to
// find things"). Five places, named for what a park looks for, the way
// Peachjar, Bloomz and ParentSquare lay out a host's side: across the top on a
// computer, a tab bar along the bottom on a phone. One place for each thing:
// classes, flyers, the safety record, and the one-time choices (Settings).
export const PARTNER_NAV = [
  { to: "/partner", label: "Home", end: true },
  { to: "/partner/classes", label: "Classes" },
  { to: "/partner/flyers", label: "Flyers" },
  { to: "/partner/safety", label: "Safety" },
  { to: "/partner/settings", label: "Settings" },
];

// A provider's own page (/partner/<partner id>) is reached from Home, so Home
// stays lit there: the menu always says where you are.
const MENU_PATHS = new Set(PARTNER_NAV.map((n) => n.to));
const isProviderPage = (pathname) => pathname.startsWith("/partner/") && !MENU_PATHS.has(pathname.replace(/\/+$/, ""));

function PartnerNavBar() {
  const barRef = useRef(null);
  const { pathname } = useLocation();
  // The "new version" notice sits above the phone bar, not under it.
  useEnnieLift(barRef);
  const lit = (n, isActive) => isActive || (n.to === "/partner" && isProviderPage(pathname));
  const top = (n) => ({ isActive }) =>
    `-mb-px whitespace-nowrap border-b-2 px-3 py-3 text-sm font-semibold ${
      lit(n, isActive) ? "border-j2s-purple text-j2s-purple" : "border-transparent text-j2s-ink/60 hover:text-j2s-ink"}`;
  const bottom = (n) => ({ isActive }) =>
    `flex flex-1 flex-col items-center justify-center py-2.5 text-xs font-semibold ${
      lit(n, isActive) ? "text-j2s-purple" : "text-j2s-ink/55"}`;
  return (
    <>
      <nav aria-label="Partner menu" className="mx-auto hidden max-w-6xl gap-1 px-2 sm:px-4 md:flex">
        {PARTNER_NAV.map((n) => <NavLink key={n.to} to={n.to} end={n.end} className={top(n)}>{n.label}</NavLink>)}
      </nav>
      <nav ref={barRef} aria-label="Partner menu"
        className="fixed inset-x-0 bottom-0 z-40 flex border-t border-j2s-ink/10 bg-white pb-[env(safe-area-inset-bottom)] md:hidden">
        {PARTNER_NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end} className={bottom(n)}>
            {({ isActive }) => (
              <>
                <span aria-hidden="true" className={`mb-1 h-1 w-6 rounded-full ${lit(n, isActive) ? "bg-j2s-purple" : "bg-transparent"}`} />
                {n.label}
              </>
            )}
          </NavLink>
        ))}
      </nav>
    </>
  );
}

/** `nav`: show the partner menu (signed in, with at least one provider). */
export function PartnerShell({ children, onSignOut, feedbackOrg, nav = false }) {
  return (
    <div className="brand-enrops-public min-h-screen bg-[#FBFBFB] font-poppins text-j2s-ink">
      <header className="border-b border-j2s-ink/10 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3 sm:px-6">
          <Link to="/partner" className="text-lg font-bold tracking-tight text-j2s-purple">enrops</Link>
          {onSignOut && (
            <button type="button" onClick={onSignOut} className="text-sm font-semibold text-j2s-purple hover:underline">
              Sign out
            </button>
          )}
        </div>
        {nav && <PartnerNavBar />}
      </header>
      {/* Room under the content for the phone tab bar. */}
      <main className={`mx-auto max-w-6xl px-4 py-8 sm:px-6 ${nav ? "pb-24 md:pb-8" : ""}`}>
        {children}
        <HostFooter />
        {feedbackOrg && <FeedbackWidget org={feedbackOrg} variant="inline" />}
      </main>
    </div>
  );
}

/**
 * Every partner page's sign-in / loading / no-access states, then
 * `children(memberships, user)` with the menu on. One place for them, so the
 * five pages behave the same.
 */
export function PartnerPage({ children, loadingText = "Loading…" }) {
  const { user, authLoading, signOut, memberships, error } = useMemberships();
  // The visit log + usage capture (20261022b), on whichever page a partner
  // lands (an email may open Flyers). Keyed on the partner ids, not the array,
  // so a re-fetch does not log again; the database also folds repeats within
  // 30 minutes into one visit.
  const partnerIdsKey = (memberships ?? []).map((m) => m.partner_id).join(",");
  useEffect(() => {
    if (!partnerIdsKey) return;
    for (const id of new Set(partnerIdsKey.split(","))) logPartnerPortalEvent(id, "portal_viewed");
  }, [partnerIdsKey]);
  if (authLoading) return <PartnerShell><p className="py-24 text-center text-j2s-ink/60">Loading…</p></PartnerShell>;
  if (!user) return <PartnerShell><PartnerSignIn /></PartnerShell>;
  if (memberships === null) return <PartnerShell onSignOut={signOut}><p className="py-24 text-center text-j2s-ink/60">{loadingText}</p></PartnerShell>;
  if (memberships.length === 0) {
    return <PartnerShell onSignOut={signOut}><NoAccess email={user.email} onSignOut={signOut} />{error && <p className="error-text mt-3">{error}</p>}</PartnerShell>;
  }
  return (
    <PartnerShell nav onSignOut={signOut} feedbackOrg={{ id: memberships[0].organization_id }}>
      {children(memberships, user)}
    </PartnerShell>
  );
}

/** The partner's name(s), above each page's heading. */
export function partnerNamesOf(memberships) {
  return [...new Set((memberships ?? []).map((m) => m.partner_name))].join(", ");
}

/** Several providers? Each gets a heading; one provider needs none. */
export function ProviderHeading({ m, memberships }) {
  if ((memberships ?? []).length < 2) return null;
  return (
    <h2 className="mt-8 text-xl font-bold text-j2s-ink">
      {m.organization_name}
      {memberships.filter((x) => x.organization_id === m.organization_id).length > 1 ? ` (${m.partner_name})` : ""}
    </h2>
  );
}

/**
 * What this login may change for one partner row (20261119p): { can_edit, ... }.
 * undefined while loading, null when it couldn't be read (nothing editable).
 * `version` re-reads it (after a save).
 */
export function useRequirementsControl(partnerId, version = 0) {
  const [control, setControl] = useState(undefined);
  useEffect(() => {
    setControl(undefined);
    if (!partnerId) return undefined;
    let cancelled = false;
    getRequirementsControl(partnerId)
      .then((c) => { if (!cancelled) setControl(c); })
      .catch(() => { if (!cancelled) setControl(null); });
    return () => { cancelled = true; };
  }, [partnerId, version]);
  return control;
}

/** Where a partner sets what it asks one provider for: Settings, at that provider. */
export const settingsHref = (partnerId) => `/partner/settings#settings-${partnerId}`;

/**
 * A page with one block per provider, each loading on its own (Classes,
 * Flyers, Settings). Returns markReady(partnerId); once EVERY block has
 * called it, the #anchor in the address (#classes-<id> from an email) scrolls
 * into view, so blocks still loading above it can't push it off screen.
 */
export function useScrollWhenAllReady(memberships) {
  const [ready, setReady] = useState(() => new Set());
  const markReady = useCallback((id) => setReady((s) => (s.has(id) ? s : new Set(s).add(id))), []);
  useScrollToHash((memberships ?? []).every((m) => ready.has(m.partner_id)));
  return markReady;
}

/** After the page loads, bring the #anchor in the address into view. */
export function useScrollToHash(ready) {
  useEffect(() => {
    if (!ready || typeof window === "undefined" || !window.location.hash) return;
    const id = decodeURIComponent(window.location.hash.slice(1));
    requestAnimationFrame(() => requestAnimationFrame(() =>
      document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" })));
  }, [ready]);
}

// Spec v3: on every host page. Counsel to confirm the wording after Oct 23.
export function HostFooter() {
  return (
    <p className="mt-10 text-xs text-j2s-ink/50">
      Status shown with each provider's consent. enrops displays verification status from the provider's screening
      partner; it does not run or certify checks.
    </p>
  );
}

/**
 * The signed-in person's partner grants, across every provider. null while
 * loading. Keyed on the user ID, not the user object: Supabase hands back a new
 * user object on every tab focus, which would re-run this and re-stamp sign-in.
 */
export function useMemberships() {
  const { user, loading: authLoading, signOut } = useAuth();
  const userId = user?.id ?? null;
  const [memberships, setMemberships] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setMemberships(null);
    setError("");
    if (!userId) return;
    let cancelled = false;
    myPartnerMemberships()
      .then((m) => { if (!cancelled) setMemberships(m); })
      .catch((err) => {
        if (!cancelled) { setError(`Couldn't load your providers: ${err?.message ?? "unknown error"}`); setMemberships([]); }
      });
    return () => { cancelled = true; };
  }, [userId]);
  return { user, authLoading, signOut, memberships, error };
}

/**
 * Email a sign-in link. `org` names the provider when signing in from that
 * provider's page; null signs in to the partner home, where any provider's
 * grant counts. The message never says whether the address has access.
 */
export function PartnerSignIn({ org = null }) {
  const [email, setEmail] = useState("");
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");

  async function submit(e) {
    e.preventDefault();
    if (!email || loading) return;
    setLoading(true); setError(""); setMsg("");
    try {
      // Back to the page they were opening (an email's "See them" link), not Home.
      await sendPartnerSignInLink(org, email.trim(), "", window.location.href);
      setMsg(`If ${email.trim()} has partner access${org ? ` from ${org.name}` : ""}, the sign-in link is on its way.`);
    } catch (err) {
      setError(err?.message || "Couldn't send a sign-in link. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="mx-auto max-w-md py-10">
      <div className="rounded-3xl bg-white p-8 shadow-card sm:p-10">
        <h1 className="text-2xl font-bold text-j2s-ink">Partner sign-in</h1>
        <p className="mt-2 text-j2s-ink/70">
          {org
            ? `See ${org.name}'s safety record: insurance, agreements and the status of its instructors.`
            : "See your providers' safety record: insurance, agreements and the status of their instructors."}
        </p>
        <form onSubmit={submit} className="mt-8 space-y-4">
          <input type="email" className="input-field" placeholder="Your work email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <button type="submit" disabled={loading || !email} className="btn-j2s-primary w-full">
            {loading ? "Sending…" : "Email me a sign-in link"}
          </button>
          {msg && <p className="rounded-lg bg-j2s-purple-soft p-3 text-sm">{msg}</p>}
          {error && <p className="error-text">{error}</p>}
        </form>
        <p className="mt-6 text-sm text-j2s-ink/60">
          Use the email your provider has on file for you. No link? Ask them to give you partner access.
        </p>
      </div>
    </div>
  );
}

export function NoAccess({ email, onSignOut }) {
  return (
    <div className="mx-auto max-w-md py-10">
      <div className="rounded-3xl bg-white p-8 shadow-card sm:p-10">
        <h1 className="text-2xl font-bold text-j2s-ink">No partner access</h1>
        <p className="mt-3 text-j2s-ink/70">
          {email} doesn't have partner access from any provider yet. Ask the provider you work with to give you access
          using this email address.
        </p>
        <button type="button" onClick={onSignOut} className="mt-6 text-sm font-semibold text-j2s-purple hover:underline">
          Sign out and use a different email
        </button>
      </div>
    </div>
  );
}
