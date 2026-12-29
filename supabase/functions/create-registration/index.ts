// create-registration — service-role function that writes a family's registrations.
//
// WHY THIS EXISTS:
// The `parents`, `students`, `registrations`, and `waiver_signatures` tables all have
// RLS policies requiring an authenticated user. This function validates the whole
// cart, writes everything with the service role, then returns registration IDs for
// the frontend to pass to Stripe Checkout.
//
// WHO IS CALLING (2026-12-04): TWO KINDS OF CALLER.
// SIGNED IN - a family we recognized typed the emailed code (or was already
// signed in), and the request carries their session. The parent record is the one
// that login owns (claim_parent_record, the same call the family dashboard makes),
// or a new one created already linked. A child they pick from "your children", or
// type in under a name their record already has, is reused rather than duplicated.
// GUEST - a new email, or a recognized family that tapped Skip: the anon key. The
// parent record is the one carrying the typed email, used as it stands, or a new
// one. A guest has proved only that they know an email, so nothing already on
// file is written - no parent field, no existing child, no contact list - and
// every child is a new record, as every checkout made before this.
//
// PHOTO RELEASE:
// Per memory rule: photo_release_consent = true is set automatically when the J2S waiver
// is agreed to. No separate checkbox.

// @deno-types="https://esm.sh/v135/@supabase/supabase-js@2.39.0/dist/module/index.d.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import {
  priceCart, validatePromo, discountsAllowedFor, basePriceForProgram,
  scheduleStepNow, stayAllDayLegPrices, stayAllDayStepsFrom, type PriceStep,
} from '../_shared/promoPricing.ts';
import { ageOutOfRange } from '../_shared/ageFit.ts';
import { renderWaiverText } from '../_shared/waiverText.ts';
import { isCampProgram } from '../_shared/campProgram.ts';
import { sanitizeAttribution } from '../_shared/emailAttribution.ts';
import { clientIp, userAgent } from '../_shared/instructor.ts';
import { emailIsValid } from '../_shared/emailAddress.ts';
import { sendCareChanged } from '../_shared/otherParent.ts';
import { todayInTimezone } from '../_shared/refundFeeProration.ts';
import { addonSignupOpen, ADDON_SIGNUP_CLOSE_DAYS } from '../_shared/campAddons.ts';

// The winter and spring terms that complete a fall term's school year:
// FA26 -> WI27 + SP27. TWIN of schoolYearTermsForFall() in src/lib/terms.js,
// which the registration page uses to decide which classes it OFFERS as a
// year bundle. Deno cannot import that module, so the rule is repeated here;
// if one changes, change the other, or the page will offer bundles this
// function refuses (or the reverse).
function schoolYearTermsForFall(fallTerm: unknown): { winter: string; spring: string } | null {
  if (typeof fallTerm !== 'string') return null;
  const m = /^FA(\d{2})$/.exec(fallTerm.trim());
  if (!m) return null;
  const yy = String((Number(m[1]) + 1) % 100).padStart(2, '0');
  return { winter: `WI${yy}`, spring: `SP${yy}` };
}

