// plan-billing-cron - once a day: re-check every paying business with Stripe in case an
// event never arrived, then send each trial business the plan email it is due and move
// those whose time ran out to Free.
//
// What is due is decided in the database (plan_choice_due, 20270101a). A business is
// never moved to Free unless its "choose" email went out: the deadline does not exist
// until then.
//
// AUTH: X-Cron-Secret, fails closed. Test mode { organization_id, today } runs one
// business as if it were that day, and is refused unless the staging email guard is on.

import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0';
import { hasCronSecret } from '../_shared/assertRole.ts';
import { emailGuardActive } from '../_shared/emailGuard.ts';
import { json } from '../_shared/instructor.ts';
import type { NoticeKind } from '../_shared/planBilling.ts';
import { loadPlanSettings, sendPlanNotice, stripeClient, syncCustomer, syncSubscription } from '../_shared/planBillingServer.ts';

/** Longer than any Stripe retry schedule we would pick, so Stripe normally gets there first. */
const UNPAID_DAYS = 30;

interface Due { organization_id: string; kind: string; paid_count: number; opens_on: string | null; deadline: string; clock_started: boolean }

serve(async (req) => {
  if (!hasCronSecret(req)) return json({ error: 'unauthorized' }, 401);
  const body = await req.json().catch(() => ({}));
  const onlyOrg = typeof body?.organization_id === 'string' ? body.organization_id : null;
  const today = typeof body?.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today) ? body.today : null;
  if (today && (!onlyOrg || !emailGuardActive())) return json({ error: 'today is for staging tests of one business' }, 400);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const done: unknown[] = [];
  const errors: unknown[] = [];

  try {
    // Stripe first, so a payment whose event was lost is found before anyone is
    // told they did not pick, or moved to Free while being billed.
    const unsure = new Set<string>();
    let s = admin.from('organization_plan_billing')
      .select('organization_id, stripe_customer_id, stripe_subscription_id, past_due_since')
      .not('stripe_customer_id', 'is', null);
    if (onlyOrg) s = s.eq('organization_id', onlyOrg);
    const { data: customers, error: sErr } = await s;
    if (sErr) throw new Error(`customer read failed: ${sErr.message}`);
    const stripe = stripeClient();
    for (const b of (customers ?? []) as Array<{ organization_id: string; stripe_customer_id: string; stripe_subscription_id: string | null; past_due_since: string | null }>) {
      try {
        const r = await syncCustomer(admin, stripe, b.stripe_customer_id, b.stripe_subscription_id);
        if (!r) continue;
        if (r.live > 1) errors.push({ org: b.organization_id, kind: 'paying twice', live: r.live });
        let after = r.planAfter;
        // Stripe normally ends an unpaid subscription when its retries run out. That
        // is a dashboard setting, so this makes sure "then you move to Free" is true
        // whatever it says. Checked after the fresh read: a card fixed today stays Pro.
        if (r.status === 'past_due' && b.past_due_since
            && Date.now() - Date.parse(b.past_due_since) > UNPAID_DAYS * 86_400_000) {
          await stripe.subscriptions.cancel(r.subscription);
          after = (await syncSubscription(admin, stripe, r.subscription)).planAfter;
        }
        if (r.planBefore !== after) done.push({ org: b.organization_id, kind: 'subscription corrected', from: r.planBefore, to: after });
      } catch (e) {
        unsure.add(b.organization_id);
        errors.push({ org: b.organization_id, kind: 'subscription', error: (e as Error).message });
      }
    }

    const settings = await loadPlanSettings(admin);
    const { data, error } = await admin.rpc('plan_choice_due', { p_org: onlyOrg, p_today: today });
    if (error) throw new Error(`plan_choice_due failed: ${error.message}`);

    for (const d of (data ?? []) as Due[]) {
      if (unsure.has(d.organization_id)) continue; // Stripe did not answer: tomorrow
      try {
        const facts = {
          paidCount: d.paid_count, chooseAt: settings.choose_at, daysToChoose: settings.days_to_choose,
          opensOn: d.opens_on, deadline: d.deadline, prices: settings,
        };
        if (d.kind === 'overdue') {
          const { data: moved, error: e } = await admin.rpc('end_trial_on_free', { p_org: d.organization_id, p_by: null, p_today: today });
          if (e) throw new Error(`end_trial_on_free failed: ${e.message}`);
          done.push({ org: d.organization_id, kind: 'moved_to_free', moved });
          continue;
        }
        const r = await sendPlanNotice(admin, d.organization_id, d.kind as NoticeKind, '', facts);
        // 'already_claimed' with no clock means an earlier run sent it and died
        // before starting the clock, so start it now.
        if (d.kind === 'choose' && !d.clock_started && r.status !== 'released') {
          const { error: e } = await admin.rpc('start_plan_choice_clock', { p_org: d.organization_id, p_today: today });
          if (e) throw new Error(`start_plan_choice_clock failed: ${e.message}`);
        }
        if (r.status === 'released') errors.push({ org: d.organization_id, kind: d.kind, reason: r.reason });
        done.push({ org: d.organization_id, kind: d.kind, ...r });
      } catch (e) {
        errors.push({ org: d.organization_id, kind: d.kind, error: (e as Error).message });
      }
    }

    // Anyone moved to Free because time ran out is owed the email saying so. Asked
    // from the stored state, so one that failed yesterday goes out today.
    let q = admin.from('organization_plan_billing')
      .select('organization_id, organizations!inner(platform_plan)')
      .not('choice_deadline', 'is', null).is('chosen_by', null).not('chosen_at', 'is', null)
      .is('stripe_subscription_id', null).eq('organizations.platform_plan', 'free');
    if (onlyOrg) q = q.eq('organization_id', onlyOrg);
    const { data: moved, error: mErr } = await q;
    if (mErr) throw new Error(`moved read failed: ${mErr.message}`);
    for (const m of (moved ?? []) as Array<{ organization_id: string }>) {
      try {
        const r = await sendPlanNotice(admin, m.organization_id, 'moved_to_free', '', { prices: settings });
        if (r.status !== 'already_claimed') done.push({ org: m.organization_id, kind: 'moved_to_free email', ...r });
      } catch (e) {
        errors.push({ org: m.organization_id, kind: 'moved_to_free email', error: (e as Error).message });
      }
    }

  } catch (e) {
    errors.push({ error: (e as Error).message });
  }
  if (errors.length) console.error('[plan-billing-cron] errors', JSON.stringify(errors));
  return json({ ok: errors.length === 0, done, errors }, errors.length ? 500 : 200);
});
