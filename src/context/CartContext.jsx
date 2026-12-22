import React, { createContext, useContext, useEffect, useState, useMemo } from 'react';
import { calculateCart } from '../lib/pricing.js';
import { programsInItem } from '../lib/cartPrograms.js';
import { supabase } from '../lib/supabase.js';

const CartContext = createContext(null);

const STORAGE_KEY = 'enrops_cart_v1';

function emptyChild(index) {
  return {
    child_index: index,
    program_location_id: null,
    school_name: '',
    district: '',
    items: [], // each item: { program, isVip, vipBundle?: [program, program, program] }
    student: {
      first_name: '',
      last_name: '',
      grade: '',
      homeroom_teacher: '',
      room: '',
      birthdate: '',
      allergies: '',
      medical_notes: '',
      special_needs_accommodations: '',
      emergency_contact_name: '',
      emergency_contact_phone: '',
      how_heard: '',
      how_heard_other: '',
      // customizable-registration. The value list lives in src/lib/dismissal.js
      // (DISMISSAL_VALUES), pinned by a test against the database CHECK - not
      // repeated here, because a comment is the one copy nothing can verify.
      dismissal_method: '',
      // Only meaningful when dismissal_method is 'aftercare'. StepStudent clears
      // it when the answer moves away, so a name cannot outlive the answer it
      // belongs to.
      aftercare_provider: '',
    },
    // customizable-registration (Chunk 2) — child-level structured people + answers.
    // Written to student_contacts / custom_field_values by create-registration.
    // Only collected when the org has enabled the matching standard/custom question.
    authorized_pickup: [], // [{ first_name, last_name, phone }] — up to 4
    do_not_release: [],    // [{ first_name, last_name }]
    custom_answers: {},    // { [field_key]: value }
    waivers: {}, // { waiverId: { agreed: bool, comments: '' } }
  };
}

function emptyCart() {
  return {
    // REMOVED 2026-08-26: `tenant_slug: 'j2s'`. A hardcoded tenant seeded into
    // every cart on an 8-org platform, and grepped repo-wide it had ZERO readers
    // — nothing ever consumed it, so it was dead v1 state rather than a live
    // bug. Removed with the routing shims it belonged to; the org a checkout is
    // for comes from the :slug route and the program's own organization_id.
    parent: {
      first_name: '',
      last_name: '',
      email: '',
      phone: '',
      address: '',
      // customizable-registration (Chunk 2) — optional second guardian (household-level).
      // Written as a guardian student_contact for each child by create-registration.
      guardian2: { first_name: '', last_name: '', email: '', phone: '' },
    },
    children: [emptyChild(0)],
    active_child_index: 0,
    // See setGuestEmail. '' = not chosen yet (or signed in instead).
    guest_email: '',
    promo: null, // { code, discount_type, discount_value }
    promo_input: '',
    promo_error: '',
    payment_plan: false,
    vip_enabled: false,
  };
}

