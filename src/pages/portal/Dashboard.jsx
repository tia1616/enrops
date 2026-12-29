import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Link, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { supabase } from '../../lib/supabase.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { supportEmailOf, supportMailto } from '../../lib/supportContact.js';
import PendingParentLogin from './PendingParentLogin.jsx';
import OtherParentSettings from './OtherParentSettings.jsx';
import ReportAbsence from './ReportAbsence.jsx';
import { formatMoney } from '../../lib/pricing.js';
import { formatTermLabel } from '../../lib/terms.js';
import { campTermForDate, formatCalendarDate } from '../../lib/programSchedule.js';
import { groupSiblings, localTodayIso, meetingTimes, nextClasses, pickupChildren } from '../../lib/parentHome.js';
import { getUserRoles } from '../../lib/useUserRoles.js';
import { renderWaiverText } from '../../lib/waiverText.js';
import { venueLabel } from '../../lib/roomLabel.js';
import { dismissalAnswerIncomplete, dismissalSummary } from '../../lib/dismissal.js';
import { earlyReleaseLine } from '../../lib/timeText.js';
import { ROSTER_ADDON_COLS, rosterAddons } from '../../lib/campAddons.js';
import { earliestPayBy, formatDeadline, NOT_CHARGEABLE_REGISTRATION_STATUSES } from '../../lib/paymentDeadline.js';
import WaiverGate from './WaiverGate.jsx';
import PickupInfoGate from './PickupInfoGate.jsx';
import ClassPhotosTab from './ClassPhotosTab.jsx';

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */
const TABS = [
  { key: 'today', label: 'Home' },
  { key: 'schedule', label: 'Schedule' },
  { key: 'classes', label: 'Classes' },
  { key: 'photos', label: 'Photos' },
  { key: 'settings', label: 'Settings' },
];

const DAY_ORDER = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];

const PREF_OPTIONS = [
  { key: 'email_registration_updates', label: 'Registration updates', desc: 'Confirmations, schedule changes, and enrollment details' },
  { key: 'email_session_recaps', label: 'Class recaps', desc: 'What your child learned and conversation starters' },
  { key: 'email_reenrollment_prompts', label: 'Enrollment reminders', desc: 'Early access to register for the next term' },
];
const DEFAULT_PREFS = { email_registration_updates: true, email_session_recaps: true, email_reenrollment_prompts: true };

/* ------------------------------------------------------------------ */
/*  Formatting                                                         */
/* ------------------------------------------------------------------ */
function fmtDate(d) {
  if (!d) return '';
  return new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}
