// planBillingServer - the plan-billing steps that talk to Stripe, the database and
// Resend, shared by the three plan-billing functions so each rule exists once.

import Stripe from 'https://esm.sh/stripe@14.14.0?target=deno';
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { loadOrgBrand, formatFromAddress } from './orgBrand.ts';
import { fetchWithRateLimitRetry, SINGLE_EMAIL_RETRY } from './resendRateLimit.ts';
import { isEmailAllowed } from './emailGuard.ts';
import { deliver, type DeliverResult } from './claimThenSend.ts';
import { currentSubscription, type NoticeFacts, type NoticeKind, readSubscription, renderPlanEmail } from './planBilling.ts';

export const SITE_URL = (Deno.env.get('PUBLIC_SITE_URL') ?? 'https://enrops.com').replace(/\/+$/, '');

export function stripeClient(): Stripe {
  return new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!, {
    apiVersion: '2023-10-16',
    httpClient: Stripe.createFetchHttpClient(),
  });
}

export interface PlanSettings {
  enabled: boolean; choose_at: number; heads_up_at: number; days_to_choose: number;
  pro_monthly_cents: number; pro_yearly_cents: number;
}

export async function loadPlanSettings(admin: SupabaseClient): Promise<PlanSettings> {
  const { data, error } = await admin.from('platform_settings').select('value').eq('key', 'plan_choice').maybeSingle();
  if (error || !data?.value) throw new Error(`plan_choice settings unavailable: ${error?.message ?? 'no row'}`);
  return data.value as PlanSettings;
}

/**
 * Email one notice to a business's owners and admins, at most once per (kind, ref).
 * Sent as enrops, because enrops is the one billing them.
 */
