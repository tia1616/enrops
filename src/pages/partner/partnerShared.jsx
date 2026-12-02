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

import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { useEnnieLift } from "../../lib/ennieLift.js";
import EnropsWordmark from "../../components/EnropsWordmark.jsx";
import { SIDE_NAV, sideNavItemStyle } from "../../components/nav/sideNav.js";
import { useAuth } from "../../context/AuthContext.jsx";
import { myPartnerMemberships, sendPartnerSignInLink, getRequirementsControl, logPartnerPortalEvent } from "../../lib/partnerPortal.js";
import { localDateOf } from "../../lib/partnerPortalLogic.js";
import FeedbackWidget from "../../components/feedback/FeedbackWidget.jsx";

/** Today as YYYY-MM-DD in the viewer's time zone (dates a chip with nothing behind it). */
export function todayIso() {
  return localDateOf(new Date());
}

// The partner menu (Jessica 2026-12-01: "i can't glance at it and know where to
// find things"; 2026-12-02: "vertically on the left like regular enrops").
// Five places, named for what a park looks for. On a computer: a left menu
// that looks exactly like the provider's admin menu (components/nav/sideNav.js,
// shared). On a phone: the same five as a tab bar along the bottom, the phone
// norm a non-technical person finds without a "Menu" button; Help sits in the
// phone's top bar. One place for each thing: classes, flyers, the safety
// record, and the one-time choices (Settings).
export const PARTNER_NAV = [
  { to: "/partner", label: "Home", end: true },
  { to: "/partner/classes", label: "Classes" },
  { to: "/partner/flyers", label: "Flyers" },
  { to: "/partner/safety", label: "Safety" },
  { to: "/partner/settings", label: "Settings" },
];
export const PARTNER_HELP = { to: "/partner/help", label: "Help" };

// Ask Ennie's first suggestions on partner pages. Each is answered by a real
// partner guide section (p-roster, p-ask-flyers, p-status-words): change them
// only alongside the guides.
const PARTNER_STARTERS = [
  "How do I open a class roster?",
  "How do I ask a provider for flyers?",
  "What does Expired or Missing mean?",
];

// Loaded after the page: the chat (and its markdown renderer) never delays a
// partner page's first paint.
const EnnieChat = lazy(() => import("../../components/ennie/EnnieChat.jsx"));

// Ask Ennie is optional: if its file can't load (offline, a stale page after a
// deploy) the page goes on without it, instead of the app-wide chunk error
// replacing a roster the person is reading.
class OptionalWidget extends Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(err) { console.warn("Ask Ennie didn't load:", err?.message ?? err); }
  render() { return this.state.failed ? null : this.props.children; }
}

// A provider's own page (/partner/<partner id>) is reached from Home, so Home
// stays lit there: the menu always says where you are.
const MENU_PATHS = new Set([...PARTNER_NAV, PARTNER_HELP].map((n) => n.to));
const isProviderPage = (pathname) => pathname.startsWith("/partner/") && !MENU_PATHS.has(pathname.replace(/\/+$/, ""));

/** Lit = the page you're on (Home also on a provider's own page). */
function useLit() {
  const { pathname } = useLocation();
  return (n, isActive) => isActive || (n.to === "/partner" && isProviderPage(pathname));
}

