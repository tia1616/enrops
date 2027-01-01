import { assertEquals, assertThrows } from 'https://deno.land/std@0.177.0/testing/asserts.ts';
import { checkoutParams, currentSubscription, eventTarget, newestSession, type NoticeKind, priceFor, readSubscription, renderPlanEmail, subscriptionIsOn } from '../planBilling.ts';
import { automationAllowed, hasInstructorTools } from '../entitlements.ts';

const PRICES = { pro_monthly_cents: 9900, pro_yearly_cents: 99000 };

Deno.test('the price follows the interval, and Pro is never sold for nothing', () => {
  assertEquals(priceFor(PRICES, 'month'), 9900);
  assertEquals(priceFor(PRICES, 'year'), 99000);
  assertThrows(() => priceFor({ ...PRICES, pro_monthly_cents: 0 }, 'month'));
  // deno-lint-ignore no-explicit-any
  assertThrows(() => priceFor({} as any, 'year'));
});

Deno.test('checkout marks both the session and the subscription with the business', () => {
  const p = checkoutParams({ orgId: 'o1', customer: 'cus_1', interval: 'year', cents: 99000, siteUrl: 'https://x.test' });
  assertEquals(p.mode, 'subscription');
  assertEquals(p.subscription_data.metadata, { kind: 'enrops_plan', organization_id: 'o1' });
  assertEquals(p.line_items[0].price_data.recurring.interval, 'year');
});

const sub = (over = {}) => ({
  id: 'sub_1', status: 'active', customer: 'cus_1', metadata: { kind: 'enrops_plan', organization_id: 'o1' },
  current_period_end: 1800000000, cancel_at_period_end: false,
  items: { data: [{ quantity: 1, price: { unit_amount: 9900, recurring: { interval: 'month' } } }] }, ...over,
});

Deno.test('a subscription that is not an enrops plan belongs to no business', () => {
  assertEquals(readSubscription(sub()).orgId, 'o1');
  assertEquals(readSubscription(sub({ metadata: { organization_id: 'o1' } })).orgId, null);
  assertEquals(readSubscription(sub({ metadata: {} })).orgId, null);
});

Deno.test('the period end is read from either Stripe API shape', () => {
  const want = new Date(1800000000 * 1000).toISOString();
  assertEquals(readSubscription(sub()).periodEnd, want);
  const s = sub({ current_period_end: undefined });
  // deno-lint-ignore no-explicit-any
  (s.items.data[0] as any).current_period_end = 1800000000;
  assertEquals(readSubscription(s).periodEnd, want);
  assertEquals(readSubscription(sub({ cancel_at: 1800000000 })).endsAtPeriodEnd, true);
});

Deno.test('Pro stays on while a failed card is being retried, and off once it ends', () => {
  for (const s of ['active', 'trialing', 'past_due']) assertEquals(subscriptionIsOn(s), true, s);
  for (const s of ['canceled', 'unpaid', 'incomplete', 'incomplete_expired', 'paused', null]) assertEquals(subscriptionIsOn(s), false, String(s));
});

Deno.test('a declined renewal is found in both the old and the new Stripe event shape', () => {
  const ev = (o: unknown) => ({ type: 'invoice.payment_failed', data: { object: o } });
  const want = { subId: 'sub_1', failedInvoice: 'in_1' };
  assertEquals(eventTarget(ev({ id: 'in_1', billing_reason: 'subscription_cycle', subscription: 'sub_1' })), want);
  assertEquals(eventTarget(ev({ id: 'in_1', billing_reason: 'subscription_cycle', parent: { subscription_details: { subscription: 'sub_1' } } })), want);
  assertEquals(eventTarget(ev({ id: 'in_1', billing_reason: 'subscription_create', subscription: 'sub_1' })).failedInvoice, null);
});

