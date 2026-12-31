// stripe-webhook v21 — PATCH 14 (2026-07-28)
// v21: charge.refunded — Arielle's v4 section 3. Catches refunds an operator
//      issues in their OWN Stripe dashboard, which were previously invisible:
//      the registration stayed 'paid' and Enrops kept a platform fee on a
//      program the family no longer had. Records the refund, fires the
//      session-prorated application-fee refund, advances payment_status, and
//      logs the operator's reason for reporting only. See handleChargeRefunded.
//
//      CONFIG, NOT CODE (same shape as the v20 note below): charge.refunded
//      must be added to BOTH webhook destinations — the platform one for
//      destination orgs, and the Connected-accounts one for direct orgs, whose
//      charges live on the connected account. Subscribing to only one silently
//      covers only half the operators.
//
// stripe-webhook v20 — PATCH 13 (2026-07-27)
// v20: Stripe direct charges (migration Phase 2).
//      A direct charge is created ON the connected account, so ALL of its
//      events — including checkout.session.completed — are CONNECTED-ACCOUNT
//      events. Two consequences:
//        1. CONFIG, NOT CODE: the "Connected accounts" webhook destination must
//           subscribe to checkout.session.completed (and the async_payment_*
//           events). It was created for account.updated only. If it doesn't,
//           a direct org's families are charged and their registrations are
//           NEVER marked paid — no confirmation email, no installment rows,
//           and nothing in this function ever runs to tell us. Verified by a
//           real staging charge, not by reading the dashboard.
//        2. Any Stripe API call made while handling such an event must be
//           scoped with {stripeAccount: event.account}. event.account is set
//           only for connected-account events, so destination orgs (J2S) keep
//           the platform-scoped call unchanged.
//      No DB writes changed: registration/installment rows are ours and are
//      keyed the same way regardless of charge model.
//
// v19 — PATCH 12 (2026-05-29)
// v19: Enrops-as-platform path for instructor pay.
//      - account.updated: if the connected-account ID doesn't match an
//        operator (organizations.stripe_account_id), try matching it to an
//        instructor under the Enrops platform (contractor_onboarding_status.
//        stripe_connect_account_id WHERE org.instructor_pay_model =
//        'enrops_platform'). Runs the same status / gate-check logic the
//        instructor webhook uses for legacy_own_platform.
//      - transfer.reversed: route to shared handler (covers payouts created
//        via stripe.transfers.create with stripeAccount=operator_acct).
//      Together these make new tenants (default 'enrops_platform') run a
//      self-serve flow with no separate instructor-pay Stripe platform —
//      Enrops's main Stripe IS the platform. J2S stays on the legacy
//      route via stripe-connect-instructor-webhook.
//
// v18: Operator-side Stripe Connect events.
//      Adds handlers for account.updated and account.application.deauthorized.
//      Updates organizations.stripe_charges_enabled / stripe_payouts_enabled /
//      stripe_account_status based on Stripe's account state. Idempotency via
//      organizations.stripe_last_account_event_id (mirrors instructor-side
//      pattern in stripe-connect-instructor-webhook).
//
//      IMPORTANT: This webhook endpoint must be configured in the Stripe
//      Connect platform settings to "listen to events on connected accounts"
//      in addition to platform events. Otherwise Connect events never arrive.
//
// v17: Bug A fix — per-child installment attribution.
//      Reads schedule from checkout_schedules table (keyed by session_id) and
//      inserts N×3 installment rows (one per registration × charge), allowing
//      proper per-child cancellation/refund handling. Falls back to old behavior
//      if schedule_source != 'checkout_schedules' (legacy session compatibility).
// v16: Confirmation email now includes end_time, arrival/dismissal instructions.
//      Fixed support email to info@journeytosteam.com. Email-safe table layout.
// v15: Auto-create parent auth account after payment + send magic-link email.
//      Multi-tenant operator alert emails.
// v14: Fixed payment_method_id storage bug.
// v13: Installments support.
// v12: Fixed confirmation email copy.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import Stripe from 'https://esm.sh/stripe@14.14.0?target=deno';
import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { loadOrgBrand, formatFromAddress, renderSignatureBlock, OrgBrand } from '../_shared/orgBrand.ts';
import { renderPlatformFooterHtml, renderPlatformFooterText } from '../_shared/platformFooter.ts';
import { buildIcs, googleCalendarUrl, toBase64, calendarEventsFromRegistrations } from '../_shared/calendarInvite.ts';
import { venueLabel } from '../_shared/roomLabel.ts';
import { applyStripeAccountStatus } from '../_shared/stripeAccountStatus.ts';
import { mapOperatorAccountStatus } from '../_shared/operatorAccountStatus.ts';
import { runGateCheck } from '../_shared/gateCheck.ts';
import { handleTransferReversed as sharedHandleTransferReversed } from '../_shared/handleTransferReversed.ts';
import { logEnrollmentEvent, ENROLLMENT_ACTIONS } from '../_shared/logEnrollmentEvent.ts';
import { findAuthUserByEmail } from '../_shared/findAuthUserByEmail.ts';
import { computeMarginRefund } from '../_shared/refundFeeSplit.ts';
import { loadProration } from '../_shared/refundFeeProration.ts';
import { readChargeFeeFacts, FEE_REFUND_SOURCE_KEY, FEE_REFUND_REGISTRATION_KEY } from '../_shared/chargeFeeFacts.ts';
import { runUpliftTrueUpForOrg } from '../_shared/upliftTrueUp.ts';
import { feeReturnOutcome } from '../_shared/feeReturnOutcome.ts';
import { allocateRefundAcrossRegistrations } from '../_shared/refundAllocation.ts';
import { type OwnRefundRow, ownRefundTarget, resolveOwnRefund } from '../_shared/ownRefund.ts';
import { sendRefundReceipt } from '../_shared/refundReceipt.ts';
import { receiptFeeCents } from '../_shared/receiptFee.ts';
import { cartFeeCents, decodeLineFees, LINE_FEE_METADATA_KEY } from '../_shared/cartFee.ts';
import { resolveFeeConfig, loadPlatformFeeDefaults } from '../_shared/feeConfig.ts';
import { isEmailAllowed } from '../_shared/emailGuard.ts';
import { sendRegisteredInvites } from '../_shared/otherParent.ts';
import { logTransactionalSend, formatSendError } from '../_shared/sendLog.ts';
import { maybeAlertOperatorFlagged } from '../_shared/operatorFlagAlert.ts';
import { resolveChargeOwner, handleEarlyFraudWarning } from '../_shared/fraudWarningAlert.ts';
import { alertMarginShortfall } from '../_shared/marginShortfallAlert.ts';
import { decodeCreditAllocation } from '../_shared/creditAllocation.ts';
import {
  settlementForCheckoutCompleted,
  SETTLEMENT_ON_ASYNC_SUCCESS,
  SETTLEMENT_ON_ASYNC_FAILURE,
} from '../_shared/achSettlement.ts';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, {
  apiVersion: '2023-10-16',
  httpClient: Stripe.createFetchHttpClient(),
});

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// Primary secret: the "Enrops registration webhook" destination
// (Your account scope) — handles checkout.session.completed.
const STRIPE_WEBHOOK_SECRET = Deno.env.get('STRIPE_WEBHOOK_SECRET')!;
// Secondary secret: the "Connected accounts" scope destination — handles
// account.updated and account.application.deauthorized for Express
// connected accounts. Optional; if unset, only the primary secret is tried.
const STRIPE_WEBHOOK_SECRET_CONNECT = Deno.env.get('STRIPE_WEBHOOK_SECRET_CONNECT') || null;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')!;
// All FROM/reply-to addresses come from loadOrgBrand(). Alert RECIPIENTS come
// from brand.tenant_alert_email and never cascade to the platform - see
// sendOperatorAlert. A `PLATFORM_ALERT_DEFAULT = 'alerts@enrops.com'` constant
// used to sit here; it was already unreferenced, and leaving a platform address
// lying next to this code is how a tenant alert finds its way back to us.
// Per-environment site origin. Staging Supabase sets PUBLIC_SITE_URL to the staging
// site so the account-ready email's dashboard/login links point at staging, not prod.
// Defaults to prod (this webhook fires on real payments).
const PUBLIC_SITE_URL = (Deno.env.get('PUBLIC_SITE_URL') ?? 'https://enrops.com').replace(/\/+$/, '');

interface PerLineEntry {
  installment_number: number;
  registration_id: string;
  amount_cents: number;
  due_date: string;
  // The enrops margin this exact (registration, installment) line carries —
  // see create-checkout's allocateCartFeeByLine call. Absent (schedule row
  // from before this field existed) or explicitly null (the legacy
  // no-attribution request shape, which still charged a real fee but cannot
  // say which registration owns which share of it) both mean "not recorded".
  // Never 0 unless the fee genuinely was zero.
  margin_cents?: number | null;
}

