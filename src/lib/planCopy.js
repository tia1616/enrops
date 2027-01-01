// What the Plan page and the plan notice say. Pure, so every state can be tested.
// The rules and dates come from plan_summary() (20270101a); nothing here decides them.
// The emails say the same things: supabase/functions/_shared/planBilling.ts.

export const FREE_INCLUDES = [
  "Your registration page and online payments",
  "Payment plans, discounts and refunds",
  "Class rosters and the school calendar",
  "Contacts",
  "Confirmation, welcome and no-school-day emails",
];

export const PRO_ADDS = [
  "Email campaigns and templates",
  "Follow-up emails that send themselves",
  "Automatic rosters to your sites",
  "Instructor onboarding, documents and schedule",
  "Payroll calculator and class reports",
];

export function planDate(iso) {
  if (!iso) return "";
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  return d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
}

export function money(cents) {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/** The notice above every admin page, or null. Owners and admins only. */
export function planNotice(s) {
  if (!s?.offered) return null;
  if (s.subscription_status === "past_due") {
    return { tone: "warning", title: "Your Pro payment didn't go through",
      body: "You still have Pro. We'll try your card again over the next few days.", cta: "Update your card" };
  }
  if (s.plan !== "trial") return null;
  switch (s.phase) {
    case "heads_up":
      return { tone: "info", title: `You're at ${s.paid_count} paid registrations`,
        body: `Everything is included until you reach ${s.choose_at}. Then you pick a plan.`, cta: "See the plans" };
    case "reached":
      return { tone: "info", title: `You reached ${s.choose_at} paid registrations`,
        body: "Nothing changes today. We'll email you when it's time to pick a plan.", cta: "See the plans" };
    case "waiting":
      return { tone: "info", title: `You passed ${s.choose_at} paid registrations`,
        body: `Your enrollment is open, so nothing changes now. You'll pick a plan starting ${planDate(s.opens_on)}.`, cta: "See the plans" };
    case "choose":
    case "overdue":
      return { tone: "warning", title: s.deadline ? `Pick your plan by ${planDate(s.deadline)}` : "It's time to pick your plan",
        body: "If you don't pick, you'll move to Free and won't be charged. Registration keeps running either way.", cta: "Pick a plan" };
    default:
      return null;
  }
}

/** The sentence under the Plan page heading. */
export function planStatus(s) {
  if (!s.offered) {
    return { title: "Your plan is set up with enrops", body: "Questions about it? Email hello@enrops.com." };
  }
  if (s.plan === "pro") {
    if (s.subscription_status === "past_due") {
      return { title: "You're on Pro", body: "Your last payment didn't go through. Update your card to keep Pro." };
    }
    const every = s.billing_interval === "year" ? "yearly" : "monthly";
    if (s.ends_at_period_end) {
      return { title: "You're on Pro", body: `Pro ends ${planDate(s.current_period_end)}. Then you'll move to Free and won't be charged again.` };
    }
    return { title: "You're on Pro", body: `Billed ${every}. Your next payment is ${planDate(s.current_period_end)}.` };
  }
  if (s.plan === "trial") {
    const n = s.paid_count === 1 ? "1 paid registration" : `${s.paid_count} paid registrations`;
    if (s.phase === "reached") {
      return { title: "Everything is included right now",
        body: `You have ${n}. Nothing changes today. We'll email you when it's time to pick a plan.` };
    }
    if (s.phase === "waiting") {
      return { title: "Everything is included right now",
        body: `You've passed ${s.choose_at} paid registrations. Your enrollment is open, so nothing changes now. You'll pick a plan starting ${planDate(s.opens_on)}.` };
    }
    if (s.phase === "choose" || s.phase === "overdue") {
      return { title: s.deadline ? `Pick your plan by ${planDate(s.deadline)}` : "It's time to pick your plan",
        body: "If you don't pick, you'll move to Free and won't be charged." };
    }
    return { title: "Everything is included right now",
      body: `You have ${n}. When you reach ${s.choose_at}, you'll pick Pro or Free.` };
  }
  return { title: "You're on Free", body: "Registration, payments and rosters are included. Switch to Pro any time." };
}
