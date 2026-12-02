// Pins the flyer emails' words. Who gets what is the database's job
// (partner_marketing_notices_due, 20261125v).

import { assertEquals, assert } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { itemsPhrase, typesText, askLine, mediaLine, renderAsk, renderMedia, renderDocument, renderSigned, documentLine, groupKey, leadText, type NoticeRow } from "./noticeEmail.ts";

const brand = { org_name: "enrops", logo_url: null, primary_color: "#5847C9", page_bg_color: "#f5f3ee" };
const base: NoticeRow = {
  kind: "media", organization_id: "o", provider_name: "Journey to STEAM", partner_id: "p",
  partner_name: "Happy Valley Parks and Rec", item_key: "flyer", media_id: "m1",
  class_title: "Super Mario Game Makers", site: "Happy Valley Library",
  file_types: null, needs_logo: null, needs_accessible: null, note: null, updated_at: null, to_emails: ["k@x.org"],
};
const ask: NoticeRow = { ...base, kind: "ask", media_id: null, class_title: null, site: null, file_types: ["pdf", "png"], needs_logo: true, needs_accessible: true, note: "Letter size please" };

Deno.test("phrases", () => {
  assertEquals(itemsPhrase(["flyer"]), "flyers");
  assertEquals(itemsPhrase(["flyer"], 1), "a flyer");
  assertEquals(itemsPhrase(["social_graphic", "flyer"]), "flyers and social graphics");
  assertEquals(itemsPhrase(["image"]), "images (no text)");
  assertEquals(itemsPhrase(["image", "flyer"]), "flyers and images (no text)");
  assertEquals(leadText(4), "4 weeks before each class starts");
  assertEquals(leadText(1), "1 week before each class starts");
  assertEquals(leadText(null), "");
  assertEquals(typesText(["pdf"]), "PDF");
  assertEquals(typesText(["pdf", "jpg", "png"]), "PDF, JPG or PNG");
});

Deno.test("ask lines say what was asked", () => {
  assertEquals(askLine(ask), "Flyer for each class, as PDF or PNG, with Happy Valley Parks and Rec logo on it, accessible (ADA)");
  assertEquals(askLine({ ...ask, item_key: "social_graphic", needs_logo: false, needs_accessible: false, file_types: ["png"] }), "Social graphic for each class, as PNG");
});

Deno.test("ask email to the provider", () => {
  const { subject, text, html } = renderAsk(brand, [ask, { ...ask, item_key: "social_graphic", note: null, needs_accessible: false }], "https://enrops.com");
  assertEquals(subject, "Happy Valley Parks and Rec asked for flyers and social graphics");
  assert(text.includes('Flyer note from Happy Valley Parks and Rec: "Letter size please"'));
  assert(text.includes("https://enrops.com/admin/partner-documents/p#classes"));
  assert(!/[—–]/.test(subject + text + html), "no em or en dashes");
  // No asker on file: no promise that a reply reaches them.
  assert(!text.includes("Reply to this email"));
});

Deno.test("ask email: images, the lead time, and the reply line (20261130a)", () => {
  const img: NoticeRow = { ...ask, item_key: "image", needs_logo: true, needs_accessible: false, file_types: ["jpg", "png"],
    note: "One per camp, our coordinator combines them", lead_weeks: 4, asker_email: "stacey@x.org" };
  assertEquals(askLine(img), "Image (no text) for each class, for Happy Valley Parks and Rec's own marketing and social posts, as JPG or PNG, with Happy Valley Parks and Rec logo on it, needed 4 weeks before each class starts");
  const { subject, text } = renderAsk(brand, [img], "https://enrops.com");
  assertEquals(subject, "Happy Valley Parks and Rec asked for images (no text)");
  assert(text.includes('Image (no text) note from Happy Valley Parks and Rec: "One per camp, our coordinator combines them"'));
  assert(text.includes("Reply to this email to answer Happy Valley Parks and Rec directly."));
});