serve(async (req) => {
  const signature = req.headers.get('stripe-signature');
  if (!signature) return new Response('Missing signature', { status: 400 });

  const rawBody = await req.text();
  let event: Stripe.Event;

  try {
    event = await stripe.webhooks.constructEventAsync(rawBody, signature, STRIPE_WEBHOOK_SECRET);
  } catch (primaryErr) {
    // Try the secondary "Connected accounts" destination secret if configured.
    // Stripe sends Connect events from a separate destination with its own
    // signing secret; one of the two secrets will verify any given event.
    if (STRIPE_WEBHOOK_SECRET_CONNECT) {
      try {
        event = await stripe.webhooks.constructEventAsync(rawBody, signature, STRIPE_WEBHOOK_SECRET_CONNECT);
      } catch (secondaryErr) {
        console.error('Webhook signature failed against both secrets:', {
          primary: (primaryErr as Error).message,
          secondary: (secondaryErr as Error).message,
        });
        return new Response(`Invalid signature: ${(secondaryErr as Error).message}`, { status: 400 });
      }
    } else {
      console.error('Webhook signature failed:', (primaryErr as Error).message);
      return new Response(`Invalid signature: ${(primaryErr as Error).message}`, { status: 400 });
    }
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;

      // A CARD UPDATE IS NOT A PURCHASE. parent-update-card opens a session in
      // `setup` mode, which completes through this same event but carries no
      // registration_ids, no payment and no donation - so it has to divert
      // BEFORE the first line that assumes a purchase. settleDonation below is
      // the first of those, and everything after it reads payment metadata that
      // a setup session does not have.
      //
      // Deliberately this event rather than setup_intent.succeeded: this one is
      // already subscribed and already arrives, for connected accounts as well
      // as the platform. Depending on a new event type would have meant the
      // whole feature hanging on a Stripe endpoint setting nobody can see from
      // the code.
      if (session.mode === 'setup') {
        await handleCardUpdate(admin, stripe, event, session);
        return new Response('ok', { status: 200 });
      }

      const meta = session.metadata || {};
      const regIds = (meta.registration_ids || '').split(',').filter(Boolean);
      const parentEmail = session.customer_email || meta.parent_email;
      const parentName = meta.parent_name || '';
      const useInstallments = meta.use_installments === 'true';

      // Settle the gift FIRST, before any guard that can return or skip.
      //
      // This lived after sendConfirmationEmail, which sits inside
      // `if (parentEmail && regs?.length)` - so a paid card gift whose
      // registration lookup came back empty was charged by Stripe and left
      // 'pending' in the ledger forever, with the money visible only in Stripe.
      // The two ACH branches below were already written to settle before their
      // early return; this, the common path, was the one place that was not.
      //
      // Settled against Stripe's OWN payment_status rather than the mere fact of
      // a completed session: for a card those are the same thing, but an ACH
      // debit completes days before it clears, and async_payment_succeeded /
      // _failed below is where that lands.
      await settleDonation(
        admin,
        session.id,
        session.payment_status === 'paid' ? 'paid' : 'processing',
        (session.payment_intent as string) || null,
      );

      if (!regIds.length) {
        console.warn('Webhook: no registration_ids in metadata');
        return new Response('ok', { status: 200 });
      }

      // Look up org and load full brand context (FROM, colors, logo, alert email).
      //
      // parent_id rides along for the credit capture below: a family credit is
      // keyed on (organization_id, parent_id), and apply_family_credit proves
      // the registration really belongs to that pair before it spends anything.
      // create-checkout refuses to apply credit to a cart whose registrations
      // disagree about whose they are, so one lookup answers for the cart - and
      // if that ever stopped being true the RPC raises FC013 rather than
      // spending the wrong family's balance.
      const { data: regForOrg, error: regForOrgErr } = await admin
        .from('registrations').select('organization_id, parent_id').eq('id', regIds[0]).single();
      const orgId = regForOrg?.organization_id;
      const cartParentId = (regForOrg as { parent_id?: string | null } | null)?.parent_id ?? null;
      // A FAILED READ HERE POISONS THE SHORTFALL VERDICT further down. Without
      // a parent id the self-heal's apply_family_credit raises FC013 on every
      // leg, `recovered` stays 0, and the operator is emailed that the business
      // absorbed the whole discount - when the credit may have been perfectly
      // recoverable and nothing was actually wrong. Recorded so that verdict
      // can say it is unsure rather than assert a figure it cannot support.
      if (regForOrgErr) {
        console.error(
          `[webhook] could not resolve org/parent for ${regIds[0]}:`,
          regForOrgErr.message,
        );
      }

      const brand = await loadOrgBrand(admin, orgId);
      // The tenant's OWN inbox, or null. NOT brand.alert_email: every alert
      // below names a paying family (their registration IDs, their name, their
      // email address) or the provider's Stripe internals, and alert_email
      // cascades tenant -> Enrops -> a hardcoded Enrops address. On an org with
      // no address of its own that cascade forwarded one provider's customers
      // to us. Each send site checks this and refuses loudly instead.
      //
      // Refusing does not lose the signal: every one of these paths already
      // console.errors the detail, and the underlying rows stay in their
      // unhappy state (unconfirmed registration, missing installments) where
      // the operator's own screens surface them.
      const alertEmail = brand.tenant_alert_email;

      // Card settles instantly (session.payment_status === 'paid'). ACH/bank
      // transfer finishes Checkout but settles asynchronously — payment_status
      // is 'unpaid' here, resolved later by checkout.session.async_payment_
      // succeeded/failed. Per product decision: hold the seat optimistically
      // (confirmed) and reconcile if the ACH later fails. The ach_payment_state
      // marker distinguishes an ACH-in-flight 'unpaid' from a plain unpaid.
      const settlement = settlementForCheckoutCompleted(session.payment_status);
      const isPaid = settlement.fundsSettled;
      // This is THE write that turns a payment into an enrolment. It was
      // unchecked, and on 2026-07-27 that hid a real failure: a CHECK
      // constraint (photo_release_required_when_confirmed) rejected the row for
      // any family who declined the now-optional photo release, so they were
      // charged and left pending/unpaid with nothing surfacing it. The
      // constraint is gone (20260727f), but an unchecked write on the money
      // path is the actual defect - anything else that ever rejects this row
      // must be loud, not silent.
      const { error: confirmErr } = await admin.from('registrations').update({
        status: 'confirmed',
        payment_status: settlement.payment_status,
        ach_payment_state: settlement.ach_payment_state,
        stripe_payment_intent_id: session.payment_intent as string,
        // Where this charge actually lives. event.account is set exactly when
        // the event came from a connected account (a direct charge) and null
        // for a platform/destination charge — so this is the authoritative
        // record, better than create-checkout's write, which only knew what it
        // intended. Refunds read this instead of the org's current charge model.
        stripe_charge_account_id: (event.account as string | null) ?? null,
      }).in('id', regIds);

      // Money doc item 14: what enrops actually earns on this charge, per
      // registration. A pay-in-full session can cover several registrations
      // (siblings in one cart) off ONE charge, so the fee is carried per
      // registration from create-checkout rather than stamped once per row —
      // summing platform_fee_charged_cents must equal the charge's real
      // margin, never a multiple of it. decodeLineFees reads what
      // create-checkout already computed (never recomputed from org config
      // here, which could have changed). Best-effort: a missing or malformed
      // map just leaves the column null, same as a pre-this-field charge —
      // it must never fail the confirmation write above.
      //
      // Gated the same way the FAMILY CREDIT block just below is: !confirmErr,
      // so an unconfirmed registration (the row the operator alert further
      // down tells a human to go fix by hand) is never stamped with a fee it
      // has not been recorded as actually earning. AND isPaid: an ACH session
      // completes Checkout before the debit settles, and settlementForCheckout
      // Completed already distinguishes that — a fee is a claim about money
      // collected, not merely attempted, so it stays null until settled. A
      // later ACH bounce (async_payment_failed) never clears this column, but
      // it was never SET for an unsettled ACH in the first place.
      const lineFees = isPaid && !confirmErr ? decodeLineFees(meta[LINE_FEE_METADATA_KEY]) : new Map();
      for (const id of regIds) {
        if (!lineFees.has(id)) continue;
        const { error: feeStampErr } = await admin
          .from('registrations')
          .update({ platform_fee_charged_cents: lineFees.get(id) })
          .eq('id', id);
        if (feeStampErr) {
          console.error('[webhook] could not stamp platform_fee_charged_cents:', feeStampErr.message);
        }
      }

      // --- FAMILY CREDIT: turn the hold into a spend (chunk 3b) ---------------
      // AFTER the confirmation write, deliberately. Both orders can tear, but
      // they tear differently: capture-then-confirm can leave a family whose
      // credit is gone and who has no seat, while confirm-then-capture leaves a
      // family correctly enrolled and a spend that can still be recorded. Stripe
      // retries this handler on a non-2xx and both writes are idempotent, so the
      // usual outcome of a failure here is that the retry finishes the job.
      //
      // CAPTURED FOR AN ACH SESSION TOO, not just a settled card. The seat is
      // already held optimistically on this event, and the hold expires with the
      // checkout window - so waiting for async_payment_succeeded, days later,
      // would mean the hold had lapsed and the family's credit had quietly
      // drifted back to spendable while they believed it spent. The bounce case
      // is handled where the seat is: async_payment_failed gives the credit back.
      // AND ONLY IF THE SEAT ACTUALLY LANDED. The ordering above is worth
      // nothing without this test: confirmErr was being collected and then not
      // read until further down, so a failed confirmation still fell through
      // into the capture and produced the precise torn state the ordering is
      // supposed to prevent - credit spent, no seat.
      //
      // AND THERE IS NO RETRY COMING. An earlier version of this comment said
      // Stripe would redeliver; it will not. The confirmErr branch below
      // deliberately swallows the error so the rest of the handler still runs,
      // and this function returns 200. So this choice is final: the hold lapses
      // and the family keeps their credit, while the business has taken a card
      // payment discounted by it. That is the right way round - the family is
      // never out of pocket for our failure - but it is a real cost and it must
      // be in the alert the operator gets, not only in a log line.
      const creditKey = meta.credit_key || '';
      const creditCentsMeta = Number(meta.credit_cents || '0') || 0;
      if (creditKey && confirmErr) {
        console.error(
          `[webhook] NOT capturing credit hold ${creditKey}: the registrations did not confirm ` +
          `(${confirmErr.message}). The hold will lapse and the family keeps their credit; the ` +
          `${creditCentsMeta} discount already given is absorbed. No Stripe retry follows a 200.`,
        );
      }
      if (creditKey && !confirmErr) {
        const expectedCredit = Number(meta.credit_cents || '0') || 0;
        const { data: capturedRaw, error: captureErr } = await admin.rpc(
          'capture_family_credit_hold',
          { p_application_key: creditKey },
        );
        const captured = Number(capturedRaw) || 0;

        if (captureErr) {
          console.error(
            `[webhook] could not capture credit hold ${creditKey} for ${regIds.join(',')}:`,
            captureErr.message,
          );
          // AND TELL SOMEBODY, because the guard below skips both the self-heal
          // and the shortfall alert when this errors, and the handler then
          // returns 200 so Stripe never retries. The money is already wrong at
          // that point: Stripe has taken a payment discounted by the credit,
          // the reservation rows stay 'reserved' and lapse at expires_at, and
          // the balance goes back to the family. They keep the credit AND the
          // discount, and a console line is the only trace. This is the same
          // rule the shortfall alert twenty lines down already follows - it
          // simply was not wired to this branch.
          if (alertEmail) {
            await sendOperatorAlert({
              brand,
              to: alertEmail,
              subject: 'A registration was paid partly with account credit that was not deducted',
              body: `A family checked out using account credit and the payment succeeded, but the step that `
                + `deducts the credit from their balance failed. Their registration is confirmed and paid.\n\n`
                + `What this means: the discount came off what they were charged, but the credit was not taken `
                + `off their account, so they still have it to spend again.\n\n`
                + `Registration IDs: ${regIds.join(', ')}\n`
                + `Discount applied at checkout: $${(expectedCredit / 100).toFixed(2)}\n\n`
                + `Someone should reduce that family's credit by this amount, or accept it as a goodwill `
                + `discount. Nothing else will do it automatically.`,
            });
          }
        }

        // THE SELF-HEALING HALF, and it heals exactly one shape - which is
        // narrower than an earlier version of this comment claimed.
        //
        // IT WORKS when the reservation rows are GONE: released by another
        // attempt on the same cart, so nothing under this key exists and
        // apply_family_credit writes fresh rows. The family has just been
        // charged a price that already had the credit taken off it, so without
        // this they would get the discount for free.
        //
        // IT CANNOT WORK when capture converted a LAPSED hold for less than it
        // held: those rows are now kind='applied' under the same
        // (key, registration), so apply_family_credit answers already_existed
        // and writes nothing. That is the correct outcome - the balance really
        // was spent elsewhere, so there is nothing left to take - but it means
        // the business has absorbed the difference, and that must not be a log
        // line nobody reads.
        // A CAPTURE THAT RETURNS 0 HAS TWO MEANINGS AND ONLY ONE IS A PROBLEM.
        // capture_family_credit_hold loops `kind = 'reserved'` under this key.
        // The first delivery flips every one of those rows to 'applied', so a
        // REDELIVERY matches nothing and returns 0 - a correct, idempotent
        // no-op. Read as "captured nothing" it produced a shortfall email to
        // the tenant saying the business had absorbed the entire discount and
        // that the credit actually taken was $0.00, both untrue, repeated for
        // the three days Stripe retries. Nothing dedupes this branch on
        // event.id (only account.updated does), and two endpoints are
        // registered on this URL, so redelivery is ordinary rather than rare.
        //
        // So before concluding anything, ask the ledger what is already spent
        // under this key. That is the same durable record the ACH-bounce
        // restore now reads, and it cannot be truncated the way metadata can.
        let alreadyApplied = 0;
        // Same doubt, second cause: with no parent id resolved, the self-heal
        // below cannot even attempt a recovery, so a `recovered` of 0 says
        // nothing about whether money was really absorbed. Either unknown
        // makes the verdict unsure.
        let applianceUnconfirmed = !!regForOrgErr || !cartParentId;
        if (!captureErr && captured < expectedCredit) {
          const { data: appliedUnderKey, error: appliedKeyErr } = await admin
            .from('family_credit_movements')
            .select('amount_cents')
            .eq('application_key', creditKey)
            .eq('kind', 'applied');
          if (appliedKeyErr) {
            // FAIL TOWARD TELLING SOMEBODY. We cannot confirm the credit was
            // already taken, and staying quiet would hide a real shortfall -
            // money the business absorbed that nothing else on any screen
            // reports. The alert says it is unconfirmed rather than asserting
            // a figure we could not verify.
            console.error(
              `[webhook] could not confirm credit already applied under ${creditKey}:`,
              appliedKeyErr.message,
            );
            applianceUnconfirmed = true;
          } else {
            alreadyApplied = ((appliedUnderKey ?? []) as Array<{ amount_cents: number }>)
              .reduce((s, m) => s + (m.amount_cents || 0), 0);
          }
        }
        // What this key has actually taken off the family, however many times
        // the webhook has run. On a redelivery `captured` is 0 and this is the
        // full amount, so the branch below simply does not fire.
        const effectivelyCaptured = Math.max(captured, alreadyApplied);

        if (!captureErr && effectivelyCaptured < expectedCredit) {
          const shortfall = decodeCreditAllocation(meta.credit_alloc);
          console.warn(
            `[webhook] credit hold ${creditKey} captured ${captured} of ${expectedCredit}; ` +
            `attempting the remainder outright across ${shortfall.length} registration(s)`,
          );
          let recovered = 0;
          for (const part of shortfall) {
            const { data: applyRows, error: applyErr } = await admin.rpc('apply_family_credit', {
              p_organization_id: orgId,
              p_parent_id: cartParentId,
              p_registration_id: part.registrationId,
              p_amount_needed_cents: part.creditCents,
              p_application_key: creditKey,
              p_kind: 'applied',
              p_hold_minutes: null,
            });
            if (applyErr) {
              console.error(
                `[webhook] could not apply credit for registration ${part.registrationId}:`,
                applyErr.message,
              );
              continue;
            }
            const row = Array.isArray(applyRows) ? applyRows[0] : applyRows;
            const r = row as { applied_cents?: number; already_existed?: boolean } | null;
            if (!r?.already_existed) recovered += Number(r?.applied_cents ?? 0);
          }

          // STILL SHORT AFTER THE ATTEMPT = the business funded a discount the
          // family's balance did not cover. Tell the operator: this is their
          // money, the family is correctly enrolled, and nothing else on any
          // screen will ever show it.
          const stillShort = expectedCredit - effectivelyCaptured - recovered;
          if (stillShort > 0) {
            console.error(
              `[webhook] credit shortfall ${stillShort} on ${creditKey} (regs ${regIds.join(',')}) - ` +
              `the checkout was discounted by more than the family's balance covered`,
            );
            if (alertEmail) {
              await sendOperatorAlert({
                brand,
                to: alertEmail,
                subject: 'A registration was discounted by more account credit than was available',
                body: `A family checked out with account credit, but by the time the payment completed their balance `
                  + `no longer covered the whole discount. The registration is confirmed and paid, and the shortfall `
                  + `of $${(stillShort / 100).toFixed(2)} has been absorbed rather than charged to them.\n\n`
                  + `Registration IDs: ${regIds.join(', ')}\n`
                  + `Discount applied at checkout: $${(expectedCredit / 100).toFixed(2)}\n`
                  + `Credit actually taken: $${((expectedCredit - stillShort) / 100).toFixed(2)}\n\n`
                  + (applianceUnconfirmed
                    ? `Please treat these figures as unconfirmed: the credit ledger could not be re-read when this `
                      + `was written, so it is possible the credit was taken correctly and this notice is wrong. `
                      + `It is being sent anyway rather than risk staying quiet about money the business absorbed.\n\n`
                    : '')
                  + `No action is needed for the family. Review it if this repeats.`,
              });
            }
          }
        }
      }

      if (confirmErr) {
        // The family HAS paid. Do not swallow this: alert loudly with
        // everything a human needs to fix it by hand, and keep going so the
        // rest of the handler (installments, promo, emails) still runs.
        console.error('[stripe-webhook] FAILED to confirm paid registrations:', confirmErr);
        await sendOperatorAlert({
          brand,
          to: alertEmail,
          subject: 'PAID but NOT confirmed — manual fix needed',
          body: [
            `A family completed payment but their registration could not be marked confirmed.`,
            `They have been charged. Their spot is NOT recorded.`,
            ``,
            `Registration IDs: ${regIds.join(', ')}`,
            `Stripe session: ${session.id}`,
            `Payment intent: ${session.payment_intent}`,
            `Database error: ${confirmErr.message}`,
            // THE CREDIT HALF, named here because this alert is the only thing
            // that will ever mention it. The hold was deliberately not captured
            // (no seat, so no spend), and it lapses on its own - so the family
            // keeps this money AND has it off the price they were charged.
            ...(creditKey && creditCentsMeta > 0
              ? [
                  ``,
                  `They also used $${(creditCentsMeta / 100).toFixed(2)} of account credit on this checkout.`,
                  `That credit has NOT been taken and will return to their balance, but the payment`,
                  `was already discounted by it. Once you have fixed the registration, decide whether`,
                  `to take the credit or leave the difference.`,
                ]
              : []),
            ``,
            `Fix the underlying cause, then set these registrations to confirmed/paid manually.`,
          ].join('\n'),
        });
      }

      // SPEND THE WAITING-LIST INVITE, now that the family has actually paid.
      //
      // This used to happen in create-registration, the moment they clicked the emailed
      // link - so closing the Stripe tab cost them their place (Jessica, 2026-08-21:
      // "abandoning stripe must not cost the family their place"). Now create-registration
      // only CLAIMS the invite, and this is where the place is finally spent.
      //
      // BY CLAIM, NOT BY TOKEN, because this handler has no token: it is handed
      // registration ids in the session metadata, and by now the 24h window may well have
      // lapsed and taken the token with it. A family who PAID keeps the place whatever the
      // clock says, so the RPC deliberately does not require an unexpired invite.
      //
      // ONLY IF THE CONFIRM WROTE. If we could not record the enrolment, the waiting-list
      // row is the only remaining evidence that this family is owed a place - cancelling it
      // would destroy that while the operator alert above is still unread.
      //
      // NON-FATAL, like everything else past this point: the family has paid and the seat
      // is theirs either way. The cost of a failure here is a stale waitlist row that still
      // shows them queuing for a class they are now enrolled in - visible and fixable -
      // whereas throwing would abandon the installments, promo and email work below.
      // ACH arrives here too (settlementForCheckoutCompleted returns confirmed +
      // ach_payment_state='processing'), and consuming then is correct: they have the place.
      if (!confirmErr) {
        try {
          const { data: spent, error: spendErr } = await admin
            .rpc('waitlist_invite_consume_claim', { p_registration_ids: regIds });
          if (spendErr) {
            console.error('[stripe-webhook] waitlist_invite_consume_claim failed; a paid family may still show as waiting', {
              registration_ids: regIds, error: spendErr.message,
            });
          } else if ((spent ?? 0) > 0) {
            console.log('[stripe-webhook] waiting-list invite spent on payment', {
              registration_ids: regIds, rows_spent: spent,
            });
          }
          // spent === 0 is the ordinary case: almost no cart comes off a waiting list.
          // It is also what a webhook RETRY returns, the row having been spent already.
        } catch (e) {
          console.error('[stripe-webhook] waitlist_invite_consume_claim threw', (e as Error).message);
        }

        // ONE CHILD, ONE SEAT. Clear up the registration a family abandoned before
        // coming back and paying.
        //
        // Found on Jessica's staging walk (2026-08-21): click the invite, abandon Stripe,
        // return through the same link, pay. That leaves TWO pending rows for one child
        // and registration_holds_seat counts both, so the class read 7 of 6 until the
        // older one aged out 24 hours later.
        //
        // Reads FULLER, never emptier, so it can never oversell - the cost is that a
        // genuinely freed seat stays invisible to the waiting-list sweep for a day.
        //
        // AFTER the payment rather than at creation, deliberately: at creation nobody has
        // paid and both checkout sessions are live, so cancelling one means cancelling a
        // session the family might still be completing. Here the paid cart is known.
        //
        // Order against the consume above does not matter - the RPC only ever cancels
        // rows NOT in regIds, and the claim points at a row that IS in regIds - but it
        // runs second so that a failure here can never stop a family's place being spent.
        try {
          const { data: tidied, error: tidyErr } = await admin
            .rpc('cancel_superseded_pending_registrations', { p_registration_ids: regIds });
          if (tidyErr) {
            console.error('[stripe-webhook] could not cancel superseded pending registrations; a class may read one seat fuller than it is for 24h', {
              registration_ids: regIds, error: tidyErr.message,
            });
          } else if ((tidied ?? 0) > 0) {
            console.log('[stripe-webhook] cancelled an abandoned registration this family superseded', {
              registration_ids: regIds, rows_cancelled: tidied,
            });
          }
        } catch (e) {
          console.error('[stripe-webhook] cancel_superseded_pending_registrations threw', (e as Error).message);
        }
      }

      // Count a promo redemption once, when funds actually settle (chunk 6).
      // The redemption ledger is the source of truth for usage limits; the
      // unique (promo_code_id, redemption_key=payment_intent) makes a webhook
      // retry a no-op, and used_count is bumped only when the ledger row is new.
      if (isPaid) {
        try {
          const { data: regRows } = await admin
            .from('registrations')
            .select('promo_code_used, parent_id')
            .in('id', regIds);
          const code = (regRows || []).find((r) => r.promo_code_used)?.promo_code_used;
          if (code && orgId) {
            const parentId = (regRows || []).find((r) => r.parent_id)?.parent_id ?? null;
            const { data: codeRow } = await admin
              .from('promo_codes').select('id')
              .eq('organization_id', orgId).eq('code', code).maybeSingle();
            if (codeRow) {
              const { error: insErr } = await admin.from('promo_redemptions').insert({
                organization_id: orgId,
                promo_code_id: codeRow.id,
                parent_id: parentId,
                redemption_key: session.payment_intent as string,
              });
              if (!insErr) {
                await admin.rpc('increment_promo_used_count', { p_code_id: codeRow.id });
              } else if (!/duplicate key|unique/i.test(insErr.message || '')) {
                console.warn('promo_redemptions insert failed:', insErr.message);
              }
            }
          }
        } catch (e) {
          console.warn('promo redemption counting failed (non-fatal):', (e as Error).message);
        }
      }

      // intelligence: log payment_completed (one per registration; fail-safe, never blocks).
      // dedupe on the Stripe event id so a webhook retry can't double-count.
      // Only when funds are actually in — ACH-pending logs this on async clear.
      if (isPaid) {
        for (const regId of regIds) {
          await logEnrollmentEvent(admin, {
            actionType: ENROLLMENT_ACTIONS.PAYMENT_COMPLETED,
            organizationId: orgId,
            registrationId: regId,
            metadata: { amount_total_cents: session.amount_total ?? null, use_installments: useInstallments },
            dedupeKey: `payment_completed:${event.id}:${regId}`,
          });
        }
      }

      if (isPaid && useInstallments) {
        try {
          // Phase 2: a DIRECT charge's PaymentIntent lives on the connected
          // account, not the platform, so an unscoped retrieve 404s. Stripe puts
          // the account on the EVENT (event.account), which is present exactly
          // when the event came from a connected account — so this is self-
          // scoping and needs no org lookup. For a destination org event.account
          // is null and this is the unchanged platform-scoped call.
          // undefined, never {} — stripe-node treats an empty options object as
          // a stray argument and throws "Unknown arguments".
          const piScope = event.account ? { stripeAccount: event.account as string } : undefined;
          const paymentIntent = await stripe.paymentIntents.retrieve(session.payment_intent as string, piScope);

          const customerId = (session.customer as string) || (paymentIntent.customer as string);
          const paymentMethodId = paymentIntent.payment_method as string;

          if (!customerId || !paymentMethodId) {
            console.error('Installments: missing customer or payment_method', { customer: customerId, payment_method: paymentMethodId });
            await sendOperatorAlert({
              brand,
              to: alertEmail,
              subject: 'Installments queueing failed — manual review needed',
              body: `Session ${session.id} completed with use_installments=true but could not queue installments 2 and 3. customer_id=${customerId} payment_method_id=${paymentMethodId}. Registration IDs: ${regIds.join(', ')}. Charge 1 succeeded; please manually create installment rows or contact parent.`,
            });
          } else {
            // v17: Determine schedule source
            const useNewSchedule = meta.schedule_source === 'checkout_schedules';

            if (useNewSchedule) {
              // === v17 PATH: Read N×3 schedule from checkout_schedules table ===
              const { data: scheduleRow, error: schedErr } = await admin
                .from('checkout_schedules')
                .select('*')
                .eq('stripe_session_id', session.id)
                .single();

              if (schedErr || !scheduleRow) {
                console.error('checkout_schedules lookup failed:', schedErr);
                await sendOperatorAlert({
                  brand,
                  to: alertEmail,
                  subject: 'Schedule lookup failed — manual review needed',
                  body: `Session ${session.id}: webhook fired but checkout_schedules row missing or unreadable. Charge 1 succeeded but installments 2 and 3 could not be queued. Error: ${schedErr?.message || 'no row'}.`,
                });
              } else {
                const perLine = (scheduleRow.schedule?.per_line || []) as PerLineEntry[];

                // Insert ONE row per per_line entry. Charge 1 entries → status='paid'
                // (just charged via Stripe Checkout). Charges 2 and 3 → status='pending'.
                const installmentRows = perLine.map((entry) => {
                  const isPaid = entry.installment_number === 1;
                  return {
                    registration_id: entry.registration_id,
                    installment_number: entry.installment_number,
                    amount_cents: entry.amount_cents,
                    due_date: entry.due_date,
                    status: isPaid ? 'paid' : 'pending',
                    // Money doc item 14: what enrops actually earned on THIS
                    // charge, margin only (never the Stripe-fee uplift a
                    // pass-through org's family also covers). Only for the row
                    // that was actually charged (charge 1) — process-installments
                    // writes this same field for charges 2/3 when they are
                    // actually charged, using its own shareByRow allocation, not
                    // this snapshot, so a plan that never reaches charge 2 never
                    // claims a fee it did not collect.
                    platform_fee_charged_cents: isPaid ? (entry.margin_cents ?? null) : null,
                    stripe_customer_id: customerId,
                    stripe_payment_method_id: paymentMethodId,
                    organization_id: orgId,
                    // For paid (charge 1) rows, link to the actual paymentIntent.
                    // Multiple rows share one PI because charge 1 is one Stripe charge
                    // split across N children in our DB.
                    stripe_payment_intent_id: isPaid ? (session.payment_intent as string) : null,
                    paid_at: isPaid ? new Date().toISOString() : null,
                    // Which Stripe account this plan lives on: null = platform
                    // (destination), the connected account id = direct. Stamped
                    // on the PENDING rows too, because that is where the saved
                    // Customer and card live — process-installments must charge
                    // 2 and 3 against the same account, and refunds of charge 1
                    // must be scoped there as well.
                    stripe_charge_account_id: (event.account as string | null) ?? null,
                    // What the FAMILY agreed to, carried from the checkout that
                    // just completed — not the org's setting at charge time.
                    // process-installments honours this over live config, so an
                    // operator flipping the fee toggle later cannot change what
                    // charges 2 and 3 take off this saved card.
                    //
                    // `?? null` covers exactly one case: a session created by the
                    // previous deploy and paid after this one, so the schedule row
                    // predates the column. NULL means "not recorded" and falls back
                    // to live config downstream, i.e. the behaviour those rows would
                    // have had anyway. The window is minutes wide and closes itself.
                    fee_pass_through: scheduleRow.fee_pass_through ?? null,
                    // Where this plan's money goes, carried from the same
                    // checkout row and for the same reason. Stamped on the PAID
                    // charge-1 rows as well as the pending ones: it is a record
                    // of where that charge actually settled, which is what makes
                    // it evidence rather than a guess, and refunds of charge 1
                    // read the same history.
                    //
                    // `?? null` covers the same minutes-wide window as the line
                    // above — a session created by the previous deploy and paid
                    // after this one. NULL means "not recorded" and falls back to
                    // the org's current account downstream, i.e. the behaviour
                    // those rows would have had anyway.
                    stripe_transfer_destination_id: scheduleRow.stripe_transfer_destination_id ?? null,
                  };
                });

                const { error: insertError } = await admin.from('installments').insert(installmentRows);

                if (insertError) {
                  console.error('Failed to insert N×3 installment rows:', insertError);
                  await sendOperatorAlert({
                    brand,
                    to: alertEmail,
                    subject: 'N×3 installment row insert failed — manual review needed',
                    body: `Session ${session.id}: ${installmentRows.length} installment rows could not be inserted. Error: ${insertError.message}. Charge 1 succeeded. Customer ${customerId}, payment method ${paymentMethodId}. Registration IDs: ${regIds.join(', ')}.`,
                  });
                } else {
                  console.log(`v17: Inserted ${installmentRows.length} installment rows for session ${session.id} (${perLine.length} per_line entries)`);
                  // Mark schedule as consumed
                  await admin
                    .from('checkout_schedules')
                    .update({ consumed_at: new Date().toISOString() })
                    .eq('stripe_session_id', session.id);
                }
              }
            } else {
              // === LEGACY PATH (pre-v17 sessions): hardcoded 2-row insert ===
              // Kept for backwards compat with sessions created before v17 deploy.
              //
              // Deliberately does NOT stamp fee_pass_through. There is no schedule
              // row to carry it, and create-checkout has written
              // schedule_source='checkout_schedules' on every session since v17,
              // so nothing new can arrive here. Leaving it NULL says "not
              // recorded" honestly; inventing the org's current value would be
              // claiming to know what a family was shown before we tracked it.
              const inst2RegId = meta.installment_2_registration_id || regIds[0];
              const inst3RegId = meta.installment_3_registration_id || regIds[0];

              const installmentRows = [
                { registration_id: inst2RegId, installment_number: 2, amount_cents: parseInt(meta.installment_2_amount_cents, 10), due_date: meta.installment_2_due_date, status: 'pending', stripe_customer_id: customerId, stripe_payment_method_id: paymentMethodId, organization_id: orgId, stripe_charge_account_id: (event.account as string | null) ?? null },
                { registration_id: inst3RegId, installment_number: 3, amount_cents: parseInt(meta.installment_3_amount_cents, 10), due_date: meta.installment_3_due_date, status: 'pending', stripe_customer_id: customerId, stripe_payment_method_id: paymentMethodId, organization_id: orgId, stripe_charge_account_id: (event.account as string | null) ?? null },
              ];

              const { error: insertError } = await admin.from('installments').insert(installmentRows);

              if (insertError) {
                console.error('Failed to insert installment rows (legacy path):', insertError);
                await sendOperatorAlert({
                  brand,
                  to: alertEmail,
                  subject: 'Installment row insert failed (legacy) — manual review needed',
                  body: `Session ${session.id}: legacy 2-row installment insert failed. Error: ${insertError.message}. Charge 1 succeeded.`,
                });
              } else {
                console.log(`Legacy installments queued: 2 pending rows for session ${session.id}`);
                await admin.from('installments').insert({
                  registration_id: regIds[0], installment_number: 1,
                  amount_cents: session.amount_total || 0,
                  due_date: new Date().toISOString().slice(0, 10),
                  status: 'paid', stripe_customer_id: customerId, stripe_payment_method_id: paymentMethodId,
                  stripe_payment_intent_id: session.payment_intent as string,
                  paid_at: new Date().toISOString(), organization_id: orgId,
                  stripe_charge_account_id: (event.account as string | null) ?? null,
                });
              }
            }
          }
        } catch (instErr) {
          console.error('Installments processing error:', instErr);
          await sendOperatorAlert({
            brand,
            to: alertEmail,
            subject: 'Installments error — manual review needed',
            body: `Session ${session.id} encountered an error while processing installments: ${(instErr as Error).message}. Charge 1 likely succeeded. Registration IDs: ${regIds.join(', ')}.`,
          });
        }
      }

      // Confirmation email (unchanged from v16)
      const CONFIRM_BASE_COLS = `id, amount_cents, programs(id, curriculum, day_of_week, start_time, end_time, first_session_date, term, room, program_locations(name, address, parent_arrival_instructions, parent_dismissal_instructions, room_number)), students(id, first_name, last_name)`;
      // program_pair: a Stay All Day half (20261202a) - the email says to pack
      // a lunch and where/when to pick up. The two halves are bought together.
      const CONFIRM_SAD_COLS = `${CONFIRM_BASE_COLS}, program_pair_id, program_pair:program_pairs(am_program_id, pm_program_id, am:programs!program_pairs_am_program_id_fkey(curriculum), pm:programs!program_pairs_pm_program_id_fkey(curriculum, end_time))`;
      // registration_addons: early drop-off / late pickup bought with this camp
      // (20261222a) - listed under it with the "we confirm 14 days before" promise.
      let { data: regs, error: regsErr } = await admin.from('registrations').select(
        `${CONFIRM_SAD_COLS}, registration_addons(price_cents, status, camp_addons(kind, start_time, end_time))`,
      ).in('id', regIds);
      // FAIL SAFE, one layer at a time: the add-on table only exists once
      // 20261222a is applied, the Stay All Day columns once 20261202a is. A read
      // that fails on them must not cost a paying family their confirmation.
      if (regsErr) {
        console.error('[stripe-webhook] confirmation read with add-ons failed, retrying without:', regsErr.message);
        ({ data: regs, error: regsErr } = await admin.from('registrations').select(CONFIRM_SAD_COLS).in('id', regIds));
      }
      if (regsErr) {
        console.error('[stripe-webhook] confirmation read with Stay All Day failed, retrying without:', regsErr.message);
        ({ data: regs, error: regsErr } = await admin.from('registrations').select(CONFIRM_BASE_COLS).in('id', regIds));
        if (regsErr) console.error('[stripe-webhook] confirmation read failed:', regsErr.message);
      }

      // Tenant slug for portal URLs in the confirmation email. Never default
      // to a tenant literal — if orgId resolves to an org without a slug,
      // throw so the payment-processing pipeline alerts; better to fail loud
      // than silently send wrong-tenant URLs to a paying parent.
      let orgSlug = '';
      // The fee columns ride along on the SAME read rather than costing a
      // second one. They are only used to work out what paying by bank saved
      // this family - see the discount below.
      let orgFeeRow: Record<string, unknown> | null = null;
      if (orgId) {
        const { data: orgSlugData } = await admin
          .from('organizations')
          .select('slug, fee_pass_through, platform_fee_card_pct, platform_fee_ach_pct, platform_fee_cap_cents, platform_fee_ach_cap_cents, platform_fee_floor_cents, platform_fee_override_until')
          .eq('id', orgId)
          .single();
        orgSlug = (orgSlugData?.slug as string) ?? '';
        orgFeeRow = (orgSlugData as Record<string, unknown>) ?? null;
      }
      if (!orgSlug) {
        throw new Error(`stripe-webhook: cannot resolve org.slug for orgId=${orgId ?? 'null'}; refusing to send confirmation email with a guessed tenant URL`);
      }

      if (parentEmail && regs?.length) {
        // For installments, derive aggregated charge breakdown for the email
        let installmentInfo = null;
        if (useInstallments) {
          const useNewSchedule = meta.schedule_source === 'checkout_schedules';
          if (useNewSchedule) {
            const { data: scheduleRow } = await admin
              .from('checkout_schedules')
              .select('schedule')
              .eq('stripe_session_id', session.id)
              .single();
            const aggregated = scheduleRow?.schedule?.aggregated || [];
            const c2 = aggregated.find((a: any) => a.installment_number === 2);
            const c3 = aggregated.find((a: any) => a.installment_number === 3);
            installmentInfo = {
              paidToday: session.amount_total || 0,
              installment2Amount: c2?.amount_cents || 0,
              installment2Date: c2?.due_date || '',
              installment3Amount: c3?.amount_cents || 0,
              installment3Date: c3?.due_date || '',
            };
          } else {
            installmentInfo = {
              paidToday: session.amount_total || 0,
              installment2Amount: parseInt(meta.installment_2_amount_cents || '0', 10),
              installment2Date: meta.installment_2_due_date || '',
              installment3Amount: parseInt(meta.installment_3_amount_cents || '0', 10),
              installment3Date: meta.installment_3_due_date || '',
            };
          }
        }

        // THE ENROPS SERVICE FEE, AS A RECEIPT LINE. Money layer section 4:
        // the receipt shows "Program price, enrops service fee, bank payment
        // discount if used, total paid".
        //
        // DERIVED FROM WHAT WAS CHARGED, NOT RECOMPUTED. A receipt is a record
        // of what happened, not a fresh calculation of what should have
        // happened - recomputing could print a fee different from the one the
        // family was actually charged, which is the one thing a receipt may
        // never do. It also needs no config lookup and no card-vs-bank branch:
        // whatever rail they used, this is the figure they paid.
        //
        // WHAT THE RESIDUAL ASSUMES. session.amount_total is the registration
        // rows plus the pass-through fee line plus the gift. Subtract the rows
        // and the gift and what remains is the fee. If a future release adds
        // another Stripe line item to this session, it would land in this
        // number and be labelled a service fee - so anything added there has
        // to be subtracted here too. The warn below is what makes that
        // discoverable rather than silent.
        //
        // An org that absorbs the fee leaves a residual of 0 and no row.
        const receiptFee = receiptFeeCents({
          amountTotalCents: session.amount_total || 0,
          registrationSubtotalCents: (regs || []).reduce(
            (s: number, r: { amount_cents?: number }) => s + (r.amount_cents || 0), 0,
          ),
          giftTotalCents: (parseInt(meta.donation_gift_cents || '0', 10) || 0)
            + (parseInt(meta.donation_covered_fee_cents || '0', 10) || 0),
        });
        if (receiptFee.anomaly) {
          console.warn(`[stripe-webhook] receipt fee on session ${session.id}: ${receiptFee.anomaly}`);
        }
        const enropsFeeCents = receiptFee.feeCents;

        // WHAT PAYING BY BANK SAVED THEM. Money layer section 4 lists this on
        // the receipt, and it is NOT hypothetical: three organisations on
        // production charge 3% on card and 1% on bank today, so their families
        // genuinely pay less this way and the receipt should say so.
        //
        // create-checkout builds SINGLE-METHOD sessions, so payment_method_types
        // names the rail this family actually used rather than what was
        // offered. Only a bank payment can have saved anything; a card payment
        // paid the listed price and has no discount to show.
        //
        // The saving is the card fee MINUS what they were charged, both on the
        // same registrations - never two independently computed numbers. If the
        // org's two rates are equal, which is J2S and Jeff today, this is zero
        // and no line renders.
        let bankDiscountCents = 0;
        const paidByBank = Array.isArray(session.payment_method_types)
          && session.payment_method_types.length === 1
          && session.payment_method_types[0] === 'us_bank_account';
        if (paidByBank && enropsFeeCents > 0 && orgFeeRow?.fee_pass_through) {
          try {
            const feeCfg = resolveFeeConfig(
              orgFeeRow as unknown as Parameters<typeof resolveFeeConfig>[0],
              await loadPlatformFeeDefaults(admin),
            );
            const cardFee = cartFeeCents(
              (regs || []).map((r: { id: string; amount_cents?: number }) => ({
                registrationId: r.id,
                amountCents: r.amount_cents || 0,
              })),
              'card',
              feeCfg,
            );
            bankDiscountCents = Math.max(0, cardFee - enropsFeeCents);
          } catch (discountErr) {
            // A receipt must still send. Worst case the family simply does not
            // see what they saved, which is strictly better than no receipt.
            console.warn(`[stripe-webhook] could not compute the bank discount for session ${session.id}:`, discountErr);
          }
        }

        await sendConfirmationEmail({
          admin, brand,
          to: parentEmail, parentName, registrations: regs,
          totalCents: session.amount_total || 0, sessionId: session.id, useInstallments,
          installmentInfo,
          enropsFeeCents,
          bankDiscountCents,
          // session.amount_total INCLUDES the gift, while the per-registration
          // rows above do not. Without this the receipt shows a "Total paid"
          // that is larger than its own line items with nothing to explain the
          // difference - the family's first assumption is an overcharge.
          donationCents: parseInt(meta.donation_gift_cents || '0', 10) || 0,
          donationCoveredFeeCents: parseInt(meta.donation_covered_fee_cents || '0', 10) || 0,
        });

        // Trigger lifecycle-automations-cron in event mode for each newly-
        // confirmed registration. If the program starts within the next 7
        // days, the cron fires Welcome immediately so late registrants don't
        // wait until the daily run. Idempotency UNIQUE constraint prevents
        // double-sends when the daily cron later includes this registration.
        // Non-blocking — failures are logged but don't break the webhook.
        //
        // Sent with the SERVICE-ROLE key: lifecycle-automations-cron refuses
        // any caller that is not the scheduler, another edge function (this
        // key) or a signed-in editor (2026-12-08). It used to be called with
        // the anon key, which is exactly what a stranger holds.
        try {
          await Promise.allSettled(
            regs.map((r: { id: string }) =>
              fetch(`${SUPABASE_URL}/functions/v1/lifecycle-automations-cron`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
                },
                body: JSON.stringify({ registration_id: r.id }),
              }).then((res) => {
                if (!res.ok) console.error(`[stripe-webhook] lifecycle event-mode POST for ${r.id} returned ${res.status}`);
              })
            )
          );
        } catch (eventErr) {
          console.error('[stripe-webhook] lifecycle event-mode POST failed:', eventErr);
        }
      }

      // Auto-create parent account
      if (parentEmail) {
        try {
          await autoCreateParentAccount(admin, brand, parentEmail, parentName, orgSlug, alertEmail);
        } catch (accountErr) {
          console.error('Auto-create parent account failed:', accountErr);
        }
      }

      // The other parent's login, if the family asked for one at checkout. Only
      // now that it is confirmed; never throws.
      await sendRegisteredInvites(admin, regIds);

      // Give back any part of the Stripe-fee uplift we over-recovered. The
      // application fee was sized from an ESTIMATE before the family chose how
      // to pay, and some rails (Link funded by a bank, today) cost less than the
      // card rate we quoted. See _shared/upliftTrueUp.ts.
      //
      // DEAD LAST, and that placement is the point. It is worth cents, and it
      // makes two blocking Stripe calls. Not throwing is not the same as not
      // HANGING: ahead of the settlement UPDATE it could burn the webhook's
      // budget, and a timed-out delivery is redelivered - which, with two
      // endpoints currently registered on this URL, is how a family ends up
      // with duplicate confirmation emails over $0.86. Everything a family or
      // an operator can see has already happened by here, and there is no
      // early return between the settlement above and this line, so every
      // charge that settles still reaches it.
      //
      // Only once the money is actually IN: an ACH debit completes this session
      // days before it settles, and comes back through async_payment_succeeded.
      if (session.payment_status === 'paid') {
        await runUpliftTrueUpForOrg(admin, stripe, {
          organizationId: orgId,
          paymentIntentId: (session.payment_intent as string) || '',
          chargeAccountId: (event.account as string | null) ?? null,
          label: 'checkout.session.completed',
        });
      }
    } else if (event.type === 'checkout.session.async_payment_succeeded') {
      // ACH/bank transfer cleared (3-5 days after checkout). Flip the
      // optimistically-confirmed registrations to paid and log the money-in.
      const session = event.data.object as Stripe.Checkout.Session;
      const meta = session.metadata || {};
      const regIds = (meta.registration_ids || '').split(',').filter(Boolean);
      // The gift settles BEFORE the early return below. It is attached to the
      // session, not to the registrations, so a session that somehow carries no
      // registration ids must not strand a paid gift in 'processing'.
      await settleDonation(admin, session.id, 'paid', (session.payment_intent as string) || null);
      if (!regIds.length) return new Response('ok', { status: 200 });
      const { data: regForOrg } = await admin.from('registrations').select('organization_id').eq('id', regIds[0]).single();
      const orgId = regForOrg?.organization_id;
      await admin.from('registrations').update({
        ...SETTLEMENT_ON_ASYNC_SUCCESS,
        stripe_payment_intent_id: session.payment_intent as string,
      }).in('id', regIds);

      for (const regId of regIds) {
        await logEnrollmentEvent(admin, {
          actionType: ENROLLMENT_ACTIONS.PAYMENT_COMPLETED,
          organizationId: orgId,
          registrationId: regId,
          metadata: { amount_total_cents: session.amount_total ?? null, payment_method: 'us_bank_account' },
          dedupeKey: `payment_completed:${event.id}:${regId}`,
        });
      }

      // The bank debit has now settled, so the balance transaction finally
      // carries Stripe's real fee. This is the ONLY point an ACH charge can be
      // trued up - see the twin call in checkout.session.completed above, which
      // is last in its branch for the same reason: cents must never sit in
      // front of settlement on the money path.
      await runUpliftTrueUpForOrg(admin, stripe, {
        organizationId: orgId,
        paymentIntentId: (session.payment_intent as string) || '',
        chargeAccountId: (event.account as string | null) ?? null,
        label: 'checkout.session.async_payment_succeeded',
      });
    } else if (event.type === 'checkout.session.async_payment_failed') {
      // ACH/bank transfer bounced (e.g. NSF). The seat was held optimistically;
      // mark the payment failed and alert the operator to follow up. We leave
      // status='confirmed' / payment_status='unpaid' so the operator decides
      // whether to chase payment or release the seat.
      const session = event.data.object as Stripe.Checkout.Session;
      const meta = session.metadata || {};
      const regIds = (meta.registration_ids || '').split(',').filter(Boolean);
      // Same reasoning as the success branch: settle the gift before any early
      // return. A bounced transfer took no money, so the gift did not happen.
      await settleDonation(admin, session.id, 'failed', (session.payment_intent as string) || null);
      if (!regIds.length) return new Response('ok', { status: 200 });
      const { data: regForOrg } = await admin.from('registrations').select('organization_id').eq('id', regIds[0]).single();
      const brand = await loadOrgBrand(admin, regForOrg?.organization_id);
      await admin.from('registrations').update({ ...SETTLEMENT_ON_ASYNC_FAILURE }).in('id', regIds);

      // THE CREDIT GOES BACK WHEN THE TRANSFER BOUNCES. It was captured
      // optimistically on checkout.session.completed, alongside the seat, because
      // the hold expires with the checkout window and ACH settles days later. No
      // money ever arrived, so the credit the family spent has to be theirs
      // again - otherwise a bounced payment costs them their balance AND leaves
      // them unpaid. Bounded by what was actually applied to each registration,
      // so a retried webhook cannot hand back more than was taken.
      //
      // READ FROM THE LEDGER, NOT FROM THE METADATA. This used to loop
      // decodeCreditAllocation(meta.credit_alloc) - and create-checkout
      // deliberately writes that field EMPTY when the allocation exceeds
      // Stripe's 500-character metadata limit, which a cart of about eleven
      // credit-taking registrations does. Capture is unaffected (it is keyed on
      // credit_key alone), so on such a cart the credit was taken at
      // session.completed and then, on a bounce, nothing gave it back: the
      // family lost the balance AND got no class, silently.
      //
      // The movements are the durable record and cannot be truncated, so the
      // amount to return is read from them per registration. Still bounded by
      // applied-minus-already-restored inside the RPC, so a retried webhook
      // cannot hand back more than was taken.
      // WHAT HAPPENED TO THE CREDIT, tracked rather than logged, because the
      // alert below is the only thing a human reads and it used to say nothing
      // about credit at all. Both halves of this - the read and each write -
      // used to be console.error and carry on, followed by a 200 that tells
      // Stripe never to retry. That is a silent path to a family losing their
      // balance AND getting no class, which is the exact outcome reading the
      // ledger instead of the metadata was meant to close.
      let creditRestoredCents = 0;
      const creditProblems: string[] = [];

      if (meta.credit_key) {
        const { data: appliedRows, error: appliedErr } = await admin
          .from('family_credit_movements')
          .select('registration_id, amount_cents')
          .in('registration_id', regIds)
          // SCOPED TO THIS CHECKOUT'S KEY, not just to these registrations.
          // No other draw can reach these ids today, so this changes no
          // behaviour - but "no other draw can reach them" is a fact about
          // today's call sites, and the point of reading the ledger was to be
          // authoritative rather than nearly right. create-checkout passes
          // this same key as p_application_key when it takes the hold, and
          // capture rewrites kind and amount but never the key, so an applied
          // row always still carries it.
          .eq('application_key', meta.credit_key)
          .eq('kind', 'applied');
        if (appliedErr) {
          console.error(
            `[webhook] could not read the credit applied to ${regIds.join(',')} after an ACH failure:`,
            appliedErr.message,
          );
          // An unreadable ledger is not an empty one. Say so in the alert
          // rather than letting an empty map mean "no credit to give back".
          creditProblems.push(
            `The credit ledger could not be read (${appliedErr.message}), so NO credit was returned. `
            + `Check whether this family paid with account credit and return it by hand if so.`,
          );
        }
        const appliedByReg = new Map<string, number>();
        for (const m of ((appliedRows ?? []) as Array<{ registration_id: string; amount_cents: number }>)) {
          appliedByReg.set(m.registration_id, (appliedByReg.get(m.registration_id) || 0) + (m.amount_cents || 0));
        }
        for (const [regId, cents] of appliedByReg) {
          if (cents <= 0) continue;
          const { data: restoredRaw, error: restoreErr } = await admin.rpc(
            'restore_family_credit_for_registration',
            {
              p_registration_id: regId,
              p_amount_cents: cents,
              p_note: 'returned when the bank transfer did not clear',
            },
          );
          if (restoreErr) {
            console.error(
              `[webhook] could not return credit on registration ${regId} after an ACH failure:`,
              restoreErr.message,
            );
            creditProblems.push(
              `$${(cents / 100).toFixed(2)} on registration ${regId} could NOT be returned (${restoreErr.message}).`,
            );
          } else {
            // WHAT CAME BACK, NOT WHAT WE ASKED FOR. The RPC is bounded by
            // applied-minus-already-restored and answers 0 - with NO error -
            // when there is nothing left to give back. Summing the request
            // instead meant a redelivered async_payment_failed (nothing
            // dedupes these branches on event.id, and two endpoints are
            // registered on this URL) sent the operator a second email saying
            // the credit "has been put back on their account automatically"
            // when this run put back nothing.
            creditRestoredCents += Number(restoredRaw) || 0;
          }
        }
      }

      await sendOperatorAlert({
        brand,
        // Tenant inbox only: the body below names the family and quotes their
        // email address. The cascade would have handed both to Enrops.
        to: brand.tenant_alert_email,
        subject: 'Bank transfer (ACH) failed — follow up needed',
        // THE CREDIT PARAGRAPH IS NOT OPTIONAL WHEN CREDIT WAS INVOLVED. The
        // sibling alert on the successful path already reports the credit half;
        // this one, where the family's own money is at stake, said nothing -
        // so a failed restore reached nobody at all.
        body: `A family's bank transfer did not clear (e.g. insufficient funds). The seat is still held (confirmed) but unpaid. Registration IDs: ${regIds.join(', ')}. Parent: ${meta.parent_name || ''} ${session.customer_email || meta.parent_email || ''}. Contact the family to arrange payment, or release the seat.`
          + (creditProblems.length > 0
            ? `\n\nACCOUNT CREDIT NEEDS ATTENTION:\n- ${creditProblems.join('\n- ')}`
            : creditRestoredCents > 0
              ? `\n\nThis family had paid $${(creditRestoredCents / 100).toFixed(2)} of this with account credit. `
                + `That has been put back on their account automatically - no action needed for it.`
              : ''),
      });
      // intelligence: log the failure half of the funnel (fail-safe; metadata is IDs/facts only, no PII)
      for (const regId of regIds) {
        await logEnrollmentEvent(admin, {
          actionType: ENROLLMENT_ACTIONS.PAYMENT_FAILED,
          organizationId: regForOrg?.organization_id,
          registrationId: regId,
          metadata: { payment_method: 'us_bank_account', reason: 'ach_not_cleared', amount_total_cents: session.amount_total ?? null },
          dedupeKey: `payment_failed:${event.id}:${regId}`,
        });
      }
    } else if (event.type === 'account.updated') {
      await handleAccountUpdated(admin, event);
    } else if (event.type === 'account.application.deauthorized') {
      await handleAccountDeauthorized(admin, event);
    } else if (event.type === 'charge.refunded') {
      // Arielle's v4 section 3. See handleChargeRefunded.
      await handleChargeRefunded(admin, event);
    } else if (
      event.type === 'charge.dispute.created' ||
      event.type === 'charge.dispute.updated' ||
      event.type === 'charge.dispute.closed' ||
      event.type === 'charge.dispute.funds_withdrawn' ||
      event.type === 'charge.dispute.funds_reinstated'
    ) {
      // v4 section 5: mirror disputes so an operator does not have to watch a
      // second dashboard. READ-ONLY - we never respond to or decide a dispute.
      await handleDispute(admin, event);
    } else if (event.type === 'radar.early_fraud_warning.created') {
      // The cardholder's bank reported a charge as fraud - the step before a
      // chargeback. Alert the operator the same day. See _shared/fraudWarningAlert.ts.
      const result = await handleEarlyFraudWarning(
        admin,
        event as unknown as { account?: string | null; data: { object: unknown } },
        fraudWarningDeps(admin),
      );
      if (result === 'retry') return new Response('fraud warning alert not sent; retry', { status: 500 });
    } else if (event.type === 'transfer.reversed') {
      // Fires when a Stripe transfer to a connected account is reversed.
      // For Enrops-platform-routed instructor payouts (operator's stripeAccount
      // header), this is the only signal we get; flip the payout row to failed
      // and unwind. If no instructor_payouts row matches the transfer ID, the
      // helper 200s — it's a transfer from outside our system (e.g. the
      // transfer_data leg on a Receivables charge).
      return await sharedHandleTransferReversed(admin, event, '[transfer.reversed enrops]');
    }

    return new Response('ok', { status: 200 });
  } catch (err) {
    console.error('stripe-webhook processing error:', err);
    return new Response(`Error: ${(err as Error).message}`, { status: 500 });
  }
});

