// /admin/plan - which enrops plan a business is on, and the Pro or Free choice.
// Two plans side by side with a monthly/yearly switch, as most subscription
// products do. Cards are only ever typed on Stripe's own pages.
// Owner/admin only: listed in the Settings item's `match` in AdminLayout, and
// plan_summary() and plan-billing both check the role themselves.

import { useCallback, useEffect, useState } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { supabase } from "../../lib/supabase.js";
import ModalShell from "../../components/ModalShell.jsx";
import { FREE_INCLUDES, PRO_ADDS, money, planDate, planStatus } from "../../lib/planCopy.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";

const ERRORS = {
  already_subscribed: "You already have Pro, so you weren't charged again.",
  checkout_elsewhere: "Someone else on your team just opened the payment page. Check with them, then try again if they didn't finish.",
  on_pro: "You're on Pro. To switch to Free, use Manage billing.",
  plan_not_self_serve: "Your plan is set up with enrops directly. Email hello@enrops.com to change it.",
};
const FALLBACK = "That didn't work. Please try again, or email hello@enrops.com.";

async function callBilling(orgId, action, extra = {}) {
  const { data, error } = await supabase.functions.invoke("plan-billing", {
    body: { organization_id: orgId, action, ...extra },
  });
  if (!error) return data;
  let code = null;
  try { code = (await error.context?.json?.())?.error ?? null; } catch { /* not JSON */ }
  const err = new Error(ERRORS[code] ?? FALLBACK);
  err.code = code;
  throw err;
}

