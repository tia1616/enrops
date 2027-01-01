// planBilling - the parts of the Pro subscription that do not need a network:
// what to ask Stripe Checkout for, how to read a subscription, and the emails.
// Used by plan-billing (the business's own clicks), plan-billing-webhook (Stripe)
// and plan-billing-cron (nightly). The rules live in 20270101a.
//
// NO EM DASHES in copy.

import { esc } from './escapeHtml.ts';

export const PLAN_KIND = 'enrops_plan';

export type Interval = 'month' | 'year';

export interface PlanPrices { pro_monthly_cents: number; pro_yearly_cents: number }

export function parseInterval(v: unknown): Interval | null {
  return v === 'month' || v === 'year' ? v : null;
}

/** The price for an interval. Throws on a missing or zero price: never sell Pro for $0. */
export function priceFor(prices: PlanPrices, interval: Interval): number {
  const cents = interval === 'year' ? prices.pro_yearly_cents : prices.pro_monthly_cents;
  if (!Number.isInteger(cents) || cents <= 0) throw new Error(`no Pro price set for ${interval}`);
  return cents;
}

export function checkoutParams(a: {
  orgId: string; customer: string; interval: Interval; cents: number; siteUrl: string;
}) {
  const metadata = { kind: PLAN_KIND, organization_id: a.orgId };
  return {
    mode: 'subscription' as const,
    customer: a.customer,
    line_items: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: a.cents,
        recurring: { interval: a.interval },
        product_data: { name: 'enrops Pro' },
      },
    }],
    metadata,
    subscription_data: { metadata },
    // Cards only: a bank debit takes days to clear, and Pro turns on right away.
    payment_method_types: ['card' as const],
    success_url: planUrl(a.siteUrl, a.orgId, 'checkout'),
    cancel_url: planUrl(a.siteUrl, a.orgId),
  };
}

/** The one checkout to keep. Ties go to the id, so two callers always agree. */
export function newestSession(open: Array<{ id: string; created: number }>): string | null {
  return [...open].sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1))[0]?.id ?? null;
}

/** True while the business should have Pro. Mirrors apply_plan_subscription. */
export function subscriptionIsOn(status: string | null | undefined): boolean {
  return status === 'active' || status === 'trialing' || status === 'past_due';
}

/**
 * The one subscription that says what a business has, out of everything its Stripe
 * customer has ever had: a live one, else the one we already know, else the newest.
 * `live` above 1 means it is paying twice.
 */
// deno-lint-ignore no-explicit-any
export function currentSubscription(subs: any[], knownId: string | null): { id: string | null; live: number } {
  const ours = subs.filter((s) => readSubscription(s).orgId && !['incomplete', 'incomplete_expired'].includes(s.status))
    .sort((a, b) => b.created - a.created);
  const live = ours.filter((s) => subscriptionIsOn(s.status));
  return { id: (live[0] ?? ours.find((s) => s.id === knownId) ?? ours[0])?.id ?? null, live: live.length };
}

/** The Plan page of one business. Someone in two businesses must land on the right one. */
export function planUrl(siteUrl: string, orgId: string, back?: 'checkout' | 'billing'): string {
  return `${siteUrl}/admin/plan?org=${orgId}${back ? `&${back}=done` : ''}`;
}

export interface SubscriptionFacts {
  orgId: string | null;
  customer: string | null;
  subscription: string;
  status: string;
  interval: Interval | null;
  amountCents: number;
  periodEnd: string | null;
  endsAtPeriodEnd: boolean;
}

