// /partner/classes - every class at this partner's sites, from every provider
// (the partner menu, Jessica 2026-12-01). The same table the provider's record
// shows; its flyers are on Flyers, and what the partner asks for is in Settings.

import { useNavigate } from "react-router-dom";
import { PartnerPage, ProviderHeading, partnerNamesOf, useRequirementsControl, settingsHref } from "./partnerShared.jsx";
import ClassesTable from "./ClassesTable.jsx";

export default function PartnerClasses() {
  return (
    <PartnerPage>
      {(memberships) => (
        <>
          <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
          <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Classes</h1>
          <p className="mt-1 text-sm text-j2s-ink/60">
            Every class at your sites: who's enrolled, sessions held, and a sign-up link to share. Tap a class for its roster.
          </p>
          {sortedByProvider(memberships).map((m) => <ProviderClasses key={m.partner_id} m={m} memberships={memberships} />)}
        </>
      )}
    </PartnerPage>
  );
}

export function sortedByProvider(memberships) {
  return [...memberships].sort((a, b) => a.organization_name.localeCompare(b.organization_name) || a.partner_name.localeCompare(b.partner_name));
}

function ProviderClasses({ m, memberships }) {
  const navigate = useNavigate();
  const control = useRequirementsControl(m.partner_id);
  return (
    <div id={`classes-${m.partner_id}`} className="scroll-mt-24">
      <ProviderHeading m={m} memberships={memberships} />
      <ClassesTable partnerId={m.partner_id} orgId={m.organization_id} orgName={m.organization_name}
        // Only logins that can change the asks are invited to.
        onAskMarketing={control?.can_edit ? () => navigate(settingsHref(m.partner_id)) : undefined}
        orgSlug={m.organization_slug} sharerName={m.partner_name} flyersHref="/partner/flyers" />
    </div>
  );
}
