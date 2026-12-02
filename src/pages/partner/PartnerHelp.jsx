// /partner/help - the partner guides (src/content/partner-guides), the same
// renderer as the provider Help page. Ask Ennie answers from these same files
// and links each answer to its section here (/partner/help#<id>).
import { PartnerPage, partnerNamesOf } from "./partnerShared.jsx";
import { PARTNER_GUIDES } from "../../lib/partnerGuides.js";
import GuidesView from "../../components/help/GuidesView.jsx";

// No "Step 1" labels: a partner reads whichever guide they need.
const noLabel = () => null;

export default function PartnerHelp() {
  return (
    <PartnerPage>
      {(memberships) => (
        <div className="max-w-3xl">
          <div className="text-sm font-semibold uppercase tracking-wide text-j2s-ink/50">{partnerNamesOf(memberships)}</div>
          <h1 className="mt-1 text-3xl font-bold text-j2s-ink">Help</h1>
          <p className="mt-1 mb-5 text-sm text-j2s-ink/60">
            Short guides to everything here. Have a question? Tap <strong>Ask Ennie</strong> in the corner.
          </p>
          <GuidesView guides={PARTNER_GUIDES} labelOf={noLabel} />
        </div>
      )}
    </PartnerPage>
  );
}
