// The signature page added to a partner-sent PDF when the provider signs it
// (20261203a, Jessica 2026-12-02: "PDF + signature page"). Pure, so it can be
// tested: the words, the time format, the text the PDF fonts can draw.
//
// THE STATEMENT. The server writes it (as submit-agreement snapshots the
// contractor agreement): the page shows the same sentence and the client never
// sends it. src/pages/admin/SignDocumentModal.jsx shows it to the signer;
// signaturePage.test.ts checks the two say the same thing.

import { PDFDocument, StandardFonts, rgb, type PDFFont } from "https://esm.sh/pdf-lib@1.17.1";

/** What the signer agrees to, in the provider's name. */
export function signatureStatement(orgName: string): string {
  const org = (orgName || "").trim() || "my organization";
  return `I have read this document and I sign it on behalf of ${org}. My typed name is my signature.`;
}

/** "December 3, 2026 at 2:05 PM PST" in the provider's time zone. */
export function formatSignedAt(at: Date, timeZone: string): string {
  const tz = timeZone || "America/Los_Angeles";
  const date = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "long", day: "numeric", year: "numeric" }).format(at);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(at);
  return `${date} at ${time}`;
}

/**
 * Text the standard PDF fonts (WinAnsi) can draw. Curly quotes and dashes
 * become plain ones; anything else outside Latin-1 becomes "?", so a name
 * with an emoji never stops a signature.
 */
export function pdfSafe(s: string | null | undefined): string {
  return String(s ?? "")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/…/g, "...")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, "?");
}

/** Split text into lines that fit `width` at `size`. */
export function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
    if (line) out.push(line);
    // A single word wider than the line (a long hash, a URL) is broken by characters.
    let w = word;
    while (font.widthOfTextAtSize(w, size) > width) {
      let i = w.length;
      while (i > 1 && font.widthOfTextAtSize(w.slice(0, i), size) > width) i--;
      out.push(w.slice(0, i));
      w = w.slice(i);
    }
    line = w;
  }
  if (line) out.push(line);
  return out;
}

export interface SignatureFacts {
  title: string;
  originalFilename: string | null;
  partnerName: string;
  requestedAt: Date | null;
  orgName: string;
  signerName: string;
  signerEmail: string | null;
  statement: string;
  signedAt: Date;
  timeZone: string;
  ip: string | null;
  userAgent: string | null;
  originalSha256: string;
  signatureId: string;
}

/** The rows on the page, label then value, in order. */
export function signatureRows(f: SignatureFacts): [string, string][] {
  return [
    ["Document", [f.title, f.originalFilename ? `(${f.originalFilename})` : ""].filter(Boolean).join(" ")],
    ["Sent for signature by", f.requestedAt ? `${f.partnerName}, ${formatSignedAt(f.requestedAt, f.timeZone)}` : f.partnerName],
    ["Signed for", f.orgName],
    ["Signed by", f.signerEmail ? `${f.signerName} (${f.signerEmail})` : f.signerName],
    ["What they agreed to", f.statement],
    ["Signed", formatSignedAt(f.signedAt, f.timeZone)],
    ["Signed from", [f.ip ? `IP address ${f.ip}` : "IP address not recorded", f.userAgent ? `browser: ${f.userAgent.slice(0, 300)}` : ""].filter(Boolean).join("; ")],
    ["Original file fingerprint (SHA-256)", f.originalSha256],
    ["Signature record", f.signatureId],
  ];
}

/**
 * The original PDF with the signature page added at the end. Throws
 * "pdf_locked" for an encrypted PDF (a page can't be added to it) and
 * "pdf_unreadable" for anything pdf-lib can't open.
 */
export async function appendSignaturePage(original: Uint8Array, f: SignatureFacts): Promise<Uint8Array> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(original, { updateMetadata: false });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    throw new Error(/encrypt/i.test(msg) ? "pdf_locked" : "pdf_unreadable");
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.1);
  const muted = rgb(0.42, 0.42, 0.42);
  const W = 612, H = 792, M = 56, maxW = W - 2 * M;
  let page = doc.addPage([W, H]);
  let y = H - M;
  const draw = (text: string, size: number, f2: PDFFont, color = ink, gap = 4) => {
    for (const line of wrap(pdfSafe(text), f2, size, maxW)) {
      if (y < M + size) { page = doc.addPage([W, H]); y = H - M; }
      page.drawText(line, { x: M, y: y - size, size, font: f2, color });
      y -= size + gap;
    }
  };

  draw("Signature page", 20, bold, ink, 8);
  draw("Added by enrops when this document was signed. It is part of the signed copy; the pages before it are the document exactly as it was sent.", 10, font, muted, 3);
  y -= 14;
  for (const [label, value] of signatureRows(f)) {
    draw(label, 9, bold, muted, 2);
    draw(value, 11.5, font, ink, 3);
    y -= 10;
  }
  y -= 6;
  draw("To check this copy: the fingerprint above is of the file as it was sent. The file as sent is kept in enrops under this document's earlier versions.", 9, font, muted, 2);
  return await doc.save();
}

/** Hex SHA-256 of some bytes. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