Deno.test("media email to the partner", () => {
  const one = renderMedia(brand, [base], "https://enrops.com");
  assertEquals(one.subject, "Journey to STEAM added a flyer for your class");
  assertEquals(mediaLine(base), "Super Mario Game Makers (Happy Valley Library): flyer");
  assert(one.text.includes("https://enrops.com/partner/flyers#flyers-p"));
  const three = renderMedia(brand, [base, { ...base, media_id: "m2", class_title: "LEGO" }, { ...base, media_id: "m3", item_key: "social_graphic" }], "https://enrops.com");
  assertEquals(three.subject, "Journey to STEAM added 3 flyers and social graphics for your classes");
  assert(!/[—–]/.test(three.subject + three.text + three.html), "no em or en dashes");
});

Deno.test("names are escaped in html", () => {
  const { html } = renderMedia(brand, [{ ...base, class_title: "<b>x</b>" }], "https://enrops.com");
  assert(!html.includes("<b>x</b>"));
});

Deno.test("one email per provider + partner + kind", () => {
  assertEquals(groupKey(base), groupKey({ ...base, media_id: "m9", item_key: "social_graphic" }));
  assert(groupKey(base) !== groupKey(ask));
});

// The migration's safety lines (20261125v).
Deno.test("migration: nothing old is announced, nobody else can read the queue", async () => {
  const sql = await Deno.readTextFile(new URL("../../migrations/20261125v_partner_marketing_notices.sql", import.meta.url));
  assert(sql.includes("update public.partner_marketing_asks set provider_notified_at = now() where provider_notified_at is null;"));
  assert(sql.includes("update public.class_media set partner_notified_at = now() where partner_notified_at is null;"));
  assert(sql.includes("revoke all on function public.partner_marketing_notices_due() from public, anon, authenticated;"));
  assert(sql.includes("having max(a.updated_at) < now() - interval '10 minutes'"), "asks wait for a quiet 10 minutes");
  assert(sql.includes("having max(r.created_at) < now() - interval '10 minutes'"), "uploads wait for a quiet 10 minutes");
  assert(sql.includes("pr.status in ('open', 'draft')"), "flyers on not-open-yet classes are announced");
  assert(sql.includes("(pa.site_ids is null or r.location_id = any(pa.site_ids))"), "site-limited logins hear only their sites");
  assertEquals((sql.match(/> now\(\) - interval '2 days'/g) || []).length, 2, "nothing older than 2 days is announced");
  assertEquals((sql.match(/or min\(\w\.(updated_at|created_at)\) < now\(\) - interval '60 minutes'/g) || []).length, 2, "a busy group still goes within the hour");
});

// A partner adds a document to the provider's record (20261202s).
Deno.test("document email to the provider", () => {
  const doc: NoticeRow = { ...base, kind: "document", item_key: "agreement", media_id: "d1", class_title: "Winter 2027 site agreement",
    site: null, to_emails: ["owner@j2s.org"], asker_email: "kacy@hv.org" };
  assertEquals(documentLine(doc), "Partner agreement: Winter 2027 site agreement");
  assertEquals(documentLine({ ...doc, item_key: "other", class_title: "  " }), "Other document");
  const one = renderDocument(brand, [doc], "https://enrops.com");
  assertEquals(one.subject, "Happy Valley Parks and Rec added a document to your record");
  assert(one.text.includes("Only you and Happy Valley Parks and Rec can see it"));
  assert(one.text.includes("https://enrops.com/admin/partner-documents/p#safety"));
  assert(one.text.includes("Reply to this email to answer Happy Valley Parks and Rec directly."));
  const two = renderDocument(brand, [doc, { ...doc, media_id: "d2", item_key: "other", class_title: "Facility use form", asker_email: null }], "https://enrops.com");
  assertEquals(two.subject, "Happy Valley Parks and Rec added 2 documents to your record");
  assert(!/[—–]/.test(one.subject + one.text + one.html + two.subject + two.text + two.html), "no em or en dashes");
  // No one on file to reply to: no promise.
  assert(!renderDocument(brand, [{ ...doc, asker_email: null }], "https://enrops.com").text.includes("Reply to this email"));
  // Its own email, never folded into a flyer one.
  assert(groupKey(doc) !== groupKey({ ...doc, kind: "ask" }));
});