export async function sendPlanNotice(
  admin: SupabaseClient, orgId: string, kind: NoticeKind, ref: string,
  facts: Omit<NoticeFacts, 'businessName' | 'orgId' | 'siteUrl'>,
): Promise<DeliverResult> {
  let claimedId: string | null = null;
  return await deliver<NoticeKind>([kind], {
    claim: async (items) => {
      const { data, error } = await admin.from('organization_plan_notices')
        .upsert({ organization_id: orgId, kind, ref }, { onConflict: 'organization_id,kind,ref', ignoreDuplicates: true })
        .select('id');
      if (error) throw new Error(`plan notice claim failed: ${error.message}`);
      claimedId = (data as Array<{ id: string }> | null)?.[0]?.id ?? null;
      if (!claimedId) {
        // A claim that reached nobody and is over an hour old belongs to a run that
        // died before sending. Take it over, once, or the email is lost for good.
        const { data: stale, error: sErr } = await admin.from('organization_plan_notices')
          .update({ created_at: new Date().toISOString() })
          .eq('organization_id', orgId).eq('kind', kind).eq('ref', ref).eq('recipients', 0)
          .lt('created_at', new Date(Date.now() - 3_600_000).toISOString()).select('id');
        if (sErr) throw new Error(`plan notice re-claim failed: ${sErr.message}`);
        claimedId = (stale as Array<{ id: string }> | null)?.[0]?.id ?? null;
      }
      return claimedId ? items : [];
    },
    send: async () => {
      const [{ data: org, error: orgErr }, { data: members, error: memErr }] = await Promise.all([
        admin.from('organizations').select('name').eq('id', orgId).maybeSingle(),
        admin.from('org_members').select('email').eq('organization_id', orgId)
          .in('role', ['owner', 'admin']).not('accepted_at', 'is', null),
      ]);
      if (orgErr || !org) throw new Error(`business read failed: ${orgErr?.message ?? 'not found'}`);
      if (memErr) throw new Error(`member read failed: ${memErr.message}`);
      const to = [...new Set((members ?? []).map((m: { email: string | null }) => m.email?.trim().toLowerCase())
        .filter((e): e is string => !!e && e.includes('@')))].filter(isEmailAllowed);
      const brand = await loadOrgBrand(admin, null);
      const mail = renderPlanEmail(kind, { ...facts, businessName: org.name, orgId, siteUrl: SITE_URL });
      let sent = 0;
      for (const email of to) {
        try {
          const { res } = await fetchWithRateLimitRetry(() => fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${Deno.env.get('RESEND_API_KEY')}` },
            body: JSON.stringify({
              from: formatFromAddress(brand), to: email, reply_to: brand.reply_to, ...mail,
              tags: [{ name: 'type', value: 'plan_notice' }],
            }),
          }), SINGLE_EMAIL_RETRY);
          if (res.ok) sent += 1;
          else console.error(`[plan-billing] ${kind} email failed for ${orgId}: ${res.status} ${(await res.text()).slice(0, 200)}`);
        } catch (e) {
          console.error(`[plan-billing] ${kind} email threw for ${orgId}:`, (e as Error).message);
        }
      }
      return sent;
    },
    confirm: async (_i, sent) => {
      const { error } = await admin.from('organization_plan_notices').update({ recipients: sent }).eq('id', claimedId!);
      if (error) console.error(`[plan-billing] could not record recipients for ${kind} ${orgId}: ${error.message}`);
    },
    release: async () => {
      const { error } = await admin.from('organization_plan_notices').delete().eq('id', claimedId!);
      if (error) console.error(`[plan-billing] RELEASE FAILED, ${kind} for ${orgId} will not retry: ${error.message}`);
    },
  });
}

export interface SyncResult { orgId: string | null; status: string; planBefore?: string; planAfter?: string; ignored?: boolean }

/**
 * Re-read one subscription from Stripe and apply it. The event body is never
 * trusted for state: events arrive late, twice and out of order.
 */
export async function syncSubscription(admin: SupabaseClient, stripe: Stripe, subscriptionId: string): Promise<SyncResult> {
  const f = readSubscription(await stripe.subscriptions.retrieve(subscriptionId));
  if (!f.orgId) return { orgId: null, status: f.status };
  // A first payment that has not gone through yet is not a plan. Nothing to record.
  if (f.status === 'incomplete' || f.status === 'incomplete_expired') return { orgId: f.orgId, status: f.status };
  const { data, error } = await admin.rpc('apply_plan_subscription', {
    p_org: f.orgId, p_customer: f.customer, p_subscription: f.subscription, p_status: f.status,
    p_interval: f.interval, p_amount_cents: f.amountCents, p_period_end: f.periodEnd,
    p_ends_at_period_end: f.endsAtPeriodEnd,
  });
  if (error) throw new Error(`apply_plan_subscription failed: ${error.message}`);
  const row = (data as Array<{ plan_before: string; plan_after: string; ignored: boolean }>)[0];
  // Keyed on the subscription, and asked on every sync rather than only on the
  // change, so a send that failed the first time is retried by the nightly run.
  if (!row.ignored && row.plan_after === 'free') {
    await sendPlanNotice(admin, f.orgId, 'pro_ended', f.subscription, {});
  }
  return { orgId: f.orgId, status: f.status, planBefore: row.plan_before, planAfter: row.plan_after, ignored: row.ignored };
}

export interface CustomerSync extends SyncResult { subscription: string; live: number }

/**
 * What this business has right now, asked of Stripe by CUSTOMER. Our row may not know
 * the subscription yet (a lost event), or may still name an old one, so the row is
 * never enough to decide someone has not paid. Null when they never subscribed.
 */
export async function syncCustomer(
  admin: SupabaseClient, stripe: Stripe, customer: string, knownId: string | null,
): Promise<CustomerSync | null> {
  const list = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 });
  // 'unpaid' is one way Stripe can stop retrying a card: Pro is off, but the
  // subscription lives on and could bill again beside a new one. End it.
  for (const s of list.data) {
    if (s.status === 'unpaid' && readSubscription(s).orgId) await stripe.subscriptions.cancel(s.id);
  }
  const { id, live } = currentSubscription(list.data, knownId);
  if (live > 1) console.error(`[plan-billing] PAYING TWICE: ${customer} has ${live} live Pro subscriptions`);
  return id ? { ...(await syncSubscription(admin, stripe, id)), subscription: id, live } : null;
}
