// The pure rules for provider documents (the papers a provider keeps on file for
// its partners). Split from providerDocuments.js, which talks to Supabase, so
// these can be tested without a client - the same split as classPhotoLogic.js.
//
// Nothing here decides who may see or change a document. That is the
// provider_documents RLS and the provider-documents bucket. Expiry STATUS is not
// computed here either: it comes from private.document_expiry_status() through
// provider_documents_with_status, so the admin screen, the partner view and the
// alert job can never disagree about what "expires soon" means.

export const DOC_TYPES = [
  { key: "insurance", label: "Insurance certificate", defaultTitle: "Certificate of liability insurance" },
  // No default name: a partner often has several agreements at once (classes,
  // winter camps, spring camp), and four documents all called "Partner
  // agreement" read as duplicates (Kacy Cullen, Happy Valley, 2026-11-19). The
  // name comes from the file instead (titleFromFilename) and can be edited.
  { key: "agreement", label: "Partner agreement", defaultTitle: "" },
  { key: "business_license", label: "Business license", defaultTitle: "Business license" },
  { key: "other", label: "Other document", defaultTitle: "" },
];

/**
 * A document name from its file name: "Scope of Work - Winter Camps (2).pdf"
 * -> "Scope of Work - Winter Camps". Drops the extension and a browser's
 * " (1)" copy number; underscores become spaces. "" when nothing is left.
 */
export function titleFromFilename(name) {
  let s = String(name ?? "").trim();
  // Only real document extensions, so "Agreement v1.2" keeps its ".2".
  s = s.replace(/\.(pdf|jpe?g|png|docx?)$/i, "");
  s = s.replace(/\s*\(\d+\)$/, "");
  s = s.replace(/_+/g, " ").replace(/\s{2,}/g, " ").trim();
  return s;
}

export function docTypeLabel(key) {
  return DOC_TYPES.find((t) => t.key === key)?.label ?? "Document";
}

// Words for the status the database returns. Keyed by the exact values
// private.document_expiry_status() can produce.
//
// ARIELLE'S SIX CHIP WORDS (spec v3, Oct 19, used exactly): Current / Expiring
// in 30 days / Expired or Missing / In review / Host-run / Not required.
// "Expired or Missing" is ONE label on purpose, so a failed check can never be
// told apart from a lapsed one. A document that never expires is on file and
// valid, so it is Current; "No expiry date" is shown beside it, not as the chip.
// "Expiring in 30 days" is true only while expiring_soon means within 30 days
// (20261012b), so change both together.
export const EXPIRED_OR_MISSING = { label: "Expired or Missing", tone: "bad" };
export const EXPIRY_STATUS = {
  current: { label: "Current", tone: "good" },
  expiring_soon: { label: "Expiring in 30 days", tone: "warn" },
  expired: EXPIRED_OR_MISSING,
  no_expiry: { label: "Current", tone: "good" },
};

export const MAX_FILE_BYTES = 10 * 1024 * 1024; // matches the bucket's file_size_limit
const ALLOWED = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
};

