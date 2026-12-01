// /partner/settings - the partner's one-time choices, per provider (the
// partner menu, Jessica 2026-12-01): what it requires from the provider's
// staff, and the flyers and graphics it asks for, with its logo. These were on
// the everyday pages; set once, they now live here. Each provider is its own
// block, #settings-<partner id>, which every "change what you ask for" link opens.

import { useCallback, useEffect, useState } from "react";
import { listPartnerRequirements } from "../../lib/partnerPortal.js";
import PartnerRequirementsSection from "../admin/PartnerRequirementsSection.jsx";
import { PartnerPage, ProviderHeading, partnerNamesOf, useRequirementsControl, useScrollToHash } from "./partnerShared.jsx";
import MarketingAsksSection from "./MarketingAsksSection.jsx";
import { sortedByProvider } from "./PartnerClasses.jsx";

export default function PartnerSettings() {
  return <PartnerPage>{(memberships) => <Settings memberships={memberships} />}</PartnerPage>;
}

function Settings({ memberships }) {
  // Partner ids whose block has loaded. The #settings-<id> link scrolls once,
  // after EVERY block is in, so blocks above it can't push it out of view.
  const [ready, setReady] = useState(() => new Set());
  const markReady = useCallback((id) => setReady((s) => (s.has(id) ? s : new Set(s).add(id))), []);
  useScrollToHash(memberships.every((m) => ready.has(m.partner_id)));
  return (
    <>
      <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
      <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Settings</h1>
      <p className="mt-1 text-sm text-j2s-ink/60">
        Set these once: what you require from each provider's staff, and the flyers and graphics you'd like for every class.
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
