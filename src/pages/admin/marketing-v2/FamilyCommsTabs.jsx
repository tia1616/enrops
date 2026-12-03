// FamilyCommsTabs — the Comms section's tab strip, rendered inside each Comms
// page (Campaigns / Automations / Contacts / Templates). Comms owns this strip
// rather than the AdminLayout shell strip so the "Campaigns" tab can reset the
// list⇄wizard reducer state via onReset (see AICampaignBuilder) — those views
// share one route. File/component name kept as-is to avoid churning 5 imports;
// the operator-facing section name is "Comms".
//
// Campaigns vs Automations audiences differ:
//   Campaigns respect the promotional unsubscribe.
//   Automations bypass it — they're service comms to active families.

import { Link, useOutletContext } from "react-router-dom";
import { PURPLE, BRIGHT, INK, MUTED, RULE } from "../marketing/tokens.jsx";
import { canReachCommsTab } from "../../../lib/entitlements.js";
import TabStrip from "../../../components/TabStrip.jsx";

// Reads the org off the outlet context rather than taking it as a prop, on
// purpose: this strip renders from four different pages, and a caller that
// forgot to pass the prop would silently render a tab the org can't reach.
// The gate should not depend on four call sites remembering it.
export default function FamilyCommsTabs({ active, onReset }) {
  const { org } = useOutletContext();
  const can = (tab) => canReachCommsTab(org, tab);

  return (
    <TabStrip
      role="tablist"
      label="Comms surfaces"
      style={{
        gap: 0,
        borderBottom: `1px solid ${RULE}`,
        marginBottom: 24,
      }}
    >
      {/* Contacts leads — the CRM spine (your people) is the section home, per
          Mailchimp/HubSpot norm. This is where the Families/Instructors/Partners
          audience switcher will live. Campaigns/Automations/Templates follow. */}
      <TabLink to="/admin/family-comms/contacts" active={active === "contacts"}>
        Contacts
      </TabLink>
      {can("marketing") && (
        <TabLink
          to="/admin/family-comms/marketing"
          active={active === "marketing"}
          // When we're already ON the marketing route but deep in the campaign
          // wizard (list vs wizard is internal state, not a route), a plain Link
          // to the same route is a no-op. onReset lets the host reset to the list.
          onClick={active === "marketing" && onReset ? (e) => { e.preventDefault(); onReset(); } : undefined}
        >
          Campaigns
        </TabLink>
      )}
      <TabLink to="/admin/family-comms/automations" active={active === "automations"}>
        Automations
      </TabLink>
      {can("templates") && (
        <TabLink to="/admin/family-comms/templates" active={active === "templates"}>
          Templates
        </TabLink>
      )}
      {/* Quotes for class cards and the {{testimonial_for_location}} merge
          field. Same tier as Campaigns: the merge field only works there. */}
      {can("testimonials") && (
        <TabLink to="/admin/family-comms/testimonials" active={active === "testimonials"}>
          Testimonials
        </TabLink>
      )}
    </TabStrip>
  );
}

function TabLink({ to, active, children, onClick }) {
  return (
    <Link
      to={to}
      onClick={onClick}
      role="tab"
      aria-selected={active}
      // Read by TabStrip to scroll the current tab into view. Without it,
      // opening Templates on a phone showed a strip lit on a tab you could not
      // see, because Templates sits off the right edge at 375px.
      data-tab-active={active ? "true" : undefined}
      style={{
        padding: "12px 20px",
        textDecoration: "none",
        color: active ? BRIGHT : MUTED,
        fontWeight: active ? 700 : 500,
        fontSize: 15,
        borderBottom: active ? `2px solid ${BRIGHT}` : "2px solid transparent",
        marginBottom: -1,
        transition: "color 120ms",
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </Link>
  );
}