// ── charge.refunded — Arielle's v4 section 3 ────────────────────────────────
//
// THE GAP THIS CLOSES. Operators on direct charges have a FULL Stripe dashboard
// (controller.stripe_dashboard.type='full'), so they can refund a family without
// ever opening Enrops. v4 calls this "Standard's biggest gap" and section 7 calls
// it "the scenario most likely to be missed". Before this handler, such a refund
// was completely invisible to us: the registration still read paid, the roster
// still counted the child, and Enrops kept a platform fee on a program the family
// no longer has. Stripe is explicit that the fee does NOT come back on its own —
// "Application fees aren't automatically refunded when issuing a refund. Your
// platform must explicitly refund the application fee."
//
// v4: "Treat Stripe's charge.refunded webhook as the source of truth, not a
// button-click inside Enrops" and "automatically fire the proportional
// application_fee refund from Section 2, regardless of whether the refund was
// started in Enrops or directly in Stripe."
//
// SAME MATHS AS THE IN-APP PATH, deliberately: both call readChargeFeeFacts +
// computeMarginRefund + loadProration. Two implementations would be two answers
// to "how much of our fee comes back", and the whole point of section 3 is that
// the answer does not depend on where the operator clicked.
//
// NO REVIEW STEP, BY DESIGN. v4: "Do not build a 'legit vs. not legit' review
// screen anywhere — the formula in Section 2 is the only gate needed." The
// operator's reason is recorded for reporting and never gates anything.
//
// IDEMPOTENT THREE WAYS, because Stripe retries and charge.refunded fires again
// on every subsequent partial refund of the same charge:
//   1. refunds (stripe_refund_id, registration_id) is UNIQUE (20260728a) — a
//      refund already recorded is skipped, which also means refunds WE issued
//      from refund-registration are never double-handled here.
//   2. the application-fee refund carries a stable idempotency key derived from
//      the Stripe refund id.
//   3. computeMarginRefund is capped by the fee already refunded, read live off
//      the ApplicationFee, so even a lost idempotency key cannot over-refund.
//
// SCOPE. event.account is set only for connected-account events, i.e. direct
// charges. Destination charges (J2S and every pre-existing org) arrive
// platform-scoped with event.account undefined, and their refunds are read and
// recorded exactly the same way — the only difference is which account the
// charge is read from, which readChargeFeeFacts handles.
async function handleChargeRefunded(admin: SupabaseClient, event: Stripe.Event) {
  const charge = event.data.object as Stripe.Charge;
  // Connected-account event => the charge lives on that account (direct model).
  const chargeAccountId = (event as unknown as { account?: string }).account ?? null;
  const piId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id ?? null;

  if (!piId) {
    console.log('[charge.refunded] no payment_intent on the charge; nothing to map');
    return;
  }

  // ── which registrations did this charge pay for? ──────────────────────────
  // Installments first (the primary source, same order as refund-registration),
  // falling back to single-pay registrations.
  const { data: instRows } = await admin
    .from('installments')
    .select('registration_id, amount_cents, status')
    .eq('stripe_payment_intent_id', piId);
  const allInst = ((instRows ?? []) as Array<{ registration_id: string; amount_cents: number; status: string }>);
  // Only PAID rows contributed money to this charge, and only they should get a
  // share of the refund — same rule as refund-registration, which builds its PI
  // slots from status='paid'. A failed or paused installment that kept its
  // payment_intent_id would otherwise dilute the split and under-attribute the
  // refund to the registration that actually paid.
  // Fall back to every row on the PI if none are marked paid: mis-attributing a
  // refund is bad, but silently not recording it at all is worse.
  const paidInst = allInst.filter((r) => r.status === 'paid');
  const instForSplit = paidInst.length > 0 ? paidInst : allInst;
  if (paidInst.length === 0 && allInst.length > 0) {
    console.warn(`[charge.refunded] no paid installments on ${piId}; attributing across all ${allInst.length} rows`);
  }
  let slices = instForSplit.map((r) => ({
    registrationId: r.registration_id,
    baseCents: r.amount_cents || 0,
  }));

  if (slices.length === 0) {
    const { data: regRows } = await admin
      .from('registrations')
      .select('id, amount_cents')
      .eq('stripe_payment_intent_id', piId);
    slices = ((regRows ?? []) as Array<{ id: string; amount_cents: number | null }>).map((r) => ({
      registrationId: r.id,
      baseCents: r.amount_cents || 0,
    }));
  }

  if (slices.length === 0) {
    // A charge from outside our registration flow (or one we never recorded).
    // Not an error — 200 and move on.
    console.log(`[charge.refunded] no registrations found for ${piId}; ignoring`);
    return;
  }

  // ── which refunds on this charge have we not recorded yet? ────────────────
  // charge.refunds on the event payload is a truncated list. Re-list from the
  // API so a charge with many partial refunds cannot silently drop the oldest.
  let refundObjects: Stripe.Refund[] = [];
  try {
    const listed = await stripe.refunds.list(
      { charge: charge.id, limit: 100 },
      chargeAccountId ? { stripeAccount: chargeAccountId } : undefined,
    );
    refundObjects = listed.data ?? [];
  } catch (listErr) {
    console.error('[charge.refunded] could not list refunds, falling back to the event payload:', listErr);
    refundObjects = (charge.refunds?.data ?? []) as Stripe.Refund[];
  }
  // A refund is only MONEY once Stripe says 'succeeded'. The other two states
  // both matter but must not be treated as final:
  //   pending — recorded so it is visible, but no fee refund and no
  //     payment_status change until it settles. get_revenue_summary and
  //     get_revenue_activity both filter status='succeeded', so a pending row
  //     stays out of the operator's numbers until it is real.
  //   failed  — an earlier pending row must be marked failed, or a refund that
  //     bounced at the bank would sit in our records looking successful.
  const relevant = refundObjects.filter(
    (r) => r.status === 'succeeded' || r.status === 'pending' || r.status === 'failed',
  );
  if (relevant.length === 0) return;

  // Refunds that FAILED: settle any row we already wrote for them, then drop
  // them from the main loop — there is nothing to attribute or refund.
  const failedIds = relevant.filter((r) => r.status === 'failed').map((r) => r.id);
  if (failedIds.length > 0) {
    const { error: failErr } = await admin
      .from('refunds')
      .update({ status: 'failed', failure_reason: 'Stripe reports this refund failed', succeeded_at: null })
      .in('stripe_refund_id', failedIds)
      .neq('status', 'failed');
    if (failErr) console.error('[charge.refunded] could not mark failed refunds:', failErr);
  }

  const succeeded = relevant.filter((r) => r.status !== 'failed');
  if (succeeded.length === 0) return;

  // "Known" means FULLY handled, not merely recorded. Recording the refund and
  // returning our fee are two writes against two systems and cannot be one
  // transaction: if the row lands and the fee refund then fails, a retry that
  // treated the row alone as proof would skip forever and the operator would
  // never be paid back — silently, which is the worst version of it.
  // platform_fee_refunded_cents IS NOT NULL is the completion marker, and the
  // fee refund carries a stable idempotency key so re-running it is safe.
  const { data: knownRows, error: knownErr } = await admin
    .from('refunds')
    .select('stripe_refund_id, registration_id, platform_fee_refunded_cents')
    .in('stripe_refund_id', succeeded.map((r) => r.id));
  // An unreadable list is not an empty one. Read as empty, every finished refund
  // looks new and the family is sent its receipt again. Throwing returns a 500,
  // and Stripe redelivers.
  if (knownErr) throw new Error(`could not read recorded refunds: ${knownErr.message}`);
  const known = new Set(
    ((knownRows ?? []) as Array<{ stripe_refund_id: string; registration_id: string; platform_fee_refunded_cents: number | null }>)
      .filter((r) => r.platform_fee_refunded_cents !== null)
      .map((r) => `${r.stripe_refund_id}:${r.registration_id}`),
  );

  // Our own refunds that refund-registration is still writing. See the end of
  // the loop: the event is handed back to Stripe rather than guessed at.
  const inFlight: string[] = [];

  for (const refund of succeeded) {
    // ── is this OUR refund? ────────────────────────────────────────────────
    // refund-registration stamps the refunds row id onto the Stripe refund's
    // metadata when it creates it. That is the ONLY signal available at this
    // instant: it writes refunds.stripe_refund_id only AFTER the refund exists
    // in Stripe and after its own applicationFees.createRefund round-trip, so a
    // charge.refunded delivered inside that window finds no row by refund id.
    //
    // Matching on the row id instead closes a real double-spend: without it the
    // webhook treats an in-app partial refund as external and issues a SECOND
    // application-fee refund (a 50% refund would return 100% of the margin),
    // and then refund-registration's own write trips the (stripe_refund_id,
    // registration_id) unique index and leaves its row stuck at 'pending'.
    //
    // The in-app path owns these end to end — it reports a fee-refund failure
    // straight back to the operator — so this path only heals the row id and
    // never touches money.
    const ownRowId = (refund.metadata ?? {}).enrops_refund_id;
    let ownRowToResume: OwnRefundRow | null = null;
    if (ownRowId) {
      // Waits a few seconds when the row is recent and unfinished, because that
      // is refund-registration still running and not a call that died. Reading
      // it as dead is what split one child's refund across a sibling and sent
      // extra receipts. See _shared/ownRefund.ts.
      const state = await resolveOwnRefund({
        readRow: async () => {
          const { data, error } = await admin
            .from('refunds')
            // platform_fee_refunded_cents is the completion marker - the same one
            // `known` uses above - and decides whether we step aside or resume.
            .select('id, registration_id, stripe_refund_id, status, platform_fee_refunded_cents')
            .eq('id', ownRowId)
            .maybeSingle();
          if (error) throw new Error(`could not read refunds row ${ownRowId}: ${error.message}`);
          return data as OwnRefundRow | null;
        },
        refundCreatedMs: (refund.created ?? 0) * 1000,
      });
      const own = state.kind === 'missing' ? null : state.row;
      if (own) {
        if (!own.stripe_refund_id) {
          // Writing the same value refund-registration is about to write is
          // idempotent; doing it here means an in-app call that died between
          // creating the refund and recording its id still leaves a linked row.
          const { error: healErr } = await admin
            .from('refunds')
            .update({ stripe_refund_id: refund.id })
            .eq('id', own.id)
            .is('stripe_refund_id', null);
          if (healErr && (healErr as { code?: string }).code !== '23505') {
            // Resuming needs this link: without it the insert below cannot
            // collide with the row we already have, and writes a second one.
            if (state.kind === 'resume') {
              throw new Error(`could not link refunds row ${own.id}: ${healErr.message}`);
            }
            console.error('[charge.refunded] could not link the in-app refund row:', healErr);
          }
        }
        if (state.kind === 'in_flight') {
          inFlight.push(refund.id);
          continue;
        }
        // STRIPE IS THE AUTHORITY ON WHETHER THE MONEY MOVED, and this event
        // says it did. Previously this branch linked the id and left `status`
        // alone, which stranded two real states:
        //   'pending'  - the in-app call died before it could record success,
        //                so the row held its share of the ceiling forever.
        //   'failed'   - the refund SUCCEEDED at Stripe but the reply timed
        //                out, so enrops released the ceiling and the operator
        //                could hand the same dollars out again as a credit.
        // Promoting here fixes both, and it is the only place that can: enrops
        // never learns the outcome of a request it did not get an answer to.
        // WE ONLY STEP ASIDE WHEN THE JOB IS ACTUALLY FINISHED.
        //
        // "refund-registration owns the fee refund" holds only while that
        // request is alive. On the ambiguous-timeout path it threw between
        // creating the Stripe refund and calling applicationFees.createRefund,
        // so `platform_fee_refunded_cents` is NULL and the provider's margin
        // never came back - while the row read as a clean, complete refund.
        // The money layer lists "fee return fires on every refund" as a settled
        // invariant, and the 8 September $7.12 settled by hand in Stripe is the
        // incident it was settled BY, not the design.
        //
        // So the completion marker is the same one `known` uses above -
        // platform_fee_refunded_cents IS NOT NULL - and when it is null we fall
        // through instead of continuing. `recordExternalRefund` then hits the
        // UNIQUE (stripe_refund_id, registration_id) we just stamped, takes its
        // existing 23505 adopt branch ("the retry that repairs a half-done
        // refund"), promotes the row with Stripe's own timestamp, clears the
        // stale outcome and runs the fee attempt in the same pass. All of that
        // already existed; the `continue` was the only thing holding it off.
        // The fee refund carries a stable idempotency key, so arriving here
        // twice is safe.
        if (own.platform_fee_refunded_cents !== null) {
          // Finished. Still promote a row Stripe has now settled, or it stays
          // invisible to get_revenue_summary, which filters on 'succeeded'.
          // Gated on Stripe's OWN status because `succeeded` above is filtered
          // on `!== 'failed'` and still carries pending ACH returns, and this
          // file's rule is that a refund is only money once Stripe says so.
          if (refund.status === 'succeeded' && own.status !== 'succeeded') {
            const { error: statusErr } = await admin
              .from('refunds')
              .update({
                status: 'succeeded',
                // Stripe's timestamp, not "when this webhook ran" - both
                // revenue reads bucket by succeeded_at, so a retry delivered
                // days later would drop the money into the wrong period.
                succeeded_at: refund.created
                  ? new Date(refund.created * 1000).toISOString()
                  : new Date().toISOString(),
              })
              .eq('id', own.id)
              .neq('status', 'succeeded');
            if (statusErr) {
              console.error('[charge.refunded] could not promote the in-app refund row to succeeded:', statusErr);
            }
          }
          continue;
        }
        console.log(
          `[charge.refunded] ${refund.id} is ours but its fee return never completed; resuming it here`,
        );
        // deliberate fall-through to the recording path below
        ownRowToResume = own;
      } else {
        console.warn(`[charge.refunded] ${refund.id} claims refunds row ${ownRowId}, which does not exist`);
      }
    }

    // A refund enrops made belongs to the one registration it was made for. Only
    // a refund made outside enrops is split across the charge.
    const target = ownRefundTarget(
      ownRowToResume,
      (refund.metadata ?? {}).enrops_registration_id,
      slices.map((s) => s.registrationId),
    );
    const allocation = target
      ? [{ registrationId: target, amountCents: refund.amount ?? 0 }]
      : allocateRefundAcrossRegistrations(refund.amount ?? 0, slices);
    const unrecorded = allocation.filter((a) => !known.has(`${refund.id}:${a.registrationId}`));
    if (unrecorded.length === 0) continue; // already handled — Enrops-initiated, or a replay

    console.log(
      `[charge.refunded] recording ${refund.id} (${refund.amount}c) against ${unrecorded.length} registration(s)`,
    );

    // The operator's stated reason, for reporting only. v4: "Log the operator's
    // stated refund reason for reporting only, when available. It should never
    // block or delay processing."
    const statedReason = [refund.reason, (refund.metadata ?? {}).reason]
      .filter(Boolean).join(' / ').slice(0, 500) || null;

    for (const slice of unrecorded) {
      await recordExternalRefund(admin, {
        registrationId: slice.registrationId,
        amountCents: slice.amountCents,
        paymentIntentId: piId,
        stripeRefundId: refund.id,
        chargeAccountId,
        reason: statedReason,
        // Stripe's own timestamp for the refund, NOT "when this webhook ran".
        // get_revenue_summary and get_revenue_activity both bucket refunds by
        // succeeded_at, so a retry delivered days later — or a replay — would
        // otherwise drop the money into the wrong reporting period.
        succeededAt: refund.created
          ? new Date(refund.created * 1000).toISOString()
          : new Date().toISOString(),
        // Only a 'succeeded' refund is money. A pending one is recorded so it
        // is visible, but returns no fee and moves no payment_status until it
        // settles — see the status filter above.
        settled: refund.status === 'succeeded',
        ownRowId: ownRowToResume?.id ?? null,
      });
    }
  }

  // Nothing was written for these. A non-200 makes Stripe redeliver, and by then
  // the row is either finished (we step aside) or old enough to be a dead call
  // (we resume it). Thrown last so every other refund above is still handled.
  if (inFlight.length > 0) {
    throw new Error(`enrops is still finishing ${inFlight.join(', ')}; redeliver`);
  }
}