export function CartProvider({ children }) {
  const [cart, setCart] = useState(() => {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return emptyCart();
  });

  useEffect(() => {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(cart));
    } catch (_) {}
  }, [cart]);

  const activeChild = cart.children[cart.active_child_index];

  function updateChild(index, patch) {
    setCart((c) => {
      const next = { ...c, children: [...c.children] };
      next.children[index] = { ...next.children[index], ...patch };
      return next;
    });
  }

  function updateActiveChild(patch) {
    updateChild(cart.active_child_index, patch);
  }

  function updateActiveStudent(patch) {
    setCart((c) => {
      const next = { ...c, children: [...c.children] };
      const child = next.children[c.active_child_index];
      next.children[c.active_child_index] = {
        ...child,
        student: { ...child.student, ...patch },
      };
      return next;
    });
  }

  function updateParent(patch) {
    setCart((c) => ({ ...c, parent: { ...c.parent, ...patch } }));
  }

  // GUEST CHECKOUT (2026-12-04). The email a family typed on the first step when
  // they are not signed in: either we did not recognize it (a new family), or
  // they tapped Skip instead of typing the code. It is the registration's email,
  // so it is written to the parent too. '' puts them back on the email step.
  // Stored with the cart so a reload does not ask again.
  // `recognized`: we know this family but they skipped the code. Such a guest has
  // proved nothing, so they are not offered to give someone else a login.
  function setGuestEmail(email, { recognized = false } = {}) {
    const clean = String(email ?? '').trim().toLowerCase();
    setCart((c) => ({
      ...c, guest_email: clean, guest_recognized: recognized, parent: { ...c.parent, email: clean },
    }));
  }

  // Replaces the child's item. Early drop-off / late pickup the family already
  // ticked (item.addons, 20261222a) are KEPT when the new item still has their
  // camp - booking Stay All Day on top of a morning camp keeps its early
  // drop-off - unless the caller passes its own `addons`.
  function setActiveChildItem(item) {
    setCart((c) => {
      const next = { ...c, children: [...c.children] };
      const prev = next.children[c.active_child_index]?.items?.[0];
      const keep = item && !('addons' in item) && Array.isArray(prev?.addons)
        ? prev.addons.filter((a) => programsInItem(item).some((p) => p?.id === a.program_id))
        : null;
      next.children[c.active_child_index] = {
        ...next.children[c.active_child_index],
        items: [keep && keep.length ? { ...item, addons: keep } : item],
      };
      return next;
    });
  }

  // Ticks or unticks one early drop-off / late pickup on the child's item.
  function toggleActiveChildAddon(addon, on) {
    setCart((c) => {
      const child = c.children[c.active_child_index];
      const item = child?.items?.[0];
      if (!item) return c;
      const rest = (item.addons || []).filter((a) => a.id !== addon.id);
      const next = { ...c, children: [...c.children] };
      next.children[c.active_child_index] = {
        ...child,
        items: [{ ...item, addons: on ? [...rest, addon] : rest }],
      };
      return next;
    });
  }

  function setActiveChildSchool(school) {
    setCart((c) => {
      const next = { ...c, children: [...c.children] };
      next.children[c.active_child_index] = {
        ...next.children[c.active_child_index],
        program_location_id: school.id,
        school_name: school.name,
        district: school.district,
      };
      return next;
    });
  }

  function setActiveChildWaiver(waiverId, patch) {
    setCart((c) => {
      const next = { ...c, children: [...c.children] };
      const child = next.children[c.active_child_index];
      next.children[c.active_child_index] = {
        ...child,
        waivers: {
          ...child.waivers,
          [waiverId]: { ...(child.waivers[waiverId] || {}), ...patch },
        },
      };
      return next;
    });
  }

  function addAnotherChild() {
    setCart((c) => {
      const newIndex = c.children.length;
      return {
        ...c,
        children: [...c.children, emptyChild(newIndex)],
        active_child_index: newIndex,
      };
    });
  }

  function removeChild(index) {
    setCart((c) => {
      if (c.children.length <= 1) return c;
      const filtered = c.children.filter((_, i) => i !== index);
      const reindexed = filtered.map((ch, i) => ({ ...ch, child_index: i }));
      const nextActive = Math.min(c.active_child_index, reindexed.length - 1);
      return { ...c, children: reindexed, active_child_index: nextActive };
    });
  }

  function setPromo(promo) {
    setCart((c) => ({ ...c, promo }));
  }

  function setPromoInput(v) {
    setCart((c) => ({ ...c, promo_input: v, promo_error: '' }));
  }

  function setPromoError(e) {
    setCart((c) => ({ ...c, promo_error: e }));
  }

  function togglePaymentPlan() {
    setCart((c) => ({ ...c, payment_plan: !c.payment_plan }));
  }

  // Org sibling-discount %, loaded from org-fee-config so the review screen
  // matches the server-authoritative charge. null = off; undefined = not loaded.
  function setSiblingPct(pct) {
    setCart((c) => ({ ...c, sibling_discount_pct: pct }));
  }

  // The provider's timezone, threaded the same way and for the same reason: it
  // decides whether the early-bird deadline has passed, and create-registration
  // decides it from the same column. Without it the review screen falls back to
  // UTC and can show the standard price on the deadline evening while the server
  // charges the early-bird one — or the reverse. undefined = not loaded yet.
  function setOrgTimeZone(tz) {
    setCart((c) => ({ ...c, timezone: tz }));
  }

  // WHOSE DETAILS ARE IN THIS CART (2026-12-01; sign-out added 2026-12-04). A
  // cart filled in while signed in records that login. When a DIFFERENT login
  // is signed in, OR THAT LOGIN SIGNS OUT, everything about that family - parent,
  // second guardian, every child's details, pickup lists and answers, which saved
  // children were picked - is cleared, keeping only the classes chosen. Since
  // guests can check out too, sign-out matters as much as a switch: on a shared
  // computer the next person may continue as a guest, and must not be shown the
  // signed-in family's children (nor carry a picked child's id a guest request
  // would refuse). Stored with the cart (not in a component), so it holds across
  // reloads, other pages and other tabs.
  //
  // A GUEST'S TYPING IS CLEARED WHEN SOMEONE SIGNS IN TOO (2026-12-04). It used
  // to be kept ("their own typing"), but nothing proves the person signing in is
  // the person who typed: on a shared computer guest A's name and phone stayed in
  // the parent boxes (the family's record only fills BLANK boxes), and paying
  // signed in then wrote A's name and phone onto family B's record - found in
  // the staging regression pass, where "Robin Regress" replaced the Mergetest
  // parent. The email step comes first, so a family signing in has typed nothing
  // yet and loses nothing; the classes chosen are always kept.
  //
  // SIGN-OUT IS THE SIGNED_OUT EVENT, NOT "NO USER RIGHT NOW". A missing user id
  // also happens when a stored session could not be refreshed on load (a flaky
  // phone connection: getSession returns no session while supabase-js keeps the
  // stored one and retries). Treating that as a sign-out would wipe a family's
  // typing for a network blip. So claimCartFor ignores a missing id, and the
  // listener below clears on supabase-js's own SIGNED_OUT, which it fires for a
  // real sign-out (any page's button, "Use a different email") and when a
  // session is truly gone.
  function familyCleared(c, owner) {
    const fresh = emptyCart();
    return {
      ...c,
      owner_user_id: owner,
      parent: fresh.parent,
      guest_email: '',
      promo: null,
      promo_input: '',
      promo_error: '',
      children: c.children.map((ch, i) => ({
        ...emptyChild(i),
        program_location_id: ch.program_location_id,
        school_name: ch.school_name,
        district: ch.district,
        items: ch.items,
      })),
    };
  }
  function claimCartFor(userId) {
    setCart((c) => {
      if (!userId || c.owner_user_id === userId) return c;
      return familyCleared(c, userId);
    });
  }
  useEffect(() => {
    // Signed out while this cart was not on screen (another part of the site, or
    // the session ended while the tab was closed): no stored session AT ALL on
    // this device. A failed refresh keeps the stored session, so this cannot fire
    // for a network blip.
    try {
      const hasStoredSession = Object.keys(localStorage).some((k) => /^sb-.+-auth-token$/.test(k));
      if (!hasStoredSession) setCart((c) => (c.owner_user_id ? familyCleared(c, null) : c));
    } catch (_) { /* storage unavailable: nothing stored to compare */ }
    const { data: sub } = supabase.auth.onAuthStateChange((event) => {
      if (event !== 'SIGNED_OUT') return;
      setCart((c) => (c.owner_user_id ? familyCleared(c, null) : c));
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  function setActiveChildIndex(i) {
    setCart((c) => ({ ...c, active_child_index: i }));
  }

  function clearCart() {
    const fresh = emptyCart();
    setCart(fresh);
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch (_) {}
  }

  const pricing = useMemo(() => calculateCart(cart), [cart]);

  const value = {
    cart,
    activeChild,
    pricing,
    updateChild,
    updateActiveChild,
    updateActiveStudent,
    updateParent,
    setActiveChildItem,
    toggleActiveChildAddon,
    setActiveChildSchool,
    setActiveChildWaiver,
    addAnotherChild,
    removeChild,
    setPromo,
    setPromoInput,
    setPromoError,
    togglePaymentPlan,
    setSiblingPct,
    setOrgTimeZone,
    setActiveChildIndex,
    clearCart,
    claimCartFor,
    setGuestEmail,
  };

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error('useCart must be used inside CartProvider');
  return ctx;
}