Deno.test("migration 20261202s: documents use the same quiet window, cut-off and recipients", async () => {
  const sql = await Deno.readTextFile(new URL("../../migrations/20261202s_partner_document_upload.sql", import.meta.url));
  assert(sql.includes("having max(d.created_at) < now() - interval '10 minutes'"), "documents wait for a quiet 10 minutes");
  assert(sql.includes("or min(d.created_at) < now() - interval '60 minutes'"), "a busy group still goes within the hour");
  assert(sql.includes("d.created_at > now() - interval '2 days'"), "nothing older than 2 days is announced");
  assert(sql.includes("where uploaded_by_partner_id is not null and provider_notified_at is null;"), "nothing old is announced");
  assert(sql.includes("where d.uploaded_by_partner_id is not null and d.provider_notified_at is null;"), "only partner-added documents");
});

Deno.test("claims go in chunks and asks claim only the version read", async () => {
  const src = await Deno.readTextFile(new URL("./index.ts", import.meta.url));
  assert(src.includes('chunks(all.map((r) => r.media_id!), 50)'));
  assert(src.includes('.lte("updated_at", r.updated_at!)'));
});

// The partner asked for a signature, and the provider signed (20261203a).
Deno.test("documents to sign, and the signed email to the partner", () => {
  const doc: NoticeRow = { ...base, kind: "document", item_key: "agreement", media_id: "d1", class_title: "Winter 2027 site agreement",
    site: null, note: "sign", to_emails: ["owner@j2s.org"], asker_email: "kacy@hv.org" };
  assertEquals(documentLine(doc), "Partner agreement: Winter 2027 site agreement (needs your signature)");
  const one = renderDocument(brand, [doc], "https://enrops.com");
  assertEquals(one.subject, "Happy Valley Parks and Rec sent a document for you to sign");
  assert(one.text.includes("Sign it: https://enrops.com/admin/partner-documents/p#safety"));
  assert(one.text.includes("type your name and tick one box"));
  const two = renderDocument(brand, [doc, { ...doc, media_id: "d2", note: null, class_title: "Facility use form", item_key: "other" }], "https://enrops.com");
  assertEquals(two.subject, "Happy Valley Parks and Rec added 2 documents to your record, 1 to sign");

  const signed: NoticeRow = { ...doc, kind: "signed", media_id: "s1", note: "Jessica Vorster", to_emails: ["kacy@hv.org"], asker_email: null };
  // "(needs your signature)" belongs to the provider's email only.
  assertEquals(documentLine(signed), "Partner agreement: Winter 2027 site agreement");
  const s = renderSigned(brand, [signed], "https://enrops.com");
  assert(s.subject.endsWith('signed "Winter 2027 site agreement"'));
  assert(s.text.includes("Partner agreement: Winter 2027 site agreement, signed by Jessica Vorster"));
  assert(s.text.includes("See the signed copy: https://enrops.com/partner/p#safety"));
  assert(!/[—–]/.test(one.subject + one.text + one.html + two.text + s.subject + s.text + s.html), "no em or en dashes");
  assert(groupKey(signed) !== groupKey(doc));
});

Deno.test("migration 20261203a: who hears about a signature", async () => {
  const sql = await Deno.readTextFile(new URL("../../migrations/20261203a_partner_document_signature.sql", import.meta.url));
  assert(sql.includes("case when d.signature_requested_at is not null\n                   and not exists (select 1 from public.provider_document_signatures x"),
    "the provider is told it needs signing, unless it was signed in the quiet window");
  assert(sql.includes("having max(coalesce(d.signature_requested_at, d.created_at)) < now() - interval '10 minutes'"),
    "a new version sent for signature is timed by the request");
  assert(sql.includes("when v_sign and (v_new_file or d.signature_requested_at is null) then null"),
    "a fresh request emails the provider again");
  assert(sql.includes("where pa.auth_user_id = s.requested_by and pa.partner_id = s.partner_id"), "the login who asked is told");
  assert(sql.includes("and pa.auth_user_id is not null and pa.site_ids is null"), "else every-site logins only");
  assert(sql.includes("s.signed_at > now() - interval '2 days'"), "nothing older than 2 days is announced");
  assert(sql.includes("where s.partner_notified_at is null;"), "claimed once");
});