export default function PlanPage() {
  const { org, setOrg } = useOutletContext();
  const orgId = org?.id;
  const [params, setParams] = useSearchParams();
  const [summary, setSummary] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [interval, setBillingInterval] = useState("month");
  const [busy, setBusy] = useState(null);
  const [message, setMessage] = useState(null); // { ok, text }
  const [confirmFree, setConfirmFree] = useState(false);

  const load = useCallback(async () => {
    const { data, error } = await supabase.rpc("plan_summary", { p_org: orgId });
    if (error) { console.error("[PlanPage]", error.message); setLoadFailed(true); return null; }
    setLoadFailed(false);
    setSummary(data);
    // The menu and every gate read org.platform_plan, so keep the shell current.
    setOrg?.((o) => (o && o.platform_plan !== data.plan ? { ...o, platform_plan: data.plan } : o));
    return data;
  }, [orgId, setOrg]);

  // Back from Stripe: from paying (checkout) or from the billing page (billing).
  const justPaid = params.get("checkout") === "done";
  const fromStripe = justPaid || params.get("billing") === "done";
  useEffect(() => {
    if (!orgId) return undefined;
    let live = true;
    (async () => {
      if (fromStripe) {
        setBusy("sync");
        try { await callBilling(orgId, "sync"); } catch (e) { console.warn("[PlanPage] sync", e.message); }
        const s = await load();
        if (!live) return;
        setBusy(null);
        if (justPaid) {
          setMessage(s?.plan === "pro"
            ? { ok: true, text: "You're on Pro. Thank you!" }
            : { ok: true, text: "Your payment is being confirmed. Refresh this page in a minute." });
        }
        // ?org stays: it is what keeps someone in two businesses on this one.
        setParams((p) => { p.delete("checkout"); p.delete("billing"); return p; }, { replace: true });
      } else {
        await load();
      }
    })();
    return () => { live = false; };
    // Runs once per business; clearing ?checkout must not run it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId]);

  async function goToStripe(action, extra) {
    if (busy) return;
    setBusy(action); setMessage(null);
    try {
      const { url } = await callBilling(orgId, action, extra);
      window.location.assign(url);
    } catch (e) {
      setMessage({ ok: false, text: e.message });
      setBusy(null);
      if (e.code === "already_subscribed") load();
    }
  }

  async function chooseFree() {
    setBusy("free"); setMessage(null);
    try {
      await callBilling(orgId, "choose_free");
      await load();
      setMessage({ ok: true, text: "You're on Free. You won't be charged." });
    } catch (e) {
      setMessage({ ok: false, text: e.message });
      if (e.code === "on_pro") load();
    } finally {
      setBusy(null); setConfirmFree(false);
    }
  }

  const back = <Link to="/admin/settings" style={{ color: BRIGHT, fontSize: 14, textDecoration: "none" }}>← Settings</Link>;
  if (loadFailed) {
    return <div>{back}<h1 style={h1}>Plan &amp; billing</h1>
      <p role="alert" style={{ color: INK }}>We couldn't load your plan.</p>
      <button type="button" onClick={load} style={btn(true)}>Try again</button></div>;
  }
  if (!summary || busy === "sync") {
    return <div>{back}<h1 style={h1}>Plan &amp; billing</h1>
      <p style={{ color: MUTED }}>{busy === "sync" ? "Checking with Stripe…" : "Loading your plan…"}</p></div>;
  }

  const s = summary;
  const status = planStatus(s);
  const onPro = s.plan === "pro";
  const onFree = s.offered && !onPro && s.plan !== "trial";
  const yearly = interval === "year";
  const saves = s.pro_monthly_cents * 12 - s.pro_yearly_cents;

  return (
    <div style={{ maxWidth: 860 }}>
      {back}
      <h1 style={h1}>Plan &amp; billing</h1>
      {message && (
        <div role={message.ok ? "status" : "alert"} style={{
          padding: "12px 16px", borderRadius: 8, marginBottom: 16, fontSize: 14,
          background: message.ok ? "#f0fdf4" : "#fff5f5", color: message.ok ? "#166534" : "#a13a3a",
          border: `1px solid ${message.ok ? "#bfe6cd" : "#f0c4c4"}`,
        }}>{message.text}</div>
      )}

      <section style={{ ...card, marginBottom: 20 }}>
        <h2 style={h2}>{status.title}</h2>
        <p style={{ margin: "6px 0 0", color: INK, fontSize: 15, lineHeight: 1.5 }}>{status.body}</p>
        {s.has_customer && (s.subscription_status || onPro) && (
          <button type="button" disabled={!!busy} onClick={() => goToStripe("portal")} style={{ ...btn(onPro), marginTop: 14 }}>
            {busy === "portal" ? "Opening…" : s.subscription_status === "past_due" ? "Update your card" : "Manage billing"}
          </button>
        )}
        {onPro && s.has_customer && s.subscription_status !== "past_due" && (
          <p style={{ margin: "10px 0 0", color: MUTED, fontSize: 13 }}>
            Manage billing opens Stripe, where you can update your card and get receipts. {s.ends_at_period_end
              ? "Changed your mind? You can keep Pro there too."
              : "To switch to Free, end your plan there. You keep Pro until the time you've paid for is up."}
          </p>
        )}
      </section>

      {s.offered && (
        <>
          {!onPro && (
            <div role="group" aria-label="How often you pay" style={{ display: "inline-flex", border: `1px solid ${RULE}`, borderRadius: 8, overflow: "hidden", marginBottom: 14 }}>
              {[["month", "Monthly"], ["year", `Yearly${saves > 0 ? `, save ${money(saves)}` : ""}`]].map(([v, label]) => (
                <button key={v} type="button" aria-pressed={interval === v} onClick={() => setBillingInterval(v)} style={{
                  border: 0, minHeight: 44, padding: "0 16px", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
                  background: interval === v ? PURPLE : "#fff", color: interval === v ? "#fff" : INK,
                }}>{label}</button>
              ))}
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 16 }}>
            <PlanCard name="Pro" current={onPro}
              price={yearly && !onPro ? `${money(s.pro_yearly_cents)} a year` : onPro && s.billing_interval === "year" ? `${money(s.pro_yearly_cents)} a year` : `${money(s.pro_monthly_cents)} a month`}
              lead="Everything in Free, plus:" items={PRO_ADDS}>
              {!onPro && (
                <button type="button" disabled={!!busy} onClick={() => goToStripe("checkout", { interval })} style={btn(true)}>
                  {busy === "checkout" ? "Opening Stripe…" : "Choose Pro"}
                </button>
              )}
              {/* The refund rule is section 5d of the enrops Terms (Arielle 2027-01-01). */}
              {!onPro && <p style={fine}>{yearly
                ? "You're charged today, then every year. Not for you? Email hello@enrops.com within 14 days of your first yearly payment for a full refund. After that, payments aren't refunded. You can switch to Free any time."
                : "You're charged today, then every month. Payments aren't refunded, and you can switch to Free any time."}</p>}
            </PlanCard>
            <PlanCard name="Free" current={onFree} price="$0" lead="Includes:" items={FREE_INCLUDES}>
              {s.plan === "trial" && (
                <button type="button" disabled={!!busy} onClick={() => setConfirmFree(true)} style={btn(false)}>Choose Free</button>
              )}
            </PlanCard>
          </div>
          <p style={{ ...fine, marginTop: 14 }}>
            Registration works the same on both plans, and the service fee families pay is the same.
          </p>
        </>
      )}

      {confirmFree && (
        <ModalShell title="Move to Free?" onClose={() => { if (!busy) setConfirmFree(false); }}>
          <div style={{ padding: "16px 20px 20px" }}>
          <p style={{ color: INK, fontSize: 15, lineHeight: 1.5, marginTop: 0 }}>
            Campaigns, follow-up emails and instructor tools turn off now, including emails you've already scheduled.
            Nothing you set up is deleted, and registration keeps running.
          </p>
          {s.phase !== "choose" && s.phase !== "overdue" && (
            <p style={{ color: INK, fontSize: 15, lineHeight: 1.5, margin: "12px 0 0" }}>
              You don't have to do this yet. Everything stays included until {s.phase === "waiting" ? `you pick a plan after ${planDate(s.opens_on)}` : s.phase === "reached" ? "we ask you to pick a plan" : `you reach ${s.choose_at} paid registrations`}.
            </p>
          )}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 18 }}>
            <button type="button" disabled={!!busy} onClick={chooseFree} style={btn(true)}>{busy === "free" ? "Moving…" : "Move to Free"}</button>
            <button type="button" disabled={!!busy} onClick={() => setConfirmFree(false)} style={btn(false)}>Not now</button>
          </div>
          </div>
        </ModalShell>
      )}
    </div>
  );
}

