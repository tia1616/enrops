// Help: every provider guide, in the order a provider needs them.
//
// The content is src/content/guides/*.md and nothing else (one source: this
// page, the "?" bubble's "Read the full guide" link, and Ennie's chat).
// To change what this page says, edit the guide, never this file. The guides
// render through GuidesView, shared with the partner Help page.
//
// Linking: every guide heading carries an id ({#connect-stripe}), and
// /admin/help#connect-stripe scrolls straight to it.
import { GUIDES } from "../../lib/guides.js";
import { REPLAY_EVENT, HELP_EMAIL } from "../../components/HelpTour.jsx";
import GuidesView from "../../components/help/GuidesView.jsx";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";

function guideLabel(g) {
  return g.stage != null ? `Step ${g.stage}` : "Questions";
}

export default function HelpPage() {
  return (
    <div style={{ maxWidth: 760, color: INK }}>
      <h1 style={{ fontSize: 26, fontWeight: 700, color: PURPLE, margin: 0 }}>Help</h1>
      <p style={{ color: MUTED, margin: "6px 0 20px", lineHeight: 1.55 }}>
        Guides in the order you&apos;ll need them. Stuck? Email{" "}
        <a href={`mailto:${HELP_EMAIL}`} style={{ color: BRIGHT }}>{HELP_EMAIL}</a>.{" "}
        <button
          type="button"
          onClick={() => window.dispatchEvent(new Event(REPLAY_EVENT))}
          style={{ background: "none", border: "none", padding: 0, color: BRIGHT, fontFamily: "inherit", fontSize: "inherit", fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}
        >
          Show me around again
        </button>
      </p>

      <GuidesView guides={GUIDES} labelOf={guideLabel} />
    </div>
  );
}
