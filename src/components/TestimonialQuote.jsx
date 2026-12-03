// One testimonial on a public class card: the quote in italics, the credit line
// underneath. Renders NOTHING without a quote - the card is exactly as it was.
//
// The text is shown exactly as the provider stored it: no trim, no added
// quotation marks, no rewriting of apostrophes. Which quote a card gets is the
// database's decision (testimonial_for_program), never this component's.
//
// `variant` follows the card it sits in: "lean" for the inline-styled card,
// default for the Tailwind (J2S) card. Same split PrereqLine uses.
export default function TestimonialQuote({ quote, variant }) {
  if (!quote || !quote.quote_text) return null;
  // Set apart from the grey details above it (Jessica 2026-12-03: "it's lost in
  // grey text"): its own tinted panel with a bar in the card's accent colour,
  // full-strength dark text, credit in the accent colour.
  if (variant === "lean") {
    // #5847C9 is the lean card's own accent (leanBtn / highlighted border).
    return (
      <figure style={{ margin: "10px 0 2px", padding: "8px 12px", minWidth: 0, background: "#F3F1FC", borderLeft: "3px solid #5847C9", borderRadius: "0 8px 8px 0" }}>
        <blockquote style={{ margin: 0, fontStyle: "italic", fontSize: 14, fontWeight: 500, color: "#1a1a1a", lineHeight: 1.45, overflowWrap: "anywhere" }}>
          {quote.quote_text}
        </blockquote>
        {quote.credit_line && (
          <figcaption style={{ fontSize: 12, fontWeight: 600, color: "#5847C9", marginTop: 4, overflowWrap: "anywhere" }}>
            {quote.credit_line}
          </figcaption>
        )}
      </figure>
    );
  }
  return (
    <figure className="mt-3 min-w-0 rounded-r-lg border-l-[3px] border-j2s-purple bg-white px-3 py-2">
      <blockquote className="text-sm font-medium italic leading-snug text-j2s-ink [overflow-wrap:anywhere]">
        {quote.quote_text}
      </blockquote>
      {quote.credit_line && (
        <figcaption className="mt-1 text-xs font-semibold text-j2s-purple [overflow-wrap:anywhere]">
          {quote.credit_line}
        </figcaption>
      )}
    </figure>
  );
}