function extFromName(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

/** The file extension to store under, or null when the file is not a type the bucket accepts. */
export function storedExtension(file) {
  if (!file) return null;
  if (ALLOWED[file.type]) return ALLOWED[file.type];
  // Some browsers send an empty type for a PDF dragged from certain apps.
  const ext = extFromName(file.name);
  if (ext === "pdf") return "pdf";
  if (ext === "jpg" || ext === "jpeg") return "jpg";
  if (ext === "png") return "png";
  return null;
}

/** A person-facing reason the file cannot be used, or null when it is fine. */
export function fileProblem(file) {
  if (!file) return null;
  if (!storedExtension(file)) return "Use a PDF, or a JPG or PNG photo of the document.";
  if (file.size > MAX_FILE_BYTES) return "That file is over 10 MB. Try a smaller scan or a PDF.";
  return null;
}

/**
 * Where the file lives in the bucket. The first folder MUST be the provider's id:
 * the bucket's upload policy and the table's path constraint both key on it.
 */
export function storagePathFor(orgId, file, id) {
  const ext = storedExtension(file) || "pdf";
  return `${orgId}/${id}.${ext}`;
}

/** An empty form for a new document. */
export function blankDraft(type = "insurance") {
  const t = DOC_TYPES.find((d) => d.key === type) ?? DOC_TYPES[0];
  return {
    doc_type: t.key,
    title: t.defaultTitle,
    partner_id: "", // "" = every partner
    received_on: "",
    effective_on: "",
    expires_on: "",
    no_expiry: false,
    needs_signature: false,
  };
}

// A document is the file, who it's for, and when it expires (Jessica
// 2026-10-26, 20261026b). Nothing is typed off it: the partner reads the
// certificate itself. received_on / effective_on stay in the table but the
// form no longer asks for them.

/** A form pre-filled from a saved row, for editing. */
export function draftFromRow(row) {
  return {
    doc_type: row.doc_type,
    title: row.title ?? "",
    partner_id: row.partner_id ?? "",
    received_on: row.received_on ?? "",
    effective_on: row.effective_on ?? "",
    expires_on: row.expires_on ?? "",
    no_expiry: row.doc_type !== "insurance" && !row.expires_on,
    // A partner's own upload only (20261203a). Not a column: the partner RPCs take it.
    needs_signature: !!row.signature_requested_at,
  };
}

/** The partner asked for a signature and the current file isn't signed yet (20261203a). */
export function signaturePending(doc) {
  return !!(doc?.signature_requested_at && !doc?.signed_at);
}

/** A file the provider can sign in enrops: a PDF (the signature page is added to it). */
export function isPdfPath(path) {
  return /\.pdf$/i.test(path || "");
}

/**
 * The first thing wrong with the form, in words, or null when it can be saved.
 * `hasFile` is true when a file is chosen now or the document already has one.
 * Mirrors the table's CHECK constraints so the person hears about a problem
 * before the database refuses it.
 */
export function draftProblem(draft, { hasFile }) {
  if (!DOC_TYPES.some((t) => t.key === draft.doc_type)) return "Choose what kind of document this is.";
  if (!draft.title || !draft.title.trim()) return "Give the document a name.";
  if (!hasFile) return "Attach the document file.";
  if (draft.doc_type === "insurance" && !draft.expires_on) return "Insurance needs an expiry date. It's on the certificate, usually under \"Policy exp\".";
  if (draft.doc_type !== "insurance" && !draft.no_expiry && !draft.expires_on) return "Add the expiry date, or tick \"This document doesn't expire\".";
  // No start-date check: the form no longer shows a start date, so it cannot
  // ask the person to fix one. rowFromDraft drops a stale start date instead.
  return null;
}

/** The columns to write. */
export function rowFromDraft(draft) {
  const keepExpiry = draft.doc_type === "insurance" || !draft.no_expiry;
  return {
    doc_type: draft.doc_type,
    title: draft.title.trim(),
    partner_id: draft.partner_id || null,
    received_on: draft.received_on || null,
    // A start date saved before the form stopped asking for it is kept, unless
    // the new expiry is earlier: then it no longer describes this document,
    // and the table's CHECK (expires_on >= effective_on) would refuse the save.
    effective_on: draft.effective_on && !(keepExpiry && draft.expires_on && draft.expires_on < draft.effective_on)
      ? draft.effective_on
      : null,
    expires_on: keepExpiry ? (draft.expires_on || null) : null,
  };
}

/**
 * The columns an EDIT may write: rowFromDraft without the kind and the partner.
 * An edit that changed them once turned two certificates into agreements and
 * deleted the certificate files (2026-10-27); a different document is added,
 * never made by editing another.
 */
export function editPatchFromDraft(draft) {
  const { doc_type: _kind, partner_id: _partner, ...patch } = rowFromDraft(draft);
  return patch;
}

/** Soonest expiry first; a document with no expiry date sorts last. */
export function compareByExpiry(a, b) {
  return (a.expires_on || "9999-12-31").localeCompare(b.expires_on || "9999-12-31");
}

/** "Jan 17, 2027" from a YYYY-MM-DD date, without a timezone shift. */
export function formatDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
