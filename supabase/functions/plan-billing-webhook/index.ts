// plan-billing-webhook - Stripe telling us about Pro subscriptions.
//
// Its own endpoint and signing secret (PLAN_BILLING_WEBHOOK_SECRET), separate from
// stripe-webhook, so nothing here can affect a family's payment. Events:
//   checkout.session.completed, customer.subscription.created / updated / deleted,
//   invoice.payment_failed
// Any failure returns 500 so Stripe delivers the event again.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import type Stripe from 'https://esm.sh/stripe@14.14.0?target=deno';
import { eventTarget } from '../_shared/planBilling.ts';
import { sendPlanNotice, stripeClient, syncSubscription } from '../_shared/planBillingServer.ts';

serve(async (req) => {
  const secret = Deno.env.get('PLAN_BILLING_WEBHOOK_SECRET');
  const signature = req.headers.get('stripe-signature');
  if (!secret) { console.error('[plan-billing-webhook] PLAN_BILLING_WEBHOOK_SECRET is not set'); return new Response('not configured', { status: 500 }); }
  if (!signature) return new Response('Missing signature', { status: 400 });

  const stripe = stripeClient();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(await req.text(), signature, secret);
  } catch (e) {
    console.error('[plan-billing-webhook] bad signature:', (e as Error).message);
    return new Response('Invalid signature', { status: 400 });
  }

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  try {
    const { subId, failedInvoice } = eventTarget(event);
    if (!subId) return new Response('ok', { status: 200 });

    const r = await syncSubscription(admin, stripe, subId);
    // One email per unpaid invoice, however many times the card is retried, and
    // only while it is still unpaid.
    if (failedInvoice && r.orgId && !r.ignored && r.status === 'past_due') {
      const n = await sendPlanNotice(admin, r.orgId, 'payment_failed', failedInvoice, {});
      // Nothing else sends this one, so let Stripe deliver the event again.
      if (n.status === 'released') throw new Error(`payment_failed email not sent: ${n.reason}`);
    }
    return new Response('ok', { status: 200 });
  } catch (e) {
    console.error(`[plan-billing-webhook] ${event.type} ${event.id} failed:`, (e as Error).message);
    return new Response('retry', { status: 500 });
  }
});
