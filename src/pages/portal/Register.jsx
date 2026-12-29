import React, { useEffect, useState, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams, useOutletContext } from 'react-router-dom';
import { supabase, API_BASE } from '../../lib/supabase.js';
import { advanceProblem } from '../../lib/registerAdvance.js';
import { VIP_PRICE_PER_TERM_CENTS, INSTALLMENT_MIN_CENTS, promoProblemFor } from '../../lib/pricing.js';
import { schoolYearTermsForFall } from '../../lib/terms.js';
import { spreadCreditAcrossLines } from '../../lib/creditSpread.js';
import { isCampProgram } from '../../lib/programSchedule.js';
import { classSaleStatus } from '../../lib/classSeasons.js';
import { questionAppliesToCart } from '../../lib/registrationFields.js';
import { useCart } from '../../context/CartContext.jsx';
import StepIndicator from '../../components/StepIndicator.jsx';
import StepStudent from './register-steps/StepStudent.jsx';
import StepParent from './register-steps/StepParent.jsx';
import StepWaivers from './register-steps/StepWaivers.jsx';
import StepReview from './register-steps/StepReview.jsx';
import StepPay from './register-steps/StepPay.jsx';
import { parseRegFields, pickupDnrConflicts } from './register-steps/RegExtraFields.jsx';
import { renderWaiverText } from '../../lib/waiverText.js';
import { vipBundleAllowed, fetchVipOfferingPublic } from '../../lib/vipOffering.js';
import { readAttribution } from '../../lib/attribution.js';
import { fetchPrereqMap } from '../../lib/curriculumPrereqs.js';
import { loadStayAllDayPairs, loadPairFullFlags, pairForProgram, stayAllDayItem } from '../../lib/stayAllDay.js';
import StayAllDayOffer from '../../components/StayAllDayOffer.jsx';
import CampAddonOffer from '../../components/CampAddonOffer.jsx';
import { loadCampAddons, offerableAddons, refreshedAddonItems, withoutAddons, todayInZone, cartAddon } from '../../lib/campAddons.js';
import { programsInItem } from '../../lib/cartPrograms.js';
import { useAuth } from '../../context/AuthContext.jsx';
import CheckoutEmailCode from '../../components/CheckoutEmailCode.jsx';
import { pickSavedChildren, studentPrefill, savedContactsForCart } from '../../lib/savedFamily.js';