/**
 * Record ONE registration's share of a refund that was issued outside Enrops,
 * and return the unearned part of our fee.
 *
 * Fail-soft per registration on purpose: with a multi-child cart, one child's
 * bookkeeping failing must not stop the others being recorded. Anything that
 * goes wrong is logged loudly, because it is money.
 */
async function recordExternalRefund(
  admin: SupabaseClient,
  input: {
    registrationId: string;
    amountCents: number;
    paymentIntentId: string;
    stripeRefundId: string;
    chargeAccountId: string | null;
    reason: string | null;
    succeededAt: string;
    settled: boolean;
    /** The refunds row when finishing a refund enrops started; null otherwise. */
    ownRowId: string | null;
  },
) {
  const { data: regData } = await admin
    .from('registrations')
    // registered_at: a late joiner's fee refund is measured against the
    // sessions they bought - the same as refund-registration, so a refund made
    // from Stripe and one made in enrops return the same fee.
    .select('id, organization_id, program_id, camp_session_id, parent_id, student_id, payment_status, registered_at')
    .eq('id', input.registrationId)
    .maybeSingle();
  const reg = regData as {
    id: string; organization_id: string; program_id: string | null; camp_session_id: string | null;
    parent_id: string | null; student_id: string | null; payment_status: string | null;
    registered_at: string | null;
  } | null;
  if (!reg) {
    console.error(`[charge.refunded] registration ${input.registrationId} vanished; skipping`);
    return;
  }

  const { data: orgRow } = await admin
    .from('organizations')
    .select('stripe_fee_payer, stripe_account_id')
    .eq('id', reg.organization_id)
    .maybeSingle();
  const org = orgRow as { stripe_fee_payer?: string; stripe_account_id?: string | null } | null;

  // SAME-ORG GUARD. This handler runs with the service role, so RLS is not
  // protecting anything here — the only thing tying this charge to this
  // registration is a payment_intent id we looked up. For a connected-account
  // event, assert that the registration's org really owns the account the
  // charge lived on before moving any money. Refusing costs us a log line;
  // guessing wrong refunds one operator's fee out of another's balance.
  if (input.chargeAccountId && org?.stripe_account_id !== input.chargeAccountId) {
    console.error(
      `[charge.refunded] REFUSING ${input.stripeRefundId}: registration ${reg.id} belongs to org ` +
      `${reg.organization_id} (account ${org?.stripe_account_id ?? 'none'}), but the charge lived on ` +
      `${input.chargeAccountId}. Not recording and not refunding any fee.`,
    );
    return;
  }

  // Insert first, so the UNIQUE (stripe_refund_id, registration_id) is what
  // decides whether this is a replay — not a read we did earlier that could
  // have raced another delivery of the same event.
  const { data: rowData, error: insErr } = await admin
    .from('refunds')
    .insert({
      registration_id: reg.id,
      organization_id: reg.organization_id,
      stripe_payment_intent_id: input.paymentIntentId,
      stripe_refund_id: input.stripeRefundId,
      amount_cents: input.amountCents,
      reason: input.reason,
      // NULL = nobody in Enrops did this; it came from the operator's own
      // Stripe dashboard. That is the flag reporting uses to tell the two
      // origins apart.
      refunded_by_user_id: null,
      status: input.settled ? 'succeeded' : 'pending',
      succeeded_at: input.settled ? input.succeededAt : null,
    })
    .select('id')
    .single();

  let refundRowId: string;
  // Null unless we adopt a row somebody else created; see the enrollment event.
  let refundedByUserId: string | null = null;
  if (insErr) {
    if ((insErr as { code?: string }).code === '23505') {
      // Already recorded, but we only get here when the fee was NOT settled
      // (see the `known` filter). Adopt the existing row and finish the job
      // rather than returning — this is the retry that repairs a half-done
      // refund. Deliberately does NOT re-record or re-refund the family.
      const { data: existing } = await admin
        .from('refunds')
        .select('id, refunded_by_user_id')
        .eq('stripe_refund_id', input.stripeRefundId)
        .eq('registration_id', reg.id)
        .maybeSingle();
      const existingRow = existing as { id: string; refunded_by_user_id: string | null } | null;
      const found = existingRow?.id;
      refundedByUserId = existingRow?.refunded_by_user_id ?? null;
      if (!found) {
        console.error(`[charge.refunded] 23505 but no row found for ${input.stripeRefundId}/${reg.id}`);
        return;
      }
      console.log(`[charge.refunded] resuming a half-finished refund ${input.stripeRefundId} for ${reg.id}`);
      refundRowId = found;
      // A row first written while the refund was pending must be promoted the
      // moment Stripe settles it, or it stays invisible to get_revenue_summary
      // (which filters status='succeeded') forever.
      if (input.settled) {
        await admin
          .from('refunds')
          // fee_return_outcome is cleared WITH failure_reason, never left
          // behind it. The two are written together everywhere else, and a row
          // that kept a stale 'failed' after its explanation was cleared would
          // show an operator a red line about a fee that did not come back,
          // with nothing saying why. NULL is the honest state for a re-settle:
          // the fee attempt below runs in this same pass and writes the real
          // outcome, and if it throws first, "no outcome recorded" is true.
          .update({ status: 'succeeded', succeeded_at: input.succeededAt, failure_reason: null, fee_return_outcome: null })
          .eq('id', found)
          .neq('status', 'succeeded');
      }
    } else {
      console.error('[charge.refunded] failed to record the refund row:', insErr);
      return;
    }
  } else {
    refundRowId = (rowData as { id: string }).id;
  }

  // Not settled yet: the row exists and is visible, but nothing else may
  // happen. Returning our fee — or moving payment_status — for a refund that
  // can still bounce at the bank would leave the fee paid out and the family
  // marked refunded with no way back. platform_fee_refunded_cents stays NULL,
  // which is exactly what makes the next delivery pick this up and finish it.
  if (!input.settled) {
    console.log(`[charge.refunded] ${input.stripeRefundId} is still pending; recorded, no fee refund yet`);
    return;
  }

  // ── fire the prorated application-fee refund (v4 section 2 + 3) ───────────
  let feeRefunded = 0;
  // Hoisted ONLY so the catch can name the debt in the alert. Both are declared
  // inside the try otherwise, and a catch cannot see them - which is why the
  // first version of the alert did not compile. Deliberately not reused for
  // anything else: the try's own `facts` and `owed` remain the values in play.
  let alertFeeId: string | null = null;
  let alertOwedCents = 0;
  // Did we manage to READ the fee facts at all? Distinguishes "this charge has
  // no application fee, nothing is owed" (facts read, alertFeeId null) from "we
  // could not ask Stripe, so a debt may exist and we cannot size it" (facts not
  // read). Both leave alertFeeId null, and treating them the same way is what
  // made a Stripe outage produce silence.
  let alertFactsRead = false;
  try {
    const proration = await loadProration(admin, {
      organization_id: reg.organization_id,
      program_id: reg.program_id,
      camp_session_id: reg.camp_session_id,
      registered_at: reg.registered_at ?? null,
    });
    const facts = await readChargeFeeFacts(stripe, input.paymentIntentId, input.chargeAccountId);
    alertFactsRead = true;

    // Legacy own-platform destination orgs (stripe_fee_payer != 'tenant') carry
    // no uplift and no third party to make whole, so they get no fee refund —
    // same guard as refund-registration, so the two paths cannot diverge.
    const feeRefundApplies = input.chargeAccountId !== null || org?.stripe_fee_payer === 'tenant';

    const owed = feeRefundApplies
      ? computeMarginRefund({
          applicationFeeCents: facts.applicationFeeCents,
          stripeFeeCents: facts.stripeFeeCents,
          chargeAmountCents: facts.chargeAmountCents,
          refundAmountCents: input.amountCents,
          alreadyRefundedFeeCents: facts.alreadyRefundedFeeCents,
          remainingFraction: proration.fraction,
        })
      : 0;
    // Captured for the catch's alert, before anything below can throw.
    //
    // alertOwedCents is deliberately NOT set here. The try also contains the
    // `refunds` UPDATE below, so a fee refund that SUCCEEDED followed by a
    // failed database write lands in the same catch. Setting the debt eagerly
    // here would email "we could not return $X" about money we had just
    // returned, and the reader's correct next action - refund it in Stripe -
    // would be a SECOND application-fee refund. A false alarm on this channel
    // costs real money, so the debt is armed only for the window in which it is
    // genuinely outstanding: set immediately before the attempt, cleared the
    // instant it succeeds.
    alertFeeId = facts.applicationFeeId;

    // ALREADY DONE? Ask Stripe, don't infer. A fee refund we issued carries the
    // Stripe refund id and registration it covered, so a retry can see its own
    // earlier work directly. This is what makes the resume path safe: without
    // it, a retry either skips forever (operator never paid) or re-refunds
    // (paid twice), and an idempotency key cannot break the tie because the
    // recomputed amount legitimately shifts as other refunds land on the same
    // charge.
    const existingFeeRefund = facts.feeRefunds.find(
      (fr) =>
        fr.metadata[FEE_REFUND_SOURCE_KEY] === input.stripeRefundId &&
        fr.metadata[FEE_REFUND_REGISTRATION_KEY] === reg.id,
    );

    if (existingFeeRefund) {
      feeRefunded = existingFeeRefund.amount;
      console.log(
        `[charge.refunded] fee for ${input.stripeRefundId}/${reg.id} was already returned (${feeRefunded}c); recording only`,
      );
    } else if (owed > 0 && facts.applicationFeeId) {
      // Platform-scoped even for a direct charge: the ApplicationFee belongs to
      // the platform on both charge models. The idempotency key still guards
      // two deliveries racing within the same instant; the metadata check above
      // is what guards a retry minutes or hours later.
      // ARM the debt: from here until the call returns, this money is genuinely
      // outstanding and a throw means nobody has been paid back.
      alertOwedCents = owed;
      try {
        const feeRefund = await stripe.applicationFees.createRefund(
          facts.applicationFeeId,
          {
            amount: owed,
            metadata: {
              [FEE_REFUND_SOURCE_KEY]: input.stripeRefundId,
              [FEE_REFUND_REGISTRATION_KEY]: reg.id,
            },
          },
          { idempotencyKey: `appfee_ext_${input.stripeRefundId}_${reg.id}` },
        );
        feeRefunded = feeRefund.amount ?? owed;
        // DISARM: the money is back. Anything that throws after this line is a
        // bookkeeping failure, not an unpaid debt, and must not be emailed as
        // one.
        alertOwedCents = 0;
      } catch (keyErr) {
        // An idempotency-key conflict is PROOF that a call with this exact key
        // already went through - only the amount has since drifted, because
        // other refunds landed on the same charge in between. That can only
        // happen for a fee refund issued before we started tagging them.
        // Without this branch the row stays unsettled and retries forever.
        // Untagged refunds cannot occur going forward (prod has none, and every
        // new one is tagged at creation), so this is a terminator, not a path.
        const code = (keyErr as { raw?: { type?: string; code?: string } }).raw;
        const isKeyConflict = code?.type === 'idempotency_error' || code?.code === 'idempotency_key_in_use';
        if (!isKeyConflict) throw keyErr;
        // The fee WAS returned - but by how much, we cannot know: the amount has
        // drifted since, and the original call carries no tag to read it off.
        // Deliberately do NOT write a guess into a money column. Leave the row
        // unsettled and loudly flagged so a human reconciles it. Nothing is
        // stuck: the handler still returns 200, so Stripe does not retry, and
        // no money is at risk - only this one record is incomplete.
        // Unreachable for anything created after tagging shipped, and prod has
        // no pre-tagging refunds at all.
        // DISARM before throwing. This branch is reached only when the fee WAS
        // returned - that is what an idempotency-key conflict proves - so the
        // shortfall alert must not fire. It would tell the reader to refund a
        // fee that has already been refunded. What this case needs is a human
        // reconciling one incomplete RECORD, which the throw and the
        // failure_reason below both say.
        alertOwedCents = 0;
        throw new Error(
          `the platform fee was already returned by an untagged earlier call, so its exact amount ` +
          `could not be attributed to this refund. Reconcile ${facts.applicationFeeId} by hand.`,
        );
      }
    }

    await admin.from('refunds')
      .update({
        platform_fee_refunded_cents: feeRefunded,
        // Money layer blocker 1, checkbox 5. Same helper the in-app path uses,
        // so a refund started in Stripe and the same refund started in enrops
        // are labelled identically on the money page.
        fee_return_outcome: feeReturnOutcome({
          owedCents: owed,
          applicationFeeId: facts.applicationFeeId,
          returnedCents: feeRefunded,
          failed: false,
        }),
      })
      .eq('id', refundRowId);
  } catch (feeErr) {
    // The family already has their money — Stripe did that before telling us.
    // What may not have happened is returning our fee. Never swallow it: this
    // is money owed to the operator and it is invisible unless we say so.
    const m = feeErr as { raw?: { message?: string }; message?: string };
    const msg = m.raw?.message ?? m.message ?? 'unknown';
    console.error(
      `[charge.refunded] recorded ${input.stripeRefundId} but the platform-fee refund FAILED for registration ${reg.id}: ${msg}`,
    );
    // fee_return_outcome rides the SAME invariant the alert does, rather than
    // a second signal that could disagree with it: alertOwedCents is armed only
    // for the window in which the money is genuinely outstanding, and is
    // disarmed the instant the fee comes back. So a catch with it still armed
    // is a real failure, and a catch with it disarmed is a bookkeeping failure
    // AFTER the money moved - the refunds UPDATE above is inside this try, and
    // so is the idempotency-conflict branch, which reaches here only when the
    // fee WAS returned.
    //
    // In that second case the outcome is deliberately left NULL rather than
    // written as 'failed'. Labelling returned money as failed is what would
    // send somebody to refund the fee a second time, which is the exact class
    // of mistake this column exists to prevent. NULL reads as an incomplete
    // record, which is what it is, and failure_reason below says why.
    const outcomeUpdate = alertOwedCents > 0 ? { fee_return_outcome: 'failed' as const } : {};
    await admin.from('refunds')
      .update({
        failure_reason: `refund recorded from Stripe, but returning the platform fee failed: ${msg}`,
        ...outcomeUpdate,
      })
      .eq('id', refundRowId);

    // AND TELL SOMEBODY. This is the SECOND path that can fail this way, and
    // until 2026-09-10 both of them only wrote the failure down. refund-
    // registration is the one that bit us on 2026-09-08; this one is reached
    // when the refund is issued in the Stripe dashboard rather than in enrops,
    // which is exactly the route somebody takes when the app is not to hand.
    // Alerting only the other path would leave the quieter half silent.
    //
    // owed is the amount we tried and failed to return. It is in scope here and
    // is the same number the other path reports.
    await alertMarginShortfall(admin, {
      refundRowId,
      organizationId: reg.organization_id,
      registrationId: reg.id,
      items: alertFeeId
        ? [{ applicationFeeId: alertFeeId, owedCents: alertOwedCents, reason: msg }]
        : [],
      // Only when we never got the facts. If we DID read them and there is no
      // fee, nothing is owed and the alert correctly stays quiet.
      amountUnknown: !alertFactsRead,
      resendApiKey: RESEND_API_KEY,
      siteUrl: PUBLIC_SITE_URL,
      isAllowed: isEmailAllowed,
    });
  }

  // ── advance payment_status, same rule as refund-registration ──────────────
  // chargedForReg is hoisted because the receipt below needs the same number:
  // whether the family got their WHOLE charge back decides what we may tell
  // them about the enrops fee.
  let chargedForReg = 0;
  let baseForReg = 0;
  try {
    // THESE THREE READS DECIDE WHAT THE FAMILY IS TOLD, so they may not fail
    // quietly. The money doc's section 6 leaves exactly one blocker-1 item
    // open - "Logs every attempt, success or failure, somewhere we can both
    // see", because "a zero cannot tell 'no fee was owed' from 'we never
    // tried'" - and section 15 asks for "Service-fee refund failures: Zero",
    // a number nobody can report honestly against a read that discards its
    // own error. Section 10 puts emails inside the truthful-claims rule, and
    // the checkout copy promises the fee "is refunded if your registration is
    // refunded", so a receipt built on a silently-empty read is a pricing
    // statement to a family that is not exactly true.
    const { data: paidRows, error: paidErr } = await admin
      .from('refunds')
      .select('amount_cents')
      .eq('registration_id', reg.id)
      .eq('status', 'succeeded');
    const totalRefunded = ((paidRows ?? []) as Array<{ amount_cents: number }>)
      .reduce((s, r) => s + (r.amount_cents || 0), 0);

    const { data: instPaid, error: instPaidErr } = await admin
      .from('installments')
      .select('amount_cents, stripe_payment_intent_id, stripe_charge_account_id')
      .eq('registration_id', reg.id)
      .eq('status', 'paid');
    const instRowsPaid = ((instPaid ?? []) as Array<{
      amount_cents: number; stripe_payment_intent_id: string | null; stripe_charge_account_id: string | null;
    }>);
    const instTotal = instRowsPaid.reduce((s, r) => s + (r.amount_cents || 0), 0);
    const { data: regAmt, error: regAmtErr } = await admin
      .from('registrations').select('amount_cents').eq('id', reg.id).maybeSingle();
    const basePaid = instTotal > 0 ? instTotal : ((regAmt as { amount_cents?: number } | null)?.amount_cents ?? 0);

    // ANY of the three unreadable and we do not know what this family is owed
    // or has had back. Say so where it can be seen, and then do not write a
    // status or promise a fee outcome off numbers we could not read.
    if (paidErr || instPaidErr || regAmtErr) {
      const why = [
        paidErr && `prior refunds: ${paidErr.message}`,
        instPaidErr && `instalments: ${instPaidErr.message}`,
        regAmtErr && `registration amount: ${regAmtErr.message}`,
      ].filter(Boolean).join('; ');
      console.error(
        `[charge.refunded] SERVICE-FEE REFUND OUTCOME UNVERIFIED for registration ${reg.id} - ${why}. ` +
        `payment_status left unchanged and no fee claim made to the family.`,
      );
      // Leave the label alone rather than write a wrong one. A stale 'partial'
      // is recoverable and visible; a wrong 'refunded' decrements the
      // registration counter this doc's section 5 defines and dirties the
      // history section 9 item 13 says the dark gate needs.
      throw new Error(`refund totals unreadable: ${why}`);
    }

    // COMPARE LIKE WITH LIKE. refunds.amount_cents is what the card was actually
    // credited — base PLUS any platform fee passed through to the family —
    // whereas installments/registrations.amount_cents is the BASE price only.
    // Comparing the two directly marks a registration fully 'refunded' as soon
    // as the base is covered, while the family is still owed the fee portion,
    // and disagrees with refund-registration, which raises its ceiling to the
    // real charged amount for exactly this reason.
    //
    // Absorb orgs charged base only, so the ceiling is unchanged for them; the
    // reads are cheap and only happen on a refund.
    const piScopes = new Map<string, string | null>();
    for (const r of instRowsPaid) {
      if (r.stripe_payment_intent_id) piScopes.set(r.stripe_payment_intent_id, r.stripe_charge_account_id ?? null);
    }
    if (piScopes.size === 0) piScopes.set(input.paymentIntentId, input.chargeAccountId);

    let chargedPaid = 0;
    for (const [pi, acct] of piScopes) {
      try {
        const facts = await readChargeFeeFacts(stripe, pi, acct);
        // This registration's share of that charge, split by the base amounts
        // that made it up — a PI can cover a multi-child cart.
        const { data: sharers } = await admin
          .from('installments').select('amount_cents').eq('stripe_payment_intent_id', pi);
        let baseOnPi = ((sharers ?? []) as Array<{ amount_cents: number }>)
          .reduce((s, r) => s + (r.amount_cents || 0), 0);
        if (baseOnPi <= 0) {
          const { data: regSharers } = await admin
            .from('registrations').select('amount_cents').eq('stripe_payment_intent_id', pi);
          baseOnPi = ((regSharers ?? []) as Array<{ amount_cents: number | null }>)
            .reduce((s, r) => s + (r.amount_cents || 0), 0);
        }
        const mine = instRowsPaid
          .filter((r) => r.stripe_payment_intent_id === pi)
          .reduce((s, r) => s + (r.amount_cents || 0), 0)
          || basePaid;
        chargedPaid += baseOnPi > 0 ? Math.round((facts.chargeAmountCents * mine) / baseOnPi) : mine;
      } catch (ceilErr) {
        console.error(`[charge.refunded] could not read the charged total for ${pi}; using base`, ceilErr);
        chargedPaid = 0; // fall back below rather than under-count
        break;
      }
    }
    // Never LOWER the ceiling: if the maths disagrees, keep the base.
    const totalPaid = Math.max(basePaid, chargedPaid);
    chargedForReg = totalPaid;
    baseForReg = basePaid;

    // THE SAME RULE refund-registration uses, read from the database rather
    // than spelled a second time here. Both copies used to say
    // `refunded >= paid` with no credits subtracted, so a registration settled
    // by a mix of refund and credit could never reach 'refunded' - it read
    // 'partial' forever, implying more was still to come back.
    const { data: psData, error: psErr } = await admin
      .rpc('registration_payment_status_after_refund', {
        p_registration_id: reg.id,
        p_paid_cents: totalPaid,
      });
    if (psErr) console.error('[charge.refunded] payment_status rule read failed:', psErr);
    const newStatus = (psData as string | null) ?? null;
    if (newStatus && newStatus !== reg.payment_status) {
      await admin.from('registrations').update({ payment_status: newStatus }).eq('id', reg.id);
    }
  } catch (statusErr) {
    console.error('[charge.refunded] payment_status update failed (non-fatal):', statusErr);
  }

  let receiptAlreadySent = false;
  // ── tell the family (v4 section 8) ─────────────────────────────────────
  // The operator refunded inside their own Stripe, so Stripe sent them its own
  // terse notice and nothing explained it. This is the same receipt the in-app
  // path sends, from the same renderer, so the family cannot get different copy
  // depending on where the operator clicked. Reached for refunds made outside
  // enrops, and for one of ours whose call died part-way. The second kind may
  // already have sent its receipt before it died, so ask the send log first.
  try {
    if (input.ownRowId) {
      const { data: sentRows, error: sentErr } = await admin
        .from('automation_run_recipients')
        .select('id')
        .eq('organization_id', reg.organization_id)
        .eq('source', 'refund_receipt')
        .eq('status', 'sent')
        // refund-registration keys its receipt on its row ids, joined with '_'
        // when one refund spans several payments; this handler keys on Stripe's.
        .or(`context_key.like.*${input.ownRowId}*,context_key.eq.refunded:${input.stripeRefundId}`)
        .limit(1);
      // Unreadable: send. Hearing twice about a real refund is better than a
      // family never hearing about it at all.
      if (sentErr) console.error('[charge.refunded] could not check for an earlier receipt:', sentErr.message);
      if (sentRows?.length) {
        console.log(`[charge.refunded] receipt for ${input.stripeRefundId} already went out; not sending another`);
        receiptAlreadySent = true;
      }
    }
    const { data: parentRow } = receiptAlreadySent ? { data: null } : await admin
      .from('parents').select('email, first_name, last_name').eq('id', reg.parent_id).maybeSingle();
    const parent = parentRow as { email?: string; first_name?: string; last_name?: string } | null;
    if (parent?.email) {
      const brand = await loadOrgBrand(admin, reg.organization_id);
      const { data: studentRow } = await admin
        .from('students').select('first_name').eq('id', reg.student_id).maybeSingle();
      let programName: string | null = null;
      if (reg.program_id) {
        const { data: p } = await admin
          .from('programs').select('curriculum').eq('id', reg.program_id).maybeSingle();
        programName = (p as { curriculum?: string } | null)?.curriculum ?? null;
      } else if (reg.camp_session_id) {
        const { data: c } = await admin
          .from('camp_sessions').select('curriculum_name').eq('id', reg.camp_session_id).maybeSingle();
        programName = (c as { curriculum_name?: string } | null)?.curriculum_name ?? null;
      }
      const familyFee = chargedForReg > baseForReg ? chargedForReg - baseForReg : null;
      const r = await sendRefundReceipt({
        to: parent.email,
        from: formatFromAddress(brand),
        replyTo: brand.reply_to,
        resendApiKey: RESEND_API_KEY,
        isAllowed: isEmailAllowed,
        origin: 'stripe_dashboard',
        parentName: `${parent.first_name ?? ''} ${parent.last_name ?? ''}`.trim(),
        childName: (studentRow as { first_name?: string } | null)?.first_name ?? null,
        programName,
        orgName: brand.org_name,
        refundedCents: input.amountCents,
        chargedCents: chargedForReg || null,
        familyFeeCents: familyFee,
        // Stripe tells us money moved, not what the operator decided about the
        // roster. Null omits the sentence entirely rather than assert "still on
        // the roster" after a full refund, which would often be wrong.
        withdrawn: null,
        accentColor: brand.accent_color,
      });
      if (!r.sent) console.warn(`[charge.refunded] receipt not sent to ${parent.email}: ${r.reason}`);
      // Record it, same as the in-product refund path. Keyed on Stripe's own
      // refund id: stable across the retries this handler is explicitly built to
      // absorb, and unique per refund, so a second partial refund on the same
      // charge correctly gets its own row instead of overwriting the first.
      // Only log an ATTEMPTED send — same rule as the in-product refund path.
      // A suppression (no recipient, staging allowlist, no API key) is a
      // decision, and the delivery panel is documented to carry genuine failures
      // only.
      if (r.attempted) await logTransactionalSend(admin, {
        organizationId: reg.organization_id,
        source: 'refund_receipt',
        contextKey: `refunded:${input.stripeRefundId}`,
        email: parent.email,
        parentId: reg.parent_id ?? null,
        subject: r.subject ?? null,
        send: r.sent
          ? { ok: true, id: r.messageId ?? null }
          : { ok: false, error: formatSendError(r.status, r.detail ?? r.reason) },
      });
    }
  } catch (receiptErr) {
    console.error('[charge.refunded] receipt failed (refund itself is recorded):', receiptErr);
  }

  // v4 section 8 items 3-4, the review ask and the referral ask, USED TO FIRE
  // HERE too. Removed 2026-07-31 on Arielle's review: wrong moment to ask. See
  // the matching note in refund-registration. The section 4 alert below stays.

  // v4 section 4: a flag nobody is told about is a flag nobody sees. Internal
  // heads-up only, throttled to once per operator per month, and it can never
  // affect the refund that just happened.
  await maybeAlertOperatorFlagged(admin, {
    organizationId: reg.organization_id,
    resendApiKey: RESEND_API_KEY,
    siteUrl: PUBLIC_SITE_URL,
    isAllowed: isEmailAllowed,
  });

  // Same churn signal the in-app path logs, so reporting does not depend on
  // where the refund was started.
  await logEnrollmentEvent(admin, {
    organizationId: reg.organization_id,
    parentId: reg.parent_id,
    studentId: reg.student_id,
    programId: reg.program_id,
    campSessionId: reg.camp_session_id,
    registrationId: reg.id,
    actionType: ENROLLMENT_ACTIONS.REFUNDED,
    metadata: {
      amount_refunded_cents: input.amountCents,
      platform_fee_refunded_cents: feeRefunded,
      // Read the origin off the row rather than asserting it. This function
      // also runs on the adopt path, which can be repairing a row somebody
      // created in Enrops; hardcoding the label would quietly file those under
      // "operator refunded in Stripe" and make any origin reporting wrong for
      // exactly the failure cases.
      origin: refundedByUserId ? 'enrops' : 'stripe_dashboard',
    },
    dedupeKey: `refunded:${input.stripeRefundId}:${reg.id}`,
  });
}

