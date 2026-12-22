// create-checkout v15 — creates a Stripe Checkout session for already-written registrations.
//
// PATCH 10 (2026-09-08): scholarship-fund donations.
//   Accepts `donation_cents` + `donation_cover_fee` and adds ONE extra Stripe
//   line for the gift. Three things about it are deliberate:
//     - The gift is NOT in line_items or total_cents. The price guard compares
//       both against the registration rows, and a gift has no row to match.
//     - Its bounds come from org_scholarship_fund (the operator's numbers), and
//       the fee cover is recomputed server-side from that same row - the browser
//       sends only what the family picked, never the arithmetic.
//     - The enrops margin base stays total_cents while the Stripe-fee uplift
//       base includes the gift, via buildChargeRouting's marginOverrideCents.
//       Enrops takes nothing off a donation; Stripe still takes its fee on the
//       whole charge, and on a destination org that would otherwise hit the
//       platform balance.
//   Refused (not silently dropped) on a payment plan and on a $0 comp order.
//
// PATCH 9 (2026-07-27): Stripe direct charges (migration Phase 2).
//   Charge routing now comes from buildChargeRouting(), which reads
//   organizations.stripe_charge_model:
//     'destination' (J2S + every pre-existing org) — UNCHANGED. Session is
//        created on the platform with transfer_data/on_behalf_of/uplift exactly
//        as before, and NO request-options argument at all (undefined — passing
//        {} makes stripe-node throw "Unknown arguments").
//     'direct' — the Session is created ON the connected account (Stripe-Account
//        header), application_fee_amount is clean Enrops margin with no Stripe-fee
//        uplift (the operator's account pays Stripe natively), and no transfer_data
//        / on_behalf_of / statement_descriptor_suffix is sent.
//   The installments branch also moved its org lookup ABOVE Customer creation:
//   on a direct charge the Customer and its saved card must live on the SAME
//   connected account that will re-charge them off-session.
//
// PATCH 8 (2026-07-03): pay-in-full is now a SINGLE payment method per session,
//   chosen by the family up front (request `payment_method`: 'card' |
//   'us_bank_account', default card). Fixes over-collection: a Checkout Session
//   sets application_fee_amount once, before the family picks, and card vs ACH
//   carry different Stripe-fee recovery when stripe_fee_payer='tenant'. The fee
//   (application_fee_amount + any pass-through line) is now computed for the
//   selected method, so it always matches what Stripe charges. Bank transfer is
//   still offered — just as its own session. Installments remain card-only.
//
// PATCH 7 (2026-05-27): Stripe Connect destination charges.
//   Looks up the registration's org and, if it has an active connected
//   account (stripe_account_id + stripe_charges_enabled), adds:
//     - application_fee_amount  (computed via shared helper)
//     - transfer_data.destination = org.stripe_account_id
//     - statement_descriptor_suffix (from org config; defaults to org.name)
//   Fallback: orgs without active Connect keep the current direct-charge
//   behavior. Half-configured orgs (account_id set, charges_enabled=false)
//   log a WARN and fall through. Both installments and standard paths
//   covered.
//
// PATCH 6 (2026-05-01): Bug A fix — per-child installment attribution.
//   Schedule shape changed: now accepts { aggregated: [...], per_line: [...] }
//   where per_line has N×3 entries (N = registrations). Persists schedule to
//   checkout_schedules table keyed by stripe_session_id; webhook reads back.
//   Backwards compatible: still accepts old { installments: [...] } shape and
//   adapts to the new model internally.
//
// PATCH 5 (2026-04-27): Added installments support.
//
// INPUT: registration_ids, parent contact info, line items, total, optional installments config.
// OUTPUT: { url, sessionId } — hosted Stripe Checkout URL for frontend to redirect to.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import Stripe from 'https://esm.sh/stripe@14.14.0?target=deno';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { buildChargeRouting, ConnectOrgConfig } from '../_shared/connectChargeParams.ts';
import { UPLIFT_METADATA_KEY } from '../_shared/chargeFeeFacts.ts';
import { sendRegisteredInvites } from '../_shared/otherParent.ts';
import { passThroughLineItemForAmount } from '../_shared/passThroughFee.ts';
import {
  cartFeeCents, allocateCartFeeByLine, feePerLine, LINE_FEE_METADATA_KEY, encodeLineFees,
} from '../_shared/cartFee.ts';
import {
  allocateCreditAcrossLines,
  creditApplicationKey,
  encodeCreditAllocation,
  CreditAllocation,
} from '../_shared/creditAllocation.ts';
import { withResolvedFee, loadPlatformFeeDefaults } from '../_shared/feeConfig.ts';
import { allocateFeeAcrossInstallments } from '../_shared/feeAllocation.ts';
import { logEnrollmentEvent, ENROLLMENT_ACTIONS } from '../_shared/logEnrollmentEvent.ts';
import { programScheduleLabel } from '../_shared/campProgram.ts';
import { validateGift, scholarshipLineItem, ScholarshipFundConfig } from '../_shared/scholarshipFund.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, {
  apiVersion: '2023-10-16',
  httpClient: Stripe.createFetchHttpClient(),
});

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

// HOW LONG A FAMILY HAS TO FINISH PAYING. The seat is held for LONGER than this,
// on purpose, and the gap is load-bearing:
//
//   * This value is the Stripe Checkout Session's `expires_at`. Until it passes,
//     the family can still complete payment.
//   * The seat is held by registration_holds_seat(), whose p_pending_ttl default
//     is 45 minutes (migration 20260909b).
//
// THE HOLD MUST OUTLIVE THE SESSION - equal is not good enough. The two clocks
// do not start together and a third decides the outcome: create-registration
// writes the row (registered_at = now()) about two seconds BEFORE this function
// creates the session, and the row only becomes 'confirmed' when the webhook
// lands. Set both to 30 and the hold lapses first, so a family can pay for a
// chair already back on sale: parent A pays at T+29:50, parent B's
// create-registration sees it free, then A's webhook confirms. Fifteen children
// in a fourteen-seat room and a card charged for a seat that does not exist.
// The 15-minute surplus covers that skew and a late webhook.
//
// INVARIANT: registration_holds_seat's default > CHECKOUT_WINDOW_MINUTES.
//
// WHY IT WAS 24 HOURS. Nobody set expires_at, so Stripe used its own 24h default
// and the hold was matched to it (Jessica chose 24h on 2026-08-19 for exactly
// that alignment). It worked, and it cost real enrolments: an Irvington parent
// on 2026-09-08 was pushed onto a waitlist for a class with two genuinely empty
// chairs, both held by dead checkouts - one of them her own, from 43 minutes
// earlier.
//
// WHY 30 MINUTES AND NOT LESS. Stripe will not accept an expires_at less than 30
// minutes out; that is the floor, not a preference. It is also comfortably longer
// than anyone spends at a card form. Because it is a floor, the slack described
// above has to be added to the HOLD rather than taken off the session.
//
// NOT the same clock as the abandoned-registration email, which stays at 24h
// (hours_after_pending). "This seat is sellable again" and "this family has
// given up, write to them" are different questions and deserve different
// answers - mailing somebody 30 minutes after they stepped away is nagging.
const CHECKOUT_WINDOW_MINUTES = 30;
// How much longer the CREDIT hold lives than the Stripe session it backs. The
// hold must outlive the session (equal is not good enough - see the hold call),
// and expiry is the only thing that ever releases it: there is no
// checkout.session.expired handler, and releaseCreditHold runs only on this
// function's own failure paths. So this is also how long a family who abandons
// Stripe genuinely waits, and the refusal below must quote the sum, not the
// session window.
const CREDIT_HOLD_SURPLUS_MINUTES = 15;
const CREDIT_HOLD_MINUTES = CHECKOUT_WINDOW_MINUTES + CREDIT_HOLD_SURPLUS_MINUTES;
const checkoutExpiresAt = () =>
  Math.floor(Date.now() / 1000) + CHECKOUT_WINDOW_MINUTES * 60;

/**
 * Hand a family's held credit back, on every path where the checkout it was
 * held for will not happen.
 *
 * NEVER THROWS. It is called from failure paths that are already returning an
 * error, and a throw here would replace a clear message to the family with a
 * 500 - while the hold it failed to release expires by itself within the
 * checkout window anyway. So a failure is logged loudly and swallowed.
 *
 * Safe when nothing was held: release_family_credit_hold deletes only
 * reservations and returns 0 for an unknown key, so calling it on an all-cash
 * checkout is a no-op rather than a mistake.
 */
// Typed structurally on the one method it uses, rather than on
// SupabaseClient: the two clients in this file are created with different
// generic parameters, and naming a concrete client type here would make the
// helper usable from only one of them.
// PromiseLike, not Promise: supabase-js returns a thenable query builder from
// .rpc(), which awaits identically but is not a Promise instance.
interface RpcCapable {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }>;
}

async function releaseCreditHold(
  admin: RpcCapable,
  key: string,
  held = true,
): Promise<void> {
  if (!held || !key) return;
  try {
    const { error } = await admin.rpc('release_family_credit_hold', { p_application_key: key });
    if (error) {
      console.error(`[create-checkout] could not release credit hold ${key}:`, error.message);
    }
  } catch (e) {
    console.error(`[create-checkout] could not release credit hold ${key}:`, (e as Error).message);
  }
}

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

interface AggregatedEntry {
  installment_number: number;
  amount_cents: number;
  due_date: string;
}

interface PerLineEntry {
  installment_number: number;
  registration_id: string;
  amount_cents: number;
  due_date: string;
  // Added by perLineWithFee below before persisting to checkout_schedules —
  // not part of the wire shape the client sends. Mirrors stripe-webhook's
  // own PerLineEntry, which is what actually reads this field back. null on
  // the legacy (no-attribution) request shape — see perLineWithFee.
  margin_cents?: number | null;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const {
      registration_ids,
      parent_email,
      parent_name,
      line_items,
      total_cents,
      origin,
      success_path,
      cancel_path,
      use_installments,
      installment_schedule,
      payment_method,
      // The account-credit balance the BROWSER priced this cart with. Never
      // trusted as money - the spendable figure is always re-read from the
      // database below - it is only used to notice that what the family was
      // quoted is no longer deliverable, so they get an honest refusal
      // instead of a silent charge for more than the screen said.
      quoted_credit_cents,
      // Scholarship fund. `donation_cents` is the gift the family chose; the fee
      // cover and the charged total are computed HERE from the org's own config
      // row, never accepted from the browser. This is the one number in the
      // whole flow that cannot be reloaded from a server row before the charge -
      // a family invents it at checkout - so bounds are the only guard, and they
      // are the operator's, not the client's.
      donation_cents,
      donation_cover_fee,
    } = await req.json();

