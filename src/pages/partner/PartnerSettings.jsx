// /partner/settings - the partner's one-time choices, per provider (the
// partner menu, Jessica 2026-12-01): what it requires from the provider's
// staff, and the flyers and graphics it asks for, with its logo. These were on
// the everyday pages; set once, they now live here. Each provider is its own
// block, #settings-<partner id>, which every "change what you ask for" link opens.

import { useEffect, useState } from "react";
import { listPartnerRequirements } from "../../lib/partnerPortal.js";
import PartnerRequirementsSection from "../admin/PartnerRequirementsSection.jsx";
import { PartnerPage, ProviderHeading, partnerNamesOf, useRequirementsControl, useScrollWhenAllReady } from "./partnerShared.jsx";
import MarketingAsksSection from "./MarketingAsksSection.jsx";
import { sortedByProvider } from "./PartnerClasses.jsx";

export default function PartnerSettings() {
  return <PartnerPage>{(memberships) => <Settings memberships={memberships} />}</PartnerPage>;
}

function Settings({ memberships }) {
  // The #settings-<id> link scrolls once every provider's block is in.
  const markReady = useScrollWhenAllReady(memberships);
  return (
    <>
      <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
      <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Settings</h1>
      <p className="mt-1 text-sm text-j2s-ink/60">
        What you require from each provider's staff, and the flyers and graphics you'd like for every class.
      </p>
      {sortedByProvider(memberships).map((m) => (
        <ProviderSettings key={m.partner_id} m={m} memberships={memberships} onReady={markReady} />
      ))}
    </>
  );
}

function ProviderSettings({ m, memberships, onReady }) {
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

  const loaded = requirements !== undefined && control !== undefined;
  useEffect(() => { if (loaded) onReady(m.partner_id); }, [loaded, m.partner_id, onReady]);

  return (
    <div id={`settings-${m.partner_id}`} className="scroll-mt-24">
      <ProviderHeading m={m} memberships={memberships} />
      {/* A view-only login sees the choices, locked; say why up front, not at the bottom. */}
      {control === null && (
        <p className="mt-4 text-sm text-j2s-ink/60">Couldn't check who can change these just now. Try refreshing.</p>
      )}
      {control && !control.can_edit && (
        <p className="mt-4 flex items-center gap-2 rounded-lg bg-j2s-ink/[0.04] px-3 py-2 text-sm text-j2s-ink/75">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
          Your admin sets these. You can see them here.
        </p>
      )}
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