/** The computer's left menu: the admin menu's look, for a partner. */
function PartnerSideNav({ partnerName, email, onSignOut }) {
  const lit = useLit();
  const { LAVENDER, RULE, MUTED, INK, BRIGHT, WIDTH } = SIDE_NAV;
  const item = (n) => (
    <NavLink key={n.to} to={n.to} end={n.end} style={({ isActive }) => sideNavItemStyle(lit(n, isActive))}>
      {n.label}
    </NavLink>
  );
  return (
    <aside className="sticky top-0 hidden h-screen shrink-0 flex-col overflow-y-auto md:flex"
      style={{ width: WIDTH, background: LAVENDER, borderRight: `1px solid ${RULE}`, padding: "20px 0" }}>
      <div style={{ padding: "0 20px 18px", borderBottom: `1px solid ${RULE}` }}>
        <Link to="/partner" aria-label="enrops, partner home"><EnropsWordmark height={26} /></Link>
        <div style={{ fontSize: 12, color: MUTED, marginTop: 6, lineHeight: 1.4 }}>Partner · {partnerName}</div>
      </div>
      <nav aria-label="Partner menu" style={{ padding: "12px 8px", flex: 1 }}>
        {PARTNER_NAV.map(item)}
        <div aria-hidden="true" style={{ borderTop: `1px solid ${RULE}`, margin: "10px 4px" }} />
        {item(PARTNER_HELP)}
      </nav>
      <div style={{ padding: "12px 20px", borderTop: `1px solid ${RULE}`, fontSize: 12, color: MUTED }}>
        {email && <div style={{ marginBottom: 10, color: INK, fontWeight: 500, overflowWrap: "anywhere" }}>{email}</div>}
        <button type="button" onClick={onSignOut}
          style={{ background: "transparent", color: BRIGHT, border: `1px solid ${BRIGHT}`, borderRadius: 8, padding: "5px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
          Sign out
        </button>
      </div>
    </aside>
  );
}

/** The phone's tab bar along the bottom. */
function PartnerTabBar() {
  const barRef = useRef(null);
  const lit = useLit();
  // Ask Ennie and the "new version" notice sit above the bar, not under it.
  useEnnieLift(barRef);
  const tab = (n) => ({ isActive }) =>
    `flex flex-1 flex-col items-center justify-center py-2.5 text-xs font-semibold ${
      lit(n, isActive) ? "text-j2s-purple" : "text-j2s-ink/55"}`;
  return (
    <nav ref={barRef} aria-label="Partner menu"
      className="fixed inset-x-0 bottom-0 z-40 flex border-t border-j2s-ink/10 bg-white pb-[env(safe-area-inset-bottom)] md:hidden">
      {PARTNER_NAV.map((n) => (
        <NavLink key={n.to} to={n.to} end={n.end} className={tab(n)}>
          {({ isActive }) => (
            <>
              <span aria-hidden="true" className={`mb-1 h-1 w-6 rounded-full ${lit(n, isActive) ? "bg-j2s-purple" : "bg-transparent"}`} />
              {n.label}
            </>
          )}
        </NavLink>
      ))}
    </nav>
  );
}

/**
 * Every partner page's frame. Signed out / loading / no access: a plain top bar.
 * `menu` (signed in, at least one provider): { partnerName, email, ennieOrg }
 * adds the left menu (computer), the tab bar (phone), Help and Ask Ennie.
 */
export function PartnerShell({ children, onSignOut, feedbackOrg, menu = null }) {
  const { user } = useAuth();
  const helpLit = useLocation().pathname.replace(/\/+$/, "") === PARTNER_HELP.to;
  return (
    <div className="brand-enrops-public min-h-screen bg-[#FBFBFB] font-poppins text-j2s-ink md:flex">
      {menu && <PartnerSideNav partnerName={menu.partnerName} email={menu.email} onSignOut={onSignOut} />}
      <div className="min-w-0 flex-1">
        <header className={`border-b border-j2s-ink/10 bg-white ${menu ? "md:hidden" : ""}`}>
          <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
            <Link to="/partner" aria-label="enrops, partner home"><EnropsWordmark height={22} /></Link>
            <div className="flex items-center gap-5">
              {menu && (
                <NavLink to={PARTNER_HELP.to}
                  className={`text-sm font-semibold ${helpLit ? "text-j2s-purple underline" : "text-j2s-purple hover:underline"}`}>
                  {PARTNER_HELP.label}
                </NavLink>
              )}
              {onSignOut && (
                <button type="button" onClick={onSignOut} className="text-sm font-semibold text-j2s-purple hover:underline">
                  Sign out
                </button>
              )}
            </div>
          </div>
        </header>
        {/* Room under the content for the phone tab bar. */}
        <main className={`mx-auto max-w-6xl px-4 py-8 sm:px-6 md:px-9 ${menu ? "pb-24 md:pb-8" : ""}`}>
          {children}
          <HostFooter />
          {feedbackOrg && <FeedbackWidget org={feedbackOrg} variant="inline" />}
        </main>
      </div>
      {menu && <PartnerTabBar />}
      {menu?.ennieOrg && (
        <OptionalWidget>
          <Suspense fallback={null}>
            <EnnieChat org={menu.ennieOrg} user={user} audience="partner" helpPath={PARTNER_HELP.to} starters={PARTNER_STARTERS} />
          </Suspense>
        </OptionalWidget>
      )}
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
  // One provider's id stands for this login in Feedback and Ask Ennie: both are
  // checked server-side against this login's own grant at that provider.
  const asOrg = { id: memberships[0].organization_id };
  return (
    <PartnerShell onSignOut={signOut} feedbackOrg={asOrg}
      menu={{ partnerName: partnerNamesOf(memberships), email: user.email, ennieOrg: asOrg }}>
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
