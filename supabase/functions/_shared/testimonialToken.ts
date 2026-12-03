// {{testimonial_for_location}}: the campaign merge field that puts ONE matching
// testimonial into an email (testimonial_for_program(program, 'email')).
//
// Two rules live here and nowhere else:
//   1. RENDER: the quote in italics, the credit line under it, both escaped.
//      The quote is shown exactly as stored - no trim, no added quote marks.
//   2. EMPTY = THE LINE GOES. When a recipient has no matching quote, the line
//      the token sits on is removed from the email, not left as a lead-in with
//      nothing after it ("Here is what one family said:" followed by nothing).
//      A "line" is what the operator typed as a line: in the campaign editor
//      one Enter is a <br> inside a <p>, a blank line starts a new <p>
//      (editableToHtml). So in HTML the line is the run between the nearest
//      <br>/block boundary on each side; in plain text it is the text line.

export const TESTIMONIAL_TOKEN_KEY = "testimonial_for_location";
const TOKEN = `{{${TESTIMONIAL_TOKEN_KEY}}}`;

export type TestimonialRow = { quote_text: string; credit_line: string | null };

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Inline HTML (no outer <p>; the operator's paragraph wraps it). "" when none. */
export function renderTestimonialHtml(row: TestimonialRow | null | undefined): string {
  if (!row || !row.quote_text) return "";
  const quote = `<em>${esc(row.quote_text)}</em>`;
  return row.credit_line ? `${quote}<br>${esc(row.credit_line)}` : quote;
}

// What ENDS a line in campaign HTML: a <br>, any block tag, or a raw newline.
// The newline matters for a body with no tags at all - without it the "line"
// would run from the start of the email to its end and the whole body would go.
const BOUNDARY = /<br\s*\/?>|<\/?(?:p|div|li|ul|ol|h[1-6]|blockquote|table|tr|td)\b[^>]*>|\n/gi;

/**
 * Remove every line holding the token. Call ONLY when the token resolves to
 * empty for this recipient. `html` false + `multiline` false (a subject line)
 * just drops the token: a subject has one line and removing it would leave an
 * email with no subject.
 */
export function dropEmptyTestimonialLines(
  text: string,
  opts: { html: boolean; multiline?: boolean },
): string {
  if (!text.includes(TOKEN)) return text;
  if (!opts.html) {
    if (!opts.multiline) return text.split(TOKEN).join("");
    return text.replace(/^[^\n]*\{\{testimonial_for_location\}\}[^\n]*(?:\r?\n|$)/gm, "");
  }
  let out = text;
  // Bounded: each pass removes at least the token itself.
  for (let guard = 0; guard < 50; guard++) {
    const idx = out.indexOf(TOKEN);
    if (idx < 0) break;
    // Last boundary that ends before the token.
    let startEnd = 0; // where the line's content starts
    let startIsBr = false;
    let startBrAt = -1;
    BOUNDARY.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BOUNDARY.exec(out)) && m.index < idx) {
      startEnd = m.index + m[0].length;
      startIsBr = /^<br/i.test(m[0]);
      startBrAt = m.index;
    }
    // First boundary at/after the token's end.
    BOUNDARY.lastIndex = idx + TOKEN.length;
    const e = BOUNDARY.exec(out);
    const endAt = e ? e.index : out.length;
    const endIsBr = !!e && /^<br/i.test(e[0]);
    if (startIsBr) {
      // "...prev line<br>LEAD-IN {{token}}</p>" -> drop "<br>LEAD-IN {{token}}"
      out = out.slice(0, startBrAt) + out.slice(endAt);
    } else if (endIsBr) {
      // "<p>LEAD-IN {{token}}<br>next line" -> drop "LEAD-IN {{token}}<br>"
      out = out.slice(0, startEnd) + out.slice(endAt + e![0].length);
    } else {
      // The line is the whole block: leaves "<p></p>", which postCleanCopy removes.
      out = out.slice(0, startEnd) + out.slice(endAt);
    }
  }
  // An emptied bullet would still draw a dot (postCleanCopy only removes empty
  // <p>), and a list left with no bullets would draw a gap.
  return out.replace(/<li\b[^>]*>\s*<\/li>/gi, "").replace(/<(ul|ol)\b[^>]*>\s*<\/\1>/gi, "");
}