Deno.test('the live subscription wins, even over the one we had on file', () => {
  const s = (id: string, status: string, created: number, over = {}) => sub({ id, status, created, ...over });
  // Came back to Pro, and the event about the new one was lost.
  assertEquals(currentSubscription([s('old', 'canceled', 1), s('new', 'active', 2)], 'old'), { id: 'new', live: 1 });
  // Nothing live: the one we know is re-read, or its ending would never be applied.
  assertEquals(currentSubscription([s('known', 'canceled', 1), s('later', 'canceled', 2)], 'known'), { id: 'known', live: 0 });
  assertEquals(currentSubscription([s('a', 'active', 1), s('b', 'past_due', 2)], 'a'), { id: 'b', live: 2 });
  assertEquals(currentSubscription([s('x', 'incomplete', 1), s('y', 'active', 2, { metadata: {} })], null), { id: null, live: 0 });
});

Deno.test('coming back from Stripe, and from an email, lands on the same business', () => {
  const p = checkoutParams({ orgId: 'o1', customer: 'cus_1', interval: 'month', cents: 9900, siteUrl: 'https://x.test' });
  assertEquals(p.success_url, 'https://x.test/admin/plan?org=o1&checkout=done');
  assertEquals(p.cancel_url, 'https://x.test/admin/plan?org=o1');
  assertEquals(renderPlanEmail('heads_up', FACTS).text.includes('/admin/plan?org=o1'), true);
});

Deno.test('two callers keep the same checkout, whatever order they list them in', () => {
  const a = { id: 'cs_a', created: 5 }, b = { id: 'cs_b', created: 5 }, old = { id: 'cs_z', created: 1 };
  assertEquals(newestSession([a, b, old]), newestSession([old, b, a]));
  assertEquals(newestSession([old, a]), 'cs_a');
  assertEquals(newestSession([]), null);
});

Deno.test("a family's checkout is never mistaken for a plan", () => {
  const ev = (o: unknown) => ({ type: 'checkout.session.completed', data: { object: o } });
  assertEquals(eventTarget(ev({ mode: 'payment', subscription: null })).subId, null);
  assertEquals(eventTarget(ev({ mode: 'subscription', subscription: { id: 'sub_1' } })).subId, 'sub_1');
});

const FACTS = {
  businessName: 'Tom & <b>Co</b>', orgId: 'o1', siteUrl: 'https://x.test', paidCount: 41, chooseAt: 50, daysToChoose: 14,
  opensOn: '2027-02-03', deadline: '2027-02-17', prices: PRICES,
};
const KINDS: NoticeKind[] = ['heads_up', 'waiting', 'choose', 'last_days', 'moved_to_free', 'payment_failed', 'pro_ended'];

Deno.test('every email follows the house rules and links to the plan page', () => {
  for (const k of KINDS) {
    const m = renderPlanEmail(k, FACTS);
    const all = `${m.subject}\n${m.text}`;
    assertEquals(/[\u2013\u2014]/.test(all + m.html), false, `${k}: dash`);
    assertEquals(/cancel/i.test(all), false, `${k}: cancel`);
    assertEquals(/Enrops|undefined|null|NaN/.test(all), false, `${k}: wording`);
    assertEquals(m.html.includes('<b>Co</b>'), false, `${k}: unescaped name`);
    assertEquals(m.html.includes('https://x.test/admin/plan'), true, k);
  }
});

Deno.test('the emails that end something give the date and say there is no charge', () => {
  for (const k of ['choose', 'last_days'] as NoticeKind[]) {
    const m = renderPlanEmail(k, FACTS);
    assertEquals(m.subject.includes('February 17, 2027'), true, k);
    assertEquals(m.text.includes("won't be charged"), true, k);
    assertThrows(() => renderPlanEmail(k, { ...FACTS, deadline: null }));
  }
});

Deno.test('a business on Free sends only the emails it can see and switch off', () => {
  const free = { instructor_pay_model: 'enrops_platform', platform_plan: 'free' };
  assertEquals(automationAllowed(free, 'check_in'), false);
  assertEquals(automationAllowed(free, 'thank_you'), true);
  assertEquals(automationAllowed(free, 'installment_reminder'), true);
  assertEquals(hasInstructorTools(free), false);
  for (const p of ['trial', 'pro', 'founding']) {
    assertEquals(automationAllowed({ ...free, platform_plan: p }, 'check_in'), true, p);
    assertEquals(hasInstructorTools({ ...free, platform_plan: p }), true, p);
  }
  assertEquals(automationAllowed({ instructor_pay_model: 'legacy_own_platform', platform_plan: 'free' }, 'check_in'), true);
});