function PlanCard({ name, price, lead, items, current, children }) {
  return (
    <section style={{ ...card, borderColor: current ? BRIGHT : RULE }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <h2 style={h2}>{name}</h2>
        {current && <span style={{ fontSize: 12, fontWeight: 600, color: BRIGHT, background: "#F2F0FF", padding: "3px 10px", borderRadius: 999 }}>Your plan</span>}
      </div>
      <div style={{ fontSize: 22, fontWeight: 700, color: INK, margin: "4px 0 12px" }}>{price}</div>
      <div style={{ fontSize: 14, fontWeight: 600, color: INK }}>{lead}</div>
      <ul style={{ margin: "6px 0 16px", paddingLeft: 20, listStyle: "disc", color: INK, fontSize: 14, lineHeight: 1.7 }}>
        {items.map((i) => <li key={i}>{i}</li>)}
      </ul>
      {children}
    </section>
  );
}

const h1 = { margin: "8px 0 16px", color: PURPLE, fontSize: 26, fontWeight: 700 };
const h2 = { margin: 0, color: PURPLE, fontSize: 18, fontWeight: 700 };
const card = { background: "#fff", border: `1px solid ${RULE}`, borderRadius: 12, padding: "18px 20px" };
const fine = { margin: "10px 0 0", color: MUTED, fontSize: 13, lineHeight: 1.5 };
function btn(primary) {
  return {
    minHeight: 44, padding: "0 18px", borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
    background: primary ? BRIGHT : "#fff", color: primary ? "#fff" : BRIGHT, border: `1px solid ${BRIGHT}`,
  };
}
