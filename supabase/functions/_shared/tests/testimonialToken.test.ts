// {{testimonial_for_location}}: render, and remove the line it sits on when a
// recipient has no matching quote. The removal is the part that can go wrong
// quietly (eat a neighbouring line, or leave a lead-in with nothing after it),
// so every editor shape is pinned here.
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  dropEmptyTestimonialLines,
  renderTestimonialHtml,
  TESTIMONIAL_TOKEN_KEY,
} from "../testimonialToken.ts";
import { APPROVED_MARKETING_TOKENS } from "../approvedMarketingTokens.ts";

const T = "{{testimonial_for_location}}";
const H = { html: true };

Deno.test("token is approved, so the send renders it instead of dropping it", () => {
  assertEquals(APPROVED_MARKETING_TOKENS.has(TESTIMONIAL_TOKEN_KEY), true);
});

Deno.test("render: italics, credit under it, escaped, quote NOT trimmed or re-quoted", () => {
  assertEquals(
    renderTestimonialHtml({ quote_text: "It's <great> & fun ", credit_line: "Amy K., parent" }),
    "<em>It&#39;s &lt;great&gt; &amp; fun </em><br>Amy K., parent",
  );
  assertEquals(renderTestimonialHtml({ quote_text: "Hi", credit_line: null }), "<em>Hi</em>");
  assertEquals(renderTestimonialHtml(null), "");
});

Deno.test("html: token alone in its paragraph -> paragraph emptied (postCleanCopy removes <p></p>)", () => {
  assertEquals(
    dropEmptyTestimonialLines(`<p>Hello</p><p>${T}</p><p>Bye</p>`, H),
    "<p>Hello</p><p></p><p>Bye</p>",
  );
});

Deno.test("html: lead-in on the token's line goes with it; other lines in the paragraph stay", () => {
  // One Enter in the editor = <br> inside the same <p>.
  assertEquals(
    dropEmptyTestimonialLines(`<p>We love this class.<br>One family said: ${T}<br>See you soon!</p>`, H),
    "<p>We love this class.<br>See you soon!</p>",
  );
  // Token line first in the paragraph.
  assertEquals(
    dropEmptyTestimonialLines(`<p>One family said: ${T}<br>See you soon!</p>`, H),
    "<p>See you soon!</p>",
  );
  // Token line last in the paragraph.
  assertEquals(
    dropEmptyTestimonialLines(`<p>See you soon!<br>One family said: ${T}</p>`, H),
    "<p>See you soon!</p>",
  );
});

Deno.test("html: two tokens, both lines removed; attributes on <p> survive", () => {
  assertEquals(
    dropEmptyTestimonialLines(`<p style="x">A</p><p>Q: ${T}</p><p>B<br>${T}</p>`, H),
    `<p style="x">A</p><p></p><p>B</p>`,
  );
});

Deno.test("html with no tags at all: only the token's line goes, never the whole body", () => {
  assertEquals(
    dropEmptyTestimonialLines(`Hi there\nFamilies say: ${T}\nBye`, H),
    "Hi there\n\nBye",
  );
});

Deno.test("plain text: the whole line, and only that line", () => {
  assertEquals(
    dropEmptyTestimonialLines(`Hi\nFamilies say: ${T}\nBye\n`, { html: false, multiline: true }),
    "Hi\nBye\n",
  );
  assertEquals(
    dropEmptyTestimonialLines(`Hi\r\nFamilies say: ${T}\r\nBye`, { html: false, multiline: true }),
    "Hi\r\nBye",
  );
});

Deno.test("subject (single line): token dropped, subject kept", () => {
  assertEquals(
    dropEmptyTestimonialLines(`News ${T}`, { html: false }),
    "News ",
  );
});

Deno.test("html: token as a bullet -> the bullet goes, and an emptied list goes", () => {
  assertEquals(
    dropEmptyTestimonialLines(`<ul><li>A</li><li>${T}</li></ul>`, H),
    "<ul><li>A</li></ul>",
  );
  assertEquals(dropEmptyTestimonialLines(`<p>Hi</p><ul><li>${T}</li></ul>`, H), "<p>Hi</p>");
});

Deno.test("no token: text untouched", () => {
  const s = "<p>Hello<br>World</p>";
  assertEquals(dropEmptyTestimonialLines(s, H), s);
});
