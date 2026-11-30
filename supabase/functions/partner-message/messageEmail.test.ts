import { assertEquals, assert } from "https://deno.land/std@0.177.0/testing/asserts.ts";
import { safeBodyHtml, safeHref, plainText, renderMessage, fromName, senderLine, type MessageRow } from "./messageEmail.ts";

Deno.test("keeps the editor's formatting", () => {
  assertEquals(safeBodyHtml("<p>Hi <strong>Jess</strong>, <em>thanks</em></p><ul><li>one</li></ul>"),
    "<p>Hi <strong>Jess</strong>, <em>thanks</em></p><ul><li>one</li></ul>");
  assertEquals(safeBodyHtml("<div>line</div><div>two<br></div>"), "<p>line</p><p>two<br></p>");
});

Deno.test("drops scripts, attributes, handlers and unknown tags, keeps the words", () => {
  assertEquals(safeBodyHtml('<p onclick="x()" style="color:red">Hi</p>'), "<p>Hi</p>");
  assertEquals(safeBodyHtml("<script>alert(1)</script>ok"), "ok");
  assertEquals(safeBodyHtml('<img src=x onerror=alert(1)>pic'), "pic");
  assertEquals(safeBodyHtml("<h1>Big</h1><span>s</span>"), "Bigs");
  assertEquals(safeBodyHtml("<iframe src='https://evil'></iframe>x"), "x");
});

Deno.test("links keep only http, https and mailto", () => {
  assertEquals(safeBodyHtml('<a href="https://enrops.com/a?b=1&amp;c=2">go</a>'),
    '<a href="https://enrops.com/a?b=1&amp;c=2" style="color:#1a56db;">go</a>');
  assertEquals(safeBodyHtml('<a href="javascript:alert(1)">go</a>'), "go");
  assertEquals(safeBodyHtml('<a href="java\tscript:alert(1)">go</a>'), "go");
  assertEquals(safeBodyHtml('<a href="data:text/html,x">go</a>'), "go");
  assertEquals(safeHref(" mailto:a@b.com"), "mailto:a@b.com");
  assertEquals(safeHref('https://x.com/"onmouseover=1'), 'https://x.com/"onmouseover=1');
  // ...and the quote is escaped when it is written into the attribute.
  assert(!safeBodyHtml('<a href=\'https://x.com/"onmouseover=1\'>x</a>').includes('"onmouseover'));
});

Deno.test("text can never open a tag, and tags always close", () => {
  assertEquals(safeBodyHtml("a < b and 1 &lt;script&gt;"), "a &lt; b and 1 &lt;script&gt;");
  assertEquals(safeBodyHtml("<p><strong>unclosed"), "<p><strong>unclosed</strong></p>");
  assertEquals(safeBodyHtml("</p>stray"), "stray");
  assertEquals(safeBodyHtml("<strong><em>x</strong>y</em>"), "<strong><em>x</em></strong>y");
  assertEquals(safeBodyHtml('<p>See <a href="https://x.com">this</p>after'),
    '<p>See <a href="https://x.com" style="color:#1a56db;">this</a></p>after');
});

Deno.test("plain text half", () => {
  const safe = safeBodyHtml('<p>Hi there</p><p>See <a href="https://enrops.com">the page</a> &amp; reply</p><ul><li>a</li></ul>');
  assertEquals(plainText(safe), "Hi there\n\nSee the page (https://enrops.com) & reply\n\n- a");
});

const msg: MessageRow = {
  direction: "to_provider", org_name: "Journey to STEAM", partner_name: "City of Vancouver",
  sender_name: "Stacey Allington", sender_email: "stacey@example.org", subject: "Camp images", body_html: "<p>Hi</p>",
};

Deno.test("names who wrote it, both ways", () => {
  assertEquals(senderLine(msg), "Stacey Allington at City of Vancouver");
  assertEquals(fromName(msg), "Stacey Allington (City of Vancouver) via enrops");
  const back = { ...msg, direction: "to_partner" as const, sender_name: "Jessica Vorster" };
  assertEquals(senderLine(back), "Jessica Vorster at Journey to STEAM");
  assertEquals(fromName({ ...msg, sender_name: null }), "City of Vancouver via enrops");
});

Deno.test("the email: no em dash, the reply line, the link", () => {
  const { subject, html, text } = renderMessage(msg, "https://enrops.com/admin/partner-documents/p1");
  assertEquals(subject, "Camp images");
  assert(html.includes("Message from Stacey Allington at City of Vancouver"));
  assert(text.includes("Reply to this email to answer Stacey directly."));
  assert(!html.includes("—") && !text.includes("—"));
  assert(text.includes("https://enrops.com/admin/partner-documents/p1"));
});