// Tenant resolution: `org` (id, slug, name, ...) is provided by PublicLayout
// via Outlet context — see src/layouts/PublicLayout.jsx. No more hardcoded
// ORG_ID / ORG_SLUG. Every query scopes by org.id; navigations use org.slug.
export default function Register() {
  const { org } = useOutletContext();
  const ORG_SLUG = org.slug;
  const ORG_ID = org.id;
  // Lean registration operators (enrops_platform): trim the after-school-specific
  // student fields (grade, homeroom teacher, school-flavored referral) that don't
  // fit a dance / music / chess program. Legacy J2S keeps the full childcare form.
  const isLean = org?.instructor_pay_model !== 'legacy_own_platform';
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const {
    cart,
    activeChild,
    pricing,
    setActiveChildSchool,
    setActiveChildItem,
    updateActiveStudent,
    updateActiveChild,
    updateParent,
    setActiveChildWaiver,
    setPromo,
    setPromoInput,
    setPromoError,
    togglePaymentPlan,
    setSiblingPct,
    setOrgTimeZone,
    addAnotherChild,
    updateChild,
    claimCartFor,
    setGuestEmail,
    toggleActiveChildAddon,
  } = useCart();

  const [step, setStep] = useState(0);
  const [schools, setSchools] = useState([]);
  const [programs, setPrograms] = useState([]);
  // Stay All Day pairs of this business (src/lib/stayAllDay.js). Loaded with
  // the programs; [] until then and if the read fails (then no offer is shown).
  const [sadPairs, setSadPairs] = useState([]);
  const [sadFull, setSadFull] = useState({}); // { programId: true } for full paired camps
  const [sadLoaded, setSadLoaded] = useState(false);
  // curriculum_id -> prerequisite text, loaded fresh on every visit. The review
  // screen looks each cart line up here by its curriculum_id, so a cart restored
  // from sessionStorage still shows the CURRENT text (never a frozen copy).
  const [prereqMap, setPrereqMap] = useState(() => new Map());
  const [waivers, setWaivers] = useState([]);
  // customizable-registration: org's enabled standard + active custom questions.
  // Empty {std:{},custom:[]} = today's behavior (no extra fields render).
  const [regFields, setRegFields] = useState({ std: {}, custom: [] });
  const [feeConfig, setFeeConfig] = useState(null); // {fee_pass_through, platform_fee_card_pct, platform_fee_cap_cents}
  // This provider's published cancellation/refund policy, shown on the pay step
  // before any money is taken (v4 section 6). null = none published.
  const [cancellationPolicy, setCancellationPolicy] = useState(null);
  // THIS FAMILY'S SPENDABLE CREDIT WITH THIS PROVIDER, and 0 unless they are
  // SIGNED IN. It is display only - create-checkout reads the balance itself
  // and never trusts a number from the browser - but a family should not first
  // learn what they are paying on the Stripe page.
  //
  // ONLY WHEN SIGNED IN, and that is a deliberate limit rather than an
  // oversight. Registration here is a guest flow, so the only way to tell a
  // signed-out visitor their balance would be to look it up by the email they
  // typed - which would let anyone probe any address for a balance. Every
  // comparable platform shows this figure, and every one of them has the family
  // logged in first. Signed out, the credit is still APPLIED; they see it as
  // "Account credit" on the Stripe page instead.
  const [familyCreditCents, setFamilyCreditCents] = useState(0);
  // WHOSE balance that is. The figure is resolved from the SESSION, but
  // create-checkout applies credit to the parent create-registration resolves
  // from the EMAIL TYPED INTO THIS FORM - two different keys. A signed-in
  // parent registering under a second guardian's address, or with a typo,
  // would otherwise be shown "- $240.00" and then charged the full amount.
  const [creditForEmail, setCreditForEmail] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // The error banner, so a failure can be scrolled to the family. See the effect below.
  const errorRef = useRef(null);
  const [submitting, setSubmitting] = useState(false);
  // A saved or shared ?program= link to a class that has CLOSED to sign-ups
  // (finished, or started while the business has Late sign-ups off). Shown as a
  // plain message up front, instead of a form checkout would refuse at the end.
  const [closedProgram, setClosedProgram] = useState(null); // { program, status } | null

  // ---------------------------------------------------------------------
  // THE SIGNED-IN FAMILY (2026-12-01; guests 2026-12-04). A family we recognize
  // may confirm their email with a code (CheckoutEmailCode); a new email, or Skip,
  // checks out as a guest, and create-registration then writes nothing already on
  // file. Once signed in we know who they are,
  // so their saved children are offered instead of being typed again - and
  // re-registering a child reuses their record rather than making a duplicate.
  const { user: authUser, signOut, loading: authLoading } = useAuth();
  // { parent, children, contactsByStudent, loadedFor, failedFor } for THIS login at THIS
  // business. RLS does the authorization: parents_see_own_students and
  // student_contacts_parent_read return only this family's rows. `loadedFor` is
  // the user id the lists belong to, so nothing is judged against a load that has
  // not finished (or that belongs to the previous login).
  // `failedFor`: the user id whose read FAILED (see the catch below).
  const emptySavedFamily = { parent: null, children: [], contactsByStudent: new Map(), loadedFor: null, failedFor: null };
  const [savedFamily, setSavedFamily] = useState(emptySavedFamily);
  // Bumped to re-read the family (see the visibilitychange effect below).
  const [savedFamilyReload, setSavedFamilyReload] = useState(0);
  // Keyed on the user's ID, never the user object: supabase hands back a new
  // object on every tab-back, which would reload this (and re-fill the form) each
  // time the family switches tabs.
  const authUserId = authUser?.id || null;
  // A LOGIN IS NOT NECESSARILY A FAMILY (2026-12-04). A school partner, an
  // instructor or staff member signed in elsewhere on the site is still signed in
  // here, and their login is not the family registering: treating it as one
  // locked the registration's email to the partner's own. So the session counts
  // only once it has a family record (claim_parent_record, below). A login with
  // none goes through the email step like any guest and stays signed in where
  // it was. A family gets a session only from a code we sent to a family on
  // file, so a real family always has a record. If the read FAILS we cannot
  // tell, and the login is treated as the family (the server decides with the
  // same claim either way; "Use a different email" is always there).
  const familyLoginKnown = !!authUserId
    && (savedFamily.loadedFor === authUserId || savedFamily.failedFor === authUserId);
  const isFamilyLogin = familyLoginKnown
    && (savedFamily.failedFor === authUserId || !!savedFamily.parent);
  // Still finding out: don't flash the email step at a family who is signed in.
  const checkingLogin = authLoading || (!!authUserId && !familyLoginKnown);
  // The signed-in FAMILY's email, '' when there is none (a guest, or a login
  // that is not a family). Every "signed in" decision on this page reads this.
  const signedInEmail = isFamilyLogin ? (authUser?.email || '').trim().toLowerCase() : '';
  // The registration's email once the first step is done: the signed-in
  // family's, or the one a guest typed (a new family, or Skip). '' = still on
  // the email step. A family session always wins over a guest email from earlier.
  const checkoutEmail = signedInEmail || String(cart.guest_email || '').trim().toLowerCase();
  // "Give them their own login?" - not for a guest whose email we recognize and
  // who skipped the code, nor when every child here is the other parent's
  // (create-registration refuses both too).
  const allOtherParents = cart.children.every((c) => c.other_parents_child);
  const offerLogin = (!!signedInEmail || !cart.guest_recognized) && !allOtherParents;
  useEffect(() => {
    let cancelled = false;
    if (!authUserId || !ORG_ID) {
      setSavedFamily(emptySavedFamily);
      return () => { cancelled = true; };
    }
    (async () => {
      try {
        // CLAIM FIRST, then read. The code card also calls claim_parent_record,
        // but this effect starts the moment the session lands - before that call
        // has linked an existing record to the login - and a family whose record
        // was not yet linked would be shown no children at all. Calling it here
        // makes the order irrelevant (it is idempotent).
        const { data: parentId, error: claimErr } = await supabase.rpc('claim_parent_record');
        if (claimErr) throw claimErr;
        if (!parentId) {
          if (!cancelled) setSavedFamily({ ...emptySavedFamily, loadedFor: authUserId });
          return;
        }
        const { data: parentRow, error: pErr } = await supabase
          .from('parents')
          .select('id, first_name, last_name, phone')
          .eq('id', parentId)
          .maybeSingle();
        if (pErr) throw pErr;
        if (!parentRow) {
          if (!cancelled) setSavedFamily({ ...emptySavedFamily, loadedFor: authUserId });
          return;
        }
        // Plus the children another parent shared with this login. Listed by id
        // rather than left to RLS, which also lets an operator who is a parent
        // read every child at the business. A failed read only costs the shared
        // ones.
        const { data: sharedRows } = await supabase
          .from('student_parents')
          .select('student_id')
          .eq('parent_id', parentRow.id)
          .eq('organization_id', ORG_ID)
          .not('accepted_at', 'is', null)
          .is('removed_at', null);
        const sharedIds = (sharedRows || []).map((r) => r.student_id);
        const { data: kids, error: kErr } = await supabase
          .from('students')
          .select(`id, parent_id, first_name, last_name, homeroom_teacher, birthdate, allergies, medical_notes,
            emergency_contact_name, emergency_contact_phone, dismissal_method, aftercare_provider,
            created_at, registrations(status)`)
          .or(sharedIds.length
            ? `parent_id.eq.${parentRow.id},id.in.(${sharedIds.join(',')})`
            : `parent_id.eq.${parentRow.id}`)
          .eq('organization_id', ORG_ID)
          // A child a GUEST filed under this family is never offered: the guest
          // may not have been this family (see 20261204b). Needs that migration
          // on the database first - a missing column fails this read, which
          // only hides the picker (the catch below), never blocks checkout.
          .eq('added_by_guest_checkout', false);
        if (kErr) throw kErr;
        const children = pickSavedChildren(kids || []);
        const ids = children.map((c) => c.id);
        const contactsByStudent = new Map();
        if (ids.length) {
          const { data: contacts, error: cErr } = await supabase
            .from('student_contacts')
            .select('student_id, role, first_name, last_name, phone, sort_order')
            .in('student_id', ids);
          // A FAILED CONTACTS READ MUST NOT READ AS "NOBODY ON FILE" - that would
          // offer inputs whose names the server then ignores for a child who
          // really does have a list. Drop the saved children instead: the family
          // types the child in as new, which is what happened before this existed.
          if (cErr) throw cErr;
          for (const c of contacts || []) {
            if (!contactsByStudent.has(c.student_id)) contactsByStudent.set(c.student_id, []);
            contactsByStudent.get(c.student_id).push(c);
          }
        }
        if (!cancelled) setSavedFamily({ parent: parentRow, children, contactsByStudent, loadedFor: authUserId });
      } catch (e) {
        // Not marked loaded: a failed read must not make a picked child look
        // like someone else's and unpick them. The family just sees no picker.
        // A RE-read that fails (back from another tab) keeps what this login
        // already showed, family or not. A FIRST read that fails records
        // `failedFor`, so the page stops waiting and treats the login as the
        // family (see isFamilyLogin).
        console.warn('[register] saved family unavailable:', e?.message);
        if (!cancelled) {
          setSavedFamily((prev) => (prev.loadedFor === authUserId
            ? prev
            : { ...emptySavedFamily, failedFor: authUserId }));
        }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUserId, ORG_ID, savedFamilyReload]);

  // The confirmed email IS the registration's email; the parent step shows it
  // rather than asking for it. Name and phone are filled from their record only
  // where the form is still blank, so nothing the family typed is overwritten.
  useEffect(() => {
    if (!signedInEmail) return;
    // Only THIS login's record: right after a switch of login the previous
    // family's record is still in state until the new one loads, and filling the
    // just-cleared name and phone from it would register the new family under the
    // old family's name.
    const p = authUserId && savedFamily.loadedFor === authUserId ? savedFamily.parent : null;
    const patch = {};
    if (cart.parent.email !== signedInEmail) patch.email = signedInEmail;
    if (p) {
      if (!cart.parent.first_name && p.first_name) patch.first_name = p.first_name;
      if (!cart.parent.last_name && p.last_name) patch.last_name = p.last_name;
      if (!cart.parent.phone && p.phone) patch.phone = p.phone;
    }
    if (Object.keys(patch).length) updateParent(patch);
    // cart.owner_user_id: re-run after a change of login has cleared the cart
    // (claimCartFor), which blanks the email this effect had already written.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedInEmail, savedFamily.parent, savedFamily.loadedFor, cart.owner_user_id]);

  // A picked child, put back to blank: their id, their on-file flags, the lists
  // copied from their record, and every detail filled from it. Used whenever the
  // picked record stops being this login's to use.
  const unpickedChild = (ch) => ({
    existing_student_id: null,
    saved_pickup_on_file: false,
    saved_dnr_on_file: false,
    other_parents_child: false,
    authorized_pickup: [],
    do_not_release: [],
    // Their answers and waiver ticks were given FOR that child, so they go too.
    custom_answers: {},
    waivers: {},
    student: { ...ch.student, ...studentPrefill({}) },
  });

  // A DIFFERENT PERSON NOW. The cart records which login filled it
  // (CartContext.claimCartFor; a sign-out is handled there too, on the
  // SIGNED_OUT event), and a different login clears everything the
  // previous family entered before any of it is shown. Never while the session is
  // still loading: AuthContext starts at null before getSession resolves.
  useEffect(() => {
    if (authLoading) return;
    claimCartFor(authUserId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, authUserId]);

  // Back from the family page (opened in a new tab to change a saved list)?
  // Re-read the family, so what is "on file" here matches what is on file now.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') setSavedFamilyReload((n) => n + 1); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  // Keep every picked child in step with THIS login's saved children, once they
  // have loaded: a child not among them (a cart restored from another login) is
  // unpicked - the server would refuse it - and a picked child's lists follow
  // what is on file now. A list that is not on file keeps what the family typed.
  useEffect(() => {
    if (!authUserId || savedFamily.loadedFor !== authUserId) return;
    const savedIds = new Set(savedFamily.children.map((c) => c.id));
    cart.children.forEach((ch, i) => {
      if (!ch.existing_student_id) return;
      if (!savedIds.has(ch.existing_student_id)) { updateChild(i, unpickedChild(ch)); return; }
      const now = savedContactsForCart(savedFamily.contactsByStudent.get(ch.existing_student_id));
      const patch = {};
      if (!!ch.saved_pickup_on_file !== now.pickupOnFile) {
        patch.saved_pickup_on_file = now.pickupOnFile;
        patch.authorized_pickup = now.pickupOnFile ? now.authorized_pickup : [];
      }
      if (!!ch.saved_dnr_on_file !== now.dnrOnFile) {
        patch.saved_dnr_on_file = now.dnrOnFile;
        patch.do_not_release = now.dnrOnFile ? now.do_not_release : [];
      }
      if (Object.keys(patch).length) updateChild(i, patch);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authUserId, savedFamily]);

  function pickSavedChild(saved) {
    const contacts = savedContactsForCart(savedFamily.contactsByStudent.get(saved.id));
    // Read at click time; regFieldsForChild is computed further down this render.
    const askDismissal = !!regFieldsForChild?.std?.dismissal_method;
    updateActiveStudent(studentPrefill(saved, { askDismissal }));
    updateActiveChild({
      existing_student_id: saved.id,
      // The other parent's record: the do-not-release question is not theirs to
      // answer (nor to see), so regFieldsForChild drops it.
      other_parents_child: !!savedFamily.parent && saved.parent_id !== savedFamily.parent.id,
      saved_pickup_on_file: contacts.pickupOnFile,
      saved_dnr_on_file: contacts.dnrOnFile,
      // On file: show their list. Not on file: start empty, so names typed for a
      // different child a moment ago cannot ride along onto this one.
      authorized_pickup: contacts.pickupOnFile ? contacts.authorized_pickup : [],
      do_not_release: contacts.dnrOnFile ? contacts.do_not_release : [],
    });
  }
  function startNewChild() {
    if (!activeChild?.existing_student_id) return;
    // Clear the picked child's details so "someone new" really starts blank.
    updateChild(cart.active_child_index, unpickedChild(activeChild));
  }
  // Each saved child can be picked for one cart child at a time. Offered only once
  // THIS login's children have loaded, so a switch of login never shows the
  // previous family's children for the moment before the new ones arrive.
  const savedChildrenOfThisLogin = authUserId && savedFamily.loadedFor === authUserId ? savedFamily.children : [];
  const savedChildrenForActive = savedChildrenOfThisLogin.filter((c) =>
    !cart.children.some((ch, i) => i !== cart.active_child_index && ch.existing_student_id === c.id));
  // Saved children already picked for ANOTHER child in this cart, so typing that
  // name again is answered rather than quietly making a second record.
  const savedChildrenTakenElsewhere = savedChildrenOfThisLogin.filter((c) => !savedChildrenForActive.includes(c));

  async function signOutOfRegistration() {
    // Whoever signs in next is checked against the login that filled this cart
    // (claimCartFor): someone else starts clean, the same person keeps their work.
    //
    // THIS BROWSER ONLY (scope 'local'). The default ('global') asks the server
    // to end the account's sessions everywhere, and when that request fails (a
    // session already revoked elsewhere, a refresh that cannot complete)
    // supabase-js keeps the session here - "Not you?" then left the family
    // signed in (Jessica's staging walk-through, 2026-12-04). Local sign-out
    // always clears this browser, and "not you" on a laptop must not sign the
    // parent out on their phone.
    const { error } = await supabase.auth.signOut({ scope: 'local' });
    if (error) {
      console.warn('[register] sign-out:', error.message);
      await signOut();
    }
  }

  // "Use a different email" (first page and parent page). Signed in: sign out,
  // which clears this family's details from the cart (CartContext, on
  // SIGNED_OUT) and keeps the classes. A guest: forget the typed email. Either
  // way, back to the email step.
  async function changeCheckoutEmail() {
    if (signedInEmail) await signOutOfRegistration();
    else setGuestEmail('');
    setStep(0);
  }

  // READ AGAIN, not once. A `function` rather than a const so the loader above
  // can call it without depending on declaration order.
  //
  // The balance used to be fetched once on mount and quoted for the life of
  // the page. A family with the cart open in one tab who spent their credit in
  // another was still shown the old figure on both steps and then met a
  // different number on the Stripe page, with nothing explaining it. Refreshing
  // when they reach the deciding screens closes most of that window; the rest
  // is closed on the server, which refuses rather than silently charging more
  // when the balance no longer covers what was quoted (see quoted_credit_cents).
  //
  // FAILS TO SILENCE, never to a guess - an unreadable balance leaves whatever
  // was last known rather than flashing a zero mid-checkout, and create-checkout
  // applies the credit from its own read of the ledger regardless.
  async function refreshFamilyCredit() {
    try {
      const { data: sess } = await supabase.auth.getSession();
      if (sess?.session && org?.id) {
        const { data: bal, error: balErr } = await supabase
          .rpc('my_family_credit_balance_cents', { p_organization_id: org.id });
        if (balErr) console.warn('[register] credit balance unavailable:', balErr.message);
        else {
          setFamilyCreditCents(Number(bal) || 0);
          setCreditForEmail((sess.session.user?.email || '').trim().toLowerCase() || null);
        }
      } else {
        // NO SESSION MEANS NO CREDIT TO QUOTE. Leaving the old figure on screen
        // would go on promising a discount to someone who signed out in another
        // tab - and would keep sending it as the quote.
        setFamilyCreditCents(0);
        setCreditForEmail(null);
      }
    } catch (e) {
      console.warn('[register] credit balance lookup failed:', e?.message);
    }
  }

  // Compute installment schedule for cart total split 3 ways.
  // - Standard term: charge 1 today, charge 2 = first_session + 28 days, charge 3 = first_session + 56 days.
  // - VIP year: charge 1 today (Fall start), charge 2 = Winter first_session, charge 3 = Spring first_session.
  // Returns null if any program is missing the required dates (toggle won't show).
  const installmentSchedule = useMemo(() => {
    if (!pricing || !pricing.lines.length) return null;

    // VIP cart: 3 lines (Fall, Winter, Spring) all with is_vip=true.
    // Detect VIP-only cart (all lines are VIP and they share the same VIP bundle).
    const vipLines = pricing.lines.filter((l) => l.is_vip);
    const isVipOnlyCart = vipLines.length === pricing.lines.length && vipLines.length === 3;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const fmt = (d) => d.toISOString().slice(0, 10);

    let charge2Date, charge3Date;

    if (isVipOnlyCart) {
      // Find the Fall line (the anchor for date estimates).
      // Fall line is the one with first_session_date set (Winter/Spring may be null).
      const fallLine = vipLines.find((l) => l.term_label === 'Fall') || vipLines[0];
      const winterLine = vipLines.find((l) => l.term_label === 'Winter');
      const springLine = vipLines.find((l) => l.term_label === 'Spring');

      if (!fallLine?.first_session_date) return null;
      const fall = new Date(fallLine.first_session_date + 'T00:00:00');

      // Use real Winter/Spring dates if set; otherwise use fixed fallback dates.
      // Fallbacks chosen because Winter terms typically start early January and
      // Spring terms typically start early April. Jessica updates real dates via
      // SQL when terms are confirmed, which auto-overrides the fallback.
      const fallYear = fall.getFullYear();
      // If Fall is in 2026, Winter/Spring are 2027. Generally next calendar year.
      const nextYear = fallYear + 1;

      if (winterLine?.first_session_date) {
        charge2Date = new Date(winterLine.first_session_date + 'T00:00:00');
      } else {
        // Fixed fallback: January 5 of the year after Fall
        charge2Date = new Date(`${nextYear}-01-05T00:00:00`);
      }
      if (springLine?.first_session_date) {
        charge3Date = new Date(springLine.first_session_date + 'T00:00:00');
      } else {
        // Fixed fallback: April 1 of the year after Fall
        charge3Date = new Date(`${nextYear}-04-01T00:00:00`);
      }
    } else {
      // Standard term: every line must have first_session_date
      const fsdLines = pricing.lines.filter((l) => l.first_session_date);
      if (fsdLines.length !== pricing.lines.length) return null;
      const earliestIso = fsdLines.map((l) => l.first_session_date).sort()[0];
      const fsd = new Date(earliestIso + 'T00:00:00');
      // Bug B fix (2026-05-01): final installment must land BEFORE term ends.
      // charge3 = first_session + (sessions - 2) × 7 days, where `sessions` is the
      // MAX session count across all programs in the cart.
      // charge2 = anchored inside the program window at the session midpoint.
      const maxSessions = Math.max(...fsdLines.map((l) => l.sessions || 8));
      const safeSessions = Math.max(maxSessions, 3);
      const programWindowDays = (safeSessions - 2) * 7;
      charge2Date = new Date(fsd);
      charge2Date.setDate(charge2Date.getDate() + Math.floor(programWindowDays / 2));
      charge3Date = new Date(fsd);
      charge3Date.setDate(charge3Date.getDate() + programWindowDays);
    }

    // Charges 2 and 3 must be in the future
    if (charge2Date <= today || charge3Date <= today) return null;

    // Bug A fix (2026-05-01): per-child installment attribution.
    // Each cart line gets its own 3-installment split so the backend can attribute
    // each installment row to the correct registration_id (and therefore the correct
    // child + program). VIP lines map 1:1 to charges (Fall→c1, Winter→c2, Spring→c3).
    const perLineSplits = [];

    // Split the NET per-line amount (amount_cents = after sibling AND promo) so the
    // displayed installments sum to the discounted total, matching the actual charge.
    if (isVipOnlyCart) {
      const fallIdx = pricing.lines.findIndex((l) => l.term_label === 'Fall');
      const winterIdx = pricing.lines.findIndex((l) => l.term_label === 'Winter');
      const springIdx = pricing.lines.findIndex((l) => l.term_label === 'Spring');
      pricing.lines.forEach((l, idx) => {
        if (idx === fallIdx) perLineSplits.push({ line_index: idx, splits: [l.amount_cents, 0, 0] });
        else if (idx === winterIdx) perLineSplits.push({ line_index: idx, splits: [0, l.amount_cents, 0] });
        else if (idx === springIdx) perLineSplits.push({ line_index: idx, splits: [0, 0, l.amount_cents] });
      });
    } else {
      pricing.lines.forEach((l, idx) => {
        const net = l.amount_cents;
        const base = Math.floor(net / 3);
        const remainder = net - base * 3;
        perLineSplits.push({
          line_index: idx,
          splits: [base + remainder, base, base],
        });
      });
    }

    const i1 = perLineSplits.reduce((s, p) => s + p.splits[0], 0);
    const i2 = perLineSplits.reduce((s, p) => s + p.splits[1], 0);
    const i3 = perLineSplits.reduce((s, p) => s + p.splits[2], 0);

    return {
      display: [
        { number: 1, amount_cents: i1, due_date: fmt(today) },
        { number: 2, amount_cents: i2, due_date: fmt(charge2Date) },
        { number: 3, amount_cents: i3, due_date: fmt(charge3Date) },
      ],
      perLineSplits,
      dueDates: {
        charge1: fmt(today),
        charge2: fmt(charge2Date),
        charge3: fmt(charge3Date),
      },
    };
  }, [pricing]);

  // IS THIS A PAYMENT PLAN? ONE SPELLING, ONE PLACE - declared here, beside
  // the schedule it depends on, so every reader below gets the same answer.
  // It used to be spelled out separately in handleCheckout and in StepPay
  // (`payment_plan && installmentSchedule`) and differently again in the
  // Review step (`payment_plan` alone). Those disagree whenever the flag is
  // stuck true with no schedule, which is reachable: the flag is a bare
  // toggle kept in sessionStorage, and adding a class with no first session
  // date drops the schedule to null AND hides the checkbox, so the family
  // cannot untick it. Review then quoted the gross total while Pay and the
  // actual charge applied the credit - two screens disagreeing about what
  // someone owes, which is the defect this chunk exists to fix.
  // TWO QUESTIONS, ONE SOURCE. "Can we offer a plan?" decides whether the
  // checkbox renders; "is this a plan?" decides the charge and whether credit
  // applies. They must be the same condition plus the family's own tick, or
  // the screens offer one thing and the money does another.
  //
  // THE MINIMUM IS PART OF IT, and leaving it out was the fourth spelling of
  // this rule. The Review step hid the checkbox below $200 while this stayed
  // true, so: tick the plan on a $300 two-child cart, remove a child down to
  // $120, and the checkbox vanishes with the flag still set - the family
  // cannot untick it. They were then put on a three-instalment plan for a cart
  // the product says is too small, AND had their account credit withheld on
  // both screens with nothing explaining why. create-checkout enforces no
  // minimum of its own, so this was the only gate.
  // Stay All Day is paid in full (Jessica 11/27); create-registration and
  // create-checkout both refuse a plan for it, so it is never offered.
  const cartHasStayAllDay = cart.children.some((c) => c.items.some((it) => it.isStayAllDay));
  // A SAVED Stay All Day booking is re-read against today's offer once it has
  // loaded: a week switched off, no longer valid, or with a full camp falls back
  // to the single camp; one still offered gets today's prices and camp rows. A
  // saved cart otherwise kept yesterday's steps and was refused at checkout on
  // every retry.
  useEffect(() => {
    if (!sadLoaded) return;
    const it = activeChild?.items?.[0];
    if (!it?.isStayAllDay || !it.stayAllDay) return;
    const pair = sadPairs.find((p) => p.id === it.stayAllDay.pair_id);
    const fresh = pair ? stayAllDayItem(pair, programs, { isFull: (p) => !!sadFull[p.id] }) : null;
    if (!fresh) {
      const named = searchParams.get('program');
      const { am, pm } = it.stayAllDay;
      setActiveChildItem({ program: named === pm?.id ? pm : am, isVip: false });
      return;
    }
    if (JSON.stringify(fresh.stayAllDay.steps) !== JSON.stringify(it.stayAllDay.steps)
        || fresh.stayAllDay.am !== it.stayAllDay.am || fresh.stayAllDay.pm !== it.stayAllDay.pm) {
      setActiveChildItem(fresh);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sadLoaded, sadPairs, programs, sadFull, activeChild?.child_index]);

  // The Stay All Day card on step 0: this child's one item is Stay All Day
  // (chosen), or a camp that is half of an offerable pair.
  const sadChoice = (() => {
    const items = activeChild?.items ?? [];
    if (items.length !== 1) return null;
    const it = items[0];
    if (it.isStayAllDay && it.stayAllDay) return { chosen: true, item: it };
    if (it.isVip || !it.program || !isCampProgram(it.program)) return null;
    const sadItem = stayAllDayItem(pairForProgram(sadPairs, it.program.id), programs, { isFull: (p) => !!sadFull[p.id] });
    return sadItem ? { chosen: false, item: sadItem } : null;
  })();
  // EARLY DROP-OFF / LATE PICKUP (20261222a): the enabled add-ons of every camp
  // in the cart, read fresh whenever those camps change (or checkout says a price
  // moved), and what of them this child can still be offered.
  const activeItem = activeChild?.items?.length === 1 ? activeChild.items[0] : null;
  const cartCampKey = [...new Set(cart.children.flatMap((c) => c.items)
    .filter((it) => !it.isVip)
    .flatMap((it) => programsInItem(it))
    .filter((p) => isCampProgram(p))
    .map((p) => p.id))].sort().join(',');
  const [addonList, setAddonList] = useState({ key: null, list: [] });
  const [addonReads, setAddonReads] = useState(0);
  useEffect(() => {
    if (!cartCampKey) return undefined;
    let live = true;
    loadCampAddons(supabase, cartCampKey.split(',')).then((list) => {
      if (live && list) setAddonList({ key: cartCampKey, list });
    });
    return () => { live = false; };
  }, [cartCampKey, addonReads]);
  const addonsLoaded = !!cartCampKey && addonList.key === cartCampKey;
  const addonOffers = addonsLoaded
    ? offerableAddons(activeItem, addonList.list, todayInZone(cart.timezone))
    : [];
  // SAVED choices, for every child, re-read against today's offer once loaded
  // (campAddons.js refreshedAddonItems).
  useEffect(() => {
    if (!addonsLoaded) return;
    for (const { index, items } of refreshedAddonItems(cart.children, addonList.list, todayInZone(cart.timezone))) {
      updateChild(index, { items });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addonsLoaded, addonList, activeChild?.child_index, cart.timezone]);
  // Paid in full, like Stay All Day: an add-on that doesn't run is refunded on
  // its own. create-registration and create-checkout refuse a plan for it.
  const cartHasAddons = cart.children.some((c) => c.items.some((it) => (it.addons || []).length > 0));

  const canOfferPaymentPlan =
    !!installmentSchedule && !cartHasStayAllDay && !cartHasAddons && (pricing?.total_cents ?? 0) >= INSTALLMENT_MIN_CENTS;
  const usingPaymentPlan = canOfferPaymentPlan && !!cart.payment_plan;

  useEffect(() => {
    load();
  }, []);

  // ONE FRESH READ, ON THE WAY INTO REVIEW. Step 3 is Review, the first screen
  // that quotes a total; step 4 is Pay.
  //
  // DELIBERATELY NOT ALSO ON STEP 4. Refreshing on both re-created the very
  // defect this chunk exists to close, in time instead of in space: Review
  // would say "Total $0.00, credit -$240.00", and entering Pay would silently
  // repaint to $146.84 because the balance moved, with nothing on screen
  // saying why. One read before the first quote means both screens show the
  // same number, and anything that changes after it is caught on the server,
  // which refuses rather than charging more than was promised.
  useEffect(() => {
    if (step === 3) refreshFamilyCredit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  // A code accepted earlier can stop applying when the cart changes (the class
  // it discounted was removed, leaving only early-step camps). Drop it and say
  // why, rather than show a $0 code that create-registration then refuses.
  const stalePromoProblem = cart.promo ? promoProblemFor(cart, cart.promo) : null;
  useEffect(() => {
    if (!stalePromoProblem) return;
    setPromo(null);
    setPromoError(stalePromoProblem);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stalePromoProblem]);

  // /register requires a ?program= param. School + program selection lives on
  // /j2s — anyone landing here without a program (including browser-back from
  // Stripe, which strips the query string) bounces home.
  useEffect(() => {
    if (!searchParams.get('program')) {
      navigate(`/${ORG_SLUG}`, { replace: true });
    }
  }, [searchParams, navigate]);

  // Scroll to top whenever the step changes — fixes pages loading mid-page
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [step]);

  // BRING THE ERROR BANNER TO THE FAMILY.
  //
  // The banner renders at the TOP of the page container, but every action that
  // can fail — above all "Continue to secure payment" — sits at the BOTTOM of a
  // long step. Measured on staging: the message landed 705px ABOVE the viewport
  // while the button the family had just pressed was still on screen. So the
  // button looked simply dead: no charge, no message, no reason.
  //
  // Found by walking the flow after the capacity gate started rejecting. The gate
  // itself was right and its 409 body was right; the family just never saw it.
  //
  // Keyed on `error` rather than done inside the catch, so EVERY path that sets an
  // error gets this and not only the newest one. The banner is unmounted while
  // error is empty, hence the effect (a ref would be null at throw time).
  //
  // behavior:'instant', NOT 'smooth'. The first version of this used 'smooth' -
  // copied from the scrollIntoView calls elsewhere in the repo - and it silently did
  // NOTHING: measured on the running page, a smooth scrollIntoView left scrollY
  // unchanged at 963 after two seconds, while the same call with 'instant' moved it
  // to 0. So the effect was firing correctly the whole time and the scroll was the
  // no-op, which looked identical to the bug it was meant to fix. 'instant' is also
  // what the step-change scroll above already relies on, so it is proven in this app.
  // (The 'smooth' calls in EmailSenderSettings / CurriculumReview / LocationsList may
  // have the same problem - not touched here, but worth a look.)
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ behavior: 'instant', block: 'center' });
  }, [error]);

  // Pre-select program + school + VIP from URL params (Home.jsx passes
  // ?program=X&vip=1). This is the only entry point into the wizard.
  useEffect(() => {
    const programFromUrl = searchParams.get('program');
    const vipFromUrl = searchParams.get('vip') === '1';
    // NOTE: do NOT gate on schools.length. A lean (enrops_platform) org can have
    // ZERO program_locations — a location-less program ("No specific location" in
    // the quick-builder) is valid and common. schools=[] is a real loaded state,
    // not "still loading" (schools + programs load together in load()). Gating on
    // it left location-less orgs with an empty cart -> $0 review -> no checkout.
    // The school lookup below is already null-safe; pricing is program-driven and
    // never needs a school. J2S always has locations, so this is a no-op for J2S.
    if (!programFromUrl || !programs.length || activeChild.items.length) return;

    const program = programs.find((x) => x.id === programFromUrl);
    if (!program) return;

    // CLOSED TO SIGN-UPS? The same facts checkout refuses on
    // (classSeasons.classSaleStatus): a class past its last session, or one that
    // has started while the business has Late sign-ups off. Say so now rather
    // than after the family has filled in every screen.
    if (!isCampProgram(program)) {
      const now = new Date();
      const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      const status = classSaleStatus(program, todayIso);
      if (status && status.state !== 'in_progress') {
        setClosedProgram({ program, status });
        return;
      }
    }

    const school = schools.find((s) => s.id === program.program_location_id);
    if (school) setActiveChildSchool(school);

    // A CAMP CANNOT ANCHOR A YEAR-LONG BUNDLE. The catalog no longer offers the
    // VIP button on a camp, so ?vip=1 should never arrive with one - but the
    // flag comes from the URL, and this is the checkout path, so it fails closed
    // here too rather than trusting the page that sent them.
    // STAY ALL DAY: ?stay=1 on either camp of a pair books both
    // (src/lib/stayAllDay.js). If the pair can't be offered (a camp is full or
    // no longer open) it falls back to the camp the link named.
    if (searchParams.get('stay') === '1' && isCampProgram(program)) {
      const sadItem = stayAllDayItem(pairForProgram(sadPairs, program.id), programs, { isFull: (p) => !!sadFull[p.id] });
      if (sadItem) {
        setActiveChildItem(sadItem);
        return;
      }
    }

    if (!vipFromUrl || isCampProgram(program)) {
      setActiveChildItem({ program, isVip: false });
      return;
    }

    // VIP path needs Winter and Spring program rows for the bundle.
    //
    // The legs are derived from THIS program's own term, and only when that
    // term is a Fall (schoolYearTermsForFall returns null otherwise) — a
    // full-school-year bundle only exists from its start. A ?vip=1 link
    // pointing at a non-Fall program therefore falls through to the standard
    // single-term path below rather than bundling the program with itself.
    const bundleTerms = schoolYearTermsForFall(program.term);
    if (!bundleTerms) {
      setActiveChildItem({ program, isVip: false });
      return;
    }
    (async () => {
      // A ?vip=1 link is only honoured where this business sells bundles at
      // this school - the same rule as the catalog and create-registration
      // (vipOffering.js). Otherwise it falls back to the single-term path, the
      // same as a link whose legs cannot be found, rather than building a cart
      // the server will refuse at submit.
      // Both reads in parallel - neither needs the other.
      const [vipPublic, { data: matches }] = await Promise.all([
        fetchVipOfferingPublic(supabase, org.id),
        supabase
        .from('programs')
        // Location name via program_locations_public, not the base table - see
        // the load() query below for why. Still aliased to `program_locations`
        // so pricing.js's prog.program_locations?.name is untouched.
        .select('*, program_locations:program_locations_public(name)')
        .eq('program_location_id', program.program_location_id)
        .eq('day_of_week', program.day_of_week)
        .eq('runs_own_registration', false) // don't bundle partner-run programs into a paid VIP offer
        // A LEG MUST BE PUBLISHED TO BE SOLD. Without this the bundle happily
        // picked up DRAFT winter and spring classes and charged a family for
        // them -- a class the operator deliberately kept private, sold anyway,
        // with no way for them to see it had happened. Live on prod against
        // the-ukulele-project: an open Fall class at Stephenson had two $299
        // drafts sharing its location and day, both sellable this way.
        //
        // 'open' mirrors this page's own eligibility query rather than
        // inventing a second rule -- status is nullable, and a NULL-status row
        // is not open and must not be sold either, which .eq gives us.
        .eq('status', 'open')
        // A BUNDLE LEG IS A TERM OF WEEKLY CLASSES, NEVER A CAMP. Since
        // 2026-09-25 a camp is a program too (class_days set), and it has a real
        // term and a day_of_week holding its FIRST day - so a WI27 winter break
        // camp at this school starting on a Monday matches every other filter
        // here and would be sold as the WINTER LEG of a year-long bundle. The
        // family would be charged for a week of camp instead of the winter
        // class they were buying. class_days IS NULL is what "weekly" means.
        .is('class_days', null)
        .in('term', [bundleTerms.winter, bundleTerms.spring]),
      ]);
      if (!vipBundleAllowed(vipPublic, program.program_location_id)) {
        setActiveChildItem({ program, isVip: false });
        return;
      }
      const winter = matches?.find((p) => p.term === bundleTerms.winter);
      const spring = matches?.find((p) => p.term === bundleTerms.spring);
      if (winter && spring) {
        setActiveChildItem({
          program,
          isVip: true,
          vipBundle: { fall: program, winter, spring },
        });
      } else {
        // VIP eligibility broke between Home and here — fall back to standard
        setActiveChildItem({ program, isVip: false });
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [programs, schools]);

  async function load() {
    // Started alongside the rest and SET BEFORE the programs: the ?stay=1 link
    // is read the moment programs arrive, and must find the pairs already there.
    // The full flags ride along so a pair with a full camp is never offered
    // (the catalog does the same; the server's capacity check is the gate).
    const sadPairsPromise = loadStayAllDayPairs(supabase, ORG_ID).then(async (pairs) => ({
      pairs,
      full: await loadPairFullFlags(supabase, ORG_ID, pairs),
    }));
    const [schoolsRes, programsRes, waiversRes, regFieldsRes, feeRes, cancelPolicyRes, prereqs, sessionsRes] = await Promise.all([
      // program_locations_public, NOT the base table. The old comment below said
      // "Anon-safe: public_read_program_locations allows anon reads" - true, but
      // that policy is `TO public`, so it served signed-in families too and let
      // any of them read every other provider's school contact phones and
      // arrival briefings cross-tenant (prod 2026-08-25: 89 rows, 3 providers,
      // 55 phones, 5 private notes). 20260825d scopes it to anon; this view is
      // what keeps registration working for signed-in parents, who are not
      // org_members.
      //
      // DEPLOY ORDER: migration 20260825b MUST reach an environment BEFORE this
      // frontend. PostgREST fails the whole statement on an unknown relation, so
      // without the view this read errors rather than degrading - and this is
      // the checkout path. Measured 2026-08-25: the view is on STAGING, NOT prod.
      supabase
        .from('program_locations_public')
        .select('id, name, district, address')
        .eq('organization_id', ORG_ID)
        .order('name'),
      supabase
        .from('programs')
        // Join the location NAME so the Review line can show it (pricing.js reads
        // prog.program_locations?.name). Aliased to `program_locations` so that
        // reader, and WaitlistModal's program?.program_locations?.name, are both
        // untouched. Location-less programs return null here (name omitted).
        .select('*, program_locations:program_locations_public(name)')
        .eq('organization_id', ORG_ID)
        .eq('status', 'open')
        .eq('runs_own_registration', false) // exclude partner-run programs — no public checkout
        .order('day_of_week'),
      supabase
        .from('waivers')
        .select('*')
        .eq('organization_id', ORG_ID)
        .eq('active', true),
      // customizable-registration: the org's enabled standard + active custom
      // questions (one-org reader; returns [] if nothing enabled → form unchanged).
      // Per-program fields: pass the program being registered for so the family
      // is asked ONLY what this class needs. Org-wide questions still come back
      // for every program; a question scoped to another class never appears.
      supabase.rpc('get_active_registration_fields', {
        p_org_id: ORG_ID,
        p_program_id: searchParams.get('program') || null,
      }),
      // Fee-display config via edge fn (RBAC-safe path — the anon org view
      // intentionally excludes fee columns). Used to show the pass-through
      // "Platform fee" line on StepPay before redirecting to Stripe.
      supabase.functions.invoke('org-fee-config', { body: { slug: ORG_SLUG } }),
      // v4 section 6: the family must see this provider's cancellation and
      // refund policy BEFORE they pay, not buried in a Terms page they would
      // have to go looking for. Published rows only — a hidden draft must not
      // reach a family. org_policies allows public SELECT, so this works for
      // guest checkout with no session.
      supabase
        .from('org_policies')
        .select('content_markdown')
        .eq('organization_id', ORG_ID)
        .eq('policy_type', 'cancellation')
        .eq('published', true)
        .maybeSingle(),
      // The curriculum's parent-facing prerequisite line, restated on the cart
      // line before payment. Soft-fails to an empty map.
      fetchPrereqMap(supabase, ORG_ID),
      // Session counts per weekly class (20261124c), so a class that has
      // already started is shown and priced for the sessions left
      // (pricing.js proratedBaseCents) - the same counts create-registration
      // charges by. On failure nothing is attached and the full price shows;
      // the charge is still decided server-side.
      supabase.rpc('class_last_sessions', { p_organization_id: ORG_ID }),
    ]);

    const sessionsById = new Map((sessionsRes?.error ? [] : (sessionsRes?.data || [])).map((r) => [r.program_id, r]));
    const sad = await sadPairsPromise;
    setSadPairs(sad.pairs);
    setSadFull(sad.full);
    setSadLoaded(true);
    setSchools(schoolsRes.data || []);
    setPrereqMap(prereqs);
    setPrograms((programsRes.data || []).map((p) => {
      const s = !isCampProgram(p) ? sessionsById.get(p.id) : null;
      // last_session + late_join_allowed travel with the counts so a saved link
      // to a closed class can say so up front (classSaleStatus).
      return s ? { ...p, sessions_left: s.sessions_left, sessions_total: s.sessions_total, last_session: s.last_session, late_join_allowed: s.late_join_allowed } : p;
    }));
    // Substitute the business name into the waiver text here, at the one place
    // it is loaded, rather than in each component that displays it — a reader
    // that forgot would show a family "{{org}}" in a contract.
    setWaivers((waiversRes.data || []).map((w) => ({ ...w, content: renderWaiverText(w.content, org?.name) })));
    setRegFields(parseRegFields(regFieldsRes.data || []));
    setFeeConfig(feeRes?.data || { fee_pass_through: false, platform_fee_card_pct: 0, platform_fee_ach_pct: 0, platform_fee_cap_cents: 0 });
    // Absent is the normal case today: no provider has published one yet. The
    // pay step simply omits the block rather than inventing a policy, because a
    // made-up cancellation term is far worse than none.
    setCancellationPolicy(cancelPolicyRes?.data?.content_markdown || null);

    // THE FAMILY'S OWN CREDIT WITH THIS PROVIDER. The RPC takes no parent id -
    // it resolves the caller from their session - so a signed-out visitor
    // simply gets nothing back and there is no address to probe with.
    //
    // FAILS TO SILENCE, never to a guess. If this read does not work the Pay
    // step shows no credit line, and create-checkout still applies the credit
    // from its own read of the ledger. Showing a family a balance we are not
    // sure of is worse than showing none.
    await refreshFamilyCredit();
    // Thread the org's sibling % onto the cart so the review screen matches the
    // server charge. undefined (older org-fee-config) -> pricing.js keeps the 10% default.
    setSiblingPct(feeRes?.data?.sibling_discount_pct);
    // And the org's timezone, which decides whether the early-bird deadline has
    // passed. Same source, same reason: the server prices from the same column.
    setOrgTimeZone(feeRes?.data?.timezone);
    setLoading(false);
  }

  // Navigation guards — steps are 0=Student, 1=Parent, 2=Waivers, 3=Review, 4=Pay.
  //
  // ONE call answers both "is this blocked" and "what do we tell them". It used
  // to answer only the first, and the three list-shaped requirements (pickup,
  // do-not-release, second guardian) could then grey Continue out with nothing
  // on the page explaining why - see src/lib/registerAdvance.js. Derived on every
  // render rather than held in state, so the sentence cannot lag what the parent
  // has already typed.
  // A CAMP DOES NOT HAVE A HOMEROOM TEACHER.
  //
  // Homeroom is a configured standard question, seeded ON and REQUIRED for J2S,
  // and it earns that for after-school: instructors collecting children from
  // classrooms had nothing to go on for a third of the FA26 roster without it.
  // A camp runs at a parks-and-rec site or a community centre, where there is no
  // classroom to collect from and the child's school is beside the point - so
  // the question has no answer, and being required it stopped the registration
  // dead. Jessica, 2026-09-28: "drop homeroom for camps."
  //
  // ONLY WHEN EVERY ITEM IS A CAMP, which is the safe direction: a cart holding
  // a camp AND an after-school class still asks, because the class still needs
  // it. Under-collecting for a mixed cart would put the instructor back where
  // the question was added to rescue them.
  //
  // Derived ONCE and handed to both readers - the form renders from it and
  // registerAdvance blocks on it - so the asterisk and the gate cannot disagree
  // about whether the question exists. That pairing is called out in both files.
  // WAS a hardcoded rule that dropped ONE named question (homeroom teacher) for
  // a camp-only cart. That rule was right and is kept exactly - it is now just
  // expressed as configuration instead: the homeroom row carries
  // applies_to = 'enrollment_type', applies_to_value = 'afterschool', and this
  // resolves it. The next question with the same shape needs no code.
  //
  // Resolved HERE, not in the database, because the subject is the child's CART
  // and only this screen knows it: get_active_registration_fields is called once
  // with whatever ?program= carried, which is null for a family browsing the
  // catalogue, and a child can hold a camp and a class at the same time.
  //
  // Still derived ONCE and handed to both readers - the form renders from it and
  // the Continue gate blocks on it - so the asterisk and the gate cannot disagree
  // about whether a question exists.
  const regFieldsForChild = useMemo(() => {
    if (!regFields) return regFields;
    const items = activeChild?.items ?? [];
    const itemIsCamp = (it) => isCampProgram(it?.program);
    const std = {};
    for (const [key, cfg] of Object.entries(regFields.std ?? {})) {
      if (key === 'do_not_release' && activeChild?.other_parents_child) continue;
      // The second guardian on file is the first parent's to choose.
      if (key === 'guardian_secondary' && allOtherParents) continue;
      if (questionAppliesToCart(cfg, items, itemIsCamp)) std[key] = cfg;
    }
    const custom = (regFields.custom ?? []).filter((r) => questionAppliesToCart(
      { appliesTo: r?.applies_to, appliesToValue: r?.applies_to_value }, items, itemIsCamp,
    ));
    return { ...regFields, std, custom };
  }, [regFields, activeChild, allOtherParents]);

  const advanceBlocker = advanceProblem({
    step,
    activeChild,
    parent: cart.parent,
    regFields: regFieldsForChild,
    waivers,
    conflicts: pickupDnrConflicts(activeChild.authorized_pickup, activeChild.do_not_release),
    // Named in the grade-gate sentence, so a blocked family is told WHO to ask
    // rather than reading our internal word for them. Falls back to a generic
    // phrasing when the org has not loaded yet.
    orgName: org?.name || '',
    // Read only on the review step, where one press pays for every child.
    children: cart.children,
    checkoutEmail,
    offerLogin,
  });

  // Has this step had a Continue press REFUSED? Continue stays enabled and the
  // warning stays hidden until then, so the first thing a parent sees is a
  // normal form rather than a page telling them off for not having filled it in
  // yet. Jessica, on the disabled-button version: "i didn't even notice it -
  // looks like just a part of the form to fill out." A warning that was already
  // sitting there before you did anything reads as furniture; one that appears
  // because you pressed the button reads as an answer.
  const [advanceRefused, setAdvanceRefused] = useState(false);
  // Cleared on every step change so a warning earned on the student step is not
  // still on screen over the parent step.
  useEffect(() => { setAdvanceRefused(false); }, [step]);
  // Once they HAVE been refused, the warning tracks live as they type, so the
  // sentence never describes a field they already fixed.
  const showAdvanceWarning = advanceRefused && !!advanceBlocker;

  // Send the parent to the field the sentence is about. Matched on
  // data-reg-field rather than an id, because one step renders at a time so the
  // key is unique, and the step components do not have to know the wizard exists.
  function goToBlockedField() {
    const key = advanceBlocker?.focus;
    if (!key) return;
    const el = document.querySelector(`[data-reg-field="${CSS.escape(key)}"]`);
    if (!el) return;
    // Focus the control itself, not the wrapper - a parent who taps "Take me
    // there" wants a cursor in the box, not merely to be looking at it.
    //
    // ORDER MATTERS, and it is the opposite of the obvious one. Focusing after
    // the scroll can cancel it mid-flight, leaving the page a few hundred pixels
    // from where it was and nowhere near the field. preventScroll keeps the
    // focus itself from jumping, then the scroll runs and lands.
    const control = el.matches('input, select, textarea')
      ? el
      : el.querySelector('input, select, textarea');
    if (control) control.focus({ preventScroll: true });
    // DELIBERATELY NOT `behavior: 'smooth'`. Smooth scrolling is a no-op wherever
    // the page is not actively painting, and it is also what a reduced-motion
    // setting suppresses - measured here, a smooth call left scrollY at 1500
    // while the instant one landed it at 34. This button exists so a blocked
    // parent is never left pressing something that does nothing; making it
    // depend on an animation that can silently decline to run would rebuild the
    // dead-control bug inside its own fix. The jump is the feature, not the glide.
    el.scrollIntoView({ block: 'center' });
  }

  function next() {
    if (advanceBlocker) {
      setAdvanceRefused(true);
      return;
    }
    setError('');
    setAdvanceRefused(false);
    setStep((s) => Math.min(4, s + 1));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function back() {
    setError('');
    setStep((s) => Math.max(0, s - 1));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // Adding a sibling means picking a new school + program for them. Cart state
  // (Child 1, parent info) survives via the CartContext above /j2s. The ?keep=1
  // flag tells Home.jsx to skip its default clearCart.
  function handleAddAnotherChild() {
    addAnotherChild();
    // Carry embed mode across the trip back to the catalog, or the operator's
    // iframe would suddenly render our full header/hero/footer mid-flow (and the
    // height reporter unmounts, freezing the frame at its old height).
    navigate(`/${ORG_SLUG}?keep=1${isEmbed ? '&embed=1' : ''}`);
  }

  // Embedded in the operator's own website (iframe)? Stripe's hosted checkout
  // REFUSES to be framed, so the hand-off has to navigate the TOP-level window.
  //
  // We ASSIGN window.top.location rather than window.open(url,'_top'): a blocked
  // top navigation makes the assignment THROW SecurityError, whereas window.open
  // fails SILENTLY. That difference matters enormously here — the Stripe session
  // is already created and billed by this point, so a silent failure is a dead
  // Pay button and a family who taps again and creates a second session.
  // Blocking is real, not theoretical: hosts that sandbox their embed (several
  // site builders do) and expired user activation after a slow session create.
  // If it throws we surface a visible link instead of guessing — clicking it is
  // a fresh user gesture, which is exactly what an escaped navigation needs.
  const isEmbed = searchParams.get('embed') === '1';
  const [paymentFallbackUrl, setPaymentFallbackUrl] = useState('');

  // Only true when we POSITIVELY know the provider can't take payment. While the
  // config is loading — or if the call failed, or an older org-fee-config that
  // doesn't return the flag is deployed — this stays false and checkout proceeds
  // as normal. Failing OPEN here is deliberate: create-checkout is the
  // authoritative gate and refuses the charge server-side, so the worst case is
  // a clear error one step later, whereas failing closed would block real paying
  // families on a transient config hiccup.
  const paymentsClosed = feeConfig ? feeConfig.stripe_charges_enabled === false : false;
  function goToPayment(url) {
    if (isEmbed && window.self !== window.top) {
      try {
        window.top.location.href = url;
        return;
      } catch (_) {
        setPaymentFallbackUrl(url);
        setSubmitting(false);
        return;
      }
    }
    window.location.href = url;
  }

  // paymentMethod: 'card' | 'us_bank_account', chosen on StepPay. Passed to
  // create-checkout so it builds a single-method session with the matching fee.
  // Ignored on the installments path (always card).
  // `gift` carries the scholarship-fund donation StepPay collected:
  // {donation_cents, donation_cover_fee}. Defaulted so every other caller of
  // handleCheckout (and any older StepPay in a cached bundle) keeps working and
  // simply sends no donation.
  async function handleCheckout(paymentMethod = 'card', gift = null) {
    setSubmitting(true);
    setError('');
    try {
      // 1. Call create-registration edge function (bypasses RLS via service role).
      // A SIGNED-IN family sends their session, read fresh here rather than from
      // render state: supabase-js refreshes the token in the background, and a
      // family who sat on the review step for an hour would otherwise send an
      // expired one. A GUEST sends the anon key, as every checkout did before.
      let accessToken = import.meta.env.VITE_SUPABASE_ANON_KEY;
      if (signedInEmail) {
        const { data: sessData } = await supabase.auth.getSession();
        accessToken = sessData?.session?.access_token;
        if (!accessToken) {
          setStep(0);
          throw new Error('Please confirm your email again to finish registering.');
        }
      }
      const regResp = await fetch(`${API_BASE}/create-registration`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          organization_slug: ORG_SLUG,
          parent: cart.parent,
          children: cart.children,
          promo_code: cart.promo?.code || null,
          // THE SAME DERIVATION AS EVERYWHERE ELSE, not the raw flag. This was
          // the one caller the unification missed. create-registration stamps
          // payment_method 'stripe_installments' from it, so a stuck flag with
          // no schedule labelled the rows as a plan while the cart was charged
          // in full and partly with account credit - rows describing a plan
          // that does not exist, with no instalments behind them.
          payment_plan: usingPaymentPlan,
          pricing_snapshot: pricing,
          // Set when the family arrived from a waitlist invite email. The server
          // re-resolves it and credits the ONE seat their waitlist row is already
          // holding; without it the capacity gate would refuse the seat they were
          // invited to take. A missing, stale or other-org token is simply ignored
          // server-side, and they get the ordinary "that class is full".
          waitlist_token: searchParams.get('waitlist') || null,
          // The campaign email they last clicked (utm tags remembered on this
          // device by AnalyticsBridge). Server sanitises it; null when none.
          attribution: readAttribution(),
        }),
      });
      const regData = await regResp.json();
      if (!regResp.ok || regData.error) {
        // Session gone or for another email: back to the start, where the code
        // card is, with the server's sentence saying why.
        // Sign out too: a session the server rejects but this browser still holds
        // would otherwise put the family straight back on the child form, not on
        // the code card that fixes it.
        if (regData?.needs_sign_in) {
          await signOut();
          setStep(0);
        }
        // An add-on's price moved: read it again so the total shown is the new one.
        // One that can't be booked: take it off whichever child has it.
        if (Array.isArray(regData?.remove_addon_ids)) {
          for (const { index, items } of withoutAddons(cart.children, regData.remove_addon_ids)) updateChild(index, { items });
        }
        if (regData?.addons_changed || regData?.remove_addon_ids) setAddonReads((n) => n + 1);
        throw new Error(regData.error || 'Could not save registration.');
      }

      // 2. Call create-checkout with registration IDs.
      // Forward the SERVER-authoritative pricing create-registration returned
      // (net line amounts, promo actually applied) so the charge matches the DB
      // rows. Fall back to the client pricing if an older function is deployed
      // (identical numbers when there's no promo).
      const serverPricing = regData.pricing;
      // The one derivation, shared with both steps - see usingPaymentPlan.
      const useInstallments = usingPaymentPlan;
      const checkoutLineItems =
        serverPricing?.lines?.length
          ? serverPricing.lines.map((l) => ({
              program_id: l.program_id,
              program_name: l.program_name,
              school_name: l.school_name,
              day_of_week: l.day_of_week,
              start_time: l.start_time,
              amount_cents: l.amount_cents,
              child_label: l.child_label,
              // "Early drop-off + late pickup" (create-registration): named on
              // the Stripe page, since amount_cents includes them.
              addons_label: l.addons_label ?? null,
            }))
          : pricing.lines.map((l) => ({
              program_id: l.program_id,
              program_name: l.program_name,
              school_name: l.school_name,
              day_of_week: l.day_of_week,
              start_time: l.start_time,
              amount_cents: l.amount_cents, // NET (after sibling + promo)
              child_label: `Child ${l.child_index + 1}`,
              addons_label: (l.addons || []).length
                ? l.addons.map((a) => (a.kind === 'early_dropoff' ? 'Early drop-off' : 'Late pickup')).join(' + ')
                : null,
            }));
      const checkoutPayload = {
        registration_ids: regData.registration_ids,
        parent_email: cart.parent.email,
        parent_name: `${cart.parent.first_name} ${cart.parent.last_name}`,
        line_items: checkoutLineItems,
        total_cents: serverPricing?.total_cents ?? pricing.total_cents,
        origin: window.location.origin,
        success_path: `/${ORG_SLUG}/register/success`,
        cancel_path: `/${ORG_SLUG}/register`,
        payment_method: paymentMethod,
        // WHAT THE SCREENS PROMISED, so the server can refuse rather than
        // quietly charge more. Not money and never treated as money -
        // create-checkout re-reads the spendable balance itself - but without
        // it the server cannot tell "this family has some credit" from "this
        // family was shown a figure we can no longer honour". A balance that
        // shrank between page load and Pay (an earlier attempt still holding
        // it, or another tab spending it) otherwise produced a Stripe page for
        // more than the screen said, with no warning.
        quoted_credit_cents: creditQuotedCents,
      };
      // Deliberately OUTSIDE line_items and total_cents. Those two are checked
      // against the registration rows by create-checkout's price guard, and a
      // gift has no registration row to match - adding it there would 409 every
      // checkout that carried one.
      if (gift?.donation_cents > 0) {
        checkoutPayload.donation_cents = gift.donation_cents;
        checkoutPayload.donation_cover_fee = !!gift.donation_cover_fee;
      }
      if (useInstallments) {
        checkoutPayload.use_installments = true;
        // Bug A fix (2026-05-01): per-line schedule with correct registration_id mapping.
        const dueDates = installmentSchedule.dueDates;
        const perLineEntries = [];
        // Prefer the SERVER-authoritative net amounts (promo applied) so the plan
        // totals match the DB rows / the checkout guard. Fall back to the client
        // schedule for VIP carts (term-to-charge mapping) or an older function.
        const isVipCart = cart.children.some((c) => c.items?.some((it) => it.isVip));
        const useServerNet =
          serverPricing?.lines?.length === regData.registration_ids.length && !isVipCart;
        if (useServerNet) {
          serverPricing.lines.forEach((l) => {
            const net = l.amount_cents;
            const base = Math.floor(net / 3);
            const splits = [base + (net - base * 3), base, base]; // remainder on charge 1
            const regId = l.registration_id;
            if (splits[0] > 0) perLineEntries.push({ installment_number: 1, registration_id: regId, amount_cents: splits[0], due_date: dueDates.charge1 });
            if (splits[1] > 0) perLineEntries.push({ installment_number: 2, registration_id: regId, amount_cents: splits[1], due_date: dueDates.charge2 });
            if (splits[2] > 0) perLineEntries.push({ installment_number: 3, registration_id: regId, amount_cents: splits[2], due_date: dueDates.charge3 });
          });
        } else {
          installmentSchedule.perLineSplits.forEach(({ line_index, splits }) => {
            const regId = regData.registration_ids[line_index];
            if (!regId) {
              console.error(`Missing registration_id for line ${line_index}`);
              return;
            }
            if (splits[0] > 0) perLineEntries.push({ installment_number: 1, registration_id: regId, amount_cents: splits[0], due_date: dueDates.charge1 });
            if (splits[1] > 0) perLineEntries.push({ installment_number: 2, registration_id: regId, amount_cents: splits[1], due_date: dueDates.charge2 });
            if (splits[2] > 0) perLineEntries.push({ installment_number: 3, registration_id: regId, amount_cents: splits[2], due_date: dueDates.charge3 });
          });
        }
        // Aggregate per-charge from the per-line entries so the totals always match
        // whatever source (server net or client) was used above.
        const sumCharge = (n) => perLineEntries.filter((e) => e.installment_number === n).reduce((s, e) => s + e.amount_cents, 0);
        checkoutPayload.installment_schedule = {
          aggregated: [
            { installment_number: 1, amount_cents: sumCharge(1), due_date: dueDates.charge1 },
            { installment_number: 2, amount_cents: sumCharge(2), due_date: dueDates.charge2 },
            { installment_number: 3, amount_cents: sumCharge(3), due_date: dueDates.charge3 },
          ],
          per_line: perLineEntries,
        };
      }
      const coResp = await fetch(`${API_BASE}/create-checkout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
          // The same token create-registration got: create-checkout spends
          // account credit only for a caller whose login owns the family record
          // (a guest who typed someone's email must not spend their credit).
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(checkoutPayload),
      });
      const coData = await coResp.json();
      if (!coResp.ok || coData.error) {
        // RE-READ THE BALANCE BEFORE THEY CAN PRESS AGAIN. This refusal means
        // the quote we sent no longer matches what is spendable, and without
        // this the next click resends the SAME stale figure and is refused
        // identically - a loop, and each turn of it mints another set of
        // pending registrations and seat holds on the way. Refreshing makes
        // the second attempt honest: either it now fits, or the screens show
        // the smaller number the family will actually get.
        if (coData.credit_held_elsewhere) await refreshFamilyCredit();
        throw new Error(coData.error || 'Could not start checkout.');
      }
      if (coData.comp) {
        // $0 scholarship — no payment, no Stripe. This is OUR page and it frames
        // fine, so navigate normally: breaking out to the top window here would
        // replace the operator's whole website with a bare success page for no
        // reason. Inside an embed the family stays on their site.
        window.location.href = `/${ORG_SLUG}/register/success?comp=1${isEmbed ? '&embed=1' : ''}`;
        return;
      }
      if (coData.credit_covered) {
        // The family's account credit covered the whole thing, so there was no
        // Stripe session to send them to - create-checkout already confirmed the
        // registrations. Same navigation reasoning as the comp branch above.
        //
        // A SEPARATE FLAG FROM comp, not a reuse of it. A comp is a class the
        // business gave away; this is a class the family paid for with money
        // they were already owed, and the success page has to be able to say
        // which of those happened.
        const paid = coData.credit_cents ? `&credit_cents=${coData.credit_cents}` : '';
        window.location.href =
          `/${ORG_SLUG}/register/success?credit=1${paid}${isEmbed ? '&embed=1' : ''}`;
        return;
      }
      if (coData.url) {
        goToPayment(coData.url);
      } else {
        throw new Error('Checkout session missing URL.');
      }
    } catch (err) {
      setError(err.message || 'Something went wrong. Please try again.');
      setSubmitting(false);
    }
  }

  // THE CREDIT FIGURE BOTH STEPS QUOTE, derived once so Review and Pay cannot
  // be given different answers.
  //
  // Non-zero only for a SIGNED-IN parent whose session email is the one they
  // are registering under. The balance is read from the SESSION; the credit is
  // applied to whoever create-registration resolves from the TYPED EMAIL, so
  // when those differ the figure would be a promise this checkout will not
  // keep - which is exactly what happened on staging on 2026-09-28, where a
  // signed-in parent registered under a second row of their own and saw
  // nothing. Withheld rather than shown wrong; the credit still applies if it
  // does turn out to be theirs, and shows on the Stripe page.
  const quotableCreditCents =
    creditForEmail &&
    creditForEmail === (cart?.parent?.email || '').trim().toLowerCase()
      ? familyCreditCents
      : 0;

  // THE CREDIT FIGURE THE STEPS ARE HANDED, already resolved - eligibility is
  // decided HERE, once, and neither step re-decides it. create-checkout
  // refuses credit on a payment plan, so a plan quotes zero on every screen.
  const creditForCart = usingPaymentPlan ? 0 : quotableCreditCents;

  // WHAT THE SCREENS ACTUALLY SAY, which is not the same as the balance. The
  // spread caps the credit at the cart total and trims it back off Stripe's
  // 50-cent floor, so the figure printed on Review and Pay can be lower than
  // what the family holds. Sending the raw balance made the server compare
  // the wrong pair: a family quoted "-$227.50, you owe $0.50" who then spent
  // 30 cents elsewhere was refused, even though the total they were shown was
  // still deliverable. Send the promise, not the wallet.
  const creditQuotedCents = spreadCreditAcrossLines(
    (pricing?.lines || []).map((l) => l.amount_cents),
    creditForCart,
  ).creditApplied;

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="animate-pulse text-j2s-ink/50">Loading registration&hellip;</div>
      </div>
    );
  }

  // A link to a class that has closed to sign-ups, with nothing else in the
  // cart: say so plainly and point to the classes that ARE open.
  if (closedProgram && !cart.children.some((c) => c.items.length > 0)) {
    const name = closedProgram.program.curriculum || 'This class';
    return (
      <div className="mx-auto max-w-xl px-4 py-12 sm:px-6">
        <div className="rounded-2xl border border-j2s-purple/15 bg-white p-6 shadow-card">
          <p className="font-titan text-xl text-j2s-ink">{name} is no longer taking sign-ups</p>
          <p className="mt-2 text-sm leading-relaxed text-j2s-ink/70">
            {closedProgram.status.state === 'finished'
              ? 'This class has finished.'
              : `This class has already started, and ${org?.name || 'this provider'} isn't adding new families to it.`}
            {' '}Have a look at what's open now.
          </p>
          <a href={`/${ORG_SLUG}`} className="btn-j2s-primary mt-5 inline-block">
            See open classes →
          </a>
        </div>
      </div>
    );
  }

  return (
    <div>
      <StepIndicator current={step} />
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6 sm:py-12">
        {error && (
          <div ref={errorRef} className="mb-6 animate-fade-in rounded-xl border-2 border-j2s-orange-dark bg-j2s-orange/10 p-4">
            <p className="font-bold text-j2s-orange-dark">Heads up</p>
            <p className="mt-1 text-sm text-j2s-ink">{error}</p>
          </div>
        )}

        {/* The embedded hand-off to Stripe was blocked (the operator's site
            sandboxes this frame, or the click's activation expired while the
            session was being created). The registration IS saved and the payment
            page IS ready — so give them a real link rather than a button that
            looks broken. The click is a fresh gesture, which is what an escaped
            navigation needs. target=_top keeps them out of the framed-Stripe
            dead end. */}
        {paymentFallbackUrl && (
          <div className="mb-6 rounded-xl border-2 border-j2s-purple bg-j2s-purple-soft p-4">
            <p className="font-bold text-j2s-purple-dark">One more tap to pay</p>
            <p className="mt-1 text-sm text-j2s-ink">
              Your spot is saved. Your payment page is ready to open.
            </p>
            <a
              href={paymentFallbackUrl}
              target="_top"
              rel="noopener"
              className="btn-j2s-primary mt-3 inline-block"
            >
              Continue to secure payment →
            </a>
          </div>
        )}

        <div className="animate-slide-up">
          {/* STAY ALL DAY: offered when this child is booking ONE camp that is
              half of a pair, and shown (with the way back) once chosen. */}
          {step === 0 && sadChoice && (
            <div className="mb-6">
              <StayAllDayOffer
                item={sadChoice.item}
                feeConfig={feeConfig}
                timeZone={cart.timezone || 'UTC'}
                chosen={sadChoice.chosen}
                onChoose={() => setActiveChildItem(sadChoice.item)}
                onUndo={() => {
                  const named = searchParams.get('program');
                  const { am, pm } = sadChoice.item.stayAllDay;
                  const back = named === pm.id ? pm : am;
                  setActiveChildItem({ program: back, isVip: false });
                }}
                undoLabel={(() => {
                  const named = searchParams.get('program');
                  const { am, pm } = sadChoice.item.stayAllDay;
                  return `Book only ${(named === pm.id ? pm : am).curriculum} instead`;
                })()}
              />
            </div>
          )}
          {step === 0 && addonOffers.length > 0 && (
            <div className="mb-6">
              <CampAddonOffer
                offers={addonOffers}
                chosenIds={(activeItem?.addons || []).map((a) => a.id)}
                onToggle={(addon, on) => toggleActiveChildAddon(cartAddon(addon), on)}
              />
            </div>
          )}
          {step === 0 && !checkoutEmail && checkingLogin && (
            <p className="py-8 text-center text-j2s-ink/60">One moment…</p>
          )}
          {step === 0 && !checkoutEmail && !checkingLogin && (
            // No pre-filled email: after a sign-out the card mounts before the
            // previous family's address is cleared from the cart, and a shared
            // computer must not offer the last family's email to the next.
            <CheckoutEmailCode
              org={org}
              onGuest={setGuestEmail}
              // Re-read the family: a code entered under the login that was
              // ALREADY signed in does not change the user id, so the family
              // effect would not run again on its own.
              onSignedIn={() => setSavedFamilyReload((n) => n + 1)}
            />
          )}
          {step === 0 && checkoutEmail && (
            // The way out from the FIRST page too: a family signed in on a shared
            // or test computer must not have to fill in a child to reach the
            // parent page's "Use a different email".
            <p className="mb-4 text-sm text-j2s-ink/70">
              {signedInEmail ? 'Signed in as ' : 'Registering as '}
              <strong>{checkoutEmail}</strong>.{' '}
              <button type="button" className="font-semibold text-j2s-purple hover:underline" onClick={changeCheckoutEmail}>
                Not you? Use a different email
              </button>
            </p>
          )}
          {step === 0 && checkoutEmail && (
            <StepStudent
              savedChildren={savedChildrenForActive}
              savedChildrenTaken={savedChildrenTakenElsewhere}
              onPickSaved={pickSavedChild}
              onStartNew={startNewChild}
              savedListsNote={activeChild?.existing_student_id ? (
                <>
                  These are on file.{' '}
                  <a
                    href={`/${ORG_SLUG}/dashboard/child/${activeChild.existing_student_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-j2s-purple hover:underline"
                  >
                    Change them on your family page
                  </a>{' '}
                  (opens in a new tab, so you won't lose your place).
                </>
              ) : null}
              student={activeChild.student}
              onUpdate={updateActiveStudent}
              childIndex={activeChild.child_index}
              // The camp-aware set: homeroom is gone when every item is a camp,
              // so the field and the Continue gate agree. See regFieldsForChild.
              regFields={regFieldsForChild}
              child={activeChild}
              onUpdateChild={updateActiveChild}
              lean={isLean}
              orgName={org?.name || ''}
            />
          )}
          {step === 1 && (
            <StepParent
              parent={cart.parent}
              checkoutEmail={checkoutEmail}
              confirmed={!!signedInEmail}
              offerLogin={offerLogin}
              onChangeEmail={changeCheckoutEmail}
              onUpdate={updateParent}
              guardianConfig={allOtherParents ? null : regFields.std.guardian_secondary}
            />
          )}
          {step === 2 && (
            <StepWaivers
              waivers={waivers}
              signatures={activeChild.waivers}
              onUpdateSignature={setActiveChildWaiver}
              parentName={`${cart.parent.first_name} ${cart.parent.last_name}`}
            />
          )}
          {step === 3 && (
            <StepReview
              cart={cart}
              offerLogin={offerLogin}
              confirmed={!!signedInEmail}
              pricing={pricing}
              prereqMap={prereqMap}
              orgName={org?.name || ''}
              installmentSchedule={installmentSchedule?.display || null}
              // Same two props the Pay step gets, and for the same reason: the
              // cart now shows the all-in price, so it needs the fee config and
              // the per-registration splits to compute exactly what Pay will.
              installmentSplits={installmentSchedule?.perLineSplits || null}
              org={{ ...org, ...(feeConfig || {}) }}
              // The SAME figure the Pay step gets. Review used to know nothing
              // about credit, so it quoted the gross total on the screen where
              // a family decides to commit and the next screen contradicted it.
              familyCreditCents={creditForCart}
              // One answer to "may we offer a plan", shared with the rule that
              // decides whether the charge is one. See canOfferPaymentPlan.
              canOfferPaymentPlan={canOfferPaymentPlan}
              onPromoApply={async (code) => {
                setPromoInput(code);
                const { data } = await supabase
                  .from('promo_codes')
                  .select('*')
                  .eq('organization_id', ORG_ID)
                  .eq('code', code.trim().toUpperCase())
                  .eq('active', true)
                  .maybeSingle();
                // The same checks create-registration makes before it charges
                // (promoProblemFor), so a code accepted here is not refused at
                // Pay - e.g. a camp still on an early schedule step takes no code.
                const promoRow = data ? {
                  code: data.code,
                  discount_type: data.discount_type,
                  discount_value: data.discount_value,
                  scope_program_ids: data.scope_program_ids ?? null,
                  min_subtotal_cents: data.min_subtotal_cents ?? null,
                } : null;
                const problem = promoRow ? promoProblemFor(cart, promoRow) : null;
                if (promoRow && problem) {
                  setPromo(null);
                  setPromoError(problem);
                } else if (promoRow) {
                  setPromo(promoRow);
                  setPromoError('');
                } else {
                  setPromo(null);
                  setPromoError('That code isn\'t valid.');
                }
              }}
              onPromoClear={() => {
                setPromo(null);
                setPromoInput('');
              }}
              onTogglePaymentPlan={togglePaymentPlan}
              onAddAnotherChild={handleAddAnotherChild}
            />
          )}
          {step === 4 && (
            paymentsClosed ? (
              /* The provider hasn't connected Stripe, so there is nowhere of
                 THEIRS for this money to land. create-checkout refuses these
                 server-side; showing it here means the family finds out before
                 they hand over card details, not after. Deliberately blames
                 nobody and gives them a way forward. */
              <div className="rounded-xl border-2 border-j2s-purple/20 bg-white p-6 text-center">
                <h2 className="text-xl font-bold text-j2s-purple-dark">
                  {org?.name} isn&rsquo;t taking payments online just yet
                </h2>
                <p className="mx-auto mt-2 max-w-md text-sm text-j2s-ink/70">
                  Their registration page is up, but online payment isn&rsquo;t switched on
                  yet, so we can&rsquo;t complete checkout. Get in touch with them directly
                  and they&rsquo;ll get you signed up.
                </p>
              </div>
            ) : (
              <StepPay
                pricing={pricing}
                submitting={submitting}
                onCheckout={handleCheckout}
                paymentPlan={cart.payment_plan}
                installmentSchedule={installmentSchedule?.display || null}
                // The per-registration splits behind that display schedule.
                // The fee is charged per registration line, so the Pay step
                // needs to know which amounts belong to which child - the
                // aggregated `display` entries are cart-level sums and cannot
                // say. Same array handleCheckout turns into per_line below, so
                // the quote and the charge are built from one schedule.
                installmentSplits={installmentSchedule?.perLineSplits || null}
                org={{ ...org, ...(feeConfig || {}) }}
                familyCreditCents={creditForCart}
                cancellationPolicy={cancellationPolicy}
                // Passed as its own prop rather than spread into `org`: the
                // whole object is the config, and flattening it would put
                // `enabled` and `headline` on an object every other reader
                // treats as the organization. Undefined while the config is
                // still loading, which StepPay reads as "do not ask".
                scholarshipFund={feeConfig?.scholarship_fund}
              />
            )
          )}
        </div>

        {/* Nav */}
        {/* THE REFUSED PRESS, ANSWERED. Shown only after Continue has actually
            been pressed and refused - see advanceRefused above for why an
            always-on explanation was invisible.

            Orange, not the quiet purple this used to be: it borrows the exact
            palette the birth-date problem and the pickup/do-not-release conflict
            already use on this same form, so a parent who has seen one of those
            recognises this instantly as "something needs fixing" rather than as
            another thing to fill in.

            POLITE, not role="alert". It is announced, but queued rather than
            interrupting. The conflict warning in RegExtraFields is role="alert"
            and should be - it appears once and then sits still. This one TRACKS
            the parent: fill the first name and it immediately becomes "add your
            child's last name". Assertive would cut across whatever the screen
            reader is saying every time they complete a field, including the echo
            of their own typing. */}
        {step < 4 && showAdvanceWarning && (
          <div
            id="advance-warning"
            role="status"
            aria-live="polite"
            className="mt-8 flex items-start gap-3 rounded-xl border-2 border-j2s-orange-dark bg-j2s-orange-dark/5 px-4 py-4"
          >
            <span aria-hidden="true" className="mt-px flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-j2s-orange-dark text-sm font-bold text-white">!</span>
            <div>
              <p className="font-titan text-base text-j2s-orange-dark">We still need one thing</p>
              <p className="mt-1 text-sm text-j2s-ink">{advanceBlocker.message}</p>
              {advanceBlocker.focus && (
                <button
                  type="button"
                  onClick={goToBlockedField}
                  className="mt-2 text-sm font-semibold text-j2s-orange-dark underline underline-offset-2 hover:no-underline"
                >
                  Take me there
                </button>
              )}
            </div>
          </div>
        )}

        <div className="mt-10 flex items-center justify-between border-t border-j2s-purple/10 pt-6">
          <button
            onClick={back}
            disabled={step === 0 || submitting}
            className="rounded-lg px-4 py-2 font-semibold text-j2s-ink/70 transition hover:bg-j2s-purple-soft disabled:opacity-40"
          >
            &larr; Back
          </button>
          {step < 4 ? (
            /* NOT disabled. A dead button gives a family nothing to press and no
               way to find out why, which is exactly how the 24 Aug call happened.
               It stays live and next() refuses the press with a reason. */
            <button
              onClick={next}
              aria-describedby={showAdvanceWarning ? 'advance-warning' : undefined}
              className="btn-j2s-primary"
            >
              Continue →
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
