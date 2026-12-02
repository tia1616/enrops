// The words of the two flyer emails (20261125v), kept pure so they can be
// tested. Who gets what is decided in the database
// (partner_marketing_notices_due). NO EM DASHES.
//
//   ask      -> the provider's owners and admins: "<partner> asked for flyers"
//   media    -> the partner's logins: "<provider> added 3 flyers for your classes"
//   document -> the provider's owners and admins: "<partner> added a document
//               to your record" (20261202s), or "sent a document for you to
//               sign" when it asked for a signature (20261203a)
//   signed   -> the partner login who asked: "<provider> signed <title>"
//               (20261203a)

import { esc } from "../_shared/escapeHtml.ts";

export interface NoticeRow {
  kind: "ask" | "media" | "document" | "signed";
  organization_id: string;
  provider_name: string;
  partner_id: string | null;
  partner_name: string | null;
  // document: the doc_type ("agreement" | "other").
  item_key: "flyer" | "social_graphic" | "image" | "agreement" | "other";
  // The claim key. media: the class_media id; document: the provider_documents
  // id; signed: the provider_document_signatures id.
  media_id: string | null;
  class_title: string | null; // document / signed: the document's title
  site: string | null;
  file_types: string[] | null;
  needs_logo: boolean | null;
  needs_accessible: boolean | null;
  // ask: the partner's note; document: "sign" when it asked for a signature;
  // signed: the name the signer typed.
  note: string | null;
  updated_at: string | null; // ask: the version read, for the claim; document: when it was added; signed: when
  to_emails: string[];
  lead_weeks?: number | null;  // ask only (20261130a): weeks before each class starts
  asker_email?: string | null; // ask / document: who at the partner did it, for reply-to
}

// The provider's own words for the two kinds a partner can add (DOC_TYPES in
// src/lib/providerDocumentLogic.js).
const DOC_KIND: Record<string, string> = { agreement: "Partner agreement", other: "Other document" };

/** One line per document: "Partner agreement: Winter 2027 site agreement". */
export function documentLine(r: NoticeRow): string {
  const kind = DOC_KIND[r.item_key] ?? "Document";
  const title = (r.class_title ?? "").trim();
  const line = title ? `${kind}: ${title}` : kind;
  return r.kind === "document" && r.note === "sign" ? `${line} (needs your signature)` : line;
}

const ITEM = {
  flyer: { one: "flyer", many: "flyers", Label: "Flyer" },
  social_graphic: { one: "social graphic", many: "social graphics", Label: "Social graphic" },
  // 20261130a: a plain image per class, no words on it, for a partner that builds its own posts.
  image: { one: "image (no text)", many: "images (no text)", Label: "Image (no text)" },
} as const;

// ask and media rows only ever carry these (document rows carry a doc_type).
type MarketingItem = keyof typeof ITEM;

const TYPE = { pdf: "PDF", jpg: "JPG", png: "PNG" } as Record<string, string>;

/** "flyers and social graphics" / "flyers" / "a social graphic". */
export function itemsPhrase(keys: string[], count?: number): string {
  const uniq = [...new Set(keys)].filter((k) => k in ITEM) as (keyof typeof ITEM)[];
  uniq.sort((a, b) => (a === "flyer" ? -1 : b === "flyer" ? 1 : 0));
  if (uniq.length === 1) return count === 1 ? `a ${ITEM[uniq[0]].one}` : ITEM[uniq[0]].many;
  return uniq.map((k) => ITEM[k].many).join(" and ");
}

/** "PDF or PNG". */
export function typesText(types: string[] | null): string {
  const t = (types ?? []).map((x) => TYPE[x] ?? x.toUpperCase());
  if (t.length <= 1) return t.join("");
  return `${t.slice(0, -1).join(", ")} or ${t[t.length - 1]}`;
}

/** One line per thing the partner asked for, in plain words. */
export function askLine(r: NoticeRow): string {
  // An image is raw material for the partner's own posts, not a finished
  // flyer or graphic (Jessica 2026-11-30), so the email says what it's for.
  const forWhat = r.item_key === "image" ? `, for ${r.partner_name ? `${r.partner_name}'s` : "their"} own marketing and social posts` : "";
  const parts = [`${ITEM[r.item_key as MarketingItem].Label} for each class${forWhat}, as ${typesText(r.file_types)}`];
  if (r.needs_logo) parts.push(`with ${r.partner_name ?? "their"} logo on it`);
  if (r.needs_accessible) parts.push("accessible (ADA)");
  const lead = leadText(r.lead_weeks);
  if (lead) parts.push(`needed ${lead}`);
  return parts.join(", ");
}

