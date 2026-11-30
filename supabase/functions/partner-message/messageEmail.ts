// The words and HTML of a partner message (20261130a), kept pure so they are
// tested. NO EM DASHES.
//
// THE BODY COMES FROM A BROWSER WE DO NOT TRUST. A partner login is someone
// outside the provider, and this email goes out from enrops's own sending
// domain, so the HTML is rebuilt here from an allow-list, never passed
// through: every tag not on the list is dropped (its words kept), no tag keeps
// an attribute, and a link keeps only an http/https/mailto address (the same
// rule as bodyEditorUtils.safeLinkHref in the editor). Text between tags is
// escaped again, so a stray "<" in a crafted body can never open a tag.

import { esc } from "../_shared/escapeHtml.ts";

const KEEP = new Set(["p", "br", "strong", "b", "em", "i", "u", "ul", "ol", "li"]);
// Block wrappers a paste or the editor produce; kept as a paragraph break.
const AS_P = new Set(["div"]);

/** An address a link may keep, or null. */
export function safeHref(raw: string): string | null {
  const s = String(raw ?? "").replace(/&amp;/g, "&").replace(/[\x00-\x20\x7F]/g, "");
  return /^(https?:\/\/|mailto:)/i.test(s) ? s : null;
}

/** Re-text a run of text: decode the entities a browser writes, then escape. */
function text(s: string): string {
  const decoded = s
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
  return esc(decoded);
}

/** Allow-listed HTML from whatever the browser sent. */
export function safeBodyHtml(input: string): string {
  const src = String(input ?? "");
  const out: string[] = [];
  const open: string[] = []; // tags we emitted and have not closed, to balance at the end
  let linkOpen = false;
  const re = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>|<!--[\s\S]*?-->/g;
  let last = 0;
  // Script and style bodies are text a reader must never see.
  const cleaned = src.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "");
  for (const m of cleaned.matchAll(re)) {
    out.push(text(cleaned.slice(last, m.index)));
    last = m.index! + m[0].length;
    if (!m[1]) continue; // a comment
    const tag = m[1].toLowerCase();
    const closing = m[0].startsWith("</");
    if (tag === "a") {
      if (closing) {
        if (linkOpen) { out.push("</a>"); linkOpen = false; }
      } else if (!linkOpen) {
        const href = /\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[2]);
        const safe = href ? safeHref(href[2] ?? href[3] ?? href[4] ?? "") : null;
        if (safe) { out.push(`<a href="${esc(safe)}" style="color:#1a56db;">`); linkOpen = true; }
      }
      continue;
    }
    const t = AS_P.has(tag) ? "p" : tag;
    if (!KEEP.has(t)) continue;
    if (t === "br") { out.push("<br>"); continue; }
    if (closing) {
      const at = open.lastIndexOf(t);
      if (at === -1) continue; // a close with no open: drop it
      // A link never outlives the paragraph or bold around it.
      if (linkOpen) { out.push("</a>"); linkOpen = false; }
      // Close anything opened inside it first, so tags always nest.
      while (open.length > at) out.push(`</${open.pop()}>`);
    } else {
      out.push(`<${t}>`);
      open.push(t);
    }
  }
  out.push(text(cleaned.slice(last)));
  if (linkOpen) out.push("</a>");
  while (open.length) out.push(`</${open.pop()}>`);
  return out.join("");
}

/** The plain-text half, from the SAFE html (so it can't carry what the HTML dropped). */
export function plainText(safeHtml: string): string {
  return safeHtml
    .replace(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_m, href, inner) => {
      const words = inner.replace(/<[^>]+>/g, "").trim();
      const h = href.replace(/&amp;/g, "&");
      return !words || words === h ? h : `${words} (${h})`;
    })
    .replace(/<br>/g, "\n").replace(/<\/p>/g, "\n\n").replace(/<\/li>/g, "\n").replace(/<li>/g, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface MessageRow {
  direction: "to_provider" | "to_partner";
  org_name: string | null;
  partner_name: string | null;
  sender_name: string | null;
  sender_email: string;
  subject: string;
  body_html: string;
}

/** Who wrote it, in words: "Stacey Allington at City of Vancouver". */
export function senderLine(m: MessageRow): string {
  const who = (m.sender_name ?? "").trim() || m.sender_email;
  const where = m.direction === "to_provider" ? m.partner_name : m.org_name;
  return where ? `${who} at ${where}` : who;
}

/** The From display name: "Stacey Allington (City of Vancouver) via enrops". */
export function fromName(m: MessageRow): string {
  const who = (m.sender_name ?? "").trim();
  const where = (m.direction === "to_provider" ? m.partner_name : m.org_name) ?? "";
  if (who && where) return `${who} (${where}) via enrops`;
  return `${who || where || "A partner"} via enrops`;
}

export function renderMessage(m: MessageRow, link: string) {
  const body = safeBodyHtml(m.body_html);
  const who = senderLine(m);
  const first = ((m.sender_name ?? "").trim().split(/\s+/)[0]) || "them";
  const footer = `Reply to this email to answer ${first} directly.`;
  const button = m.direction === "to_provider" ? `Open ${m.partner_name ?? "the partner"} in enrops` : "Open your partner page";
  const html = `<!doctype html><html><body style="margin:0;background:#f6f5f2;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:12px;padding:28px;">
    <p style="font-size:13px;color:#555;margin:0 0 14px;">Message from ${esc(who)}</p>
    <div style="font-size:15px;color:#1a1a1a;line-height:1.55;">${body}</div>
    <p style="font-size:13px;color:#555;margin:22px 0 0;">${esc(footer)}</p>
    <a href="${esc(link)}" style="display:inline-block;margin-top:14px;color:#1a56db;font-size:13px;">${esc(button)}</a>
  </div></body></html>`;
  const text = [`Message from ${who}`, "", plainText(body), "", footer, `${button}: ${link}`, ""].join("\n");
  return { subject: m.subject, html, text };
}