// deno-lint-ignore no-explicit-any
export function readSubscription(sub: any): SubscriptionFacts {
  const item = sub?.items?.data?.[0];
  const price = item?.price;
  // Newer Stripe API versions carry the period on the item, older on the subscription.
  const end = sub?.current_period_end ?? item?.current_period_end ?? null;
  return {
    // The kind is required: any other subscription on the account is not ours to act on.
    orgId: sub?.metadata?.kind === PLAN_KIND ? sub.metadata.organization_id ?? null : null,
    customer: typeof sub?.customer === 'string' ? sub.customer : sub?.customer?.id ?? null,
    subscription: sub.id,
    status: sub.status,
    interval: parseInterval(price?.recurring?.interval),
    amountCents: (price?.unit_amount ?? 0) * (item?.quantity ?? 1),
    periodEnd: end ? new Date(end * 1000).toISOString() : null,
    endsAtPeriodEnd: !!(sub?.cancel_at_period_end || sub?.cancel_at),
  };
}

/**
 * Which subscription an event is about, and the unpaid renewal invoice if it is one.
 * Events arrive in the ACCOUNT's API version, not the one our client asks for, and
 * newer versions moved an invoice's subscription under `parent`. Both are read.
 */
// deno-lint-ignore no-explicit-any
export function eventTarget(event: { type: string; data: { object: any } }): { subId: string | null; failedInvoice: string | null } {
  const o = event.data.object;
  const idOf = (v: string | { id: string } | null | undefined) => (typeof v === 'string' ? v : v?.id ?? null);
  // Family payments complete through this same event; they carry no subscription.
  if (event.type === 'checkout.session.completed') {
    return { subId: o.mode === 'subscription' ? idOf(o.subscription) : null, failedInvoice: null };
  }
  if (event.type.startsWith('customer.subscription.')) return { subId: o.id, failedInvoice: null };
  if (event.type === 'invoice.payment_failed') {
    return {
      subId: idOf(o.subscription) ?? idOf(o.parent?.subscription_details?.subscription),
      // Only a renewal. A declined first payment is shown on the checkout page itself.
      failedInvoice: o.billing_reason === 'subscription_cycle' ? o.id : null,
    };
  }
  return { subId: null, failedInvoice: null };
}

// ── Emails ──────────────────────────────────────────────────────────────────

export type NoticeKind =
  | 'heads_up' | 'waiting' | 'choose' | 'last_days' | 'moved_to_free' | 'payment_failed' | 'pro_ended';

export interface NoticeFacts {
  businessName: string;
  orgId: string;
  siteUrl: string;
  paidCount?: number;
  chooseAt?: number;
  daysToChoose?: number;
  opensOn?: string | null;
  deadline?: string | null;
  prices?: PlanPrices;
}