/** "4 weeks before each class starts"; "" with no lead time. Mirrors leadLabel in src/lib/partnerMarketingLogic.js. */
export function leadText(weeks: number | null | undefined): string {
  const n = Number(weeks);
  if (!Number.isInteger(n) || n < 1) return "";
  return `${n} ${n === 1 ? "week" : "weeks"} before each class starts`;
}

/** One line per file added: "Super Mario Game Makers (Happy Valley Library): flyer". */
export function mediaLine(r: NoticeRow): string {
  const where = r.site ? ` (${r.site})` : "";
  return `${r.class_title || "A class"}${where}: ${ITEM[r.item_key as MarketingItem].one}`;
}

type Brand = { org_name: string; logo_url: string | null; primary_color: string; page_bg_color: string };

function page(brand: Brand, heading: string, intro: string, lines: string[], extra: string | null, button: string, link: string): string {
  const logo = brand.logo_url
    ? `<img src="${esc(brand.logo_url)}" alt="${esc(brand.org_name)}" style="max-height:48px;display:block;margin:0 auto 20px;" />`
    : "";
  return `<!doctype html><html><body style="margin:0;background:${esc(brand.page_bg_color)};padding:24px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;">
    ${logo}
    <h1 style="font-size:20px;color:${esc(brand.primary_color)};margin:0 0 10px;">${esc(heading)}</h1>
    <p style="font-size:15px;color:#1a1a1a;line-height:1.5;margin:0 0 10px;">${esc(intro)}</p>
    <table style="width:100%;border-collapse:collapse;">${lines.map((l) =>
      `<tr><td style="padding:6px 0;border-bottom:1px solid #eee;font-size:15px;color:#1a1a1a;">${esc(l)}</td></tr>`).join("")}</table>
    ${extra ? `<p style="font-size:14px;color:#1a1a1a;line-height:1.5;margin:14px 0 0;">${esc(extra)}</p>` : ""}
    <a href="${esc(link)}" style="display:inline-block;margin-top:22px;background:${esc(brand.primary_color)};color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-size:15px;font-weight:600;">${esc(button)}</a>
  </div></body></html>`;
}

/** To the provider: the partner asked. `rows` = one provider + one partner, kind 'ask'. */
export function renderAsk(brand: Brand, rows: NoticeRow[], siteUrl: string) {
  const partner = rows[0].partner_name || "A partner";
  const what = itemsPhrase(rows.map((r) => r.item_key));
  const subject = `${partner} asked for ${what}`;
  const intro = `${partner} would like ${what} for your classes at their sites. Here is what they asked for:`;
  const lines = rows.map(askLine);
  const notes = rows.filter((r) => (r.note ?? "").trim()).map((r) => `${ITEM[r.item_key as MarketingItem].Label} note from ${partner}: "${r.note!.trim()}"`);
  const extra = notes.length ? notes.join(" ") : null;
  const link = `${siteUrl}/admin/partner-documents/${rows[0].partner_id}#classes`;
  const button = "Add them to your classes";
  // A reply goes to the person who asked (index.ts sets reply-to), so say so.
  const replyLine = rows.some((r) => r.asker_email) ? ` Reply to this email to answer ${partner} directly.` : "";
  const extraAll = extra ? extra + replyLine : (replyLine.trim() || null);
  const html = page(brand, subject, intro, lines, extraAll, button, link);
  const text = [subject, "", intro, ...lines.map((l) => `- ${l}`), ...(extraAll ? ["", extraAll] : []), "", `${button}: ${link}`, ""].join("\n");
  return { subject, html, text };
}