    if (!registration_ids?.length || !line_items?.length) {
      return json({ error: 'Missing registration_ids or line_items' }, 400);
    }

    // --- Server-authoritative charge guard (chunk 6) ---
    // create-registration wrote the true per-line amounts to the DB. Re-derive the
    // total from those rows; the browser's numbers are only honored if they match.
    // A tampered total (or a stale cart) is rejected, never charged.
    const guardAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: regAmtRows, error: regAmtErr } = await guardAdmin
      .from('registrations')
      // organization_id rides along so the scholarship-fund config can be read
      // from the SAME rows the total is derived from - the gift is bounded by
      // the org that owns these registrations, never by an org the client names.
      //
      // parent_id rides along for the same reason: a family credit is keyed on
      // (organization_id, parent_id), and the parent whose balance is about to
      // be spent must come from the registration rows the server holds, never
      // from anything the browser sent.
      // program_pair_id: Stay All Day is paid in full (Jessica 11/27 "Stay All
      // Day pay-in-full only") - its two halves' amounts must never be revised
      // after payment, and a plan can't be unwound for one half (20261202a).
      // registration_addons (20261222a): early drop-off / late pickup are paid
      // in full too - the add-on part is refunded on its own if it doesn't run.
      // The table must exist on an environment before this is deployed there.
      .select('id, amount_cents, organization_id, parent_id, program_pair_id, registration_addons ( id )')
      .in('id', registration_ids);
    if (regAmtErr) return json({ error: 'Could not verify the order total. Please try again.' }, 500);
    const serverSum = (regAmtRows || []).reduce((s, r) => s + (r.amount_cents || 0), 0);
    if (use_installments && (regAmtRows || []).some((r) => r.program_pair_id)) {
      return json({ error: 'Stay All Day is paid in full. Please turn off the payment plan and try again.' }, 400);
    }
    if (use_installments && (regAmtRows || []).some((r) => (r.registration_addons ?? []).length > 0)) {
      return json({ error: 'Early drop-off and late pickup are paid in full. Please turn off the payment plan and try again.' }, 400);
    }

    // --- Scholarship fund gift ------------------------------------------------
    // Validated BEFORE the comp branch below, so a gift can never be silently
    // dropped by an early return.
    // Matched to registration_ids[0], NOT regAmtRows[0]: PostgREST returns
    // `.in()` rows in no particular order, and orgIdStd further down resolves
    // the org by registration_ids[0] explicitly. Taking an arbitrary row here
    // meant the two could name different orgs - the gift bounds-checked against
    // one tenant's config and the ledger row stamped with another's. Latent
    // while every cart is single-org, and free to close.
    // NO fallback to another row. registrations.organization_id is nullable, so
    // `?? regAmtRows[0].organization_id` would answer "the right row has no org"
    // with "then use some other row's org" - bounds checked against one tenant
    // and the ledger stamped with another, which is worse than the unordered
    // read it replaced. Null here is the honest answer: the config lookup finds
    // nothing, validateGift refuses, and the gift fails closed.
    const giftOrgId = (regAmtRows || []).find((r) => r.id === registration_ids[0])?.organization_id ?? null;
    let giftCfg: ScholarshipFundConfig | null = null;
    if (donation_cents) {
      const { data: fundRow, error: fundErr } = await guardAdmin
        .from('org_scholarship_fund')
        .select('enabled, headline, blurb, tax_note, preset_amounts_cents, min_cents, max_cents, cover_fee_default, cover_fee_pct')
        .eq('organization_id', giftOrgId)
        .maybeSingle();
      // Fail CLOSED on a lookup error: without the config there are no bounds,
      // and an unbounded client-supplied amount is exactly what this gate exists
      // to prevent. Refusing costs one retry; guessing charges a real card.
      if (fundErr) {
        console.error('[create-checkout] scholarship fund lookup failed:', fundErr.message);
        return json({ error: 'Could not add your donation right now. Please try again.' }, 500);
      }
      giftCfg = (fundRow as ScholarshipFundConfig | null) ?? null;
    }
    const gift = validateGift(donation_cents, !!donation_cover_fee, giftCfg);
    if (!gift.ok) {
      // The reason names amounts and config, so it goes to the log, not to the
      // family. They get a plain instruction they can act on.
      console.warn(`[create-checkout] refused donation for org ${giftOrgId ?? '(unknown)'}: ${gift.reason}`);
      return json({ error: 'That donation amount is not available. Please adjust it and try again.', donation_rejected: true }, 400);
    }

    if (serverSum <= 0) {
      // A gift cannot ride on a comp order: this branch deliberately creates NO
      // Stripe session, so there is nothing to attach it to. Refuse rather than
      // enroll-and-drop, which would take the family's intent and no money and
      // tell them nothing. StepPay does not show the ask at a $0 total, so this
      // is a tamper/stale-cart guard, not a path a family walks.
      if (gift.chargedCents > 0) {
        console.warn(`[create-checkout] donation on a $0 comp order refused (org ${giftOrgId ?? '(unknown)'})`);
        return json({
          error: 'Your registration is fully covered, so there is nothing to check out. Please remove the donation to finish, and thank you for offering.',
          donation_rejected: true,
        }, 400);
      }
      // $0 comp / scholarship order — a 100%-off (or fully-covering) code. There is
      // no Stripe charge: enroll the family, count the redemption, and send them to
      // the success page where they get parent-portal access (magic link). We reuse
      // registration_ids[0] as the idempotency key since there's no payment intent.
      const { error: paidErr } = await guardAdmin
        .from('registrations')
        .update({ status: 'confirmed', payment_status: 'paid' })
        .in('id', registration_ids);
      if (paidErr) return json({ error: 'Could not confirm your free registration. Please try again.' }, 500);

      const { data: compRegRows } = await guardAdmin
        .from('registrations')
        .select('promo_code_used, parent_id, organization_id')
        .in('id', registration_ids);
      const compOrgId = (compRegRows || [])[0]?.organization_id ?? null;

      try {
        const code = (compRegRows || []).find((r) => r.promo_code_used)?.promo_code_used;
        if (code && compOrgId) {
          const parentId = (compRegRows || []).find((r) => r.parent_id)?.parent_id ?? null;
          const { data: codeRow } = await guardAdmin
            .from('promo_codes').select('id')
            .eq('organization_id', compOrgId).eq('code', code).maybeSingle();
          if (codeRow) {
            const { error: insErr } = await guardAdmin.from('promo_redemptions').insert({
              organization_id: compOrgId,
              promo_code_id: codeRow.id,
              parent_id: parentId,
              redemption_key: `comp:${registration_ids[0]}`,
            });
            if (!insErr) {
              await guardAdmin.rpc('increment_promo_used_count', { p_code_id: codeRow.id });
            } else if (!/duplicate key|unique/i.test(insErr.message || '')) {
              console.warn('comp redemption insert failed:', insErr.message);
            }
          }
        }
      } catch (e) {
        console.warn('comp redemption counting failed (non-fatal):', (e as Error).message);
      }

      // intelligence: log completion (fail-safe) so a $0 enrollment still shows up.
      for (const regId of registration_ids) {
        await logEnrollmentEvent(guardAdmin, {
          actionType: ENROLLMENT_ACTIONS.PAYMENT_COMPLETED,
          organizationId: compOrgId,
          registrationId: regId,
          metadata: { amount_total_cents: 0, comp: true },
          dedupeKey: `payment_completed:comp:${regId}`,
        });
      }
      // The other parent's login, if asked for. A $0 order never reaches the
      // Stripe webhook, so it is sent from here. Never throws.
      await sendRegisteredInvites(guardAdmin, registration_ids);
      return json({ comp: true, registration_ids });
    }
    {
      const clientTotal = Number(total_cents) || 0;
      const lineSum = (line_items as Array<{ amount_cents?: number }>).reduce((s, l) => s + (l.amount_cents || 0), 0);
      if (Math.abs(clientTotal - serverSum) > 1 || Math.abs(lineSum - serverSum) > 1) {
        return json({ error: 'That price is out of date — please refresh your cart and try again.', price_mismatch: true }, 409);
      }
    }

    // --- FAMILY CREDIT (chunk 3b) ---------------------------------------------
    // AFTER the price guard, deliberately. The guard proves the browser and the
    // server agree on the FULL price; credit is then taken off that agreed
    // figure by the server alone. Doing it the other way round would mean the
    // guard comparing a discounted client total against an undiscounted server
    // one, and every credit checkout would 409.
    //
    // THE BROWSER SENDS NOTHING ABOUT CREDIT. Not the balance, not the amount to
    // apply, not which credits to draw on. All of it is read here from the
    // registration rows the server already loaded and from the ledger. This is
    // the same rule the donation follows for its bounds, and for the same
    // reason: a client-supplied discount is a client-supplied price.
    const creditPlan = {
      key: creditApplicationKey(registration_ids as string[]),
      alloc: null as CreditAllocation | null,
      totalCents: 0,
      parentId: null as string | null,
      // Set once a hold exists, so every later failure path knows to release it.
      held: false,
    };

    // ONE PARENT, PROVEN FROM THE ROWS. A cart is always one family today, but
    // "always" is not a guard. If these registrations disagree about whose they
    // are, no credit is applied at all - the family pays full price and nothing
    // is spent out of anyone's balance.
    const parentIds = Array.from(
      new Set((regAmtRows || []).map((r) => (r as { parent_id: string | null }).parent_id ?? null)),
    );
    const cartParentId = parentIds.length === 1 ? parentIds[0] : null;

    // CREDIT IS NOT OFFERED ON A PAYMENT PLAN, and it is refused rather than
    // silently dropped. Splitting a credit across three dated charges is a
    // separate money question - which charge does it come off, and what happens
    // to the fee already snapshotted onto the plan - and guessing it here would
    // bake an answer into a payment plan the family cannot undo. The donation
    // path takes the same line on the same branch, for the same reason.
    //
    // CREDIT IS SPENT ONLY BY THE FAMILY IT BELONGS TO (2026-12-04). The rows
    // above say whose registrations these are, but a GUEST checkout finds its
    // family record by the email typed into the form - so anyone who knew a
    // parent's email could register under that record and have this function
    // spend that family's credit for them (or learn the balance from the Stripe
    // total). So the caller must be signed in, and their login must own the
    // parent record: the page sends the family's session when they are signed
    // in, the anon key otherwise. A guest pays full price; their credit is
    // untouched and there when they sign in. Fails toward full price.
    let callerOwnsCartParent = false;
    if (cartParentId) {
      const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
      const namesAPerson = (() => {
        try {
          const payload = JSON.parse(atob(bearer.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
          return typeof payload?.sub === 'string' && payload.sub.length > 0;
        } catch {
          return false;
        }
      })();
      if (namesAPerson) {
        const { data: who, error: whoErr } = await guardAdmin.auth.getUser(bearer);
        const callerId = whoErr ? null : who?.user?.id ?? null;
        if (callerId && who?.user?.email_confirmed_at) {
          const { data: ownRow, error: ownErr } = await guardAdmin
            .from('parents')
            .select('id')
            .eq('id', cartParentId)
            .eq('auth_id', callerId)
            .maybeSingle();
          if (ownErr) console.error('[create-checkout] credit owner check failed:', ownErr.message);
          callerOwnsCartParent = !ownErr && !!ownRow;
        }
      }
    }
    // THE SCREEN QUOTED CREDIT BUT WE COULD NOT CONFIRM WHOSE IT IS (a sign-in
    // check that errored, or a session that ended between Review and Pay).
    // Charging full price here would be the silent surprise the guard further
    // down exists to prevent, so refuse the same way; the page re-reads the
    // balance on this flag, and the retry is either confirmed or quoted honestly.
    // Says nothing about the balance, and a guest's page always quotes 0.
    const quotedForGate = Math.max(0, Math.floor(Number(quoted_credit_cents) || 0));
    if (!use_installments && cartParentId && !callerOwnsCartParent && quotedForGate > 0) {
      return json({
        error: 'We could not confirm your sign-in to apply your account credit. Please reload and try again.',
        credit_held_elsewhere: true,
      }, 409);
    }
    const creditEligible = !use_installments && !!cartParentId && !!giftOrgId && callerOwnsCartParent;

    if (creditEligible) {
      const { data: availRaw, error: availErr } = await guardAdmin.rpc(
        'family_credit_available_cents',
        { p_organization_id: giftOrgId, p_parent_id: cartParentId },
      );
      if (availErr) {
        // FAIL TO FULL PRICE, not to a free class. A balance we cannot read is
        // a balance we must not spend; the family is charged what they agreed
        // to and their credit is untouched and still there next time.
        console.error('[create-checkout] credit balance lookup failed:', availErr.message);
      } else {
        const available = Number(availRaw) || 0;

        // THEY HAVE CREDIT BUT NONE OF IT IS SPENDABLE RIGHT NOW, which means
        // their own earlier attempt is still holding it. Say so instead of
        // charging full price in silence.
        //
        // This is reachable in the ordinary way, not a corner: every Pay click
        // calls create-registration first, so a family who backs out of Stripe
        // and immediately retries arrives with NEW registration ids and a new
        // cart key, while the abandoned attempt's hold sits on their balance
        // for the rest of the checkout window. Without this they are quietly
        // charged the full amount and told nothing - the exact silent-failure
        // shape that costs somebody money and produces a support call instead
        // of an error.
        //
        // Refusing is the kinder half of the trade: they wait, rather than pay
        // money they did not need to and have to ask for it back.
        // ZERO WAS THE WRONG TEST. The comment above says this guard exists so
        // a family is never "quietly charged the full amount and told nothing"
        // - but `available <= 0` only catches the case where the earlier
        // attempt held ALL of it. A PARTIAL hold sails straight through and
        // produces the same silent surprise with a smaller number on it:
        // balance $240, cart $200, they reach Stripe and back out, click Pay
        // again without reloading so the page still shows $0.00 owed, and the
        // server now sees $40 spendable, applies $40, and sends them to Stripe
        // for $160 after telling them twice they owed nothing.
        //
        // So the test is "can we still deliver what we quoted", which needs to
        // know what was quoted. The browser sends the balance it priced the
        // cart with; anything it can usefully spend is capped by the cart, so
        // that is the figure to compare. An older cached client sends nothing
        // and falls back to the original zero test rather than breaking.
        const quotedCreditCents = Math.max(0, Math.floor(Number(quoted_credit_cents) || 0));
        const quotedUsable = Math.min(quotedCreditCents, serverSum);
        const shortOfQuote = quotedUsable > 0 && available < quotedUsable;

        // A SHORTFALL IS ONLY WORTH REFUSING IF A HOLD CAUSED IT, and proving
        // that takes a look at the ledger rather than an inference from two
        // numbers being different.
        //
        // The two figures come from DIFFERENT KEYS: the browser's quote is
        // this SESSION's parent row (my_family_credit_balance_cents resolves
        // via current_parent_id), while `available` is the parent
        // create-registration resolved from the TYPED EMAIL. A family with two
        // parent rows at one org - which has actually happened on staging -
        // makes those disagree permanently. Refusing on the difference alone
        // would leave them unable to register at all, ever, which is far worse
        // than the silent partial charge this guard exists to stop. Before
        // this guard existed that family simply got whatever their cart row
        // held, so falling back to that is no worse than the old behaviour.
        let heldElsewhere = false;
        if (shortOfQuote && available > 0) {
          const { data: creditIdRows, error: idsErr } = await guardAdmin
            .from('family_credits')
            .select('id')
            .eq('organization_id', giftOrgId)
            .eq('parent_id', cartParentId)
            .eq('status', 'active');
          const creditIds = ((creditIdRows ?? []) as Array<{ id: string }>).map((r) => r.id);
          if (idsErr) {
            // Cannot prove either way. Treat as held: one honest retry beats
            // charging more than the screen promised.
            console.error('[create-checkout] credit id lookup failed:', idsErr.message);
            heldElsewhere = true;
          } else if (creditIds.length > 0) {
            const { count: liveHolds, error: holdsErr } = await guardAdmin
              .from('family_credit_movements')
              .select('id', { count: 'exact', head: true })
              .in('credit_id', creditIds)
              .eq('kind', 'reserved')
              .gt('expires_at', new Date().toISOString());
            if (holdsErr) {
              console.error('[create-checkout] live hold check failed:', holdsErr.message);
              heldElsewhere = true;
            } else {
              heldElsewhere = (liveHolds ?? 0) > 0;
            }
          }
        }

        if (available <= 0 || heldElsewhere) {
          const { count: liveCredits, error: liveErr } = await guardAdmin
            .from('family_credits')
            .select('id', { count: 'exact', head: true })
            .eq('organization_id', giftOrgId)
            .eq('parent_id', cartParentId)
            .eq('status', 'active');
          // A FAILED COUNT IS NOT "NO CREDIT". Discarding this error made the
          // guard fail OPEN into precisely the silent full-price charge it was
          // written to remove: null becomes 0, the test is false, and the
          // family pays in full with no message. Treated as "they have credit",
          // so the worst case is one honest retry instead of a silent loss.
          if (liveErr) {
            console.error('[create-checkout] credit presence check failed:', liveErr.message);
          }
          if (liveErr || (liveCredits ?? 0) > 0) {
            console.warn(
              `[create-checkout] parent ${cartParentId} at org ${giftOrgId} holds credit but 0 is ` +
              `spendable - an earlier checkout still holds it. Refusing rather than charging full price.`,
            );
            return json({
              // SAYS HOW LONG, because "a moment" invited a retry loop and each
              // retry mints a fresh set of pending registrations and seat holds
              // before it gets here. An honest upper bound sends them away once
              // instead of five times.
              // COVERS BOTH CAUSES NOW. Since this guard also fires when the
              // balance merely shrank below what the screen quoted, "tied up
              // in an earlier checkout" would be a confident wrong answer for
              // a family who simply spent it in another tab. Name both and
              // tell them what to do either way.
              // QUOTES THE HOLD WINDOW, NOT THE SESSION WINDOW. It said 30
              // minutes while the hold now lives 45, so a family who came
              // back when told to was refused again - and the comment above
              // explains that each of those retries mints another set of
              // pending registrations and seat holds. Expiry is the only
              // thing that releases a hold, so this number has to be the
              // hold's own.
              error: `Your account credit has changed since this page loaded - either an earlier checkout `
                + `is still holding it, or it was used somewhere else. Please reload and try again; if it is `
                + `held, it frees up within ${CREDIT_HOLD_MINUTES} minutes and we will apply it then.`,
              credit_held_elsewhere: true,
            }, 409);
          }
        }

        // The Stripe-minimum trim lives inside allocateCreditAcrossLines, with
        // the rest of the split, so the browser's copy of that rule and this
        // one cannot drift. See STRIPE_MIN_CHARGE_CENTS there.
        if (available > 0) {
          // The lines come from regAmtRows - the SERVER's amounts, carrying real
          // registration ids. line_items is the browser's copy and has no ids at
          // all, so mapping credit onto it would mean trusting cart position to
          // name a child. That is the shape that once bound the wrong sibling.
          const alloc = allocateCreditAcrossLines(
            (regAmtRows || []).map((r) => ({
              registrationId: r.id as string,
              amountCents: (r.amount_cents as number) || 0,
            })),
            available,
            // FILLED IN THE ORDER THE CART WAS BUILT, not in id order. The Pay
            // step has to predict this split to tell the family what they will
            // pay, and it knows its own cart order - it cannot know what ids
            // the server minted. create-registration pushes ids in cart order,
            // so this array is the one ordering both sides can agree on.
            registration_ids as string[],
          );
          if (alloc.totalCreditCents > 0) {
            creditPlan.alloc = alloc;
            creditPlan.totalCents = alloc.totalCreditCents;
            creditPlan.parentId = cartParentId;
          }
        }
      }
    }

    // --- THE ZERO-DOLLAR CHECKOUT, PAID ENTIRELY BY CREDIT ---------------------
    // Distinct from the comp branch above, which fires when the registrations
    // THEMSELVES cost nothing. Here they cost real money and the family already
    // has that money on account, so there is nothing left for Stripe to charge.
    //
    // A gift keeps the family on the Stripe path: credit never funds a donation
    // (the allocation only ever covers registration lines), so if they added one
    // there is still a real amount to collect.
    if (creditPlan.totalCents >= serverSum && serverSum > 0 && gift.chargedCents === 0) {
      const confirmed: string[] = [];
      for (const entry of creditPlan.alloc!.entries) {
        // EVERY registration, INCLUDING a zero-priced one. Skipping those left
        // a free line sitting at pending/unpaid while its siblings confirmed -
        // a free trial class beside a credit-covered paid one would never reach
        // a roster, and the family saw the success page for both. The comp
        // branch above has never had this hole: it confirms every id in one
        // update.
        //
        // A zero amount is safe to pass: apply_family_credit returns early with
        // applied_cents 0 and writes no movement, and
        // confirm_registration_paid_by_credit's `applied < amount` check is
        // 0 < 0, so it falls through to the status update. The seat is
        // confirmed and no credit is spent, which is exactly right for a line
        // that costs nothing.
        const { error: spendErr } = await guardAdmin.rpc('confirm_registration_paid_by_credit', {
          p_organization_id: giftOrgId,
          p_parent_id: cartParentId,
          p_registration_id: entry.registrationId,
          p_amount_cents: entry.amountCents,
          p_application_key: creditPlan.key,
        });
        if (spendErr) {
          // The RPC is atomic per registration, so this child is untouched -
          // no credit spent, no seat confirmed. Children already settled stay
          // settled, which is the honest partial state for an operator to read.
          // FC014 means the balance moved under us; anything else is worse.
          console.error(
            `[create-checkout] credit checkout failed on registration ${entry.registrationId}:`,
            spendErr.message,
          );
          return json({
            error: confirmed.length
              ? 'Part of your registration went through, but we could not finish the rest. Please contact the provider before trying again.'
              : 'We could not apply your account credit just now. Please try again.',
            credit_failed: true,
            registration_ids: confirmed,
          }, 409);
        }
        confirmed.push(entry.registrationId);
      }

      // COUNT THE PROMO REDEMPTION, exactly as the comp branch above does and
      // as the webhook does for a Stripe checkout. This branch returns before
      // Stripe, so the webhook never runs for it - without this a limited-use
      // code on a cart that credit then covers is never counted against its
      // own limit and can be reused for ever. Same fail-safe shape as the comp
      // branch: never fatal, because the family is already enrolled and paid.
      try {
        const { data: creditRegRows } = await guardAdmin
          .from('registrations')
          .select('promo_code_used, parent_id')
          .in('id', confirmed);
        const code = (creditRegRows || []).find((r) => r.promo_code_used)?.promo_code_used;
        if (code && giftOrgId) {
          const { data: codeRow } = await guardAdmin
            .from('promo_codes').select('id')
            .eq('organization_id', giftOrgId).eq('code', code).maybeSingle();
          if (codeRow) {
            const { error: insErr } = await guardAdmin.from('promo_redemptions').insert({
              organization_id: giftOrgId,
              promo_code_id: codeRow.id,
              parent_id: cartParentId,
              redemption_key: `credit:${confirmed[0]}`,
            });
            if (!insErr) {
              await guardAdmin.rpc('increment_promo_used_count', { p_code_id: codeRow.id });
            } else if (!/duplicate key|unique/i.test(insErr.message || '')) {
              console.warn('credit redemption insert failed:', insErr.message);
            }
          }
        }
      } catch (e) {
        console.warn('credit redemption counting failed (non-fatal):', (e as Error).message);
      }

      // intelligence: a credit-funded enrollment still has to show up, exactly
      // as the comp branch logs its own. amount_total_cents is 0 because no
      // money moved; credit_cents says how much of THIS registration was paid
      // from the balance - the cart total would make every child in a
      // three-child cart claim the whole draw.
      for (const entry of creditPlan.alloc!.entries) {
        if (!confirmed.includes(entry.registrationId)) continue;
        await logEnrollmentEvent(guardAdmin, {
          actionType: ENROLLMENT_ACTIONS.PAYMENT_COMPLETED,
          organizationId: giftOrgId,
          registrationId: entry.registrationId,
          metadata: { amount_total_cents: 0, paid_by_credit: true, credit_cents: entry.creditCents },
          dedupeKey: `payment_completed:credit:${entry.registrationId}`,
        });
      }

      return json({
        credit_covered: true,
        credit_cents: creditPlan.totalCents,
        registration_ids: confirmed,
      });
    }

    let aggregated: AggregatedEntry[] | null = null;
    let perLine: PerLineEntry[] | null = null;
    // Does perLine carry REAL per-registration attribution, or was it
    // manufactured? Only the v12+ shape sends a registration id per entry. The
    // legacy shape has none and stamps every charge with registration_ids[0],
    // which is a placeholder, not a fact - see that branch below. The fee is
    // charged per registration, so it must know which of the two it is holding:
    // trusting the legacy ids would read a whole multi-child cart as ONE
    // registration and hand it one floor and one ceiling, which is the exact
    // defect this work removes.
    let scheduleAttributesLines = false;

    // A gift is not financed. The installments machinery splits a total across
    // three dated charges, caps the platform fee across the whole registration
    // and reconciles per-line schedules against it - a $25 gift entering that
    // would be spread into three charges of $8.33, would distort the aggregated
    // totals the schedule validation compares, and would leave two thirds of it
    // outstanding for months. Refused server-side as well as hidden on StepPay,
    // because a UI-only rule is not a rule.
    if (use_installments && gift.chargedCents > 0) {
      console.warn(`[create-checkout] donation on an installment plan refused (org ${giftOrgId ?? '(unknown)'})`);
      return json({
        error: 'Donations cannot be added to a payment plan yet. Please remove the donation, or pay in full to include it.',
        donation_rejected: true,
      }, 400);
    }

    if (use_installments) {
      // Accept new shape (aggregated + per_line) OR legacy shape (installments)
      if (installment_schedule?.aggregated && installment_schedule?.per_line) {
        // NEW shape (v12+)
        aggregated = installment_schedule.aggregated;
        perLine = installment_schedule.per_line;

        if (!aggregated || aggregated.length !== 3) {
          return json({ error: 'aggregated schedule must contain exactly 3 entries' }, 400);
        }
        if (!perLine || perLine.length === 0) {
          return json({ error: 'per_line schedule must contain at least one entry' }, 400);
        }
        // Validate per_line totals match aggregated totals
        for (const agg of aggregated) {
          const perLineSum = perLine
            .filter((p) => p.installment_number === agg.installment_number)
            .reduce((s, p) => s + p.amount_cents, 0);
          if (Math.abs(perLineSum - agg.amount_cents) > 1) {
            return json({
              error: `installment ${agg.installment_number}: per_line sum ${perLineSum} != aggregated ${agg.amount_cents}`,
            }, 400);
          }
        }
        // Validate aggregated total matches total_cents
        const aggregatedTotal = aggregated.reduce((s, a) => s + a.amount_cents, 0);
        if (Math.abs(aggregatedTotal - total_cents) > 1) {
          return json({ error: `aggregated total ${aggregatedTotal} != total_cents ${total_cents}` }, 400);
        }
        // Every entry carries its OWN registration_id, and the per-line sums
        // were just checked against the aggregated ones, so the fee can be
        // charged per registration straight off this schedule.
        scheduleAttributesLines = true;
      } else if (installment_schedule?.installments?.length) {
        // LEGACY shape — convert to new internal format
        const sched = installment_schedule.installments;
        if (sched.length !== 3) {
          return json({ error: 'legacy installment_schedule must contain exactly 3 installments' }, 400);
        }
        aggregated = sched.map((s: any) => ({
          installment_number: s.number || s.installment_number,
          amount_cents: s.amount_cents,
          due_date: s.due_date,
        }));
        // Legacy: all installments under registration_ids[0]. That id is a
        // PLACEHOLDER so downstream code has something to key on - it is not a
        // claim that this money belongs to that registration, and on a
        // multi-child cart it is simply false. scheduleAttributesLines stays
        // false, and the fee is computed from the server's registration rows
        // instead of from this schedule.
        perLine = sched.map((s: any) => ({
          installment_number: s.number || s.installment_number,
          registration_id: s.registration_id || registration_ids[0],
          amount_cents: s.amount_cents,
          due_date: s.due_date,
        }));
      } else {
        return json({ error: 'use_installments=true requires installment_schedule' }, 400);
      }

      // Validate dates: charges 2 and 3 must be in the future
      const today = new Date().toISOString().slice(0, 10);
      const c2 = aggregated!.find((a) => a.installment_number === 2);
      const c3 = aggregated!.find((a) => a.installment_number === 3);
      if (!c2 || !c3 || c2.due_date <= today || c3.due_date <= today) {
        return json({ error: 'Installments 2 and 3 must be due in the future' }, 400);
      }
    }

    const base = origin || 'https://enrops.com';
    if (!success_path) return json({ error: 'success_path is required (tenant-scoped, e.g., /{slug}/register/success)' }, 400);
    if (!cancel_path) return json({ error: 'cancel_path is required (tenant-scoped, e.g., /{slug}/register)' }, 400);
    const successPath = success_path;
    const cancelPath = cancel_path;

    if (use_installments && aggregated && perLine) {
      const c1 = aggregated.find((a) => a.installment_number === 1)!;
      const c2 = aggregated.find((a) => a.installment_number === 2)!;
      const c3 = aggregated.find((a) => a.installment_number === 3)!;
      const firstAmount = c1.amount_cents;

      // v14 (Phase 2): the org lookup + charge routing must happen BEFORE the
      // Customer is created. On a direct charge the Customer, its saved payment
      // method, and the PaymentIntent all have to live on the SAME connected
      // account — a platform Customer cannot be used in a direct charge, and
      // installments 2 and 3 later re-charge that saved method off-session.
      const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data: regForOrg } = await admin
        .from('registrations')
        .select(`
          organization_id,
          organizations:organization_id (
            stripe_account_id,
            stripe_charges_enabled,
            statement_descriptor_suffix,
            name,
            platform_fee_card_pct,
            platform_fee_ach_pct,
            platform_fee_cap_cents,
            platform_fee_ach_cap_cents,
            platform_fee_override_until,
            platform_fee_floor_cents,
            fee_pass_through,
            stripe_fee_payer,
            active_registration_term,
            instructor_pay_model,
            stripe_charge_model
          )
        `)
        .eq('id', registration_ids[0])
        .single();
      const orgId = regForOrg?.organization_id || null;
      // The org may be on negotiated terms with an END DATE. resolveFeeConfig
      // substitutes the platform defaults once that date has passed, and is a
      // no-op for every org today (all override_until are NULL). A NEW checkout
      // is correctly priced at TODAY's terms - the plan-in-flight case is
      // process-installments, which deliberately resolves as of the plan's
      // start instead. See _shared/feeConfig.ts.
      const orgConfigRaw = (regForOrg?.organizations ?? null) as ConnectOrgConfig | null;
      const orgConfig = orgConfigRaw
        ? withResolvedFee(orgConfigRaw, await loadPlatformFeeDefaults(guardAdmin))
        : null;
      const orgTerm = (regForOrg?.organizations as { active_registration_term?: string | null } | null)?.active_registration_term ?? '';

      // Same payment gate as the one-time path below. The installments branch
      // returns EARLY, so without this it would be a way around the block —
      // and it's worse here: it also schedules two future off-session charges
      // that would keep landing in the platform balance.
      if (!orgConfig?.stripe_charges_enabled) {
        console.warn(
          `[create-checkout] BLOCKED (installments): org ${orgId ?? '(unknown)'} has no Stripe account accepting charges.`,
        );
        return json({
          error: 'This provider is not set up to take payments yet. Please contact them directly.',
          code: 'stripe_not_connected',
        }, 409);
      }

      // The fee is computed PER REGISTRATION LINE and split across that
      // registration's own three charges. Money layer section 4: "applied to
      // the line, not the cart."
      //
      // It is still not computed per CHARGE - that was the original defect and
      // it stays fixed. A $500 program split three ways must not pay three
      // ceilings while paying up front pays one. What changes is the unit the
      // ceiling belongs to: the registration, not the basket it arrived in.
      //
      // TWO SCHEDULE SHAPES, and only one of them can say whose money is whose.
      //
      // v12+ sends a registration_id per entry and its per-line sums are checked
      // against the aggregated ones above, so the fee is charged per
      // registration straight off it.
      //
      // The LEGACY shape carries no attribution at all and stamps every charge
      // with registration_ids[0]. Reading those ids would collapse a whole
      // multi-child cart into one registration and give it one floor and one
      // ceiling - the precise defect this change removes, reintroduced through
      // the back door by a stale browser bundle. So the legacy path gets its fee
      // TOTAL from the server's own registration rows (correct per line, and it
      // never trusted the client's schedule anyway) and then spreads it across
      // the three charges. The distribution across charges is approximate there
      // because nothing in that payload can make it exact; the total is right,
      // which is the half that decides what anyone is charged.
      // Populated only on the per-line (scheduleAttributesLines) path below —
      // the per-registration margin share for each per_line entry, keyed by
      // its index. Captured here so it can ride onto the checkout_schedules
      // row further down (money doc item 14: record what enrops earns per
      // registration, not just per charge) without a second allocation call.
      let scheduleFeeShares: Map<string, number> | null = null;
      const installmentFeeShares = (() => {
        if (!orgConfig) return [0, 0, 0];

        if (scheduleAttributesLines && perLine) {
          const shares = allocateCartFeeByLine(
            perLine.map((p, i) => ({
              // No id of its own on the wire, so index IS the identity - stable
              // because the reducer below reads the same array in the same order.
              id: String(i),
              registrationId: p.registration_id,
              installmentNumber: p.installment_number,
              amountCents: p.amount_cents,
            })),
            'card',
            orgConfig,
          );
          scheduleFeeShares = shares;
          // Charge N's margin is the sum of every line's share of charge N.
          const shareForInstallment = (n: number) =>
            perLine!.reduce(
              (sum, p, i) => (p.installment_number === n ? sum + (shares.get(String(i)) ?? 0) : sum),
              0,
            );
          return [
            shareForInstallment(c1.installment_number),
            shareForInstallment(c2.installment_number),
            shareForInstallment(c3.installment_number),
          ];
        }

        const legacyFee = cartFeeCents(
          (regAmtRows || []).map((r) => ({
            registrationId: r.id as string,
            amountCents: (r.amount_cents as number) || 0,
          })),
          'card',
          orgConfig,
        );
        return allocateFeeAcrossInstallments(
          legacyFee,
          [c1.amount_cents, c2.amount_cents, c3.amount_cents],
        );
      })();
      const firstFeeShare = installmentFeeShares[0];

      // Connect overlay + which account the API calls are made against. The
      // margin is installment 1's SHARE of the registration-level fee;
      // installments 2 and 3 take theirs when process-installments fires.
      const routing = buildChargeRouting(firstAmount, 'card', orgConfig, orgId, firstFeeShare);
      if (routing.blocked) {
        console.warn(`[create-checkout] BLOCKED (installments, direct): ${routing.blocked}`);
        return json({
          error: 'This provider is not set up to take payments yet. Please contact them directly.',
          code: 'stripe_not_connected',
        }, 409);
      }
      const connectParams = routing.params;
      // Every Stripe call in this branch is scoped by this. On a destination org
      // it is UNDEFINED — the exact platform-scoped call this function always
      // made. It must not be {}: stripe-node identifies an options object by its
      // known keys, so an empty one is read as a stray argument and the call
      // throws "Unknown arguments ([object Object])".
      const acct = routing.requestOptions;

      // Customer lookup/creation is scoped to `acct`, so a direct org's families
      // are Customers on THAT operator's account and never on the platform.
      let customerId: string;
      const existingCustomers = await stripe.customers.list({ email: parent_email, limit: 1 }, acct);
      if (existingCustomers.data.length > 0) {
        customerId = existingCustomers.data[0].id;
      } else {
        const customer = await stripe.customers.create({
          email: parent_email,
          name: parent_name || undefined,
          metadata: { source: 'enrops-installments' },
        }, acct);
        customerId = customer.id;
      }

      const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;
      const fmtDate = (iso: string) =>
        new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      const programNames = line_items.map((l: any) => l.program_name).join(', ');
      const scheduleDescription = `Installment 1 of 3 today (${fmt(firstAmount)}). ` +
        `Then ${fmt(c2.amount_cents)} on ${fmtDate(c2.due_date)} and ` +
        `${fmt(c3.amount_cents)} on ${fmtDate(c3.due_date)}. ` +
        `Card on file will be charged automatically.`;

      const installmentLineItem = {
        price_data: {
          currency: 'usd',
          product_data: {
            name: `${programNames} — Installment 1 of 3`,
            description: scheduleDescription,
          },
          unit_amount: firstAmount,
        },
        quantity: 1,
      };

      // Pass-through: installment 1's SHARE of the registration-level fee as a
      // visible line. Uses the same allocated share as application_fee_amount
      // above, so what the family is charged and what the platform keeps always
      // agree. Installments 2 & 3 take their shares in process-installments.
      const feeLineInst = orgConfig?.fee_pass_through && firstFeeShare > 0
        ? passThroughLineItemForAmount(firstFeeShare)
        : null;
      const installmentLineItems = feeLineInst
        ? [installmentLineItem, feeLineInst]
        : [installmentLineItem];

      // Create the Stripe Checkout session FIRST so we have the session_id to key on
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ['card'],
        line_items: installmentLineItems,
        mode: 'payment',
        // Matches the seat hold. See CHECKOUT_WINDOW_MINUTES.
        expires_at: checkoutExpiresAt(),
        customer: customerId,
        payment_intent_data: {
          setup_future_usage: 'off_session',
          metadata: {
            registration_ids: registration_ids.join(','),
            installment_number: '1',
            total_amount_cents: String(total_cents),
            // C1 accounting-sync standard keys (read by external Stripe→QBO connectors)
            enrops_org_id: orgId ?? '',
            enrops_record_type: 'registration',
            enrops_term: orgTerm,
            // What the application fee recovered towards Stripe's processing
            // cost. Recorded because it CANNOT be recomputed later: the uplift
            // is sized on the registration total, while this charge also
            // carries the pass-through fee line. _shared/upliftTrueUp.ts reads
            // it back to return anything Stripe did not actually charge us.
            [UPLIFT_METADATA_KEY]: String(routing.upliftCents),
          },
          ...connectParams,
        },
        success_url: `${base}${successPath}?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${base}${cancelPath}`,
        metadata: {
          registration_ids: registration_ids.join(','),
          parent_email,
          parent_name: parent_name || '',
          use_installments: 'true',
          schedule_source: 'checkout_schedules',
          installment_2_due_date: c2.due_date,
          installment_3_due_date: c3.due_date,
        },
      }, acct);

      // Record WHERE this charge lives, before the family is redirected.
      // stripe_charge_account_id is NULL for a destination org (the charge is on
      // the platform) and the connected account id for a direct org. Written now
      // rather than derived later from the org's CURRENT stripe_charge_model,
      // because an org that moves to direct charges gets a brand-new connected
      // account and its older sessions/PIs stay on the platform forever.
      // Non-fatal: the session is already live, and every reader falls back to
      // platform scope, which is what a missing row would have meant anyway.
      const { error: chargeRefErr } = await admin
        .from('registrations')
        .update({
          stripe_checkout_session_id: session.id,
          stripe_charge_account_id: acct?.stripeAccount ?? null,
        })
        .in('id', registration_ids);
      if (chargeRefErr) {
        // Do NOT let the family pay against a session we failed to record.
        // For a direct org this row is the only thing checkout-session-status
        // can use to scope its Stripe lookup, and its catch-all fails OPEN to
        // paid:true — so proceeding means an ACH payer whose transfer is still
        // clearing gets shown a settled success page. Expire the session and
        // make them retry, exactly as the schedule-persist failure below does.
        console.error('[create-checkout] failed to record charge account (installments):', chargeRefErr);
        try {
          await stripe.checkout.sessions.expire(session.id, acct);
        } catch (expireErr) {
          console.error('Failed to expire unrecorded session:', expireErr);
        }
        return json({ error: 'Could not start checkout. Please try again.' }, 500);
      }

      // Persist the per-line schedule to checkout_schedules — webhook reads it after payment.
      // margin_cents rides along per entry (money doc item 14) — the SAME
      // shares allocateCartFeeByLine already computed above for charge 1's
      // application_fee_amount, not a second calculation. Only present when
      // scheduleFeeShares was populated (the per-line path).
      //
      // NULL, not 0, on the legacy (no-attribution) request shape: that path
      // still charges a real, nonzero fee via the cartFeeCents/legacyFee
      // branch above, it just cannot say which registration owns which share
      // of it — the exact case migration 20261006d calls "not recorded".
      // `?? 0` here would have recorded a false zero (money enrops did
      // collect, reported as none), which is worse than recording nothing.
      const perLineWithFee = perLine.map((p, i) => ({
        ...p,
        margin_cents: scheduleFeeShares?.get(String(i)) ?? null,
      }));
      const { error: scheduleErr } = await admin.from('checkout_schedules').insert({
        stripe_session_id: session.id,
        organization_id: orgId,
        schedule: { aggregated, per_line: perLineWithFee },
        // Freeze the fee decision the family is agreeing to RIGHT NOW, on the
        // same orgConfig that priced the fee line in this very session (see
        // feeLineInst above) — so the snapshot and what they were shown at
        // checkout can never be two different answers. The webhook copies it
        // onto every installments row; process-installments honours it over
        // live config, which is what stops a later toggle from repricing
        // charges 2 and 3 on a card they have already saved.
        fee_pass_through: !!orgConfig?.fee_pass_through,
        // Freeze WHERE this plan's money goes, for the same reason and in the
        // same breath. Read off the params we are actually sending to Stripe
        // rather than re-derived from org config: re-deriving is how a figure
        // that appears in two places ends up computed two ways, and here the
        // two answers would be "the account this charge transferred to" and
        // "the account this org points at today" — which is exactly the
        // difference this column exists to record.
        //
        // undefined on a DIRECT charge (buildChargeRouting omits transfer_data
        // entirely; that account is recorded as stripe_charge_account_id off
        // the webhook event instead) and on an org with no connected account.
        // `?? null` so the column reads "not recorded" rather than being absent.
        stripe_transfer_destination_id: routing.params.transfer_data?.destination ?? null,
      });

      if (scheduleErr) {
        // Schedule write failed but Stripe session was created. Expire the Stripe
        // session and return an error so the frontend can retry safely.
        console.error('Failed to persist checkout schedule:', scheduleErr);
        try {
          await stripe.checkout.sessions.expire(session.id, acct);
        } catch (expireErr) {
          console.error('Failed to expire orphaned session:', expireErr);
        }
        // intelligence: log the checkout setup failure (fail-safe; IDs/facts only, no PII)
        for (const regId of registration_ids) {
          await logEnrollmentEvent(admin, {
            actionType: ENROLLMENT_ACTIONS.CHECKOUT_FAILED,
            organizationId: orgId,
            registrationId: regId,
            metadata: { stage: 'installment_schedule_persist', use_installments: true },
            dedupeKey: `checkout_failed:${session.id}:${regId}`,
          });
        }
        return json({ error: 'Could not persist installment schedule. Please try again.' }, 500);
      }

      // intelligence: log enrollment initiated (one per registration; fail-safe, never blocks)
      for (const regId of registration_ids) {
        await logEnrollmentEvent(admin, {
          actionType: ENROLLMENT_ACTIONS.INITIATED,
          organizationId: orgId,
          registrationId: regId,
          metadata: { total_cents, use_installments: true, line_item_count: line_items.length },
          dedupeKey: `initiated:${session.id}:${regId}`,
        });
      }

      return json({ url: session.url, sessionId: session.id });
    }

    // STANDARD (NON-INSTALLMENTS) PATH

    // WHEN DOES THIS RUN - the line the family reads on the Stripe page and
    // again on the receipt they keep.
    //
    // It used to be `${l.day_of_week}s` straight off the posted cart. A camp's
    // day_of_week holds only its FIRST day (a camp became a program row on
    // 2026-09-25), so a family buying a Mon-Thu winter camp was charged for
    // "Mondays" - wrong on the page where they pay and wrong on their receipt.
    //
    // DERIVED FROM THE PROGRAM ROW, not from the posted field. This is a money
    // document: what it says was bought should come from the row the charge is
    // for, not from a value a browser hands us. Same rule and same module as the
    // instructor offer emails - campProgram.ts is the one Deno spelling of this,
    // and a second one here is the divergence that produced the bug.
    //
    // FAILS SOFT, DELIBERATELY. A lookup failure falls back to the posted
    // weekday, which is exactly what shipped before this. A description is never
    // worth blocking a family's checkout over.
    //
    // The payment-plan path above needs none of this: its description is the
    // instalment schedule and names no day at all.
    // SCOPED TO THE ORG THE REGISTRATIONS PROVE, never to the ids alone. These
    // program_ids come off the browser's cart, and until this change the field
    // was inert - nothing in this function read it. guardAdmin is service-role
    // and bypasses RLS, so an unscoped `.in('id', ...)` would happily read a
    // DIFFERENT provider's program and print its schedule on this family's
    // receipt. giftOrgId is the organization_id of the registration rows the
    // server itself loaded, with no fallback to another row.
    //
    // A foreign or stale id simply returns no row, which lands on the same
    // posted-weekday fallback as a failed lookup. giftOrgId null means the
    // registration carries no org - already broken for the credit and
    // scholarship paths above - so there is nothing to scope by and nothing
    // trustworthy to look up; the fallback covers it.
    const scheduleLabels = new Map<string, string>();
    {
      const labelIds = [...new Set(
        (line_items as Array<{ program_id?: string }>)
          .map((l) => l.program_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      )];
      if (labelIds.length > 0 && giftOrgId) {
        const { data: labelRows, error: labelErr } = await guardAdmin
          .from('programs')
          .select('id, day_of_week, class_days, first_session_date, end_date')
          .eq('organization_id', giftOrgId)
          .in('id', labelIds);
        if (labelErr) {
          console.warn(
            '[create-checkout] schedule-label lookup failed; falling back to the posted weekday:',
            labelErr.message,
          );
        } else {
          for (const p of (labelRows ?? []) as Array<Record<string, unknown>>) {
            const label = programScheduleLabel(p);
            if (label) scheduleLabels.set(String(p.id), label);
          }
        }
      }
    }

    const stripeLineItems = line_items.map((l: any) => ({
      price_data: {
        currency: 'usd',
        product_data: {
          name: l.program_name,
          description: [
            l.school_name,
            scheduleLabels.get(l.program_id) ?? (l.day_of_week ? `${l.day_of_week}s` : null),
            l.start_time,
            l.child_label,
            // "Early drop-off + late pickup" (create-registration's line; the
            // amount above already includes them).
            // Browser text, so only the two fixed wordings pass - a family
            // can't write their own words onto the operator's Stripe line.
            typeof l.addons_label === 'string'
              && /^(Early drop-off|Late pickup)( \+ (Early drop-off|Late pickup))?$/.test(l.addons_label)
              ? l.addons_label : null,
          ]
            .filter(Boolean)
            .join(' — '),
        },
        unit_amount: l.amount_cents,
      },
      quantity: 1,
    }));

    // v13: Look up the org's Connect config so we can route the destination
    // charge correctly. Fee is computed against total_cents (the full cart).
    const adminStd = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: regForOrgStd } = await adminStd
      .from('registrations')
      .select(`
        organization_id,
        organizations:organization_id (
          stripe_account_id,
          stripe_charges_enabled,
          statement_descriptor_suffix,
          name,
          platform_fee_card_pct,
          platform_fee_ach_pct,
          platform_fee_cap_cents,
          platform_fee_ach_cap_cents,
          platform_fee_override_until,
          platform_fee_floor_cents,
          fee_pass_through,
          stripe_fee_payer,
          active_registration_term,
          instructor_pay_model,
          stripe_charge_model
        )
      `)
      .eq('id', registration_ids[0])
      .single();
    const orgIdStd = regForOrgStd?.organization_id || null;
    // The org may be on negotiated terms with an END DATE. resolveFeeConfig
    // substitutes the platform defaults once that date has passed, and is a
    // no-op for every org today (all override_until are NULL). A NEW checkout
    // is correctly priced at TODAY's terms - the plan-in-flight case is
    // process-installments, which deliberately resolves as of the plan's
    // start instead. See _shared/feeConfig.ts.
    const orgConfigStdRaw = (regForOrgStd?.organizations ?? null) as ConnectOrgConfig | null;
    const orgConfigStd = orgConfigStdRaw
      ? withResolvedFee(orgConfigStdRaw, await loadPlatformFeeDefaults(guardAdmin))
      : null;
    const orgTermStd = (regForOrgStd?.organizations as { active_registration_term?: string | null } | null)?.active_registration_term ?? '';

    // ── PAYMENT GATE: no Stripe, no charge ────────────────────────────────
    // Without a connected account buildConnectChargeParams returns {}, which is
    // a PLAIN PLATFORM CHARGE — the family pays successfully and the money lands
    // in the ENROPS balance, not the provider's, with no transfer and nothing
    // linking it back to them. That is a silent mis-routing of someone else's
    // revenue, so it is refused here rather than nudged.
    //
    // This is the AUTHORITATIVE check (the UI block is only a courtesy). It runs
    // AFTER the org row is reloaded server-side, so a tampered client can't
    // bypass it. Connected orgs (J2S and every live provider) are unaffected.
    if (!orgConfigStd?.stripe_charges_enabled) {
      console.warn(
        `[create-checkout] BLOCKED: org ${orgIdStd ?? '(unknown)'} has no Stripe account accepting charges. ` +
        `Refusing to route this payment to the platform balance.`,
      );
      return json({
        error: 'This provider is not set up to take payments yet. Please contact them directly.',
        code: 'stripe_not_connected',
      }, 409);
    }

    // The family picks card vs bank transfer BEFORE redirecting (passed as
    // payment_method), so we build a SINGLE-method Checkout Session and compute
    // the fee for exactly that method. This is required for correctness: a Session
    // sets application_fee_amount ONCE, before the customer chooses, and card vs
    // ACH carry very different Stripe-fee recovery (card ~2.9%+30¢ vs ACH ~0.8%,
    // $5 cap). Offering both in one session would over- or under-collect on the
    // method that wasn't used to compute the fee. Default to card; installments
    // are always card-only (handled above, off-session ACH debits out of scope).
    const selectedMethod: 'card' | 'us_bank_account' =
      payment_method === 'us_bank_account' ? 'us_bank_account' : 'card';

    // THE TWO FEE BASES ARE DIFFERENT, DELIBERATELY (Jessica, 2026-09-08):
    //
    //   enrops margin      -> total_cents ONLY. Enrops takes nothing off a gift.
    //   Stripe-fee uplift  -> total_cents + the gift. Stripe charges its fee on
    //                         the WHOLE charge; leaving the gift out of the base
    //                         would make Enrops eat ~2.9% of every donation on a
    //                         destination charge (which is what J2S is).
    //
    // buildChargeRouting already has the lever for exactly this shape:
    // marginOverrideCents replaces the margin component and leaves the uplift
    // computed on the amount passed in. Using it, rather than a second fee
    // calculation here, is what keeps the rule in ONE place.
    //
    // With no gift, chargeBase === total_cents and the override equals what the
    // function would have computed anyway, so every existing charge is
    // byte-for-byte unchanged.
    // CREDIT COMES OFF THE BASE BEFORE THE FEE IS SIZED. The money doc,
    // section 6: "The fee is charged once per dollar of family money. A credit
    // spent on a new registration does not carry a second fee on the same
    // dollars." Those dollars already paid an enrops fee when they were first
    // charged, so sizing the fee on the full price would bill the family twice
    // for the same money.
    const creditAppliedStd = creditPlan.totalCents;
    const chargeBaseStd = total_cents - creditAppliedStd + gift.chargedCents;

    // THE MARGIN IS NOW ALWAYS AN OVERRIDE, and that is the change.
    //
    // buildChargeRouting derives the margin from the amount it is handed, and
    // an amount cannot express a per-line fee: six children at $228 and one
    // child at $1,368 are the same number to it, and section 4 says they owe
    // very different fees. So the fee is computed from the LINES and passed
    // in. Previously the override existed only to keep a donation out of the
    // margin base; that is still true and now rides along inside the same
    // number instead of being a second code path.
    //
    // regAmtRows, not line_items. These are the amounts the SERVER holds for
    // these registrations - line_items is the client's copy, and while the
    // price guard above proves the two agree in TOTAL, it does not prove they
    // agree line by line, which is exactly what a per-line fee depends on. A
    // client that moved $100 from one line to another would pass the guard and
    // change what it owes.
    //
    // AND EACH LINE IS NET OF ITS OWN CREDIT, matched BY REGISTRATION ID, never
    // by position. The allocation and these rows both carry real ids, so the
    // two are joined on identity; line_items has no id at all, which is why the
    // credit never touches it. A per-line fee computed on a gross line would
    // charge a family whose credit covered a child in full a fee on a class
    // they paid nothing new for.
    const creditByRegStd = new Map<string, number>(
      (creditPlan.alloc?.entries ?? []).map((e) => [e.registrationId, e.creditCents]),
    );
    const cartLinesStd = (regAmtRows || []).map((r) => ({
      registrationId: r.id as string,
      amountCents: Math.max(
        0,
        ((r.amount_cents as number) || 0) - (creditByRegStd.get(r.id as string) ?? 0),
      ),
    }));
    // Per-registration shares, same lines same order — so a multi-child cart's
    // charge can be attributed back to each registration (money doc item 14)
    // instead of recording the whole charge's fee once per line it covers.
    // cartFeeStd is their sum, not a second calculation: cartFeeCents IS
    // feePerLine reduced, so summing what we already computed per line keeps
    // the two numbers identical by construction rather than by two calls that
    // happen to agree.
    const feeSharesStd = orgConfigStd ? feePerLine(cartLinesStd, selectedMethod, orgConfigStd) : [];
    const cartFeeStd = feeSharesStd.reduce((s, f) => s + f, 0);
    const feeByRegStd = new Map<string, number>(
      feeSharesStd.map((cents, i) => [cartLinesStd[i].registrationId, cents]),
    );
    const marginBaseStd = orgConfigStd ? cartFeeStd : undefined;
    const routingStd = buildChargeRouting(chargeBaseStd, selectedMethod, orgConfigStd, orgIdStd, marginBaseStd);
    if (routingStd.blocked) {
      console.warn(`[create-checkout] BLOCKED (direct): ${routingStd.blocked}`);
      return json({
        error: 'This provider is not set up to take payments yet. Please contact them directly.',
        code: 'stripe_not_connected',
      }, 409);
    }
    const connectParamsStd = routingStd.params;
    // undefined (never {}) for a destination org — the platform-scoped call
    // this always made. See the installments branch above for why {} breaks.
    const acctStd = routingStd.requestOptions;

    // Pass-through: when the operator opts in (fee_pass_through), add the platform
    // fee as a visible "Platform fee" line so the family covers it — computed for
    // the SAME method as application_fee_amount above, so the two always agree.
    if (orgConfigStd) {
      // cartFeeStd, NOT a fee recomputed from an amount. It is the same number
      // handed to buildChargeRouting above, so the line the family pays and
      // the fee enrops keeps are the SAME VALUE, not two calculations that
      // happen to agree. That was already the intent; it is now structural.
      //
      // And it still excludes the gift, for the reason the old comment gave: a
      // pass-through org's families must not be charged an enrops service fee
      // on top of their own donation. cartLinesStd is registrations only.
      const feeLineStd = orgConfigStd.fee_pass_through
        ? passThroughLineItemForAmount(cartFeeStd)
        : null;
      if (feeLineStd) stripeLineItems.push(feeLineStd);
    }

    // The gift line goes on LAST, after the price guard has already compared
    // line_items against the registration rows and after the fee line is placed,
    // so it reads at the bottom of the Stripe page the way it reads on StepPay.
    const giftLine = scholarshipLineItem(gift, orgConfigStd?.name ?? null);
    if (giftLine) stripeLineItems.push(giftLine);

    // C1: every charge carries accounting-sync metadata so external Stripe→QBO
    // connectors can categorize it. Metadata lands on payment_intent_data so it
    // reaches the CHARGE (what connectors read), not just the session. Session
    // metadata below is unchanged (the webhook reads that). Metadata is always
    // present, so payment_intent_data is always non-empty (no empty-object risk).
    const piData = {
      ...connectParamsStd,
      metadata: {
        registration_ids: registration_ids.join(','),
        enrops_org_id: orgIdStd ?? '',
        enrops_record_type: 'registration',
        enrops_term: orgTermStd,
        // The gift rides on THIS charge, so the charge-level copy has to carry
        // it too. Without these a $327.72 charge containing a $25.73 donation
        // reaches a Stripe->QBO connector labelled purely 'registration', and
        // the whole amount books as program revenue - exactly the
        // miscategorisation the C1 metadata above exists to prevent.
        enrops_donation_gift_cents: gift.giftCents > 0 ? String(gift.giftCents) : '',
        enrops_donation_covered_fee_cents: gift.coveredFeeCents > 0 ? String(gift.coveredFeeCents) : '',
        // What the application fee recovered towards Stripe's processing cost.
        // Recorded because it CANNOT be recomputed later: the uplift is sized
        // on chargeBaseStd, while the charge Stripe bills also carries the
        // pass-through fee line. _shared/upliftTrueUp.ts reads it back to
        // return anything Stripe did not actually charge us.
        [UPLIFT_METADATA_KEY]: String(routingStd.upliftCents),
      },
    };

    // --- THE CREDIT DISCOUNT AND ITS HOLD --------------------------------------
    // The credit is expressed to Stripe as a one-shot coupon rather than by
    // quietly shrinking the line amounts, for two reasons. The family SEES
    // "Account credit" and the amount on the Stripe page and on the Stripe
    // receipt, which is what section 6 asks for; and the line items keep saying
    // what each class actually costs, so a receipt still reconciles against the
    // programme's price.
    //
    // The coupon can never eat a donation: the allocation above only ever draws
    // against registration lines, so amount_off is at most the registrations'
    // subtotal and the gift is always paid in real money.
    const creditAllocEncoded = creditPlan.alloc && creditAppliedStd > 0
      ? encodeCreditAllocation(creditPlan.alloc)
      : '';
    // Same 500-char Stripe metadata cap as credit_alloc below, and the same
    // drop-not-truncate rule — a half-written map would misattribute money
    // rather than just go unrecorded. Computed here (not inline in the
    // metadata object) so the overflow case can be logged exactly like
    // credit_alloc's, which this had been missing.
    const lineFeesEncoded = encodeLineFees(feeByRegStd);
    if (lineFeesEncoded.length > 500) {
      console.warn(
        `[create-checkout] per-registration fee map for session is ${lineFeesEncoded.length} chars ` +
        `and will not fit in Stripe metadata; platform_fee_charged_cents will be left unrecorded for ` +
        `every registration on this charge (charge itself is unaffected).`,
      );
    }
    if (creditAllocEncoded.length > 500) {
      console.warn(
        `[create-checkout] credit allocation for ${creditPlan.key} is ${creditAllocEncoded.length} ` +
        `chars and will not fit in Stripe metadata; the webhook's self-healing fallback is off for ` +
        `this checkout (capture still works).`,
      );
    }
    let creditCoupon: { id: string } | null = null;
    if (creditAppliedStd > 0) {
      // HOLD FIRST, THEN DISCOUNT WHAT WAS ACTUALLY HELD. The other order - the
      // one this code had - creates the coupon from a PLANNED figure read
      // seconds earlier, and those seconds contain a fee calculation, a config
      // read and a Stripe round-trip.
      //
      // apply_family_credit DOES NOT RAISE when it can only get part of what
      // was asked: it returns a smaller applied_cents. Checking only the error
      // therefore misses the whole failure. Two tabs on different carts both
      // read $300 available; the first holds it; the second's hold quietly
      // returns 0 while its session is still discounted $300, and the family
      // pays $300 less than they owe with nothing recording it.
      //
      // So the hold is taken first and its RETURN VALUE is the source of truth.
      let heldTotal = 0;
      for (const entry of creditPlan.alloc!.entries) {
        if (entry.creditCents <= 0) continue;
        const { data: holdRows, error: holdErr } = await guardAdmin.rpc('apply_family_credit', {
          p_organization_id: orgIdStd,
          p_parent_id: creditPlan.parentId,
          p_registration_id: entry.registrationId,
          p_amount_needed_cents: entry.creditCents,
          p_application_key: creditPlan.key,
          p_kind: 'reserved',
          // THE HOLD MUST OUTLIVE THE SESSION, the same invariant line 109
          // states for the seat hold, and for the same reason. This stamp is
          // taken here; the Stripe session's expires_at is computed further
          // down, AFTER a coupon round-trip - so an exactly-equal window means
          // the credit becomes spendable again a few hundred milliseconds
          // before the page that depends on it dies. A second tab opened in
          // that gap takes the balance, and completing the first, still-live
          // page then captures a lapsed hold: v_room resolves to 0, the
          // reservation is deleted, and the family is charged a price
          // discounted by credit that was never spent. The surplus costs
          // nothing - release and capture both handle a hold that outlives
          // its session.
          p_hold_minutes: CREDIT_HOLD_MINUTES,
        });
        creditPlan.held = true;
        if (holdErr) {
          console.error('[create-checkout] could not hold the family credit:', holdErr.message);
          await releaseCreditHold(guardAdmin, creditPlan.key);
          return json({
            error: 'We could not apply your account credit just now. Please try again.',
            credit_failed: true,
          }, 409);
        }
        const row = Array.isArray(holdRows) ? holdRows[0] : holdRows;
        heldTotal += Number((row as { applied_cents?: number } | null)?.applied_cents ?? 0);
      }

      // THE PRICE WAS BUILT ON creditAppliedStd, so anything else is a price we
      // cannot honour. The fee, the charge base and the line amounts were all
      // computed from the planned figure further up; re-deriving them here
      // would be a second pricing path, and charging the planned discount while
      // holding less would give the family a discount the business funds.
      //
      // Refusing costs one retry, and the retry is CORRECT rather than lucky:
      // the release below puts the partial hold back, so the next attempt reads
      // a true balance. This is the same shape as the zero-dollar path's FC014.
      if (heldTotal !== creditAppliedStd) {
        console.warn(
          `[create-checkout] credit moved under this checkout: planned ${creditAppliedStd}, ` +
          `held ${heldTotal} for ${creditPlan.key}. Refusing rather than discounting what is not held.`,
        );
        await releaseCreditHold(guardAdmin, creditPlan.key);
        return json({
          error: 'Your account credit changed while you were checking out. Please try again and we will re-apply it.',
          credit_failed: true,
        }, 409);
      }

      try {
        creditCoupon = await stripe.coupons.create({
          amount_off: heldTotal,
          currency: 'usd',
          duration: 'once',
          max_redemptions: 1,
          name: 'Account credit',
          metadata: {
            enrops_credit_key: creditPlan.key,
            enrops_org_id: orgIdStd ?? '',
          },
        }, acctStd);
      } catch (couponErr) {
        // REFUSE, do not quietly charge full price. The family was shown a
        // credit on the Pay step; taking the full amount instead would be the
        // silent failure that costs them money and tells them nothing. The hold
        // is given back so the retry sees their credit again.
        console.error('[create-checkout] could not create the credit discount:', couponErr);
        await releaseCreditHold(guardAdmin, creditPlan.key);
        return json({
          error: 'We could not apply your account credit just now. Please try again.',
          credit_failed: true,
        }, 503);
      }
    }

    let session;
    try {
      session = await stripe.checkout.sessions.create({
      // Single method, chosen by the family up front, so application_fee_amount
      // (set above with selectedMethod) matches what Stripe actually charges.
      // us_bank_account requires a Customer to store the debit mandate, so
      // customer_creation:'always' below covers the ACH case.
      payment_method_types: [selectedMethod],
      line_items: stripeLineItems,
      mode: 'payment',
      // The credit, shown to the family as a discount rather than hidden in a
      // shrunken price. Omitted entirely (not an empty array) when there is no
      // credit, so every existing checkout builds the identical request.
      ...(creditCoupon ? { discounts: [{ coupon: creditCoupon.id }] } : {}),
      // Matches the seat hold. See CHECKOUT_WINDOW_MINUTES.
      //
      // THE CREDIT HOLD DELIBERATELY OUTLIVES THIS by CREDIT_HOLD_SURPLUS_MINUTES.
      // This comment used to say it used the SAME window, "because the minute
      // the family can no longer pay this session is the minute their credit
      // should be theirs to spend again" - which sounds right and is wrong.
      // Equal is not good enough: this expiry is computed after a Stripe
      // coupon round-trip, so an equal window frees the credit a moment BEFORE
      // the page that depends on it dies, and a second tab opened in that gap
      // can take it while the first session is still payable. See the hold
      // call for the whole failure.
      //
      // ACH IS NOT SHORTENED BY THIS. expires_at governs how long the family has
      // to SUBMIT the checkout, not how long a submitted bank transfer takes to
      // settle. Once they submit, the registration carries
      // ach_payment_state='processing' and registration_holds_seat holds the seat
      // for the whole 1-3 day settlement regardless of age - which is what the
      // Pay step promises them.
      expires_at: checkoutExpiresAt(),
      customer_email: parent_email,
      customer_creation: 'always',
      success_url: `${base}${successPath}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${base}${cancelPath}`,
      metadata: {
        registration_ids: registration_ids.join(','),
        parent_email,
        parent_name: parent_name || '',
        // Read by stripe-webhook to decide whether to look for a donation row
        // at all, and by the receipt so its line items add up to the total.
        // Empty string (not '0') when there is no gift, so the webhook's
        // existing metadata parsing sees nothing new.
        donation_gift_cents: gift.giftCents > 0 ? String(gift.giftCents) : '',
        donation_covered_fee_cents: gift.coveredFeeCents > 0 ? String(gift.coveredFeeCents) : '',
        // The webhook turns the hold into a spend using THIS key, and the
        // allocation rides with it so the webhook never has to re-derive a
        // money split that was already decided here. Empty strings when no
        // credit was used, so the existing metadata parsing sees nothing new.
        credit_key: creditAppliedStd > 0 ? creditPlan.key : '',
        credit_cents: creditAppliedStd > 0 ? String(creditAppliedStd) : '',
        // Stripe caps a metadata VALUE at 500 characters, and this one grows
        // with the cart (about 45 per registration that took credit, so it
        // fits ten). Past that it is dropped rather than truncated: a
        // half-written allocation would be read back as a real one and restore
        // the wrong amounts.
        //
        // WHAT DROPPING IT COSTS, stated accurately - an earlier version of
        // this comment said "only the webhook's self-healing fallback", and
        // that was wrong in a way that lost a family money. Capture is keyed on
        // credit_key alone and is unaffected. The self-heal does lose its
        // input. The ACH-bounce restore USED to lose its input too, which meant
        // a big cart's credit was taken and never returned; that path now reads
        // the movements instead, so it no longer depends on this field.
        credit_alloc: creditAllocEncoded.length <= 500 ? creditAllocEncoded : '',
        // Per-registration enrops margin for THIS charge (money doc item 14),
        // read back by the webhook when it confirms the registrations — see
        // _shared/cartFee.ts for why this rides on metadata instead of being
        // recomputed there. lineFeesEncoded is capped and logged above.
        [LINE_FEE_METADATA_KEY]: lineFeesEncoded.length <= 500 ? lineFeesEncoded : '',
      },
      payment_intent_data: piData,
    }, acctStd);
    } catch (sessionErr) {
      // The session never came into being, so the credit behind its price must
      // not stay held. Releasing touches ONLY reservations, so there is nothing
      // here that could claw back a spend.
      await releaseCreditHold(guardAdmin, creditPlan.key, creditPlan.held);
      throw sessionErr;
    }

    // Record WHERE this charge lives, before the family is redirected. See the
    // installments branch above for why this is written now instead of being
    // derived later from the org's current stripe_charge_model.
    const { error: chargeRefErrStd } = await adminStd
      .from('registrations')
      .update({
        stripe_checkout_session_id: session.id,
        stripe_charge_account_id: acctStd?.stripeAccount ?? null,
      })
      .in('id', registration_ids);
    if (chargeRefErrStd) {
      // Same reasoning as the installments branch: an unrecorded session leaves
      // checkout-session-status unable to scope a direct org's lookup, and it
      // fails OPEN to paid:true. Expire and make them retry.
      console.error('[create-checkout] failed to record charge account:', chargeRefErrStd);
      try {
        await stripe.checkout.sessions.expire(session.id, acctStd);
      } catch (expireErr) {
        console.error('Failed to expire unrecorded session:', expireErr);
      }
      // The session is being killed, so the credit behind its price goes back.
      await releaseCreditHold(adminStd, creditPlan.key, creditPlan.held);
      return json({ error: 'Could not start checkout. Please try again.' }, 500);
    }

    // The gift's ledger row, written BEFORE the family reaches Stripe and
    // settled by the webhook. Pending, because nothing has been paid yet.
    //
    // A failed insert EXPIRES the session rather than letting the charge go
    // ahead. That is the safe direction: an unrecorded gift is money taken with
    // no row to credit the fund, findable afterwards only by reading Stripe by
    // hand. Blocking costs the family one retry.
    if (gift.chargedCents > 0) {
      const { error: giftErr } = await adminStd.from('donations').insert({
        organization_id: orgIdStd,
        gift_cents: gift.giftCents,
        covered_fee_cents: gift.coveredFeeCents,
        status: 'pending',
        source: 'checkout',
        donor_email: parent_email || null,
        donor_name: parent_name || null,
        registration_ids,
        stripe_checkout_session_id: session.id,
        stripe_charge_account_id: acctStd?.stripeAccount ?? null,
      });
      if (giftErr) {
        console.error('[create-checkout] failed to record donation:', giftErr);
        try {
          await stripe.checkout.sessions.expire(session.id, acctStd);
        } catch (expireErr) {
          console.error('Failed to expire session after donation insert failure:', expireErr);
        }
        await releaseCreditHold(adminStd, creditPlan.key, creditPlan.held);
        return json({ error: 'Could not add your donation right now. Please try again.' }, 500);
      }
    }

    // intelligence: log enrollment initiated (one per registration; fail-safe, never blocks)
    for (const regId of registration_ids) {
      await logEnrollmentEvent(adminStd, {
        actionType: ENROLLMENT_ACTIONS.INITIATED,
        organizationId: orgIdStd,
        registrationId: regId,
        metadata: { total_cents, use_installments: false, line_item_count: line_items.length },
        dedupeKey: `initiated:${session.id}:${regId}`,
      });
    }

    return json({ url: session.url, sessionId: session.id });
  } catch (err) {
    console.error('create-checkout error:', err);
    return json({ error: (err as Error).message }, 500);
  }
});