// ── charge.dispute.* — Arielle's v4 section 5 ──────────────────────────────
//
// "Optionally surface dispute status inside the Enrops dashboard (read-only)
// so operators don't have to check two places."
//
// STRICTLY A MIRROR. Enrops never responds to a dispute, never uploads
// evidence and never decides one. Stripe (and, on a direct charge, the
// operator's own dashboard) remains the place that happens. All this does is
// stop an operator finding out late because they were not watching a second
// dashboard.
//
// WHOSE MONEY: recorded per dispute rather than assumed. On a DIRECT charge
// Stripe debits the operator, which is what section 5 assumes throughout. On a
// DESTINATION charge Stripe debits the PLATFORM "with or without on_behalf_of",
// so Enrops carries J2S's disputes permanently. Storing borne_by means the UI
// can tell the truth instead of repeating the checklist's assumption.
async function handleDispute(admin: SupabaseClient, event: Stripe.Event) {
  const dispute = event.data.object as Stripe.Dispute;
  const chargeAccountId = (event as unknown as { account?: string }).account ?? null;
  const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id ?? null;
  const piId = typeof dispute.payment_intent === 'string'
    ? dispute.payment_intent
    : dispute.payment_intent?.id ?? null;

  // Find the org via the charge we already recorded. A dispute we cannot map to
  // a registration is not an error worth failing the webhook over, but it IS
  // worth logging: it means money is being clawed back on a charge we have no
  // record of. The lookup is shared with the fraud-warning alert; this caller
  // keeps its original behaviour and does not act on lookupFailed.
  const { organizationId, registrationId } = await resolveChargeOwner(admin, piId, chargeAccountId);
  if (!organizationId) {
    console.error(
      `[dispute] ${dispute.id} could not be mapped to an org (pi=${piId}, acct=${chargeAccountId}); not recording`,
    );
    return;
  }

  const row = {
    organization_id: organizationId,
    stripe_dispute_id: dispute.id,
    stripe_charge_id: chargeId,
    stripe_payment_intent_id: piId,
    stripe_charge_account_id: chargeAccountId,
    registration_id: registrationId,
    amount_cents: dispute.amount ?? 0,
    currency: dispute.currency ?? 'usd',
    reason: dispute.reason ?? null,
    status: dispute.status,
    // Direct = the operator's balance. Platform-scoped = ours.
    borne_by: chargeAccountId ? 'operator' : 'platform',
    evidence_due_at: dispute.evidence_details?.due_by
      ? new Date(dispute.evidence_details.due_by * 1000).toISOString()
      : null,
    opened_at: dispute.created ? new Date(dispute.created * 1000).toISOString() : null,
    closed_at: (dispute.status === 'won' || dispute.status === 'lost')
      ? new Date().toISOString()
      : null,
    updated_at: new Date().toISOString(),
  };

  // Upsert on the dispute id: Stripe sends several events for one dispute as it
  // moves through its lifecycle, and each should update the same row rather
  // than stack duplicates. onConflict targets the UNIQUE(stripe_dispute_id)
  // index; the table has no UPDATE policy but this runs as the service role.
  const { error } = await admin.from('disputes').upsert(row, { onConflict: 'stripe_dispute_id' });
  if (error) {
    console.error('[dispute] could not record:', error);
    return;
  }
  console.log(`[dispute] ${dispute.id} ${dispute.status} (${row.borne_by} bears it) for org ${organizationId}`);
}