export function longDate(iso: string): string {
  return new Date(`${iso.slice(0, 10)}T12:00:00Z`)
    .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

function dollars(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/** What Free leaves out. The Plan page says the same thing (src/lib/planCopy.js). */
const FREE_LOSES =
  'On Free, campaigns and their templates, follow-up emails and instructor tools turn off. Nothing you set up is deleted.';
const FREE_KEEPS =
  'Registration keeps running on both plans: your page, payments, rosters, contacts and confirmation emails.';

function need<T>(v: T | null | undefined, name: string): T {
  if (v === null || v === undefined || v === '') throw new Error(`plan email is missing ${name}`);
  return v;
}

function copyFor(kind: NoticeKind, f: NoticeFacts): { subject: string; paragraphs: string[]; button: string } {
  const price = () => {
    const p = need(f.prices, 'prices');
    return `Pro is ${dollars(p.pro_monthly_cents)} a month or ${dollars(p.pro_yearly_cents)} a year and keeps everything you have now.`;
  };
  switch (kind) {
    case 'heads_up':
      return {
        subject: `You're at ${need(f.paidCount, 'paidCount')} paid registrations`,
        paragraphs: [
          `${f.businessName} has ${f.paidCount} paid registrations on enrops. Nice work.`,
          `Everything in enrops is included until you reach ${need(f.chooseAt, 'chooseAt')}. After that, you pick a plan: Pro or Free.`,
          `${price()} ${FREE_KEEPS}`,
          'There is nothing to do today. You can look at both plans any time.',
        ],
        button: 'See the plans',
      };
    case 'waiting':
      return {
        subject: `You reached ${need(f.chooseAt, 'chooseAt')} paid registrations`,
        paragraphs: [
          `${f.businessName} just passed ${f.chooseAt} paid registrations on enrops. Congratulations.`,
          `Your enrollment is open, so nothing changes now. We'll ask you to pick a plan on ${longDate(need(f.opensOn, 'opensOn'))}, and you'll have ${need(f.daysToChoose, 'daysToChoose')} days to decide.`,
          `${price()} ${FREE_KEEPS}`,
        ],
        button: 'See the plans',
      };
    case 'choose':
      return {
        subject: `Pick your enrops plan by ${longDate(need(f.deadline, 'deadline'))}`,
        paragraphs: [
          `${f.businessName} has passed ${need(f.chooseAt, 'chooseAt')} paid registrations, so it's time to pick a plan.`,
          price(),
          `${FREE_LOSES} ${FREE_KEEPS}`,
          `If you don't pick by ${longDate(f.deadline!)}, you'll move to Free. You won't be charged.`,
        ],
        button: 'Pick a plan',
      };
    case 'last_days':
      return {
        subject: `Your enrops plan: please pick by ${longDate(need(f.deadline, 'deadline'))}`,
        paragraphs: [
          `A reminder that ${f.businessName} moves to the Free plan after ${longDate(f.deadline!)} unless you pick Pro. You won't be charged.`,
          `${FREE_LOSES} ${FREE_KEEPS}`,
          price(),
        ],
        button: 'Pick a plan',
      };
    case 'moved_to_free':
      return {
        subject: `${f.businessName} is now on the enrops Free plan`,
        paragraphs: [
          `${f.businessName} is now on the Free plan. You haven't been charged.`,
          `${FREE_LOSES} ${FREE_KEEPS}`,
          `You can switch to Pro any time. ${price()}`,
        ],
        button: 'See your plan',
      };
    case 'payment_failed':
      return {
        subject: "Your enrops Pro payment didn't go through",
        paragraphs: [
          `We couldn't charge the card on file for ${f.businessName}'s Pro plan.`,
          "You still have Pro. We'll try the card again over the next few days. If it keeps failing, you'll move to the Free plan.",
          `${FREE_KEEPS} You can update your card from your plan page.`,
        ],
        button: 'Update your card',
      };
    case 'pro_ended':
      return {
        subject: `${f.businessName}'s Pro plan has ended`,
        paragraphs: [
          `${f.businessName} is now on the Free plan, and you won't be charged again.`,
          `${FREE_LOSES} ${FREE_KEEPS}`,
          'You can switch back to Pro any time.',
        ],
        button: 'See your plan',
      };
  }
}

export function renderPlanEmail(kind: NoticeKind, f: NoticeFacts): { subject: string; html: string; text: string } {
  const { subject, paragraphs, button } = copyFor(kind, f);
  const url = planUrl(f.siteUrl, f.orgId);
  const closing = 'Questions? Just reply to this email.';
  const p = (s: string) =>
    `<p style="margin:0 0 16px;font-size:16px;color:#1a1a1a;line-height:1.6;">${esc(s)}</p>`;
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#FBFBFB;font-family:'Poppins',system-ui,sans-serif;">
<div style="max-width:560px;margin:32px auto;background:#fff;border-radius:8px;padding:32px;">
${paragraphs.map(p).join('\n')}
<div style="margin:8px 0 24px;"><a href="${esc(url)}" style="display:inline-block;background:#5847C9;color:#fff;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:15px;font-weight:600;">${esc(button)}</a></div>
${p(closing)}
<p style="margin:0;font-size:16px;color:#1a1a1a;">The enrops team</p>
</div></body></html>`;
  const text = [...paragraphs, `${button}: ${url}`, closing, 'The enrops team'].join('\n\n');
  return { subject, html, text };
}
