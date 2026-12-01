// /partner/settings - the partner's one-time choices, per provider (the
// partner menu, Jessica 2026-12-01): what it requires from the provider's
// staff, and the flyers and graphics it asks for, with its logo. These were on
// the everyday pages; set once, they now live here. Each provider is its own
// block, #settings-<partner id>, which every "change what you ask for" link opens.

import { useEffect, useState } from "react";
import { listPartnerRequirements } from "../../lib/partnerPortal.js";
import PartnerRequirementsSection from "../admin/PartnerRequirementsSection.jsx";
import { PartnerPage, ProviderHeading, partnerNamesOf, useRequirementsControl, useScrollToHash } from "./partnerShared.jsx";
import MarketingAsksSection from "./MarketingAsksSection.jsx";
import { sortedByProvider } from "./PartnerClasses.jsx";

export default function PartnerSettings() {
  return (
    <PartnerPage>
      {(memberships) => (
        <>
          <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
          <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Settings</h1>
          <p className="mt-1 text-sm text-j2s-ink/60">
            Set these once: what you require from each provider's staff, and the flyers and graphics you'd like for every class.
          </p>
          {sortedByProvider(memberships).map((m) => <ProviderSettings key={m.partner_id} m={m} memberships={memberships} />)}
        </>
      )}
    </PartnerPage>
  );
}

function ProviderSettings({ m, memberships }) {
  const [version, setVersion] = useState(0);
  const control = useRequirementsControl(m.partner_id, version);
  // undefined = loading, null = could not load.
  const [requirements, setRequirements] = useState(undefined);

  useEffect(() => {
    setRequirements(undefined);
    let cancelled = false;
    listPartnerRequirements(m.partner_id)
      .then((r) => { if (!cancelled) setRequirements(r); })
      .catch(() => { if (!cancelled) setRequirements(null); });
    return () => { cancelled = true; };
  }, [m.partner_id]);

  // A "change what you ask for" link lands on this provider's block.
  useScrollToHash(requirements !== undefined && control !== undefined);

  return (
    <div id={`settings-${m.partner_id}`} className="scroll-mt-24">
      <ProviderHeading m={m} memberships={memberships} />
      {requirements === undefined ? (
        <p className="mt-5 text-sm text-j2s-ink/60">Loading…</p>
      ) : (
        <PartnerRequirementsSection
          partner={{ id: m.partner_id, partner_name: m.partner_name }}
          rows={requirements} canManage onChange={setRequirements}
          viewer="partner" orgName={m.organization_name} control={control}
          onSaved={() => setVersion((v) => v + 1)}
        />
      )}
      <MarketingAsksSection
        partner={{ id: m.partner_id, partner_name: m.partner_name }}
        viewer="partner" orgName={m.organization_name} canEdit={!!control?.can_edit}
      />
    </div>
  );
}