// ── radar.early_fraud_warning.created ──────────────────────────────────────
//
// The cardholder's bank reported a charge as fraud. Alert the operator's own
// inbox once, with the family's contact details, so they can call the family
// the same day. Never refunds or changes anything. Full rationale in
// _shared/fraudWarningAlert.ts.
//
// The handler lives in _shared/fraudWarningAlert.ts; this binds it to this
// file's Stripe client, brand loader and operator-alert sender.
function fraudWarningDeps(admin: SupabaseClient) {
  return {
    retrieveCharge: (chargeId: string, stripeAccount: string | null) =>
      stripe.charges.retrieve(chargeId, {}, stripeAccount ? { stripeAccount } : undefined) as unknown as Promise<{
        amount?: number | null; created?: number | null; calculated_statement_descriptor?: string | null;
      }>,
    loadBrand: (orgId: string) => loadOrgBrand(admin, orgId),
    sendAlert: (brand: OrgBrand, to: string | null, subject: string, body: string, idempotencyKey: string) =>
      sendOperatorAlert({ brand, to, subject, body, idempotencyKey }),
  };
}

async function autoCreateParentAccount(
  admin: SupabaseClient,
  brand: OrgBrand,
  email: string,
  name: string,
  orgSlug: string,
  // Nullable: the caller passes the tenant's own inbox, which may not exist.
  // The alert below puts a parent's email address in the SUBJECT line.
  alertEmail: string | null,
) {
  // Paginate through ALL auth users. A bare listUsers() returns only the first
  // page (default 50), so past that the existence check reads FALSE for parents
  // who do have an account -- we then attempt createUser on every checkout and
  // rely on it throwing "already been registered" to reach the right branch.
  // Same fix, same shape, as invite-parents.
  const existing = await findAuthUserByEmail(admin, email);

  if (existing) {
    console.log(`Auth user already exists for ${email}, sending dashboard link email`);
    // DELIBERATELY does not link parents.auth_id here. The address is whatever
    // was typed into guest checkout and nobody has proven control of it, so
    // linking on it would hand a family's records to the real owner of a
    // mistyped address. The link happens in claim_parent_record() (20260727b)
    // when they sign in, which is the moment that proof exists -- and the email
    // below is exactly what carries them there.
    await sendAccountReadyEmail(admin, brand, email, name, orgSlug, false);
    return;
  }

  const { data: newUser, error: createErr } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { full_name: name },
  });

  if (createErr) {
    if (createErr.message?.includes('already been registered')) {
      console.log(`Auth user already registered for ${email} (race condition), sending dashboard link`);
      await sendAccountReadyEmail(admin, brand, email, name, orgSlug, false);
      return;
    }
    console.error(`Failed to create auth user for ${email}:`, createErr);
    await sendOperatorAlert({
      brand,
      to: alertEmail,
      subject: `Auto-create account failed for ${email}`,
      body: `Could not create auth user for ${email} after successful payment. Error: ${createErr.message}. The parent can still create an account manually at ${PUBLIC_SITE_URL}/${orgSlug}/login.`,
    });
    return;
  }

  console.log(`Auth user created for ${email}: ${newUser?.user?.id}`);
  await sendAccountReadyEmail(admin, brand, email, name, orgSlug, true);
}

async function sendAccountReadyEmail(admin: SupabaseClient, brand: OrgBrand, email: string, name: string, orgSlug: string, isNew: boolean) {
  const firstName = name ? name.split(' ')[0] : 'there';
  const dashboardUrl = `${PUBLIC_SITE_URL}/${orgSlug}/dashboard`;
  const loginUrl = `${PUBLIC_SITE_URL}/${orgSlug}/login`;
  const loginDisplay = loginUrl.replace(/^https?:\/\//, '');

  let signInUrl = loginUrl;
  try {
    const { data: linkData, error: linkErr } = await admin.auth.admin.generateLink({
      type: 'magiclink',
      email,
      options: { redirectTo: dashboardUrl },
    });
    if (linkData?.properties?.action_link) {
      signInUrl = linkData.properties.action_link;
      console.log(`Magic link generated for ${email}`);
    } else {
      console.warn('generateLink returned no action_link:', linkErr?.message);
    }
  } catch (err) {
    console.warn('generateLink failed, falling back to login URL:', (err as Error).message);
  }

  const subject = isNew
    ? `Your parent account is ready — ${brand.org_name}`
    : `See your child's program details — ${brand.org_name}`;

  const logoBlock = brand.logo_url
    ? `<img src="${brand.logo_url}" alt="${escapeHtml(brand.org_name)}" style="max-height:40px;display:block;margin:0 auto 12px;" />`
    : `<div style="color:${brand.accent_color};font-size:14px;font-weight:700;letter-spacing:2px;text-transform:uppercase;">${escapeHtml(brand.org_name)}</div>`;

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Your Account</title></head><body style="margin:0;padding:0;background:${brand.page_bg_color};font-family:${brand.font_family};"><div style="max-width:600px;margin:0 auto;background:#fff;"><div style="background:linear-gradient(135deg,${brand.primary_color},${brand.secondary_color});padding:40px 30px;text-align:center;">${logoBlock}<h1 style="color:#fff;margin:12px 0 0;font-family:${brand.font_family};font-size:28px;">${isNew ? 'Your account is ready!' : 'View your programs'}</h1></div><div style="padding:32px 30px;"><p style="margin:0 0 16px;font-size:16px;color:#1A1530;">Hi ${escapeHtml(firstName)},</p><p style="margin:0 0 24px;font-size:16px;color:#1A1530;line-height:1.6;">${isNew ? 'We created a parent account for you automatically when you registered. Tap the button below to see your child\'s program schedule and arrival details.' : 'Tap the button below to view your children\'s program details and schedules.'}</p><div style="text-align:center;margin:32px 0;"><a href="${signInUrl}" style="display:inline-block;background:${brand.primary_color};color:#fff;text-decoration:none;padding:16px 40px;border-radius:8px;font-size:16px;font-weight:700;">View my dashboard</a></div><p style="margin:0 0 8px;font-size:14px;color:#6b6880;">This link expires in 24 hours. After that, you can always sign in at <a href="${loginUrl}" style="color:${brand.primary_color};">${loginDisplay}</a> using the magic link option.</p><p style="margin:24px 0 0;font-size:14px;color:#6b6880;">Questions? Reach us at <a href="mailto:${brand.reply_to}" style="color:${brand.primary_color};">${brand.reply_to}</a></p></div><div style="background:#1A1530;padding:20px 30px 6px;text-align:center;color:#fff;opacity:0.6;font-size:12px;">${escapeHtml(brand.org_name)} &middot; ${new Date().getFullYear()}</div><div style="background:#1A1530;padding:0 30px 18px;text-align:center;">${renderPlatformFooterHtml("accountReady", { tone: "dark" })}</div></div></body></html>`;

  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
      body: JSON.stringify({
        from: formatFromAddress(brand), to: email, subject, html,
        reply_to: brand.reply_to,
        tags: [{ name: 'type', value: isNew ? 'account_created' : 'account_reminder' }],
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      console.error('Account email send failed:', resp.status, errText);
    } else {
      console.log(`Account ${isNew ? 'created' : 'reminder'} email sent to ${email}`);
    }
  } catch (err) {
    console.error('Account email error:', err);
  }
}

// Every operator alert in this file funnels through here, which is why the
// no-recipient check lives here rather than at each of the eleven call sites.
// `to` is nullable ON PURPOSE: it is the tenant's own inbox (brand
// .tenant_alert_email or a raw organizations.alert_email), never the cascading
// brand.alert_email, because every body we send names a family, a contractor,
// or a provider's Stripe internals. A missing address means we have nowhere
// inside the tenant to put it, and the answer is to refuse and say so - never
// to fall back to the platform, which is how this data reached Enrops before.
//
// Returns whether Resend accepted the email. Existing callers ignore it; the
// fraud-warning alert uses it to release its claim and have Stripe retry.
async function sendOperatorAlert(
  { brand, to, subject, body, idempotencyKey }: {
    brand: OrgBrand; to: string | null; subject: string; body: string;
    /** Optional. When set, Resend drops a repeat of the same key (24h), so a retry cannot send twice. */
    idempotencyKey?: string;
  },
): Promise<boolean> {
  if (!to) {
    console.error('[stripe-webhook] operator alert NOT sent - org has no inbox of its own', {
      organization_id: brand.org_id,
      subject,
    });
    return false;
  }
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${RESEND_API_KEY}`,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: formatFromAddress(brand), to,
        subject: `[Enrops Alert] ${subject}`, text: body,
        tags: [{ name: 'type', value: 'operator_alert' }],
      }),
    });
    // A keyed send answered 409 means Resend has already seen this key - an
    // earlier attempt was accepted (its body may differ, since the email is
    // rebuilt from fresh reads). The email went out; reporting failure would
    // release the claim and loop retries for the key's 24h lifetime.
    if (idempotencyKey && resp.status === 409) {
      console.log(`[stripe-webhook] operator alert already sent under key ${idempotencyKey}`);
      return true;
    }
    if (!resp.ok) {
      console.error('Operator alert send failed:', resp.status, await resp.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error('Operator alert send failed:', err);
    return false;
  }
}

// Move a scholarship gift to its settled state. Called from all three payment
// outcomes; a session with no gift simply matches no row.
//
// FORWARD-ONLY, by filtering on the states a row may legally move FROM. Stripe
// redelivers webhooks and does not promise order: an out-of-order retry of
// `completed` after `async_payment_succeeded` would otherwise knock a paid gift
// back to processing, and a redelivered `async_payment_failed` would mark a
// settled one failed. Both would be invisible - the money is right either way,
// only the fund's own ledger would lie.
//
// Never throws. A gift that fails to settle is an accounting problem to chase,
// not a reason to fail the webhook and have Stripe retry the whole enrollment.
async function settleDonation(
  admin: SupabaseClient,
  sessionId: string,
  to: 'processing' | 'paid' | 'failed',
  paymentIntentId: string | null,
): Promise<void> {
  const allowedFrom = to === 'processing' ? ['pending'] : ['pending', 'processing'];
  const patch: Record<string, unknown> = { status: to };
  if (paymentIntentId) patch.stripe_payment_intent_id = paymentIntentId;
  if (to === 'paid') patch.paid_at = new Date().toISOString();
  try {
    const { data, error } = await admin
      .from('donations')
      .update(patch)
      .eq('stripe_checkout_session_id', sessionId)
      .in('status', allowedFrom)
      .select('id, gift_cents');
    if (error) {
      // Logged where a person reads it: an operator whose fund total is short
      // needs to be able to find out why, and console.error alone would not
      // tell them. Non-fatal by design.
      console.error(`[stripe-webhook] donation settle to '${to}' failed for session ${sessionId}:`, error.message);
      return;
    }
    if (data?.length) {
      console.log(`[stripe-webhook] donation ${data[0].id} (${data[0].gift_cents}c) -> ${to}`);
    }
  } catch (e) {
    console.error(`[stripe-webhook] donation settle threw for session ${sessionId}:`, (e as Error).message);
  }
}

// The Stay All Day note on a confirmation row (20261202a), or '' for any other
// registration. Morning half: pack a lunch, pick up from the afternoon camp.
// Afternoon half: no separate drop-off. Camp names are escaped (free text).
// Only when THE SAME CHILD's other half is in this same payment (`all`): today
// the two halves are always bought together, but a later "pay one half" path
// must not inherit a promise the order doesn't keep.
// deno-lint-ignore no-explicit-any
function stayAllDayLine(r: any, all: any[] = []): string {
  const pp = r?.program_pair;
  const pid = r?.programs?.id;
  if (!r?.program_pair_id || !pp || !pid) return '';
  const otherPid = pid === pp.am_program_id ? pp.pm_program_id : pp.am_program_id;
  const sid = r?.students?.id;
  const hasOther = all.some((o) => o?.id !== r.id && o?.programs?.id === otherPid && sid && o?.students?.id === sid);
  if (!hasOther) return '';
  if (pid === pp.am_program_id) {
    const pm = escapeHtml(pp.pm?.curriculum || 'the afternoon camp');
    const end = pp.pm?.end_time ? ` at ${escapeHtml(pp.pm.end_time)}` : '';
    return `pack a lunch. Your child stays for a supervised lunch and ${pm}; pick up from the afternoon camp${end}.`;
  }
  if (pid === pp.pm_program_id) {
    const am = escapeHtml(pp.am?.curriculum || 'the morning camp');
    return `your child comes straight from ${am} after lunch. No separate drop-off.`;
  }
  return '';
}

// Early drop-off / late pickup bought with this camp (20261222a), as email
// HTML lines, or ''. The camp's own time is the inner edge (the add-on was
// pinned to it when saved; reading the camp keeps a later hours change right).
// Cancelled / didn't-run ones are left out. Times are operator text: escaped.
// deno-lint-ignore no-explicit-any
function addonLines(r: any, fmt: (c: number) => string): string {
  const list = Array.isArray(r?.registration_addons) ? r.registration_addons : [];
  return list
    // deno-lint-ignore no-explicit-any
    .filter((a: any) => a?.camp_addons && (a.status === 'pending' || a.status === 'confirmed'))
    // deno-lint-ignore no-explicit-any
    .sort((a: any, b: any) => (a.camp_addons.kind === 'early_dropoff' ? 0 : 1) - (b.camp_addons.kind === 'early_dropoff' ? 0 : 1))
    // deno-lint-ignore no-explicit-any
    .map((a: any) => {
      const early = a.camp_addons.kind === 'early_dropoff';
      const from = early ? a.camp_addons.start_time : (r?.programs?.end_time ?? a.camp_addons.start_time);
      const to = early ? (r?.programs?.start_time ?? a.camp_addons.end_time) : a.camp_addons.end_time;
      const hours = from && to ? `, ${escapeHtml(from)} to ${escapeHtml(to)}` : '';
      const note = a.status === 'confirmed'
        ? 'Confirmed.'
        : "We'll confirm by email 14 days before camp. If it doesn't run, you get a full refund.";
      return `<div style="font-size:13px;color:#1A1530;margin-top:6px;"><strong>${early ? 'Early drop-off' : 'Late pickup'}</strong>${hours} (${fmt(a.price_cents)}, included above). ${note}</div>`;
    })
    .join('');
}

