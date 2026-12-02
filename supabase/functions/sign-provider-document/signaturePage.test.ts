import { assert, assertEquals, assertRejects } from "https://deno.land/std@0.177.0/testing/asserts.ts";
import { PDFDocument } from "https://esm.sh/pdf-lib@1.17.1";
import { appendSignaturePage, formatSignedAt, pdfSafe, sha256Hex, signatureRows, signatureStatement, type SignatureFacts } from "./signaturePage.ts";

const facts = (over: Partial<SignatureFacts> = {}): SignatureFacts => ({
  title: "Winter 2027 site agreement",
  originalFilename: "agreement.pdf",
  partnerName: "Happy Valley Parks",
  requestedAt: new Date("2026-12-02T18:00:00Z"),
  orgName: "Journey to STEAM",
  signerName: "Jessica Vorster",
  signerEmail: "owner@example.com",
  statement: signatureStatement("Journey to STEAM"),
  signedAt: new Date("2026-12-03T22:05:00Z"),
  timeZone: "America/Los_Angeles",
  ip: "203.0.113.9",
  userAgent: "Mozilla/5.0 Test",
  originalSha256: "a".repeat(64),
  signatureId: "11111111-2222-3333-4444-555555555555",
  ...over,
});

Deno.test("the statement names the provider", () => {
  assertEquals(signatureStatement("Journey to STEAM"),
    "I have read this document and I sign it on behalf of Journey to STEAM. My typed name is my signature.");
});

Deno.test("the screen shows the signer the same statement the page records", async () => {
  const jsx = await Deno.readTextFile(new URL("../../../src/pages/admin/SignDocumentModal.jsx", import.meta.url));
  const shown = "I have read this document and I sign it on behalf of ${orgName}. My typed name is my signature.";
  assert(jsx.includes(shown), "SignDocumentModal.jsx must show the same sentence as signatureStatement()");
});

Deno.test("signed time is in the provider's time zone", () => {
  assertEquals(formatSignedAt(new Date("2026-12-03T22:05:00Z"), "America/Los_Angeles"), "December 3, 2026 at 2:05 PM PST");
});

Deno.test("text the PDF font can't draw never stops a signature", () => {
  assertEquals(pdfSafe("Kacy “K” O’Neil — \u{1F600}"), "Kacy \"K\" O'Neil - ??");
  assertEquals(pdfSafe("Zoë"), "Zoë");
});

Deno.test("the page says who, when, from where and what", () => {
  const rows = Object.fromEntries(signatureRows(facts()));
  assertEquals(rows["Signed by"], "Jessica Vorster (owner@example.com)");
  assertEquals(rows["Signed for"], "Journey to STEAM");
  assert(rows["Signed from"].includes("203.0.113.9"));
  assertEquals(rows["Signature record"], "11111111-2222-3333-4444-555555555555");
  assert(rows["Sent for signature by"].startsWith("Happy Valley Parks, December 2, 2026"));
});

Deno.test("the signed copy is the original pages plus one", async () => {
  const src = await PDFDocument.create();
  src.addPage(); src.addPage();
  const bytes = await src.save();
  const out = await appendSignaturePage(bytes, facts({ signerName: "Name \u{1F600}", userAgent: "x".repeat(900) }));
  const back = await PDFDocument.load(out);
  assertEquals(back.getPageCount(), 3);
  assert((await sha256Hex(out)) !== (await sha256Hex(bytes)));
});

Deno.test("a file that isn't a PDF is refused plainly", async () => {
  await assertRejects(() => appendSignaturePage(new TextEncoder().encode("not a pdf"), facts()), Error, "pdf_unreadable");
});
