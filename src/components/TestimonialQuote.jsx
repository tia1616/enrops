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
  if (variant === "lean") {
    return (
      <figure style={{ margin: "8px 0 2px", padding: 0, minWidth: 0 }}>
        <blockquote style={{ margin: 0, fontStyle: "italic", fontSize: 13, color: "#1a1a1a", lineHeight: 1.45, overflowWrap: "anywhere" }}>
          {quote.quote_text}
        </blockquote>
        {quote.credit_line && (
          <figcaption style={{ fontSize: 12, color: "#6b6b6b", marginTop: 2, overflowWrap: "anywhere" }}>
            {quote.credit_line}
          </figcaption>
        )}
      </figure>
    );
  }
  return (
    <figure className="mt-2 min-w-0">
      <blockquote className="text-sm italic leading-snug text-j2s-ink/80 [overflow-wrap:anywhere]">
        {quote.quote_text}
      </blockquote>
      {quote.credit_line && (
        <figcaption className="mt-0.5 text-xs text-j2s-ink/60 [overflow-wrap:anywhere]">
          {quote.credit_line}
        </figcaption>
      )}
    </figure>
  );
}
