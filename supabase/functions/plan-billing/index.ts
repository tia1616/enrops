// plan-billing - what an owner or admin can do from the Plan page.
//
//   POST { organization_id, action }
//     checkout     { interval: 'month' | 'year' }  -> { url } Stripe's hosted checkout
//     portal                                       -> { url } Stripe's hosted billing page
//     choose_free                                  -> trial ends now, no charge
//     sync                                         -> re-read Stripe after checkout
//
// Card details are only ever typed on Stripe's own pages. The price comes from
// platform_settings, never from the request.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { assertRole, getCaller } from '../_shared/assertRole.ts';
import { corsHeaders, json } from '../_shared/instructor.ts';
import { checkoutParams, newestSession, parseInterval, planUrl, priceFor } from '../_shared/planBilling.ts';
import { loadPlanSettings, SITE_URL, stripeClient, syncCustomer } from '../_shared/planBillingServer.ts';

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    const who = await getCaller(req, admin);
    if ('error' in who) return who.error;
    const body = await req.json().catch(() => ({}));
    const orgId = typeof body?.organization_id === 'string' ? body.organization_id : '';
    if (!/^[0-9a-f-]{36}$/i.test(orgId)) return json({ error: 'organization_id required' }, 400);
    const role = await assertRole(admin, who.caller.authUserId, orgId, 'admin');
    if ('error' in role) return role.error;

    const [{ data: org, error: orgErr }, { data: billing, error: billErr }] = await Promise.all([
      admin.from('organizations').select('name, platform_plan, instructor_pay_model, status, is_internal').eq('id', orgId).maybeSingle(),
      admin.from('organization_plan_billing').select('*').eq('organization_id', orgId).maybeSingle(),
    ]);
    if (orgErr || billErr || !org) return json({ error: 'lookup_failed' }, 500);
    const stripe = stripeClient();

    if (body.action === 'portal') {
      if (!billing?.stripe_customer_id) return json({ error: 'no_billing_yet' }, 409);
      const s = await stripe.billingPortal.sessions.create({
        customer: billing.stripe_customer_id, return_url: planUrl(SITE_URL, orgId, 'billing'),
      });
      return json({ url: s.url }, 200);
    }

    // Stripe's answer, not our row: our copy can be a few seconds behind a payment
    // made in another tab, or missing it altogether if an event was lost.
    const now = () => billing?.stripe_customer_id
      ? syncCustomer(admin, stripe, billing.stripe_customer_id, billing.stripe_subscription_id) : Promise.resolve(null);

    if (body.action === 'sync') return json({ plan: (await now())?.planAfter ?? org.platform_plan }, 200);

    // Everything below starts or ends a plan, so the business must be one that is
    // offered the choice. Same rule as plan_summary().
    const settings = await loadPlanSettings(admin);
    if (!settings.enabled || org.instructor_pay_model !== 'enrops_platform'
        || org.status !== 'active' || org.is_internal || ['founding', 'enterprise'].includes(org.platform_plan)) {
      return json({ error: 'plan_not_self_serve' }, 409);
    }

    if (body.action === 'choose_free') {
      const plan = (await now())?.planAfter ?? org.platform_plan;
      const { data: moved, error } = await admin.rpc('end_trial_on_free', { p_org: orgId, p_by: who.caller.authUserId });
      if (error) throw new Error(`end_trial_on_free failed: ${error.message}`);
      // Already Free (a double click) is a success. Already Pro is not: that ends on
      // Stripe's billing page, so the paid time is honoured.
      if (!moved && plan === 'pro') return json({ error: 'on_pro' }, 409);
      return json({ plan: 'free' }, 200);
    }

    if (body.action === 'checkout') {
      const interval = parseInterval(body.interval);
      if (!interval) return json({ error: 'interval must be month or year' }, 400);
      let customer = billing?.stripe_customer_id ?? null;
      if (customer) {
        if ((await now())?.live) return json({ error: 'already_subscribed' }, 409);
      } else {
        const c = await stripe.customers.create(
          { name: org.name, email: who.caller.email ?? undefined, metadata: { organization_id: orgId } },
          { idempotencyKey: `plan-customer:${orgId}:${who.caller.authUserId}` },
        );
        const { error } = await admin.from('organization_plan_billing')
          .upsert({ organization_id: orgId }, { onConflict: 'organization_id', ignoreDuplicates: true });
        if (error) throw new Error(`billing row failed: ${error.message}`);
        // First writer wins, so two admins clicking together share one customer.
        const { error: setErr } = await admin.from('organization_plan_billing')
          .update({ stripe_customer_id: c.id }).eq('organization_id', orgId).is('stripe_customer_id', null);
        if (setErr) throw new Error(`customer save failed: ${setErr.message}`);
        const { data: saved, error: readErr } = await admin.from('organization_plan_billing')
          .select('stripe_customer_id').eq('organization_id', orgId).single();
        if (readErr || !saved?.stripe_customer_id) throw new Error('customer read-back failed');
        customer = saved.stripe_customer_id as string;
      }
      const session = await stripe.checkout.sessions.create(
        checkoutParams({ orgId, customer, interval, cents: priceFor(settings, interval), siteUrl: SITE_URL }),
      );
      // One payable checkout at a time. Done AFTER creating ours, so of two admins
      // clicking together at least one sees both, and every caller keeps the same one.
      const list = await stripe.checkout.sessions.list({ customer, limit: 20 });
      const open = (list.data as Array<{ id: string; status: string | null; created: number }>).filter((s) => s.status === 'open');
      const keep = newestSession(open);
      /** Close a checkout. True if it can no longer be closed because it was paid. */
      const closeOrPaid = async (id: string): Promise<boolean> => {
        try {
          await stripe.checkout.sessions.expire(id);
          return false;
        } catch (e) {
          const { status } = await stripe.checkout.sessions.retrieve(id);
          if (status === 'open') throw e;
          return status === 'complete'; // otherwise the other caller closed it first
        }
      };
      let paid = false;
      for (const s of open.filter((s) => s.id !== keep)) paid = await closeOrPaid(s.id) || paid;
      // And once more for a payment that finished after the first look: with every
      // other checkout closed, nothing can be paid from here on except ours.
      if (paid || (await syncCustomer(admin, stripe, customer, billing?.stripe_subscription_id ?? null))?.live) {
        await closeOrPaid(session.id);
        return json({ error: 'already_subscribed' }, 409);
      }
      if (keep !== session.id) return json({ error: 'checkout_elsewhere' }, 409);
      return json({ url: session.url }, 200);
    }

    return json({ error: 'unknown_action' }, 400);
  } catch (e) {
    console.error('[plan-billing]', (e as Error).message);
    return json({ error: 'billing_unavailable' }, 500);
  }
});
