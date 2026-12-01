// /partner/flyers - every flyer, social graphic and image the partner's
// providers have put in, one board per provider (the partner menu, Jessica
// 2026-12-01; Peachjar's flyer board). The same board the provider's record
// shows (MarketingGallery), plus what's still to come from what was asked for.

import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { listPartnerClasses } from "../../lib/partnerPortal.js";
import { listMarketingAsks, listClassMedia } from "../../lib/partnerMarketing.js";
import { galleryGroups, indexMedia, mediaGaps, dayLabel } from "../../lib/partnerMarketingLogic.js";
import { groupClassesByTerm, sortClasses } from "../../lib/partnerClasses.js";
import { formatTermLabel } from "../../lib/terms.js";
import { PartnerPage, ProviderHeading, partnerNamesOf, todayIso, useRequirementsControl, settingsHref, useScrollWhenAllReady } from "./partnerShared.jsx";
import MarketingGallery from "./MarketingGallery.jsx";
import { sortedByProvider } from "./PartnerClasses.jsx";

/**
 * One provider's marketing for this partner: { gallery, gaps, asked }.
 * gallery = MarketingGallery groups; gaps = mediaGaps (asked for, not in yet);
 * asked = the partner has asked for anything. Shared with Home.
 */
export async function loadProviderMarketing(m, today = todayIso(), classRows = null) {
  // `classRows`: Home has already asked for the classes; don't ask twice.
  const [rows, asks, media] = await Promise.all([
    classRows ?? listPartnerClasses(m.partner_id), listMarketingAsks(m.partner_id), listClassMedia(m.organization_id),
  ]);
  const classes = sortClasses(rows);
  const idx = indexMedia(media);
  return {
    gallery: galleryGroups(groupClassesByTerm(classes, formatTermLabel), idx),
    gaps: mediaGaps(classes, asks, idx, today),
    asked: (asks || []).some((a) => a.wanted),
  };
}

/** "Flyers for 3 classes (2 needed now, next due Fri, Jan 8)". */
export function gapText(g) {
  const when = [
    g.nowCount ? `${g.nowCount} needed now` : null,
    g.nextDue ? `next due ${dayLabel(g.nextDue)}` : null,
  ].filter(Boolean).join(", ");
  return `${g.item.plural} for ${g.count} ${g.count === 1 ? "class" : "classes"}${when ? ` (${when})` : ""}`;
}

export default function PartnerFlyers() {
  return <PartnerPage>{(memberships) => <Flyers memberships={memberships} />}</PartnerPage>;
}

function Flyers({ memberships }) {
  // A "flyer ready" email opens #flyers-<partner id>.
  const markReady = useScrollWhenAllReady(memberships);
  return (
    <>
      <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
      <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Flyers &amp; graphics</h1>
      <p className="mt-1 text-sm text-j2s-ink/60">
        Everything your providers have made for your classes. Tap one to view it, Share to send it to your marketing team, or download a whole term at once.
      </p>
      {sortedByProvider(memberships).map((m) => (
        <ProviderFlyers key={m.partner_id} m={m} memberships={memberships} onReady={markReady} />
      ))}
    </>
  );
}

function ProviderFlyers({ m, memberships, onReady }) {
  const navigate = useNavigate();
  const control = useRequirementsControl(m.partner_id);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setData(null); setError("");
    let cancelled = false;
    loadProviderMarketing(m)
      .then((d) => { if (!cancelled) setData(d); })
      .catch((err) => { if (!cancelled) setError(`Couldn't load flyers from ${m.organization_name}: ${err?.message ?? "unknown error"}`); })
      // Loaded or failed, its height is settled.
      .finally(() => { if (!cancelled) onReady(m.partner_id); });
    return () => { cancelled = true; };
  }, [m, onReady]);

  const canEdit = !!control?.can_edit;
  const onAsk = canEdit ? () => navigate(settingsHref(m.partner_id)) : undefined;
  const nothingIn = data && data.gallery.length === 0;

  return (
    <div id={`flyers-${m.partner_id}`} className="scroll-mt-24">
      <ProviderHeading m={m} memberships={memberships} />
      <section className="mt-5 rounded-2xl bg-white pb-4 shadow-card">
        {error && <p className="error-text px-4 pt-4">{error}</p>}
        {!data && !error && <p className="px-4 pt-4 text-sm text-j2s-ink/60">Loading…</p>}
        {data?.gaps.length > 0 && (
          <div className="px-4 pt-4 text-sm text-j2s-ink/75">
            <span className="font-semibold text-j2s-ink">Still to come from {m.organization_name}: </span>
            {data.gaps.map(gapText).join(" · ")}
          </div>
        )}
        {data && !nothingIn && <MarketingGallery groups={data.gallery} providerName={m.organization_name} onAsk={onAsk} hideTitle />}
        {nothingIn && (
          <p className="px-4 pt-4 text-sm text-j2s-ink/70">
            {data.asked
              ? `Nothing from ${m.organization_name} yet. Each flyer shows here as soon as it's added.`
              : `${m.organization_name} hasn't added any flyers yet.`}
            {!data.asked && canEdit && (
              <>
                {" "}
                <Link to={settingsHref(m.partner_id)} className="font-semibold text-j2s-purple hover:underline">
                  Ask {m.organization_name} for flyers or graphics →
                </Link>
              </>
            )}
          </p>
        )}
      </section>
    </div>
  );
}