async function sendConfirmationEmail({
  admin, brand, to, parentName, registrations, totalCents, sessionId, useInstallments, installmentInfo,
  donationCents = 0, donationCoveredFeeCents = 0, enropsFeeCents = 0, bankDiscountCents = 0,
}: {
  admin: SupabaseClient;
  brand: OrgBrand;
  to: string; parentName: string; registrations: any[]; totalCents: number; sessionId: string; useInstallments: boolean;
  installmentInfo: { paidToday: number; installment2Amount: number; installment2Date: string; installment3Amount: number; installment3Date: string; } | null;
  /** The scholarship gift, if the family added one. Its own receipt line. */
  donationCents?: number;
  donationCoveredFeeCents?: number;
  /**
   * The enrops service fee the family paid, derived at the call site from what
   * was actually charged. 0 for an org that absorbs it, and then no row shows.
   */
  enropsFeeCents?: number;
  /**
   * What paying by bank saved this family, if they paid that way. 0 renders no
   * line - including when the org charges the same on both rails.
   */
  bankDiscountCents?: number;
}) {
  // Check the org's thank-you automation toggle + override. The automations row
  // is created lazily — operators who never visited the Automations tab have no
  // row and get the default behavior (send the email, use template defaults
  // baked here). Toggling enabled=false explicitly suppresses the send.
  const { data: thankYouAutomation } = await admin
    .from('automations')
    .select(`
      enabled, subject_override, body_override,
      template:automation_templates!inner ( key, default_subject, default_body )
    `)
    .eq('organization_id', brand.org_id)
    .eq('template.key', 'thank_you')
    .maybeSingle() as { data: { enabled: boolean; subject_override: string | null; body_override: string | null; template: { default_subject: string; default_body: string } } | null };

  if (thankYouAutomation && thankYouAutomation.enabled === false) {
    console.log(`[stripe-webhook] thank_you disabled for org ${brand.org_id} — skipping confirmation email`);
    return;
  }

  const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  const fmtDate = (iso: string) => iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }) : '';
  const greeting = parentName ? `Hi ${parentName.split(' ')[0]}` : 'Hi there';

  // PARENT-safe instructions only. This email used to print the instructor-facing
  // pair, which is where staff logistics and door codes live ("get the orange
  // binder from Annie", "the instructor should be here by 2:15"), and it goes to
  // every paying family. lifecycle-automations-cron already documented this rule
  // for the welcome mail; this sender was the one that never followed it. All 53
  // prod sites with instructor text also have parent text, so nothing is lost.
  const hasAnyArrival = registrations.some((r) => r.programs?.program_locations?.parent_arrival_instructions || r.programs?.program_locations?.parent_dismissal_instructions);

  const regRows = registrations.map((r) => {
    const p = r.programs;
    const s = r.students;
    const loc = p?.program_locations;
    // Site AND room, through the one shared helper - so this email, the parent
    // portal and the welcome mail cannot disagree about which room a class is in.
    const locationName = venueLabel(loc?.name, p?.room, loc?.room_number) || '';
    const programName = p?.curriculum || 'Program';
    const timeDisplay = p?.start_time
      ? (p?.end_time ? `${p.start_time}&ndash;${p.end_time}` : p.start_time)
      : '';
    const firstDate = p?.first_session_date ? fmtDate(p.first_session_date) : 'Date TBD';

    const hasArrival = !!(loc?.parent_arrival_instructions || loc?.parent_dismissal_instructions);
    const arrivalRow = hasArrival
      ? (() => {
          const parts: string[] = [];
          if (loc.parent_arrival_instructions) parts.push(`<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${brand.primary_color};margin-bottom:4px;">Arrival</div><div style="font-size:13px;color:#1A1530;line-height:1.6;">${loc.parent_arrival_instructions}</div>`);
          if (loc.parent_dismissal_instructions) parts.push(`<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:${brand.primary_color};margin:${loc.parent_arrival_instructions ? '12px 0 4px' : '0 0 4px'};">Dismissal</div><div style="font-size:13px;color:#1A1530;line-height:1.6;">${loc.parent_dismissal_instructions}</div>`);
          return `<tr><td colspan="2" style="padding:0 16px 16px;"><table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;"><tr><td style="padding:10px 12px;background:#F9F8FE;border-radius:8px;border-left:3px solid ${brand.primary_color};font-family:${brand.font_family};">${parts.join('')}</td></tr></table></td></tr>`;
        })()
      : '';

    return `<tr>
        <td style="padding:16px 16px ${hasArrival ? '8px' : '16px'};border-bottom:${hasArrival ? 'none' : '1px solid #EDE9FE'};font-family:${brand.font_family};">
          <div style="font-size:16px;font-weight:700;color:#1A1530;">${programName}</div>
          <div style="font-size:14px;color:#6b6880;margin-top:4px;">${s?.first_name || ''} ${s?.last_name || ''} &middot; ${locationName}</div>
          <div style="font-size:14px;color:#6b6880;margin-top:4px;">${p?.day_of_week || ''}s &middot; ${timeDisplay}</div>
          <div style="font-size:13px;color:${brand.primary_color};margin-top:8px;font-weight:600;">First session: ${firstDate}</div>
          ${stayAllDayLine(r, registrations) ? `<div style="font-size:13px;color:#1A1530;margin-top:6px;"><strong>Stay All Day:</strong> ${stayAllDayLine(r, registrations)}</div>` : ''}
          ${addonLines(r, fmt)}
        </td>
        <td style="padding:16px;text-align:right;vertical-align:top;border-bottom:${hasArrival ? 'none' : '1px solid #EDE9FE'};font-family:${brand.font_family};font-weight:700;color:#1A1530;">
          ${fmt(r.amount_cents)}
        </td>
      </tr>${hasArrival ? `${arrivalRow}<tr><td colspan="2" style="border-bottom:1px solid #EDE9FE;"></td></tr>` : ''}`;
  }).join('');

  // Both faces here are brand.font_family. The "Total paid" figure and the
  // account-ready heading were hardcoded to 'Titan One',Georgia,serif - tenant 1's
  // display face, sitting in code every tenant's families receive. Nobody actually
  // saw Titan One: these emails link no webfont, so it never resolved and every
  // recipient, J2S included, got the Georgia fallback - a serif that is nobody's
  // brand. Using the tenant stack is both the correct multi-tenant answer and
  // closer to what each provider's own emails should look like.
  // The gift's own receipt line. Sits between the registration rows and the
  // total, exactly where a reader looking for the difference will look.
  //
  // THAT GAP IS NOW CLOSED - see feeRow below. This used to read "it does NOT
  // make the receipt add up on its own", because totalCents is
  // session.amount_total and the enrops service fee inside it had no row. The
  // note said adding one was a change to every family's receipt and belonged
  // in its own pass. This is that pass (money layer section 4, 21 Sept).
  //
  // The fee cover is named on the SAME line rather than as a second row: it is
  // part of what they gave, not a charge levied on them, and splitting it out
  // would read as a fee on a donation.
  const donationRow = donationCents > 0
    ? `<tr><td style="padding:16px;border-bottom:1px solid #EDE9FE;font-family:${brand.font_family};">
          <div style="font-size:16px;font-weight:700;color:#1A1530;">Scholarship fund donation</div>
          <div style="font-size:14px;color:#6b6880;margin-top:4px;">Thank you &mdash; this helps another family join.${
            donationCoveredFeeCents > 0
              ? ` Includes ${fmt(donationCoveredFeeCents)} you added so processing does not come out of your gift.`
              : ''
          }</div>
        </td>
        <td style="padding:16px;text-align:right;vertical-align:top;border-bottom:1px solid #EDE9FE;font-family:${brand.font_family};font-weight:700;color:#1A1530;">
          ${fmt(donationCents + donationCoveredFeeCents)}
        </td>
      </tr>`
    : '';

  // The enrops service fee, between the registration rows and the total, which
  // is where a reader looking for the difference will look - the same place
  // and the same reasoning as the gift row above.
  //
  // Named "enrops service fee", never "processing fee" or "card fee". That
  // wording is legal, not cosmetic: this is enrops's own charge taken as a
  // Stripe application fee, not a markup on the card transaction, and
  // "processing" is the word that makes a reader file it as a card surcharge.
  // Same rule as the checkout line item in _shared/passThroughFee.ts.
  //
  // No row at all when it is zero, which is every org that absorbs the fee -
  // their families see exactly the receipt they see today.
  // THE FEE ROW SHOWS THE CARD FEE WHEN A DISCOUNT IS SHOWN, and this is the
  // only arrangement that both matches the doc and still adds up.
  //
  // A family paying by bank was charged the BANK fee, so "fee $4.80" followed
  // by "discount -$2.40" would make the rows sum to less than Total paid - the
  // very defect this receipt work exists to remove, reintroduced by the line
  // meant to be generous. Caught before landing by asking whether the receipt
  // still reconciles, which is the invariant, not a nice-to-have.
  //
  // So the fee row states the card fee, the discount takes it down to what
  // they actually paid, and registrations + fee - discount + gift = total.
  // That is also exactly section 4's column order: "Program price, enrops
  // service fee, bank payment discount if used, total paid".
  const feeRowCents = enropsFeeCents + bankDiscountCents;

  // Presented as a saving they already received, never as a card penalty - the
  // same framing rule the checkout uses, and the reason it is legal where a
  // surcharge is not.
  const bankDiscountRow = bankDiscountCents > 0
    ? `<tr><td style="padding:16px;border-bottom:1px solid #EDE9FE;font-family:${brand.font_family};">
          <div style="font-size:16px;font-weight:700;color:#1A1530;">Bank payment discount</div>
          <div style="font-size:14px;color:#6b6880;margin-top:4px;">You saved this by paying from your bank account instead of a card.</div>
        </td>
        <td style="padding:16px;text-align:right;vertical-align:top;border-bottom:1px solid #EDE9FE;font-family:${brand.font_family};font-weight:700;color:#1A1530;">
          &minus;${fmt(bankDiscountCents)}
        </td>
      </tr>`
    : '';

  const feeRow = feeRowCents > 0
    ? `<tr><td style="padding:16px;border-bottom:1px solid #EDE9FE;font-family:${brand.font_family};">
          <div style="font-size:16px;font-weight:700;color:#1A1530;">enrops service fee</div>
          <div style="font-size:14px;color:#6b6880;margin-top:4px;">Covers your online registration. Refunded if your registration is refunded.</div>
        </td>
        <td style="padding:16px;text-align:right;vertical-align:top;border-bottom:1px solid #EDE9FE;font-family:${brand.font_family};font-weight:700;color:#1A1530;">
          ${fmt(feeRowCents)}
        </td>
      </tr>`
    : '';

  const totalsBlock = useInstallments && installmentInfo
    ? `<tr><td colspan="2" style="padding:20px 16px;background:#F5F3FF;"><div style="font-family:${brand.font_family};font-size:15px;font-weight:700;color:${brand.secondary_color};margin-bottom:12px;">Your payment plan</div><table cellpadding="0" cellspacing="0" style="width:100%;font-family:${brand.font_family};font-size:14px;color:#1A1530;"><tr><td style="padding:6px 0;">Today (paid)</td><td style="padding:6px 0;text-align:right;font-weight:700;">${fmt(installmentInfo.paidToday)}</td></tr><tr><td style="padding:6px 0;">Installment 2 &middot; ${fmtDate(installmentInfo.installment2Date)}</td><td style="padding:6px 0;text-align:right;">${fmt(installmentInfo.installment2Amount)}</td></tr><tr><td style="padding:6px 0;">Installment 3 &middot; ${fmtDate(installmentInfo.installment3Date)}</td><td style="padding:6px 0;text-align:right;">${fmt(installmentInfo.installment3Amount)}</td></tr><tr><td style="padding:8px 0 0;border-top:1px solid #DDD8FA;font-weight:700;">Total</td><td style="padding:8px 0 0;border-top:1px solid #DDD8FA;text-align:right;font-weight:700;">${fmt(installmentInfo.paidToday + installmentInfo.installment2Amount + installmentInfo.installment3Amount)}</td></tr></table><div style="font-family:${brand.font_family};font-size:12px;color:#6b6880;margin-top:10px;">Your card on file will be charged automatically on each date. We'll email you before each charge.</div></td></tr>`
    : `<tr><td style="padding:20px 16px;font-family:${brand.font_family};font-size:18px;font-weight:700;color:#1A1530;">Total paid</td><td style="padding:20px 16px;text-align:right;font-family:${brand.font_family};font-size:24px;color:${brand.accent_color};">${fmt(totalCents)}</td></tr>`;

  // Build the auto-generated summary block — operators who customize the body
  // get this slotted in via the {{registration_summary_block}} token. Wraps
  // the registration table + totals/payment plan in a single <table>.
  // CONFIRMATION NUMBER. Jeff asked directly whether families get one; they did
  // not. sessionId existed here only as an internal Resend tag and the .ics uid
  // seed, so the single durable record of the purchase carried nothing a family
  // could quote or an operator could look up.
  //
  // Shown in FULL, not truncated the way the success page does it. The page is
  // glanced at once; the email is where someone goes three weeks later to ask about
  // a charge, and a shortened id cannot be searched in Stripe. (The page's truncated
  // version is now inconsistent with this - worth aligning, but changing a second
  // surface belongs in its own change, not smuggled into this one.)
  //
  // Inside summaryBlock so it stays attached to the receipt rather than to one
  // template's wording: it then appears in the built-in body AND in any operator
  // body that slots in {{registration_summary_block}}.
  //
  // NOT a guarantee, and worth knowing before operator body-editing ships: an
  // operator who deletes that token loses the amounts, the class details and this
  // confirmation number in one stroke, silently. The editor should make that token
  // hard to remove by accident - putting the number here does not solve that, it
  // just avoids adding a SECOND thing that can be lost separately.
  const confirmationRow = sessionId
    ? `<tr><td colspan="2" style="padding:12px 16px 0;font-family:${brand.font_family};font-size:12px;color:#6b6880;border-top:1px solid #EDE9FE;">Confirmation number<br><span style="font-family:ui-monospace,'Cascadia Mono',Consolas,monospace;font-size:12px;color:#1A1530;word-break:break-all;">${escapeHtml(sessionId)}</span></td></tr>`
    : '';

  const summaryBlock = `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin-bottom:24px;font-family:${brand.font_family};">
        ${regRows}
        ${feeRow}
        ${bankDiscountRow}
        ${donationRow}
        ${totalsBlock}
        ${confirmationRow}
      </table>`;

  // White-background email shell — logo on top, no platform-color gradient.
  // Matches the lifecycle-automations-cron shell so tenants get a consistent
  // look across every email Enrops sends on their behalf.
  const logoBlock = brand.logo_url
    ? `<img src="${brand.logo_url}" alt="${escapeHtml(brand.org_name)}" style="max-height:56px;display:block;margin:0 auto;" />`
    : `<div style="color:${brand.primary_color};font-size:18px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;text-align:center;">${escapeHtml(brand.org_name)}</div>`;

  const senderShortName = (brand.sender_name?.split(' @ ')[0]?.trim()) || brand.org_name;
  const childFirstName = registrations[0]?.students?.first_name || 'your child';

  // ── Calendar invite ──────────────────────────────────────────────────────
  // Build a real, closure-aware .ics from each program's derived session dates
  // (never hardcoded — derive_program_session_dates honors location/district
  // closures) plus the program's stored class time. Attach the .ics (works in
  // Apple/Google/Outlook) and offer per-program Google Calendar quick-add links.
  // Fully tenant-neutral: names come from the org's own rows. If nothing can be
  // derived (e.g. undated program), the block and attachment are simply omitted.
  let calendarBlock = '';
  const calendarAttachments: { filename: string; content: string }[] = [];
  try {
    const events = await calendarEventsFromRegistrations(
      registrations,
      brand.org_name,
      // The SCHEDULE, not just the dates: a class can meet at a different time
      // on an occasional early-release day, and this .ics is what a parent's
      // reminder fires from.
      async (pid: string) => {
        const { data } = await admin.rpc('derive_program_session_schedule', { p_program_id: pid });
        type Row = { entry_date: string; kind: string; session_time: string | null; session_end_time: string | null };
        return ((data as Row[] | null) ?? [])
          .filter((r) => r?.kind === 'session')
          .map((r) => ({ date: r.entry_date, startTime: r.session_time, endTime: r.session_end_time }));
      },
    );
    const ics = buildIcs(events, { uidSeed: sessionId, nowIso: new Date().toISOString() });
    if (ics) {
      calendarAttachments.push({ filename: 'your-classes.ics', content: toBase64(ics) });
      const totalSessions = events.reduce((n, e) => n + e.sessionDates.length, 0);
      const googleButtons = events
        .map((e) => {
          const url = googleCalendarUrl(e);
          if (!url) return '';
          // Escape the & param separators for HTML (values are already
          // percent-encoded by googleCalendarUrl, so only the raw & need it).
          const safeUrl = url.replace(/&/g, '&amp;');
          return `<a href="${safeUrl}" style="display:inline-block;margin:4px 8px 4px 0;padding:8px 14px;background:${brand.primary_color};color:#ffffff;text-decoration:none;border-radius:8px;font-size:13px;font-weight:700;">${escapeHtml(e.programName)} in Google Calendar</a>`;
        })
        .join('');
      calendarBlock = `<div style="background:#F5F3FF;border-radius:12px;padding:20px;margin:0 0 24px;font-family:${brand.font_family};">
  <div style="font-weight:700;color:${brand.secondary_color};margin-bottom:6px;">Add to your calendar</div>
  <p style="margin:0 0 12px;font-size:14px;color:#1A1530;line-height:1.6;">The attached file (<strong>your-classes.ics</strong>) adds all ${totalSessions} session${totalSessions === 1 ? '' : 's'} in one tap. It works with Apple Calendar, Google Calendar, and Outlook.</p>
  ${googleButtons ? `<p style="margin:0 0 8px;font-size:13px;color:#6b6880;">Prefer Google Calendar? Add your first session:</p><div>${googleButtons}</div>` : ''}
</div>`;
    }
  } catch (calErr) {
    console.error('[stripe-webhook] calendar invite build failed:', calErr);
  }

  // Render the body — operator's override takes precedence over the template
  // default. {{registration_summary_block}} resolves to the auto-table here
  // (stripe-webhook is the only path that emits this token).
  const overrideBody = thankYouAutomation?.body_override
    || thankYouAutomation?.template?.default_body
    || null;
  const overrideSubject = thankYouAutomation?.subject_override
    || thankYouAutomation?.template?.default_subject
    || null;

  let innerBody: string;
  if (overrideBody) {
    innerBody = overrideBody
      .replace(/\{\{first_name\}\}/g, escapeHtml(parentName ? parentName.split(' ')[0] : 'there'))
      .replace(/\{\{child_first_name\}\}/g, escapeHtml(childFirstName))
      .replace(/\{\{org_name\}\}/g, escapeHtml(brand.org_name))
      .replace(/\{\{sender_name\}\}/g, escapeHtml(senderShortName))
      .replace(/\{\{registration_summary_block\}\}/g, summaryBlock);
  } else {
    // No template available yet (org never visited Automations tab AND we
    // couldn't load the default from automation_templates). Fall back to the
    // legacy hardcoded structure so existing tenants keep getting confirmation
    // emails. Same white-shell wrapping as above.
    const arrivalNote = hasAnyArrival
      ? "<li>Arrival and dismissal details are listed above for each program</li>"
      : "<li>We'll share arrival and dismissal details before the first session</li>";
    innerBody = `<p>${escapeHtml(greeting)},</p>
<p>Thanks for signing up! Here's everything you need to know for your child's program.</p>
${summaryBlock}
<div style="background:#EDE9FE;border-radius:12px;padding:20px;margin-bottom:24px;">
  <div style="font-weight:700;color:${brand.secondary_color};margin-bottom:8px;">What happens next?</div>
  <ul style="margin:0;padding-left:20px;color:#1A1530;font-size:14px;line-height:1.8;">
    <li>We'll send a reminder email before the first session</li>
    ${arrivalNote}
    <li>Check your inbox for a separate email with access to your parent dashboard</li>
  </ul>
</div>
<p>Questions? Reach us at <a href="mailto:${brand.reply_to}" style="color:${brand.primary_color};">${brand.reply_to}</a></p>`;
  }

  // color-scheme meta tags prevent Gmail/Apple Mail from auto-inverting the
  // white background in dark mode. Matches the lifecycle-cron shell.
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light"><title>Registration Confirmation</title></head>
<body style="margin:0;padding:0;background:#fbfaf6;font-family:${brand.font_family};color-scheme:light only;supported-color-schemes:light;">
<div style="max-width:600px;margin:0 auto;background:#fff;">
<div style="padding:32px 30px 8px;text-align:center;">${logoBlock}</div>
<div style="padding:16px 30px 32px;color:#1A1530;font-size:16px;line-height:1.6;">
${innerBody}
${calendarBlock}
${renderSignatureBlock(brand)}
</div>
<div style="padding:18px 30px;text-align:center;color:#888;font-size:11px;border-top:1px solid #eee;">
${escapeHtml(brand.org_name)} · ${new Date().getFullYear()}
${renderPlatformFooterHtml("regConfirm")}
</div>
</div>
</body></html>`;

  // Plain-text MIME fallback for accessibility tools + Outlook configs that
  // prefer text/plain. Resend handles multipart packaging when both `html`
  // and `text` are present.
  const plainText = innerBody
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ")
    .replace(/<a\s+[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => `${text} (${href})`)
    .replace(/<[^>]+>/g, "")
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")
    .replace(/&rarr;/g, "→")
    .replace(/&middot;/g, "·")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+/g, " ")
    .trim()
    + (calendarAttachments.length ? "\n\nAdd to your calendar: the attached file (your-classes.ics) adds all your sessions in one tap (Apple Calendar, Google Calendar, and Outlook)." : "")
    + `\n\n${brand.org_name} · ${new Date().getFullYear()}`
    // The text/plain half. Shipping only the HTML footer is a mistake already
    // made once on the lifecycle shell — a text-only reader saw no line at all.
    + `\n${renderPlatformFooterText("regConfirm")}`;

  // Subject — operator override (with {{tokens}} resolved) wins; else fall
  // back to the legacy installments-aware subject for backward compatibility.
  const renderedSubject = overrideSubject
    ? overrideSubject
        .replace(/\{\{first_name\}\}/g, parentName ? parentName.split(' ')[0] : 'there')
        .replace(/\{\{child_first_name\}\}/g, childFirstName)
        .replace(/\{\{org_name\}\}/g, brand.org_name)
        .replace(/\{\{sender_name\}\}/g, senderShortName)
    : useInstallments
      ? `You're registered! Your payment plan is set — ${brand.org_name}`
      : `You're registered! — ${brand.org_name}`;

  const resendResp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({
      from: formatFromAddress(brand), to,
      reply_to: brand.reply_to,
      subject: renderedSubject,
      html,
      text: plainText,
      ...(calendarAttachments.length ? { attachments: calendarAttachments } : {}),
      tags: [
        { name: 'type', value: useInstallments ? 'registration_confirmation_installments' : 'registration_confirmation' },
        { name: 'session', value: sessionId },
      ],
    }),
  });

  // Record the send. Until now this email — the one every paying family gets —
  // was written to no table at all, so "did their confirmation arrive?" could
  // only be answered by asking Resend. The row also gives the delivery webhook
  // something to write its verdict onto, since that matches on message id alone.
  //
  // context_key is the Stripe session, so one confirmation is logged per
  // checkout no matter how many children it covered, and a webhook Stripe
  // retries cannot log it twice.
  let sendOutcome;
  if (resendResp.ok) {
    const okBody = await resendResp.json().catch(() => ({}));
    sendOutcome = { ok: true as const, id: okBody?.id ?? null };
  } else {
    const body = await resendResp.text();
    console.error('Resend send failed:', resendResp.status, body);
    sendOutcome = { ok: false as const, error: formatSendError(resendResp.status, body) };
  }
  await logTransactionalSend(admin, {
    organizationId: brand.org_id,
    source: 'registration_confirmation',
    contextKey: `session:${sessionId}`,
    email: to,
    parentId: registrations.find((r) => r?.parent_id)?.parent_id ?? null,
    subject: renderedSubject,
    send: sendOutcome,
  });
}