// One leg's share of the business's year-bundle price. Split evenly across the
// three terms; any odd cents go on the FALL leg, which is the one charged today,
// so the three legs always add up to exactly the price the business set.
function vipLegPriceCents(totalCents: number, leg: number): number {
  const base = Math.floor(totalCents / 3);
  return leg === 0 ? totalCents - base * 2 : base;
}

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// For calling claim_parent_record AS the signed-in family (see below).
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
// A Stay All Day pair / camp id from the browser is checked to be a uuid before
// it reaches PostgREST, which would otherwise answer a garbage id with a 500.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: cors });
  }
  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const body = await req.json();
    const {
      organization_slug,
      parent,
      children,
      promo_code,
      payment_plan,
      pricing_snapshot,
    } = body;

    // Which campaign email brought this family (utm tags the browser remembered
    // from the link they clicked). The browser is not trusted: only known tag
    // names with short plain values survive, else null. Stored on each
    // registration row; it never affects pricing, capacity or who is charged.
    const attribution = sanitizeAttribution(body?.attribution);

    // --- Validate inputs ---
    if (!organization_slug || !parent?.email || !children?.length) {
      return json({ error: 'Missing required fields' }, 400);
    }
    if (!pricing_snapshot?.lines?.length) {
      return json({ error: 'No line items' }, 400);
    }

    // ---------------------------------------------------------------------
    // WHO IS REGISTERING - two kinds of checkout (Jessica, 2026-12-04).
    //
    // SIGNED IN: a family we recognized typed the code we emailed them
    // (auth-send-magic-link, context 'checkout'), or was already signed in to
    // their family page. The request carries THEIR session. They may pick their
    // saved children and update them, because they proved the inbox: the email
    // on the registration is the token's, never the form's.
    //
    // GUEST: a new family, or a returning one who tapped Skip. The request
    // carries the anon key, exactly as every checkout did before. A guest can
    // never name a saved child (existing_student_id is refused below), is never
    // matched to one by name (see MATCHED CHILD), and writes nothing to a parent
    // record that already exists.
    //
    // verify_jwt stays false on purpose: the gateway would accept the anon key
    // anyway (verify_jwt is not authorization). The check is here, before any
    // read of the cart and before every write.
    const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    // A USER token (it names a person, `sub`) that does not resolve - expired,
    // signed out elsewhere - is NOT quietly downgraded to a guest: the page that
    // sent it was showing that family's saved children, and a guest request would
    // refuse them anyway. Send the family back to confirm their email instead.
    // The anon key names nobody and is simply a guest.
    const bearerNamesAPerson = (() => {
      try {
        const payload = JSON.parse(atob(bearer.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
        return typeof payload?.sub === 'string' && payload.sub.length > 0;
      } catch {
        return false;
      }
    })();
    const { data: authData, error: authErr } = bearerNamesAPerson
      ? await admin.auth.getUser(bearer)
      : { data: { user: null }, error: null };
    const authUser = authErr ? null : authData?.user ?? null;
    const verifiedEmail = String(authUser?.email ?? '').trim().toLowerCase();
    // An UNCONFIRMED login is refused too: anyone can sign up an address they do
    // not own (see auth-send-magic-link), and only a confirmed login proves the
    // inbox. The checkout code confirms the login when it is used.
    if (bearerNamesAPerson && (!authUser || !verifiedEmail || !authUser.email_confirmed_at)) {
      return json({
        error: 'Please refresh this page and confirm your email to finish registering.',
        needs_sign_in: true,
      }, 401);
    }
    const isSignedIn = !!authUser;
    if (isSignedIn && String(parent.email).trim().toLowerCase() !== verifiedEmail) {
      // The page locks the email to the signed-in account, so this is a stale
      // tab (signed in as someone else since) or a crafted request.
      return json({
        error: `You're signed in as ${verifiedEmail}. Refresh the page to register with that email, or sign out first.`,
        needs_sign_in: true,
      }, 400);
    }

    // "Aftercare" with no program named is an INCOMPLETE answer, and the server
    // has to say so rather than quietly storing half of it. Three browser
    // surfaces block it, but this endpoint is public: a request that omits
    // aftercare_provider used to coerce it to null and persist ('aftercare', NULL).
    // Nothing could then repair that row - the parent-portal gate only collects
    // info for children with NO answer, so a family who DID answer was skipped,
    // and every staff surface read "Aftercare (provider not stated)" forever.
    // Rejecting here is what makes the client-side rule an actual rule.
    for (const child of children) {
      const st = child?.student ?? {};
      if (st.dismissal_method === 'aftercare'
          && !String(st.aftercare_provider ?? '').trim()) {
        return json({
          error: 'Please tell us which aftercare program the child goes to.',
        }, 400);
      }
    }

    // --- Resolve organization ---
    const { data: org, error: orgErr } = await admin
      .from('organizations')
      // name is needed to render {{org}} into the waiver text we snapshot
      // against each signature.
      // vip_offering: the business's own year-bundle settings (on or off, price,
      // excluded schools). The bundle check and the bundle price read it.
      // timezone: "has this class finished" is a local-date question (the
      // last-session check in the cart validation below).
      // late_join_allowed: the business's switch for selling a class after it
      // has started (20261124c). Off = refused once the first session is past.
      .select('id, name, vip_offering, timezone, late_join_allowed')
      .eq('slug', organization_slug)
      .single();
    if (orgErr || !org) {
      return json({ error: `Unknown organization: ${organization_slug}` }, 400);
    }
    const orgId = org.id;

    // ---------------------------------------------------------------------
    // VALIDATE THE CART BEFORE ANY WRITE.
    //
    // This block sits here, above the parent write, ON PURPOSE. It needs only
    // `children` and `orgId`, and everything below it writes: the signed-in
    // family's parent record is updated and attached to this tenant
    // (parent_org_relationships). A cart that is going to be refused must leave
    // nothing behind - no renamed record, no tenant link - so reject first. (Before
    // 2026-12-01 this endpoint was anonymous and the parent was matched by a typed
    // email, which made a late refusal a way to rename any family; the session
    // requirement closed that, and this ordering still keeps refusals write-free.)
    // Do not move it back down.
    // ---------------------------------------------------------------------

    // Flatten the cart into priced lines in the EXACT order registrations are
    // inserted below (children -> items -> programs, skipping nulls).
    //
    // A line is a year-bundle line only when the item really carries a bundle.
    // `is_vip` used to be `!!item.isVip` alone, while the programs came from
    // `item.program` whenever vipBundle was missing - so `{isVip:true,
    // program:{id:X}}` priced ANY single class at the bundle's per-term rate.
    // `vip_item` groups an item's legs so the bundle check below can see them
    // together; `vip_leg` is 0 fall, 1 winter, 2 spring.
    //
    // A STAY ALL DAY item (20261202a) is two legs, morning then afternoon,
    // grouped by `sad_item`; the pair id the browser sent is only a claim, and
    // the pair is re-resolved and re-checked from the database below.
    //
    // CAMP ADD-ONS (20261222a): `item.addons` are the early drop-off / late
    // pickup the family ticked for this item. Every line of the item carries
    // the list and its `item_seq`; the add-on check below gives each add-on to
    // the line of ITS camp (with Stay All Day, early goes on the morning camp
    // and late on the afternoon one) and refuses any that match none.
    type FlatLine = {
      child_index: number; program_id: string; is_vip: boolean;
      vip_item?: number; vip_leg?: number;
      sad_item?: number; sad_leg?: number; sad_pair_id?: string;
      item_seq: number; addon_ids: string[]; addon_shown: number[];
    };
    const flat: FlatLine[] = [];
    let vipItemSeq = 0;
    let sadItemSeq = 0;
    let itemSeq = 0;
    const ADDON_REFUSED = "That early drop-off or late pickup isn't available. Please refresh and try again.";
    for (const child of children) {
      for (const item of child.items || []) {
        const item_seq = itemSeq++;
        // The ids are the claim. The price the family was SHOWN is only compared
        // with the real one below, never charged.
        const addon_ids: string[] = Array.isArray(item.addons) ? item.addons.map((a: { id?: unknown }) => a?.id as string) : [];
        const addon_shown: number[] = Array.isArray(item.addons) ? item.addons.map((a: { price_cents?: unknown }) => Number(a?.price_cents)) : [];
        if (addon_ids.length > 2
            || addon_ids.some((id) => typeof id !== 'string' || !UUID_RE.test(id))
            || new Set(addon_ids).size !== addon_ids.length) {
          return json({ error: ADDON_REFUSED }, 400);
        }
        const sad = item.isStayAllDay ? item.stayAllDay : null;
        if (item.isStayAllDay) {
          const pairId = typeof sad?.pair_id === 'string' ? sad.pair_id : '';
          const amId = typeof sad?.am?.id === 'string' ? sad.am.id : '';
          const pmId = typeof sad?.pm?.id === 'string' ? sad.pm.id : '';
          if (!UUID_RE.test(pairId) || !UUID_RE.test(amId) || !UUID_RE.test(pmId)) {
            return json({ error: "That Stay All Day option isn't available. Please refresh and try again." }, 400);
          }
          const sadItem = sadItemSeq++;
          flat.push({ child_index: child.child_index, program_id: amId, is_vip: false, sad_item: sadItem, sad_leg: 0, sad_pair_id: pairId, item_seq, addon_ids, addon_shown });
          flat.push({ child_index: child.child_index, program_id: pmId, is_vip: false, sad_item: sadItem, sad_leg: 1, sad_pair_id: pairId, item_seq, addon_ids, addon_shown });
          continue;
        }
        const isBundle = !!(item.isVip && item.vipBundle);
        const vipItem = isBundle ? vipItemSeq++ : undefined;
        const progs = isBundle
          ? [item.vipBundle.fall, item.vipBundle.winter, item.vipBundle.spring]
          : [item.program];
        for (const [leg, prog] of progs.entries()) {
          // Guards the ID, not just the object. `{program:{}}` used to push
          // program_id: undefined, which reached PostgREST as `id=in.(undefined)`
          // and came back as a Postgres 22P02 - surfaced to the family as a 500
          // quoting "invalid input syntax for type uuid". A cart line with no id
          // is not a program; drop it and let the empty-cart 400 below speak.
          if (!prog || typeof prog.id !== 'string' || !prog.id) continue;
          flat.push({
            child_index: child.child_index, program_id: prog.id, is_vip: isBundle,
            ...(isBundle ? { vip_item: vipItem, vip_leg: leg } : {}),
            item_seq, addon_ids, addon_shown,
          });
        }
      }
    }
    if (!flat.length) return json({ error: 'No programs to register' }, 400);

    // WHO IS A SIBLING. The sibling discount is for each ADDITIONAL child
    // actually registering, so it is decided by order among the children who
    // have at least one class in this cart - never by the browser's
    // child_index, which is just a slot number. Trusting it gave a one-child
    // order the discount whenever that child was not in slot 0: a crafted
    // request, or a family whose first child's classes were all removed.
    // TWIN of the same rule in src/lib/pricing.js calculateCart.
    const siblingRank = new Map<number, number>();
    for (const f of flat) {
      if (!siblingRank.has(f.child_index)) siblingRank.set(f.child_index, siblingRank.size);
    }

    // EVERY program in the cart must belong to THIS org, be PUBLISHED, and be one
    // we actually sell. The screens filter all three, but a screen is not a gate -
    // the Comms gate shipped UI-only and was bypassed from a browser console the
    // same day.
    //
    // Three clauses, each closing something different:
    //   organization_id - VIP ids skip the price lookup below, so a crafted VIP
    //     bundle naming ANOTHER tenant's classes was never org-checked at all.
    //   status          - a draft class the operator deliberately kept private.
    //     Compared with !== 'open', so NULL is rejected too. Note this is
    //     deliberately STRICTER than 20260810c's publish trigger, which coalesces
    //     NULL to 'open': publishing something ambiguous is recoverable, selling
    //     it is not. Prod holds zero NULL rows, so nothing rides on it today.
    //   runs_own_registration - partner-run classes are listed publicly so their
    //     ids sit in every browser, and we take no money for them. Three of them
    //     on prod are open and priced at zero, which sailed through as a
    //     confirmed, paid enrollment on a school's roster from an anonymous POST.
    const allProgramIds = [...new Set(flat.map((f) => f.program_id))];
    const { data: cartPrograms, error: pubErr } = await admin
      .from('programs')
      .select('id, status, organization_id, runs_own_registration, grade_min, grade_max, age_format, age_min, age_max, first_session_date, term, program_location_id, day_of_week, class_days, end_date')
      .in('id', allProgramIds);
    if (pubErr) throw new Error(`cart validation: ${pubErr.message}`);
    const byId = new Map((cartPrograms || []).map((p) => [p.id, p]));
    // FINISHED - past its last session (a class) or its last day (a camp), in
    // the business's own timezone. The same rule the family page applies
    // (src/lib/classSeasons.js isClassOnSale, Jessica 2026-11-24): a class is on
    // sale until it ends. Checked here too because a saved or shared
    // /register?program= link skips the family page entirely, and used to sell a
    // finished class at full price. A session dated today still counts as on
    // sale. If the dates cannot be read, the class is NOT refused - the same
    // fail-open the family page uses - because the other checks still hold.
    const todayLocal = todayInTimezone((org as { timezone?: string | null }).timezone);
    const finished = new Set<string>();
    // The same dates also price a class that has already started: the family
    // pays for the sessions left (proratedBaseCents in _shared/promoPricing.ts,
    // applied in the pricing block below). Counted here, once, so "finished" and
    // "how many are left" can never be read from two different derivations.
    const sessionsById = new Map<string, { sessions_total: number; sessions_left: number }>();
    for (const p of cartPrograms || []) {
      if (p.organization_id !== orgId) continue;
      if (isCampProgram(p)) {
        if (p.end_date && String(p.end_date).slice(0, 10) < todayLocal) finished.add(p.id);
        continue;
      }
      const { data: dates, error: datesErr } = await admin.rpc('derive_program_session_dates', { p_program_id: p.id });
      if (datesErr) {
        console.warn('[create-registration] could not read session dates; not refusing on dates', p.id, datesErr.message);
        continue;
      }
      const isoDates = Array.isArray(dates) ? dates.map((d) => String(d).slice(0, 10)) : [];
      const last = isoDates.length ? [...isoDates].sort().at(-1)! : null;
      if (last && last < todayLocal) finished.add(p.id);
      if (isoDates.length) {
        const sessionsLeft = isoDates.filter((d) => d >= todayLocal).length;
        sessionsById.set(p.id, { sessions_total: isoDates.length, sessions_left: sessionsLeft });
        // LATE JOINING OFF: once the first session has happened the class is not
        // sold at all - the same rule the family page applies
        // (classSeasons.isClassOnSale / hasStarted).
        if ((org as { late_join_allowed?: boolean | null }).late_join_allowed === false && sessionsLeft < isoDates.length) {
          finished.add(p.id);
        }
      }
    }
    const rejected = allProgramIds.filter((id) => {
      const p = byId.get(id);
      // Missing row counts as rejected: an id we cannot read is an id we must
      // not sell, rather than one we quietly skip.
      return !p
        || p.organization_id !== orgId
        || p.status !== 'open'
        || p.runs_own_registration === true
        || finished.has(id);
    });
    if (rejected.length) {
      console.warn('[create-registration] BLOCKED: cart holds programs that are not this org\'s, open and ours to sell', rejected);
      return json({ error: 'A class in your cart is no longer open for registration. Please refresh and try again.' }, 400);
    }

    // THE YEAR BUNDLE, server side. The registration page decides what it
    // OFFERS as a bundle (portal/Home.jsx and Register.jsx); this decides what
    // it SELLS, because a bundle is priced below the classes in it and this
    // endpoint is public. A bundle is sold only when ALL of these hold:
    //   - this business has year bundles switched on (vip_offering.enabled),
    //     with a price set - not J2S's price, which used to be hardcoded here
    //     for every business;
    //   - it has all three legs: a fall class, and the winter and spring
    //     classes of that same school year;
    //   - all three are at the same school on the same weekday;
    //   - none is a camp (isCampProgram - a non-empty class_days; an EMPTY
    //     class_days is a weekly class);
    //   - the school is not one this business excluded from bundles.
    // The org / open / partner-run checks above already ran on every leg.
    const vipCfg = (org as { vip_offering?: Record<string, unknown> | null }).vip_offering ?? null;
    const vipPriceCents = Number(vipCfg?.price_cents);
    const vipExcluded = Array.isArray(vipCfg?.excluded_location_ids)
      ? (vipCfg!.excluded_location_ids as unknown[]).map(String)
      : [];
    const bundleLegs = new Map<number, FlatLine[]>();
    for (const f of flat) {
      if (f.vip_item === undefined) continue;
      const legs = bundleLegs.get(f.vip_item) ?? [];
      legs.push(f);
      bundleLegs.set(f.vip_item, legs);
    }
    for (const legs of bundleLegs.values()) {
      const problem = (() => {
        if (vipCfg?.enabled !== true) return 'year bundles are off for this business';
        if (!Number.isInteger(vipPriceCents) || vipPriceCents <= 0) return 'no year-bundle price set';
        const at = (leg: number) => {
          const f = legs.find((l) => l.vip_leg === leg);
          return f ? byId.get(f.program_id) : undefined;
        };
        const fall = at(0), winter = at(1), spring = at(2);
        if (legs.length !== 3 || !fall || !winter || !spring) return 'bundle is missing a term';
        const terms = schoolYearTermsForFall(fall.term);
        if (!terms || winter.term !== terms.winter || spring.term !== terms.spring) {
          return 'terms are not one school year';
        }
        const sameSlot = [winter, spring].every((p) =>
          p.program_location_id === fall.program_location_id && p.day_of_week === fall.day_of_week);
        if (!sameSlot) return 'terms are not the same school and weekday';
        if ([fall, winter, spring].some((p) => isCampProgram(p))) return 'a leg is a camp';
        if (vipExcluded.includes(String(fall.program_location_id))) return 'school is excluded from bundles';
        return null;
      })();
      if (problem) {
        console.warn('[create-registration] BLOCKED year bundle:', problem,
          legs.map((l) => l.program_id));
        return json({
          error: "The full-year option isn't available for this class. Please refresh and choose a term, or contact the provider.",
        }, 400);
      }
    }

    // STAY ALL DAY, server side (20261202a). The browser's pair id is a claim;
    // here it must be a real pair of THIS business, the two legs must be exactly
    // its morning then afternoon camp for ONE child, and the two camps must
    // still make a valid pair today (program_pair_problem - a camp's dates or
    // times can be edited after the pair was made). The price comes from the
    // pair's own schedule further down, never from the browser.
    const sadLegs = new Map<number, FlatLine[]>();
    for (const f of flat) {
      if (f.sad_item === undefined) continue;
      const legs = sadLegs.get(f.sad_item) ?? [];
      legs.push(f);
      sadLegs.set(f.sad_item, legs);
    }
    const sadStepsByPair = new Map<string, PriceStep[]>();
    if (sadLegs.size) {
      const pairIds = [...new Set([...sadLegs.values()].map((legs) => legs[0].sad_pair_id!))];
      const { data: pairRows, error: pairErr } = await admin
        .from('program_pairs')
        // The price is the Stay All Day column of the MORNING camp's price
        // schedule (20261202a); the pair itself carries none.
        .select('id, organization_id, enabled, am_program_id, pm_program_id, am:programs!program_pairs_am_program_id_fkey ( price_schedules ( organization_id, steps ) )')
        .in('id', pairIds);
      if (pairErr) throw new Error(`stay all day lookup: ${pairErr.message}`);
      const pairById = new Map((pairRows || []).map((p) => [p.id, p]));
      for (const legs of sadLegs.values()) {
        const pair = pairById.get(legs[0].sad_pair_id!);
        const sched = (pair as { am?: { price_schedules?: { organization_id?: string; steps?: PriceStep[] } | null } | null } | undefined)?.am?.price_schedules;
        const sadSteps = stayAllDayStepsFrom(sched?.steps);
        let problem: string | null = null;
        if (!pair || pair.organization_id !== orgId || (sched && sched.organization_id !== orgId)) problem = 'no such pair for this business';
        else if (!pair.enabled) problem = 'turned off for this week';
        else if (legs.length !== 2
          || legs[0].program_id !== pair.am_program_id || legs[1].program_id !== pair.pm_program_id
          || legs[0].child_index !== legs[1].child_index) problem = 'legs are not this pair, for one child';
        else if (!sadSteps) problem = 'no Stay All Day price on the morning camp\'s schedule';
        else {
          const { data: why, error: whyErr } = await admin.rpc('program_pair_problem', {
            p_am: pair.am_program_id, p_pm: pair.pm_program_id,
          });
          if (whyErr) throw new Error(`stay all day check: ${whyErr.message}`);
          if (why) problem = String(why);
        }
        if (problem) {
          console.warn('[create-registration] BLOCKED stay all day:', problem, legs.map((l) => l.program_id));
          return json({
            error: "Stay All Day isn't available for these camps right now. Please refresh, or book the camps one at a time.",
          }, 400);
        }
        sadStepsByPair.set(pair!.id, sadSteps!);
      }
      // Pay in full only (Jessica 11/27). create-checkout refuses it too.
      if (payment_plan) {
        return json({ error: 'Stay All Day is paid in full. Please turn off the payment plan and try again.' }, 400);
      }
    }

    // CAMP ADD-ONS, server side (20261222a). The browser's ids are a claim:
    // each must be an add-on of THIS business, switched on, for a camp that is
    // a line of the SAME item (one child), still open for sign-ups (closes
    // ADDON_SIGNUP_CLOSE_DAYS before camp), and with room - counted the way a
    // camp's seats are, and failing CLOSED when it can't be counted. The price
    // is the add-on's own, frozen at checkout below. `addonsByLine` is keyed by
    // the line's index in `flat`.
    const addonsByLine = new Map<number, Array<{ id: string; kind: string; price_cents: number }>>();
    const allAddonIds = [...new Set(flat.flatMap((f) => f.addon_ids))];
    if (allAddonIds.length) {
      const { data: addonRows, error: addonErr } = await admin
        .from('camp_addons')
        .select('id, organization_id, program_id, kind, price_cents, enabled, programs ( first_session_date )')
        .in('id', allAddonIds);
      if (addonErr) throw new Error(`add-on lookup: ${addonErr.message}`);
      const addonById = new Map((addonRows || []).map((a) => [a.id, a]));
      const today = todayInTimezone(org.timezone);
      const requestedPerAddon = new Map<string, number>();
      const seenItems = new Set<number>();
      for (const f of flat) {
        if (seenItems.has(f.item_seq)) continue;
        seenItems.add(f.item_seq);
        const itemLines = flat.map((x, i) => ({ x, i })).filter(({ x }) => x.item_seq === f.item_seq);
        const kinds = new Set<string>();
        for (const id of f.addon_ids) {
          const a = addonById.get(id) as { id: string; organization_id: string; program_id: string; kind: string; price_cents: number; enabled: boolean; programs?: { first_session_date?: string | null } | null } | undefined;
          const line = a ? itemLines.find(({ x }) => x.program_id === a.program_id && !x.is_vip) : undefined;
          let problem: string | null = null;
          if (!a || a.organization_id !== orgId) problem = 'no such add-on for this business';
          else if (!a.enabled) problem = 'switched off';
          else if (!line) problem = 'not an add-on of a camp in this item';
          else if (kinds.has(a.kind)) problem = 'two of one kind';
          // Stay All Day: the child is there all day, so only the outer edges
          // make sense - early drop-off on the MORNING camp (leg 0), late
          // pickup on the AFTERNOON one (leg 1). Twin of offerableAddons.
          else if (line.x.sad_leg === 0 && a.kind !== 'early_dropoff') problem = 'midday add-on on a Stay All Day day';
          else if (line.x.sad_leg === 1 && a.kind !== 'late_pickup') problem = 'midday add-on on a Stay All Day day';
          else if (!addonSignupOpen(a.programs?.first_session_date ?? null, today)) problem = 'sign-ups closed';
          if (problem) {
            console.warn('[create-registration] BLOCKED add-on:', problem, id);
            return json({
              error: problem === 'sign-ups closed'
                ? `Sign-ups for early drop-off and late pickup close ${ADDON_SIGNUP_CLOSE_DAYS} days before camp starts, so we took it off your order. Please check your total and try again.`
                : "That early drop-off or late pickup isn't available any more, so we took it off your order. Please check your total and try again.",
              // The page takes these off EVERY child: a family can't reach an
              // earlier child's add-ons from the pay step.
              remove_addon_ids: [id],
            }, 400);
          }
          kinds.add(a!.kind);
          const list = addonsByLine.get(line!.i) ?? [];
          list.push({ id: a!.id, kind: a!.kind, price_cents: a!.price_cents });
          addonsByLine.set(line!.i, list);
          requestedPerAddon.set(a!.id, (requestedPerAddon.get(a!.id) ?? 0) + 1);
        }
      }
      // The review screen's price must be the one charged. create-checkout's own
      // out-of-date check can't see this: it is handed this function's prices.
      if (flat.some((f) => f.addon_ids.some((id, i) => f.addon_shown[i] !== addonById.get(id)?.price_cents))) {
        return json({
          error: 'The price of early drop-off or late pickup just changed. Your total now shows the new price. Please check it and try again.',
          addons_changed: true,
        }, 409);
      }
      const { data: addonSeats, error: addonSeatErr } = await admin.rpc('camp_addon_seat_counts', { p_addon_ids: allAddonIds });
      if (addonSeatErr) {
        console.error('[create-registration] add-on count unavailable, refusing checkout (fail-closed)', addonSeatErr.message);
        return json({ error: 'We could not confirm a spot just now. Please try again in a moment.' }, 503);
      }
      const seatByAddon = new Map(((addonSeats || []) as Array<{ camp_addon_id: string; capacity: number; seats_taken: number }>)
        .map((s) => [s.camp_addon_id, s]));
      const fullAddon = allAddonIds.find((id) => {
        const s = seatByAddon.get(id);
        return !s || Number(s.seats_taken) + (requestedPerAddon.get(id) ?? 0) > Number(s.capacity);
      });
      if (fullAddon) {
        console.warn('[create-registration] BLOCKED add-on full', fullAddon);
        return json({
          error: "There isn't enough room left in that early drop-off or late pickup week, so we took it off your order. Please check your total and try again.",
          capacity_error: true, remove_addon_ids: [fullAddon],
        }, 409);
      }
      // Paid in full: the add-on part is refunded on its own if it doesn't run,
      // which an installment schedule can't do cleanly. create-checkout refuses it too.
      if (payment_plan) {
        return json({ error: 'Early drop-off and late pickup are paid in full. Please turn off the payment plan and try again.' }, 400);
      }
    }

    // THE GRADE GATE, server side. Jessica made this a gate rather than a warning
    // on 2026-09-03, and the browser half is not the gate - it is the courtesy.
    // This endpoint is public: the same "a screen is not a gate" reasoning three
    // paragraphs up applies here, and the Comms gate that shipped UI-only was
    // bypassed from a browser console the same day.
    //
    // Deliberately mirrors src/lib/grades.js gradeFitProblem, and is silent in
    // exactly the same four cases, because a server that refuses more than the
    // form warned about is a family stopped with no explanation on screen:
    //   - no grade stated (it is optional for lean orgs)
    //   - the class states no grade range
    //   - the class is age-based (age_format 'age' with ages actually set)
    //   - the class's own range reads backwards, which is the operator's typo
    //
    // NOT applied to admin-import-program-roster. An operator adding a child by
    // hand is the deliberate exception this gate assumes exists, and routing that
    // decision to the person who knows their own class is the whole reason
    // blocking the family here is safe.
    const outOfRange = flat.filter((f) => {
      const p = byId.get(f.program_id);
      if (!p) return false;
      const raw = children[f.child_index]?.student?.grade;
      if (raw === '' || raw === null || raw === undefined) return false;
      const g = Number(raw);
      if (!Number.isFinite(g)) return false;
      const lo = p.grade_min === null || p.grade_min === undefined ? null : Number(p.grade_min);
      const hi = p.grade_max === null || p.grade_max === undefined ? null : Number(p.grade_max);
      if (lo === null && hi === null) return false;
      // age_format is the operator's stated answer, and only counts when the pair
      // it names holds something - same rule audienceMode applies on the client.
      if (p.age_format === 'age') return false;
      if (lo !== null && hi !== null && lo > hi) return false;
      return (lo !== null && g < lo) || (hi !== null && g > hi);
    });
    if (outOfRange.length) {
      console.warn('[create-registration] BLOCKED: grade outside the class range',
        outOfRange.map((f) => ({ program_id: f.program_id, child_index: f.child_index })));
      return json({
        error: "One of these classes is for a different grade than the child registering for it. Please check the grade, or ask the provider to add them.",
      }, 400);
    }

    // THE AGE GATE, server side (_shared/ageFit.ts, twin of grades.js
    // ageFitProblem). Same reasoning as the grade gate above; a Stay All Day
    // child is checked against BOTH camps, so must fit both age ranges.
    const tooYoungOrOld = flat.filter((f) =>
      ageOutOfRange(byId.get(f.program_id), children[f.child_index]?.student?.birthdate, todayLocal));
    if (tooYoungOrOld.length) {
      console.warn('[create-registration] BLOCKED: age outside the camp range',
        tooYoungOrOld.map((f) => ({ program_id: f.program_id, child_index: f.child_index })));
      return json({
        error: "One of these camps is for a different age than the child registering for it. Please check the date of birth, or ask the provider to add them.",
      }, 400);
    }

    // CAPACITY. This function has never counted seats, so a full class could be
    // oversold from an anonymous POST - the screens show "spots left", but a screen
    // is not a gate. Woodstock (Super Mario Game Makers, FA26) reached its 14-seat
    // cap with nothing here to stop a 15th family paying.
    //
    // The count comes from program_seat_counts() rather than being re-derived here.
    // Re-deriving it in TypeScript is the specific bug that produced an alert email
    // whose number contradicted the screen it linked to: seats_taken = confirmed +
    // pending, which is exactly what program_enrollment shows a privileged reader,
    // and the two are pinned by an equivalence probe in the migration.
    //
    // Why an RPC and not a select on the view: program_enrollment is
    // security_invoker=on, so RLS on registrations applies to the CALLER. Read as
    // anon it reports enrolled=0 for every class on prod, and a gate reading that
    // would never fire. The function is SECURITY DEFINER for that reason.
    //
    // A cart can name the SAME class twice (two siblings, one class), so the
    // request's own demand is counted per program - one seat left must reject two
    // siblings, not admit both.
    //
    // UNCAPPED IS NOT FULL: max_capacity NULL or <= 0 skips the check entirely. A
    // missing or mis-typed cap is not a full class, and treating it as one would
    // turn every family away on a data-entry slip.
    //
    // THE OTHER PLACES THAT WRITE registrations, and why this gate is only here.
    // Four functions insert into registrations. This is the only one that gets a
    // capacity gate, deliberately:
    //   apps-script-roster-sync   - camps only (camp_session_id). Out of scope, and
    //                               it mirrors a sheet that reflects reality.
    //   admin-import-camp-roster  - camps only. Out of scope.
    //   admin-import-program-roster - afterschool, but verify_jwt is ON, so it is an
    //                               authenticated admin. An operator importing a
    //                               roster of 15 children who actually turned up MUST
    //                               be able to exceed the cap. Blocking that would be
    //                               the bug, not the fix.
    // So the rule is: gate the PUBLIC self-serve path, never the operator's own
    // record-what-happened paths. Do not "complete" this by adding the check to the
    // importers.
    //
    // AND WHY CONFIRMATION CANNOT OVERSELL: seats_taken counts pending as well as
    // confirmed, so when stripe-webhook flips a row pending -> confirmed the seat was
    // already counted. That transition is seat-neutral and needs no gate of its own.
    // Counting only 'confirmed' here would have left the webhook as a second,
    // ungated way over the cap.
    const requestedPerProgram = new Map<string, number>();
    for (const f of flat) {
      requestedPerProgram.set(f.program_id, (requestedPerProgram.get(f.program_id) ?? 0) + 1);
    }
    // AN INVITED WAITLIST FAMILY IS ALREADY HOLDING ONE OF THESE SEATS.
    //
    // The class they were invited to is full BY DEFINITION - that is why there was a
    // waiting list - and since 20260819f their waitlist row is itself counted in
    // seats_taken, so it stops the seat being resold while they decide. Registering
    // through the front door unchanged would therefore always 409: the gate sees the
    // seat they hold and refuses to let them take it.
    //
    // So exactly ONE seat is credited back, and only on the program the token belongs
    // to. Never a blanket bypass:
    //   * the token is re-resolved SERVER-SIDE here; the client sends only the string
    //   * it must still be live (waitlist_invite_lookup returns nothing once expired,
    //     spent or cancelled), so a stale link gets the ordinary "class is full"
    //   * it must belong to THIS org, checked against the org resolved from the slug
    //   * one seat, not the whole cart. A family invited for one child who adds a
    //     sibling still needs a genuinely free seat for the sibling.
    //   * and it is credited to ONE CHILD - the child the invite names - never to
    //     whoever the payload happens to describe. See the binding below.
    const waitlistToken = typeof body?.waitlist_token === 'string' ? body.waitlist_token.trim() : '';
    let invite: {
      registration_id: string; program_id: string; organization_id: string; student_id: string;
    } | null = null;
    if (waitlistToken) {
      const { data: inviteRows, error: inviteErr } = await admin
        .rpc('waitlist_invite_lookup', { p_token: waitlistToken });
      if (inviteErr) {
        // A LOOKUP OUTAGE IS NOT AN INVALID TOKEN, and it must not be a 500 either.
        // Throwing here sent a family holding a perfectly good invite to the generic
        // "Internal error" screen mid-checkout - which the comment above already said
        // should degrade to the ordinary capacity message, while the code did the
        // opposite. Left as null, the gate below sees the seat their own waitlist row
        // is holding and says "that class is full": wrong in this instant, but honest,
        // survivable, and it does not spend their invite. Their place is untouched and
        // the next attempt works.
        console.error('[create-registration] waitlist invite lookup failed, treating as no invite', inviteErr.message);
      }
      const row = Array.isArray(inviteRows) ? inviteRows[0] : inviteRows;
      // Same-org or it does not count. A token from another provider must not buy a
      // seat here, and this is the only place that pairing is checked.
      if (row && row.organization_id === orgId) {
        invite = row;
        console.log('[create-registration] waitlist invite accepted', {
          program_id: row.program_id, registration_id: row.registration_id,
        });
        // DEPLOY-ORDER CONTRACT. student_id only exists on the lookup from 20260819q
        // onwards. Deployed ahead of that migration, this reads undefined, the reuse
        // below is skipped and a duplicate child is inserted - the old behaviour, so
        // nothing breaks and no family is turned away. But it is silent, and the
        // duplicate is the defect q exists to close, so it says so out loud.
        if (!row.student_id) {
          console.error('[create-registration] waitlist_invite_lookup returned no student_id - 20260819q is not applied here, so this accept will duplicate the child');
        }
      } else if (row) {
        console.warn('[create-registration] waitlist token belongs to another org, ignoring');
      } else if (!inviteErr) {
        console.warn('[create-registration] waitlist token not live, ignoring');
      }
    }

    // WHICH CHILD IN THIS CART IS THE INVITED ONE - and ONLY when that is unambiguous.
    //
    // The invite is for one named child on one program, and everything the invite unlocks
    // (attaching to the existing child, crediting the held seat, spending the token) keys
    // off knowing which cart line is theirs. The payload cannot be trusted to say so:
    // child_index is client-supplied and unvalidated, and a forwarded link would otherwise
    // let a stranger point the credit at their own child.
    //
    // So the binding is deliberately CONSERVATIVE - it resolves only when there is exactly
    // ONE cart line for the invited program. That is the ordinary case (a family clicking
    // their own invite registers the one child for the one class). Any other shape leaves
    // `invitedChildIndex` null and the invite simply does not apply - no reuse, no seat
    // credit, no consume - which is always safe:
    //   * zero lines for the invited program -> the family is buying something else; the
    //     invite is irrelevant and their waitlist row is left untouched for next time.
    //   * two lines for the invited program (two siblings into the same class) -> we cannot
    //     tell which sibling the one held seat belongs to, so we credit neither and both go
    //     through ordinary capacity. Worst case a duplicate child row, which is the ORIGINAL
    //     pre-invite behaviour - never the wrong child corrupted, and never the token spent
    //     against a registration it does not describe.
    //
    // Not name-matched against the invite's child on purpose: a family who typed "Ben"
    // where the list says "Benjamin" must not be turned away from a place we promised them.
    let invitedChildIndex: number | null = null;
    if (invite) {
      const linesForInviteProgram = flat.filter((f) => f.program_id === invite!.program_id);
      const distinctChildren = new Set(linesForInviteProgram.map((f) => f.child_index));
      if (distinctChildren.size === 1) {
        invitedChildIndex = linesForInviteProgram[0].child_index;
      } else {
        // Either not in the cart, or two children on the same invited class. Both mean the
        // invite cannot be applied safely; fall back to ordinary registration.
        console.warn('[create-registration] waitlist invite does not resolve to a single cart child, ignoring the invite', {
          program_id: invite.program_id, lines: linesForInviteProgram.length, children: distinctChildren.size,
        });
        invite = null;
      }
    }

    // ---------------------------------------------------------------------
    // THE FAMILY'S ACCOUNT, AND THE CHILDREN ALREADY ON IT.
    //
    // The parent is found the SAME way the family dashboard finds it: by calling
    // claim_parent_record AS the signed-in caller. It returns the record already
    // linked to this login, or links the unlinked record carrying this login's
    // email - which is a sign-in link, the only kind allowed (never a link by an
    // email typed into a form). Null means a new family; the record is created
    // below, already linked.
    let accountParentId: string | null = null;
    if (isSignedIn) {
      const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        global: { headers: { Authorization: `Bearer ${bearer}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: claimedParentId, error: claimErr } = await userClient.rpc('claim_parent_record');
      if (claimErr) throw new Error(`parent lookup: ${claimErr.message}`);
      accountParentId = typeof claimedParentId === 'string' ? claimedParentId : null;
    }

    // A GUEST's family record is the one carrying the email they typed - how every
    // checkout found its parent before 2026-12-04. Read only here; the write is
    // further down, after the cart has passed every check. Fails closed: a failed
    // read throws rather than looking like a new family, because a "new family"
    // answer would insert a second parent record for a returning one.
    const guestEmail = String(parent.email ?? '').toLowerCase().trim();
    // CASE IGNORED, oldest first: the same escaped match the checkout's
    // recognition uses (auth-send-magic-link), so an email stored as
    // "Anne@Example.com" is the same family as "anne@example.com" rather than a
    // second parent record. parents_email_key is unique on the RAW email, so
    // more than one row can match; the oldest is the one claim_parent_record
    // would link too.
    let guestParent: { id: string } | null = null;
    if (!isSignedIn) {
      const { data: gp, error: gpErr } = await admin
        .from('parents')
        .select('id')
        .ilike('email', guestEmail.replace(/[\\%_]/g, (c: string) => `\\${c}`))
        .order('created_at', { ascending: true })
        .limit(1);
      if (gpErr) throw new Error(`parent lookup: ${gpErr.message}`);
      guestParent = (gp && gp[0]) ?? null;
    }
    // Does this business already have children for the email a GUEST typed? Only
    // used to refuse "give the other parent a login" below, for a guest who has
    // proved nothing. A child whose only registration is still unpaid does not
    // count: that is this same family's own first try at this checkout. Unknown
    // counts as yes.
    let guestHasFamilyHere = false;
    if (guestParent) {
      const { data: hereRows, error: hereErr } = await admin
        .from('students')
        .select('id, registrations(status)')
        .eq('parent_id', guestParent.id)
        .eq('organization_id', orgId);
      guestHasFamilyHere = !!hereErr || (hereRows || []).some((s) => {
        const regs = (s.registrations ?? []) as Array<{ status: string }>;
        return regs.length === 0 || regs.some((r) => r.status !== 'pending');
      });
    }

    // A WAITLIST INVITE IS FOR THE FAMILY THAT JOINED THE LIST. The token alone
    // used to be enough, so a forwarded invite email let anyone claim the held
    // place - registering another family's child under their own account. Now
    // that the caller is a signed-in family, the invite is honoured only when the
    // invited child belongs to them; otherwise it is ignored and they go through
    // ordinary capacity like anyone else (nothing is spent, the real family's
    // place is untouched). The family who joined signs in with the email they
    // joined with, which claim_parent_record resolves to that same record.
    //
    // A GUEST checkout keeps the pre-2026-12-04 rule, the link alone: a guest has
    // proved nothing about who they are, so there is no family to compare the
    // invite with, and checking the typed email instead would turn away a family
    // who joined the list with one address and pays with another. That is no
    // weaker than before - the guest path is the old checkout - and the invited
    // child's record still takes only the all-or-nothing contacts rule below.
    if (invite && isSignedIn) {
      const { data: invitedKid, error: invitedErr } = await admin
        .from('students')
        .select('parent_id')
        .eq('id', invite.student_id)
        .maybeSingle();
      if (invitedErr) throw new Error(`invited child lookup: ${invitedErr.message}`);
      if (!invitedKid || !accountParentId || invitedKid.parent_id !== accountParentId) {
        console.warn('[create-registration] waitlist invite is not this family\'s, ignoring it', {
          program_id: invite.program_id,
        });
        invite = null;
        invitedChildIndex = null;
      }
    }

    // A child the family picked from "your children" arrives with the id of
    // their stored record. The id is only ever a CLAIM: it is honoured when the
    // record belongs to this signed-in family and this business, and refused
    // otherwise - never quietly swapped for a new record, because a family who
    // picked their child expects that child's record to be the one used. (The
    // one exception is a waitlist invite in the same slot; see savedStudentId.)
    const savedIdByChildIndex = new Map<number, string>();
    // Every cart child has its own slot number. Two sharing one would make the
    // map below keep only one of them while the student loop still wrote both.
    if (new Set(children.map((c: { child_index: unknown }) => c?.child_index)).size !== children.length) {
      return json({ error: 'Something on this page is out of date. Please refresh and try again.' }, 400);
    }
    for (const child of children) {
      const raw = child?.existing_student_id;
      if (raw === undefined || raw === null || raw === '') continue;
      if (typeof raw !== 'string' || !UUID_RE.test(raw)) {
        return json({ error: 'Something on this page is out of date. Please refresh and try again.' }, 400);
      }
      savedIdByChildIndex.set(child.child_index, raw);
    }
    // The invited child's record counts as "picked" for its own slot. Another slot
    // picking that same record is the same child twice. (A different saved child
    // picked in the invited slot itself is overridden by the invite below, because
    // the place being claimed is held for the invited record.)
    if (invite && invitedChildIndex !== null) {
      for (const [idx, id] of savedIdByChildIndex) {
        if (idx !== invitedChildIndex && id === invite.student_id) {
          return json({ error: 'The same child is in your cart twice. Remove one and try again.' }, 400);
        }
      }
    }
    const savedIds = [...savedIdByChildIndex.values()];
    // Children in this cart that belong to the OTHER parent's record.
    const sharedStudentIds = new Set<string>();
    const savedNameById = new Map<string, string>();
    if (savedIds.length) {
      if (new Set(savedIds).size !== savedIds.length) {
        return json({ error: 'The same child is in your cart twice. Remove one and try again.' }, 400);
      }
      if (!accountParentId) {
        return json({ error: 'Something on this page is out of date. Please refresh and try again.' }, 400);
      }
      const { data: savedRows, error: savedErr } = await admin
        .from('students')
        .select('id, parent_id, organization_id, first_name, added_by_guest_checkout')
        .in('id', savedIds);
      if (savedErr) throw new Error(`saved child lookup: ${savedErr.message}`);
      // THE OTHER PARENT (20261210a): a child another parent shared with this
      // login may be registered by them too. Their checkout then follows the
      // MATCHED CHILD rule below (details are added, nothing is erased).
      if ((savedRows || []).some((r) => r.parent_id !== accountParentId)) {
        const { data: shared, error: sharedErr } = await admin
          .from('student_parents')
          .select('student_id')
          .eq('parent_id', accountParentId)
          .in('student_id', savedIds)
          .not('accepted_at', 'is', null)
          .is('removed_at', null);
        if (sharedErr) throw new Error(`shared child lookup: ${sharedErr.message}`);
        for (const r of shared || []) sharedStudentIds.add(r.student_id as string);
      }
      for (const id of savedIds) {
        const s = (savedRows || []).find((r) => r.id === id);
        // added_by_guest_checkout: never offered by the picker (20261204b), so a
        // request naming one is stale or crafted - refused like a stranger's child.
        if (!s || (s.parent_id !== accountParentId && !sharedStudentIds.has(id))
            || s.organization_id !== orgId || s.added_by_guest_checkout) {
          console.warn('[create-registration] BLOCKED: saved child is not this family\'s at this business', { id });
          return json({ error: 'Something on this page is out of date. Please refresh and try again.' }, 400);
        }
        savedNameById.set(id, String(s.first_name ?? '').trim());
      }

      // ALREADY REGISTERED. Now that a returning child keeps one record, a
      // second checkout for the same class (a second tab, the back button after
      // paying) would put two paid rows on one child. Refused here, before
      // anything is written or charged. A confirmed row counts, and so does a
      // bank payment still settling (pending + ach processing), which is money
      // already on its way. An abandoned unpaid row does not: it is exactly
      // what a family retrying should be allowed to replace.
      //
      // Fails closed: if we cannot read their registrations we do not risk the
      // double charge.
      const { data: priorRegs, error: priorErr } = await admin
        .from('registrations')
        .select('student_id, program_id, status, ach_payment_state')
        .in('student_id', savedIds)
        .in('program_id', allProgramIds)
        .is('cancelled_at', null)
        .in('status', ['confirmed', 'pending']);
      if (priorErr) throw new Error(`existing registration lookup: ${priorErr.message}`);
      for (const r of priorRegs || []) {
        const live = r.status === 'confirmed' || (r.status === 'pending' && r.ach_payment_state === 'processing');
        if (!live) continue;
        const inCart = flat.some((f) => savedIdByChildIndex.get(f.child_index) === r.student_id && f.program_id === r.program_id);
        if (!inCart) continue;
        const name = savedNameById.get(r.student_id as string) || 'This child';
        return json({
          error: `${name} is already registered for one of these classes. Remove it from your cart to continue.`,
          already_registered: true,
          program_id: r.program_id,
        }, 409);
      }
    }

    // ---------------------------------------------------------------------
    // MATCHED CHILD (2026-12-04). A SIGNED-IN family who typed a child in by
    // name instead of picking from "your children": if the name matches a child
    // their own record already has at THIS business, it is the same child
    // (find_family_child: the merge tool's own name rule, case and spacing
    // ignored), and that record is reused instead of a second one being made.
    //
    // NEVER FOR A GUEST. A guest has proved only that they know an email, and a
    // classmate's parent or an ex-partner knows the email AND the child's name.
    // Reusing the record for a guest would let them write to the real child's
    // safety record - add a pickup person or guardian, set an emergency contact,
    // put the real parent on do-not-release - and every one of those writes
    // happens before payment, so they would not even have to pay. A guest's
    // child is always a new record, exactly as every checkout made it before
    // this; the merge screen joins it to the real one later, with a person
    // deciding. The emailed code is what earns reuse.
    //
    // A match is still NOT a pick (nobody saw the stored details), so the
    // record only GAINS - see the MATCHED branch in the student loop and the
    // contacts rule.
    //
    // Fails toward a new record, never toward an error: if the lookup cannot run,
    // the child is created fresh, which is exactly what every checkout did before
    // this existed (and the merge screen still catches it). A registration must
    // not fail over a tidiness check.
    const matchedIdByChildIndex = new Map<number, string>();
    if (isSignedIn && accountParentId) {
      // Records already spoken for in this cart: a picked child, or the invited
      // one. A typed slot matching one of those - or matching the same record
      // as an earlier typed slot - is the same child twice, which would put two
      // registrations on one record for the same class. That slot gets a new
      // record instead (the family was shown "already in your cart" on the form).
      const takenIds = new Set<string>(savedIdByChildIndex.values());
      if (invite?.student_id) takenIds.add(invite.student_id);
      for (const child of children) {
        if (savedIdByChildIndex.has(child.child_index)) continue;
        if (invite && child.child_index === invitedChildIndex) continue;
        const typed = child?.student ?? {};
        const { data: hit, error: hitErr } = await admin.rpc('find_family_child', {
          p_parent_id: accountParentId,
          p_org_id: orgId,
          p_first: String(typed.first_name ?? ''),
          p_last: String(typed.last_name ?? ''),
        });
        if (hitErr) {
          console.warn('[create-registration] returning-child lookup failed, making a new record', hitErr.message);
          continue;
        }
        if (typeof hit === 'string' && UUID_RE.test(hit) && !takenIds.has(hit)) {
          matchedIdByChildIndex.set(child.child_index, hit);
          takenIds.add(hit);
        }
      }

      // ALREADY IN THIS CLASS. A matched child with a live registration for a
      // class in this cart is refused with the same message as a PICKED child
      // (above): it is the same child, and a second record would only hide a
      // second paid registration for them. Saying so is fine - matching is for
      // the signed-in family only, and it is their own child. If the read fails,
      // no match is kept (the fall-back is a new record, as before this existed).
      const matchedIds = [...new Set(matchedIdByChildIndex.values())];
      if (matchedIds.length) {
        const { data: mRegs, error: mErr } = await admin
          .from('registrations')
          .select('student_id, program_id, status, ach_payment_state')
          .in('student_id', matchedIds)
          .in('program_id', allProgramIds)
          .is('cancelled_at', null)
          .in('status', ['confirmed', 'pending']);
        if (mErr) {
          console.warn('[create-registration] matched child registration lookup failed, making new records', mErr.message);
          matchedIdByChildIndex.clear();
        } else {
          for (const r of mRegs || []) {
            const live = r.status === 'confirmed' || (r.status === 'pending' && r.ach_payment_state === 'processing');
            if (!live) continue;
            for (const [idx, id] of matchedIdByChildIndex) {
              if (id === r.student_id && flat.some((f) => f.child_index === idx && f.program_id === r.program_id)) {
                // deno-lint-ignore no-explicit-any
                const typed = (children as any[]).find((c: any) => c?.child_index === idx)?.student ?? {};
                const name = String(typed.first_name ?? '').trim() || 'This child';
                return json({
                  error: `${name} is already registered for one of these classes. Remove it from your cart to continue.`,
                  already_registered: true,
                  program_id: r.program_id,
                }, 409);
              }
            }
          }
        }
      }
    }

    // A typed-in name can match a SHARED child too (find_family_child covers
    // them). Find out which, then refuse what the other parent may not do: the
    // do-not-release list is between the child's first parent and the business.
    // Said out loud, never dropped in silence - it is a safety answer. The same
    // refusal covers a pickup person who is on that list, worded so it does not
    // reveal the list. All of it before anything is written.
    if (isSignedIn && accountParentId) {
      const matchedNow = [...new Set(matchedIdByChildIndex.values())];
      if (matchedNow.length) {
        const { data: owners, error: ownErr } = await admin
          .from('students').select('id, parent_id').in('id', matchedNow);
        if (ownErr) throw new Error(`matched child owner lookup: ${ownErr.message}`);
        for (const o of owners || []) {
          if (o.parent_id !== accountParentId) sharedStudentIds.add(o.id as string);
        }
      }
      for (const child of children) {
        const id = savedIdByChildIndex.get(child.child_index) ?? matchedIdByChildIndex.get(child.child_index);
        if (!id || !sharedStudentIds.has(id)) continue;
        const named = (l: unknown) => (Array.isArray(l) ? l : [])
          .filter((p: { first_name?: string; last_name?: string }) => `${p?.first_name ?? ''}${p?.last_name ?? ''}`.trim());
        if (named(child.do_not_release).length) {
          return json({ error: `Please contact ${org.name} to change who we should not release this child to. Remove those names here to continue.` }, 400);
        }
        const pickups = named(child.authorized_pickup);
        if (pickups.length) {
          const { data: dnr, error: dnrErr } = await admin
            .from('student_contacts').select('first_name, last_name')
            .eq('student_id', id).eq('role', 'do_not_release');
          if (dnrErr) throw new Error(`shared child contacts: ${dnrErr.message}`);
          const key = (p: { first_name?: string | null; last_name?: string | null }) =>
            `${p?.first_name ?? ''} ${p?.last_name ?? ''}`.toLowerCase().replace(/\s+/g, ' ').trim();
          const blocked = new Set((dnr || []).map(key));
          if (pickups.some((p) => blocked.has(key(p)))) {
            return json({ error: `One of the pickup people can't be added here. Please contact ${org.name} about pickup.` }, 400);
          }
        }
      }
    }

    const { data: seatRows, error: seatErr } = await admin.rpc('program_seat_counts', {
      p_program_ids: allProgramIds,
    });
    // THE GATE FAILS CLOSED. If we cannot count seats, we do NOT let checkout through.
    //
    // This changed from fail-open after the 2026-08-20 review. The earlier version skipped
    // the check on an RPC error, reasoning it was "the status quo". It is not, any more: a
    // waitlist row now HOLDS a seat (registration_holds_seat), so a checkout that proceeds
    // uncounted can hand a walk-up the exact place we have promised a waiting family and
    // emailed them a link to claim - the single harm this whole branch exists to prevent.
    //
    // Every registration and ticketing platform refuses rather than oversells when it
    // cannot verify availability, and the standing rule here is to ship the side that fails
    // safe. So on a seat-count failure we return the ordinary try-again message - NOT a raw
    // 500, and NOT "the class is full" (it may not be). This sits ABOVE every parent and
    // student write, so returning here leaves nothing to unwind and charges nobody.
    //
    // The failure this guards against is a transient RPC error or a deploy that shipped this
    // function before its migration. Deploy order is still migration-first; this is the
    // seatbelt for the moment it is not, and the cost of the seatbelt is a family seeing
    // "try again in a moment" for a few seconds, which is recoverable. An oversold promised
    // seat is not.
    if (seatErr) {
      console.error('[create-registration] capacity count unavailable, refusing checkout (fail-closed)', seatErr.message);
      return json({
        error: 'We could not confirm a spot just now. Please try again in a moment.',
      }, 503);
    }
    const seatsById = new Map(
      ((seatRows || []) as Array<{ program_id: string; max_capacity: number | null; seats_taken: number }>)
        .map((s) => [s.program_id, s]),
    );
    const atCapacity = allProgramIds.filter((id) => {
      const s = seatsById.get(id);
      // No row back for a program we asked about is a program we cannot prove has
      // room - refuse rather than quietly admit. Consistent with the fail-closed rule
      // above: an unverifiable seat is treated as unavailable, never as free.
      if (!s) return true;
      if (s.max_capacity === null || Number(s.max_capacity) <= 0) return false;
      // The one held seat, credited only to its own program. `invite` is non-null only
      // after it resolved to exactly one cart child above, so this needs no second guard.
      const heldByInvite = invite && invite.program_id === id ? 1 : 0;
      return (Number(s.seats_taken) - heldByInvite) + (requestedPerProgram.get(id) ?? 0) > Number(s.max_capacity);
    });
    if (atCapacity.length) {
      console.warn(
        '[create-registration] BLOCKED: at capacity',
        atCapacity.map((id) => {
          const s = seatsById.get(id);
          return `${id} taken=${s?.seats_taken ?? '?'} cap=${s?.max_capacity ?? '?'} wanted=${requestedPerProgram.get(id) ?? 0}`;
        }),
      );
      return json(
        {
          // "is full", NOT "just filled up". This branch fires for a class that has
          // been full for weeks as well as for one that filled during checkout, and
          // until chunk 1 lands nothing on the catalog marks a class as full, so the
          // long-full case is the COMMON one. "Just filled up" told those families
          // they were seconds late when the class was never available to them.
          // Approved by Jessica 2026-08-19.
          error: 'That class is full. Refresh the page to see what is still open.',
          capacity_error: true,
          full_program_ids: atCapacity,
        },
        409,
      );
    }

    // --- The parent record ---
    // A GUEST: the record for the typed email, untouched, or a new unlinked one.
    // SIGNED IN: accountParentId was resolved above by claim_parent_record, as
    // the caller, so updating the name and phone is the family editing THEIR OWN
    // record.
    let parentId: string;
    if (!isSignedIn && guestParent) {
      // A GUEST WHOSE EMAIL WE KNOW: the record is used AS IT STANDS, nothing on
      // it is written. Before 2026-12-04 a guest checkout overwrote the name and
      // phone for whatever email was typed, so anyone who knew a parent's email
      // could rename them or put their own number on file. Even "fill a blank"
      // is not safe (a stranger's phone in a blank phone field is still their
      // phone on file). A guest has proved nothing; the family edits their record
      // by signing in.
      parentId = guestParent.id;
    } else if (!isSignedIn) {
      // A NEW GUEST FAMILY: the record is created as every checkout always made
      // it, unlinked; it links to a login when they first sign in.
      const { data: newGuest, error: ngErr } = await admin
        .from('parents')
        .insert({
          first_name: parent.first_name,
          last_name: parent.last_name,
          email: guestEmail,
          phone: parent.phone,
        })
        .select('id')
        .single();
      if (ngErr) throw new Error(`parent insert: ${ngErr.message}`);
      parentId = newGuest!.id;
    } else if (accountParentId) {
      parentId = accountParentId;
      const { error: pUpdErr } = await admin
        .from('parents')
        .update({
          first_name: parent.first_name,
          last_name: parent.last_name,
          phone: parent.phone,
        })
        .eq('id', parentId);
      if (pUpdErr) throw new Error(`parent update: ${pUpdErr.message}`);
    } else {
      // A new family. Created already linked to the login that just proved the
      // inbox, with the token's email - never the form's.
      const { data: newParent, error: pErr } = await admin
        .from('parents')
        .insert({
          first_name: parent.first_name,
          last_name: parent.last_name,
          email: verifiedEmail,
          phone: parent.phone,
          auth_id: authUser.id,
        })
        .select('id')
        .single();
      if (pErr) {
        console.error('[create-registration] parent insert failed', pErr.code, pErr.message);
        // Anything other than a uniqueness clash is an ordinary failure: retry.
        if (pErr.code !== '23505') throw new Error('parent insert failed');
        // A uniqueness clash: a record with this email that is already linked to a
        // different login (claim_parent_record only links unlinked records). That
        // needs a person, not a retry.
        return json({
          error: 'We found a record with this email that we could not match to your sign-in. Please contact us and we will sort it out.',
        }, 409);
      }
      parentId = newParent!.id;
    }

    // --- Link parent to this organization (so org admins can see them) ---
    const { data: existingRel } = await admin
      .from('parent_org_relationships')
      .select('id')
      .eq('parent_id', parentId)
      .eq('organization_id', orgId)
      .maybeSingle();

    if (!existingRel) {
      await admin.from('parent_org_relationships').insert({
        parent_id: parentId,
        organization_id: orgId,
        how_heard: children[0]?.student?.how_heard || null,
      });
    }

    // --- Server-authoritative pricing (chunk 6) ---
    // The browser's pricing_snapshot is display-only. Recompute the real price
    // from the DB so the registration rows, the Stripe charge, and the platform
    // fee all agree, and a tampered client total can never underpay. A promo that
    // went invalid between display and submit fails the whole registration — we
    // never silently charge full price.
    // Year-bundle legs are priced from THIS business's vip_offering.price_cents,
    // split by vipLegPriceCents(). It used to be a hardcoded 24000 for every
    // business - J2S's $720 / 3 - which the bundle check above now makes
    // impossible to reach for a business that never set a bundle price.

    // The cart was flattened and validated at the top of this handler, before
    // any write — see the block above the parent upsert. `flat` is in scope
    // here. (`byId` is deliberately not reused: it holds only the columns the
    // validation needed, and no prices. Widening that select and dropping the second query
    // is a real simplification, but it is a separate change from this one.)

    // Real prices for non-VIP programs, scoped to this org (reject a program that
    // isn't in this org so a client can't inject a foreign/fake price).
    const nonVipIds = [...new Set(flat.filter((f) => !f.is_vip).map((f) => f.program_id))];
    const priceById = new Map<string, { id: string; price_cents: number; early_bird_price_cents: number | null; early_bird_deadline: string | null; discounts_wait_through?: string | null; sessions_total?: number; sessions_left?: number }>();
    if (nonVipIds.length) {
      const { data: progRows, error: progErr } = await admin
        .from('programs')
        // discounts_wait_through (20261201a): a scheduled camp takes no sibling
        // discount or code through that day. The column must exist on an
        // environment before this function is deployed there.
        .select('id, organization_id, price_cents, early_bird_price_cents, early_bird_deadline, discounts_wait_through')
        .in('id', nonVipIds);
      if (progErr) throw new Error(`price lookup: ${progErr.message}`);
      for (const pr of progRows || []) {
        if (pr.organization_id !== orgId) return json({ error: 'A program in your cart is not available.' }, 400);
        // Session counts only exist for weekly classes (camps were skipped when
        // they were counted), and year-bundle legs never come through here, so
        // only a single weekly class that has started is ever prorated.
        priceById.set(pr.id, { ...pr, ...(sessionsById.get(pr.id) ?? {}) });
      }
      for (const id of nonVipIds) {
        if (!priceById.has(id)) return json({ error: 'A program in your cart could not be found.' }, 400);
      }
    }

    // A Stay All Day leg's price: the pair's current step from ITS schedule,
    // split across the two camps in proportion to what each costs alone today
    // (stayAllDayLegPrices). Sibling discount only at the schedule's full price;
    // never a code. Called only after orgTimeZone is set below.
    const sadLegPrice = (f: FlatLine) => {
      const now = new Date();
      const step = scheduleStepNow(sadStepsByPair.get(f.sad_pair_id!)!, now, orgTimeZone);
      const legs = sadLegs.get(f.sad_item!)!;
      const alone = (id: string) => basePriceForProgram(priceById.get(id)!, now, orgTimeZone);
      const [am, pm] = stayAllDayLegPrices(step.price_cents, alone(legs[0].program_id), alone(legs[1].program_id));
      return { price_cents: f.sad_leg === 0 ? am : pm, sibling_allowed: step.at_full_price };
    };
    const toLineInputs = () => flat.map((f) => {
      const vipLeg = f.is_vip ? vipLegPriceCents(vipPriceCents, f.vip_leg ?? 0) : undefined;
      return {
        ...(f.sad_item !== undefined ? { stay_all_day: sadLegPrice(f) } : {}),
        program: f.is_vip
          ? { id: f.program_id, price_cents: vipLeg!, early_bird_price_cents: null, early_bird_deadline: null }
          : priceById.get(f.program_id)!,
        // priceCart gives the sibling discount to child_index > 0, so it is
        // handed the RANK among registering children, not the browser's slot.
        child_index: siblingRank.get(f.child_index) ?? 0,
        is_vip: f.is_vip,
        vip_price_cents: vipLeg,
      };
    });

    // Org sibling-discount config (null = off).
    const { data: orgCfg } = await admin
      .from('organizations').select('sibling_discount_pct, timezone').eq('id', orgId).single();
    const siblingPct = orgCfg?.sibling_discount_pct ?? null;
    // The business's own timezone decides whether the early-bird deadline has
    // passed. Without it the gate falls back to UTC, which ends a Pacific
    // business's early bird at 4pm on the deadline day — so a parent buying that
    // evening is charged the standard price while the catalog still shows the
    // discount. Falls back to UTC only if the column is empty, which no live
    // organisation is.
    const orgTimeZone = orgCfg?.timezone || 'UTC';

    // Validate + load the promo (if one was entered).
    let validatedPromo: Parameters<typeof priceCart>[1]['validatedPromo'] = null;
    if (promo_code) {
      const { data: codeRow } = await admin
        .from('promo_codes').select('*')
        .eq('organization_id', orgId)
        .eq('code', String(promo_code).trim().toUpperCase())
        .eq('active', true)
        .maybeSingle();
      const codeId = codeRow?.id ?? '00000000-0000-0000-0000-000000000000';
      const [{ count: totalRedemptions }, { count: familyRedemptions }] = await Promise.all([
        admin.from('promo_redemptions').select('*', { count: 'exact', head: true }).eq('promo_code_id', codeId),
        admin.from('promo_redemptions').select('*', { count: 'exact', head: true }).eq('promo_code_id', codeId).eq('parent_id', parentId),
      ]);
      const preview = priceCart(toLineInputs(), { siblingPct, validatedPromo: null, timeZone: orgTimeZone });
      // Only lines allowed a code count toward it (a scheduled camp on an early
      // step is not). If none are, say so rather than accept a code worth $0.
      const lineInputs = toLineInputs();
      // Stay All Day never takes a code: it is the discount.
      const allowedIdx = lineInputs
        .map((li, i) => (!li.stay_all_day && (li.is_vip || discountsAllowedFor(li.program, new Date(), orgTimeZone)) ? i : -1))
        .filter((i) => i >= 0);
      // Money, not lines: a $0 class is "allowed" but a code on it is worth
      // nothing, and a redemption would still use up a per-family slot.
      const allowedCents = allowedIdx.reduce(
        (s, i) => s + preview.lines[i].base_cents - preview.lines[i].sibling_discount_cents, 0);
      // Only when an early-step camp is what is in the way: a cart of a free
      // class alone keeps exactly the behaviour it had before.
      // Which sentence: if every line refusing the code is Stay All Day, say so;
      // otherwise it is an early-step camp. Same choice as pricing.js
      // promoProblemFor, so the server never contradicts the review screen.
      const blockedIdx = lineInputs.map((_, i) => i).filter((i) => !allowedIdx.includes(i));
      const EARLY_STEP_MSG = blockedIdx.length > 0 && blockedIdx.every((i) => lineInputs[i].stay_all_day)
        ? "Codes don't apply to Stay All Day. It's already a discount."
        : 'Codes start when early-bird pricing ends. Your early-bird price is already your discount.';
      if (codeRow && allowedIdx.length < lineInputs.length && allowedCents <= 0) {
        return json({ error: EARLY_STEP_MSG, promo_error: true }, 400);
      }
      // A code scoped only to programs that are in the cart but on an early
      // step: same sentence the review screen gives (pricing.js promoProblemFor),
      // not "doesn't apply to anything in your cart".
      const scope = codeRow?.scope_program_ids ?? [];
      if (codeRow && scope.length
          && !allowedIdx.some((i) => scope.includes(flat[i].program_id))
          && flat.some((f) => scope.includes(f.program_id))) {
        return json({ error: EARLY_STEP_MSG, promo_error: true }, 400);
      }
      const v = validatePromo(codeRow, {
        orgId,
        lineProgramIds: allowedIdx.map((i) => flat[i].program_id),
        afterSiblingSubtotalCents: allowedCents,
        totalRedemptions: totalRedemptions ?? 0,
        familyRedemptions: familyRedemptions ?? 0,
      });
      if (!v.valid) return json({ error: v.message || 'That promo code is not valid.', promo_error: true }, 400);
      validatedPromo = codeRow;
    }

    const priced = priceCart(toLineInputs(), { siblingPct, validatedPromo, timeZone: orgTimeZone });

    // CAMP ADD-ONS go on AFTER every discount: no early bird, sibling or code
    // ever touches them (Summer 2027 Camp Model). The line's amount_cents -
    // what the registration row stores, Stripe charges and every money reader
    // sums - includes them; registration_addons records which part they are,
    // so one can be refunded on its own if it doesn't run. TWIN: pricing.js
    // calculateCart, so the review screen shows the same total.
    let addonTotalCents = 0;
    priced.lines.forEach((pl, i) => {
      const cents = (addonsByLine.get(i) ?? []).reduce((s, a) => s + a.price_cents, 0);
      if (!cents) return;
      pl.amount_cents += cents;
      addonTotalCents += cents;
    });
    priced.total_cents += addonTotalCents;

    // --- For each child: upsert student, then one registration per cart item ---
    const registrationIds: string[] = [];
    const studentIdByChildIndex = new Map<number, string>();
    // Authoritative per-line amounts, consumed in insert order; and the
    // checkout-ready lines returned for create-checkout.
    let priceIdx = 0;
    const returnLines: Array<Record<string, unknown>> = [];

    for (const child of children) {
      const student = child.student;
      if (!student?.first_name || !student?.last_name) {
        throw new Error(`child ${child.child_index}: missing student name`);
      }

      // Parse grade: 'K' handled as 0 in frontend, string ints otherwise.
      let gradeVal: number | null = null;
      if (student.grade !== '' && student.grade != null) {
        gradeVal = parseInt(student.grade, 10);
        if (isNaN(gradeVal)) gradeVal = null;
      }

      // THE INVITED CHILD ALREADY EXISTS. Attach the registration to them, and touch
      // NOTHING ELSE on their record.
      //
      // They were written into `students` when the family joined the waiting list, and
      // their waitlist registration points at that row. Inserting again here gave one human
      // two student rows - two roster lines, split attendance, and
      // uniq_registrations_waitlist_student blind to the fact that they are the same child.
      // So for the invited child we REUSE that row rather than making a second one.
      //
      // WHAT THE REUSE PATH DELIBERATELY DOES NOT DO: update the student, or replace their
      // contacts. This endpoint is public (verify_jwt = false) and anonymous, and an
      // accepted invite can point at a child who is already enrolled elsewhere -
      // join-waitlist reuses a family's same-named child, so that students row may carry a
      // live allergy, medical notes and a do-not-release list. An UPDATE built from this
      // checkout form would set every field the form did not collect to null, and the guest
      // wizard collects almost none of them (there is no field for
      // special_needs_accommodations at all), so it would silently ERASE child-safety data.
      // A blind delete-and-reinsert of student_contacts would wipe a custody
      // do-not-release row the instant a family filled in only a second guardian. On an
      // anonymous write the safe rule is: attach the registration and leave the child's
      // record exactly as it stands. Ignoring a newly typed allergy is recoverable; erasing
      // a stored one is not. Care-data edits belong on an authenticated operator or parent
      // surface, never on this path. (`invite` is non-null only after resolving to exactly
      // one cart child above, so this cannot fire for a sibling or a stranger's child.)
      const reuseStudentId = invite && child.child_index === invitedChildIndex
        ? invite.student_id
        : null;
      // A child the signed-in family picked from their own children, already
      // proven theirs (and this business's) above. The invite keeps precedence:
      // the seat being claimed is held for the invited record, so a different
      // saved child picked in that same slot is not used - logged, because the
      // family did pick someone.
      const pickedForSlot = savedIdByChildIndex.get(child.child_index) ?? null;
      if (reuseStudentId && pickedForSlot && pickedForSlot !== reuseStudentId) {
        console.warn('[create-registration] invite overrides the saved child picked in the same slot', {
          invited: reuseStudentId, picked: pickedForSlot,
        });
      }
      // A picked child who is the OTHER parent's record follows the matched rule.
      const pickedIsShared = !!pickedForSlot && sharedStudentIds.has(pickedForSlot);
      const savedStudentId = reuseStudentId || pickedIsShared ? null : pickedForSlot;
      // Typed in by name and matched to this family's child (MATCHED CHILD above).
      const matchedStudentId = reuseStudentId || savedStudentId
        ? null
        : pickedIsShared
        ? pickedForSlot
        : matchedIdByChildIndex.get(child.child_index) ?? null;

      let studentId: string;
      // Did this order change how a child already on file leaves, or who may
      // collect them? Their other parent is told (below).
      let pickupChanged = false;
      const wayHome = (s: Record<string, unknown>) =>
        JSON.stringify([s.dismissal_method || null, s.aftercare_provider || null]);
      if (matchedStudentId) {
        // SIGNED IN ONLY (see MATCHED CHILD above: a guest never gets here). The
        // family typed the name rather than picking it, so they never had the
        // saved answers in front of them, and nothing is ERASED by what they
        // left blank:
        //   * grade and homeroom are THIS YEAR's answers, and change every year -
        //     the typed answer replaces the old one;
        //   * allergies, medical notes and accommodations are ADDED to, never
        //     replaced: a new note goes after the stored one ("peanuts; bees"),
        //     the same "; " the merge screen uses, so nothing about the child's
        //     safety is ever lost;
        //   * birthday, emergency contact and how they go home: what they typed
        //     replaces what is stored (theirs to change); a blank changes nothing.
        const { data: onRec, error: onRecErr } = await admin
          .from('students')
          .select(`homeroom_teacher, birthdate, allergies, medical_notes, special_needs_accommodations,
            emergency_contact_name, emergency_contact_phone, dismissal_method, aftercare_provider`)
          .eq('id', matchedStudentId)
          // Proven this family's above: theirs, or shared with them (whose
          // record carries the other parent's id, so not filtered on ours).
          .eq('organization_id', orgId)
          .maybeSingle();
        if (onRecErr) throw new Error(`returning child read: ${onRecErr.message}`);
        // Matched moments ago under this same family; gone now only if it was
        // merged away in between. Fail the request - the retry makes a fresh match.
        if (!onRec) throw new Error('returning child record changed during checkout');

        const typedText = (key: string): string => {
          const v = (student as Record<string, unknown>)[key];
          return typeof v === 'string' ? v.trim() : '';
        };
        const stored = (key: string): string => String((onRec as Record<string, unknown>)[key] ?? '').trim();
        const patch: Record<string, unknown> = {};
        if (gradeVal !== null) patch.grade = gradeVal;
        if (typedText('homeroom_teacher')) patch.homeroom_teacher = typedText('homeroom_teacher');
        for (const key of ['allergies', 'medical_notes', 'special_needs_accommodations']) {
          const added = typedText(key);
          const had = stored(key);
          if (!added) continue;
          if (!had) patch[key] = added;
          else if (!had.toLowerCase().includes(added.toLowerCase())) patch[key] = `${had}; ${added}`;
        }
        for (const key of ['birthdate', 'emergency_contact_name', 'emergency_contact_phone']) {
          const v = typedText(key);
          // The other parent fills in a blank; they don't replace what the
          // child's first parent put on file.
          // The emergency contact's name and phone are one person, kept as a pair.
          const kept = key === 'birthdate' ? stored(key)
            : stored('emergency_contact_name') || stored('emergency_contact_phone');
          if (v && !(sharedStudentIds.has(matchedStudentId) && kept)) patch[key] = v;
        }
        // How they go home, and the aftercare program with it, move TOGETHER so
        // ('aftercare', NULL) can never be left behind.
        const rawDismissalM: unknown = student.dismissal_method;
        const dismissalM = typeof rawDismissalM === 'string' ? rawDismissalM.trim() : '';
        if (dismissalM) {
          patch.dismissal_method = dismissalM;
          patch.aftercare_provider = dismissalM === 'aftercare'
            ? (String(student.aftercare_provider ?? '').trim().slice(0, 120) || null)
            : null;
          pickupChanged = wayHome(patch) !== wayHome(onRec);
        }
        if (Object.keys(patch).length) {
          const { error: mUpErr } = await admin
            .from('students')
            .update(patch)
            .eq('id', matchedStudentId)
            .eq('organization_id', orgId);
          if (mUpErr) throw new Error(`returning child update: ${mUpErr.message}`);
        }
        console.log('[create-registration] reused the returning child\'s record', {
          student_id: matchedStudentId, child_index: child.child_index,
        });
        studentId = matchedStudentId;
      } else if (savedStudentId) {
        // THE FAMILY UPDATING THEIR OWN CHILD. Unlike the invite path above, this
        // request is signed in as the child's parent, so what they typed is theirs
        // to save: the form showed them their saved details and they confirmed or
        // changed them.
        //
        // A BLANK NEVER ERASES. Only a field with something in it is written. The
        // form always carries every key (even for a question this business does
        // not ask, like homeroom, or a field it never collects), so "write what was
        // sent" would turn every unasked or untouched field into a NULL over the
        // stored answer - and an allergy that silently disappears is the worst
        // outcome on this path. A family removing something does it on the family
        // page, where the whole record is in front of them. Grade is always this
        // year's answer (the form requires it).
        const patch: Record<string, unknown> = {};
        for (const key of [
          'first_name', 'last_name', 'homeroom_teacher', 'birthdate', 'allergies', 'medical_notes',
          'emergency_contact_name', 'emergency_contact_phone',
        ]) {
          const value = (student as Record<string, unknown>)[key];
          if (typeof value === 'string' && value.trim()) patch[key] = value.trim();
        }
        if (gradeVal !== null) patch.grade = gradeVal;
        // The dismissal answer and its aftercare program move TOGETHER, so a
        // request can never leave ('aftercare', NULL) behind - the state the guard
        // at the top of this handler exists to refuse.
        // (Read through a local on purpose: src/lib/dismissal.test.mjs pins the
        // aftercare literal by matching the first strict comparison of the
        // student's dismissal answer against a quoted value in this file.)
        const rawDismissal: unknown = student.dismissal_method;
        const dismissal = typeof rawDismissal === 'string' ? rawDismissal.trim() : '';
        if (dismissal) {
          patch.dismissal_method = dismissal;
          patch.aftercare_provider = dismissal === 'aftercare'
            ? (String(student.aftercare_provider ?? '').trim().slice(0, 120) || null)
            : null;
          // Only to tell the other parent: unknown counts as changed.
          const { data: before } = await admin.from('students')
            .select('dismissal_method, aftercare_provider').eq('id', savedStudentId).maybeSingle();
          pickupChanged = !before || wayHome(patch) !== wayHome(before);
        }
        if (Object.keys(patch).length) {
          const { error: upErr } = await admin
            .from('students')
            .update(patch)
            .eq('id', savedStudentId)
            .eq('parent_id', parentId);
          if (upErr) throw new Error(`saved child update: ${upErr.message}`);
        }
        studentId = savedStudentId;
      } else if (reuseStudentId) {
        // Confirm the row exists; do NOT write to it. Matched on id alone: the pairing was
        // established by waitlist_invite_lookup, which is SECURITY DEFINER and (since
        // 20260819v) joins the student on r.organization_id, and `invite` was checked
        // against orgId above. An `.eq('organization_id', orgId)` here would only add a 500
        // on the money path, because students.organization_id is nullable.
        const { data: existing, error: exErr } = await admin
          .from('students')
          .select('id')
          .eq('id', reuseStudentId)
          .maybeSingle();
        if (exErr) throw new Error(`invited student lookup: ${exErr.message}`);
        if (!existing) throw new Error('the invited child could not be found');
        studentId = existing.id;
        console.log('[create-registration] attaching the registration to the child who was waiting', {
          student_id: studentId, child_index: child.child_index,
        });
      } else {
        const { data: newStudent, error: sErr } = await admin
          .from('students')
          .insert({
            parent_id: parentId,
            organization_id: orgId,
            // A GUEST'S CHILD FILED UNDER A FAMILY RECORD THAT ALREADY EXISTED is
            // marked, so it is never matched or offered as "your child" later: the
            // guest may not be that family (20261204b). A new guest family's own
            // record, made in this request, and every signed-in checkout: false.
            added_by_guest_checkout: !isSignedIn && !!guestParent,
            // NOTE: `students` has no `school_id` column (the location link would be
            // `program_location_id`), and the client never sends `child.school_id`,
            // so this key was always undefined and dropped before the insert — dead.
            // The child's school/area is derived authoritatively from the program the
            // family registered for (see auto_add_registrant_to_marketing_list).
            first_name: student.first_name,
            last_name: student.last_name,
            grade: gradeVal,
            homeroom_teacher: student.homeroom_teacher || null,
            birthdate: student.birthdate || null,
            allergies: student.allergies || null,
            medical_notes: student.medical_notes || null,
            special_needs_accommodations: student.special_needs_accommodations || null,
            emergency_contact_name: student.emergency_contact_name || null,
            emergency_contact_phone: student.emergency_contact_phone || null,
            // customizable-registration: how the child leaves (null when the org
            // hasn't enabled that question)
            dismissal_method: student.dismissal_method || null,
            // WHO, when the answer is aftercare. String(...) before trim, NOT `?.trim()`:
            // the body is client-supplied JSON, and a number/boolean/object here would
            // resolve `.trim` to undefined and throw mid-checkout. `x || null` everywhere
            // else keeps the same shape.
            aftercare_provider: student.dismissal_method === 'aftercare'
              ? (String(student.aftercare_provider ?? '').trim().slice(0, 120) || null)
              : null,
          })
          .select('id')
          .single();
        if (sErr) throw new Error(`student insert: ${sErr.message}`);
        studentId = newStudent!.id;
      }
      studentIdByChildIndex.set(child.child_index, studentId);

      // --- Customizable registration: structured people → student_contacts ---
      // Written BEFORE checkout, so a failure here fails the registration with no charge
      // (never a paid enrollment missing its pickup/release data).
      //
      // The pickup, do-not-release and guardian2 people the family entered on THIS form.
      const contactRows: any[] = [];
      const g2 = parent?.guardian2;
      // Not on a child the OTHER parent owns: who else is a guardian is the first
      // parent's to say (the same line the family page draws).
      if (g2 && (g2.first_name || '').trim() && !sharedStudentIds.has(studentId)) {
        contactRows.push({
          student_id: studentId, organization_id: orgId, role: 'guardian',
          first_name: g2.first_name.trim(), last_name: (g2.last_name || '').trim() || null,
          phone: (g2.phone || '').trim() || null, email: (g2.email || '').trim() || null,
          sort_order: 0,
        });
      }
      (child.authorized_pickup || []).forEach((p: any, i: number) => {
        if ((p?.first_name || '').trim()) {
          contactRows.push({
            student_id: studentId, organization_id: orgId, role: 'authorized_pickup',
            first_name: p.first_name.trim(), last_name: (p.last_name || '').trim() || null,
            phone: (p.phone || '').trim() || null, sort_order: i,
          });
        }
      });
      (child.do_not_release || []).forEach((p: any, i: number) => {
        if ((p?.first_name || '').trim()) {
          contactRows.push({
            student_id: studentId, organization_id: orgId, role: 'do_not_release',
            first_name: p.first_name.trim(), last_name: (p.last_name || '').trim() || null,
            sort_order: i,
          });
        }
      });
      if (contactRows.length) {
        // A REUSED (invited) child needs these written too - the earlier version skipped
        // the write entirely for reused children to avoid wiping a stored list, but a
        // waitlist-origin child has NO stored list: join-waitlist writes zero
        // student_contacts. So skipping discarded the custody/pickup people the family
        // entered on the accept form - the mirror image of the wipe it was avoiding, and
        // worse, because a dropped do-not-release person is a safety fact.
        //
        // So: for a fresh student the list is purely additive (they have none yet). For a
        // reused student we insert ONLY when they currently have none, which covers the
        // waitlist case and still refuses to clobber a list some future reuse path might
        // have populated. Never a blind delete-then-insert on a public endpoint.
        //
        // A SAVED child (picked by the signed-in family) follows the same rule, but
        // decided PER LIST (pickup, do-not-release, guardian). A list already on file
        // is managed on the family page, where it is shown and edited as one
        // (StudentCare); checkout shows it and does not offer to edit it, so anything
        // sent for that list is ignored rather than stacked on it. A list with nobody
        // on file takes what the family typed - so a required pickup person, or a
        // second guardian, entered for a saved child whose record has only some
        // other list is kept, not dropped.
        //
        // The INVITED child keeps the old ALL-OR-NOTHING rule, deliberately. An
        // invite is not tied to the signed-in family (a waitlist link can be
        // forwarded), and that child may already have a custody do-not-release list
        // from another enrollment - so anything on file means nothing is added, and
        // a stranger holding the link cannot add a pickup person to a real child.
        // The per-list rule is only for a SAVED child, proven to be this login's.
        let rowsToWrite = contactRows;
        if (reuseStudentId) {
          const { count, error: cntErr } = await admin
            .from('student_contacts')
            .select('id', { count: 'exact', head: true })
            .eq('student_id', studentId);
          if (cntErr) throw new Error(`student_contacts precheck: ${cntErr.message}`);
          if ((count ?? 0) > 0) {
            rowsToWrite = [];
            console.warn('[create-registration] invited child already has contacts, leaving them untouched', {
              student_id: studentId,
            });
          }
        } else if (savedStudentId) {
          const { data: onFile, error: onFileErr } = await admin
            .from('student_contacts')
            .select('role')
            .eq('student_id', studentId);
          if (onFileErr) throw new Error(`student_contacts precheck: ${onFileErr.message}`);
          const rolesOnFile = new Set((onFile || []).map((r: { role: string }) => r.role));
          rowsToWrite = contactRows.filter((r) => !rolesOnFile.has(r.role));
          if (rowsToWrite.length < contactRows.length) {
            console.warn('[create-registration] reused child already has some of these lists, leaving those untouched', {
              student_id: studentId, roles_on_file: [...rolesOnFile],
            });
          }
        } else if (matchedStudentId) {
          // A MATCHED child (signed in; typed in, not picked, so the family never
          // saw the lists on file). The same per-list rule as a saved child for
          // pickup and guardian: a list already on file is left exactly as it is
          // (it is edited, whole, on the family page). A list with nobody on it
          // takes what was typed.
          //
          // DO-NOT-RELEASE IS THE EXCEPTION: a name the parent typed is added even
          // when the list already has others, because dropping it in silence would
          // hand the child to someone their own parent just said not to. A name
          // already on it (first + last, case and spacing ignored) is not added
          // twice. New names sort after the highest sort_order on file.
          const { data: onFile, error: onFileErr } = await admin
            .from('student_contacts')
            .select('role, first_name, last_name, sort_order')
            .eq('student_id', studentId);
          if (onFileErr) throw new Error(`student_contacts precheck: ${onFileErr.message}`);
          const personKey = (f: unknown, l: unknown) =>
            `${String(f ?? '')} ${String(l ?? '')}`.toLowerCase().replace(/\s+/g, ' ').trim();
          const rolesOnFile = new Set((onFile || []).map((r: { role: string }) => r.role));
          const dnrOnFile = new Set((onFile || [])
            .filter((r: { role: string }) => r.role === 'do_not_release')
            .map((r: { first_name: string; last_name: string }) => personKey(r.first_name, r.last_name)));
          const dnrRowsOnFile = (onFile || []).filter((r: { role: string }) => r.role === 'do_not_release');
          const dnrSortBase = dnrRowsOnFile.length
            ? Math.max(...dnrRowsOnFile.map((r: { sort_order: number | null }) => Number(r.sort_order) || 0)) + 1
            : 0;
          rowsToWrite = contactRows.filter((r) => {
            if (r.role !== 'do_not_release') return !rolesOnFile.has(r.role);
            const k = personKey(r.first_name, r.last_name);
            if (dnrOnFile.has(k)) return false;
            dnrOnFile.add(k);
            return true;
          }).map((r) => (r.role === 'do_not_release' && dnrSortBase > 0
            ? { ...r, sort_order: dnrSortBase + r.sort_order }
            : r));
          if (rowsToWrite.length < contactRows.length) {
            console.warn('[create-registration] returning child already has some of these lists, leaving those untouched', {
              student_id: studentId, roles_on_file: [...rolesOnFile],
            });
          }
        }
        if (rowsToWrite.length) {
          const { error: cErr } = await admin.from('student_contacts').insert(rowsToWrite);
          if (cErr) throw new Error(`student_contacts insert: ${cErr.message}`);
        }
        // Somebody new may now collect a child already on file. (A child made in
        // this request has no other parent yet, so this finds nobody to tell.)
        if (rowsToWrite.some((r) => r.role === 'authorized_pickup')) pickupChanged = true;
      }
      // The child's other parent hears about a pickup change made here, exactly as
      // they do for one made on the family page. Never fails a registration.
      if (pickupChanged) {
        try {
          // deno-lint-ignore no-explicit-any
          await sendCareChanged(admin as any, { studentId, byParentId: parentId });
        } catch (e) {
          console.error('[create-registration] pickup email failed:', (e as Error).message);
        }
      }

      // --- Registrations: one per line item for this child ---
      // For VIP: item has vipBundle with fall/winter/spring → create 3 registrations.
      // For standard: one registration per item.
      //
      // THIS child's registration ids, collected as they are inserted. The
      // waiver signatures below attach to exactly these rows. They used to be
      // found by position - "the last N ids, where N is 3 per bundle and 1 per
      // class" - which is only true when every bundle has all three terms. A
      // bundle missing a term inserts 2 rows, the count still said 3, and the
      // slice reached back into the PREVIOUS child's registration: that child's
      // class got a second set of signatures and this child's got one too few.
      const childRegIds: string[] = [];
      for (const item of child.items || []) {
        // Stay All Day: morning then afternoon, the order the flatten pass used
        // (it already refused a malformed item, so both ids are real here).
        const programsToRegister = item.isStayAllDay
          ? [item.stayAllDay?.am, item.stayAllDay?.pm]
          : item.isVip && item.vipBundle
          ? [item.vipBundle.fall, item.vipBundle.winter, item.vipBundle.spring]
          : [item.program];

        for (const prog of programsToRegister) {
          // The SAME skip rule as the pricing pass at the top of the handler,
          // because `priced.lines[priceIdx++]` below pairs each insert with a
          // priced line by position. A looser rule here (it used to be `!prog`
          // alone) lets a line with no id take the next line's price.
          if (!prog || typeof prog.id !== 'string' || !prog.id) continue;

          // Authoritative amount for this line — same order as the pricing pass.
          const fl = flat[priceIdx];
          const pl = priced.lines[priceIdx++];
          if (pl.program_id !== prog.id) throw new Error('registration/price line order mismatch');

          const { data: reg, error: rErr } = await admin
            .from('registrations')
            .insert({
              program_id: prog.id,
              student_id: studentId,
              parent_id: parentId,
              organization_id: orgId,
              status: 'pending',
              payment_method: payment_plan ? 'stripe_installments' : 'stripe',
              payment_status: 'unpaid',
              amount_cents: pl.amount_cents,       // NET, server-computed
              // discount_type CHECK allows: sibling|legacy|vip_returning|vip_new|promo|null.
              // 'vip' is NOT valid (would throw) — VIP carts use 'vip_new'.
              // Same "is this really a bundle" test as the pricing pass, so a
              // line is never labelled vip_new while priced as a single class.
              // Half of a Stay All Day booking (20261202a): its share of the pair
              // price is the discount; rosters badge it from program_pair_id.
              discount_type: fl?.sad_item !== undefined
                ? 'stay_all_day'
                : item.isVip && item.vipBundle
                ? 'vip_new'
                : (validatedPromo && pl.promo_discount_cents > 0)
                ? 'promo'
                : (siblingRank.get(child.child_index) ?? 0) > 0
                ? 'sibling'
                : null,
              discount_cents: pl.discount_cents,   // sibling + promo on this line
              program_pair_id: fl?.sad_pair_id ?? null,
              promo_code_used: validatedPromo ? validatedPromo.code : null,
              how_heard: student.how_heard || null,
              attribution,
              referred_by:
                student.how_heard === 'Other' ? student.how_heard_other : null,
              // customizable-registration: answers to the org's custom questions
              // (keyed by field_key; {} when none)
              custom_field_values: child.custom_answers || {},
              // Photo release: TRUE if J2S waiver was agreed to (handled below after waivers check)
              photo_release_consent: false, // set below based on waiver
              photo_release_consent_at: null,
              program_fit_acknowledged: false, // set below
              program_fit_acknowledged_at: null,
            })
            .select('id')
            .single();
          if (rErr) throw new Error(`registration insert: ${rErr.message}`);
          registrationIds.push(reg!.id);
          childRegIds.push(reg!.id);
          // The add-ons on this line, at the price folded into amount_cents.
          // Status starts 'pending' (the 14-day run check decides). A failure
          // here fails the registration rather than charge for an add-on with
          // no record of it, which could then never be refunded on its own.
          const lineAddons = addonsByLine.get(priceIdx - 1) ?? [];
          if (lineAddons.length) {
            const { error: aErr } = await admin.from('registration_addons').insert(
              lineAddons.map((a) => ({
                organization_id: orgId,
                registration_id: reg!.id,
                camp_addon_id: a.id,
                price_cents: a.price_cents,
              })),
            );
            // 'addon_full': the insert's own locked recount (20261222c) lost a
            // race for the last place. Say so plainly; the unpaid rows already
            // written stop holding anything once their hold lapses.
            if (aErr && (aErr.message ?? '').includes('addon_full')) {
              console.warn('[create-registration] add-on filled during checkout', aErr.message);
              return json({
                error: 'That early drop-off or late pickup week just filled up, so we took it off your order. Please check your total and try again.',
                capacity_error: true, remove_addon_ids: lineAddons.map((a) => a.id),
              }, 409);
            }
            if (aErr) throw new Error(`registration add-on insert: ${aErr.message}`);
          }
          returnLines.push({
            registration_id: reg!.id,
            program_id: prog.id,
            program_name: prog.curriculum,
            school_name: prog.school_name || prog.program_locations?.name || '',
            day_of_week: prog.day_of_week,
            start_time: prog.start_time,
            amount_cents: pl.amount_cents,
            child_label: `Child ${child.child_index + 1}`,
            addons_label: lineAddons.length
              ? lineAddons.map((a) => (a.kind === 'early_dropoff' ? 'Early drop-off' : 'Late pickup')).join(' + ')
              : null,
          });
        }
      }

      // --- The other parent's own login (20261210a) ---
      // Asked for on the form ("Give them their own login?" Yes). Written as a
      // PENDING invite tied to this registration: nothing is emailed, and it
      // opens nothing, until stripe-webhook / create-checkout confirm it.
      //
      // ONLY for the child's own parent, and never when a GUEST typed the email
      // of a family already here. ANY guest's email is unproven - an ex could
      // check out with the other parent's - so a guest's invite is saved with no
      // registration_id, which sendRegisteredInvites never picks up: the parent
      // confirms it signed in, on their dashboard (PendingParentLogin.jsx).
      // Never fails a registration.
      if (g2?.give_login === true && childRegIds.length && (isSignedIn || !guestHasFamilyHere)) {
        try {
          const email = String(g2.email ?? '').trim().toLowerCase();
          const first = String(g2.first_name ?? '').trim();
          const last = String(g2.last_name ?? '').trim();
          const own = String((isSignedIn ? verifiedEmail : guestEmail) ?? '').trim().toLowerCase();
          const { data: kid } = await admin.from('students').select('parent_id').eq('id', studentId).maybeSingle();
          const { data: dnr, error: dnrErr } = await admin.from('student_contacts')
            .select('first_name, last_name, email').eq('student_id', studentId).eq('role', 'do_not_release');
          const key = (f: unknown, l: unknown) => `${String(f ?? '')} ${String(l ?? '')}`.toLowerCase().replace(/\s+/g, ' ').trim();
          const barred = !!dnrErr || (dnr || []).some((d) =>
            key(d.first_name, d.last_name) === key(first, last)
            || String(d.email ?? '').trim().toLowerCase() === email);
          if (barred) console.warn('[create-registration] other parent not invited: do-not-release', { student_id: studentId });
          if (emailIsValid(email) && first && last && email !== own && kid?.parent_id === parentId && !barred) {
            const { data: existing, error: exErr } = await admin.from('student_parents')
              .select('id, sent_at').eq('student_id', studentId).eq('invited_email', email)
              .is('removed_at', null).maybeSingle();
            if (exErr) throw new Error(exErr.message);
            const { error: invErr } = existing
              ? existing.sent_at || !isSignedIn
                ? { error: null } // already invited, or already waiting: nothing to do
                : await admin.from('student_parents')
                  .update({ registration_id: childRegIds[0] }).eq('id', existing.id)
              : await admin.from('student_parents').insert({
                student_id: studentId, organization_id: orgId, invited_email: email,
                invited_first_name: first, invited_last_name: last,
                invited_by_parent_id: parentId, registration_id: isSignedIn ? childRegIds[0] : null,
              });
            if (invErr) throw new Error(invErr.message);
          }
        } catch (e) {
          console.error('[create-registration] other parent invite not saved:', (e as Error).message);
        }
      }

      // --- Waiver signatures ---
      // Load the waivers to know names (for photo release logic) and for the signature text.
      const waiverIds = Object.keys(child.waivers || {}).filter(
        (wid) => child.waivers[wid]?.agreed === true,
      );

      if (waiverIds.length) {
        // Same-org enforcement on every referenced row. waiverIds arrives in
        // the request body and this is a PUBLIC endpoint holding a service-role
        // client, so without the organization_id filter a caller could name
        // another org's waiver id and have that org's text stored as the
        // agreement this family signed. Low value to steal, but the rule in
        // this function is that nothing client-supplied is trusted without
        // being re-scoped server-side, and this line was the exception.
        const { data: waiverRows, error: waiverErr } = await admin
          .from('waivers')
          .select('id, name, content, version')
          .eq('organization_id', orgId)
          .in('id', waiverIds);
        // Fail CLOSED. An unread error here used to become "no waivers", which
        // completed the registration with no signature on file - a family
        // enrolled with nothing recording what they agreed to.
        if (waiverErr) throw new Error(`waiver lookup: ${waiverErr.message}`);

        // Create signature for each agreed waiver on each registration for this
        // child - `childRegIds`, collected in the insert loop above.

        const sigsToInsert: any[] = [];
        const signedFromIp = clientIp(req)?.slice(0, 100) || null;
        const signedFromBrowser = userAgent(req)?.slice(0, 500) || null;
        let photoReleaseTrue = false;
        let programFitTrue = false;
        let programFitText = '';

        for (const w of waiverRows || []) {
          // Photo consent is recorded from whichever document actually carries
          // the photo clause. Two shapes exist and both must keep working:
          //
          //   - the LEGACY bundled agreement, where the photo clause is one
          //     numbered line inside the liability text (J2S signs this today,
          //     91 signatures deep) — matched by name, exactly as before;
          //   - the SEPARATE photo release, which is its own optional document.
          //
          // Dropping the legacy match would silently stop recording consent for
          // J2S; not adding the new one would silently stop recording it for
          // every provider on the split templates. The split also makes the
          // consent meaningful for the first time: a family can decline the
          // photo release and still register, which is impossible while the
          // clause is buried inside an agreement they must accept to enroll.
          const isLegacyBundledWaiver = /waiver.*agreement|j2s.*waiver|waiver.*j2s/i.test(w.name);
          const isPhotoRelease = /photo|media release/i.test(w.name);
          const isProgFit = /program fit|inclusivity/i.test(w.name);

          if (isLegacyBundledWaiver || isPhotoRelease) photoReleaseTrue = true;
          if (isProgFit) {
            programFitTrue = true;
            programFitText = child.waivers[w.id]?.comments || '';
          }

          for (const regId of childRegIds) {
            sigsToInsert.push({
              registration_id: regId,
              waiver_id: w.id,
              parent_id: parentId,
              organization_id: orgId,
              signature_text:
                child.waivers[w.id]?.signature_text ||
                `I agree — ${parent.first_name} ${parent.last_name}`,
              // Snapshot what the family actually READ, with the business name
              // filled in — not the stored template with its {{org}} token. This
              // column is the record of what was agreed to, so it has to match
              // the words on screen, and it must stay fixed even if the operator
              // later renames the business or edits the template.
              waiver_text_snapshot: renderWaiverText(w.content, org.name),
              waiver_version: w.version || 1,
              // Where it was signed from: evidence if the charge is disputed.
              // Null when a header is missing; never a reason to refuse.
              ip_address: signedFromIp,
              user_agent: signedFromBrowser,
            });
          }
        }

        if (sigsToInsert.length) {
          const { error: wsErr } = await admin
            .from('waiver_signatures')
            .insert(sigsToInsert);
          if (wsErr) throw new Error(`waiver signatures: ${wsErr.message}`);
        }

        // Update registrations with consent flags (photo_release, program_fit).
        const now = new Date().toISOString();
        const updatePatch: any = {};
        if (photoReleaseTrue) {
          updatePatch.photo_release_consent = true;
          updatePatch.photo_release_consent_at = now;
        }
        if (programFitTrue) {
          updatePatch.program_fit_acknowledged = true;
          updatePatch.program_fit_acknowledged_at = now;
          if (programFitText) {
            updatePatch.notes = programFitText;
          }
        }
        if (Object.keys(updatePatch).length) {
          await admin
            .from('registrations')
            .update(updatePatch)
            .in('id', childRegIds);
        }
      }
    }

    // RESIDUAL RACE - KNOWN, MEASURED, AND DELIBERATELY NOT PAPERED OVER.
    //
    // The capacity check above is a read followed by a write, so two families
    // checking out in the same instant can both see 13 of 14 and both insert. This
    // gate closes the real-world case (a family registering for a class that is
    // already full) but not that millisecond window.
    //
    // A post-insert re-count-and-unwind was written here and then REMOVED, because
    // it could not work and would have made things worse:
    //   waiver_signatures_registration_id_fkey is ON DELETE NO ACTION, and this
    //   function inserts a waiver signature for every registration a few lines
    //   above. So `delete from registrations where id in (...)` is BLOCKED by the
    //   foreign key on every real registration. The unwind would have thrown, turned
    //   a 409 into a 500, and left the oversold rows in place.
    // Doing it properly means deleting waiver_signatures, then registrations, then
    // reconciling the student/student_contacts rows this request created - a real
    // multi-table compensating transaction. That is the server-side atomic checkout
    // already specced as a P0 (2026-07-12 code review), not this gate.
    //
    // Not closing it here is a deliberate call at current volume: 14-seat classes and
    // a few registrations a day, so two families colliding on the same last seat
    // inside the same few hundred milliseconds is negligible - and the failure mode
    // is one seat over, which an operator can see and fix, versus a 500 mid-checkout
    // for a family who did nothing wrong.
    //
    // DO NOT claim this function is atomic. When the atomic-checkout P0 is built,
    // fold the capacity check into that single transaction and delete this note.

    // CLAIM THE INVITE - do NOT spend it. This is the fix for "abandoning Stripe must
    // not cost the family their place" (Jessica, 2026-08-21).
    //
    // THIS USED TO CALL waitlist_invite_consume, which cancelled the waitlist row, cleared
    // the token and nulled waitlist_position - all of that HERE, before payment. So the
    // moment a family clicked their invite they were off the list, and if they then closed
    // the Stripe tab their pending row aged out after 24h and they had no place, no
    // position and a dead link. The window is what should expire, never the place.
    //
    // Claiming instead marks the waitlist row as "a real registration is holding this seat
    // for us": the row stops holding a seat (so the family never holds two at once - see
    // registration_holds_seat, which is per-row and cannot work this out for itself) while
    // keeping its token, its invited_at and its POSITION. Consuming now happens on payment,
    // in stripe-webhook. If they abandon, the sweep releases the claim once the pending row
    // stops holding, and the row goes back to holding its own seat at its own position.
    //
    // STILL AFTER THE WRITES, for the same reason as before: if this ran first and the
    // registration then failed, the family would have a claim pointing at nothing.
    //
    // GATED ON `invite`, which is non-null ONLY when the token resolved to exactly one
    // child in THIS cart (see the binding above). A family who clicked their invite but
    // then checked out for a different class had `invite` set to null there, so nothing is
    // claimed and they keep their place untouched.
    if (invite) {
      try {
        // THE CLAIM MUST NAME THE REGISTRATION THAT IS ACTUALLY HOLDING THE SEAT, which is
        // the row for the invite's program AND the invite's child - not just "one of the
        // rows we made". A cart can hold several children and several programs, and
        // pointing the claim at a sibling's row would release the seat the moment THAT
        // registration resolved, while this child's checkout was still live. Scoped to the
        // ids created by this request so it cannot pick up an older row.
        const { data: claimed, error: findErr } = await admin
          .from('registrations')
          .select('id')
          .in('id', registrationIds)
          .eq('program_id', invite.program_id)
          .eq('student_id', invite.student_id)
          .limit(1)
          .maybeSingle();

        if (findErr || !claimed?.id) {
          // Should be unreachable given the binding above. Leaving the invite unclaimed is
          // the SAFE failure: the waitlist row keeps holding its seat while the pending row
          // holds one too, so the class reads one fuller than it is. That under-sells by a
          // seat, which an operator can see - the opposite mistake would over-sell one.
          console.error('[create-registration] could not find the registration to claim; invite left unclaimed', {
            registration_id: invite.registration_id,
            program_id: invite.program_id,
            error: findErr?.message ?? 'no matching row',
          });
        } else {
          const { data: didClaim, error: claimErr } = await admin
            .rpc('waitlist_invite_claim', {
              p_token: waitlistToken,
              p_registration_id: claimed.id,
            });
          if (claimErr) {
            console.error('[create-registration] waitlist_invite_claim failed', claimErr.message);
          } else if (didClaim === false) {
            // The token stopped being a live offer between the lookup and here - expired,
            // or already consumed by a payment. The registration is real and stays; the
            // family simply has no claim to record.
            console.warn('[create-registration] waitlist invite was no longer claimable', {
              registration_id: invite.registration_id,
            });
          } else {
            console.log('[create-registration] waitlist invite claimed, place preserved', {
              waitlist_registration_id: invite.registration_id,
              held_by_registration_id: claimed.id,
            });
          }
        }
      } catch (e) {
        console.error('[create-registration] waitlist_invite_claim threw', (e as Error).message);
      }
    }

    return json({
      registration_ids: registrationIds,
      parent_id: parentId,
      // Authoritative pricing — the client forwards this to create-checkout so the
      // charge matches the DB rows (never the browser's numbers).
      pricing: {
        total_cents: priced.total_cents,
        lines: returnLines,
        promo: validatedPromo
          ? { code: validatedPromo.code, discount_cents: priced.promo_discount_cents }
          : null,
      },
    });
  } catch (err) {
    // THE DETAIL IS LOGGED, NOT RETURNED. The raw message can carry database
    // text - e.g. the pickup/do-not-release overlap trigger names the person -
    // and anyone can call this function, so it must not answer "is X on this
    // child's list". Every caller-facing refusal above returns its own message.
    console.error('create-registration error:', err);
    return json(
      { error: 'We could not save your registration just now. Please try again in a moment.' },
      500,
    );
  }
});