/** To the partner: the provider added files. `rows` = one provider + one partner, kind 'media'. */
export function renderMedia(brand: Brand, rows: NoticeRow[], siteUrl: string) {
  const provider = rows[0].provider_name || "Your provider";
  const n = rows.length;
  const what = itemsPhrase(rows.map((r) => r.item_key), n);
  const subject = n === 1
    ? `${provider} added ${what} for your class`
    : `${provider} added ${n} ${what.replace(/^a /, "")} for your classes`;
  const intro = n === 1
    ? `${provider} added ${what} you can share or download:`
    : `${provider} added these for classes at your sites, ready to share or download:`;
  const lines = rows.map(mediaLine).sort((a, b) => a.localeCompare(b));
  // The partner's Flyers page, at this provider's board (the partner menu, 2026-12-01).
  const link = `${siteUrl}/partner/flyers#flyers-${rows[0].partner_id}`;
  const button = "See them";
  const html = page(brand, subject, intro, lines, null, button, link);
  const text = [subject, "", intro, ...lines.map((l) => `- ${l}`), "", `${button}: ${link}`, ""].join("\n");
  return { subject, html, text };
}

/** To the provider: the partner added documents to its record. `rows` = one provider + one partner, kind 'document'. */
export function renderDocument(brand: Brand, rows: NoticeRow[], siteUrl: string) {
  const partner = rows[0].partner_name || "A partner";
  const n = rows.length;
  // Asked for a signature (20261203a): the email says so and the button signs.
  const toSign = rows.filter((r) => r.note === "sign").length;
  const subject = n === 1
    ? (toSign ? `${partner} sent a document for you to sign` : `${partner} added a document to your record`)
    : `${partner} added ${n} documents to your record${toSign ? `, ${toSign} to sign` : ""}`;
  const intro = n === 1
    ? (toSign
      ? `${partner} added this to your documents and asked you to sign it. Only you and ${partner} can see it:`
      : `${partner} added this to your documents. Only you and ${partner} can see it:`)
    : `${partner} added these to your documents. Only you and ${partner} can see them:`;
  const lines = rows.map(documentLine).sort((a, b) => a.localeCompare(b));
  const how = toSign ? "To sign, open it, type your name and tick one box. The signed copy goes back to them." : "";
  // A reply goes to the person who added it (index.ts sets reply-to), so say so.
  const reply = rows.some((r) => r.asker_email) ? `Reply to this email to answer ${partner} directly.` : "";
  const extra = [how, reply].filter(Boolean).join(" ") || null;
  // The partner's page, Safety record tab (where Documents are).
  const link = `${siteUrl}/admin/partner-documents/${rows[0].partner_id}#safety`;
  const button = n === 1 ? (toSign ? "Sign it" : "See it") : "See them";
  const html = page(brand, subject, intro, lines, extra, button, link);
  const text = [subject, "", intro, ...lines.map((l) => `- ${l}`), ...(extra ? ["", extra] : []), "", `${button}: ${link}`, ""].join("\n");
  return { subject, html, text };
}

/** To the partner: the provider signed what it sent. `rows` = one provider + one partner, kind 'signed'. */
export function renderSigned(brand: Brand, rows: NoticeRow[], siteUrl: string) {
  const provider = rows[0].provider_name || "Your provider";
  const n = rows.length;
  const title = (rows[0].class_title ?? "").trim();
  const subject = n === 1
    ? `${provider} signed ${title ? `"${title}"` : "your document"}`
    : `${provider} signed ${n} documents you sent`;
  const intro = n === 1
    ? `${provider} signed the document you sent for signature:`
    : `${provider} signed the documents you sent for signature:`;
  const lines = rows.map((r) => {
    const who = (r.note ?? "").trim();
    return who ? `${documentLine(r)}, signed by ${who}` : documentLine(r);
  }).sort((a, b) => a.localeCompare(b));
  const extra = "The signed copy, with a signature page added at the end, is in their record. The file you sent stays there under Earlier versions.";
  const link = `${siteUrl}/partner/${rows[0].partner_id}#safety`;
  const button = n === 1 ? "See the signed copy" : "See them";
  const html = page(brand, subject, intro, lines, extra, button, link);
  const text = [subject, "", intro, ...lines.map((l) => `- ${l}`), "", extra, "", `${button}: ${link}`, ""].join("\n");
  return { subject, html, text };
}

/** Group key: one email per provider + partner + kind. */
export function groupKey(r: NoticeRow): string {
  return `${r.kind}:${r.organization_id}:${r.partner_id ?? "none"}`;
}