function fmtDateShort(d) {
  if (!d) return '';
  return new Date(d + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
function fmtTime(t) {
  if (!t) return '';
  if (t.includes('AM') || t.includes('PM')) return t;
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}
function timeSpan(start, end) {
  return `${fmtTime(start)}${end ? `–${fmtTime(end)}` : ''}`;
}
function timeAgo(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  const now = new Date();
  const days = Math.floor((now - d) / (1000 * 60 * 60 * 24));
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/* ------------------------------------------------------------------ */
/*  Session math                                                       */
/* ------------------------------------------------------------------ */
// The PROGRAM decides how many classes there are: the same curriculum can run
// 8 sessions at one school and 10 at another, and across terms. The authored
// session list is CONTENT that may run out - never the source of truth for the
// count. Deriving the total from sessions.length told families their class was
// "complete" as soon as the lesson plans ran out, weeks before it actually ended.
//
// THE REAL DATES WIN when we have them. `sessionDates` are the meeting dates
// from derive_program_session_schedule, so a no-school week, a make-up week or
// a session taken off without one is already counted. The weekly arithmetic
// below is only the fallback for when that lookup came back empty: it assumes
// one meeting every week from the first date, which is wrong after any
// closure (it called class "today" on a no-school Monday and finished the term
// a week early).
function getSessionInfo(program, sessions, sessionDates) {
  if (Array.isArray(sessionDates) && sessionDates.length > 0) {
    const dates = [...sessionDates].map((d) => String(d).slice(0, 10)).sort();
    const now = new Date();
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const total = dates.length;
    if (todayIso < dates[0]) {
      return { state: 'upcoming', nextDate: dates[0], session: sessions?.[0] ?? null, totalSessions: total };
    }
    if (todayIso > dates[total - 1]) return { state: 'complete' };
    // The most recent meeting on or before today: today's class on a class day.
    const idx = dates.filter((d) => d <= todayIso).length - 1;
    return {
      state: dates[idx] === todayIso ? 'today' : 'in-progress',
      session: sessions?.[idx] ?? null,
      sessionNumber: idx + 1,
      totalSessions: total,
      nextSession: idx + 1 < total ? (sessions?.[idx + 1] ?? null) : null,
      nextSessionNumber: idx + 2,
      nextDate: dates[idx + 1] ?? null,
    };
  }

  const total = program?.session_count || sessions?.length || 0;
  if (!program?.first_session_date || !total) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const first = new Date(program.first_session_date + 'T00:00:00');
  if (today < first) return { state: 'upcoming', nextDate: program.first_session_date, session: sessions?.[0] ?? null, totalSessions: total };

  const diffWeeks = Math.floor((today - first) / (1000 * 60 * 60 * 24 * 7));
  const sessionIdx = Math.min(diffWeeks, total - 1);
  if (diffWeeks >= total) return { state: 'complete' };

  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const isClassDay = dayNames[today.getDay()].toLowerCase() === (program.day_of_week || '').toLowerCase();

  return {
    state: isClassDay ? 'today' : 'in-progress',
    // May be null past the end of the authored lesson plans - the class is
    // still running, we just have no content for that week.
    session: sessions?.[sessionIdx] ?? null,
    sessionNumber: sessionIdx + 1,
    totalSessions: total,
    nextSession: sessionIdx + 1 < total ? (sessions?.[sessionIdx + 1] ?? null) : null,
    nextSessionNumber: sessionIdx + 2,
  };
}

/* ------------------------------------------------------------------ */
/*  Icons                                                              */
/* ------------------------------------------------------------------ */
function IconHome({ className }) {
  return <svg className={className} viewBox="0 0 20 20" fill="currentColor"><path d="M10.707 2.293a1 1 0 00-1.414 0l-7 7a1 1 0 001.414 1.414L4 10.414V17a1 1 0 001 1h2a1 1 0 001-1v-3a1 1 0 011-1h2a1 1 0 011 1v3a1 1 0 001 1h2a1 1 0 001-1v-6.586l.293.293a1 1 0 001.414-1.414l-7-7z" /></svg>;
}
function IconSchedule({ className }) {
  return <svg className={className} viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M6 2a1 1 0 00-1 1v1H4a2 2 0 00-2 2v10a2 2 0 002 2h12a2 2 0 002-2V6a2 2 0 00-2-2h-1V3a1 1 0 10-2 0v1H7V3a1 1 0 00-1-1zm0 5a1 1 0 000 2h8a1 1 0 100-2H6z" clipRule="evenodd" /></svg>;
}
function IconClasses({ className }) {
  return <svg className={className} viewBox="0 0 20 20" fill="currentColor"><path d="M10.394 2.08a1 1 0 00-.788 0l-7 3a1 1 0 000 1.84L5.25 8.051a.999.999 0 01.356-.257l4-1.714a1 1 0 11.788 1.838l-3.14 1.346L10 11.12l6.606-2.83a1 1 0 000-1.84l-7-3zM3.31 9.397L5 10.12v4.102a8.969 8.969 0 00-1.05-.174 1 1 0 01-.89-.89 11.115 11.115 0 01.25-3.762zM9.3 16.573A9.026 9.026 0 007 14.935v-3.957l1.818.78a3 3 0 002.364 0l5.508-2.361a11.026 11.026 0 01.25 3.762 1 1 0 01-.89.89 8.968 8.968 0 00-5.35 2.524 1 1 0 01-1.4 0z" /></svg>;
}
function IconSettings({ className }) {
  return <svg className={className} viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M11.49 3.17c-.38-1.56-2.6-1.56-2.98 0a1.532 1.532 0 01-2.286.948c-1.372-.836-2.942.734-2.106 2.106.54.886.061 2.042-.947 2.287-1.561.379-1.561 2.6 0 2.978a1.532 1.532 0 01.947 2.287c-.836 1.372.734 2.942 2.106 2.106a1.532 1.532 0 012.287.947c.379 1.561 2.6 1.561 2.978 0a1.533 1.533 0 012.287-.947c1.372.836 2.942-.734 2.106-2.106a1.533 1.533 0 01.947-2.287c1.561-.379 1.561-2.6 0-2.978a1.532 1.532 0 01-.947-2.287c.836-1.372-.734-2.942-2.106-2.106a1.532 1.532 0 01-2.287-.947zM10 13a3 3 0 100-6 3 3 0 000 6z" clipRule="evenodd" /></svg>;
}
function IconPhotos({ className }) {
  return <svg className={className} viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M4 5a2 2 0 00-2 2v8a2 2 0 002 2h12a2 2 0 002-2V7a2 2 0 00-2-2h-1.586a1 1 0 01-.707-.293l-1.121-1.121A2 2 0 0011.172 3H8.828a2 2 0 00-1.414.586L6.293 4.707A1 1 0 015.586 5H4zm6 9a3 3 0 100-6 3 3 0 000 6z" clipRule="evenodd" /></svg>;
}
function ChevronDown({ open, className = '' }) {
  return <svg className={`h-5 w-5 transition-transform duration-200 ${open ? 'rotate-180' : ''} ${className}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" /></svg>;
}
const TAB_ICONS = { today: IconHome, schedule: IconSchedule, classes: IconClasses, photos: IconPhotos, settings: IconSettings };

/* ------------------------------------------------------------------ */
/*  Main component                                                     */
/* ------------------------------------------------------------------ */
const WEEKLY_DAY_ORDER = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };

// Group recurring class_schedule rows by weekday, in week order.
function groupClassesByDay(classes) {
  const sorted = [...classes].sort((a, b) =>
    ((WEEKLY_DAY_ORDER[a.day_of_week] ?? 9) - (WEEKLY_DAY_ORDER[b.day_of_week] ?? 9)) ||
    (a.start_time || '').localeCompare(b.start_time || ''));
  const groups = [];
  for (const c of sorted) {
    const last = groups[groups.length - 1];
    if (last && last.day === c.day_of_week) last.items.push(c);
    else groups.push({ day: c.day_of_week, items: [c] });
  }
  return groups;
}

export default function Dashboard() {
  const { org } = useOutletContext();
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  // Fail CLOSED on an unresolved tenant. This used to be `org?.slug || 'j2s'`,
  // which would have shown another provider's support address and pushed the
  // family into the J2S portal. PublicLayout gates this Outlet on a resolved
  // org, so in practice slug is always present — the guard below is the
  // backstop, not a fallback tenant.
  const slug = org?.slug || null;
  // The PROVIDER's address, resolved in public_org_directory - never the
  // platform's. This used to be `getTenant(slug)?.supportEmail ||
  // 'jessica@enrops.com'`, and since the TENANTS map holds only j2s, every other
  // provider's families were told to email the platform owner. Two of them did.
  // See lib/supportContact.js for the full account. null is a legitimate answer
  // and each render site below drops its contact clause rather than inventing an
  // address.
  const supportEmail = supportEmailOf(org);

  const [parent, setParent] = useState(null);
  const [enrollments, setEnrollments] = useState([]);
  const [unsignedWaivers, setUnsignedWaivers] = useState([]); // required waivers still needing signature
  const [incompleteStudents, setIncompleteStudents] = useState([]); // after-school kids missing pickup/dismissal info
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  // Which fetchData run is allowed to write. More than one can be in flight -
  // the card-update effect fires one at 3s and another at 8s - and fetchData
  // spans 13 awaits, writing ten separate pieces of state at different points
  // in its sequence. Two overlapping runs therefore do not merely race to be
  // last; they INTERLEAVE, and the screen ends up showing a combination neither
  // run ever read from the database (enrollments from the newer run next to
  // stalledPlans from the older one, which is the stalled-payment banner
  // reappearing for a family whose card update actually worked).
  const fetchSeqRef = useRef(0);
  const [tab, setTab] = useState('today');
  const [expandedCards, setExpandedCards] = useState(new Set());
  const [prefs, setPrefs] = useState(null);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [prefsSaved, setPrefsSaved] = useState(false);
  const [weeklyClasses, setWeeklyClasses] = useState([]); // org's recurring class schedule (outside-registration tenants), safe public view
  // Credit this family holds WITH THIS PROVIDER. Money layer section 6 requires
  // credits to show on the family's own account; until this, the ledger was
  // written by the operator and readable by nobody, so a family could be owed
  // money and have no way on earth to find out. Every comparable platform makes
  // the account the place you see a balance, so this is the surface that matters
  // more than any notification.
  const [creditCents, setCreditCents] = useState(0);
  // Payment plans of THIS family, with THIS provider, that have stalled on a
  // dead card. Until this existed a family got a decline email telling them to
  // reply and ask for a link, and there was no surface anywhere in the product
  // where they could fix it themselves - so every failure cost the operator a
  // conversation. Grouped by registration because that is what the card-update
  // function takes.
  const [stalledPlans, setStalledPlans] = useState([]);
  // The deadline from a FINAL payment notice, when one has been sent: the
  // banner repeats the date the email gave, so the family is never told two
  // different things. null = no final notice is running, and the banner keeps
  // its "no one has lost their spot" reassurance.
  const [stalledPayBy, setStalledPayBy] = useState(null);
  const [fixingPlan, setFixingPlan] = useState(null);
  const [fixError, setFixError] = useState('');
  // JUST BACK FROM THE CARD FORM. Stripe redirects the instant the card is
  // saved, but the rows only un-pause when the webhook lands a moment later, and
  // the two are not ordered. Without this the family lands straight back on "A
  // PAYMENT DIDN'T GO THROUGH", concludes it failed, and either clicks again or
  // emails the provider about a payment they already fixed - the exact support
  // conversation this feature exists to delete.
  const [searchParams] = useSearchParams();
  const [cardJustSaved, setCardJustSaved] = useState(searchParams.get('card') === 'updated');
  // The class-photos email links straight to the Photos tab.
  useEffect(() => {
    if (searchParams.get('tab') === 'photos') setTab('photos');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Whether this provider has class photos on. Read HERE, not added to
  // PublicLayout's select: that one row is the Outlet context for every
  // parent-facing page, and selecting a column an environment lacks turns the
  // whole tenant into "not found" (see the deploy-order note in PublicLayout).
  // This read can only ever fail quietly, to "no Photos tab".
  const [classPhotosOn, setClassPhotosOn] = useState(false);
  const [classPhotosChecked, setClassPhotosChecked] = useState(false);
  useEffect(() => {
    if (!org?.id) return undefined;
    let cancelled = false;
    (async () => {
      const { data, error } = await supabase
        .from('public_org_directory').select('class_photos_enabled').eq('id', org.id).maybeSingle();
      if (cancelled) return;
      if (error) console.error('[Dashboard] class photos flag failed', error);
      setClassPhotosOn(data?.class_photos_enabled === true);
      setClassPhotosChecked(true);
    })();
    return () => { cancelled = true; };
  }, [org?.id]);
  // The tab can be reached by a link (?tab=photos) as well as the button, so the
  // switch has to gate the CONTENT too: a provider who turned photos off must not
  // keep a gallery reachable by an old email link.
  useEffect(() => {
    if (classPhotosChecked && !classPhotosOn && tab === 'photos') setTab('today');
  }, [classPhotosChecked, classPhotosOn, tab]);

  // Hand the family off to Stripe's own card form. parent-update-card decides
  // whether there is anything to fix and which Stripe account the form belongs
  // to; this only opens what it returns.
  const startCardUpdate = useCallback(async (registrationId) => {
    setFixingPlan(registrationId);
    setFixError('');
    try {
      // Attach the access token explicitly. functions.invoke otherwise sends the
      // ANON key, the edge function sees no signed-in user, and the family gets
      // a 401 on the one screen that exists to help them - the same trap
      // FeedbackWidget documents.
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Your session has expired. Please sign in again.');
      const { data, error } = await supabase.functions.invoke('parent-update-card', {
        headers: { Authorization: `Bearer ${session.access_token}` },
        body: { registration_id: registrationId, origin: window.location.origin },
      });
      if (error || !data?.url) {
        // The function writes a sentence for every refusal a family can hit, but
        // a non-2xx arrives as an error object with the body tucked inside
        // context. Reading `message` FIRST is the whole point of those
        // sentences; without this the parent would see the generic line below
        // instead of the one that tells them what actually happened.
        let body = null;
        try { body = await error?.context?.json?.(); } catch (_e) { /* noop */ }
        throw new Error(body?.message || body?.error || "We couldn't open the card form just now. Please try again in a moment.");
      }
      // Deliberately not clearing fixingPlan: we are leaving the page, and
      // flipping the button back to its idle label on the way out reads as if
      // nothing happened.
      window.location.href = data.url;
    } catch (e) {
      setFixError(e?.message || "We couldn't open the card form just now. Please try again in a moment.");
      setFixingPlan(null);
    }
  }, []);

  useEffect(() => {
    if (!cardJustSaved) return;
    // Re-read TWICE rather than once, so a slow webhook still clears the banner
    // without the family doing anything. Then stop suppressing: if the rows are
    // still stalled after this, something genuinely did not work, and showing
    // the truth beats a reassurance that has stopped being true.
    // Quiet: the family is reading "card saved" right now. A spinner here would
    // blank that message twice while they looked at it.
    const t1 = setTimeout(() => { if (user) fetchData({ quiet: true }); }, 3000);
    const t2 = setTimeout(() => { if (user) fetchData({ quiet: true }); }, 8000);
    const t3 = setTimeout(() => setCardJustSaved(false), 12000);
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardJustSaved]);

  const toggleCard = useCallback((id) => {
    setExpandedCards((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!slug) return; // unresolved tenant — rendered as an error below, never redirected into J2S
    if (!authLoading && !user) {
      // Carry where they were going. The class-photos email links to
      // ?tab=photos and most parents open it on a phone with no portal session;
      // without `next` they signed in and landed on Today, and the photos the
      // email promised were nowhere. Login runs `next` through safeReturnPath.
      const next = `${window.location.pathname}${window.location.search}`;
      navigate(`/${slug}/login?next=${encodeURIComponent(next)}`, { replace: true });
      return;
    }
    if (user) fetchData();
    // KEY ON THE ID, NEVER THE USER OBJECT. supabase-js hands back a brand-new
    // user object on every token refresh and again when the tab regains focus,
    // so `[user]` meant "the signed-in person changed" roughly hourly and on
    // every alt-tab. React compares with Object.is, saw a different object, and
    // re-ran this - and fetchData's first act is setLoading(true), which renders
    // the full-page spinner. To the family the dashboard blanked and rebuilt
    // itself for no reason. The id is what actually identifies the person.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, authLoading]);

  // `quiet` refreshes the data underneath a dashboard the family is already
  // reading: no spinner, and no error screen either. A background re-read that
  // fails is not a reason to take away data that is on screen, real, and still
  // theirs - the loud path (first load, sign-in) is where a failure has to be
  // told. Every exit below routes through `fail` so that stays true at all four
  // of them, including the catch.
  // Read the option off the argument rather than destructuring it. This function
  // is also handed to child gates as a bare `onComplete` callback, so it can be
  // invoked with whatever they choose to pass - and `= {}` only defends against
  // `undefined`, not `null`, which would throw. `opts?.quiet === true` cannot.
  async function fetchData(opts) {
    const quiet = opts?.quiet === true;
    const myFetch = ++fetchSeqRef.current;
    // Every data write goes through `apply`, so a run a newer run has overtaken
    // writes NOTHING rather than writing half of an older picture.
    const apply = (fn) => { if (fetchSeqRef.current === myFetch) fn(); };
    // `loading` is owned by the foreground path alone: a background refresh must
    // not raise a spinner, and equally must not CLEAR one it never raised. It is
    // also the one write deliberately left unguarded at the end - a superseded
    // foreground run clearing the spinner a moment early is survivable, a hung
    // spinner nobody is left to clear is not.
    const fail = (code) => {
      if (quiet) {
        // Quiet mode shows nothing, so without this a failed background refresh
        // would leave no trace anywhere. The family then sees the stalled banner
        // return at 12s and there is no way to tell "the webhook never arrived"
        // from "the read that would have seen it failed".
        console.warn(`[dashboard] background refresh failed (${code}); leaving the data on screen`);
        return;
      }
      apply(() => setError(code));
      setLoading(false);
    };
    try {
      if (!quiet) {
        setLoading(true);
        setError(null);
      }

      // An invite to another parent's child, waiting for this email, is accepted
      // here - so it has to run for a family that already has a record too. It
      // does nothing when there is nothing waiting. A failure is not fatal: the
      // read below still finds an ordinary family.
      const { data: claimedId } = await supabase.rpc('claim_parent_record');

      // 1. Parent
      let { data: p, error: pErr } = await supabase
        .from('parents')
        .select('id, first_name, last_name, communication_preferences')
        .eq('auth_id', user.id)
        .maybeSingle();
      if (pErr) { fail('fetch_failed'); return; }

      // A family that already had an enrops account before they registered has a
      // parents row with no auth_id, because the auth.users trigger only links
      // when the ACCOUNT is the new side. They land here and see nothing. Being
      // signed in means they received mail at this address, which is the proof
      // that makes claiming the row safe -- claimed above, read by its id here.
      if (!p) {
        if (claimedId) {
          const { data: claimed } = await supabase
            .from('parents')
            .select('id, first_name, last_name, communication_preferences')
            .eq('id', claimedId)
            .maybeSingle();
          if (claimed) p = claimed;
        }
      }

      if (!p) {
        // No family record for this user. The header "My account" link and the
        // family login both funnel everyone to this dashboard, so an instructor
        // or org admin can land here by mistake. Route them to their real home
        // instead of dead-ending on "couldn't find your account".
        const roles = await getUserRoles(user.id);
        if (roles.isInstructor) { navigate(`/${slug}/instructor`, { replace: true }); return; }
        if (roles.isAdmin) { navigate('/admin', { replace: true }); return; }
        fail('no_account'); return;
      }
      apply(() => {
        setParent(p);
        setPrefs({ ...DEFAULT_PREFS, ...(p.communication_preferences || {}) });
      });

      // Org's recurring weekly classes (outside-registration tenants). Read from
      // the anon-safe view (no coach email/notes). Only renders when rows exist,
      // so registration tenants (J2S) are unaffected.
      const { data: wc } = await supabase
        .from('class_schedule_public')
        .select('id, title, day_of_week, start_time, end_time, location_text')
        .eq('organization_id', org.id);
      apply(() => setWeeklyClasses(wc || []));

      // CREDIT WITH THIS PROVIDER, and the org filter is the whole point rather
      // than a habit. Ten parents on production have children at TWO different
      // organisations, and credits are keyed on (organization_id, parent_id)
      // precisely so one provider's credit can never be spent at another's.
      // Showing an unfiltered balance here would undo that in the one place the
      // family actually looks. The org is still passed explicitly for exactly
      // that reason; the PARENT is no longer passed at all, because the
      // function resolves it from the session (see below).
      //
      // 'active' only, which the function enforces: 'spent' has nothing left on
      // it, 'refunded' was paid back in cash, and 'void' was issued in error. A
      // failed read leaves the balance at 0 and the card simply does not render
      // - a family being shown a wrong balance is worse than being shown none,
      // and the operator's own money screen is the authority either way.
      const { data: creditRows, error: creditErr } = await supabase
        .rpc('my_family_credit_balance_cents', { p_organization_id: org.id });
      if (creditErr) console.warn('[dashboard] credit balance unavailable:', creditErr.message);
      // SUMMING family_credits.amount_cents WAS RIGHT UNTIL CREDIT COULD BE
      // SPENT. A credit stays 'active' while it still has money on it, so a
      // family who had spent $150 of a $240 credit was shown $240 - the card
      // was telling them they had money they had already used.
      //
      // The RPC resolves the caller through current_parent_id() and takes no
      // parent_id, so it can only ever answer for whoever is signed in, and it
      // delegates to the same balance function the checkout spends against.
      // One balance rule, one implementation.
      apply(() => setCreditCents(Number(creditRows) || 0));

      // Stalled instalments. Read directly: parents_see_own_installments already
      // scopes SELECT to the signed-in family through current_parent_id(), so
      // this can only ever return their own rows.
      //
      // Scoped to THIS org as well, even though RLS does not require it. A
      // parent registered with two providers shares one portal login, and the
      // dashboard they are standing in belongs to one of them; showing a
      // stalled plan from the OTHER provider here would send them to fix a
      // payment on a site that is not the one they are looking at.
      //
      // Statuses named explicitly rather than "not paid": 'paused_program_cancelled'
      // is also unpaid, and a family whose programme was cancelled must never be
      // asked for a card.
      //
      // NOT FOR A REMOVED FAMILY. When the business removes a family whose plan
      // was already paused on a declined card, that row stays paused - so
      // without the registration's own status here the family would keep being
      // told "no one has lost their spot" and asked for a card for a place they
      // no longer have. Same list the charger refuses to charge.
      let stalledQuery = supabase
        .from('installments')
        .select('id, registration_id, amount_cents, due_date, installment_number, provider_followup_on, registrations!inner(status)')
        .eq('organization_id', org.id)
        .in('status', ['paused_card_failed', 'failed']);
      for (const s of NOT_CHARGEABLE_REGISTRATION_STATUSES) {
        stalledQuery = stalledQuery.neq('registrations.status', s);
      }
      const { data: stalledRows, error: stalledErr } = await stalledQuery.order('due_date');
      if (stalledErr) {
        console.warn('[dashboard] stalled instalments unavailable:', stalledErr.message);
      } else {
        const byReg = new Map();
        for (const r of stalledRows ?? []) {
          const cur = byReg.get(r.registration_id) ?? { registration_id: r.registration_id, totalCents: 0, count: 0 };
          cur.totalCents += r.amount_cents ?? 0;
          cur.count += 1;
          byReg.set(r.registration_id, cur);
        }
        apply(() => {
          setStalledPlans([...byReg.values()]);
          setStalledPayBy(earliestPayBy(stalledRows));
        });
      }

      // 2a. Afterschool registrations
      // program_pair_id (20261202a) is asked for separately in a second, tiny
      // read below: if this page ever runs against a database without the
      // column, the classes list must not vanish with it (fail safe).
      const { data: asRegs } = await supabase
        .from('registrations')
        .select(`id, status, registered_at, program_id,
          students(id, parent_id, first_name, last_name, dismissal_method, aftercare_provider),
          programs(
            id, curriculum, curriculum_id, day_of_week, start_time, end_time,
            first_session_date, term, session_count, room,
            program_locations(name, parent_arrival_instructions, parent_dismissal_instructions, room_number),
            curricula(id, name, skills_overall,
              curriculum_sessions(session_number, title, description, skills_practiced, parent_engagement_question)
            )
          )`)
        .eq('parent_id', p.id)
        // Scope to the provider whose portal this is. Without it a parent with
        // children at two providers sees provider A's enrolments on provider
        // B's page, and — worse — the waiver gate below pairs THIS provider's
        // required waivers with the OTHER provider's registrations, recording a
        // signature against a contract it doesn't belong to. Four such rows
        // already exist on staging, written in one batch.
        .eq('organization_id', org.id)
        .in('status', ['confirmed'])
        .not('program_id', 'is', null)
        .order('registered_at', { ascending: true });

      // 2b. Camp registrations
      const { data: cRegs } = await supabase
        .from('registrations')
        .select(`id, status, registered_at, camp_session_id,
          students(first_name, last_name),
          camp_sessions(
            id, curriculum_name, curriculum_id, location_name,
            starts_on, ends_on, start_time, end_time, session_type, week_num,
            program_locations(room_number),
            curricula(id, name, skills_overall,
              curriculum_sessions(session_number, title, description, skills_practiced, parent_engagement_question)
            )
          )`)
        .eq('parent_id', p.id)
        .eq('organization_id', org.id)   // same tenant scoping as the program query above
        .in('status', ['confirmed'])
        .not('camp_session_id', 'is', null)
        .order('registered_at', { ascending: true });

      // 2c. Required-waiver gate — block the portal until the parent has signed
      // every required, active waiver for each of their registrations. A
      // signature is per-registration (matches create-registration).
      const regIds = [...(asRegs || []).map((r) => r.id), ...(cRegs || []).map((r) => r.id)];
      let needsWaivers = [];
      if (regIds.length > 0) {
        const [{ data: wv }, { data: sigs }] = await Promise.all([
          supabase.from('waivers')
            .select('id, name, content, version')
            .eq('organization_id', org.id).eq('active', true).eq('required', true),
          supabase.from('waiver_signatures')
            .select('waiver_id, registration_id').eq('parent_id', p.id),
        ]);
        const signed = new Set((sigs || []).map((s) => `${s.registration_id}:${s.waiver_id}`));
        needsWaivers = (wv || [])
          // Business name substituted here, where the waivers are loaded, so
          // WaiverGate both displays and snapshots the same rendered text.
          .map((w) => ({
            ...w,
            content: renderWaiverText(w.content, org?.name),
            missingRegIds: regIds.filter((rid) => !signed.has(`${rid}:${w.id}`)),
          }))
          .filter((w) => w.missingRegIds.length > 0);
      }
      apply(() => setUnsignedWaivers(needsWaivers));

      // Backfill gate: after-school kids who registered before the pickup/dismissal
      // questions existed still need that info. Only gate when THIS org actually
      // asks the dismissal question (else there's nothing to collect and we'd lock
      // the parent out with an empty form). Summer camps are excluded (only asRegs).
      let asksDismissal = false;
      try {
        const { data: fields } = await supabase.rpc('get_active_registration_fields', { p_org_id: org.id });
        asksDismissal = (fields || []).some((f) => f.standard_key === 'dismissal_method' && f.is_active !== false);
      } catch { asksDismissal = false; }

      const incomplete = [];
      if (asksDismissal) {
        const seenStu = new Set();
        for (const r of asRegs || []) {
          const stu = r.students;
          // The other parent's child: this gate also collects do-not-release and
          // the second guardian, which are not theirs to answer.
          if (stu?.parent_id !== p.id) continue;
          // Unanswered OR answered-but-incomplete. "Aftercare" with no program
          // named is the second case: the family DID answer, so the old
          // `dismissal_method == null` test skipped them, which meant the one
          // screen built to collect missing pickup info was the one screen that
          // could never repair it - every staff surface read "Aftercare (provider
          // not stated)" forever with no in-app route to fix it. Same helper the
          // form and the gate's own blocker use, so all three agree on "complete".
          const needsInfo = stu?.dismissal_method == null
            || dismissalAnswerIncomplete(stu.dismissal_method, stu.aftercare_provider);
          if (stu?.id && needsInfo && !seenStu.has(stu.id)) {
            seenStu.add(stu.id);
            incomplete.push({ student_id: stu.id, name: `${stu.first_name ?? ""} ${stu.last_name ?? ""}`.trim() });
          }
        }
      }
      apply(() => setIncompleteStudents(incomplete));

      // Stay All Day halves (20261202a). Separate read so a failure costs only
      // the badge. A half is badged only while THE SAME CHILD's other half is
      // still confirmed here (asRegs is confirmed rows only): a cancelled
      // afternoon must not leave the morning card saying "pack a lunch".
      // Everything this login can SEE: their own registrations, plus the ones the
      // other parent made for a child they share (20261210a). Display only - the
      // waiver and pickup gates above stay on their own. A failure costs only
      // the shared cards.
      const { data: shared, error: sharedErr } = await supabase.rpc('my_shared_enrollments', { p_org_id: org.id });
      if (sharedErr) console.warn('[dashboard] shared classes unavailable:', sharedErr.message);
      const asSeen = [...(asRegs || []), ...(shared?.programs || [])];
      const campsSeen = [...(cRegs || []), ...(shared?.camps || [])];

      const sadLive = new Set();
      if (asSeen.length) {
        const { data: pairRows, error: pairErr } = await supabase
          .from('registrations').select('id, program_pair_id')
          .in('id', (asRegs || []).map((r) => r.id))
          .not('program_pair_id', 'is', null);
        if (!pairErr) {
          const pairOf = new Map((pairRows || []).map((x) => [x.id, x.program_pair_id]));
          for (const r of shared?.programs || []) if (r.program_pair_id) pairOf.set(r.id, r.program_pair_id);
          for (const r of asSeen) {
            const pair = pairOf.get(r.id);
            if (!pair) continue;
            if (asSeen.some((o) => o.id !== r.id && pairOf.get(o.id) === pair
              && o.students?.id && o.students.id === r.students?.id && o.program_id !== r.program_id)) {
              sadLive.add(r.id);
            }
          }
        }
      }

      // Early drop-off / late pickup booked with a camp (20261222a). Separate read
      // so a failure costs only these lines.
      // The other parent's bookings bring their own (my_shared_enrollments, 20261229b).
      const addonsOf = new Map((shared?.programs || []).map((r) => [r.id, rosterAddons(r)]));
      if (asRegs?.length) {
        const { data: addonRows, error: addonErr } = await supabase
          .from('registrations').select(`id, ${ROSTER_ADDON_COLS}`)
          .in('id', asRegs.map((r) => r.id));
        if (addonErr) console.warn('[dashboard] add-ons unavailable:', addonErr.message);
        for (const r of addonRows ?? []) addonsOf.set(r.id, rosterAddons(r));
      }

      // 3. Normalize + cap sessions at program.session_count
      const merged = [];
      const programIdsForDates = [];

      asSeen.forEach((r) => {
        const pr = r.programs;
        const cur = pr?.curricula;
        const maxSessions = pr?.session_count || 999;
        const sessions = cur?.curriculum_sessions
          ? [...cur.curriculum_sessions]
              .sort((a, b) => a.session_number - b.session_number)
              .slice(0, maxSessions)
          : [];

        const entry = {
          id: r.id, type: 'afterschool',
          // Half of a Stay All Day booking (20261202a): badged on the card so
          // the two camps read as one booking. Both halves live (sadLive above).
          stayAllDay: sadLive.has(r.id),
          addons: addonsOf.get(r.id) ?? [],
          student: r.students,
          name: pr?.curriculum || 'Class',
          site: pr?.program_locations?.name ?? null,
          // Parents kept emailing to ask which room, because the room was typed
          // on the class and read by instructors and rosters but by nothing the
          // family could see. venueLabel owns both the class-beats-site
          // precedence and the separator, shared with the three family emails.
          venue: venueLabel(
            pr?.program_locations?.name,
            pr?.room,
            pr?.program_locations?.room_number,
          ),
          // The PARENT-safe instructions, never the instructor-facing pair this
          // page used to read. Those hold staff logistics and door codes - "get
          // the orange binder from Annie", "the instructor should be here by
          // 2:15" - and this screen was showing them to families. Every site on
          // prod that has instructor text also has parent text (53 and 53,
          // checked 2026-09-09), so nothing goes blank in the swap.
          arrival: pr?.program_locations?.parent_arrival_instructions,
          dismissal: pr?.program_locations?.parent_dismissal_instructions,
          day: pr?.day_of_week,
          startTime: pr?.start_time, endTime: pr?.end_time,
          term: pr?.term, firstDate: pr?.first_session_date,
          programId: pr?.id,
          // NOT maxSessions: that carries the 999 slice sentinel when a program
          // has no session_count, which would render "999 sessions" to parents.
          sessionCount: pr?.session_count || sessions.length,
          sessions,
          sessionDates: [], // meeting dates only — filled by RPC below
          sessionSchedule: [], // full schedule incl. no-school days — filled below
          sessionInfo: getSessionInfo(pr, sessions),
          skillsOverall: cur?.skills_overall,
        };
        merged.push(entry);
        if (pr?.id) programIdsForDates.push({ enrollmentId: r.id, programId: pr.id });
      });

      campsSeen.forEach((r) => {
        const cs = r.camp_sessions;
        const cur = cs?.curricula;
        const sessions = cur?.curriculum_sessions
          ? [...cur.curriculum_sessions].sort((a, b) => a.session_number - b.session_number)
          : [];
        merged.push({
          id: r.id, type: 'camp',
          student: r.students,
          name: cs?.curriculum_name || cur?.name || 'Camp',
          site: cs?.location_name ?? null,
          // A camp has no room of its own yet, so the SITE room is its only
          // source - that is the camp case, class room null. The site name
          // still comes from the denormalized location_name, which is what this
          // surface has always shown.
          venue: venueLabel(
            cs?.location_name,
            null,
            cs?.program_locations?.room_number,
          ),
          day: null,
          startTime: cs?.start_time, endTime: cs?.end_time,
          term: campTermForDate(cs?.starts_on), firstDate: cs?.starts_on, lastDate: cs?.ends_on,
          sessionType: cs?.session_type, weekNum: cs?.week_num,
          programId: null,
          sessionCount: sessions.length,
          sessions, sessionDates: [],
          sessionInfo: null,
          skillsOverall: cur?.skills_overall,
        });
      });

      // 4. Fetch the full schedule via derive_program_session_schedule() —
      // meeting dates AND the skipped no-school days (with reasons). We keep a
      // meeting-dates-only array for the range summary + curriculum-session
      // pairing, and the full schedule for the interleaved timeline render.
      if (programIdsForDates.length > 0) {
        const dateResults = await Promise.all(
          programIdsForDates.map(({ programId }) =>
            supabase.rpc('derive_program_session_schedule', { p_program_id: programId })
          )
        );
        programIdsForDates.forEach(({ enrollmentId }, i) => {
          // The RPC returns rows keyed entry_date/kind/reason/session_time;
          // normalize entry_date -> date. session_time carries the EARLIER time
          // on a kept early-release date — the one day a parent must not assume
          // the usual pickup time.
          const schedule = (dateResults[i]?.data || []).map((x) => ({
            date: x.entry_date, kind: x.kind, reason: x.reason,
            session_time: x.session_time, session_end_time: x.session_end_time,
          }));
          const entry = merged.find((e) => e.id === enrollmentId);
          if (entry) {
            entry.sessionSchedule = schedule;
            entry.sessionDates = schedule
              .filter((x) => x?.kind === 'session')
              .map((x) => x.date);
            // Recount against the real dates now that we have them; the value
            // set above was the weekly-arithmetic fallback.
            entry.sessionInfo = getSessionInfo(
              { session_count: entry.sessionCount, first_session_date: entry.firstDate, day_of_week: entry.day },
              entry.sessions,
              entry.sessionDates,
            );
          }
        });
      }

      // 5. Notification feed
      const { data: notifs } = await supabase
        .from('automation_run_recipients')
        .select('id, status, sent_at, automations(automation_templates(display_name))')
        .eq('parent_id', p.id)
        // Scoped to THIS provider, like the two registration queries above. The
        // RLS policy is `parent_id = current_parent_id()` with no org term, so
        // it returns the family's rows at EVERY provider they use — and the feed
        // is headed "From {org.name}", which would then name one provider above
        // another one's emails. Latent rather than live when this was written:
        // four families on prod use more than one provider, but none of them has
        // an automation row at more than one yet, so nobody could have seen it.
        // Filtering here is what keeps it that way as those two sets converge.
        // It also never got the chance to show, because the feed's own header
        // threw before it could render; it renders for the first time now.
        .eq('organization_id', org.id)
        // Only emails that actually went out. This table is a SEND LOG, not a
        // list of messages: it also holds rows for sends that were deliberately
        // suppressed and rows for sends that failed. All 34 suppressed rows on
        // prod are duplicate-suppressions, by two different mechanisms — 33
        // automatic (a child in a continuous multi-week camp would have
        // triggered the same "Welcome — camp" once per week, so one was sent and
        // the rest were logged) and 1 manual, written by hand in June so the
        // cron would not follow a corrected welcome with a duplicate. Either way
        // the family got the email once; listing the log rows repeats it. A
        // failed row is wrong in the other direction — it would claim we sent
        // something that never arrived. DeliveryIssuesPanel already states this
        // rule for the operator side ("intentional skips never appear here");
        // the family feed was the only reader of this table missing it.
        .eq('status', 'sent')
        // Automation sends only. As of 20260907a this table is the platform's
        // send log, not just the lifecycle one: family transactional email
        // (registration confirmation, thank-you, refund receipt, waitlist
        // invite/lapse, portal invite) is recorded here too. Those rows are for
        // the OPERATOR's visibility, and Jessica's call on 2026-09-07 was that
        // families see nothing new in this feed for now.
        //
        // This is not only a scope choice, it is the correctness one. The label
        // below comes from automations -> automation_templates.display_name; a
        // transactional row has no automation, so every one of them would render
        // as the literal fallback 'Update' — a refund receipt and a registration
        // confirmation shown to a parent as the same word. Turning this feed on
        // for transactional sends means reading `label` instead, plus copy she
        // approves. Do not simply delete this line.
        .not('automation_id', 'is', null)
        .order('sent_at', { ascending: false })
        .limit(10);

      apply(() => {
        setNotifications((notifs || []).map((n) => ({
          id: n.id,
          name: n.automations?.automation_templates?.display_name || 'Update',
          sentAt: n.sent_at,
        })));
        setEnrollments(merged);
      });
      // Unguarded, and only on the foreground path - see the note on `fail`.
      if (!quiet) setLoading(false);
    } catch (err) {
      console.error('Dashboard error:', err);
      fail('fetch_failed');
    }
  }

  async function savePrefs(updated) {
    setSavingPrefs(true);
    setPrefsSaved(false);
    const { error: e } = await supabase
      .from('parents').update({ communication_preferences: updated }).eq('id', parent.id);
    setSavingPrefs(false);
    if (!e) { setPrefs(updated); setPrefsSaved(true); setTimeout(() => setPrefsSaved(false), 2000); }
  }

  const enrolledTerms = useMemo(() => new Set(enrollments.map((e) => e.term).filter(Boolean)), [enrollments]);
  // The term families can actually register for right now. Org config, not a
  // guess from a hardcoded season order — an org running rolling or off-cycle
  // terms has no "next" in TERM_ORDER, and the catalog only ever serves this one.
  const openRegTerm = org?.active_registration_term || null;
  const todayClasses = useMemo(() => enrollments.filter((e) => e.sessionInfo?.state === 'today'), [enrollments]);

  /* ---- Render gates ---- */
  // Fail closed rather than fall back to a tenant. Reaching this means the
  // layout handed us no org, so we have no idea whose data this account belongs
  // to — showing the J2S portal would be a guess with someone's family data.
  if (!slug) {
    return (
      <div className="mx-auto max-w-md px-4 py-16 text-center">
        <h1 className="font-titan text-2xl text-j2s-ink">We couldn&rsquo;t load your provider</h1>
        <p className="mt-3 text-j2s-ink/70">
          Please use the link your provider sent you, or contact them for the correct address.
        </p>
      </div>
    );
  }
  if (authLoading) {
    return <div className="flex min-h-[50vh] items-center justify-center"><div className="animate-pulse text-j2s-ink/50">Loading&hellip;</div></div>;
  }
  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="text-center">
          <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-b-2 border-j2s-purple" />
          <p className="text-j2s-ink/50">Loading your dashboard&hellip;</p>
        </div>
      </div>
    );
  }
  if (error === 'no_account') {
    return (
      <div className="mx-auto max-w-xl px-4 py-12 text-center">
        <h2 className="font-titan text-2xl text-j2s-purple">Check your email to access your dashboard</h2>
        {/* "Still stuck? Email us" only when there is somebody to email. With no
            address on file the sentence would promise a route that does not
            exist, so the offer goes with the link rather than dangling. */}
        <p className="mt-3 text-j2s-ink/70">If you just registered, we sent a sign-in link to your inbox — click it to see your child&rsquo;s schedule and details.{supportEmail ? ' Still stuck? Email us and we’ll sort it out right away.' : ''}</p>
        <Link to={`/${slug}`} className="mt-6 inline-block rounded-lg bg-j2s-purple px-6 py-3 font-bold text-white transition hover:bg-j2s-purple-dark">Browse programs</Link>
        {supportEmail && (
          <p className="mt-4 text-sm text-j2s-ink/60"><a href={supportMailto(supportEmail)} className="font-semibold text-j2s-purple hover:underline">Email {supportEmail}</a></p>
        )}
        <p className="mt-6 text-sm text-j2s-ink/60">
          Are you an instructor?{' '}
          <Link to={`/${slug}/instructor`} className="font-semibold text-j2s-purple hover:underline">Go to the instructor portal →</Link>
        </p>
      </div>
    );
  }
  if (error === 'fetch_failed') {
    return (
      <div className="mx-auto max-w-xl px-4 py-12 text-center">
        <h2 className="font-titan text-2xl text-j2s-purple">Something went wrong</h2>
        {/* Refreshing is the advice that always holds; the email clause is only
            true when an address resolved. */}
        <p className="mt-3 text-j2s-ink/70">We had trouble loading your dashboard. Please try refreshing{supportEmail ? ', or email us if the problem continues.' : '.'}</p>
        {supportEmail && (
          <a href={supportMailto(supportEmail)} className="mt-4 inline-block font-bold text-j2s-purple underline">{supportEmail}</a>
        )}
      </div>
    );
  }

  // Blocking waiver gate — must sign required waivers before seeing details.
  if (unsignedWaivers.length > 0) {
    return <WaiverGate waivers={unsignedWaivers} parent={parent} orgId={org.id} onComplete={() => fetchData()} />;
  }
  if (incompleteStudents.length > 0) {
    return <PickupInfoGate students={incompleteStudents} parent={parent} orgId={org.id} onComplete={() => fetchData()} />;
  }

  return (
    <div className="mx-auto max-w-2xl px-4 pb-8 sm:px-6">
      <div className="pb-2 pt-6 sm:pt-10">
        <h1 className="font-titan text-2xl text-j2s-ink sm:text-3xl">
          Hi {parent?.first_name || 'there'}!
        </h1>
      </div>

      {/* CREDIT BALANCE. Hidden at zero, like every other conditional card here:
          a family who has never been credited should not be taught a concept
          they will never meet.

          THE SECOND SENTENCE IS TODAY'S TRUTH AND HAS A SHELF LIFE. Credits
          cannot yet be applied at checkout, so promising that it "comes off
          your next registration" would be a lie the product cannot keep. It
          says to get in touch instead. When the checkout path lands, this line
          changes to the automatic behaviour and the support nudge goes away -
          it is deliberately the only sentence that needs revisiting.

          Cash-out is NOT offered here even though section 6 grants it, because
          the operator currently has no way to honour it: issuing a credit
          consumes the refundable ceiling, so the refund drawer offers them $0
          until the credit is voided, and there is no void surface yet. A card
          that invited a request nobody can service would be worse than silence. */}
      {/* A stalled payment comes BEFORE a credit balance. One is a problem the
          family has to act on and the other is good news; putting the good news
          first would bury the thing they came here for. */}
      {cardJustSaved && (
        <div className="mb-4 rounded-2xl border border-green-200 bg-green-50 p-5">
          <p className="text-xs font-bold uppercase tracking-widest text-green-800">
            Thanks &mdash; we&rsquo;ve got your new card
          </p>
          <p className="mt-2 text-sm text-j2s-ink/70">
            There&rsquo;s nothing else for you to do. We&rsquo;ll take the payment that didn&rsquo;t
            go through within the next day, and the rest of the plan carries on as normal.
          </p>
        </div>
      )}

      {stalledPlans.length > 0 && !cardJustSaved && (
        <div className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-5">
          <p className="text-xs font-bold uppercase tracking-widest text-red-700">
            A payment didn&rsquo;t go through
          </p>
          <p className="mt-1 font-titan text-2xl text-j2s-ink">
            {formatMoney(stalledPlans.reduce((n, p) => n + p.totalCents, 0))}
          </p>
          {/* Says the spot is safe FIRST. The family's actual fear on reading
              this is that their child has lost their place, and the decline
              email says the same thing - the two must not disagree. */}
          {/* Number-neutral on purpose. This used to choose between "child's
              spot" and "children's spots" from the number of PLANS, which is not
              the number of children: one child in two classes has two stalled
              registrations, so a parent with one child was told about their
              "children". Small, but it is the reassuring half of a message a
              worried parent reads closely. */}
          {/* TWO STATES, each true in the state that selects it. After a FINAL
              notice the email gave a deadline, so the banner repeats that exact
              date (derived by the same rule - paymentDeadlineTwinParity) rather
              than reassuring the family that nothing is at stake. Before one,
              the spot genuinely is held and the banner says so. */}
          <p className="mt-2 text-sm text-j2s-ink/70">
            {stalledPayBy ? (
              <>
                <strong>Please put a new card on by {formatDeadline(stalledPayBy)} so no one loses their spot.</strong>{' '}
              </>
            ) : (
              <>No one has lost their spot. </>
            )}
            This usually means the card expired or was replaced, so
            putting a new one on takes a moment. Once you save it, we&rsquo;ll take this payment
            automatically within a day.
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            {stalledPlans.map((p) => (
              <button
                key={p.registration_id}
                type="button"
                onClick={() => startCardUpdate(p.registration_id)}
                disabled={fixingPlan === p.registration_id}
                className="rounded-lg bg-j2s-purple px-5 py-3 font-bold text-white transition hover:bg-j2s-purple-dark disabled:opacity-60"
              >
                {fixingPlan === p.registration_id
                  ? 'Opening…'
                  : `Update your card${stalledPlans.length > 1 ? ` — ${formatMoney(p.totalCents)}` : ''}`}
              </button>
            ))}
          </div>
          {fixError && <p className="mt-2 text-sm font-semibold text-red-700">{fixError}</p>}
        </div>
      )}

      {creditCents > 0 && (
        <div className="mb-4 rounded-2xl border border-j2s-purple/15 bg-white p-5 shadow-card">
          <p className="text-xs font-bold uppercase tracking-widest text-j2s-purple">
            Your credit with {org.name}
          </p>
          {/* formatMoney takes CENTS and divides internally - passing dollars
              here would have shown $2.94 for a $293.55 credit. */}
          <p className="mt-1 font-titan text-2xl text-j2s-ink">{formatMoney(creditCents)}</p>
          <p className="mt-2 text-sm text-j2s-ink/70">
            This never expires. Get in touch at{' '}
            <a href={supportMailto(supportEmail, enrollments)} className="font-semibold text-j2s-purple underline">
              {supportEmail}
            </a>{' '}
            and we&rsquo;ll put it towards your next class.
          </p>
        </div>
      )}

      {/* Not on Settings, which has the same invite's own controls: two live copies
          would each act on what the other already changed. */}
      {tab !== 'settings' && <PendingParentLogin parentId={parent?.id} orgId={org?.id} />}

      {/* The ONE truth for what a family can register for is the org's
          active_registration_term — the same term the catalog serves. This used
          to advertise `nextTerm`, the term AFTER the parent's latest enrolment,
          which is a J2S-era "upsell the next season" assumption: a Riverbend
          parent enrolled in Fall was told "Winter 2027 registration is open" and
          then landed on a page showing Fall classes. Promise what the link
          actually delivers, and say nothing when they're already signed up for
          the open term. */}
      {openRegTerm && !enrolledTerms.has(openRegTerm) && enrollments.length > 0 && (
        <Link to={`/${org.slug}`} className="mb-4 block rounded-2xl bg-j2s-purple px-5 py-4 text-white shadow-lg transition hover:bg-j2s-purple-dark hover:shadow-xl">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm font-bold">{formatTermLabel(openRegTerm)} registration is open</p>
              <p className="mt-0.5 text-xs text-white/70">Secure your spot for the upcoming term</p>
            </div>
            <span className="shrink-0 rounded-full bg-white px-3.5 py-1.5 text-xs font-bold text-j2s-purple">Register →</span>
          </div>
        </Link>
      )}

      {/* Org's weekly class schedule — for outside-registration tenants whose
          families aren't enrolled through Enrops. Only renders when the org has a
          class_schedule; registration tenants (J2S) show nothing here. */}
      {weeklyClasses.length > 0 && (
        <div className="mb-6 rounded-2xl border border-j2s-purple/10 bg-white p-5 shadow-card sm:p-6">
          <h2 className="font-titan text-xl text-j2s-ink">This week&rsquo;s schedule</h2>
          <div className="mt-4 space-y-5">
            {groupClassesByDay(weeklyClasses).map((g) => (
              <div key={g.day}>
                <h3 className="text-xs font-bold uppercase tracking-widest text-j2s-purple">{g.day}</h3>
                <ul className="mt-2 divide-y divide-j2s-purple/10">
                  {g.items.map((c) => {
                    const time = [c.start_time, c.end_time].filter(Boolean).join(' – ');
                    return (
                      <li key={c.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
                        <span className="font-semibold text-j2s-ink">{c.title}</span>
                        <span className="text-sm text-j2s-ink/70">{time}{c.location_text ? `${time ? ' · ' : ''}${c.location_text}` : ''}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="sticky top-0 z-10 -mx-4 bg-white/95 px-4 backdrop-blur sm:-mx-6 sm:px-6">
        <nav className="flex border-b border-j2s-purple/10">
          {TABS.filter((t) => t.key !== 'photos' || (classPhotosOn && enrollments.some((e) => e.programId))).map((t) => {
            const Icon = TAB_ICONS[t.key];
            const active = tab === t.key;
            return (
              <button key={t.key} onClick={() => setTab(t.key)}
                className={`flex flex-1 flex-col items-center gap-0.5 py-3 text-xs font-semibold transition sm:flex-row sm:justify-center sm:gap-1.5 sm:text-sm ${
                  active ? 'border-b-2 border-j2s-purple text-j2s-purple' : 'text-j2s-ink/40 hover:text-j2s-ink/70'
                }`}>
                <Icon className="h-5 w-5" />
                {t.label}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="mt-6">
        {tab === 'today' && <TodayTab todayClasses={todayClasses} enrollments={enrollments} notifications={notifications} org={org} />}
        {tab === 'schedule' && <ScheduleTab enrollments={enrollments} />}
        {tab === 'classes' && <ClassesTab enrollments={enrollments} expandedCards={expandedCards} toggleCard={toggleCard} slug={org.slug} />}
        {tab === 'photos' && classPhotosOn && <ClassPhotosTab enrollments={enrollments} supportEmail={supportEmail} orgName={org?.name} />}
        {tab === 'settings' && <SettingsTab prefs={prefs} savingPrefs={savingPrefs} prefsSaved={prefsSaved} onToggle={(key) => savePrefs({ ...prefs, [key]: !prefs[key] })} supportEmail={supportEmail} enrollments={enrollments} parentId={parent?.id} />}
      </div>
    </div>
  );
}

/* ==================================================================== */
/*  HOME TAB (key 'today')                                               */
/* ==================================================================== */
// `org` is a PROP, not a closure read. TodayTab is a module-level sibling of
// Dashboard, so the `org` from Dashboard's useOutletContext() is not in scope
// here — and `org?.name` does NOT guard an undeclared identifier, only a missing
// property. Without the prop this threw `ReferenceError: org is not defined` the
// moment a family had one notification to show, and ChunkErrorBoundary rethrows
// anything that isn't a chunk-load failure, so the whole dashboard went blank.
// Live on prod from 2026-07-24 until this commit; a paying parent reported it
// as "this link doesn't work" because it fires right after the first automation
// email lands. There is no ESLint in this repo, so no-undef never ran on it.
function TodayTab({ todayClasses, enrollments, notifications, org }) {
  if (enrollments.length === 0) {
    return <EmptyState title="No enrollments yet" body="Once you register for a class, you'll see what your child is learning each day." cta="Browse programs" to={`/${org.slug}`} />;
  }

  const kids = pickupChildren(enrollments);
  const upcoming = nextClasses(enrollments, localTodayIso());

  return (
    <div className="space-y-6">
      {/* THE ONE ROUTE A FAMILY HAS to change how their child leaves. It was a
          small link on the Classes tab, and parents could not find it. What is
          on file is said out loud, so nobody opens the page just to check. */}
      {kids.length > 0 && <PickupButton kids={kids} slug={org.slug} />}
      <ReportAbsence orgId={org.id} orgName={org.name} />

      {todayClasses.length > 0 && (
        <div className="space-y-2">
          <SectionLabel>Today in class</SectionLabel>
          {groupSiblings(todayClasses).map((g) => <TodayCard key={g.enrollment.id} enrollment={g.enrollment} names={g.names} />)}
        </div>
      )}

      {upcoming.length > 0 && (
        <div className="space-y-2">
          <SectionLabel>Next class</SectionLabel>
          {upcoming.map((n) => (
            <div key={n.enrollment.id} className="rounded-2xl border border-j2s-purple/10 bg-white px-5 py-4 shadow-card">
              <p className="font-bold text-j2s-ink">
                {n.weekday}, {formatCalendarDate(n.date)}{n.start ? ` · ${timeSpan(n.start, n.end)}` : ''}
              </p>
              <p className="mt-0.5 text-sm text-j2s-ink/70">
                {[n.names, n.enrollment.name].filter(Boolean).join(' · ')}{n.enrollment.venue ? ` at ${n.enrollment.venue}` : ''}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Only when every class is over. Dates that failed to load are not proof. */}
      {upcoming.length === 0 && enrollments.every((e) => e.sessionInfo?.state === 'complete') && (
        <div className="rounded-2xl border border-j2s-purple/10 bg-white p-6 text-center shadow-card">
          <p className="text-sm text-j2s-ink/60">No classes coming up.</p>
        </div>
      )}

      {/* Below what a parent came for: these lines cannot be opened yet. */}
      {notifications.length > 0 && (
        <div className="space-y-2">
          <SectionLabel>From {org.name}</SectionLabel>
          {notifications.map((n) => (
            <div key={n.id} className="flex items-center gap-3 rounded-xl border-l-4 border-l-j2s-purple border border-j2s-purple/10 bg-j2s-purple/[0.03] px-4 py-3">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-j2s-purple/10">
                <svg className="h-4 w-4 text-j2s-purple" viewBox="0 0 20 20" fill="currentColor">
                  <path d="M10 2a6 6 0 00-6 6v3.586l-.707.707A1 1 0 004 14h12a1 1 0 00.707-1.707L16 11.586V8a6 6 0 00-6-6zM10 18a3 3 0 01-3-3h6a3 3 0 01-3 3z" />
                </svg>
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-j2s-ink">{n.name}</p>
                <p className="text-xs text-j2s-ink/40">{timeAgo(n.sentAt)}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// One button for the whole family. One child: straight to their page. More than
// one: it opens to ask which child.
function PickupButton({ kids, slug }) {
  const [open, setOpen] = useState(false);
  const line = (c) => {
    const who = [c.student.first_name, c.className].filter(Boolean).join(' · ');
    const onFile = dismissalSummary(c.student);
    return onFile ? `${who}: ${onFile}` : who;
  };
  const pageOf = (c) => `/${slug}/dashboard/child/${c.id}`;
  const one = kids.length === 1;
  const face = (
    <>
      <span className="min-w-0">
        <span className="block font-bold text-j2s-purple">Pickup &amp; dismissal</span>
        <span className="mt-0.5 block text-sm text-j2s-ink/70">
          {one ? line(kids[0]) : open ? 'Which child?' : [...new Set(kids.map((c) => c.student.first_name))].join(', ')}
        </span>
      </span>
      {one || !open
        ? <span className="shrink-0 rounded-full bg-j2s-purple px-3.5 py-1.5 text-xs font-bold text-white">View or change</span>
        : <ChevronDown open className="shrink-0 text-j2s-purple" />}
    </>
  );
  const row = 'flex w-full items-center justify-between gap-3 px-5 py-4 text-left transition hover:bg-j2s-purple/[0.03]';
  return (
    <div className="overflow-hidden rounded-2xl border-2 border-j2s-purple/20 bg-white shadow-card">
      {one
        ? <Link to={pageOf(kids[0])} className={row}>{face}</Link>
        : <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={row}>{face}</button>}
      {!one && open && kids.map((c) => (
        <Link key={c.id} to={pageOf(c)} className={`${row} border-t border-j2s-purple/10 text-sm font-semibold text-j2s-ink`}>
          <span className="min-w-0">{line(c)}</span>
          <span aria-hidden="true" className="shrink-0 text-j2s-purple">&rarr;</span>
        </Link>
      ))}
    </div>
  );
}

function TodayCard({ enrollment: e, names }) {
  const s = e.sessionInfo?.session;
  // `s` is null once the program outruns the authored lesson plans (a 10-week
  // term with 8 plans). The class IS still on today, so keep the card and drop
  // only the lesson-specific detail - bailing here left the "Today in class"
  // heading sitting above nothing.
  if (!e.sessionInfo) return null;
  const { start, end } = meetingTimes(e, localTodayIso());
  return (
    <div className="rounded-2xl border border-j2s-purple/10 bg-white shadow-card overflow-hidden">
      <div className="h-1 bg-j2s-purple" />
      <div className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-wider text-j2s-purple/70">
              Session {e.sessionInfo.sessionNumber} of {e.sessionInfo.totalSessions}
            </p>
            <p className="mt-1 text-lg font-bold text-j2s-ink">{s?.title || e.name}</p>
          </div>
          <span className="shrink-0 rounded-full bg-j2s-green/10 px-2.5 py-1 text-xs font-bold text-j2s-green-dark">Today</span>
        </div>
        <p className="mt-1 text-sm text-j2s-ink/60">
          {names} &middot; {e.name}{e.venue ? ` at ${e.venue}` : ''}
        </p>
        {start && <p className="mt-0.5 text-sm font-semibold text-j2s-ink">{timeSpan(start, end)}</p>}
        {s?.description && <p className="mt-3 text-sm leading-relaxed text-j2s-ink/70">{s.description}</p>}
        {s?.skills_practiced?.length > 0 && (
          <div className="mt-3">
            <p className="mb-1.5 text-xs font-bold uppercase tracking-wider text-j2s-ink/40">Skills</p>
            <div className="flex flex-wrap gap-1.5">
              {s.skills_practiced.filter(Boolean).map((skill, i) => (
                <span key={i} className="rounded-full bg-j2s-purple/10 px-2.5 py-0.5 text-xs font-medium text-j2s-purple">{skill}</span>
              ))}
            </div>
          </div>
        )}
        {s?.parent_engagement_question && (
          <div className="mt-4 rounded-xl bg-amber-50 p-4">
            <p className="text-xs font-bold uppercase tracking-wider text-amber-700">{'💬'} Ask your child tonight</p>
            <p className="mt-1.5 text-sm italic leading-relaxed text-amber-900">&ldquo;{s.parent_engagement_question}&rdquo;</p>
          </div>
        )}
      </div>
    </div>
  );
}

/* ==================================================================== */
/*  SCHEDULE TAB — actual session dates from derive_program_session_dates */
/* ==================================================================== */
function ScheduleTab({ enrollments }) {
  const afterschool = enrollments.filter((e) => e.type === 'afterschool');
  const camps = enrollments.filter((e) => e.type === 'camp');

  if (afterschool.length === 0 && camps.length === 0) {
    return (
      <div className="rounded-2xl border border-j2s-purple/10 bg-white p-6 text-center shadow-card">
        <p className="text-j2s-ink/50">No classes scheduled yet.</p>
      </div>
    );
  }

  const todayStr = new Date().toISOString().split('T')[0];

  return (
    <div className="space-y-8">
      {afterschool.map((e) => (
        <div key={e.id}>
          <SectionLabel>
            {e.student?.first_name} &middot; {e.name}
          </SectionLabel>
          <p className="mt-0.5 text-xs text-j2s-ink/60">
            {e.day}s {fmtTime(e.startTime)}{e.endTime ? `–${fmtTime(e.endTime)}` : ''}
            {e.venue ? ` at ${e.venue}` : ''}
          </p>

          {(e.sessionSchedule?.length > 0 || e.sessionDates.length > 0) ? (
            <div className="mt-3 space-y-1">
              {(() => {
                // Prefer the full schedule (with no-school rows); fall back to
                // meeting-dates-only if the schedule RPC didn't populate.
                const rows = e.sessionSchedule?.length > 0
                  ? e.sessionSchedule
                  : e.sessionDates.map((date) => ({ date, kind: 'session', reason: null }));
                const totalSessions = e.sessionDates.length;
                let sessionIdx = -1; // running index into curriculum sessions
                return rows.map((row) => {
                  const date = row.date;
                  if (row.kind === 'no_school') {
                    const isPast = date < todayStr;
                    return (
                      <div
                        key={`ns-${date}`}
                        className={`flex items-center gap-3 rounded-lg px-3 py-2 ${isPast ? 'opacity-40' : ''}`}
                      >
                        <div className="w-5 shrink-0 text-center">
                          <div className="mx-auto h-2.5 w-2.5 rounded-full border-2 border-j2s-ink/15" />
                        </div>
                        <p className="w-28 shrink-0 text-sm text-j2s-ink/40 line-through">
                          {fmtDateShort(date)}
                        </p>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm italic text-j2s-ink/50 truncate">
                            No school · {row.reason || 'No class'}
                          </p>
                        </div>
                      </div>
                    );
                  }
                  sessionIdx += 1;
                  const idx = sessionIdx;
                  const isPast = date < todayStr;
                  const isToday = date === todayStr;
                  const session = e.sessions[idx];
                  return (
                    <div
                      key={`s-${date}`}
                      className={`flex items-center gap-3 rounded-lg px-3 py-2 ${
                        isToday ? 'bg-j2s-purple/10 ring-1 ring-j2s-purple/20' : isPast ? 'opacity-40' : 'bg-white'
                      }`}
                    >
                      {/* Check or dot */}
                      <div className="w-5 shrink-0 text-center">
                        {isPast ? (
                          <svg className="mx-auto h-4 w-4 text-j2s-green" viewBox="0 0 20 20" fill="currentColor">
                            <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                          </svg>
                        ) : isToday ? (
                          <div className="mx-auto h-3 w-3 rounded-full bg-j2s-purple" />
                        ) : (
                          <div className="mx-auto h-2.5 w-2.5 rounded-full border-2 border-j2s-purple/30" />
                        )}
                      </div>

                      {/* Date */}
                      <p className={`w-28 shrink-0 text-sm ${isToday ? 'font-bold text-j2s-purple' : 'text-j2s-ink/80'}`}>
                        {fmtDateShort(date)}
                      </p>

                      {/* Session title */}
                      <div className="min-w-0 flex-1">
                        {session ? (
                          <p className={`text-sm truncate ${isToday ? 'font-semibold text-j2s-ink' : 'text-j2s-ink/80'}`}>
                            {session.title}
                          </p>
                        ) : (
                          <p className="text-sm text-j2s-ink/50">Session {idx + 1}</p>
                        )}
                        {/* EARLY RELEASE. School lets out early, so this one
                            class starts earlier than the time on the card
                            above. Said on the row itself because a parent reads
                            the date, not the header, when working out pickup. */}
                        {row.reason === 'Early release' && (
                          <p className="text-xs font-semibold text-j2s-ink/70">
                            {earlyReleaseLine(row.session_time, row.session_end_time)}
                          </p>
                        )}
                      </div>

                      {/* Session number badge */}
                      <span className="shrink-0 text-xs text-j2s-ink/50">{idx + 1}/{totalSessions}</span>
                    </div>
                  );
                });
              })()}
            </div>
          ) : (
            <p className="mt-3 text-sm text-j2s-ink/60">
              {e.firstDate ? `Starts ${fmtDate(e.firstDate)} · ${e.sessionCount} sessions` : `${e.sessionCount} sessions`}
            </p>
          )}
        </div>
      ))}

      {camps.length > 0 && (
        <>
          <SectionLabel>Camp sessions</SectionLabel>
          {camps.map((e) => (
            <div key={e.id} className="rounded-2xl border border-j2s-purple/10 bg-white p-4 shadow-card">
              <p className="text-sm font-semibold text-j2s-ink">{e.name}</p>
              <p className="mt-0.5 text-xs text-j2s-ink/50">
                {e.student?.first_name}{e.venue ? ` · ${e.venue}` : ''}
                {e.firstDate && e.lastDate ? ` · ${fmtDateShort(e.firstDate)}–${fmtDateShort(e.lastDate)}` : ''}
                {e.startTime ? ` · ${fmtTime(e.startTime)}–${fmtTime(e.endTime)}` : ''}
              </p>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

/* ==================================================================== */
/*  CLASSES TAB                                                         */
/* ==================================================================== */
function ClassesTab({ enrollments, expandedCards, toggleCard, slug }) {
  if (enrollments.length === 0) {
    return <EmptyState title="No enrollments yet" body="Browse programs to get started." cta="Browse programs" to={`/${slug}`} />;
  }

  const byStudent = {};
  enrollments.forEach((e) => {
    const key = e.student ? `${e.student.first_name} ${e.student.last_name}` : 'Your child';
    if (!byStudent[key]) byStudent[key] = [];
    byStudent[key].push(e);
  });

  return (
    <div className="space-y-6">
      {Object.entries(byStudent).map(([name, classes]) => (
        <div key={name}>
          <SectionLabel>{name}</SectionLabel>
          <div className="mt-2 space-y-3">
            {classes.map((e) => (
              <ClassCard key={e.id} enrollment={e} expanded={expandedCards.has(e.id)} onToggle={() => toggleCard(e.id)} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function ClassCard({ enrollment: e, expanded, onToggle }) {
  const isCamp = e.type === 'camp';
  const hasSchedule = e.sessions.length > 0;
  const count = e.sessionCount;
  const scheduleLabel = isCamp
    ? `day-by-day schedule (${count} days)`
    : `week-by-week schedule (${count} sessions)`;

  return (
    <div className="rounded-2xl border border-j2s-purple/10 bg-white shadow-card overflow-hidden">
      <div className="p-4">
        <p className="font-semibold text-j2s-purple">
          {e.name}
          {e.stayAllDay && (
            <span className="ml-2 rounded-full bg-j2s-orange/15 px-2 py-0.5 text-xs font-bold uppercase tracking-wider text-j2s-orange-dark">
              Stay All Day
            </span>
          )}
        </p>
        {e.stayAllDay && (
          <p className="mt-1 text-xs text-j2s-ink/60">Both camps plus a supervised lunch. Pack a lunch each day.</p>
        )}
        {(e.addons ?? []).map((a) => (
          <p key={a.kind} className="mt-1 text-sm font-semibold text-j2s-ink">
            {a.badge}{a.pending && <span className="font-normal text-j2s-ink/60"> (not confirmed yet)</span>}
          </p>
        ))}
        <div className="mt-1 space-y-0.5 text-sm text-j2s-ink/60">
          {e.venue && <p>at {e.venue}</p>}
          {e.day && <p>{e.day}s, {fmtTime(e.startTime)}{e.endTime ? `–${fmtTime(e.endTime)}` : ''}</p>}
          {!e.day && e.startTime && <p>{fmtTime(e.startTime)}{e.endTime ? `–${fmtTime(e.endTime)}` : ''}</p>}
          {/* Date range from actual session dates */}
          {e.sessionDates?.length > 0 && (
            <p>{fmtDateShort(e.sessionDates[0])}–{fmtDateShort(e.sessionDates[e.sessionDates.length - 1])}</p>
          )}
          {e.sessionDates?.length === 0 && e.firstDate && !isCamp && <p>Starts {fmtDate(e.firstDate)}</p>}
          {isCamp && e.firstDate && e.lastDate && <p>{fmtDateShort(e.firstDate)}–{fmtDateShort(e.lastDate)}</p>}
          {e.term && <p className="text-xs text-j2s-ink/40">{formatTermLabel(e.term)}</p>}
        </div>

        {(e.arrival || e.dismissal) && (
          <div className="mt-3 border-t border-j2s-purple/5 pt-3 space-y-2">
            {e.arrival && (
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-j2s-ink/40">Arrival</p>
                <p className="mt-0.5 text-sm text-j2s-ink/60">{e.arrival}</p>
              </div>
            )}
            {e.dismissal && (
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-j2s-ink/40">Dismissal</p>
                <p className="mt-0.5 text-sm text-j2s-ink/60">{e.dismissal}</p>
              </div>
            )}
          </div>
        )}

        {!hasSchedule && e.skillsOverall && (
          <div className="mt-3 border-t border-j2s-purple/5 pt-3">
            <p className="text-xs font-bold uppercase tracking-wider text-j2s-ink/40">Skills</p>
            <p className="mt-1 text-sm text-j2s-ink/60">{e.skillsOverall}</p>
          </div>
        )}

        {hasSchedule && (
          <button type="button" onClick={onToggle}
            className="mt-3 flex w-full items-center justify-between border-t border-j2s-purple/5 pt-3 text-left text-sm font-semibold text-j2s-purple hover:text-j2s-purple-dark transition">
            <span>{expanded ? 'Hide' : 'View'} {scheduleLabel}</span>
            <ChevronDown open={expanded} className="text-j2s-purple" />
          </button>
        )}
      </div>
      {expanded && hasSchedule && <SessionTimeline sessions={e.sessions} isCamp={isCamp} />}
    </div>
  );
}

/* ==================================================================== */
/*  SETTINGS TAB                                                        */
/* ==================================================================== */
function SettingsTab({ prefs, savingPrefs, prefsSaved, onToggle, supportEmail, enrollments, parentId }) {
  return (
    <div className="space-y-8">
      <OtherParentSettings parentId={parentId} enrollments={enrollments} />
      <div>
        <SectionLabel>Email preferences</SectionLabel>
        <p className="mt-1 text-sm text-j2s-ink/40">Choose which emails you'd like to receive.</p>
        <div className="mt-4 space-y-3">
          {PREF_OPTIONS.map((opt) => (
            <label key={opt.key} className="flex cursor-pointer items-start gap-3 rounded-xl border border-j2s-purple/10 bg-white p-4 transition hover:border-j2s-purple/20">
              <button type="button" role="switch" aria-checked={!!prefs?.[opt.key]} disabled={savingPrefs}
                onClick={(ev) => { ev.preventDefault(); onToggle(opt.key); }}
                className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 rounded-full transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-j2s-purple/40 ${prefs?.[opt.key] ? 'bg-j2s-purple' : 'bg-gray-300'}`}>
                <span className={`inline-block h-5 w-5 transform rounded-full bg-white shadow-sm transition-transform duration-200 mt-0.5 ${prefs?.[opt.key] ? 'translate-x-[22px]' : 'translate-x-0.5'}`} />
              </button>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-j2s-ink">{opt.label}</p>
                <p className="mt-0.5 text-xs text-j2s-ink/40">{opt.desc}</p>
              </div>
            </label>
          ))}
        </div>
        {prefsSaved && <p className="mt-2 text-sm font-medium text-green-600">Saved!</p>}
      </div>
      {/* The whole card goes when there is no address. A "Questions?" panel with
          nowhere to send them is furniture, not help. */}
      {supportEmail && (
        <div className="rounded-2xl border border-j2s-purple/10 bg-white p-5 text-center shadow-card">
          <p className="text-sm text-j2s-ink/50">
            Questions? Email{' '}
            <a href={supportMailto(supportEmail, enrollments)} className="font-semibold text-j2s-purple hover:underline">{supportEmail}</a>
          </p>
        </div>
      )}
    </div>
  );
}

/* ==================================================================== */
/*  Shared                                                               */
/* ==================================================================== */
function SectionLabel({ children, className = '' }) {
  return <p className={`text-xs font-bold uppercase tracking-wider text-j2s-ink/40 ${className}`}>{children}</p>;
}

function EmptyState({ title, body, cta, to }) {
  return (
    <div className="rounded-2xl border border-j2s-purple/10 bg-white p-8 text-center shadow-card">
      <p className="text-lg font-bold text-j2s-ink/70">{title}</p>
      <p className="mt-2 text-sm text-j2s-ink/50">{body}</p>
      {cta && to && <Link to={to} className="mt-5 inline-block rounded-lg bg-j2s-purple px-6 py-3 text-sm font-bold text-white transition hover:bg-j2s-purple-dark">{cta}</Link>}
    </div>
  );
}

function SessionTimeline({ sessions, isCamp }) {
  const prefix = isCamp ? 'Day' : 'Week';
  return (
    <div className="border-t border-j2s-purple/10 bg-j2s-purple/[0.02] px-5 py-4">
      <div className="space-y-4">
        {sessions.map((s, idx) => (
          <div key={s.session_number} className="relative pl-7">
            <div className="absolute left-0 top-1 h-4 w-4 rounded-full border-2 border-j2s-purple bg-white" />
            {idx < sessions.length - 1 && <div className="absolute left-[7px] top-5 bottom-0 w-0.5 bg-j2s-purple/15" />}
            <p className="text-xs font-bold uppercase tracking-wider text-j2s-purple/70">{prefix} {s.session_number}</p>
            <p className="mt-0.5 text-sm font-semibold text-j2s-ink">{s.title}</p>
            {s.skills_practiced?.length > 0 && (
              <div className="mt-1.5">
                <p className="mb-1 text-xs font-bold uppercase tracking-wider text-j2s-purple/50">Skills</p>
                <div className="flex flex-wrap gap-1.5">
                  {s.skills_practiced.filter(Boolean).map((skill, i) => (
                    <span key={i} className="rounded-full bg-j2s-purple/10 px-2.5 py-0.5 text-xs font-medium text-j2s-purple">{skill}</span>
                  ))}
                </div>
              </div>
            )}
            {s.parent_engagement_question && (
              <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2">
                <p className="text-xs font-bold text-amber-700">{'💬'} Ask your child</p>
                <p className="mt-0.5 text-sm italic text-amber-900">&ldquo;{s.parent_engagement_question}&rdquo;</p>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
