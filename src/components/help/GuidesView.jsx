// A list of guides and every guide in full: ONE renderer for the provider Help
// page (/admin/help) and the partner Help page (/partner/help). The text is
// the guide files and nothing else (src/content/guides, src/content/partner-guides).
//
// Linking: every guide heading carries an id ({#connect-stripe}), and
// <help page>#connect-stripe scrolls straight to it.
import { useEffect } from "react";
import { useLocation } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import { splitHeadingId } from "../../lib/guideParse.js";

const PURPLE = "#1C004F";
const BRIGHT = "#5847C9";
const INK = "#1a1a1a";
const MUTED = "#6b6b6b";
const RULE = "#e2dfd5";

// On a phone the admin bar is sticky at the top; AdminLayout publishes its
// height as --admin-bar-h. Without it a linked heading lands under the bar.
// Elsewhere the variable is unset and this is just 16px.
const SCROLL_MARGIN = "calc(var(--admin-bar-h, 0px) + 16px)";

// Headings are plain text ending in {#id}. react-markdown hands us the text as
// children, so the id is read off the last string child and stripped.
function headingParts(children) {
  const list = Array.isArray(children) ? children : [children];
  const last = list[list.length - 1];
  if (typeof last !== "string") return { id: null, children };
  const { text, id } = splitHeadingId(last);
  return { id, children: [...list.slice(0, -1), text] };
}

function Heading({ level, children }) {
  const { id, children: kids } = headingParts(children);
  const Tag = level === 2 ? "h3" : "h4";
  return (
    <Tag
      id={id || undefined}
      style={{
        fontSize: level === 2 ? 18 : 15.5,
        fontWeight: 700,
        color: PURPLE,
        margin: level === 2 ? "28px 0 8px" : "20px 0 6px",
        scrollMarginTop: SCROLL_MARGIN,
      }}
    >
      {kids}
    </Tag>
  );
}

// Every handler destructures `node` out: react-markdown v10 passes it, and a
// bare spread would put node="[object Object]" on a DOM element.
const MD = {
  h1: ({ node, children }) => <Heading level={2}>{children}</Heading>,
  h2: ({ node, children }) => <Heading level={2}>{children}</Heading>,
  h3: ({ node, children }) => <Heading level={3}>{children}</Heading>,
  p: ({ node, ...p }) => <p style={{ margin: "8px 0", lineHeight: 1.6 }} {...p} />,
  // listStyleType set EXPLICITLY: the app's global CSS resets lists to
  // list-style none, which on staging dropped every step number and bullet.
  ul: ({ node, ...p }) => <ul style={{ margin: "6px 0", paddingLeft: 22, lineHeight: 1.6, listStyleType: "disc" }} {...p} />,
  ol: ({ node, ...p }) => <ol style={{ margin: "6px 0", paddingLeft: 22, lineHeight: 1.6, listStyleType: "decimal" }} {...p} />,
  li: ({ node, ...p }) => <li style={{ margin: "3px 0", listStyleType: "inherit" }} {...p} />,
  strong: ({ node, ...p }) => <strong style={{ fontWeight: 700, color: INK }} {...p} />,
  code: ({ node, ...p }) => (
    <code style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: "0.92em", background: "#f3f1ea", borderRadius: 4, padding: "1px 5px" }} {...p} />
  ),
  a: ({ node, ...p }) => <a style={{ color: BRIGHT }} target="_blank" rel="noopener noreferrer" {...p} />,
};

/** `labelOf(guide)` = the small line above each guide's title ("Step 2", or null for none). */
export default function GuidesView({ guides, labelOf }) {
  const { hash } = useLocation();

  // Scroll to the linked heading. The page renders synchronously from bundled
  // text, so the element exists on the first effect.
  useEffect(() => {
    if (!hash) return;
    const el = document.getElementById(decodeURIComponent(hash.slice(1)));
    if (el) el.scrollIntoView({ block: "start" });
  }, [hash]);

  return (
    <>
      <nav aria-label="Guides" style={{ border: `1px solid ${RULE}`, borderRadius: 10, background: "#fff", padding: "14px 18px", marginBottom: 12 }}>
        <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {guides.map((g) => {
            const label = labelOf(g);
            return (
              <li key={g.file} style={{ lineHeight: 1.45 }}>
                <a href={`#guide-${g.slug}`} style={{ color: BRIGHT, fontWeight: 600, textDecoration: "none" }}>
                  {label && <span style={{ color: MUTED, fontWeight: 400 }}>{label} · </span>}
                  {g.title}
                </a>
              </li>
            );
          })}
        </ol>
      </nav>

      {guides.map((g) => {
        const label = labelOf(g);
        return (
          <section
            key={g.file}
            id={`guide-${g.slug}`}
            aria-labelledby={`guide-title-${g.slug}`}
            style={{ borderTop: `1px solid ${RULE}`, marginTop: 28, paddingTop: 20, scrollMarginTop: SCROLL_MARGIN }}
          >
            {label && (
              <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.4, textTransform: "uppercase", color: MUTED }}>
                {label}
              </div>
            )}
            <h2 id={`guide-title-${g.slug}`} style={{ fontSize: 22, fontWeight: 700, color: PURPLE, margin: "2px 0 4px" }}>
              {g.title}
            </h2>
            {g.goal && <p style={{ color: MUTED, margin: "0 0 4px", lineHeight: 1.55 }}>{g.goal}</p>}
            <ReactMarkdown components={MD}>{g.body}</ReactMarkdown>
          </section>
        );
      })}
    </>
  );
}
