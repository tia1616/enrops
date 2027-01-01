// refund-registration — operator-initiated refund of a registration.
//
// Operator types an amount on the Rosters refund drawer; this function
// figures out which PaymentIntent(s) to refund against, calls Stripe with
// the Connect destination-charge flags, and records each refund attempt in
// the refunds table.
//
// Auth: org owner/admin via org_members (role IN owner, admin).
//
// Body: {
//   registration_id: uuid,
//   amount_cents: integer (> 0),
//   reason?: string,                // internal note; not emailed to parent
//   cancel_registration?: boolean,  // also flip status to 'cancelled' + pause future installments
//   issue_credit?: boolean,         // record an enrops credit INSTEAD of refunding
//   return_credit?: boolean,        // give back credit the family already SPENT here
//   credit_reason?: 'business_cancelled' | 'family_cancelled',
//   idempotency_key?: string,       // required in practice for issue_credit
// }
//
// THREE OUTCOMES, NOT ONE. This function is named for the only thing it used to
// do, and now does three, distinguished by what leaves the business:
//   refund   - money goes back to the family's card. Stripe is called.
//   withdraw - nothing leaves; the seat is freed and future charges stopped.
//   credit   - nothing leaves the business, but money is now OWED to the
//              family and recorded in family_credits. Stripe is NOT called.
// Credit and withdraw both return before the first Stripe line, which is what
// makes them safe to carry inside the function that moves real money.
//
// THE CEILING IS SHARED BY ALL THREE: paid - refunded - credited, computed from
// the real charged total. A credit consumes it exactly as a refund does, or the
// same dollars could go out twice.
//
// PI walk:
//   1. Collect all paid PaymentIntents for this registration:
//      - installments rows where status='paid', oldest -> newest by installment_number
//      - if the registration has NO installment rows at all (usually
//        single-pay), fall back to registrations.stripe_payment_intent_id. A plan leg with
//        only pending rows has paid nothing (see _shared/refundPaidSlots.ts).
//   2. For each PI, compute refundable = pi_amount_for_this_reg - already_refunded_against_pi_for_this_reg.
//   3. Walk newest-first, refunding from each until amount_cents is consumed.
//   4. If we run out before consuming amount_cents, return 400 'amount_exceeds_eligible'.
//
// Stripe flags per refund call — these have to be set explicitly, because
// Stripe's defaults are wrong for both models:
//
//   DESTINATION charge (J2S + every pre-existing org):
//     refund_application_fee: false      // see below — always, on both models
//     reverse_transfer: true             // pull money back from the connected account
//     ...created on the PLATFORM (no Stripe-Account header).
//
//   DIRECT charge (Phase 2, controller-based accounts):
//     created ON the connected account (Stripe-Account header).
//     refund_application_fee: false      // see below — always, on both models
//     reverse_transfer                   // OMITTED — no transfer exists to reverse
//
//   PRE-CONNECT PLATFORM charge (any charge taken before that org's connected
//   account went live — J2S has these from before 2026-05-27):
//     created on the PLATFORM, and it has NO transfer_data either.
//     reverse_transfer                   // OMITTED — same reason as direct
//   This third shape is why reverse_transfer is decided from the CHARGE (does
//   latest_charge.transfer exist?) and not from stripe_charge_account_id: a
//   pre-Connect charge and a destination charge both record account_id null.
//   Sending it on one of these fails the refund with "Cannot reverse transfer
//   on charge ... because it does not have an associated transfer."
//
// refund_application_fee is FALSE on both models and the fee refund is issued
// explicitly via applicationFees.createRefund, because Arielle's v4 section 2
// prorates our fee to SESSIONS REMAINING and Stripe's boolean cannot express
// that — it prorates to the charge. Stripe documents this exact alternative:
// "provide a refund_application_fee value of false and refund the application
// fee separately". The ApplicationFee is a platform object on both models, so
// that second call is platform-scoped even for a direct charge.
//
// Which of the two applies is decided PER PAYMENT INTENT from the
// stripe_charge_account_id recorded when that charge was made (null = platform),
// never from the org's CURRENT stripe_charge_model. An operator moving to direct
// charges gets a brand-new connected account, so their older PaymentIntents stay
// on the platform forever; scoping by the current model would break every
// historical refund.
//
// How much of our fee comes back, on both models:
//   base      = the part of the application fee that is actually ours to give
//               back (_shared/refundFeeSplit.ts — the whole fee on a direct
//               charge, fee minus Stripe's real fee on a destination charge)
//   x share   = this registration's share of the charge being refunded
//   x % left  = sessions remaining / total sessions
//               (_shared/refundFeeProration.ts — Arielle's v4 section 2)
// Nothing here can reduce what the FAMILY gets back. v4 section 2: "Never
// reduce it to cover Stripe's or Enrops' fees — card network rules prohibit
// shorting the cardholder."
//
// This function is only ONE of the two entry points. An operator with a full
// Stripe dashboard can refund there instead, and v4 section 3 requires that to
// come out the same — stripe-webhook's charge.refunded handler reuses the same
// two shared modules for exactly that reason.
//
// Idempotency: each refunds row gets a fresh ID; the Stripe call uses the
// row ID as the idempotency key so re-running this fn for the same Stripe
// refund attempt is safe (won't double-debit operator).

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import Stripe from 'https://esm.sh/stripe@14.14.0?target=deno';
import { corsHeaders, json, adminClient } from '../_shared/instructor.ts';
import { logEnrollmentEvent, ENROLLMENT_ACTIONS } from '../_shared/logEnrollmentEvent.ts';
import { computeMarginRefund } from '../_shared/refundFeeSplit.ts';
import { loadProration } from '../_shared/refundFeeProration.ts';
import { readChargeFeeFacts } from '../_shared/chargeFeeFacts.ts';
import { feeReturnOutcome } from '../_shared/feeReturnOutcome.ts';
import { loadOrgBrand, formatFromAddress } from '../_shared/orgBrand.ts';
import { isEmailAllowed } from '../_shared/emailGuard.ts';
import { sendRefundReceipt } from '../_shared/refundReceipt.ts';
import { paidPaymentSlots } from '../_shared/refundPaidSlots.ts';
import { creditLegShare } from '../_shared/creditLegShare.ts';
import { logTransactionalSend, formatSendError } from '../_shared/sendLog.ts';
import { maybeAlertOperatorFlagged } from '../_shared/operatorFlagAlert.ts';
import { alertMarginShortfall } from '../_shared/marginShortfallAlert.ts';
import { isDefinitiveStripeRefusal } from '../_shared/declineRetry.ts';

// Per-environment site origin, same convention as the webhook. Only used to
// link the refund watch screen in the internal alert.
const PUBLIC_SITE_URL = (Deno.env.get('PUBLIC_SITE_URL') ?? 'https://enrops.com').replace(/\/+$/, '');

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? '';

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, {
  apiVersion: '2023-10-16',
  httpClient: Stripe.createFetchHttpClient(),
});

interface Body {
  registration_id?: string;
  amount_cents?: number;
  reason?: string;
  cancel_registration?: boolean;
  /** true = return eligibility only, refund nothing. */
  preview?: boolean;
  /**
   * CREDIT INSTEAD OF REFUND. The family's money stays with the business and is
   * recorded as an enrops credit rather than sent back to their card. No Stripe
   * call is made on this path at all.
   */
  issue_credit?: boolean;
  /**
   * RETURN CREDIT THE FAMILY ALREADY SPENT on this registration, to their
   * balance. The mirror image of issue_credit, and not the same operation:
   * issue_credit converts CASH the business holds into a credit, while this
   * gives back credit the family had already handed over. `amount_cents` is
   * the amount of that leg to return.
   *
   * It is the only outcome available on a registration bought entirely with
   * credit, where there is no Stripe payment for the refund paths to work on.
   */
  return_credit?: boolean;
  /**
   * Which kind of cancellation this was, as the OPERATOR states it - not as the
   * platform guesses it. `programs.status = 'cancelled'` only correlates: a
   * family who withdrew on Monday before the class was pulled on Friday would be
   * labelled business_cancelled by that proxy, and the two have opposite
   * defaults in the money layer. The program's status pre-selects the choice in
   * the drawer; the operator confirms it, and what they confirm is what is
   * written.
   */
  credit_reason?: string;
  /**
   * Caller-supplied, unique within the organisation. Guards the double-clicked
   * button and the retried request; see 20260922c/d.
   */
  idempotency_key?: string;
}

interface RegistrationRow {
  id: string;
  organization_id: string;
  status: string;
  payment_status: string | null;
  stripe_payment_intent_id: string | null;
  amount_cents: number | null;
  student_id: string | null;
  parent_id: string | null;
  program_id: string | null;
  camp_session_id: string | null;
  /** Stripe account this charge was created on. null = the platform. */
  stripe_charge_account_id: string | null;
}

interface InstallmentRow {
  id: string;
  installment_number: number;
  amount_cents: number;
  status: string;
  stripe_payment_intent_id: string | null;
  paid_at: string | null;
  /** Stripe account this installment's PI was created on. null = the platform. */
  stripe_charge_account_id: string | null;
}

interface RefundedAgg {
  payment_intent_id: string;
  total: number;
}

const FORBIDDEN = json({ error: 'forbidden' }, 403);

/**
 * Stop a registration's future charges, then cancel it.
 *
 * ONE implementation, called by BOTH the withdraw-only path and the
 * refund-and-withdraw path. They used to be two copies that had already
 * diverged on all three of the decisions below, which is exactly the drift this
 * collapses.
 *
 * PAUSE FIRST, THEN CANCEL, and do not cancel if the pause failed. The failure
 * modes are not symmetrical:
 *   - pause ok, cancel fails  -> a child stays on a roster and nobody is billed.
 *                                Visible the next time anyone looks at the list,
 *                                and recoverable by pressing the button again.
 *   - cancel ok, pause fails  -> a CANCELLED registration whose card is still
 *                                charged on a date months away. Nobody notices
 *                                until the money has gone.
 * The second is the worst thing this function can produce, so the order and the
 * early return are the guard against it. The older copy did it the other way
 * round and only console.warn'd a failed pause.
 *
 * Idempotent: `.neq('status','cancelled')` means a second call updates no row
 * and does not rewrite `cancelled_at` to a later date, and the pause is scoped
 * to rows still `pending`.
 *
 * Returns what happened rather than deciding how bad it is - a withdrawal with
 * no money involved can fail loudly, while a refund that has already moved money
 * must carry on and report.
 */
async function stopChargesAndCancel(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  registrationId: string,
  nowIso: string,
): Promise<{
  pausedRows: Array<{ id: string; amount_cents: number }>;
  pauseError: string | null;
  cancelError: string | null;
}> {
  const { data: pausedRows, error: pauseErr } = await supabase
    .from('installments')
    .update({ status: 'paused_program_cancelled', last_attempt_at: nowIso })
    .eq('registration_id', registrationId)
    .eq('status', 'pending')
    .select('id, amount_cents');
  if (pauseErr) {
    return { pausedRows: [], pauseError: pauseErr.message, cancelError: null };
  }

  const { error: cancErr } = await supabase
    .from('registrations')
    .update({ status: 'cancelled', cancelled_at: nowIso })
    .eq('id', registrationId)
    .neq('status', 'cancelled');

  return {
    pausedRows: (pausedRows ?? []) as Array<{ id: string; amount_cents: number }>,
    pauseError: null,
    cancelError: cancErr ? cancErr.message : null,
  };
}

serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  try {
    // ── auth ──────────────────────────────────────────────────────────────
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'auth_required' }, 401);
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (!token) return json({ error: 'auth_required' }, 401);

    const supabase = adminClient();
    const { data: userData, error: userErr } = await supabase.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: 'invalid_auth' }, 401);
    const callerAuthId = userData.user.id;

    // ── input ─────────────────────────────────────────────────────────────
    let body: Body = {};
    try {
      body = (await req.json()) as Body;
    } catch {
      return json({ error: 'invalid_body' }, 400);
    }
    const registrationId = (body.registration_id || '').trim();
    const amountCents = Number(body.amount_cents);
    const reason = (body.reason || '').toString().slice(0, 500) || null;
    const cancelRegistration = body.cancel_registration === true;

    // preview: compute and return eligibility, refund nothing. Same auth, same
    // maths, no side effects — so the drawer can show a ceiling it knows the
    // server will honour instead of deriving its own.
    const preview = body.preview === true;

    // CREDIT INSTEAD OF REFUND. `!preview` for the same reason the withdraw
    // branch carries it: a preview promises no side effects, and this branch
    // writes a credit row and cancels a registration.
    const issueCredit = !preview && body.issue_credit === true;

    // RETURN THE CREDIT LEG. A separate intent from issue_credit, and the
    // distinction is the whole point:
    //
    //   issue_credit   - turn CASH the business collected into a credit.
    //   return_credit  - give back credit the family ALREADY SPENT here.
    //
    // This is what every comparable platform does. Shopify states it plainly:
    // store credit is a refund DESTINATION, and an order paid with store credit
    // refunds back to store credit. Jackrabbit and iClassPro reach the same
    // place from the other direction - a family has one running ledger, so
    // unwinding a charge simply restores the balance. Enrops keeps discrete
    // credit rows rather than a ledger, so the restore has to be asked for
    // explicitly; this is that ask.
    //
    // WITHOUT IT a registration bought entirely with credit cannot be unwound
    // at all: there is no Stripe payment, so `nothing_paid` refuses the refund
    // and the family's money has nowhere to go. That is not a corner case - a
    // family whose class is cancelled gets a credit and spends it on the next
    // class of the same price, which is the ordinary journey this feature
    // exists to serve.
    const returnCredit = !preview && body.return_credit === true;
    const creditReason = (body.credit_reason || '').toString().trim();
    const idempotencyKey = (body.idempotency_key || '').toString().trim() || null;

    // VALIDATED AGAINST THE DATABASE'S OWN LIST, not against a second copy of
    // it. `family_credits_reason_known` allows four values; only these two are
    // reachable from a cancellation, and letting the other two through here
    // would record a cancellation credit as goodwill. An unrecognised value is
    // rejected rather than defaulted, because the two legitimate values have
    // OPPOSITE defaults in the money layer and quietly picking one for the
    // operator is picking which side the family's money falls on.
    if (issueCredit && creditReason !== 'business_cancelled' && creditReason !== 'family_cancelled') {
      return json({ error: 'invalid_credit_reason' }, 400);
    }

    if (!registrationId) return json({ error: 'missing_registration_id' }, 400);

    // WITHDRAWING WITH NOTHING TO REFUND IS LEGITIMATE, and until 2026-09-22 it
    // was unreachable. A family that leaves before a later term has been charged
    // has no money to get back, so the drawer could not be submitted at all -
    // and the only thing that stops their PENDING installments lives behind that
    // same button. The operator's choice was to leave future charges armed or to
    // have someone edit the database. A real case (Escher Swanson, moving
    // schools, $480 pending across two unpaid terms) is what surfaced it.
    //
    // Zero is accepted ONLY when withdrawing, only when the caller EXPLICITLY
    // sent a zero, and never on a preview.
    //
    // `!preview` is load-bearing: the withdraw block below runs long before the
    // preview return, so without this a body of {preview:true,
    // cancel_registration:true} would cancel the registration and pause its
    // charges while the function's own contract promises no side effects.
    //
    // `amountProvided` is load-bearing too: `Number(undefined)` is NaN and
    // `Number(null)` / `Number('')` are 0, so treating "absent" as "deliberately
    // zero" turned a refund whose amount was dropped in transit into a silent
    // successful withdrawal that returned 200 and kept the family's money. An
    // omitted amount is a caller error and still gets `invalid_amount`.
    const rawAmount = (body as Record<string, unknown>).amount_cents;
    const amountProvided = rawAmount !== undefined && rawAmount !== null && rawAmount !== '';
    // `!issueCredit` closes a silent-success seam. A credit is always sent with
    // cancel_registration, so a credit whose amount arrived as 0 would otherwise
    // match this branch exactly: the family would be withdrawn, 200 returned,
    // and the credit they were promised never written - the failure mode being
    // invisible precisely because the response says it worked. Excluded here, a
    // zero-amount credit falls through to `invalid_amount` and says so.
    // `!returnCredit` for the same reason `!issueCredit` is here: a zero-amount
    // credit return is a caller error, not a silent withdrawal. Without it a
    // return_credit request carrying amount 0 was reclassified as a withdrawal,
    // skipped `invalid_amount`, and came back 200.
    const withdrawOnly = !preview &&
      !issueCredit &&
      !returnCredit &&
      cancelRegistration &&
      amountProvided &&
      Number.isFinite(amountCents) &&
      amountCents === 0;

    if (!preview && !withdrawOnly && (!Number.isFinite(amountCents) || amountCents <= 0)) {
      return json({ error: 'invalid_amount' }, 400);
    }

    // ── HOW MUCH OF THIS REGISTRATION THE FAMILY PAID FROM THEIR BALANCE ──
    //
    // READ HERE, ABOVE EVERY BRANCH, because three different exits need it and
    // two of them run long before the Stripe ceiling is built. It was first
    // computed down beside the ceiling, which left the credit-instead-of-refund
    // path restoring nothing on its pause-failed and cancel-failed returns AND
    // on the retry those returns invite - the family's credit leg silently lost
    // on every route except one happy path.
    //
    // GROSS applied, deliberately: this answers "how much of the price never
    // reached Stripe", a fact about the original charge that handing credit
    // back later does not change.
    const { data: creditLegRows, error: creditLegErr } = await supabase
      .from('family_credit_movements')
      .select('amount_cents, kind')
      .eq('registration_id', registrationId)
      .in('kind', ['applied', 'restored']);
    // FAIL CLOSED - but NOT from here. An empty answer does not mean "no
    // credit was used", it means we cannot see; a wrong zero leaves the slot
    // bases gross, so `totalPaid` counts money that never reached Stripe and
    // issue_family_credit is handed a paid figure that includes the credit
    // leg - $400 of new credit minted for a family who paid $160 in cash. The
    // slot-lowering comment below calls that minting liability out of nothing.
    //
    // The refusal is DEFERRED to just after authorization, because returning
    // from here was too wide: this read sits above the registration_not_found
    // check and above the org_members check, so a transient database blip
    // answered a non-member probing a stranger's id with a 500 instead of a
    // 403 - and it blocked the withdraw-only branch, which never reads this
    // value and is the one button that stops a family's scheduled charges.
    if (creditLegErr) console.error('[refund] credit leg lookup failed:', creditLegErr);
    const creditLegUnreadable = !!creditLegErr;
    const creditLegMovements = (creditLegRows ?? []) as Array<{ amount_cents: number; kind: string }>;
    const creditOnThisReg = creditLegMovements
      .filter((m) => m.kind === 'applied')
      .reduce((s, m) => s + (m.amount_cents || 0), 0);
    // WHAT IS STILL OUT THERE to give back, as opposed to what was originally
    // paid with credit. The gross figure above is the ceiling's input and must
    // stay gross; THIS one is what an operator can still return, and it is the
    // number the drawer offers.
    const creditAlreadyReturned = creditLegMovements
      .filter((m) => m.kind === 'restored')
      .reduce((s, m) => s + (m.amount_cents || 0), 0);
    const creditReturnable = Math.max(0, creditOnThisReg - creditAlreadyReturned);

    /**
     * Give the credit leg back. Safe to call more than once and on
     * registrations that never used credit: the RPC returns 0 for a
     * zero amount and is bounded per credit by applied-minus-already-restored,
     * so the retry paths below can all call it without double-counting.
     *
     * Returns [restoredCents, failureFragment]. The fragment is a FRAGMENT, not
     * a sentence - RefundDrawer wraps it in its own.
     */
    const restoreCreditLeg = async (
      cents: number,
      note: string,
    ): Promise<[number, string | null]> => {
      if (cents <= 0) return [0, null];
      const { data: restoredRaw, error: restoreErr } = await supabase
        .rpc('restore_family_credit_for_registration', {
          p_registration_id: registrationId,
          p_amount_cents: cents,
          p_note: note,
        });
      if (restoreErr) {
        console.error('[refund] could not return the family credit leg:', restoreErr);
        return [0, 'the ledger write failed'];
      }
      return [Number(restoredRaw) || 0, null];
    };

    // ── load registration ─────────────────────────────────────────────────
    const { data: regData, error: regErr } = await supabase
      .from('registrations')
      // registered_at: a late joiner's fee refund is measured against the
      // sessions they bought (loadProration, _shared/refundFeeProration.ts).
      .select('id, organization_id, status, payment_status, stripe_payment_intent_id, amount_cents, student_id, parent_id, program_id, camp_session_id, stripe_charge_account_id, registered_at')
      .eq('id', registrationId)
      .maybeSingle();
    if (regErr) {
      console.error('[refund] reg lookup failed:', regErr);
      return json({ error: 'lookup_failed' }, 500);
    }
    const reg = regData as RegistrationRow | null;
    if (!reg) return json({ error: 'registration_not_found' }, 404);

    // ── authorize caller is owner/admin of that org ───────────────────────
    const { data: cmData } = await supabase
      .from('org_members')
      .select('role')
      .eq('auth_user_id', callerAuthId)
      .eq('organization_id', reg.organization_id)
      .in('role', ['owner', 'admin'])
      .not('accepted_at', 'is', null)
      .maybeSingle();
    if (!cmData) return FORBIDDEN;

    // NOW fail closed on an unreadable credit leg - after the caller has been
    // proved to be a member of this org and the registration proved to exist,
    // and exempting the one branch that never reads it. Everything past this
    // line either sizes a refund ceiling from `creditOnThisReg` or hands back
    // `creditReturnable`, and both must refuse rather than act on a zero they
    // are not sure of. Withdraw-only moves no money at all and is the button
    // that stops a family's scheduled charges, so a transient read failure
    // must not take it away.
    if (creditLegUnreadable && !withdrawOnly) {
      return json({ error: 'lookup_failed' }, 500);
    }

    // ── WITHDRAW ONLY: no money moves, so no Stripe call is made at all ───
    // Placed here deliberately: AFTER authorization, and BEFORE every line that
    // touches Stripe. There is no path from here to a charge, a refund or an
    // application fee, which is what makes this branch safe to add to the
    // function that moves real money.
    //
    // THE PENDING CHARGES ARE STOPPED FIRST, then the registration is
    // cancelled. That order is the whole point. If the pause succeeds and the
    // cancel fails, a child stays on a roster and nobody is billed - annoying,
    // visible, recoverable. The other order fails the other way: a cancelled
    // registration whose card is still charged on a date months away, which is
    // the single worst thing this function can produce and nobody would notice
    // until the money left.
    // ── RETURN CREDIT THE FAMILY ALREADY SPENT ON THIS REGISTRATION ───────
    //
    // Sits ABOVE every ceiling read on purpose: this outcome is about money
    // that never went near Stripe, so none of the charge arithmetic below
    // applies to it and making it wait for a Stripe round-trip would only give
    // it new ways to fail.
    //
    // MONEY FIRST, SEAT SECOND - the same order the issue-credit path uses and
    // the opposite of the withdraw path's. A return recorded with the seat
    // still filled is an inconsistency an operator can see and finish; a seat
    // freed with the money unreturned is invisible and the family is simply
    // short.
    if (returnCredit) {
      // A ZERO RETURN IS NOT A RETURN, and it must not be answered with success.
      // `withdrawOnly` above matches any zero-amount cancel request, which let a
      // zero slip past the `invalid_amount` gate entirely and reach here - so
      // this branch cannot rely on that gate and checks for itself. Without it
      // the seat was freed, nothing was given back, and the response said
      // `credit_returned: true`.
      if (!Number.isFinite(amountCents) || amountCents <= 0) {
        return json({ error: 'invalid_amount' }, 400);
      }
      // IDEMPOTENT ON THE OPERATOR'S KEY, like every other money write here.
      // The RPC's applied-minus-restored bound stops a repeat exceeding the
      // LEG, but not the operator's INTENT: returning $120 of a $240 leg and
      // then being retried - browser resend, proxy retry, a second press once
      // `busy` clears - handed back the whole $240. The drawer mints a fresh
      // key each time it opens, so a genuine SECOND decision carries a new key
      // and is still allowed.
      //
      // Matched on the movement's note rather than a column, because
      // family_credit_movements has no idempotency_key and this only has to
      // recognise a replay of the same press; the amount is bounded regardless.
      //
      // IT RUNS BEFORE THE AMOUNT GATES, not after, because those gates read
      // `creditReturnable` - which the FIRST attempt already reduced. A replay
      // of a full return would otherwise be refused with `no_credit_to_return`,
      // telling the operator their return failed when it is the one thing that
      // definitely worked. Recognise the replay first, validate a fresh request
      // second.
      const returnNote = idempotencyKey
        ? `operator return ${idempotencyKey}`
        : 'returned to the family by the operator';
      let alreadyReturned = 0;
      if (idempotencyKey) {
        const { data: priorReturn, error: priorErr } = await supabase
          .from('family_credit_movements')
          .select('amount_cents')
          .eq('registration_id', registrationId)
          .eq('kind', 'restored')
          .eq('note', returnNote);
        if (priorErr) {
          // FAIL CLOSED. This read is the ONLY thing standing between a retry
          // and a second return, and a guard that answers "no prior return"
          // when it cannot see is not a guard - it is the $240-on-a-$120
          // decision this block exists to prevent, now with an error in the
          // log to explain it afterwards. Same direction as the credit-leg and
          // ceiling reads.
          console.error('[return-credit] prior-return lookup failed:', priorErr);
          return json({ error: 'lookup_failed' }, 500);
        }
        alreadyReturned = ((priorReturn ?? []) as Array<{ amount_cents: number }>)
          .reduce((s, m) => s + (m.amount_cents || 0), 0);
      }

      // A REPLAY SKIPS THE MONEY, NOT THE SEAT. The first attempt can die
      // between the restore and the cancel - a timeout, a cold-start kill, a
      // dropped response - and the operator is then told to try again. Short-
      // circuiting the whole branch on the key meant that retry returned 200
      // having done nothing: the child stayed on the roster, no CANCELLED event
      // was written, and the family's card kept collecting the remaining
      // instalments on dates months out. The sibling issue_credit retry at the
      // bottom of this file already says exactly this about its own pause, so
      // the two paths now answer the question the same way.
      let returned = alreadyReturned;
      if (alreadyReturned <= 0) {
        if (creditReturnable <= 0) {
          // Not an error the operator caused - say what is true rather than
          // echoing a constraint. Covers both "they never used credit here" and
          // "it has already been given back".
          return json({
            error: 'no_credit_to_return',
            credit_returnable_cents: 0,
          }, 400);
        }
        if (amountCents > creditReturnable) {
          return json({
            error: 'amount_exceeds_credit_returnable',
            credit_returnable_cents: creditReturnable,
          }, 400);
        }

        const [justReturned, returnFailed] = await restoreCreditLeg(amountCents, returnNote);
        if (returnFailed) {
          // NOTHING has happened - the RPC is the only write on this path and it
          // rolled back. Say so plainly rather than implying a half-done state.
          return json({ error: 'credit_return_failed' }, 500);
        }
        returned = justReturned;

        // ZERO BACK IS NOT A SUCCESSFUL RETURN OF ZERO. The probe above is a
        // read and the RPC is a separate write, so two presses of the same key
        // can both pass the probe; the RPC's applied-minus-restored bound then
        // serialises them and the loser legitimately gets 0. Reporting that
        // literally told the operator "$0.00 has gone back onto this family's
        // account credit" and "$240.00 is still with you" immediately after the
        // $240 went back - both false, and they would have gone looking for a
        // failure that did not happen. Re-read the ledger and answer with what
        // is actually there.
        if (returned <= 0) {
          const { data: afterRows, error: afterErr } = await supabase
            .from('family_credit_movements')
            .select('amount_cents')
            .eq('registration_id', registrationId)
            .eq('kind', 'restored')
            .eq('note', returnNote);
          if (afterErr) {
            console.error('[return-credit] post-write re-read failed:', afterErr);
            return json({ error: 'lookup_failed' }, 500);
          }
          alreadyReturned = ((afterRows ?? []) as Array<{ amount_cents: number }>)
            .reduce((s, m) => s + (m.amount_cents || 0), 0);
          returned = alreadyReturned;
        }
      }

      let returnCancelFailed: string | null = null;
      let returnPaused = 0;
      if (cancelRegistration) {
        const nowIso = new Date().toISOString();
        const { pausedRows, pauseError, cancelError } =
          await stopChargesAndCancel(supabase, registrationId, nowIso);
        returnPaused = pausedRows?.length ?? 0;
        // NOT a 500, and not a rollback. The money is back in their balance,
        // which is the part that cannot be left half-done; the seat is a task
        // the operator can still finish, and telling them the whole thing
        // failed would send them to press the button again and return the
        // credit twice.
        if (pauseError) {
          console.error('[return-credit] pausing pending installments failed:', pauseError);
          returnCancelFailed =
            `could not stop this registration's future payments (${pauseError}) - it was left active on purpose; try again`;
        } else if (cancelError) {
          console.error('[return-credit] registration cancel failed:', cancelError);
          returnCancelFailed = cancelError;
        }
      }

      // ONLY WHEN THE SEAT WAS ACTUALLY FREED. This path allows keeping the
      // spot - a family can be handed their credit back and stay enrolled - and
      // logging CANCELLED for one of those puts a still-active registration in
      // the churn history as cancelled. Worse, the dedupeKey would then swallow
      // the REAL cancellation when it came, so the event that mattered would
      // record nothing.
      if (cancelRegistration && !returnCancelFailed) {
        await logEnrollmentEvent(supabase, {
          organizationId: reg.organization_id,
          parentId: reg.parent_id,
          studentId: reg.student_id,
          programId: reg.program_id,
          campSessionId: reg.camp_session_id,
          registrationId: registrationId,
          actionType: ENROLLMENT_ACTIONS.CANCELLED,
          // Its own `via`, because this is neither a refund (no money left the
          // business) nor a withdrawal (money DID move back to the family). A
          // churn read that cannot tell the three apart is reading the wrong
          // thing, and the dedupeKey is scoped the same way for the same reason.
          metadata: { via: 'credit_returned', reason, credit_returned_cents: returned },
          dedupeKey: `cancelled:${registrationId}:credit_returned`,
        });
      }

      return json({
        credit_returned: true,
        credit_returned_cents: returned,
        // NOT `creditReturnable - returned` on a replay. That figure was read
        // at the top of THIS invocation, so on a retry the first attempt's
        // restore is already subtracted out of it; taking `returned` off again
        // would under-report what is left and the operator quotes that number
        // to the family.
        credit_returnable_cents: alreadyReturned > 0
          ? creditReturnable
          : Math.max(0, creditReturnable - returned),
        // Says this was a REPLAY, not a second return, so the drawer can tell
        // the operator that rather than implying two returns happened. The
        // issue_credit path already answers this way.
        already_existed: alreadyReturned > 0,
        refunded_cents: 0,
        cancelled: cancelRegistration && !returnCancelFailed,
        cancel_failed: returnCancelFailed ?? undefined,
        pending_charges_stopped: returnPaused,
      });
    }

    if (withdrawOnly) {
      const nowIso = new Date().toISOString();

      const { pausedRows, pauseError, cancelError } =
        await stopChargesAndCancel(supabase, registrationId, nowIso);

      if (pauseError) {
        console.error('[withdraw] pausing pending installments failed:', pauseError);
        // Nothing was cancelled - the helper refuses to cancel a registration
        // whose charges it could not stop.
        return json({ error: 'pause_failed' }, 500);
      }
      if (cancelError) {
        console.error('[withdraw] registration cancel failed:', cancelError);
        // The charges ARE stopped by this point, so say what did and did not
        // happen rather than implying nothing worked.
        return json({
          error: 'cancel_failed_charges_stopped',
          pending_charges_stopped: pausedRows.length,
        }, 500);
      }

      await logEnrollmentEvent(supabase, {
        organizationId: reg.organization_id,
        parentId: reg.parent_id,
        studentId: reg.student_id,
        programId: reg.program_id,
        campSessionId: reg.camp_session_id,
        registrationId: registrationId,
        actionType: ENROLLMENT_ACTIONS.CANCELLED,
        // Distinct from 'refund': this withdrawal returned no money, and the
        // churn read should not imply a refund happened. The operator's typed
        // reason is carried here because this path writes no `refunds` row -
        // without it, the one field they filled in would be thrown away and
        // nothing anywhere would record why the seat was freed.
        metadata: { via: 'withdraw_no_refund', reason },
        // Scoped by `via`. Both paths log a CANCELLED event for the same
        // registration, so a shared key let a later refund-and-cancel dedupe
        // itself away against an earlier withdrawal. Retries of the SAME action
        // still dedupe, which is what the key is for.
        dedupeKey: `cancelled:${registrationId}:withdraw_no_refund`,
      });

      return json({
        withdrawn: true,
        refunded_cents: 0,
        pending_charges_stopped: pausedRows?.length ?? 0,
        pending_cents_stopped: (pausedRows ?? []).reduce((s, r) => s + (r.amount_cents || 0), 0),
      });
    }

    // ── AN ALREADY-ISSUED CREDIT IS ANSWERED BEFORE THE CEILING IS CONSULTED ─
    //
    // This has to run here, above the money maths, and staging proved why. The
    // ceiling check further down is `amountCents > eligible`, and a credit
    // CONSUMES the ceiling - so the moment the first credit is written, eligible
    // is legitimately 0 and the identical retry is rejected with
    // `amount_exceeds_eligible` before the idempotency handling is ever reached.
    // The operator double-clicks "Give $240 credit" and the second click tells
    // them "that's more than is left to refund", which is alarming, sounds like
    // the credit failed, and is the precise case the idempotency key exists to
    // make boring. No money was ever duplicated - the unique index saw to that -
    // but "it worked" reported as an error is its own defect.
    //
    // THE WITHDRAWAL IS STILL RE-RUN rather than short-circuited away. A first
    // attempt can write the credit and then fail to pause the installments
    // (`credit_issued_pause_failed`), and the operator's response to that is to
    // press the button again. If this block returned success without retrying
    // the pause, that retry would silently do nothing and the family's card
    // would still be charged on schedule - turning a visible, recoverable
    // failure into the invisible one. Both calls are idempotent, so re-running
    // costs nothing when the first attempt did complete.
    if (issueCredit && idempotencyKey) {
      // SCOPED TO THIS REGISTRATION, AND TO A LIVE CREDIT. The unique index is
      // only (organization_id, idempotency_key), so matching on those alone
      // trusts the caller to have picked a key it never used elsewhere. Two
      // ways that bites: a key reused against a DIFFERENT registration would
      // withdraw THAT family and answer with the first one's credit, reporting
      // a credit that does not exist for them; and a VOIDED credit - withdrawn
      // as issued in error, and deliberately excluded from the ceiling below -
      // would come back as a success and withdraw a family against a credit
      // worth nothing. Neither is reachable from the drawer today, which mints
      // a fresh key per opening, but the function is the contract and the next
      // caller is not bound by this UI.
      const { data: prior, error: priorErr } = await supabase
        .from('family_credits')
        .select('id, amount_cents, reason')
        .eq('organization_id', reg.organization_id)
        .eq('idempotency_key', idempotencyKey)
        .eq('source_registration_id', registrationId)
        .neq('status', 'void')
        .maybeSingle();
      // A failed lookup is NOT "no prior credit". Falling through on an error
      // would attempt a second insert, which the unique index catches anyway -
      // so this carries on rather than failing the request, and the index stays
      // the thing that actually guarantees it.
      if (priorErr) console.error('[credit] idempotency lookup failed:', priorErr);

      const priorRow = prior as { id: string; amount_cents: number; reason: string } | null;
      if (priorRow) {
        const nowIso = new Date().toISOString();

        // THIS RETRY DOES NOT RESTORE, and that is the fix rather than the gap.
        //
        // It used to call restoreCreditLeg(creditOnThisReg) - the WHOLE leg -
        // while the first attempt restores only the policy SHARE
        // (creditOnThisReg * credited / eligible). On a $400 class funded $240
        // credit + $160 card where the operator credits $80 and keeps $80, the
        // first attempt returns $120 and this branch then returned the other
        // $120: $320 given back on a decision to give back $200. A plain
        // network-timeout retry after a fully successful first attempt did the
        // same thing.
        //
        // It cannot simply recompute the share either: `eligible` is derived
        // from the Stripe ceiling far below this point and is not available
        // here, so any figure this branch invents is a guess about someone's
        // money.
        //
        // What it does instead is REPORT. The first attempt restores before it
        // pauses or cancels, so by the time a prior credit exists the restore
        // has almost always already happened; the only gap is a crash between
        // the two writes. So read what was actually returned and say so - and
        // if it is zero on a registration that did use credit, say THAT, loudly,
        // rather than papering over it with an amount nobody decided.
        const retryRestored = creditAlreadyReturned;
        const retryFailed = (creditOnThisReg > 0 && creditAlreadyReturned === 0)
          ? 'the first attempt recorded the credit but did not return their spent balance'
          : null;

        const { pausedRows, pauseError, cancelError } =
          await stopChargesAndCancel(supabase, registrationId, nowIso);
        if (pauseError) {
          console.error('[credit] retry: pausing pending installments failed:', pauseError);
          return json({
            error: 'credit_issued_pause_failed',
            credit_id: priorRow.id,
            credited_cents: priorRow.amount_cents,
          }, 500);
        }
        if (cancelError) {
          console.error('[credit] retry: registration cancel failed:', cancelError);
          return json({
            error: 'credit_issued_cancel_failed_charges_stopped',
            credit_id: priorRow.id,
            credited_cents: priorRow.amount_cents,
            pending_charges_stopped: pausedRows.length,
          }, 500);
        }
        // THE EVENT IS WRITTEN ON THIS PATH TOO. Without it the cancellations
        // that went WRONG are precisely the ones missing from the churn
        // history: a first attempt that wrote the credit and failed the pause
        // returns 500 before reaching the log, and the retry that actually
        // completes the withdrawal used to return straight from here. The
        // dedupeKey is the same one the main branch uses, so a retry after a
        // fully successful first attempt records nothing new - which is the
        // behaviour that key exists for.
        await logEnrollmentEvent(supabase, {
          organizationId: reg.organization_id,
          parentId: reg.parent_id,
          studentId: reg.student_id,
          programId: reg.program_id,
          campSessionId: reg.camp_session_id,
          registrationId: registrationId,
          actionType: ENROLLMENT_ACTIONS.CANCELLED,
          metadata: {
            via: 'credit_no_refund',
            reason,
            // The STORED reason, like the amount beside it.
            credit_reason: priorRow.reason,
            credited_cents: priorRow.amount_cents,
            credit_id: priorRow.id,
          },
          dedupeKey: `cancelled:${registrationId}:credit_no_refund`,
        });

        return json({
          credited: true,
          credit_id: priorRow.id,
          // THE LEDGER, NOT THE REQUEST - for both of these. They are the same
          // on a genuine retry, and when they differ the honest answer is what
          // was actually written. `reason` matters most: it is the only record
          // of which side ended the enrollment, and the money layer's rules for
          // the two are opposites, so echoing the request back would let a
          // caller believe the ledger says something it does not.
          credited_cents: priorRow.amount_cents,
          credit_reason: priorRow.reason,
          already_existed: true,
          credit_restored_cents: retryRestored > 0 ? retryRestored : undefined,
          credit_restore_failed: retryFailed ?? undefined,
          credit_restore_failed_cents: retryFailed ? creditOnThisReg : undefined,
          refunded_cents: 0,
          pending_charges_stopped: pausedRows?.length ?? 0,
          pending_cents_stopped: (pausedRows ?? []).reduce((s, r) => s + (r.amount_cents || 0), 0),
        });
      }
    }

    // ── refund policy: who is made whole on a refund ──────────────────────
    // When the provider bears Stripe's processing fee (stripe_fee_payer='tenant',
    // Enrops-platform), the application fee was sized up to recover Stripe's fee
    // (see _shared/connectChargeParams). On a refund we therefore ALSO refund the
    // application fee so the PROVIDER is made whole — Enrops absorbs its 1% margin
    // + the Stripe-fee recovery rather than charging a provider on a refunded
    // registration. Verified in Stripe test mode 2026-06-29: refund_application_fee
    // false → provider out the full app fee; true → provider net $0.
    // Legacy own-platform orgs (J2S, stripe_fee_payer='platform' or unset) keep the
    // prior behavior (false) — their app fee is internal, so this is unchanged.
    const { data: orgFeeRow, error: orgFeeErr } = await supabase
      .from('organizations')
      .select('stripe_fee_payer')
      .eq('id', reg.organization_id)
      .maybeSingle();
    if (orgFeeErr) {
      // FAIL CLOSED - this decides WHO BEARS Stripe's fee, which sizes the
      // fee refund. An empty answer reads as the legacy platform-pays shape,
      // so a tenant-pays org has its whole application fee treated as margin
      // and enrops hands back the Stripe-fee uplift Stripe never returns.
      // Fails against us rather than the family, which is exactly why it
      // would never have been reported.
      console.error('[refund] org fee-payer lookup failed:', orgFeeErr);
      return json({ error: 'lookup_failed' }, 500);
    }
    const orgFee = orgFeeRow as { stripe_fee_payer?: string } | null;

    // ── Phase 2: which account the refund is created on ───────────────────
    // DIRECT orgs: the charge lives on the connected account, so per Stripe's
    // direct-charges docs the refund is created "using your platform's secret
    // key while authenticated as the connected account". Two further
    // consequences, both load-bearing:
    //   - reverse_transfer is meaningless and INVALID here: there is no transfer
    //     to reverse (the funds never left the operator's account). Sending it
    //     would fail the refund outright.
    //   - refund_application_fee must be true. Stripe: "Application fees aren't
    //     automatically refunded ... Your platform must explicitly refund the
    //     application fee or the connected account ... loses that amount."
    //     Under direct charges the application fee is clean margin (no Stripe-fee
    //     uplift), so refunding it in full is exactly "Enrops earns nothing on a
    //     cancelled registration" — no arithmetic needed.
    // DESTINATION orgs (J2S and every pre-existing org): completely unchanged —
    // same reverse_transfer:true, same stripe_fee_payer-driven flag, same
    // platform-scoped call.
    // Scope is decided PER PAYMENT INTENT, from stripe_charge_account_id
    // recorded when that charge was made — NOT from the org's current
    // stripe_charge_model. An operator who moves to direct charges gets a brand
    // new connected account (controller.fees.payer can never be changed on an
    // existing one), so their pre-move PaymentIntents stay on the platform
    // forever. Deciding by the current model would scope those refunds to an
    // account where the pi_... does not exist, and every historical refund would
    // fail. null = platform, which is correct for every row that predates this.
    const refundScopeFor = (chargeAccountId: string | null): { stripeAccount: string } | undefined =>
      chargeAccountId ? { stripeAccount: chargeAccountId } : undefined;
    // ── how much of the application fee goes back ─────────────────────────
    //
    // DIRECT charge: the fee is clean margin (Stripe took its cut from the
    // operator's own balance, never from ours), so the whole thing goes back
    // via refund_application_fee:true. Nothing to apportion.
    //
    // DESTINATION charge: the application fee is deliberately LARGER than the
    // margin — it is margin + estimateStripeFee whenever the provider bears
    // Stripe's fee. Those two halves must be treated differently on a refund,
    // which a boolean cannot express:
    //   - the MARGIN half goes back. Enrops earned no margin on a cancelled
    //     registration.
    //   - the STRIPE-FEE half does NOT, because Stripe keeps its processing fee
    //     on a refund. Handing it back means Enrops pays Stripe out of pocket
    //     every time an operator refunds someone.
    // So refund_application_fee is FALSE and the margin is refunded explicitly
    // via applicationFees.createRefund — the split Jessica decided on
    // 2026-07-25, superseding "Enrops absorbs it". See _shared/refundFeeSplit.ts.
    //
    // Outcome on a fully refunded charge: family whole, provider bears Stripe's
    // real fee, Enrops nets zero. Nobody profits from a cancellation and nobody
    // quietly subsidises it.
    //
    // Legacy own-platform orgs (stripe_fee_payer != 'tenant') never carried an
    // uplift, so there is nothing to hold back and nothing to refund separately
    // — they keep refund_application_fee:false exactly as before.
    const providerBearsStripeFee = orgFee?.stripe_fee_payer === 'tenant';

    // ── v4 section 2: our fee comes back prorated to sessions REMAINING ────
    // "Set Enrops' fee refund = application_fee x % remaining." Resolved once
    // per call, from the registration's own schedule. loadProration never
    // throws and falls back to 1 (refund our whole margin) when the schedule
    // cannot be resolved, so a missing calendar can never make Enrops keep a
    // fee it has not justified.
    const proration = await loadProration(supabase, {
      organization_id: reg.organization_id,
      program_id: reg.program_id,
      camp_session_id: reg.camp_session_id,
      registered_at: reg.registered_at ?? null,
    });
    if (proration.source === 'unknown') {
      console.warn(
        `[refund] no schedule resolved for registration ${registrationId}; refunding the full margin (fraction 1)`,
      );
    }

    // ── refund_application_fee is now ALWAYS false, on BOTH charge models ──
    // Stripe's boolean cannot express v4's proration. Its own docs: "If the
    // refund results in the entire charge being refunded, the entire
    // application fee is refunded. Otherwise, a proportional amount of the
    // application fee is refunded" - proportional to the CHARGE, not to
    // sessions remaining. And on a destination charge it would also hand back
    // the Stripe-fee uplift that Stripe never returns to us.
    // So both models take the documented alternative: "provide a
    // refund_application_fee value of false and refund the application fee
    // separately" (docs.stripe.com/connect/direct-charges).
    //
    // CHANGED FOR DIRECT ORGS: this was true (whole fee, automatic). It is now
    // false + an explicit prorated fee refund. Same money on a full pre-start
    // refund; less of our fee returned once sessions have been delivered.

    // ── collect paid PIs for this registration ────────────────────────────
    // Pattern: installments table is the primary source. If no installments
    // rows exist (single-pay registration), fall back to registrations.
    const { data: instData, error: instErr } = await supabase
      .from('installments')
      .select('id, installment_number, amount_cents, status, stripe_payment_intent_id, paid_at, stripe_charge_account_id')
      .eq('registration_id', registrationId);
    if (instErr) {
      // FAIL CLOSED - this read BUILDS the ceiling. An empty answer on a
      // payment plan falls through to the single-slot branch and makes one
      // slot worth the registration's FULL price against a payment intent
      // that only ever covered one instalment: a $600 plan with $200
      // collected would offer a $600 refund, and issue_family_credit makes no
      // Stripe call, so nothing downstream would second-guess it. Same class
      // as the credit-leg read above, on a larger number.
      console.error('[refund] installment lookup failed:', instErr);
      return json({ error: 'lookup_failed' }, 500);
    }
    const installments = (instData as InstallmentRow[] | null) ?? [];
    const paidInstallments = installments.filter(
      (i) => i.status === 'paid' && i.stripe_payment_intent_id,
    );

    // Build PI list: each entry = (pi_id, amount_for_this_reg, sort_key).
    // chargeAccountId travels with the slot: each PaymentIntent is refunded on
    // the account it was actually created on.
    // hasTransfer is NOT stored anywhere and cannot be inferred from
    // chargeAccountId: a null account means "created on the platform", which
    // covers BOTH a Connect destination charge (has a transfer) and a
    // pre-Connect charge that predates the org's connected account (has none).
    // It is read off the charge below. null = we could not read it.
    type PiSlot = {
      pi: string;
      amount: number;
      sortKey: number;
      chargeAccountId: string | null;
      hasTransfer: boolean | null;
    };
    // The registration-level PI is a fallback for single-pay ONLY - a plan leg
    // with nothing collected must not borrow its sibling's charge. See
    // refundPaidSlots.ts for the 2026-10-21 incident.
    const piSlots: PiSlot[] = paidPaymentSlots(installments, reg)
      .map((s) => ({ ...s, hasTransfer: null }));

    // NOTHING PAID IS A FACT, NOT AN ERROR - FOR A PREVIEW.
    //
    // A registration can be marked paid with no Stripe payment behind it:
    // comped places, roster imports, anything an operator marked by hand. For
    // those, this gate returned 400 to the DRAWER'S OWN preview call, the drawer
    // treated it as a failed load, and the operator got "Couldn't load this
    // registration's payment details. Close and try again." - a dead end, on
    // exactly the families the withdraw path exists to serve. The withdraw
    // itself always worked; the UI could simply never offer it, because it could
    // not get past its own opening question.
    //
    // A preview now answers honestly: nothing paid, nothing refundable, zero.
    // The Stripe loop below is a no-op on an empty list, so the numbers fall out
    // correctly without a special case.
    //
    // A REAL refund with nothing paid is still 400 - there is nothing to refund
    // and saying so is right. (A withdrawal never reaches here: it returns long
    // before this line.)
    // `returnCredit` is exempt because "nothing paid" means nothing reached
    // STRIPE, which is exactly the state a registration bought with account
    // credit is in - the family paid in full, just not with a card.
    //
    // BUT THE EXEMPTION IS NOT WHAT SAVES IT, and an earlier version of this
    // comment said it was. The return-credit branch returns its own JSON some
    // five hundred lines above this line, so it can never arrive here at all;
    // the PLACEMENT is the fix and `!returnCredit` is belt-and-braces. Kept,
    // because it costs nothing and the branch could move - but do not read it
    // as the protection, or moving that branch below this gate will look safe.
    if (piSlots.length === 0 && !preview && !returnCredit) {
      return json({ error: 'nothing_paid' }, 400);
    }

    // ── raise each slot's ceiling to what the FAMILY ACTUALLY PAID ────────
    //
    // amount_cents is the BASE price. When the operator passes the platform fee
    // to families, the card was charged base + fee, and the eligibility ceiling
    // was silently the base — so a family who paid $276.74 could only ever be
    // refunded $274.00. Arielle's checklist §2 forbids exactly that: "Parent's
    // refund amount = whatever the operator's own stated cancellation policy
    // promises. Never reduce it to cover Stripe's or Enrops' fees — card
    // network rules prohibit shorting the cardholder."
    //
    // The charge is the authoritative record of what was taken, so the ceiling
    // is read from Stripe rather than recomputed from today's fee config (which
    // may have changed since). A PaymentIntent can cover several registrations
    // (a multi-child cart, or an aggregated installment charge), so this
    // registration gets its PROPORTIONAL share of the real charge, split by the
    // base amounts that made it up.
    //
    // Absorb orgs (fee_pass_through=false — including J2S on prod) charged base
    // only, so the share equals the base and nothing changes for them. On a
    // registration part-paid with account credit "the base" is the netted one
    // the block below computes, not registrations.amount_cents.
    //
    // ── CREDIT MAKES THE BASE AN UNSAFE FLOOR, so lower it first ──────────
    //
    // The loop below only ever RAISES a slot toward the real charge, never
    // lowers it, and that was right for as long as the charge was always at
    // least the base: a pass-through org charges base + fee, so the base is a
    // safe floor. CREDIT INVERTS THAT. A $400 class paid with $300 of account
    // credit and $101 on a card leaves Stripe holding $101 against a $400 base,
    // and keeping the base would offer $400 back.
    //
    // The cash refund itself would survive that - stripe.refunds.create refuses
    // to return more than the charge, which is the "second opinion" the catch
    // below relies on. THE CREDIT PATH WOULD NOT. issue_family_credit reads this
    // same ceiling and makes no Stripe call at all, so an over-stated ceiling
    // there mints liability out of nothing: a $400 credit recorded against a
    // family who paid $101.
    //
    // So the base is reduced to the family's CASH obligation before the raise.
    // Only pay-in-full registrations can be affected - credit is refused on a
    // payment plan - so this touches one slot, but it is written to drain
    // across slots rather than assuming that stays true.
    // GROSS applied, NOT applied-minus-restored, and the difference is money.
    // This number answers "how much of the price never reached Stripe", which
    // is a fact about the original charge and does not change when credit is
    // later handed back - returning credit gives the family no additional CASH
    // to refund. Netting it off made the slot shrink less on every subsequent
    // refund, which inflated totalPaid and then under-restored through the
    // `creditApplied * refundedNow / totalPaid` share below:
    //   $400 class, $240 credit + $160 card, refunded $80 twice.
    //   Netted: second pass sees totalPaid 280 and restores 69, not 120 -
    //   the family ends $51.43 short with no third refund able to recover it,
    //   and `eligible` reads $200 when Stripe has $80 left.
    // creditOnThisReg is read once, near the top, so that every exit can use it
    // - see the comment there for why.
    if (creditOnThisReg > 0) {
      let toDrain = creditOnThisReg;
      for (const slot of piSlots) {
        if (toDrain <= 0) break;
        const take = Math.min(slot.amount, toDrain);
        slot.amount -= take;
        toDrain -= take;
      }
    }

    // Set when ANY slot's charged total could not be read. Only the credit path
    // treats it as fatal; see the catch below for why the two paths differ.
    let ceilingReadFailed = false;
    for (const slot of piSlots) {
      try {
        const pi = await stripe.paymentIntents.retrieve(
          slot.pi,
          { expand: ['latest_charge'] },
          slot.chargeAccountId ? { stripeAccount: slot.chargeAccountId } : undefined,
        );

        // ── does this charge actually HAVE a transfer to reverse? ──────────
        // Asked of the charge instead of inferred from the account, because a
        // platform-scoped charge is not automatically a destination charge.
        // Every charge taken before the org's connected account went live sits
        // on the platform with no transfer_data at all, and reverse_transfer on
        // one of those fails the whole refund outright ("Cannot reverse
        // transfer on charge ... because it does not have an associated
        // transfer"). Read once here; the retrieve already happens for the
        // ceiling, so this costs an expand, not an API call.
        const latest = (pi as unknown as { latest_charge?: { transfer?: unknown } | null }).latest_charge;
        if (latest && typeof latest === 'object') {
          slot.hasTransfer = Boolean((latest as { transfer?: unknown }).transfer);
        }

        const chargedTotal = pi.amount ?? 0;
        if (chargedTotal <= 0) continue;

        // Which base amounts made up this PI? Rows sharing the PI across ALL
        // registrations, not just this one.
        const { data: sharers } = await supabase
          .from('installments')
          .select('amount_cents')
          .eq('stripe_payment_intent_id', slot.pi);
        const sharerRows = ((sharers ?? []) as unknown) as Array<{ amount_cents: number }>;
        let baseOnPi = sharerRows.reduce((s, r) => s + (r.amount_cents || 0), 0);

        if (baseOnPi <= 0) {
          // Single-pay: the PI's base is the sum of every registration that
          // shared this checkout, not just this one.
          const { data: regSharers } = await supabase
            .from('registrations')
            .select('id, amount_cents')
            .eq('stripe_payment_intent_id', slot.pi);
          const regRows = ((regSharers ?? []) as unknown) as Array<{ id: string; amount_cents: number | null }>;

          // NET OF EACH CHILD'S OWN CREDIT, for the same reason the slot was
          // lowered above: this is the denominator that splits one charge
          // across a multi-child cart, so it has to be the cash each child
          // owed. Using gross bases while the charge is net of credit would
          // hand every child too small a share, and the shares would not sum
          // to the charge.
          //
          // GROSS applied here too, matching the slot: what a child owed in
          // cash is a fact about the original charge, and a later restore does
          // not change it.
          const { data: sharerCredits } = await supabase
            .from('family_credit_movements')
            .select('registration_id, amount_cents')
            .in('registration_id', regRows.map((r) => r.id))
            .eq('kind', 'applied');
          const creditByReg = new Map<string, number>();
          for (const m of ((sharerCredits ?? []) as Array<{ registration_id: string; amount_cents: number }>)) {
            creditByReg.set(m.registration_id, (creditByReg.get(m.registration_id) || 0) + (m.amount_cents || 0));
          }
          baseOnPi = regRows.reduce(
            (s, r) => s + Math.max(0, (r.amount_cents || 0) - Math.max(0, creditByReg.get(r.id) || 0)),
            0,
          );
        }
        if (baseOnPi <= 0) continue;

        // Never LOWER a ceiling HERE: if the maths ever disagrees, keep the base.
        //
        // "The base" now means the CREDIT-NETTED base, not the registration's
        // gross price - the block above already subtracted whatever the family
        // paid out of their account balance, because credit is the one thing
        // that can make the charge smaller than the gross price and so makes
        // the gross price an unsafe floor. This line is still a raise-only
        // step; what it refuses to go below is the family's CASH obligation.
        const share = Math.round((chargedTotal * slot.amount) / baseOnPi);
        if (share > slot.amount) slot.amount = share;
      } catch (ceilErr) {
        // Non-fatal FOR A REFUND: fall back to the base amount, which is the
        // pre-existing behaviour. It can under-refund a pass-through family, so
        // it is worth seeing in the logs, but it must not block a refund
        // entirely.
        //
        // FATAL FOR A CREDIT, and the asymmetry is the whole point. A refund
        // has a second opinion - `stripe.refunds.create` talks to the same
        // charge, so an unreadable or wrong PI fails there and no money moves.
        // The credit path makes NO Stripe call at all, so this catch is the
        // last thing standing between "we could not read what they paid" and a
        // debt recorded against a charge nobody could see. The credit branch
        // below refuses rather than guessing.
        ceilingReadFailed = true;
        console.error('[refund] could not read the charged total for', slot.pi, ceilErr);
      }
    }

    // ── compute already-refunded per PI for this registration ─────────────
    const { data: refundedData, error: refundedErr } = await supabase
      .from('refunds')
      .select('stripe_payment_intent_id, amount_cents')
      .eq('registration_id', registrationId)
      .eq('status', 'succeeded');
    if (refundedErr) {
      // FAIL CLOSED - this is what has ALREADY been given back. Reading it as
      // empty makes every payment intent look untouched, so `availableOnPi`
      // reopens the whole slot and the preview tells the operator "$0 already
      // refunded" on a registration that has had $240 back. Only the
      // under-lock re-check in reserve_refund_slot stands behind it, and a
      // guard of last resort is not a reason to hand it a wrong number.
      console.error('[refund] prior-refund lookup failed:', refundedErr);
      return json({ error: 'lookup_failed' }, 500);
    }
    const refundedAgg: Record<string, number> = {};
    for (const row of ((refundedData as RefundedAgg[] | null) ?? [])) {
      const r = row as unknown as { stripe_payment_intent_id: string; amount_cents: number };
      refundedAgg[r.stripe_payment_intent_id] = (refundedAgg[r.stripe_payment_intent_id] || 0) + r.amount_cents;
    }

    // ── eligibility check ─────────────────────────────────────────────────
    const totalPaid = piSlots.reduce((s, p) => s + p.amount, 0);
    const totalRefunded = Object.values(refundedAgg).reduce((s, v) => s + v, 0);

    // CREDITS COUNT AGAINST THE SAME CEILING AS REFUNDS, and this is the seam
    // that makes the credit path safe to add at all. `eligible` used to mean
    // "paid minus what we sent back to the card", which was the whole truth
    // while a refund was the only way money could leave a registration. It no
    // longer is. Without this line an operator could credit a family $240 and
    // then refund them $240 against the same charge - the ceiling would report
    // the full amount still available both times, because no Stripe refund
    // exists to subtract - and the business would be out $240 it never took.
    //
    // Scoped to THIS registration, because that is what `eligible` is about. A
    // credit the family holds from some other class is their money and has
    // nothing to do with what this charge can still return.
    //
    // 'void' is excluded because a voided credit was withdrawn as issued in
    // error, so it never consumed anything. Every other status is subtracted,
    // including 'spent'.
    //
    // A REFUND TAKEN OUTSIDE ENROPS IS NOT SEEN HERE, AND THAT GAP IS OPEN.
    // This ceiling protects one order only. Refund first, then try to credit:
    // blocked, because `totalRefunded` includes the rows the Stripe webhook
    // writes. Credit first, then refund in the STRIPE DASHBOARD: nothing stops
    // it and nothing notices. The family keeps an `active` credit with no
    // expiry AND has the cash. Today that is reachable, because a family who
    // changes their mind after taking a credit has no in-product way back -
    // cash-out is not built - so the dashboard is exactly where an operator
    // would go.
    //
    // Nothing sets a credit's status to 'refunded' today; only the unbuilt
    // cash-out path would. So this expression cannot currently double-count,
    // and when cash-out lands it will - a credit cashed back to the card will
    // produce BOTH a `refunds` row and a 'refunded' credit. That future
    // double-count fails safe (it under-states what is left), but it is still
    // wrong, and the cash-out chunk owns both halves of this.
    const { data: creditRows, error: creditReadErr } = await supabase
      .from('family_credits')
      .select('amount_cents')
      .eq('source_registration_id', registrationId)
      .neq('status', 'void');
    if (creditReadErr) {
      // FAIL CLOSED. Not being able to see what has already been credited is
      // not the same as nothing having been credited, and the branch that must
      // not run on a wrong zero is the one that hands money back.
      console.error('[refund] credit lookup failed:', creditReadErr);
      return json({ error: 'lookup_failed' }, 500);
    }
    const totalCredited = ((creditRows as Array<{ amount_cents: number }> | null) ?? [])
      .reduce((s, r) => s + (r.amount_cents || 0), 0);

    // THE CEILING COMES FROM THE DATABASE, because there must be exactly one of
    // it. This line used to be `totalPaid - totalRefunded - totalCredited`, a
    // fourth copy of a rule the migration writes once - and it had already
    // drifted, counting only `status = 'succeeded'` refunds while every SQL
    // caller counted reservations too. An operator was shown a number the
    // server was certain to refuse, told to reopen, and shown the same number
    // again: a loop with no exit and a false explanation.
    //
    // `registration_available_cents` is now that one implementation, and it
    // answers the honest question - is this money reserved or gone - rather
    // than the proxy "is the row not failed". Both writers call it under the
    // lock; this call is the same rule, read before the lock, so it stays a
    // pre-check and the writers remain the guard.
    const { data: availData, error: availErr } = await supabase
      .rpc('registration_available_cents', {
        p_registration_id: registrationId,
        p_paid_cents: totalPaid,
      });
    if (availErr || typeof availData !== 'number') {
      // FAIL CLOSED, for the same reason the credit read above does: not being
      // able to compute what is left is not the same as everything being left,
      // and this number gates the branch that hands money back.
      console.error('[refund] ceiling read failed:', availErr);
      return json({ error: 'lookup_failed' }, 500);
    }
    const eligible = availData;

    // TWO DIFFERENT FACTS, REPORTED SEPARATELY, because collapsing them makes
    // the screen lie in a way that repairs itself and so never gets reported.
    //
    // `total_refunded_cents` stays SUCCEEDED-ONLY. It sits under the words
    // "Already refunded", which mean the family has the money. Deriving it from
    // the ceiling instead would have folded in reservations: an operator whose
    // colleague's refund died mid-flight would read "Already refunded $240" two
    // minutes later, and "Already refunded $0" thirty minutes after that. A
    // money figure that reverts on its own is worse than no figure.
    //
    // `held_cents` is the rest of the gap - money reserved or unresolved, not
    // yet known to have moved. It explains why `eligible` is lower than
    // paid-minus-refunded without claiming the family was paid.
    // `totalRefunded` above is this same sum and is reused rather than
    // recomputed - a previous pass left two names for one value in the round
    // whose whole point was removing a duplicated money figure.
    const heldCents = Math.max(0, totalPaid - totalCredited - totalRefunded - eligible);

    // PREVIEW: return the numbers and refund nothing. The drawer used to
    // recompute this from installments/registrations itself, which meant the
    // ceiling existed in two places and they drifted — the UI inherited the
    // same fee shortfall as the server. Now there is ONE implementation and the
    // UI displays what the server will actually allow.
    if (preview) {
      // IS THE CLASS ITSELF CANCELLED? This pre-selects refund-or-credit in the
      // drawer, and NOTHING MORE. It is a correlate, not a proof: a family who
      // withdrew before the class was pulled would look business_cancelled by
      // this test, and the two answers have opposite defaults. So it is
      // returned as the plain fact it is - "this class is cancelled" - and the
      // operator states which kind of cancellation it was.
      //
      // BOTH SHAPES OF ENROLLMENT, because a registration is either a program or
      // a camp session and checking only one of them makes this flag lie rather
      // than merely miss. Production carries 11 cancelled camp sessions; for
      // every one of them, reading `programs` alone returns false and the drawer
      // would tell the operator "this class is still running" about a class it
      // had itself cancelled. Both tables spell it 'cancelled'.
      // NULL means "could not find out", and it is a THIRD answer, not a
      // quiet false. A discarded error here would hand the drawer a confident
      // "this class is still running" about a class it never managed to read -
      // the same shape as the `.in()` failure, where a swallowed error read as
      // "nobody was mailed". It matters more than usual because the sentence it
      // drives is the operator's prompt for the one fact nothing else records:
      // which side ended the enrollment. Unknown means the drawer asks instead
      // of assuming.
      let programCancelled: boolean | null = false;
      if (reg.program_id) {
        const { data: progRow, error: progErr } = await supabase
          .from('programs')
          .select('status')
          .eq('id', reg.program_id)
          .maybeSingle();
        programCancelled = progErr
          ? null
          : (progRow as { status?: string } | null)?.status === 'cancelled';
      } else if (reg.camp_session_id) {
        const { data: campRow, error: campErr } = await supabase
          .from('camp_sessions')
          .select('status')
          .eq('id', reg.camp_session_id)
          .maybeSingle();
        programCancelled = campErr
          ? null
          : (campRow as { status?: string } | null)?.status === 'cancelled';
      }
      return json({
        preview: true,
        eligible_cents: eligible,
        total_paid_cents: totalPaid,
        total_refunded_cents: totalRefunded,
        // Shown so the ceiling explains itself. An operator who sees "$240 paid,
        // $0 refunded, $0 left" with no third number has been told a riddle.
        total_credited_cents: totalCredited,
        // WHAT THE FAMILY PAID FROM THEIR BALANCE rather than on a card.
        // Without this the operator reads "Paid $160" on a $400 class and has
        // no way to tell whether that is the whole story - and every figure
        // above is now NET of this one, so the ceiling looks wrong instead of
        // explained. Same reason total_credited_cents is here: a number that
        // makes another number make sense.
        credit_paid_cents: creditOnThisReg,
        // What the operator can still hand back to their balance, as opposed to
        // what they originally paid with credit. On a registration bought
        // entirely with credit this is the ONLY returnable figure - eligible
        // and total_paid are both zero, because Stripe never saw a penny.
        credit_returnable_cents: creditReturnable,
        // Reserved or unresolved: counted against the ceiling, but NOT money we
        // can say the family has.
        held_cents: heldCents,
        program_cancelled: programCancelled,
        // WHETHER A CREDIT IS EVEN POSSIBLE ON THIS REGISTRATION. The credit
        // path refuses when the real charge could not be read from Stripe,
        // because it would otherwise record a debt against a number it guessed.
        // Surfacing it here lets the drawer withhold the option and say why,
        // instead of letting an operator fill the form in and meet a 503 at the
        // one moment they think they are finished.
        charge_readable: !ceilingReadFailed,
        // v4 section 2 / section 8: the drawer and the refund receipt both need
        // to say WHY our fee refund is the size it is. DB-only, so preview stays
        // a cheap call - the Stripe read that turns this into cents happens on
        // the real refund.
        sessions_total: proration.sessionDates.length || null,
        sessions_remaining: proration.sessionDates.filter((d) => d >= proration.asOf).length || 0,
        platform_fee_remaining_fraction: proration.fraction,
        schedule_source: proration.source,
      });
    }

    if (amountCents > eligible) {
      return json({
        error: 'amount_exceeds_eligible',
        eligible_cents: eligible,
        total_paid_cents: totalPaid,
        total_refunded_cents: totalRefunded,
        total_credited_cents: totalCredited,
        held_cents: heldCents,
      }, 400);
    }

    // ── CREDIT INSTEAD OF REFUND: no money moves, so no Stripe call is made ──
    //
    // Placed here for the same reason the withdraw branch is placed where it
    // is: AFTER authorization and AFTER the ceiling has been proved against the
    // real charged total, and BEFORE the first line that touches Stripe. There
    // is no path from here to a refund or an application fee.
    //
    // It sits LOWER than the withdraw branch on purpose. Withdrawing needs no
    // money facts, so it can return before any of them are gathered; a credit
    // does, because the amount it writes is a claim about money the family
    // actually paid. The DB's registrations.amount_cents is the BASE price and
    // disagrees with the charge in BOTH directions: it understates what was
    // taken whenever the family pays the enrops service fee, so crediting from
    // it would quietly short them - and it OVERSTATES it whenever part of the
    // price was paid from account credit Stripe never saw, so crediting from it
    // would record a debt the family never funded. The number used here is the
    // same Stripe-derived `eligible` the refund path honours, netted of credit
    // where there is any - one ceiling, one implementation, both paths.
    //
    // ORDER: the credit is written FIRST, then the charges are stopped and the
    // registration cancelled. That is the opposite of the withdraw branch and
    // it is deliberate, because the two fail in opposite directions:
    //   - credit written, withdrawal fails -> the family has their money
    //     recorded and is still on the roster. Visible on the next look, and
    //     pressing the button again is safe because the write is idempotent.
    //   - withdrawal done, credit write fails -> the family has been removed
    //     from the class and NOTHING anywhere records that they are owed $240.
    // The second is unrecoverable without someone remembering it happened, so
    // the money is recorded before the seat is freed.
    if (issueCredit) {
      const nowIso = new Date().toISOString();

      // parent_id is what the credit is keyed on, with the organisation. A
      // registration without one cannot produce a credit anybody could ever
      // spend, so this fails rather than writing an orphan row.
      if (!reg.parent_id) {
        return json({ error: 'registration_has_no_parent' }, 400);
      }

      // WE MUST HAVE READ WHAT THEY ACTUALLY PAID. A credit is a debt this
      // business now owes a family, and the only thing that justifies its size
      // is the real charge. When the charge could not be read the ceiling
      // silently fell back to the DB's base amount, which is not the same
      // number whenever the family paid the enrops service fee - and unlike a
      // refund, nothing downstream will catch it, because this path never
      // contacts Stripe again. Refusing costs the operator a retry; guessing
      // writes a wrong debt that nobody can detect afterwards.
      if (ceilingReadFailed) {
        return json({ error: 'charge_unreadable_credit_refused' }, 503);
      }

      // THE WRITE GOES THROUGH issue_family_credit, NOT A BARE INSERT.
      //
      // The TypeScript ceiling above is a pre-check, not a guard: it is read,
      // then one to three seconds of Stripe calls happen, and only then would a
      // bare insert land. Two drawer mounts - two tabs, or two admins - mint
      // DIFFERENT idempotency keys, so the unique index does not hold them
      // against each other. Both read $240 available, both pass the check, both
      // insert, and a family who paid $240 is owed $480. A refund cannot fail
      // this way because Stripe refuses to over-refund the charge; the credit
      // path has no such second opinion, so the real guard has to live in the
      // write itself.
      //
      // The function takes an advisory lock on the REGISTRATION, answers
      // idempotency, re-reads what has already been credited, re-checks the
      // ceiling and inserts - all in one transaction. Same lock shape the
      // waitlist has used since 20260819d.
      //
      // IT IS GIVEN GROSS PAID, AND NOTHING ELSE PRE-SUBTRACTED. Both refunds
      // and credits are re-read inside the lock, because the copies this
      // function holds were read BEFORE its one-to-three-second Stripe
      // round-trip: a refund reserved in that window was invisible to the old
      // `p_paid_minus_refunded_cents`, so a simultaneous refund and credit
      // could each take the same $240. Only `paid` still comes from here,
      // because only this side can read the real charged total from Stripe.
      const { data: creditRpc, error: creditErr } = await supabase
        .rpc('issue_family_credit', {
          p_organization_id: reg.organization_id,
          p_parent_id: reg.parent_id,
          p_registration_id: registrationId,
          p_amount_cents: amountCents,
          p_reason: creditReason,
          // expires_at is never set. Section 6: "No expiration on any credit."
          p_note: reason,
          p_idempotency_key: idempotencyKey,
          p_paid_cents: totalPaid,
        });

      // A set-returning function comes back as an array of one row.
      const creditOut = (Array.isArray(creditRpc) ? creditRpc[0] : creditRpc) as
        { credit_id?: string; amount_cents?: number; already_existed?: boolean; reason?: string } | null;
      const creditId: string | null = creditOut?.credit_id ?? null;
      const creditAlreadyExisted = creditOut?.already_existed === true;
      // What the LEDGER holds, which on a retry is the original amount and not
      // the one just asked for.
      const creditedCents = creditOut?.amount_cents ?? amountCents;
      // Likewise the stored reason. On a retry it can differ from what this
      // request sent, and `reason` is the only record of which side ended the
      // enrollment - so the response must report the ledger, not the request.
      const creditedReason = creditOut?.reason ?? creditReason;

      if (creditErr || !creditId) {
        console.error('[credit] issuing the credit failed:', creditErr);
        // FC001 is the function's own class - deliberately not a P0xxx, which
        // belongs to plpgsql and would also catch every bare RAISE in the call
        // chain. It means another caller took the ceiling first, between this
        // request's read and its write, which is precisely the race the lock
        // exists to turn into a clean refusal.
        if (creditErr?.code === 'FC001') {
          // RE-READ, rather than echoing `eligible`. That variable was computed
          // before the RPC, and FC001 means precisely that it is out of date -
          // so returning it would contradict the refusal in the same response
          // ("there isn't enough left" alongside a number saying there is).
          // A failed re-read returns null: not knowing is its own answer and is
          // better than a figure we cannot stand behind.
          const { data: freshAvail } = await supabase
            .rpc('registration_available_cents', {
              p_registration_id: registrationId,
              p_paid_cents: totalPaid,
            });
          return json({
            error: 'amount_exceeds_eligible_now',
            eligible_cents: typeof freshAvail === 'number' ? freshAvail : null,
          }, 409);
        }
        // FC002/FC003 mean the KEY is unusable, not that the money is wrong, and
        // the two need different words: one is a key that belonged to a credit
        // somebody withdrew, the other a key already spent on a different
        // registration. Both are unreachable from the drawer, which mints a
        // fresh key per opening - they exist so the next caller of this function
        // gets a sentence instead of a constraint name.
        if (creditErr?.code === 'FC002' || creditErr?.code === 'FC003') {
          return json({ error: 'idempotency_key_unusable', detail: creditErr.code }, 409);
        }
        // NOTHING has happened yet - the family is still enrolled and still
        // scheduled to be charged. Say that, rather than implying a half-done
        // state the operator would go looking for.
        return json({ error: 'credit_write_failed' }, 500);
      }

      // GIVE BACK THE CREDIT LEG, and do it HERE - above the pause and cancel
      // returns below, not after them. The credit just issued covers the CASH
      // the family paid, because `eligible` is netted of credit; their own
      // spent balance is a separate leg and without this they hand over $400
      // and keep $160.
      //
      // PROPORTIONAL TO WHAT IS BEING GIVEN BACK, not the whole leg. amountCents
      // here is operator-typed and can be less than `eligible` - a policy that
      // retains half, or the "keep the admin fee" chip. Restoring the full leg
      // on a part credit made the two buttons disagree by real money: on a $400
      // class funded $240 credit + $160 card with half retained, refunding $80
      // returned $200 while crediting $80 returned $320.
      const creditLegShareCents = creditLegShare({
        returnableCents: creditReturnable,
        creditedCents,
        eligibleCents: eligible,
      });
      const [creditLegRestored, creditLegFailed] =
        await restoreCreditLeg(creditLegShareCents,'returned when this registration was credited instead of refunded');

      const { pausedRows, pauseError, cancelError } =
        await stopChargesAndCancel(supabase, registrationId, nowIso);

      if (pauseError) {
        console.error('[credit] pausing pending installments failed:', pauseError);
        // The CREDIT EXISTS by this point and the helper refused to cancel a
        // registration whose charges it could not stop. Both halves of that
        // have to be said: the money is recorded, and the family is still
        // enrolled and still due to be charged.
        return json({
          error: 'credit_issued_pause_failed',
          credit_id: creditId,
          credited_cents: creditedCents,
        }, 500);
      }
      if (cancelError) {
        console.error('[credit] registration cancel failed:', cancelError);
        return json({
          error: 'credit_issued_cancel_failed_charges_stopped',
          credit_id: creditId,
          credited_cents: creditedCents,
          pending_charges_stopped: pausedRows.length,
        }, 500);
      }

      await logEnrollmentEvent(supabase, {
        organizationId: reg.organization_id,
        parentId: reg.parent_id,
        studentId: reg.student_id,
        programId: reg.program_id,
        campSessionId: reg.camp_session_id,
        registrationId: registrationId,
        actionType: ENROLLMENT_ACTIONS.CANCELLED,
        // Distinct from both 'refund' and 'withdraw_no_refund': no money went
        // back to the family, but money IS owed to them, and a churn read that
        // cannot tell those apart is reading the wrong thing. The operator's
        // stated cancellation kind is carried because it is the one fact here
        // that no other row records in this shape.
        metadata: {
          via: 'credit_no_refund',
          reason,
          credit_reason: creditedReason,
          credited_cents: creditedCents,
          credit_id: creditId,
        },
        // Scoped by `via`, like the withdraw branch: a later refund-and-cancel
        // on the same registration must not dedupe itself away against this.
        dedupeKey: `cancelled:${registrationId}:credit_no_refund`,
      });

      // The credit leg was already returned above, before the pause/cancel
      // returns, so that a failure there does not lose it.
      return json({
        credited: true,
        credit_id: creditId,
        // The OTHER half of what they get back: credit they had already spent
        // on this registration, returned to their balance. Present only when
        // there was some, so an ordinary credit-instead-of-refund response is
        // unchanged.
        credit_restored_cents: creditLegRestored > 0 ? creditLegRestored : undefined,
        credit_restore_failed: creditLegFailed ?? undefined,
        // The SHARE, not the whole leg - and only when there was one, so a
        // transport error on a registration that used no credit cannot make the
        // drawer announce "$0.00 could not be returned".
        credit_restore_failed_cents: creditLegFailed && creditLegShareCents > 0 ? creditLegShareCents : undefined,
        // What the ledger holds. On a retry answered by the function's own
        // idempotency branch this is the ORIGINAL amount, not the one this
        // request asked for - and the drawer repeats this number to the
        // operator, who repeats it to the family.
        credited_cents: creditedCents,
        credit_reason: creditedReason,
        // So a retry can say "already done" rather than claiming a second
        // credit was just issued.
        already_existed: creditAlreadyExisted,
        refunded_cents: 0,
        pending_charges_stopped: pausedRows?.length ?? 0,
        pending_cents_stopped: (pausedRows ?? []).reduce((s, r) => s + (r.amount_cents || 0), 0),
      });
    }

    // ── walk PIs newest-first, refunding from each ────────────────────────
    piSlots.sort((a, b) => b.sortKey - a.sortKey);
    const refundsCreated: Array<{
      refund_row_id: string;
      stripe_refund_id: string | null;
      amount_cents: number;
      payment_intent_id: string;
      status: string;
    }> = [];
    // Application-fee refunds that did NOT go through, on refunds that DID. The
    // family is refunded either way; this is money still owed back to the
    // provider, and the refund is NOT aborted over it - see the catch around
    // applicationFees.createRefund.
    //
    // NOT in the response any more, and deliberately: the operator cannot refund
    // an application fee, so telling them names a task for the one person unable
    // to do it (see the response builder at the end of this file). The durable
    // record is the `refunds` row. This array is what the platform-side log and
    // the enrops alert below read, so a shortfall reaches a human without
    // anybody running a query - keep it populated even though no caller
    // receives it.
    //
    // refund_row_id is carried because the alert throttles on it: one email per
    // refund row, so a retry cannot double-send and a multi-instalment refund
    // that fails on two slots announces both rather than collapsing them.
    const marginShortfalls: Array<{
      refund_row_id: string;
      stripe_refund_id: string | null;
      application_fee_id: string;
      margin_owed_cents: number;
      reason: string;
    }> = [];
    // Set when a per-PI fee lookup failed AFTER an earlier PI had already been
    // refunded. We stop refunding further slots, but the bookkeeping below still
    // has to record what did move.
    let feeLookupAborted = false;
    // Set when a slot could not be RESERVED after an earlier slot had already
    // been refunded - the ceiling moved under us mid-walk, or the reserve write
    // failed. Same contract as feeLookupAborted: stop reserving further slots,
    // but let the bookkeeping below record everything that did move.
    let reserveAbortedCode: string | null = null;
    // Set when Stripe refused or never answered on a slot AFTER an earlier slot
    // had already been refunded. Same contract again: stop, but let the
    // bookkeeping below record what did move. `unknown` carries whether we know
    // the money did not go - the operator's next step differs entirely.
    let stripeFailedAfterMoneyMoved: { code: string; message: string; unknown: boolean } | null = null;
    // Credit belonging to a slice whose cash refund Stripe never confirmed.
    // `remaining` is only decremented on success, so these cents are excluded
    // from refundedNowCents and the proportional restore below never covers
    // them - and nothing heals it later, because charge.refunded has no credit
    // restore. Reported to the operator so it can be returned by hand.
    let unresolvedCreditCents = 0;
    // Set when the family was refunded but the withdrawal write failed. The
    // instalment pause and the receipt still have to run - a refunded family
    // whose future instalments keep charging is the worst outcome here.
    let cancelFailedReason: string | null = null;
    // The credit leg of this refund. Reported back so the drawer can say what
    // came back as credit, not just what went to the card - a family who paid
    // partly on account needs to see both halves or the total looks short.
    let creditRestoredCents = 0;
    let creditRestoreFailedReason: string | null = null;
    // How much the family is owed when the restore failed. Carried separately
    // from the reason so the drawer can print it as money - it is the number
    // the operator has to put back by hand.
    let creditRestoreFailedCents = 0;
    let remaining = amountCents;

    for (const slot of piSlots) {
      if (remaining <= 0) break;
      const alreadyOnPi = refundedAgg[slot.pi] || 0;
      const availableOnPi = slot.amount - alreadyOnPi;
      if (availableOnPi <= 0) continue;
      const refundThisPi = Math.min(remaining, availableOnPi);

      // RESERVE THE SLOT UNDER THE SHARED LOCK, then call Stripe.
      //
      // This was a bare INSERT. The row itself is unchanged - same columns,
      // same 'pending' status, still written BEFORE the Stripe call so there is
      // an id to be idempotent against. What is added is that the write now
      // happens inside `pg_advisory_xact_lock('family_credit:<registration>')`,
      // the same key a credit takes, and re-checks the ceiling under it.
      //
      // Without that, the two paths could not see each other: `eligible` up
      // above was computed before this function's one-to-three-second Stripe
      // round-trip, so a credit issued in that window was invisible here and a
      // refund reserved in that window was invisible to the credit. Each would
      // pass its own check and the family would end up with the cash AND a
      // credit for the same dollars. Now whichever commits second is refused.
      const { data: reservedId, error: insErr } = await supabase
        .rpc('reserve_refund_slot', {
          p_registration_id: registrationId,
          p_organization_id: reg.organization_id,
          p_stripe_payment_intent_id: slot.pi,
          p_amount_cents: refundThisPi,
          p_reason: reason,
          p_refunded_by_user_id: callerAuthId,
          p_cancelled_registration: cancelRegistration,
          p_paid_cents: totalPaid,
        });
      if (insErr || !reservedId) {
        console.error('[refund] reserving the refund slot failed:', insErr);
        // ONCE MONEY HAS MOVED, WE DO NOT RETURN FROM INSIDE THE LOOP.
        //
        // Everything that finishes a refund - advancing payment_status,
        // pausing the instalments, cancelling the registration, the receipt,
        // the enrolment event - lives BELOW this loop. Returning here with
        // slot 1 already refunded in Stripe skips all of it, which is the
        // 2026-09-08 shape: a family refunded on their card while the roster
        // still shows them enrolled and their remaining instalments keep
        // charging. The fee-lookup handler forty lines down already solved
        // this; FC004 is far likelier to fire than that one, because it is the
        // designed outcome of the race the lock exists to catch.
        //
        // So: refuse outright only while nothing has moved. Otherwise record
        // why we stopped, break, and let the bookkeeping below run over the
        // slots that did succeed.
        const stoppedCode = insErr?.code === 'FC004'
          ? 'amount_exceeds_eligible_now'
          : 'refund_row_insert_failed';
        if (refundsCreated.length === 0) {
          return json({ error: stoppedCode }, insErr?.code === 'FC004' ? 409 : 500);
        }
        reserveAbortedCode = stoppedCode;
        break;
      }
      const refundRowId = reservedId as string;

      // ── read the REAL numbers off the charge, never recompute them ───────
      // A provider's rates can change between the charge and the refund; the
      // charge is the authoritative record of what was actually taken. Only
      // needed on the destination path, where the margin has to be separated
      // from the Stripe-fee uplift.
      let marginRefundCents = 0;
      let applicationFeeId: string | null = null;
      // Both charge models now take this path. The only org shape that skips it
      // is a legacy own-platform destination org (stripe_fee_payer != 'tenant'),
      // whose application fee is internal bookkeeping between Enrops and itself
      // — there is no uplift to hold back and no third party to make whole, so
      // it keeps its pre-existing no-fee-refund behaviour. No org on staging or
      // prod is in that shape today (all are 'tenant'), so this is a guard
      // against a config regression, not a live branch.
      const feeRefundApplies = slot.chargeAccountId !== null || providerBearsStripeFee;
      if (feeRefundApplies) {
        try {
          const facts = await readChargeFeeFacts(stripe, slot.pi, slot.chargeAccountId);
          applicationFeeId = facts.applicationFeeId;

          marginRefundCents = computeMarginRefund({
            applicationFeeCents: facts.applicationFeeCents,
            // 0 on a direct charge: Stripe billed the OPERATOR, not us.
            stripeFeeCents: facts.stripeFeeCents,
            chargeAmountCents: facts.chargeAmountCents,
            refundAmountCents: refundThisPi,
            alreadyRefundedFeeCents: facts.alreadyRefundedFeeCents,
            // v4 section 2.
            remainingFraction: proration.fraction,
          });
        } catch (feeErr) {
          // Refuse rather than guess: refunding the family without returning
          // the operator's margin, or returning the wrong amount, are both
          // worse than making a human look.
          //
          // "Nothing has been refunded yet" was the original justification and
          // it is only true for the FIRST payment intent. This runs per PI, so
          // on an instalment plan slot 1 can already have been refunded when
          // slot 2's fee lookup fails - and returning here then threw away the
          // record of slot 1: no payment_status update, no withdrawal, no
          // instalment pause, no receipt. Same shape as the margin bug that put
          // two families on prod in a refunded-but-marked-paid state on
          // 2026-09-08.
          //
          // So: refuse only while nothing has moved. Once money HAS moved, stop
          // taking money out but let the bookkeeping below run, and report it as
          // a warning on an otherwise successful refund - `fee_lookup_aborted`,
          // which the operator DOES still get. Not to be confused with the
          // margin shortfall, which deliberately no longer reaches them.
          console.error('[refund] could not read charge fee details:', feeErr);
          await supabase.from('refunds')
            .update({ status: 'failed', failure_reason: 'could not read the charge fee details from Stripe' })
            .eq('id', refundRowId);
          if (refundsCreated.length === 0) {
            return json({ error: 'fee_lookup_failed' }, 502);
          }
          feeLookupAborted = true;
          break;
        }
      }

      try {
        const stripeRefund = await stripe.refunds.create(
          {
            payment_intent: slot.pi,
            amount: refundThisPi,
            // Always false on both models — the prorated fee refund is issued
            // explicitly below. See the block above refundScopeFor.
            refund_application_fee: false,
            // Destination charges only: pull the refunded share back from the
            // operator's connected account, or the refund comes out of the
            // platform balance alone.
            //
            // Sent only when the charge REALLY has a transfer (read above). Two
            // kinds of charge have none and would fail the call outright:
            //   - a DIRECT charge (funds never left the operator's account);
            //   - a pre-Connect PLATFORM charge, taken before the org's
            //     connected account existed. J2S has these from before
            //     2026-05-27, and they are indistinguishable from a destination
            //     charge by chargeAccountId alone — both are null.
            //
            // hasTransfer === null means the charge could not be read. Keep the
            // old behaviour there rather than dropping the flag: a missing
            // reverse_transfer on a real destination charge silently pays the
            // family out of the PLATFORM balance and lets the operator keep the
            // money, whereas an unnecessary one fails loudly and moves nothing.
            ...(slot.chargeAccountId === null && slot.hasTransfer !== false
              ? { reverse_transfer: true }
              : {}),
            reason: 'requested_by_customer',
            metadata: {
              enrops_refund_id: refundRowId,
              enrops_registration_id: registrationId,
              enrops_org_id: reg.organization_id,
              ...(reason ? { enrops_reason: reason.slice(0, 200) } : {}),
            },
          },
          // undefined for a platform charge, so spreading it here leaves the
          // unchanged platform-scoped call.
          { idempotencyKey: `refund_${refundRowId}`, ...refundScopeFor(slot.chargeAccountId) },
        );

        // ── return the unearned part of the application fee ────────────────
        // BOTH charge models. Separate call because Stripe's
        // refund_application_fee boolean is all-or-nothing and prorates to the
        // CHARGE, not to sessions remaining — and on a destination charge it
        // would also push back the Stripe-fee uplift Stripe never returns.
        // Platform-scoped with NO Stripe-Account header even for a direct
        // charge: the ApplicationFee belongs to the platform on both models.
        // Its own idempotency key, so a retry of this function cannot double-
        // refund the fee even though the charge refund above already succeeded.
        let marginRefundApplied = 0;
        // Money layer blocker 1, checkbox 5. Recorded rather than inferred:
        // a 0 in platform_fee_refunded_cents cannot tell "no margin existed"
        // from "we tried and could not", and that is what hid the three
        // 8 September failures until somebody audited prod by hand.
        let feeAttemptFailed = false;
        if (marginRefundCents > 0 && applicationFeeId) {
          try {
            const feeRefund = await stripe.applicationFees.createRefund(
              applicationFeeId,
              { amount: marginRefundCents },
              { idempotencyKey: `appfee_${refundRowId}` },
            );
            marginRefundApplied = feeRefund.amount ?? marginRefundCents;
          } catch (feeRefundErr) {
            // The family HAS been refunded. The operator has NOT had the margin
            // returned. Never swallow this — it is money owed to the operator,
            // and it is invisible unless we say so.
            const m = (feeRefundErr as { raw?: { message?: string }; message?: string });
            const msg = m.raw?.message ?? m.message ?? 'unknown';
            console.error('[refund] charge refunded but application-fee refund FAILED:', msg);
            await supabase.from('refunds')
              .update({
                stripe_refund_id: stripeRefund.id,
                status: 'succeeded',
                succeeded_at: new Date().toISOString(),
                failure_reason: `family refunded, but returning the provider's ${marginRefundCents}c margin failed: ${msg}`,
              })
              .eq('id', refundRowId);
            // DO NOT RETURN HERE. The family's money has already moved; that is
            // the fact the database has to record. Returning 502 at this point
            // skipped everything below - registrations.payment_status,
            // status='cancelled', the installment pause - so the family was
            // refunded in Stripe while the roster still showed them paid and
            // enrolled, and the operator was shown a red error. The obvious next
            // move from there is to press Refund again, which is a real double
            // refund on a real card.
            //
            // Jessica hit exactly that on 2026-09-08: two families ($240 and
            // $285) refunded in Stripe, both still 'paid'/'confirmed' here,
            // both stuck behind an error message. The cause was mundane - the
            // platform's Stripe balance was too low to return the application
            // fee - and it must not be able to corrupt the registration record.
            //
            // The margin shortfall is real and is still RECORDED - on the
            // `refunds` row below, and in the platform-side log after the walk.
            // It is not returned to the operator; see the response builder.
            marginShortfalls.push({
              refund_row_id: refundRowId,
              stripe_refund_id: stripeRefund.id,
              application_fee_id: applicationFeeId,
              margin_owed_cents: marginRefundCents,
              reason: msg,
            });
            marginRefundApplied = 0;
            feeAttemptFailed = true;
          }
        }

        const succeededAt = new Date().toISOString();
        const { error: updErr } = await supabase
          .from('refunds')
          .update({
            stripe_refund_id: stripeRefund.id,
            status: 'succeeded',
            succeeded_at: succeededAt,
            platform_fee_refunded_cents: marginRefundApplied,
            fee_return_outcome: feeReturnOutcome({
              owedCents: marginRefundCents,
              applicationFeeId,
              returnedCents: marginRefundApplied,
              failed: feeAttemptFailed,
            }),
          })
          .eq('id', refundRowId);
        if (updErr) {
          console.error('[refund] succeeded but row update failed:', updErr);
        }

        refundsCreated.push({
          refund_row_id: refundRowId,
          stripe_refund_id: stripeRefund.id,
          amount_cents: refundThisPi,
          payment_intent_id: slot.pi,
          status: 'succeeded',
        });
        remaining -= refundThisPi;
      } catch (err) {
        const stripeErr = err as {
          message?: string; type?: string;
          raw?: { message?: string; code?: string; type?: string };
        };
        const errMsg = stripeErr.raw?.message ?? stripeErr.message ?? 'unknown';
        const errCode = stripeErr.raw?.code ?? 'unknown';
        // The HTTP status and Stripe's own type are what decide held-vs-released
        // below, so they are logged: without them a disputed classification
        // cannot be checked after the fact.
        const errStatus = (err as { statusCode?: number })?.statusCode ?? 'none';
        const errRawType = (err as { rawType?: string })?.rawType ?? stripeErr.raw?.type ?? 'none';
        console.error('[refund] stripe.refunds.create failed:', errStatus, errRawType, errCode, errMsg);

        // MARKING THIS 'failed' RELEASES THE MONEY, so only do it when Stripe
        // actually told us the refund did not happen.
        //
        // A connection error or a timeout is NOT that answer - Stripe may well
        // have processed the refund and lost the reply. Marking such a row
        // 'failed' hands the ceiling back, and the operator can then give the
        // same dollars away a second time as a credit. That is a real
        // double-spend, and unlike a second refund (which Stripe itself would
        // refuse on an already-refunded charge) the credit path never contacts
        // Stripe, so nothing catches it.
        //
        // Left 'pending', the row keeps holding its share of the ceiling, and
        // the webhook promotes it to 'succeeded' when Stripe tells us the
        // refund was real. If it never happened, no webhook arrives, the row
        // keeps no stripe_refund_id, and the 7-day UNRESOLVED hold in
        // `registration_available_cents` releases it on its own.
        // THE TEST IS INVERTED ON PURPOSE: definitive is the allowlist, and
        // everything else is ambiguous. Listing the ambiguous cases instead
        // failed OPEN - anything the list missed got marked 'failed', which
        // RELEASES the ceiling, which is the double-spend. Deno's own fetch
        // wording ("connection closed before message completed") matched none
        // of the patterns I had written. isDefinitiveStripeRefusal is true only
        // when Stripe has told us the refund did not happen; if it is not, we
        // do not know, and not knowing must hold the money.
        //
        // READ FROM STRIPE'S OWN TYPE, NEVER `err.type`. This used to compare
        // `err.type` with class names ('StripeInvalidRequestError', ...), but the
        // minified esm.sh stripe build sets `type` to a two-letter name, so every
        // failure counted as unknown. On 2026-12-22 a flat refusal (the connected
        // account's balance could not cover the transfer reversal) was held for
        // 7 days and the retry was blocked. See _shared/declineRetry.ts.
        const ambiguous = !isDefinitiveStripeRefusal(err);

        // THE CREDIT HALF OF AN UNRESOLVED SLICE HAS NO SELF-HEALING ROUTE.
        // `remaining` is only decremented on a confirmed success, so this
        // slice is excluded from `refundedNowCents` below and the proportional
        // credit restore never covers it. If the webhook later promotes this
        // row to 'succeeded', nothing goes back and looks for the credit: the
        // only restore_family_credit_for_registration call in stripe-webhook
        // is in the ACH-bounce branch, and charge.refunded has none. So the
        // family can end up with the cash and permanently short their credit
        // share, with the pending reservation holding the ceiling so a retry
        // is refused. Naming the figure on the row is what makes that
        // recoverable by hand - the operator can return it from the drawer
        // once Stripe settles. Recorded rather than restored here on purpose:
        // we do not know yet whether the cash refund happened, and returning
        // the credit for a refund that did not occur is the double-spend this
        // whole branch exists to avoid.
        // TOLD TO THE OPERATOR, NOT WRITTEN ON THE ROW. My first attempt at
        // this appended the sentence to `failure_reason`, which was wrong
        // twice over: `parents_see_own_refunds` (20260527_refunds_table.sql)
        // grants a parent SELECT on their own refund row with no column
        // restriction, so the family could read a plain-English statement
        // that the business owes them money - and NO operator surface selects
        // that column at all, so the one audience who could act on it would
        // never have seen it. It travels in the response instead, which is
        // already how this function reports a part-finished refund.
        unresolvedCreditCents += (ambiguous && creditOnThisReg > 0 && totalPaid > 0)
          ? Math.round((creditOnThisReg * refundThisPi) / totalPaid)
          : 0;

        const { error: markErr } = await supabase
          .from('refunds')
          .update(
            ambiguous
              ? { failure_reason: `UNRESOLVED ${errCode}: ${errMsg} - left pending; Stripe may have processed this` }
              : { status: 'failed', failure_reason: `${errCode}: ${errMsg}` },
          )
          .eq('id', refundRowId);
        // The old code discarded this error. A failed write here decides
        // whether the money is released or held, so it does not get to be
        // silent - and on the definitive branch a miss leaves the row pending,
        // which is the safe direction but still needs someone to know.
        if (markErr) console.error('[refund] could not record the Stripe failure on the refunds row:', markErr);

        // SAME RULE AS THE TWO SIBLINGS ABOVE, which I stated and then failed to
        // apply to this one: once money has moved we do not return from inside
        // the loop. Returning here with an earlier slot already refunded skips
        // payment_status, the instalment pause, the cancel, the receipt and the
        // enrolment event - a family refunded on their card, still on the
        // roster, still being charged. That is the 2026-09-08 signature, and
        // the drawer would tell them "nothing was charged back" on top of it.
        if (refundsCreated.length === 0) {
          return json({
            error: 'stripe_refund_failed',
            stripe_code: errCode,
            stripe_message: errMsg,
            // The drawer must not promise "nothing was charged back" when we do
            // not actually know that.
            outcome_unknown: ambiguous || undefined,
            credit_not_returned_cents: unresolvedCreditCents || undefined,
          }, 502);
        }
        stripeFailedAfterMoneyMoved = { code: errCode, message: errMsg, unknown: ambiguous };
        break;
      }
    }

    if (remaining > 0) {
      // Shouldn't happen — we pre-checked eligibility. But guard anyway.
      // NOT an inconsistency when a slot deliberately stopped the walk - that is
      // now a designed outcome, and FC004 is the expected result of the race the
      // lock exists to catch, so logging it as a contradiction would cry wolf on
      // the normal partial path.
      if (reserveAbortedCode || stripeFailedAfterMoneyMoved || feeLookupAborted) {
        console.warn(`[refund] stopped partway with ${remaining} cents unrefunded (${reserveAbortedCode ?? (stripeFailedAfterMoneyMoved ? 'stripe_failed' : 'fee_lookup_aborted')})`);
      } else {
        console.error(`[refund] inconsistency: ${remaining} cents remaining after walking all PIs`);
      }
    }

    // ── advance registrations.payment_status ──────────────────────────────
    // ONE RULE, IN THE DATABASE, because this was written twice - here and in
    // stripe-webhook - and both copies spelled it `refunded >= paid` with no
    // credits subtracted. A registration settled by a MIX of refund and credit
    // could therefore never reach 'refunded': $240 paid, $120 credited, $120
    // refunded left nothing refundable and still read 'partial', permanently,
    // implying more was still to come back.
    //
    // Read AFTER the refunds rows were written, so the function sees this
    // call's money without being handed a total to trust. The stale
    // `totalRefunded + (amountCents - remaining)` arithmetic it replaces was
    // built on a figure read before the Stripe round-trip.
    const { data: psData, error: psReadErr } = await supabase
      .rpc('registration_payment_status_after_refund', {
        p_registration_id: registrationId,
        p_paid_cents: totalPaid,
      });
    if (psReadErr) {
      // Non-fatal and loud: the money has moved and the rest of the bookkeeping
      // must still run. A silent miss here is how a refunded family keeps
      // reading as paid.
      console.error('[refund] payment_status rule read failed:', psReadErr);
    }
    const newPaymentStatus = (psData as string | null) ?? reg.payment_status;
    if (newPaymentStatus && newPaymentStatus !== reg.payment_status) {
      const { error: psErr } = await supabase
        .from('registrations')
        .update({ payment_status: newPaymentStatus })
        .eq('id', registrationId);
      if (psErr) {
        console.warn('[refund] payment_status update failed (non-fatal):', psErr);
      }
    }

    // ── give back the CREDIT leg of a part-credit registration ────────────
    // THE SEAM THIS CLOSES, and it is the one that quietly costs a family real
    // money. A $400 class funded by $240 of account credit and $160 on a card
    // only ever showed Stripe $160. totalPaid is read from Stripe, so the
    // ceiling above correctly offers $160 back - and the $240 the family also
    // handed over has, until now, simply evaporated on a refund. Nothing on
    // either side of the ledger remembered it.
    //
    // The cash leg comes back as cash and the credit leg comes back as credit.
    // Keeping them separate is what stops the two ledgers contaminating each
    // other: no cash is invented for money that never reached Stripe, and no
    // credit is invented for money that did.
    //
    // PROPORTIONAL TO THE CASH ACTUALLY REFUNDED. Refund all $160 and all $240
    // comes back; refund half and half does. That keeps a cancellation policy
    // that retains part of the fee working the same way on both legs, instead
    // of handing back a full credit on a half refund.
    //
    // restore_family_credit_for_registration is bounded per credit by what was
    // applied to THIS registration less what has already been returned, so a
    // second refund on the same registration cannot give back more than the
    // family put in, and a retry gives back nothing twice.
    const refundedNowCents = amountCents - remaining;
    if (refundedNowCents > 0 && totalPaid > 0 && creditOnThisReg > 0) {
      // creditOnThisReg is the GROSS applied leg, read once at the top. It must
      // stay gross here: it is the same number the ceiling was lowered by, and
      // the two disagreeing is what short-changed a second refund.
      const share = Math.min(
        creditOnThisReg,
        Math.round((creditOnThisReg * refundedNowCents) / totalPaid),
      );
      // LOUD on failure, not just logged: the cash has already gone back, so
      // the family would be owed credit that nothing has recorded - exactly the
      // silent hole this whole block exists to close.
      const [restored, failed] = await restoreCreditLeg(share, 'returned when this registration was refunded');
      creditRestoredCents = restored;
      if (failed) {
        creditRestoreFailedReason = failed;
        creditRestoreFailedCents = share;
      }
    }

    // ── optionally cancel the registration ────────────────────────────────
    if (cancelRegistration) {
      const nowIso = new Date().toISOString();
      // ONE implementation, shared with the withdraw-only path above. This used
      // to be a second copy that cancelled FIRST and then paused, treating a
      // failed pause as a console.warn - so a refunded family whose pause failed
      // kept being charged on a cancelled registration and the only trace was a
      // log line nobody reads. The helper pauses first and refuses to cancel a
      // registration whose charges it could not stop.
      //
      // DO NOT RETURN on failure here: money has already moved, so the receipt
      // and the bookkeeping below must still run and the operator is told what
      // did not happen.
      const { pauseError, cancelError } =
        await stopChargesAndCancel(supabase, registrationId, nowIso);
      if (pauseError) {
        console.error('[refund] pausing pending installments failed:', pauseError);
        // Surfaced to the operator through the same field as a failed cancel,
        // because the consequence they need to act on is identical: this
        // registration is not fully wound down and its charges may still fire.
        cancelFailedReason =
          `could not stop this registration's future payments (${pauseError}) - the registration was left active on purpose; try again`;
      } else if (cancelError) {
        console.error('[refund] registration cancel failed:', cancelError);
        cancelFailedReason = cancelError;
      }
    }

    // ── intelligence layer (fail-safe; never blocks the refund) ───────────
    // A refund — and especially a withdrawal — is a real churn signal worth
    // capturing. logEnrollmentEvent swallows its own errors.
    const refundedThisCall = refundsCreated.reduce((s, r) => s + r.amount_cents, 0);
    const eventBase = {
      organizationId: reg.organization_id,
      parentId: reg.parent_id,
      studentId: reg.student_id,
      programId: reg.program_id,
      campSessionId: reg.camp_session_id,
      registrationId: registrationId,
    };
    await logEnrollmentEvent(supabase, {
      ...eventBase,
      actionType: ENROLLMENT_ACTIONS.REFUNDED,
      metadata: {
        amount_refunded_cents: refundedThisCall,
        total_refunded_cents: totalRefunded + refundedThisCall,
        total_paid_cents: totalPaid,
        // The STATUS the rule arrived at, rather than this event re-deriving
        // "is it partial" from its own arithmetic - a third spelling of a rule
        // that already had two too many.
        partial: newPaymentStatus === 'partial',
        withdrew: cancelRegistration,
      },
      dedupeKey: `refunded:${refundsCreated.map((r) => r.refund_row_id).join('_')}`,
    });
    if (cancelRegistration) {
      await logEnrollmentEvent(supabase, {
        ...eventBase,
        actionType: ENROLLMENT_ACTIONS.CANCELLED,
        metadata: { via: 'refund', reason },
        // Scoped by `via` - see the withdraw path. A shared key let one of these
        // two events dedupe the other away on the same registration.
        dedupeKey: `cancelled:${registrationId}:refund`,
      });
    }

    // ── tell the family (v4 section 8) ───────────────────────────────────
    // Sent AFTER the money has moved and after the records are settled, so the
    // email can never describe a refund that did not happen. Fail-safe: a
    // bounced receipt must not turn a successful refund into an error, so the
    // outcome is reported in the response rather than thrown.
    // The webhook deliberately does NOT also send for these: it recognises
    // Enrops-initiated refunds by metadata and skips them entirely, so the
    // family gets exactly one receipt.
    // messageId / status / detail come back from sendRefundReceipt so the send
    // can be logged: the id is what lets marketing-resend-webhook attach a
    // delivery verdict, and the status is what makes a permanent failure
    // classify as permanent rather than silently transient.
    let receipt: {
      sent: boolean; reason?: string; messageId?: string | null;
      status?: number; detail?: string; subject?: string; attempted?: boolean;
    } = { sent: false, reason: 'not attempted', attempted: false };
    try {
      const { data: parentRow } = await supabase
        .from('parents')
        .select('email, first_name, last_name')
        .eq('id', reg.parent_id)
        .maybeSingle();
      const parent = parentRow as { email?: string; first_name?: string; last_name?: string } | null;

      if (parent?.email) {
        const brand = await loadOrgBrand(supabase, reg.organization_id);
        const { data: studentRow } = await supabase
          .from('students').select('first_name').eq('id', reg.student_id).maybeSingle();

        let programName: string | null = null;
        if (reg.program_id) {
          const { data: p } = await supabase
            .from('programs').select('curriculum').eq('id', reg.program_id).maybeSingle();
          programName = (p as { curriculum?: string } | null)?.curriculum ?? null;
        } else if (reg.camp_session_id) {
          const { data: c } = await supabase
            .from('camp_sessions').select('curriculum_name').eq('id', reg.camp_session_id).maybeSingle();
          programName = (c as { curriculum_name?: string } | null)?.curriculum_name ?? null;
        }

        // The enrops fee the FAMILY paid is the gap between what the card was
        // charged and the base price. Derived this way it is correct on both
        // charge models: on direct the fee IS the application fee, but on a
        // destination charge the application fee also carries the Stripe-fee
        // uplift, which the family never paid and must never be told about.
        // Null when it cannot be derived, which makes the receipt stay silent
        // about the fee rather than guess.
        const baseTotal = paidInstallments.length > 0
          ? paidInstallments.reduce((s, i) => s + (i.amount_cents || 0), 0)
          : (reg.amount_cents ?? 0);
        const familyFeeOnCharge = totalPaid > baseTotal ? totalPaid - baseTotal : null;

        receipt = await sendRefundReceipt({
          to: parent.email,
          from: formatFromAddress(brand),
          replyTo: brand.reply_to,
          resendApiKey: RESEND_API_KEY,
          isAllowed: isEmailAllowed,
          origin: 'enrops',
          parentName: `${parent.first_name ?? ''} ${parent.last_name ?? ''}`.trim(),
          childName: (studentRow as { first_name?: string } | null)?.first_name ?? null,
          programName,
          orgName: brand.org_name,
          refundedCents: refundedThisCall,
          chargedCents: totalPaid,
          familyFeeCents: familyFeeOnCharge,
          // THE OUTCOME, NOT THE INTENT. `withdrawn` drives a sentence the
          // FAMILY reads about whether their child is still in the class, so it
          // has to describe what actually happened. Before the cancel failure
          // stopped returning early this could not diverge - the function bailed
          // before the receipt. Now it can: the withdrawal write can fail while
          // the refund succeeds, and passing the operator's intent here would
          // tell a parent their child's place was given up while the
          // registration is still 'confirmed' and they are still on the roster.
          // Null, not false: we did not keep the spot either, and claiming
          // either way would be a guess. Null makes the receipt say nothing
          // about the spot, which is the only honest option.
          withdrawn: cancelRegistration ? (cancelFailedReason ? null : true) : false,
          accentColor: brand.accent_color,
        });
        if (!receipt.sent) {
          console.warn(`[refund] receipt not sent to ${parent.email}: ${receipt.reason}`);
        }
        // Record it. "Nothing records that the receipt was sent at all, so 'was
        // this family told?' cannot be answered from the database" has been on
        // the board since the first real prod refund; this is that gap.
        //
        // context_key reuses the dedupe shape this function already uses for the
        // same event (see the `refunded:` key below) rather than inventing a
        // second one: a Stripe retry of this call produces the same refund rows
        // and so the same key, while a genuinely separate partial refund produces
        // different ids and correctly gets its own receipt row.
        // Only log a send we actually ATTEMPTED. The three suppressions inside
        // sendRefundReceipt (no recipient, staging allowlist, no API key) are
        // decisions, not failures, and DeliveryIssuesPanel says in writing that
        // "intentional skips never appear here - only genuine failures". Logging
        // one as failed would put a receipt we chose not to send into the
        // operator's "families who didn't get an email" list.
        if (receipt.attempted) await logTransactionalSend(supabase, {
          organizationId: reg.organization_id,
          source: 'refund_receipt',
          // The subject the family actually saw ("Your $X refund from <org>"),
          // handed back by sendRefundReceipt so the log and the inbox cannot
          // disagree about what was said.
          subject: receipt.subject ?? null,
          // The `none:<reg>` fallback is load-bearing even though it looks like
          // belt-and-braces. With no refund rows the key would be the CONSTANT
          // string "refunded:", and the dedupe index is
          // (organization_id, source, context_key) — so two such receipts in one
          // org would collide and the second would silently overwrite the first's
          // record. The nothing_paid gate at :365 makes that unreachable today;
          // it is one changed early-return away from being reachable, and the
          // failure mode is a lost receipt record on the money path.
          contextKey: refundsCreated.length
            ? `refunded:${refundsCreated.map((r) => r.refund_row_id).join('_')}`
            : `refunded:none:${reg.id}`,
          email: parent.email,
          parentId: reg.parent_id ?? null,
          send: receipt.sent
            ? { ok: true, id: receipt.messageId ?? null }
            : { ok: false, error: formatSendError(receipt.status, receipt.detail ?? receipt.reason) },
        });
      } else {
        receipt = { sent: false, reason: 'no parent email on file' };
      }
    } catch (receiptErr) {
      console.error('[refund] receipt failed (refund itself is fine):', receiptErr);
      receipt = { sent: false, reason: (receiptErr as Error).message };
    }

    // PLATFORM-SIDE record of margin we could not return. This is the half of
    // the 2026-09-08 change that faces US rather than the operator: the popup
    // that told Jeff about the platform's balance is gone, and without this the
    // only way to find a shortfall is to know to go looking in the `refunds`
    // table. console.error puts it in the function logs, which enrops can read
    // and an operator cannot, so the audience is right in a way the response
    // never was.
    //
    // The log stays even though the alert below now exists: it costs nothing,
    // it survives an email that never sends, and it is the only record if the
    // recipient is misconfigured.
    if (marginShortfalls.length > 0) {
      const owed = marginShortfalls.reduce((n, m) => n + m.margin_owed_cents, 0);
      console.error(
        `[refund] MARGIN NOT RETURNED: ${owed}c owed to org ${reg.organization_id} ` +
          `across ${marginShortfalls.length} refund(s). Needs a manual application-fee ` +
          `refund in Stripe once the platform balance covers it. ` +
          marginShortfalls
            .map((m) => `${m.application_fee_id}=${m.margin_owed_cents}c (${m.reason})`)
            .join('; '),
      );

      // AND NOW SOMEBODY IS ACTUALLY TOLD. Grouped by refund row because that
      // is the alert's throttle key: a refund that failed on two instalment
      // slots is two debts against two Stripe fee objects and must not collapse
      // into one email that names only the first.
      //
      // Awaited but never allowed to throw - alertMarginShortfall swallows its
      // own errors. The family already has their money.
      const byRow = new Map<string, typeof marginShortfalls>();
      for (const m of marginShortfalls) {
        const list = byRow.get(m.refund_row_id) ?? [];
        list.push(m);
        byRow.set(m.refund_row_id, list);
      }
      for (const [rowId, group] of byRow) {
        await alertMarginShortfall(supabase, {
          refundRowId: rowId,
          organizationId: reg.organization_id,
          registrationId: reg.id,
          items: group.map((m) => ({
            applicationFeeId: m.application_fee_id,
            owedCents: m.margin_owed_cents,
            reason: m.reason,
          })),
          resendApiKey: RESEND_API_KEY,
          siteUrl: PUBLIC_SITE_URL,
          isAllowed: isEmailAllowed,
        });
      }
    }

    // v4 section 8 items 3-4, the review ask and the referral ask, USED TO FIRE
    // HERE. Removed 2026-07-31 on Arielle's review of the build: a refund is the
    // wrong moment to ask an operator for a review or a referral, and the pitch
    // rested on "we gave our fee back too", which only lands with an operator
    // who was burned by that exact thing elsewhere. The section 4 flag alert
    // below is a different mechanism and stays.

    // v4 section 4: tell the platform team when this operator crosses the
    // refund-rate threshold. Internal only, once per operator per month, and
    // like the ask above it can never affect the refund.
    await maybeAlertOperatorFlagged(supabase, {
      organizationId: reg.organization_id,
      resendApiKey: RESEND_API_KEY,
      siteUrl: PUBLIC_SITE_URL,
      isAllowed: isEmailAllowed,
    });

    return json({
      success: true,
      refunds: refundsCreated,
      // TWO FIGURES, EACH NAMED FOR WHAT IT IS. `total_refunded_cents` used to
      // carry this call's amount here while carrying the registration's
      // lifetime total on the preview - one field, two meanings, and the
      // partial-refund copy read it as a lifetime figure and told the operator
      // a number that was short by every earlier refund.
      refunded_this_call_cents: refundedThisCall,
      total_refunded_cents: totalRefunded + refundedThisCall,
      cancelled: cancelRegistration,
      // Surfaced so the drawer can say "refunded, but we could not email them"
      // instead of implying the family was told.
      receipt_sent: receipt.sent,
      receipt_reason: receipt.sent ? undefined : receipt.reason,
      // THE MARGIN SHORTFALL IS DELIBERATELY NOT IN THIS RESPONSE.
      //
      // It was, and the drawer showed it. On 2026-09-08 Jeff read it: that
      // enrops was short of funds, an internal Stripe fee id, and an instruction
      // to watch a balance he has no access to. All true, none of it his. An
      // operator CANNOT refund an application fee - only the platform can - so
      // it named a task and handed it to the one person unable to do it, while
      // disclosing the platform's cash position to a customer.
      //
      // Not merely hidden in the UI: removed from the payload, because a browser
      // response an operator can open in devtools is not a private channel.
      //
      // WHERE IT LIVES INSTEAD, and this is the part that must not rot: the
      // shortfall is already written to the `refunds` row above -
      // `platform_fee_refunded_cents` (0 when the return failed) and
      // `failure_reason` (Stripe's own wording, carrying the amount). That row
      // is the durable record and it is unchanged by this. Outstanding margin is
      // therefore queryable, which is how the 2026-09-08 total was found.
      //
      // WHAT IS STILL MISSING, named rather than quietly dropped: nothing
      // ALERTS enrops. Until that exists, an operator refunding into a low
      // balance produces a debt only a query will surface. That is a platform
      // alert to enrops - the `refund_watch_alerts` pattern in
      // _shared/operatorFlagAlert.ts is the sibling to copy - and it is the
      // follow-up to this change, not part of it.
      // The two other "money moved but a later step did not" cases, reported the
      // same way rather than as failures of the refund itself.
      cancel_failed: cancelFailedReason ?? undefined,
      // The credit half of this refund. Present only when there was one, so an
      // all-cash refund's response is byte-identical to what it was before.
      credit_restored_cents: creditRestoredCents > 0 ? creditRestoredCents : undefined,
      credit_restore_failed: creditRestoreFailedReason ?? undefined,
      credit_restore_failed_cents: creditRestoreFailedCents > 0 ? creditRestoreFailedCents : undefined,
      fee_lookup_aborted: feeLookupAborted || undefined,
      // The refund stopped partway because a later slot could not be reserved.
      // Reported on a SUCCESSFUL response on purpose: money did move, and the
      // withdrawal and instalment pause did run, so calling the whole thing a
      // failure would send the operator back to press Refund on a charge that
      // has already been partly returned.
      reserve_aborted: reserveAbortedCode ?? undefined,
      // Stripe refused, or never answered, on a later slot. Reported on a
      // successful response for the same reason as reserve_aborted: money did
      // move and the seat was handled, so calling the whole call a failure
      // sends the operator back to refund a charge that is already part-done.
      // Flat, not nested: the parity ratchet reads top-level keys out of this
      // literal, and a nested object hides its contents from the one guard that
      // exists to notice new warnings.
      stripe_aborted: stripeFailedAfterMoneyMoved?.message ?? undefined,
      // Account credit on a slice Stripe never confirmed, which the
      // proportional restore below could not cover and which nothing heals
      // later. Flat and top-level for the same reason as stripe_aborted: the
      // parity ratchet reads these keys, and this is a warning the operator
      // has to act on - it is the family's own money, still with the business.
      credit_not_returned_cents: unresolvedCreditCents || undefined,
      stripe_aborted_unknown: stripeFailedAfterMoneyMoved?.unknown || undefined,
    });
  } catch (err) {
    console.error('[refund] fatal:', err);
    return json({ error: 'internal_error' }, 500);
  }
});