// ───────────────────────────────────────────────────────────────────────────
// v18 — operator-side Stripe Connect event handlers
// ───────────────────────────────────────────────────────────────────────────

interface OrgConnectRow {
  id: string;
  name: string | null;
  alert_email: string | null;
  stripe_account_status: string | null;
  stripe_last_account_event_id: string | null;
  // Needed by the alert emails below, not by the status write. What happens to
  // money when an account goes away is entirely different for the two models
  // (see buildChargeRouting in _shared/connectChargeParams.ts): a destination
  // charge falls through to the platform, a direct charge is refused outright.
  // Telling every operator the destination story was false for all of them
  // except J2S.
  stripe_charge_model: string | null;
}

/**
 * A family finished the card form from parent-update-card. Put the new card on
 * their plan and let the nightly charger pick it up.
 *
 * WHY THERE IS NO RETRY HERE. process-installments already collects anything
 * with status='pending' and due_date <= today, so un-pausing an overdue row IS
 * the retry - it runs on the next cron pass. Writing a second charging path
 * beside the one that already works would be a second spelling of the most
 * dangerous rule in the system.
 *
 * SCOPED BY CUSTOMER **AND** ORGANISATION, never customer alone. On the
 * platform, customers are looked up by email at checkout, so one parent who
 * registers with two different destination operators shares a single Stripe
 * Customer across both. Scoping by customer alone would reach into another
 * operator's plan and un-pause rows that family never asked about.
 *
 * PENDING ROWS GET THE NEW CARD TOO. The stalled rows are the visible problem,
 * but a plan with instalment 2 dead and instalment 3 still 'pending' has the
 * dead card on BOTH: fixing only what is paused leaves the next charge to fail
 * for exactly the reason the family just fixed. Their status is left alone -
 * they were never paused - but the card is replaced.
 *
 * parent_notified_failed_at IS CLEARED on the rows we un-pause. It is a
 * once-per-failure guard, so leaving it set would silently swallow the decline
 * notice if the NEW card also failed, and the family would hear nothing at all
 * the second time.
 *
 * NEVER THROWS. A webhook that 500s is retried by Stripe indefinitely; every
 * problem here is logged and answered 200, because the money has not moved and
 * there is nothing for a retry to fix.
 */
async function handleCardUpdate(
  admin: SupabaseClient,
  stripe: Stripe,
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
): Promise<void> {
  const setupIntentId = typeof session.setup_intent === 'string'
    ? session.setup_intent
    : session.setup_intent?.id ?? null;
  if (!setupIntentId) {
    console.warn('[card-update] setup session with no setup_intent:', session.id);
    return;
  }

  // Scoped to the account the event came from. event.account is set exactly for
  // a connected account's own events, which is where a DIRECT operator's setup
  // intent lives - retrieving it platform-scoped would simply not find it.
  const acct = event.account ? { stripeAccount: event.account as string } : undefined;

  let si: Stripe.SetupIntent;
  try {
    si = await stripe.setupIntents.retrieve(setupIntentId, acct);
  } catch (err) {
    console.error('[card-update] could not read setup intent', setupIntentId, err);
    return;
  }

  const meta = si.metadata || {};
  if (meta.enrops_purpose !== 'card_update') {
    // Some other setup session. Not ours to act on, and acting on it would mean
    // rewriting payment details off the back of an intent we did not create.
    console.log('[card-update] ignoring setup intent with purpose', meta.enrops_purpose ?? '(none)');
    return;
  }

  const paymentMethodId = typeof si.payment_method === 'string'
    ? si.payment_method
    : si.payment_method?.id ?? null;

  // THE SETUP INTENT'S OWN CUSTOMER WINS over the metadata copy, and that order
  // matters. Metadata on a connected account is written by whoever created the
  // session; si.customer is Stripe's own record of who this card was saved for
  // and cannot be pointed at somebody else's customer without also moving the
  // card there. Reading the metadata first - which is how this was written -
  // let a forged session name a customer it had nothing to do with.
  const customerId = (typeof si.customer === 'string' ? si.customer : si.customer?.id)
    || (typeof session.customer === 'string' ? session.customer : session.customer?.id)
    || meta.enrops_customer_id
    || null;
  const orgId = meta.enrops_org_id || null;

  // All three are required to write safely. Without the org we cannot scope the
  // update to one operator; without the customer we cannot find the plan; and
  // without a payment method there is nothing to put on it. Any of them missing
  // is a bug upstream, not something to paper over with a partial write.
  if (!paymentMethodId || !customerId || !orgId) {
    console.error('[card-update] refusing to write, missing:', {
      payment_method: !!paymentMethodId, customer: !!customerId, org: !!orgId, setup_intent: setupIntentId,
    });
    return;
  }

  // ── DID THIS EVENT COME FROM THE ORGANISATION IT CLAIMS? ──────────────
  //
  // Without this, the organisation being written to is whatever the metadata
  // says, and metadata on a connected account is written by whoever created the
  // session. Direct-charge operators are onboarded with a FULL Stripe dashboard
  // (controller.stripe_dashboard.type='full' in stripe-connect-onboard), so any
  // of them can create a setup session carrying another tenant's org id and
  // customer id, complete it with any card, and have this handler rewrite that
  // tenant's payment methods, un-pause their rows and clear their notification
  // guard. The families would then get decline emails for a card they never
  // touched.
  //
  // The rule is exact in both directions. A DIRECT org's sessions are created on
  // its own connected account, so its events must carry event.account equal to
  // that account. A DESTINATION org's are created on the platform, so its events
  // must carry no account at all. Anything else is an event pretending to be
  // from somewhere it is not.
  const { data: orgRow, error: orgErr } = await admin
    .from('organizations')
    .select('stripe_account_id, stripe_charge_model')
    .eq('id', orgId)
    .maybeSingle();
  if (orgErr || !orgRow) {
    console.error('[card-update] could not load the org named in metadata:', orgId, orgErr);
    return;
  }
  const expectedAccount = (orgRow as { stripe_charge_model?: string; stripe_account_id?: string | null })
    .stripe_charge_model === 'direct'
    ? ((orgRow as { stripe_account_id?: string | null }).stripe_account_id ?? null)
    : null;
  if ((event.account ?? null) !== expectedAccount) {
    console.error('[card-update] REFUSED: event account does not own this org', {
      org: orgId, event_account: event.account ?? null, expected: expectedAccount,
    });
    return;
  }

  // 1. Every row that will ever be charged gets the new card.
  //
  //    NAMED EXPLICITLY rather than "everything except paid and refunded",
  //    which was the first version. The status CHECK also allows
  //    'paused_program_cancelled' - instalments for a programme that was
  //    cancelled - and a deny-list hands those the family's new card too. They
  //    never charge today, so nothing breaks now; but if one is ever resumed it
  //    would charge a card this family supplied for a different plan entirely.
  //    These three are the states a card update is actually for.
  //
  //    Naming them also makes this NULL-safe for free: a NULL status matches
  //    neither list, and `NOT IN` would have silently dropped it anyway.
  const { data: carded, error: cardErr } = await admin
    .from('installments')
    .update({ stripe_payment_method_id: paymentMethodId })
    .eq('stripe_customer_id', customerId)
    .eq('organization_id', orgId)
    .in('status', ['pending', 'failed', 'paused_card_failed'])
    .select('id, installment_number, status');
  if (cardErr) {
    console.error('[card-update] failed to attach the new card:', cardErr);
    return;
  }

  // 2. Only the STALLED rows change status. A pending row was never paused and
  //    has a due date in the future; flipping it would not make it charge any
  //    sooner, and re-dating somebody's payment plan is not ours to do.
  const { data: resumed, error: resumeErr } = await admin
    .from('installments')
    .update({
      status: 'pending',
      failure_reason: null,
      parent_notified_failed_at: null,
    })
    .eq('stripe_customer_id', customerId)
    .eq('organization_id', orgId)
    .in('status', ['paused_card_failed', 'failed'])
    .select('id, installment_number, amount_cents, due_date');
  if (resumeErr) {
    console.error('[card-update] card attached but rows could not be un-paused:', resumeErr);
    return;
  }

  console.log('[card-update] done', {
    customer: customerId,
    org: orgId,
    connected_account: event.account ?? null,
    rows_recarded: carded?.length ?? 0,
    rows_resumed: resumed?.length ?? 0,
    resumed: (resumed ?? []).map((r) => `#${r.installment_number} $${((r.amount_cents ?? 0) / 100).toFixed(2)} due ${r.due_date}`),
  });
}

async function handleAccountUpdated(
  admin: SupabaseClient,
  event: Stripe.Event,
): Promise<void> {
  const account = event.data.object as Stripe.Account;
  const accountId = account.id;

  // Find the org. No match = either an instructor connected account under the
  // enrops_platform path, or an event for a different system entirely.
  const { data } = await admin
    .from('organizations')
    .select('id, name, alert_email, stripe_account_status, stripe_last_account_event_id, stripe_charge_model')
    .eq('stripe_account_id', accountId)
    .maybeSingle();
  const org = data as OrgConnectRow | null;

  if (!org) {
    // Fall through to instructor-account routing.
    await handleInstructorAccountUpdated(admin, event, account, accountId);
    return;
  }

  // Idempotency.
  if (org.stripe_last_account_event_id === event.id) {
    console.log(`[stripe-webhook] account.updated event ${event.id} already processed for org ${org.id}`);
    return;
  }

  // Map Stripe state to our enum. ONE implementation, shared with
  // sync-operator-stripe-status and stripe-oauth-callback
  // (_shared/operatorAccountStatus.ts) - see that file for the four buckets it
  // decides and the two ('disconnected', 'not_connected') that are set
  // elsewhere and which it must never return.
  //
  // The guards below stay HERE and are deliberately not folded into the shared
  // mapper: wasActive/regressed drives the alert email, and the event-id
  // idempotency above is specific to being event-driven.
  const wasActive = org.stripe_account_status === 'active';

  const {
    status: nextStatus,
    chargesEnabled,
    payoutsEnabled,
    detailsSubmitted,
    disabledReason,
  } = mapOperatorAccountStatus(account);

  const regressed = wasActive && nextStatus !== 'active';

  const { error: updErr } = await admin
    .from('organizations')
    .update({
      stripe_charges_enabled: chargesEnabled,
      stripe_payouts_enabled: payoutsEnabled,
      stripe_account_status: nextStatus,
      stripe_last_account_event_id: event.id,
    })
    .eq('id', org.id);

  if (updErr) {
    console.error(`[stripe-webhook] failed to update org ${org.id}:`, updErr);
    return;
  }

  console.log(
    `[stripe-webhook] account.updated: org ${org.id} -> ${nextStatus} ` +
    `(charges=${chargesEnabled}, payouts=${payoutsEnabled}, details=${detailsSubmitted}, disabled=${disabledReason ?? 'none'})`,
  );

  if (regressed && org.alert_email) {
    const brand = await loadOrgBrand(admin, org.id);
    await sendOperatorAlert({
      brand,
      to: org.alert_email,
      subject: `Stripe paused payments for ${org.name || 'your organization'}`,
      // Same true-per-charge-model rule as the deauthorize alert below.
      body:
        `Stripe has paused your ability to receive payments. New state: ${nextStatus}.\n\n` +
        (disabledReason ? `Reason from Stripe: ${disabledReason}\n\n` : '') +
        (org.stripe_charge_model === 'direct'
          ? `Open the Payments screen in your Enrops admin portal to continue verification, ` +
            `or contact Stripe support directly. Until this is resolved your registration links ` +
            `cannot take payments, so nothing is being charged.`
          : `Open the Finances tab in your Enrops admin portal to continue verification, ` +
            `or contact Stripe support directly. Until this is resolved, new parent payments ` +
            `will land in Enrops's platform account rather than yours.`),
    }).catch((err) => console.warn('regression alert send failed:', err));
  }
}

async function handleAccountDeauthorized(
  admin: SupabaseClient,
  event: Stripe.Event,
): Promise<void> {
  // For account.application.deauthorized, the deauthorized account ID is on
  // event.account (top-level), NOT in event.data.object.
  const accountId = (event.account as string | null) ?? null;
  if (!accountId) {
    console.warn(`[stripe-webhook] account.application.deauthorized has no event.account`);
    return;
  }

  const { data } = await admin
    .from('organizations')
    .select('id, name, alert_email, stripe_last_account_event_id, stripe_charge_model')
    .eq('stripe_account_id', accountId)
    .maybeSingle();
  const org = data as Pick<
    OrgConnectRow,
    'id' | 'name' | 'alert_email' | 'stripe_last_account_event_id' | 'stripe_charge_model'
  > | null;

  if (!org) {
    console.warn(`[stripe-webhook] deauthorize for unknown account ${accountId}`);
    return;
  }

  if (org.stripe_last_account_event_id === event.id) {
    return;
  }

  // Note: we deliberately do NOT clear stripe_account_id. Keep it for audit
  // and so the operator's UI shows "disconnected" rather than reverting to
  // the never-connected onboarding flow. Reconnecting will issue a fresh
  // acct_ID anyway (Stripe doesn't reuse deauthorized accounts).
  const { error: updErr } = await admin
    .from('organizations')
    .update({
      stripe_charges_enabled: false,
      stripe_payouts_enabled: false,
      stripe_account_status: 'disconnected',
      stripe_last_account_event_id: event.id,
    })
    .eq('id', org.id);

  if (updErr) {
    console.error(`[stripe-webhook] failed to flip org ${org.id} to disconnected:`, updErr);
    return;
  }

  console.log(`[stripe-webhook] org ${org.id} (${org.name}) disconnected Stripe Connect`);

  if (org.alert_email) {
    const brand = await loadOrgBrand(admin, org.id);
    await sendOperatorAlert({
      brand,
      to: org.alert_email,
      subject: `Stripe Connect disconnected for ${org.name || 'your organization'}`,
      // Say what is TRUE for THIS org's charge model. "Payments will land in
      // Enrops's account until you reconnect" holds only for a destination org,
      // where buildConnectChargeParams falls through to a platform charge. A
      // direct org is FAILED CLOSED by buildChargeRouting - nothing is charged
      // at all - so promising a transfer of money that was never taken would
      // send the operator looking for funds that do not exist. Both branches
      // are true in the state that selects them.
      body:
        org.stripe_charge_model === 'direct'
          ? `Stripe Connect has been disconnected for your organization.\n\n` +
            `Your registration links have stopped taking payments - families cannot ` +
            `pay you through Enrops until a Stripe account is connected again. Open the ` +
            `Payments screen in your Enrops admin portal to connect one; it takes about ` +
            `a minute if you already have Stripe.`
          : `Stripe Connect has been disconnected for your organization.\n\n` +
            `New parent payments will no longer route to your bank - they will land in ` +
            `Enrops's platform account until you reconnect. Open the Finances tab in your ` +
            `Enrops admin portal to reconnect.`,
    }).catch((err) => console.warn('deauth alert send failed:', err));
  }
}

// ───────────────────────────────────────────────────────────────────────────
// v19 — instructor connected accounts under the Enrops platform
// ───────────────────────────────────────────────────────────────────────────
//
// When an org is on instructor_pay_model='enrops_platform', its instructors'
// Express accounts live under Enrops's main Stripe Connect platform — the
// same platform that hosts operators' Receivables connected accounts. So
// account.updated events for these instructors arrive HERE, not in the
// legacy stripe-connect-instructor-webhook (which is wired to J2S's own
// platform).
//
// We gate on org.instructor_pay_model = 'enrops_platform' so a misrouted
// legacy event (e.g. somebody added the J2S-platform webhook to this
// endpoint by mistake) can't accidentally rewrite the wrong row.

async function handleInstructorAccountUpdated(
  admin: SupabaseClient,
  event: Stripe.Event,
  account: Stripe.Account,
  accountId: string,
): Promise<void> {
  // Idempotency + routing lookup in one shot.
  const { data: existing, error: fetchErr } = await admin
    .from('contractor_onboarding_status')
    .select('instructor_id, organization_id, stripe_last_webhook_event_id, stripe_payouts_enabled')
    .eq('stripe_connect_account_id', accountId)
    .maybeSingle();
  if (fetchErr) {
    console.error(`[stripe-webhook] instructor account lookup failed for ${accountId}:`, fetchErr);
    return;
  }
  if (!existing) {
    // Truly unknown account — neither an operator nor an instructor of ours.
    // Could be a different environment or a leftover account. 200 anyway.
    console.warn(`[stripe-webhook] account.updated for unknown account ${accountId} — ignoring`);
    return;
  }

  // Gate: only act on instructor accounts whose org is on the enrops_platform
  // route. Legacy_own_platform instructor events should arrive at the J2S-
  // platform-scoped stripe-connect-instructor-webhook instead.
  const { data: orgRow } = await admin
    .from('organizations')
    .select('instructor_pay_model')
    .eq('id', (existing as { organization_id: string }).organization_id)
    .maybeSingle();
  const model = (orgRow as { instructor_pay_model?: string } | null)?.instructor_pay_model;
  if (model !== 'enrops_platform') {
    console.warn(
      `[stripe-webhook] instructor account.updated for ${accountId} but org is on '${model}' — ignoring (event should arrive at the legacy webhook)`,
    );
    return;
  }

  if ((existing as { stripe_last_webhook_event_id: string | null }).stripe_last_webhook_event_id === event.id) {
    // Already processed.
    return;
  }

  const result = await applyStripeAccountStatus(admin, accountId, {
    payouts_enabled: account.payouts_enabled === true,
    details_submitted: account.details_submitted === true,
    charges_enabled: account.charges_enabled === true,
  });
  if (!result) {
    console.error(`[stripe-webhook] applyStripeAccountStatus returned null for ${accountId}`);
    return;
  }

  await runGateCheck(admin, (existing as { instructor_id: string }).instructor_id);

  const { error: markErr } = await admin
    .from('contractor_onboarding_status')
    .update({
      stripe_last_webhook_event_id: event.id,
      updated_at: new Date().toISOString(),
    })
    .eq('stripe_connect_account_id', accountId);
  if (markErr) {
    console.error(`[stripe-webhook] instructor event-id mark failed for ${accountId}:`, markErr);
    // Non-fatal — the data update already succeeded; the next retry will
    // detect no-change and mark again.
  }

  if (result.regressed) {
    await sendInstructorRegressionAlert(
      admin,
      (existing as { instructor_id: string }).instructor_id,
      (existing as { organization_id: string }).organization_id,
    ).catch((err) => console.warn('[stripe-webhook] instructor regression alert failed:', err));
  }
}

async function sendInstructorRegressionAlert(
  admin: SupabaseClient,
  instructorId: string,
  orgId: string,
): Promise<void> {
  if (!RESEND_API_KEY) {
    console.warn('[stripe-webhook] RESEND_API_KEY not set — skipping instructor regression alert');
    return;
  }

  const [{ data: instructor }, brand] = await Promise.all([
    admin
      .from('instructors')
      .select('first_name, last_name, email')
      .eq('id', instructorId)
      .maybeSingle(),
    loadOrgBrand(admin, orgId),
  ]);

  // This guard used to test brand.alert_email, which is a cascade ending at a
  // hardcoded Enrops address and therefore NEVER empty - so the branch could
  // not fire and the warning under it had never once run. Worse, the send below
  // it was unconditional, so an org with no address of its own had this
  // contractor's name and email delivered to Enrops instead. Both halves are
  // fixed by asking the question that actually has a false case: does this
  // TENANT have an inbox?
  if (!brand.tenant_alert_email) {
    console.error(
      `[stripe-webhook] instructor payout-regression alert NOT sent - org ${orgId} has no inbox of its own`,
      { instructorId },
    );
    return;
  }

  const i = instructor as { first_name?: string; last_name?: string; email?: string } | null;
  const name = `${i?.first_name ?? ''} ${i?.last_name ?? ''}`.trim() || i?.email || 'A contractor';
  const subject = `[${brand.org_name}] Stripe payouts disabled — ${name}`;
  const text =
    `${name}'s Stripe Connect payouts have been disabled by Stripe.\n\n` +
    `This usually means their verification information has expired. The contractor needs to re-verify in Stripe before the next payroll run.\n\n` +
    `Contractor email: ${i?.email ?? '(unknown)'}\n\n— enrops`;

  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({
      from: formatFromAddress(brand),
      to: brand.tenant_alert_email,
      reply_to: brand.reply_to,
      subject,
      text,
      tags: [{ name: 'type', value: 'instructor_stripe_regression' }],
    }),
  });
}

// HTML-escape utility for templated content. Avoid injecting unescaped
// user data (parent names, org names) into the email HTML.
function escapeHtml(s: string | undefined | null): string {
  if (!s) return '';
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
